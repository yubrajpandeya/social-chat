export interface ChannelActivity {
  channel_id: string | null;
  channel_name: string;
  new_conversations: number;
  resolved_conversations: number;
  inbound_messages: number;
  outbound_messages: number;
  failed_outbound: number;
  average_first_reply_seconds: number | null;
  average_resolution_seconds: number | null;
}

export function utcDateRange(from: string, through: string) {
  if (![from, through].every((value) => /^\d{4}-\d{2}-\d{2}$/.test(value)))
    return null;
  const start = Date.parse(`${from}T00:00:00.000Z`);
  const lastDay = Date.parse(`${through}T00:00:00.000Z`);
  const day = 86_400_000;
  if (
    !Number.isFinite(start) ||
    !Number.isFinite(lastDay) ||
    lastDay < start ||
    lastDay - start >= 366 * day
  )
    return null;
  const first = new Date(start).toISOString();
  if (
    !first.startsWith(from) ||
    !new Date(lastDay).toISOString().startsWith(through)
  )
    return null;
  return { start: first, end: new Date(lastDay + day).toISOString() };
}
