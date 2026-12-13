# Deploying Bisup Chat

The production layout uses the app checkout at `/var/www/wacrm`, self-hosted Supabase under `/opt/supabase/docker` and the PM2 process `bisup-chat`. Use Node 22.12 or later, PostgreSQL 15 or later, and the locked npm dependencies.

For WHMCS migrations 084 and 085, use the [Secure Verification v3 runbook](whmcs-secure-verification-v3.md) for the environment file, scheduler, compatibility gate, and rollout checks.

## Staging

1. Clone the candidate revision into a staging checkout. Restore an authorized staging copy of the production database and storage. Use separate provider credentials.
2. Verify that database migration history matches the repository. From a database at 074, apply 075 through 078 in order. Run the Supabase migration workflow, the [channel database checks](../supabase/ci/channel-checks.sql) and the [Meta database checks](../supabase/ci/meta-checks.sql).
3. Confirm the old WhatsApp number, messages, templates, media and invites still work. Send separate messages from the same customer to two authorized WhatsApp test lines and verify both reply routes.
4. Test agent, viewer and administrator roles. Verify Telegram retries, widget sessions across two browsers, WHMCS results and the Sipalu playground. Check report counts against known records.
5. Run the [Meta launch checklist](meta-messaging.md#worker-and-launch-checklist) with separate authorized provider assets. Verify that the public Supabase URL serves short-lived signed outgoing attachment URLs and that Nginx forwards the Meta webhook without re-encoding its body.

## Production

Use an approved maintenance window. Retain the previous build, Git revision and the protected environment configuration outside the release checkout. Confirm that PM2 points at the intended checkout or release directory.

Set these variables in the trusted deployment shell alongside the application variables documented in [.env.example](../.env.example).

| Variable | Value |
| --- | --- |
| `BISUP_DATABASE_URL` | Direct Postgres connection used by `pg_dump` and the Supabase migration CLI. Use a protected local connection and existing migration history. |
| `BISUP_BACKUP_DIR` | An absolute directory outside the app checkout with private access and enough space for database and storage backups. |
| `BISUP_STORAGE_DIR` | The absolute on-disk mount for Supabase Storage. For object storage deployments take a provider snapshot and adapt the archive step. |
| `BISUP_HEALTH_URL` | An HTTPS endpoint on the app's public host, such as `https://chat.bisup.com/login`. |

Run [scripts/deploy-bisup.sh](../scripts/deploy-bisup.sh) with `bash scripts/deploy-bisup.sh --apply`. It validates required inputs, builds the checkout, stops the existing process, backs up PostgreSQL and Storage, applies migrations, restarts PM2 and checks HTTP health. The operator should then verify authenticated inbox access and provider callbacks using designated test assets.

After restart, install the Meta worker schedule, check channel diagnostics, then reconnect each Meta test channel to enable its new webhook fields. Reconnect production assets only after confirming the provider configuration and test results. Keep the previous release directory and the pre-migration backup for recovery. Leave Nginx and the existing WhatsApp callback and cron jobs in place.

## Recovery and rollback

If a provider setup fails, keep its traffic disabled while preserving the workspace records. Verify the callback and credential in staging before re-enabling the connection.

To stop background imports immediately, disable the Meta worker schedule. The additive migration preserves inbox rows, encrypted credentials and other integrations. Prefer a forward fix with the schema and stored data intact. A direct return to application revision `f8a3034` with the new schema needs a compatibility release for Meta. The older send path tries to insert provider IDs from the browser role and the older webhook cannot enforce Meta pause. Keep the new Meta routes running until a compatibility release is ready.

For a complete release rollback, take a fresh database and Storage snapshot first. Reconcile any messages, credential changes, customer erasures and exports after the pre-migration backup before restoring the paired application, database and Storage snapshots. Preserve the same encryption key. Reconcile Meta's provider-side app subscriptions separately, restart `bisup-chat` and verify WhatsApp and each authorized Meta account. The deployment script retains backups and stops on failure without initiating a restore.
