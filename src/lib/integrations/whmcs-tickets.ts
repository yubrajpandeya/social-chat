import type { SupabaseClient } from '@supabase/supabase-js'
import { cleanTicketDraft, getWhmcsConfig, submitWhmcsTicket, ticketWritesEnabled, validateTicketTarget, type TicketDraft } from './whmcs'
import { verificationState } from './whmcs-verification'

export async function stageTicket(db: SupabaseClient, accountId: string, conversationId: string, draft: TicketDraft) {
  const config = getWhmcsConfig(accountId)
  if (!config || !ticketWritesEnabled(config)) return null
  const { grant } = await verificationState(db, accountId, conversationId)
  if (!grant || !await validateTicketTarget(config, grant, draft)) return null
  const { data, error } = await db.rpc('stage_whmcs_ticket', { p_account: accountId, p_conversation: conversationId,
    p_session: grant.id, p_action: draft.action, p_payload: draft })
  if (error) throw error
  return typeof data === 'string' ? data : null
}

export async function confirmTicket(db: SupabaseClient, accountId: string, conversationId: string,
  requestId: string, messageId: string, automated: boolean) {
  const config = getWhmcsConfig(accountId)
  if (!config || !ticketWritesEnabled(config)) return null
  const before = await verificationState(db, accountId, conversationId)
  if (!before.grant) return null
  const claim = await db.rpc('claim_whmcs_ticket', { p_account: accountId, p_conversation: conversationId,
    p_request: requestId, p_inbound: messageId, p_automated: automated })
  if (claim.error) throw claim.error
  const action = claim.data?.[0]
  if (!action) return null
  const draft = cleanTicketDraft(action.payload)
  let result: { id: string; number: string } | null = null
  try {
    const { grant } = await verificationState(db, accountId, conversationId)
    if (grant && grant.id === before.grant.id && grant.id === action.session_id && draft) {
      result = await submitWhmcsTicket(config, grant, draft, requestId)
    }
  } catch {
    // Ambiguous writes require staff reconciliation. WHMCS OpenTicket has no idempotency key.
  }
  const { error } = await db.rpc('finish_whmcs_ticket', { p_request: requestId, p_ticket_id: result?.id ?? null, p_number: result?.number ?? null })
  if (error) throw error
  if (!result || !draft) throw new Error('WHMCS ticket requires staff review.')
  return { number: result.number, url: new URL('supporttickets.php', config.portal).href, action: draft.action, grantId: action.session_id }
}
