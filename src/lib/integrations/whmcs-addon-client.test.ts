import { afterEach, describe, expect, it, vi } from 'vitest'
import { getWhmcsAddonConfig, requestWhmcsAddon, signWhmcsAddonRequest } from './whmcs-addon-client'

const workspace = '899e392a-c754-4ed1-ad43-6e83eb81dd26'
const conversation = '00000000-0000-4000-8000-000000000001'
const env = {
  WHMCS_URL: 'https://whmcs.example.test',
  BISUP_INTEGRATION: 'bisup-chat',
  BISUP_WORKSPACE: workspace,
  BISUP_SECRET: 'd4'.repeat(32),
}
const grantToken = 'e7'.repeat(32)
const config = getWhmcsAddonConfig(workspace, env)!
const fixture = {
  method: 'POST' as const,
  logicalPath: '/api/v1/support/challenges',
  conversation,
  timestamp: '1797120000',
  nonce: 'a5'.repeat(32),
  grant: '',
  rawBody: '{"channel":"messenger","scopes":["account:read"]}',
}
const vector = '7dfa0ad055c18db71cc65a1bea59e8dccd91daadb72bfc213f6518bfda7a175e'

afterEach(() => vi.restoreAllMocks())

describe('WHMCS addon credentials and BS1 signing', () => {
  it('reads credentials only for the configured workspace and HTTPS endpoint', () => {
    expect(getWhmcsAddonConfig(workspace, env)?.endpoint.href).toBe(
      'https://whmcs.example.test/modules/addons/bisup_support/api.php',
    )
    expect(getWhmcsAddonConfig(conversation, env)).toBeNull()
    expect(getWhmcsAddonConfig(workspace, { ...env, WHMCS_URL: 'http://whmcs.example.test' })).toBeNull()
    expect(getWhmcsAddonConfig(workspace, { ...env, BISUP_SECRET: 'xyz' })).toBeNull()
    expect(getWhmcsAddonConfig(workspace, { ...env, BISUP_SECRET: 'abc' })).toBeNull()
  })

  it('matches an independent HMAC test vector with a decoded hexadecimal key', () => {
    expect(signWhmcsAddonRequest(config, fixture)).toBe(vector)
  })

  it.each([
    { method: 'GET' as const },
    { logicalPath: '/api/v1/support/challenges?page=2' },
    { conversation: '00000000-0000-4000-8000-000000000002' },
    { timestamp: '1797120001' },
    { nonce: 'b5'.repeat(32) },
    { grant: 'forged-grant' },
    { rawBody: fixture.rawBody + ' ' },
  ])('changes the signature when a canonical field changes', change => {
    expect(signWhmcsAddonRequest(config, { ...fixture, ...change })).not.toBe(vector)
  })
})

describe('WHMCS addon transport', () => {
  it('signs the encoded route and exact request bytes with a fresh 32-byte nonce', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (...args) => Response.json({ ok: true, data: { accepted: args.length > 0 } }))
    const path = '/api/v1/support/services/page/50'
    await requestWhmcsAddon(config, { method: 'GET', logicalPath: path, conversation, grant: grantToken })
    await requestWhmcsAddon(config, { method: 'POST', logicalPath: fixture.logicalPath, conversation, body: JSON.parse(fixture.rawBody) })

    const [first, second] = fetch.mock.calls
    const headers = new Headers(first[1]?.headers)
    expect((first[0] as URL).searchParams.get('route')).toBe(path)
    expect(headers.get('X-Bisup-Grant')).toBe(grantToken)
    expect(headers.get('X-Bisup-Integration')).toBe('bisup-chat')
    expect(headers.get('X-Bisup-Workspace')).toBe(workspace)
    expect(headers.get('X-Bisup-Conversation')).toBe(conversation)
    const nonce = headers.get('X-Bisup-Nonce')!
    expect(nonce).toMatch(/^[a-f0-9]{64}$/)
    expect(headers.get('X-Bisup-Signature')).toBe(signWhmcsAddonRequest(config, {
      method: 'GET', logicalPath: path, conversation, grant: grantToken, nonce,
      timestamp: headers.get('X-Bisup-Timestamp')!, rawBody: '',
    }))
    expect(first[1]).toMatchObject({ body: undefined, cache: 'no-store', redirect: 'error' })
    const postHeaders = new Headers(second[1]?.headers)
    expect(postHeaders.get('X-Bisup-Nonce')).toMatch(/^[a-f0-9]{64}$/)
    expect(postHeaders.get('X-Bisup-Nonce')).not.toBe(nonce)
    expect(second[1]?.body).toBe(fixture.rawBody)
  })

  it('rejects invalid paths and never retries or exposes an upstream error payload', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      Response.json({ error: 'sensitive response' }, { status: 401 }),
    )
    await expect(requestWhmcsAddon(config, {
      method: 'GET', logicalPath: 'https://invalid.example/api/v1/support/account', conversation,
    })).rejects.toMatchObject({ status: null })
    expect(fetch).not.toHaveBeenCalled()
    await expect(requestWhmcsAddon(config, {
      method: 'POST', logicalPath: fixture.logicalPath, conversation, body: {},
    })).rejects.toMatchObject({
      status: 401, message: 'The WHMCS verification addon could not complete the request.',
    })
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it('lets a synthetic nonce verifier reject a forged signature and replay', async () => {
    let recorded: Request | undefined
    const used = new Set<string>()
    async function verify(request: Request) {
      const nonce = request.headers.get('X-Bisup-Nonce') ?? ''
      const logicalPath = new URL(request.url).searchParams.get('route') ?? ''
      const expected = signWhmcsAddonRequest(config, {
        method: 'POST', logicalPath, conversation: request.headers.get('X-Bisup-Conversation') ?? '',
        timestamp: request.headers.get('X-Bisup-Timestamp') ?? '', nonce,
        grant: request.headers.get('X-Bisup-Grant') ?? '', rawBody: await request.text(),
      })
      if (used.has(nonce) || expected !== request.headers.get('X-Bisup-Signature')) return 401
      used.add(nonce)
      return 200
    }
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      const request = new Request(url, init)
      recorded = request.clone()
      return Response.json({ ok: true, data: {} }, { status: await verify(request) })
    })
    await requestWhmcsAddon(config, { method: 'POST', logicalPath: fixture.logicalPath, conversation, body: {} })
    expect(await verify(recorded!.clone())).toBe(401)
    const forgedHeaders = new Headers(recorded!.headers)
    forgedHeaders.set('X-Bisup-Nonce', '4a'.repeat(32))
    expect(await verify(new Request(recorded!.url, { method: 'POST', headers: forgedHeaders, body: '{}' }))).toBe(401)
  })
})
