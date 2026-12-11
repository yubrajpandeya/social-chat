import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { supabaseAdmin } from '@/lib/flows/admin-client';
import { checkRateLimit, rateLimitResponse } from '@/lib/rate-limit';

export async function POST(request: Request) {
  try {
    const { accountId, userId } = await requireRole('admin');
    const limit = checkRateLimit(`channel-config:${userId}`, {
      limit: 8,
      windowMs: 60_000,
    });
    if (!limit.success) return rateLimitResponse(limit);
    const body = await request.json().catch(() => null);
    const name = typeof body?.name === 'string' ? body.name.trim() : '';
    const origin =
      typeof body?.origin === 'string' ? URL.parse(body.origin.trim()) : null;
    if (
      !name ||
      name.length > 100 ||
      !origin ||
      origin.protocol !== 'https:' ||
      origin.href !== `${origin.origin}/` ||
      origin.origin.length > 255
    ) {
      return NextResponse.json(
        {
          error:
            'Enter a name and the website HTTPS origin, such as https://example.com.',
        },
        { status: 400 }
      );
    }
    const { data, error } = await supabaseAdmin()
      .from('channels')
      .upsert(
        {
          account_id: accountId,
          kind: 'website_chat',
          name,
          website_origin: origin.origin,
          external_id: origin.origin,
          connected: true,
        },
        { onConflict: 'account_id,kind,external_id' }
      )
      .select('id')
      .single();
    if (error || !data) return toErrorResponse(error);
    return NextResponse.json({ id: data.id });
  } catch (error) {
    return toErrorResponse(error);
  }
}
