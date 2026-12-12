import type { SupabaseClient } from '@supabase/supabase-js'
import { answerVerifiedInquiry } from '@/lib/ai/bisup-account-reply'
import { deliverSupportText } from '@/lib/ai/support-delivery'
import { startTicketIntake } from '@/lib/ai/bisup-ticket-intake'
import { supportCopy } from '@/lib/ai/bisup-language'
import type { WhmcsConfig } from './whmcs'
import { WhmcsAddonError } from './whmcs-addon-client'
import { approvalLink, exchangeAddonChallenge, pollAddonChallenge, saveExchange, verificationState, type VerificationJob } from './whmcs-verification'

const maxPolls = 30
const send = (db: SupabaseClient, job: VerificationJob, reply: string) => deliverSupportText(db, {
  accountId: job.account_id, channelId: job.channel_id, conversationId: job.conversation_id,
  receivedAt: job.inbound_at, reply, aiGenerated: false,
})

async function update(db: SupabaseClient, job: VerificationJob, fields: Record<string, unknown>) {
  const { data, error } = await db.from('whmcs_addon_challenges').update(fields)
    .eq('id', job.id).eq('account_id', job.account_id).eq('lease_id', job.lease_id)
    .select('id').maybeSingle()
  if (error) throw error
  return Boolean(data)
}

async function note(db: SupabaseClient, job: VerificationJob, event: string) {
  const { error } = await db.from('support_security_audit').insert({ account_id: job.account_id, event })
  if (error) throw error
}

async function settle(db: SupabaseClient, job: VerificationJob, state: string, event?: string) {
  const saved = await update(db, job, { state, step: 'done', lease_id: null, lease_until: null,
    encrypted_approval_url: null, inquiry: null, record_id: null })
  if (saved && event) await note(db, job, event)
}

async function deferPoll(db: SupabaseClient, job: VerificationJob, retryAfterSeconds = 0) {
  const delay = Math.max(retryAfterSeconds, 10, Math.min(60, 5 * 2 ** Math.min(4, job.poll_attempts)))
  const next = Math.min(Date.parse(job.expires_at), Date.now() + delay * 1000)
  if (job.poll_attempts >= maxPolls) return settle(db, job, 'failed', 'verification_failed')
  await update(db, job, { lease_id: null, lease_until: null, available_at: new Date(next).toISOString() })
}

async function poll(db: SupabaseClient, config: WhmcsConfig, job: VerificationJob) {
  let state
  try {
    state = await pollAddonChallenge(config, job)
  } catch (error) {
    const retryable = error instanceof WhmcsAddonError && (error.status === null || error.status === 429 || error.status >= 500)
    if (retryable) return deferPoll(db, job, error.status === 429 ? error.retryAfterSeconds ?? 60 : 0)
    return settle(db, job, 'failed', 'verification_failed')
  }
  if (state === 'pending') return deferPoll(db, job)
  if (state !== 'approved') return settle(db, job, state, 'verification_' + state)
  // Once exchange is reserved the POST is attempted once. A lost response
  // or an interrupted worker requires the customer to start a fresh link.
  if (!await update(db, job, { state: 'approved', step: 'exchange' })) return
  try {
    const grant = await exchangeAddonChallenge(config, job)
    if (!await saveExchange(db, config, job, grant)) throw new Error('WHMCS exchange rejected.')
  } catch {
    await settle(db, job, 'failed', 'verification_failed')
  }
}

async function notify(db: SupabaseClient, config: WhmcsConfig, job: VerificationJob) {
  const { grant } = await verificationState(db, job.account_id, job.conversation_id)
  if (!grant || grant.id !== job.verified_session_id) return settle(db, job, 'verified', 'verification_notification_held')

  const { data: thread, error } = await db.from('conversations').select('assigned_agent_id,ai_autoreply_disabled')
    .eq('id', job.conversation_id).eq('account_id', job.account_id).eq('channel_id', job.channel_id).maybeSingle()
  if (error) throw error
  let answer: string | null = null
  const copy = supportCopy(job.language)
  const inquiry = job.inquiry
  if (thread && !thread.assigned_agent_id && !thread.ai_autoreply_disabled && inquiry && grant.scopes.includes(inquiry)) {
    try {
      if (inquiry === 'ticket.create') {
        answer = await startTicketIntake({ db, config, grant, accountId: job.account_id,
          conversationId: job.conversation_id, language: job.language })
      } else if (inquiry === 'ticket.reply') {
        answer = copy.replyFormat
      } else {
        answer = await answerVerifiedInquiry(config, grant, inquiry, job.record_id ?? undefined, job.language)
      }
    } catch {
      answer = copy.unavailable
    }
  }
  const current = await verificationState(db, job.account_id, job.conversation_id)
  if (current.grant?.id !== grant.id) return settle(db, job, 'verified', 'verification_notification_held')
  const canSendAnswer = inquiry && current.grant.scopes.includes(inquiry)
  await send(db, job, [copy.verified, canSendAnswer ? answer : null].filter(Boolean).join('\n\n'))
  await settle(db, job, 'verified', 'verification_notification_sent')
}

export async function workWhmcsVerification(db: SupabaseClient, config: WhmcsConfig) {
  const { data, error } = await db.rpc('claim_whmcs_addon_work', { p_account: config.addon.workspace })
  if (error) throw error
  const job = data?.[0] as VerificationJob | undefined
  if (!job) return false
  if (job.account_id !== config.addon.workspace) throw new Error('Invalid WHMCS workspace binding.')
  try {
    switch (job.step) {
      case 'link_sending':
        await deliverSupportText(db, { accountId: job.account_id, channelId: job.channel_id,
          conversationId: job.conversation_id, receivedAt: job.inbound_at, aiGenerated: false, requireWholeText: true,
          reply: supportCopy(job.language).verify + '\n' + approvalLink(config, job) })
        await update(db, job, { step: 'poll', encrypted_approval_url: null, lease_id: null, lease_until: null })
        break
      case 'poll':
        await poll(db, config, job)
        break
      case 'notify_sending':
        await notify(db, config, job)
        break
    }
  } catch {
    const notified = job.step === 'notify_sending'
    await settle(db, job, notified ? 'verified' : 'failed',
      notified ? 'verification_notification_held' : 'verification_failed')
  }
  return true
}
