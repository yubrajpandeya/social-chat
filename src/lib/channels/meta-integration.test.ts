import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  parseSocialWebhook,
  parseHistoricalMessage,
  parseMetaThread,
  validMetaMediaUrl,
} from './meta-messages';
import { downloadMetaMedia, workMetaProfile } from './meta-media-worker';
import {
  readCustomerProfile,
  sharedPageSubscription,
  type MetaDB,
  type MetaChannel,
} from './meta-management';
import { workMetaHistory } from './meta-history';
import { sendSocialMessage, subscribeSocialAsset } from './meta-social';

vi.mock('@/lib/whatsapp/encryption', () => ({
  encrypt: (value: string) => `encrypted:${value}`,
  decrypt: () => 'page-token',
}));

const timestamp = 1_700_000_000_000;
const date = new Date(timestamp).toISOString();
const picture = 'https://scontent.example.fbcdn.net/customer.png';
const instagram = {
  kind: 'instagram',
  pageId: '111',
  externalId: '222',
} as const;
const messenger = {
  kind: 'messenger',
  pageId: '111',
  externalId: '111',
} as const;
const channel: MetaChannel = {
  id: 'f0f0f0f0-ffff-ffff-ffff-ffffffffffff',
  account_id: 'workspace',
  kind: 'instagram',
  external_id: '222',
  meta_page_id: '111',
  name: 'Support',
  connected: true,
  meta_paused_at: null,
  meta_disconnected_at: null,
  created_at: date,
};
const inbound = { timestamp, sender: { id: '333' }, recipient: { id: '222' } };
const outbound = {
  timestamp,
  sender: inbound.recipient,
  recipient: inbound.sender,
};
const envelope = (...messaging: unknown[]) => ({
  object: 'instagram',
  entry: [{ id: '222', messaging }],
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('Meta provider payloads', () => {
  it('routes native Instagram echoes as business messages using the original ID and timestamp', () => {
    expect(
      parseSocialWebhook(
        envelope({
          ...outbound,
          message: { mid: 'native', is_echo: true, text: 'Hi' },
        })
      )
    ).toMatchObject([
      {
        recipient: '333',
        externalId: '222',
        message: {
          id: 'instagram:native',
          sent_at: date,
          direction: 'agent',
          content: 'Hi',
        },
      },
    ]);
  });

  it('extracts multiple media parts, story context, edits, deletions, reactions and exact seen receipts', () => {
    const events = parseSocialWebhook(
      envelope(
        {
          ...inbound,
          message: {
            mid: 'm.one',
            attachments: [
              { type: 'image', payload: { url: picture } },
              {
                type: 'ig_post',
                payload: { url: 'https://www.instagram.com/p/example/' },
              },
            ],
            reply_to: { mid: 'm.parent', story: { id: '444', url: picture } },
          },
        },
        { ...inbound, read: { mid: 'm.parent' } },
        {
          ...inbound,
          reaction: { mid: 'm.parent', action: 'react', emoji: '✨' },
        },
        { ...inbound, message_edit: { mid: 'm.one', text: 'Edited' } },
        { ...inbound, message: { mid: 'm.one', is_deleted: true } }
      )
    );
    expect(events).toMatchObject([
      {
        message: {
          id: 'instagram:m.one',
          reply_id: 'instagram:m.parent',
          attachments: [
            { kind: 'image', secret: `encrypted:${picture}` },
            { label: 'Shared post' },
            { label: 'Story reply' },
          ],
        },
      },
      { record: { type: 'read', target: 'instagram:m.parent' } },
      { record: { type: 'reaction', value: '✨', actor: 'customer' } },
      { record: { type: 'edit', value: 'Edited' } },
      { record: { type: 'delete', target: 'instagram:m.one' } },
    ]);
    expect(
      parseSocialWebhook(envelope({ ...outbound, read: { mid: 'm.one' } }))
    ).toEqual([]);
  });

  it('keeps provider identity, direction and reply linkage consistent with live traffic', () => {
    const thread = parseMetaThread(
      {
        id: 'thread',
        updated_time: date,
        participants: {
          data: [
            { id: '222', username: 'business' },
            { id: '333', username: 'customer', email: 'ignored@example.test' },
          ],
        },
      },
      instagram
    )!;
    expect(thread).toEqual({
      id: 'thread',
      recipient: '333',
      updatedAt: date,
      name: undefined,
      username: 'customer',
    });
    expect(
      parseHistoricalMessage(
        {
          id: 'native',
          from: { id: '222' },
          to: { data: [{ id: '333' }] },
          created_time: date,
          message: 'Hi',
          reply_to: { mid: 'parent' },
        },
        thread,
        instagram,
        false
      )
    ).toMatchObject({
      id: 'instagram:native',
      direction: 'agent',
      reply_id: 'instagram:parent',
    });
  });

  it('requests only supported contact fields for each provider with the Page token', async () => {
    const fetch = vi.fn<(url: URL, init: RequestInit) => Promise<Response>>(
      async () => Response.json({ profile_pic: picture, username: 'someone' })
    );
    vi.stubGlobal('fetch', fetch);
    expect(
      await readCustomerProfile(instagram, 'page-token', '333')
    ).toMatchObject({ username: 'someone', picture });
    await readCustomerProfile(messenger, 'page-token', '333');
    expect(
      fetch.mock.calls.map(([url]) => url.searchParams.get('fields'))
    ).toEqual([
      'name,username,profile_pic',
      'first_name,last_name,profile_pic',
    ]);
    expect(
      fetch.mock.calls.every(
        ([url, init]) =>
          url.pathname.endsWith('/333') &&
          new Headers(init.headers).get('Authorization') === 'Bearer page-token'
      )
    ).toBe(true);
    await expect(
      readCustomerProfile(instagram, 'page-token', '222')
    ).rejects.toThrow('Invalid customer profile identity');
  });

  it('sends media and replies through the existing Facebook Page route', async () => {
    const fetch = vi.fn<(url: URL, init: RequestInit) => Promise<Response>>(
      async () => Response.json({ message_id: 'mid.new' })
    );
    vi.stubGlobal('fetch', fetch);
    expect(
      await sendSocialMessage({
        pageId: '111',
        token: 'page-token',
        recipient: '333',
        replyMid: 'parent',
        media: { type: 'image', url: 'https://storage.example.test/signed' },
      })
    ).toBe('mid.new');
    expect(fetch.mock.calls[0][0].pathname).toMatch(/\/111\/messages$/);
    expect(JSON.parse(String(fetch.mock.calls[0][1].body))).toMatchObject({
      recipient: { id: '333' },
      messaging_type: 'RESPONSE',
      reply_to: { mid: 'parent' },
      message: {
        attachment: {
          type: 'image',
          payload: { url: 'https://storage.example.test/signed' },
        },
      },
    });
  });

  it('preserves the linked Page subscription when configuring Instagram', async () => {
    vi.stubEnv('META_SOCIAL_APP_ID', '123');
    const fetch = vi.fn(async (url: URL, init: RequestInit) =>
      init.method === 'GET'
        ? Response.json({
            data: [
              { id: '123', subscribed_fields: ['messages', 'message_echoes'] },
            ],
            endpoint: url.pathname,
          })
        : Response.json({ success: true })
    );
    vi.stubGlobal('fetch', fetch);
    await subscribeSocialAsset('instagram', {
      pageId: '111',
      externalId: '222',
      accessToken: 'page-token',
      name: 'Support',
    });
    const calls = fetch.mock.calls.map(([url, init]) => [
      url.pathname.split('/').at(-2),
      init.method,
    ]);
    expect(calls).toEqual([
      ['111', 'GET'],
      ['222', 'POST'],
    ]);
  });

  it('checks for any connected sibling using the Page before unsubscribing', async () => {
    const query = {
      select: vi.fn(() => query),
      eq: vi.fn(() => query),
      neq: vi.fn(() => query),
      in: vi.fn(() => query),
      then: (resolve: (value: unknown) => unknown) =>
        Promise.resolve(resolve({ count: 1, error: null })),
    };
    expect(
      await sharedPageSubscription(
        { from: () => query } as unknown as MetaDB,
        channel
      )
    ).toBe(true);
    expect(query.eq.mock.calls).toEqual([
      ['meta_page_id', '111'],
      ['connected', true],
    ]);
    expect(query.neq).toHaveBeenCalledWith('id', channel.id);
  });
});

describe('Meta media cache', () => {
  it('validates actual image data and blocks disallowed redirect targets before fetching', async () => {
    const png = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
    const fetch = vi.fn(
      async () =>
        new Response(png, { headers: { 'content-type': 'image/png' } })
    );
    expect(await downloadMetaMedia(picture, true, fetch)).toMatchObject({
      mime: 'image/png',
      kind: 'image',
    });
    const redirect = vi.fn(
      async () =>
        new Response(null, {
          status: 302,
          headers: { location: 'https://unrelated.example/picture' },
        })
    );
    await expect(downloadMetaMedia(picture, true, redirect)).rejects.toThrow(
      'Media host'
    );
    expect(redirect).toHaveBeenCalledTimes(1);
    expect(validMetaMediaUrl(picture + '?access_token=test')).toBe(false);
    await expect(
      downloadMetaMedia(
        picture,
        true,
        async () =>
          new Response('not an image', {
            headers: { 'content-type': 'image/png' },
          })
      )
    ).rejects.toThrow('signature');
  });
});

it('leaves the stored contact unchanged when Meta denies profile access', async () => {
  const finished = vi.fn();
  const db = {
    rpc: vi.fn(async (name: string, args: unknown) => {
      if (name === 'claim_meta_profile')
        return {
          data: [
            {
              contact_id: 'profile',
              channel_id: channel.id,
              lease_id: 'lease',
              attempts: 0,
            },
          ],
        };
      finished(args);
      return { data: true };
    }),
    from(table: string) {
      const query = {
        select: () => query,
        eq: () => query,
        in: () => query,
        maybeSingle: async () => ({
          data:
            table === 'channels'
              ? channel
              : table === 'contacts'
                ? {
                    id: 'profile',
                    account_id: channel.account_id,
                    channel_recipient_id: '333',
                  }
                : { access_token: 'stored-token' },
        }),
      };
      return query;
    },
  } as unknown as MetaDB;
  vi.stubGlobal('fetch', async () =>
    Response.json({ error: { code: 10 } }, { status: 403 })
  );
  expect(await workMetaProfile(db)).toBe(true);
  expect(finished).toHaveBeenCalledWith(
    expect.objectContaining({
      p_contact_id: 'profile',
      p_lease_id: 'lease',
      p_profile: null,
      p_attempts: 0,
    })
  );
});

function workerFixture(checkpoint: Record<string, unknown>, mode = 'all') {
  let job = {
    id: 'job',
    channel_id: channel.id,
    account_id: channel.account_id,
    lease_id: 'lease',
    attempts: 0,
    mode,
    include_media: false,
    checkpoint,
    range_start: null,
    range_end: null,
  };
  const checkpointWrites = vi.fn((args: Record<string, unknown>) => {
    job = { ...job, checkpoint: args.p_checkpoint as Record<string, unknown> };
  });
  const updates = vi.fn();
  const db = {
    rpc: vi.fn(async (name: string, args: Record<string, unknown>) => {
      if (name === 'claim_meta_history_job') return { data: [job] };
      checkpointWrites(args);
      return { data: true };
    }),
    from: (table: string) => {
      const query = {
        select: () => query,
        eq: () => query,
        in: () => query,
        maybeSingle: async () => ({
          data:
            table === 'channels' ? channel : { access_token: 'stored-token' },
        }),
        update: (value: unknown) => {
          updates(value);
          return query;
        },
      };
      return query;
    },
  } as unknown as MetaDB;
  return { db, checkpointWrites, updates };
}

describe('Meta history worker', () => {
  it('resumes both conversation and message cursors using the official Page endpoints', async () => {
    const { db, checkpointWrites } = workerFixture({});
    const fetch = vi.fn(async (url: URL) => {
      if (url.pathname.endsWith('/conversations'))
        return url.searchParams.has('after')
          ? Response.json({ data: [] })
          : Response.json({
              data: [
                {
                  id: 't_123',
                  updated_time: date,
                  participants: { data: [{ id: '333' }, { id: '222' }] },
                },
              ],
              paging: {
                next: 'https://unused.example/?access_token=unsafe',
                cursors: { after: 'thread-cursor' },
              },
            });
      return Response.json({
        data: [
          {
            id: url.searchParams.has('after') ? 'm2' : 'm1',
            created_time: date,
            from: { id: '333' },
            message: 'Message',
          },
        ],
        ...(!url.searchParams.has('after')
          ? {
              paging: { next: 'ignored', cursors: { after: 'message-cursor' } },
            }
          : {}),
      });
    });
    vi.stubGlobal('fetch', fetch);
    for (let iteration = 0; iteration < 4; iteration++)
      await workMetaHistory(db);
    expect(
      fetch.mock.calls.map(([url]) => [
        url.hostname,
        url.pathname.split('/').slice(2).join('/'),
        url.searchParams.get('after'),
      ])
    ).toEqual([
      ['graph.facebook.com', '111/conversations', null],
      ['graph.facebook.com', 't_123/messages', null],
      ['graph.facebook.com', 't_123/messages', 'message-cursor'],
      ['graph.facebook.com', '111/conversations', 'thread-cursor'],
    ]);
    expect(checkpointWrites).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        p_messages: [expect.objectContaining({ id: 'instagram:m1' })],
        p_processed: 0,
      })
    );
    expect(checkpointWrites).toHaveBeenLastCalledWith(
      expect.objectContaining({ p_done: true })
    );
  });

  it('backs off on rate limits without changing the checkpoint', async () => {
    const { db, checkpointWrites, updates } = workerFixture({
      after: 'existing-cursor',
    });
    vi.stubGlobal('fetch', async () =>
      Response.json(
        { error: { code: 613 } },
        { status: 429, headers: { 'retry-after': '120' } }
      )
    );
    await workMetaHistory(db);
    expect(checkpointWrites).not.toHaveBeenCalled();
    expect(updates).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'queued', attempts: 1, lease_id: null })
    );
    expect(
      Date.parse(updates.mock.calls[0][0].due_at) - Date.now()
    ).toBeGreaterThan(115_000);
  });
});
