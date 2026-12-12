# Provider setup

Apply migrations 070 through 074 before using the channel directory, reports and archive importer. Keep the Supabase service role, encryption key and provider credentials in the server environment. See [.env.example](../.env.example).

## WhatsApp

Connect the original number under **Settings → WhatsApp**. Use **Channels → Add WhatsApp number** for each additional number. Enter a channel name, phone number ID, WABA ID and an authorized Meta system-user token. Enter the registration PIN when Meta requires registration. The existing webhook callback is `/api/whatsapp/webhook`. Configure the corresponding app secret, webhook verification token, WABA subscription and `messages` field. The health action shows Meta's available quality and messaging information, recorded app subscription and registration error. Consult the [WhatsApp Cloud API](https://developers.facebook.com/documentation/business-messaging/whatsapp/overview/).

The primary line owns account-wide templates and campaigns. Other lines support conversation-specific replies, reactions and existing WhatsApp flows. Keep the original number's configuration for historical routing. A paused additional line retains its credentials and history and stops accepting inbound messages or attempting sends.

An administrator can open a WhatsApp thread in the inbox and select **Import WhatsApp history**. Select a one-to-one `.txt` export up to 2 MB and 5,000 text messages. Choose the export's date order and UTC offset, then identify the business sender. Review the preview and check for duplicates before confirming the import. The importer skips common attachments and system entries. It preserves timestamps and deduplicates repeated imports of the same text. Imported rows appear as historical messages and do not open a WhatsApp reply window or affect live activity reports. The importer applies a single UTC offset per file, so exports spanning daylight-saving changes may need separate files.

## Messenger and Page-linked Instagram

Set these variables in the Bisup Chat runtime environment and restart the app so it reads the updated settings.

| Variable | Value |
| --- | --- |
| `BISUP_PUBLIC_URL` | Public HTTPS origin without a path, for example `https://chat.bisup.com`. |
| `META_SOCIAL_APP_ID` | Numeric ID of the Meta app used for Messenger and Instagram. |
| `META_SOCIAL_APP_SECRET` | Secret from that Meta app's settings. Keep it on the server. |
| `META_SOCIAL_VERIFY_TOKEN` | A private value you choose and enter in the Meta Webhooks configuration. |

For Bisup Chat production, add `https://chat.bisup.com/api/channels/meta/oauth/callback` under **Valid OAuth Redirect URIs**. Set the Meta Webhooks callback to `https://chat.bisup.com/api/channels/meta/webhook` for Page and Instagram message events, using the same verify token. For other deployments, use their configured public origin for both URLs.

Enable Facebook Login and the approved permissions `pages_show_list`, `pages_manage_metadata`, `pages_messaging`, `pages_read_engagement` and `business_management`. For Instagram also enable `instagram_basic` and `instagram_manage_messages`. If you set `META_MESSENGER_LOGIN_CONFIG_ID` or `META_INSTAGRAM_LOGIN_CONFIG_ID`, configure the matching permissions in that Facebook Login for Business configuration and select **User access token**. Test with an eligible app role before relying on Advanced Access for external users.

If a Page owned by a Business Portfolio is missing, assign the connecting Facebook user a role in that portfolio and give them messaging access to the Page. Under **Channels**, choose **Reauthorize Messenger** or **Reauthorize Instagram** if Bisup Chat reports a missing permission, then grant Business Management access and select the Page in Meta. For Instagram, link the professional account to the selected Page and authorize that Instagram account as well. Bisup Chat checks the permissions and asset targets on the issued token, then uses the Meta Page lookup for explicitly granted Page IDs omitted from the account list. Existing connected channels can continue using their stored credentials. See [Meta’s Page discovery change](https://developers.facebook.com/docs/graph-api/changelog/non-versioned-changes/nvc-2023/#september-15--2023), [Facebook Login for Business](https://developers.facebook.com/documentation/facebook-login/facebook-login-for-business) and [Meta’s direct Page lookup](https://www.postman.com/meta/instagram/http-request/23987686-a49d79fe-b63a-4461-abc8-83d420ba7599).

In **Channels**, select Messenger or Instagram, authorize in Facebook, then select the Facebook Page or linked Instagram professional account. The channel management menu provides reconnect, diagnostics, history synchronization, profile refresh, pause, disconnect and export. See the [Meta messaging guide](meta-messaging.md) for webhook fields, App Review, provider limits and the rollout checklist.

## Telegram

Set `BISUP_PUBLIC_URL` to the app's public HTTPS origin. Create a bot with BotFather and open **Channels → Add Telegram bot**. Bisup Chat verifies the token and sets its HTTPS webhook. Use a dedicated bot because Telegram registers a single webhook per bot. Send a private text to the bot and reply from the inbox to check both directions. See the [Telegram Bot API](https://core.telegram.org/bots/api#setwebhook).

## Website chat

Open **Channels → Add website chat**, enter the HTTPS origin where the widget will run, and copy the installation script. A widget configured for either `https://bisup.com` or `https://www.bisup.com` accepts both addresses. Other websites use their exact configured origin. Paste the script into the site's page template.

```html
<script src="https://chat.bisup.com/widget.js" data-widget-id="WORKSPACE_WIDGET_ID" async></script>
```

Configure the site's Content Security Policy to permit the script, logo image, and API connections to the Bisup Chat origin and the widget's inline stylesheet. Guest history is tied to each website origin and browser session. The widget shows the latest 50 messages and refreshes replies while the chat is open.

## Sipalu One

Open **AI Agents → Configuration** and select **Use Sipalu One**. The preset fills the **OpenAI-compatible API** provider, base URL `https://llm.sipalu.ai/v1`, and model `sipalu-one`. Enter your deployment's vLLM API key, select **Test key**, and save. The base URL and model are editable for deployments with different settings.

Bisup Chat sends the system instructions and conversation history in a JSON `POST` to `https://llm.sipalu.ai/v1/chat/completions` with bearer authentication, `stream: false`, `max_tokens: 1024`, and `chat_template_kwargs: { "enable_thinking": false }`. The thinking setting applies to the Sipalu One endpoint or model. **Test key** sends a synthetic website support question to verify that the provider can generate a customer-facing reply. [vLLM Chat API](https://docs.vllm.ai/en/latest/serving/online_serving/openai_compatible_server/#chat-api) · [vLLM reasoning settings](https://docs.vllm.ai/en/latest/features/reasoning_outputs/)

Bisup Chat reads the final reply from `choices[0].message.content` and discards reasoning fields and text inside Qwen thinking tags. It uses `finish_reason` and completion token counts to distinguish exhaustion from an empty reply. If Sipalu One returns only reasoning or exhausts its output limit, Bisup Chat can retry once with a shorter reply instruction within the original provider timeout. It discards exhausted output because it can contain unfinished thinking text. Diagnostic logs record the attempt, status, and token counts without logging credentials, conversation text, or reasoning text.

Review the workspace knowledge base before enabling WhatsApp auto-replies. Use the playground to verify English, Nepali and Roman Nepali behavior against the workspace's own examples.

## Workspace customer support

Apply migration `079_ai_support_profile.sql` before rolling out this version. Existing provider credentials, behavior instructions, and fallback assignee carry forward. New support profiles use the workspace name until an administrator supplies a company name. Website chat, Telegram, Messenger, and Instagram auto-replies require an explicit opt-in under **Workspace support profile**. WhatsApp keeps its existing auto-reply setting and flow precedence.

For the Bisup workspace, set **Assistant name** to `Bisup AI`, **Company name** to `Bisup Host`, **Legal company name** to `Bisup Innovations Pvt. Ltd.`, **Official website** to `https://bisup.com`, and **Client portal URL** to `https://my.bisup.com`. Fill in current services, tone, language, and escalation preferences for this workspace. Add verified service details, prices, and policies to the knowledge base. The model can ask about a customer's website or migration when the exact offer is uncertain. To test the full greeting-to-handoff example with live auto-replies in staging, set the reply cap to at least five.

Configure **Technical support** with the display name `Senior Technical Support` and choose its workspace agents in assignment order. Configure billing, sales, and general routes the same way as needed. You can customize each route's confirmation in English, Nepali Unicode, and Roman Nepali. On transfer, the first eligible member is assigned, the roster is notified, the bot is paused, and the inbox records the handoff. An unavailable team produces a failure message. A missing department falls back to the general route, the existing fallback agent, or the shared inbox.

In **AI Agents → Playground**, try `hi`, `what is your name`, `ma lai hosting chayo`, `wordpress website ho`, then `mero purano hosting ma problem xa senior sanga kura garnu xa`. Try `मलाई डोमेन चाहिएको छ।` and switch knowledge retrieval off and on to compare. The playground shows model settings, response latency, reported token counts, knowledge matches, and the simulated routing result. Clear the conversation after a successful simulated transfer. Admins can request a redacted preview of the instructions. The preview omits workspace text, conversation history, account records, and knowledge excerpts.

On a workspace authorized for WHMCS, admins can enable verified account facts for agent-reviewed drafts. Staff verify the customer independently and opt in for one draft at a time. Lookup uses the conversation contact’s saved email and excludes customer identifiers and contact details from the provider context. Automatic replies and playground requests use workspace knowledge and omit private WHMCS records.

## WHMCS

Set `WHMCS_WORKSPACE_ID` to the single workspace authorized to see Bisup Host data. Set `WHMCS_API_IDENTIFIER` and `WHMCS_API_SECRET` from a WHMCS API credential whose role allows only `GetClientsDetails`, `GetClientsProducts`, `GetClientsDomains` and `GetInvoices`. If WHMCS requires an IP allowlist, add the app server's egress IP. The default base URL is `https://my.bisup.com`. Use `WHMCS_BASE_URL` for staging. An authenticated agent can load up to ten results per group from the inbox contact sidebar for the CRM contact's recorded email. See [WHMCS API access control](https://developers.whmcs.com/api/access-control/) and the [API reference](https://developers.whmcs.com/api-reference/).

## External verification checklist

- Meta test phone numbers, WABA ownership, app permissions and a signed callback for each number.
- A Facebook test Page, linked Instagram professional test account, approved app permissions and active callback subscriptions.
- Dedicated Telegram bot and a reachable HTTPS callback.
- A controlled website origin for first-message, resume and reply testing.
- Sipalu workspace API key and model access.
- WHMCS read-only test credential and a known contact, service, domain and invoice.
- Production services remain separate from staging credentials and validation.
