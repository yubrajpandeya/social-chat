import { describe, expect, it, vi } from 'vitest';
import {
  matchesTelegramWebhookSecret,
  parseTelegramTextUpdate,
  telegramRequest,
} from './telegram';

const message = {
  message_id: 1,
  text: 'नमस्ते',
  from: { id: 53, first_name: 'Sujan', last_name: 'K.', is_bot: false },
  chat: { id: 53, type: 'private' },
  date: 1_700_000_000,
};

describe('Telegram text channel', () => {
  it('keeps Telegram text, timestamp and a stable provider identifier', () => {
    expect(parseTelegramTextUpdate({ update_id: 2, message })).toEqual({
      recipientId: '53',
      displayName: 'Sujan K.',
      externalMessageId: 'telegram:1',
      text: 'नमस्ते',
      receivedAt: '2023-11-14T22:13:20.000Z',
    });
  });

  it('ignores groups, bot messages and updates that have no supported text', () => {
    expect(
      parseTelegramTextUpdate({
        message: { ...message, chat: { id: 53, type: 'group' } },
      })
    ).toBeNull();
    expect(
      parseTelegramTextUpdate({
        message: { ...message, from: { id: 53, is_bot: true } },
      })
    ).toBeNull();
    expect(
      parseTelegramTextUpdate({
        message: { ...message, text: undefined, photo: [{}] },
      })
    ).toBeNull();
  });

  it('requires the exact per-channel webhook secret', () => {
    expect(matchesTelegramWebhookSecret('abcdef', 'abcdef')).toBe(true);
    expect(matchesTelegramWebhookSecret('abcdef', 'abcdef1')).toBe(false);
    expect(matchesTelegramWebhookSecret('abcdef', 'xbcdef')).toBe(false);
    expect(matchesTelegramWebhookSecret('', '')).toBe(false);
  });

  it('keeps the credential out of network error messages', async () => {
    const token = '123456:example-token-abcdefghijkl';
    const mock = vi
      .spyOn(globalThis, 'fetch')
      .mockRejectedValue(
        new Error(`Failed https://api.telegram.org/bot${token}/getMe`)
      );
    try {
      await expect(telegramRequest(token, 'getMe')).rejects.toThrow(
        /^Telegram rejected the request or could not be reached\.$/
      );
    } finally {
      mock.mockRestore();
    }
  });
});
