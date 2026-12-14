import { ForbiddenError, UnauthorizedError, requireRole, toErrorResponse } from '@/lib/auth/account'
import { checkRateLimit, rateLimitResponse } from '@/lib/rate-limit'
import { supabaseAdmin } from '@/lib/ai/admin-client'
import { accountScopes, cleanTicketDraft, getWhmcsConfig, getWhmcsCustomer, ticketWritesEnabled, whmcsId } from '@/lib/integrations/whmcs'
import { activeApprovalLink, deliverWhmcsVerificationLink, disconnectVerification, issueVerification, uuid, verificationState,
  type VerificationJob } from '@/lib/integrations/whmcs-verification'
import { confirmTicket, stageTicket } from '@/lib/integrations/whmcs-tickets'
import { deliverSupportText } from '@/lib/ai/support-delivery'
import { ticketPreview } from '@/lib/ai/bisup-account-reply'
import { bisupLanguage, supportCopy } from '@/lib/ai/bisup-language'
import { hasMinRole } from '@/lib/auth/roles'
import { gatewayReadsEnabled, gatewayCredit, gatewayDomain, gatewayInvoice, gatewayInvoices, gatewayService, gatewayTransactions } from '@/lib/integrations/whmcs-gateway'
import { WhmcsAddonError } from '@/lib/integrations/whmcs-addon-client'

type Params = { params: Promise<{ id: string }> }
const respond = (data: object, status = 200) => Response.json(data, { status, headers: { 'Cache-Control': 'no-store' } })

async function handle(request: Request, { params }: Params, write: boolean) {
  try {
    const { supabase, accountId, userId, role } = await requireRole('agent')
    const { id } = await params
    if (!uuid(id)) return respond({ error: 'Conversation not found.' }, 404)
    const config = getWhmcsConfig(accountId)
    if (!config) {
      if (accountId !== process.env.BISUP_WORKSPACE) return respond({ configured: false })
      return respond({ configured: true, available: false, state: 'unavailable', error: 'WHMCS verification is unavailable.' }, write ? 503 : 200)
    }
    const limit = checkRateLimit(`whmcs:${userId}`, { limit: 30, windowMs: 60_000 })
    if (!limit.success) return rateLimitResponse(limit)
    const { data: conv, error } = await supabase.from('conversations').select('id,channel_id,last_inbound_at')
      .eq('account_id', accountId).eq('id', id).maybeSingle()
    if (error) throw error
    if (!conv?.channel_id) return respond({ error: 'Conversation not found.' }, 404)
    const db = supabaseAdmin()
    if (!write) {
      const query = new URL(request.url).searchParams
      const record = query.get('record')
      const { state, grant, challengeExpiresAt, challengeId, linkAvailable, linkDelivery, approvalProcessing } = await verificationState(db, accountId, id)
      if (record) {
        if (!grant || !gatewayReadsEnabled()) return respond({ error: 'Gateway records require a verified conversation and enabled gateway reads.' }, 403)
        const recordId = query.get('recordId')
        const offset = Number(query.get('offset') ?? '0')
        if (!Number.isSafeInteger(offset) || offset < 0 || offset > 10_000 || offset % 50) return respond({ error: 'Invalid page.' }, 400)
        const filter = query.get('filter') ?? 'unpaid'
        if (filter !== 'all' && filter !== 'paid' && filter !== 'unpaid' && filter !== 'overdue') return respond({ error: 'Invalid invoice filter.' }, 400)
        let result: object | null
        if (record === 'invoices') result = await gatewayInvoices(config, grant, filter, offset)
        else if (record === 'credit') result = await gatewayCredit(config, grant)
        else if (record === 'transactions') result = await gatewayTransactions(config, grant, offset)
        else if (whmcsId(recordId) && record === 'invoice') result = await gatewayInvoice(config, grant, recordId)
        else if (whmcsId(recordId) && record === 'domain') result = await gatewayDomain(config, grant, recordId)
        else if (whmcsId(recordId) && record === 'service') result = await gatewayService(config, grant, recordId)
        else return respond({ error: 'Unsupported or invalid record request.' }, 400)
        if (!result) return respond({ error: 'The customer’s grant does not include this record.' }, 403)
        const current = await verificationState(db, accountId, id)
        if (current.grant?.id !== grant.id) return respond({ error: 'The verification changed while loading this record.' }, 409)
        return respond({ result })
      }
      if (!grant) return respond({ configured: true, available: true, state, challengeExpiresAt, challengeId, linkAvailable, linkDelivery, approvalProcessing })
      const details = query.has('details')
      const customer = details ? await getWhmcsCustomer(config, grant) : undefined
      const current = await verificationState(db, accountId, id)
      if (current.grant?.id !== grant.id) return respond({ configured: true, available: true, state: current.state })
      if (customer && !grant.scopes.every(scope => current.grant?.scopes.includes(scope))) {
        return respond({ error: 'WHMCS permissions changed. Refresh and try again.' }, 409)
      }
      const { data: action, error: actionError } = await db.from('whmcs_action_requests').select('id,state,expires_at')
        .eq('conversation_id', id).eq('session_id', grant.id).in('state', ['collecting','draft','submitting','review'])
        .order('created_at', { ascending: false }).limit(1).maybeSingle()
      if (actionError) throw actionError
      const admin = URL.parse(process.env.WHMCS_ADMIN_BASE_URL ?? '')
      let adminUrl
      if (hasMinRole(role, 'admin') && current.grant.scopes.includes('account') && admin?.origin === config.portal.origin &&
          !admin.username && !admin.password && !admin.hash && !admin.search) {
        admin.pathname = admin.pathname.replace(/\/+$/, '') + '/'
        const target = new URL('clientssummary.php', admin)
        target.searchParams.set('userid', grant.client_id)
        adminUrl = target.href
      }
      const writes = ticketWritesEnabled(config)
      return respond({ configured: true, available: true, state, verifiedAt: current.grant.verified_at, expiresAt: current.grant.expires_at,
        customer, adminUrl, action: writes ? action : null, clientId: current.grant.client_id, gatewayReads: gatewayReadsEnabled(),
        recordScopes: accountScopes.filter(scope => current.grant?.scopes.includes(scope)),
        canCreateTicket: writes && current.grant.scopes.includes('ticket.create') })
    }

    const body = await request.json().catch(() => null)
    if (!body || typeof body !== 'object') return respond({ error: 'Invalid request.' }, 400)
    if (['copy-link','cancel-link','send-link'].includes(body.action) && !uuid(body.challengeId)) {
      return respond({ error: 'Invalid verification request.' }, 400)
    }
    if (body.action === 'copy-link') {
      const link = await activeApprovalLink(db, config, id, body.challengeId)
      return link ? respond({ link }) : respond({ error: 'This approval link is no longer available.' }, 409)
    }
    if (body.action === 'cancel-link') {
      const { data, error } = await db.rpc('cancel_pending_whmcs_link', { p_account: accountId, p_conversation: id, p_job: body.challengeId })
      if (error) throw error
      return data ? respond({ configured: true, available: true, state: 'revoked' })
        : respond({ error: 'The approval request changed or is currently processing. Refresh its status.' }, 409)
    }
    if (body.action === 'disconnect') {
      if (!await disconnectVerification(db, config, id)) return respond({ error: 'WHMCS could not confirm disconnection.' }, 503)
      return respond({ configured: true, state: 'revoked' })
    }
    if (['ticket-preview','ticket-submit'].includes(body.action) && !ticketWritesEnabled(config)) {
      return respond({ error: 'WHMCS ticket writes are disabled.' }, 403)
    }
    const recent = await db.from('messages').select('id,created_at,content_text')
      .eq('conversation_id', id).eq('sender_type', 'customer').eq('is_historical', false)
      .order('created_at', { ascending: false }).limit(1).maybeSingle()
    if (recent.error) throw recent.error
    if (!recent.data) return respond({ error: 'Wait for a customer message before sending a WHMCS request.' }, 409)
    const send = (reply: string) => deliverSupportText(db, { accountId, channelId: conv.channel_id, conversationId: id,
      receivedAt: recent.data!.created_at, reply, aiGenerated: false })
    const language = bisupLanguage(recent.data.content_text ?? '')
    if (body.action === 'send-link') {
      if (!uuid(body.requestId)) return respond({ error: 'Invalid send request.' }, 400)
      const { data, error } = await db.rpc('claim_manual_whmcs_link', { p_account: accountId, p_conversation: id,
        p_job: body.challengeId, p_request: body.requestId, p_inbound_at: recent.data.created_at })
      if (error) throw error
      const job = data?.[0] as VerificationJob | undefined
      if (!job) return respond({ error: 'This link is unavailable or in use. Refresh its status before trying again.' }, 409)
      const result = await deliverWhmcsVerificationLink(db, config, job)
      return respond({ configured: true, available: true, ...result })
    }
    if (body.action === 'verify' || body.action === 'generate-link') {
      const scope = accountScopes.find(allowed => allowed === body.scope)
      if (body.scope !== undefined && body.scope !== 'all' && !scope) {
        return respond({ error: 'Invalid approval scope.' }, 400)
      }
      const current = await verificationState(db, accountId, id)
      if ((current.state === 'unavailable' && !current.retryableChallenge) ||
          (current.grant && !await disconnectVerification(db, config, id))) {
        return respond({ error: 'Verification is temporarily unavailable.' }, 503)
      }
      const result = await issueVerification(db, config, { conversationId: id, inboundAt: recent.data.created_at,
        language, scope, manual: body.action === 'generate-link' })
      if (result.state === 'unavailable' && !result.linkDelivery) {
        return respond({ error: 'Verification is temporarily unavailable.' }, 503)
      }
      return respond({ configured: true, available: true, ...result }, result.state === 'pending' && result.linkDelivery !== 'sent' ? 202 : 200)
    }
    if (body.action === 'ticket-preview') {
      const draft = cleanTicketDraft(body.draft)
      if (!draft) return respond({ error: 'Provide valid ticket details without credentials.' }, 400)
      const requestId = await stageTicket(db, accountId, id, draft)
      if (!requestId) return respond({ error: 'The verified account or ticket target is unavailable.' }, 409)
      await send(ticketPreview(draft, requestId, language))
      return respond({ sent: true })
    }
    if (body.action === 'ticket-submit' && uuid(body.requestId)) {
      const confirmation = await db.from('messages').select('id').eq('conversation_id', id).eq('sender_type', 'customer')
        .eq('is_historical', false).is('meta_deleted_at', null).ilike('content_text', 'CONFIRM ' + body.requestId)
        .order('created_at', { ascending: false }).limit(1).maybeSingle()
      if (confirmation.error) throw confirmation.error
      if (!confirmation.data) return respond({ error: 'The customer’s confirmation has not been received.' }, 409)
      const ticket = await confirmTicket(db, accountId, id, body.requestId, confirmation.data.id, false)
      if (!ticket) return respond({ error: 'This confirmation has expired or already been processed.' }, 409)
      const { grant } = await verificationState(db, accountId, id)
      if (!grant || !grant.scopes.includes(ticket.action) || grant.id !== ticket.grantId) return respond({ submitted: true })
      const notice = ticket.action === 'ticket.create' ? supportCopy(language).ticketCreated : supportCopy(language).ticketReplied
      try {
        await send(notice + ' #' + ticket.number + '\n' + ticket.url)
      } catch {
        return respond({ submitted: true, number: ticket.number, deliveryNeedsReview: true })
      }
      return respond({ submitted: true, number: ticket.number })
    }
    return respond({ error: 'Unsupported WHMCS action.' }, 400)
  } catch (error) {
    if (error instanceof UnauthorizedError || error instanceof ForbiddenError) return toErrorResponse(error)
    if (error instanceof WhmcsAddonError && error.status === 404) return respond({ error: 'The WHMCS record or capability is unavailable.' }, 404)
    if (error instanceof WhmcsAddonError && error.status === 403) return respond({ error: 'WHMCS did not authorize this record.' }, 403)
    console.error('[whmcs conversation] operation could not be completed')
    return respond({ error: 'WHMCS could not complete the request. Check the conversation before retrying.' }, 502)
  }
}

export function GET(request: Request, params: Params) {
  return handle(request, params, false)
}

export function POST(request: Request, params: Params) {
  return handle(request, params, true)
}
