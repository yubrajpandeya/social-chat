BEGIN;

ALTER TABLE public.whmcs_addon_challenges
  ADD COLUMN manual_link boolean NOT NULL DEFAULT false,
  ADD COLUMN link_sent_at timestamptz;

CREATE TABLE public.whmcs_link_send_requests (
  challenge_id uuid NOT NULL REFERENCES public.whmcs_addon_challenges(id) ON DELETE CASCADE,
  request_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (challenge_id, request_id)
);
ALTER TABLE public.whmcs_link_send_requests ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.whmcs_link_send_requests FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT ON public.whmcs_link_send_requests TO service_role;

CREATE FUNCTION public.claim_manual_whmcs_link(p_account uuid, p_conversation uuid, p_job uuid, p_request uuid, p_inbound_at timestamptz)
RETURNS SETOF public.whmcs_addon_challenges LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
BEGIN
  PERFORM 1 FROM public.whmcs_addon_challenges a
  WHERE a.id=p_job AND a.account_id=p_account AND a.conversation_id=p_conversation
    AND a.state='pending' AND a.step IN ('link','poll') AND a.encrypted_approval_url IS NOT NULL
    AND a.expires_at > clock_timestamp() AND (a.lease_until IS NULL OR a.lease_until <= clock_timestamp())
  FOR UPDATE;
  IF NOT FOUND THEN RETURN; END IF;

  INSERT INTO public.whmcs_link_send_requests (challenge_id,request_id) VALUES (p_job,p_request) ON CONFLICT DO NOTHING;
  IF NOT FOUND THEN RETURN; END IF;

  INSERT INTO public.support_security_audit(account_id,event) VALUES (p_account,'verification_link_manual_send');
  RETURN QUERY UPDATE public.whmcs_addon_challenges a SET step='link_sending', lease_id=gen_random_uuid(),
    manual_link=true, inbound_at=greatest(a.inbound_at,p_inbound_at), lease_until=clock_timestamp()+interval '90 seconds'
    WHERE a.id=p_job RETURNING a.*;
END $$;

CREATE FUNCTION public.cancel_pending_whmcs_link(p_account uuid, p_conversation uuid, p_job uuid)
RETURNS boolean LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
BEGIN
  UPDATE public.whmcs_addon_challenges a SET state='revoked',step='done',encrypted_approval_url=NULL,
    inquiry=NULL,record_id=NULL,lease_id=NULL,lease_until=NULL
  WHERE a.id=p_job AND a.account_id=p_account AND a.conversation_id=p_conversation
    AND a.state IN ('creating','pending') AND a.step IN ('create','link','poll')
    AND (a.lease_until IS NULL OR a.lease_until <= clock_timestamp());
  IF NOT FOUND THEN RETURN false; END IF;
  INSERT INTO public.support_security_audit(account_id,event) VALUES (p_account,'verification_locally_cancelled');
  RETURN true;
END $$;

REVOKE ALL ON FUNCTION public.claim_manual_whmcs_link(uuid,uuid,uuid,uuid,timestamptz),
  public.cancel_pending_whmcs_link(uuid,uuid,uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_manual_whmcs_link(uuid,uuid,uuid,uuid,timestamptz),
  public.cancel_pending_whmcs_link(uuid,uuid,uuid) TO service_role;
NOTIFY pgrst, 'reload schema';

COMMIT;
