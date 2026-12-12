import { BISUP_CHAT_PATH, BISUP_HEALTH_PATH, BISUP_HISTORY_PATH, BISUP_SUPPORT_URL } from '../bisup-contract'
import { AiError } from '../types'
import type { SupabaseClient } from '@supabase/supabase-js'

export interface BisupResponse {
  conversationId: string
  reply: string | null
  status: 'open' | 'handoff' | 'resolved'
  sources: { title: string; url?: string }[]
}

export function bisupConnection(accountId: string, live = false) {
  if (accountId !== process.env.BISUP_SUPPORT_WORKSPACE_ID) {
    throw new AiError('Bisup Support is unavailable for this workspace.', { code: 'bisup_workspace', status: 503 })
  }
  const key = process.env.BISUP_SUPPORT_INTEGRATION_TOKEN?.trim()
  if (live && (!key && process.env.BISUP_SUPPORT_ALLOW_ANONYMOUS !== 'true')) {
    throw new AiError('Bisup Support live credentials are missing.', { code: 'bisup_credentials', status: 503 })
  }
  const url = URL.parse(process.env.BISUP_SUPPORT_BASE_URL || BISUP_SUPPORT_URL)
  if (!url || url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new AiError('Bisup Support requires a configured HTTPS origin.', { code: 'bisup_url', status: 503 })
  }
  return { origin: url.origin, headers: key ? { Authorization: `Bearer ${key}` } : {} as Record<string, string> }
}

export class BisupRequestError extends AiError {
  constructor(code: string, status: number, readonly retryAfterSeconds?: number) {
    super('Bisup Support could not complete the request.', { code, status })
  }
}

async function request(accountId: string, path: string, init: RequestInit = {}, live = false) {
  const { origin, headers } = bisupConnection(accountId, live)
  let res: Response
  try {
    res = await fetch(new URL(path, origin), {
      ...init,
      headers: { ...headers, ...(init.body ? { 'Content-Type': 'application/json' } : {}) },
      signal: AbortSignal.timeout(12_000), cache: 'no-store', redirect: 'error',
    })
  } catch {
    throw new BisupRequestError('bisup_transport_unknown', 502)
  }
  if (!res.ok) {
    if (res.status === 429) {
      const header = res.headers.get('retry-after')
      const seconds = header && /^\d+$/.test(header) ? Number(header)
        : header ? Math.ceil((Date.parse(header) - Date.now()) / 1000) : NaN
      throw new BisupRequestError('bisup_rate_limited', 429, Number.isFinite(seconds) ? Math.max(10, seconds) : 60)
    }
    throw new BisupRequestError(res.status >= 500 ? 'bisup_upstream_unknown' : 'bisup_rejected', 502)
  }
  return res
}

export async function bisupHealth(accountId: string) {
  await request(accountId, BISUP_HEALTH_PATH)
}

export async function reserveBisupRequest(db: SupabaseClient, accountId: string) {
  const configured = Number(process.env.BISUP_SUPPORT_REQUESTS_PER_MINUTE)
  const p_per_minute = process.env.BISUP_SUPPORT_INTEGRATION_TOKEN?.trim() && Number.isInteger(configured) && configured > 0 ? Math.min(configured, 600) : 15
  const { data, error } = await db.rpc('reserve_bisup_request', { p_account: accountId, p_per_minute })
  if (error) throw error
  return data === true
}

export const isBisupConversationId = (value: unknown): value is string =>
  typeof value === 'string' && /^[A-Za-z0-9_-]{1,200}$/.test(value)

function sourceList(value: unknown): BisupResponse['sources'] {
  if (!Array.isArray(value)) return []
  return value.slice(0, 20).flatMap(source => {
    const address = typeof source === 'string' ? source : source?.url
    const url = typeof address === 'string' ? URL.parse(address) : null
    const safeUrl = url?.protocol === 'https:' && !url.username && !url.password ? url.href : undefined
    const title = typeof source?.title === 'string' ? source.title : typeof source === 'string' ? source : safeUrl
    return title?.trim() ? [{ title: title.trim().slice(0, 300), url: safeUrl }] : []
  })
}

export async function bisupChat(accountId: string, message: string, conversationId: string | null, live = false): Promise<BisupResponse> {
  const res = await request(accountId, BISUP_CHAT_PATH, {
    method: 'POST', body: JSON.stringify({ message, conversation_id: conversationId }),
  }, live)
  const data = await res.json().catch(() => null)
  if (!isBisupConversationId(data?.conversation_id) ||
      (conversationId !== null && data.conversation_id !== conversationId) ||
      !['open', 'handoff', 'resolved'].includes(data.status) ||
      (data.reply !== null && typeof data.reply !== 'string') ||
      (data.status === 'open' && !data.reply?.trim())) {
    throw new BisupRequestError('bisup_invalid_response', 502)
  }
  return { conversationId: data.conversation_id, status: data.status,
    reply: data.reply?.trim().slice(0, 4096) || null, sources: sourceList(data.sources) }
}

/** The published history response has no correlation IDs or response schema. */
export async function bisupHistoryAvailable(accountId: string, conversationId: string) {
  if (!isBisupConversationId(conversationId)) return false
  return request(accountId, BISUP_HISTORY_PATH.replace('{conversation_id}', conversationId), {}, true)
    .then(() => true, () => false)
}
