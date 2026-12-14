import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { gatewayCredit, gatewayInvoice, gatewayInvoices } from './whmcs-gateway'
import { getWhmcsConfig, type WhmcsGrant } from './whmcs'
import { fixtureChannel, fixtureConversation, fixtureExpiry, fixtureWorkspace } from './whmcs-addon.fixture'

const whmcs = 'https://portal.example.test'
const grantId = 'e1'.repeat(32)
const invoice = { invoice_id: 51, invoice_number: 'INV-51', status: 'Unpaid', due_on: '2026-12-05', total: '100.00',
  currency: 'NPR', url: `${whmcs}/viewinvoice.php?id=51`, balance: '17.40', tax: '2.60', tax2: '0.00',
  subtotal: '97.40', credit: '15.00', paid_at: null, items: [{ description: 'Hosting', amount: '100.00' }] }
const makeGrant = (): WhmcsGrant => ({ id: 'local-session', account_id: fixtureWorkspace, channel_id: fixtureChannel,
  conversation_id: fixtureConversation, client_id: '41', addon_user_id: '42', scopes: ['invoices'], addon_grant_id: grantId,
  verified_at: new Date().toISOString(), expires_at: fixtureExpiry(), revoked_at: null, token: 'd3'.repeat(32) })

function upstream(result: object, scopes = ['invoices:read']) {
  return vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const headers = new Headers(init?.headers)
    expect(headers.get('x-bisup-workspace')).toBe(fixtureWorkspace)
    expect(headers.get('x-bisup-conversation')).toBe(fixtureConversation)
    expect(headers.get('x-bisup-signature')).toMatch(/^[a-f0-9]{64}$/)
    const path = (input as URL).searchParams.get('route')
    return Response.json({ ok: true, data: path?.endsWith('/sessions/validate')
      ? { grant_id: grantId, client_id: 41, user_id: 42, scopes, expires: Math.floor(Date.parse(fixtureExpiry()) / 1000) }
      : result })
  })
}

beforeEach(() => {
  vi.stubEnv('BISUP_WHMCS_GATEWAY_READS', 'true')
  vi.stubEnv('WHMCS_URL', whmcs)
  vi.stubEnv('BISUP_INTEGRATION', 'fixture')
  vi.stubEnv('BISUP_WORKSPACE', fixtureWorkspace)
  vi.stubEnv('BISUP_SECRET', 'eb'.repeat(32))
})
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs() })

describe('WHMCS Management Gateway contract', () => {
  it('revalidates the bound grant and reads the authoritative outstanding amount', async () => {
    const fetch = upstream(invoice)
    const value = await gatewayInvoice(getWhmcsConfig(fixtureWorkspace)!, makeGrant(), '51')
    expect(value).toMatchObject({ total: '100.00', balance: '17.40', credit: '15.00', currency: 'NPR' })
    expect(fetch.mock.calls.map(([url]) => (url as URL).searchParams.get('route'))).toEqual([
      '/api/v1/support/sessions/validate', '/api/v1/support/gateway/v1/invoices/51',
    ])
  })

  it('rejects a response for a different invoice or a non-portal payment link', async () => {
    const fetch = upstream({ ...invoice, url: `${whmcs}/viewinvoice.php?id=52` })
    const config = getWhmcsConfig(fixtureWorkspace)!
    await expect(gatewayInvoice(config, makeGrant(), '51')).rejects.toThrow('Invalid WHMCS Management Gateway response')
    fetch.mockRestore()
    upstream({ ...invoice, url: 'https://redirect.example.test/viewinvoice.php?id=51' })
    await expect(gatewayInvoice(config, makeGrant(), '51')).rejects.toThrow('Invalid WHMCS Management Gateway response')
  })

  it('requires the separately approved credit scope and uses fixed pagination', async () => {
    const readOnly = upstream({ credit: '15.00', currency: 'NPR' })
    const config = getWhmcsConfig(fixtureWorkspace)!
    await expect(gatewayCredit(config, makeGrant())).resolves.toBeNull()
    expect(readOnly).toHaveBeenCalledTimes(1)
    readOnly.mockRestore()
    upstream({ offset: 0, limit: 50, next_offset: 75, items: [invoice] })
    await expect(gatewayInvoices(config, makeGrant(), 'unpaid')).rejects.toThrow('Invalid WHMCS Management Gateway response')
  })
})
