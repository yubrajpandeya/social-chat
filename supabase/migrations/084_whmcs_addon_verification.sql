BEGIN;

ALTER TABLE public.whmcs_verified_sessions ADD COLUMN addon_user_id text;
ALTER TABLE public.whmcs_verified_sessions ADD COLUMN encrypted_grant text;
ALTER TABLE public.whmcs_verified_sessions ADD CONSTRAINT whmcs_active_addon_grant CHECK
  (revoked_at IS NOT NULL OR (addon_user_id ~ '^[1-9][0-9]{0,15}$' AND addon_user_id IS NOT NULL AND encrypted_grant IS NOT NULL))
  NOT VALID;

INSERT INTO public.support_security_audit(account_id,event)
  SELECT account_id,'legacy_verification_invalidated' FROM public.whmcs_verified_sessions WHERE revoked_at IS NULL;
UPDATE public.whmcs_verified_sessions SET revoked_at = now() WHERE revoked_at IS NULL;
ALTER TABLE public.whmcs_verified_sessions VALIDATE CONSTRAINT whmcs_active_addon_grant;
UPDATE public.whmcs_verification_challenges SET revoked_at = now() WHERE revoked_at IS NULL AND consumed_at IS NULL;
UPDATE public.whmcs_action_requests SET state = 'cancelled', payload = NULL, intake_step = NULL
  WHERE state IN ('collecting','draft');
REVOKE EXECUTE ON FUNCTION public.create_whmcs_challenge(uuid,uuid,text),
  public.confirm_whmcs_challenge(uuid,text,text,text[],timestamptz),
  public.revoke_whmcs_session(uuid,uuid) FROM PUBLIC, anon, authenticated, service_role;

CREATE TABLE public.whmcs_addon_challenges (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL,
  channel_id uuid NOT NULL,
  conversation_id uuid NOT NULL,
  external_id text UNIQUE CHECK (external_id ~ '^[0-9a-f]{64}$'),
  encrypted_approval_url text,
  state text NOT NULL DEFAULT 'creating' CHECK (state IN ('creating','pending','approved','verified','declined','expired','revoked','failed')),
  step text NOT NULL DEFAULT 'create' CHECK (step IN ('create','link','link_sending','poll','exchange','notify','notify_sending','done')),
  language text NOT NULL CHECK (language IN ('en','ne','roman-ne','mixed')),
  inbound_at timestamptz NOT NULL,
  inquiry text CHECK (inquiry IN ('account','services','domains','invoices','tickets','ticket.create','ticket.reply')),
  record_id text CHECK (record_id ~ '^[1-9][0-9]{0,15}$'),
  verified_session_id uuid,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires_at timestamptz NOT NULL,
  available_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  lease_id uuid,
  lease_until timestamptz,
  poll_attempts integer NOT NULL DEFAULT 0,
  FOREIGN KEY (account_id,channel_id,conversation_id) REFERENCES public.conversations(account_id,channel_id,id) ON DELETE CASCADE,
  FOREIGN KEY (conversation_id,verified_session_id) REFERENCES public.whmcs_verified_sessions(conversation_id,id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX whmcs_addon_one_active ON public.whmcs_addon_challenges(conversation_id)
  WHERE step <> 'done';
CREATE INDEX whmcs_addon_poll_queue ON public.whmcs_addon_challenges(account_id,available_at) WHERE step <> 'done';
CREATE INDEX whmcs_addon_latest ON public.whmcs_addon_challenges(account_id,conversation_id,created_at DESC);
ALTER TABLE public.whmcs_addon_challenges ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.whmcs_addon_challenges FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.whmcs_addon_challenges TO service_role;

CREATE FUNCTION public.reserve_whmcs_addon_challenge(p_account uuid,p_conversation uuid,p_language text,p_inbound_at timestamptz,p_inquiry text,p_record text)
RETURNS TABLE(id uuid,channel text) LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE c record;
BEGIN
  SELECT cv.channel_id,ch.kind INTO c FROM public.conversations cv JOIN public.channels ch
    ON ch.account_id = cv.account_id AND ch.id = cv.channel_id
    WHERE cv.id = p_conversation AND cv.account_id = p_account AND ch.connected
      AND ch.kind IN ('whatsapp','messenger','instagram','telegram','website_chat') FOR UPDATE OF cv;
  IF NOT FOUND THEN RETURN; END IF;
  -- A subsequent private question can be resumed without persisting its message text.
  IF p_inquiry IS NOT NULL THEN
    UPDATE public.whmcs_addon_challenges a SET inquiry=p_inquiry,record_id=p_record,inbound_at=greatest(a.inbound_at,p_inbound_at)
      WHERE a.conversation_id=p_conversation AND a.account_id=p_account
        AND a.step IN ('create','link','link_sending','poll','exchange') AND a.expires_at > clock_timestamp();
  END IF;
  RETURN QUERY INSERT INTO public.whmcs_addon_challenges
    (account_id,channel_id,conversation_id,language,inbound_at,inquiry,record_id,expires_at)
    VALUES (p_account,c.channel_id,p_conversation,p_language,p_inbound_at,p_inquiry,p_record,clock_timestamp()+interval '45 seconds')
    ON CONFLICT DO NOTHING RETURNING whmcs_addon_challenges.id,c.kind;
END $$;

CREATE FUNCTION public.claim_whmcs_addon_work(p_account uuid)
RETURNS SETOF public.whmcs_addon_challenges LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
BEGIN
  WITH expired AS (
    UPDATE public.whmcs_addon_challenges SET state=CASE WHEN step='poll' THEN 'expired' ELSE 'failed' END,
      step='done', encrypted_approval_url=NULL, inquiry=NULL, record_id=NULL, lease_id=NULL, lease_until=NULL
    WHERE account_id=p_account AND step IN ('create','link','link_sending','poll','exchange')
      AND (expires_at <= clock_timestamp() OR (step IN ('link_sending','exchange') AND lease_until <= clock_timestamp()))
    RETURNING state
  )
  INSERT INTO public.support_security_audit(account_id,event)
    SELECT p_account,'verification_' || state FROM expired;
  UPDATE public.whmcs_addon_challenges SET step='done',inquiry=NULL,record_id=NULL,lease_id=NULL,lease_until=NULL
    WHERE account_id=p_account AND step='notify_sending' AND lease_until <= clock_timestamp();
  RETURN QUERY WITH ready AS (
    SELECT a.id FROM public.whmcs_addon_challenges a WHERE a.account_id=p_account
      AND a.step IN ('link','poll','notify') AND a.available_at <= clock_timestamp()
      AND (a.lease_until IS NULL OR a.lease_until <= clock_timestamp())
    ORDER BY a.available_at,a.id LIMIT 1 FOR UPDATE SKIP LOCKED
  )
  UPDATE public.whmcs_addon_challenges a SET
    step=CASE a.step WHEN 'link' THEN 'link_sending' WHEN 'notify' THEN 'notify_sending' ELSE a.step END,
    lease_id=gen_random_uuid(),lease_until=clock_timestamp()+interval '90 seconds',
    poll_attempts=CASE WHEN a.step='poll' THEN a.poll_attempts+1 ELSE a.poll_attempts END
    FROM ready WHERE a.id=ready.id RETURNING a.*;
END $$;

CREATE FUNCTION public.complete_whmcs_addon_exchange(p_job uuid,p_lease uuid,p_session uuid,p_client text,p_user text,
  p_scopes text[],p_expires timestamptz,p_encrypted text)
RETURNS boolean LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE a public.whmcs_addon_challenges%ROWTYPE;
BEGIN
  SELECT * INTO a FROM public.whmcs_addon_challenges WHERE id=p_job;
  IF NOT FOUND THEN RETURN false; END IF;
  PERFORM 1 FROM public.conversations WHERE id=a.conversation_id AND account_id=a.account_id FOR UPDATE;
  UPDATE public.whmcs_addon_challenges SET state='verified',step='notify',available_at=clock_timestamp(),
    lease_id=NULL,lease_until=NULL
  WHERE id=p_job AND lease_id=p_lease AND step='exchange' AND lease_until>clock_timestamp() AND p_expires>clock_timestamp();
  IF NOT FOUND THEN RETURN false; END IF;
  UPDATE public.whmcs_verified_sessions SET revoked_at=clock_timestamp(),encrypted_grant=NULL
    WHERE conversation_id=a.conversation_id AND revoked_at IS NULL;
  UPDATE public.whmcs_action_requests SET state='cancelled',payload=NULL,intake_step=NULL
    WHERE conversation_id=a.conversation_id AND state IN ('collecting','draft');
  INSERT INTO public.whmcs_verified_sessions (id,account_id,channel_id,conversation_id,client_id,addon_user_id,scopes,expires_at,encrypted_grant)
    VALUES (p_session,a.account_id,a.channel_id,a.conversation_id,p_client,p_user,p_scopes,
      least(p_expires,clock_timestamp()+interval '30 minutes'),p_encrypted);
  UPDATE public.whmcs_addon_challenges SET verified_session_id=p_session WHERE id=p_job;
  INSERT INTO public.support_security_audit(account_id,event) VALUES (a.account_id,'verification_confirmed');
  RETURN true;
END $$;

CREATE FUNCTION public.retire_whmcs_addon_session(p_account uuid,p_conversation uuid,p_session uuid,p_reason text)
RETURNS boolean LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
BEGIN
  PERFORM 1 FROM public.conversations WHERE id=p_conversation AND account_id=p_account FOR UPDATE;
  UPDATE public.whmcs_verified_sessions SET revoked_at=clock_timestamp(),encrypted_grant=NULL
    WHERE id=p_session AND account_id=p_account AND conversation_id=p_conversation AND revoked_at IS NULL;
  IF NOT FOUND THEN RETURN false; END IF;
  UPDATE public.whmcs_addon_challenges SET state=CASE WHEN p_reason='expired' THEN 'expired' ELSE 'revoked' END,
    step='done',inquiry=NULL,record_id=NULL,lease_id=NULL,lease_until=NULL WHERE verified_session_id=p_session;
  UPDATE public.whmcs_action_requests SET state='cancelled',payload=NULL,intake_step=NULL
    WHERE session_id=p_session AND state IN ('collecting','draft');
  INSERT INTO public.support_security_audit(account_id,event)
    VALUES (p_account,CASE WHEN p_reason='expired' THEN 'verification_expired' ELSE 'verification_revoked' END);
  RETURN true;
END $$;

DO $$
DECLARE fn regprocedure;
BEGIN
  FOREACH fn IN ARRAY ARRAY[
    'public.reserve_whmcs_addon_challenge(uuid,uuid,text,timestamptz,text,text)'::regprocedure,
    'public.claim_whmcs_addon_work(uuid)'::regprocedure,
    'public.complete_whmcs_addon_exchange(uuid,uuid,uuid,text,text,text[],timestamptz,text)'::regprocedure,
    'public.retire_whmcs_addon_session(uuid,uuid,uuid,text)'::regprocedure
  ] LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon, authenticated',fn);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO service_role',fn);
  END LOOP;
END $$;
NOTIFY pgrst, 'reload schema';
COMMIT;
