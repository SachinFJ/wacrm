# RelayDesk

A private WhatsApp CRM for one owner. One login can manage any number of projects without an application-level project cap. Each project keeps its own WhatsApp number, credentials, contacts, inbox, templates, campaigns, bots and activity log.

The application uses TypeScript, React, Express and Node's built-in SQLite driver. SQLite stores project data and the send queue on disk. Use one running RelayDesk process per database directory.

| Path | Responsibility |
| --- | --- |
| `src/` | React pages and browser components |
| `server/index.ts` | Express API, owner login, integration keys, OTP and WhatsApp webhooks |
| `server/messaging.ts` | Queue processing, Meta requests, delivery status and bot execution |
| `server/store.ts` | SQLite schema, project records and credential encryption |
| `dist/server.mjs` | Built Node.js server that serves the API and `dist/client/` |

## Run locally from VS Code

Install Git and Node.js 24. Open a terminal in the folder where you want to create `wacrm`.

```sh
git clone https://github.com/SachinFJ/wacrm.git
cd wacrm
npm ci
npm run build
npm test
npm run start:demo
```

Open `http://127.0.0.1:3000`. This local test workspace uses `data/test` and starts empty on first run. Create a project, then add a test contact and create the templates you want to exercise under **Templates → New demo template**. The inbox, charts and logs use the records created by your actions. Test mode simulates WhatsApp delivery. The `CRM_DATA_DIR` environment variable can point to a different test workspace. Stop the server with `Ctrl+C`. In Windows PowerShell, use `npm.cmd` if the execution policy blocks `npm.ps1`.

For an existing checkout, open that folder and run `git pull --ff-only origin main`. Run `npm ci`, `npm run build` and the tests again after pulling.

To run in owner mode, copy `.env.example` to `.env`. Set `CRM_OWNER_EMAIL` and `CRM_OWNER_PASSWORD` to the owner's email and a private password of 12 to 128 characters. Set `CRM_HOST=127.0.0.1` for local access and run `npm start` after building. Use the configured email and password on the RelayDesk sign-in page. Keep the credentials in the server environment. Changing the email, password or email-code policy invalidates existing owner sessions on restart and preserves workspace data.

For email verification, set `ZEPTO_API_TOKEN` to the Mail Agent's send-mail token, `SENDER_EMAIL` to its verified sender address and `ZEPTO_BASE_URL` to its regional API base URL. RelayDesk uses the India endpoint by default. With ZeptoMail configured, RelayDesk automatically sends a six-digit code to `CRM_OWNER_EMAIL` after validating the password. Each code is valid for up to five minutes, can be used once and is limited to five verification attempts across the sign-in challenge. Leave the three ZeptoMail settings blank for password-only sign-in. Incomplete ZeptoMail settings or failed delivery block completion of the email verification step.

## Deploy as a Hostinger Node.js Web App

Use the Other framework preset, Node.js 24, `npm run build` and `server.js` as the entry file. In hPanel, set `CRM_DEMO=0`, `CRM_QUEUE_MODE=cron`, `CRM_OWNER_EMAIL` and `CRM_OWNER_PASSWORD` before deploying the email login release. Set `CRM_TRUST_PROXY=1` when the service is behind one trusted HTTPS proxy. Sign in over HTTPS. Cron mode uses `~/.relaydesk` by default, outside the deployment folder. Keep the existing `CRM_DATA_DIR` when updating an installation. Use a separate absolute data directory for each additional instance.

Set a one-minute cron job using your account and domain paths. The environment file lets the cron command read the same settings as the web service.

```sh
/opt/alt/alt-nodejs24/root/bin/node --env-file=/home/USER/domains/DOMAIN/hbuilds/config/.env /home/USER/domains/DOMAIN/hbuilds/current/nodejs/dist/server.mjs --queue-once
```

In this mode, inbox and integration sends and OTPs are submitted during their request. The cron command processes due campaigns, automations and eligible retries in batches. Open the cron output after deployment to confirm the command runs. The Git branch selected in hPanel controls which pushes deploy automatically.

If the cron process and the web service use separate filesystems or home directories, add `CRM_QUEUE_ORIGIN` with the public HTTPS origin (for example, `https://crm.example.com`) and `CRM_QUEUE_TOKEN` with a random 32-byte hex token to the app environment in hPanel. Keep the cron command above. The command will use the token to call RelayDesk over HTTPS so scheduled work runs against the database already open in the web service.

## Connect a project to WhatsApp

1. Create a project. In **Settings**, enter your Phone Number ID, WhatsApp Business Account ID, Graph API version, access token and Meta app secret. Use a token with access to this WhatsApp account and the messaging and management permissions required by your setup.
2. Save and test the connection. Set up a public HTTPS deployment for live use. Meta needs access to the webhook path without signing in to RelayDesk. A preview that requires a Cloud login cannot receive live Meta webhooks.
3. In your Meta app, set the callback URL to `https://your-host/api/webhooks/whatsapp`. Copy a verify token from a project connected to that Meta app. Subscribe to the **messages** field. Use **Subscribe to webhooks** in project Settings to subscribe the WhatsApp Business Account to the app. Projects using the same Meta app can share the callback. RelayDesk verifies the Meta signature and routes each event by Phone Number ID.
4. Submit utility and marketing templates with text components from **Templates → New template**. Use WhatsApp Manager to submit authentication and media-header templates for the same business account. In RelayDesk, select **Sync from Meta** to import approved templates and refresh their status. Inbox and campaign sends support approved templates with image, video or PDF headers, body parameters and dynamic URL suffixes. OTP expects an approved authentication template with a code button.
5. Test inbound delivery, a reply within WhatsApp's customer service window, a utility template, an OTP login and a small opted-in broadcast on a test number before switching a business number. Meta controls template approval, sending limits and pricing.

## Use the workspace

- **Inbox:** Search and archive chats, save reusable replies and keep private contact notes. Send text, templates and supported files. Check the remaining 24-hour reply window before a free-form send. The inbox can receive and reply to WhatsApp users identified by a business-scoped user ID. OTP uses the recipient’s international number.
- **WhatsApp profile:** Open **Management → WhatsApp profile** in the project for your business number. View the Meta profile and edit its photo, about, description, address, public email, category and websites with the corresponding Meta asset permissions. Display name changes go through Meta review separately. Coordinate any required re-registration after approval with the provider that manages the number.
- **Contacts and consent:** Import or export contacts with `name,phone,opted_in,tags`. Use international phone numbers and separate tags with `|`. Open **Consent** to configure WhatsApp keywords and review consent changes. `STOP` is always accepted.
- **Campaign controls:** Select tags, paste numbers or upload a CSV of numbers. Review the counted audience, exclusions and one personalized example before confirming. Send a test from the review screen to one opted-in contact. Open a campaign for status totals, timestamps, filtering and CSV export. **Cancel queued messages** stops sends that are still queued. Campaign creation accepts a UUID in `Idempotency-Key` for retries with the same body.
- **Bots:** Create a flow with a keyword trigger. Add replies, templates, conditional branches, delays, tags or handoff steps. Use `{{name}}` and `{{phone}}` where the UI supports substitution. Publish a draft to make it active.
- **OTP and logs:** Save an optional project default for the WhatsApp authentication template. OTP codes expire after five minutes, include resend and attempt limits, and can only be verified once. OTP history shows verification and delivery separately without retaining the code. New history entries are retained for 90 days. The Activity log can export the full project log.
- **Delivery:** Queued jobs survive a restart. A send with an ambiguous result appears as **Uncertain**. Look for a later provider delivery event before deciding whether a customer needs to receive the message again.

### Server-to-server API

Open **Management → Developer docs** in the selected project. It provides the API base URL, approved template IDs, copyable cURL and Node.js examples, and request and response details. Generate a project key in **Settings → Webhooks & integration** and store it in your backend’s secrets.

Send the header `Authorization: Bearer <project-key>` with each request and `Content-Type: application/json` for JSON bodies. The base URL ends in `/api/integrations/<project-id>`. The hosted Cloud preview requires an interactive owner login. For backend calls from another host, use a deployed RelayDesk instance reachable from that backend and copy the base URL from the project on that instance.

| Route | Request | Success |
| --- | --- | --- |
| `POST /otp` | `{ "phone": "+12025550123", "templateId": "AUTH_TEMPLATE_ID" }` | `202` with `requestId`, `messageId` and `expiresAt`. Demo responses also include `demoCode`. |
| `POST /otp/verify` | `{ "requestId": "REQUEST_ID", "code": "012345" }` | `200` with `{ "verified": true }`. |
| `POST /messages` | `{ "phone": "+12025550123", "templateId": "UTILITY_TEMPLATE_ID", "params": ["Asha", "#123"], "eventId": "order-123-confirmed" }` | `202` with `id` and `status`. |
| `POST /template-media` | `{ "name": "invoice.pdf", "mime": "application/pdf", "contents": "BASE64_FILE" }` | `201` with `id` and `kind`. Use the ID as `mediaId` when sending an approved media template. |
| `GET /messages/{messageId}` | Use `messageId` from an OTP response or `id` from a utility response. | `200` with `id`, `status` and the creation timestamp `time`. `error` is present when a failure detail is available. |

Use the recipient’s international phone number. OTPs expire after five minutes, support five verification attempts, and can only be verified once. Save the `requestId` against the corresponding login request. The API limits OTP requests to one per minute and five per hour per recipient in each project.

RelayDesk generates the first authentication template parameter as the OTP. For a template with extra body parameters, supply their values in the optional `params` array using the format the template expects. For a second parameter that expects a support phone number, pass `"params": ["+12025550123"]`. You can omit the template and parameters when the project has a saved OTP default.

Send one string per utility template variable in its displayed order. Use `urlParams` for dynamic URL button suffixes in template order. Omit `params` or send `[]` for templates without body variables. Use a stable, unique `eventId` per utility notification within the project and keep the payload the same when retrying. A `202` means queued. Poll for `delivered` or `read` and inspect `error` for `failed` or `uncertain` outcomes.

### Receive integration events

Add your public HTTPS endpoint in **Settings → Outbound integration webhook** and store the generated signing secret on your server. RelayDesk sends `message.inbound`, `message.status` and `otp.verified` events as JSON. Verify `X-RelayDesk-Signature` against `sha256=` plus the HMAC-SHA256 hex digest of `X-RelayDesk-Timestamp + "." + rawRequestBody`. Use the signing secret as a UTF-8 string. Check timestamp freshness and deduplicate by the event's `id`. Return a 2xx response on receipt. RelayDesk retries network errors, HTTP 429 and 5xx responses up to five delivery attempts.

Errors use `{ "error": "…" }`. Check payloads for `400`, credentials for `401`, project or record IDs for `404`, the WhatsApp connection for `409`, and OTP resend limits for `429`. Rotating a project API key immediately revokes the old key.

## Persistence and checks

Back up `relaydesk.sqlite` with a snapshot-aware mechanism or while RelayDesk is stopped. Keep the matching `master.key` file or deployment-managed `CRM_MASTER_KEY` in a separate protected backup. Restore to a separate data directory first. Keep the production sender offline on the restored copy until you intend to process any pending jobs in that snapshot.

```sh
npm ci
npx playwright-core install chromium
npm run verify
```

The browser check uses `/usr/bin/chromium` when available. On other systems, install Chromium with `npx playwright-core install chromium` or set `CHROMIUM_PATH` to your Chromium executable. The check runs the documented cURL examples in a POSIX shell. On Windows it uses Git for Windows' `sh.exe` from the default install directory. Set `CRM_TEST_SHELL` to the full path of `sh.exe` if Git is installed elsewhere.

`npm run verify` runs the API regression suite, production build and desktop/mobile Chromium tests. Tests use fresh temporary databases and simulated delivery. The private API test verifies signed webhook routing, the Cloud API request format with a mocked Meta service, and restoring a SQLite snapshot and its matching key. Use a Meta test sender, test recipients and an HTTPS webhook endpoint to check actual WhatsApp delivery before switching a business number.

If PowerShell uses Node.js 22, run the suite with Node.js 24 through npm. This uses Node.js 24 for the command and its child processes.

```powershell
npm.cmd exec --yes --package=node@24.24.0 -- npm.cmd run verify
```
