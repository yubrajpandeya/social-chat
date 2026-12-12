BEGIN;

INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES ('meta-media', 'meta-media', false, 16777216, ARRAY[
  'image/jpeg', 'image/png', 'image/webp', 'image/gif', 'video/mp4', 'video/3gpp',
  'audio/ogg', 'audio/mpeg', 'audio/mp4', 'audio/aac', 'audio/amr', 'application/pdf'
]) ON CONFLICT (id) DO NOTHING;
UPDATE storage.buckets SET allowed_mime_types = array_append(allowed_mime_types, 'image/gif')
WHERE id = 'chat-media' AND NOT ('image/gif' = ANY(allowed_mime_types));

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_publication WHERE pubname = 'supabase_realtime') THEN
    IF NOT EXISTS (SELECT 1 FROM pg_publication_tables WHERE pubname = 'supabase_realtime'
      AND schemaname = 'public' AND tablename = 'contacts') THEN
      ALTER PUBLICATION supabase_realtime ADD TABLE public.contacts;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_publication_tables WHERE pubname = 'supabase_realtime'
      AND schemaname = 'public' AND tablename = 'channels') THEN
      ALTER PUBLICATION supabase_realtime ADD TABLE public.channels;
    END IF;
  END IF;
END $$;

CREATE INDEX contacts_meta_avatar_expires ON public.contacts(meta_avatar_expires_at)
  WHERE meta_avatar_expires_at IS NOT NULL;
CREATE INDEX meta_storage_cleanup_due ON public.meta_storage_cleanup(due_at);
CREATE INDEX conversations_inbox_activity ON public.conversations (account_id, last_message_at DESC NULLS LAST, id DESC);

CREATE FUNCTION public.queue_deleted_meta_media() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  current_urls text[] := '{}';
  url text;
BEGIN
  IF TG_TABLE_NAME = 'contacts' THEN
    IF TG_OP = 'UPDATE' AND NEW.meta_avatar_url IS NOT DISTINCT FROM OLD.meta_avatar_url THEN RETURN NULL; END IF;
    current_urls := ARRAY[OLD.meta_avatar_url];
  ELSIF TG_OP = 'DELETE' OR (NEW.meta_deleted_at IS NOT NULL AND OLD.meta_deleted_at IS NULL) THEN
    SELECT array_agg(part->>'url') INTO current_urls FROM jsonb_array_elements(OLD.meta_attachments) part;
    current_urls := array_append(current_urls, OLD.media_url);
  END IF;
  FOREACH url IN ARRAY COALESCE(current_urls, '{}')
  LOOP
    IF url ~ '^/api/media/meta-media/account-[a-f0-9-]{36}/[a-z0-9/._-]+$' THEN
      INSERT INTO public.meta_storage_cleanup (path) VALUES (substr(url, length('/api/media/meta-media/') + 1))
      ON CONFLICT (path) DO UPDATE SET due_at = LEAST(public.meta_storage_cleanup.due_at, now());
    END IF;
  END LOOP;
  RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION public.queue_deleted_meta_media() FROM PUBLIC, anon, authenticated;
CREATE TRIGGER meta_avatar_cleanup AFTER DELETE OR UPDATE OF meta_avatar_url ON public.contacts
  FOR EACH ROW EXECUTE FUNCTION public.queue_deleted_meta_media();
CREATE TRIGGER meta_attachment_cleanup AFTER DELETE OR UPDATE OF meta_deleted_at ON public.messages
  FOR EACH ROW EXECUTE FUNCTION public.queue_deleted_meta_media();

CREATE FUNCTION public.expire_meta_avatars() RETURNS void
LANGUAGE sql SET search_path = '' AS $$
  WITH expired AS (
    SELECT id FROM public.contacts WHERE meta_avatar_expires_at <= now()
    ORDER BY meta_avatar_expires_at LIMIT 200 FOR UPDATE SKIP LOCKED
  )
  UPDATE public.contacts SET meta_avatar_url = NULL, meta_avatar_expires_at = NULL
    WHERE id IN (SELECT id FROM expired);
$$;

CREATE FUNCTION public.expire_meta_attachment_reference(p_path text) RETURNS void
LANGUAGE sql SET search_path = '' AS $$
  UPDATE public.messages m SET
    media_url = CASE WHEN m.media_url = '/api/media/meta-media/' || p_path THEN NULL ELSE m.media_url END,
    meta_attachments = (SELECT COALESCE(jsonb_agg(CASE WHEN a.part->>'url' = '/api/media/meta-media/' || p_path
      THEN (a.part - 'url') || '{"unavailable":true}'::jsonb ELSE a.part END ORDER BY a.ord), '[]')
      FROM jsonb_array_elements(m.meta_attachments) WITH ORDINALITY a(part,ord))
  WHERE m.id = (CASE WHEN split_part(p_path, '/', 3) ~ '^[a-f0-9-]{36}$'
    THEN split_part(p_path, '/', 3)::uuid END) AND split_part(p_path, '/', 2) = 'messages';
$$;

CREATE FUNCTION public.prune_meta_operational_data() RETURNS void
LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  DELETE FROM public.meta_message_events WHERE ctid IN (
    SELECT ctid FROM public.meta_message_events WHERE received_at < now() - interval '30 days' LIMIT 500
  );
  DELETE FROM public.meta_channel_grants WHERE expires_at < now();
  DELETE FROM public.meta_page_operations WHERE expires_at < now();
  DELETE FROM public.meta_attachment_queue WHERE ctid IN (
    SELECT q.ctid FROM public.meta_attachment_queue q JOIN public.meta_history_jobs j ON j.id = q.history_job_id
    WHERE j.status = 'cancelled' AND j.finished_at < now() - interval '7 days' LIMIT 500
  );
  DELETE FROM public.meta_channel_audit WHERE ctid IN (
    SELECT ctid FROM public.meta_channel_audit WHERE created_at < now() - interval '365 days' LIMIT 500
  );
  DELETE FROM public.meta_history_jobs WHERE ctid IN (
    SELECT ctid FROM public.meta_history_jobs WHERE finished_at < now() - interval '90 days'
      AND status IN ('failed', 'cancelled', 'completed') LIMIT 500
  );
END;
$$;

CREATE FUNCTION public.erase_meta_customer(p_account_id uuid, p_channel_id uuid, p_contact_id uuid, p_actor_id uuid)
RETURNS boolean
LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
  recipient text;
BEGIN
  PERFORM 1 FROM public.channels WHERE id = p_channel_id AND account_id = p_account_id
    AND kind IN ('messenger', 'instagram') FOR SHARE;
  IF NOT FOUND THEN RETURN false; END IF;
  SELECT channel_recipient_id INTO recipient FROM public.contacts
    WHERE id = p_contact_id AND account_id = p_account_id AND channel_id = p_channel_id;
  IF recipient IS NULL THEN RETURN false; END IF;
  -- Remove in-flight checkpoint identity data and prevent the running worker from committing it again.
  UPDATE public.meta_history_jobs SET checkpoint = '{}',
    status = CASE WHEN status IN ('queued', 'running') THEN 'cancelled' ELSE status END,
    lease_id = NULL, lease_until = NULL, finished_at = COALESCE(finished_at, now()),
    error = 'Restart this import after a customer data deletion.'
  WHERE account_id = p_account_id AND channel_id = p_channel_id AND
    (status IN ('queued', 'running') OR EXISTS (
      SELECT 1 FROM jsonb_array_elements(checkpoint->'pending') part WHERE part->>'recipient' = recipient
    ));
  PERFORM pg_advisory_xact_lock(hashtextextended(p_channel_id::text || ':' || recipient, 0));
  INSERT INTO public.meta_erased_identities (channel_id, identity_hash)
    VALUES (p_channel_id, sha256(convert_to(p_channel_id::text || ':' || recipient, 'UTF8'))) ON CONFLICT DO NOTHING;
  DELETE FROM public.meta_message_events WHERE channel_id = p_channel_id AND recipient_id = recipient;
  DELETE FROM public.meta_history_seen_conversations seen USING public.meta_history_jobs j, public.conversations c
    WHERE j.id = seen.job_id AND j.channel_id = p_channel_id AND c.channel_id = p_channel_id
      AND c.contact_id = p_contact_id AND seen.provider_id = c.meta_conversation_id;
  DELETE FROM public.contacts WHERE id = p_contact_id AND account_id = p_account_id AND channel_id = p_channel_id;
  INSERT INTO public.meta_channel_audit (account_id, channel_id, actor_id, action)
    VALUES (p_account_id, p_channel_id, p_actor_id, 'customer_erasure');
  RETURN true;
END;
$$;

REVOKE ALL ON FUNCTION public.expire_meta_avatars(), public.expire_meta_attachment_reference(text), public.prune_meta_operational_data()
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.erase_meta_customer(uuid,uuid,uuid,uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.expire_meta_avatars(), public.expire_meta_attachment_reference(text), public.prune_meta_operational_data()
  TO service_role;
GRANT EXECUTE ON FUNCTION public.erase_meta_customer(uuid,uuid,uuid,uuid) TO service_role;
NOTIFY pgrst, 'reload schema';
COMMIT;
