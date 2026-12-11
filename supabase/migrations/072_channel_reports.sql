BEGIN;

CREATE FUNCTION public.channel_activity_report(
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
    WHERE m.created_at >= p_start AND m.created_at < p_end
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
      WHERE m.conversation_id = c.id AND m.sender_type = 'agent' AND m.status <> 'failed'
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
REVOKE ALL ON FUNCTION public.channel_activity_report(uuid,timestamptz,timestamptz,uuid,uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.channel_activity_report(uuid,timestamptz,timestamptz,uuid,uuid) TO authenticated;
NOTIFY pgrst, 'reload schema';
COMMIT;
