# Bisup Chat feature completion

| Capability | Status in this branch |
| --- | --- |
| Workspace and channel architecture | Implemented with a backward-compatible data backfill, connection directory and channel-aware inbox. |
| Multi-number WhatsApp | Additional manually configured numbers, credential updates, health lookup and pause or resume. Campaigns and templates remain on the primary line. A different phone number joins as a separate line. |
| Meta Embedded Signup and Coexistence | Pending. Eligibility, App Review, business verification and test assets are required before implementing and validating the official synchronization workflow. |
| WhatsApp archive migration | One-to-one WhatsApp text exports can be previewed and imported into an existing thread. ZIP, JSON, attachments and official provider history synchronization are pending. Existing CSV contact imports continue to work. |
| Facebook Messenger and Instagram DMs | Facebook OAuth and asset selection, signed text webhooks and standard 24-hour agent replies. Instagram requires a Page-linked professional account. Live App Review and provider testing, media, read receipts, history synchronization and standalone Instagram Login are pending. |
| Telegram | Private text, multiple bots, button to register the official webhook and inbox agent replies. Media, automated replies and provider-side disconnect management are pending. |
| Website chat | Guest text, an installation snippet, per-site origin controls, browser-session persistence and inbox replies. Visitor authentication, attachments, pre-chat intake and advanced availability are pending. |
| Email | Pending. Provider-backed inbound handling, threading, replies, attachment safety and delivery reconciliation are still needed. |
| Customer CRM and team | Existing customer profiles, tags, notes, pipeline, workspace roles, presence and manual assignment. Cross-channel identity linking, departments and SLA-based routing are pending. |
| Sipalu One | Configurable model preset with the existing key validation and knowledge base. New AI modes, per-channel controls and dedicated language evaluation are pending. |
| WHMCS | Read-only client, service, domain and invoice lookup in the inbox. Synchronization, tickets, orders and verified customer self-service are pending. |
| Automation | Existing WhatsApp flows and workspace automation. Cross-channel triggers, Facebook and Instagram tools and WHMCS actions are pending. |
| Reports | Channel activity, counts, response and resolution averages, date and assignment filters, and CSV export. Department and SLA metrics, AI or automation outcomes, customer satisfaction and advanced trends are pending. |
| SaaS operations | Existing workspace tenant isolation. Organization hierarchy, entitlements, billing, platform administration and white-label controls are pending. |
| Job durability | Telegram and website chat commit before acknowledgement. The legacy WhatsApp callback still uses request-backed follow-up processing. A durable queue with retry leases, replay and dead-letter monitoring is pending. |

Validate the installed Meta, Telegram, Sipalu and WHMCS connections in staging. Workspace data from a live instance is needed to verify operational metrics and production-scale performance.

Local verification covered migration replay with a populated WhatsApp account, channel routing and isolation, live and imported message deduplication and reporting queries. Browser verification covered the website widget with a controlled test endpoint. Staging should use the deployed Supabase Auth, PostgREST, Realtime and Storage services and authorized provider test accounts.
