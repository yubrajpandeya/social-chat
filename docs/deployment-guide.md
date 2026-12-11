# Deploying Bisup Chat

The production layout uses the app checkout at `/var/www/wacrm`, self-hosted Supabase under `/opt/supabase/docker` and the PM2 process `bisup-chat`. Use Node 22.12 or later, PostgreSQL 15 or later, and the locked npm dependencies.

## Staging

1. Clone the candidate revision into a staging checkout. Restore an authorized staging copy of the production database and storage. Use separate provider credentials.
2. Verify that the database migration history matches the repository before applying migrations 070 through 074. Run the Supabase migration workflow and the [channel database checks](../supabase/ci/channel-checks.sql).
3. Confirm the old WhatsApp number, messages, templates, media and invites still work. Send separate messages from the same customer to two authorized WhatsApp test lines and verify both reply routes.
4. Test agent, viewer and administrator roles. Verify Telegram retries, widget sessions across two browsers, WHMCS results and the Sipalu playground. Check report counts against known records.

## Production

Use an approved maintenance window. Retain the previous build, Git revision and the protected environment configuration outside the release checkout. Confirm that PM2 points at the intended checkout or release directory.

Set these variables in the trusted deployment shell alongside the application variables documented in [.env.local.example](../.env.local.example).

| Variable | Value |
| --- | --- |
| `BISUP_DATABASE_URL` | Direct Postgres connection used by `pg_dump` and the Supabase migration CLI. Use a protected local connection and existing migration history. |
| `BISUP_BACKUP_DIR` | An absolute directory outside the app checkout with private access and enough space for database and storage backups. |
| `BISUP_STORAGE_DIR` | The absolute on-disk mount for Supabase Storage. For object storage deployments take a provider snapshot and adapt the archive step. |
| `BISUP_HEALTH_URL` | An HTTPS endpoint on the app's public host, such as `https://chat.bisup.com/login`. |

Run [scripts/deploy-bisup.sh](../scripts/deploy-bisup.sh) with `bash scripts/deploy-bisup.sh --apply`. It validates required inputs, builds the checkout, stops the existing process, backs up PostgreSQL and Storage, applies migrations, restarts PM2 and checks HTTP health. The operator should then verify authenticated inbox access and provider callbacks using designated test assets.

## Recovery and rollback

If a provider setup fails, keep its traffic disabled while preserving the workspace records. Verify the callback and credential in staging before re-enabling the connection.

The prior app version assumed one WhatsApp row per workspace and used broader database credential grants. Restore the previous app and matching database snapshot together if this release must be rolled back. Before restoring, capture the current database and storage as a separate snapshot and reconcile messages received after the pre-migration backup. Restoring the pre-migration snapshot can remove new changes after that point. The script retains its backup location and stops on failure without attempting an automatic destructive restore.
