-- Run only on a disposable Supabase database after migrations. Fixtures roll back.
BEGIN;
DO $$
DECLARE
  user_a uuid := gen_random_uuid();
  user_b uuid := gen_random_uuid();
  a uuid;
  b uuid;
  ch uuid;
  other_ch uuid;
  thread uuid;
  other_thread uuid;
  wa_channel uuid;
  wa_contact uuid;
  wa_thread uuid;
  wa_message uuid;
  first_job public.support_provider_jobs%ROWTYPE;
  second_job public.support_provider_jobs%ROWTYPE;
  pending_count int;
  grant_id uuid := gen_random_uuid();
  addon_job uuid;
  addon_lease uuid;
  manual_send uuid := gen_random_uuid();
  action_id uuid;
  wa_job uuid;
  inbound uuid;
  report jsonb;
BEGIN
  INSERT INTO auth.users(id, email, raw_user_meta_data)
    VALUES (user_a, 'bisup-db-a@example.test', '{}'::jsonb), (user_b, 'bisup-db-b@example.test', '{}'::jsonb);
  SELECT id INTO STRICT a FROM public.accounts WHERE owner_user_id = user_a;
  SELECT id INTO STRICT b FROM public.accounts WHERE owner_user_id = user_b;
  INSERT INTO public.channels(account_id,kind,external_id,name,connected)
    VALUES (a,'website_chat','test-a','Fixture chat',true) RETURNING id INTO ch;
  INSERT INTO public.channels(account_id,kind,external_id,name,connected)
    VALUES (b,'website_chat','test-b','Other chat',true) RETURNING id INTO other_ch;
  INSERT INTO public.ai_configs(account_id,provider,model,api_key,is_active,auto_reply_enabled,support_profile)
    VALUES (a,'bisup_support','bisup-support','',true,true,'{"autoReplyChannels":["website_chat"]}');

  ASSERT public.receive_channel_text(ch,'contact-a','Demo', 'live-1', 'First message', now() - interval '5 seconds');
  ASSERT public.receive_channel_text(ch,'contact-a','Demo', 'live-2', 'Second message', now() - interval '4 seconds');
  ASSERT NOT public.receive_channel_text(ch,'contact-a','Demo', 'live-2', 'Duplicate', now() - interval '4 seconds');
  ASSERT public.receive_channel_text(other_ch,'contact-b','Demo', 'other-1', 'Other workspace', now());
  SELECT id INTO STRICT thread FROM public.conversations WHERE account_id = a;
  SELECT id INTO STRICT other_thread FROM public.conversations WHERE account_id = b;
  INSERT INTO public.messages(conversation_id, sender_type, content_type, content_text, message_id, is_historical)
    VALUES (thread, 'customer','text','Old message','imported',true),
      (thread, 'agent','text','Page echo','echo',false);
  ASSERT NOT public.enqueue_bisup_support(a,thread,'imported');
  ASSERT NOT public.enqueue_bisup_support(a,thread,'echo');
  ASSERT NOT public.enqueue_bisup_support(a,thread,'live-2');
  ASSERT NOT public.enqueue_bisup_support(b,thread,'live-2');
  ASSERT (SELECT count(*) FROM public.support_provider_jobs) = 2;
  UPDATE public.support_provider_jobs SET available_at = clock_timestamp() - interval '1 second';

  SELECT * INTO STRICT first_job FROM public.claim_bisup_support(a);
  ASSERT first_job.message_at = now() - interval '5 seconds';
  SELECT count(*) INTO pending_count FROM public.claim_bisup_support(a);
  ASSERT pending_count = 0, 'second job must wait for the first job';
  ASSERT (SELECT count(*) FROM public.claim_bisup_support(b)) = 0;

  ASSERT public.record_bisup_response(first_job.id,'remote-1','open','Reply',250,1::smallint);
  ASSERT public.begin_bisup_delivery(first_job.id,false,10);
  ASSERT NOT public.begin_bisup_delivery(first_job.id,false,10);
  UPDATE public.support_provider_jobs SET phase = 'done', delivered_at = clock_timestamp() WHERE id = first_job.id;
  ASSERT public.receive_channel_text(ch,'contact-a','Demo', 'survey', '/feedback 5', now());
  ASSERT (SELECT count(*) FROM public.support_provider_jobs) = 2;
  ASSERT (SELECT rating FROM public.bisup_customer_feedback WHERE job_id = first_job.id) = 5;

  SELECT * INTO STRICT second_job FROM public.claim_bisup_support(a);
  UPDATE public.conversations SET ai_autoreply_disabled = true WHERE id = thread;
  ASSERT NOT public.begin_bisup_delivery(second_job.id,false,10), 'staff takeover must block delivery';
  PERFORM public.flag_bisup_job(second_job.id,'worker_review');
  ASSERT (SELECT status FROM public.support_provider_conversations WHERE conversation_id = thread) = 'review';
  UPDATE public.conversations SET ai_autoreply_disabled = false WHERE id = thread;
  ASSERT (SELECT remote_id IS NULL FROM public.support_provider_conversations WHERE conversation_id = thread);

  ASSERT NOT EXISTS (SELECT 1 FROM public.reserve_whmcs_addon_challenge(a,other_thread,'en',now(),'account',NULL));
  SELECT id INTO STRICT addon_job FROM public.reserve_whmcs_addon_challenge(a,thread,'en',now(),'account',NULL);
  ASSERT NOT EXISTS (SELECT 1 FROM public.reserve_whmcs_addon_challenge(a,thread,'en',now(),'invoices','123'));
  ASSERT (SELECT inquiry = 'invoices' AND record_id = '123' FROM public.whmcs_addon_challenges WHERE id = addon_job);
  UPDATE public.whmcs_addon_challenges SET external_id=repeat('a',64),state='pending',step='link',
    expires_at=clock_timestamp()+interval '5 minutes' WHERE id=addon_job;
  ASSERT NOT EXISTS (SELECT 1 FROM public.claim_whmcs_addon_work(b));
  ASSERT NOT EXISTS (SELECT 1 FROM public.claim_whmcs_addon_work(b,addon_job));
  ASSERT NOT EXISTS (SELECT 1 FROM public.claim_whmcs_addon_work(a,gen_random_uuid()));
  SELECT lease_id INTO STRICT addon_lease FROM public.claim_whmcs_addon_work(a,addon_job) WHERE id=addon_job AND step='link_sending';
  ASSERT NOT EXISTS (SELECT 1 FROM public.claim_whmcs_addon_work(a)), 'request and cron share the same send claim';
  ASSERT NOT EXISTS (SELECT 1 FROM public.claim_whmcs_addon_work(a,addon_job));
  UPDATE public.whmcs_addon_challenges SET lease_until=clock_timestamp()-interval '1 second' WHERE id=addon_job;
  SELECT lease_id INTO STRICT addon_lease FROM public.claim_whmcs_addon_work(a) WHERE id=addon_job AND step='poll';
  ASSERT (SELECT link_delivery_issue='review' AND encrypted_approval_url IS NULL FROM public.whmcs_addon_challenges WHERE id=addon_job),
    'an interrupted send continues to approval polling without replay';
  ASSERT NOT EXISTS (SELECT 1 FROM public.claim_whmcs_addon_work(a));
  ASSERT NOT EXISTS (SELECT 1 FROM public.claim_whmcs_addon_work(a,addon_job)), 'the request can only claim a link';
  UPDATE public.whmcs_addon_challenges SET state='approved',step='exchange' WHERE id=addon_job;
  ASSERT NOT public.complete_whmcs_addon_exchange(addon_job,gen_random_uuid(),grant_id,'451','81',
    ARRAY['account','ticket.create'],now()+interval '2 hours','encrypted-test-fixture');
  ASSERT public.complete_whmcs_addon_exchange(addon_job,addon_lease,grant_id,'451','81',
    ARRAY['account','ticket.create'],now()+interval '2 hours','encrypted-test-fixture');
  ASSERT NOT public.complete_whmcs_addon_exchange(addon_job,addon_lease,gen_random_uuid(),'452','81',
    ARRAY['account'],now()+interval '2 hours','another-fixture');
  ASSERT (SELECT addon_user_id='81' AND expires_at <= clock_timestamp()+interval '30 minutes'
    FROM public.whmcs_verified_sessions WHERE id=grant_id);
  SELECT lease_id INTO STRICT addon_lease FROM public.claim_whmcs_addon_work(a) WHERE id=addon_job AND step='notify_sending';
  ASSERT NOT EXISTS (SELECT 1 FROM public.claim_whmcs_addon_work(a));
  UPDATE public.whmcs_addon_challenges SET lease_until=clock_timestamp()-interval '1 second' WHERE id=addon_job;
  ASSERT NOT EXISTS (SELECT 1 FROM public.claim_whmcs_addon_work(a)), 'a stranded send is never replayed';
  ASSERT (SELECT state='verified' AND step='done' AND inquiry IS NULL FROM public.whmcs_addon_challenges WHERE id=addon_job);
  SELECT id INTO STRICT addon_job FROM public.reserve_whmcs_addon_challenge(a,thread,'en',now(),NULL,NULL);
  UPDATE public.whmcs_addon_challenges SET state='pending',step='poll',manual_link=true,
    encrypted_approval_url='test-retained-link',external_id=repeat('b',64) WHERE id=addon_job;
  ASSERT NOT EXISTS (SELECT 1 FROM public.claim_manual_whmcs_link(b,thread,addon_job,manual_send,now()));
  SELECT lease_id INTO STRICT addon_lease FROM public.claim_manual_whmcs_link(a,thread,addon_job,manual_send,now());
  ASSERT NOT public.cancel_pending_whmcs_link(a,thread,addon_job);
  UPDATE public.whmcs_addon_challenges SET step='poll',lease_id=NULL,lease_until=NULL WHERE id=addon_job AND lease_id=addon_lease;
  ASSERT NOT EXISTS (SELECT 1 FROM public.claim_manual_whmcs_link(a,thread,addon_job,manual_send,now())), 'repeated send request cannot claim again';
  ASSERT public.cancel_pending_whmcs_link(a,thread,addon_job);
  ASSERT NOT EXISTS (SELECT 1 FROM public.claim_whmcs_addon_work(a)), 'cancelled challenge cannot be exchanged';
  action_id := public.stage_whmcs_ticket(a,thread,grant_id,'ticket.create','{"subject":"Fixture"}');
  ASSERT action_id IS NOT NULL;
  ASSERT public.stage_whmcs_ticket(a,other_thread,grant_id,'ticket.create','{}') IS NULL;
  ASSERT public.stage_whmcs_ticket(a,thread,grant_id,'ticket.reply','{}') IS NULL;
  ASSERT public.start_whmcs_ticket_intake(a,thread,grant_id) IS NULL, 'a pending preview is preserved';
  INSERT INTO public.messages(conversation_id, sender_type, content_type, content_text, message_id, created_at)
    VALUES (thread,'customer','text','CONFIRM ' || action_id::text,'confirm-1',clock_timestamp()) RETURNING id INTO inbound;
  ASSERT (SELECT count(*) FROM public.claim_whmcs_ticket(b, thread, action_id, inbound, true)) = 0;
  ASSERT (SELECT count(*) FROM public.claim_whmcs_ticket(a, thread, action_id, inbound, true)) = 1;
  ASSERT (SELECT count(*) FROM public.claim_whmcs_ticket(a, thread, action_id, inbound, true)) = 0;
  PERFORM public.finish_whmcs_ticket(action_id,'12','901234');
  ASSERT (SELECT count(*) FROM public.whmcs_ticket_links WHERE whmcs_ticket_links.request_id = action_id) = 1;

  ASSERT public.start_whmcs_ticket_intake(b,thread,grant_id) IS NULL;
  action_id := public.start_whmcs_ticket_intake(a,thread,grant_id);
  ASSERT action_id IS NOT NULL;
  ASSERT NOT public.advance_whmcs_ticket_intake(a,thread,action_id,'subject',NULL,'{}');
  ASSERT NOT public.advance_whmcs_ticket_intake(b,thread,action_id,'subject','description','{}');
  ASSERT public.advance_whmcs_ticket_intake(a,thread,action_id,'subject','description','{"subject":"Website returning 503"}');
  ASSERT NOT public.advance_whmcs_ticket_intake(a,thread,action_id,'subject','description','{}');
  ASSERT public.advance_whmcs_ticket_intake(a,thread,action_id,'description','department','{"description":"WordPress is down"}');
  ASSERT public.advance_whmcs_ticket_intake(a,thread,action_id,'department',NULL,'{"department":"technical"}');
  ASSERT (SELECT state FROM public.whmcs_action_requests WHERE id = action_id) = 'draft';
  ASSERT (SELECT count(*) FROM public.claim_whmcs_ticket(a,thread,action_id,inbound,true)) = 0, 'previous confirmation cannot submit the new preview';
  ASSERT public.cancel_whmcs_ticket_draft(a,thread,grant_id);

  action_id := public.start_whmcs_ticket_intake(a,thread,grant_id);
  ASSERT action_id IS NOT NULL;
  UPDATE public.conversations SET ai_autoreply_disabled = true WHERE id = thread;
  ASSERT NOT public.advance_whmcs_ticket_intake(a,thread,action_id,'subject','description','{}');
  UPDATE public.conversations SET ai_autoreply_disabled = false WHERE id = thread;

  ASSERT NOT public.retire_whmcs_addon_session(b,thread,grant_id,'revoked');
  ASSERT public.retire_whmcs_addon_session(a,thread,grant_id,'revoked');
  ASSERT (SELECT encrypted_grant IS NULL FROM public.whmcs_verified_sessions WHERE id=grant_id);
  ASSERT (SELECT revoked_at IS NOT NULL FROM public.whmcs_verified_sessions WHERE id = grant_id);
  ASSERT (SELECT state = 'cancelled' AND payload IS NULL FROM public.whmcs_action_requests WHERE id = action_id);
  ASSERT public.stage_whmcs_ticket(a,thread,grant_id,'ticket.create','{}') IS NULL;
  ASSERT public.reserve_bisup_request(a,1);
  ASSERT NOT public.reserve_bisup_request(a,1);
  ASSERT public.reserve_bisup_request(b,1);
  report := public.bisup_support_report(a,now() - interval '1 day');
  ASSERT report #>> '{jobs,p95LatencyMs}' = '250';
  ASSERT report #>> '{events,duplicate_enqueue_prevented}' = '1';

  INSERT INTO public.channels(account_id,kind,external_id,name,connected)
    VALUES (a,'whatsapp','test-wa','Fixture WhatsApp',true) RETURNING id INTO wa_channel;
  INSERT INTO public.contacts (account_id,user_id,channel_id,name,phone)
    VALUES (a,user_a,wa_channel,'WhatsApp recipient','15551231234') RETURNING id INTO wa_contact;
  INSERT INTO public.conversations (account_id,user_id,contact_id,channel_id)
    VALUES (a,user_a,wa_contact,wa_channel) RETURNING id INTO wa_thread;
  INSERT INTO public.messages(conversation_id,sender_type,content_type,content_text,message_id)
    VALUES (wa_thread,'customer','text','Consumed by flow','wamid.fixture') RETURNING id INTO wa_message;
  ASSERT (SELECT phase FROM public.support_provider_jobs WHERE message_id = wa_message) = 'awaiting_flow';
  PERFORM public.finish_bisup_whatsapp_flow(a,wa_thread,wa_message);
  ASSERT (SELECT phase FROM public.support_provider_jobs WHERE message_id = wa_message) = 'cancelled';
  INSERT INTO public.messages(conversation_id,sender_type,content_type,content_text,message_id)
    VALUES (wa_thread,'customer','text','No matching flow','wamid.fixture2') RETURNING id INTO wa_message;
  ASSERT (SELECT phase FROM public.support_provider_jobs WHERE message_id = wa_message) = 'awaiting_flow';
  ASSERT public.enqueue_bisup_support(a,wa_thread,'wamid.fixture2');
  ASSERT (SELECT phase FROM public.support_provider_jobs WHERE message_id = wa_message) = 'queued';

  ASSERT NOT has_table_privilege('authenticated','public.whmcs_verified_sessions','SELECT');
  ASSERT NOT has_table_privilege('anon','public.support_provider_jobs','SELECT');
  ASSERT NOT has_function_privilege('authenticated','public.confirm_whmcs_challenge(uuid,text,text,text[],timestamptz)','EXECUTE');
  ASSERT NOT has_function_privilege('authenticated','public.start_whmcs_ticket_intake(uuid,uuid,uuid)','EXECUTE');

  SET LOCAL ROLE service_role;
  ASSERT NOT has_function_privilege('service_role','public.confirm_whmcs_challenge(uuid,text,text,text[],timestamptz)','EXECUTE');
  ASSERT NOT has_table_privilege('authenticated','public.whmcs_addon_challenges','SELECT');
  ASSERT NOT has_function_privilege('anon','public.claim_whmcs_addon_work(uuid,uuid)','EXECUTE');
  ASSERT NOT has_function_privilege('authenticated','public.claim_whmcs_addon_work(uuid,uuid)','EXECUTE');
  ASSERT has_function_privilege('service_role','public.claim_whmcs_addon_work(uuid,uuid)','EXECUTE');
  ASSERT EXISTS (SELECT 1 FROM public.reserve_whmcs_addon_challenge(a,thread,'en',now(),NULL,NULL));
  ASSERT NOT public.enqueue_bisup_support(a,wa_thread,'wamid.fixture2');
  ASSERT public.bisup_support_report(a,now() - interval '1 day') #>> '{jobs,p95LatencyMs}' = '250';
  RESET ROLE;

  UPDATE public.conversations SET ai_reply_count = 3 WHERE id = wa_thread;
  UPDATE public.support_provider_jobs SET available_at = clock_timestamp() - interval '1 second'
    WHERE message_id = wa_message;
  SELECT id INTO STRICT wa_job FROM public.claim_bisup_support(a) WHERE message_id = wa_message;
  ASSERT NOT public.begin_bisup_delivery(wa_job,false,3), 'generated replies still respect the workspace cap';
  ASSERT public.begin_bisup_delivery(wa_job,false,3,true), 'the cap allows transactional ticket prompts to finish';
  ASSERT (SELECT ai_reply_count FROM public.conversations WHERE id = wa_thread) = 3;
END $$;
ROLLBACK;
