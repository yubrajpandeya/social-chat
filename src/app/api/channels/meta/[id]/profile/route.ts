import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { supabaseAdmin } from '@/lib/flows/admin-client';
import { checkRateLimit, rateLimitResponse } from '@/lib/rate-limit';
import { auditMeta, metaChannel, uuid } from '@/lib/channels/meta-management';

export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { accountId, userId } = await requireRole('admin');
    const quota = checkRateLimit(`meta-profile:${userId}`, {
      limit: 12,
      windowMs: 60_000,
    });
    if (!quota.success) return rateLimitResponse(quota);
    const body = await request.json().catch(() => null);
    if (typeof body?.contactId !== 'string' || !uuid.test(body.contactId))
      return NextResponse.json({ error: 'Choose a contact.' }, { status: 400 });
    const db = supabaseAdmin();
    const channel = await metaChannel(db, (await params).id, accountId);
    if (!channel)
      return NextResponse.json(
        { error: 'Channel not found.' },
        { status: 404 }
      );
    if (!channel.connected)
      return NextResponse.json(
        { error: 'Reconnect the channel to refresh this profile.' },
        { status: 409 }
      );
    const { data, error } = await db.rpc('enqueue_meta_profiles', {
      p_account_id: accountId,
      p_channel_id: channel.id,
      p_contact_id: body.contactId,
    });
    if (error) throw error;
    if (data === 0) {
      const { data: existing, error } = await db
        .from('contacts')
        .select('id')
        .eq('account_id', accountId)
        .eq('channel_id', channel.id)
        .eq('id', body.contactId)
        .maybeSingle();
      if (error) throw error;
      if (!existing)
        return NextResponse.json(
          { error: 'Contact not found.' },
          { status: 404 }
        );
    }
    await auditMeta(db, channel, userId, 'refresh_profile');
    return NextResponse.json({ queued: true }, { status: 202 });
  } catch (error) {
    return toErrorResponse(error);
  }
}

export async function DELETE(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { accountId, userId } = await requireRole('admin');
    const quota = checkRateLimit(`meta-profile-delete:${userId}`, {
      limit: 6,
      windowMs: 60_000,
    });
    if (!quota.success) return rateLimitResponse(quota);
    const body = await request.json().catch(() => null);
    if (
      body?.confirmation !== 'DELETE' ||
      typeof body.contactId !== 'string' ||
      !uuid.test(body.contactId)
    )
      return NextResponse.json(
        { error: 'Choose a contact and type DELETE to confirm.' },
        { status: 400 }
      );
    const db = supabaseAdmin();
    const channel = await metaChannel(db, (await params).id, accountId);
    if (!channel)
      return NextResponse.json(
        { error: 'Channel not found.' },
        { status: 404 }
      );
    const { data, error } = await db.rpc('erase_meta_customer', {
      p_account_id: accountId,
      p_channel_id: channel.id,
      p_contact_id: body.contactId,
      p_actor_id: userId,
    });
    if (error) throw error;
    if (!data)
      return NextResponse.json(
        { error: 'Contact not found.' },
        { status: 404 }
      );
    return NextResponse.json({ deleted: true });
  } catch (error) {
    return toErrorResponse(error);
  }
}
