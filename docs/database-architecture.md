# Database architecture

| Migration | Purpose |
| --- | --- |
| 070 | Adds the RLS-protected channel registry, backfills existing WhatsApp configurations and threads, permits additional numbers, and scopes customer matching and credential grants. |
| 071 | Adds service-only channel credentials, provider recipient identities and an atomic text-ingress function for Telegram and website chat. |
| 072 | Adds an authenticated channel activity function that runs under the caller's RLS. |
| 073 | Adds the historical message flag and an administrator-controlled, idempotent text history importer. The report excludes imported messages from live activity. |
| 074 | Adds globally unique Messenger and Instagram asset routing, scoped Page IDs and short-lived encrypted OAuth grants. |
| 075 | Adds Meta channel pause/disconnect state, Page subscription leases and server-only audit logging. |
| 076 | Adds provider profile fields, conversation/reply IDs, deduplicated message ingestion and receipt, profile and media queues. |
| 077 | Adds leased history jobs, atomic checkpoints, profile enrichment and attachment completion. |
| 078 | Adds private Meta media, expiry and erasure, and Realtime for contact and channel updates. |

`channels.account_id` links each connection to an existing workspace. The initial WhatsApp number is the primary line for account-wide templates, campaigns and phone-based public API sends. Migration 070 backfills its ID into existing conversations. Threads created before any connection is available bind when the primary number is first connected. Disconnecting preserves the channel record and linked conversations.

Contacts for the original WhatsApp line and manually created CRM contacts use the default identity scope. Additional lines store a channel scope on their contacts. The same phone or business-scoped ID can exist on two lines without conflating their threads. Telegram and website chat use a unique channel recipient ID. Each contact record still has one conversation within a workspace. The application does not automatically consolidate identities across different channels.

Composite foreign keys enforce workspace ownership for contact, conversation and WhatsApp configuration channel references. The service role alone writes provider channel identities. Immutable conversation routing limits the effect of changing the primary number or a contact's settings.

`receive_channel_text` requires a connected channel and deduplicates the provider message ID within its thread. Creation, preview and unread updates share its transaction. Inbound and agent text use the same existing Realtime tables. Agent replies to Telegram are confirmed by Telegram before saving to the inbox.

The channel report counts inbound customer messages and outbound agent or bot messages by message creation time. Failed counts are outbound rows currently marked failed. New threads are created in the range and resolved threads have their recorded close in the range. First response is measured from the first inbound in the period to the first successful human reply before the period ends. Resolution is thread creation to the latest recorded close. A reopened conversation clears the recorded close. Agent filtering uses the current assignment.

Apply the versioned SQL in order. Reverting to a single-number schema after accepting messages from additional channels requires a planned database restore or conversion. See [deployment and rollback](deployment-guide.md).
