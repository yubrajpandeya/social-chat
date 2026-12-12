# WHMCS Secure Verification v3

## Release and compatibility status

The CRM uses a signed addon transport, durable verification state, and an encrypted, conversation-bound grant. The installed addon handles one-click approval after client-area login and account selection. The migration retires the legacy callback and invalidates the previous CRM grants. Existing messages, customer records, AI configuration, audit records, and submitted ticket links remain in place.

**Live addon access is disabled in this build.** The supplied brief defines the endpoint, route list, challenge request, scope names, and BS1 signing. The Secure Link Patch v3 guide confirms one-click approval and says the API is unchanged. Neither supplies the original addon response schemas. `installedWhmcsContract()` in [the adapter boundary](../src/lib/integrations/whmcs-addon-contract.ts) therefore returns no production codec. The separate `whmcs-addon.fixture.ts` codec and its `fixture_*` fields are synthetic and only imported by tests. Setting environment variables cannot activate it.

Before enabling the integration, compare the original OpenAPI and reference client with the installed addon. Implement and test the verified codec for challenge creation and expiry, poll states, grant exchange and delegated identity, validation and revocation responses, record ownership, pagination path semantics, and ticket payloads and idempotency. Verify whether validation itself counts toward the 15-minute inactivity timeout before enabling automatic active-session checks in the inbox. Keep the ticket codec and ticket writes gated until separately authorized. Confirm server clock synchronization and the expected nonce and signature encodings. Commit the codec and run the full validation suite before a live smoke test.

## Server environment

Use the existing protected file `/etc/bisup-support-whmcs.env`. Keep these values on the server and use the same established application encryption key across deployments.

| Variable | Value |
| --- | --- |
| `WHMCS_URL` | `https://my.bisup.com` |
| `BISUP_INTEGRATION` | `bisup-chat` |
| `BISUP_WORKSPACE` | `899e392a-c754-4ed1-ad43-6e83eb81dd26` |
| `BISUP_SECRET` | Existing hexadecimal addon secret |
| `BISUP_WHMCS_TICKET_WRITES` | `false` for this release |
| `AUTOMATION_CRON_SECRET` | Existing CRM scheduler secret from the existing application environment |
| `ENCRYPTION_KEY` | Existing server-only CRM encryption key |

The server sends requests to `/modules/addons/bisup_support/api.php` with the exact logical request path in `route`. The BS1 signature binds the workspace, conversation, nonce, timestamp, method, path and SHA-256 hashes of the raw body and grant token. The server uses a fresh 32-byte random nonce on every request. Only the addon-returned approval URL goes to the customer, through the original channel. The sidebar receives status, deadlines and authorized customer fields. Account answers are generated locally rather than sending verification data to the support model.

## Worker

The dedicated worker is `GET /api/integrations/whmcs/cron` with `x-cron-secret`. Schedule it once per minute under the application user; the lease permits overlapping scheduler invocations without duplicate exchanges. Challenge status reads back off for transients and rate limits, subject to the remote expiry and a maximum of 30 polls. The exchange POST and ambiguous channel sends are attempted once. A stale exchange requires a fresh approval link. An uncertain confirmation stays held, and staff can verify the account state in the inbox. The worker reports `enabled:false` until the live codec is available.

Create the following wrapper as a protected executable owned by `wacrm`, for example at `/usr/local/libexec/bisup-whmcs-poll`. Replace the environment file path with the existing protected file that exports the application's `AUTOMATION_CRON_SECRET`. Use the existing secret. Cron does not need the addon file or grant tokens.

```bash
#!/usr/bin/env bash
set -eu
. /etc/bisup-chat-cron.env
: "${AUTOMATION_CRON_SECRET:?Load the existing scheduler secret}"
printf 'header = "x-cron-secret: %s"\n' "$AUTOMATION_CRON_SECRET" |
  curl --config - --fail --silent --show-error --max-time 70 \
    --output /dev/null http://127.0.0.1:3000/api/integrations/whmcs/cron
```

Add the following entry in the existing `wacrm` crontab with `sudo -u wacrm crontab -e`. Keep the existing Meta, support, and automation schedules.

```cron
* * * * * /usr/local/libexec/bisup-whmcs-poll
```

## Manual VPS rollout

Use an approved maintenance window, Node.js 22, and the existing database and PM2 configuration. The following commands are for the VPS operator. The feature-branch push does not run them.

1. Inspect the existing checkout. Review the proposed fast-forward and record the previous revision before changing it.

   ```bash
   sudo -u wacrm -H git -C /var/www/wacrm status --short --branch
   sudo -u wacrm -H git -C /var/www/wacrm rev-parse HEAD
   sudo -u wacrm -H git -C /var/www/wacrm fetch origin refs/heads/feature/bisup-omnichannel-platform
   sudo -u wacrm -H git -C /var/www/wacrm log -1 FETCH_HEAD
   ```

2. Back up PostgreSQL before migration. Run from a shell authorized for Docker. Keep `umask 077` and the resulting directory private. Use the regular storage backup procedures in the [deployment guide](deployment-guide.md).

   ```bash
   umask 077
   backup=$(mktemp -d /var/backups/bisup-whmcs-v3.XXXXXX)
   docker exec -i supabase-db pg_dump -U postgres -d postgres --format=custom > "$backup/postgres.dump"
   docker exec -i supabase-db pg_restore --list < "$backup/postgres.dump" > "$backup/postgres.contents"
   test -s "$backup/postgres.contents"
   sudo -u wacrm -H git -C /var/www/wacrm rev-parse HEAD > "$backup/previous-commit"
   ```

3. Use the existing `wacrm` environment and fast-forward the checkout. Stop the app for an in-place build. Source the existing, trusted addon file with automatic export enabled and shell tracing disabled. This updates the running PM2 process while preserving its existing configuration. Keep any pre-existing environment setup and paths used for the current app. Verify that `wacrm` has read access and other untrusted users cannot read the file. Keep secrets out of PM2 ecosystem files, diagnostic output, and process dumps.

   ```bash
   sudo -u wacrm -H bash -lc '
     set -e
     cd /var/www/wacrm
     test -z "$(git status --porcelain)"
     git merge --ff-only FETCH_HEAD
     pm2 stop bisup-chat
     set +x
     set -a
     . /etc/bisup-support-whmcs.env
     set +a
     export BISUP_WHMCS_TICKET_WRITES=false
     npm ci
     npm run build
   '
   ```

4. Apply **`084_whmcs_addon_verification.sql`** using the existing Supabase migration registry. Use the existing direct database connection in `BISUP_DATABASE_URL` from the trusted migration shell. Check the migration list and dry run. For a database at 083, the only pending migration should be 084. Resolve an unexpected migration history before proceeding.

   ```bash
   cd /var/www/wacrm
   supabase migration list --db-url "$BISUP_DATABASE_URL"
   supabase db push --dry-run --db-url "$BISUP_DATABASE_URL"
   supabase db push --db-url "$BISUP_DATABASE_URL"
   ```

5. Restart the existing process and check normal CRM health. Load the same protected file whenever the deployment or reboot process recreates the PM2 process environment.

   ```bash
   sudo -u wacrm -H bash -lc '
     set -e
     set +x
     cd /var/www/wacrm
     set -a
     . /etc/bisup-support-whmcs.env
     set +a
     export BISUP_WHMCS_TICKET_WRITES=false
     pm2 restart bisup-chat --update-env
   '
   curl --fail --silent --show-error --output /dev/null https://chat.bisup.com/login
   ```

Smoke checks for this build cover the login, inbox, messaging and worker authentication. Expect **Temporarily unavailable** in the WHMCS sidebar for the configured workspace until the compatible codec is deployed. After the codec is confirmed, use designated accounts to verify approval, decline, expiry, revoke, delegated scopes, separation between accounts and conversations, pending inquiry delivery, and restart recovery. Include a forwarded link, wrong selected client, and login recovery in staging. Keep ticket writes off throughout those checks.

## Rollback

Disable the WHMCS worker schedule. Restore the recorded application build through the existing release process if necessary. Keep migration 084 applied. If rolling back to callback-era code, set the legacy `WHMCS_API_IDENTIFIER`, `WHMCS_API_SECRET`, and `WHMCS_VERIFICATION_SIGNING_SECRET` to empty in the trusted PM2 restart environment, so the old integration stays disabled. The migration also removes the old callback RPC permissions. Preserve the original database backup and encryption key and reconcile uncertain writes through the addon staff tools.

## Local checks

Run the standard npm suite, lint, TypeScript and the production build. Run [the integration SQL](../supabase/tests/bisup_omnichannel.sql) on a disposable database after the full migration chain. The integration fixture rolls back its data. Real addon interoperability and real channel delivery require authenticated staging checks.

Local release validation passed 2,036 automated tests. The disposable PostgreSQL run used PGlite with minimal Supabase auth and storage fixtures, applied all 82 migrations, and passed the integration SQL. A separate legacy grant seeded before migration 084 was revoked and retained in audit history. The production build used placeholder public Supabase settings.
