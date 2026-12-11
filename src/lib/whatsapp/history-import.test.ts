import { describe, expect, it } from 'vitest';
import { parseWhatsAppExport } from './history-import';

describe('parseWhatsAppExport', () => {
  it('imports Android date order, Nepali text and multiline messages', () => {
    const result = parseWhatsAppExport(
      [
        '15/11/24, 09:42 - Messages and calls are end-to-end encrypted.',
        '15/11/24, 09:43 - Maya: नमस्ते',
        'अर्को लाइन',
        '15/11/24, 09:46 - Bisup: How can we help?',
        '15/11/24, 09:47 - Maya: <Media omitted>',
      ].join('\r\n'),
      'DMY',
      '+05:45'
    );
    expect(result).toEqual({
      messages: [
        {
          sender: 'Maya',
          text: 'नमस्ते\nअर्को लाइन',
          timestamp: '2024-11-15T03:58:00.000Z',
        },
        {
          sender: 'Bisup',
          text: 'How can we help?',
          timestamp: '2024-11-15T04:01:00.000Z',
        },
      ],
      senders: ['Maya', 'Bisup'],
      skipped: 2,
    });
  });

  it('uses the selected iOS order, timezone and AM/PM', () => {
    const result = parseWhatsAppExport(
      '\u200e[11/15/2024, 12:00:30 PM] B: status: active',
      'MDY',
      '-04:00'
    );
    expect(result.messages[0]).toEqual({
      sender: 'B',
      text: 'status: active',
      timestamp: '2024-11-15T16:00:30.000Z',
    });
  });

  it('rejects impossible dates, invalid offsets, and apparent group chats', () => {
    expect(() =>
      parseWhatsAppExport('30/2/24, 09:00 - A: text', 'DMY', '+00:00')
    ).toThrow(/invalid date/);
    expect(() =>
      parseWhatsAppExport('1/2/24, 09:00 - A: text', 'DMY', '+14:01')
    ).toThrow(/UTC offset/);
    const group = ['A', 'B', 'C']
      .map((sender) => `2024-06-01, 09:00 - ${sender}: text`)
      .join('\n');
    expect(() => parseWhatsAppExport(group, 'YMD', '+05:45')).toThrow(
      /one-to-one/
    );
  });
});
