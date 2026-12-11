import assert from 'node:assert/strict';
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { copyFile, mkdtemp, readFile, rm } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import type { CampaignAudience, ConsentEvent, Contact, Message, OtpHistory, Project, ProjectData, Settings, Template } from '../src/model';
import type { BusinessProfile } from '../src/profile-model';

const ownerCredentials = { email: 'owner@example.test', password: 'a-long-owner-password' };
const mailEnvironment = {
  ZEPTO_API_TOKEN: 'Zoho-enczapikey relaydesk-fixture-token', SENDER_EMAIL: 'signin@example.test',
  ZEPTO_BASE_URL: 'https://api.zeptomail.in/',
};

async function poll<T>(run: () => Promise<T>, done: (result: T) => boolean) {
  for (let index = 0; index < 65; index++) {
    const result = await run();
    if (done(result)) return result;
    await delay(100);
  }
  throw new Error('Expected state was not reached.');
}

async function fixture(mode: 'demo' | 'live', restoredDirectory?: string, queueMode = 'continuous', queueToken?: string,
  options: NodeJS.ProcessEnv = {}) {
  const directory = restoredDirectory ?? await mkdtemp(join(tmpdir(), 'relaydesk-test-'));
  const socket = createServer();
  await new Promise<void>(resolve => socket.listen(0, '127.0.0.1', resolve));
  const address = socket.address();
  assert.ok(address && typeof address !== 'string');
  const port = address.port;
  await new Promise<void>(resolve => socket.close(() => resolve()));
  const origin = 'http://127.0.0.1:' + port;
  let child: ChildProcess;
  const cookies = new Map<string, string>();
  let overrides = options;
  async function start() {
    const preloads = mode === 'live' ? ['--import', './tests/meta-fixture.mjs'] : [];
    if (overrides.ZEPTO_API_TOKEN === mailEnvironment.ZEPTO_API_TOKEN) preloads.push('--import', './tests/owner-mail-fixture.mjs');
    child = spawn(process.execPath, ['--import', 'tsx', ...preloads, 'server/index.ts'], {
      env: { ...process.env, PORT: String(port), CRM_HOST: '127.0.0.1', CRM_DEMO: mode === 'demo' ? '1' : '0',
        CRM_DATA_DIR: directory, CRM_QUEUE_MODE: queueMode, CRM_QUEUE_TOKEN: queueToken,
        CRM_TRUST_PROXY: '0', CRM_MASTER_KEY: undefined,
        ZEPTO_API_TOKEN: undefined, SENDER_EMAIL: undefined, ZEPTO_BASE_URL: undefined, RELAYDESK_TEST_MAIL_FAILURE: undefined,
        CRM_OWNER_EMAIL: mode === 'live' ? ownerCredentials.email : undefined,
        CRM_OWNER_PASSWORD: mode === 'live' ? ownerCredentials.password : undefined, ...overrides },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stderr = '';
    child.stderr?.on('data', chunk => { stderr += chunk; });
    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('RelayDesk failed to start: ' + stderr)), 15_000);
      child.stdout?.on('data', chunk => {
        if (String(chunk).includes('RelayDesk listening')) { clearTimeout(timeout); resolve(); }
      });
      child.once('error', error => { clearTimeout(timeout); reject(error); });
      child.once('exit', (code, signal) => {
        clearTimeout(timeout);
        reject(new Error(`RelayDesk exited during startup (${signal ?? code}): ${stderr}`));
      });
    });
  }
  async function stop() {
    if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
    await new Promise<void>(resolve => { child.once('exit', () => resolve()); child.kill('SIGTERM'); });
  }
  const cookieHeader = () => [...cookies].map(([key, value]) => key + '=' + value).join('; ');
  async function raw(path: string, method = 'GET', body?: unknown, headers: Record<string, string> = {}) {
    const response = await fetch(origin + '/api' + path, {
      method,
      headers: { ...(cookies.size ? { Cookie: cookieHeader() } : {}), ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...headers },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    if (!Object.hasOwn(headers, 'Cookie')) for (const header of response.headers.getSetCookie()) {
      const pair = header.split(';', 1)[0];
      const split = pair.indexOf('=');
      const name = pair.slice(0, split);
      const value = pair.slice(split + 1);
      if (value) cookies.set(name, value);
      else cookies.delete(name);
    }
    return response;
  }
  async function request<T>(path: string, method = 'GET', body?: unknown, headers?: Record<string, string>): Promise<T> {
    const response = await raw(path, method, body, headers);
    const result = await response.json();
    assert.ok(response.ok, `HTTP ${response.status}: ${JSON.stringify(result)}`);
    return result as T;
  }
  async function close() {
    await stop();
    await rm(directory, { recursive: true, force: true });
  }
  try {
    await start();
  } catch (error) {
    await close();
    throw error;
  }
  return {
    origin, raw, request, cookieHeader,
    restart: async (changed: NodeJS.ProcessEnv = {}) => { await stop(); overrides = { ...overrides, ...changed }; await start(); },
    close,
    async lastEmail() {
      const data = await readFile(join(directory, 'fixture-mail.ndjson'), 'utf8');
      return JSON.parse(data.trim().split('\n').at(-1)!) as { email: string; code: string };
    },
    setEmailChallengeTimes(timing: { codeExpired?: boolean; allowResend?: boolean }) {
      const database = new DatabaseSync(join(directory, 'relaydesk.sqlite'));
      try {
        if (timing.codeExpired) database.prepare('UPDATE owner_login_challenges SET code_expires=?').run(Date.now() - 1);
        if (timing.allowResend) database.prepare('UPDATE owner_login_challenges SET last_send=?').run(Date.now() - 61_000);
      } finally { database.close(); }
    },
    async callbacks() {
      const data = await readFile(join(directory, 'callback-test.ndjson'), 'utf8').catch(error => {
        if (error.code === 'ENOENT') return '';
        throw error;
      });
      return data.trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as { body: string; headers: Record<string, string> });
    },
    async runQueueOnce() {
      return promisify(execFile)(process.execPath, ['--import', 'tsx', 'server/index.ts', '--queue-once'], {
        env: { ...process.env, CRM_DATA_DIR: directory, CRM_DEMO: '1', CRM_QUEUE_MODE: 'cron', CRM_MASTER_KEY: undefined },
        timeout: 15_000,
      });
    },
    makeRetryDue(messageId: string) {
      const db = new DatabaseSync(join(directory, 'relaydesk.sqlite'));
      try {
        db.exec('PRAGMA busy_timeout=5000');
        assert.equal(db.prepare("UPDATE jobs SET due=? WHERE message_id=? AND state='pending' AND attempts=1")
          .run(Date.now(), messageId).changes, 1);
      } finally { db.close(); }
    },
    async snapshot() {
      const destination = await mkdtemp(join(tmpdir(), 'relaydesk-restore-'));
      const db = new DatabaseSync(join(directory, 'relaydesk.sqlite'), { readOnly: true });
      try {
        await backup(db, join(destination, 'relaydesk.sqlite'));
        await copyFile(join(directory, 'master.key'), join(destination, 'master.key'));
      } catch (error) {
        await rm(destination, { recursive: true, force: true });
        throw error;
      } finally { db.close(); }
      return destination;
    },
    expireOtp(requestId: string) {
      const db = new DatabaseSync(join(directory, 'relaydesk.sqlite'));
      try {
        db.exec('PRAGMA busy_timeout=5000');
        assert.equal(db.prepare('UPDATE otp SET expires=? WHERE id=?').run(Date.now() - 1000, requestId).changes, 1);
      } finally { db.close(); }
    },
  };
}

test('owner sign-in requires configured credentials and exposes no public account setup', async () => {
  const unconfigured = await fixture('live', undefined, 'continuous', undefined, { CRM_OWNER_EMAIL: undefined, CRM_OWNER_PASSWORD: undefined });
  try {
    assert.deepEqual(await unconfigured.request('/session'), { authenticated: false, configured: false, demo: false });
    assert.equal((await unconfigured.raw('/setup', 'POST', ownerCredentials)).status, 401);
    assert.equal((await unconfigured.raw('/login', 'POST', ownerCredentials)).status, 503);
    assert.equal((await unconfigured.raw('/projects')).status, 401);
  } finally { await unconfigured.close(); }

  const env = await fixture('live', undefined, 'continuous', undefined, { CRM_TRUST_PROXY: '1' });
  try {
    const { request, raw } = env;
    assert.equal((await raw('/login', 'POST', { password: ownerCredentials.password })).status, 400);
    const wrongEmail = await raw('/login', 'POST', { ...ownerCredentials, email: 'wrong@example.test' });
    const wrongPassword = await raw('/login', 'POST', { ...ownerCredentials, password: 'wrong-password' });
    assert.equal(wrongEmail.status, 401);
    assert.equal(wrongPassword.status, 401);
    assert.deepEqual(await wrongEmail.json(), await wrongPassword.json());
    assert.equal((await raw('/login', 'POST', ownerCredentials, { Origin: 'https://unrelated.example.test' })).status, 403);
    const viaProxy = (headers: Record<string, string>) => new Promise<{status?: number; cookies: string[]}>((resolve, reject) => {
      const body = JSON.stringify({ ...ownerCredentials, email: ownerCredentials.email.toUpperCase() });
      const server = httpRequest(env.origin + '/api/login', {
        method: 'POST', headers: { Host: 'relaydesk.example.test', 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body), ...headers },
      }, result => {
        result.resume();
        result.on('end', () => resolve({ status: result.statusCode, cookies: result.headers['set-cookie'] || [] }));
      });
      server.on('error', reject);
      server.end(body);
    });
    assert.equal((await viaProxy({})).status, 403);
    const secure = await viaProxy({ 'X-Forwarded-Proto': 'https', Origin: 'https://relaydesk.example.test' });
    assert.equal(secure.status, 200);
    const session = secure.cookies.find(value => /^relaydesk_session=[a-f0-9]{64}/.test(value));
    assert.match(session!, /HttpOnly/);
    assert.match(session!, /; Secure/);
    assert.match(session!, /SameSite=Strict/);
    assert.match(session!, /Max-Age=43200/);
    await request('/login', 'POST', { ...ownerCredentials, email: ownerCredentials.email.toUpperCase() });
    const stored = await request<Project>('/projects', 'POST', { name: 'Retained project' });
    const oldSession = env.cookieHeader();
    await env.restart({ CRM_OWNER_PASSWORD: 'a-rotated-owner-password' });
    assert.equal((await raw('/projects', 'GET', undefined, { Cookie: oldSession })).status, 401);
    assert.equal((await raw('/login', 'POST', ownerCredentials)).status, 401);
    await request('/login', 'POST', { ...ownerCredentials, password: 'a-rotated-owner-password' });
    assert.equal((await request<Project[]>('/projects'))[0].id, stored.id);
    const active = env.cookieHeader();
    await request('/logout', 'POST');
    assert.equal((await raw('/projects', 'GET', undefined, { Cookie: active })).status, 401);
  } finally { await env.close(); }
});

test('the ZeptoMail email challenge is browser-bound, rate-limited and consumed once before issuing a session', async () => {
  const env = await fixture('live', undefined, 'continuous', undefined, mailEnvironment);
  try {
    const { raw, request } = env;
    const start = await raw('/login', 'POST', ownerCredentials);
    assert.equal(start.status, 202);
    const challenge = await start.json();
    assert.equal(challenge.emailCode.address, 'o•••@example.test');
    assert.equal('code' in challenge.emailCode, false);
    assert.equal((await raw('/projects')).status, 401);
    assert.ok(start.headers.getSetCookie().some(value => /^relaydesk_signin=[a-f0-9]{64};.*HttpOnly.*SameSite=Strict/.test(value)));
    assert.ok(!start.headers.getSetCookie().some(value => /^relaydesk_session=[a-f0-9]{64}/.test(value)));
    const interceptedCookie = env.cookieHeader();
    const initial = await env.lastEmail();
    assert.equal(initial.email, ownerCredentials.email);
    assert.equal((await raw('/session', 'GET', undefined, { Cookie: '' }).then(response => response.json())).emailCode, undefined);
    assert.equal((await raw('/login/verify', 'POST', { code: initial.code }, { Cookie: '' })).status, 401);
    env.setEmailChallengeTimes({ codeExpired: true });
    assert.equal((await raw('/login/verify', 'POST', { code: initial.code })).status, 401);
    assert.equal((await raw('/login/resend', 'POST')).status, 429);
    env.setEmailChallengeTimes({ allowResend: true });
    assert.equal((await raw('/login/resend', 'POST')).status, 200);
    const renewed = await env.lastEmail();
    assert.notEqual(renewed.code, initial.code);
    assert.equal((await raw('/login/verify', 'POST', { code: initial.code })).status, 401);
    const result = await Promise.all([raw('/login/verify', 'POST', { code: renewed.code }), raw('/login/verify', 'POST', { code: renewed.code })]);
    assert.deepEqual(result.map(response => response.status).sort(), [200, 401]);
    assert.equal((await raw('/projects')).status, 200);
    assert.equal((await raw('/login/verify', 'POST', { code: renewed.code }, { Cookie: interceptedCookie })).status, 401);

    await request('/logout', 'POST');
    assert.equal((await raw('/login', 'POST', ownerCredentials)).status, 202);
    const latest = await env.lastEmail();
    const wrongCode = latest.code === '000000' ? '000001' : '000000';
    for (let index = 0; index < 5; index++) assert.equal((await raw('/login/verify', 'POST', { code: wrongCode })).status, 401);
    assert.equal((await raw('/login/verify', 'POST', { code: latest.code })).status, 401);
    assert.equal((await raw('/projects')).status, 401);
    await env.restart({ RELAYDESK_TEST_MAIL_FAILURE: '1' });
    const rejected = await raw('/login', 'POST', ownerCredentials);
    assert.equal(rejected.status, 503);
    assert.doesNotMatch(await rejected.text(), /fixture-provider-rejection|relaydesk-fixture-token/);
    assert.equal((await raw('/projects')).status, 401);
    await env.restart({ RELAYDESK_TEST_MAIL_FAILURE: 'unexpected' });
    assert.equal((await raw('/login', 'POST', ownerCredentials)).status, 503);
    assert.equal((await raw('/projects')).status, 401);
  } finally { await env.close(); }
});

test('incomplete or invalid ZeptoMail configuration does not allow password-only sign-in', async () => {
  const env = await fixture('live', undefined, 'continuous', undefined, { SENDER_EMAIL: mailEnvironment.SENDER_EMAIL });
  try {
    assert.equal((await env.raw('/login', 'POST', ownerCredentials)).status, 503);
    assert.equal((await env.raw('/projects')).status, 401);
    await env.restart({ ...mailEnvironment, ZEPTO_BASE_URL: 'https://not-a-zeptomail-host.example.test' });
    assert.equal((await env.raw('/login', 'POST', ownerCredentials)).status, 503);
    assert.equal((await env.raw('/projects')).status, 401);
  } finally { await env.close(); }
});

test('personal projects isolate contacts, bots, OTP, campaign delivery and events across restarts', async () => {
  const env = await fixture('demo');
  try {
    const { request, raw } = env;
    assert.deepEqual(await request('/projects'), []);
    const first = await request<Project>('/projects', 'POST', { name: 'First store' });
    const second = await request<Project>('/projects', 'POST', { name: 'Second store' });
    const firstPath = '/projects/' + first.id;
    const secondPath = '/projects/' + second.id;
    const empty = await request<ProjectData>(firstPath);
    assert.equal(empty.stats.sent, 0);
    assert.equal(empty.stats.received, 0);
    assert.deepEqual([empty.contacts, empty.templates, empty.campaigns, empty.flows], [[], [], [], []]);
    const person = await request<{ id: string }>(firstPath + '/contacts', 'POST', { name: 'Casey', phone: '+91 90000 12345', optedIn: true, tags: ['Retail'] });
    const other = await request<{ id: string }>(secondPath + '/contacts', 'POST', { name: 'Different Casey', phone: '+91 90000 12345' });
    assert.notEqual(person.id, other.id);
    assert.equal((await raw(secondPath + '/contacts/' + person.id + '/messages')).status, 404);
    await request(firstPath + '/flows', 'POST', {
      name: 'Store greeting', keyword: 'hello', publish: true,
      steps: [{ id: randomUUID(), type: 'reply', value: 'Hi {{name}}, welcome!' }, { id: randomUUID(), type: 'tag', value: 'Greeted' }],
    });
    await request(firstPath + '/simulate', 'POST', { contactId: person.id, text: 'Hello there' });
    const conversation = () => request<{ messages: Message[] }>(firstPath + '/contacts/' + person.id + '/messages');
    const handled = await poll(conversation, result => result.messages.some(message => message.source === 'bot' && message.status === 'delivered'));
    assert.ok(handled.messages.some(message => message.text === 'Hi Casey, welcome!'));
    const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+WS9kAAAAASUVORK5CYII=';
    const attachment = await request<Message>(firstPath + '/contacts/' + person.id + '/media', 'POST', { mime: 'image/png', contents: png, name: 'photo.png' });
    const file = await raw(firstPath + '/media/' + attachment.id);
    assert.equal(file.headers.get('content-type'), 'image/png');
    assert.equal(Buffer.from(await file.arrayBuffer()).toString('base64'), png);

    assert.deepEqual((await request<ProjectData>(firstPath)).templates, []);
    const createTemplate = (name: string, category: Template['category'], body: string) =>
      request<Template>(firstPath + '/templates', 'POST', { name, category, body, language: 'en' });
    const auth = await createTemplate('login_code', 'AUTHENTICATION', '{{1}} is your verification code.');
    const marketing = await createTemplate('retail_update', 'MARKETING', 'Hi {{1}}, our new collection is available.');
    const utility = await createTemplate('order_update', 'UTILITY', 'Hi {{1}}, your order {{2}} is ready.');
    const otp = await request<{ requestId: string; demoCode: string; messageId: string }>(firstPath + '/otp', 'POST', { phone: '919000012345', templateId: auth.id });
    const otpDelivered = await poll(conversation, result => result.messages.some(message => message.id === otp.messageId && message.status === 'delivered'));
    assert.ok(otpDelivered.messages.find(message => message.id === otp.messageId)?.text.startsWith('Verification code'));
    assert.equal((await raw(firstPath + '/otp', 'POST', { phone: '919000012345', templateId: auth.id })).status, 429);
    assert.equal((await raw(secondPath + '/otp/verify', 'POST', { requestId: otp.requestId, code: otp.demoCode })).status, 400);
    assert.deepEqual(await request(firstPath + '/otp/verify', 'POST', { requestId: otp.requestId, code: otp.demoCode }), { verified: true });
    assert.equal((await raw(firstPath + '/otp/verify', 'POST', { requestId: otp.requestId, code: otp.demoCode })).status, 400);

    const rotated = await request<{ key: string }>(firstPath + '/settings/api-key', 'POST');
    const headers = { Authorization: 'Bearer ' + rotated.key };
    const update = { phone: '919000012345', templateId: utility.id, eventId: 'order-123', params: ['Casey', '#123'] };
    const utilityPath = '/integrations/' + first.id + '/messages';
    assert.equal((await raw(utilityPath, 'POST', update)).status, 401);
    assert.equal((await raw('/integrations/' + second.id + '/messages', 'POST', update, headers)).status, 401);
    const [one, two] = await Promise.all([
      request<{ id: string }>(utilityPath, 'POST', update, headers),
      request<{ id: string }>(utilityPath, 'POST', update, headers),
    ]);
    assert.equal(one.id, two.id);
    assert.ok((await request(firstPath + '/settings') as Settings).hasApiKey);

    const unsubscribing = await request<Contact>(firstPath + '/contacts', 'POST', {
      name: 'Opting out', phone: '+1 202 555 0101', optedIn: true, tags: ['Retail'],
    });
    await request(firstPath + '/contacts', 'POST', {
      name: 'Outside audience', phone: '+1 202 555 0102', optedIn: true, tags: ['Wholesale'],
    });
    await request(firstPath + '/contacts', 'POST', {
      name: 'No consent', phone: '+1 202 555 0103', tags: ['Retail'],
    });
    const scheduledAt = new Date(Date.now() + 3000).toISOString();
    const campaign = await request<{ id: string }>(firstPath + '/campaigns', 'POST', {
      name: 'Retail launch', templateId: marketing.id, params: ['{{name}}'], tag: 'Retail', scheduledAt,
    });
    await request(firstPath + '/simulate', 'POST', { contactId: unsubscribing.id, text: 'STOP' });
    await env.restart();
    const readCampaign = () => request<Message[]>(firstPath + '/campaigns/' + campaign.id + '/messages');
    const delivery = await poll(readCampaign, items => items.length === 2 && items.every(item => ['delivered', 'failed'].includes(item.status)));
    const sent = delivery.find(item => item.contactId === person.id);
    assert.equal(sent?.status, 'delivered');
    assert.match(sent.text, /Casey/);
    const skipped = delivery.find(item => item.contactId === unsubscribing.id);
    assert.equal(skipped?.status, 'failed');
    assert.match(skipped.error || '', /opted out/i);
    const searchable = await request<{ logs: { event: string }[]; hasMore: boolean }>(firstPath + '/logs?query=OTP+verified&level=success');
    assert.equal(searchable.logs.length, 1);
    assert.equal(searchable.logs[0].event, 'OTP verified');
    assert.equal(searchable.hasMore, false);
    const audit = await raw(firstPath + '/logs/export');
    assert.match(await audit.text(), /Bot triggered[\s\S]*Project created/);
    const secondData = await request<ProjectData>(secondPath);
    assert.equal(secondData.stats.contacts, 1);
    assert.equal(secondData.flows.length, 0);
    assert.equal(secondData.campaigns.length, 0);

    const draft = { name: 'Do not send', templateId: marketing.id, params: ['{{name}}'], scheduledAt: new Date(Date.now() + 600_000).toISOString() };
    const requestHeaders = { 'Idempotency-Key': randomUUID() };
    const [scheduled, replay] = await Promise.all([
      request<{ id: string }>(firstPath + '/campaigns', 'POST', draft, requestHeaders),
      request<{ id: string }>(firstPath + '/campaigns', 'POST', draft, requestHeaders),
    ]);
    assert.equal(scheduled.id, replay.id);
    assert.equal((await raw(firstPath + '/campaigns', 'POST', { ...draft, name: 'Different campaign' }, requestHeaders)).status, 409);
    const scheduledPath = '/campaigns/' + scheduled.id;
    assert.equal((await raw(secondPath + scheduledPath + '/cancel', 'POST')).status, 404);
    const legacyDirectory = await env.snapshot();
    const legacyDatabase = new DatabaseSync(join(legacyDirectory, 'relaydesk.sqlite'));
    try {
      legacyDatabase.exec('DROP INDEX jobs_message; ALTER TABLE jobs DROP COLUMN message_id');
    } finally { legacyDatabase.close(); }
    const upgraded = await fixture('demo', legacyDirectory);
    try {
      const [queued] = await upgraded.request<Message[]>(firstPath + scheduledPath + '/messages');
      assert.equal(queued.status, 'queued');
      await upgraded.request(firstPath + scheduledPath + '/cancel', 'POST');
      const migratedDatabase = new DatabaseSync(join(legacyDirectory, 'relaydesk.sqlite'), { readOnly: true });
      try {
        assert.equal(migratedDatabase.prepare('SELECT 1 FROM jobs WHERE message_id=?').get(queued.id), undefined);
      } finally { migratedDatabase.close(); }
    } finally { await upgraded.close(); }
    const cancelled = await request<{ cancelledAt: string }>(firstPath + scheduledPath + '/cancel', 'POST');
    assert.deepEqual(await request(firstPath + scheduledPath + '/cancel', 'POST'), cancelled);
    await env.restart();
    const cancelledMessages = await request<Message[]>(firstPath + scheduledPath + '/messages');
    assert.ok(cancelledMessages.length > 0 && cancelledMessages.every(message => message.status === 'cancelled'));
    const summary = (await request<ProjectData>(firstPath)).campaigns.find(item => item.id === scheduled.id);
    assert.equal(summary?.status, 'Cancelled');
    assert.equal(summary.counts.cancelled, cancelledMessages.length);
  } finally { await env.close(); }
});

test('bulk import and queue processing deliver once to 250 opted-in test contacts', async () => {
  const env = await fixture('demo');
  try {
    const { request } = env;
    const project = await request<Project>('/projects', 'POST', { name: 'Broadcast volume test' });
    const root = '/projects/' + project.id;
    const audience = Array.from({ length: 260 }, (_, index) => ({
      name: `Test recipient ${index + 1}`, phone: '1202555' + String(index).padStart(4, '0'), optedIn: index < 250, tags: ['Volume'],
    }));
    assert.deepEqual(await request(root + '/contacts/import', 'POST', audience), { created: 260, skipped: 0 });
    assert.deepEqual(await request(root + '/contacts/import', 'POST', audience), { created: 0, skipped: 260 });
    const { id: templateId } = await request<Template>(root + '/templates', 'POST', {
      name: 'bulk_offer', category: 'MARKETING', language: 'en', body: 'Hello {{1}}',
    });
    const campaign = await request<{ id: string; total: number }>(root + '/campaigns', 'POST', {
      name: 'Batch delivery', templateId, tag: 'Volume', params: ['{{name}}'],
    });
    assert.equal(campaign.total, 250);
    const delivered = await poll(() => request<Message[]>(root + '/campaigns/' + campaign.id + '/messages'),
      messages => messages.filter(message => message.status === 'delivered').length === 250);
    assert.equal(delivered.length, 250);
    assert.equal(new Set(delivered.map(message => message.contactId)).size, 250);
    assert.equal(new Set(delivered.map(message => message.providerId)).size, 250);
    assert.ok(delivered.some(message => message.text === 'Hello Test recipient 250'));
  } finally { await env.close(); }
});

test('shared hosting sends OTP and inbox replies immediately and drains broadcasts via cron', async () => {
  const env = await fixture('demo', undefined, 'cron');
  try {
    const { request } = env;
    const project = await request<Project>('/projects', 'POST', { name: 'Shared hosting test' });
    const root = '/projects/' + project.id;
    const contact = await request<Contact>(root + '/contacts', 'POST', { name: 'Test recipient', phone: '+1 202 555 0118', optedIn: true });
    const authentication = await request<Template>(root + '/templates', 'POST', {
      name: 'login_code', category: 'AUTHENTICATION', language: 'en', body: '{{1}} is your code.',
    });
    const marketing = await request<Template>(root + '/templates', 'POST', {
      name: 'offer', category: 'MARKETING', language: 'en', body: 'An offer for {{1}}.',
    });
    const reply = await request<Message>(root + '/contacts/' + contact.id + '/messages', 'POST', { text: 'Hello' });
    assert.equal(reply.status, 'delivered');
    const otp = await request<{messageId: string}>(root + '/otp', 'POST', { phone: contact.phone, templateId: authentication.id });
    assert.equal((await request<Message>(root + '/messages/' + otp.messageId)).status, 'delivered');
    const campaign = await request<{id: string}>(root + '/campaigns', 'POST', { name: 'Scheduled queue', templateId: marketing.id, params: ['{{name}}'] });
    const campaignPath = root + '/campaigns/' + campaign.id + '/messages';
    assert.equal((await request<Message[]>(campaignPath))[0].status, 'queued');
    const runs = await Promise.all([env.runQueueOnce(), env.runQueueOnce()]);
    assert.deepEqual(runs.map(run => run.stdout.trim()).sort(), ['RelayDesk queue processed 0 jobs.', 'RelayDesk queue processed 1 jobs.']);
    assert.deepEqual((await request<Message[]>(campaignPath)).map(message => message.status), ['delivered']);
  } finally { await env.close(); }
});

test('campaign review excludes unconsented or duplicate numbers and detects audience changes', async () => {
  const env = await fixture('demo');
  try {
    const { request, raw } = env;
    const project = await request<Project>('/projects', 'POST', { name: 'Reviewed campaigns' });
    const path = '/projects/' + project.id;
    const alice = await request<Contact>(path + '/contacts', 'POST', { phone: '+12025550111', name: 'Alice', tags: ['Customers'], optedIn: true });
    const bob = await request<Contact>(path + '/contacts', 'POST', { phone: '+12025550112', name: 'Bob', tags: ['Customers'] });
    const template = await request<Template>(path + '/templates', 'POST', {
      name: 'order_update', body: 'Hi {{1}}', category: 'UTILITY', language: 'en',
    });
    const choice = {
      templateId: template.id, tags: ['Customers'], params: ['{{name}}'],
      phones: [alice.phone, bob.phone, '+12025550119', 'invalid'],
    };
    const filtered = await request<CampaignAudience & { message: string }>(path + '/campaigns/preview', 'POST', choice);
    assert.deepEqual(filtered.counts, { eligible: 1, opted_out: 1, duplicate: 2, unknown: 1, invalid: 1 });
    assert.equal(filtered.message, 'Hi Alice');
    const changed = { ...choice, name: 'Consent check', audienceRevision: filtered.revision };
    await request(path + '/contacts/' + alice.id, 'PATCH', { optedIn: false });
    assert.equal((await raw(path + '/campaigns', 'POST', changed)).status, 409);
    assert.equal((await raw(path + '/campaigns/test', 'POST', { ...choice, contactId: alice.id })).status, 409);

    await request(path + '/consent', 'PUT', { optIn: ['START!'], optOut: ['STOP', 'leave'] });
    await request(path + '/simulate', 'POST', { contactId: alice.id, text: 'Start!' });
    await request(path + '/contacts/' + bob.id, 'PATCH', { notes: 'Private note about the account.', archived: true });
    const history = await request<{ events: ConsentEvent[] }>(path + '/consent?contactId=' + alice.id);
    assert.deepEqual(history.events.map(event => [event.source, event.optedIn]), [['keyword', true], ['owner', false], ['owner', true]]);
    const tested = await request<Message>(path + '/campaigns/test', 'POST', { ...choice, contactId: alice.id });
    assert.equal(tested.contactId, alice.id);
    const campaign = await request<{ id: string; total: number }>(path + '/campaigns', 'POST', changed);
    assert.equal(campaign.total, 1);
    const campaignPath = path + '/campaigns/' + campaign.id;
    const reports = await poll(() => request<Message[]>(campaignPath + '/messages'), items => items[0]?.status === 'delivered');
    assert.equal(reports[0].contactId, alice.id);
    const csv = await raw(campaignPath + '/export').then(response => response.text());
    assert.match(csv, /Delivered UTC/);
    assert.match(csv, /"Alice","12025550111","delivered"/);
    assert.doesNotMatch(csv, /Bob/);
    const exported = await raw(path + '/contacts/export').then(response => response.text());
    assert.match(exported, /"Bob","12025550112","no","Customers"/);
    assert.doesNotMatch(exported, /Private note/);
  } finally { await env.close(); }
});

test('managed cron drains the live web database only with its queue token', async () => {
  const queueToken = 'a'.repeat(64);
  const env = await fixture('live', undefined, 'cron', queueToken);
  try {
    const { raw, request } = env;
    await request('/login', 'POST', ownerCredentials);
    const project = await request<Project>('/projects', 'POST', { name: 'Managed cron' });
    const root = '/projects/' + project.id;
    await request(root + '/settings', 'PUT', { phoneNumberId: '123451234512', wabaId: '1234212342',
      graphVersion: 'v24.0', accessToken: 'test-token', appSecret: 'test-app-secret' });
    await request(root + '/settings/check', 'POST');
    await request(root + '/templates/sync', 'POST');
    await request(root + '/contacts', 'POST', { name: 'Test recipient', phone: '+91 90000 12345', optedIn: true });
    const campaign = await request<{id: string}>(root + '/campaigns', 'POST', {
      name: 'Managed delivery', templateId: '555001', params: ['R-47'],
    });
    const campaignPath = root + '/campaigns/' + campaign.id + '/messages';
    const queuePath = '/internal/queue';
    assert.equal((await raw(queuePath, 'POST')).status, 401);
    assert.equal((await raw(queuePath, 'POST', undefined, { Authorization: 'Bearer ' + 'b'.repeat(64) })).status, 401);
    assert.equal((await request<Message[]>(campaignPath))[0].status, 'queued');
    const headers = { Authorization: 'Bearer ' + queueToken };
    assert.deepEqual(await request(queuePath, 'POST', undefined, headers), { processed: 1 });
    assert.equal((await request<Message[]>(campaignPath))[0].status, 'accepted');
    assert.deepEqual(await request(queuePath, 'POST', undefined, headers), { processed: 0 });
  } finally { await env.close(); }
});

test('server-to-server OTP enforces project keys, wrong-code limits and single use', async () => {
  const env = await fixture('demo');
  try {
    const { raw, request } = env;
    const project = await request<Project>('/projects', 'POST', { name: 'OTP integration' });
    const projectPath = '/projects/' + project.id;
    const integrationPath = '/integrations/' + project.id;
    const template = await request<Template>(projectPath + '/templates', 'POST', {
      name: 'login_code', category: 'AUTHENTICATION', body: '{{1}} is your verification code.', language: 'en',
    });

    const rotate = () => request<{ key: string }>(projectPath + '/settings/api-key', 'POST');
    const oldKey = await rotate();
    const currentKey = await rotate();
    const headers = { Authorization: 'Bearer ' + currentKey.key };
    const payload = { phone: '+1 202 555 0110', templateId: template.id };
    await request(projectPath + '/otp/profile', 'PUT', { templateId: template.id, params: [] });
    assert.equal((await request<{ templateId: string }>(projectPath + '/otp/profile')).templateId, template.id);
    const issue = () => request<{ requestId: string; messageId: string; demoCode: string }>(integrationPath + '/otp', 'POST', payload, headers);
    assert.equal((await raw(integrationPath + '/otp', 'POST', payload)).status, 401);
    assert.equal((await raw(integrationPath + '/otp', 'POST', payload, { Authorization: 'Bearer ' + oldKey.key })).status, 401);
    const otp = await issue();
    assert.equal((await raw(integrationPath + '/otp', 'POST', payload, headers)).status, 429);
    const readOtp = () => request<{ status: string }>(integrationPath + '/messages/' + otp.messageId, 'GET', undefined, headers);
    await poll(readOtp, result => result.status === 'delivered');

    const verify = (requestId: string, code: string) => raw(integrationPath + '/otp/verify', 'POST', { requestId, code }, headers);
    const wrongCode = otp.demoCode === '000000' ? '000001' : '000000';
    for (let attempt = 0; attempt < 5; attempt++) assert.equal((await verify(otp.requestId, wrongCode)).status, 400);
    assert.equal((await verify(otp.requestId, otp.demoCode)).status, 400);

    const another = await request<{ requestId: string; messageId: string; demoCode: string }>(integrationPath + '/otp', 'POST', {
      phone: '+1 202 555 0111',
    }, headers);
    await poll(() => request<{ status: string }>(integrationPath + '/messages/' + another.messageId, 'GET', undefined, headers),
      state => state.status === 'delivered');
    const verifications = await Promise.all([
      verify(another.requestId, another.demoCode), verify(another.requestId, another.demoCode),
    ]);
    assert.deepEqual(verifications.map(response => response.status).sort(), [200, 400]);
    const history = await request<{items: OtpHistory[]}>(projectPath + '/otp/history?search=' + another.requestId);
    assert.equal(history.items.length, 1);
    assert.equal(history.items[0].delivery, 'delivered');
    assert.equal(history.items[0].status, 'verified');
    assert.ok(history.items[0].verifiedAt);
    assert.equal('digest' in history.items[0], false);
    assert.equal('code' in history.items[0], false);
    assert.equal('demoCode' in history.items[0], false);

    const expiring = await request<{ requestId: string; demoCode: string; messageId: string }>(integrationPath + '/otp', 'POST', {
      ...payload, phone: '+1 202 555 0113',
    }, headers);
    await poll(() => request<{ status: string }>(integrationPath + '/messages/' + expiring.messageId, 'GET', undefined, headers),
      state => state.status === 'delivered');
    env.expireOtp(expiring.requestId);
    assert.equal((await verify(expiring.requestId, expiring.demoCode)).status, 400);
  } finally { await env.close(); }
});

test('Meta template submission and rich utility delivery preserve button indexes, timestamps and signed callbacks', async () => {
  const env = await fixture('live');
  try {
    const { request, raw } = env;
    await request('/login', 'POST', ownerCredentials);
    const project = await request<Project>('/projects', 'POST', { name: 'Rich WhatsApp' });
    const root = '/projects/' + project.id;
    const integration = '/integrations/' + project.id;
    const appSecret = 'test-app-secret';
    await request(root + '/settings', 'PUT', { phoneNumberId: '123451234512', wabaId: '321321321321',
      graphVersion: 'v24.0', accessToken: 'test-token', appSecret });
    await request(root + '/settings/check', 'POST');
    const submitted = await request<Template>(root + '/templates', 'POST', {
      name: 'submit_review', category: 'UTILITY', language: 'en', body: 'Order {{1}} is ready.', examples: ['R-47'],
    });
    assert.equal(submitted.status, 'PENDING');
    assert.deepEqual(await request(root + '/templates/sync', 'POST'), { count: 1 });
    const synced = (await request<ProjectData>(root)).templates.find(item => item.id === '555004')!;
    assert.equal(synced.mediaHeader, 'document');
    assert.deepEqual(synced.urlButtons?.map(button => button.index), [1]);
    const api = await request<{key: string}>(root + '/settings/api-key', 'POST');
    const headers = { Authorization: 'Bearer ' + api.key };
    const path = root + '/settings/callback';
    assert.equal((await raw(path, 'PUT', { url: 'http://example.com/callback' })).status, 400);
    assert.equal((await raw(path, 'PUT', { url: 'https://127.0.0.1/callback' })).status, 400);
    await request(path, 'PUT', { url: 'https://private.test.example/callback' });
    const payload = {
      phone: '+919000012345', templateId: synced.id, params: ['R-47'], urlParams: ['R-47'], eventId: 'rich-first',
    };
    assert.equal((await raw(integration + '/messages', 'POST', payload, headers)).status, 400);
    const file = { name: 'invoice.pdf', mime: 'application/pdf', contents: Buffer.from('%PDF-1.4\nSynthetic test\n').toString('base64') };
    assert.equal((await raw(integration + '/template-media', 'POST', file)).status, 401);
    const asset = await request<{id: string}>(integration + '/template-media', 'POST', file, headers);
    const delivery = await request<{id: string}>(integration + '/messages', 'POST', { ...payload, mediaId: asset.id }, headers);
    const getMessage = (id: string) => request<Message>(integration + '/messages/' + id, 'GET', undefined, headers);
    await poll(() => getMessage(delivery.id), message => message.status === 'accepted');
    assert.equal((await env.callbacks()).length, 0);
    const callback = await request<{secret: string}>(path, 'PUT', { url: 'https://callback.test.example/receive' });
    assert.equal('callbackSecret' in await request<Settings>(root + '/settings'), false);
    const sent = await request<{id: string}>(integration + '/messages', 'POST', { ...payload, eventId: 'rich-second', mediaId: asset.id }, headers);
    assert.equal((await raw(integration + '/messages', 'POST', { ...payload, urlParams: ['different'], eventId: 'rich-second', mediaId: asset.id }, headers)).status, 409);
    await poll(() => getMessage(sent.id), message => message.status === 'accepted');
    const providerId = 'wamid.mock.' + sent.id;
    const occurred = Math.floor(Date.now() / 1000);
    const webhook = { entry: [{ changes: [{ field: 'messages', value: {
      metadata: { phone_number_id: '123451234512' },
      statuses: [{ id: providerId, status: 'read', timestamp: String(occurred), biz_opaque_callback_data: sent.id },
        { id: providerId, status: 'delivered', timestamp: String(occurred - 1), biz_opaque_callback_data: sent.id }],
    } }] }] };
    const signature = 'sha256=' + createHmac('sha256', appSecret).update(JSON.stringify(webhook)).digest('hex');
    assert.equal((await raw('/webhooks/whatsapp', 'POST', webhook, { 'X-Hub-Signature-256': signature })).status, 200);
    const delivered = await getMessage(sent.id);
    assert.equal(delivered.status, 'read');
    assert.equal(delivered.readAt, new Date(occurred * 1000).toISOString());
    assert.equal(delivered.deliveredAt, new Date((occurred - 1) * 1000).toISOString());
    const events = await poll(env.callbacks, items => items.length >= 2);
    for (const event of events) {
      const expected = 'sha256=' + createHmac('sha256', callback.secret)
        .update(event.headers['X-RelayDesk-Timestamp'] + '.' + event.body).digest('hex');
      assert.equal(event.headers['X-RelayDesk-Signature'], expected);
      assert.equal(JSON.parse(event.body).data.messageId, sent.id);
    }
    assert.equal(JSON.parse(events.at(-1)!.body).data.status, 'read');
    assert.ok((await request<ProjectData>(root)).queue.lastWebhookAt);
  } finally { await env.close(); }
});

test('the owner can read and update the configured WhatsApp profile and submit a separate name review', async () => {
  const { close, raw, request } = await fixture('live');
  try {
    assert.equal((await raw('/projects/' + randomUUID() + '/business-profile')).status, 401);
    await request('/login', 'POST', ownerCredentials);
    const project = await request<Project>('/projects', 'POST', { name: 'Profile project' });
    const root = '/projects/' + project.id;
    const path = root + '/business-profile';
    assert.equal((await raw(path)).status, 409);
    const phoneId = '123456789012345';
    await request(root + '/settings', 'PUT', { phoneNumberId: phoneId, wabaId: '1234212342', graphVersion: 'v24.0',
      accessToken: 'test-token', appSecret: 'test-app-secret' });
    const before = await request<BusinessProfile>(path);
    assert.equal(before.name, 'Field Service');
    assert.equal(before.description, 'Original shop description');
    assert.equal((await raw(path, 'PATCH', { phoneId: '123451234512', about: 'Wrong sender' })).status, 409);
    assert.equal((await raw(path, 'PATCH', { phoneId, websites: ['javascript:alert(1)'] })).status, 400);
    assert.equal((await raw(path, 'PATCH', { phoneId, photo: { name: 'example.png', mime: 'image/png', contents: 'YQ==' } })).status, 400);
    await request(path, 'PATCH', { phoneId, description: 'Customer support', websites: ['https://shop.example', 'https://help.example'],
      photo: { name: 'example.png', mime: 'image/png', contents: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=' } });
    const updated = await request<BusinessProfile>(path);
    assert.equal(updated.description, 'Customer support');
    assert.equal(updated.photoUrl, 'https://pps.whatsapp.net/profile.jpg');
    assert.deepEqual(updated.websites, ['https://shop.example', 'https://help.example']);
    assert.equal(updated.name, before.name);
    await request(path + '/display-name', 'POST', { phoneId, name: 'Field Service & Support' });
    const review = await request<BusinessProfile>(path);
    assert.equal(review.name, before.name);
    assert.equal(review.requestedName, 'Field Service & Support');
    assert.equal(review.requestedNameStatus, 'PENDING_REVIEW');
  } finally { await close(); }
});

test('private mode gates access and verifies signed webhook routing and the Cloud API contract', async () => {
  const env = await fixture('live');
  try {
    const { request, raw } = env;
    assert.equal((await raw('/projects')).status, 401);
    assert.equal((await raw('/setup', 'POST', ownerCredentials)).status, 401);
    await request('/login', 'POST', ownerCredentials);
    assert.equal((await raw('/setup', 'POST', ownerCredentials)).status, 404);
    const first = await request<Project>('/projects', 'POST', { name: 'First live' });
    const second = await request<Project>('/projects', 'POST', { name: 'Second live' });
    const firstPath = '/projects/' + first.id;
    const secondPath = '/projects/' + second.id;
    const appSecret = 'test-app-secret';
    const config = { phoneNumberId: '123412341234', wabaId: '1234212342', graphVersion: 'v24.0', accessToken: 'test-token', appSecret };
    await request(firstPath + '/settings', 'PUT', config);
    assert.equal((await raw(secondPath + '/settings', 'PUT', config)).status, 409);
    await request(secondPath + '/settings', 'PUT', { ...config, phoneNumberId: '123451234512' });
    const settings = await request<Settings>(secondPath + '/settings');
    assert.ok(settings.hasToken && settings.hasSecret);
    assert.equal('accessToken' in settings, false);
    const hook = '/webhooks/whatsapp';
    const verified = await raw(hook + '?hub.mode=subscribe&hub.challenge=xyz&hub.verify_token=' + settings.verifyToken);
    assert.equal(await verified.text(), 'xyz');
    const payload = { entry: [{ changes: [{ field: 'messages', value: {
      metadata: { phone_number_id: '123451234512' }, messages: [{
        id: 'wamid.test', from: '919000012345', type: 'text', text: { body: 'Hello owner' }, timestamp: String(Math.floor(Date.now() / 1000)),
      }],
    } }] }] };
    assert.equal((await raw(hook, 'POST', payload)).status, 403);
    const signature = 'sha256=' + createHmac('sha256', appSecret).update(JSON.stringify(payload)).digest('hex');
    const headers = { 'X-Hub-Signature-256': signature };
    assert.equal((await raw(hook, 'POST', payload, headers)).status, 200);
    assert.equal((await raw(hook, 'POST', payload, headers)).status, 200);
    const one = await request<ProjectData>(firstPath);
    const two = await request<ProjectData>(secondPath);
    assert.equal(one.stats.received, 0);
    assert.equal(two.stats.received, 1);
    assert.equal(two.contacts[0].unread, 1);
    const thread = secondPath + '/contacts/' + two.contacts[0].id + '/messages';
    assert.equal((await raw(thread, 'POST', { text: 'Reply' })).status, 409);
    await request(secondPath + '/settings/check', 'POST');
    await request(secondPath + '/settings/subscribe', 'POST');
    const syncPath = secondPath + '/templates/sync';
    assert.deepEqual(await request(syncPath, 'POST'), { count: 3 });
    let templates = (await request<ProjectData>(secondPath)).templates;
    assert.equal(templates.find(template => template.id === '555003')?.status, 'PENDING');
    assert.deepEqual(await request(syncPath, 'POST'), { count: 3 });
    templates = (await request<ProjectData>(secondPath)).templates;
    assert.equal(templates.length, 3);
    assert.equal(templates.find(template => template.id === '555003')?.status, 'APPROVED');
    assert.equal((await raw(syncPath, 'POST')).status, 502);
    assert.deepEqual((await request<ProjectData>(secondPath)).templates, templates);
    const outsideWindow = await request<Contact>(secondPath + '/contacts', 'POST', {
      name: 'No inbound chat', phone: '+1 202 555 0112',
    });
    const closedWindow = await raw(secondPath + '/contacts/' + outsideWindow.id + '/messages', 'POST', { text: 'Reply' });
    assert.equal(closedWindow.status, 409);
    assert.match((await closedWindow.json() as { error: string }).error, /24-hour customer service window/);
    const campaignPath = secondPath + '/campaigns';
    const broadcast = { name: 'Test offer', templateId: '555003' };
    assert.equal((await raw(campaignPath, 'POST', broadcast)).status, 400);
    await request(secondPath + '/contacts/' + two.contacts[0].id, 'PATCH', { optedIn: true });
    const campaign = await request<{ id: string; total: number }>(campaignPath, 'POST', broadcast);
    assert.equal(campaign.total, 1);
    const plain = await request<Message>(thread, 'POST', { text: 'Reply' });
    const utility = await request<Message>(thread, 'POST', { templateId: '555001', params: ['R-47'] });
    const otpInput = { phone: '919000012345', templateId: '555002' };
    assert.equal((await raw(secondPath + '/otp', 'POST', otpInput)).status, 400);
    const otp = await request<{ requestId: string; messageId: string; demoCode?: string }>(secondPath + '/otp', 'POST',
      { ...otpInput, params: ['support@example.com'] });
    assert.equal(otp.demoCode, undefined);
    const read = () => request<{ messages: Message[] }>(thread);
    const expected = [plain.id, utility.id, otp.messageId];
    await poll(read, data => expected.every(id => data.messages.some(message => message.id === id && message.status === 'accepted')));
    const campaignMessages = () => request<Message[]>(campaignPath + '/' + campaign.id + '/messages');
    const [campaignMessage] = await poll(campaignMessages, items => items[0]?.status === 'accepted');
    const callback = (id: string, status: string) => ({
      id: 'wamid.mock.' + id, status, biz_opaque_callback_data: id, timestamp: String(Math.floor(Date.now() / 1000)),
    });
    const event = { entry: [{ changes: [{ field: 'messages', value: {
      metadata: { phone_number_id: '123451234512' }, statuses: [
        ...['read', 'sent', 'delivered'].map(status => callback(plain.id, status)),
        callback(campaignMessage.id, 'delivered'),
      ],
    } }] }] };
    const statusSignature = 'sha256=' + createHmac('sha256', appSecret).update(JSON.stringify(event)).digest('hex');
    assert.equal((await raw(hook, 'POST', event, { 'X-Hub-Signature-256': statusSignature })).status, 200);
    assert.equal((await read()).messages.find(message => message.id === plain.id)?.status, 'read');
    assert.equal((await campaignMessages())[0].status, 'delivered');

    const projectKey = await request<{ key: string }>(secondPath + '/settings/api-key', 'POST');
    const integrationHeaders = { Authorization: 'Bearer ' + projectKey.key };
    const messagesPath = '/integrations/' + second.id + '/messages';
    const notify = (order: string) => request<{ id: string }>(messagesPath, 'POST', {
      phone: '919000012345', templateId: '555001', params: [order], eventId: order,
    }, integrationHeaders);
    const statusOf = (id: string) => request<{ status: string; error: string }>(messagesPath + '/' + id, 'GET', undefined, integrationHeaders);
    const rejected = await notify('R-REJECTED');
    const interrupted = await notify('R-INTERRUPTED');
    assert.match((await poll(() => statusOf(rejected.id), state => state.status === 'failed')).error, /invalid template parameter/i);
    assert.match((await poll(() => statusOf(interrupted.id), state => state.status === 'uncertain')).error, /temporarily unavailable/i);
    const throttled = await notify('R-THROTTLED');
    const retryLog = () => request<{ logs: { detail: string }[] }>(secondPath + '/logs?query=Send+rate+limited');
    await poll(retryLog, result => result.logs.some(entry => entry.detail === throttled.id));
    assert.equal((await statusOf(throttled.id)).status, 'queued');
    env.makeRetryDue(throttled.id);
    await poll(() => statusOf(throttled.id), state => state.status === 'accepted');
    assert.equal((await retryLog()).logs.filter(entry => entry.detail === throttled.id).length, 1);

    const whatsappUserId = 'US.12345678901234567';
    async function inbound(messageId: string, text: string, phone?: string) {
      const payload = { object: 'whatsapp_business_account', entry: [{ changes: [{ field: 'messages', value: {
        metadata: { phone_number_id: '123451234512' },
        contacts: [{ user_id: whatsappUserId, wa_id: phone, profile: { name: 'Test Customer', username: 'fixture_customer' } }],
        messages: [{ id: messageId, from: phone, from_user_id: whatsappUserId, type: 'text', text: { body: text },
          timestamp: String(Math.floor(Date.now() / 1000)) }],
      } }] }] };
      const digest = createHmac('sha256', appSecret).update(JSON.stringify(payload)).digest('hex');
      assert.equal((await raw(hook, 'POST', payload, { 'X-Hub-Signature-256': 'sha256=' + digest })).status, 200);
    }
    await inbound('wamid.user-id-only', 'Hello from a username');
    const byUser = (await request<ProjectData>(secondPath)).contacts.find(contact => contact.whatsappUserId === whatsappUserId);
    assert.ok(byUser);
    assert.equal(byUser.phone, undefined);
    assert.equal(byUser.whatsappUsername, 'fixture_customer');
    const usernameThread = secondPath + '/contacts/' + byUser.id + '/messages';
    const usernameReply = await request<Message>(usernameThread, 'POST', { text: 'Reply to username' });
    await poll(() => request<{ messages: Message[] }>(usernameThread), result =>
      result.messages.some(message => message.id === usernameReply.id && message.status === 'accepted'));
    await inbound('wamid.user-id-and-phone', 'Linked to saved number', '12025550112');
    const linked = (await request<ProjectData>(secondPath)).contacts.filter(contact => contact.whatsappUserId === whatsappUserId);
    assert.deepEqual(linked.map(contact => [contact.id, contact.phone]), [[outsideWindow.id, '12025550112']]);
    const linkedPath = secondPath + '/contacts/' + outsideWindow.id + '/messages';
    const linkedThread = await request<{ messages: Message[] }>(linkedPath);
    assert.deepEqual(linkedThread.messages.map(message => message.text).sort(), ['Hello from a username', 'Linked to saved number', 'Reply to username']);
    const phoneReply = await request<Message>(linkedPath, 'POST', { text: 'Reply using saved number' });
    const verifiedThread = await poll(() => request<{ messages: Message[] }>(linkedPath), result =>
      result.messages.some(message => message.id === phoneReply.id && message.status === 'accepted'));

    await request('/logout', 'POST');
    assert.equal((await raw(firstPath)).status, 401);
    await request('/login', 'POST', ownerCredentials);
    assert.equal((await raw(firstPath)).status, 200);

    const restored = await fixture('live', await env.snapshot());
    try {
      assert.equal((await restored.raw(secondPath)).status, 401);
      await restored.request('/login', 'POST', ownerCredentials);
      const restoredSettings = await restored.request<Settings>(secondPath + '/settings');
      assert.equal(restoredSettings.verifyToken, settings.verifyToken);
      assert.equal(restoredSettings.hasSecret, true);
      assert.equal(restoredSettings.hasToken, true);
      assert.equal(restoredSettings.hasApiKey, true);
      const restoredStatus = await restored.request<{ status: string }>(messagesPath + '/' + rejected.id, 'GET', undefined, integrationHeaders);
      assert.equal(restoredStatus.status, 'failed');
      const restoredThread = await restored.request<{ messages: Message[] }>(linkedPath);
      assert.deepEqual(restoredThread.messages.map(message => message.id), verifiedThread.messages.map(message => message.id));
    } finally { await restored.close(); }
  } finally { await env.close(); }
});
