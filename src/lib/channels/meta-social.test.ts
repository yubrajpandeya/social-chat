import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  eligibleSocialAssets,
  socialLoginUrl,
  socialOAuthSettings,
  socialReplyWindowOpen,
} from './meta-social';
import { parseSocialWebhook } from './meta-messages';

const message = {
  sender: { id: '1234567' },
  recipient: { id: '8901234' },
  timestamp: 1_700_000_000_000,
  message: { mid: 'mid.test', text: 'Hello' },
};

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

const settings = {
  appId: '123456',
  appSecret: 'fixture-app-secret',
  redirectUri: 'https://chat.example.test/api/channels/meta/oauth/callback',
};

const pageScopes = [
  'pages_show_list',
  'pages_manage_metadata',
  'pages_messaging',
  'pages_read_engagement',
];
const instagramScopes = ['instagram_basic', 'instagram_manage_messages'];
const businessPage = {
  id: '321',
  name: 'Bisup',
  access_token: 'fixture-page-token',
  instagram_business_account: { id: '987', username: 'bisup' },
};

function mockGraph(entries: Record<string, unknown>) {
  const requests: string[] = [];
  const fetch = vi.fn(async (url: URL, init: RequestInit) => {
    expect(url.origin).toBe('https://graph.facebook.com');
    const route = url.pathname.replace(/^\/v\d+\.\d+\//, '');
    if (route === 'oauth/access_token')
      return Response.json({ access_token: url.searchParams.has('code') ? 'fixture-short' : 'fixture-user' });
    if (route === 'debug_token') {
      expect(url.searchParams.get('input_token')).toBe('fixture-user');
      expect(new Headers(init.headers).get('Authorization')).toBe('Bearer 123456|fixture-app-secret');
    } else {
      expect(new Headers(init.headers).get('Authorization')).toBe('Bearer fixture-user');
    }
    requests.push(route);
    if (!Object.hasOwn(entries, route))
      return Response.json({ error: { code: 999 } }, { status: 500 });
    return Response.json(entries[route]);
  });
  vi.stubGlobal('fetch', fetch);
  return requests;
}

function grant(scopes: string[], granular_scopes: { scope: string; target_ids: string[] }[] = []) {
  return { data: { is_valid: true, app_id: settings.appId, scopes, granular_scopes } };
}

describe('Meta social text', () => {
  it('routes a Page message by its destination asset and customer', () => {
    expect(
      parseSocialWebhook({
        object: 'page',
        entry: [{ id: '8901234', messaging: [message] }],
      })
    ).toMatchObject([
      {
        kind: 'messenger',
        externalId: '8901234',
        recipient: '1234567',
        message: { id: 'messenger:mid.test', content: 'Hello', direction: 'customer' },
      },
    ]);
  });

  it('accepts Instagram message changes and rejects mismatched destinations, echoes and unsupported events', () => {
    const events = parseSocialWebhook({
      object: 'instagram',
      entry: [
        {
          id: '8901234',
          changes: [
            { field: 'messages', value: message },
            {
              field: 'messages',
              value: { ...message, recipient: { id: '9' } },
            },
            {
              field: 'messages',
              value: {
                ...message,
                message: { ...message.message, is_echo: true },
              },
            },
            { field: 'message_edit', value: message },
          ],
        },
      ],
    });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      kind: 'instagram',
      message: { id: 'instagram:mid.test', direction: 'customer' },
    });
  });

  it('allows replies only within the standard 24-hour period', () => {
    const inbound = '2025-07-01T08:00:00.000Z';
    expect(
      socialReplyWindowOpen(inbound, Date.parse('2025-07-02T07:59:59.000Z'))
    ).toBe(true);
    expect(
      socialReplyWindowOpen(inbound, Date.parse('2025-07-02T08:00:00.000Z'))
    ).toBe(false);
    expect(socialReplyWindowOpen(null)).toBe(false);
  });

  it('uses only the configured public callback and adds Instagram permissions for that connection', () => {
    vi.stubEnv('BISUP_PUBLIC_URL', 'https://chat.example.test');
    vi.stubEnv('META_SOCIAL_APP_ID', '123456');
    vi.stubEnv('META_SOCIAL_APP_SECRET', 'server-secret');
    vi.stubEnv('META_SOCIAL_VERIFY_TOKEN', 'webhook-verification-token');
    vi.stubEnv('META_INSTAGRAM_LOGIN_CONFIG_ID', undefined);
    vi.stubEnv('META_MESSENGER_LOGIN_CONFIG_ID', undefined);
    const configured = socialOAuthSettings();
    expect(configured?.redirectUri).toBe(
      'https://chat.example.test/api/channels/meta/oauth/callback'
    );
    const instagram = socialLoginUrl(
      configured!,
      'instagram',
      'authorization-state',
      true
    );
    expect(instagram.hostname).toBe('www.facebook.com');
    expect(instagram.searchParams.get('state')).toBe('authorization-state');
    expect(instagram.searchParams.get('scope')).toContain(
      'instagram_manage_messages'
    );
    expect(instagram.searchParams.get('scope')).toContain('business_management');
    expect(instagram.searchParams.get('auth_type')).toBe('rerequest');
    expect(instagram.href).not.toContain('server-secret');
    const messenger = socialLoginUrl(configured!, 'messenger', 'state');
    expect(messenger.searchParams.get('scope')).toContain('business_management');
    expect(messenger.searchParams.get('scope')).not.toContain('instagram');
    expect(messenger.searchParams.has('auth_type')).toBe(false);
  });

  it('leaves scope selection to the Facebook Login for Business configuration', () => {
    vi.stubEnv('META_MESSENGER_LOGIN_CONFIG_ID', '9999');
    const login = socialLoginUrl(settings, 'messenger', 'state', true);
    expect(login.searchParams.get('config_id')).toBe('9999');
    expect(login.searchParams.get('override_default_response_type')).toBe('true');
    expect(login.searchParams.has('scope')).toBe(false);
    expect(login.searchParams.get('auth_type')).toBe('rerequest');
  });
});

describe('Meta Page and Instagram discovery', () => {
  it('finds a business-owned Page in the authorized account list', async () => {
    const requests = mockGraph({
      debug_token: grant([...pageScopes, 'business_management']),
      'me/accounts': { data: [businessPage] },
    });
    await expect(eligibleSocialAssets(settings, 'messenger', 'code')).resolves.toEqual({
      assets: [{ externalId: '321', pageId: '321', name: 'Bisup', accessToken: 'fixture-page-token' }],
    });
    expect(requests).toEqual(['debug_token', 'me/accounts']);
  });

  it('looks up a missing business Page only when its ID is explicitly granted', async () => {
    const requests = mockGraph({
      debug_token: grant([...pageScopes, 'business_management'], [
        { scope: 'pages_show_list', target_ids: ['321', '999'] },
        { scope: 'pages_messaging', target_ids: ['321'] },
      ]),
      'me/accounts': { data: [{ id: '888', name: 'Unselected', access_token: 'fixture-unselected' }] },
      '321': businessPage,
    });
    await expect(eligibleSocialAssets(settings, 'messenger', 'code')).resolves.toMatchObject({
      assets: [{ externalId: '321', pageId: '321' }],
    });
    expect(requests).toEqual(['debug_token', 'me/accounts', '321']);
  });

  it('discovers an authorized Instagram account through its business-owned Page', async () => {
    const requests = mockGraph({
      debug_token: grant([...pageScopes, ...instagramScopes, 'business_management'], [
        { scope: 'pages_show_list', target_ids: ['321'] },
        { scope: 'instagram_manage_messages', target_ids: ['987'] },
      ]),
      'me/accounts': { data: [] },
      '321': businessPage,
    });
    await expect(eligibleSocialAssets(settings, 'instagram', 'code')).resolves.toEqual({
      assets: [{ externalId: '987', pageId: '321', name: 'bisup', accessToken: 'fixture-page-token' }],
    });
    expect(requests).toEqual(['debug_token', 'me/accounts', '321']);
  });

  it('lets an authorized personal Page connect while offering to request business access', async () => {
    const requests = mockGraph({
      debug_token: grant(pageScopes),
      'me/accounts': { data: [{ id: '654', name: 'Personal Page', access_token: 'fixture-personal' }] },
    });
    await expect(eligibleSocialAssets(settings, 'messenger', 'code')).resolves.toEqual({
      assets: [{ externalId: '654', pageId: '654', name: 'Personal Page', accessToken: 'fixture-personal' }],
      issue: 'business_permission',
    });
    expect(requests).toEqual(['debug_token', 'me/accounts']);
  });

  it('checks required Page permissions before looking up accounts', async () => {
    const requests = mockGraph({ debug_token: grant(['business_management', 'pages_show_list']) });
    await expect(eligibleSocialAssets(settings, 'messenger', 'code')).resolves.toEqual({
      assets: [],
      issue: 'permissions',
    });
    expect(requests).toEqual(['debug_token']);
  });

  it('rejects a Meta token issued for a different app before discovering assets', async () => {
    const requests = mockGraph({
      debug_token: { data: { is_valid: true, app_id: '987654', scopes: pageScopes } },
    });
    await expect(eligibleSocialAssets(settings, 'messenger', 'code')).rejects.toThrow(
      'Meta did not return a valid grant for this app.'
    );
    expect(requests).toEqual(['debug_token']);
  });

  it('reports missing Page assignments when a granted Page still cannot issue a token', async () => {
    mockGraph({
      debug_token: grant([...pageScopes, 'business_management'], [
        { scope: 'pages_show_list', target_ids: ['321'] },
      ]),
      'me/accounts': { data: [] },
      '321': { error: { code: 200, message: 'Ignored Meta error detail' } },
    });
    await expect(eligibleSocialAssets(settings, 'messenger', 'code')).resolves.toEqual({
      assets: [],
      issue: 'page_access',
    });
  });

  it.each([
    [undefined, 'instagram_linkage'],
    [{ id: '777', username: 'not-selected' }, 'instagram_access'],
  ])('distinguishes missing linkage and access when Meta returns %s', async (instagram, issue) => {
    mockGraph({
      debug_token: grant([...pageScopes, ...instagramScopes, 'business_management'], [
        { scope: 'instagram_manage_messages', target_ids: ['987'] },
      ]),
      'me/accounts': { data: [{ ...businessPage, instagram_business_account: instagram }] },
    });
    await expect(eligibleSocialAssets(settings, 'instagram', 'code')).resolves.toEqual({
      assets: [],
      issue,
    });
  });
});
