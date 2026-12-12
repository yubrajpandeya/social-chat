import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { bisupChat, bisupHistoryAvailable } from './bisup-support'

beforeEach(() => {
  vi.stubEnv('BISUP_SUPPORT_WORKSPACE_ID', 'test-workspace')
  vi.stubEnv('BISUP_SUPPORT_BASE_URL', '')
  vi.stubEnv('BISUP_SUPPORT_INTEGRATION_TOKEN', '')
  vi.stubEnv('BISUP_SUPPORT_ALLOW_ANONYMOUS', '')
})
afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
})

describe('Bisup Support provider', () => {
  it('sends only the current customer turn and reuses the remote conversation ID', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, request) => {
      expect(String(url)).toBe('https://support.bisup.com/api/v1/chat')
      expect(request?.method).toBe('POST')
      expect(new Headers(request?.headers).has('Authorization')).toBe(false)
      return Response.json({ status: 'open', reply: 'Hajur', conversation_id: 'abc-1', sources: [{ title: 'Example', url: 'javascript:invalid' }] })
    })
    const first = await bisupChat('test-workspace', 'ma lai hosting chayo', null)
    expect(first).toMatchObject({ conversationId: 'abc-1', reply: 'Hajur', sources: [{ title: 'Example', url: undefined }] })
    await bisupChat('test-workspace', 'wordpress website ho', first.conversationId)
    expect(fetch.mock.calls.map(([, req]) => JSON.parse(req!.body as string))).toEqual([
      { message: 'ma lai hosting chayo', conversation_id: null },
      { message: 'wordpress website ho', conversation_id: 'abc-1' },
    ])
  })

  it('requires opt-in for live anonymous chat and keeps the token server-side', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch')
    await expect(bisupChat('test-workspace', 'Hello', null, true)).rejects.toMatchObject({ code: 'bisup_credentials' })
    await expect(bisupChat('other', 'Hello', null)).rejects.toMatchObject({ code: 'bisup_workspace' })
    expect(fetch).not.toHaveBeenCalled()
    vi.stubEnv('BISUP_SUPPORT_INTEGRATION_TOKEN', 'integration-test')
    fetch.mockResolvedValueOnce(Response.json({ status: 'handoff', reply: null, conversation_id: 'abc' }))
    await expect(bisupChat('test-workspace', 'Hello', null, true)).resolves.toMatchObject({ status: 'handoff', reply: null })
    expect(new Headers(fetch.mock.calls[0][1]?.headers).get('Authorization')).toBe('Bearer integration-test')
  })

  it('separates retryable rate limits from uncertain transport failures', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response('', { status: 429, headers: { 'Retry-After': '120' } }))
      .mockRejectedValueOnce(new Error('Timeout'))
      .mockResolvedValueOnce(new Response('{}', { status: 200 }))
    await expect(bisupChat('test-workspace', 'Hello', 'abc')).rejects.toMatchObject({ code: 'bisup_rate_limited', retryAfterSeconds: 120 })
    await expect(bisupChat('test-workspace', 'Hello', 'abc')).rejects.toMatchObject({ code: 'bisup_transport_unknown' })
    vi.stubEnv('BISUP_SUPPORT_ALLOW_ANONYMOUS', 'true')
    await expect(bisupHistoryAvailable('test-workspace', 'abc')).resolves.toBe(true)
    expect(fetch.mock.calls.slice(1).map(([uri, request]) => [String(uri), request?.method])).toEqual([
      ['https://support.bisup.com/api/v1/chat', 'POST'],
      ['https://support.bisup.com/api/v1/chat/abc/messages', undefined],
    ])
  })
})
