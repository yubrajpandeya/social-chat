# Channel and integration security

## Tenant access

Supabase membership RLS scopes authenticated reads. Administrator route handlers validate signed-in identity and workspace role before updating connections. Agent-only routes validate the workspace before sending or loading WHMCS data. Server-credential queries use the target workspace or a channel already resolved within the workspace.

WhatsApp access and verify tokens are server-readable only. The settings UI receives a flag indicating whether the verify token exists. Telegram bot and webhook credentials are AES-256-GCM encrypted using `ENCRYPTION_KEY` and remain in the service-only credentials table. Keep that key alongside secure backup materials. Restoring encrypted rows requires the same key.

Messenger and Instagram use encrypted Page tokens in that same server-only table. Facebook authorization uses an expiring HTTP-only state cookie bound to the signed-in administrator and workspace. Eligible assets are held in an expiring encrypted grant scoped to that administrator. Each Meta asset can route to one workspace per channel type.

Provider webhooks validate signature or a per-bot secret before reading messages. Telegram requests use fixed API methods and a fixed host with redirects disabled. The website widget requires an exact allowed origin, sends rate-limited requests and keeps each high-entropy visitor session separate. Browser Origin validation constrains embedding and CORS. The visitor session is the credential for reading that session's messages.

WHMCS uses a server-configured HTTPS endpoint and a credential scoped to read-only commands. Its responses are field-allowlisted and matched to the requested WHMCS customer. The integration is for authenticated agents. Customer-facing tools require a separate verified identity flow before exposing account or billing data to customers.

## Remaining operational work

Use a staging workspace to verify role boundaries and actual provider credentials. The repository includes database checks for channel isolation, routing, replay, privilege grants and report aggregation. Review inherited contact and campaign permissions against the deployment's support policies. The in-memory limiter is per Node process. Multi-process rate limits, durable webhook jobs, a unified audit log, retention policies and formal production security review remain open.
