import type { SupabaseClient } from '@supabase/supabase-js'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { getWhmcsConfig } from './whmcs'
import { disconnectVerification, issueVerification, verificationState, type VerificationJob } from './whmcs-verification'
import { workWhmcsVerification } from './whmcs-verification-worker'
import { fixtureChannel, fixtureContract, fixtureConversation, fixtureExpiry, fixtureIdentity, fixtureWorkspace } from './whmcs-addon.fixture'

const mock = vi.hoisted(() => {
  process.env.ENCRYPTION_KEY = '95'.repeat(32)
  return { send: vi.fn() }
})
vi.mock('./whmcs-addon-contract', () => ({ installedWhmcsContract: () => fixtureContract }))
vi.mock('@/lib/ai/support-delivery', () => ({ deliverSupportText: mock.send }))

const challenge = 'ea'.repeat(32)
const id = '00000000-0000-4000-8000-000000000104'
const token = 'synthetic-grant-77'
const url = 'https://portal.example.test/clientarea?challenge=' + challenge
const inboundAt = new Date().toISOString()
type Data = Record<string, unknown>

function makeDb() {
  let job: (Omit<VerificationJob, 'step'> & { step: string; state: string }) | null = null
  let session: Data | null = null
  const rpc = vi.fn(async (name: string, args: Data) => {
    switch (name) {
      case 'reserve_whmcs_addon_challenge':
        if (args.p_account !== fixtureWorkspace || args.p_conversation !== fixtureConversation || job) return { data: [] }
        job = { id, account_id: fixtureWorkspace, channel_id: fixtureChannel, conversation_id: fixtureConversation,
          external_id: null, encrypted_approval_url: null, state: 'creating', step: 'create', language: 'en',
          inbound_at: inboundAt, inquiry: (args.p_inquiry ?? null) as VerificationJob['inquiry'], record_id: null,
          verified_session_id: null, expires_at: fixtureExpiry(), lease_id: 'lease', poll_attempts: 1 }
        return { data: [{ id, channel: 'messenger' }] }
      case 'claim_whmcs_addon_work':
        if (!job || !['link','poll','notify'].includes(job.step)) return { data: [] }
        job.lease_id = 'lease'
        if (job.step === 'link') job.step = 'link_sending'
        if (job.step === 'notify') job.step = 'notify_sending'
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

function upstream(status = 'approved') {
  return vi.spyOn(globalThis, 'fetch').mockImplementation(async (uri, init) => {
    const route = (uri as URL).searchParams.get('route')
    const headers = new Headers(init?.headers)
    expect(headers.get('X-Bisup-Workspace')).toBe(fixtureWorkspace)
    expect(headers.get('X-Bisup-Conversation')).toBe(fixtureConversation)
    if (route === '/api/v1/support/challenges') {
      expect(JSON.parse(String(init?.body))).toMatchObject({ channel: 'messenger', scopes: expect.arrayContaining(['account:read']) })
      return Response.json({ fixture_challenge: { reference: challenge, approval: url, expiry: fixtureExpiry() } })
    }
    if (route === '/api/v1/support/challenges/' + challenge) return Response.json({ fixture_challenge_state: status })
    if (route === '/api/v1/support/challenges/' + challenge + '/verify') {
      return Response.json({ fixture_grant: { ...fixtureIdentity(['account:read']), token } })
    }
    expect(headers.get('X-Bisup-Grant')).toBe(token)
    if (route === '/api/v1/support/sessions/validate') return Response.json({ fixture_session: { status: 'valid', ...fixtureIdentity(['account:read']) } })
    if (route === '/api/v1/support/account') return Response.json({ fixture_record: {
      id: '12', client: '12', name: 'Fixture', email: 'demo@example.test', status: 'Active',
    } })
    if (route === '/api/v1/support/sessions/revoke') return Response.json({ fixture_revoked: true })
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
    await expect(verificationState(db,fixtureWorkspace,fixtureConversation)).resolves.toMatchObject({ state: 'unverified', grant: null })
    await expect(Promise.all([issueVerification(db,config,input),issueVerification(db,config,input)]))
      .resolves.toEqual(expect.arrayContaining(['started','pending']))
    expect(job()?.encrypted_approval_url).not.toContain(url)
    expect(fetch).toHaveBeenCalledTimes(1)
    await expect(verificationState(db,fixtureWorkspace,fixtureConversation)).resolves.toMatchObject({ state: 'pending', grant: null })
    expect(fetch).toHaveBeenCalledTimes(1)

    await workWhmcsVerification(db,config)
    expect(mock.send).toHaveBeenCalledWith(db, expect.objectContaining({ reply: expect.stringContaining(url) }))
    await workWhmcsVerification(db,config)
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

  it.each(['declined','expired','revoked'])('settles %s challenges without exchange or confirmation', async state => {
    const fetch = upstream(state)
    const { db } = makeDb()
    const config = getWhmcsConfig(fixtureWorkspace)!
    await issueVerification(db,config,input)
    await workWhmcsVerification(db,config)
    await workWhmcsVerification(db,config)
    expect(fetch).toHaveBeenCalledTimes(2)
    expect(mock.send).toHaveBeenCalledTimes(1)
    await expect(verificationState(db,fixtureWorkspace,fixtureConversation)).resolves.toMatchObject({ state, grant: null })
  })

  it('rejects an untrusted approval destination before queuing its link', async () => {
    vi.spyOn(globalThis,'fetch').mockResolvedValue(Response.json({
      fixture_challenge: { reference: challenge, approval: 'https://outside.example.test', expiry: fixtureExpiry() },
    }))
    const { db, job } = makeDb()
    const config = getWhmcsConfig(fixtureWorkspace)!
    await expect(issueVerification(db,config,input)).resolves.toBe('unavailable')
    expect(job()?.encrypted_approval_url).toBeNull()
    await expect(verificationState(db,fixtureWorkspace,fixtureConversation)).resolves.toMatchObject({
      state: 'unavailable', grant: null, retryableChallenge: true,
    })
    expect(mock.send).not.toHaveBeenCalled()
  })
})
