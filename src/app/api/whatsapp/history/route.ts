import { createHash } from 'node:crypto';
import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { supabaseAdmin } from '@/lib/flows/admin-client';
import { checkRateLimit, rateLimitResponse } from '@/lib/rate-limit';
import { readCappedBody } from '@/lib/whatsapp/webhook-body';
import {
  MAX_HISTORY_BYTES,
  parseWhatsAppExport,
} from '@/lib/whatsapp/history-import';

const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;

export async function POST(request: Request) {
  try {
    const { accountId, userId } = await requireRole('admin');
    const quota = checkRateLimit(`wa-history:${userId}`, {
      limit: 5,
      windowMs: 60_000,
    });
    if (!quota.success) return rateLimitResponse(quota);
    const raw = await readCappedBody(request, MAX_HISTORY_BYTES * 3 + 2048);
    if (!raw)
      return NextResponse.json(
        { error: 'Choose a WhatsApp text export up to 2 MB.' },
        { status: 413 }
      );
    let body;
    try {
      body = JSON.parse(raw);
    } catch {
      return NextResponse.json(
        { error: 'Invalid import request.' },
        { status: 400 }
      );
    }
    const { conversationId, source, order, offset, businessSender, preview } =
      body ?? {};
    if (
      typeof conversationId !== 'string' ||
      !uuid.test(conversationId) ||
      typeof source !== 'string' ||
      Buffer.byteLength(source, 'utf8') > MAX_HISTORY_BYTES ||
      (order !== 'DMY' && order !== 'MDY' && order !== 'YMD') ||
      typeof offset !== 'string' ||
      (businessSender !== null && typeof businessSender !== 'string')
    ) {
      return NextResponse.json(
        {
          error:
            'The export, conversation, date format and business sender are required.',
        },
        { status: 400 }
      );
    }

    let parsed;
    try {
      parsed = parseWhatsAppExport(source, order, offset);
    } catch (error) {
      return NextResponse.json(
        {
          error:
            error instanceof Error ? error.message : 'Invalid WhatsApp export.',
        },
        { status: 400 }
      );
    }
    const validSender =
      businessSender === null
        ? parsed.senders.length === 1
        : parsed.senders.includes(businessSender);
    if (!validSender) {
      return NextResponse.json(
        { error: 'Select the business name used in the exported chat.' },
        { status: 400 }
      );
    }
    const occurrences = new Map<string, number>();
    const rows = parsed.messages.map((item) => {
      const sender = item.sender === businessSender ? 'agent' : 'customer';
      const digest = createHash('sha256')
        .update(JSON.stringify([sender, item.timestamp, item.text]))
        .digest('hex');
      const occurrence = (occurrences.get(digest) ?? 0) + 1;
      occurrences.set(digest, occurrence);
      return {
        id: `history:${digest}:${occurrence}`,
        sender,
        timestamp: item.timestamp,
        text: item.text,
      };
    });
    const { data, error } = await supabaseAdmin().rpc(
      'import_whatsapp_history',
      {
        p_account_id: accountId,
        p_conversation_id: conversationId,
        p_messages: rows,
        p_preview: preview === true,
      }
    );
    if (error?.code === 'P0002')
      return NextResponse.json(
        { error: 'WhatsApp conversation not found.' },
        { status: 404 }
      );
    if (error) return toErrorResponse(error);
    if (preview === true) {
      return NextResponse.json({
        newMessages: data,
        duplicates: rows.length - data,
        skipped: parsed.skipped,
      });
    }
    return NextResponse.json({
      imported: data,
      duplicates: rows.length - data,
      skipped: parsed.skipped,
    });
  } catch (error) {
    return toErrorResponse(error);
  }
}
