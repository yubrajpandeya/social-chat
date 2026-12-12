import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';

const { rpc, schedule, dispatch } = vi.hoisted(() => ({
  rpc: vi.fn(async () => ({ data: false, error: null })),
  schedule: vi.fn(),
  dispatch: vi.fn(),
}));
vi.mock('next/server', async importOriginal => ({ ...await importOriginal<typeof import('next/server')>(), after: schedule }));
vi.mock('@/lib/ai/channel-reply', () => ({ dispatchChannelAiReply: dispatch }));
const id = 'c7777777-2222-4222-8222-222222222222';
const origin = 'https://shop.example.test';
let configuredOrigin = origin;
const session = 'a'.repeat(64);

vi.mock('@/lib/flows/admin-client', () => ({
  supabaseAdmin: () => ({
    rpc,
    from: () => {
      const query = {
        select: () => query,
        eq: () => query,
        maybeSingle: async () => ({
          data: {
            id,
            website_origin: configuredOrigin,
            account_id: 'account-1',
            name: 'Support',
          },
          error: null,
        }),
      };
      return query;
    },
  }),
}));

import { OPTIONS, POST } from './route';

const context = { params: Promise.resolve({ id }) };

function request(requestOrigin: string, payload: Record<string, unknown>) {
  return new Request(`https://chat.example.test/api/channels/website/${id}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: requestOrigin },
    body: JSON.stringify(payload),
  });
}

describe('public website chat endpoint', () => {
  beforeEach(() => {
    configuredOrigin = origin;
    rpc.mockClear();
  });

  it('rejects another website origin without invoking inbox mutations', async () => {
    const response = await POST(
      request('https://other.example.test', { action: 'send', session }),
      context
    );
    expect(response.status).toBe(403);
    expect(response.headers.get('access-control-allow-origin')).toBeNull();
    expect(rpc).not.toHaveBeenCalled();
  });

  it('answers preflight only for the configured origin', async () => {
    const response = await OPTIONS(
      new Request('https://chat.example.test', {
        method: 'OPTIONS',
        headers: { Origin: origin },
      }),
      context
    );
    expect(response.status).toBe(204);
    expect(response.headers.get('access-control-allow-origin')).toBe(origin);
  });

  it.each([
    ['https://bisup.com', 'https://www.bisup.com'],
    ['https://www.bisup.com', 'https://bisup.com'],
  ])('allows the official Bisup alias when configured for %s', async (configured, alias) => {
    configuredOrigin = configured;
    const preflight = await OPTIONS(
      new Request('https://chat.example.test', {
        method: 'OPTIONS',
        headers: { Origin: alias },
      }),
      context
    );
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get('access-control-allow-origin')).toBe(alias);
    expect(preflight.headers.get('vary')).toBe('Origin');

    const response = await POST(
      request(alias, { action: 'send', session, id, text: 'Namaste' }),
      context
    );
    expect(response.status).toBe(200);
    expect(response.headers.get('access-control-allow-origin')).toBe(alias);
    expect(rpc).toHaveBeenCalledOnce();
  });

  it.each([
    [origin, 'https://bisup.com'],
    ['https://bisup.com', 'http://bisup.com'],
    ['https://bisup.com', 'https://bisup.com:8443'],
    ['https://bisup.com', 'https://bisup.com.example.test'],
    ['https://bisup.com', 'https://my.bisup.com'],
  ])('rejects %s receiving requests from %s', async (configured, other) => {
    configuredOrigin = configured;
    const response = await POST(request(other, { action: 'send', session }), context);
    expect(response.status).toBe(403);
    expect(response.headers.get('access-control-allow-origin')).toBeNull();
    expect(rpc).not.toHaveBeenCalled();
  });

  it('uses the hash of the widget and visitor session as the recipient', async () => {
    const messageId = 'e7777777-2222-4222-8222-222222222222';
    const response = await POST(
      request(origin, {
        action: 'send',
        session,
        id: messageId,
        text: 'Namaste',
      }),
      context
    );
    expect(response.status).toBe(200);
    expect(rpc).toHaveBeenCalledWith('receive_channel_text', {
      p_channel_id: id,
      p_recipient_id: createHash('sha256')
        .update(`${id}:${session}`)
        .digest('hex'),
      p_display_name: 'Website visitor',
      p_external_message_id: `website:${messageId}`,
      p_text: 'Namaste',
      p_received_at: expect.any(String),
    });
    expect(schedule).not.toHaveBeenCalled();
  });

  it('schedules the live assistant only after a new customer message is persisted', async () => {
    rpc.mockResolvedValueOnce({ data: true, error: null });
    expect((await POST(request(origin, { action: 'send', session, id, text: 'ma lai hosting chayo' }), context)).status).toBe(200);
    const job = schedule.mock.lastCall?.[0];
    expect(job).toBeTypeOf('function');
    await job();
    expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({ channelId: id, kind: 'website_chat', inboundId: `website:${id}` }));
  });
});
