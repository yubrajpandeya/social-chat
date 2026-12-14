# Bisup Chat hosting support rollout

This release adds canonical Meta support-message reconciliation, a responsive contact drawer, verification-link controls, public website diagnostics, and a signed read-only client for WHMCS Management Gateway v1.

## Capabilities

| Capability | Status |
| --- | --- |
| Meta echo, history and Realtime reconciliation | Implemented. A service-only RPC reconciles AI attribution against the provider's message ID. The inbox merges a send receipt using the canonical row ID. Coverage uses a disposable database and a browser fixture. |
| Desktop sidebar and mobile customer drawer | Implemented. The sidebar owns its vertical scroll and includes Overview, Services, Domains, Billing, Tickets and Diagnostics. |
| Verification | Implemented. Request and send immediately, generate for manual use, copy, insert into the reply draft, send, resend, or stop the request in this inbox. A manual send is audited and claimed once per request ID. |
| Public website diagnostics | Implemented. Staff can check DNS, NS, MX, HTTPS status, TLS hostname and trust, expiry, safe response headers and timing, then insert a summary into the reply draft. DNS lookup supports A, AAAA, CNAME, NS, MX, TXT, SOA and CAA across three fixed recursive resolvers. |
| Provider-independent AI routing | Implemented behind `BISUP_HOSTING_AI_TOOLS`. OpenAI and Anthropic use native proposals with a structured fallback. OpenAI-compatible providers, including Sipalu One, use structured proposals unless `BISUP_COMPATIBLE_NATIVE_TOOLS` is enabled. Bisup Support uses a separate structured request through its authenticated, quota-controlled integration. |
| Gateway account management reads | Implemented behind `BISUP_WHMCS_GATEWAY_READS`. The CRM uses the existing BS1 signer, discovers read scopes, and validates a matching customer grant before requests. Service detail, domain detail, nameserver and lock reads, invoice filters and exact balances, credit, and transactions are available in the sidebar. Authenticated staging verification is pending. |
| Private customer inquiries | Existing Secure Link v3 worker resumes supported record inquiries after approval. A specific invoice inquiry can use the gateway balance when enabled. The gateway remains authoritative for ownership and permission checks. |
| DNSSEC, authoritative delegation comparison, RDAP, dedicated email DNS workflows, IPv4/IPv6 HTTP comparisons | Pending. Current resolver comparisons describe the responses observed from the configured recursive resolvers. |
| Tickets, domain mutations, EPP and staff operation orchestration | CRM operations remain gated or pending. The installed addon determines which operation capabilities exist. EPP must stay in the WHMCS browser. |
| WHOIS, module-specific DNS, forwarding, child nameservers and hosting telemetry | Require verified registrar or provisioning-module adapters where available. |
| Production hosting changes, restoration, recreation and termination | Keep under the existing staff authorization process. Account verification alone authorizes reads within the granted scopes. |

Stopping a pending check prevents the CRM from accepting that challenge. Secure Link v3 does not expose a remote challenge-cancellation endpoint. Previously sent URLs remain subject to the addon's own expiry. The CRM discards the encrypted URL when it begins exchanging an approval or settles the challenge.

The diagnostic engine uses Node.js 22 and needs no additional VPS packages. It connects directly to a validated public IP with the original TLS hostname, permits standard ports, and follows only same-site redirects. It sends HEAD requests and captures allowlisted response headers. The exported report omits redirect query strings and paths. Worker and workspace limits currently apply per Node.js process. Cross-origin redirects are reported as stopped. Website outcomes are observations, so a 403 or 503 alone does not identify the underlying failure.

WHMCS retains the business logic through the installed gateway and native Local API. [WHMCS API index](https://developers.whmcs.com/api/api-index/) [WHMCS Local API](https://developers.whmcs.com/api/internal-api/) [Registrar function index](https://developers.whmcs.com/domain-registrars/function-index/)

## Validation

```sh
npm ci
npm exec -- next typegen
npm run typecheck
npm run lint
npm test
npm run build
npx playwright install chromium
npm run test:inbox-browser
```

Run `supabase/ci/meta-checks.sql` and `supabase/tests/bisup_omnichannel.sql` against a disposable database after applying the migrations. Browser tests use synthetic Supabase and WHMCS fixtures and exercise the actual Next.js inbox in Chromium. Live provider testing requires designated test domains and accounts. Verify that extended read scopes are enabled for the staging integration and test a partially paid invoice before enabling Gateway reads. Test AI provider tool responses on staging before enabling automatic proposals.

## Manual VPS rollout

Use the existing application user, PM2 process, protected deployment environment and `scripts/deploy-bisup.sh`. The deployment script builds the checkout, backs up the database and storage, applies migrations and restarts PM2. Migrations `086` and `087` must go with this application build. Keep the existing WHMCS and PM2 secrets in their trusted environment and retain the five-second WHMCS timer.

```sh
cd /var/www/wacrm
test -z "$(git status --porcelain)" || exit 1
git fetch origin refs/heads/feature/bisup-omnichannel-platform
git log -1 --oneline FETCH_HEAD
git merge --ff-only FETCH_HEAD
export BISUP_WHMCS_TICKET_WRITES=false
bash scripts/deploy-bisup.sh --apply
sudo systemctl status bisup-whmcs-poll.timer --no-pager
curl --fail --silent --show-error --output /dev/null https://chat.bisup.com/login
```

Keep both new opt-in features off in the production PM2 environment until the relevant staging checks pass. Apply the rollout from the reviewed feature commit and use the existing deployment environment described in the [VPS deployment guide](deployment-guide.md). For an application rollback, restore the recorded prior build and keep the additive migrations applied.
