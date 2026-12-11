import { timingSafeEqual } from 'node:crypto';

const TOKEN = /^([1-9]\d{0,15}):[a-zA-Z0-9_-]{20,100}$/;

export function isTelegramToken(value: unknown): value is string {
  return typeof value === 'string' && TOKEN.test(value);
}

export async function telegramRequest<T>(
  token: string,
  method: 'getMe' | 'setWebhook' | 'sendMessage',
  payload: Record<string, unknown> = {}
): Promise<T> {
  if (!isTelegramToken(token)) throw new Error('Invalid Telegram bot token.');
  try {
    const response = await fetch(
      `https://api.telegram.org/bot${token}/${method}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        redirect: 'error',
        signal: AbortSignal.timeout(10_000),
      }
    );
    const data = await response.json();
    if (!response.ok || data?.ok !== true || data.result == null)
      throw new Error();
    return data.result as T;
  } catch {
    // Fetch errors can include the request URL, which contains the token.
    throw new Error('Telegram rejected the request or could not be reached.');
  }
}

export function matchesTelegramWebhookSecret(
  presented: string,
  expected: string
): boolean {
  const a = Buffer.from(presented);
  const b = Buffer.from(expected);
  return a.length === b.length && a.length > 0 && timingSafeEqual(a, b);
}

export function parseTelegramTextUpdate(update: unknown) {
  if (typeof update !== 'object' || update === null || !('message' in update))
    return null;
  const raw = update.message;
  if (typeof raw !== 'object' || raw === null) return null;
  const {
    chat,
    from,
    date,
    text,
    message_id: id,
  } = raw as {
    chat?: { type?: string; id?: number };
    from?: {
      id?: number;
      is_bot?: boolean;
      first_name?: string;
      last_name?: string;
    };
    date?: number;
    text?: string;
    message_id?: number;
  };
  if (
    chat?.type !== 'private' ||
    !from ||
    from.is_bot ||
    from.id !== chat.id ||
    !Number.isSafeInteger(chat.id) ||
    !chat.id ||
    chat.id < 1 ||
    !Number.isSafeInteger(id) ||
    !id ||
    id < 1 ||
    !Number.isSafeInteger(date) ||
    !date ||
    date < 1 ||
    date > 8_640_000_000_000 ||
    typeof text !== 'string' ||
    !text.trim() ||
    text.length > 8192
  )
    return null;

  const name = [from.first_name, from.last_name]
    .filter((part) => typeof part === 'string')
    .join(' ')
    .trim();
  return {
    recipientId: String(chat.id),
    displayName: name.slice(0, 200) || 'Telegram contact',
    externalMessageId: `telegram:${id}`,
    text,
    receivedAt: new Date(date * 1000).toISOString(),
  };
}
