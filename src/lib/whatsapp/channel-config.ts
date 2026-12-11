import type { SupabaseClient } from '@supabase/supabase-js';

export function whatsappConfigForChannel(
  db: SupabaseClient,
  accountId: string,
  channelId: string | null | undefined
) {
  const query = db
    .from('whatsapp_config')
    .select(
      'id, access_token, phone_number_id, channel_id, is_primary, enabled, registered_at, subscribed_apps_at, last_registration_error'
    )
    .eq('account_id', accountId);
  return channelId
    ? query.eq('channel_id', channelId)
    : query.eq('is_primary', true);
}
