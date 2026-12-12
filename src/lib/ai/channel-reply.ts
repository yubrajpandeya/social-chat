import { supabaseAdmin } from './admin-client'
import { dispatchInboundToAiReply } from './auto-reply'
import { sendChannelReply } from './support-delivery'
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
      sendReply: (reply) => sendChannelReply(db, { accountId, channelId, conversationId: conversation.id,
        kind, recipient, receivedAt, reply, aiGenerated: true }),
    })
  } catch {
    console.warn('[ai channel reply] could not complete dispatch', { kind })
  }
}
