import type { SupabaseClient } from '@supabase/supabase-js'
import { verificationState } from '@/lib/integrations/whmcs-verification'
import { loadAiConfig } from './config'
import { bisupChat, bisupConnection, bisupHistoryAvailable, BisupRequestError, reserveBisupRequest } from './providers/bisup-support'
import { deliverSupportText } from './support-delivery'
import { bisupAccountReply } from './bisup-account-reply'
import { runHostingTool } from './hosting-tools'
import { bisupLanguage, type BisupLanguage } from './bisup-language'
import type { SupportChannel } from './support-profile'
import { isSocialKind, socialReplyWindowOpen } from '@/lib/channels/meta-social'

type Job = {
  id: string; account_id: string; conversation_id: string; channel_id: string;
  message_id: string; message_at: string; enqueue_order: number; attempts: number
}
type Db = SupabaseClient
const scope = (job: Job) => ({ conversation_id: job.conversation_id, account_id: job.account_id, channel_id: job.channel_id })

async function finish(db: Db, job: Job, phase: 'done' | 'cancelled', issue_code?: string) {
  const { error } = await db.from('support_provider_jobs').update({ phase, issue_code, finished_at: new Date().toISOString() })
    .eq('id', job.id).in('phase', ['processing','sending'])
  if (error) throw error
}

async function flag(db: Db, jobId: string, code: string) {
  const { error } = await db.rpc('flag_bisup_job', { p_job: jobId, p_code: code })
  if (error) throw error
}

async function runJob(db: Db, job: Job) {
  const { account_id: accountId, channel_id: channelId, conversation_id: conversationId } = job
  const [config, conversation, channel, inbound, mapping, automations] = await Promise.all([
    loadAiConfig(db, accountId),
    db.from('conversations').select('assigned_agent_id, ai_autoreply_disabled, ai_reply_count, status')
      .eq('id', conversationId).eq('account_id', accountId).eq('channel_id', channelId).single(),
    db.from('channels').select('kind,connected,meta_paused_at,meta_disconnected_at').eq('id', channelId).eq('account_id', accountId).single(),
    db.from('messages').select('sender_type,content_type,content_text,is_historical,meta_deleted_at')
      .eq('id', job.message_id).eq('conversation_id', conversationId).single(),
    db.from('support_provider_conversations').select('remote_id,status,language,last_message_at,last_enqueue_order')
      .match(scope(job)).maybeSingle(),
    db.from('automations').select('id').eq('account_id', accountId).eq('is_active', true)
      .in('trigger_type', ['new_message_received','keyword_match']).limit(1),
  ])
  if ([conversation, channel, inbound, mapping, automations].some(result => result.error)) throw new Error('Support job data is unavailable')
  const msg = inbound.data
  const conv = conversation.data
  const ch = channel.data
  const map = mapping.data
  if (!config || config.provider !== 'bisup_support' || !config.autoReplyEnabled || !ch?.connected ||
      ch.meta_paused_at || ch.meta_disconnected_at ||
      ((ch.kind === 'whatsapp' || isSocialKind(ch.kind)) && !socialReplyWindowOpen(job.message_at)) ||
      (ch.kind !== 'whatsapp' && !config.supportProfile?.autoReplyChannels?.includes(ch.kind as SupportChannel)) ||
      !conv || conv.assigned_agent_id || conv.ai_autoreply_disabled || map?.status === 'review' || map?.status === 'handoff' ||
      (conv.status === 'closed' && map?.status !== 'resolved') ||
      !msg || msg.sender_type !== 'customer' || msg.content_type !== 'text' || msg.is_historical || msg.meta_deleted_at ||
      !msg.content_text?.trim() || automations.data?.length) return finish(db, job, 'cancelled', 'ineligible')

  if (map?.last_message_at && (Date.parse(map.last_message_at) > Date.parse(job.message_at) ||
        (Date.parse(map.last_message_at) === Date.parse(job.message_at) && map.last_enqueue_order >= job.enqueue_order))) {
    return flag(db, job.id, 'inbound_out_of_order')
  }

  const message = msg.content_text.trim().slice(0, 12000)
  if (/^\/feedback\b/i.test(message)) return finish(db, job, 'done', 'feedback_received')
  const language = bisupLanguage(message, (map?.language as BisupLanguage | null) ?? config.supportProfile?.defaultLanguage ?? 'en')
  const savedLanguage = await db.from('support_provider_conversations').upsert({ ...scope(job), language }, { onConflict: 'conversation_id' })
  if (savedLanguage.error) throw savedLanguage.error
  let reply: string | null
  let handoff = false
  let resolved = false
  let grantId: string | undefined
  const request = { accountId, conversationId, messageId: job.message_id, message, language, receivedAt: job.message_at }
  const proposed = await runHostingTool(db, config, request)
  const local = proposed ?? await bisupAccountReply(db, request)
  if (local) {
    reply = local.reply
    grantId = local.grantId
    const saved = await db.from('support_provider_jobs').update({
      reply: grantId ? null : reply, issue_code: 'local_account_action',
    }).eq('id', job.id).eq('phase', 'processing')
    if (saved.error) throw saved.error
    const frontier = await db.from('support_provider_conversations').update({ last_inbound_id: job.message_id,
      last_message_at: job.message_at, last_enqueue_order: job.enqueue_order }).match(scope(job))
    if (frontier.error) throw frontier.error
  } else {
    if (map?.status !== 'resolved' && conv.ai_reply_count >= config.autoReplyMaxPerConversation) {
      return finish(db, job, 'cancelled', 'reply_cap')
    }
    bisupConnection(accountId, true)
    if (!await reserveBisupRequest(db, accountId)) {
      const rescheduled = await db.from('support_provider_jobs').update({ phase: 'queued', lease_until: null,
        attempts: job.attempts - 1, available_at: new Date(Date.now() + 15_000).toISOString(), issue_code: 'provider_quota_wait' })
        .eq('id', job.id).eq('phase', 'processing')
      if (rescheduled.error) throw rescheduled.error
      return
    }
    const attempt = await db.from('support_provider_jobs').update({ provider_attempted: true }).eq('id', job.id).eq('phase', 'processing')
      .select('id').maybeSingle()
    if (attempt.error) throw attempt.error
    if (!attempt.data) return
    const remote = map?.status === 'resolved' ? null : map?.remote_id ?? null
    const started = Date.now()
    let response
    try {
      response = await bisupChat(accountId, message, remote, true)
    } catch (error) {
      if (error instanceof BisupRequestError && error.code === 'bisup_rate_limited' && job.attempts < 4 &&
          error.retryAfterSeconds !== undefined && error.retryAfterSeconds <= 900) {
        const { error: retryError } = await db.from('support_provider_jobs').update({
          phase: 'queued', lease_until: null, issue_code: error.code,
          available_at: new Date(Date.now() + Math.max(error.retryAfterSeconds, 15 * 2 ** (job.attempts - 1)) * 1000).toISOString(),
        }).eq('id', job.id).eq('phase', 'processing')
        if (retryError) throw retryError
        return
      }
      const code = error instanceof BisupRequestError ? error.code : 'bisup_request_failed'
      const ambiguous = ['bisup_transport_unknown','bisup_upstream_unknown','bisup_invalid_response'].includes(code)
      const hasHistory = ambiguous && remote && await bisupHistoryAvailable(accountId, remote)
      return flag(db, job.id, hasHistory ? 'bisup_history_review' : code)
    }
    const { data: recorded, error } = await db.rpc('record_bisup_response', { p_job: job.id, p_remote: response.conversationId,
      p_status: response.status, p_reply: response.reply, p_latency: Date.now() - started, p_sources: response.sources.length })
    if (error || recorded !== true) throw error ?? new Error('Support job lease expired')
    reply = response.reply
    resolved = response.status === 'resolved'
    handoff = response.status === 'handoff'
  }

  if (handoff) {
    const roster = config.supportProfile?.routes?.general
    const members = roster?.memberIds.length ? roster.memberIds : config.handoffAgentId ? [config.handoffAgentId] : []
    if (!members.length) return flag(db, job.id, 'handoff_roster_unavailable')
    const { data: routed, error } = await db.rpc('apply_ai_support_handoff', {
      p_account_id: accountId, p_conversation_id: conversationId, p_department: 'general',
      p_target_name: roster?.name || null, p_members: members,
      p_summary: 'Bisup Support transferred this conversation to the general support roster.', p_inbound_message_id: null,
    })
    if (error || routed === 'unavailable') return flag(db, job.id, 'handoff_routing_failed')
    if (routed !== 'applied') return finish(db, job, 'cancelled', 'staff_takeover')
    const update = await db.from('support_provider_jobs').update({ handoff_routed: true }).eq('id', job.id)
    if (update.error) throw update.error
  }
  if (reply) {
    const { data: canDeliver, error } = await db.rpc('begin_bisup_delivery', {
      p_job: job.id, p_handoff: handoff, p_max: config.autoReplyMaxPerConversation,
      p_account_reply: local !== null && (!proposed || !!local.grantId),
    })
    if (error) throw error
    if (canDeliver !== true) return finish(db, job, 'cancelled', 'delivery_blocked')
    if (grantId) {
      const { grant } = await verificationState(db, accountId, conversationId)
      if (grant?.id !== grantId) return finish(db, job, 'cancelled', 'grant_ended')
    }
    try {
      await deliverSupportText(db, { accountId, channelId, conversationId, receivedAt: job.message_at, reply })
      const delivery = await db.from('support_provider_jobs').update({ delivered_at: new Date().toISOString() }).eq('id', job.id).eq('phase', 'sending')
      if (delivery.error) throw delivery.error
    } catch {
      return flag(db, job.id, 'delivery_review')
    }
  }

  if (resolved) {
    const { error } = await db.rpc('resolve_bisup_conversation', {
      p_job: job.id, p_close: config.supportProfile?.bisupResolution !== 'leave_open',
    })
    if (error) throw error
  }
  await finish(db, job, 'done')
}

export async function workBisupSupport(db: Db, accountId: string) {
  const { data, error } = await db.rpc('claim_bisup_support', { p_account: accountId })
  if (error) throw error
  const job = data?.[0] as Job | undefined
  if (!job) return false
  try {
    await runJob(db, job)
  } catch {
    await flag(db, job.id, 'worker_review')
  }
  return true
}

export async function checkBisupWorker(db: Db, accountId: string) {
  const now = new Date().toISOString()
  const stale = await db.from('support_provider_jobs').select('id,phase').eq('account_id', accountId)
    .or('and(phase.in.(processing,sending),lease_until.lt.' + now + '),and(phase.eq.awaiting_flow,available_at.lt.' + now + ')').limit(50)
  if (stale.error) throw stale.error
  for (const { id, phase } of stale.data ?? []) await flag(db, id, phase === 'awaiting_flow' ? 'flow_decision_review' : 'worker_lease_expired')
  const ticketCleanup = await db.rpc('expire_bisup_ticket_requests', { p_account: accountId })
  if (ticketCleanup.error) throw ticketCleanup.error
  const { error } = await db.from('support_worker_health').upsert({ workspace_id: accountId, heartbeat_at: new Date().toISOString() })
  if (error) throw error
}
