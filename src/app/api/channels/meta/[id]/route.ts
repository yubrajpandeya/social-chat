import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { supabaseAdmin } from '@/lib/flows/admin-client';
import { checkRateLimit, rateLimitResponse } from '@/lib/rate-limit';
import {
  auditMeta,
  diagnoseMeta,
  disconnectMetaChannel,
  metaChannel,
  MetaChannelError,
  withPageOperation,
} from '@/lib/channels/meta-management';

type Context = { params: Promise<{ id: string }> };

async function authorize({ params }: Context, action: string) {
  const { accountId, userId } = await requireRole('admin');
  const quota = checkRateLimit(`meta-manage:${action}:${userId}`, {
    limit: 20,
    windowMs: 60_000,
  });
  if (!quota.success) return { response: rateLimitResponse(quota) };
  const db = supabaseAdmin();
  const channel = await metaChannel(db, (await params).id, accountId);
  if (!channel)
    return {
      response: NextResponse.json(
        { error: 'Channel not found.' },
        { status: 404 }
      ),
    };
  return { db, channel, userId };
}

function failure(error: unknown) {
  return error instanceof MetaChannelError
    ? NextResponse.json({ error: error.message }, { status: error.status })
    : toErrorResponse(error);
}

export async function GET(request: Request, context: Context) {
  try {
    const guard = await authorize(context, 'read');
    if (guard.response) return guard.response;
    const { db, channel } = guard;
    if (new URL(request.url).searchParams.get('diagnostics') === '1') {
      return NextResponse.json(await diagnoseMeta(db, channel));
    }
    return NextResponse.json(channel);
  } catch (error) {
    return failure(error);
  }
}

export async function PATCH(request: Request, context: Context) {
  try {
    const guard = await authorize(context, 'update');
    if (guard.response) return guard.response;
    const { db, channel, userId } = guard;
    const body = await request.json().catch(() => null);
    const name = typeof body?.name === 'string' ? body.name.trim() : '';
    if (body?.action === 'rename' && name && name.length <= 100) {
      const { error } = await db
        .from('channels')
        .update({ name, meta_name_custom: true })
        .eq('id', channel.id)
        .eq('account_id', channel.account_id);
      if (error) throw error;
      await auditMeta(db, channel, userId, 'rename');
      return NextResponse.json({ name });
    }
    if (body?.action === 'pause' || body?.action === 'resume') {
      return await withPageOperation(db, channel.meta_page_id, async () => {
        const paused = body.action === 'pause';
        const { data, error } = await db
          .from('channels')
          .update({ meta_paused_at: paused ? new Date().toISOString() : null })
          .eq('id', channel.id)
          .eq('account_id', channel.account_id)
          .eq('connected', true)
          .select('id')
          .maybeSingle();
        if (error) throw error;
        if (!data)
          return NextResponse.json(
            { error: 'Reconnect this account first.' },
            { status: 409 }
          );
        await auditMeta(db, channel, userId, body.action);
        return NextResponse.json({ paused });
      });
    }
    return NextResponse.json(
      {
        error:
          'Choose pause, resume, or a channel name of up to 100 characters.',
      },
      { status: 400 }
    );
  } catch (error) {
    return failure(error);
  }
}

export async function POST(request: Request, context: Context) {
  try {
    const guard = await authorize(context, 'operation');
    if (guard.response) return guard.response;
    const { db, channel, userId } = guard;
    const body = await request.json().catch(() => null);
    if (body?.action === 'disconnect')
      return NextResponse.json(
        await disconnectMetaChannel(db, channel, userId)
      );
    if (body?.action === 'refresh_profiles' && channel.connected) {
      const { data, error } = await db.rpc('enqueue_meta_profiles', {
        p_account_id: channel.account_id,
        p_channel_id: channel.id,
      });
      if (error) throw error;
      await auditMeta(db, channel, userId, 'refresh_profiles');
      return NextResponse.json({ queued: data }, { status: 202 });
    }
    return NextResponse.json(
      {
        error:
          'Choose a channel operation. Profile refresh requires a connected channel.',
      },
      { status: 400 }
    );
  } catch (error) {
    return failure(error);
  }
}

export async function DELETE(request: Request, context: Context) {
  try {
    const guard = await authorize(context, 'delete');
    if (guard.response) return guard.response;
    const { db, channel, userId } = guard;
    const body = await request.json().catch(() => null);
    if (
      typeof body?.confirmation !== 'string' ||
      body.confirmation !== channel.name
    )
      return NextResponse.json(
        { error: 'Enter the exact channel name to confirm deletion.' },
        { status: 400 }
      );
    return await withPageOperation(db, channel.meta_page_id, async () => {
      const { data, error } = await db.rpc('delete_empty_meta_channel', {
        p_account_id: channel.account_id,
        p_channel_id: channel.id,
        p_actor_id: userId,
        p_confirmation: body.confirmation,
      });
      if (error) throw error;
      if (data === 'deleted') return NextResponse.json({ deleted: true });
      return NextResponse.json(
        {
          error:
            data === 'dependencies'
              ? 'This channel still has contacts or conversations. Export its data and resolve those dependencies before deleting.'
              : 'Disconnect the channel and verify its current name before deleting.',
        },
        { status: 409 }
      );
    });
  } catch (error) {
    return failure(error);
  }
}
