BEGIN;

ALTER TABLE public.whmcs_addon_challenges ADD COLUMN link_delivery_issue text
  CHECK (link_delivery_issue IN ('window_closed', 'review'));

CREATE FUNCTION public.claim_whmcs_addon_work(p_account uuid, p_link_job uuid)
RETURNS SETOF public.whmcs_addon_challenges LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
BEGIN
  IF p_link_job IS NULL THEN
    WITH expired AS (
      UPDATE public.whmcs_addon_challenges SET state=CASE WHEN step='poll' THEN 'expired' ELSE 'failed' END,
        step='done', encrypted_approval_url=NULL, inquiry=NULL, record_id=NULL, lease_id=NULL, lease_until=NULL
      WHERE account_id=p_account AND step IN ('create','link','link_sending','poll','exchange')
        AND (expires_at <= clock_timestamp() OR (step='exchange' AND lease_until <= clock_timestamp()))
      RETURNING state
    )
    INSERT INTO public.support_security_audit(account_id,event)
      SELECT p_account,'verification_' || state FROM expired;

    -- Delivery may have reached the customer before the process stopped. Keep
    -- checking for approval until expiry without replaying the link send.
    WITH interrupted AS (
      UPDATE public.whmcs_addon_challenges SET step='poll',encrypted_approval_url=NULL,
        link_delivery_issue='review',lease_id=NULL,lease_until=NULL
      WHERE account_id=p_account AND step='link_sending' AND lease_until <= clock_timestamp()
      RETURNING id
    )
    INSERT INTO public.support_security_audit(account_id,event)
      SELECT p_account,'verification_link_delivery_held' FROM interrupted;

    UPDATE public.whmcs_addon_challenges SET step='done',inquiry=NULL,record_id=NULL,lease_id=NULL,lease_until=NULL
      WHERE account_id=p_account AND step='notify_sending' AND lease_until <= clock_timestamp();
  END IF;

  RETURN QUERY WITH ready AS (
    SELECT a.id FROM public.whmcs_addon_challenges a WHERE a.account_id=p_account
      AND a.step IN ('link','poll','notify') AND a.available_at <= clock_timestamp()
      AND (a.step='notify' OR a.expires_at > clock_timestamp())
      AND (p_link_job IS NULL OR (a.id=p_link_job AND a.step='link'))
      AND (a.lease_until IS NULL OR a.lease_until <= clock_timestamp())
    ORDER BY a.available_at,a.id LIMIT 1 FOR UPDATE SKIP LOCKED
  )
  UPDATE public.whmcs_addon_challenges a SET
    step=CASE a.step WHEN 'link' THEN 'link_sending' WHEN 'notify' THEN 'notify_sending' ELSE a.step END,
    lease_id=gen_random_uuid(),lease_until=clock_timestamp()+interval '90 seconds',
    poll_attempts=CASE WHEN a.step='poll' THEN a.poll_attempts+1 ELSE a.poll_attempts END
    FROM ready WHERE a.id=ready.id RETURNING a.*;
END $$;

CREATE OR REPLACE FUNCTION public.claim_whmcs_addon_work(p_account uuid)
RETURNS SETOF public.whmcs_addon_challenges LANGUAGE sql SECURITY INVOKER SET search_path = '' AS $$
  SELECT * FROM public.claim_whmcs_addon_work(p_account, NULL::uuid);
$$;

REVOKE ALL ON FUNCTION public.claim_whmcs_addon_work(uuid,uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_whmcs_addon_work(uuid,uuid) TO service_role;
NOTIFY pgrst, 'reload schema';

COMMIT;
