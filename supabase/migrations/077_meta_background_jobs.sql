BEGIN;

CREATE TABLE public.meta_history_jobs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL,
  channel_id uuid NOT NULL,
  requested_by uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  mode text NOT NULL CHECK (mode IN ('all', 'range', 'conversations', 'refresh', 'incremental')),
  include_media boolean NOT NULL DEFAULT false,
  range_start timestamptz,
  range_end timestamptz,
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'completed', 'failed', 'cancelled')),
  checkpoint jsonb NOT NULL DEFAULT '{}',
  discovered integer NOT NULL DEFAULT 0,
  processed integer NOT NULL DEFAULT 0,
  conversations_imported integer NOT NULL DEFAULT 0,
  messages_imported integer NOT NULL DEFAULT 0,
  contacts_imported integer NOT NULL DEFAULT 0,
  duplicates integer NOT NULL DEFAULT 0,
  failed_messages integer NOT NULL DEFAULT 0,
  media_downloaded integer NOT NULL DEFAULT 0,
  error text,
  skipped_folders jsonb NOT NULL DEFAULT '[]',
  attempts integer NOT NULL DEFAULT 0,
  due_at timestamptz NOT NULL DEFAULT now(),
  lease_id uuid,
  lease_until timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  FOREIGN KEY (account_id, channel_id) REFERENCES public.channels(account_id, id) ON DELETE CASCADE,
  CHECK ((mode = 'range' AND range_start IS NOT NULL AND range_end > range_start) OR
    (mode <> 'range' AND range_start IS NULL AND range_end IS NULL))
);
CREATE UNIQUE INDEX meta_one_active_history ON public.meta_history_jobs (channel_id)
  WHERE status IN ('queued', 'running');
CREATE INDEX meta_history_due ON public.meta_history_jobs (due_at, created_at)
  WHERE status IN ('queued', 'running');
CREATE INDEX meta_history_recent ON public.meta_history_jobs (channel_id, created_at DESC);

ALTER TABLE public.meta_history_jobs ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.meta_history_jobs FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.meta_history_jobs TO service_role;
ALTER TABLE public.meta_attachment_queue ADD CONSTRAINT meta_attachment_history_job_fk
  FOREIGN KEY (history_job_id) REFERENCES public.meta_history_jobs(id) ON DELETE SET NULL;

CREATE TABLE public.meta_history_channel_state (
  channel_id uuid PRIMARY KEY REFERENCES public.channels(id) ON DELETE CASCADE,
  last_success_at timestamptz NOT NULL
);
ALTER TABLE public.meta_history_channel_state ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.meta_history_channel_state FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.meta_history_channel_state TO service_role;

CREATE TABLE public.meta_history_seen_conversations (
  job_id uuid NOT NULL REFERENCES public.meta_history_jobs(id) ON DELETE CASCADE,
  provider_id text NOT NULL,
  PRIMARY KEY (job_id, provider_id)
);
ALTER TABLE public.meta_history_seen_conversations ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.meta_history_seen_conversations FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.meta_history_seen_conversations TO service_role;

INSERT INTO public.meta_profile_queue (contact_id, channel_id)
SELECT ct.id, ch.id FROM public.contacts ct JOIN public.channels ch ON ch.id = ct.channel_id
WHERE ch.connected AND ch.kind IN ('messenger', 'instagram') AND ct.channel_recipient_id IS NOT NULL
  AND (ct.name IS NULL OR ct.name = (CASE WHEN ch.kind = 'instagram' THEN 'Instagram' ELSE 'Messenger' END)
    || ' contact ' || right(ct.channel_recipient_id, 6))
ON CONFLICT DO NOTHING;

CREATE FUNCTION public.claim_meta_history_job() RETURNS SETOF public.meta_history_jobs
LANGUAGE sql SET search_path = '' AS $$
  UPDATE public.meta_history_jobs j SET status = 'running', lease_id = gen_random_uuid(),
    lease_until = now() + interval '90 seconds'
  WHERE j.id = (SELECT q.id FROM public.meta_history_jobs q JOIN public.channels ch ON ch.id = q.channel_id
    WHERE q.status IN ('queued', 'running') AND q.due_at <= now()
      AND (q.lease_until IS NULL OR q.lease_until <= now()) AND ch.connected
    ORDER BY q.due_at, q.created_at FOR UPDATE OF q SKIP LOCKED LIMIT 1)
  RETURNING j.*;
$$;

CREATE FUNCTION public.checkpoint_meta_history(
  p_job_id uuid, p_lease_id uuid, p_checkpoint jsonb, p_discovered integer, p_processed integer,
  p_failed integer, p_done boolean, p_thread jsonb DEFAULT NULL, p_messages jsonb DEFAULT '[]'
) RETURNS boolean
LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
  job public.meta_history_jobs;
  counts jsonb;
  pending jsonb;
BEGIN
  SELECT * INTO job FROM public.meta_history_jobs WHERE id = p_job_id AND lease_id = p_lease_id
    AND lease_until > now() AND status = 'running' FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;
  IF p_checkpoint ? 'pending' THEN
    IF p_discovered > 0 THEN
      WITH added AS (
        INSERT INTO public.meta_history_seen_conversations (job_id, provider_id)
          SELECT job.id, t.value->>'id' FROM jsonb_array_elements(p_checkpoint->'pending') t(value)
          WHERE NOT EXISTS (SELECT 1 FROM public.meta_erased_identities e WHERE e.channel_id = job.channel_id
            AND e.identity_hash = sha256(convert_to(job.channel_id::text || ':' || (t.value->>'recipient'), 'UTF8')))
          ON CONFLICT DO NOTHING RETURNING provider_id
      )
      SELECT COALESCE(jsonb_agg(t.value ORDER BY t.ord), '[]') INTO pending
      FROM jsonb_array_elements(p_checkpoint->'pending') WITH ORDINALITY AS t(value, ord)
      JOIN added ON added.provider_id = t.value->>'id';
      p_discovered := p_discovered - (jsonb_array_length(p_checkpoint->'pending') - jsonb_array_length(pending));
      p_checkpoint := jsonb_set(p_checkpoint, '{pending}', pending);
    END IF;
    SELECT COALESCE(jsonb_agg(t.value ORDER BY t.ord), '[]') INTO pending
    FROM jsonb_array_elements(p_checkpoint->'pending') WITH ORDINALITY AS t(value, ord)
    WHERE NOT EXISTS (SELECT 1 FROM public.meta_erased_identities e WHERE e.channel_id = job.channel_id
      AND e.identity_hash = sha256(convert_to(job.channel_id::text || ':' || (t.value->>'recipient'), 'UTF8')));
    p_processed := p_processed + jsonb_array_length(p_checkpoint->'pending') - jsonb_array_length(pending);
    p_checkpoint := jsonb_set(p_checkpoint, '{pending}', pending);
  END IF;
  IF p_thread IS NOT NULL THEN
    counts := public.ingest_meta_messages(job.channel_id, p_thread->>'recipient', p_messages, true,
      p_thread->>'id', (p_thread->>'updatedAt')::timestamptz, p_thread->>'name', p_thread->>'username', NULL, job.id);
    IF counts IS NULL THEN RETURN false; END IF;
  END IF;
  UPDATE public.meta_history_jobs SET checkpoint = p_checkpoint, discovered = discovered + p_discovered,
    processed = processed + p_processed, failed_messages = failed_messages + p_failed,
    conversations_imported = conversations_imported + COALESCE((counts->>'conversations')::integer, 0),
    messages_imported = messages_imported + COALESCE((counts->>'messages')::integer, 0),
    contacts_imported = contacts_imported + COALESCE((counts->>'contacts')::integer, 0),
    duplicates = duplicates + COALESCE((counts->>'duplicates')::integer, 0),
    attempts = 0, lease_id = NULL, lease_until = NULL, error = NULL,
    skipped_folders = COALESCE(p_checkpoint->'skippedFolders', skipped_folders),
    status = CASE WHEN p_done THEN 'completed' ELSE 'queued' END,
    due_at = clock_timestamp(),
    finished_at = CASE WHEN p_done THEN now() ELSE NULL END
  WHERE id = job.id;
  IF p_done THEN
    INSERT INTO public.meta_history_channel_state (channel_id, last_success_at) VALUES (job.channel_id, now())
      ON CONFLICT (channel_id) DO UPDATE SET last_success_at = EXCLUDED.last_success_at;
  END IF;
  RETURN true;
END;
$$;

CREATE FUNCTION public.claim_meta_profile() RETURNS SETOF public.meta_profile_queue
LANGUAGE sql SET search_path = '' AS $$
  UPDATE public.meta_profile_queue q SET lease_id = gen_random_uuid(), lease_until = now() + interval '90 seconds'
  WHERE q.contact_id = (SELECT p.contact_id FROM public.meta_profile_queue p
    JOIN public.channels ch ON ch.id = p.channel_id
    WHERE p.due_at <= now() AND (p.lease_until IS NULL OR p.lease_until <= now()) AND ch.connected
    ORDER BY p.due_at, p.contact_id FOR UPDATE OF p SKIP LOCKED LIMIT 1)
  RETURNING q.*;
$$;

CREATE FUNCTION public.enqueue_meta_profiles(p_account_id uuid, p_channel_id uuid, p_contact_id uuid DEFAULT NULL)
RETURNS integer
LANGUAGE sql SET search_path = '' AS $$
  WITH queued AS (
    INSERT INTO public.meta_profile_queue AS q (contact_id, channel_id)
    SELECT ct.id, ct.channel_id FROM public.contacts ct JOIN public.channels ch
      ON ch.id = ct.channel_id AND ch.account_id = ct.account_id
    WHERE ct.account_id = p_account_id AND ch.id = p_channel_id AND ch.connected
      AND ch.kind IN ('messenger', 'instagram') AND ct.channel_recipient_id IS NOT NULL
      AND (p_contact_id IS NULL OR ct.id = p_contact_id)
    ON CONFLICT (contact_id) DO UPDATE SET due_at = now(), attempts = 0
    WHERE q.lease_until IS NULL OR q.lease_until <= now()
    RETURNING contact_id
  ) SELECT count(*)::integer FROM queued;
$$;

CREATE FUNCTION public.finish_meta_profile(
  p_contact_id uuid, p_lease_id uuid, p_profile jsonb, p_due_at timestamptz, p_attempts integer
) RETURNS boolean
LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
  ct public.contacts;
  ch public.channels;
BEGIN
  SELECT * INTO ct FROM public.contacts WHERE id = p_contact_id;
  IF NOT FOUND THEN RETURN false; END IF;
  SELECT * INTO ch FROM public.channels WHERE id = ct.channel_id AND connected FOR SHARE;
  IF NOT FOUND THEN RETURN false; END IF;
  SELECT * INTO ct FROM public.contacts WHERE id = p_contact_id FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;
  PERFORM 1 FROM public.meta_profile_queue WHERE contact_id = ct.id AND lease_id = p_lease_id
    AND lease_until > now() FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;
  IF p_profile IS NOT NULL THEN
    UPDATE public.contacts SET
      name = CASE WHEN NOT meta_name_custom AND
        (name IS NULL OR name = meta_profile_name OR name = meta_username OR
         name = (CASE WHEN ch.kind = 'instagram' THEN 'Instagram' ELSE 'Messenger' END) ||
           ' contact ' || right(ct.channel_recipient_id, 6))
        THEN COALESCE(p_profile->>'name', p_profile->>'username', name) ELSE name END,
      meta_profile_name = COALESCE(p_profile->>'name', meta_profile_name),
      meta_username = COALESCE(p_profile->>'username', meta_username),
      meta_first_name = COALESCE(p_profile->>'firstName', meta_first_name),
      meta_last_name = COALESCE(p_profile->>'lastName', meta_last_name),
      meta_avatar_url = COALESCE(p_profile->>'avatar', meta_avatar_url),
      meta_avatar_expires_at = COALESCE((p_profile->>'avatarExpiresAt')::timestamptz, meta_avatar_expires_at)
    WHERE id = ct.id;
  END IF;
  UPDATE public.meta_profile_queue SET lease_id = NULL, lease_until = NULL, due_at = p_due_at, attempts = p_attempts
    WHERE contact_id = ct.id;
  RETURN true;
END;
$$;

CREATE FUNCTION public.claim_meta_attachment() RETURNS SETOF public.meta_attachment_queue
LANGUAGE sql SET search_path = '' AS $$
  WITH candidate AS (
    SELECT a.message_id, a.part FROM public.meta_attachment_queue a
    LEFT JOIN public.meta_history_jobs j ON j.id = a.history_job_id
    WHERE a.due_at <= now() AND (a.lease_until IS NULL OR a.lease_until <= now())
      AND (j.status IS NULL OR j.status <> 'cancelled')
    ORDER BY a.due_at, a.message_id, a.part FOR UPDATE OF a SKIP LOCKED LIMIT 1
  )
  UPDATE public.meta_attachment_queue q SET lease_id = gen_random_uuid(), lease_until = now() + interval '90 seconds'
  FROM candidate c WHERE q.message_id = c.message_id AND q.part = c.part RETURNING q.*;
$$;

CREATE FUNCTION public.finish_meta_attachment(p_message_id uuid, p_part integer, p_lease_id uuid, p_url text, p_kind text)
RETURNS boolean
LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
  job_id uuid;
  job_status text;
  item_path text[] := ARRAY[p_part::text];
BEGIN
  SELECT history_job_id INTO job_id FROM public.meta_attachment_queue WHERE message_id = p_message_id AND part = p_part;
  IF job_id IS NOT NULL THEN
    SELECT status INTO job_status FROM public.meta_history_jobs WHERE id = job_id FOR UPDATE;
    IF job_status = 'cancelled' THEN RETURN false; END IF;
  END IF;
  PERFORM 1 FROM public.messages WHERE id = p_message_id AND meta_deleted_at IS NULL FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;
  DELETE FROM public.meta_attachment_queue WHERE message_id = p_message_id AND part = p_part
    AND lease_id = p_lease_id AND lease_until > now() RETURNING history_job_id INTO job_id;
  IF NOT FOUND THEN RETURN false; END IF;
  UPDATE public.messages SET meta_attachments = jsonb_set(meta_attachments, item_path,
    COALESCE(meta_attachments #> item_path, '{}'::jsonb) ||
      jsonb_build_object('kind', p_kind, 'url', p_url, 'unavailable', p_url IS NULL)),
    media_url = CASE WHEN p_part = 0 THEN COALESCE(media_url, p_url) ELSE media_url END,
    content_type = CASE WHEN p_part = 0 AND p_url IS NOT NULL THEN p_kind ELSE content_type END
  WHERE id = p_message_id;
  UPDATE public.meta_history_jobs SET media_downloaded = media_downloaded + 1 WHERE id = job_id AND p_url IS NOT NULL;
  RETURN true;
END;
$$;

REVOKE ALL ON FUNCTION public.claim_meta_history_job(), public.claim_meta_profile(), public.claim_meta_attachment(),
  public.checkpoint_meta_history(uuid,uuid,jsonb,integer,integer,integer,boolean,jsonb,jsonb),
  public.enqueue_meta_profiles(uuid,uuid,uuid), public.finish_meta_profile(uuid,uuid,jsonb,timestamptz,integer),
  public.finish_meta_attachment(uuid,integer,uuid,text,text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_meta_history_job(), public.claim_meta_profile(), public.claim_meta_attachment(),
  public.checkpoint_meta_history(uuid,uuid,jsonb,integer,integer,integer,boolean,jsonb,jsonb),
  public.enqueue_meta_profiles(uuid,uuid,uuid), public.finish_meta_profile(uuid,uuid,jsonb,timestamptz,integer),
  public.finish_meta_attachment(uuid,integer,uuid,text,text) TO service_role;

NOTIFY pgrst, 'reload schema';
COMMIT;
