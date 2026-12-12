import { after, NextResponse } from 'next/server';
import { dispatchChannelAiReply } from '@/lib/ai/channel-reply';
import { supabaseAdmin } from '@/lib/flows/admin-client';
import { parseSocialWebhook } from '@/lib/channels/meta-messages';
import {
  signatureMatches,
  verifyTokenMatches,
} from '@/lib/whatsapp/webhook-signature';
import { readCappedBody } from '@/lib/whatsapp/webhook-body';

export async function GET(request: Request) {
  const query = new URL(request.url).searchParams;
  const token = query.get('hub.verify_token');
  const challenge = query.get('hub.challenge');
  const secret = process.env.META_SOCIAL_VERIFY_TOKEN;
  if (
    query.get('hub.mode') !== 'subscribe' ||
    !secret ||
    !challenge ||
    !token ||
    !verifyTokenMatches(secret, token)
  ) {
    return NextResponse.json(
      { error: 'Webhook verification failed.' },
      { status: 403 }
    );
  }
  return new Response(challenge, {
    headers: { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' },
  });
}

export async function POST(request: Request) {
  const signature = request.headers.get('x-hub-signature-256');
  const secret = process.env.META_SOCIAL_APP_SECRET;
  if (!secret || !signature || !/^sha256=[a-f0-9]{64}$/.test(signature)) {
    return NextResponse.json(
      { error: 'Invalid webhook signature.' },
      { status: 403 }
    );
  }
  try {
    const raw = await readCappedBody(request);
    if (!raw)
      return NextResponse.json(
        { error: 'Invalid webhook body.' },
        { status: 413 }
      );
    if (!signatureMatches(raw, signature, secret)) {
      return NextResponse.json(
        { error: 'Invalid webhook signature.' },
        { status: 403 }
      );
    }
    let body: unknown;
    try {
      body = JSON.parse(raw);
    } catch {
      return NextResponse.json(
        { error: 'Invalid webhook JSON.' },
        { status: 400 }
      );
    }
    const events = parseSocialWebhook(body);
    if (!events.length) return NextResponse.json({ received: true });

    const db = supabaseAdmin();
    const routes = new Map<string, {
      id: string; connected: boolean; meta_paused_at: string | null; meta_disconnected_at: string | null;
    } | null>();
    for (const event of events) {
      const route = `${event.kind}:${event.externalId}`;
      if (!routes.has(route)) {
        const { data, error } = await db
          .from('channels')
          .select('id, connected, meta_paused_at, meta_disconnected_at')
          .eq('kind', event.kind)
          .eq('external_id', event.externalId)
          .maybeSingle();
        if (error) throw error;
        routes.set(route, data);
      }
      const channel = routes.get(route);
      if (!channel) continue;
      if (channel.meta_paused_at || channel.meta_disconnected_at) continue;
      if (!channel.connected)
        return NextResponse.json(
          { error: 'The channel is still connecting.' },
          { status: 503 }
        );
      const { data, error } = 'message' in event ?
        await db.rpc('ingest_meta_messages', {
          p_channel_id: channel.id, p_recipient: event.recipient, p_messages: [event.message], p_historical: false,
        }) :
        await db.rpc('record_meta_message_event', {
          p_channel_id: channel.id, p_recipient: event.recipient, p_key: event.record.key, p_type: event.record.type,
          p_target: event.record.target ?? null, p_at: event.record.at, p_value: event.record.value ?? null,
          p_actor: event.record.actor ?? null,
        });
      if (error) throw error;
      if ('message' in event && data?.messages === 1 && event.message.direction === 'customer' &&
        event.message.kind === 'text' && event.message.content?.trim()) {
        after(() => dispatchChannelAiReply({ channelId: channel.id, kind: event.kind, recipient: event.recipient,
          inboundId: event.message.id, receivedAt: event.message.sent_at }));
      }
    }
    return NextResponse.json({ received: true });
  } catch (error) {
    console.error(
      '[meta/webhook] message persistence failed',
      typeof error === 'object' && error && 'code' in error
        ? error.code
        : undefined
    );
    return NextResponse.json(
      { error: 'Inbox write unavailable.' },
      { status: 503 }
    );
  }
}
