BEGIN;

CREATE TABLE public.channels (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('whatsapp', 'messenger', 'instagram', 'website_chat', 'email', 'telegram')),
  external_id text NOT NULL CHECK (length(external_id) BETWEEN 1 AND 255),
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 100),
  is_primary boolean NOT NULL DEFAULT false CHECK (NOT is_primary OR kind = 'whatsapp'),
  connected boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (account_id, id),
  UNIQUE (account_id, kind, external_id)
);
CREATE UNIQUE INDEX channels_primary_whatsapp ON public.channels (account_id) WHERE is_primary;

ALTER TABLE public.channels ENABLE ROW LEVEL SECURITY;
CREATE POLICY channels_select ON public.channels FOR SELECT TO authenticated
  USING (public.is_account_member(account_id));
REVOKE ALL ON public.channels FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.channels TO authenticated;
GRANT ALL ON public.channels TO service_role;

ALTER TABLE public.whatsapp_config
  ADD COLUMN is_primary boolean NOT NULL DEFAULT true,
  ADD COLUMN channel_id uuid,
  ADD COLUMN channel_name text,
  ADD COLUMN enabled boolean NOT NULL DEFAULT true,
  ADD COLUMN has_verify_token boolean GENERATED ALWAYS AS (verify_token IS NOT NULL) STORED;

REVOKE SELECT ON public.whatsapp_config FROM PUBLIC, anon, authenticated;
GRANT SELECT (id, user_id, account_id, channel_id, is_primary, channel_name,
  phone_number_id, waba_id, status, enabled, connected_at, created_at, updated_at,
  registered_at, subscribed_apps_at, last_registration_error, mirror_inbound_media, has_verify_token)
ON public.whatsapp_config TO authenticated;

INSERT INTO public.channels (account_id, kind, external_id, name, connected, is_primary)
SELECT account_id, 'whatsapp', phone_number_id, 'WhatsApp', status = 'connected', true
FROM public.whatsapp_config;

UPDATE public.whatsapp_config w SET channel_id = c.id
FROM public.channels c WHERE c.account_id = w.account_id AND c.is_primary;

ALTER TABLE public.whatsapp_config
  ALTER COLUMN channel_id SET NOT NULL,
  ADD CONSTRAINT whatsapp_config_channel FOREIGN KEY (account_id, channel_id)
    REFERENCES public.channels (account_id, id) ON DELETE CASCADE,
  ADD CONSTRAINT whatsapp_config_channel_unique UNIQUE (channel_id),
  DROP CONSTRAINT whatsapp_config_account_id_key;
CREATE UNIQUE INDEX whatsapp_config_primary ON public.whatsapp_config (account_id) WHERE is_primary;

ALTER TABLE public.contacts ADD COLUMN channel_id uuid;
ALTER TABLE public.contacts ADD CONSTRAINT contacts_channel_account FOREIGN KEY (account_id, channel_id)
  REFERENCES public.channels (account_id, id) ON DELETE NO ACTION;

-- Existing contacts use the default WhatsApp scope. Additional lines use
-- their own scope for phone numbers and portfolio-scoped WhatsApp IDs.
DROP INDEX public.idx_contacts_account_phone_normalized;
CREATE UNIQUE INDEX idx_contacts_account_phone_normalized
  ON public.contacts (account_id, channel_id, phone_normalized) NULLS NOT DISTINCT WHERE phone_normalized <> '';
DROP INDEX public.idx_contacts_account_wa_user_id;
CREATE UNIQUE INDEX idx_contacts_account_wa_user_id
  ON public.contacts (account_id, channel_id, wa_user_id) NULLS NOT DISTINCT WHERE wa_user_id IS NOT NULL;

ALTER TABLE public.conversations ADD COLUMN channel_id uuid;
ALTER TABLE public.conversations ADD CONSTRAINT conversations_channel_account FOREIGN KEY (account_id, channel_id)
  REFERENCES public.channels (account_id, id) ON DELETE NO ACTION;
UPDATE public.conversations c SET channel_id = ch.id
FROM public.channels ch WHERE ch.account_id = c.account_id AND ch.is_primary;
CREATE INDEX conversations_by_channel ON public.conversations (account_id, channel_id, last_message_at DESC);

ALTER TABLE public.pending_message_statuses ADD COLUMN channel_id uuid;
UPDATE public.pending_message_statuses p SET channel_id = c.id
FROM public.channels c WHERE c.is_primary AND c.account_id = p.account_id;
ALTER TABLE public.pending_message_statuses
  DROP CONSTRAINT pending_message_statuses_account_wamid_status_key,
  ADD CONSTRAINT pending_message_statuses_channel_status_key
    UNIQUE NULLS NOT DISTINCT (account_id, channel_id, wamid, status),
  ADD CONSTRAINT pending_message_statuses_channel_account FOREIGN KEY (account_id, channel_id)
    REFERENCES public.channels (account_id, id) ON DELETE CASCADE;

CREATE FUNCTION public.assign_conversation_channel() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  expected_channel uuid;
BEGIN
  IF TG_OP = 'UPDATE' AND OLD.channel_id IS NOT NULL AND NEW.channel_id IS DISTINCT FROM OLD.channel_id THEN
    RAISE EXCEPTION 'The conversation channel cannot change' USING ERRCODE = '23514';
  END IF;

  SELECT c.channel_id INTO expected_channel FROM public.contacts c
    WHERE c.id = NEW.contact_id AND c.account_id = NEW.account_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'The conversation contact must belong to the workspace' USING ERRCODE = '23514';
  END IF;
  IF expected_channel IS NULL THEN
    SELECT ch.id INTO expected_channel FROM public.channels ch
      WHERE ch.account_id = NEW.account_id AND ch.is_primary;
  END IF;
  IF NEW.channel_id IS NOT NULL AND NEW.channel_id IS DISTINCT FROM expected_channel THEN
    RAISE EXCEPTION 'The conversation must use its contact channel' USING ERRCODE = '23514';
  END IF;
  NEW.channel_id := expected_channel;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.assign_conversation_channel() FROM PUBLIC, anon, authenticated;
CREATE TRIGGER assign_conversation_channel BEFORE INSERT OR UPDATE OF channel_id, account_id, contact_id
  ON public.conversations FOR EACH ROW EXECUTE FUNCTION public.assign_conversation_channel();

CREATE FUNCTION public.guard_contact_channel() RETURNS trigger
LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  IF (TG_OP = 'UPDATE' AND NEW.channel_id IS DISTINCT FROM OLD.channel_id)
    OR (TG_OP = 'INSERT' AND NEW.channel_id IS NOT NULL AND current_user IN ('anon', 'authenticated')) THEN
    RAISE EXCEPTION 'The contact channel is managed by the server' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.guard_contact_channel() FROM PUBLIC, anon, authenticated;
CREATE TRIGGER guard_contact_channel BEFORE INSERT OR UPDATE OF channel_id
  ON public.contacts FOR EACH ROW EXECUTE FUNCTION public.guard_contact_channel();

CREATE FUNCTION public.sync_whatsapp_channel() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    UPDATE public.channels SET connected = false WHERE id = OLD.channel_id;
    RETURN OLD;
  END IF;

  IF TG_OP = 'UPDATE' AND ROW(NEW.account_id, NEW.phone_number_id, NEW.is_primary)
      IS DISTINCT FROM ROW(OLD.account_id, OLD.phone_number_id, OLD.is_primary) THEN
    RAISE EXCEPTION 'A WhatsApp channel keeps its original number' USING ERRCODE = '23514';
  END IF;

  INSERT INTO public.channels (account_id, kind, external_id, name, is_primary, connected)
  VALUES (NEW.account_id, 'whatsapp', NEW.phone_number_id,
    COALESCE(NEW.channel_name, 'WhatsApp'), NEW.is_primary, NEW.enabled AND NEW.status = 'connected')
  ON CONFLICT (account_id, kind, external_id) DO UPDATE
    SET name = EXCLUDED.name, connected = EXCLUDED.connected
    WHERE public.channels.is_primary = EXCLUDED.is_primary
  RETURNING id INTO NEW.channel_id;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.sync_whatsapp_channel() FROM PUBLIC, anon, authenticated;
CREATE TRIGGER sync_whatsapp_channel BEFORE INSERT OR UPDATE OF account_id, phone_number_id, is_primary, channel_id,
  channel_name, status, enabled OR DELETE ON public.whatsapp_config
  FOR EACH ROW EXECUTE FUNCTION public.sync_whatsapp_channel();

CREATE FUNCTION public.bind_pending_whatsapp_conversations() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  UPDATE public.conversations SET channel_id = NEW.channel_id
  WHERE account_id = NEW.account_id AND channel_id IS NULL;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.bind_pending_whatsapp_conversations() FROM PUBLIC, anon, authenticated;
CREATE TRIGGER bind_pending_whatsapp_conversations AFTER INSERT ON public.whatsapp_config
  FOR EACH ROW WHEN (NEW.is_primary) EXECUTE FUNCTION public.bind_pending_whatsapp_conversations();

-- These pre-channel maintenance RPCs predate channel-scoped identity.
-- Retire their execution grants before channel-specific data can be created.
REVOKE EXECUTE ON FUNCTION public.merge_duplicate_conversations() FROM service_role;
REVOKE EXECUTE ON FUNCTION public.merge_duplicate_contacts() FROM service_role;

CREATE OR REPLACE FUNCTION public.redeem_invitation(
  p_token_hash TEXT
) RETURNS UUID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_caller_id UUID := auth.uid();
  v_inv account_invitations%ROWTYPE;
  v_old_account_id UUID;
  v_old_account_owner UUID;
  v_has_other_members BOOLEAN;
  v_has_data BOOLEAN;
BEGIN
  IF v_caller_id IS NULL THEN
    RAISE EXCEPTION 'Unauthorized' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO v_inv
  FROM account_invitations
  WHERE token_hash = p_token_hash
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Invitation not found' USING ERRCODE = '22023';
  END IF;
  IF v_inv.accepted_at IS NOT NULL THEN
    RAISE EXCEPTION 'Invitation has already been redeemed'
      USING ERRCODE = '22023';
  END IF;
  IF v_inv.expires_at <= NOW() THEN
    RAISE EXCEPTION 'Invitation has expired' USING ERRCODE = '22023';
  END IF;

  SELECT p.account_id, a.owner_user_id
  INTO v_old_account_id, v_old_account_owner
  FROM profiles p
  JOIN accounts a ON a.id = p.account_id
  WHERE p.user_id = v_caller_id
  FOR UPDATE OF p, a;

  IF v_old_account_id IS NULL THEN
    RAISE EXCEPTION 'Caller has no profile' USING ERRCODE = '42501';
  END IF;

  IF v_old_account_id = v_inv.account_id THEN
    RAISE EXCEPTION 'You are already a member of this account'
      USING ERRCODE = '23505';
  END IF;

  IF v_old_account_owner <> v_caller_id THEN
    RAISE EXCEPTION 'You are already in a shared account; sign up with a different email to join this one'
      USING ERRCODE = '23505';
  END IF;

  SELECT EXISTS (
    SELECT 1 FROM profiles
    WHERE account_id = v_old_account_id
      AND user_id <> v_caller_id
  ) INTO v_has_other_members;

  IF v_has_other_members THEN
    RAISE EXCEPTION 'Your account has other members; remove them or transfer ownership before joining another account'
      USING ERRCODE = '23505';
  END IF;

  SELECT EXISTS (
    SELECT 1 FROM contacts WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM conversations WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM broadcasts WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM automations WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM automation_logs WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM automation_pending_executions WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM flows WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM flow_runs WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM pipelines WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM deals WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM message_templates WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM tags WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM custom_fields WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM contact_notes WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM whatsapp_config WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM channels WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM api_keys WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM webhook_endpoints WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM quick_replies WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM notifications WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM ai_configs WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM ai_knowledge_documents WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM ai_knowledge_chunks WHERE account_id = v_old_account_id
    UNION ALL SELECT 1 FROM ai_usage_log WHERE account_id = v_old_account_id
    LIMIT 1
  ) INTO v_has_data;

  IF v_has_data THEN
    RAISE EXCEPTION 'Your account already contains data; sign up with a different email to join this one'
      USING ERRCODE = '23505';
  END IF;

  UPDATE profiles
  SET account_id = v_inv.account_id,
      account_role = v_inv.role
  WHERE user_id = v_caller_id;

  UPDATE account_invitations
  SET accepted_at = NOW(),
      accepted_by_user_id = v_caller_id
  WHERE id = v_inv.id;

  DELETE FROM accounts WHERE id = v_old_account_id;

  RETURN v_inv.account_id;
END;
$$;

ALTER FUNCTION public.redeem_invitation(TEXT) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.redeem_invitation(TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.redeem_invitation(TEXT) TO authenticated;

NOTIFY pgrst, 'reload schema';
COMMIT;
