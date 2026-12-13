# WHMCS Secure Verification v3

## Release and compatibility status

The CRM uses a signed addon transport, durable verification state, and an encrypted, conversation-bound grant. The installed addon handles one-click approval after client-area login and account selection. The migration retires the legacy callback and invalidates the previous CRM grants. Existing messages, customer records, AI configuration, audit records, and submitted ticket links remain in place.

The [production codec](../src/lib/integrations/whmcs-addon-codec.ts) follows the original `Bisup-Support-Verification-v1.0.0-RC` package's `docs/openapi.yaml`, `docs/client.mjs`, API router, and PHP implementations, including the `Whmcs.php` shipped in the Login Hotfix and the `Verification.php` shipped in Secure Link Patch v3. The production codec enables verification and customer reads for the workspace configured on the server. Ticket creation and replies stay disabled pending separate validation.

- The client unwraps `{ "ok": true, "data": ... }`. Challenge and grant expiry values are Unix seconds. A cancelled challenge ends polling and is shown as declined. The CRM verifies that an approval URL points to the configured WHMCS client area and names the same challenge.
- The CRM encrypts the remote grant ID with the token. Session validation must match the stored grant, client and user. The CRM uses only the scopes that are still authorized. A known invalid grant or changed permissions ends access. An authentication or transport failure leaves the local grant intact and the request unavailable. A validation request alone does not refresh the addon's 15-minute idle timeout.
- The addon checks record ownership against the grant's client in WHMCS before sending projected rows. The CRM checks the account response's client ID and requested detail IDs. List reads follow the same collection's signed `/page/{offset}` routes in 50-record increments, up to four pages per read. Ticket reads show summary fields and exclude reply content.
- An account-specific question requests only the matching read scope. Staff can request an individual read scope for a delegated user, or all read scopes for a user eligible to approve them.

On the WHMCS host, compare the installed API files with the reviewed release packages from the hosting account that owns the addon. Adjust the addon path if WHMCS uses a different document root.

```bash
cd "$HOME/public_html/modules/addons/bisup_support" && sha256sum --check <<'SUMS'
213250c7c7fe42ae36bd20090b61c50b74082f754b73b324d624a379c568e556  api.php
1f2b38b39ec2a9e3cd3c922fa4b38944302a2cd60465668c8e85a217d6d524ed  src/Api.php
93080768c1d546cb8c3dfa1e1319452adc4ee38d478100fa11179d31e6c7c4fe  src/Core.php
3a67b4c01fa4413d5ced6348ff799b9ae18d1e34318ea4c0f6e05b45c310b644  src/Whmcs.php
dc69e83212df43308d51c1337aeda1df7cb1dabc0a0a62daa29e18598562b814  src/Verification.php
SUMS
```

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

The dedicated worker is `GET /api/integrations/whmcs/cron` with `x-cron-secret`. Schedule it once per minute under the application user. A lease prevents duplicate exchange during overlapping scheduler invocations. Challenge status reads back off for transients and rate limits, subject to the remote expiry and a maximum of 30 polls. The exchange POST and ambiguous channel sends are attempted once. A stale exchange requires a fresh approval link. An uncertain confirmation stays held, and staff can verify the account state in the inbox. The worker reports `enabled:true` when the addon environment is available for the configured workspace.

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

Run this rollout from the VPS with Node.js 22 and the existing `wacrm` and PM2 configuration. This release requires the already-applied `084_whmcs_addon_verification.sql` and adds no migration. Set `release` to the full reviewed codec commit SHA. The in-place build stops `bisup-chat` until the build and restart complete.

```bash
release='FULL_CODEC_COMMIT_SHA'
sudo -u wacrm -H bash -lc '
  set +x
  set -eu
  cd /var/www/wacrm
  test -z "$(git status --porcelain)"
  git rev-parse HEAD
  git fetch origin refs/heads/feature/bisup-omnichannel-platform
  git merge-base --is-ancestor "$1" FETCH_HEAD
  git merge-base --is-ancestor HEAD "$1"
  set -a
  . /etc/bisup-support-whmcs.env
  set +a
  export BISUP_WHMCS_TICKET_WRITES=false
  pm2 stop bisup-chat
  git merge --ff-only "$1"
  npm ci
  npm run build
  pm2 restart bisup-chat --update-env
  pm2 status bisup-chat
  git rev-parse HEAD
' _ "$release"

curl --fail --silent --show-error --retry 10 --retry-connrefused --retry-delay 2 \
  --output /dev/null --write-out 'Local HTTP %{http_code}\n' http://127.0.0.1:3000/login
curl --fail --silent --show-error --retry 10 --retry-delay 2 \
  --output /dev/null --write-out 'Public HTTP %{http_code}\n' https://chat.bisup.com/login
sudo -u wacrm -H /usr/local/libexec/bisup-whmcs-poll
```

Use designated accounts to smoke-test the authenticated flow with fresh links. Cover approval, decline, expiry, revocation, delegated scopes, account and conversation isolation, every exposed read, pending inquiry delivery, and restart recovery. Include account selection, forwarded links and login recovery in staging. Keep ticket writes off throughout those checks.

## Rollback

Disable the WHMCS worker schedule. Restore the recorded application build through the existing release process if necessary. Keep migration 084 applied. If rolling back to callback-era code, set the legacy `WHMCS_API_IDENTIFIER`, `WHMCS_API_SECRET`, and `WHMCS_VERIFICATION_SIGNING_SECRET` to empty in the trusted PM2 restart environment, so the old integration stays disabled. The migration also removes the old callback RPC permissions. Preserve the original database backup and encryption key and reconcile uncertain writes through the addon staff tools.

## Local checks

Run the standard npm suite, lint, TypeScript and the production build. Run [the integration SQL](../supabase/tests/bisup_omnichannel.sql) on a disposable database after the full migration chain. The integration fixture rolls back its data. Real addon interoperability and real channel delivery require authenticated staging checks.

The disposable PostgreSQL harness uses PGlite with minimal Supabase auth and storage fixtures. It also checks that a legacy grant seeded before migration 084 is revoked and retained in audit history.
