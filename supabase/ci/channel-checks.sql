BEGIN;

INSERT INTO auth.users (id, email) VALUES
  ('20000000-0000-0000-0000-000000000001', 'channels-a@example.test'),
  ('20000000-0000-0000-0000-000000000002', 'channels-b@example.test');

DO $$
DECLARE
  owner_a uuid := '20000000-0000-0000-0000-000000000001';
  owner_b uuid := '20000000-0000-0000-0000-000000000002';
  tenant_a uuid;
  tenant_b uuid;
  primary_channel uuid;
  additional_channel uuid;
  contact_a uuid;
  contact_b uuid;
  legacy_thread uuid;
  website_channel uuid;
  social_channel uuid;
  widget_thread uuid;
  history_message jsonb := jsonb_build_array(jsonb_build_object(
    'id', 'history:' || repeat('a', 64) || ':1',
    'sender', 'customer', 'text', 'archived text', 'timestamp', now() - interval '1 hour'
  ));
BEGIN
  SELECT id INTO STRICT tenant_a FROM public.accounts WHERE owner_user_id = owner_a;
  SELECT id INTO STRICT tenant_b FROM public.accounts WHERE owner_user_id = owner_b;

  INSERT INTO public.contacts(account_id, user_id, phone)
    VALUES (tenant_a, owner_a, '15555550199') RETURNING id INTO contact_a;
  INSERT INTO public.conversations(account_id, user_id, contact_id)
    VALUES (tenant_a, owner_a, contact_a) RETURNING id INTO legacy_thread;
  INSERT INTO public.whatsapp_config(account_id, user_id, phone_number_id, access_token, status)
    VALUES (tenant_a, owner_a, '991001', 'test-only', 'connected') RETURNING channel_id INTO primary_channel;
  IF (SELECT channel_id FROM public.conversations WHERE id = legacy_thread) IS DISTINCT FROM primary_channel THEN
    RAISE EXCEPTION 'Pending conversation did not bind to primary channel';
  END IF;
  IF public.import_whatsapp_history(tenant_a, legacy_thread, history_message, true) <> 1 THEN
    RAISE EXCEPTION 'The WhatsApp history preview did not find the new message';
  END IF;
  IF public.import_whatsapp_history(tenant_a, legacy_thread, history_message) <> 1 THEN
    RAISE EXCEPTION 'The WhatsApp history import did not store the message';
  END IF;
  IF public.import_whatsapp_history(tenant_a, legacy_thread, history_message) <> 0 THEN
    RAISE EXCEPTION 'The WhatsApp history import is not idempotent';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.messages WHERE conversation_id = legacy_thread AND is_historical AND content_text = 'archived text'
  ) OR EXISTS (
    SELECT 1 FROM public.conversations WHERE id = legacy_thread
      AND (last_inbound_at IS NOT NULL OR first_inbound_at IS NOT NULL OR unread_count <> 0)
  ) THEN
    RAISE EXCEPTION 'History import changed live session or unread state';
  END IF;
  BEGIN
    PERFORM public.import_whatsapp_history(tenant_b, legacy_thread, history_message);
    RAISE EXCEPTION 'The history import reached another workspace';
  EXCEPTION WHEN no_data_found THEN NULL;
  END;

  INSERT INTO public.whatsapp_config(account_id, user_id, phone_number_id, access_token, status, is_primary)
    VALUES (tenant_a, owner_a, '991002', 'test-only', 'connected', false) RETURNING channel_id INTO additional_channel;
  INSERT INTO public.contacts(account_id, user_id, phone, channel_id)
    VALUES (tenant_a, owner_a, '15555550199', additional_channel) RETURNING id INTO contact_b;
  INSERT INTO public.conversations(account_id, user_id, contact_id)
    VALUES (tenant_a, owner_a, contact_b);
  IF NOT EXISTS (SELECT 1 FROM public.conversations WHERE contact_id = contact_b AND channel_id = additional_channel) THEN
    RAISE EXCEPTION 'Additional number contact was routed to the wrong channel';
  END IF;
  BEGIN
    INSERT INTO public.contacts(account_id, user_id, phone, channel_id)
      VALUES (tenant_b, owner_b, '15555550199', additional_channel);
    RAISE EXCEPTION 'A channel ID crossed its tenant boundary';
  EXCEPTION WHEN foreign_key_violation THEN NULL;
  END;
  BEGIN
    UPDATE public.conversations SET channel_id = additional_channel WHERE id = legacy_thread;
    RAISE EXCEPTION 'An existing thread was moved to a different line';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  UPDATE public.whatsapp_config SET enabled = false WHERE channel_id = additional_channel;
  IF (SELECT connected FROM public.channels WHERE id = additional_channel) THEN
    RAISE EXCEPTION 'Pausing WhatsApp did not update its visible state';
  END IF;
  DELETE FROM public.whatsapp_config WHERE channel_id = additional_channel;
  IF NOT EXISTS (SELECT 1 FROM public.conversations WHERE channel_id = additional_channel) THEN
    RAISE EXCEPTION 'Disconnecting a line deleted its history';
  END IF;

  INSERT INTO public.channels(account_id, kind, external_id, name, website_origin, connected)
    VALUES (tenant_a, 'website_chat', 'https://widget.example.test', 'Widget', 'https://widget.example.test', true)
    RETURNING id INTO website_channel;
  IF NOT public.receive_channel_text(website_channel, 'visitor-id', 'Visitor', 'event-a', 'hello', now()) THEN
    RAISE EXCEPTION 'First widget event should persist';
  END IF;

  INSERT INTO public.channels(account_id, kind, external_id, name, meta_page_id, connected)
    VALUES (tenant_a, 'messenger', '730019', 'Meta Page', '730019', true)
    RETURNING id INTO social_channel;
  BEGIN
    INSERT INTO public.channels(account_id, kind, external_id, name, meta_page_id, connected)
      VALUES (tenant_b, 'messenger', '730019', 'Duplicate Page', '730019', true);
    RAISE EXCEPTION 'The same Meta asset was routed to two workspaces';
  EXCEPTION WHEN unique_violation THEN NULL;
  END;
  IF NOT public.receive_channel_text(social_channel, '920001', 'Meta visitor', 'messenger:mid', 'hello', now()) THEN
    RAISE EXCEPTION 'The social text message did not reach its channel';
  END IF;
  IF public.receive_channel_text(website_channel, 'visitor-id', 'Visitor', 'event-a', 'hello', now()) THEN
    RAISE EXCEPTION 'A replay was treated as a new event';
  END IF;
  SELECT id INTO STRICT widget_thread FROM public.conversations WHERE channel_id = website_channel;
  IF (SELECT unread_count FROM public.conversations WHERE id = widget_thread) <> 1
    OR (SELECT count(*) FROM public.messages WHERE conversation_id = widget_thread) <> 1 THEN
    RAISE EXCEPTION 'A replay changed the conversation';
  END IF;
END $$;

SELECT set_config('request.jwt.claim.sub', '20000000-0000-0000-0000-000000000002', true);
SELECT set_config('request.jwt.claims', '{"sub":"20000000-0000-0000-0000-000000000002","role":"authenticated"}', true);
SET LOCAL ROLE authenticated;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.channels WHERE external_id IN ('991001', '991002')) THEN
    RAISE EXCEPTION 'A tenant can read another tenant’s channel';
  END IF;
  IF has_table_privilege('authenticated', 'public.channel_credentials', 'SELECT') OR
    has_table_privilege('authenticated', 'public.meta_channel_grants', 'SELECT') OR
    has_column_privilege('authenticated', 'public.whatsapp_config', 'access_token', 'SELECT') OR
    has_column_privilege('authenticated', 'public.whatsapp_config', 'verify_token', 'SELECT') OR
    has_function_privilege('authenticated', 'public.import_whatsapp_history(uuid,uuid,jsonb,boolean)', 'EXECUTE') OR
    has_function_privilege('authenticated', 'public.receive_channel_text(uuid,text,text,text,text,timestamptz)', 'EXECUTE') THEN
    RAISE EXCEPTION 'Channel credentials or inbound mutation exposed to browser roles';
  END IF;
END $$;
RESET ROLE;

SELECT set_config('request.jwt.claim.sub', '20000000-0000-0000-0000-000000000001', true);
SELECT set_config('request.jwt.claims', '{"sub":"20000000-0000-0000-0000-000000000001","role":"authenticated"}', true);
SET LOCAL ROLE authenticated;
DO $$
DECLARE
  account_a uuid;
  widget_id uuid;
  widget_inbound bigint;
  archived_inbound bigint;
BEGIN
  SELECT account_id INTO STRICT account_a FROM public.profiles
    WHERE user_id = '20000000-0000-0000-0000-000000000001';
  SELECT id INTO STRICT widget_id FROM public.channels WHERE kind = 'website_chat' AND account_id = account_a;
  SELECT inbound_messages INTO STRICT widget_inbound FROM public.channel_activity_report(
    account_a, now() - interval '1 day', now() + interval '1 day', widget_id
  );
  IF widget_inbound <> 1 THEN
    RAISE EXCEPTION 'Report did not include the single deduplicated widget message';
  END IF;
  SELECT inbound_messages INTO archived_inbound FROM public.channel_activity_report(
    account_a, now() - interval '1 day', now() + interval '1 day',
    (SELECT id FROM public.channels WHERE account_id = account_a AND is_primary)
  );
  IF archived_inbound IS DISTINCT FROM 0 THEN
    RAISE EXCEPTION 'History import was counted as live inbound traffic';
  END IF;
END $$;
RESET ROLE;
ROLLBACK;
