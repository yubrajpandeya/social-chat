import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { supabaseAdmin } from '@/lib/flows/admin-client';
import { checkRateLimit, rateLimitResponse } from '@/lib/rate-limit';
import { auditMeta, metaChannel, uuid } from '@/lib/channels/meta-management';

type Context = { params: Promise<{ id: string }> };
const fields =
  'id,mode,status,include_media,range_start,range_end,discovered,processed,conversations_imported,messages_imported,contacts_imported,duplicates,failed_messages,media_downloaded,error,skipped_folders,attempts,due_at,created_at,finished_at';
const modes = new Set([
  'all',
  'range',
  'conversations',
  'refresh',
  'incremental',
]);

export async function GET(_request: Request, { params }: Context) {
  try {
    const { accountId } = await requireRole('admin');
    const db = supabaseAdmin();
    const channel = await metaChannel(db, (await params).id, accountId);
    if (!channel)
      return NextResponse.json(
        { error: 'Channel not found.' },
        { status: 404 }
      );
    const [recent, successful] = await Promise.all([
      db
        .from('meta_history_jobs')
        .select(fields)
        .eq('account_id', accountId)
        .eq('channel_id', channel.id)
        .order('created_at', { ascending: false })
        .limit(10),
      db
        .from('meta_history_channel_state')
        .select('last_success_at')
        .eq('channel_id', channel.id)
        .maybeSingle(),
    ]);
    if (recent.error || successful.error)
      throw recent.error ?? successful.error;
    return NextResponse.json({
      jobs: recent.data,
      lastSuccessful: successful.data?.last_success_at ?? null,
    });
  } catch (error) {
    return toErrorResponse(error);
  }
}

export async function POST(request: Request, { params }: Context) {
  try {
    const { accountId, userId } = await requireRole('admin');
    const quota = checkRateLimit(`meta-history:${userId}`, {
      limit: 12,
      windowMs: 60_000,
    });
    if (!quota.success) return rateLimitResponse(quota);
    const db = supabaseAdmin();
    const channel = await metaChannel(db, (await params).id, accountId);
    if (!channel)
      return NextResponse.json(
        { error: 'Channel not found.' },
        { status: 404 }
      );
    const body = await request.json().catch(() => null);
    const action = body?.action;
    if (action !== 'cancel' && !channel.connected)
      return NextResponse.json(
        { error: 'Reconnect this channel to run an import.' },
        { status: 409 }
      );
    if (action === 'cancel' || action === 'retry') {
      if (typeof body.jobId !== 'string' || !uuid.test(body.jobId))
        return NextResponse.json(
          { error: 'Choose a synchronization job.' },
          { status: 400 }
        );
      const { data, error } = await db
        .from('meta_history_jobs')
        .update({
          status: action === 'cancel' ? 'cancelled' : 'queued',
          finished_at: action === 'cancel' ? new Date().toISOString() : null,
          due_at: new Date().toISOString(),
          lease_id: null,
          lease_until: null,
          error: null,
          attempts: 0,
        })
        .eq('id', body.jobId)
        .eq('account_id', accountId)
        .eq('channel_id', channel.id)
        .in(
          'status',
          action === 'cancel' ? ['queued', 'running'] : ['failed', 'cancelled']
        )
        .select(fields)
        .maybeSingle();
      if (error?.code === '23505' || (!error && !data))
        return NextResponse.json(
          {
            error:
              'This job cannot change state while another synchronization is active.',
          },
          { status: 409 }
        );
      if (error) throw error;
      await auditMeta(db, channel, userId, `history_${action}`);
      return NextResponse.json(data);
    }
    if (action !== 'start' || !modes.has(body?.mode))
      return NextResponse.json(
        { error: 'Choose a synchronization mode.' },
        { status: 400 }
      );
    const start =
      body.mode === 'range' && typeof body.start === 'string'
        ? Date.parse(body.start)
        : NaN;
    const end =
      body.mode === 'range' && typeof body.end === 'string'
        ? Date.parse(body.end)
        : NaN;
    if (body.mode === 'range' && !(start < end))
      return NextResponse.json(
        { error: 'Choose a valid start and end date.' },
        { status: 400 }
      );
    const { data, error } = await db
      .from('meta_history_jobs')
      .insert({
        account_id: accountId,
        channel_id: channel.id,
        requested_by: userId,
        mode: body.mode,
        include_media:
          body.mode !== 'conversations' && body.includeMedia === true,
        range_start: Number.isFinite(start)
          ? new Date(start).toISOString()
          : null,
        range_end: Number.isFinite(end) ? new Date(end).toISOString() : null,
      })
      .select(fields)
      .single();
    if (error?.code === '23505')
      return NextResponse.json(
        { error: 'A synchronization is already active for this channel.' },
        { status: 409 }
      );
    if (error) throw error;
    await auditMeta(db, channel, userId, 'history_start');
    return NextResponse.json(data, { status: 202 });
  } catch (error) {
    return toErrorResponse(error);
  }
}
