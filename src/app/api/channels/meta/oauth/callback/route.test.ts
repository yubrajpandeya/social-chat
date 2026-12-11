import { NextRequest } from 'next/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { encrypt } from '@/lib/whatsapp/encryption';
import type { eligibleSocialAssets } from '@/lib/channels/meta-social';

const calls = vi.hoisted(() => ({
  exchange: vi.fn<typeof eligibleSocialAssets>(),
  audit: { accountId: 'workspace-a', userId: 'admin-a' },
  insert: vi.fn(),
}));

vi.mock('@/lib/auth/account', () => ({
  requireRole: async () => calls.audit,
  toErrorResponse: () => new Response(null, { status: 500 }),
}));
vi.mock('@/lib/channels/meta-social', async (original) => ({
  ...(await original<typeof import('@/lib/channels/meta-social')>()),
  eligibleSocialAssets: calls.exchange,
}));
vi.mock('@/lib/flows/admin-client', () => ({
  supabaseAdmin: () => ({
    from: () => ({
      delete: () => ({ lt: async () => ({ error: null }) }),
      insert: calls.insert,
    }),
  }),
}));

import { GET } from './route';

const state = 'a'.repeat(43);
const endpoint = 'http://localhost:3000/api/channels/meta/oauth/callback';

function request(grant: Record<string, unknown>, expected = state) {
  const cookie = encrypt(
    JSON.stringify({
      accountId: 'workspace-a',
      userId: 'admin-a',
      kind: 'messenger',
      state,
      expires: Date.now() + 120_000,
      ...grant,
    })
  );
  return new NextRequest(`${endpoint}?state=${expected}&code=test-code`, {
    headers: { Cookie: `bisup_meta_oauth=${cookie}` },
  });
}

beforeEach(() => {
  calls.exchange.mockReset();
  calls.exchange.mockResolvedValue({ assets: [] });
  calls.insert.mockReset();
  vi.stubEnv('BISUP_PUBLIC_URL', 'https://chat.example.test');
  vi.stubEnv('META_SOCIAL_APP_ID', '12345');
  vi.stubEnv('META_SOCIAL_APP_SECRET', 'test-meta-social-app');
  vi.stubEnv('META_SOCIAL_VERIFY_TOKEN', 'test-verify-token');
});
afterEach(() => vi.unstubAllEnvs());

describe('Meta OAuth callback', () => {
  it('returns to the public Channels page and clears the cookie if setup is incomplete', async () => {
    vi.stubEnv('META_SOCIAL_VERIFY_TOKEN', undefined);
    const response = await GET(request({}));
    expect(response.status).toBe(307);
    expect(response.headers.get('location')).toBe(
      'https://chat.example.test/channels?meta_error=setup'
    );
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('set-cookie')).toContain('Max-Age=0');
    expect(calls.exchange).not.toHaveBeenCalled();
  });

  it('rejects a session for another workspace or a mismatched state before calling Meta', async () => {
    const wrongWorkspace = await GET(request({ accountId: 'workspace-b' }));
    const wrongState = await GET(request({}, 'b'.repeat(43)));
    expect(wrongWorkspace.headers.get('location')).toContain(
      'meta_error=expired'
    );
    expect(wrongState.headers.get('location')).toContain('meta_error=expired');
    expect(calls.exchange).not.toHaveBeenCalled();
  });

  it('exchanges a valid code and expires the authorization cookie', async () => {
    const response = await GET(request({}));
    expect(calls.exchange).toHaveBeenCalledWith(
      expect.any(Object),
      'messenger',
      'test-code'
    );
    expect(response.headers.get('location')).toBe(
      'https://chat.example.test/channels?meta_error=no_assets'
    );
    expect(response.headers.get('set-cookie')).toContain('Max-Age=0');
  });

  it('returns a reauthorization reason for the channel without storing a grant', async () => {
    calls.exchange.mockResolvedValueOnce({ assets: [], issue: 'permissions' });
    const response = await GET(request({ kind: 'instagram' }));
    expect(response.headers.get('location')).toBe(
      'https://chat.example.test/channels?meta_error=permissions&meta_kind=instagram'
    );
    expect(calls.insert).not.toHaveBeenCalled();
  });

  it('stores an authorized personal Page grant for this workspace and shows the missing business permission', async () => {
    calls.exchange.mockResolvedValueOnce({
      assets: [{ externalId: '321', pageId: '321', name: 'Personal Page', accessToken: 'fixture-page-token' }],
      issue: 'business_permission',
    });
    calls.insert.mockReturnValueOnce({
      select: () => ({ single: async () => ({ data: { id: 'grant-1' }, error: null }) }),
    });
    const response = await GET(request({}));
    expect(response.headers.get('location')).toBe(
      'https://chat.example.test/channels?meta_session=grant-1&meta_error=business_permission&meta_kind=messenger'
    );
    expect(calls.insert).toHaveBeenCalledWith({
      account_id: 'workspace-a', user_id: 'admin-a', kind: 'messenger',
      encrypted_assets: expect.not.stringContaining('fixture-page-token'),
    });
  });
});
