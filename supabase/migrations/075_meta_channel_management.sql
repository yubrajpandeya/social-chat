BEGIN;

ALTER TABLE public.channels
  ADD COLUMN meta_paused_at timestamptz,
  ADD COLUMN meta_disconnected_at timestamptz,
  ADD COLUMN meta_name_custom boolean NOT NULL DEFAULT false;

CREATE INDEX channels_meta_page_connected ON public.channels (meta_page_id)
  WHERE connected AND kind IN ('messenger', 'instagram');

ALTER TABLE public.meta_channel_grants ADD COLUMN reconnect_channel_id uuid
  REFERENCES public.channels(id) ON DELETE CASCADE;

-- Serialize app subscription changes across all workspaces sharing a Page.
CREATE TABLE public.meta_page_operations (
  page_id text PRIMARY KEY CHECK (page_id ~ '^[0-9]{1,30}$'),
  lease_id uuid NOT NULL,
  expires_at timestamptz NOT NULL
);

CREATE TABLE public.meta_channel_audit (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  account_id uuid REFERENCES public.accounts(id) ON DELETE SET NULL,
  channel_id uuid NOT NULL,
  actor_id uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  action text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX meta_channel_audit_account ON public.meta_channel_audit (account_id, created_at DESC);

ALTER TABLE public.meta_page_operations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.meta_channel_audit ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.meta_page_operations, public.meta_channel_audit FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.meta_page_operations, public.meta_channel_audit TO service_role;
GRANT USAGE ON SEQUENCE public.meta_channel_audit_id_seq TO service_role;

CREATE FUNCTION public.claim_meta_page_operation(p_page_id text) RETURNS uuid
LANGUAGE sql SET search_path = '' AS $$
  INSERT INTO public.meta_page_operations AS op (page_id, lease_id, expires_at)
  VALUES (p_page_id, gen_random_uuid(), now() + interval '90 seconds')
  ON CONFLICT (page_id) DO UPDATE SET lease_id = EXCLUDED.lease_id, expires_at = EXCLUDED.expires_at
  WHERE op.expires_at <= now()
  RETURNING lease_id;
$$;

CREATE FUNCTION public.finish_meta_channel_connection(
  p_account_id uuid, p_channel_id uuid, p_lease_id uuid, p_actor_id uuid,
  p_token text DEFAULT NULL, p_name text DEFAULT NULL, p_grant_id uuid DEFAULT NULL
) RETURNS boolean
LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
  ch public.channels;
BEGIN
  SELECT c.* INTO STRICT ch FROM public.channels c JOIN public.meta_page_operations op
    ON op.page_id = c.meta_page_id AND op.lease_id = p_lease_id AND op.expires_at > now()
  WHERE c.id = p_channel_id AND c.account_id = p_account_id AND c.kind IN ('messenger', 'instagram')
  FOR UPDATE OF c, op;
  IF p_token IS NULL THEN
    UPDATE public.channels SET connected = false, meta_disconnected_at = now(), meta_paused_at = NULL
      WHERE id = ch.id;
    DELETE FROM public.channel_credentials WHERE channel_id = ch.id;
    DELETE FROM public.meta_channel_grants WHERE account_id = ch.account_id AND kind = ch.kind;
  ELSE
    INSERT INTO public.channel_credentials (channel_id, access_token)
      VALUES (ch.id, p_token)
      ON CONFLICT (channel_id) DO UPDATE SET access_token = EXCLUDED.access_token;
    UPDATE public.channels SET connected = true, meta_disconnected_at = NULL,
      name = CASE WHEN meta_name_custom THEN name ELSE COALESCE(p_name, name) END
      WHERE id = ch.id;
    IF p_grant_id IS NOT NULL THEN
      DELETE FROM public.meta_channel_grants WHERE id = p_grant_id AND account_id = ch.account_id
        AND user_id = p_actor_id AND kind = ch.kind AND expires_at > now();
      IF NOT FOUND THEN RAISE EXCEPTION 'OAuth grant expired' USING ERRCODE = 'P0002'; END IF;
    END IF;
  END IF;
  INSERT INTO public.meta_channel_audit (account_id, channel_id, actor_id, action)
    VALUES (p_account_id, ch.id, p_actor_id, CASE WHEN p_token IS NULL THEN 'disconnect'
      WHEN ch.connected OR ch.meta_disconnected_at IS NOT NULL THEN 'reconnect' ELSE 'connect' END);
  RETURN true;
END;
$$;

CREATE FUNCTION public.delete_empty_meta_channel(
  p_account_id uuid, p_channel_id uuid, p_actor_id uuid, p_confirmation text
) RETURNS text
LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
  ch public.channels;
BEGIN
  SELECT * INTO ch FROM public.channels WHERE id = p_channel_id AND account_id = p_account_id
    AND kind IN ('messenger', 'instagram') FOR UPDATE;
  IF NOT FOUND THEN RETURN 'missing'; END IF;
  IF p_confirmation IS DISTINCT FROM ch.name THEN RETURN 'confirmation'; END IF;
  IF ch.connected OR
    EXISTS (SELECT 1 FROM public.channel_credentials WHERE channel_id = ch.id) THEN RETURN 'connected'; END IF;
  IF EXISTS (SELECT 1 FROM public.contacts WHERE channel_id = ch.id) OR
    EXISTS (SELECT 1 FROM public.conversations WHERE channel_id = ch.id) THEN RETURN 'dependencies'; END IF;
  DELETE FROM public.channels WHERE id = ch.id;
  INSERT INTO public.meta_channel_audit (account_id, channel_id, actor_id, action)
    VALUES (p_account_id, ch.id, p_actor_id, 'delete');
  RETURN 'deleted';
END;
$$;

REVOKE ALL ON FUNCTION public.claim_meta_page_operation(text),
  public.finish_meta_channel_connection(uuid,uuid,uuid,uuid,text,text,uuid),
  public.delete_empty_meta_channel(uuid,uuid,uuid,text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_meta_page_operation(text),
  public.finish_meta_channel_connection(uuid,uuid,uuid,uuid,text,text,uuid),
  public.delete_empty_meta_channel(uuid,uuid,uuid,text) TO service_role;

NOTIFY pgrst, 'reload schema';
COMMIT;
