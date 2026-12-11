import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GET } from './route';

vi.mock('@/lib/auth/account', () => ({
  requireRole: async () => ({ accountId: 'workspace-a', userId: 'admin-a' }),
  toErrorResponse: () => new Response(null, { status: 500 }),
}));

function request(query = 'kind=messenger') {
  return new Request(`http://localhost:3000/api/channels/meta/oauth?${query}`, {
    headers: {
      'X-Forwarded-Host': 'untrusted.example',
      'X-Forwarded-Proto': 'https',
    },
  });
}

beforeEach(() => {
  vi.stubEnv('BISUP_PUBLIC_URL', 'https://chat.bisup.com');
  vi.stubEnv('NEXT_PUBLIC_SITE_URL', 'https://chat.example.test');
  vi.stubEnv('META_SOCIAL_APP_ID', '12345');
  vi.stubEnv('META_SOCIAL_APP_SECRET', 'test-app-secret');
  vi.stubEnv('META_SOCIAL_VERIFY_TOKEN', 'test-verify-token');
});
afterEach(() => vi.unstubAllEnvs());

describe('Meta OAuth behind a reverse proxy', () => {
  it('returns to the configured public Channels page when credentials are missing', async () => {
    vi.stubEnv('META_SOCIAL_APP_SECRET', undefined);
    const response = await GET(request());
    expect(response.status).toBe(307);
    expect(response.headers.get('location')).toBe(
      'https://chat.bisup.com/channels?meta_error=setup'
    );
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('set-cookie')).toBeNull();
  });

  it.each([undefined, 'http://localhost:3000', 'https://chat.bisup.com/channels'])(
    'uses the configured site URL for setup feedback when BISUP_PUBLIC_URL is %s',
    async (publicUrl) => {
      vi.stubEnv('BISUP_PUBLIC_URL', publicUrl);
      const response = await GET(request());
      expect(response.status).toBe(307);
      expect(response.headers.get('location')).toBe(
        'https://chat.example.test/channels?meta_error=setup'
      );
    }
  );

  it('returns a relative Location when neither configured public origin is valid', async () => {
    vi.stubEnv('BISUP_PUBLIC_URL', undefined);
    vi.stubEnv('NEXT_PUBLIC_SITE_URL', 'http://localhost:3000');
    const response = await GET(request());
    expect(response.status).toBe(307);
    expect(response.headers.get('location')).toBe('/channels?meta_error=setup');
  });

  it('uses the configured public callback on a successful start', async () => {
    const response = await GET(request());
    const location = new URL(response.headers.get('location')!);
    expect(response.status).toBe(307);
    expect(location.origin).toBe('https://www.facebook.com');
    expect(location.searchParams.get('redirect_uri')).toBe(
      'https://chat.bisup.com/api/channels/meta/oauth/callback'
    );
    expect(response.headers.get('set-cookie')).toContain('bisup_meta_oauth=');
  });

  it('starts an explicit reauthorization when requested from Channels', async () => {
    const response = await GET(request('kind=instagram&rerequest=1'));
    const location = new URL(response.headers.get('location')!);
    expect(location.searchParams.get('auth_type')).toBe('rerequest');
    expect(response.headers.get('set-cookie')).toContain('bisup_meta_oauth=');
  });
});
