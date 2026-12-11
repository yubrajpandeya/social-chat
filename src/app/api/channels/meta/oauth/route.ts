import { randomBytes } from 'node:crypto';
import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { checkRateLimit, rateLimitResponse } from '@/lib/rate-limit';
import { encrypt } from '@/lib/whatsapp/encryption';
import {
  isSocialKind,
  socialLoginUrl,
  socialOAuthChannelsLocation,
  socialOAuthSettings,
  SOCIAL_OAUTH_COOKIE,
  SOCIAL_OAUTH_PATH,
} from '@/lib/channels/meta-social';

export async function GET(request: Request) {
  try {
    const { accountId, userId } = await requireRole('admin');
    const quota = checkRateLimit(`meta-oauth:${userId}`, {
      limit: 8,
      windowMs: 60_000,
    });
    if (!quota.success) return rateLimitResponse(quota);
    const settings = socialOAuthSettings();
    if (!settings)
      return new NextResponse(null, {
        status: 307,
        headers: {
          Location: socialOAuthChannelsLocation({ meta_error: 'setup' }),
          'Cache-Control': 'no-store',
        },
      });
    const query = new URL(request.url).searchParams;
    const kind = query.get('kind');
    if (!isSocialKind(kind))
      return NextResponse.json(
        { error: 'Choose Messenger or Instagram.' },
        { status: 400 }
      );

    const state = randomBytes(32).toString('base64url');
    const response = NextResponse.redirect(
      socialLoginUrl(settings, kind, state, query.get('rerequest') === '1')
    );
    response.cookies.set(
      SOCIAL_OAUTH_COOKIE,
      encrypt(
        JSON.stringify({
          state,
          kind,
          accountId,
          userId,
          expires: Date.now() + 10 * 60_000,
        })
      ),
      {
        secure: true,
        httpOnly: true,
        sameSite: 'lax',
        path: SOCIAL_OAUTH_PATH,
        maxAge: 600,
      }
    );
    response.headers.set('Cache-Control', 'no-store');
    return response;
  } catch (error) {
    return toErrorResponse(error);
  }
}
