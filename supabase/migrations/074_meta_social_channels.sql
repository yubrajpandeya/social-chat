BEGIN;

ALTER TABLE public.channels
  ADD COLUMN meta_page_id text,
  ADD CONSTRAINT channels_meta_page_scope CHECK (
    kind NOT IN ('messenger', 'instagram') OR
    (meta_page_id IS NOT NULL AND meta_page_id ~ '^[0-9]{1,30}$' AND external_id ~ '^[0-9]{1,30}$')
  );
CREATE UNIQUE INDEX channels_meta_social_identity ON public.channels(kind, external_id)
  WHERE kind IN ('messenger', 'instagram');
ALTER TABLE public.channel_credentials ALTER COLUMN webhook_secret DROP NOT NULL;

CREATE TABLE public.meta_channel_grants (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('messenger', 'instagram')),
  encrypted_assets text NOT NULL,
  expires_at timestamptz NOT NULL DEFAULT (now() + interval '10 minutes')
);
CREATE INDEX meta_channel_grants_expires_at ON public.meta_channel_grants(expires_at);
ALTER TABLE public.meta_channel_grants ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.meta_channel_grants FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.meta_channel_grants TO service_role;

CREATE OR REPLACE FUNCTION public.receive_channel_text(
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
    WHERE ch.id = p_channel_id AND ch.connected AND ch.kind IN ('telegram', 'website_chat', 'messenger', 'instagram')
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
NOTIFY pgrst, 'reload schema';
COMMIT;
