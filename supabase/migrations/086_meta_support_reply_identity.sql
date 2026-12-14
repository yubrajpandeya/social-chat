BEGIN;

CREATE FUNCTION public.ingest_meta_support_reply(
  p_account_id uuid, p_channel_id uuid, p_conversation_id uuid, p_recipient text,
  p_message_id text, p_content text, p_sent_at timestamptz, p_ai_generated boolean
) RETURNS uuid
LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
  saved uuid;
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM public.conversations c JOIN public.contacts contact ON contact.id = c.contact_id
      AND contact.account_id = c.account_id AND contact.channel_id = c.channel_id
    WHERE c.account_id = p_account_id AND c.channel_id = p_channel_id AND c.id = p_conversation_id
      AND contact.channel_recipient_id = p_recipient
  ) THEN RAISE EXCEPTION 'Conversation does not match the Meta recipient' USING ERRCODE = '42501'; END IF;

  SELECT (public.ingest_meta_messages(p_channel_id, p_recipient, jsonb_build_array(jsonb_build_object(
    'id', p_message_id, 'direction', 'agent', 'kind', 'text', 'content', p_content, 'sent_at', p_sent_at
  )), false)->>'messageId')::uuid INTO saved;

  -- Retain provider timestamps, read receipts, replies, reactions and attachments
  -- when the provider echo has already created the canonical row.
  UPDATE public.messages SET sender_type = 'bot', ai_generated = p_ai_generated, is_historical = false
    WHERE id = saved AND conversation_id = p_conversation_id AND message_id = p_message_id
      AND ((sender_type = 'agent' AND sender_id IS NULL) OR sender_type = 'bot');
  IF NOT FOUND THEN RAISE EXCEPTION 'Cannot reconcile Meta support reply' USING ERRCODE = '22023'; END IF;
  RETURN saved;
END $$;

REVOKE ALL ON FUNCTION public.ingest_meta_support_reply(uuid,uuid,uuid,text,text,text,timestamptz,boolean)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.ingest_meta_support_reply(uuid,uuid,uuid,text,text,text,timestamptz,boolean)
  TO service_role;
NOTIFY pgrst, 'reload schema';

COMMIT;
