import type { SupabaseClient } from '@supabase/supabase-js'
import { getWhmcsConfig, lookupWhmcsCustomer } from '@/lib/integrations/whmcs'

/** Only used for agent-reviewed drafts after the agent verifies the conversation customer. */
export async function loadVerifiedWhmcsContext(db: SupabaseClient, accountId: string, contactId: string): Promise<string | undefined> {
  const config = getWhmcsConfig(accountId)
  if (!config) return
  const { data: contact, error } = await db.from('contacts').select('email')
    .eq('account_id', accountId).eq('id', contactId).maybeSingle()
  if (error || !contact?.email?.trim()) return
  const customer = await lookupWhmcsCustomer(config, contact.email.trim())
  if (!customer) return
  // Omit contact details, customer IDs, domain names and invoice identifiers from model input.
  return JSON.stringify({
    status: customer.status,
    services: customer.services.map(({ name, status, renewal }) => ({ name, status, renewal })),
    domains: customer.domains.map(({ status, renewal }) => ({ status, renewal })),
    invoices: customer.invoices.map(({ status, due, total, currency }) => ({ status, due, total, currency })),
  })
}
