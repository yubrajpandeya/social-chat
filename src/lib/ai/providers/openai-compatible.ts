import { AiError, type AiUsage, type ProviderResult } from '../types'
import {
  MAX_OUTPUT_TOKENS,
  SIPALU_ONE_CHAT_ENDPOINT,
  SIPALU_ONE_MAX_OUTPUT_TOKENS,
  SIPALU_ONE_MODEL,
} from '../defaults'
import {
  mergeConsecutive,
  normalizeUsage,
  openAiToolArguments,
  providerHttpError,
  toNetworkError,
  type ProviderArgs,
} from './shared'
import { isDeliverableUrl } from '@/lib/webhooks/ssrf'
import { isBlockedDestinationError, pinnedFetch } from '@/lib/webhooks/pinned-fetch'
import { getT } from '@/lib/i18n/translate'

const t = getT('LibErrors')

const PRIVATE_HOST_ALLOWLIST_ENV = 'AI_PROVIDER_ALLOWED_PRIVATE_HOSTS'
const PROVIDER_NAME = 'OpenAI-compatible provider'
const EMPTY_REPLY_MESSAGES = {
  empty_response: 'ai.emptyResponse',
  output_token_limit: 'ai.sipaluOutputTokenLimit',
  reasoning_only_response: 'ai.sipaluReasoningOnlyResponse',
} as const

function normalizeHost(host: string): string {
  return host.trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '')
}

function allowedPrivateHosts(): Set<string> {
  return new Set(
    (process.env[PRIVATE_HOST_ALLOWLIST_ENV] ?? '')
      .split(',')
      .map(normalizeHost)
      .filter(Boolean),
  )
}

function blockedUrlError(): AiError {
  return new AiError(t('ai.compatBlockedUrl', { envVar: PRIVATE_HOST_ALLOWLIST_ENV }), {
    code: 'blocked_url',
    status: 400,
  })
}

export function normalizeOpenAiCompatibleBaseUrl(baseUrl: string): string {
  const value = baseUrl.trim().replace(/\/+$/, '')
  if (!value) {
    throw new AiError(t('ai.compatBaseUrlRequired'), {
      code: 'invalid_base_url',
      status: 400,
    })
  }

  let parsed: URL
  try {
    parsed = new URL(value)
  } catch {
    throw new AiError(t('ai.compatBaseUrlInvalid'), {
      code: 'invalid_base_url',
      status: 400,
    })
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new AiError(t('ai.compatBaseUrlProtocol'), {
      code: 'invalid_base_url',
      status: 400,
    })
  }

  if (parsed.protocol === 'http:' && !allowedPrivateHosts().has(normalizeHost(parsed.hostname))) {
    throw new AiError(t('ai.compatBaseUrlHttpsRequired', { envVar: PRIVATE_HOST_ALLOWLIST_ENV }), {
      code: 'invalid_base_url',
      status: 400,
    })
  }

  if (parsed.username || parsed.password) {
    throw new AiError(t('ai.compatBaseUrlCredentials'), {
      code: 'invalid_base_url',
      status: 400,
    })
  }

  if (parsed.search || parsed.hash) {
    throw new AiError(t('ai.compatBaseUrlQuery'), {
      code: 'invalid_base_url',
      status: 400,
    })
  }

  const normalized = parsed.toString().replace(/\/+$/, '')
  return normalized.endsWith('/chat/completions')
    ? normalized
    : `${normalized}/chat/completions`
}

interface OpenAiCompatibleResponse {
  choices?: {
    finish_reason?: unknown
    message?: { content?: unknown; reasoning?: unknown; reasoning_content?: unknown; tool_calls?: unknown }
  }[]
  usage?: {
    prompt_tokens?: number
    completion_tokens?: number
    total_tokens?: number
    completion_tokens_details?: { reasoning_tokens?: number }
  }
}

function normalizedFinishReason(reason: unknown) {
  switch (reason) {
    case 'stop':
    case 'length':
    case 'content_filter':
    case 'tool_calls':
    case 'function_call':
      return reason
    default:
      return reason == null ? null : 'other'
  }
}

function combineUsage(first: AiUsage | null, second: AiUsage | null): AiUsage | null {
  if (!first || !second) return first ?? second
  return {
    promptTokens: first.promptTokens + second.promptTokens,
    completionTokens: first.completionTokens + second.completionTokens,
    totalTokens: first.totalTokens + second.totalTokens,
  }
}

export async function generateOpenAiCompatible(
  args: ProviderArgs,
): Promise<ProviderResult> {
  const { apiKey, model, systemPrompt, messages, timeoutMs, baseUrl, proposalTool } = args
  const endpoint = normalizeOpenAiCompatibleBaseUrl(baseUrl ?? '')
  const isSipaluOne = endpoint === SIPALU_ONE_CHAT_ENDPOINT || model === SIPALU_ONE_MODEL
  const maxTokens = isSipaluOne ? SIPALU_ONE_MAX_OUTPUT_TOKENS : MAX_OUTPUT_TOKENS
  const urlOptions = { allowPrivateHosts: allowedPrivateHosts() }

  let deliverable = false
  try {
    deliverable = await isDeliverableUrl(endpoint, urlOptions)
  } catch {
    deliverable = false
  }

  if (!deliverable) throw blockedUrlError()

  const signal = AbortSignal.timeout(timeoutMs)
  const history = mergeConsecutive(messages)
  let firstAttemptUsage: AiUsage | null = null

  for (let attempt = 1; ; attempt++) {
    const prompt = attempt === 1
      ? systemPrompt
      : `${systemPrompt}\n\nAnswer directly and briefly. Output only the final reply.`

    let res: Response
    try {
      signal.throwIfAborted()
      res = await pinnedFetch(endpoint, {
        method: 'POST',
        redirect: 'manual',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model,
          messages: [{ role: 'system', content: prompt }, ...history],
          stream: false,
          max_tokens: maxTokens,
          ...(proposalTool ? { tools: [{ type: 'function', function: proposalTool }] } : {}),
          ...(isSipaluOne ? { chat_template_kwargs: { enable_thinking: false } } : {}),
        }),
        signal,
      }, urlOptions)
    } catch (err) {
      if (isBlockedDestinationError(err)) throw blockedUrlError()
      throw toNetworkError(signal.aborted ? signal.reason : err)
    }

    if (!res.ok) {
      throw await providerHttpError(PROVIDER_NAME, res, { includeDetail: !isSipaluOne })
    }

    const data = (await res.json().catch(() => null)) as OpenAiCompatibleResponse | null
    if (signal.aborted) throw toNetworkError(signal.reason)

    const choice = data?.choices?.[0]
    const content = openAiToolArguments(choice?.message?.tool_calls, proposalTool?.name) ??
      (typeof choice?.message?.content === 'string' ? choice.message.content : '')
    const usage = normalizeUsage({
      prompt: data?.usage?.prompt_tokens,
      completion: data?.usage?.completion_tokens,
      total: data?.usage?.total_tokens,
    })
    const finishReason = isSipaluOne ? normalizedFinishReason(choice?.finish_reason) : null
    const exhaustedBudget = isSipaluOne && (finishReason === 'length' || (
      choice != null && finishReason === null && (usage?.completionTokens ?? 0) >= maxTokens
    ))

    // Some Qwen deployments return raw think tags when a reasoning parser is absent.
    // Qwen3.5 can prefill the opening tag so an unpaired closing tag is meaningful.
    const lastThinkTag = isSipaluOne
      ? [...content.matchAll(/<\/?think\s*>/gi)].at(-1)
      : undefined
    let text = content
    if (lastThinkTag) {
      text = lastThinkTag[0].startsWith('</')
        ? content.slice(lastThinkTag.index + lastThinkTag[0].length)
        : ''
    }
    // An exhausted generation can end before Qwen closes a prefilled think block.
    if (text.trim() && !exhaustedBudget) {
      return { text, usage: combineUsage(firstAttemptUsage, usage) }
    }

    if (!isSipaluOne) {
      throw new AiError(t('ai.emptyResponse', { provider: PROVIDER_NAME }), { code: 'empty_response' })
    }

    const reasoningTokens = data?.usage?.completion_tokens_details?.reasoning_tokens
    const hasReasoningTokens = typeof reasoningTokens === 'number'
      && Number.isSafeInteger(reasoningTokens) && reasoningTokens > 0
    const hasReasoningField = [choice?.message?.reasoning, choice?.message?.reasoning_content].some(
      (value) => typeof value === 'string' && value.trim().length > 0,
    )
    const hasReasoning = Boolean(lastThinkTag) || hasReasoningField || (choice != null && hasReasoningTokens)
    const code = exhaustedBudget ? 'output_token_limit'
      : hasReasoning ? 'reasoning_only_response'
        : 'empty_response'
    const willRetry = attempt === 1 && (exhaustedBudget || (
      hasReasoning && (finishReason === 'stop' || finishReason === null)
    ))

    console.warn('[ai/sipalu-one] No final reply', {
      attempt,
      code,
      finishReason,
      hasReasoning,
      promptTokens: usage?.promptTokens ?? null,
      completionTokens: usage?.completionTokens ?? null,
      maxTokens,
      willRetry,
    })

    if (!willRetry) {
      throw new AiError(t(EMPTY_REPLY_MESSAGES[code], { provider: PROVIDER_NAME }), { code })
    }
    firstAttemptUsage = usage
  }
}
