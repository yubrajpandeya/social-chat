import { afterEach, describe, expect, it, vi } from 'vitest'
import { getWhmcsConfig, getWhmcsCustomer, whmcsAccount, whmcsTickets, cleanTicketDraft, type WhmcsGrant } from './whmcs'

const portal = new URL('https://whmcs.example.test/')
const config = { endpoint: new URL('includes/api.php', portal), portal, identifier: 'test-id', secret: 'test-secret' }
const grant: WhmcsGrant = { id: 'grant', client_id: '12', scopes: ['account','services','domains','invoices','tickets'],
  verified_at: new Date().toISOString(), expires_at: new Date(Date.now() + 600_000).toISOString(), revoked_at: null }

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
})

describe('verified WHMCS customer gateway', () => {
  it('resolves credentials only for the configured workspace', () => {
    vi.stubEnv('WHMCS_WORKSPACE_ID', 'workspace-a')
    vi.stubEnv('WHMCS_API_IDENTIFIER', 'identifier')
    vi.stubEnv('WHMCS_API_SECRET', 'secret')
    vi.stubEnv('WHMCS_BASE_URL', 'https://whmcs.example.test/clientarea/')
    expect(getWhmcsConfig('workspace-b')).toBeNull()
    expect(getWhmcsConfig('workspace-a')?.endpoint.href).toBe('https://whmcs.example.test/clientarea/includes/api.php')
  })

  it('returns sanitized records that are owned by the grant client', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, options) => {
      const body = options?.body as URLSearchParams
      expect(options?.redirect).toBe('error')
      expect(body.has('email')).toBe(false)
      expect(body.get('userid') ?? body.get('clientid')).toBe('12')
      const response = {
        GetClientsDetails: { client: { id: 12, email: 'ada@example.test', fullname: 'Ada Example', status: 'Active' } },
        GetClientsProducts: { products: { product: [
          { id: 1, clientid: 12, name: 'Hosting', status: 'Active', password: 'private-password' },
          { id: 2, clientid: 13, name: 'Other customer' },
        ] } },
        GetClientsDomains: { domains: { domain: [] } },
        GetTickets: { tickets: { ticket: [] } },
        GetInvoices: { invoices: { invoice: [
          { id: 45, userid: 12, total: '30.00', currencycode: 'NPR', status: 'Unpaid' },
          { id: 46, userid: 13, total: '12.00', status: 'Unpaid' },
        ] } },
      }[body.get('action') ?? '']
      return Response.json({ result: 'success', ...response })
    })
    const result = await getWhmcsCustomer(config, grant)
    expect(result.account?.email).toBe('a***@example.test')
    expect(result.services).toEqual([{ id: '1', name: 'Hosting', status: 'Active', domain: '', renewal: '' }])
    expect(result.invoices).toEqual([{ id: '45', status: 'Unpaid', total: '30.00', currency: 'NPR', due: '' }])
    expect(JSON.stringify(result)).not.toContain('private-password')
    expect(fetch).toHaveBeenCalledTimes(5)
  })

  it('rejects expired and unauthorized scopes before accessing WHMCS', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch')
    await expect(whmcsAccount(config, { ...grant, expires_at: new Date(0).toISOString() })).rejects.toThrow('permission')
    await expect(whmcsTickets(config, { ...grant, scopes: ['account'] })).rejects.toThrow('permission')
    expect(fetch).not.toHaveBeenCalled()
  })

  it('rejects cross-account exact-ID lookups', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(Response.json({ result: 'success', client: { id: 13 } }))
      .mockResolvedValueOnce(Response.json({ result: 'success', ticketid: '17', userid: '13', tid: 'secret' }))
    await expect(whmcsAccount(config, grant)).rejects.toThrow('mismatch')
    await expect(whmcsTickets(config, grant, '17')).resolves.toEqual([])
    expect(fetch).toHaveBeenCalledTimes(2)
  })

  it('rejects credentials and malformed record IDs from ticket proposals', () => {
    expect(cleanTicketDraft({ action: 'ticket.create', subject: 'Server issue', department: 'technical', description: 'password: abc123' })).toBeNull()
    expect(cleanTicketDraft({ action: 'ticket.reply', ticketId: '1 OR 1', description: 'follow-up' })).toBeNull()
  })
})
