BEGIN;

CREATE FUNCTION public.start_whmcs_ticket_intake(p_account uuid, p_conversation uuid, p_session uuid)
RETURNS uuid LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE request_id uuid;
BEGIN
  PERFORM 1 FROM public.conversations
    WHERE id = p_conversation AND account_id = p_account AND NOT ai_autoreply_disabled AND assigned_agent_id IS NULL
    FOR UPDATE;
  IF NOT FOUND OR NOT EXISTS (
    SELECT 1 FROM public.whmcs_verified_sessions s
    WHERE s.id = p_session AND s.conversation_id = p_conversation AND s.account_id = p_account
      AND s.revoked_at IS NULL AND s.expires_at > clock_timestamp() AND 'ticket.create' = ANY(s.scopes)
  ) THEN RETURN NULL; END IF;

  UPDATE public.whmcs_action_requests SET state = 'cancelled', payload = NULL, intake_step = NULL
    WHERE conversation_id = p_conversation AND state IN ('collecting','draft') AND expires_at <= clock_timestamp();

  INSERT INTO public.whmcs_action_requests (conversation_id, session_id, action, state, intake_step, payload)
    VALUES (p_conversation, p_session, 'ticket.create', 'collecting', 'subject', '{}'::jsonb)
    ON CONFLICT DO NOTHING RETURNING id INTO request_id;
  RETURN request_id;
END $$;

CREATE FUNCTION public.advance_whmcs_ticket_intake(
  p_account uuid, p_conversation uuid, p_request uuid, p_step text, p_next text, p_payload jsonb
)
RETURNS boolean LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
BEGIN
  IF NOT COALESCE((p_step = 'subject' AND p_next = 'description') OR
    (p_step = 'description' AND p_next = 'department') OR
    (p_step = 'department' AND (p_next = 'service' OR p_next IS NULL)) OR
    (p_step = 'service' AND p_next IS NULL), false) THEN RETURN false; END IF;

  PERFORM 1 FROM public.conversations
    WHERE id = p_conversation AND account_id = p_account AND NOT ai_autoreply_disabled AND assigned_agent_id IS NULL
    FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;

  UPDATE public.whmcs_action_requests ar
  SET state = CASE WHEN p_next IS NULL THEN 'draft' ELSE 'collecting' END,
      intake_step = p_next,
      payload = p_payload,
      expires_at = CASE WHEN p_next IS NULL THEN clock_timestamp() + interval '15 minutes' ELSE ar.expires_at END
  FROM public.whmcs_verified_sessions s
  WHERE ar.id = p_request AND ar.conversation_id = p_conversation
    AND ar.action = 'ticket.create' AND ar.state = 'collecting' AND ar.intake_step = p_step
    AND ar.expires_at > clock_timestamp()
    AND ar.session_id = s.id AND s.account_id = p_account AND s.revoked_at IS NULL
    AND s.expires_at > clock_timestamp() AND 'ticket.create' = ANY(s.scopes);
  RETURN FOUND;
END $$;

CREATE FUNCTION public.cancel_whmcs_ticket_draft(p_account uuid, p_conversation uuid, p_session uuid)
RETURNS boolean LANGUAGE sql SECURITY INVOKER SET search_path = '' AS $$
  WITH cancelled AS (
    UPDATE public.whmcs_action_requests ar SET state = 'cancelled', payload = NULL, intake_step = NULL
    FROM public.whmcs_verified_sessions s
    WHERE ar.conversation_id = p_conversation AND ar.session_id = p_session AND s.id = p_session
      AND s.account_id = p_account AND s.revoked_at IS NULL AND s.expires_at > clock_timestamp()
      AND ar.state IN ('collecting','draft')
    RETURNING ar.id
  )
  SELECT EXISTS (SELECT 1 FROM cancelled);
$$;

DO $$
DECLARE fn regprocedure;
BEGIN
  FOREACH fn IN ARRAY ARRAY[
    'public.start_whmcs_ticket_intake(uuid,uuid,uuid)'::regprocedure,
    'public.advance_whmcs_ticket_intake(uuid,uuid,uuid,text,text,jsonb)'::regprocedure,
    'public.cancel_whmcs_ticket_draft(uuid,uuid,uuid)'::regprocedure
  ] LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon, authenticated', fn);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO service_role', fn);
  END LOOP;
END $$;
NOTIFY pgrst, 'reload schema';
COMMIT;
