export type SocialKind = 'messenger' | 'instagram';
export interface SocialAsset {
  externalId: string;
  pageId: string;
  name: string;
  accessToken: string;
}

export type SocialDiscoveryIssue =
  | 'business_permission'
  | 'permissions'
  | 'page_access'
  | 'instagram_linkage'
  | 'instagram_access';

interface SocialDiscovery {
  assets: SocialAsset[];
  issue?: SocialDiscoveryIssue;
}

export const SOCIAL_OAUTH_COOKIE = 'bisup_meta_oauth';
export const SOCIAL_OAUTH_PATH = '/api/channels/meta/oauth';
const defaultVersion = 'v27.0';
const businessPermission = 'business_management';
const pagePermissions = [
  'pages_show_list',
  'pages_manage_metadata',
  'pages_messaging',
  'pages_read_engagement',
];
const instagramPermissions = ['instagram_basic', 'instagram_manage_messages'];

function requiredPermissions(kind: SocialKind) {
  return kind === 'instagram'
    ? [...pagePermissions, ...instagramPermissions]
    : pagePermissions;
}

export function isSocialKind(value: unknown): value is SocialKind {
  return value === 'messenger' || value === 'instagram';
}

function numericId(value: unknown): value is string {
  return typeof value === 'string' && /^\d{1,30}$/.test(value);
}

function metaVersion() {
  const version = process.env.META_SOCIAL_API_VERSION;
  return version && /^v\d{1,2}\.\d$/.test(version) ? version : defaultVersion;
}

function publicHttpsOrigin(value: string | undefined) {
  const url = value ? URL.parse(value) : null;
  return url?.protocol === 'https:' && url.href === `${url.origin}/`
    ? url.origin
    : null;
}

export function socialOAuthChannelsLocation(params: Record<string, string>) {
  const origin =
    publicHttpsOrigin(process.env.BISUP_PUBLIC_URL) ??
    publicHttpsOrigin(process.env.NEXT_PUBLIC_SITE_URL);
  // A relative Location keeps the browser on its current origin when the
  // public URL is unavailable, even if Next.js received the request locally.
  return `${origin ?? ''}/channels?${new URLSearchParams(params)}`;
}

export function socialOAuthSettings() {
  const {
    META_SOCIAL_APP_ID: appId,
    META_SOCIAL_APP_SECRET: appSecret,
    META_SOCIAL_VERIFY_TOKEN,
  } = process.env;
  const origin = publicHttpsOrigin(process.env.BISUP_PUBLIC_URL);
  if (
    !numericId(appId) ||
    !appSecret?.trim() ||
    !META_SOCIAL_VERIFY_TOKEN?.trim() ||
    !origin
  )
    return null;
  return {
    appId,
    appSecret,
    redirectUri: new URL(`${SOCIAL_OAUTH_PATH}/callback`, origin).href,
  };
}

export function socialLoginUrl(
  settings: NonNullable<ReturnType<typeof socialOAuthSettings>>,
  kind: SocialKind,
  state: string,
  rerequest = false
) {
  const url = new URL(`https://www.facebook.com/${metaVersion()}/dialog/oauth`);
  url.search = new URLSearchParams({
    client_id: settings.appId,
    redirect_uri: settings.redirectUri,
    response_type: 'code',
    state,
  }).toString();
  const configId =
    kind === 'instagram'
      ? process.env.META_INSTAGRAM_LOGIN_CONFIG_ID
      : process.env.META_MESSENGER_LOGIN_CONFIG_ID;
  if (numericId(configId)) {
    url.searchParams.set('config_id', configId);
    url.searchParams.set('override_default_response_type', 'true');
  } else {
    url.searchParams.set(
      'scope',
      [...requiredPermissions(kind), businessPermission].join(',')
    );
  }
  if (rerequest) url.searchParams.set('auth_type', 'rerequest');
  return url;
}

class MetaGraphError extends Error {
  constructor(readonly code?: number) {
    super('Meta rejected the request or could not be reached.');
  }
}

async function graph<T>(
  path: string,
  {
    query = {},
    token,
    body,
    signal = AbortSignal.timeout(8_000),
  }: {
    query?: Record<string, string>;
    token?: string;
    body?: Record<string, unknown>;
    signal?: AbortSignal;
  } = {}
): Promise<T> {
  const url = new URL(`https://graph.facebook.com/${metaVersion()}/${path}`);
  url.search = new URLSearchParams(query).toString();
  let result: Response;
  let value;
  try {
    result = await fetch(url, {
      method: body ? 'POST' : 'GET',
      headers: {
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
      cache: 'no-store',
      redirect: 'error',
      signal,
    });
    value = await result.json();
  } catch {
    throw new MetaGraphError();
  }
  if (!result.ok || !value || value.error)
    throw new MetaGraphError(
      typeof value?.error?.code === 'number' ? value.error.code : undefined
    );
  return value as T;
}

type Page = {
  id?: string;
  name?: string;
  access_token?: string;
  instagram_business_account?: { id?: string; username?: string };
};

type TokenGrant = {
  app_id?: string;
  is_valid?: boolean;
  scopes?: string[];
  granular_scopes?: { scope: string; target_ids?: (string | number)[] | null }[];
};

function granularTargets(grant: TokenGrant) {
  const targets = new Map<string, Set<string>>();
  for (const { scope, target_ids } of grant.granular_scopes ?? []) {
    if (!Array.isArray(target_ids)) continue;
    const allowed = targets.get(scope) ?? new Set<string>();
    for (const target of target_ids) {
      if (numericId(target)) allowed.add(target);
      else if (Number.isSafeInteger(target) && numericId(String(target)))
        allowed.add(String(target));
    }
    targets.set(scope, allowed);
  }
  return targets;
}

function allowsAsset(
  targets: Map<string, Set<string>>,
  scopes: string[],
  id: string
) {
  return scopes.every((scope) => targets.get(scope)?.has(id) ?? true);
}

function hasPageToken(page: Page): page is Page & { access_token: string } {
  return typeof page.access_token === 'string' && page.access_token.trim().length > 0;
}

async function loadGrantedPage(
  id: string,
  token: string,
  fields: string,
  signal: AbortSignal
) {
  try {
    const page = await graph<Page>(id, { token, query: { fields }, signal });
    return page.id === id ? page : null;
  } catch (error) {
    const code = error instanceof MetaGraphError ? error.code : undefined;
    if (code !== undefined &&
      (code === 10 || code === 100 || (code >= 200 && code <= 299)))
      return null;
    throw error;
  }
}

export async function eligibleSocialAssets(
  settings: NonNullable<ReturnType<typeof socialOAuthSettings>>,
  kind: SocialKind,
  code: string
): Promise<SocialDiscovery> {
  const { appId, appSecret, redirectUri } = settings;
  const short = await graph<{ access_token?: string }>('oauth/access_token', {
    query: {
      client_id: appId,
      client_secret: appSecret,
      redirect_uri: redirectUri,
      code,
    },
  });
  if (!short.access_token)
    throw new Error('Meta did not issue a user access token.');
  const long = await graph<{ access_token?: string }>('oauth/access_token', {
    query: {
      grant_type: 'fb_exchange_token',
      client_id: appId,
      client_secret: appSecret,
      fb_exchange_token: short.access_token,
    },
  });
  if (!long.access_token)
    throw new Error('Meta did not extend the user access token.');

  const token = long.access_token;
  const { data: grant } = await graph<{ data?: TokenGrant }>('debug_token', {
    token: `${appId}|${appSecret}`,
    query: { input_token: token },
  });
  if (grant?.is_valid !== true || grant.app_id !== appId)
    throw new Error('Meta did not return a valid grant for this app.');
  const scopes = new Set(grant.scopes);
  if (!requiredPermissions(kind).every((permission) => scopes.has(permission)))
    return { assets: [], issue: 'permissions' };

  const hasBusinessPermission = scopes.has(businessPermission);
  const targets = granularTargets(grant);
  type PageList = {
    data?: Page[];
    paging?: { next?: string; cursors?: { after?: string } };
  };
  const fields =
    kind === 'instagram'
      ? 'id,name,access_token,instagram_business_account{id,username}'
      : 'id,name,access_token';
  const pagesById = new Map<string, Page>();
  let after: string | undefined;
  for (let batch = 0; batch < 10; batch++) {
    const pages: PageList = await graph('me/accounts', {
      token,
      query: { fields, limit: '50', ...(after ? { after } : {}) },
    });
    for (const page of pages.data ?? []) {
      if (numericId(page.id) && allowsAsset(targets, pagePermissions, page.id))
        pagesById.set(page.id, page);
    }
    const next = pages.paging?.next && pages.paging.cursors?.after;
    if (!next || next === after) break;
    after = next;
  }

  let lookupFailed = false;
  if (hasBusinessPermission) {
    // A direct Page lookup is limited to IDs explicitly granted under
    // pages_show_list and still uses the current user's access token.
    const lookupIds = [...(targets.get('pages_show_list') ?? [])]
      .filter((id) => {
        const page = pagesById.get(id);
        return allowsAsset(targets, pagePermissions, id) &&
          (!page || !hasPageToken(page) ||
            (kind === 'instagram' && !numericId(page.instagram_business_account?.id)));
      })
      .slice(0, 50);
    const signal = AbortSignal.timeout(8_000);
    for (let offset = 0; offset < lookupIds.length && !signal.aborted; offset += 5) {
      const results = await Promise.allSettled(
        lookupIds.slice(offset, offset + 5)
          .map((id) => loadGrantedPage(id, token, fields, signal))
      );
      for (const result of results) {
        if (result.status === 'rejected') lookupFailed = true;
        else {
          const page = result.value;
          if (page && numericId(page.id) && hasPageToken(page))
            pagesById.set(page.id, page);
        }
      }
    }
    lookupFailed ||= signal.aborted;
  }

  const assets = new Map<string, SocialAsset>();
  let hasAuthorizedPage = false;
  let hasInstagramLink = false;
  for (const [pageId, page] of pagesById) {
    if (!hasPageToken(page)) continue;
    hasAuthorizedPage = true;
    const instagram = page.instagram_business_account;
    const externalId = kind === 'instagram' ? instagram?.id : pageId;
    if (!numericId(externalId)) continue;
    if (kind === 'instagram') {
      hasInstagramLink = true;
      if (!allowsAsset(targets, instagramPermissions, externalId)) continue;
    }
    const name = kind === 'instagram' ? instagram?.username || page.name : page.name;
    assets.set(externalId, {
      externalId,
      pageId,
      name: (name || externalId).slice(0, 100),
      accessToken: page.access_token,
    });
  }

  if (!hasBusinessPermission)
    return { assets: [...assets.values()], issue: 'business_permission' };
  if (assets.size > 0) return { assets: [...assets.values()] };
  if (lookupFailed) throw new MetaGraphError();
  if (!hasAuthorizedPage) return { assets: [], issue: 'page_access' };
  return { assets: [], issue: hasInstagramLink ? 'instagram_access' : 'instagram_linkage' };
}

export async function subscribeSocialAsset(
  kind: SocialKind,
  asset: SocialAsset
) {
  const id = kind === 'instagram' ? asset.externalId : asset.pageId;
  if (!numericId(id)) throw new Error('Invalid Meta asset ID.');
  const result = await graph<{ success?: boolean | string }>(
    `${id}/subscribed_apps`,
    {
      token: asset.accessToken,
      body: { subscribed_fields: 'messages' },
    }
  );
  if (result.success !== true && result.success !== 'true')
    throw new Error('Meta did not confirm the webhook subscription.');
}

export async function sendSocialText(args: {
  pageId: string;
  token: string;
  recipient: string;
  text: string;
}) {
  if (!numericId(args.pageId) || !numericId(args.recipient))
    throw new Error('Invalid Meta routing identity.');
  const result = await graph<{ message_id?: string }>(
    `${args.pageId}/messages`,
    {
      token: args.token,
      body: {
        recipient: { id: args.recipient },
        messaging_type: 'RESPONSE',
        message: { text: args.text },
      },
    }
  );
  if (!result.message_id)
    throw new Error('Meta did not confirm the message ID.');
  return result.message_id;
}

export function socialReplyWindowOpen(
  lastInboundAt: string | null | undefined,
  now = Date.now()
) {
  const inbound = Date.parse(lastInboundAt ?? '');
  return inbound <= now && now - inbound < 24 * 60 * 60 * 1000;
}

interface MetaMessageEvent {
  sender?: { id?: string };
  recipient?: { id?: string };
  timestamp?: number;
  message?: {
    mid?: string;
    text?: string;
    is_echo?: boolean;
    is_self?: boolean;
    is_deleted?: boolean;
    is_unsupported?: boolean;
  };
}

export function parseSocialTextEvents(payload: unknown) {
  if (!payload || typeof payload !== 'object') return [];
  const { object, entry } = payload as { object?: string; entry?: unknown };
  const kind =
    object === 'page'
      ? 'messenger'
      : object === 'instagram'
        ? 'instagram'
        : null;
  if (!kind || !Array.isArray(entry)) return [];
  return entry.flatMap(
    (
      item: {
        id?: string;
        messaging?: MetaMessageEvent[];
        changes?: { field?: string; value?: MetaMessageEvent }[];
      } | null
    ) => {
      if (!item || !numericId(item.id)) return [];
      const externalId = item.id;
      const incoming = Array.isArray(item.messaging)
        ? item.messaging
        : Array.isArray(item.changes)
          ? item.changes
              .filter((c) => c?.field === 'messages')
              .map((c) => c.value)
          : [];
      return incoming.flatMap((event) => {
        const message = event?.message;
        const sender = event?.sender?.id;
        const time = event?.timestamp;
        if (
          !message ||
          message.is_echo ||
          message.is_self ||
          message.is_deleted ||
          message.is_unsupported ||
          event?.recipient?.id !== externalId ||
          !numericId(sender) ||
          sender === externalId ||
          typeof message.mid !== 'string' ||
          !message.mid ||
          message.mid.length > 200 ||
          typeof message.text !== 'string' ||
          !message.text.trim() ||
          message.text.length > 16_384 ||
          !time ||
          !Number.isSafeInteger(time) ||
          time < 1 ||
          time > Date.now() + 5 * 60_000
        )
          return [];
        return [
          {
            kind,
            externalId,
            recipient: sender,
            messageId: `${kind}:${message.mid}`,
            text: message.text,
            receivedAt: new Date(time).toISOString(),
          },
        ];
      });
    }
  );
}
