BEGIN;

ALTER TABLE public.ai_configs DROP CONSTRAINT ai_configs_provider_check;
ALTER TABLE public.ai_configs ADD CONSTRAINT ai_configs_provider_check
  CHECK (provider IN ('openai', 'anthropic', 'openai_compatible', 'bisup_support'));
ALTER TABLE public.conversations ADD CONSTRAINT support_conversation_scope
  UNIQUE (account_id, channel_id, id);
ALTER TABLE public.messages ADD CONSTRAINT support_message_scope UNIQUE (conversation_id, id);

CREATE TABLE public.support_provider_conversations (
  conversation_id uuid PRIMARY KEY,
  account_id uuid NOT NULL,
  channel_id uuid NOT NULL,
  remote_id text UNIQUE,
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open','handoff','resolved','review')),
  last_synced_at timestamptz,
  last_inbound_id uuid,
  last_message_at timestamptz,
  last_enqueue_order bigint,
  language text CHECK (language IN ('en','ne','roman-ne','mixed')),
  FOREIGN KEY (account_id, channel_id, conversation_id)
    REFERENCES public.conversations(account_id, channel_id, id) ON DELETE CASCADE
);

CREATE TABLE public.support_provider_jobs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  enqueue_order bigint GENERATED ALWAYS AS IDENTITY,
  account_id uuid NOT NULL,
  channel_id uuid NOT NULL,
  conversation_id uuid NOT NULL,
  message_id uuid NOT NULL UNIQUE,
  message_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  available_at timestamptz NOT NULL DEFAULT now() + interval '3 seconds',
  lease_until timestamptz,
  finished_at timestamptz,
  attempts smallint NOT NULL DEFAULT 0,
  phase text NOT NULL DEFAULT 'queued'
    CHECK (phase IN ('awaiting_flow','queued','processing','sending','done','cancelled','review')),
  reply text,
  provider_status text CHECK (provider_status IN ('open','handoff','resolved')),
  source_count smallint NOT NULL DEFAULT 0,
  provider_latency_ms int,
  handoff_routed boolean,
  issue_code text,
  FOREIGN KEY (account_id, channel_id, conversation_id)
    REFERENCES public.conversations(account_id, channel_id, id) ON DELETE CASCADE,
  FOREIGN KEY (conversation_id, message_id)
    REFERENCES public.messages(conversation_id, id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX support_one_active_job ON public.support_provider_jobs (conversation_id)
  WHERE phase IN ('processing','sending');
CREATE INDEX support_jobs_ready ON public.support_provider_jobs (available_at, message_at, enqueue_order) WHERE phase = 'queued';
CREATE INDEX support_jobs_flow_deadline ON public.support_provider_jobs (available_at) WHERE phase = 'awaiting_flow';
CREATE INDEX support_jobs_thread ON public.support_provider_jobs (conversation_id, message_at, enqueue_order);
CREATE INDEX support_jobs_reporting ON public.support_provider_jobs (account_id, created_at);

CREATE TABLE public.support_worker_health (
  workspace_id uuid PRIMARY KEY REFERENCES public.accounts(id) ON DELETE CASCADE,
  heartbeat_at timestamptz NOT NULL
);
CREATE TABLE public.support_security_audit (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  account_id uuid NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  event text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX support_security_audit_reporting ON public.support_security_audit (account_id, created_at);

CREATE TABLE public.whmcs_verification_challenges (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL,
  channel_id uuid NOT NULL,
  conversation_id uuid NOT NULL,
  token_hash text NOT NULL UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  consumed_at timestamptz,
  revoked_at timestamptz,
  FOREIGN KEY (account_id, channel_id, conversation_id)
    REFERENCES public.conversations(account_id, channel_id, id) ON DELETE CASCADE
);
CREATE INDEX whmcs_challenges_conversation ON public.whmcs_verification_challenges (conversation_id, created_at DESC);

-- A session is the contact link, scoped to the immutable CRM thread and channel.
CREATE TABLE public.whmcs_verified_sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL,
  channel_id uuid NOT NULL,
  conversation_id uuid NOT NULL,
  client_id text NOT NULL CHECK (client_id ~ '^[1-9][0-9]{0,15}$'),
  scopes text[] NOT NULL CHECK (cardinality(scopes) > 0
    AND scopes <@ ARRAY['account','services','domains','invoices','tickets','ticket.create','ticket.reply']::text[]),
  verified_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  UNIQUE (conversation_id, id),
  FOREIGN KEY (account_id, channel_id, conversation_id)
    REFERENCES public.conversations(account_id, channel_id, id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX whmcs_one_grant ON public.whmcs_verified_sessions (conversation_id) WHERE revoked_at IS NULL;
CREATE INDEX whmcs_sessions_latest ON public.whmcs_verified_sessions (conversation_id, verified_at DESC);

CREATE TABLE public.whmcs_action_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  conversation_id uuid NOT NULL,
  session_id uuid NOT NULL,
  action text NOT NULL CHECK (action IN ('ticket.create', 'ticket.reply')),
  payload jsonb,
  state text NOT NULL DEFAULT 'draft' CHECK (state IN ('collecting', 'draft', 'submitting', 'confirmed', 'review', 'cancelled')),
  intake_step text CHECK (intake_step IN ('subject', 'description', 'department', 'service')),
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL DEFAULT now() + interval '15 minutes',
  inbound_confirmation_id uuid UNIQUE,
  CHECK ((state = 'collecting' AND intake_step IS NOT NULL AND action = 'ticket.create')
    OR (state <> 'collecting' AND intake_step IS NULL)),
  FOREIGN KEY (conversation_id, session_id)
    REFERENCES public.whmcs_verified_sessions(conversation_id, id) ON DELETE CASCADE,
  FOREIGN KEY (conversation_id, inbound_confirmation_id)
    REFERENCES public.messages(conversation_id, id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX whmcs_one_draft_per_thread ON public.whmcs_action_requests (conversation_id)
  WHERE state IN ('collecting', 'draft', 'submitting', 'review');
CREATE TABLE public.whmcs_ticket_links (
  request_id uuid PRIMARY KEY REFERENCES public.whmcs_action_requests(id) ON DELETE CASCADE,
  ticket_id text NOT NULL,
  ticket_number text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

DO $$
DECLARE tbl text;
BEGIN
  FOREACH tbl IN ARRAY ARRAY['support_provider_conversations','support_provider_jobs','support_worker_health',
    'support_security_audit','whmcs_verification_challenges','whmcs_verified_sessions','whmcs_action_requests','whmcs_ticket_links']
  LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', tbl);
    EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC, anon, authenticated', tbl);
    EXECUTE format('GRANT ALL ON TABLE public.%I TO service_role', tbl);
  END LOOP;
END $$;
GRANT USAGE ON SEQUENCE public.support_security_audit_id_seq, public.support_provider_jobs_enqueue_order_seq TO service_role;

CREATE FUNCTION public.enqueue_bisup_support(p_account uuid, p_conversation uuid, p_inbound text)
RETURNS boolean LANGUAGE sql SECURITY INVOKER SET search_path = '' AS $$
  WITH eligible AS (
    SELECT c.account_id, c.channel_id, c.id AS conversation_id, m.id AS message_id, m.created_at AS message_at
    FROM public.conversations c
    JOIN public.messages m ON m.conversation_id = c.id
    JOIN public.ai_configs cfg ON cfg.account_id = c.account_id
    WHERE c.account_id = p_account AND c.id = p_conversation AND c.channel_id IS NOT NULL
      AND cfg.provider = 'bisup_support' AND cfg.is_active AND cfg.auto_reply_enabled
      AND NOT c.ai_autoreply_disabled AND c.assigned_agent_id IS NULL
      AND m.message_id = p_inbound AND m.sender_type = 'customer' AND m.content_type = 'text'
      AND NOT m.is_historical AND m.meta_deleted_at IS NULL AND length(btrim(m.content_text)) > 0
      AND m.content_text NOT LIKE '[Unsupported message type:%'
      AND NOT EXISTS (SELECT 1 FROM public.automations a WHERE a.account_id = c.account_id AND a.is_active
        AND a.trigger_type IN ('new_message_received','keyword_match'))
      AND lower(btrim(m.content_text)) !~ '^/feedback([[:space:]]|$)'
  ), queued AS (
    INSERT INTO public.support_provider_jobs (account_id, channel_id, conversation_id, message_id, message_at)
    SELECT * FROM eligible ON CONFLICT (message_id) DO UPDATE
      SET phase = 'queued', available_at = clock_timestamp() + interval '3 seconds'
      WHERE public.support_provider_jobs.phase = 'awaiting_flow' RETURNING message_id
  ), audit AS (
    INSERT INTO public.support_security_audit (account_id, event)
      SELECT account_id, 'duplicate_enqueue_prevented' FROM eligible
      WHERE NOT EXISTS (SELECT 1 FROM queued WHERE queued.message_id = eligible.message_id)
  )
  SELECT EXISTS (SELECT 1 FROM queued)
$$;

CREATE FUNCTION public.claim_bisup_support(p_account uuid)
RETURNS SETOF public.support_provider_jobs LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE job_id uuid;
BEGIN
  SELECT j.id INTO job_id
  FROM public.support_provider_jobs j JOIN public.conversations c ON c.id = j.conversation_id
  WHERE j.account_id = p_account AND j.phase = 'queued' AND j.available_at <= clock_timestamp()
    AND NOT EXISTS (SELECT 1 FROM public.support_provider_jobs prev
      WHERE prev.conversation_id = j.conversation_id AND (
        prev.phase IN ('processing','sending') OR
        (prev.phase IN ('awaiting_flow','queued') AND (prev.message_at, prev.enqueue_order) < (j.message_at, j.enqueue_order))))
  ORDER BY j.message_at, j.enqueue_order
  LIMIT 1 FOR UPDATE OF c SKIP LOCKED;

  RETURN QUERY UPDATE public.support_provider_jobs SET phase = 'processing', attempts = attempts + 1,
    lease_until = clock_timestamp() + interval '90 seconds'
    WHERE id = job_id AND phase = 'queued' RETURNING *;
END $$;

CREATE FUNCTION public.record_bisup_response(p_job uuid, p_remote text, p_status text,
  p_reply text, p_latency integer, p_sources smallint)
RETURNS boolean LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE j public.support_provider_jobs%ROWTYPE;
BEGIN
  UPDATE public.support_provider_jobs SET reply = p_reply, provider_status = p_status,
    provider_latency_ms = p_latency, source_count = p_sources
    WHERE id = p_job AND phase = 'processing' AND lease_until > clock_timestamp() RETURNING * INTO j;
  IF NOT FOUND THEN RETURN false; END IF;
  INSERT INTO public.support_provider_conversations (conversation_id, account_id, channel_id, remote_id,
    status, last_synced_at, last_inbound_id, last_message_at, last_enqueue_order)
  VALUES (j.conversation_id, j.account_id, j.channel_id, p_remote, p_status, clock_timestamp(), j.message_id, j.message_at, j.enqueue_order)
  ON CONFLICT (conversation_id) DO UPDATE SET remote_id = excluded.remote_id, status = excluded.status,
    last_synced_at = excluded.last_synced_at, last_inbound_id = excluded.last_inbound_id,
    last_message_at = excluded.last_message_at, last_enqueue_order = excluded.last_enqueue_order;
  RETURN true;
END $$;

CREATE FUNCTION public.begin_bisup_delivery(p_job uuid, p_handoff boolean, p_max integer, p_account_reply boolean DEFAULT false)
RETURNS boolean LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE j public.support_provider_jobs%ROWTYPE;
DECLARE c public.conversations%ROWTYPE;
BEGIN
  SELECT * INTO j FROM public.support_provider_jobs WHERE id = p_job;
  IF NOT FOUND THEN RETURN false; END IF;
  SELECT * INTO c FROM public.conversations WHERE id = j.conversation_id FOR UPDATE;
  IF NOT FOUND OR (p_handoff AND (c.assigned_agent_id IS NULL OR NOT c.ai_autoreply_disabled))
    OR (NOT p_handoff AND (c.ai_autoreply_disabled OR c.assigned_agent_id IS NOT NULL
    OR (NOT p_account_reply AND c.ai_reply_count >= p_max)))
    OR EXISTS (SELECT 1 FROM public.messages m WHERE m.conversation_id = c.id AND m.sender_type = 'agent'
      AND m.sender_id IS NOT NULL AND NOT m.is_historical AND m.created_at >= j.message_at)
    OR NOT EXISTS (SELECT 1 FROM public.ai_configs cfg WHERE cfg.account_id = j.account_id
      AND cfg.provider = 'bisup_support' AND cfg.is_active AND cfg.auto_reply_enabled)
    THEN RETURN false;
  END IF;

  UPDATE public.support_provider_jobs SET phase = 'sending', lease_until = clock_timestamp() + interval '90 seconds'
    WHERE id = p_job AND phase = 'processing' AND lease_until > clock_timestamp();
  IF NOT FOUND THEN RETURN false; END IF;
  UPDATE public.conversations SET ai_reply_count = ai_reply_count + 1 WHERE id = c.id AND NOT p_handoff AND NOT p_account_reply;
  RETURN true;
END $$;

CREATE FUNCTION public.flag_bisup_job(p_job uuid, p_code text)
RETURNS void LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE j public.support_provider_jobs%ROWTYPE;
BEGIN
  SELECT * INTO j FROM public.support_provider_jobs WHERE id = p_job;
  IF NOT FOUND THEN RETURN; END IF;
  PERFORM 1 FROM public.conversations WHERE id = j.conversation_id FOR UPDATE;
  UPDATE public.support_provider_jobs SET phase = 'review', issue_code = p_code, finished_at = clock_timestamp()
    WHERE id = p_job AND phase IN ('awaiting_flow','processing','sending')
      AND (p_code <> 'worker_lease_expired' OR lease_until <= clock_timestamp())
      AND (p_code <> 'flow_decision_review' OR (phase = 'awaiting_flow' AND available_at <= clock_timestamp()));
  IF NOT FOUND THEN RETURN; END IF;
  UPDATE public.support_provider_conversations SET status = 'review' WHERE conversation_id = j.conversation_id;
  UPDATE public.conversations SET ai_autoreply_disabled = true,
    ai_handoff_summary = COALESCE(ai_handoff_summary, 'Bisup Support needs staff review. Check the integration report before resuming.')
    WHERE id = j.conversation_id AND assigned_agent_id IS NULL
      AND EXISTS (SELECT 1 FROM public.ai_configs cfg WHERE cfg.account_id = j.account_id
        AND cfg.provider = 'bisup_support' AND cfg.is_active AND cfg.auto_reply_enabled);
END $$;

CREATE FUNCTION public.resolve_bisup_conversation(p_job uuid, p_close boolean)
RETURNS void LANGUAGE sql SECURITY INVOKER SET search_path = '' AS $$
  UPDATE public.conversations c SET ai_reply_count = 0,
    status = CASE WHEN p_close AND (c.last_inbound_at IS NULL OR c.last_inbound_at <= j.message_at)
      THEN 'closed' ELSE c.status END
  FROM public.support_provider_jobs j WHERE j.id = p_job AND j.conversation_id = c.id AND j.account_id = c.account_id
    AND j.provider_status = 'resolved' AND j.phase IN ('processing','sending')
    AND NOT c.ai_autoreply_disabled AND c.assigned_agent_id IS NULL
$$;

CREATE FUNCTION public.cancel_bisup_on_takeover()
RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
BEGIN
  IF (NEW.assigned_agent_id IS NOT NULL AND OLD.assigned_agent_id IS DISTINCT FROM NEW.assigned_agent_id)
    OR (NEW.ai_autoreply_disabled AND NOT OLD.ai_autoreply_disabled) THEN
    UPDATE public.support_provider_jobs SET phase = 'cancelled', issue_code = 'staff_takeover', finished_at = clock_timestamp()
      WHERE conversation_id = NEW.id AND phase IN ('awaiting_flow','queued');
  ELSIF NOT NEW.ai_autoreply_disabled AND OLD.ai_autoreply_disabled THEN
    UPDATE public.support_provider_conversations SET remote_id = NULL, status = 'open'
      WHERE conversation_id = NEW.id;
  END IF;
  RETURN NULL;
END $$;
-- RLS keeps the queue service-only, while the inbox can change conversation ownership.
ALTER FUNCTION public.cancel_bisup_on_takeover() SECURITY DEFINER;
CREATE TRIGGER cancel_bisup_on_takeover AFTER UPDATE OF assigned_agent_id, ai_autoreply_disabled
  ON public.conversations FOR EACH ROW EXECUTE FUNCTION public.cancel_bisup_on_takeover();

CREATE FUNCTION public.create_whmcs_challenge(p_account uuid, p_conversation uuid, p_hash text)
RETURNS boolean LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE c public.conversations%ROWTYPE;
BEGIN
  SELECT * INTO c FROM public.conversations WHERE id = p_conversation AND account_id = p_account FOR UPDATE;
  IF NOT FOUND OR c.channel_id IS NULL THEN RETURN false; END IF;
  UPDATE public.whmcs_verification_challenges SET revoked_at = now()
    WHERE conversation_id = c.id AND consumed_at IS NULL AND revoked_at IS NULL;
  INSERT INTO public.whmcs_verification_challenges
    (account_id, channel_id, conversation_id, token_hash, expires_at)
    VALUES (p_account, c.channel_id, c.id, p_hash, now() + interval '10 minutes');
  INSERT INTO public.support_security_audit(account_id,event) VALUES (p_account,'verification_requested');
  RETURN true;
END $$;

CREATE FUNCTION public.confirm_whmcs_challenge(p_account uuid, p_hash text, p_client text, p_scopes text[], p_expires timestamptz)
RETURNS boolean LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE ch public.whmcs_verification_challenges%ROWTYPE;
BEGIN
  SELECT * INTO ch FROM public.whmcs_verification_challenges WHERE account_id = p_account AND token_hash = p_hash;
  IF NOT FOUND THEN RETURN false; END IF;
  PERFORM 1 FROM public.conversations WHERE id = ch.conversation_id FOR UPDATE;
  UPDATE public.whmcs_verification_challenges SET consumed_at = clock_timestamp()
    WHERE id = ch.id AND consumed_at IS NULL AND revoked_at IS NULL AND expires_at > clock_timestamp();
  IF NOT FOUND THEN RETURN false; END IF;
  UPDATE public.whmcs_verified_sessions SET revoked_at = now() WHERE conversation_id = ch.conversation_id AND revoked_at IS NULL;
  UPDATE public.whmcs_action_requests SET state = 'cancelled', payload = NULL, intake_step = NULL
    WHERE conversation_id = ch.conversation_id AND state IN ('collecting', 'draft');
  INSERT INTO public.whmcs_verified_sessions (account_id, channel_id, conversation_id, client_id, scopes, expires_at)
    VALUES (ch.account_id, ch.channel_id, ch.conversation_id, p_client, p_scopes, LEAST(p_expires, now() + interval '8 hours'));
  INSERT INTO public.support_security_audit(account_id,event) VALUES (p_account,'verification_confirmed');
  RETURN true;
END $$;

CREATE FUNCTION public.revoke_whmcs_session(p_account uuid, p_conversation uuid)
RETURNS void LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
BEGIN
  PERFORM 1 FROM public.conversations WHERE id = p_conversation AND account_id = p_account FOR UPDATE;
  IF NOT FOUND THEN RETURN; END IF;
  UPDATE public.whmcs_verified_sessions SET revoked_at = now()
    WHERE conversation_id = p_conversation AND revoked_at IS NULL;
  UPDATE public.whmcs_verification_challenges SET revoked_at = now()
    WHERE conversation_id = p_conversation AND revoked_at IS NULL AND consumed_at IS NULL;
  UPDATE public.whmcs_action_requests SET state = 'cancelled', payload = NULL, intake_step = NULL
    WHERE conversation_id = p_conversation AND state IN ('collecting', 'draft');
  INSERT INTO public.support_security_audit(account_id,event) VALUES (p_account,'verification_revoked');
END $$;

DO $$
DECLARE fn regprocedure;
BEGIN
  FOREACH fn IN ARRAY ARRAY[
    'public.enqueue_bisup_support(uuid,uuid,text)'::regprocedure,
    'public.claim_bisup_support(uuid)'::regprocedure,
    'public.record_bisup_response(uuid,text,text,text,integer,smallint)'::regprocedure,
    'public.begin_bisup_delivery(uuid,boolean,integer,boolean)'::regprocedure,
    'public.flag_bisup_job(uuid,text)'::regprocedure,
    'public.resolve_bisup_conversation(uuid,boolean)'::regprocedure,
    'public.cancel_bisup_on_takeover()'::regprocedure,
    'public.create_whmcs_challenge(uuid,uuid,text)'::regprocedure,
    'public.confirm_whmcs_challenge(uuid,text,text,text[],timestamptz)'::regprocedure,
    'public.revoke_whmcs_session(uuid,uuid)'::regprocedure
  ] LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon, authenticated', fn);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO service_role', fn);
  END LOOP;
END $$;
NOTIFY pgrst, 'reload schema';
COMMIT;
