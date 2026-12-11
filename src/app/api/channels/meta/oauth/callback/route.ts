import { NextResponse, type NextRequest } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { supabaseAdmin } from '@/lib/flows/admin-client';
import { decrypt, encrypt } from '@/lib/whatsapp/encryption';
import { verifyTokenMatches } from '@/lib/whatsapp/webhook-signature';
import {
  eligibleSocialAssets,
  isSocialKind,
  socialOAuthSettings,
  SOCIAL_OAUTH_COOKIE,
  SOCIAL_OAUTH_PATH,
} from '@/lib/channels/meta-social';

export async function GET(request: NextRequest) {
  try {
    const { accountId, userId } = await requireRole('admin');
    const settings = socialOAuthSettings();
    if (!settings)
      return NextResponse.json(
        { error: 'Meta connection is not configured.' },
        { status: 503 }
      );
    const finish = (params: Record<string, string>) => {
      const url = new URL('/channels', settings.origin);
      url.search = new URLSearchParams(params).toString();
      const response = NextResponse.redirect(url);
      response.cookies.set(SOCIAL_OAUTH_COOKIE, '', {
        secure: true,
        httpOnly: true,
        sameSite: 'lax',
        path: SOCIAL_OAUTH_PATH,
        maxAge: 0,
      });
      response.headers.set('Cache-Control', 'no-store');
      return response;
    };

    const state = request.nextUrl.searchParams.get('state');
    const code = request.nextUrl.searchParams.get('code');
    const cookie = request.cookies.get(SOCIAL_OAUTH_COOKIE)?.value;
    if (!state || state.length !== 43 || !cookie)
      return finish({ meta_error: 'expired' });
    let grant;
    try {
      grant = JSON.parse(decrypt(cookie));
    } catch {
      return finish({ meta_error: 'expired' });
    }
    if (
      typeof grant?.state !== 'string' ||
      !verifyTokenMatches(grant.state, state) ||
      grant.accountId !== accountId ||
      grant.userId !== userId ||
      !isSocialKind(grant.kind) ||
      typeof grant.expires !== 'number' ||
      grant.expires < Date.now()
    ) {
      return finish({ meta_error: 'expired' });
    }
    if (!code || code.length > 4096) return finish({ meta_error: 'denied' });

    let assets;
    try {
      assets = await eligibleSocialAssets(settings, grant.kind, code);
    } catch {
      return finish({ meta_error: 'provider' });
    }
    if (assets.length === 0) return finish({ meta_error: 'no_assets' });
    const db = supabaseAdmin();
    const { error: pruneError } = await db
      .from('meta_channel_grants')
      .delete()
      .lt('expires_at', new Date().toISOString());
    if (pruneError)
      console.error('[meta/oauth] grant cleanup failed:', pruneError.code);
    const { data, error } = await db
      .from('meta_channel_grants')
      .insert({
        account_id: accountId,
        user_id: userId,
        kind: grant.kind,
        encrypted_assets: encrypt(JSON.stringify(assets)),
      })
      .select('id')
      .single();
    if (error || !data) return finish({ meta_error: 'provider' });
    return finish({ meta_session: data.id });
  } catch (error) {
    return toErrorResponse(error);
  }
}
