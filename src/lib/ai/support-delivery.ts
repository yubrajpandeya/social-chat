import { isSocialKind, sendSocialMessage, socialReplyWindowOpen } from '@/lib/channels/meta-social'
import { providerKey } from '@/lib/channels/meta-messages'
import { telegramRequest } from '@/lib/channels/telegram'
import { persistBotMessage } from '@/lib/whatsapp/engine-send'
import { decrypt } from '@/lib/whatsapp/encryption'
import { engineSendText } from '@/lib/flows/meta-send'
import type { SupabaseClient } from '@supabase/supabase-js'
import type { SupportChannel } from './support-profile'

export class SupportMessagingWindowClosed extends Error {}

export async function sendChannelReply(db: SupabaseClient, args: {
  accountId: string; channelId: string; conversationId: string; kind: SupportChannel
  recipient: string; receivedAt: string; reply: string; aiGenerated: boolean
}) {
  const { accountId, channelId, conversationId, kind, recipient, receivedAt, reply, aiGenerated } = args
  const text = reply.slice(0, isSocialKind(kind) ? 1000 : 4096)
  if (kind === 'website_chat') {
    await persistBotMessage(db, { accountId, conversationId, lastMessageText: text,
      row: { content_type: 'text', content_text: text, status: 'sent', ai_generated: aiGenerated } })
    return
  }
  const { data: current } = await db.from('channels').select('meta_page_id, meta_paused_at, meta_disconnected_at')
    .eq('id', channelId).eq('kind', kind).eq('account_id', accountId).eq('connected', true).maybeSingle()
  if (!current || current.meta_paused_at || current.meta_disconnected_at) throw new Error('Channel is unavailable')
  const { data: credentials } = await db.from('channel_credentials').select('access_token')
    .eq('channel_id', channelId).maybeSingle()
  if (!credentials) throw new Error('Channel credentials are unavailable')
  const token = decrypt(credentials.access_token)
  if (isSocialKind(kind)) {
    if (!current.meta_page_id) throw new Error('Meta Page is unavailable')
    if (!socialReplyWindowOpen(receivedAt)) throw new SupportMessagingWindowClosed('Social messaging window is closed')
    const externalId = providerKey(kind, await sendSocialMessage({ pageId: current.meta_page_id, token, recipient, text }))
    if (!externalId) throw new Error('Missing social message ID')
    const { data, error } = await db.rpc('ingest_meta_messages', {
      p_channel_id: channelId, p_recipient: recipient, p_historical: false,
      p_messages: [{ id: externalId, direction: 'agent', sent_at: new Date().toISOString(), content: text, kind: 'text' }],
    })
    if (error || !data?.messageId) throw new Error('AI social reply could not be saved')
    const { error: markError } = await db.from('messages').update({ sender_type: 'bot', ai_generated: aiGenerated })
      .eq('id', data.messageId).eq('conversation_id', conversationId)
    if (markError) throw new Error('AI social reply could not be marked')
    return
  }
  const sent = await telegramRequest<{ message_id: number }>(token, 'sendMessage', { chat_id: recipient, text })
  if (!Number.isSafeInteger(sent.message_id) || sent.message_id < 1) throw new Error('Missing Telegram message ID')
  await persistBotMessage(db, { accountId, conversationId, lastMessageText: text,
    row: { content_type: 'text', content_text: text, message_id: `telegram:${sent.message_id}`, status: 'sent', ai_generated: aiGenerated } })
}

export async function deliverSupportText(db: SupabaseClient, args: {
  accountId: string; channelId: string; conversationId: string; receivedAt: string; reply: string; aiGenerated?: boolean
  requireWholeText?: boolean
}) {
  const { accountId, channelId, conversationId, receivedAt, reply, aiGenerated = true } = args
  const { data: channel, error } = await db.from('channels').select('kind, meta_paused_at, meta_disconnected_at')
    .eq('account_id', accountId).eq('id', channelId).eq('connected', true).maybeSingle()
  if (error || !channel || channel.meta_paused_at || channel.meta_disconnected_at) throw new Error('Channel is unavailable')
  if (args.requireWholeText && reply.length > (isSocialKind(channel.kind) ? 1000 : 4096)) {
    throw new Error('The message exceeds the channel limit.')
  }
  const { data: conv } = await db.from('conversations').select('contact_id,user_id')
    .eq('id', conversationId).eq('account_id', accountId).eq('channel_id', channelId).maybeSingle()
  if (!conv) throw new Error('Conversation is unavailable')
  if (channel.kind === 'whatsapp') {
    if (!socialReplyWindowOpen(receivedAt)) throw new SupportMessagingWindowClosed('WhatsApp messaging window is closed')
    await engineSendText({ accountId, conversationId, contactId: conv.contact_id, userId: conv.user_id, text: reply.slice(0, 4096), aiGenerated })
    return
  }
  if (!(isSocialKind(channel.kind) || channel.kind === 'telegram' || channel.kind === 'website_chat')) throw new Error('Unsupported channel')
  const { data: contact } = await db.from('contacts').select('channel_recipient_id')
    .eq('id', conv.contact_id).eq('account_id', accountId).eq('channel_id', channelId).maybeSingle()
  if (!contact?.channel_recipient_id) throw new Error('Channel recipient is unavailable')
  await sendChannelReply(db, { accountId, channelId, conversationId, kind: channel.kind,
    recipient: contact.channel_recipient_id, receivedAt, reply, aiGenerated })
}
