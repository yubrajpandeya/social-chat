import type { AiConfig, ChatMessage, GenerateResult } from './types'
import { getT, type Translate } from '@/lib/i18n/translate'
import { parseGeneration } from './generate'
import type { SupportLanguage } from './support-profile'

/** Longest the quoted customer message runs before we ellipsize it —
 *  keeps the internal note to a glanceable one-liner. */
const MAX_QUOTE_LEN = 160

/**
 * Build the short internal note the auto-reply bot leaves on a
 * conversation when it hands off to a human. Deterministic — composed
 * from context we already have (no extra LLM call / token spend), so it
 * can't fail or add latency to the handoff.
 *
 * Reads as, e.g.:
 *   "🤖 AI agent handed off after 2 replies. Last customer message:
 *    “can I speak to a manager about my refund?”"
 *
 * `replyCount` is the bot's auto-reply tally for the thread (0 when it
 * bailed on the very first inbound without answering).
 */
export function buildHandoffSummary(args: {
  messages: ChatMessage[]
  replyCount: number
  target?: string | null
}, t: Translate = getT('Handoff')): string {
  const { messages, replyCount } = args

  const lastCustomer = [...messages]
    .reverse()
    .find((m) => m.role === 'user' && m.content.trim())

  const base = t('summary', { count: replyCount }) + (args.target ? ` (${args.target})` : '')

  if (!lastCustomer) return base

  const quote = truncate(lastCustomer.content.trim(), MAX_QUOTE_LEN)
  return base + t('lastMessage', { message: quote })
}

function truncate(text: string, max: number): string {
  const collapsed = text.replace(/\s+/g, ' ')
  if (collapsed.length <= max) return collapsed
  return `${collapsed.slice(0, max - 1).trimEnd()}…`
}

const HANDOFF_REPLIES = {
  en: { success: 'I’ve transferred this chat to our support team.', failure: 'I couldn’t transfer this chat right now. Please try again shortly.' },
  ne: { success: 'मैले यो च्याट हाम्रो सहायता टोलीलाई हस्तान्तरण गरेको छु।', failure: 'अहिले यो च्याट हस्तान्तरण गर्न सकिनँ। कृपया केही बेरपछि फेरि प्रयास गर्नुहोस्।' },
  'roman-ne': { success: 'Huss hajur, maile yo chat hamro support team lai transfer gareko chhu.', failure: 'Hajur, ahile yo chat transfer garna sakina. Kripaya ekchhin pachi feri prayas garnuhos.' },
} satisfies Record<SupportLanguage, { success: string; failure: string }>

function inferSupportLanguage(messages: ChatMessage[], fallback: SupportLanguage): SupportLanguage {
  const lastCustomer = messages.findLast(message => message.role === 'user')?.content ?? ''
  if (/[\u0900-\u097f]/u.test(lastCustomer)) return 'ne'
  if (/\b(hajur|malai|ma lai|mero|chayo|chahiyo|chaiyo|garna|garnu|xa|chha|sanga|kati|paryo)\b/i.test(lastCustomer)) return 'roman-ne'
  return /\b(i|my|need|want|please|speak|talk|the|hello|hi)\b/i.test(lastCustomer) ? 'en' : fallback
}

export function resolveSupportHandoff(config: AiConfig, result: GenerateResult, messages: ChatMessage[], testLanguage?: SupportLanguage) {
  const department = result.handoffDepartment ?? 'general'
  const language = testLanguage ?? result.handoffLanguage ?? inferSupportLanguage(messages, config.supportProfile?.defaultLanguage ?? 'en')
  const routes = config.supportProfile?.routes
  const requestedRoute = routes?.[department]
  const target = requestedRoute?.name || requestedRoute?.memberIds.length ? requestedRoute : routes?.general
  const members = target?.name || target?.memberIds.length ? target.memberIds : config.handoffAgentId ? [config.handoffAgentId] : []
  const customReply = requestedRoute?.replies[language] ?? target?.replies[language]
  const replies = HANDOFF_REPLIES[language]
  return {
    department,
    name: target?.name || null,
    members,
    successReply: (customReply && parseGeneration(customReply).text) || replies.success,
    failureReply: replies.failure,
  }
}
