import type { SupabaseClient } from '@supabase/supabase-js'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { WhmcsGrant } from '@/lib/integrations/whmcs'
import { bisupAccountReply } from './bisup-account-reply'

const mock = vi.hoisted(() => ({ verification: vi.fn() }))
vi.mock('@/lib/integrations/whmcs-verification', () => ({
  verificationState: mock.verification, issueVerification: vi.fn(),
}))

const requestId = '11111111-2222-3333-4444-555555555555'
const grant: WhmcsGrant = {
  id: 'grant-1', client_id: '12', scopes: ['services','ticket.create'],
  verified_at: new Date().toISOString(), expires_at: new Date(Date.now() + 60_000).toISOString(), revoked_at: null,
}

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
  const post = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
    const body = init?.body as URLSearchParams
    const action = body.get('action')
    if (action === 'GetClientsProducts') return Response.json({ result: 'success', products: { product: [
      { id: '42', clientid: '12', name: 'WordPress Hosting' },
      { id: '43', clientid: '13', name: 'Other client' },
    ] } })
    if (action === 'OpenTicket') return Response.json({ result: 'success', id: 60, tid: '123456' })
    throw new Error('Unexpected WHMCS command ' + action)
  })
  const send = (message: string, language: 'en' | 'roman-ne' = 'en') =>
    bisupAccountReply(db, { accountId: 'workspace', conversationId: 'thread', messageId: 'message', message, language })
  return { send, post, rpc, state: () => draft?.state }
}

beforeEach(() => {
  mock.verification.mockReset().mockResolvedValue({ state: 'verified', grant })
  vi.stubEnv('WHMCS_WORKSPACE_ID', 'workspace')
  vi.stubEnv('WHMCS_API_IDENTIFIER', 'fixture')
  vi.stubEnv('WHMCS_API_SECRET', 'fixture')
  vi.stubEnv('WHMCS_BASE_URL', 'https://portal.example.test')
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
    const actions = () => post.mock.calls.map(([, init]) => (init?.body as URLSearchParams).get('action'))
    expect(actions()).not.toContain('OpenTicket')

    expect((await send('CONFIRM ' + requestId))?.reply).toContain('#123456')
    expect((await send('CONFIRM ' + requestId))?.reply).not.toContain('#123456')
    expect(actions().filter(action => action === 'OpenTicket')).toHaveLength(1)
    const ticket = post.mock.calls.find(([, init]) => (init?.body as URLSearchParams).get('action') === 'OpenTicket')
    expect(Object.fromEntries(ticket?.[1]?.body as URLSearchParams)).toMatchObject({ clientid: '12', serviceid: '42', deptid: '5' })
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
    expect(post.mock.calls.every(([, init]) => (init?.body as URLSearchParams).get('action') !== 'OpenTicket')).toBe(true)
  })

  it('requires no service selection when the verified grant lacks the services scope', async () => {
    mock.verification.mockResolvedValue({ state: 'verified', grant: { ...grant, scopes: ['ticket.create'] } })
    const { send, post } = harness()
    await send('/ticket')
    await send('Site error')
    await send('The site shows a 503')
    expect((await send('technical'))?.reply).toContain('CONFIRM ' + requestId)
    expect(post).not.toHaveBeenCalled()
  })
})
