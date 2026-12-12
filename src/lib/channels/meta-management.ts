import { supabaseAdmin } from '@/lib/flows/admin-client';
import { decrypt } from '@/lib/whatsapp/encryption';
import {
  graph,
  isSocialKind,
  MetaGraphError,
  requiredPermissions,
  socialSubscription,
  socialWebhookFields,
  unsubscribeSocialAsset,
  type SocialKind,
  type TokenGrant,
} from './meta-social';
import {
  listMetaConversations,
  type MetaChannelIdentity,
} from './meta-messages';

export const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
export type MetaDB = ReturnType<typeof supabaseAdmin>;
export type MetaChannel = {
  id: string;
  account_id: string;
  kind: SocialKind;
  name: string;
  external_id: string;
  meta_page_id: string;
  connected: boolean;
  meta_paused_at: string | null;
  meta_disconnected_at: string | null;
  created_at: string;
};

export class MetaChannelError extends Error {
  constructor(
    message: string,
    readonly status: number
  ) {
    super(message);
  }
}

export async function metaChannel(
  db: MetaDB,
  id: string,
  accountId?: string
): Promise<MetaChannel | null> {
  if (!uuid.test(id)) return null;
  let query = db
    .from('channels')
    .select(
      'id,account_id,kind,name,external_id,meta_page_id,connected,meta_paused_at,meta_disconnected_at,created_at'
    )
    .eq('id', id)
    .in('kind', ['messenger', 'instagram']);
  if (accountId) query = query.eq('account_id', accountId);
  const { data, error } = await query.maybeSingle();
  if (error) throw error;
  return data && isSocialKind(data.kind) ? { ...data, kind: data.kind } : null;
}

export function identity(channel: MetaChannel): MetaChannelIdentity {
  return {
    kind: channel.kind,
    pageId: channel.meta_page_id,
    externalId: channel.external_id,
  };
}

export async function pageToken(db: MetaDB, channelId: string) {
  const { data, error } = await db
    .from('channel_credentials')
    .select('access_token')
    .eq('channel_id', channelId)
    .maybeSingle();
  if (error) throw error;
  return data?.access_token ? decrypt(data.access_token) : null;
}

export async function withPageOperation<T>(
  db: MetaDB,
  pageId: string,
  action: (lease: string) => Promise<T>
) {
  const { error, data: lease } = await db.rpc('claim_meta_page_operation', {
    p_page_id: pageId,
  });
  if (error) throw error;
  if (!lease)
    throw new MetaChannelError(
      'Another connection change is in progress for this Page. Try again shortly.',
      409
    );
  try {
    return await action(lease);
  } finally {
    const { error } = await db
      .from('meta_page_operations')
      .delete()
      .eq('page_id', pageId)
      .eq('lease_id', lease);
    if (error) console.error('[meta] Page lease release failed', error.code);
  }
}

export async function auditMeta(
  db: MetaDB,
  channel: MetaChannel,
  actor: string,
  action: string
) {
  const { error } = await db.from('meta_channel_audit').insert({
    account_id: channel.account_id,
    channel_id: channel.id,
    actor_id: actor,
    action,
  });
  if (error) throw error;
}

export async function sharedPageSubscription(db: MetaDB, channel: MetaChannel) {
  const { count, error } = await db
    .from('channels')
    .select('id', { count: 'exact', head: true })
    .eq('meta_page_id', channel.meta_page_id)
    .neq('id', channel.id)
    .in('kind', ['instagram', 'messenger'])
    .eq('connected', true);
  if (error) throw error;
  return !!count;
}

export async function disconnectMetaChannel(
  db: MetaDB,
  channel: MetaChannel,
  actor: string
) {
  return withPageOperation(db, channel.meta_page_id, async (lease) => {
    const current = await metaChannel(db, channel.id, channel.account_id);
    if (!current) throw new MetaChannelError('Channel not found.', 404);
    if (current.meta_disconnected_at) return { disconnected: true };
    const { error: pauseError } = await db
      .from('channels')
      .update({ meta_paused_at: new Date().toISOString() })
      .eq('id', channel.id)
      .eq('account_id', channel.account_id);
    if (pauseError) throw pauseError;
    const shared = await sharedPageSubscription(db, current);
    const token = await pageToken(db, current.id);
    let providerRevoked = false;
    if (token) {
      try {
        if (
          current.kind === 'instagram' &&
          current.external_id !== current.meta_page_id &&
          (await socialSubscription(current.external_id, token))
        )
          await unsubscribeSocialAsset(current.external_id, token);
        if (!shared && (await socialSubscription(current.meta_page_id, token)))
          await unsubscribeSocialAsset(current.meta_page_id, token);
      } catch (error) {
        if (!(error instanceof MetaGraphError && error.code === 190)) {
          await auditMeta(db, current, actor, 'disconnect_pending');
          throw new MetaChannelError(
            'Messaging is paused. Meta did not confirm webhook removal. Retry disconnect or remove the app from the asset in Meta Business Settings.',
            502
          );
        }
        providerRevoked = true;
      }
    }
    const { error } = await db.rpc('finish_meta_channel_connection', {
      p_account_id: current.account_id,
      p_channel_id: current.id,
      p_lease_id: lease,
      p_actor_id: actor,
    });
    if (error) throw error;
    const { error: jobsError } = await db
      .from('meta_history_jobs')
      .update({
        status: 'cancelled',
        finished_at: new Date().toISOString(),
        error: 'Channel disconnected.',
        lease_id: null,
        lease_until: null,
      })
      .eq('channel_id', current.id)
      .in('status', ['queued', 'running']);
    if (jobsError) throw jobsError;
    return {
      disconnected: true,
      sharedPageSubscription: shared,
      providerRevoked,
    };
  });
}

export async function readCustomerProfile(
  channel: MetaChannelIdentity,
  token: string,
  recipient: string
) {
  const fields =
    channel.kind === 'instagram'
      ? 'name,username,profile_pic'
      : 'first_name,last_name,profile_pic';
  if (
    !/^\d{1,30}$/.test(recipient) ||
    recipient === channel.externalId ||
    recipient === channel.pageId
  ) {
    throw new Error('Invalid customer profile identity.');
  }
  const profile = await graph<{
    first_name?: string;
    last_name?: string;
    name?: string;
    username?: string;
    profile_pic?: string;
  }>(recipient, { token, query: { fields } });
  const clean = (value: unknown, max = 200) =>
    typeof value === 'string'
      ? value.trim().slice(0, max) || undefined
      : undefined;
  const firstName = clean(profile.first_name);
  const lastName = clean(profile.last_name);
  return {
    firstName,
    lastName,
    name:
      clean(profile.name) ??
      ([firstName, lastName].filter(Boolean).join(' ') || undefined),
    username: clean(profile.username),
    picture: clean(profile.profile_pic, 4096),
  };
}

export async function diagnoseMeta(db: MetaDB, channel: MetaChannel) {
  const token = await pageToken(db, channel.id);
  const checkedAt = new Date().toISOString();
  if (!token)
    return {
      checkedAt,
      token: 'missing',
      instruction: 'Reconnect this channel to restore authorization.',
    };
  const { META_SOCIAL_APP_ID: appId, META_SOCIAL_APP_SECRET: appSecret } =
    process.env;
  const { data: sample, error } = await db
    .from('contacts')
    .select('channel_recipient_id')
    .eq('account_id', channel.account_id)
    .eq('channel_id', channel.id)
    .not('channel_recipient_id', 'is', null)
    .limit(1)
    .maybeSingle();
  if (error) throw error;
  const node =
    channel.kind === 'instagram' ? channel.external_id : channel.meta_page_id;
  const [debug, subscription, pageSubscription, history, profile] =
    await Promise.allSettled([
      appId && appSecret
        ? graph<{ data?: TokenGrant }>('debug_token', {
            token: `${appId}|${appSecret}`,
            query: { input_token: token },
          })
        : Promise.reject(new Error('Meta app not configured')),
      socialSubscription(node, token),
      channel.kind === 'instagram'
        ? socialSubscription(channel.meta_page_id, token)
        : Promise.resolve(null),
      listMetaConversations(identity(channel), token, undefined, 1),
      sample
        ? readCustomerProfile(
            identity(channel),
            token,
            sample.channel_recipient_id
          )
        : Promise.resolve(null),
    ]);
  const grant = debug.status === 'fulfilled' ? debug.value.data : null;
  const fields =
    subscription.status === 'fulfilled'
      ? (subscription.value?.subscribed_fields ?? [])
      : [];
  const scopes = grant?.scopes ?? [];
  const permissions = Object.fromEntries(
    requiredPermissions(channel.kind).map((scope) => [
      scope,
      grant ? (scopes.includes(scope) ? 'granted' : 'missing') : 'unverified',
    ])
  );
  return {
    checkedAt,
    token: grant
      ? grant.is_valid && grant.app_id === appId
        ? 'valid'
        : 'invalid'
      : 'unverified',
    expiresAt: grant?.expires_at
      ? new Date(grant.expires_at * 1000).toISOString()
      : null,
    dataAccessExpiresAt: grant?.data_access_expires_at
      ? new Date(grant.data_access_expires_at * 1000).toISOString()
      : null,
    permissions,
    businessManagement: grant
      ? scopes.includes('business_management')
        ? 'granted'
        : 'unverified on Page token'
      : 'unverified',
    webhook:
      subscription.status === 'fulfilled'
        ? subscription.value
          ? 'subscribed'
          : 'missing'
        : 'unverified',
    pageWebhook:
      channel.kind === 'instagram'
        ? pageSubscription.status === 'fulfilled'
          ? pageSubscription.value
            ? 'subscribed'
            : 'missing'
          : 'unverified'
        : undefined,
    missingWebhookFields: socialWebhookFields[channel.kind].filter(
      (field) => !fields.includes(field)
    ),
    history: history.status === 'fulfilled' ? 'available' : 'unavailable',
    profile: !sample
      ? 'awaiting a customer interaction'
      : profile.status === 'fulfilled' &&
          profile.value &&
          Object.values(profile.value).some(Boolean)
        ? 'available on sample contact'
        : 'unavailable on sample contact',
    instruction:
      'For missing access, check the Page messaging task, selected assets, App Review, and webhook fields in Meta App Dashboard, then reconnect.',
  };
}
