import { requireRole, toErrorResponse } from '@/lib/auth/account'
import { randomUUID } from 'node:crypto'
import { supabaseAdmin } from '@/lib/ai/admin-client'
import { loadAiConfig } from '@/lib/ai/config'
import { bisupChat, bisupHealth, isBisupConversationId, reserveBisupRequest } from '@/lib/ai/providers/bisup-support'
import { checkRateLimit, rateLimitResponse } from '@/lib/rate-limit'
import { decrypt, encrypt } from '@/lib/whatsapp/encryption'
import { containsSupportSecret } from '@/lib/integrations/whmcs'
import { accountIntent } from '@/lib/ai/bisup-account-reply'
import { AiError } from '@/lib/ai/types'

const reply = (data: object, status = 200) => Response.json(data, { status, headers: { 'Cache-Control': 'no-store' } })

export async function POST(request: Request) {
  try {
    const { supabase, accountId, userId } = await requireRole('agent')
    const limit = checkRateLimit(`bisup-playground:${userId}`, { limit: 10, windowMs: 60_000 })
    if (!limit.success) return rateLimitResponse(limit)
    const config = await loadAiConfig(supabase, accountId, { requireActive: false })
    if (config?.provider !== 'bisup_support') return reply({ error: 'Select Bisup Support in Configuration.' }, 409)
    const body = await request.json().catch(() => null)
    if (body?.operation === 'review') {
      let review
      try {
        if (typeof body.reviewToken !== 'string' || body.reviewToken.length > 1800 || body.reviewToken.split(':').length !== 3 ||
          typeof body.passed !== 'boolean') throw new Error()
        review = JSON.parse(decrypt(body.reviewToken))
        if (review.type !== 'bisup-language-review' || review.accountId !== accountId || review.userId !== userId ||
            !(review.expires > Date.now())) throw new Error()
      } catch {
        return reply({ error: 'This language review has expired.' }, 400)
      }
      const result = await supabaseAdmin().from('bisup_language_reviews').upsert({ account_id: accountId,
        review_id: review.id, language: review.language, passed: body.passed }, { onConflict: 'review_id', ignoreDuplicates: true })
      if (result.error) throw new Error('Language review could not be saved')
      return reply({ saved: true })
    }
    if (body?.operation === 'health') {
      await bisupHealth(accountId)
      return reply({ status: 'available' })
    }
    if (body?.operation === 'handoff') {
      const roster = config.supportProfile?.routes?.general
      const members = roster?.memberIds.length ? roster.memberIds : config.handoffAgentId ? [config.handoffAgentId] : []
      const result = members.length ? await supabase.from('profiles').select('user_id', { count: 'exact', head: true })
        .eq('account_id', accountId).in('user_id', members).in('account_role', ['owner', 'admin', 'agent']) : null
      return reply({ handoff: !result?.error && !!result?.count, target: roster?.name || 'General support' })
    }
    const message = typeof body?.message === 'string' ? body.message.trim() : ''
    if (!message || message.length > 2048 || containsSupportSecret(message) || accountIntent(message)) {
      return reply({ error: 'Use a public support test message. Try the WHMCS simulation for account and ticket requests.' }, 400)
    }
    let remote = null
    if (body.session !== null) {
      try {
        if (typeof body.session !== 'string' || body.session.length > 1800 || body.session.split(':').length !== 3) throw new Error()
        const data = JSON.parse(decrypt(body.session))
        if (data.type !== 'bisup-playground' || data.accountId !== accountId || data.userId !== userId ||
            !(data.expires > Date.now()) || !isBisupConversationId(data.remote)) throw new Error()
        remote = data.remote
      } catch {
        return reply({ error: 'The playground session has expired. Start a new conversation.' }, 400)
      }
    }
    if (!await reserveBisupRequest(supabaseAdmin(), accountId)) return reply({ error: 'The support API quota is busy. Try again shortly.' }, 429)
    const expectedLanguage = ['en','ne','roman-ne','mixed'].find(language => language === body.expectedLanguage)
    const start = Date.now()
    const result = await bisupChat(accountId, message, remote)
    const session = result.status === 'open' ? encrypt(JSON.stringify({
      type: 'bisup-playground', accountId, userId, expires: Date.now() + 30 * 60_000, remote: result.conversationId,
    })) : null
    const reviewToken = expectedLanguage && result.reply ? encrypt(JSON.stringify({ type: 'bisup-language-review', accountId,
      userId, expires: Date.now() + 30 * 60_000, id: randomUUID(), language: expectedLanguage })) : null
    return reply({ status: result.status, reply: result.reply, sources: result.sources, latencyMs: Date.now() - start, session, reviewToken })
  } catch (error) {
    if (error instanceof AiError) return reply({ error: error.message, code: error.code }, error.status)
    return toErrorResponse(error)
  }
}
