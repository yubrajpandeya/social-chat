import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { supabaseAdmin } from '@/lib/flows/admin-client';
import {
  checkRateLimit,
  rateLimitResponse,
  RATE_LIMITS,
} from '@/lib/rate-limit';
import { whatsappConfigForChannel } from '@/lib/whatsapp/channel-config';
import { decrypt } from '@/lib/whatsapp/encryption';
import { getPhoneNumberHealth } from '@/lib/whatsapp/meta-api';

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function GET(
  _request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { accountId, userId } = await requireRole('admin');
    const { id } = await params;
    if (!uuid.test(id))
      return NextResponse.json({ error: 'Unknown channel.' }, { status: 404 });
    const limit = checkRateLimit(
      `whatsapp-admin:${userId}`,
      RATE_LIMITS.whatsappAdmin
    );
    if (!limit.success) return rateLimitResponse(limit);

    const { data, error } = await whatsappConfigForChannel(
      supabaseAdmin(),
      accountId,
      id
    ).maybeSingle();
    if (error) return toErrorResponse(error);
    if (!data)
      return NextResponse.json(
        { error: 'No active WhatsApp credentials for this channel.' },
        { status: 404 }
      );
    try {
      const health = await getPhoneNumberHealth({
        phoneNumberId: data.phone_number_id,
        accessToken: decrypt(data.access_token),
      });
      return NextResponse.json({
        displayPhone: health.display_phone_number,
        qualityRating: health.quality_rating,
        messagingLimit: health.whatsapp_business_manager_messaging_limit,
        subscribedAt: data.subscribed_apps_at,
        registeredAt: data.registered_at,
        registrationError: data.last_registration_error,
      });
    } catch {
      return NextResponse.json(
        {
          error:
            'Meta could not verify this number. Check its credentials in Meta.',
        },
        { status: 502 }
      );
    }
  } catch (error) {
    return toErrorResponse(error);
  }
}

export async function PATCH(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { accountId, userId } = await requireRole('admin');
    const { id } = await params;
    const payload = await request.json().catch(() => null);
    if (!uuid.test(id) || typeof payload?.enabled !== 'boolean') {
      return NextResponse.json(
        { error: 'A channel ID and enabled state are required.' },
        { status: 400 }
      );
    }
    const limit = checkRateLimit(
      `whatsapp-admin:${userId}`,
      RATE_LIMITS.whatsappAdmin
    );
    if (!limit.success) return rateLimitResponse(limit);

    const { data, error } = await supabaseAdmin()
      .from('whatsapp_config')
      .update({ enabled: payload.enabled })
      .eq('account_id', accountId)
      .eq('channel_id', id)
      .eq('is_primary', false)
      .select('enabled, status')
      .maybeSingle();
    if (error) return toErrorResponse(error);
    if (!data)
      return NextResponse.json(
        { error: 'No additional WhatsApp channel found.' },
        { status: 404 }
      );
    return NextResponse.json(data);
  } catch (error) {
    return toErrorResponse(error);
  }
}
