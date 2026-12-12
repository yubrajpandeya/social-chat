import { NextResponse } from 'next/server'
import { getCurrentAccount, toErrorResponse } from '@/lib/auth/account'
import { requireApiKey } from '@/lib/auth/api-context'
import { toApiErrorResponse } from '@/lib/api/v1/respond'
import { getT } from '@/lib/i18n/translate'
import { parseMediaObject } from '@/lib/storage/media-ref'
import { supabaseAdmin } from '@/lib/flows/admin-client'
import {
  accountOwnsMedia,
  adminMediaAccessDeps,
  UI_MEDIA_URL_TTL_SECONDS,
} from '@/lib/storage/media-access'

const t = getT('Api')

const REDIRECT_CACHE_SECONDS = Math.floor(UI_MEDIA_URL_TTL_SECONDS / 3)

function notFound(): NextResponse {
  return NextResponse.json({ error: t('media.notFound') }, { status: 404 })
}

async function callerAccountId(
  request: Request,
): Promise<{ accountId: string } | { response: NextResponse }> {
  if (request.headers.get('authorization')) {
    try {
      const ctx = await requireApiKey(request, 'messages:read')
      return { accountId: ctx.accountId }
    } catch (err) {
      return { response: toApiErrorResponse(err) }
    }
  }
  try {
    const ctx = await getCurrentAccount()
    return { accountId: ctx.accountId }
  } catch (err) {
    return { response: toErrorResponse(err) }
  }
}

export async function GET(
  request: Request,
  { params }: { params: Promise<{ bucket: string; path: string[] }> },
) {
  const { bucket, path } = await params

  const caller = await callerAccountId(request)
  if ('response' in caller) return caller.response

  const ref = parseMediaObject(bucket, path ?? [])
  if (!ref) return notFound()

  if (!(await accountOwnsMedia(ref.owner, caller.accountId, adminMediaAccessDeps))) {
    return notFound()
  }

  if (ref.bucket === 'meta-media') {
    const { data, error } = await supabaseAdmin().from('meta_storage_cleanup')
      .select('path').eq('path', ref.path).gt('due_at', new Date().toISOString()).maybeSingle()
    if (error || !data) return notFound()
  }

  const signed = await adminMediaAccessDeps.signObject(
    ref.bucket,
    ref.path,
    ref.bucket === 'meta-media' ? 120 : UI_MEDIA_URL_TTL_SECONDS,
  )
  if (!signed) return notFound()

  const response = NextResponse.redirect(signed, 302)
  response.headers.set('Cache-Control', ref.bucket === 'meta-media' ? 'private, no-store' : `private, max-age=${REDIRECT_CACHE_SECONDS}`)
  response.headers.set('Referrer-Policy', 'no-referrer')
  return response
}
