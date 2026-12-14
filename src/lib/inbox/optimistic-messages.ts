import type { Message } from "@/types";

export const TEMP_MESSAGE_PREFIX = "temp-";
let tempCounter = 0;

export function newTempMessageId(now: number = Date.now()): string {
  tempCounter += 1;
  return `${TEMP_MESSAGE_PREFIX}${now}-${tempCounter}`;
}

export function isTempMessage(message: Pick<Message, "id">): boolean {
  return message.id.startsWith(TEMP_MESSAGE_PREFIX);
}

function createdAtMs(message: Pick<Message, "created_at">): number {
  return new Date(message.created_at).getTime();
}

export function applyRealtimeInsert(prev: Message[], row: Message): Message[] {
  const existing = prev.find((m) => m.id === row.id);
  if (existing) return existing.pending_send_receipt ? prev.map(message => message.id === row.id ? row : message) : prev;
  return [...prev, row];
}

export function confirmedSendUpdate(response: unknown): Partial<Message> {
  const messageId = (response as { message_id?: unknown } | null)?.message_id;
  return typeof messageId === "string" && messageId
    ? { status: "sent", id: messageId }
    : { status: "sent" };
}

export function applyMessageUpdate(
  prev: Message[],
  id: string,
  updates: Partial<Message>,
): Message[] {
  const nextId = updates.id;
  if (nextId && nextId !== id && prev.some((m) => m.id === nextId)) {
    return prev.filter((m) => m.id !== id);
  }
  return prev.map((m) => m.id === id ? { ...m, ...updates,
    ...(nextId && nextId !== id && isTempMessage(m) ? { pending_send_receipt: true } : {}) } : m);
}

export function mergeFetchedPage(
  prev: Message[],
  fetched: Message[],
  conversationId: string,
): Message[] {
  const local = prev.filter((m) => m.conversation_id === conversationId);
  const temps = local.filter(isTempMessage);
  const localReal = local.filter((m) => !isTempMessage(m));
  if (fetched.length === 0) {
    return [...localReal, ...temps];
  }

  const fetchedIds = new Set(fetched.map((m) => m.id));
  const oldestFetched = createdAtMs(fetched[0]);
  const newestFetched = createdAtMs(fetched[fetched.length - 1]);
  const overlapsLocal = localReal.some((m) => fetchedIds.has(m.id));

  const olderKept = overlapsLocal
    ? localReal.filter((m) => !fetchedIds.has(m.id) && createdAtMs(m) < oldestFetched)
    : [];
  const newerKept = localReal.filter(
    (m) => !fetchedIds.has(m.id) && createdAtMs(m) > newestFetched,
  );

  return [...olderKept, ...fetched, ...newerKept, ...temps];
}

export function prependOlderMessages(prev: Message[], older: Message[]): Message[] {
  const known = new Set(prev.map((m) => m.id));
  const fresh = older.filter((m) => !known.has(m.id));
  return fresh.length === 0 ? prev : [...fresh, ...prev];
}
