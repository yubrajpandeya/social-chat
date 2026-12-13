import { afterEach, describe, expect, it, vi } from 'vitest'
import { installedWhmcsContract } from './whmcs-addon-contract'
import { getWhmcsConfig, validateWhmcsGrant, whmcsAccount, whmcsServices, whmcsTickets, type WhmcsGrant } from './whmcs'

const workspace = '00000000-0000-4000-8000-000000000101'
const conversation = '00000000-0000-4000-8000-000000000102'
const channel = '00000000-0000-4000-8000-000000000103'
const challengeId = '9e'.repeat(32)
const grantId = '5c'.repeat(32)
const token = '1b'.repeat(32)
const expires = () => Math.floor(Date.now() / 1000) + 1200
const valid = (scopes = ['account:read','services:read','tickets:read']) =>
  ({ grant_id: grantId, client_id: 12, user_id: 21, scopes, expires: expires() })
const ok = (data: object) => Response.json({ ok: true, data })
const fault = (status: number, error: string) => Response.json({ ok: false, error }, { status })
const route = (uri: unknown) => (uri as URL).searchParams.get('route')

function setup() {
  vi.stubEnv('BISUP_WORKSPACE', workspace)
  vi.stubEnv('BISUP_INTEGRATION', 'bisup-chat')
  vi.stubEnv('BISUP_SECRET', '4a'.repeat(32))
  vi.stubEnv('WHMCS_URL', 'https://portal.example.test')
  const grant: WhmcsGrant = { id: 'local-grant', account_id: workspace, channel_id: channel, conversation_id: conversation,
    client_id: '12', addon_user_id: '21', addon_grant_id: grantId, token, scopes: ['account','services','tickets'],
    verified_at: new Date().toISOString(), expires_at: new Date(expires() * 1000).toISOString(), revoked_at: null }
  return { grant, config: getWhmcsConfig(workspace)! }
}

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs() })

describe('installed RC and Secure Link v3 wire-format decoders', () => {
  const codec = installedWhmcsContract()

  it('normalizes the timestamp, numeric IDs, challenge status, and revocation marker', () => {
    const now = 1797120000
    const link = 'https://portal.example.test/index.php?m=bisup_support&challenge=' + challengeId
    expect(codec.challenge({ challenge_id: challengeId, verification_url: link, expires: now })).toEqual({
      id: challengeId, approvalUrl: link, expiresAt: new Date(now * 1000).toISOString(),
    })
    expect(codec.challengeState({ status: 'pending' })).toBe('pending')
    expect(codec.challengeState({ status: 'approved' })).toBe('approved')
    expect(codec.challengeState({ status: 'cancelled' })).toBe('declined')
    expect(codec.challengeState({ status: 'expired' })).toBe('expired')
    expect(codec.grant({ ...valid(['tickets:read']), expires: now, grant_token: token })).toEqual({
      grantId, userId: '21', clientId: '12', scopes: ['tickets:read'], token, expiresAt: new Date(now * 1000).toISOString(),
    })
    expect(codec.session(valid())).toMatchObject({ state: 'valid', identity: { grantId, userId: '21', clientId: '12' } })
    expect(codec.revocation({ revoked: true })).toBe(true)
    expect(codec.revocation({ revoked: 'true' })).toBe(false)
  })

  it('rejects malformed shapes, timestamps, grants and undocumented scopes', () => {
    expect(() => codec.challenge({ reference: challengeId, approval: '', expiry: expires() })).toThrow()
    expect(() => codec.challenge({ challenge_id: challengeId, verification_url: 'https://portal.example.test', expires: '2000' })).toThrow()
    expect(() => codec.challengeState({ status: 'declined' })).toThrow()
    expect(() => codec.grant({ ...valid(), grant_token: 'not-a-token' })).toThrow()
    expect(() => codec.session({ ...valid(), grant_id: null })).toThrow()
    expect(() => codec.session({ ...valid(), scopes: ['unsupported:read'] })).toThrow()
    expect(() => codec.records({ client_id: 12, display_name: 'Demo', masked_email: 'a@example.test', status: 'Active' }, 'account', true, 0)).toThrow()
  })

  it('decodes modeled fields only for account, services, domains, invoices and tickets', () => {
    expect(codec.records({ client_id: 12, display_name: 'Demo', masked_email: 'd***@***', status: null }, 'account', true, 0).items).toEqual([
      { clientId: '12', record: { id: '12', name: 'Demo', email: 'd***@***', status: '' } },
    ])
    expect(codec.records({ id: '42', domain: 'example.test', name: 'Hosting', status: 'Active', nextduedate: '0000-00-00' },
      'services', true, 0).items[0]).toEqual({
      clientId: null, record: { id: '42', domain: 'example.test', name: 'Hosting', status: 'Active', renewal: '' },
    })
    expect(codec.records({ items: [{ id: 43, domainname: 'example.test', expirydate: '2027-02-28', status: 'Active' }], offset: 0, limit: 50 },
      'domains', false, 0).items[0].record).toMatchObject({ id: '43', renewal: '2027-02-28' })
    expect(codec.records({ invoiceid: 44, total: '100.00', currency: 'NPR', duedate: '2026-12-12', status: 'Unpaid',
      url: 'https://portal.example.test/viewinvoice.php?id=44' }, 'invoices', true, 0).items[0].record).toEqual(
      { id: '44', total: '100.00', currency: 'NPR', due: '2026-12-12', status: 'Unpaid' },
    )
    expect(codec.records({ ticketid: '55', tid: '9282', subject: 'Help', status: 'Open', replies: [{ message: 'Private ticket reply' }] },
      'tickets', true, 0).items[0].record).toEqual({ id: '55', number: '9282', subject: 'Help', status: 'Open' })
    expect(() => codec.records({ invoiceid: 44, total: 'NaN', currency: 'NPR' }, 'invoices', true, 0)).toThrow()
  })

  it('derives the next signed path from full pages and checks the offset', () => {
    const items = Array.from({ length: 50 }, (_, i) => ({ id: i + 1, status: 'Active' }))
    expect(codec.records({ items, offset: 50, limit: 50 }, 'services', false, 50).nextPath).toBe('/api/v1/support/services/page/100')
    expect(codec.records({ items: [], offset: 50, limit: 50 }, 'services', false, 50).nextPath).toBeNull()
    expect(() => codec.records({ items, offset: 0, limit: 50 }, 'services', false, 50)).toThrow()
  })
})

describe('production request and authorization boundary', () => {
  it('follows RC page routes under the same validated grant and conversation', async () => {
    const { config, grant } = setup()
    const items = Array.from({ length: 50 }, (_, i) => ({ id: i + 1, name: 'Hosting', status: 'Active' }))
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(ok(valid()))
      .mockResolvedValueOnce(ok({ items, offset: 0, limit: 50 }))
      .mockResolvedValueOnce(ok({ items: [{ id: 51, name: 'Hosting' }], offset: 50, limit: 50 }))
    const services = await whmcsServices(config, grant)
    expect(services.map(service => service.id)).toHaveLength(51)
    expect(services.at(-1)?.id).toBe('51')
    expect(fetch.mock.calls.map(([uri]) => route(uri))).toEqual([
      '/api/v1/support/sessions/validate','/api/v1/support/services','/api/v1/support/services/page/50',
    ])
    expect(fetch.mock.calls.every(([, init]) => {
      const headers = new Headers(init?.headers)
      return headers.get('X-Bisup-Conversation') === conversation && headers.get('X-Bisup-Grant') === token
    })).toBe(true)
  })

  it('ends invalid grants, distinguishes transport auth faults, and rejects a different bound grant', async () => {
    const { config, grant } = setup()
    const fetch = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(fault(401,'invalid_grant'))
      .mockResolvedValueOnce(fault(403,'permissions_changed'))
      .mockResolvedValueOnce(fault(401,'unauthorized'))
      .mockResolvedValueOnce(ok({ ...valid(), grant_id: '7d'.repeat(32) }))
    await expect(validateWhmcsGrant(config, grant)).resolves.toEqual({ state: 'revoked' })
    await expect(validateWhmcsGrant(config, grant)).resolves.toEqual({ state: 'revoked' })
    await expect(validateWhmcsGrant(config, grant)).rejects.toMatchObject({ status: 401 })
    await expect(validateWhmcsGrant(config, grant)).resolves.toEqual({ state: 'revoked' })
    expect(fetch).toHaveBeenCalledTimes(4)
  })

  it('denies missing live scopes, cross-account summaries and inaccessible ticket details', async () => {
    const { config, grant } = setup()
    const fetch = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(ok(valid(['tickets:read'])))
      .mockResolvedValueOnce(ok(valid()))
      .mockResolvedValueOnce(ok({ client_id: 13, display_name: 'Other', masked_email: 'o***@***', status: 'Active' }))
      .mockResolvedValueOnce(ok(valid()))
      .mockResolvedValueOnce(fault(404,'not_found'))
    await expect(whmcsAccount(config, grant)).rejects.toThrow('permission')
    expect(fetch).toHaveBeenCalledTimes(1)
    await expect(whmcsAccount(config, grant)).rejects.toThrow('account mismatch')
    await expect(whmcsTickets(config, grant, '55')).resolves.toEqual([])
  })
})
