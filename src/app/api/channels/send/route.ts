import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { supabaseAdmin } from '@/lib/flows/admin-client';
import {
  checkRateLimit,
  rateLimitResponse,
  RATE_LIMITS,
} from '@/lib/rate-limit';
import { decrypt } from '@/lib/whatsapp/encryption';
import { telegramRequest } from '@/lib/channels/telegram';
import { isSocialKind, MetaGraphError, sendSocialMessage, sendSocialReaction, socialReplyWindowOpen } from '@/lib/channels/meta-social';
import { isSocialUploadKind, supportsSocialUpload } from '@/lib/channels/meta-capabilities';
import { providerKey, rawMessageId } from '@/lib/channels/meta-messages';
import { parseMediaUrl } from '@/lib/storage/media-ref';
import { createHash } from 'node:crypto';

const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;

export async function POST(request: Request) {
  try {
    const { accountId, userId, supabase } = await requireRole('agent');
    const limit = checkRateLimit(`send:${userId}`, RATE_LIMITS.send);
    if (!limit.success) return rateLimitResponse(limit);
    const body = await request.json().catch(() => null);
    const conversationId = body?.conversation_id;
    const text =
      typeof body?.content_text === 'string' ? body.content_text.trim() : '';
    const replyTo = body?.reply_to_message_id;
    const mediaKind = isSocialUploadKind(body?.message_type) ? body.message_type : null;
    const reaction = body?.message_type === 'reaction';
    const emoji = typeof body?.emoji === 'string' && body.emoji.length <= 24 ? body.emoji : null;
    if (
      typeof conversationId !== 'string' ||
      !uuid.test(conversationId) ||
      (!text && !mediaKind && !reaction) ||
      (reaction && (!replyTo || emoji === null)) ||
      text.length > 4096 ||
      (replyTo != null && (typeof replyTo !== 'string' || !uuid.test(replyTo)))
    ) {
      return NextResponse.json(
        {
          error:
            'A conversation and a message of up to 4,096 characters are required.',
        },
        { status: 400 }
      );
    }
    const { data: conversation, error: lookupError } = await supabase
      .from('conversations')
      .select(
        'channel_id, last_inbound_at, channel:channels!inner(kind, connected, meta_page_id, meta_paused_at), contact:contacts!inner(channel_id, channel_recipient_id)'
      )
      .eq('account_id', accountId)
      .eq('id', conversationId)
      .maybeSingle();
    if (lookupError) return toErrorResponse(lookupError);
    if (!conversation)
      return NextResponse.json(
        { error: 'Conversation not found.' },
        { status: 404 }
      );
    const channel = Array.isArray(conversation.channel)
      ? conversation.channel[0]
      : conversation.channel;
    const contact = Array.isArray(conversation.contact)
      ? conversation.contact[0]
      : conversation.contact;
    if (
      !channel?.connected ||
      channel.meta_paused_at ||
      !conversation.channel_id ||
      contact?.channel_id !== conversation.channel_id ||
      !contact.channel_recipient_id ||
      !['telegram', 'website_chat', 'messenger', 'instagram'].includes(channel.kind)
    ) {
      return NextResponse.json(
        { error: 'This channel cannot send text right now.' },
        { status: 409 }
      );
    }
    if (isSocialKind(channel.kind) && (!socialReplyWindowOpen(conversation.last_inbound_at) || (!mediaKind && text.length > 1000))) {
      return NextResponse.json({ error: 'Meta replies require an active 24-hour window and text up to 1,000 characters.' }, { status: 400 });
    }
    if ((mediaKind || reaction) && !isSocialKind(channel.kind))
      return NextResponse.json({ error: 'This channel supports text messages only.' }, { status: 400 });

    let telegramReply: number | undefined;
    let socialReply: string | undefined;
    if (replyTo) {
      const { data: parent, error } = await supabase
        .from('messages')
        .select('message_id, meta_deleted_at')
        .eq('conversation_id', conversationId)
        .eq('id', replyTo)
        .maybeSingle();
      if (error) return toErrorResponse(error);
      if (!parent || parent.meta_deleted_at)
        return NextResponse.json(
          { error: 'Reply target not found in this conversation.' },
          { status: 400 }
        );
      const id = /^telegram:(\d+)$/.exec(parent.message_id ?? '')?.[1];
      if (id) telegramReply = Number(id);
      if (isSocialKind(channel.kind)) socialReply = rawMessageId(channel.kind, parent.message_id);
      if (isSocialKind(channel.kind) && !socialReply)
        return NextResponse.json({ error: 'Meta does not recognize this reply target.' }, { status: 400 });
    }

    const db = supabaseAdmin();
    let media: { type: 'image' | 'audio' | 'video' | 'file'; url: string } | undefined;
    let mediaUrl: string | undefined;
    if (mediaKind) {
      const ref = typeof body.media_url === 'string' ? parseMediaUrl(body.media_url) : null;
      if (ref?.bucket !== 'chat-media' || ref.owner.kind !== 'account' || ref.owner.id !== accountId.toLowerCase())
        return NextResponse.json({ error: 'Choose an attachment uploaded to this workspace.' }, { status: 400 });
      const storage = db.storage.from(ref.bucket);
      const { data: file } = await storage.info(ref.path);
      let contentType = file?.contentType;
      let size = file?.size;
      if (!contentType || typeof size !== 'number') {
        // Some self-hosted Storage versions only expose the metadata through the list endpoint.
        const parts = ref.path.split('/');
        const name = parts.at(-1);
        const { data: files } = await storage.list(parts.slice(0, -1).join('/'), { search: name });
        const metadata = files?.find(item => item.name === name)?.metadata;
        contentType = metadata?.mimetype;
        size = metadata?.size;
      }
      if (!contentType || typeof size !== 'number' || size < 1 ||
        !supportsSocialUpload(mediaKind, contentType) || size > 16 * 1024 * 1024)
        return NextResponse.json({ error: 'This attachment format or size is unavailable on Meta.' }, { status: 400 });
      const { data, error } = await storage.createSignedUrl(ref.path, 900);
      if (error || !data?.signedUrl)
        return NextResponse.json({ error: 'Could not authorize the attachment for Meta.' }, { status: 502 });
      media = { type: mediaKind === 'document' ? 'file' : mediaKind, url: data.signedUrl };
      mediaUrl = body.media_url;
    }
    let externalId = null;
    if (channel.kind !== 'website_chat') {
      const { data: credential, error } = await db
        .from('channel_credentials')
        .select('access_token')
        .eq('channel_id', conversation.channel_id)
        .maybeSingle();
      if (error) return toErrorResponse(error);
      if (!credential) return NextResponse.json({ error: 'The channel has no active credentials.' }, { status: 409 });
      try {
        const token = decrypt(credential.access_token);
        if (isSocialKind(channel.kind)) {
          const asset = { pageId: channel.meta_page_id, token, recipient: contact.channel_recipient_id };
          if (reaction && socialReply) {
            await sendSocialReaction({ ...asset, mid: socialReply, emoji: emoji || null });
          } else {
            const id = await sendSocialMessage({ ...asset, text, media, replyMid: socialReply });
            externalId = providerKey(channel.kind, id);
            if (!externalId) throw new Error('Meta returned an invalid message ID.');
          }
        } else {
          const message = await telegramRequest<{ message_id: number }>(token, 'sendMessage', {
            chat_id: contact.channel_recipient_id, text,
            ...(telegramReply === undefined ? {} : { reply_parameters: { message_id: telegramReply } }),
          });
          if (!Number.isSafeInteger(message.message_id) || message.message_id < 1) throw new Error();
          externalId = `telegram:${message.message_id}`;
        }
      } catch (error) {
        if (!reaction && isSocialKind(channel.kind) && error instanceof MetaGraphError && error.code &&
          (error.status ?? 500) >= 400 && (error.status ?? 500) < 500 && !error.retryable) {
          const { data: failed } = await db.from('messages').insert({
            conversation_id: conversationId, sender_type: 'agent', sender_id: userId, status: 'failed',
            content_type: mediaKind ?? 'text', content_text: text || null,
            error_title: error.code ? `Meta rejected the send (code ${error.code}).` : 'Meta rejected the send.',
            reply_to_message_id: replyTo ?? null,
          }).select('id').maybeSingle();
          return NextResponse.json({ error: 'Meta rejected the send.', message_id: failed?.id }, { status: 502 });
        }
        return NextResponse.json(
          {
            error:
              'The message provider did not confirm the send. Check the channel connection.',
          },
          { status: 502 }
        );
      }
    }
    if (isSocialKind(channel.kind)) {
      const now = new Date().toISOString();
      const target = providerKey(channel.kind, socialReply);
      if (reaction) {
        const key = createHash('sha256').update(JSON.stringify(['reaction', target, now, 'business', emoji])).digest('hex');
        const { error } = await db.rpc('record_meta_message_event', {
          p_channel_id: conversation.channel_id, p_recipient: contact.channel_recipient_id,
          p_key: key, p_type: 'reaction', p_target: target, p_at: now, p_value: emoji || null, p_actor: 'business',
        });
        if (error) return toErrorResponse(error);
        return NextResponse.json({ success: true });
      }
      const { data, error } = await db.rpc('ingest_meta_messages', {
        p_channel_id: conversation.channel_id, p_recipient: contact.channel_recipient_id, p_historical: false,
        p_agent_id: userId, p_messages: [{ id: externalId, direction: 'agent', sent_at: now, content: text || null,
          kind: mediaKind ?? 'text', reply_id: target, media_url: mediaUrl }],
      });
      if (error || !data?.messageId)
        return NextResponse.json({ error: 'Meta accepted the message, but the inbox could not save it.' }, { status: 500 });
      return NextResponse.json({ success: true, message_id: data.messageId });
    }
    const { data: message, error: writeError } = await supabase
      .from('messages')
      .insert({
        conversation_id: conversationId,
        sender_type: 'agent',
        sender_id: userId,
        content_type: 'text',
        content_text: text,
        message_id: externalId,
        reply_to_message_id: replyTo ?? null,
        status: 'sent',
      })
      .select('id, created_at')
      .single();
    if (writeError || !message) {
      console.error(
        '[channels/send] message persistence failed:',
        writeError?.code
      );
      return NextResponse.json(
        {
          error: externalId
            ? 'The provider accepted the message, but the inbox could not save it.'
            : 'Could not save the message.',
        },
        { status: 500 }
      );
    }
    const { error: updateError } = await supabase
      .from('conversations')
      .update({
        last_message_text: text,
        last_message_at: message.created_at,
      })
      .eq('id', conversationId)
      .eq('account_id', accountId)
      .or(`last_message_at.is.null,last_message_at.lte.${message.created_at}`);
    if (updateError)
      console.error(
        '[channels/send] conversation preview update failed:',
        updateError.code
      );
    return NextResponse.json({ success: true, message_id: message.id });
  } catch (error) {
    return toErrorResponse(error);
  }
}
