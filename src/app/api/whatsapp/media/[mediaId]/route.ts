import { supabaseAdmin } from '@/lib/flows/admin-client'
import { NextResponse } from 'next/server'
import { getSessionUser, resolveProfileAccountId } from '@/lib/auth/session-user'
import { getMediaUrl, downloadMedia } from '@/lib/whatsapp/meta-api'
import { decrypt } from '@/lib/whatsapp/encryption'
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit'
import { getT } from '@/lib/i18n/translate'
import { mediaProxyHeaders } from '@/lib/media/proxy-response-headers'
import { whatsappConfigForChannel } from '@/lib/whatsapp/channel-config'

const t = getT('Api')

export async function GET(
  request: Request,
  { params }: { params: Promise<{ mediaId: string }> }
) {
  try {
    const { mediaId } = await params

    if (!mediaId || !/^\d{1,80}$/.test(mediaId)) {
      return NextResponse.json(
        { error: t('media.idRequired') },
        { status: 400 }
      )
    }

    const session = await getSessionUser()
    if (!session.ok) return session.response
    const { supabase, user } = session

    const limit = checkRateLimit(`whatsapp-media:${user.id}`, RATE_LIMITS.whatsappMedia)
    if (!limit.success) return rateLimitResponse(limit)

    // whatsapp_config is per account, not per user.
    const accountId = await resolveProfileAccountId(supabase, user.id)
    if (!accountId) {
      return NextResponse.json(
        { error: t('common.profileNotLinked') },
        { status: 403 },
      )
    }

    const channelId = new URL(request.url).searchParams.get('channel_id')
    if (channelId && !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(channelId)) {
      return NextResponse.json({ error: t('media.idRequired') }, { status: 400 })
    }
    const mediaPath = `/api/whatsapp/media/${mediaId}${channelId ? `?channel_id=${channelId}` : ''}`
    const lookup = supabase.from('messages').select('id, conversation:conversations!inner(account_id, channel_id)')
      .eq('sender_type', 'customer').eq('media_url', mediaPath).eq('conversation.account_id', accountId)
    const { data: media, error: lookupError } = await (channelId
      ? lookup.eq('conversation.channel_id', channelId) : lookup).limit(1).maybeSingle()
    if (lookupError || !media) {
      return NextResponse.json({ error: t('media.fetchFailed') }, { status: 404 })
    }
    const { data: config, error: configError } = await whatsappConfigForChannel(
      supabaseAdmin(), accountId, channelId,
    ).single()

    if (configError || !config) {
      return NextResponse.json(
        { error: t('common.whatsappNotConfigured') },
        { status: 400 }
      )
    }

    const accessToken = decrypt(config.access_token)

    // Get the download URL from Meta
    const mediaInfo = await getMediaUrl({ mediaId, accessToken })

    // Download the binary data
    const { buffer, contentType } = await downloadMedia({
      downloadUrl: mediaInfo.url,
      accessToken,
    })

    return new Response(new Uint8Array(buffer), {
      status: 200,
      headers: mediaProxyHeaders(mediaId, contentType || mediaInfo.mimeType),
    })
  } catch (error) {
    console.error('Error in WhatsApp media GET:', error)
    return NextResponse.json(
      { error: t('media.fetchFailed') },
      { status: 500 }
    )
  }
}
