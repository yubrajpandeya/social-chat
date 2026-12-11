export const MAX_HISTORY_BYTES = 2 * 1024 * 1024;
export const MAX_HISTORY_MESSAGES = 5_000;

export type DateOrder = 'DMY' | 'MDY' | 'YMD';

export interface ExportedMessage {
  sender: string;
  text: string;
  timestamp: string;
}

// Android prefixes messages with a dash. iOS puts the timestamp in brackets.
// Some locale exports include non-breaking spaces or bidirectional markers.
const header =
  /^\[?(\d{1,4}[./-]\d{1,2}[./-]\d{1,4}),?\s+(\d{1,2}:\d{2}(?::\d{2})?)\s*([ap]\.?m\.?)?(?:\]\s*|\s+-\s+)(.*)$/i;
const leadingMarkers = /^[\ufeff\u200e\u200f\u202a-\u202e\u2066-\u2069]+/;
const omittedMedia =
  /^(?:<media omitted>|(?:image|video|audio|document|sticker|gif|contact card) omitted)$/i;

function offsetInMinutes(value: string): number {
  const match = /^([+-])(\d{2}):(\d{2})$/.exec(value);
  if (!match) throw new Error('Enter a UTC offset such as +05:45 or -04:00.');
  const hours = Number(match[2]);
  const minutes = Number(match[3]);
  if (hours > 14 || minutes >= 60 || (hours === 14 && minutes !== 0)) {
    throw new Error('The UTC offset must fall between -14:00 and +14:00.');
  }
  return (match[1] === '-' ? -1 : 1) * (hours * 60 + minutes);
}

function parseTimestamp(
  date: string,
  time: string,
  period: string | undefined,
  order: DateOrder,
  offset: number
) {
  const [first, second, third] = date.split(/[./-]/).map(Number);
  let year = order === 'YMD' ? first : third;
  const month = order === 'MDY' ? first : second;
  const day = order === 'YMD' ? third : order === 'MDY' ? second : first;
  const [rawHour, minute, seconds = 0] = time.split(':').map(Number);
  let hour = rawHour;
  if (year < 100) year += 2000;
  if (period) {
    if (hour < 1 || hour > 12) return null;
    hour = (hour % 12) + (period.toLowerCase().startsWith('p') ? 12 : 0);
  }
  if (
    year < 2009 ||
    year > 2100 ||
    month < 1 ||
    month > 12 ||
    day < 1 ||
    hour > 23 ||
    minute > 59 ||
    seconds > 59
  )
    return null;
  const local = new Date(Date.UTC(year, month - 1, day, hour, minute, seconds));
  if (local.getUTCDate() !== day) return null;
  const utc = new Date(local.getTime() - offset * 60_000);
  return utc.getTime() > Date.now() + 5 * 60_000 ? null : utc.toISOString();
}

export function parseWhatsAppExport(
  source: string,
  order: DateOrder,
  offset: string
) {
  if (source.includes('\0'))
    throw new Error('The archive must be a UTF-8 text export.');
  const offsetMinutes = offsetInMinutes(offset);
  const messages: ExportedMessage[] = [];
  let skipped = 0;
  let current: { sender: string; timestamp: string; lines: string[] } | null =
    null;
  const flush = () => {
    if (!current) return;
    const { sender, timestamp, lines } = current;
    const text = lines.join('\n').trim();
    const unmarked = text.replace(leadingMarkers, '');
    const attachment =
      omittedMedia.test(unmarked) || /^\s*<attached: .+>\s*$/i.test(unmarked);
    if (!text || attachment) skipped++;
    else messages.push({ sender, timestamp, text });
    if (messages.length > MAX_HISTORY_MESSAGES)
      throw new Error(
        'Split this export into files of up to 5,000 text messages.'
      );
    current = null;
  };

  for (const [index, raw] of source.split(/\r?\n/).entries()) {
    const line = raw.replace(leadingMarkers, '');
    const match = header.exec(line);
    if (!match) {
      if (current) current.lines.push(line);
      continue;
    }
    flush();
    const timestamp = parseTimestamp(
      match[1],
      match[2],
      match[3],
      order,
      offsetMinutes
    );
    if (!timestamp)
      throw new Error(
        `Line ${index + 1} has an invalid date for the selected format or offset.`
      );
    const split = match[4].indexOf(': ');
    if (split <= 0) {
      skipped++;
      continue;
    }
    current = {
      sender: match[4].slice(0, split).trim(),
      timestamp,
      lines: [match[4].slice(split + 2)],
    };
  }
  flush();
  if (!messages.length)
    throw new Error('No WhatsApp text messages were found in the export.');
  const senders = [...new Set(messages.map((message) => message.sender))];
  if (senders.length > 2)
    throw new Error(
      'This import accepts exports from a one-to-one WhatsApp chat.'
    );
  return { messages, senders, skipped };
}
