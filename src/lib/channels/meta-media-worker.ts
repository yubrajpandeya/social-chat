import { randomUUID } from 'node:crypto';
import { pinnedFetch } from '@/lib/webhooks/pinned-fetch';
import { mediaProxyUrl } from '@/lib/storage/media-ref';
import { decrypt } from '@/lib/whatsapp/encryption';
import {
  identity,
  metaChannel,
  pageToken,
  readCustomerProfile,
  type MetaDB,
} from './meta-management';
import { retryAt } from './meta-history';
import { validMetaMediaUrl, type MetaMediaKind } from './meta-messages';
import { MetaGraphError } from './meta-social';

const bucket = 'meta-media' as const;
const avatarLimit = 2 * 1024 * 1024;
const attachmentLimit = 16 * 1024 * 1024;
const day = 86_400_000;

function days(value: string | undefined, fallback: number, max: number) {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed >= 1
    ? Math.min(parsed, max)
    : fallback;
}

class MediaUnavailable extends Error {}

const formats = {
  'image/jpeg': ['jpg', 'image'],
  'image/png': ['png', 'image'],
  'image/gif': ['gif', 'image'],
  'image/webp': ['webp', 'image'],
  'video/mp4': ['mp4', 'video'],
  'video/3gpp': ['3gp', 'video'],
  'audio/mp4': ['m4a', 'audio'],
  'audio/ogg': ['ogg', 'audio'],
  'audio/mpeg': ['mp3', 'audio'],
  'audio/aac': ['aac', 'audio'],
  'audio/amr': ['amr', 'audio'],
  'application/pdf': ['pdf', 'document'],
} satisfies Record<string, [string, MetaMediaKind]>;

type Mime = keyof typeof formats;

export function verifiedMime(type: string, data: Buffer): Mime | null {
  const text = (start: number, end: number) =>
    data.toString('ascii', start, end);
  const mp4 = text(4, 8) === 'ftyp';
  const signatures: Record<Mime, boolean> = {
    'image/jpeg': data.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff])),
    'image/png': data
      .subarray(0, 8)
      .equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
    'image/gif': ['GIF87a', 'GIF89a'].includes(text(0, 6)),
    'image/webp': text(0, 4) === 'RIFF' && text(8, 12) === 'WEBP',
    'video/mp4': mp4,
    'video/3gpp': mp4 && text(8, 11) === '3gp',
    'audio/mp4': mp4,
    'audio/ogg': text(0, 4) === 'OggS',
    'audio/mpeg':
      text(0, 3) === 'ID3' || (data[0] === 0xff && (data[1] & 0xe6) === 0xe2),
    'audio/aac': data[0] === 0xff && (data[1] & 0xf6) === 0xf0,
    'audio/amr': text(0, 5) === '#!AMR',
    'application/pdf': text(0, 5) === '%PDF-',
  };
  if (type === 'application/octet-stream') {
    const candidates = Object.keys(signatures) as Mime[];
    // An unspecified MP4 stream is treated as video, where the audio track can still play.
    return candidates.find((candidate) => signatures[candidate]) ?? null;
  }
  return Object.hasOwn(signatures, type) && signatures[type as Mime]
    ? (type as Mime)
    : null;
}

export async function downloadMetaMedia(
  source: string,
  profile = false,
  fetcher = pinnedFetch
) {
  let url = source;
  const signal = AbortSignal.timeout(10_000);
  const limit = profile ? avatarLimit : attachmentLimit;
  for (let redirects = 0; redirects < 4; redirects++) {
    if (!validMetaMediaUrl(url))
      throw new MediaUnavailable('Media host is unavailable.');
    const response = await fetcher(url, { redirect: 'manual', signal });
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get('location');
      await response.body?.cancel();
      if (!location)
        throw new MediaUnavailable('Media redirect was incomplete.');
      url = new URL(location, url).href;
      continue;
    }
    if (response.status === 429 || response.status >= 500) {
      await response.body?.cancel();
      throw new MetaGraphError(
        undefined,
        response.status,
        Number(response.headers.get('retry-after')) || undefined
      );
    }
    if (
      !response.ok ||
      !response.body ||
      Number(response.headers.get('content-length')) > limit
    ) {
      await response.body?.cancel();
      throw new MediaUnavailable(
        'Media is unavailable or exceeds the size limit.'
      );
    }
    let declared =
      response.headers
        .get('content-type')
        ?.split(';')[0]
        .trim()
        .toLowerCase() ?? '';
    if (declared === 'image/jpg') declared = 'image/jpeg';
    if (
      !Object.hasOwn(formats, declared) &&
      declared !== 'application/octet-stream'
    ) {
      await response.body.cancel();
      throw new MediaUnavailable('Media type is unavailable.');
    }
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > limit)
          throw new MediaUnavailable('Media exceeds the size limit.');
        chunks.push(value);
      }
    } finally {
      await reader.cancel().catch(() => undefined);
      reader.releaseLock();
    }
    const bytes = Buffer.concat(chunks, size);
    const mime = verifiedMime(declared, bytes);
    if (!mime || (profile && !mime.startsWith('image/')))
      throw new MediaUnavailable('Media signature does not match.');
    const [extension, kind] = formats[mime];
    return { bytes, mime, extension, kind };
  }
  throw new MediaUnavailable('Too many media redirects.');
}

async function cacheMedia(
  db: MetaDB,
  url: string,
  basePath: string,
  profile: boolean,
  expiresAt: string
) {
  const media = await downloadMetaMedia(url, profile);
  const path = `${basePath}.${media.extension}`;
  // Track the object before upload so failed writes or worker restarts also expire it.
  const { error: retentionError } = await db
    .from('meta_storage_cleanup')
    .insert({ path, due_at: expiresAt });
  if (retentionError) throw retentionError;
  const { error } = await db.storage
    .from(bucket)
    .upload(path, media.bytes, {
      contentType: media.mime,
      cacheControl: '300',
    });
  if (error) throw error;
  return { path, kind: media.kind, url: mediaProxyUrl(bucket, path) };
}

async function queueRemoval(db: MetaDB, path: string) {
  const { error } = await db
    .from('meta_storage_cleanup')
    .update({ due_at: new Date().toISOString() })
    .eq('path', path);
  if (error) throw error;
}

export async function workMetaProfile(db: MetaDB) {
  const { data, error } = await db.rpc('claim_meta_profile');
  if (error) throw error;
  const job = data?.[0];
  if (!job) return false;
  const { data: contact, error: contactError } = await db
    .from('contacts')
    .select(
      'id,account_id,channel_recipient_id,meta_avatar_url,meta_avatar_expires_at'
    )
    .eq('id', job.contact_id)
    .maybeSingle();
  if (contactError) throw contactError;
  if (!contact) return true;
  const channel = await metaChannel(db, job.channel_id, contact.account_id);
  const token = channel?.connected ? await pageToken(db, channel.id) : null;
  if (!channel || !token) return true;
  const refreshDays = days(process.env.META_PROFILE_REFRESH_DAYS, 3, 14);
  const expiresAt = new Date(Date.now() + refreshDays * 2 * day).toISOString();
  let dueAt = new Date(Date.now() + refreshDays * day).toISOString();
  let attempts = 0;
  let profile:
    | (Omit<Awaited<ReturnType<typeof readCustomerProfile>>, 'picture'> & {
        avatar?: string;
        avatarExpiresAt?: string;
      })
    | null = null;
  let cached: Awaited<ReturnType<typeof cacheMedia>> | undefined;
  try {
    const { picture, ...fields } = await readCustomerProfile(
      identity(channel),
      token,
      contact.channel_recipient_id
    );
    profile = fields;
    if (picture && process.env.META_CACHE_PROFILE_IMAGES === 'true') {
      cached = await cacheMedia(
        db,
        picture,
        `account-${channel.account_id}/profiles/${contact.id}/${randomUUID()}`,
        true,
        expiresAt
      );
      profile = { ...fields, avatar: cached.url, avatarExpiresAt: expiresAt };
    }
  } catch (error) {
    if (
      !(error instanceof MediaUnavailable) &&
      (!(error instanceof MetaGraphError) || error.retryable) &&
      job.attempts < 5
    ) {
      attempts = job.attempts + 1;
      dueAt = retryAt(
        attempts,
        error instanceof MetaGraphError ? error.retryAfter : undefined
      );
    }
  }
  const { error: finishError, data: saved } = await db.rpc(
    'finish_meta_profile',
    {
      p_contact_id: contact.id,
      p_lease_id: job.lease_id,
      p_profile: profile,
      p_due_at: dueAt,
      p_attempts: attempts,
    }
  );
  if (finishError) throw finishError;
  if (!saved && cached) await queueRemoval(db, cached.path);
  return true;
}

export async function workMetaAttachment(db: MetaDB) {
  const { data, error } = await db.rpc('claim_meta_attachment');
  if (error) throw error;
  const job = data?.[0];
  if (!job) return false;
  // Attachment work continues after disconnect to preserve already received messages.
  const { data: message, error: lookupError } = await db
    .from('messages')
    .select('id,meta_attachments,conversation:conversations!inner(account_id)')
    .eq('id', job.message_id)
    .is('meta_deleted_at', null)
    .maybeSingle();
  if (lookupError) throw lookupError;
  if (!message) return true;
  const conversation = Array.isArray(message.conversation)
    ? message.conversation[0]
    : message.conversation;
  let cached: Awaited<ReturnType<typeof cacheMedia>> | undefined;
  const retention = days(process.env.META_MEDIA_RETENTION_DAYS, 90, 365);
  try {
    if (process.env.META_CACHE_MESSAGE_MEDIA === 'false')
      throw new MediaUnavailable('Caching is disabled.');
    cached = await cacheMedia(
      db,
      decrypt(job.encrypted_url),
      `account-${conversation.account_id}/messages/${message.id}/${job.part}-${randomUUID()}`,
      false,
      new Date(Date.now() + retention * day).toISOString()
    );
  } catch (error) {
    if (!(error instanceof MediaUnavailable) && job.attempts < 4) {
      const { error: updateError } = await db
        .from('meta_attachment_queue')
        .update({
          attempts: job.attempts + 1,
          due_at: retryAt(
            job.attempts + 1,
            error instanceof MetaGraphError ? error.retryAfter : undefined
          ),
          lease_id: null,
          lease_until: null,
        })
        .eq('message_id', job.message_id)
        .eq('part', job.part)
        .eq('lease_id', job.lease_id);
      if (updateError) throw updateError;
      return true;
    }
  }
  const { error: finishError, data: saved } = await db.rpc(
    'finish_meta_attachment',
    {
      p_message_id: job.message_id,
      p_part: job.part,
      p_lease_id: job.lease_id,
      p_url: cached?.url ?? null,
      p_kind:
        cached?.kind ?? message.meta_attachments[job.part]?.kind ?? 'document',
    }
  );
  if (finishError) throw finishError;
  if (!saved && cached) await queueRemoval(db, cached.path);
  return true;
}

export async function expireMetaCache(db: MetaDB) {
  const now = new Date().toISOString();
  const [avatars, stale] = await Promise.all([
    db.rpc('expire_meta_avatars'),
    db
      .from('meta_storage_cleanup')
      .select('path')
      .lte('due_at', now)
      .order('due_at')
      .limit(50),
  ]);
  if (avatars.error || stale.error) throw avatars.error ?? stale.error;
  const paths = stale.data.map((row) => row.path);
  if (!paths.length) return;
  const { error } = await db.storage.from(bucket).remove(paths);
  if (error) throw error;
  for (const path of paths) {
    const { error } = await db.rpc('expire_meta_attachment_reference', {
      p_path: path,
    });
    if (error) throw error;
  }
  const { error: removeError } = await db
    .from('meta_storage_cleanup')
    .delete()
    .in('path', paths);
  if (removeError) throw removeError;
}
