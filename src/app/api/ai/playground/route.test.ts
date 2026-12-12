import { beforeEach, describe, expect, it, vi } from 'vitest'
import { __resetRateLimitForTests } from '@/lib/rate-limit'

const h = vi.hoisted(() => ({ role: 'agent', generate: vi.fn(), lookup: vi.fn() }))
vi.mock('@/lib/auth/account', () => ({
  requireRole: async () => ({
    accountId: 'current-workspace', userId: 'staff-1', role: h.role,
    supabase: { from: h.lookup },
  }),
  toErrorResponse: (error: unknown) => { throw error },
}))
vi.mock('@/lib/ai/config', () => ({ loadAiConfig: async () => ({
  provider: 'openai_compatible', model: 'sipalu-one', baseUrl: 'https://llm.sipalu.ai/v1',
  supportProfile: { routes: { technical: { name: 'Senior Technical Support', memberIds: ['member-1'], replies: { 'roman-ne': 'Huss hajur, maile transfer gareko chhu.' } } } },
}) }))
vi.mock('@/lib/ai/support-generation', () => ({ generateSupportReply: h.generate }))

import { POST } from './route'

const messages = [{ role: 'user', content: 'mero website chalena' }]
const request = (data: Record<string, unknown>) => POST(new Request('https://local.test/api/ai/playground', {
  method: 'POST', body: JSON.stringify({ messages, ...data }),
}))

beforeEach(() => {
  __resetRateLimitForTests()
  h.role = 'agent'
  h.generate.mockImplementation(async ({ preview }) => ({
    text: 'Example reply', handoff: false, latencyMs: 38, knowledgeCount: 2,
    usage: { promptTokens: 100, completionTokens: 15, totalTokens: 115 },
    promptPreview: preview ? '[redacted prompt]' : undefined,
  }))
})

describe('AI playground diagnostics', () => {
  it('permits language and knowledge testing while keeping prompt previews admin-only', async () => {
    const response = await request({ preview: true, use_knowledge: false, language: 'roman-ne' })
    const payload = await response.json()
    expect(h.generate).toHaveBeenCalledWith(expect.objectContaining({ preview: false, testLanguage: 'roman-ne', useKnowledge: false }))
    expect(payload).not.toHaveProperty('promptPreview')
    expect(payload).toMatchObject({ latencyMs: 38, knowledgeCount: 2, usage: { totalTokens: 115 }, model: { thinkingDisabled: true, maxOutputTokens: 1024 } })

    h.role = 'admin'
    expect(await (await request({ preview: true })).json()).toMatchObject({ promptPreview: '[redacted prompt]' })
  })

  it.each([1, 0])('uses a read-only roster lookup for handoff simulation (%i eligible)', async count => {
    const query = {
      select: vi.fn(() => query), eq: vi.fn(() => query),
      in: vi.fn().mockImplementationOnce(() => query).mockResolvedValueOnce({ count, error: null }),
    }
    h.lookup.mockReturnValue(query)
    h.generate.mockResolvedValueOnce({ text: 'Already transferred.', handoff: true, handoffDepartment: 'technical', handoffLanguage: 'roman-ne' })

    const payload = await (await request({})).json()
    expect(query.eq).toHaveBeenCalledWith('account_id', 'current-workspace')
    expect(payload).toMatchObject({ simulation: { department: 'technical', target: 'Senior Technical Support', available: count > 0 } })
    expect(payload.reply).toContain(count ? 'transfer gareko' : 'transfer garna sakina')
  })
})
