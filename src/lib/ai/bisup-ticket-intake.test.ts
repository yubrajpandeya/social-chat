import type { SupabaseClient } from '@supabase/supabase-js'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { WhmcsGrant } from '@/lib/integrations/whmcs'
import { fixtureChannel, fixtureConversation, fixtureExpiry, fixtureIdentity, fixtureWorkspace } from '@/lib/integrations/whmcs-addon.fixture'
import { bisupAccountReply } from './bisup-account-reply'

vi.mock('@/lib/integrations/whmcs-addon-contract', async () => ({
  installedWhmcsContract: () => fixtureContract,
}))
import { fixtureContract } from '@/lib/integrations/whmcs-addon.fixture'

const mock = vi.hoisted(() => ({ verification: vi.fn() }))
vi.mock('@/lib/integrations/whmcs-verification', () => ({
  verificationState: mock.verification, issueVerification: vi.fn(),
}))

const requestId = '11111111-2222-3333-4444-555555555555'
const grant: WhmcsGrant = {
  id: 'grant-1', account_id: fixtureWorkspace, channel_id: fixtureChannel, conversation_id: fixtureConversation,
  client_id: '12', addon_user_id: '21', token: 'e7'.repeat(32), scopes: ['services','ticket.create'],
  verified_at: new Date().toISOString(), expires_at: new Date(Date.now() + 60_000).toISOString(), revoked_at: null,
}

const ok = (data: object) => Response.json({ ok: true, data })

type DraftRow = { id: string; session_id: string; intake_step: string | null; payload: unknown; state: string }

function harness() {
  let draft: DraftRow | undefined
  const rpc = vi.fn(async (name: string, args: Record<string, unknown>) => {
    switch (name) {
      case 'start_whmcs_ticket_intake':
        if (draft) return { data: null }
        draft = { id: requestId, session_id: grant.id, intake_step: 'subject', payload: {}, state: 'collecting' }
        return { data: requestId }
      case 'advance_whmcs_ticket_intake':
        if (!draft || draft.state !== 'collecting' || draft.intake_step !== args.p_step) return { data: false }
        draft.intake_step = args.p_next as string | null
        draft.payload = args.p_payload
        if (!draft.intake_step) draft.state = 'draft'
        return { data: true }
      case 'cancel_whmcs_ticket_draft':
        if (!draft) return { data: false }
        draft = undefined
        return { data: true }
      case 'claim_whmcs_ticket':
        if (!draft || draft.state !== 'draft' || args.p_request !== requestId) return { data: [] }
        draft.state = 'submitting'
        return { data: [draft] }
      case 'finish_whmcs_ticket':
        if (draft) draft.state = 'confirmed'
        return { data: null }
      default:
        throw new Error('Unexpected RPC ' + name)
    }
  })
  const query = {
    select: () => query, eq: () => query, gt: () => query,
    maybeSingle: async () => ({ data: draft?.state === 'collecting' ? draft : null }),
  }
  const db = { rpc, from: () => query } as unknown as SupabaseClient
  const post = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
    const route = (url as URL).searchParams.get('route')
    const own = { id: '42', client: '12', name: 'WordPress Hosting', status: 'Active', domain: '', renewal: '' }
    const other = { ...own, id: '43', client: '13', name: 'Other client' }
    if (route === '/api/v1/support/services') return ok({ fixture_records: [own, other] })
    if (route === '/api/v1/support/services/42') return ok({ fixture_record: own })
    if (route === '/api/v1/support/services/43') return ok({ fixture_record: other })
    if (route === '/api/v1/support/sessions/validate') return ok({ fixture_session: { status: 'valid', ...fixtureIdentity() } })
    if (route === '/api/v1/support/tickets') return ok({ fixture_ticket_result: { id: '60', number: '123456' } })
    throw new Error('Unexpected synthetic WHMCS route ' + route)
  })
  const send = (message: string, language: 'en' | 'roman-ne' = 'en') => bisupAccountReply(db, {
    accountId: fixtureWorkspace, conversationId: fixtureConversation, messageId: 'message', message, language, receivedAt: fixtureExpiry(),
  })
  return { send, post, rpc, state: () => draft?.state }
}

beforeEach(() => {
  mock.verification.mockReset().mockResolvedValue({ state: 'verified', grant })
  vi.stubEnv('BISUP_WORKSPACE', fixtureWorkspace)
  vi.stubEnv('BISUP_INTEGRATION', 'fixture')
  vi.stubEnv('BISUP_SECRET', 'd3'.repeat(32))
  vi.stubEnv('BISUP_WHMCS_TICKET_WRITES', 'true')
  vi.stubEnv('WHMCS_URL', 'https://portal.example.test')
  vi.stubEnv('WHMCS_DEPARTMENT_TECHNICAL', '5')
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
})

describe('guided WHMCS ticket intake', () => {
  it('collects details in chat and submits at most once after confirmation', async () => {
    const { send, post, rpc, state } = harness()
    expect((await send('ticket kholnu paryo', 'roman-ne'))?.reply).toContain('shirshak')
    expect((await send('Website returning 503'))?.reply).toContain('What happened')
    expect((await send('WordPress went down at 10am'))?.reply).toContain('Which team')
    const choice = (await send('technical'))?.reply
    expect(choice).toContain('Service #42')
    expect(choice).not.toContain('Other client')
    const preview = (await send('Service #42'))?.reply
    expect(preview).toContain('CONFIRM ' + requestId)
    expect(preview).toContain('Website returning 503')
    expect(state()).toBe('draft')
    const actions = () => post.mock.calls.map(([url]) => (url as URL).searchParams.get('route'))
    expect(actions()).not.toContain('/api/v1/support/tickets')

    expect((await send('CONFIRM ' + requestId))?.reply).toContain('#123456')
    expect((await send('CONFIRM ' + requestId))?.reply).not.toContain('#123456')
    expect(actions().filter(action => action === '/api/v1/support/tickets')).toHaveLength(1)
    const ticket = post.mock.calls.find(([url]) => (url as URL).searchParams.get('route') === '/api/v1/support/tickets')
    expect(JSON.parse(String(ticket?.[1]?.body))).toMatchObject({
      fixture_ticket: { serviceId: '42', departmentId: '5' }, fixture_idempotency_key: requestId,
    })
    expect(rpc).toHaveBeenCalledWith('finish_whmcs_ticket', { p_request: requestId, p_ticket_id: '60', p_number: '123456' })
  })

  it('keeps credential-like text out of the draft and rejects an unowned service', async () => {
    const { send, rpc, post, state } = harness()
    await send('/ticket')
    expect((await send('My PIN is 123456'))?.reply).toContain('client area')
    expect(rpc.mock.calls.map(([name]) => name)).toEqual(['start_whmcs_ticket_intake'])
    await send('Site error')
    await send('The site shows a 503')
    await send('technical')
    expect((await send('Service #43'))?.reply).not.toContain('CONFIRM')
    expect(state()).toBe('collecting')
    expect((await send('/cancel-ticket'))?.reply).toContain('discarded')
    expect(state()).toBeUndefined()
    expect(post.mock.calls.every(([url]) => (url as URL).searchParams.get('route') !== '/api/v1/support/tickets')).toBe(true)
  })

  it('requires no service selection when the verified grant lacks the services scope', async () => {
    mock.verification.mockResolvedValue({ state: 'verified', grant: { ...grant, scopes: ['ticket.create'] } })
    const { send, post } = harness()
    await send('/ticket')
    await send('Site error')
    await send('The site shows a 503')
    expect((await send('technical'))?.reply).toContain('CONFIRM ' + requestId)
    expect(post.mock.calls.every(([url]) => (url as URL).searchParams.get('route') === '/api/v1/support/sessions/validate')).toBe(true)
  })
})
