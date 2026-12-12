BEGIN;

ALTER TABLE public.support_provider_jobs ADD COLUMN provider_attempted boolean NOT NULL DEFAULT false;
ALTER TABLE public.support_provider_jobs ADD COLUMN delivered_at timestamptz;

CREATE TABLE public.bisup_provider_requests (
  account_id uuid NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  requested_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX bisup_provider_requests_recent ON public.bisup_provider_requests(account_id, requested_at);

CREATE TABLE public.bisup_customer_feedback (
  job_id uuid PRIMARY KEY REFERENCES public.support_provider_jobs(id) ON DELETE CASCADE,
  rating smallint NOT NULL CHECK (rating BETWEEN 1 AND 5),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE TABLE public.bisup_language_reviews (
  account_id uuid NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  review_id uuid PRIMARY KEY,
  language text NOT NULL CHECK (language IN ('en','ne','roman-ne','mixed')),
  passed boolean NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX bisup_language_review_report ON public.bisup_language_reviews(account_id, created_at);

DO $$
DECLARE tbl text;
BEGIN
  FOREACH tbl IN ARRAY ARRAY['bisup_provider_requests','bisup_customer_feedback','bisup_language_reviews'] LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', tbl);
    EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC, anon, authenticated', tbl);
    EXECUTE format('GRANT ALL ON TABLE public.%I TO service_role', tbl);
  END LOOP;
END $$;

CREATE FUNCTION public.reserve_bisup_request(p_account uuid, p_per_minute integer)
RETURNS boolean LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE cutoff timestamptz;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('bisup-budget:' || p_account::text, 0));
  cutoff := clock_timestamp() - interval '60 seconds';
  DELETE FROM public.bisup_provider_requests WHERE account_id = p_account AND requested_at <= cutoff;
  IF (SELECT count(*) FROM public.bisup_provider_requests WHERE account_id = p_account) >= greatest(1, least(600, p_per_minute)) THEN RETURN false; END IF;
  INSERT INTO public.bisup_provider_requests (account_id) VALUES (p_account);
  RETURN true;
END $$;

CREATE FUNCTION public.collect_bisup_feedback()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE rated_job uuid;
BEGIN
  IF NEW.sender_type = 'customer' AND NEW.content_type = 'text' AND NOT NEW.is_historical
    AND lower(btrim(NEW.content_text)) ~ '^/feedback [1-5]$' THEN
    SELECT j.id INTO rated_job FROM public.support_provider_jobs j
      WHERE j.conversation_id = NEW.conversation_id AND j.delivered_at <= clock_timestamp()
        AND j.delivered_at >= clock_timestamp() - interval '7 days'
      ORDER BY j.delivered_at DESC LIMIT 1;
    IF rated_job IS NOT NULL THEN
      INSERT INTO public.bisup_customer_feedback(job_id, rating) VALUES (rated_job, right(btrim(NEW.content_text),1)::smallint)
        ON CONFLICT (job_id) DO NOTHING;
    END IF;
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER collect_bisup_feedback AFTER INSERT ON public.messages FOR EACH ROW
  EXECUTE FUNCTION public.collect_bisup_feedback();

CREATE FUNCTION public.expire_bisup_ticket_requests(p_account uuid)
RETURNS void LANGUAGE sql SECURITY INVOKER SET search_path = '' AS $$
  UPDATE public.whmcs_action_requests ar SET state = 'cancelled', payload = NULL, intake_step = NULL
    FROM public.whmcs_verified_sessions s WHERE ar.session_id = s.id AND s.account_id = p_account
      AND ar.state IN ('collecting', 'draft') AND ar.expires_at <= clock_timestamp();
  WITH overdue AS (
    UPDATE public.whmcs_action_requests ar SET state = 'review', payload = NULL
      FROM public.whmcs_verified_sessions s WHERE ar.session_id = s.id AND s.account_id = p_account
        AND ar.state = 'submitting' AND ar.expires_at <= clock_timestamp() - interval '5 minutes' RETURNING ar.id
  )
  INSERT INTO public.support_security_audit(account_id,event) SELECT p_account,'ticket_review_required' FROM overdue;
$$;

CREATE FUNCTION public.bisup_support_report(p_account uuid, p_since timestamptz)
RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path = '' AS $$
  SELECT jsonb_build_object(
    'workerHeartbeat', (SELECT heartbeat_at FROM public.support_worker_health WHERE workspace_id = p_account),
    'jobs', (SELECT jsonb_build_object(
      'responses', count(*) FILTER (WHERE phase = 'done' AND provider_status IS NOT NULL),
      'delivered', count(*) FILTER (WHERE delivered_at IS NOT NULL),
      'apiFailures', count(*) FILTER (WHERE provider_attempted AND provider_status IS NULL AND phase = 'review'),
      'needsReview', count(*) FILTER (WHERE phase = 'review'),
      'queued', count(*) FILTER (WHERE phase IN ('awaiting_flow','queued')),
      'avgLatencyMs', round(avg(provider_latency_ms)),
      'p95LatencyMs', percentile_disc(0.95) WITHIN GROUP (ORDER BY provider_latency_ms) FILTER (WHERE provider_latency_ms IS NOT NULL),
      'withSources', count(*) FILTER (WHERE source_count > 0),
      'handoffRequested', count(*) FILTER (WHERE provider_status = 'handoff'),
      'handoffRouted', count(*) FILTER (WHERE handoff_routed))
      FROM public.support_provider_jobs WHERE account_id = p_account AND created_at >= p_since),
    'customerFeedback', (SELECT jsonb_build_object('count',count(*),'average',round(avg(f.rating),2))
      FROM public.bisup_customer_feedback f JOIN public.support_provider_jobs j ON j.id = f.job_id
      WHERE j.account_id = p_account AND f.created_at >= p_since),
    'language', (SELECT coalesce(jsonb_object_agg(language, jsonb_build_object('reviews', reviewed, 'passed', passed)), '{}'::jsonb)
      FROM (SELECT language, count(*) reviewed, count(*) FILTER (WHERE passed) passed
        FROM public.bisup_language_reviews WHERE account_id = p_account AND created_at >= p_since GROUP BY language) l),
    'events', (SELECT coalesce(jsonb_object_agg(event, events), '{}'::jsonb)
      FROM (SELECT event,count(*) events FROM public.support_security_audit
        WHERE account_id = p_account AND created_at >= p_since GROUP BY event) a)
  )
$$;

DO $$
DECLARE fn regprocedure;
BEGIN
  FOREACH fn IN ARRAY ARRAY['public.reserve_bisup_request(uuid,integer)'::regprocedure,
    'public.collect_bisup_feedback()'::regprocedure,'public.bisup_support_report(uuid,timestamptz)'::regprocedure,
    'public.expire_bisup_ticket_requests(uuid)'::regprocedure]
  LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon, authenticated', fn);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO service_role', fn);
  END LOOP;
END $$;
NOTIFY pgrst, 'reload schema';
COMMIT;
