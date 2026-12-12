import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'

const h = vi.hoisted(() => ({
  post: vi.fn(), history: vi.fn(), connection: vi.fn(), quota: vi.fn(), send: vi.fn(),
}))
vi.mock('./providers/bisup-support', async importOriginal => ({
  ...await importOriginal<typeof import('./providers/bisup-support')>(),
  bisupChat: h.post, bisupHistoryAvailable: h.history, bisupConnection: h.connection, reserveBisupRequest: h.quota,
}))
vi.mock('./support-delivery', () => ({ deliverSupportText: h.send }))
vi.mock('./bisup-account-reply', () => ({ bisupAccountReply: vi.fn(async () => null) }))
vi.mock('./config', () => ({
  loadAiConfig: async () => ({
    provider: 'bisup_support', autoReplyEnabled: true, autoReplyMaxPerConversation: 5,
    supportProfile: { autoReplyChannels: ['website_chat'], routes: { general: { name: 'General', memberIds: ['agent'] } } },
  }),
}))

import { BisupRequestError } from './providers/bisup-support'
import { workBisupSupport } from './bisup-worker'

const job = { id: 'job', account_id: 'workspace', channel_id: 'channel', conversation_id: 'thread',
  message_id: 'message', message_at: new Date().toISOString(), enqueue_order: 1, attempts: 1 }
const activeThread = { assigned_agent_id: null, ai_autoreply_disabled: false, ai_reply_count: 0, status: 'open' }
const results: Record<string, unknown> = {
  conversations: activeThread,
  channels: { kind: 'website_chat', connected: true },
  messages: { sender_type: 'customer', content_type: 'text', content_text: 'ma lai hosting chayo', is_historical: false },
  support_provider_conversations: { remote_id: 'remote', status: 'open', language: 'roman-ne' },
  automations: [],
  support_provider_jobs: { id: 'job' },
}

function database(route = 'applied', canSend = true) {
  const writes: { table: string; value: unknown }[] = []
  const rpc = vi.fn(async (name: string) => {
    const responses: Record<string, unknown> = {
      claim_bisup_support: [job], record_bisup_response: true, begin_bisup_delivery: canSend, apply_ai_support_handoff: route,
    }
    return { data: responses[name] ?? null }
  })
  const from = (table: string) => {
    const result = () => ({ data: results[table], error: null })
    const query = {
      select: () => query, match: () => query, eq: () => query, in: () => query, limit: () => query,
      single: async () => result(), maybeSingle: async () => result(),
      then: (resolve: (value: ReturnType<typeof result>) => void) => resolve(result()),
      upsert: (value: unknown) => { writes.push({ table, value }); return query },
      update: (value: unknown) => { writes.push({ table, value }); return query },
    }
    return query
  }
  return { db: { from, rpc } as unknown as SupabaseClient, writes, rpc }
}

beforeEach(() => {
  vi.clearAllMocks()
  h.quota.mockResolvedValue(true)
})

describe('Bisup support worker', () => {
  it('persists before sending and uses the inbound channel', async () => {
    h.post.mockResolvedValue({ conversationId: 'remote', status: 'open', reply: 'Hajur', sources: [] })
    const { db, rpc, writes } = database()
    expect(await workBisupSupport(db, 'workspace')).toBe(true)
    expect(h.post).toHaveBeenCalledWith('workspace', 'ma lai hosting chayo', 'remote', true)
    expect(rpc.mock.calls.map(([name]) => name)).toEqual(['claim_bisup_support','record_bisup_response','begin_bisup_delivery'])
    expect(h.send).toHaveBeenCalledWith(db, expect.objectContaining({ conversationId: 'thread', channelId: 'channel', reply: 'Hajur' }))
    expect(writes.at(-1)?.value).toMatchObject({ phase: 'done' })
  })

  it('routes null replies to the general roster without sending more text', async () => {
    h.post.mockResolvedValue({ conversationId: 'remote', status: 'handoff', reply: null, sources: [] })
    const { db, rpc } = database()
    await workBisupSupport(db, 'workspace')
    expect(rpc).toHaveBeenCalledWith('apply_ai_support_handoff', expect.objectContaining({ p_department: 'general', p_members: ['agent'] }))
    expect(h.send).not.toHaveBeenCalled()
  })

  it('withholds the acknowledgment when routing fails', async () => {
    h.post.mockResolvedValue({ conversationId: 'remote', status: 'handoff', reply: 'Transferred', sources: [] })
    const { db, rpc } = database('unavailable')
    await workBisupSupport(db, 'workspace')
    expect(rpc).toHaveBeenCalledWith('flag_bisup_job', { p_job: 'job', p_code: 'handoff_routing_failed' })
    expect(h.send).not.toHaveBeenCalled()
  })

  it('checks history and holds uncertain POST outcomes without replaying them', async () => {
    h.post.mockRejectedValue(new BisupRequestError('bisup_transport_unknown', 502))
    h.history.mockResolvedValue(true)
    const { db, rpc } = database()
    await workBisupSupport(db, 'workspace')
    expect(h.post).toHaveBeenCalledTimes(1)
    expect(h.history).toHaveBeenCalledWith('workspace', 'remote')
    expect(rpc).toHaveBeenCalledWith('flag_bisup_job', { p_job: 'job', p_code: 'bisup_history_review' })
    expect(h.send).not.toHaveBeenCalled()
  })

  it('keeps a rate-limited job queued without sending a reply', async () => {
    h.post.mockRejectedValue(new BisupRequestError('bisup_rate_limited', 429, 60))
    const { db, writes } = database()
    await workBisupSupport(db, 'workspace')
    expect(writes.at(-1)?.value).toMatchObject({ phase: 'queued', issue_code: 'bisup_rate_limited' })
    expect(h.history).not.toHaveBeenCalled()
    expect(h.send).not.toHaveBeenCalled()
  })
})
