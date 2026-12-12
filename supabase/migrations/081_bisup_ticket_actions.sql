BEGIN;

CREATE FUNCTION public.stage_whmcs_ticket(p_account uuid, p_conversation uuid, p_session uuid, p_action text, p_payload jsonb)
RETURNS uuid LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE request_id uuid;
BEGIN
  PERFORM 1 FROM public.conversations WHERE id = p_conversation AND account_id = p_account FOR UPDATE;
  IF NOT FOUND OR NOT EXISTS (SELECT 1 FROM public.whmcs_verified_sessions
    WHERE id = p_session AND conversation_id = p_conversation AND account_id = p_account
      AND revoked_at IS NULL AND expires_at > clock_timestamp() AND p_action = ANY(scopes))
    THEN RETURN NULL;
  END IF;
  UPDATE public.whmcs_action_requests SET state = 'cancelled', payload = NULL, intake_step = NULL
    WHERE conversation_id = p_conversation AND state IN ('collecting', 'draft');
  IF EXISTS (SELECT 1 FROM public.whmcs_action_requests
       WHERE conversation_id = p_conversation AND state IN ('submitting','review')) THEN RETURN NULL; END IF;
  INSERT INTO public.whmcs_action_requests (conversation_id, session_id, action, payload)
    VALUES (p_conversation, p_session, p_action, p_payload) RETURNING id INTO request_id;
  RETURN request_id;
END $$;

CREATE FUNCTION public.claim_whmcs_ticket(p_account uuid, p_conversation uuid, p_request uuid, p_inbound uuid,
    p_automated boolean)
RETURNS SETOF public.whmcs_action_requests LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE c public.conversations%ROWTYPE;
BEGIN
  SELECT * INTO c FROM public.conversations WHERE id = p_conversation AND account_id = p_account FOR UPDATE;
  IF NOT FOUND OR (p_automated AND (c.ai_autoreply_disabled OR c.assigned_agent_id IS NOT NULL)) THEN RETURN; END IF;
  RETURN QUERY UPDATE public.whmcs_action_requests ar SET state = 'submitting', inbound_confirmation_id = p_inbound
    FROM public.whmcs_verified_sessions s, public.messages m
    WHERE ar.id = p_request AND ar.conversation_id = c.id AND ar.session_id = s.id AND s.account_id = p_account
      AND s.revoked_at IS NULL AND s.expires_at > clock_timestamp() AND ar.action = ANY(s.scopes)
      AND ar.state = 'draft' AND ar.expires_at > clock_timestamp()
      AND m.id = p_inbound AND m.conversation_id = c.id AND m.created_at >= date_trunc('second', ar.created_at)
      AND m.content_type = 'text' AND NOT m.is_historical AND m.meta_deleted_at IS NULL AND m.sender_type = 'customer'
      AND lower(btrim(m.content_text)) = 'confirm ' || ar.id::text
    RETURNING ar.*;
END $$;

CREATE FUNCTION public.finish_whmcs_ticket(p_request uuid, p_ticket_id text, p_number text)
RETURNS void LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE workspace uuid;
BEGIN
  UPDATE public.whmcs_action_requests ar
    SET state = CASE WHEN p_ticket_id IS NULL THEN 'review' ELSE 'confirmed' END, payload = NULL
    FROM public.whmcs_verified_sessions s
    WHERE ar.id = p_request AND s.id = ar.session_id AND ar.state = 'submitting'
    RETURNING s.account_id INTO workspace;
  IF NOT FOUND THEN RETURN; END IF;
  IF p_ticket_id IS NOT NULL THEN
    INSERT INTO public.whmcs_ticket_links (request_id, ticket_id, ticket_number)
      VALUES (p_request, p_ticket_id, p_number);
  END IF;
  INSERT INTO public.support_security_audit (account_id, event)
    VALUES (workspace, CASE WHEN p_ticket_id IS NULL THEN 'ticket_review_required' ELSE 'ticket_confirmed' END);
END $$;

CREATE FUNCTION public.finish_bisup_whatsapp_flow(p_account uuid, p_conversation uuid, p_message uuid)
RETURNS void LANGUAGE sql SECURITY INVOKER SET search_path = '' AS $$
  UPDATE public.support_provider_jobs SET phase = 'cancelled', issue_code = 'flow_consumed', finished_at = clock_timestamp()
    WHERE account_id = p_account AND conversation_id = p_conversation AND message_id = p_message AND phase = 'awaiting_flow'
$$;

-- Persist live work with the inbox message. WhatsApp work waits for its
-- flow and automation decisions before it can become available to the worker.
CREATE FUNCTION public.queue_live_bisup_message()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE c record;
BEGIN
  IF NEW.sender_type = 'customer' AND NEW.content_type = 'text' AND NOT NEW.is_historical
      AND NEW.message_id IS NOT NULL AND length(btrim(NEW.content_text)) > 0
      AND NEW.content_text NOT LIKE '[Unsupported message type:%' THEN
    SELECT conv.account_id, ch.kind, ch.id AS channel_id INTO c
      FROM public.conversations conv JOIN public.channels ch ON ch.id = conv.channel_id
      WHERE conv.id = NEW.conversation_id AND ch.connected AND NOT conv.ai_autoreply_disabled AND conv.assigned_agent_id IS NULL
        AND ch.kind IN ('whatsapp','messenger','instagram','telegram','website_chat');
    IF NOT FOUND THEN RETURN NULL; END IF;
    IF EXISTS (SELECT 1 FROM public.ai_configs cfg
      WHERE cfg.account_id = c.account_id AND cfg.provider = 'bisup_support' AND cfg.is_active AND cfg.auto_reply_enabled
        AND (c.kind = 'whatsapp' OR COALESCE((cfg.support_profile -> 'autoReplyChannels') ? c.kind, false))) THEN
      IF c.kind = 'whatsapp' THEN
        IF NEW.message_id LIKE 'wamid.%' AND NOT EXISTS (SELECT 1 FROM public.automations a
          WHERE a.account_id = c.account_id AND a.is_active AND a.trigger_type IN ('new_message_received','keyword_match'))
          AND lower(btrim(NEW.content_text)) !~ '^/feedback([[:space:]]|$)' THEN
          INSERT INTO public.support_provider_jobs (account_id, channel_id, conversation_id, message_id, message_at, phase, available_at)
            VALUES (c.account_id, c.channel_id, NEW.conversation_id, NEW.id, NEW.created_at, 'awaiting_flow', clock_timestamp() + interval '5 minutes')
            ON CONFLICT (message_id) DO NOTHING;
        END IF;
      ELSE
        PERFORM public.enqueue_bisup_support(c.account_id, NEW.conversation_id, NEW.message_id);
      END IF;
    END IF;
  ELSIF NEW.sender_type = 'agent' AND NEW.sender_id IS NOT NULL AND NOT NEW.is_historical THEN
    UPDATE public.conversations conv SET ai_autoreply_disabled = true
    WHERE conv.id = NEW.conversation_id AND NOT conv.ai_autoreply_disabled
      AND EXISTS (SELECT 1 FROM public.ai_configs cfg WHERE cfg.account_id = conv.account_id
        AND cfg.provider = 'bisup_support' AND cfg.is_active AND cfg.auto_reply_enabled);
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER queue_live_bisup_message AFTER INSERT ON public.messages
  FOR EACH ROW EXECUTE FUNCTION public.queue_live_bisup_message();

DO $$
DECLARE fn regprocedure;
BEGIN
  FOREACH fn IN ARRAY ARRAY[
    'public.stage_whmcs_ticket(uuid,uuid,uuid,text,jsonb)'::regprocedure,
    'public.claim_whmcs_ticket(uuid,uuid,uuid,uuid,boolean)'::regprocedure,
    'public.finish_whmcs_ticket(uuid,text,text)'::regprocedure,
    'public.finish_bisup_whatsapp_flow(uuid,uuid,uuid)'::regprocedure,
    'public.queue_live_bisup_message()'::regprocedure
  ] LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon, authenticated', fn);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO service_role', fn);
  END LOOP;
END $$;
NOTIFY pgrst, 'reload schema';
COMMIT;
