import { isSocialKind, sendSocialMessage, socialReplyWindowOpen } from '@/lib/channels/meta-social'
import { providerKey } from '@/lib/channels/meta-messages'
import { telegramRequest } from '@/lib/channels/telegram'
import { persistBotMessage } from '@/lib/whatsapp/engine-send'
import { decrypt } from '@/lib/whatsapp/encryption'
import { supabaseAdmin } from './admin-client'
import { dispatchInboundToAiReply } from './auto-reply'
import type { SupportChannel } from './support-profile'

export async function dispatchChannelAiReply(args: {
  channelId: string
  kind: SupportChannel
  recipient: string
  inboundId: string
  receivedAt: string
}) {
  const { channelId, kind, recipient, inboundId, receivedAt } = args
  try {
    const db = supabaseAdmin()
    const { data: channel } = await db.from('channels')
      .select('account_id, meta_page_id, meta_paused_at, meta_disconnected_at')
      .eq('id', channelId).eq('kind', kind).eq('connected', true).maybeSingle()
    if (!channel || channel.meta_paused_at || channel.meta_disconnected_at) return
    const accountId = channel.account_id
    const { data: contact } = await db.from('contacts').select('id')
      .eq('account_id', accountId).eq('channel_id', channelId).eq('channel_recipient_id', recipient).maybeSingle()
    if (!contact) return
    const { data: conversation } = await db.from('conversations').select('id, user_id')
      .eq('account_id', accountId).eq('channel_id', channelId).eq('contact_id', contact.id).maybeSingle()
    if (!conversation) return

    await dispatchInboundToAiReply({
      accountId, contactId: contact.id, conversationId: conversation.id, configOwnerUserId: conversation.user_id,
      inboundMessageId: inboundId, channel: kind,
      sendReply: async (reply) => {
        const text = reply.slice(0, isSocialKind(kind) ? 1000 : 4096)
        if (kind === 'website_chat') {
          await persistBotMessage(db, { accountId, conversationId: conversation.id, lastMessageText: text,
            row: { content_type: 'text', content_text: text, status: 'sent', ai_generated: true } })
          return
        }
        const { data: current } = await db.from('channels').select('meta_page_id, meta_paused_at, meta_disconnected_at')
          .eq('id', channelId).eq('kind', kind).eq('account_id', accountId).eq('connected', true).maybeSingle()
        if (!current || current.meta_paused_at || current.meta_disconnected_at) return
        const { data: credentials } = await db.from('channel_credentials').select('access_token')
          .eq('channel_id', channelId).maybeSingle()
        if (!credentials) return
        const token = decrypt(credentials.access_token)
        if (isSocialKind(kind)) {
          if (!current.meta_page_id || !socialReplyWindowOpen(receivedAt)) return
          const externalId = providerKey(kind, await sendSocialMessage({ pageId: current.meta_page_id, token, recipient, text }))
          if (!externalId) throw new Error('Missing social message ID')
          const { data, error } = await db.rpc('ingest_meta_messages', {
            p_channel_id: channelId, p_recipient: recipient, p_historical: false,
            p_messages: [{ id: externalId, direction: 'agent', sent_at: new Date().toISOString(), content: text, kind: 'text' }],
          })
          if (error || !data?.messageId) throw new Error('AI social reply could not be saved')
          const { error: markError } = await db.from('messages').update({ sender_type: 'bot', ai_generated: true })
            .eq('id', data.messageId).eq('conversation_id', conversation.id)
          if (markError) throw new Error('AI social reply could not be marked')
          return
        }
        const sent = await telegramRequest<{ message_id: number }>(token, 'sendMessage', { chat_id: recipient, text })
        if (!Number.isSafeInteger(sent.message_id) || sent.message_id < 1) throw new Error('Missing Telegram message ID')
        await persistBotMessage(db, { accountId, conversationId: conversation.id, lastMessageText: text,
          row: { content_type: 'text', content_text: text, message_id: `telegram:${sent.message_id}`, status: 'sent', ai_generated: true } })
      },
    })
  } catch {
    console.warn('[ai channel reply] could not complete dispatch', { kind })
  }
}
