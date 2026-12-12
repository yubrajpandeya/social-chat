BEGIN;

ALTER TABLE public.contacts
  ADD COLUMN meta_profile_name text,
  ADD COLUMN meta_first_name text,
  ADD COLUMN meta_last_name text,
  ADD COLUMN meta_username text,
  ADD COLUMN meta_avatar_url text,
  ADD COLUMN meta_avatar_expires_at timestamptz,
  ADD COLUMN meta_name_custom boolean NOT NULL DEFAULT false;

CREATE FUNCTION public.guard_meta_contact_profile() RETURNS trigger
LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  IF current_user IN ('authenticated', 'anon') THEN
    IF TG_OP = 'UPDATE' THEN
      NEW.meta_profile_name := OLD.meta_profile_name;
      NEW.meta_first_name := OLD.meta_first_name;
      NEW.meta_last_name := OLD.meta_last_name;
      NEW.meta_username := OLD.meta_username;
      NEW.meta_avatar_url := OLD.meta_avatar_url;
      NEW.meta_avatar_expires_at := OLD.meta_avatar_expires_at;
      NEW.meta_name_custom := OLD.meta_name_custom OR NEW.name IS DISTINCT FROM OLD.name;
    ELSE
      NEW.meta_profile_name := NULL;
      NEW.meta_first_name := NULL;
      NEW.meta_last_name := NULL;
      NEW.meta_username := NULL;
      NEW.meta_avatar_url := NULL;
      NEW.meta_avatar_expires_at := NULL;
      NEW.meta_name_custom := false;
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.guard_meta_contact_profile() FROM PUBLIC, anon, authenticated;
CREATE TRIGGER guard_meta_contact_profile BEFORE INSERT OR UPDATE ON public.contacts
  FOR EACH ROW EXECUTE FUNCTION public.guard_meta_contact_profile();

ALTER TABLE public.conversations ADD COLUMN meta_conversation_id text,
  ADD COLUMN meta_history_updated_at timestamptz,
  ADD COLUMN meta_first_message_at timestamptz,
  ADD COLUMN priority text NOT NULL DEFAULT 'normal' CHECK (priority IN ('normal', 'high', 'urgent'));
CREATE UNIQUE INDEX conversations_meta_provider_identity
  ON public.conversations (channel_id, meta_conversation_id) WHERE meta_conversation_id IS NOT NULL;

ALTER TABLE public.messages
  ADD COLUMN meta_reply_id text,
  ADD COLUMN meta_attachments jsonb NOT NULL DEFAULT '[]',
  ADD COLUMN meta_reactions jsonb NOT NULL DEFAULT '{}',
  ADD COLUMN meta_changed_at timestamptz,
  ADD COLUMN meta_deleted_at timestamptz;
CREATE INDEX messages_meta_reply ON public.messages (conversation_id, meta_reply_id)
  WHERE meta_reply_id IS NOT NULL AND reply_to_message_id IS NULL;

CREATE FUNCTION public.guard_meta_message_fields() RETURNS trigger
LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  IF current_user IN ('authenticated', 'anon') THEN
    IF TG_OP = 'INSERT' THEN
      IF EXISTS (SELECT 1 FROM public.conversations c JOIN public.channels ch ON ch.id = c.channel_id
        WHERE c.id = NEW.conversation_id AND ch.kind IN ('messenger', 'instagram')) OR
        NEW.message_id ~ '^(messenger|instagram):' OR NEW.meta_reply_id IS NOT NULL OR
        NEW.meta_attachments <> '[]' OR NEW.meta_reactions <> '{}' OR
        NEW.meta_changed_at IS NOT NULL OR NEW.meta_deleted_at IS NOT NULL
      THEN RAISE EXCEPTION 'Meta message data is managed by the server' USING ERRCODE = '42501'; END IF;
    ELSIF ROW(NEW.meta_reply_id, NEW.meta_attachments, NEW.meta_reactions, NEW.meta_changed_at, NEW.meta_deleted_at)
      IS DISTINCT FROM ROW(OLD.meta_reply_id, OLD.meta_attachments, OLD.meta_reactions, OLD.meta_changed_at, OLD.meta_deleted_at)
    THEN RAISE EXCEPTION 'Meta message data is managed by the server' USING ERRCODE = '42501'; END IF;
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.guard_meta_message_fields() FROM PUBLIC, anon, authenticated;
CREATE TRIGGER guard_meta_message_fields BEFORE INSERT OR UPDATE ON public.messages
  FOR EACH ROW EXECUTE FUNCTION public.guard_meta_message_fields();

CREATE FUNCTION public.guard_meta_conversation_fields() RETURNS trigger
LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  IF current_user IN ('authenticated', 'anon') THEN
    IF TG_OP = 'INSERT' THEN
      NEW.meta_conversation_id := NULL;
      NEW.meta_history_updated_at := NULL;
      NEW.meta_first_message_at := NULL;
    ELSE
      NEW.meta_conversation_id := OLD.meta_conversation_id;
      NEW.meta_history_updated_at := OLD.meta_history_updated_at;
      NEW.meta_first_message_at := OLD.meta_first_message_at;
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.guard_meta_conversation_fields() FROM PUBLIC, anon, authenticated;
CREATE TRIGGER guard_meta_conversation_fields BEFORE INSERT OR UPDATE ON public.conversations
  FOR EACH ROW EXECUTE FUNCTION public.guard_meta_conversation_fields();

CREATE TABLE public.meta_profile_queue (
  contact_id uuid PRIMARY KEY REFERENCES public.contacts(id) ON DELETE CASCADE,
  channel_id uuid NOT NULL REFERENCES public.channels(id) ON DELETE CASCADE,
  due_at timestamptz NOT NULL DEFAULT now(),
  attempts integer NOT NULL DEFAULT 0,
  lease_id uuid,
  lease_until timestamptz
);
CREATE INDEX meta_profile_due ON public.meta_profile_queue (due_at, contact_id);

CREATE TABLE public.meta_attachment_queue (
  message_id uuid NOT NULL REFERENCES public.messages(id) ON DELETE CASCADE,
  part integer NOT NULL,
  encrypted_url text NOT NULL,
  due_at timestamptz NOT NULL DEFAULT now(),
  attempts integer NOT NULL DEFAULT 0,
  lease_id uuid,
  lease_until timestamptz,
  history_job_id uuid,
  PRIMARY KEY (message_id, part)
);
CREATE INDEX meta_attachment_due ON public.meta_attachment_queue (due_at);

CREATE TABLE public.meta_message_events (
  channel_id uuid NOT NULL REFERENCES public.channels(id) ON DELETE CASCADE,
  recipient_id text NOT NULL,
  event_key text NOT NULL,
  event_type text NOT NULL CHECK (event_type IN ('delivered', 'read', 'edit', 'delete', 'reaction')),
  target_id text,
  event_at timestamptz NOT NULL,
  value text,
  actor text,
  received_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (channel_id, recipient_id, event_key)
);
CREATE INDEX meta_message_events_target ON public.meta_message_events (channel_id, recipient_id, target_id, event_at);
CREATE INDEX meta_message_events_retention ON public.meta_message_events (received_at);

CREATE TABLE public.meta_storage_cleanup (
  path text PRIMARY KEY,
  due_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE public.meta_erased_identities (
  channel_id uuid NOT NULL REFERENCES public.channels(id) ON DELETE CASCADE,
  identity_hash bytea NOT NULL,
  PRIMARY KEY (channel_id, identity_hash)
);

ALTER TABLE public.meta_profile_queue ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.meta_attachment_queue ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.meta_message_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.meta_storage_cleanup ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.meta_erased_identities ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.meta_profile_queue, public.meta_attachment_queue, public.meta_message_events,
  public.meta_storage_cleanup, public.meta_erased_identities FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.meta_profile_queue, public.meta_attachment_queue, public.meta_message_events,
  public.meta_storage_cleanup, public.meta_erased_identities TO service_role;

CREATE FUNCTION public.apply_meta_message_events(
  p_channel_id uuid, p_recipient text, p_conversation_id uuid, p_mid text DEFAULT NULL
) RETURNS void
LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
  ev public.meta_message_events;
BEGIN
  FOR ev IN SELECT e.* FROM public.meta_message_events e
    WHERE e.channel_id = p_channel_id AND e.recipient_id = p_recipient
      AND (p_mid IS NULL OR e.target_id = p_mid OR e.target_id IS NULL)
    ORDER BY e.event_at, e.event_key
  LOOP
    IF ev.event_type IN ('delivered', 'read') THEN
      UPDATE public.messages m SET status = ev.event_type
      WHERE m.conversation_id = p_conversation_id AND m.sender_type = 'agent'
        AND m.message_id IS NOT NULL AND (p_mid IS NULL OR m.message_id = p_mid)
        AND (m.message_id = ev.target_id OR (ev.target_id IS NULL AND m.created_at <= ev.event_at))
        AND (m.status IN ('sent', 'sending', 'failed') OR (m.status = 'delivered' AND ev.event_type = 'read'));
    ELSIF ev.event_type = 'edit' THEN
      UPDATE public.messages SET content_text = ev.value, meta_changed_at = ev.event_at
      WHERE conversation_id = p_conversation_id AND message_id = ev.target_id
        AND meta_deleted_at IS NULL AND (meta_changed_at IS NULL OR meta_changed_at < ev.event_at);
      IF FOUND THEN
        UPDATE public.conversations c SET last_message_text = ev.value FROM public.messages m
        WHERE c.id = p_conversation_id AND m.conversation_id = c.id
          AND m.message_id = ev.target_id AND m.created_at = c.last_message_at;
      END IF;
    ELSIF ev.event_type = 'delete' THEN
      DELETE FROM public.meta_attachment_queue q USING public.messages m
        WHERE q.message_id = m.id AND m.conversation_id = p_conversation_id AND m.message_id = ev.target_id;
      UPDATE public.messages SET content_text = NULL, media_url = NULL, meta_attachments = '[]',
        meta_reactions = '{}', meta_deleted_at = ev.event_at
      WHERE conversation_id = p_conversation_id AND message_id = ev.target_id AND meta_deleted_at IS NULL;
      IF FOUND THEN
        UPDATE public.conversations c SET last_message_text = 'Message deleted in Meta' FROM public.messages m
        WHERE c.id = p_conversation_id AND m.conversation_id = c.id
          AND m.message_id = ev.target_id AND m.created_at = c.last_message_at;
      END IF;
    ELSIF ev.event_type = 'reaction' THEN
      UPDATE public.messages SET meta_reactions = jsonb_set(meta_reactions, ARRAY[ev.actor],
        jsonb_build_object('emoji', ev.value, 'at', ev.event_at))
      WHERE conversation_id = p_conversation_id AND message_id = ev.target_id AND meta_deleted_at IS NULL
        AND (meta_reactions #>> ARRAY[ev.actor, 'at'] IS NULL OR
          (meta_reactions #>> ARRAY[ev.actor, 'at'])::timestamptz <= ev.event_at);
    END IF;
  END LOOP;
END;
$$;

CREATE FUNCTION public.record_meta_message_event(
  p_channel_id uuid, p_recipient text, p_key text, p_type text, p_target text,
  p_at timestamptz, p_value text, p_actor text
) RETURNS void
LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
  conv uuid;
BEGIN
  PERFORM 1 FROM public.channels WHERE id = p_channel_id AND connected AND meta_paused_at IS NULL
    AND kind IN ('messenger', 'instagram') FOR SHARE;
  IF NOT FOUND THEN RETURN; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(p_channel_id::text || ':' || p_recipient, 0));
  IF EXISTS (SELECT 1 FROM public.meta_erased_identities WHERE channel_id = p_channel_id
    AND identity_hash = sha256(convert_to(p_channel_id::text || ':' || p_recipient, 'UTF8'))) THEN RETURN; END IF;
  INSERT INTO public.meta_message_events
    (channel_id, recipient_id, event_key, event_type, target_id, event_at, value, actor)
  VALUES (p_channel_id, p_recipient, p_key, p_type, p_target, p_at, p_value, p_actor)
  ON CONFLICT DO NOTHING;
  IF NOT FOUND THEN RETURN; END IF;
  SELECT c.id INTO conv FROM public.conversations c JOIN public.contacts ct ON ct.id = c.contact_id
  WHERE c.channel_id = p_channel_id AND ct.channel_recipient_id = p_recipient;
  IF conv IS NOT NULL THEN
    PERFORM public.apply_meta_message_events(p_channel_id, p_recipient, conv, p_target);
  END IF;
END;
$$;

CREATE FUNCTION public.ingest_meta_messages(
  p_channel_id uuid, p_recipient text, p_messages jsonb, p_historical boolean,
  p_provider_conversation text DEFAULT NULL, p_provider_updated_at timestamptz DEFAULT NULL,
  p_name text DEFAULT NULL, p_username text DEFAULT NULL, p_agent_id uuid DEFAULT NULL,
  p_history_job_id uuid DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
  ch public.channels;
  owner_id uuid;
  v_contact_id uuid;
  conv uuid;
  item record;
  new_message uuid;
  last_id uuid;
  preview text;
  added integer := 0;
  duplicates integer := 0;
  contacts_added integer := 0;
  convs_added integer := 0;
BEGIN
  SELECT * INTO ch FROM public.channels WHERE id = p_channel_id AND kind IN ('messenger', 'instagram')
    AND (p_agent_id IS NOT NULL OR (connected AND (p_historical OR meta_paused_at IS NULL))) FOR SHARE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  IF p_recipient !~ '^[0-9]{1,30}$' OR p_recipient IN (ch.external_id, ch.meta_page_id)
    OR jsonb_typeof(p_messages) IS DISTINCT FROM 'array' OR jsonb_array_length(p_messages) > 100
  THEN RAISE EXCEPTION 'Invalid Meta message batch' USING ERRCODE = '22023'; END IF;
  IF p_agent_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.profiles WHERE account_id = ch.account_id AND user_id = p_agent_id AND account_role IN ('owner', 'admin', 'agent')
  ) THEN RAISE EXCEPTION 'Workspace access required' USING ERRCODE = '42501'; END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(p_channel_id::text || ':' || p_recipient, 0));
  IF EXISTS (SELECT 1 FROM public.meta_erased_identities WHERE channel_id = p_channel_id
    AND identity_hash = sha256(convert_to(p_channel_id::text || ':' || p_recipient, 'UTF8')))
  THEN RETURN jsonb_build_object('erased', true); END IF;
  SELECT owner_user_id INTO STRICT owner_id FROM public.accounts WHERE id = ch.account_id;
  INSERT INTO public.contacts (account_id, user_id, channel_id, channel_recipient_id, name, phone, meta_profile_name, meta_username)
    VALUES (ch.account_id, owner_id, ch.id, p_recipient, COALESCE(p_name, p_username), '', p_name, p_username)
    ON CONFLICT (account_id, channel_id, channel_recipient_id) DO NOTHING RETURNING id INTO v_contact_id;
  IF v_contact_id IS NULL THEN
    SELECT ct.id INTO STRICT v_contact_id FROM public.contacts ct
    WHERE ct.account_id = ch.account_id AND ct.channel_id = ch.id AND ct.channel_recipient_id = p_recipient;
  ELSE contacts_added := 1;
  END IF;
  INSERT INTO public.meta_profile_queue (contact_id, channel_id) VALUES (v_contact_id, ch.id) ON CONFLICT DO NOTHING;

  INSERT INTO public.conversations (account_id, user_id, contact_id, channel_id)
    VALUES (ch.account_id, owner_id, v_contact_id, ch.id)
    ON CONFLICT (account_id, contact_id) DO NOTHING RETURNING id INTO conv;
  IF conv IS NULL THEN
    SELECT c.id INTO STRICT conv FROM public.conversations c
      WHERE c.account_id = ch.account_id AND c.contact_id = v_contact_id AND c.channel_id = ch.id;
  ELSE convs_added := 1;
  END IF;
  IF p_provider_conversation IS NOT NULL THEN
    UPDATE public.conversations SET meta_conversation_id = p_provider_conversation,
      meta_history_updated_at = GREATEST(meta_history_updated_at, p_provider_updated_at)
    WHERE id = conv;
  END IF;

  FOR item IN SELECT * FROM jsonb_to_recordset(p_messages)
    AS m(id text, direction text, sent_at timestamptz, content text, kind text, reply_id text, attachments jsonb, media_url text)
    ORDER BY sent_at, id
  LOOP
    preview := COALESCE(NULLIF(item.content, ''), '[' || item.kind || ']');
    INSERT INTO public.messages (conversation_id, sender_type, sender_id, content_type, content_text,
      message_id, status, created_at, is_historical, meta_reply_id, reply_to_message_id, meta_attachments, media_url)
    VALUES (conv, item.direction, p_agent_id, item.kind, item.content, item.id,
      CASE WHEN item.direction = 'customer' THEN 'delivered' ELSE 'sent' END, item.sent_at, p_historical,
      item.reply_id, (SELECT id FROM public.messages WHERE conversation_id = conv AND message_id = item.reply_id),
      COALESCE((SELECT jsonb_agg(part - 'secret' ORDER BY ord)
        FROM jsonb_array_elements(item.attachments) WITH ORDINALITY AS a(part, ord)), '[]'), item.media_url)
    ON CONFLICT (conversation_id, message_id) DO NOTHING RETURNING id INTO new_message;
    IF new_message IS NULL THEN
      duplicates := duplicates + 1;
      SELECT id INTO STRICT new_message FROM public.messages WHERE conversation_id = conv AND message_id = item.id;
      IF p_agent_id IS NOT NULL THEN
        UPDATE public.messages SET sender_id = p_agent_id, is_historical = false,
          meta_reply_id = COALESCE(meta_reply_id, item.reply_id),
          reply_to_message_id = COALESCE(reply_to_message_id,
            (SELECT id FROM public.messages WHERE conversation_id = conv AND message_id = item.reply_id)),
          media_url = CASE WHEN meta_deleted_at IS NULL THEN COALESCE(item.media_url, media_url) ELSE NULL END
        WHERE id = new_message AND sender_type = 'agent';
      ELSIF NOT p_historical AND item.direction = 'agent' THEN
        UPDATE public.conversations c SET last_message_at = item.sent_at FROM public.messages m
        WHERE m.id = new_message AND m.sender_type = 'agent' AND m.sender_id IS NOT NULL
          AND m.created_at = c.last_message_at AND c.id = conv AND m.created_at IS DISTINCT FROM item.sent_at;
        UPDATE public.messages SET created_at = item.sent_at
        WHERE id = new_message AND sender_type = 'agent' AND sender_id IS NOT NULL AND created_at IS DISTINCT FROM item.sent_at;
      END IF;
    ELSE
      added := added + 1;
      UPDATE public.conversations SET meta_first_message_at = LEAST(meta_first_message_at, item.sent_at) WHERE id = conv;
      UPDATE public.messages SET reply_to_message_id = new_message
        WHERE conversation_id = conv AND meta_reply_id = item.id AND reply_to_message_id IS NULL AND id <> new_message;
      UPDATE public.conversations SET last_message_text = preview, last_message_at = item.sent_at
        WHERE id = conv AND (last_message_at IS NULL OR last_message_at <= item.sent_at);
      IF NOT p_historical AND item.direction = 'customer' THEN
        UPDATE public.conversations SET unread_count = COALESCE(unread_count, 0) + 1,
          first_inbound_at = LEAST(first_inbound_at, item.sent_at),
          status = CASE WHEN status = 'closed' THEN 'open' ELSE status END,
          closed_at = CASE WHEN status = 'closed' THEN NULL ELSE closed_at END
        WHERE id = conv;
      END IF;
    END IF;
    IF item.attachments IS NOT NULL THEN
      UPDATE public.messages SET meta_attachments = COALESCE((SELECT jsonb_agg(part - 'secret' ORDER BY ord)
        FROM jsonb_array_elements(item.attachments) WITH ORDINALITY AS a(part, ord)), '[]')
        WHERE id = new_message AND meta_attachments = '[]' AND meta_deleted_at IS NULL;
      INSERT INTO public.meta_attachment_queue (message_id, part, encrypted_url, history_job_id)
      SELECT new_message, (ord - 1)::integer, part->>'secret', CASE WHEN m.is_historical THEN p_history_job_id END
      FROM jsonb_array_elements(item.attachments) WITH ORDINALITY AS a(part, ord)
      JOIN public.messages m ON m.id = new_message AND m.meta_deleted_at IS NULL
      WHERE part ? 'secret' AND NOT COALESCE((m.meta_attachments -> ((ord - 1)::integer)) ? 'url', false)
      ON CONFLICT (message_id, part) DO UPDATE SET history_job_id = NULL
      WHERE public.meta_attachment_queue.history_job_id IS NOT NULL AND NOT p_historical;
    END IF;
    PERFORM public.apply_meta_message_events(ch.id, p_recipient, conv, item.id);
    last_id := new_message;
  END LOOP;
  RETURN jsonb_build_object('messages', added, 'duplicates', duplicates, 'contacts', contacts_added,
    'conversations', convs_added, 'messageId', last_id);
END;
$$;

REVOKE ALL ON FUNCTION public.apply_meta_message_events(uuid,text,uuid,text),
  public.record_meta_message_event(uuid,text,text,text,text,timestamptz,text,text),
  public.ingest_meta_messages(uuid,text,jsonb,boolean,text,timestamptz,text,text,uuid,uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.record_meta_message_event(uuid,text,text,text,text,timestamptz,text,text),
  public.ingest_meta_messages(uuid,text,jsonb,boolean,text,timestamptz,text,text,uuid,uuid) TO service_role;

NOTIFY pgrst, 'reload schema';
COMMIT;
