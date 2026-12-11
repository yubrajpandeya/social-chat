import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { checkRateLimit, rateLimitResponse } from '@/lib/rate-limit';
import { utcDateRange } from '@/lib/channels/report';

const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;

export async function POST(request: Request) {
  try {
    const { accountId, userId, supabase } = await requireRole('viewer');
    const limit = checkRateLimit(`report:${userId}`, {
      limit: 20,
      windowMs: 60_000,
    });
    if (!limit.success) return rateLimitResponse(limit);
    const body = await request.json().catch(() => null);
    const range =
      body && typeof body.from === 'string' && typeof body.through === 'string'
        ? utcDateRange(body.from, body.through)
        : null;
    const filters = [body?.channelId, body?.agentId];
    if (
      !range ||
      filters.some(
        (value) =>
          value != null &&
          value !== '' &&
          (typeof value !== 'string' || !uuid.test(value))
      )
    ) {
      return NextResponse.json(
        { error: 'Choose a valid date range of up to one year.' },
        { status: 400 }
      );
    }
    const { data, error } = await supabase.rpc('channel_activity_report', {
      p_account_id: accountId,
      p_start: range.start,
      p_end: range.end,
      p_channel_id: body.channelId || null,
      p_agent_id: body.agentId || null,
    });
    if (error) return toErrorResponse(error);
    return NextResponse.json({ rows: data });
  } catch (error) {
    return toErrorResponse(error);
  }
}
