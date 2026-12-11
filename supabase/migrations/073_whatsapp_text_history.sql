BEGIN;

ALTER TABLE public.messages ADD COLUMN is_historical boolean NOT NULL DEFAULT false;

CREATE FUNCTION public.guard_history_message() RETURNS trigger
LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  IF current_user IN ('authenticated', 'anon') AND
    (NEW.is_historical OR NEW.message_id LIKE 'history:%') THEN
    RAISE EXCEPTION 'Historical messages can only be imported by the server' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.guard_history_message() FROM PUBLIC, anon, authenticated;
CREATE TRIGGER guard_history_message BEFORE INSERT ON public.messages
  FOR EACH ROW EXECUTE FUNCTION public.guard_history_message();

CREATE FUNCTION public.import_whatsapp_history(
  p_account_id uuid, p_conversation_id uuid, p_messages jsonb, p_preview boolean DEFAULT false
) RETURNS integer
LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
  locked_id uuid;
  inserted integer;
  latest_text text;
  latest_at timestamptz;
BEGIN
  SELECT c.id INTO STRICT locked_id
  FROM public.conversations c JOIN public.channels ch
    ON ch.id = c.channel_id AND ch.account_id = c.account_id
  WHERE c.id = p_conversation_id AND c.account_id = p_account_id AND ch.kind = 'whatsapp'
  FOR UPDATE OF c;

  IF p_messages IS NULL OR jsonb_typeof(p_messages) <> 'array' THEN
    RAISE EXCEPTION 'Invalid archive messages' USING ERRCODE = '22023';
  END IF;
  IF jsonb_array_length(p_messages) NOT BETWEEN 1 AND 5000 THEN
    RAISE EXCEPTION 'Import requires between one and 5,000 messages' USING ERRCODE = '22023';
  END IF;
  IF EXISTS (
    SELECT 1 FROM jsonb_to_recordset(p_messages) AS m(id text, sender text, "timestamp" timestamptz, text text)
    WHERE m.id IS NULL OR m.id !~ '^history:[0-9a-f]{64}:[1-9][0-9]*$'
      OR m.sender IS NULL OR m.sender NOT IN ('customer', 'agent')
      OR m."timestamp" IS NULL OR m."timestamp" > now() + interval '5 minutes'
      OR m.text IS NULL OR length(trim(m.text)) = 0
  ) THEN
    RAISE EXCEPTION 'Invalid archive message fields' USING ERRCODE = '22023';
  END IF;
  IF p_preview THEN
    SELECT count(*) INTO inserted
    FROM jsonb_to_recordset(p_messages) AS candidate(id text)
    WHERE NOT EXISTS (
      SELECT 1 FROM public.messages m WHERE m.conversation_id = locked_id AND m.message_id = candidate.id
    );
    RETURN inserted;
  END IF;

  WITH stored AS (
    INSERT INTO public.messages (
      conversation_id, sender_type, content_type, content_text, message_id, status, created_at, is_historical
    )
    SELECT locked_id, m.sender, 'text', m.text, m.id,
      CASE WHEN m.sender = 'customer' THEN 'delivered' ELSE 'sent' END, m."timestamp", true
    FROM jsonb_to_recordset(p_messages) AS m(id text, sender text, "timestamp" timestamptz, text text)
    ON CONFLICT (conversation_id, message_id) DO NOTHING
    RETURNING message_id, content_text, created_at
  ), activity AS (
    SELECT s.content_text, s.created_at, count(*) OVER () AS inserted_count
    FROM stored s ORDER BY s.created_at DESC, s.message_id DESC LIMIT 1
  )
  SELECT inserted_count, content_text, created_at INTO inserted, latest_text, latest_at FROM activity;
  -- A historical import can populate an empty preview. Live activity and
  -- unread counters are controlled exclusively by normal channel traffic.
  IF inserted IS NULL THEN RETURN 0; END IF;
  UPDATE public.conversations SET last_message_at = latest_at, last_message_text = latest_text
  WHERE id = locked_id AND last_message_at IS NULL;
  RETURN inserted;
END;
$$;
REVOKE ALL ON FUNCTION public.import_whatsapp_history(uuid,uuid,jsonb,boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.import_whatsapp_history(uuid,uuid,jsonb,boolean) TO service_role;

-- Recompute live timestamps only from live rows, including when a
-- previously successful outbound transitions to failed.
CREATE OR REPLACE FUNCTION public.track_conversation_message_times()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF NEW.is_historical THEN RETURN NULL; END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.sender_type = 'customer' THEN
      UPDATE public.conversations
      SET last_inbound_at = GREATEST(last_inbound_at, NEW.created_at)
      WHERE id = NEW.conversation_id;
    ELSIF (NEW.sender_type = 'agent' OR NEW.ai_generated) AND NEW.status IS DISTINCT FROM 'failed' THEN
      UPDATE public.conversations
      SET last_reply_at = GREATEST(last_reply_at, NEW.created_at)
      WHERE id = NEW.conversation_id;
    END IF;
  ELSIF NEW.status = 'failed'
    AND OLD.status IS DISTINCT FROM 'failed'
    AND (NEW.sender_type = 'agent' OR NEW.ai_generated) THEN
    UPDATE public.conversations
    SET last_reply_at = (
      SELECT max(m.created_at)
      FROM public.messages m
      WHERE m.conversation_id = NEW.conversation_id
        AND (m.sender_type = 'agent' OR m.ai_generated)
        AND m.status <> 'failed'
        AND NOT m.is_historical
    )
    WHERE id = NEW.conversation_id;
  END IF;
  RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION public.channel_activity_report(
  p_account_id uuid, p_start timestamptz, p_end timestamptz, p_channel_id uuid DEFAULT NULL,
  p_agent_id uuid DEFAULT NULL
) RETURNS TABLE (
  channel_id uuid, channel_name text, new_conversations bigint, resolved_conversations bigint,
  inbound_messages bigint, outbound_messages bigint, failed_outbound bigint,
  average_first_reply_seconds numeric, average_resolution_seconds numeric
)
LANGUAGE plpgsql STABLE SET search_path = '' AS $$
BEGIN
  IF p_start IS NULL OR p_end IS NULL OR p_start >= p_end OR p_end - p_start > interval '366 days' THEN
    RAISE EXCEPTION 'Invalid reporting period' USING ERRCODE = '22023';
  END IF;
  IF NOT public.is_account_member(p_account_id) THEN
    RAISE EXCEPTION 'Workspace access required' USING ERRCODE = '42501';
  END IF;

  RETURN QUERY WITH scoped AS (
    SELECT c.id, c.channel_id, c.created_at, c.closed_at, c.first_inbound_at
    FROM public.conversations c
    WHERE c.account_id = p_account_id
      AND (p_channel_id IS NULL OR c.channel_id = p_channel_id)
      AND (p_agent_id IS NULL OR c.assigned_agent_id = p_agent_id)
  ), messages_by_channel AS (
    SELECT c.channel_id,
      count(*) FILTER (WHERE m.sender_type = 'customer') AS inbound,
      count(*) FILTER (WHERE m.sender_type IN ('agent', 'bot')) AS outbound,
      count(*) FILTER (WHERE m.sender_type IN ('agent', 'bot') AND m.status = 'failed') AS failed
    FROM scoped c JOIN public.messages m ON m.conversation_id = c.id
    WHERE NOT m.is_historical AND m.created_at >= p_start AND m.created_at < p_end
    GROUP BY c.channel_id
  ), conversations_by_channel AS (
    SELECT c.channel_id,
      count(*) FILTER (WHERE c.created_at >= p_start AND c.created_at < p_end) AS opened,
      count(*) FILTER (WHERE c.closed_at >= p_start AND c.closed_at < p_end) AS closed,
      avg(extract(epoch FROM (r.created_at - c.first_inbound_at))) AS first_reply,
      avg(extract(epoch FROM (c.closed_at - c.created_at)))
        FILTER (WHERE c.closed_at >= p_start AND c.closed_at < p_end) AS resolution
    FROM scoped c
    LEFT JOIN LATERAL (
      SELECT m.created_at FROM public.messages m
      WHERE m.conversation_id = c.id AND m.sender_type = 'agent' AND NOT m.is_historical AND m.status <> 'failed'
        AND m.created_at >= c.first_inbound_at AND m.created_at < p_end
      ORDER BY m.created_at LIMIT 1
    ) r ON c.first_inbound_at >= p_start AND c.first_inbound_at < p_end
    GROUP BY c.channel_id
  )
  SELECT c.channel_id, COALESCE(ch.name, 'Unassigned channel'),
    c.opened, c.closed, COALESCE(m.inbound, 0), COALESCE(m.outbound, 0), COALESCE(m.failed, 0),
    round(c.first_reply, 1), round(c.resolution, 1)
  FROM conversations_by_channel c
  LEFT JOIN messages_by_channel m ON m.channel_id IS NOT DISTINCT FROM c.channel_id
  LEFT JOIN public.channels ch ON ch.id = c.channel_id AND ch.account_id = p_account_id
  WHERE c.opened > 0 OR c.closed > 0 OR m.inbound > 0 OR m.outbound > 0
  ORDER BY COALESCE(ch.name, 'Unassigned channel'), c.channel_id;
END;
$$;
NOTIFY pgrst, 'reload schema';
COMMIT;
