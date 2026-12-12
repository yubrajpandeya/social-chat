import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { supabaseAdmin } from '@/lib/flows/admin-client';
import { decrypt, encrypt } from '@/lib/whatsapp/encryption';
import { checkRateLimit, rateLimitResponse } from '@/lib/rate-limit';
import {
  MetaChannelError,
  metaChannel,
  withPageOperation,
} from '@/lib/channels/meta-management';
import {
  isSocialKind,
  subscribeSocialAsset,
  type SocialAsset,
} from '@/lib/channels/meta-social';

const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;

async function loadGrant(accountId: string, userId: string, session: unknown) {
  if (typeof session !== 'string' || !uuid.test(session)) return null;
  const { data, error } = await supabaseAdmin()
    .from('meta_channel_grants')
    .select('kind, encrypted_assets, reconnect_channel_id')
    .eq('id', session)
    .eq('account_id', accountId)
    .eq('user_id', userId)
    .gt('expires_at', new Date().toISOString())
    .maybeSingle();
  if (error) throw error;
  if (!data || !isSocialKind(data.kind)) return null;
  return {
    kind: data.kind,
    reconnect: data.reconnect_channel_id as string | null,
    assets: JSON.parse(decrypt(data.encrypted_assets)) as SocialAsset[],
  };
}

export async function GET(request: Request) {
  try {
    const { accountId, userId } = await requireRole('admin');
    const grant = await loadGrant(
      accountId,
      userId,
      new URL(request.url).searchParams.get('session')
    );
    if (!grant)
      return NextResponse.json(
        { error: 'This Meta connection session has expired.' },
        { status: 404 }
      );
    return NextResponse.json({
      kind: grant.kind,
      assets: grant.assets.map(({ externalId, name }) => ({
        id: externalId,
        name,
      })),
    });
  } catch (error) {
    return toErrorResponse(error);
  }
}

export async function POST(request: Request) {
  try {
    const { accountId, userId } = await requireRole('admin');
    const quota = checkRateLimit(`meta-connect:${userId}`, {
      limit: 8,
      windowMs: 60_000,
    });
    if (!quota.success) return rateLimitResponse(quota);
    const body = await request.json().catch(() => null);
    const grant = await loadGrant(accountId, userId, body?.session);
    const asset = grant?.assets.find((item) => item.externalId === body?.asset);
    if (!grant || !asset)
      return NextResponse.json(
        { error: 'Choose an asset authorized in this session.' },
        { status: 404 }
      );

    const db = supabaseAdmin();
    return await withPageOperation(db, asset.pageId, async (lease) => {
      if (!(await loadGrant(accountId, userId, body.session)))
        return NextResponse.json(
          { error: 'This Meta connection session has expired.' },
          { status: 409 }
        );
      if (grant.reconnect) {
        const original = await metaChannel(db, grant.reconnect, accountId);
        if (
          original?.external_id !== asset.externalId ||
          original.kind !== grant.kind
        )
          return NextResponse.json(
            { error: 'Reconnect the original Meta account.' },
            { status: 409 }
          );
      }
      const { error: reserveError } = await db.from('channels').upsert(
        {
          account_id: accountId,
          kind: grant.kind,
          external_id: asset.externalId,
          meta_page_id: asset.pageId,
          name: asset.name,
        },
        { onConflict: 'account_id,kind,external_id', ignoreDuplicates: true }
      );
      if (reserveError?.code === '23505') {
        return NextResponse.json(
          { error: 'This Meta account belongs to another workspace.' },
          { status: 409 }
        );
      }
      if (reserveError) return toErrorResponse(reserveError);
      const { data: channel, error: channelError } = await db
        .from('channels')
        .select('id, meta_page_id')
        .eq('account_id', accountId)
        .eq('kind', grant.kind)
        .eq('external_id', asset.externalId)
        .single();
      if (channelError || !channel) return toErrorResponse(channelError);
      if (channel.meta_page_id !== asset.pageId) {
        return NextResponse.json(
          {
            error:
              'The Instagram account is linked to a different Page. Review the existing connection before moving it.',
          },
          { status: 409 }
        );
      }
      try {
        await subscribeSocialAsset(grant.kind, asset);
      } catch {
        return NextResponse.json(
          {
            error:
              'Meta could not subscribe this asset to the webhook. Check the app and Page permissions.',
          },
          { status: 502 }
        );
      }
      const { error } = await db.rpc('finish_meta_channel_connection', {
        p_account_id: accountId,
        p_channel_id: channel.id,
        p_lease_id: lease,
        p_actor_id: userId,
        p_name: asset.name,
        p_token: encrypt(asset.accessToken),
        p_grant_id: body.session,
      });
      if (error) return toErrorResponse(error);
      return NextResponse.json({ id: channel.id, connected: true });
    });
  } catch (error) {
    if (error instanceof MetaChannelError)
      return NextResponse.json(
        { error: error.message },
        { status: error.status }
      );
    return toErrorResponse(error);
  }
}
