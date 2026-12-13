import { afterEach, describe, expect, it, vi } from 'vitest'
import { getWhmcsAddonConfig } from './whmcs-addon-client'
import { cleanTicketDraft, getWhmcsConfig, mapWhmcsScopes, submitWhmcsTicket, ticketWritesEnabled, validateWhmcsGrant, whmcsAccount,
  whmcsServices, whmcsTickets, type WhmcsGrant } from './whmcs'
import { fixtureChannel, fixtureContract, fixtureConversation, fixtureExpiry, fixtureIdentity, fixtureWorkspace } from './whmcs-addon.fixture'

const env = { WHMCS_URL: 'https://whmcs.example.test', BISUP_WORKSPACE: fixtureWorkspace,
  BISUP_INTEGRATION: 'fixture', BISUP_SECRET: 'a5'.repeat(32) }
const config = { addon: getWhmcsAddonConfig(fixtureWorkspace, env)!, portal: new URL(env.WHMCS_URL), contract: fixtureContract }
const grant: WhmcsGrant = { id: 'grant', account_id: fixtureWorkspace, channel_id: fixtureChannel, conversation_id: fixtureConversation,
  client_id: '12', addon_user_id: '21', token: 'e7'.repeat(32), scopes: ['account','services','tickets','ticket.create','ticket.reply'],
  verified_at: new Date().toISOString(), expires_at: fixtureExpiry(), revoked_at: null }
const ok = (data: object) => Response.json({ ok: true, data })
const valid = (identity = fixtureIdentity()) => ok({ fixture_session: { status: 'valid', ...identity } })
const service = (id: string, client = '12') => ({ id, client, name: 'Hosting', status: 'Active', domain: '', renewal: '' })
const pathOf = (url: unknown) => (url as URL).searchParams.get('route')

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs() })

describe('verified WHMCS addon gateway', () => {
  it('selects the installed read-only codec and keeps writes off even with the flag set', () => {
    for (const [k,v] of Object.entries(env)) vi.stubEnv(k,v)
    vi.stubEnv('BISUP_WHMCS_TICKET_WRITES', 'true')
    expect(getWhmcsConfig(fixtureWorkspace)?.contract).toBeTruthy()
    expect(ticketWritesEnabled(getWhmcsConfig(fixtureWorkspace)!)).toBe(false)
  })

  it('maps known permissions and never expands delegated grants', async () => {
    expect(mapWhmcsScopes(config, ['account:read','tickets:read','undocumented','services'])).toEqual(['account','tickets'])
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(valid(fixtureIdentity(['account:read','invoices:read'])))
    await expect(validateWhmcsGrant(config, grant)).resolves.toMatchObject({ state: 'valid', scopes: ['account'] })
    expect(pathOf(fetch.mock.calls[0][0])).toBe('/api/v1/support/sessions/validate')
    expect(new Headers(fetch.mock.calls[0][1]?.headers).get('X-Bisup-Conversation')).toBe(fixtureConversation)
  })

  it('filters records by owner and signs the full pagination path', async () => {
    const fetch = vi.spyOn(globalThis,'fetch')
      .mockResolvedValueOnce(valid())
      .mockResolvedValueOnce(ok({ fixture_records: [service('1'), service('2','13')], fixture_next: '/api/v1/support/services/page/50' }))
      .mockResolvedValueOnce(ok({ fixture_records: [service('3')] }))
    await expect(whmcsServices(config, grant)).resolves.toMatchObject([{ id: '1' },{ id: '3' }])
    expect(fetch.mock.calls.map(([url]) => pathOf(url))).toEqual([
      '/api/v1/support/sessions/validate','/api/v1/support/services','/api/v1/support/services/page/50',
    ])
    expect(fetch.mock.calls.every(([,init]) => new Headers(init?.headers).get('X-Bisup-Grant') === grant.token)).toBe(true)
  })

  it('rejects cross-endpoint pagination and cross-client detail data', async () => {
    vi.spyOn(globalThis,'fetch')
      .mockResolvedValueOnce(valid())
      .mockResolvedValueOnce(ok({ fixture_records: [], fixture_next: '/api/v1/support/invoices/page/50' }))
      .mockResolvedValueOnce(valid())
      .mockResolvedValueOnce(ok({ fixture_record: { id: '19', client: '13', number: '888', subject: 'Other', status: 'Open' } }))
    await expect(whmcsServices(config, grant)).rejects.toThrow('pagination')
    await expect(whmcsTickets(config, grant, '19')).resolves.toEqual([])
  })

  it('masks authorized account email and blocks revocation, expiry, identity changes, and validation failures', async () => {
    const fetch = vi.spyOn(globalThis,'fetch')
      .mockResolvedValueOnce(valid())
      .mockResolvedValueOnce(ok({ fixture_record: { id: '12', client: '12', name: 'Fixture', email: 'ada@example.test', status: 'Active' } }))
      .mockResolvedValueOnce(ok({ fixture_session: { status: 'revoked' } }))
      .mockResolvedValueOnce(valid({ ...fixtureIdentity(), client: '99' }))
      .mockRejectedValueOnce(new Error('unavailable'))
    expect((await whmcsAccount(config, grant)).email).toBe('a***@example.test')
    await expect(whmcsAccount(config, grant)).rejects.toThrow('permission')
    await expect(whmcsAccount(config, grant)).rejects.toThrow('permission')
    await expect(whmcsAccount(config, grant)).rejects.toThrow('could not complete')
    await expect(whmcsAccount(config, { ...grant, expires_at: new Date(0).toISOString() })).rejects.toThrow('permission')
    await expect(whmcsAccount(config, { ...grant, account_id: fixtureChannel })).rejects.toThrow('permission')
    expect(fetch).toHaveBeenCalledTimes(5)
  })

  it('keeps ticket writes disabled by default, and only posts a stable request key when enabled', async () => {
    vi.stubEnv('BISUP_WHMCS_TICKET_WRITES','')
    vi.stubEnv('WHMCS_DEPARTMENT_TECHNICAL','3')
    const draft = { action: 'ticket.create', department: 'technical', subject: 'Service down', description: 'Returns 503' } as const
    const fetch = vi.spyOn(globalThis,'fetch')
    await expect(submitWhmcsTicket(config, grant, draft, 'request-1')).rejects.toThrow('unavailable')
    expect(fetch).not.toHaveBeenCalled()
    vi.stubEnv('BISUP_WHMCS_TICKET_WRITES','true')
    fetch.mockResolvedValueOnce(valid()).mockResolvedValueOnce(ok({ fixture_ticket_result: { id: '27', number: '7621' } }))
    await expect(submitWhmcsTicket(config, grant, draft, 'request-1')).resolves.toEqual({ id: '27', number: '7621' })
    const [url, body] = fetch.mock.calls[1]
    expect(pathOf(url)).toBe('/api/v1/support/tickets')
    expect(JSON.parse(String(body?.body))).toMatchObject({ fixture_idempotency_key: 'request-1' })
    expect(cleanTicketDraft({ ...draft, description: 'PIN: 123456' })).toBeNull()
  })

  it('requires an owned ticket before signing an explicitly confirmed reply', async () => {
    vi.stubEnv('BISUP_WHMCS_TICKET_WRITES','true')
    const ticket = { id: '27', client: '12', number: '7621', title: '', subject: 'Service down', status: 'Open' }
    const draft = { action: 'ticket.reply', ticketId: '27', description: 'The issue persists' } as const
    const fetch = vi.spyOn(globalThis,'fetch')
      .mockResolvedValueOnce(valid()).mockResolvedValueOnce(valid())
      .mockResolvedValueOnce(ok({ fixture_record: { ...ticket, client: '13' } }))
      .mockResolvedValueOnce(valid()).mockResolvedValueOnce(valid())
      .mockResolvedValueOnce(ok({ fixture_record: ticket }))
      .mockResolvedValueOnce(ok({ fixture_ticket_result: { id: '27', number: '7621' } }))
    await expect(submitWhmcsTicket(config, grant, draft, 'reply-request')).rejects.toThrow('unavailable')
    expect(fetch.mock.calls.every(([uri]) => !pathOf(uri)?.endsWith('/replies'))).toBe(true)
    await expect(submitWhmcsTicket(config, grant, draft, 'reply-request')).resolves.toEqual({ id: '27', number: '7621' })
    const [uri, init] = fetch.mock.calls.at(-1)!
    expect(pathOf(uri)).toBe('/api/v1/support/tickets/27/replies')
    expect(JSON.parse(String(init?.body))).toMatchObject({ fixture_idempotency_key: 'reply-request' })
  })
})
