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
    if (
      typeof conversationId !== 'string' ||
      !uuid.test(conversationId) ||
      !text ||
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
        'channel_id, channel:channels!inner(kind, connected), contact:contacts!inner(channel_id, channel_recipient_id)'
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
      !conversation.channel_id ||
      contact?.channel_id !== conversation.channel_id ||
      !contact.channel_recipient_id ||
      !['telegram', 'website_chat'].includes(channel.kind)
    ) {
      return NextResponse.json(
        { error: 'This channel cannot send text right now.' },
        { status: 409 }
      );
    }

    let telegramReply: number | undefined;
    if (replyTo) {
      const { data: parent, error } = await supabase
        .from('messages')
        .select('message_id')
        .eq('conversation_id', conversationId)
        .eq('id', replyTo)
        .maybeSingle();
      if (error) return toErrorResponse(error);
      if (!parent)
        return NextResponse.json(
          { error: 'Reply target not found in this conversation.' },
          { status: 400 }
        );
      const id = /^telegram:(\d+)$/.exec(parent.message_id ?? '')?.[1];
      if (id) telegramReply = Number(id);
    }

    const db = supabaseAdmin();
    let externalId = null;
    if (channel.kind === 'telegram') {
      const { data: credential, error } = await db
        .from('channel_credentials')
        .select('access_token')
        .eq('channel_id', conversation.channel_id)
        .maybeSingle();
      if (error || !credential) return toErrorResponse(error);
      try {
        const message = await telegramRequest<{ message_id: number }>(
          decrypt(credential.access_token),
          'sendMessage',
          {
            chat_id: contact.channel_recipient_id,
            text,
            ...(telegramReply === undefined
              ? {}
              : { reply_parameters: { message_id: telegramReply } }),
          }
        );
        if (!Number.isSafeInteger(message.message_id) || message.message_id < 1)
          throw new Error();
        externalId = `telegram:${message.message_id}`;
      } catch {
        return NextResponse.json(
          {
            error:
              'Telegram did not confirm the send. Check the recipient and bot connection.',
          },
          { status: 502 }
        );
      }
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
            ? 'Telegram accepted the message, but the inbox could not save it.'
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
