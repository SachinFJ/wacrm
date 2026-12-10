import { useState, type ReactNode } from 'react';
import { ArrowRight, Code2, Copy, FlaskConical, KeyRound } from 'lucide-react';
import type { ProjectData } from './model';
import { templateParameters } from './model';
import { Button, ErrorText, Field, IconButton, PageTitle, Pill, Select } from './ui';

const phone = '+12025550123';
const requestId = 'REPLACE_WITH_REQUEST_ID';
const messageId = 'REPLACE_WITH_MESSAGE_ID';
const exampleTime = '2026-12-10T12:00:00.000Z';

type Language = 'curl' | 'node';
type CopyValue = (value: string) => void;
type Body = Record<string, string | string[]>;

function curl(path: string, body?: Body) {
  const args = [
    `curl --fail-with-body --silent --show-error "$RELAYDESK_BASE_URL${path}"`,
    '  --header "Authorization: Bearer $RELAYDESK_API_KEY"',
  ];
  if (body) args.push('  --header "Content-Type: application/json"', `  --data '${JSON.stringify(body, null, 2)}'`);
  return args.join(' \\\n');
}

const nodeClient = `async function relayDesk(path, body) {
  const { RELAYDESK_BASE_URL, RELAYDESK_API_KEY } = process.env;
  if (!RELAYDESK_BASE_URL || !RELAYDESK_API_KEY) {
    throw new Error("Set RELAYDESK_BASE_URL and RELAYDESK_API_KEY.");
  }

  const headers = { Authorization: "Bearer " + RELAYDESK_API_KEY };
  if (body !== undefined) headers["Content-Type"] = "application/json";

  const response = await fetch(RELAYDESK_BASE_URL.replace(/\\/+$/, "") + path, {
    method: body === undefined ? "GET" : "POST",
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });

  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error ?? "RelayDesk HTTP " + response.status);
  return data;
}`;

function example(language: Language, path: string, result: string, body?: Body) {
  if (language === 'curl') return curl(path, body);
  return `const ${result} = await relayDesk(${JSON.stringify(path)}${body ? ', ' + JSON.stringify(body, null, 2) : ''});`;
}

function CodeBlock({ label, value, copy }: { label: string; value: string; copy: CopyValue }) {
  return <div className="docs-code">
    <div className="docs-code-head"><span>{label}</span><IconButton label={`Copy ${label}`} onClick={() => copy(value)}><Copy size={15} /></IconButton></div>
    <pre tabIndex={0} aria-label={label}><code>{value}</code></pre>
  </div>;
}

function Endpoint({ id, title, method, path, status, children, request, response, copy }: {
  id: string; title: string; method: 'GET' | 'POST'; path: string; status: string;
  children: ReactNode; request: string; response: object; copy: CopyValue;
}) {
  return <section className="card docs-section" aria-labelledby={id}>
    <div className="docs-endpoint"><Pill text={method} tone={method === 'GET' ? 'green' : 'violet'} /><code>{path}</code></div>
    <div className="docs-columns">
      <div className="docs-detail"><h2 id={id} tabIndex={-1}>{title}</h2>{children}</div>
      <div className="docs-examples">
        <CodeBlock label={title + ' request'} value={request} copy={copy} />
        <CodeBlock label={title + ' example response · ' + status} value={JSON.stringify(response, null, 2)} copy={copy} />
      </div>
    </div>
  </section>;
}

const endpointLinks = [
  ['docs-send-otp', 'Send OTP'],
  ['docs-verify-otp', 'Verify OTP'],
  ['docs-send-utility', 'Send utility message'],
  ['docs-delivery', 'Check delivery'],
  ['docs-errors', 'Errors'],
] as const;

const statuses = [
  ['queued', 'Saved for the background worker.'],
  ['sending', 'The worker is submitting the message to WhatsApp.'],
  ['accepted', 'Meta accepted the request.'],
  ['sent', 'Meta reported that the message was sent.'],
  ['delivered', 'Meta reported delivery to the recipient.'],
  ['read', 'Meta reported a read receipt when available.'],
  ['failed', 'The message failed. Inspect the error field before trying again.'],
  ['uncertain', 'RelayDesk has no confirmed outcome. Check again for a delivery update before resending.'],
];

const errors = [
  ['400', 'Check the JSON, phone number, template category and parameters. For OTP verification, check the code and expiry.'],
  ['401', 'Use the current API key for the selected project. Rotating a key revokes the old key immediately.'],
  ['404', 'Check the project, template or outbound message ID. Template and message IDs are scoped to a project.'],
  ['409', 'Connect and test the WhatsApp account in project Settings before sending live messages.'],
  ['429', 'An OTP resend limit was reached. Wait 60 seconds between requests and observe the five-per-hour limit.'],
  ['500', 'RelayDesk encountered an internal error. Retry utility sends with the original eventId.'],
];

export function DeveloperDocs({ data, notify, openSettings }: { data: ProjectData; notify: (text: string) => void; openSettings: () => void }) {
  const [language, setLanguage] = useState<Language>('curl');
  const [authId, setAuthId] = useState('');
  const [utilityId, setUtilityId] = useState('');
  const [copyError, setCopyError] = useState('');
  const { project } = data;
  const cloudPreview = window.location.hostname.endsWith('--preview.chatgpt.site') || window.location.hostname.endsWith('.preview.chatgpt.site');
  const baseUrl = (cloudPreview ? 'https://relaydesk.example.com' : window.location.origin) + '/api/integrations/' + project.id;

  const approved = data.templates.filter(template => template.status === 'APPROVED');
  const authentication = approved.filter(template => template.category === 'AUTHENTICATION');
  const utilities = approved.filter(template => template.category === 'UTILITY' && template.supportsTextBody !== false);
  const auth = authentication.find(template => template.id === authId) || authentication[0];
  const utility = utilities.find(template => template.id === utilityId) || utilities[0];
  const parameters = utility ? templateParameters(utility) : [];
  const otpParameters = auth ? templateParameters(auth).slice(1) : [];
  const otpBody = {
    phone, templateId: auth?.id || 'REPLACE_WITH_AUTH_TEMPLATE_ID',
    ...(otpParameters.length ? { params: otpParameters.map((key, index) => 'example-' + (/^\d+$/.test(key) ? index + 2 : key)) } : {}),
  };
  const utilityBody = {
    phone,
    templateId: utility?.id || 'REPLACE_WITH_UTILITY_TEMPLATE_ID',
    params: parameters.map((parameter, index) => /^\d+$/.test(parameter) ? 'example-' + (index + 1) : 'example-' + parameter),
    ...(utility?.mediaHeader ? { mediaId: 'REPLACE_WITH_UPLOADED_MEDIA_ID' } : {}),
    ...(utility?.urlButtons?.length ? { urlParams: utility.urlButtons.map((_button, index) => 'example-' + (index + 1)) } : {}),
    eventId: 'order-123-confirmed',
  };
  const env = `export RELAYDESK_BASE_URL='${baseUrl}'\nexport RELAYDESK_API_KEY='REPLACE_WITH_PROJECT_API_KEY'`;
  async function copy(value: string) {
    setCopyError('');
    try {
      await navigator.clipboard.writeText(value);
      notify('Copied to clipboard.');
    } catch {
      setCopyError('Clipboard unavailable. Select and copy the example manually.');
    }
  }

  return <>
    <PageTitle title="Developer docs" description={`Connect your backend to ${project.name}.`}
      action={<Button onClick={openSettings}><KeyRound size={16} /> Manage API key <ArrowRight size={15} /></Button>} />
    <ErrorText error={copyError} />
    <nav aria-label="API reference sections" className="docs-navigation">
      {endpointLinks.map(([id, label]) => <Button key={id} tone="ghost" onClick={() => {
        const heading = document.getElementById(id);
        heading?.focus({ preventScroll: true });
        heading?.closest('section')?.scrollIntoView({ block: 'start' });
      }}>{label}</Button>)}
    </nav>

    <div className="docs-stack">
      <section className="card docs-section">
        <div className="docs-columns">
          <div className="docs-detail">
            <div className="docs-heading"><span className="metric-icon tile-blue"><Code2 size={20} /></span><h2>Quick start</h2></div>
            <ol>
              <li>In <strong>Settings → Webhooks & integration</strong>, generate a project key and store it as a secret on your backend.</li>
              <li>For live sending, connect WhatsApp in Settings and sync your approved templates.</li>
              <li>Send <code>Authorization: Bearer &lt;project-key&gt;</code> with every request and use <code>Content-Type: application/json</code> for JSON bodies.</li>
            </ol>
            <div className="copy-row"><Field label="API base URL"><input readOnly value={baseUrl} /></Field>
              <IconButton label="Copy API base URL" onClick={() => copy(baseUrl)}><Copy size={16} /></IconButton></div>
            {cloudPreview && <p className="feedback"><FlaskConical size={16} /> This owner-only preview requires a Cloud login. For an external backend, copy the base URL from Developer docs in your deployed RelayDesk project.</p>}
            {!cloudPreview && project.mode === 'demo' && <p className="feedback"><FlaskConical size={16} /> Demo mode simulates WhatsApp delivery and returns a test OTP as <code>demoCode</code>.</p>}
          </div>
          <div className="docs-examples">
            <Field label="Example language"><Select value={language} onChange={event => setLanguage(event.target.value as Language)}>
              <option value="curl">cURL</option><option value="node">JavaScript (Node.js)</option>
            </Select></Field>
            <CodeBlock label="Environment variables" value={env} copy={copy} />
            {language === 'node' && <><p className="form-hint">Put this helper and the examples in a server-side <code>.mjs</code> file. Run it with Node.js 18 or later.</p>
              <CodeBlock label="Node.js request helper" value={nodeClient} copy={copy} /></>}
          </div>
        </div>
      </section>

      <Endpoint id="docs-send-otp" title="Send OTP" method="POST" path="/otp" status="202 Accepted" copy={copy}
        request={example(language, '/otp', 'otp', otpBody)}
        response={{ requestId, messageId, expiresAt: exampleTime, ...(project.mode === 'demo' ? { demoCode: '012345' } : {}) }}>
        <p>Queue a login code using an approved authentication template. Replace the example <code>phone</code> with your recipient’s international number and the template ID as <code>templateId</code>.</p>
        {authentication.length ? <Field label="Authentication template"><Select value={auth?.id} onChange={event => setAuthId(event.target.value)}>
          {authentication.map(template => <option key={template.id} value={template.id}>{template.name} · {template.language}</option>)}
        </Select></Field> : <p>Sync an approved authentication template to insert its ID into the example.</p>}
        {otpParameters.length > 0 && <p>RelayDesk fills the first parameter with the OTP. Supply the remaining template values in <code>params</code>.</p>}
        <p>Set a default in <strong>OTP &amp; verification</strong> to issue requests with just <code>phone</code>. The OTP history tracks delivery and verification separately.</p>
        <p>Store <code>requestId</code> with your application’s login attempt. Codes expire after five minutes. Wait 60 seconds between requests and allow up to five codes per recipient per hour in this project. A new code replaces the previous one.</p>
        {project.mode === 'demo' && <p className="form-hint"><code>demoCode</code> appears in demo responses only.</p>}
      </Endpoint>

      <Endpoint id="docs-verify-otp" title="Verify OTP" method="POST" path="/otp/verify" status="200 OK" copy={copy}
        request={example(language, '/otp/verify', 'verification', { requestId, code: '012345' })}
        response={{ verified: true }}>
        <p>Send the <code>requestId</code> saved for this login attempt and the six-digit <code>code</code> as a string, including any leading zero.</p>
        <p>RelayDesk accepts a code once and allows five verification attempts per request. Continue the login only when the API returns <code>verified: true</code>.</p>
      </Endpoint>

      <Endpoint id="docs-send-utility" title="Send utility message" method="POST" path="/messages" status="202 Accepted" copy={copy}
        request={example(language, '/messages', 'message', utilityBody)} response={{ id: messageId, status: 'queued' }}>
        <p>Queue an order update, appointment reminder or similar notification using an approved utility template.</p>
        {utilities.length ? <Field label="Utility template"><Select value={utility?.id} onChange={event => setUtilityId(event.target.value)}>
          {utilities.map(template => <option key={template.id} value={template.id}>{template.name} · {template.language}</option>)}
        </Select></Field> : <p>Sync an approved utility template with supported text parameters to insert its ID into the example.</p>}
        <p>Send substituted text values in <code>params</code> in the order shown by the template. Omit <code>params</code> or send <code>[]</code> for a template without variables.</p>
        {parameters.length > 0 && <p className="docs-parameters"><strong>Parameter order</strong>{parameters.map(parameter => <code key={parameter}>{'{{' + parameter + '}}'}</code>)}</p>}
        <p>For a media header, <code>POST /template-media</code> with <code>name</code>, <code>mime</code> and base64 <code>contents</code>, then use the returned ID as <code>mediaId</code>. Use <code>urlParams</code> for dynamic URL suffixes in button order.</p>
        <p>Use a stable, project-unique <code>eventId</code> for each notification, up to 150 characters. Retry the same notification with the original ID to receive its existing message ID.</p>
      </Endpoint>

      <Endpoint id="docs-delivery" title="Check delivery" method="GET" path="/messages/{messageId}" status="200 OK" copy={copy}
        request={example(language, '/messages/' + messageId, 'delivery')}
        response={{ id: messageId, status: 'delivered', time: exampleTime }}>
        <p>Use <code>messageId</code> from an OTP response or <code>id</code> from a utility response. A <code>202</code> send response means the request was queued. Poll this endpoint to track delivery.</p>
        <p><code>time</code> is the creation timestamp. <code>sentAt</code>, <code>deliveredAt</code> and <code>readAt</code> are included as available.</p>
        <dl className="docs-states">{statuses.map(([state, detail]) => <div key={state}><dt><code>{state}</code></dt><dd>{detail}</dd></div>)}</dl>
      </Endpoint>

      <section className="card docs-section">
        <div className="docs-detail">
          <h2>Receive signed events</h2>
          <p>Configure an outbound integration webhook in Settings to receive <code>message.inbound</code>, <code>message.status</code> and <code>otp.verified</code> events.</p>
          <p>Verify <code>X-RelayDesk-Signature</code> using HMAC-SHA256 with the signing secret and the raw payload prefixed by the <code>X-RelayDesk-Timestamp</code> value and a period. Deduplicate using the event ID.</p>
        </div>
      </section>

      <section className="card docs-section" aria-labelledby="docs-errors">
        <div className="docs-columns">
          <div className="docs-detail">
            <h2 id="docs-errors" tabIndex={-1}>Errors and retries</h2>
            <dl className="docs-states">{errors.map(([status, detail]) => <div key={status}><dt><code>{status}</code></dt><dd>{detail}</dd></div>)}</dl>
          </div>
          <div className="docs-examples"><CodeBlock label="Error response · 400 Bad Request"
            value={JSON.stringify({ error: 'Invalid or expired verification code.' }, null, 2)} copy={copy} /></div>
        </div>
      </section>
    </div>
  </>;
}
