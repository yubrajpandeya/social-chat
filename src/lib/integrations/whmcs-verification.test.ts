import type { SupabaseClient } from '@supabase/supabase-js'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SupportMessagingWindowClosed } from '@/lib/ai/support-delivery'
import { getWhmcsConfig } from './whmcs'
import { disconnectVerification, issueVerification, verificationState, type VerificationJob } from './whmcs-verification'
import { workWhmcsVerification } from './whmcs-verification-worker'
import { fixtureChannel, fixtureConversation, fixtureExpiry, fixtureWorkspace } from './whmcs-addon.fixture'

const mock = vi.hoisted(() => {
  process.env.ENCRYPTION_KEY = '95'.repeat(32)
  return { send: vi.fn() }
})
vi.mock('@/lib/ai/support-delivery', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/lib/ai/support-delivery')>(), deliverSupportText: mock.send,
}))

const challenge = 'ea'.repeat(32)
const id = '00000000-0000-4000-8000-000000000104'
const token = 'e7'.repeat(32)
const grantId = 'd2'.repeat(32)
const ok = (data: object) => Response.json({ ok: true, data })
const unixExpiry = () => Math.floor(Date.parse(fixtureExpiry()) / 1000)
const wireIdentity = () => ({ grant_id: grantId, client_id: 12, user_id: 21, scopes: ['account:read'], expires: unixExpiry() })
const url = 'https://portal.example.test/index.php?m=bisup_support&challenge=' + challenge
const inboundAt = new Date().toISOString()
type Data = Record<string, unknown>

function makeDb(channel = 'messenger') {
  let job: (Omit<VerificationJob, 'step'> & { step: string; state: string; available_at: string }) | null = null
  let session: Data | null = null
  const rpc = vi.fn(async (name: string, args: Data) => {
    switch (name) {
      case 'reserve_whmcs_addon_challenge':
        if (args.p_account !== fixtureWorkspace || args.p_conversation !== fixtureConversation || job) return { data: [] }
        job = { id, account_id: fixtureWorkspace, channel_id: fixtureChannel, conversation_id: fixtureConversation,
          external_id: null, encrypted_approval_url: null, state: 'creating', step: 'create', language: 'en',
          inbound_at: inboundAt, inquiry: (args.p_inquiry ?? null) as VerificationJob['inquiry'], record_id: null,
          verified_session_id: null, expires_at: fixtureExpiry(), lease_id: 'lease', poll_attempts: 0, available_at: inboundAt }
        return { data: [{ id, channel }] }
      case 'claim_whmcs_addon_work':
        if (!job || !['link','poll','notify'].includes(job.step) || Date.parse(job.available_at) > Date.now() ||
            (args.p_link_job && (args.p_link_job !== job.id || job.step !== 'link'))) return { data: [] }
        job.lease_id = 'lease'
        if (job.step === 'link') job.step = 'link_sending'
        if (job.step === 'notify') job.step = 'notify_sending'
        if (job.step === 'poll') job.poll_attempts++
        return { data: [{ ...job }] }
      case 'complete_whmcs_addon_exchange':
        if (job?.step !== 'exchange') return { data: false }
        session = { id: args.p_session, account_id: job.account_id, channel_id: job.channel_id, conversation_id: job.conversation_id,
          client_id: args.p_client, addon_user_id: args.p_user, scopes: args.p_scopes, expires_at: args.p_expires,
          verified_at: inboundAt, revoked_at: null, encrypted_grant: args.p_encrypted }
        job.verified_session_id = args.p_session as string
        job.state = 'verified'
        job.step = 'notify'
        return { data: true }
      case 'retire_whmcs_addon_session':
        if (!session || session.id !== args.p_session) return { data: false }
        session.revoked_at = inboundAt
        session.encrypted_grant = null
        if (job) job.state = args.p_reason === 'expired' ? 'expired' : 'revoked'
        return { data: true }
      default: throw new Error('Unexpected test RPC.')
    }
  })
  const from = (table: string) => {
    let patch: Data | undefined
    const filters = new Map<string, unknown>()
    function run() {
      const data = table === 'whmcs_addon_challenges' ? job : table === 'whmcs_verified_sessions' ? session
        : table === 'conversations' ? { account_id: fixtureWorkspace, id: fixtureConversation, channel_id: fixtureChannel, ai_autoreply_disabled: false } : null
      if (!data || [...filters].some(([key,value]) => (data as Data)[key] !== value)) return { data: null }
      if (patch) Object.assign(data, patch)
      return { data }
    }
    const chain = {
      select: () => chain, not: () => chain, order: () => chain, limit: () => chain,
      eq: (key: string, value: unknown) => { filters.set(key, value); return chain },
      update: (value: Data) => { patch = value; return chain },
      insert: async () => ({ data: null }),
      maybeSingle: async () => run(),
      then: (resolve: (value: ReturnType<typeof run>) => void) => resolve(run()),
    }
    return chain
  }
  return { db: { from, rpc } as unknown as SupabaseClient, rpc, job: () => job, session: () => session }
}

function upstream(status = 'approved', channel = 'messenger') {
  return vi.spyOn(globalThis, 'fetch').mockImplementation(async (uri, init) => {
    const route = (uri as URL).searchParams.get('route')
    const headers = new Headers(init?.headers)
    expect(headers.get('X-Bisup-Workspace')).toBe(fixtureWorkspace)
    expect(headers.get('X-Bisup-Conversation')).toBe(fixtureConversation)
    if (route === '/api/v1/support/challenges') {
      expect(JSON.parse(String(init?.body))).toMatchObject({ channel, scopes: ['account:read'] })
      return ok({ challenge_id: challenge, verification_url: url, expires: unixExpiry() })
    }
    if (route === '/api/v1/support/challenges/' + challenge) return ok({ status })
    if (route === '/api/v1/support/challenges/' + challenge + '/verify') {
      return ok({ ...wireIdentity(), grant_token: token })
    }
    expect(headers.get('X-Bisup-Grant')).toBe(token)
    if (route === '/api/v1/support/sessions/validate') return ok(wireIdentity())
    if (route === '/api/v1/support/account') return ok({ client_id: 12, display_name: 'Fixture', masked_email: 'd***@***', status: 'Active' })
    if (route === '/api/v1/support/sessions/revoke') return ok({ revoked: true })
    throw new Error('Unexpected synthetic WHMCS route.')
  })
}
const input = { conversationId: fixtureConversation, inboundAt, language: 'en', inquiry: 'account' } as const

beforeEach(() => {
  mock.send.mockReset().mockResolvedValue(undefined)
  vi.stubEnv('BISUP_WORKSPACE',fixtureWorkspace)
  vi.stubEnv('BISUP_INTEGRATION','fixture')
  vi.stubEnv('BISUP_SECRET','a7'.repeat(32))
  vi.stubEnv('WHMCS_URL','https://portal.example.test')
})
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs() })

describe('WHMCS addon verification lifecycle', () => {
  it('uses one remote challenge, survives worker calls, encrypts the grant and resumes the verified inquiry once', async () => {
    const fetch = upstream()
    const { db, job, session } = makeDb()
    const config = getWhmcsConfig(fixtureWorkspace)!
    let encryptedUrlAtSend: string | null | undefined
    mock.send.mockImplementationOnce(async () => { encryptedUrlAtSend = job()?.encrypted_approval_url })
    await expect(verificationState(db,fixtureWorkspace,fixtureConversation)).resolves.toMatchObject({ state: 'unverified', grant: null })
    await expect(Promise.all([issueVerification(db,config,input),issueVerification(db,config,input)]))
      .resolves.toEqual([expect.objectContaining({ state: 'pending', linkDelivery: 'sent' }), expect.objectContaining({ state: 'pending' })])
    expect(mock.send).toHaveBeenCalledTimes(1)
    expect(mock.send).toHaveBeenCalledWith(db, expect.objectContaining({ reply: expect.stringContaining(url) }))
    expect(encryptedUrlAtSend).toEqual(expect.any(String))
    expect(encryptedUrlAtSend).not.toContain(url)
    expect(job()?.encrypted_approval_url).toBe(encryptedUrlAtSend)
    expect(fetch).toHaveBeenCalledTimes(1)
    await expect(verificationState(db,fixtureWorkspace,fixtureConversation)).resolves.toMatchObject({ state: 'pending', grant: null })
    expect(fetch).toHaveBeenCalledTimes(1)

    await workWhmcsVerification(db,config)
    expect(job()?.encrypted_approval_url).toBeNull()
    expect(session()?.encrypted_grant).not.toContain(token)
    expect(session()?.addon_user_id).toBe('21')
    await workWhmcsVerification(db,config)
    await expect(workWhmcsVerification(db,config)).resolves.toBe(false)
    expect(mock.send).toHaveBeenCalledTimes(2)
    expect(mock.send.mock.calls[1][1].reply).toContain('Account status · Active')
    expect(mock.send.mock.calls[1][1].reply).not.toContain(token)

    await expect(verificationState(db,fixtureWorkspace,fixtureChannel)).resolves.toMatchObject({ state: 'unverified', grant: null })
    await expect(verificationState(db,fixtureChannel,fixtureConversation)).resolves.toMatchObject({ state: 'unavailable', grant: null })
    await expect(disconnectVerification(db,config,fixtureConversation)).resolves.toBe(true)
    expect(session()?.encrypted_grant).toBeNull()
    await expect(verificationState(db,fixtureWorkspace,fixtureConversation)).resolves.toMatchObject({ state: 'revoked', grant: null })
  })

  it.each([['cancelled','declined'], ['expired','expired']])('settles %s challenges without exchange or confirmation', async (status,state) => {
    const fetch = upstream(status)
    const { db } = makeDb()
    const config = getWhmcsConfig(fixtureWorkspace)!
    await issueVerification(db,config,input)
    await workWhmcsVerification(db,config)
    expect(fetch).toHaveBeenCalledTimes(2)
    expect(mock.send).toHaveBeenCalledTimes(1)
    await expect(verificationState(db,fixtureWorkspace,fixtureConversation)).resolves.toMatchObject({ state, grant: null })
  })

  it('maps website chat to the addon webchat channel', async () => {
    const fetch = upstream('approved', 'webchat')
    const { db } = makeDb('website_chat')
    await expect(issueVerification(db, getWhmcsConfig(fixtureWorkspace)!, input)).resolves.toMatchObject({ state: 'pending', linkDelivery: 'sent' })
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it('rejects an untrusted approval destination before queuing its link', async () => {
    vi.spyOn(globalThis,'fetch').mockResolvedValue(ok({ challenge_id: challenge, verification_url: 'https://outside.example.test', expires: unixExpiry() }))
    const { db, job } = makeDb()
    const config = getWhmcsConfig(fixtureWorkspace)!
    await expect(issueVerification(db,config,input)).resolves.toEqual({ state: 'unavailable' })
    expect(job()?.encrypted_approval_url).toBeNull()
    await expect(verificationState(db,fixtureWorkspace,fixtureConversation)).resolves.toMatchObject({
      state: 'unavailable', grant: null, retryableChallenge: true,
    })
    expect(mock.send).not.toHaveBeenCalled()
  })

  it('keeps polling for approval when delivery is uncertain without resending the link', async () => {
    upstream()
    mock.send.mockRejectedValueOnce(new Error('Provider response was lost.'))
    const { db } = makeDb()
    const config = getWhmcsConfig(fixtureWorkspace)!
    await expect(issueVerification(db, config, input)).resolves.toMatchObject({ state: 'pending', linkDelivery: 'review' })
    await expect(issueVerification(db, config, input)).resolves.toMatchObject({ state: 'pending', linkDelivery: 'review' })
    expect(mock.send).toHaveBeenCalledTimes(1)
    await workWhmcsVerification(db, config)
    await expect(verificationState(db, fixtureWorkspace, fixtureConversation)).resolves.toMatchObject({ state: 'verified' })
    expect(mock.send).toHaveBeenCalledTimes(1)
  })

  it('reports a closed messaging window without polling for approval', async () => {
    upstream()
    mock.send.mockRejectedValueOnce(new SupportMessagingWindowClosed('Social messaging window is closed'))
    const { db } = makeDb()
    const config = getWhmcsConfig(fixtureWorkspace)!
    await expect(issueVerification(db, config, input)).resolves.toEqual({ state: 'unavailable', linkDelivery: 'window_closed' })
    await expect(verificationState(db, fixtureWorkspace, fixtureConversation)).resolves.toMatchObject({
      state: 'unavailable', linkDelivery: 'window_closed',
    })
    await expect(workWhmcsVerification(db, config)).resolves.toBe(false)
  })

  it('schedules a healthy pending challenge for another check in ten seconds', async () => {
    upstream('pending')
    const { db, job } = makeDb()
    const config = getWhmcsConfig(fixtureWorkspace)!
    await issueVerification(db, config, input)
    const before = Date.now()
    await workWhmcsVerification(db, config)
    expect(Date.parse(job()!.available_at)).toBeGreaterThanOrEqual(before + 10_000)
    expect(Date.parse(job()!.available_at)).toBeLessThanOrEqual(Date.now() + 10_000)
    expect(job()!.poll_attempts).toBe(0)
    await expect(workWhmcsVerification(db, config)).resolves.toBe(false)
  })
})
