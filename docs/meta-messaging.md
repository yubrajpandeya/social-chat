# Messenger and Page-linked Instagram

Bisup Chat uses Facebook Login and the Facebook Graph API for both platforms. Instagram requires a professional account linked to a Facebook Page. The Page token stays encrypted on the server. The Instagram business ID routes webhooks, while Instagram-scoped customer IDs identify customers inside that channel.

## Connect and verify a channel

1. Set the Meta variables in [.env.example](../.env.example) using the existing deployment secret store. Keep the current `ENCRYPTION_KEY`.
2. In Facebook Login, register `https://chat.bisup.com/api/channels/meta/oauth/callback` as the OAuth redirect for production. Use the matching origin in staging.
3. Configure both the Page and Instagram webhook objects with `https://chat.bisup.com/api/channels/meta/webhook` and the same `META_SOCIAL_VERIFY_TOKEN`. On Page, enable `messages`, `message_echoes`, `message_deliveries`, `message_reads`, `message_edits` and `message_reactions`. On Instagram, enable `messages`, `messaging_seen`, `message_edit` and `message_reactions`. Instagram sends business message echoes in `messages`. [Page subscribed apps](https://developers.facebook.com/docs/graph-api/reference/page/subscribed_apps) · [Instagram messaging webhooks](https://developers.facebook.com/documentation/business-messaging/instagram-messaging/webhooks)
4. In **Channels**, connect the approved Page or its linked Instagram account. For an existing account use **Manage → Reconnect account** to subscribe the newly enabled webhook fields and keep the existing channel and custom name.
5. Open **Manage → Check connection health**. Verify token validity and expiry, permissions, the asset and Page subscriptions, customer profile access and Conversations API access. Profile access is checked on one existing customer and may differ for other customers. If the Page was omitted from OAuth, check its portfolio assignment and messaging task, then reauthorize and select the Page and Instagram asset.

### Permissions and App Review

| Permission or feature                          | Purpose                                                                                                                                                                                                            |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `pages_show_list`                              | Discover Pages granted in Facebook Login.                                                                                                                                                                          |
| `pages_manage_metadata`                        | Subscribe and unsubscribe the app and check the Page subscription. Also required for Page-linked Instagram webhooks and conversation access.                                                                       |
| `pages_messaging`                              | Messenger send, receive and history access. The existing shared Facebook Login flow also carries it for Page-linked Instagram and the Graph conversation/message detail endpoints.                                 |
| `pages_read_engagement`                        | Page discovery and Messenger history. The Page-linked Instagram profile endpoint also documents this permission.                                                                                                   |
| `business_management`                          | Business Portfolio Page discovery and grants. Use it in the Login for Business configuration only when portfolio assets require it. Bisup's plain OAuth fallback requests it to preserve portfolio Page discovery. |
| `instagram_basic`, `instagram_manage_messages` | Discover the linked professional account and access Instagram messaging, history and profiles. These are the Facebook Login scopes.                                                                                |
| Business Asset User Profile Access             | Messenger profile fields require this reviewed feature with Advanced Access. Check **App Review → Permissions and Features**.                                                                                      |

For external workspaces and users without app roles, request Advanced Access for the permissions each reviewed flow calls and obtain the Page or Instagram account owner's asset grant. Meta requires a verified business for Page-linked Instagram Conversations API access. The Page token must come from a person with the documented Page tasks. A customer interaction must grant profile access. An Instagram DM, icebreaker, or persistent menu interaction can grant consent. Profile reads may be unavailable for reasons including consent, a block, or a Messenger identity that Meta excludes. Bisup does not request contact phone, email, locale, timezone, or marketing permissions. [Page Conversations permissions](https://developers.facebook.com/docs/graph-api/reference/page/conversations/) · [Messenger User Profile API](https://developers.facebook.com/documentation/business-messaging/messenger-platform/identity/user-profile) · [Instagram User Profile API](https://developers.facebook.com/documentation/business-messaging/instagram-messaging/features/user-profile)

## History synchronization

Open **Manage → Sync conversation history**. Choose all available history, an inclusive date range in your browser timezone, conversations only, refresh existing conversations, or incremental sync. Select **Include available media** to queue downloads. Incremental sync skips threads with a recorded full-import timestamp at least as recent as the provider's latest activity. It revisits threads when media is explicitly requested. Refresh revisits provider threads already mapped to local customers.

The worker uses the Page Conversations edge filtered by platform, the conversation messages edge, and scoped detail lookups as needed. It uses opaque cursors for both levels of pagination. On Messenger it follows the default listing and checks the Other, Done and Spam folders, deduplicating across listings and displaying any unsupported filters. Instagram's Requests folder excludes conversations inactive for 30 days, and access to older message objects is limited. Group conversations are outside the one-customer inbox model. [Page Conversations](https://developers.facebook.com/docs/graph-api/reference/page/conversations/) · [Meta's Conversations API collection](https://www.postman.com/meta/messenger-platform-api/folder/22794852-255610cd-47f5-4f4d-b3fa-71aec360be9a) · [Message](https://developers.facebook.com/docs/graph-api/reference/message)

Counts show discovered and processed conversations, imported conversations, contacts and messages, duplicates, unavailable message details and downloaded media. Media downloads can finish after the message import. Cancel stops future checkpoints. Retry continues from the saved cursor. Start a new import to revisit the whole provider result set or if Meta expires the cursor. A historical message can update the inbox preview and is labelled as imported. It leaves live reply windows, unread counts, automation and delivery notifications untouched. A provider ID already recorded for a conversation is reused across live webhooks, native echoes, sends and imports.

## Messaging capabilities

| Capability | Messenger                                                                                                                       | Page-linked Instagram                                                                                                                                 |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| Outgoing   | Text, JPG/PNG/WebP/GIF, MP4, supported audio and recorded Ogg audio, PDF, message replies and reactions.                        | Same file picker limits. Send API availability can vary with Graph version and account rollout.                                                       |
| Incoming   | Text, media, stickers and GIFs when Meta supplies a downloadable attachment. Supported reply relationships and provider events. | Text, media and story replies/mentions or shared-post metadata when available. Native GIFs, stickers and disappearing media may not produce webhooks. |
| Status     | Send response/echo, confirmed delivery and read receipts, edits and deletions when received, reactions.                         | Send response/echo, confirmed seen receipts, edits and deletions when received, reactions.                                                            |

Channels use the standard 24-hour window for Bisup replies. Confirmed API rejections appear as failed sends. Bisup does not infer delivery from an accepted send or infer a failure from a missing receipt. Native sticker sending, forwarding a provider share or creating a Story reference are not exposed in the composer. An uploaded GIF is sent as an image attachment, and voice recordings are sent as audio. Share metadata is displayed when the provider only supplies a private post URL or unavailable media. [Meta Send API](https://developers.facebook.com/docs/graph-api/reference/page/messages/) · [Instagram messaging changes](https://developers.facebook.com/documentation/business-messaging/instagram-messaging/changelog/)

## Data and account lifecycle

- **Pause** stops local messaging and keeps the token and subscriptions. Use **Resume** and an incremental sync to recover provider-accessible messages sent during the pause.
- **Disconnect** pauses local messaging first, then removes applicable subscriptions and removes the stored credentials. A shared Page subscription stays in place while another connected Bisup channel depends on it, even across workspaces. If Meta cannot confirm unsubscribe, the channel remains paused with the credential held for a retry. If Meta reports a revoked token, Bisup clears the local credential. Check the provider-side subscription manually where the revoked token cannot inspect it.
- **Permanent delete** requires the disconnected channel's exact name and refuses to delete while contacts or conversations still reference it. Download the NDJSON export before removing those dependencies. The export contains messages, contacts and conversations with private attachment references. Download required files from the inbox separately. A complete export ends with a `complete` record.
- **Profile refresh** updates existing contact IDs. It preserves manually edited names, tags, notes, fields and assignment. Avatar caching is opt-in. The private `meta-media` bucket uses tenant paths, authenticated access, allowlisted provider HTTPS destinations, DNS filtering, size limits and file signatures. Profile and attachment storage expires according to the configured lifetimes.
- **Customer data deletion** is available to workspace administrators in the customer sidebar. Verify the customer's request and identify the matching workspace, channel and scoped contact before confirming. This removes the contact, conversations and queued media, schedules cached object removal, and retains a channel-scoped fingerprint to prevent reimport. Use the workspace's verified deletion request process for Facebook Login requests. A Facebook Login app-scoped ID cannot be assumed to identify a Messenger or Instagram contact. Register the production deletion instructions or callback required by the app's Meta setup and verify that workflow during App Review.

## Worker and launch checklist

Schedule an authenticated request to `GET /api/channels/meta/cron` every minute on the app host. Put the existing `AUTOMATION_CRON_SECRET` in the `X-Cron-Secret` header. Keep it in a private curl configuration or a scheduler secret. The worker claims short leases, processes bounded batches, retries transient and rate-limit errors and expires operational data. Keep Nginx's upstream read timeout at least 60 seconds for this route and the normal webhook and export paths available over HTTPS.

On the self-hosted server, an operator can create a mode-0600 curl configuration for the PM2 service account with these settings. Replace the sample value with the existing secret in the file.

```ini
url = "https://chat.bisup.com/api/channels/meta/cron"
header = "X-Cron-Secret: EXISTING_SECRET"
fail
silent
show-error
max-time = 55
```

Add this entry to that account's crontab if the file is saved at `$HOME/.config/bisup-meta-cron.curl`.

```cron
* * * * * flock -n "$HOME/.cache/bisup-meta-cron.lock" curl --config "$HOME/.config/bisup-meta-cron.curl" --output /dev/null
```

Create the lock file's parent directory before enabling the schedule. Run the same curl command once and verify that it returns HTTP 200 and that a queued staging test job advances.

Before live rollout, use a designated Meta test Page and separate Instagram professional account. Exercise a multi-page history job, send text and media both from Bisup and the native inbox, verify a genuine delivery/read event, check a consented and unavailable profile, and disconnect one of two channels sharing a Page. Confirm that the connected sibling still receives messages. Test data export and erasure in staging and verify removed media cannot be retrieved.
