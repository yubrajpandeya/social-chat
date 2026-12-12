import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { supabaseAdmin } from '@/lib/flows/admin-client';
import { checkRateLimit, rateLimitResponse } from '@/lib/rate-limit';
import { auditMeta, metaChannel } from '@/lib/channels/meta-management';

export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { accountId, userId, supabase } = await requireRole('admin');
    const limit = checkRateLimit(`meta-export:${userId}`, {
      limit: 6,
      windowMs: 60_000,
    });
    if (!limit.success) return rateLimitResponse(limit);
    const db = supabaseAdmin();
    const channel = await metaChannel(db, (await params).id, accountId);
    if (!channel)
      return NextResponse.json(
        { error: 'Channel not found.' },
        { status: 404 }
      );
    await auditMeta(db, channel, userId, 'export');
    const queries = [
      { type: 'contact', table: 'contacts', fields: '*', filter: 'channel_id' },
      {
        type: 'conversation',
        table: 'conversations',
        fields: '*',
        filter: 'channel_id',
      },
      {
        type: 'message',
        table: 'messages',
        fields: '*,conversations!inner(channel_id)',
        filter: 'conversations.channel_id',
      },
    ];
    const encode = new TextEncoder();
    async function* rows() {
      yield { type: 'channel', record: channel };
      for (const { type, table, fields, filter } of queries) {
        let last: string | undefined;
        do {
          const query = supabase
            .from(table)
            .select(fields)
            .eq(filter, channel!.id)
            .order('id')
            .limit(200)
            .abortSignal(request.signal);
          const { data, error } = await (last ? query.gt('id', last) : query);
          if (error) throw error;
          const page = data as unknown as { id: string }[];
          for (const record of page) yield { type, record };
          last = page.length === 200 ? page.at(-1)?.id : undefined;
        } while (last);
      }
      yield { type: 'complete' };
    }
    const iterator = rows();
    const stream = new ReadableStream({
      async pull(controller) {
        try {
          const { done, value } = await iterator.next();
          if (done) controller.close();
          else controller.enqueue(encode.encode(JSON.stringify(value) + '\n'));
        } catch (error) {
          controller.error(error);
        }
      },
      async cancel() {
        await iterator.return(undefined);
      },
    });
    return new Response(stream, {
      headers: {
        'Content-Type': 'application/x-ndjson',
        'Content-Disposition': `attachment; filename="bisup-meta-${channel.id}.ndjson"`,
        'Cache-Control': 'private, no-store',
        'X-Content-Type-Options': 'nosniff',
      },
    });
  } catch (error) {
    return toErrorResponse(error);
  }
}
