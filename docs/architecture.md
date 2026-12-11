# Bisup Chat architecture

Bisup Chat extends the MIT-licensed WACRM Next.js App Router project. A Supabase `accounts` row is the current workspace boundary. Supabase Auth and profile membership resolve the workspace and role. PostgreSQL stores CRM records and rules. Realtime refreshes the agent inbox and Storage serves authorized media.

## Application audit

| Area | Existing implementation and extensions |
| --- | --- |
| Inbox | Browser reads through RLS and subscribes to conversation and message changes. Pagination exists for message history. The conversation list includes channel names and a channel filter. |
| Contacts | Contacts, tags, notes, custom fields and deal pipelines reuse the workspace tables. Additional WhatsApp lines and text channels keep provider identities separate. |
| WhatsApp | Meta Cloud API provides inbound, outbound, media, templates, campaigns and delivery status. The routing key is the recipient business phone number ID. When available, the stored WABA ID must also match the signed event. |
| Telegram | Multiple Bot API connections can receive and send private-chat text. Inbound updates write to the shared messages table before returning success. |
| Messenger and Instagram | Facebook authorization, scoped Page or linked Instagram asset selection, signed private-text webhooks and standard 24-hour agent replies. |
| Website chat | A standalone script supports per-site guest text conversations. The agent participates through the normal inbox. The widget fetches recent history while open. |
| Team | Workspace owner, admin, agent and viewer roles, invites, manual assignment and presence. |
| Sipalu One | Preset for the existing OpenAI-compatible provider. The existing reply drafts, WhatsApp auto-replies, usage logs and knowledge base stay in the workspace. |
| WHMCS | A single deployment-configured workspace can look up a contact by email and display selected client, service, domain and invoice fields. |
| Automation | The existing workflows, deferred runs and flow graphs remain in use for WhatsApp. Text channel ingress currently writes messages and updates the inbox. |
| Reports | The existing Overview is complemented by channel activity grouped from PostgreSQL rows. Reports filter by UTC date range, channel and current assigned agent. |
| API and jobs | Route handlers under `src/app/api` expose dashboard operations, provider callbacks and the public v1 API. Existing flow and automation cron endpoints resume deferred work. |

## Runtime paths

- **WhatsApp** validates Meta's signature, resolves the destination phone configuration, matches the customer within its line, writes an idempotent message and dispatches existing WhatsApp events. Replies, reactions, flow sends and AI typing use the conversation's channel.
- **Telegram** validates the per-bot webhook secret after resolving the channel. The shared text-ingress RPC commits the contact, thread, message and unread count in one transaction.
- **Website chat** validates the widget's allowed origin and derives a scoped identity from the visitor's random browser session. It shares the text-ingress RPC. Visitors retrieve only messages belonging to their session's thread.

See [database architecture](database-architecture.md), [integration setup](integration-guide.md), and [completion and remaining scope](development-roadmap.md).
