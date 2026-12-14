BEGIN;

INSERT INTO auth.users (id,email) VALUES
  ('30000000-0000-0000-0000-000000000001','meta-owner@example.test'),
  ('30000000-0000-0000-0000-000000000002','meta-other@example.test');

DO $$
DECLARE
  owner_id uuid := '30000000-0000-0000-0000-000000000001';
  account uuid;
  other_account uuid;
  page uuid;
  instagram uuid;
  contact uuid;
  conv uuid;
  lease uuid;
  id_job uuid;
  data jsonb;
  inbound jsonb := jsonb_build_object('id','messenger:mid-a','direction','customer',
    'sent_at',now()-interval '2 days','content','Old message','kind','text');
  outbound jsonb := jsonb_build_object('id','messenger:mid-b','direction','agent','kind','text',
    'sent_at',now()-interval '1 day','content','Native reply','reply_id','messenger:mid-a');
BEGIN
  SELECT id INTO STRICT account FROM public.accounts WHERE owner_user_id = owner_id;
  SELECT id INTO STRICT other_account FROM public.accounts WHERE owner_user_id = '30000000-0000-0000-0000-000000000002';
  INSERT INTO public.channels(account_id,kind,name,external_id,meta_page_id,connected)
    VALUES (account,'messenger','Page','111','111',true) RETURNING id INTO page;
  INSERT INTO public.channels(account_id,kind,name,external_id,meta_page_id,connected)
    VALUES (other_account,'instagram','Instagram','222','111',true) RETURNING id INTO instagram;
  INSERT INTO public.channel_credentials(channel_id,access_token) VALUES (page,'encrypted-test-fixture');
  INSERT INTO public.contacts (user_id,account_id,channel_id,channel_recipient_id,name,phone)
    VALUES (owner_id,account,page,'123456','Messenger contact 123456','') RETURNING id INTO contact;
  IF public.enqueue_meta_profiles(other_account,page,contact) <> 0 OR public.enqueue_meta_profiles(account,page,contact) <> 1 THEN
    RAISE EXCEPTION 'Profile queue crossed accounts or did not enqueue';
  END IF;
  SELECT lease_id INTO STRICT lease FROM public.claim_meta_profile();
  PERFORM public.finish_meta_profile(contact,lease,'{"name":"Customer Name","firstName":"Customer","lastName":"Name"}',now()+interval '6 days',0);
  IF NOT EXISTS (SELECT 1 FROM public.contacts WHERE id = contact AND name = 'Customer Name') THEN
    RAISE EXCEPTION 'The existing contact was not enriched';
  END IF;
  UPDATE public.contacts SET name = 'Manually saved', meta_name_custom = true WHERE id = contact;
  PERFORM public.enqueue_meta_profiles(account,page,contact);
  SELECT lease_id INTO STRICT lease FROM public.claim_meta_profile();
  PERFORM public.finish_meta_profile(contact,lease,'{"name":"Other Name"}',now()+interval '6 days',0);
  IF NOT EXISTS (SELECT 1 FROM public.contacts WHERE id = contact AND name = 'Manually saved' AND meta_profile_name = 'Other Name') THEN
    RAISE EXCEPTION 'A manual name was overwritten';
  END IF;

  INSERT INTO public.meta_history_jobs(account_id,channel_id,mode) VALUES (account,page,'all') RETURNING id INTO id_job;
  SELECT lease_id INTO STRICT lease FROM public.claim_meta_history_job();
  PERFORM public.checkpoint_meta_history(id_job,lease,'{"pending":[{"id":"t_abc","recipient":"123456"}]}',1,0,0,false);
  UPDATE public.meta_history_jobs SET due_at = now() WHERE id = id_job;
  SELECT lease_id INTO STRICT lease FROM public.claim_meta_history_job();
  PERFORM public.checkpoint_meta_history(id_job,lease,'{}',0,1,0,false,
    '{"id":"t_abc","recipient":"123456"}',jsonb_build_array(outbound,inbound));
  UPDATE public.meta_history_jobs SET due_at = now() WHERE id = id_job;
  SELECT lease_id INTO STRICT lease FROM public.claim_meta_history_job();
  PERFORM public.checkpoint_meta_history(id_job,lease,'{"pending":[{"id":"t_abc","recipient":"123456"}]}',1,0,0,true);
  IF NOT EXISTS (SELECT 1 FROM public.meta_history_jobs WHERE id = id_job AND status = 'completed'
    AND discovered = 1 AND processed = 1 AND conversations_imported = 1 AND contacts_imported = 0 AND messages_imported = 2) THEN
    RAISE EXCEPTION 'History and checkpoint counts were not committed together';
  END IF;
  SELECT id INTO STRICT conv FROM public.conversations WHERE channel_id = page AND contact_id = contact;
  IF EXISTS (SELECT 1 FROM public.conversations WHERE id = conv AND (unread_count <> 0 OR last_inbound_at IS NOT NULL))
    OR EXISTS (SELECT 1 FROM public.messages WHERE conversation_id = conv AND NOT is_historical)
    OR EXISTS (SELECT 1 FROM public.notifications WHERE account_id = account)
    OR NOT EXISTS (SELECT 1 FROM public.messages WHERE conversation_id = conv AND message_id = 'messenger:mid-b'
      AND reply_to_message_id IS NOT NULL)
  THEN RAISE EXCEPTION 'History changed live state or did not resolve its reply'; END IF;
  data := public.ingest_meta_messages(page,'123456',jsonb_build_array(inbound),false);
  IF data->>'duplicates' <> '1' THEN RAISE EXCEPTION 'The live and history paths did not deduplicate'; END IF;

  PERFORM public.record_meta_message_event(page,'123456','r-1','read','messenger:mid-live',now(),NULL,NULL);
  PERFORM public.record_meta_message_event(page,'123456','d-1','delivered','messenger:mid-live',now(),NULL,NULL);
  outbound := outbound || jsonb_build_object('id','messenger:mid-live','sent_at',now(),'kind','image',
    'attachments',jsonb_build_array(jsonb_build_object('kind','image','secret','encrypted-cdn-fixture')));
  PERFORM public.ingest_meta_messages(page,'123456',jsonb_build_array(outbound),false);
  data := public.ingest_meta_messages(page,'123456',jsonb_build_array(outbound),false,NULL,NULL,NULL,NULL,owner_id);
  IF data->>'duplicates' <> '1' OR NOT EXISTS (SELECT 1 FROM public.messages WHERE conversation_id = conv
    AND message_id = 'messenger:mid-live' AND status = 'read' AND sender_id = owner_id)
    OR EXISTS (SELECT 1 FROM public.conversations WHERE id = conv AND unread_count <> 0)
  THEN RAISE EXCEPTION 'The provider echo and app send did not deduplicate or preserve confirmed read state'; END IF;
  IF NOT EXISTS (SELECT 1 FROM public.meta_attachment_queue WHERE encrypted_url = 'encrypted-cdn-fixture') OR
    EXISTS (SELECT 1 FROM public.messages WHERE meta_attachments::text LIKE '%encrypted-cdn-fixture%') THEN
    RAISE EXCEPTION 'Attachment secrets were not isolated';
  END IF;
  PERFORM public.record_meta_message_event(page,'123456','e-2','edit','messenger:mid-live',now()+interval '2 seconds','Edited',NULL);
  PERFORM public.record_meta_message_event(page,'123456','e-1','edit','messenger:mid-live',now(),'Out of order',NULL);
  IF NOT EXISTS (SELECT 1 FROM public.messages WHERE conversation_id = conv AND message_id = 'messenger:mid-live' AND content_text = 'Edited') THEN
    RAISE EXCEPTION 'An out of order edit overwrote newer text';
  END IF;
  PERFORM public.record_meta_message_event(page,'123456','x-1','delete','messenger:mid-live',now()+interval '3 seconds',NULL,NULL);
  PERFORM public.ingest_meta_messages(page,'123456',jsonb_build_array(outbound),true);
  IF EXISTS (SELECT 1 FROM public.meta_attachment_queue WHERE encrypted_url = 'encrypted-cdn-fixture') OR
    NOT EXISTS (SELECT 1 FROM public.messages WHERE conversation_id = conv AND message_id = 'messenger:mid-live'
      AND meta_deleted_at IS NOT NULL AND content_text IS NULL) THEN RAISE EXCEPTION 'A deleted message was restored'; END IF;

  outbound := jsonb_build_object('id','messenger:mid-ai','direction','agent','sent_at',now()-interval '1 second',
    'content','Support response','kind','text','reply_id','messenger:mid-a');
  PERFORM public.ingest_meta_messages(page,'123456',jsonb_build_array(outbound),false);
  PERFORM public.record_meta_message_event(page,'123456','r-ai','read','messenger:mid-ai',now(),NULL,NULL);
  PERFORM public.ingest_meta_support_reply(account,page,conv,'123456','messenger:mid-ai','Support response',now(),true);
  PERFORM public.ingest_meta_messages(page,'123456',jsonb_build_array(outbound),false);
  PERFORM public.ingest_meta_support_reply(account,page,conv,'123456','messenger:mid-separate','Support response',now(),true);
  ASSERT (SELECT count(*)=2 FROM public.messages WHERE conversation_id=conv AND content_text='Support response');
  ASSERT (SELECT ai_generated AND sender_type='bot' AND status='read' AND reply_to_message_id IS NOT NULL
    AND created_at=now()-interval '1 second' FROM public.messages WHERE conversation_id=conv AND message_id='messenger:mid-ai');

  UPDATE public.channels SET meta_paused_at = now() WHERE id = page;
  IF public.ingest_meta_messages(page,'123456',jsonb_build_array(inbound),false) IS NOT NULL THEN
    RAISE EXCEPTION 'A paused channel accepted a live message';
  END IF;
  lease := public.claim_meta_page_operation('111');
  IF lease IS NULL OR public.claim_meta_page_operation('111') IS NOT NULL THEN RAISE EXCEPTION 'Page lease was shared'; END IF;
  PERFORM public.finish_meta_channel_connection(account,page,lease,owner_id);
  IF EXISTS (SELECT 1 FROM public.channel_credentials WHERE channel_id = page) OR
    NOT EXISTS (SELECT 1 FROM public.conversations WHERE id = conv) OR
    NOT EXISTS (SELECT 1 FROM public.channels WHERE id = instagram AND connected) THEN
    RAISE EXCEPTION 'Disconnect did not preserve history and the shared channel';
  END IF;
  IF public.delete_empty_meta_channel(account,page,owner_id,'Page') <> 'dependencies' THEN
    RAISE EXCEPTION 'Permanent deletion did not protect dependencies';
  END IF;
  UPDATE public.channels SET name = 'Support', meta_name_custom = true WHERE id = page;
  PERFORM public.finish_meta_channel_connection(account,page,lease,owner_id,'replacement-secret','Page');
  IF NOT EXISTS (SELECT 1 FROM public.channels WHERE id = page AND name = 'Support' AND connected) OR
    NOT EXISTS (SELECT 1 FROM public.channel_credentials WHERE channel_id = page AND access_token = 'replacement-secret')
  THEN RAISE EXCEPTION 'Reconnect did not preserve identity and the workspace name'; END IF;
  IF NOT public.erase_meta_customer(account,page,contact,owner_id) THEN RAISE EXCEPTION 'Erasure failed'; END IF;
  PERFORM public.ingest_meta_messages(page,'123456',jsonb_build_array(inbound),true);
  IF EXISTS (SELECT 1 FROM public.contacts WHERE id = contact OR (channel_id = page AND channel_recipient_id = '123456'))
    OR EXISTS (SELECT 1 FROM public.conversations WHERE id = conv)
    OR EXISTS (SELECT 1 FROM public.meta_message_events WHERE channel_id = page AND recipient_id = '123456')
  THEN RAISE EXCEPTION 'Erased customer data was retained or recreated'; END IF;
END $$;

SET LOCAL ROLE authenticated;
DO $$
BEGIN
  IF has_table_privilege('public.meta_history_jobs','SELECT') OR has_table_privilege('public.meta_attachment_queue','SELECT')
    OR has_function_privilege('public.claim_meta_history_job()','EXECUTE') THEN
    RAISE EXCEPTION 'Meta operational tables or functions are exposed to browser clients';
  END IF;
END $$;

ROLLBACK;
