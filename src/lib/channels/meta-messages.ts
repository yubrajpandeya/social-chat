import { createHash } from 'node:crypto';
import { encrypt } from '@/lib/whatsapp/encryption';
import {
  graph,
  MetaGraphError,
  numericId,
  type SocialKind,
} from './meta-social';

export interface MetaChannelIdentity {
  kind: SocialKind;
  pageId: string;
  externalId: string;
}

export type MetaMediaKind = 'image' | 'video' | 'audio' | 'document';
export interface MetaAttachment {
  kind: MetaMediaKind;
  label?: string;
  secret?: string;
  link?: string;
  unavailable?: boolean;
}
export interface MetaMessage {
  id: string;
  direction: 'customer' | 'agent';
  sent_at: string;
  content: string | null;
  kind: MetaMediaKind | 'text';
  reply_id?: string;
  attachments?: MetaAttachment[];
  media_url?: string;
}

export function object(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object'
    ? (value as Record<string, unknown>)
    : {};
}

export function array(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

export function bounded(value: unknown, max = 200) {
  return typeof value === 'string' && value.trim() && value.length <= max
    ? value
    : undefined;
}

export function graphTimestamp(value: unknown) {
  const time = typeof value === 'string' ? Date.parse(value) : value;
  return typeof time === 'number' &&
    Number.isSafeInteger(time) &&
    time > 0 &&
    time <= Date.now() + 300_000
    ? new Date(time).toISOString()
    : undefined;
}

export function providerKey(kind: SocialKind, value: unknown) {
  const id = bounded(value, 200);
  return id ? `${kind}:${id}` : undefined;
}

export function rawMessageId(kind: SocialKind, key: string | null) {
  return key?.startsWith(`${kind}:`)
    ? bounded(key.slice(kind.length + 1))
    : undefined;
}

function attachment(
  type: unknown,
  url: unknown,
  includeMedia: boolean,
  name?: unknown
): MetaAttachment {
  const label =
    bounded(name, 160) ??
    (type === 'story_mention'
      ? 'Story mention'
      : type === 'story_reply'
        ? 'Story reply'
        : ['share', 'ig_post', 'ig_reel'].includes(String(type))
          ? 'Shared post'
          : type === 'sticker'
            ? 'Sticker'
            : undefined);
  const kind: MetaMediaKind = ['image', 'sticker', 'gif'].includes(String(type))
    ? 'image'
    : ['video', 'ig_reel', 'reel'].includes(String(type))
      ? 'video'
      : ['audio', 'voice'].includes(String(type))
        ? 'audio'
        : 'document';
  const source = bounded(url, 4096);
  const publicUrl =
    source && validMetaMediaUrl(source) ? URL.parse(source) : null;
  const shared =
    label &&
    publicUrl &&
    [
      'www.instagram.com',
      'instagram.com',
      'www.facebook.com',
      'facebook.com',
    ].includes(publicUrl.hostname) &&
    /^\/(p|reel|reels|stories|watch|share)\/[\w./-]*$/.test(publicUrl.pathname);
  const link = shared ? publicUrl.origin + publicUrl.pathname : undefined;
  const secret =
    includeMedia && source && publicUrl && !link ? encrypt(source) : undefined;
  return { kind, label, secret, link, unavailable: !secret && !link };
}

export function validMetaMediaUrl(value: string) {
  const url = URL.parse(value);
  if (
    !url ||
    url.protocol !== 'https:' ||
    url.port ||
    url.username ||
    url.password ||
    url.hash ||
    [...url.searchParams.keys()].some((key) =>
      /access_token|appsecret_proof/i.test(key)
    )
  )
    return false;
  return (
    /^fbcdn-profile-[a-z0-9-]+\.akamaihd\.net$/.test(url.hostname) ||
    [
      'fbcdn.net',
      'cdninstagram.com',
      'fbsbx.com',
      'facebook.com',
      'instagram.com',
    ].some(
      (domain) => url.hostname === domain || url.hostname.endsWith(`.${domain}`)
    )
  );
}

interface RecordEvent {
  type: 'delivered' | 'read' | 'edit' | 'delete' | 'reaction';
  key: string;
  target?: string;
  at: string;
  value?: string;
  actor?: 'customer' | 'business';
}

type Routed = { kind: SocialKind; externalId: string; recipient: string };
export type SocialWebhookEvent = Routed &
  ({ message: MetaMessage } | { record: RecordEvent });

const messengerEmoji: Record<string, string> = {
  love: '❤️',
  like: '👍',
  dislike: '👎',
  haha: '😆',
  laugh: '😂',
  wow: '😮',
  sad: '😢',
  angry: '😠',
};

export function parseSocialWebhook(payload: unknown): SocialWebhookEvent[] {
  const envelope = object(payload);
  const kind =
    envelope.object === 'page'
      ? 'messenger'
      : envelope.object === 'instagram'
        ? 'instagram'
        : null;
  if (!kind) return [];
  const result: SocialWebhookEvent[] = [];
  const fields: Record<string, string> = {
    messages: 'message',
    message_echoes: 'message',
    message_reactions: 'reaction',
    messaging_seen: 'read',
    message_edit: 'message_edit',
    message_edits: 'message_edit',
    message_deliveries: 'delivery',
    message_reads: 'read',
  };
  for (const raw of array(envelope.entry)) {
    const entry = object(raw);
    const externalId = entry.id;
    if (!numericId(externalId)) continue;
    const events = [
      ...array(entry.messaging),
      ...array(entry.changes).flatMap((raw) => {
        const change = object(raw);
        const field = String(change.field);
        return Object.hasOwn(fields, field) &&
          object(change.value)[fields[field]]
          ? [change.value]
          : [];
      }),
    ];
    for (const rawEvent of events) {
      const event = object(rawEvent);
      const sender = object(event.sender).id;
      const receiver = object(event.recipient).id;
      const incoming: boolean = receiver === externalId;
      const recipient: unknown = incoming ? sender : receiver;
      const at = graphTimestamp(event.timestamp);
      if (
        !at ||
        !numericId(recipient) ||
        recipient === externalId ||
        (!incoming && sender !== externalId)
      )
        continue;
      const routing: Routed = { kind, externalId, recipient };
      function record(
        type: RecordEvent['type'],
        target: string | undefined,
        time: string,
        value?: string,
        actor?: RecordEvent['actor']
      ) {
        const key = createHash('sha256')
          .update(JSON.stringify([type, target, time, actor, value]))
          .digest('hex');
        result.push({
          ...routing,
          record: { key, type, target, at: time, actor, value },
        });
      }
      const message = object(event.message);
      const id = providerKey(kind, message.mid);
      if (id && message.is_deleted === true) {
        record('delete', id, at);
      } else if (
        id &&
        !message.is_self &&
        !message.is_replay &&
        (incoming ? !message.is_echo : true)
      ) {
        const reply = object(message.reply_to);
        const story = object(reply.story);
        const attachments = array(message.attachments)
          .slice(0, 10)
          .map((raw) => {
            const part = object(raw);
            const data = object(part.payload);
            return attachment(
              data.sticker_id ? 'sticker' : part.type,
              data.url,
              true,
              data.title
            );
          });
        if (story.url || story.id)
          attachments.push(attachment('story_reply', story.url, true));
        const content =
          bounded(message.text, 16_384) ??
          (message.is_unsupported ? 'Unsupported Meta message' : null);
        if (content || attachments.length) {
          result.push({
            ...routing,
            message: {
              id,
              direction: incoming ? 'customer' : 'agent',
              sent_at: at,
              content,
              kind: attachments[0]?.kind ?? 'text',
              reply_id: providerKey(kind, reply.mid),
              attachments,
            },
          });
        }
      }
      if (incoming) {
        const delivered = object(event.delivery);
        const exact = array(delivered.mids)
          .slice(0, 100)
          .map((mid) => providerKey(kind, mid))
          .filter(Boolean);
        const deliveryAt = graphTimestamp(delivered.watermark);
        for (const mid of exact) record('delivered', mid, deliveryAt ?? at);
        if (!exact.length && deliveryAt)
          record('delivered', undefined, deliveryAt);
        const read = object(event.read);
        const readMid = providerKey(kind, read.mid);
        const readAt = graphTimestamp(read.watermark);
        if (readMid || readAt) record('read', readMid, readAt ?? at);
      }
      const edit = object(event.message_edit ?? event.message_edits);
      const editMid = providerKey(kind, edit.mid);
      if (editMid && edit.is_deleted === true) record('delete', editMid, at);
      const edited = bounded(edit.text, 16_384);
      if (editMid && edited) record('edit', editMid, at, edited);
      const reaction = object(event.reaction);
      const reactionMid = providerKey(kind, reaction.mid);
      const emoji =
        bounded(reaction.emoji, 24) ??
        messengerEmoji[String(reaction.reaction)];
      if (
        reactionMid &&
        (reaction.action === 'unreact' ||
          (reaction.action === 'react' && emoji))
      ) {
        record(
          'reaction',
          reactionMid,
          at,
          reaction.action === 'unreact' ? undefined : emoji,
          incoming ? 'customer' : 'business'
        );
      }
    }
  }
  return result;
}

interface GraphPage {
  data?: unknown[];
  paging?: { next?: string; cursors?: { after?: string } };
}

async function socialPage(
  path: string,
  token: string,
  query: Record<string, string>,
  after?: string
) {
  const page = await graph<GraphPage>(path, {
    token,
    query: { limit: '20', ...query, ...(after ? { after } : {}) },
  });
  // Use only the opaque cursor. Meta's next URL can contain the Page token.
  const next = page.paging?.next
    ? bounded(page.paging.cursors?.after, 4096)
    : undefined;
  if (page.paging?.next && (!next || next === after))
    throw new Error('Meta returned an invalid or repeated pagination cursor.');
  return { rows: array(page.data), next };
}

export function listMetaConversations(
  identity: MetaChannelIdentity,
  token: string,
  after?: string,
  limit?: number,
  folder?: string
) {
  return socialPage(
    `${identity.pageId}/conversations`,
    token,
    {
      platform: identity.kind,
      fields: 'id,updated_time,participants',
      ...(limit ? { limit: String(limit) } : {}),
      ...(folder ? { folder } : {}),
    },
    after
  );
}

export async function listMetaMessages(
  threadId: string,
  kind: SocialKind,
  token: string,
  after?: string
) {
  const common = 'id,created_time,from,to,message,attachments,is_unsupported';
  const fields =
    kind === 'instagram'
      ? `${common},reply_to,story,shares{name,link}`
      : common;
  const path = `${encodeURIComponent(threadId)}/messages`;
  try {
    return await socialPage(path, token, { fields }, after);
  } catch (error) {
    if (
      !(error instanceof MetaGraphError) ||
      error.retryable ||
      error.code !== 100
    )
      throw error;
    // Some Graph versions accept only a subset of optional fields on this edge.
    return socialPage(
      path,
      token,
      { fields: 'id,created_time,from,to,message,attachments' },
      after
    );
  }
}

export function getMetaMessage(
  id: string,
  token: string,
  signal?: AbortSignal
) {
  return graph<Record<string, unknown>>(encodeURIComponent(id), {
    token,
    signal,
    query: {
      fields: 'id,created_time,from,to,message,attachments,is_unsupported',
    },
  });
}

export interface MetaThread {
  id: string;
  recipient: string;
  updatedAt?: string;
  name?: string;
  username?: string;
}

export function parseMetaThread(
  raw: unknown,
  identity: MetaChannelIdentity
): MetaThread | null {
  const row = object(raw);
  const id = bounded(row.id);
  const participants = array(object(row.participants).data).map(object);
  const customers = participants.filter(
    (p) =>
      numericId(p.id) &&
      p.id !== identity.externalId &&
      p.id !== identity.pageId
  );
  if (
    !id ||
    customers.length !== 1 ||
    !participants.some(
      (p) => p.id === identity.externalId || p.id === identity.pageId
    )
  )
    return null;
  const { id: recipient, name, username } = customers[0];
  if (!numericId(recipient)) return null;
  return {
    id,
    recipient,
    updatedAt: graphTimestamp(row.updated_time),
    name: bounded(name),
    username: bounded(username),
  };
}

export async function readMetaThread(
  id: string,
  token: string,
  identity: MetaChannelIdentity,
  signal?: AbortSignal
) {
  return parseMetaThread(
    await graph(encodeURIComponent(id), {
      token,
      signal,
      query: { fields: 'id,updated_time,participants' },
    }),
    identity
  );
}

export function parseHistoricalMessage(
  raw: unknown,
  thread: MetaThread,
  identity: MetaChannelIdentity,
  includeMedia: boolean
): MetaMessage | null {
  const row = object(raw);
  const id = providerKey(identity.kind, row.id);
  const sentAt = graphTimestamp(row.created_time);
  const from = object(row.from).id;
  const to = array(object(row.to).data).map(
    (recipient) => object(recipient).id
  );
  const inbound = from === thread.recipient;
  if (
    !id ||
    !sentAt ||
    (!inbound && from !== identity.externalId && from !== identity.pageId) ||
    (to.length &&
      !(inbound
        ? to.includes(identity.externalId) || to.includes(identity.pageId)
        : to.includes(thread.recipient)))
  )
    return null;
  const attachments = array(object(row.attachments).data)
    .slice(0, 10)
    .map((rawPart) => {
      const part = object(rawPart);
      const image = object(part.image_data);
      const video = object(part.video_data);
      const audio = object(part.audio_data);
      const videoUrl = video.url ?? bounded(part.video_data, 4096);
      const url =
        image.animated_gif_url ??
        image.url ??
        videoUrl ??
        audio.url ??
        part.file_url;
      return attachment(
        image.render_as_sticker
          ? 'sticker'
          : image.url
            ? 'image'
            : videoUrl
              ? 'video'
              : audio.url
                ? 'audio'
                : 'file',
        url,
        includeMedia,
        part.name
      );
    });
  for (const share of array(object(row.shares).data).slice(0, 4).map(object)) {
    attachments.push(attachment('share', share.link, includeMedia, share.name));
  }
  const story = object(row.story);
  for (const [key, type] of [
    ['reply', 'story_reply'],
    ['mention', 'story_mention'],
  ]) {
    const item = object(story[key]);
    if (item.link || item.id)
      attachments.push(attachment(type, item.link, includeMedia));
  }
  if (story.link)
    attachments.push(attachment('story_reply', story.link, includeMedia));
  const content =
    bounded(row.message, 16_384) ??
    (row.is_unsupported ? 'Unsupported Meta message' : null);
  if (!content && !attachments.length) return null;
  return {
    id,
    direction: inbound ? 'customer' : 'agent',
    sent_at: sentAt,
    content,
    kind: attachments[0]?.kind ?? 'text',
    reply_id: providerKey(identity.kind, object(row.reply_to).mid),
    attachments,
  };
}
