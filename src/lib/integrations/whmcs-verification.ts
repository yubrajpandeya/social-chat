import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import type { SupabaseClient } from '@supabase/supabase-js'
import { getWhmcsConfig, WHMCS_SCOPES, whmcsId, type WhmcsGrant } from './whmcs'

export const uuid = (value: unknown): value is string =>
  typeof value === 'string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(value)
const hash = (token: string) => createHash('sha256').update(token).digest('hex')

export function verificationConfig(accountId: string) {
  const whmcs = getWhmcsConfig(accountId)
  const verify = URL.parse(process.env.WHMCS_VERIFICATION_URL || '')
  const key = process.env.WHMCS_VERIFICATION_SIGNING_SECRET
  if (!whmcs || !key || key.length < 32 || !verify || verify.origin !== whmcs.portal.origin ||
      verify.username || verify.password || verify.hash || verify.searchParams.has('challenge')) return null
  return { verify, key }
}

export async function issueVerification(db: SupabaseClient, accountId: string, conversationId: string) {
  const config = verificationConfig(accountId)
  if (!config) return null
  const token = randomBytes(32).toString('base64url')
  const { data, error } = await db.rpc('create_whmcs_challenge', {
    p_account: accountId, p_conversation: conversationId, p_hash: hash(token),
  })
  if (error) throw error
  if (!data) return null
  config.verify.searchParams.set('challenge', token)
  return config.verify.href
}

export async function acceptVerification(db: SupabaseClient, accountId: string, body: string, timestamp: string, signature: string) {
  const config = verificationConfig(accountId)
  if (!config || Buffer.byteLength(body) > 4096 || !/^\d{10}$/.test(timestamp) ||
      Math.abs(Date.now() / 1000 - Number(timestamp)) > 300 || !/^[a-f0-9]{64}$/.test(signature)) return false
  const mac = createHmac('sha256', config.key).update(timestamp + '.' + body).digest()
  if (!timingSafeEqual(mac, Buffer.from(signature, 'hex'))) return false
  const event = JSON.parse(body) as { version?: number; challenge?: string; client_id?: string; scopes?: unknown[]; expires_at?: string } | null
  if (!event || event.version !== 1 || typeof event.challenge !== 'string' || !/^[\w-]{43}$/.test(event.challenge) ||
      !whmcsId(event.client_id) || !Array.isArray(event.scopes) || !event.scopes.length ||
      !event.scopes.every(scope => WHMCS_SCOPES.some(allowed => scope === allowed)) ||
      !event.expires_at || !(Date.parse(event.expires_at) > Date.now())) return false
  const { data, error } = await db.rpc('confirm_whmcs_challenge', {
    p_account: accountId, p_hash: hash(event.challenge), p_client: event.client_id,
    p_scopes: [...new Set(event.scopes)], p_expires: new Date(event.expires_at).toISOString(),
  })
  if (error) throw error
  return data === true
}

export async function verificationState(db: SupabaseClient, accountId: string, conversationId: string) {
  const [sessions, challenges] = await Promise.all([
    db.from('whmcs_verified_sessions').select('id,client_id,scopes,verified_at,expires_at,revoked_at')
      .eq('account_id', accountId).eq('conversation_id', conversationId).order('verified_at', { ascending: false }).limit(1).maybeSingle<WhmcsGrant>(),
    db.from('whmcs_verification_challenges').select('expires_at,consumed_at,revoked_at')
      .eq('account_id', accountId).eq('conversation_id', conversationId).order('created_at', { ascending: false }).limit(1).maybeSingle(),
  ])
  if (sessions.error || challenges.error) throw sessions.error ?? challenges.error
  const grant = sessions.data
  const challenge = challenges.data
  if (grant && !grant.revoked_at && Date.parse(grant.expires_at) > Date.now()) return { state: 'verified', grant } as const
  if (challenge && !challenge.consumed_at && !challenge.revoked_at && Date.parse(challenge.expires_at) > Date.now()) return { state: 'pending', grant: null } as const
  if (grant?.revoked_at) return { state: 'revoked', grant: null } as const
  return { state: (grant || (challenge && !challenge.revoked_at)) ? 'expired' : 'unverified', grant: null } as const
}
