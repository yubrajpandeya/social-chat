import type { SupabaseClient } from '@supabase/supabase-js'
import { buildSystemPrompt } from './defaults'
import { generateReply, stripHandoffMarkers } from './generate'
import { retrieveKnowledge } from './knowledge'
import { latestUserMessage } from './query'
import type { SupportLanguage } from './support-profile'
import type { AiConfig, ChatMessage } from './types'

export async function generateSupportReply(args: {
  db: SupabaseClient
  accountId: string
  config: AiConfig
  messages: ChatMessage[]
  mode: 'auto_reply' | 'draft'
  testLanguage?: SupportLanguage
  useKnowledge?: boolean
  preview?: boolean
  authorizedAccountContext?: string
}) {
  const { db, accountId, config, messages, mode, testLanguage, authorizedAccountContext } = args
  const knowledge = args.useKnowledge === false ? [] : await retrieveKnowledge(db, accountId, config, latestUserMessage(messages))
  const systemPrompt = buildSystemPrompt({
    userPrompt: config.systemPrompt, workspaceName: config.workspaceName, profile: config.supportProfile,
    mode, knowledge, testLanguage, authorizedAccountContext,
  })
  const started = performance.now()
  const transcript = messages.map(message => ({
    ...message,
    content: stripHandoffMarkers(message.content) || '[Message omitted]',
  }))
  const result = await generateReply({ config, systemPrompt, messages: transcript })
  const latencyMs = Math.round(performance.now() - started)
  // Rebuild the preview without private instructions, messages, account records, or excerpts.
  const promptPreview = args.preview ? buildSystemPrompt({
    mode, testLanguage,
    userPrompt: config.systemPrompt ? '[Workspace instructions redacted]' : null,
    profile: { companyName: '[Workspace identity redacted]', defaultLanguage: config.supportProfile?.defaultLanguage },
    knowledge: knowledge.length ? [`[${knowledge.length} knowledge excerpts redacted]`] : [],
  }) : undefined
  return { ...result, latencyMs, knowledgeCount: knowledge.length, promptPreview }
}
