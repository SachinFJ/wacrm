# RelayDesk

A private WhatsApp CRM for one owner. One login can manage any number of projects without an application-level project cap. Each project keeps its own WhatsApp number, credentials, contacts, inbox, templates, campaigns, bots and activity log.

The application uses TypeScript, React, Express and Node's built-in SQLite driver. SQLite stores project data and the send queue on disk. Use one running RelayDesk process per database directory.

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

Open `http://127.0.0.1:3000`. The demo uses its own database in `data/demo` and simulates sending. Stop the running server with `Ctrl+C` before restarting it. In Windows PowerShell, use `npm.cmd` in place of `npm` if the execution policy blocks `npm.ps1`.

For an existing checkout, open that folder and run `git pull --ff-only origin main`. Run `npm ci`, `npm run build` and the tests again after pulling.

To run in owner mode, copy `.env.example` to `.env`, set `CRM_HOST=127.0.0.1` for local access, then run `npm start`. Create a password with at least 12 characters on first launch. For a server exposed over HTTPS, set a strong random `CRM_SETUP_TOKEN` before exposing the application and use a persistent `CRM_DATA_DIR`. Set `CRM_TRUST_PROXY=1` when exactly one trusted reverse proxy sets forwarded headers in front of RelayDesk.

## Connect a project to WhatsApp

1. Create a project. In **Settings**, enter your Phone Number ID, WhatsApp Business Account ID, Graph API version, access token and Meta app secret. Use a token with access to this WhatsApp account and the messaging and management permissions required by your setup.
2. Save and test the connection. Set up a public HTTPS deployment for live use. Meta needs access to the webhook path without signing in to RelayDesk. A preview that requires a Cloud login cannot receive live Meta webhooks.
3. In your Meta app, set the callback URL to `https://your-host/api/webhooks/whatsapp`. Copy a verify token from a project connected to that Meta app. Subscribe to the **messages** field. Use **Subscribe to webhooks** in project Settings to subscribe the WhatsApp Business Account to the app. Projects using the same Meta app can share the callback. RelayDesk verifies the Meta signature and routes each event by Phone Number ID.
4. Create and submit templates in WhatsApp Manager for the same business account. In RelayDesk, select **Templates → Sync from Meta** to import them and display their current approval status. Run sync again after Meta updates a status. Approved templates become available in the relevant send forms. The send composer and campaigns support text-body parameters and templates that do not require dynamic media headers or dynamic URL buttons. OTP expects an approved authentication template with a code button.
5. Test inbound delivery, a reply within WhatsApp's customer service window, a utility template, an OTP login and a small opted-in broadcast on a test number before switching a business number. Meta controls template approval, sending limits and pricing.

## Use the workspace

- **Inbox:** Search chats, send text, templates and supported files, inspect delivery status and pause or resume automation per contact. Live free-form sends require an open 24-hour customer service window.
- **Contacts and campaigns:** Add contacts or import a CSV with `name,phone,opted_in,tags`. Use international phone numbers. Tags in a CSV are separated with `|`. Campaigns are limited to opted-in contacts, rechecked at send time. Recipients can reply `STOP` or `UNSUBSCRIBE` to opt out.
- **Bots:** Create a flow with a keyword trigger. Add replies, templates, conditional branches, delays, tags or handoff steps. Use `{{name}}` and `{{phone}}` where the UI supports substitution. Publish a draft to make it active.
- **OTP and logs:** OTP codes expire after five minutes, include resend and attempt limits, and can only be verified once. Production codes are not shown in the panel or written to activity logs. The Activity log can export the full project log.
- **Delivery:** Queued jobs survive a restart. A send with an ambiguous result appears as **Uncertain**. Look for a later provider delivery event before deciding whether a customer needs to receive the message again.

### Server-to-server API

Open **Management → Developer docs** in the selected project. It provides the API base URL, approved template IDs, copyable cURL and Node.js examples, and request and response details. Generate a project key in **Settings → Webhooks & integration** and store it in your backend’s secrets.

Send the header `Authorization: Bearer <project-key>` with each request and `Content-Type: application/json` for JSON bodies. The base URL ends in `/api/integrations/<project-id>`. The hosted Cloud preview requires an interactive owner login. For backend calls from another host, use a deployed RelayDesk instance reachable from that backend and copy the base URL from the project on that instance.

| Route | Request | Success |
| --- | --- | --- |
| `POST /otp` | `{ "phone": "+12025550123", "templateId": "AUTH_TEMPLATE_ID" }` | `202` with `requestId`, `messageId` and `expiresAt`. Demo responses also include `demoCode`. |
| `POST /otp/verify` | `{ "requestId": "REQUEST_ID", "code": "012345" }` | `200` with `{ "verified": true }`. |
| `POST /messages` | `{ "phone": "+12025550123", "templateId": "UTILITY_TEMPLATE_ID", "params": ["Asha", "#123"], "eventId": "order-123-confirmed" }` | `202` with `id` and `status`. |
| `GET /messages/{messageId}` | Use `messageId` from an OTP response or `id` from a utility response. | `200` with `id`, `status` and the creation timestamp `time`. `error` is present when a failure detail is available. |

Use the recipient’s international phone number. OTPs expire after five minutes, support five verification attempts, and can only be verified once. Save the `requestId` against the corresponding login request. The API limits OTP requests to one per minute and five per hour per recipient in each project.

Send one string per utility template variable in its displayed order. Omit `params` or send `[]` for templates without variables. Use a stable, unique `eventId` per utility notification within the project. Retrying it with the same ID returns the same message. A `202` means queued. Poll the outbound status endpoint to confirm delivery. Use `delivered` or `read` as confirmation and inspect `error` for `failed` or `uncertain` outcomes.

Errors use `{ "error": "…" }`. Check payloads for `400`, credentials for `401`, project or record IDs for `404`, the WhatsApp connection for `409`, and OTP resend limits for `429`. Rotating a project API key immediately revokes the old key.

## Persistence and checks

Back up the SQLite database with a snapshot-aware SQLite backup mechanism or while RelayDesk is stopped. Keep the encryption key in a separate protected backup. Restoring the database without its matching key cannot recover stored credentials.

```sh
npm run typecheck
npm test
npm run build
npm run test:browser
```

The browser check uses `/usr/bin/chromium` when available. On other systems, install Chromium with `npx playwright-core install chromium` or set `CHROMIUM_PATH` to your Chromium executable. The check runs the documented cURL examples in a POSIX shell. On Windows it uses Git for Windows' `sh.exe` from the default install directory. Set `CRM_TEST_SHELL` to the full path of `sh.exe` if Git is installed elsewhere.

The API tests use temporary data directories and simulated delivery. They also test private login, signed webhook routing, duplicate events, project isolation and the Cloud API request format with a mocked Meta service. A live Meta account and a real recipient are required to verify actual carrier or device delivery.
