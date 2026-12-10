import assert from 'node:assert/strict';
import { appendFile } from 'node:fs/promises';
import { join } from 'node:path';

const fetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : input);
  if (url.origin !== 'https://api.zeptomail.in' && url.origin !== 'https://cpaas.zoho.in') return fetch(input, init);
  assert.equal(url.pathname, '/v1.1/email');
  assert.equal(init.method, 'POST');
  assert.equal(init.redirect, 'error');
  assert.ok(init.signal);
  const headers = new Headers(init.headers);
  assert.equal(headers.get('Authorization'), 'Zoho-enczapikey relaydesk-fixture-token');
  assert.equal(headers.get('Content-Type'), 'application/json');
  const message = JSON.parse(init.body);
  assert.deepEqual(message.from, { address: 'signin@example.test', name: 'RelayDesk' });
  assert.equal(message.to.length, 1);
  assert.equal(message.track_clicks, false);
  assert.equal(message.track_opens, false);
  const email = message.to[0].email_address.address;
  const code = /\b\d{6}\b/.exec(message.textbody)?.[0];
  assert.ok(code && email.endsWith('@example.test'));
  assert.match(message.client_reference, /^relaydesk-signin-[a-f\d-]+$/);
  if (process.env.RELAYDESK_TEST_MAIL_FAILURE === '1') {
    return Response.json({ error: { code: 'fixture-provider-rejection' } }, { status: 401 });
  }
  if (process.env.RELAYDESK_TEST_MAIL_FAILURE === 'unexpected') {
    return Response.json({ object: 'email', error: { code: 'fixture-provider-rejection' }, data: [{ code: 'EM_101' }], request_id: 'fixture-id' });
  }
  await appendFile(join(process.env.CRM_DATA_DIR, 'fixture-mail.ndjson'),
    JSON.stringify({ email, code }) + '\n', { mode: 0o600 });
  return url.origin === 'https://cpaas.zoho.in'
    ? Response.json({ data: [{ code: 'EM_104' }], request_id: 'fixture-id' }, { status: 201 })
    : Response.json({ object: 'email', data: [{ code: 'EM_101' }], request_id: 'fixture-id' }, { status: 202 });
};
