BEGIN;

CREATE UNIQUE INDEX channels_telegram_bot ON public.channels (external_id) WHERE kind = 'telegram';
ALTER TABLE public.channels ADD COLUMN website_origin text;
CREATE TABLE public.channel_credentials (
  channel_id uuid PRIMARY KEY REFERENCES public.channels(id) ON DELETE CASCADE,
  access_token text NOT NULL,
  webhook_secret text NOT NULL
);
ALTER TABLE public.channel_credentials ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.channel_credentials FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.channel_credentials TO service_role;

ALTER TABLE public.contacts ADD COLUMN channel_recipient_id text;
ALTER TABLE public.contacts ADD CONSTRAINT contacts_channel_recipient_key
  UNIQUE (account_id, channel_id, channel_recipient_id),
  ADD CONSTRAINT contacts_channel_recipient_scope
    CHECK (channel_recipient_id IS NULL OR (channel_id IS NOT NULL AND length(channel_recipient_id) BETWEEN 1 AND 255));

CREATE OR REPLACE FUNCTION public.guard_contact_channel() RETURNS trigger
LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  IF (TG_OP = 'UPDATE' AND ROW(NEW.channel_id, NEW.channel_recipient_id)
      IS DISTINCT FROM ROW(OLD.channel_id, OLD.channel_recipient_id))
    OR (TG_OP = 'INSERT' AND NEW.channel_id IS NOT NULL AND current_user IN ('anon', 'authenticated')) THEN
    RAISE EXCEPTION 'The contact channel is managed by the server' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER guard_contact_channel ON public.contacts;
CREATE TRIGGER guard_contact_channel BEFORE INSERT OR UPDATE OF channel_id, channel_recipient_id
  ON public.contacts FOR EACH ROW EXECUTE FUNCTION public.guard_contact_channel();

CREATE FUNCTION public.receive_channel_text(
  p_channel_id uuid, p_recipient_id text, p_display_name text, p_external_message_id text,
  p_text text, p_received_at timestamptz
) RETURNS boolean
LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
  v_account_id uuid;
  v_owner_id uuid;
  v_contact_id uuid;
  v_conversation_id uuid;
  v_message_id uuid;
BEGIN
  SELECT ch.account_id, a.owner_user_id INTO STRICT v_account_id, v_owner_id
    FROM public.channels ch JOIN public.accounts a ON a.id = ch.account_id
    WHERE ch.id = p_channel_id AND ch.connected AND ch.kind IN ('telegram', 'website_chat')
    FOR SHARE OF ch;

  INSERT INTO public.contacts (account_id, user_id, channel_id, channel_recipient_id, name, phone)
  VALUES (v_account_id, v_owner_id, p_channel_id, p_recipient_id, p_display_name, '')
  ON CONFLICT (account_id, channel_id, channel_recipient_id)
  DO UPDATE SET name = COALESCE(public.contacts.name, EXCLUDED.name)
  RETURNING id INTO v_contact_id;

  INSERT INTO public.conversations (account_id, user_id, contact_id, channel_id)
  VALUES (v_account_id, v_owner_id, v_contact_id, p_channel_id)
  ON CONFLICT (account_id, contact_id) DO NOTHING
  RETURNING id INTO v_conversation_id;

  IF v_conversation_id IS NULL THEN
    SELECT id INTO STRICT v_conversation_id FROM public.conversations
      WHERE account_id = v_account_id AND contact_id = v_contact_id;
  END IF;

  INSERT INTO public.messages (conversation_id, sender_type, content_type, content_text, message_id, status, created_at)
  VALUES (v_conversation_id, 'customer', 'text', p_text, p_external_message_id, 'delivered', p_received_at)
  ON CONFLICT (conversation_id, message_id) DO NOTHING
  RETURNING id INTO v_message_id;
  IF v_message_id IS NULL THEN RETURN false; END IF;

  UPDATE public.conversations SET
    last_message_text = CASE WHEN last_message_at IS NULL OR p_received_at >= last_message_at
      THEN p_text ELSE last_message_text END,
    last_message_at = GREATEST(last_message_at, p_received_at),
    first_inbound_at = LEAST(first_inbound_at, p_received_at),
    last_inbound_at = GREATEST(last_inbound_at, p_received_at),
    unread_count = COALESCE(unread_count, 0) + 1,
    status = CASE WHEN status = 'closed' THEN 'open' ELSE status END,
    closed_at = CASE WHEN status = 'closed' THEN NULL ELSE closed_at END
  WHERE id = v_conversation_id;
  RETURN true;
END;
$$;
REVOKE ALL ON FUNCTION public.receive_channel_text(uuid, text, text, text, text, timestamptz)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.receive_channel_text(uuid, text, text, text, text, timestamptz) TO service_role;

NOTIFY pgrst, 'reload schema';
COMMIT;
