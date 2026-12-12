import { createHash } from 'node:crypto';
import { after, NextResponse } from 'next/server';
import { dispatchChannelAiReply } from '@/lib/ai/channel-reply';
import { matchesWidgetOrigin } from '@/lib/brand';
import { supabaseAdmin } from '@/lib/flows/admin-client';
import { checkRateLimit, getClientIp } from '@/lib/rate-limit';
import { readCappedBody } from '@/lib/whatsapp/webhook-body';

type WidgetContext = { params: Promise<{ id: string }> };
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;

async function resolveOrigin(request: Request, context: WidgetContext) {
  const { id } = await context.params;
  const origin = request.headers.get('origin');
  if (!origin || !uuid.test(id)) return null;
  const db = supabaseAdmin();
  const { data, error } = await db
    .from('channels')
    .select('id, account_id, name, website_origin')
    .eq('id', id)
    .eq('kind', 'website_chat')
    .eq('connected', true)
    .maybeSingle();
  if (error || !data || !matchesWidgetOrigin(data.website_origin, origin)) return null;
  return {
    db,
    channel: data,
    headers: {
      'Access-Control-Allow-Origin': origin,
      'Access-Control-Allow-Methods': 'POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
      Vary: 'Origin',
    },
  };
}

export async function OPTIONS(request: Request, context: WidgetContext) {
  const widget = await resolveOrigin(request, context);
  if (!widget)
    return new Response(null, { status: 403, headers: { Vary: 'Origin' } });
  return new Response(null, { status: 204, headers: widget.headers });
}

export async function POST(request: Request, context: WidgetContext) {
  const widget = await resolveOrigin(request, context);
  if (!widget)
    return new Response(null, { status: 403, headers: { Vary: 'Origin' } });
  const { headers, db, channel } = widget;
  const limit = checkRateLimit(`widget:${channel.id}:${getClientIp(request)}`, {
    limit: 120,
    windowMs: 60_000,
  });
  if (!limit.success)
    return NextResponse.json(
      { error: 'Please wait and try again.' },
      { headers, status: 429 }
    );

  const raw = await readCappedBody(request, 24 * 1024);
  const payload = raw ? parsePayload(raw) : null;
  if (
    !payload ||
    typeof payload.session !== 'string' ||
    !/^[a-f0-9]{64}$/.test(payload.session)
  ) {
    return NextResponse.json(
      { error: 'Invalid chat session.' },
      { headers, status: 400 }
    );
  }
  const recipient = createHash('sha256')
    .update(`${channel.id}:${payload.session}`)
    .digest('hex');
  if (payload.action === 'send') {
    const text = typeof payload.text === 'string' ? payload.text.trim() : '';
    const name =
      typeof payload.name === 'string' ? payload.name.trim().slice(0, 120) : '';
    if (
      !text ||
      text.length > 4096 ||
      typeof payload.id !== 'string' ||
      !uuid.test(payload.id)
    ) {
      return NextResponse.json(
        { error: 'Enter a message of up to 4,096 characters.' },
        { headers, status: 400 }
      );
    }
    const sendLimit = checkRateLimit(
      `widget-send:${channel.id}:${getClientIp(request)}`,
      { limit: 16, windowMs: 60_000 }
    );
    if (!sendLimit.success)
      return NextResponse.json(
        { error: 'Please wait and try again.' },
        { headers, status: 429 }
      );
    const inboundId = `website:${payload.id}`;
    const receivedAt = new Date().toISOString();
    const { data: inserted, error } = await db.rpc('receive_channel_text', {
      p_channel_id: channel.id,
      p_recipient_id: recipient,
      p_display_name: name || 'Website visitor',
      p_external_message_id: inboundId,
      p_text: text,
      p_received_at: receivedAt,
    });
    if (error) {
      console.error('[website chat] inbox write failed:', error.code);
      return NextResponse.json(
        { error: 'Message could not be saved. Please retry.' },
        { headers, status: 503 }
      );
    }
    if (inserted === true) after(() => dispatchChannelAiReply({ channelId: channel.id, kind: 'website_chat', recipient, inboundId, receivedAt }));
    return NextResponse.json({ received: true }, { headers });
  }
  if (payload.action !== 'history')
    return NextResponse.json(
      { error: 'Unknown chat action.' },
      { headers, status: 400 }
    );
  const { data: contact, error: contactError } = await db
    .from('contacts')
    .select('id')
    .eq('account_id', channel.account_id)
    .eq('channel_id', channel.id)
    .eq('channel_recipient_id', recipient)
    .maybeSingle();
  if (contactError) return historyUnavailable(headers);
  if (!contact)
    return NextResponse.json(
      { title: channel.name, messages: [] },
      { headers }
    );
  const { data: conversation, error: conversationError } = await db
    .from('conversations')
    .select('id')
    .eq('account_id', channel.account_id)
    .eq('channel_id', channel.id)
    .eq('contact_id', contact.id)
    .maybeSingle();
  if (conversationError) return historyUnavailable(headers);
  if (!conversation)
    return NextResponse.json(
      { title: channel.name, messages: [] },
      { headers }
    );
  const { data: messages, error: messagesError } = await db
    .from('messages')
    .select('id, sender_type, content_text, created_at')
    .eq('conversation_id', conversation.id)
    .eq('content_type', 'text')
    .not('content_text', 'is', null)
    .order('created_at', { ascending: false })
    .order('id', { ascending: false })
    .limit(50);
  if (messagesError) return historyUnavailable(headers);
  return NextResponse.json(
    { title: channel.name, messages: messages.reverse() },
    { headers }
  );
}

function parsePayload(raw: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === 'object'
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function historyUnavailable(headers: Record<string, string>) {
  return NextResponse.json(
    { error: 'Chat history is temporarily unavailable.' },
    { headers, status: 503 }
  );
}
