import { EventEmitter } from 'node:events'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { checkPublicHttp, lookupPublicDns, publicHostname } from './public-website'

const mocks = vi.hoisted(() => ({ lookup: vi.fn(), resolve4: vi.fn(), request: vi.fn() }))
vi.mock('node:dns/promises', () => ({ lookup: mocks.lookup, Resolver: class {
  setServers() {}
  resolve4 = mocks.resolve4
} }))
vi.mock('node:https', () => ({ request: mocks.request }))

function reply(statusCode: number, headers: Record<string, string> = {}) {
  mocks.request.mockImplementationOnce((_options, callback) => {
    const request = new EventEmitter() as EventEmitter & { end: () => void }
    request.end = () => callback({ statusCode, headers, destroy: vi.fn() })
    return request
  })
}

beforeEach(() => {
  mocks.request.mockReset()
  mocks.lookup.mockReset().mockResolvedValue([{ address: '93.184.216.34', family: 4 }])
  mocks.resolve4.mockReset().mockResolvedValue([{ address: '93.184.216.34', ttl: 53 }])
})

describe('public website diagnostics', () => {
  it('only accepts public DNS hostnames', () => {
    expect(publicHostname(' EXAMPLE.COM. ')).toBe('example.com')
    for (const input of ['localhost', 'host.internal', '127.0.0.1', 'https://example.com', 'example.com:80', 'example.com;whoami']) {
      expect(publicHostname(input)).toBeNull()
    }
  })

  it('compares DNS responses without interpreting expiry as propagation', async () => {
    mocks.resolve4.mockRejectedValueOnce({ code: 'ENOTFOUND' }).mockRejectedValueOnce({ code: 'ESERVFAIL' })
    const result = await lookupPublicDns('example.com', 'A')
    expect(result.replies.map(row => row.status)).toEqual(['NXDOMAIN','SERVFAIL','OK'])
    expect(result.replies.at(-1)?.records).toEqual([{ value: '93.184.216.34', ttl: 53 }])
    expect(result.disagreement).toBe(true)
  })

  it('pins the validated address and reports an observed HTTP error without cookies', async () => {
    reply(503, { 'retry-after': '30', 'set-cookie': 'private-session' })
    const result = await checkPublicHttp('example.com')
    expect(result.hops[0]).toMatchObject({ status: 503, headers: { 'retry-after': '30' } })
    expect(result.hops[0].headers).not.toHaveProperty('set-cookie')
    expect(mocks.request.mock.calls[0][0]).toMatchObject({ hostname: '93.184.216.34', servername: 'example.com', method: 'HEAD', rejectUnauthorized: true })
  })

  it('resolves and validates each redirect destination independently', async () => {
    reply(301, { location: 'https://www.example.com/' })
    reply(200)
    const result = await checkPublicHttp('example.com')
    expect(mocks.lookup.mock.calls.map(call => call[0])).toEqual(['example.com','www.example.com'])
    expect(result.hops.map(hop => hop.status)).toEqual([301, 200])
    expect(result.finalOrigin).toBe('https://www.example.com')
  })

  it('does not open a socket when a DNS answer is private', async () => {
    mocks.lookup.mockResolvedValueOnce([{ address: '10.0.0.1', family: 4 }])
    expect(await checkPublicHttp('example.com')).toMatchObject({ error: 'BLOCKED_ADDRESS', hops: [] })
    expect(mocks.request).not.toHaveBeenCalled()
  })

  it('reports invalid certificates without retrying with TLS validation disabled', async () => {
    mocks.request.mockImplementationOnce(() => {
      const req = new EventEmitter() as EventEmitter & { end: () => void }
      req.end = () => req.emit('error', Object.assign(new Error('Invalid hostname'), { code: 'ERR_TLS_CERT_ALTNAME_INVALID' }))
      return req
    })
    expect(await checkPublicHttp('example.com')).toMatchObject({ error: 'ERR_TLS_CERT_ALTNAME_INVALID' })
    expect(mocks.request).toHaveBeenCalledTimes(1)
  })
})
