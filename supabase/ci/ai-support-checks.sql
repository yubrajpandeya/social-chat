BEGIN;

INSERT INTO auth.users (id, email) VALUES
  ('a9000000-0000-4000-8000-000000000001', 'ai-owner@ci.test'),
  ('a9000000-0000-4000-8000-000000000002', 'ai-roster@ci.test'),
  ('a9000000-0000-4000-8000-000000000003', 'ai-other@ci.test');

DO $$
DECLARE
  owner_id constant uuid := 'a9000000-0000-4000-8000-000000000001';
  roster_id constant uuid := 'a9000000-0000-4000-8000-000000000002';
  other_id constant uuid := 'a9000000-0000-4000-8000-000000000003';
  contact constant uuid := 'a9000000-0000-4000-8000-000000000004';
  thread constant uuid := 'a9000000-0000-4000-8000-000000000005';
  account uuid;
  other_account uuid;
  result text;
BEGIN
  SELECT account_id INTO STRICT account FROM profiles WHERE user_id = owner_id;
  SELECT account_id INTO STRICT other_account FROM profiles WHERE user_id = other_id;
  UPDATE profiles SET account_id = account, account_role = 'agent' WHERE user_id = roster_id;
  INSERT INTO contacts (id, user_id, account_id, phone) VALUES (contact, owner_id, account, '15550000093');
  INSERT INTO conversations (id, user_id, account_id, contact_id) VALUES (thread, owner_id, account, contact);
  INSERT INTO messages (conversation_id, sender_type, content_text, message_id)
    VALUES (thread, 'customer', 'Can I speak to technical support?', 'handoff-latest');

  IF has_function_privilege('authenticated', 'public.apply_ai_support_handoff(uuid,uuid,text,text,uuid[],text,text)', 'EXECUTE')
    OR NOT has_function_privilege('service_role', 'public.apply_ai_support_handoff(uuid,uuid,text,text,uuid[],text,text)', 'EXECUTE') THEN
    RAISE EXCEPTION 'AI routing RPC grants are incorrect';
  END IF;
  result := public.apply_ai_support_handoff(other_account, thread, 'technical', 'Senior', ARRAY[other_id], 'summary', 'handoff-latest');
  IF result <> 'skipped' THEN RAISE EXCEPTION 'cross-workspace conversation was routable'; END IF;
  result := public.apply_ai_support_handoff(account, thread, 'technical', 'Senior', ARRAY[other_id], 'summary', 'handoff-latest');
  IF result <> 'unavailable' OR EXISTS (SELECT 1 FROM conversations WHERE id = thread AND ai_autoreply_disabled) THEN
    RAISE EXCEPTION 'failed team assignment paused the bot or used a cross-workspace member';
  END IF;
  result := public.apply_ai_support_handoff(account, thread, 'technical', 'Senior', ARRAY[owner_id], 'summary', 'stale');
  IF result <> 'skipped' THEN RAISE EXCEPTION 'stale AI handoff was applied'; END IF;
  result := public.apply_ai_support_handoff(account, thread, 'technical', 'Senior', ARRAY[owner_id, roster_id, other_id], 'summary', 'handoff-latest');
  IF result <> 'applied' OR NOT EXISTS (
    SELECT 1 FROM conversations WHERE id = thread AND ai_autoreply_disabled AND assigned_agent_id = owner_id AND ai_handoff_summary = 'summary'
  ) THEN RAISE EXCEPTION 'successful transfer did not atomically pause and assign'; END IF;
  IF (SELECT count(*) FROM ai_handoff_activity WHERE conversation_id = thread AND department = 'technical') <> 1
    OR (SELECT count(*) FROM notifications WHERE conversation_id = thread AND user_id IN (owner_id, roster_id)) <> 2
    OR EXISTS (SELECT 1 FROM notifications WHERE conversation_id = thread AND user_id = other_id) THEN
    RAISE EXCEPTION 'handoff activity or roster notifications were incorrect';
  END IF;
  IF public.claim_ai_reply_slot(thread, 5) THEN RAISE EXCEPTION 'AI claimed a slot after handoff'; END IF;
  result := public.apply_ai_support_handoff(account, thread, 'technical', 'Senior', ARRAY[owner_id], 'summary', 'handoff-latest');
  IF result <> 'skipped' THEN RAISE EXCEPTION 'retry repeated the handoff'; END IF;
END;
$$;

SELECT set_config('request.jwt.claims', '{"sub":"a9000000-0000-4000-8000-000000000003","role":"authenticated"}', true);
SET LOCAL ROLE authenticated;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM public.ai_handoff_activity WHERE conversation_id = 'a9000000-0000-4000-8000-000000000005') THEN
    RAISE EXCEPTION 'handoff activity leaked across workspaces';
  END IF;
END; $$;
ROLLBACK;
