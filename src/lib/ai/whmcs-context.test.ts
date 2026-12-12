import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'

const h = vi.hoisted(() => ({ config: vi.fn(), customer: vi.fn() }))
vi.mock('@/lib/integrations/whmcs', () => ({ getWhmcsConfig: h.config, lookupWhmcsCustomer: h.customer }))
import { loadVerifiedWhmcsContext } from './whmcs-context'

const from = vi.fn()
const db = { from } as unknown as SupabaseClient

beforeEach(() => {
  h.config.mockReturnValue({ endpoint: 'valid' })
})

describe('verified WHMCS draft context', () => {
  it('skips lookups for a workspace outside the WHMCS configuration', async () => {
    h.config.mockReturnValue(null)
    expect(await loadVerifiedWhmcsContext(db, 'other-workspace', 'contact')).toBeUndefined()
    expect(from).not.toHaveBeenCalled()
    expect(h.customer).not.toHaveBeenCalled()
  })

  it('checks the conversation contact in the same workspace and minimizes account facts', async () => {
    const query = {
      select: vi.fn(() => query), eq: vi.fn(() => query),
      maybeSingle: async () => ({ data: { email: 'verified@example.test' }, error: null }),
    }
    from.mockReturnValue(query)
    h.customer.mockResolvedValue({ id: 'private-id', name: 'Private Name', status: 'Active',
      services: [{ id: 'private-service', name: 'Shared hosting', status: 'Active', domain: 'private.example.test' }],
      domains: [], invoices: [],
    })

    const context = await loadVerifiedWhmcsContext(db, 'workspace', 'conversation-contact')
    expect(query.eq.mock.calls).toEqual([['account_id', 'workspace'], ['id', 'conversation-contact']])
    expect(h.customer).toHaveBeenCalledWith({ endpoint: 'valid' }, 'verified@example.test')
    expect(context).toContain('Shared hosting')
    expect(context).not.toMatch(/private|verified|example\.test/i)
  })
})
