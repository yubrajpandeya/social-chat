import { NextResponse } from 'next/server';
import { supabaseAdmin } from '@/lib/flows/admin-client';
import { workMetaHistory } from '@/lib/channels/meta-history';
import {
  expireMetaCache,
  workMetaAttachment,
  workMetaProfile,
} from '@/lib/channels/meta-media-worker';
import { verifyTokenMatches } from '@/lib/whatsapp/webhook-signature';

export async function GET(request: Request) {
  const secret = process.env.AUTOMATION_CRON_SECRET;
  if (!secret)
    return NextResponse.json(
      { error: 'Cron is not configured.' },
      { status: 503 }
    );
  if (!verifyTokenMatches(secret, request.headers.get('x-cron-secret') ?? ''))
    return NextResponse.json({ error: 'Unauthorized.' }, { status: 401 });
  const db = supabaseAdmin();
  const deadline = Date.now() + 16_000;
  async function drain(worker: typeof workMetaHistory, limit: number) {
    let steps = 0;
    while (steps < limit && Date.now() < deadline && (await worker(db)))
      steps++;
    return steps;
  }
  const results = await Promise.allSettled([
    drain(workMetaHistory, 12),
    drain(workMetaProfile, 8),
    drain(workMetaAttachment, 8),
    expireMetaCache(db),
    db.rpc('prune_meta_operational_data'),
  ]);
  if (
    results.some(
      (result) =>
        result.status === 'rejected' ||
        (result.status === 'fulfilled' &&
          typeof result.value === 'object' &&
          result.value?.error)
    )
  ) {
    console.error(
      '[meta/cron] One or more worker steps failed',
      results.map((result) =>
        result.status === 'rejected'
          ? 'rejected'
          : typeof result.value === 'object' && result.value?.error
            ? 'database'
            : 'ok'
      )
    );
    return NextResponse.json(
      { error: 'One or more Meta workers failed. Queued work can be retried.' },
      { status: 503 }
    );
  }
  return NextResponse.json({
    history: results[0].status === 'fulfilled' ? results[0].value : 0,
    profiles: results[1].status === 'fulfilled' ? results[1].value : 0,
    attachments: results[2].status === 'fulfilled' ? results[2].value : 0,
  });
}
