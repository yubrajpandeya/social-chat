import { NextResponse } from 'next/server'
import { requireRole, toErrorResponse } from '@/lib/auth/account'
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit'
import { loadAiConfig } from '@/lib/ai/config'
import { AI_PROVIDER_DEFAULT_MODEL, MAX_OUTPUT_TOKENS, SIPALU_ONE_MODEL, SIPALU_ONE_CHAT_ENDPOINT, aiContextMessageLimit } from '@/lib/ai/defaults'
import { generateSupportReply } from '@/lib/ai/support-generation'
import { SUPPORT_LANGUAGES } from '@/lib/ai/support-profile'
import { resolveSupportHandoff } from '@/lib/ai/handoff'
import { hasMinRole } from '@/lib/auth/roles'
import { normalizeOpenAiCompatibleBaseUrl } from '@/lib/ai/providers/openai-compatible'
import { AiError, type ChatMessage } from '@/lib/ai/types'
import { getT } from '@/lib/i18n/translate'

const t = getT('Api')

/**
 * POST /api/ai/playground  (agent+)
 *
 * Test-chat with the account's agent WITHOUT touching WhatsApp. Runs the
 * exact same path the auto-reply bot uses — knowledge-base retrieval +
 * `auto_reply` system prompt + the configured provider — so what you see
 * here is what a real customer would get. Reads the config even when the
 * master switch is off (requireActive:false) so you can try it before
 * going live. Stateless: the client sends the running transcript each turn.
 */
export async function POST(request: Request) {
  try {
    const { supabase, accountId, userId, role } = await requireRole('agent')

    const limit = checkRateLimit(`ai-playground:${userId}`, RATE_LIMITS.aiDraft)
    if (!limit.success) return rateLimitResponse(limit)

    const body = await request.json().catch(() => null)
    const rawMessages: unknown[] | null = Array.isArray(body?.messages) ? body.messages : null
    if (!rawMessages) {
      return NextResponse.json({ error: t('ai.messagesRequired') }, { status: 400 })
    }

    const messages: ChatMessage[] = rawMessages
      .filter(
        (m: unknown): m is ChatMessage =>
          !!m &&
          typeof m === 'object' &&
          ((m as ChatMessage).role === 'user' ||
            (m as ChatMessage).role === 'assistant') &&
          typeof (m as ChatMessage).content === 'string' &&
          (m as ChatMessage).content.trim().length > 0,
      )
      .slice(-aiContextMessageLimit())
      .map(message => ({ ...message, content: message.content.trim().slice(0, 4096) }))

    if (messages.length === 0) {
      return NextResponse.json(
        { error: t('ai.sendMessageToTest') },
        { status: 400 },
      )
    }

    const config = await loadAiConfig(supabase, accountId, {
      requireActive: false,
    }).catch((err) => {
      console.error('[ai/playground] loadAiConfig error:', err)
      throw new AiError(t('ai.storedKeyUndecryptable'), {
        code: 'key_decrypt_failed',
        status: 400,
      })
    })
    if (!config) {
      return NextResponse.json(
        {
          error: t('ai.noAgentConfigured'),
          code: 'ai_not_configured',
        },
        { status: 400 },
      )
    }

    if (config.provider === 'bisup_support') {
      return NextResponse.json({ error: 'Use the Bisup Support playground for this provider.' }, { status: 409 })
    }
    const testLanguage = SUPPORT_LANGUAGES.find(lang => lang === body.language)
    const result = await generateSupportReply({
      db: supabase, accountId, config, messages, mode: 'auto_reply',
      testLanguage, useKnowledge: body.use_knowledge !== false,
      preview: body.preview === true && hasMinRole(role, 'admin'),
    })
    let reply = result.text
    let simulation = null
    if (result.handoff) {
      const target = resolveSupportHandoff(config, result, messages, testLanguage)
      let available = !target.name && target.members.length === 0
      if (target.members.length) {
        const { count, error } = await supabase.from('profiles').select('user_id', { count: 'exact', head: true })
          .eq('account_id', accountId).in('user_id', target.members).in('account_role', ['owner', 'admin', 'agent'])
        available = !error && (count ?? 0) > 0
      }
      reply = available ? target.successReply : target.failureReply
      simulation = { available, department: target.department, target: target.name }
    }
    const sipalu = config.provider === 'openai_compatible' && (
      config.model === SIPALU_ONE_MODEL || normalizeOpenAiCompatibleBaseUrl(config.baseUrl ?? '') === SIPALU_ONE_CHAT_ENDPOINT
    )
    return NextResponse.json({
      reply, handoff: result.handoff, simulation, latencyMs: result.latencyMs, usage: result.usage,
      knowledgeCount: result.knowledgeCount, promptPreview: result.promptPreview,
      model: { name: config.model || AI_PROVIDER_DEFAULT_MODEL[config.provider], provider: config.provider,
        maxOutputTokens: MAX_OUTPUT_TOKENS, thinkingDisabled: sipalu, contextMessages: aiContextMessageLimit() },
    })
  } catch (err) {
    if (err instanceof AiError) {
      return NextResponse.json(
        { error: err.message, code: err.code },
        { status: err.status },
      )
    }
    return toErrorResponse(err)
  }
}
