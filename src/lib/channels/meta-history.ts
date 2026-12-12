import type { MetaDB } from './meta-management';
import { identity, metaChannel, pageToken } from './meta-management';
import {
  bounded,
  getMetaMessage,
  listMetaConversations,
  listMetaMessages,
  object,
  parseHistoricalMessage,
  parseMetaThread,
  readMetaThread,
  type MetaMessage,
  type MetaThread,
} from './meta-messages';
import { MetaGraphError } from './meta-social';

interface HistoryCheckpoint {
  after?: string;
  folderIndex?: number;
  skippedFolders?: string[];
  discoveryFinished?: boolean;
  pending?: MetaThread[];
  messageAfter?: string;
}
interface HistoryJob {
  id: string;
  channel_id: string;
  account_id: string;
  lease_id: string;
  attempts: number;
  mode: 'all' | 'range' | 'conversations' | 'refresh' | 'incremental';
  include_media: boolean;
  checkpoint: HistoryCheckpoint;
  range_start: string | null;
  range_end: string | null;
}

export function retryAt(attempt: number, retryAfter = 0) {
  const delay = Math.min(
    86_400,
    Math.max(retryAfter, Math.min(3600, 30 * Math.pow(2, attempt)))
  );
  return new Date(Date.now() + delay * 1000).toISOString();
}

async function lookupPage<T>(
  rows: unknown[],
  resolve: (row: unknown, signal: AbortSignal) => Promise<T>
): Promise<T[]> {
  const signal = AbortSignal.timeout(16_000);
  const results: T[] = [];
  for (let offset = 0; offset < rows.length; offset += 4) {
    results.push(
      ...(await Promise.all(
        rows.slice(offset, offset + 4).map((row) => resolve(row, signal))
      ))
    );
  }
  return results;
}

function failureMessage(error: unknown) {
  if (error instanceof MetaGraphError) {
    if (error.code === 190)
      return 'The Page token expired or was revoked. Reconnect the channel and retry.';
    if (
      error.code === 10 ||
      (error.code && error.code >= 200 && error.code <= 299)
    )
      return 'Meta denied access. Check messaging permissions, Page tasks, and Advanced Access, then retry.';
    if (error.retryable)
      return 'Meta is temporarily unavailable or has rate-limited this channel.';
    return `Meta rejected history retrieval${error.code ? ` (code ${error.code})` : ''}. Check channel diagnostics.`;
  }
  return 'The worker could not finish this batch. Retry to continue from the saved checkpoint.';
}

async function runStep(db: MetaDB, job: HistoryJob) {
  const channel = await metaChannel(db, job.channel_id, job.account_id);
  const token = channel?.connected ? await pageToken(db, channel.id) : null;
  if (!channel || !token) throw new MetaGraphError(190, 400);
  const asset = identity(channel);
  const checkpoint = job.checkpoint;
  const pending = checkpoint.pending ?? [];
  const save = async (
    next: HistoryCheckpoint,
    options: {
      discovered?: number;
      processed?: number;
      failed?: number;
      done?: boolean;
      thread?: MetaThread;
      messages?: MetaMessage[];
    } = {}
  ) => {
    const { error } = await db.rpc('checkpoint_meta_history', {
      p_job_id: job.id,
      p_lease_id: job.lease_id,
      p_checkpoint: next,
      p_discovered: options.discovered ?? 0,
      p_processed: options.processed ?? 0,
      p_failed: options.failed ?? 0,
      p_done: options.done ?? false,
      p_thread: options.thread ?? null,
      p_messages: options.messages ?? [],
    });
    if (error) throw error;
  };
  const thread = pending[0];
  if (!thread) {
    if (checkpoint.discoveryFinished) return save(checkpoint, { done: true });
    const folders =
      asset.kind === 'messenger'
        ? [undefined, 'other', 'page_done', 'spam']
        : [undefined];
    const folderIndex = checkpoint.folderIndex ?? 0;
    const folder = folders[folderIndex];
    const nextFolder = folderIndex + 1;
    const lastFolder = nextFolder >= folders.length;
    let page: Awaited<ReturnType<typeof listMetaConversations>>;
    try {
      page = await listMetaConversations(
        asset,
        token,
        checkpoint.after,
        undefined,
        folder
      );
    } catch (error) {
      if (!(
        folder &&
        !checkpoint.after &&
        error instanceof MetaGraphError &&
        error.code === 100 &&
        !error.retryable
      ))
        throw error;
      return save(
        {
          folderIndex: nextFolder,
          discoveryFinished: lastFolder,
          skippedFolders: [...(checkpoint.skippedFolders ?? []), folder],
        },
        { done: lastFolder }
      );
    }
    const byId = new Map<string, MetaThread>();
    const discovered = await lookupPage(page.rows, async (raw, signal) => {
      let conversation = parseMetaThread(raw, asset);
      const id = bounded(object(raw).id);
      if (!conversation && id && !object(raw).participants) {
        try {
          conversation = await readMetaThread(id, token, asset, signal);
        } catch (error) {
          if (!(error instanceof MetaGraphError && error.code === 100))
            throw error;
        }
      }
      return conversation;
    });
    for (const thread of discovered) if (thread) byId.set(thread.id, thread);
    const threads = [...byId.values()];
    return save(
      {
        ...checkpoint,
        after: page.next,
        folderIndex: page.next ? folderIndex : nextFolder,
        discoveryFinished: !page.next && lastFolder,
        pending: threads,
      },
      {
        discovered: page.rows.length,
        processed: page.rows.length - threads.length,
        done: !page.next && lastFolder && !threads.length,
      }
    );
  }
  const nextThread = {
    ...checkpoint,
    pending: pending.slice(1),
    messageAfter: undefined,
  };
  const done = checkpoint.discoveryFinished && pending.length === 1;
  const omitThread = () => save(nextThread, { processed: 1, done });
  if (
    job.mode === 'range' &&
    thread.updatedAt &&
    job.range_start &&
    thread.updatedAt < job.range_start
  )
    return omitThread();
  if (job.mode === 'conversations')
    return save(nextThread, {
      processed: 1,
      done,
      thread: { ...thread, updatedAt: undefined },
    });
  if (job.mode === 'refresh' || job.mode === 'incremental') {
    const { data, error } = await db
      .from('conversations')
      .select(
        'meta_history_updated_at,contact:contacts!inner(channel_recipient_id)'
      )
      .eq('account_id', job.account_id)
      .eq('channel_id', channel.id)
      .eq('contact.channel_recipient_id', thread.recipient)
      .maybeSingle();
    if (error) throw error;
    if (
      (!data && job.mode === 'refresh') ||
      (job.mode === 'incremental' &&
        !job.include_media &&
        data?.meta_history_updated_at &&
        thread.updatedAt &&
        Date.parse(thread.updatedAt) <=
          Date.parse(data.meta_history_updated_at))
    )
      return omitThread();
  }

  const page = await listMetaMessages(
    thread.id,
    asset.kind,
    token,
    checkpoint.messageAfter
  );
  let failed = 0;
  const messages: MetaMessage[] = [];
  const resolved = await lookupPage(page.rows, async (raw, signal) => {
    let message = parseHistoricalMessage(raw, thread, asset, job.include_media);
    const row = object(raw);
    const mid = bounded(row.id);
    if (!message && mid && !row.created_time) {
      try {
        message = parseHistoricalMessage(
          await getMetaMessage(mid, token, signal),
          thread,
          asset,
          job.include_media
        );
      } catch (error) {
        // Meta can list Instagram message IDs whose message objects are no longer accessible.
        if (!(
          error instanceof MetaGraphError &&
          error.code === 100 &&
          !error.retryable
        ))
          throw error;
      }
    }
    return message;
  });
  for (const message of resolved) {
    if (!message) {
      failed++;
      continue;
    }
    if (
      (job.range_start && message.sent_at < job.range_start) ||
      (job.range_end && message.sent_at >= job.range_end)
    )
      continue;
    messages.push(message);
  }
  const finalPage = !page.next;
  return save(
    finalPage ? nextThread : { ...checkpoint, messageAfter: page.next },
    {
      failed,
      processed: finalPage ? 1 : 0,
      done: finalPage && done,
      thread:
        job.mode === 'range' && !messages.length
          ? undefined
          : {
              ...thread,
              updatedAt:
                finalPage && job.mode !== 'range'
                  ? thread.updatedAt
                  : undefined,
            },
      messages,
    }
  );
}

export async function workMetaHistory(db: MetaDB) {
  const { data, error } = await db.rpc('claim_meta_history_job');
  if (error) throw error;
  const job: HistoryJob | undefined = data?.[0];
  if (!job) return false;
  try {
    await runStep(db, job);
  } catch (error) {
    const attempts = job.attempts + 1;
    const retry =
      attempts < 6 && (!(error instanceof MetaGraphError) || error.retryable);
    const { error: writeError } = await db
      .from('meta_history_jobs')
      .update({
        status: retry ? 'queued' : 'failed',
        attempts,
        error: failureMessage(error),
        finished_at: retry ? null : new Date().toISOString(),
        due_at: retryAt(
          attempts,
          error instanceof MetaGraphError ? error.retryAfter : undefined
        ),
        lease_id: null,
        lease_until: null,
      })
      .eq('id', job.id)
      .eq('lease_id', job.lease_id);
    if (writeError) throw writeError;
  }
  return true;
}
