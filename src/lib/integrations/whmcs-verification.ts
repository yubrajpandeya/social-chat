import { randomUUID } from 'node:crypto'
import type { SupabaseClient } from '@supabase/supabase-js'
import { decrypt, encrypt } from '@/lib/whatsapp/encryption'
import { supportCopy, type BisupLanguage } from '@/lib/ai/bisup-language'
import { deliverSupportText, SupportMessagingWindowClosed } from '@/lib/ai/support-delivery'
import { requestWhmcsAddon, WHMCS_SUPPORT_PATH } from './whmcs-addon-client'
import type { AddonGrant, AddonChallengeState } from './whmcs-addon-contract'
import { discoverGatewayReadScopes } from './whmcs-gateway'
import { accountScopes, addonReadScope, addonReadScopes, getWhmcsConfig, mapWhmcsScopes, revokeWhmcsGrant, ticketWritesEnabled,
  validateAddonIdentity, validateWhmcsGrant, whmcsId, type AccountScope, type WhmcsConfig, type WhmcsGrant } from './whmcs'

export const uuid = (value: unknown): value is string =>
  typeof value === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(value)

export type PendingInquiry = AccountScope | 'ticket.create' | 'ticket.reply'
type VerificationStatus = 'unverified' | 'pending' | 'verified' | 'expired' | 'declined' | 'revoked' | 'unavailable'
type LinkDelivery = 'generating' | 'queued' | 'ready' | 'sending' | 'sent' | 'window_closed' | 'review'
type ChallengeStatus = { challengeExpiresAt?: string; challengeId?: string; linkAvailable?: boolean; linkDelivery?: LinkDelivery; approvalProcessing?: boolean }
type Status = ChallengeStatus & { state: VerificationStatus; grant: WhmcsGrant | null; retryableChallenge?: boolean }
type VerificationRequest = ChallengeStatus & { state: 'pending' | 'unavailable' | 'verified' }
type StoredGrant = Omit<WhmcsGrant, 'token'> & { encrypted_grant: string | null }
const activeLinkStages: Record<string, LinkDelivery | undefined> = {
  create: 'generating', link: 'queued', link_sending: 'sending', poll: 'sent', exchange: 'sent',
}
type StoredChallenge = { id: string; state: string; expires_at: string; step: string;
  encrypted_approval_url: string | null; manual_link: boolean; link_sent_at: string | null;
  link_delivery_issue: 'window_closed' | 'review' | null }

export type VerificationJob = {
  id: string; account_id: string; channel_id: string; conversation_id: string; external_id: string | null
  encrypted_approval_url: string | null; state: string; step: 'link_sending' | 'poll' | 'notify_sending' | 'exchange'
  language: BisupLanguage; inbound_at: string; inquiry: PendingInquiry | null; record_id: string | null
  verified_session_id: string | null; expires_at: string; lease_id: string; poll_attempts: number
  manual_link?: boolean;
}

function identityKey(grant: Omit<WhmcsGrant, 'token' | 'addon_grant_id' | 'scopes' | 'verified_at' | 'expires_at' | 'revoked_at'>) {
  return [grant.id, grant.account_id, grant.channel_id, grant.conversation_id, grant.client_id, grant.addon_user_id].join(':')
}

function openGrant(stored: StoredGrant): WhmcsGrant {
  const { encrypted_grant, ...grant } = stored
  if (!encrypted_grant) throw new Error('Missing WHMCS grant.')
  const payload = JSON.parse(decrypt(encrypted_grant))
  if (payload.binding !== identityKey(grant) || typeof payload.token !== 'string' || !payload.token) {
    throw new Error('Invalid WHMCS grant binding.')
  }
  return { ...grant, token: payload.token, addon_grant_id: payload.grantId }
}

function validatedApprovalUrl(config: WhmcsConfig, value: string, challengeId: string) {
  const url = URL.parse(value)
  if (!url || url.origin !== config.portal.origin || url.pathname !== new URL('index.php', config.portal).pathname ||
      url.username || url.password || url.hash || url.searchParams.size !== 2 ||
      url.searchParams.get('m') !== 'bisup_support' || url.searchParams.get('challenge') !== challengeId) {
    throw new Error('Invalid WHMCS approval URL.')
  }
  return url.href
}

async function audit(db: SupabaseClient, accountId: string, event: string) {
  const { error } = await db.from('support_security_audit').insert({ account_id: accountId, event })
  if (error) throw error
}

export async function claimWhmcsVerificationWork(db: SupabaseClient, config: WhmcsConfig, linkJobId?: string) {
  const { data, error } = await db.rpc('claim_whmcs_addon_work', {
    p_account: config.addon.workspace, ...(linkJobId ? { p_link_job: linkJobId } : {}),
  })
  if (error) throw error
  const job = data?.[0] as VerificationJob | undefined
  if (job && (job.account_id !== config.addon.workspace || (linkJobId && (job.id !== linkJobId || job.step !== 'link_sending')))) {
    throw new Error('Invalid WHMCS job binding.')
  }
  return job
}

export async function updateWhmcsVerificationWork(db: SupabaseClient, job: VerificationJob, fields: Record<string, unknown>) {
  const { data, error } = await db.from('whmcs_addon_challenges').update(fields)
    .eq('id', job.id).eq('account_id', job.account_id).eq('lease_id', job.lease_id)
    .select('id').maybeSingle()
  if (error) throw error
  return Boolean(data)
}

export async function deliverWhmcsVerificationLink(db: SupabaseClient, config: WhmcsConfig, job: VerificationJob): Promise<VerificationRequest> {
  let linkDelivery: 'sent' | 'window_closed' | 'review' = 'sent'
  try {
    await deliverSupportText(db, { accountId: job.account_id, channelId: job.channel_id,
      conversationId: job.conversation_id, receivedAt: job.inbound_at, aiGenerated: false, requireWholeText: true,
      reply: supportCopy(job.language).verify + '\n' + approvalLink(config, job) })
  } catch (error) {
    linkDelivery = error instanceof SupportMessagingWindowClosed ? 'window_closed' : 'review'
  }

  const released = { lease_id: null, lease_until: null }
  if (linkDelivery === 'window_closed') {
    if (job.manual_link) {
      await updateWhmcsVerificationWork(db, job, { ...released, step: 'poll', link_delivery_issue: linkDelivery })
      return { state: 'pending', linkDelivery, challengeId: job.id, linkAvailable: true, challengeExpiresAt: job.expires_at }
    }
    if (await updateWhmcsVerificationWork(db, job, { ...released, link_delivery_issue: linkDelivery,
      state: 'failed', step: 'done', encrypted_approval_url: null, inquiry: null, record_id: null })) {
      await audit(db, job.account_id, 'verification_link_window_closed')
    }
    return { state: 'unavailable', linkDelivery }
  }

  // A provider may accept a send even if its response or local persistence fails.
  // Advance to polling so approval can still complete, with no automatic resend.
  const saved = await updateWhmcsVerificationWork(db, job, { ...released, step: 'poll',
    ...(linkDelivery === 'sent' ? { link_sent_at: new Date().toISOString() } : {}),
    link_delivery_issue: linkDelivery === 'review' ? linkDelivery : null })
  if (saved && linkDelivery === 'review') await audit(db, job.account_id, 'verification_link_delivery_held')
  return { state: 'pending', linkDelivery: saved ? linkDelivery : 'review', challengeId: job.id, linkAvailable: saved,
    challengeExpiresAt: job.expires_at }
}

export async function issueVerification(db: SupabaseClient, config: WhmcsConfig, args: {
  conversationId: string; inboundAt: string; language: BisupLanguage; inquiry?: PendingInquiry; recordId?: string; scope?: AccountScope; manual?: boolean
}): Promise<VerificationRequest> {
  const accountId = config.addon.workspace
  const { data, error } = await db.rpc('reserve_whmcs_addon_challenge', {
    p_account: accountId, p_conversation: args.conversationId, p_language: args.language,
    p_inbound_at: args.inboundAt, p_inquiry: args.inquiry ?? null, p_record: args.recordId && whmcsId(args.recordId) ? args.recordId : null,
  })
  if (error) throw error
  const reservation = data?.[0] as { id: string; channel: string } | undefined
  if (reservation) {
    try {
      const requested = accountScopes.find(scope => scope === (args.scope ?? args.inquiry))
      const scopes: string[] = requested ? [addonReadScope(requested)] : [...addonReadScopes]
      scopes.push(...await discoverGatewayReadScopes(config, args.conversationId, requested))
      if (ticketWritesEnabled(config) && config.contract.ticket) {
        scopes.push(config.contract.ticket.createScope, config.contract.ticket.replyScope)
      }
      const response = await requestWhmcsAddon(config.addon, { method: 'POST', conversation: args.conversationId,
        logicalPath: WHMCS_SUPPORT_PATH + '/challenges',
        body: { channel: reservation.channel === 'website_chat' ? 'webchat' : reservation.channel, scopes } })
      const challenge = config.contract.challenge(response)
      const url = validatedApprovalUrl(config, challenge.approvalUrl, challenge.id)
      const expires = Date.parse(challenge.expiresAt)
      if (!/^[0-9a-f]{64}$/.test(challenge.id) || !(expires > Date.now())) throw new Error('Invalid WHMCS challenge.')
      const { data: saved, error: saveError } = await db.from('whmcs_addon_challenges').update({
        external_id: challenge.id, encrypted_approval_url: encrypt(JSON.stringify({ id: reservation.id, url })),
        state: 'pending', step: args.manual ? 'poll' : 'link', manual_link: args.manual ?? false, expires_at: new Date(expires).toISOString(),
      }).eq('id', reservation.id).eq('account_id', accountId).eq('conversation_id', args.conversationId)
        .eq('step', 'create').select('id').maybeSingle()
      if (saveError || !saved) throw new Error('WHMCS challenge could not be saved.')
    } catch {
      const { error: cleanupError } = await db.from('whmcs_addon_challenges')
        .update({ state: 'failed', step: 'done', inquiry: null, record_id: null })
        .eq('account_id', accountId).eq('id', reservation.id).eq('step', 'create')
      if (cleanupError) throw cleanupError
      await audit(db, accountId, 'verification_failed')
      return { state: 'unavailable' }
    }
    await audit(db, accountId, 'verification_requested')
    const job = await claimWhmcsVerificationWork(db, config, reservation.id)
    if (job) return deliverWhmcsVerificationLink(db, config, job)
  }

  const { state, challengeId, challengeExpiresAt, linkAvailable, linkDelivery, approvalProcessing } =
    await verificationState(db, accountId, args.conversationId)
  return { state: state === 'pending' || state === 'verified' ? state : 'unavailable',
    challengeId, challengeExpiresAt, linkAvailable, linkDelivery, approvalProcessing }
}

export async function activeApprovalLink(db: SupabaseClient, config: WhmcsConfig, conversationId: string, challengeId: string) {
  const { data, error } = await db.from('whmcs_addon_challenges').select('id,external_id,encrypted_approval_url')
    .eq('account_id', config.addon.workspace).eq('conversation_id', conversationId).eq('id', challengeId)
    .eq('state', 'pending').eq('step', 'poll').gt('expires_at', new Date().toISOString()).maybeSingle()
  if (error) throw error
  return data?.encrypted_approval_url ? approvalLink(config, data) : null
}

export async function verificationState(db: SupabaseClient, accountId: string, conversationId: string): Promise<Status> {
  const config = getWhmcsConfig(accountId)
  if (!config) return { state: 'unavailable', grant: null }
  const [sessions, challenges] = await Promise.all([
    db.from('whmcs_verified_sessions')
      .select('id,account_id,channel_id,conversation_id,client_id,addon_user_id,scopes,verified_at,expires_at,revoked_at,encrypted_grant')
      .eq('account_id', accountId).eq('conversation_id', conversationId)
      .not('addon_user_id', 'is', null).order('verified_at', { ascending: false }).limit(1).maybeSingle<StoredGrant>(),
    db.from('whmcs_addon_challenges').select('id,state,step,expires_at,link_delivery_issue,manual_link,link_sent_at,encrypted_approval_url')
      .eq('account_id', accountId).eq('conversation_id', conversationId).order('created_at', { ascending: false }).limit(1).maybeSingle<StoredChallenge>(),
  ])
  if (sessions.error || challenges.error) throw sessions.error ?? challenges.error
  const challenge = challenges.data
  if (challenge && ['creating','pending','approved'].includes(challenge.state) && Date.parse(challenge.expires_at) > Date.now()) {
    const linkDelivery = challenge.link_delivery_issue ?? (challenge.manual_link && !challenge.link_sent_at && challenge.step === 'poll'
      ? 'ready' : activeLinkStages[challenge.step])
    return { state: 'pending', grant: null, challengeExpiresAt: challenge.expires_at, challengeId: challenge.id, linkDelivery,
      linkAvailable: Boolean(challenge.encrypted_approval_url) && challenge.step === 'poll',
      approvalProcessing: challenge.step === 'exchange' }
  }
  const stored = sessions.data
  if (stored && !stored.revoked_at) {
    if (Date.parse(stored.expires_at) <= Date.now()) {
      await retireGrant(db, stored, 'expired')
      return { state: 'expired', grant: null }
    }
    try {
      const grant = openGrant(stored)
      const validity = await validateWhmcsGrant(config, grant)
      if (validity.state === 'valid') {
        return { state: 'verified', grant: { ...grant, scopes: validity.scopes, expires_at: validity.expiresAt } }
      }
      await retireGrant(db, grant, validity.state)
      return { state: validity.state, grant: null }
    } catch {
      return { state: 'unavailable', grant: null }
    }
  }
  switch (challenge?.state) {
    case 'creating':
    case 'pending':
    case 'approved':
    case 'expired': return { state: 'expired', grant: null }
    case 'declined': return { state: 'declined', grant: null }
    case 'failed': return { state: 'unavailable', grant: null, retryableChallenge: true, linkDelivery: challenge.link_delivery_issue ?? undefined }
  }
  return { state: stored?.revoked_at || challenge?.state === 'revoked' ? 'revoked' : 'unverified', grant: null }
}

async function retireGrant(db: SupabaseClient, grant: Pick<WhmcsGrant, 'id' | 'account_id' | 'conversation_id'>, reason: 'expired' | 'revoked') {
  const { error } = await db.rpc('retire_whmcs_addon_session', {
    p_account: grant.account_id, p_conversation: grant.conversation_id, p_session: grant.id, p_reason: reason,
  })
  if (error) throw error
}

export async function disconnectVerification(db: SupabaseClient, config: WhmcsConfig, conversationId: string) {
  const { state, grant } = await verificationState(db, config.addon.workspace, conversationId)
  if (state === 'revoked' || state === 'expired') return true
  if (!grant || !await revokeWhmcsGrant(config, grant)) return false
  await retireGrant(db, grant, 'revoked')
  return true
}

export async function saveExchange(db: SupabaseClient, config: WhmcsConfig, job: VerificationJob, grant: AddonGrant) {
  const scopes = mapWhmcsScopes(config, grant.scopes).filter(scope =>
    !scope.startsWith('ticket.') || ticketWritesEnabled(config))
  if (!validateAddonIdentity(grant) || !scopes.length || typeof grant.token !== 'string' || !grant.token ||
      grant.token.length > 4096 || /[\x00-\x20\x7f]/u.test(grant.token)) return false
  const sessionId = randomUUID()
  const binding = identityKey({ id: sessionId, account_id: job.account_id, channel_id: job.channel_id,
    conversation_id: job.conversation_id, client_id: grant.clientId, addon_user_id: grant.userId })
  const { data, error } = await db.rpc('complete_whmcs_addon_exchange', {
    p_job: job.id, p_lease: job.lease_id, p_session: sessionId, p_client: grant.clientId, p_user: grant.userId,
    p_scopes: scopes, p_expires: new Date(grant.expiresAt).toISOString(),
    p_encrypted: encrypt(JSON.stringify({ binding, token: grant.token, grantId: grant.grantId })),
  })
  if (error) throw error
  return data === true
}

export async function pollAddonChallenge(config: WhmcsConfig, job: VerificationJob): Promise<AddonChallengeState> {
  if (!job.external_id || !/^[0-9a-f]{64}$/.test(job.external_id)) throw new Error('Invalid WHMCS challenge reference.')
  return config.contract.challengeState(await requestWhmcsAddon(config.addon, {
    method: 'GET', conversation: job.conversation_id, logicalPath: WHMCS_SUPPORT_PATH + '/challenges/' + job.external_id,
  }))
}

export async function exchangeAddonChallenge(config: WhmcsConfig, job: VerificationJob) {
  return config.contract.grant(await requestWhmcsAddon(config.addon, {
    method: 'POST', conversation: job.conversation_id, logicalPath: WHMCS_SUPPORT_PATH + '/challenges/' + job.external_id + '/verify',
  }))
}

export function approvalLink(config: WhmcsConfig, job: Pick<VerificationJob, 'id' | 'external_id' | 'encrypted_approval_url'>) {
  const payload = JSON.parse(decrypt(job.encrypted_approval_url ?? ''))
  if (payload.id !== job.id || !job.external_id || typeof payload.url !== 'string') {
    throw new Error('Invalid WHMCS approval URL binding.')
  }
  return validatedApprovalUrl(config, payload.url, job.external_id)
}
