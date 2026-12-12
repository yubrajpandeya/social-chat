import { buildSystemPrompt } from './defaults'
import { generateReply } from './generate'
import type { AiConfig } from './types'

/**
 * Check liveness, auth, and customer-facing generation against the
 * configured provider/model with a synthetic support request. Throws `AiError`
 * (invalid_key / rate_limited / network / timeout) on failure, resolves
 * on success. Used by the settings "Test key" button and before
 * persisting a config — the same "verify before save" discipline the
 * WhatsApp config uses with Meta.
 */
export async function validateAiCredentials(config: AiConfig): Promise<void> {
  await generateReply({
    config,
    systemPrompt: buildSystemPrompt({ userPrompt: null, mode: 'draft' }),
    messages: [{ role: 'user', content: 'My website shows an HTTP 500 error. What should I check first?' }],
  })
}
