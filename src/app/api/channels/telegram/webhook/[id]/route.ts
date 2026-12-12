import { after, NextResponse } from 'next/server';
import { dispatchChannelAiReply } from '@/lib/ai/channel-reply';
import { supabaseAdmin } from '@/lib/flows/admin-client';
import { decrypt } from '@/lib/whatsapp/encryption';
import { readCappedBody } from '@/lib/whatsapp/webhook-body';
import {
  matchesTelegramWebhookSecret,
  parseTelegramTextUpdate,
} from '@/lib/channels/telegram';

export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  const token = request.headers.get('x-telegram-bot-api-secret-token');
  if (
    !token ||
    !/^[\w-]{43}$/.test(token) ||
    !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(id)
  ) {
    return NextResponse.json({ error: 'Invalid webhook.' }, { status: 403 });
  }
  try {
    const db = supabaseAdmin();
    const { data: credentials, error: credentialError } = await db
      .from('channel_credentials')
      .select('webhook_secret')
      .eq('channel_id', id)
      .maybeSingle();
    if (credentialError)
      return NextResponse.json(
        { error: 'Webhook lookup failed.' },
        { status: 503 }
      );
    if (
      !credentials?.webhook_secret ||
      !matchesTelegramWebhookSecret(token, decrypt(credentials.webhook_secret))
    ) {
      return NextResponse.json({ error: 'Invalid webhook.' }, { status: 403 });
    }
    const { data: channel, error: channelError } = await db
      .from('channels')
      .select('connected')
      .eq('id', id)
      .eq('kind', 'telegram')
      .maybeSingle();
    if (channelError || !channel?.connected)
      return NextResponse.json(
        { error: 'Channel unavailable.' },
        { status: 503 }
      );

    const raw = await readCappedBody(request, 256 * 1024);
    if (!raw)
      return NextResponse.json(
        { error: 'Invalid webhook body.' },
        { status: 413 }
      );
    let update: unknown;
    try {
      update = JSON.parse(raw);
    } catch {
      return NextResponse.json({ error: 'Invalid JSON.' }, { status: 400 });
    }
    const message = parseTelegramTextUpdate(update);
    if (!message) return NextResponse.json({ received: true });
    const { data: inserted, error } = await db.rpc('receive_channel_text', {
      p_channel_id: id,
      p_recipient_id: message.recipientId,
      p_display_name: message.displayName,
      p_external_message_id: message.externalMessageId,
      p_text: message.text,
      p_received_at: message.receivedAt,
    });
    if (error) {
      console.error('[telegram/webhook] inbox write failed:', error.code);
      return NextResponse.json(
        { error: 'Inbox write failed.' },
        { status: 503 }
      );
    }
    if (inserted === true) after(() => dispatchChannelAiReply({ channelId: id, kind: 'telegram',
      recipient: message.recipientId, inboundId: message.externalMessageId, receivedAt: message.receivedAt }));
    return NextResponse.json({ received: true });
  } catch {
    return NextResponse.json(
      { error: 'Webhook processing unavailable.' },
      { status: 503 }
    );
  }
}
