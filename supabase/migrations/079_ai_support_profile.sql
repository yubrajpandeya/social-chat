-- Workspace settings, auditable AI handoffs, and atomic member routing.
BEGIN;
ALTER TABLE public.ai_configs
  ADD COLUMN IF NOT EXISTS support_profile jsonb NOT NULL DEFAULT '{}'::jsonb;

CREATE TABLE IF NOT EXISTS public.ai_handoff_activity (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  conversation_id uuid NOT NULL REFERENCES public.conversations(id) ON DELETE CASCADE,
  department text NOT NULL CHECK (department IN ('technical', 'billing', 'sales', 'general')),
  target_name text,
  assigned_agent_id uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_ai_handoff_activity_conversation
  ON public.ai_handoff_activity (conversation_id, created_at DESC);

ALTER TABLE public.ai_handoff_activity ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS ai_handoff_activity_read ON public.ai_handoff_activity;
CREATE POLICY ai_handoff_activity_read ON public.ai_handoff_activity FOR SELECT TO authenticated
  USING (EXISTS (SELECT 1 FROM public.conversations c WHERE c.id = conversation_id AND public.is_account_member(c.account_id, 'agent')));
GRANT SELECT ON public.ai_handoff_activity TO authenticated;
GRANT SELECT, INSERT ON public.ai_handoff_activity TO service_role;
REVOKE INSERT, UPDATE, DELETE ON public.ai_handoff_activity FROM authenticated;

ALTER TABLE public.notifications DROP CONSTRAINT IF EXISTS notifications_type_check;
ALTER TABLE public.notifications ADD CONSTRAINT notifications_type_check
  CHECK (type IN ('conversation_assigned', 'ai_support_handoff'));

-- A generation already in flight may finish after another worker routes the thread.
CREATE OR REPLACE FUNCTION public.claim_ai_reply_slot(conversation_id uuid, max_replies integer)
RETURNS boolean LANGUAGE sql SECURITY DEFINER SET search_path = public AS $$
  WITH claimed AS (
    UPDATE public.conversations SET ai_reply_count = ai_reply_count + 1
    WHERE id = conversation_id AND ai_reply_count < max_replies
      AND NOT ai_autoreply_disabled AND assigned_agent_id IS NULL
    RETURNING 1
  )
  SELECT EXISTS (SELECT 1 FROM claimed);
$$;

CREATE OR REPLACE FUNCTION public.apply_ai_support_handoff(
  p_account_id uuid,
  p_conversation_id uuid,
  p_department text,
  p_target_name text,
  p_members uuid[],
  p_summary text,
  p_inbound_message_id text
)
RETURNS text LANGUAGE plpgsql SECURITY INVOKER SET search_path = public AS $$
DECLARE
  v_conversation public.conversations%ROWTYPE;
  v_members uuid[];
  v_owner uuid;
  v_latest_message_id text;
BEGIN
  SELECT * INTO v_conversation FROM public.conversations
    WHERE id = p_conversation_id AND account_id = p_account_id FOR UPDATE;
  IF NOT FOUND OR v_conversation.ai_autoreply_disabled OR v_conversation.assigned_agent_id IS NOT NULL THEN
    RETURN 'skipped';
  END IF;

  IF p_inbound_message_id IS NOT NULL THEN
    SELECT message_id INTO v_latest_message_id FROM public.messages
      WHERE conversation_id = p_conversation_id AND sender_type = 'customer'
      ORDER BY created_at DESC, id DESC LIMIT 1;
    IF v_latest_message_id IS DISTINCT FROM p_inbound_message_id THEN RETURN 'skipped'; END IF;
  END IF;

  SELECT array_agg(member_id ORDER BY ordinal) INTO v_members
  FROM (
    SELECT p.user_id AS member_id, requested.ordinal
    FROM unnest(p_members) WITH ORDINALITY AS requested(member_id, ordinal)
    JOIN public.profiles p ON p.user_id = requested.member_id
    WHERE p.account_id = p_account_id AND p.account_role IN ('agent', 'admin', 'owner')
    FOR SHARE OF p
  ) members;
  IF (p_target_name IS NOT NULL OR cardinality(p_members) > 0) AND v_members IS NULL THEN
    RETURN 'unavailable';
  END IF;
  v_owner := v_members[1];

  UPDATE public.conversations
    SET assigned_agent_id = v_owner, ai_autoreply_disabled = true, ai_handoff_summary = p_summary
    WHERE id = p_conversation_id AND account_id = p_account_id;

  INSERT INTO public.ai_handoff_activity (conversation_id, department, target_name, assigned_agent_id)
    VALUES (p_conversation_id, p_department, p_target_name, v_owner);

  -- Reuse the owner's assignment event when available and notify the rest of the roster.
  INSERT INTO public.notifications (account_id, user_id, conversation_id, contact_id, type, title, body)
    SELECT DISTINCT p_account_id, member_id, p_conversation_id, v_conversation.contact_id,
      'ai_support_handoff', 'AI support handoff', p_target_name
    FROM unnest(v_members) AS recipients(member_id)
    WHERE member_id <> v_owner OR NOT EXISTS (
      SELECT 1 FROM public.notifications n WHERE n.conversation_id = p_conversation_id
        AND n.user_id = v_owner AND n.type = 'conversation_assigned' AND n.created_at >= transaction_timestamp()
    );

  RETURN 'applied';
END;
$$;

REVOKE ALL ON FUNCTION public.apply_ai_support_handoff(uuid, uuid, text, text, uuid[], text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.apply_ai_support_handoff(uuid, uuid, text, text, uuid[], text, text) TO service_role;
NOTIFY pgrst, 'reload schema';
COMMIT;
