# Bisup Support and verified WHMCS

## Deployment status

Bisup Chat includes the queue, provider, verification callback, WHMCS gateway, staff sidebar, ticket workflow, and diagnostics. The support server and WHMCS module are independently deployed dependencies. Treat the callback below as a proposed integration contract until the module owner confirms it against the installed module. Confirm the upstream integration token, quota, and scope with the Bisup Support owner before enabling live auto-replies.

## Bisup Support API

The default HTTPS origin is `https://support.bisup.com`. An operator can set an alternate HTTPS origin for staging. Paths and authentication come from the server configuration.

| Request | Expected behavior |
| --- | --- |
| `GET /health` | Reachability check reported by Configuration and Playground |
| `POST /api/v1/chat` | Body `{"message":"ma lai hosting chayo","conversation_id":null}`. Later requests reuse the remote ID. |
| `GET /api/v1/chat/{conversation_id}/messages` | History lookup for a known remote conversation during failure investigation |

The Chat adapter expects `conversation_id`, `reply`, `status` and optional `sources`. Supported statuses are `open`, `handoff`, and `resolved`. The public call receives the current customer turn. Bisup Support owns the model, prompt, retrieval, conversation memory, tone, identity, language, and escalation decision. The integration uses the documented public shape until the provider publishes a versioned contract for verified sessions, allowlisted action proposals, structured handoff departments, and request idempotency. A chat reply is delivered through its original channel. Token counts and model configuration are unavailable for this provider.

Bisup Chat has an optional server-only Bearer credential slot for the credential issued to this integration. Public requests can run anonymously in the playground. Test live anonymous replies only on an isolated staging deployment with `BISUP_SUPPORT_ALLOW_ANONYMOUS=true`. Bisup Chat shares a database-backed 15-POSTs-per-minute budget for worker and playground calls. The provider applies its own IP-based limits. Set a larger authenticated budget only after the upstream quota is agreed.

A handoff uses the general workspace roster in member order, with the configured fallback assignee when the roster is empty. The existing handoff transaction assigns an eligible agent, notifies the roster, pauses automation, and records activity. It sends the provider's acknowledgment once routing succeeds. A null acknowledgment leaves the thread with staff. Configure whether a resolved conversation closes in the inbox. Either choice resets the remote conversation on the next new issue.

## WHMCS module callback v1, pending module-owner confirmation

The module must accept a `challenge` query parameter on its HTTPS verification page. The opaque token is valid for ten minutes and maps to one workspace, channel and CRM conversation. The database stores its SHA-256 digest. The module must require an authenticated WHMCS session, a selected client account with appropriate rights, an internally validated Support PIN and explicit confirmation. Keep the PIN and any login secrets in the WHMCS session. Rate-limit PIN entry in the module and omit the challenge and PIN from access logs, analytics, and external referrers. Use the WHMCS module's own login checks and CSRF protection.

The module calls `POST /api/integrations/whmcs/verify` on the same environment of Bisup Chat that issued the link. Send a UTF-8 JSON body at most 4 KiB.

```json
{
  "version": 1,
  "challenge": "<opaque token from the verification link>",
  "client_id": "123",
  "scopes": ["account", "services", "domains", "invoices", "tickets", "ticket.create", "ticket.reply"],
  "expires_at": "2026-12-12T12:00:00Z"
}
```

`X-Bisup-Timestamp` is the current Unix time in seconds. `X-Bisup-Signature` is lowercase hex HMAC-SHA256 of `timestamp + "." + rawRequestBody`, keyed by the dedicated `WHMCS_VERIFICATION_SIGNING_SECRET`. This secret is independent of both the WHMCS API role credential and the Bisup Support token. Sign the exact bytes submitted. Bisup Chat accepts a five-minute clock skew, atomically consumes the challenge, and caps successful grants at eight hours. A successful request returns `200 {"verified":true}`. Expired, consumed or invalid challenges return a generic 400. On an uncertain callback response, have the customer check the verification state in chat before attempting verification again.

Treat a person's social name, email, phone, or identity as ordinary contact data. The inbox can read WHMCS data only for the verified client ID and permitted scopes. Agents can request or disconnect verification, view a granted account snapshot with masked email, and send a ticket preview. Workspace administrators can open the authorized client in WHMCS if an admin URL is configured. WHMCS still authenticates the staff member independently.

### Supported customer commands

Bisup Chat handles common account-related requests with localized templates. These commands select the same deterministic gateway and make record selection explicit.

| Message | Operation |
| --- | --- |
| `/verify` | Issue a new verification challenge |
| `/account` | Account status |
| `/services [id]` | Services, or a specific service status and renewal date |
| `/domains [id]` | Domains, or a specific domain status and expiry |
| `/invoices [id]` | Unpaid invoices, or a specific invoice's status, amount and due date |
| `/tickets [id]` | Support tickets, or a specific ticket's status |
| `/ticket` | Start guided ticket intake. The chat asks for a subject, description, configured department and optional owned service. |
| `/ticket technical \| summary \| description \| service ID` | Provide the details in one message. Service ID is optional. Departments are technical, billing, sales and general. |
| `/ticket-reply ticket ID \| reply` | Prepare a reply for a ticket owned by the verified client |
| `CONFIRM <request ID>` | Submit the exact reviewed draft while the grant is active |
| `/cancel-ticket` | Discard an open intake or an unsubmitted preview |
| `/feedback 1` through `/feedback 5` | Rate the latest support reply from the past seven days |

Ticket creation and replies require an explicit customer confirmation recorded on the same channel and conversation. The guided flow keeps the collected details in Bisup Chat and clears expired or revoked drafts. The configured AI reply cap applies to generated support replies, so completing the localized verification and ticket prompts does not consume that cap. The sidebar can submit an existing confirmation when staff own the thread. An atomic claim allows at most one upstream write attempt for that preview. WHMCS must return success and a ticket number before Bisup Chat reports success. WHMCS department configuration handles its usual ticket notifications. The outgoing link opens the authenticated client area without a ticket access code. A lost or uncertain response requires checking the ticket in WHMCS before another request is created. An action under review stays blocked for that thread until reconciled.

Record ownership is checked against the active grant, including exact-ID requests. Staff-only account fields are loaded on demand and never used as LLM context. Previews contain user- or staff-provided issue details and reject credential-like input. For unsupported operations, use the existing approved support procedures.

## Staging deployment

1. Use a disposable or designated staging Supabase project, staging HTTPS app, staging WHMCS module, test channels, and test accounts with distinct client IDs. Apply repository migrations through `083_whmcs_guided_ticket_intake.sql` in order. Keep the previous provider settings available securely for rollback.
2. Configure the environment from `.env.example`. Use a dedicated WHMCS API role limited to `GetClientsDetails`, `GetClientsProducts`, `GetClientsDomains`, `GetInvoices`, `GetInvoice`, `GetTickets`, `GetTicket`, `OpenTicket` and `AddTicketReply`. Set only real department IDs. Configure API egress allowlisting as applicable. [WHMCS API access control](https://developers.whmcs.com/api/access-control/) and [API reference](https://developers.whmcs.com/api-reference/).
3. Schedule `GET /api/ai/bisup/cron` on staging every 15–30 seconds using `x-cron-secret: <AUTOMATION_CRON_SECRET>`. A scheduler supporting only minute intervals can run it every minute with higher queue latency. A 503 indicates a database or environment problem. Check the worker heartbeat and queued/review totals in **AI Agents → Usage**.
4. Select **Bisup Support** under **AI Agents → Configuration**. Configure the general roster, opt in test channels and check the resolution setting. Use a reply cap high enough for complete test scenarios. Leave auto-reply off while running the Playground and the handoff, verification and mock ticket simulations.
5. Have native Nepali speakers review all four explicit test modes and automatic switching. Use the brief's short ambiguous turns after a Roman Nepali or Unicode conversation, hosting inquiries, WordPress follow-ups, domain questions and escalation. Mark each applicable answer accurate or requiring correction. Have business owners verify claims and source links for current services, plans and support policies.
6. Activate auto-reply on staging only. Test a real designated thread on WhatsApp, Messenger, Instagram, Telegram, and the website. Test concurrent messages, duplicate deliveries, history imports, a handoff with a null reply, missing roster, staff takeover during generation, and a resolved conversation followed by a new issue.
7. Check unverified and expired grants, replay rejection, revoked access, a different customer and workspace, mismatched record IDs, and restricted scopes. Create and reply to a test ticket after confirmation. Retry the same confirmation and check that WHMCS has one write. Test interrupted provider and send requests with a stub or controlled staging proxy, then review the queue and reconcile any uncertain outcome.
8. Record sign-off from the provider, WHMCS module owner, operations and native reviewers before enabling any customer-facing environment.

## Worker operations and rollback

Social channel jobs and pending WhatsApp jobs commit with the inbound message. WhatsApp work stays pending while flows and automations decide ownership. Unsettled decisions go to staff review. The worker processes one active job per conversation in stored message order. An older webhook arriving after a newer message was already processed goes to review. Transient 429 responses use bounded backoff. A possibly processed POST is held for staff review. History lookup checks availability for a known remote ID, since the public response contract lacks a request-correlation field. Delivery with uncertain outcome is also held for review. Confirm remote state and the original social channel before resuming. The application cannot retract a send already accepted by the channel.

Disable Bisup auto-reply in Configuration first and stop the staging scheduler. Staff can continue ordinary inbox replies. Revoke the remote integration credential and verification signing secret if they were exposed or if access should end. Restore the previous provider and re-enter its key and verified business configuration if rolling back. Leave additive migrations in place to preserve state and audit history. Keep the email-based WHMCS lookup retired if reverting app code. For reconciliation, authorized operators can inspect job phase, issue code, conversation ID, and ticket-action state server-side. Check WHMCS and the original channel before settling a held action. Restrict operational reports to aggregate data and record IDs. Keep audit and ticket-draft retention aligned with the organization's support retention policy.

## Versioned knowledge workflow on the support server

Give each resource a stable topic ID and immutable revisions. Every revision should contain a source URL, source owner, last-verified date, change rationale and the reviewer identity. Store intent, service area, customer language coverage, status (`draft`, `approved`, `published`, `retired`) and the previous revision reference. Only an administrator can approve publication. The retrieval index should consume published revisions and retain the source URL and version so responses can be traced and rolled back. Re-review plans, prices, and policies on change, and put incident communications on an expiring publication schedule.

Maintain published coverage for shared and reseller hosting, VPS and Nepal VPS, registration and transfers, SSL, email, migration, DNS, cPanel and DirectAdmin, WordPress, Laravel, Node.js, billing and renewals, refunds and cancellations, backup and restoration, incidents, and support procedures. Verify claims against approved Bisup sources and test English, Nepali Unicode and Roman Nepali after publishing. The support server owner needs to implement or confirm this workflow. Bisup Chat displays source information returned by the provider.

## Local verification

Run `npm exec -- next typegen`, `npm run typecheck`, `npm test`, and `npm run build`. Run `supabase/tests/bisup_omnichannel.sql` with a privileged connection to a **disposable** database after applying the migrations, for example `psql -v ON_ERROR_STOP=1 -f supabase/tests/bisup_omnichannel.sql`. It covers the queue, duplicate IDs, takeover, workspace and record boundaries in the database, challenge replay, ticket confirmation claims, per-workspace quotas, and app-role grants. Tests roll back their fixtures.

Local validation passed 2,018 automated tests and the Next.js production build using placeholder public Supabase settings. The PostgreSQL run applied all 81 repository migrations to PGlite with stock PostgreSQL extensions and minimal Supabase auth/storage fixtures. The integration SQL passed. The live provider OpenAPI and health endpoint were reachable. Staging with hosted Supabase, the WHMCS module, real channel connections, and native-speaker review remains part of activation.
