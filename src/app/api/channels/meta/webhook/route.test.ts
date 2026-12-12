import { createHmac } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  rpc: vi.fn(async () => ({ error: null })),
  eq: vi.fn(),
}));
vi.mock('@/lib/flows/admin-client', () => ({
  supabaseAdmin: () => ({
    rpc: state.rpc,
    from: () => {
      const query = {
        select: () => query,
        eq: (column: string, value: string) => {
          state.eq(column, value);
          return query;
        },
        maybeSingle: async () => ({
          data: { id: 'channel-id', connected: true },
          error: null,
        }),
      };
      return query;
    },
  }),
}));

import { GET, POST } from './route';

const secret = 'only-the-social-app';
const endpoint = 'https://chat.example.test/api/channels/meta/webhook';
const body = JSON.stringify({
  object: 'page',
  entry: [
    {
      id: '42',
      messaging: [
        {
          sender: { id: '51' },
          recipient: { id: '42' },
          timestamp: 1_700_000_000_000,
          message: { mid: 'mid.test', text: 'Hello' },
        },
      ],
    },
  ],
});

function signedAs(appSecret: string) {
  const signature = `sha256=${createHmac('sha256', appSecret).update(body).digest('hex')}`;
  return new Request(endpoint, {
    method: 'POST',
    body,
    headers: { 'x-hub-signature-256': signature },
  });
}

beforeEach(() => {
  vi.stubEnv('META_SOCIAL_APP_SECRET', secret);
  vi.stubEnv('META_SOCIAL_VERIFY_TOKEN', 'handshake-token');
});
afterEach(() => vi.unstubAllEnvs());

describe('Meta channel webhook', () => {
  it('rejects a different app secret before accessing the workspace', async () => {
    expect((await POST(signedAs('other-app'))).status).toBe(403);
    expect(state.eq).not.toHaveBeenCalled();
  });

  it('persists each signed text message on the resolved Page channel', async () => {
    expect((await POST(signedAs(secret))).status).toBe(200);
    expect(state.eq.mock.calls).toEqual([
      ['kind', 'messenger'],
      ['external_id', '42'],
    ]);
    expect(state.rpc).toHaveBeenCalledWith(
      'ingest_meta_messages',
      expect.objectContaining({
        p_channel_id: 'channel-id',
        p_recipient: '51',
        p_historical: false,
        p_messages: [expect.objectContaining({ id: 'messenger:mid.test', direction: 'customer' })],
      })
    );
  });

  it('returns the challenge only for the social callback verification token', async () => {
    const response = await GET(
      new Request(
        endpoint +
          '?hub.mode=subscribe&hub.verify_token=handshake-token&hub.challenge=12345'
      )
    );
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('12345');
  });
});
