import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  parseSocialTextEvents,
  socialLoginUrl,
  socialOAuthSettings,
  socialReplyWindowOpen,
} from './meta-social';

const message = {
  sender: { id: '1234567' },
  recipient: { id: '8901234' },
  timestamp: 1_700_000_000_000,
  message: { mid: 'mid.test', text: 'Hello' },
};

afterEach(() => vi.unstubAllEnvs());

describe('Meta social text', () => {
  it('routes a Page message by its destination asset and customer', () => {
    expect(
      parseSocialTextEvents({
        object: 'page',
        entry: [{ id: '8901234', messaging: [message] }],
      })
    ).toMatchObject([
      {
        kind: 'messenger',
        externalId: '8901234',
        recipient: '1234567',
        messageId: 'messenger:mid.test',
        text: 'Hello',
      },
    ]);
  });

  it('accepts Instagram message changes and rejects mismatched destinations, echoes and unsupported events', () => {
    const events = parseSocialTextEvents({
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
      messageId: 'instagram:mid.test',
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
    const settings = socialOAuthSettings();
    expect(settings?.redirectUri).toBe(
      'https://chat.example.test/api/channels/meta/oauth/callback'
    );
    const instagram = socialLoginUrl(
      settings!,
      'instagram',
      'authorization-state'
    );
    expect(instagram.hostname).toBe('www.facebook.com');
    expect(instagram.searchParams.get('state')).toBe('authorization-state');
    expect(instagram.searchParams.get('scope')).toContain(
      'instagram_manage_messages'
    );
    expect(instagram.href).not.toContain('server-secret');
    expect(
      socialLoginUrl(settings!, 'messenger', 'state').searchParams.get('scope')
    ).not.toContain('instagram');
  });
});
