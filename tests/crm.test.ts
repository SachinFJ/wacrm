import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';
import type { Message, Project, ProjectData, Settings } from '../src/model';

async function poll<T>(run: () => Promise<T>, done: (result: T) => boolean) {
  for (let index = 0; index < 65; index++) {
    const result = await run();
    if (done(result)) return result;
    await delay(100);
  }
  throw new Error('Expected state was not reached.');
}

async function fixture(mode: 'demo' | 'live') {
  const directory = await mkdtemp(join(tmpdir(), 'relaydesk-test-'));
  const socket = createServer();
  await new Promise<void>(resolve => socket.listen(0, '127.0.0.1', resolve));
  const address = socket.address();
  assert.ok(address && typeof address !== 'string');
  const port = address.port;
  await new Promise<void>(resolve => socket.close(() => resolve()));
  const origin = 'http://127.0.0.1:' + port;
  let child: ChildProcess;
  let cookie = '';
  async function start() {
    const preloads = mode === 'live' ? ['--import', './tests/meta-fixture.mjs'] : [];
    child = spawn(process.execPath, ['--import', 'tsx', ...preloads, 'server/index.ts'], {
      env: { ...process.env, PORT: String(port), CRM_DEMO: mode === 'demo' ? '1' : '0',
        CRM_DATA_DIR: directory, CRM_TRUST_PROXY: '0', CRM_SETUP_TOKEN: 'test-bootstrap-key' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stderr = '';
    child.stderr?.on('data', chunk => { stderr += chunk; });
    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('RelayDesk failed to start: ' + stderr)), 6000);
      child.stdout?.on('data', chunk => {
        if (String(chunk).includes('RelayDesk listening')) { clearTimeout(timeout); resolve(); }
      });
      child.once('exit', () => { clearTimeout(timeout); reject(new Error(stderr)); });
    });
  }
  async function stop() {
    if (child.exitCode !== null || child.signalCode !== null) return;
    await new Promise<void>(resolve => { child.once('exit', () => resolve()); child.kill('SIGTERM'); });
  }
  async function raw(path: string, method = 'GET', body?: unknown, headers: Record<string, string> = {}) {
    const response = await fetch(origin + '/api' + path, {
      method,
      headers: { ...(cookie ? { Cookie: cookie } : {}), ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...headers },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const next = response.headers.get('set-cookie');
    if (next) cookie = next.split(';', 1)[0];
    return response;
  }
  async function request<T>(path: string, method = 'GET', body?: unknown, headers?: Record<string, string>): Promise<T> {
    const response = await raw(path, method, body, headers);
    const result = await response.json();
    assert.ok(response.ok, `HTTP ${response.status}: ${JSON.stringify(result)}`);
    return result as T;
  }
  await start();
  return { raw, request, restart: async () => { await stop(); await start(); },
    close: async () => { await stop(); await rm(directory, { recursive: true, force: true }); } };
}

test('personal projects isolate contacts, bots, OTP, campaign delivery and events across restarts', async () => {
  const env = await fixture('demo');
  try {
    const { request, raw } = env;
    const first = await request<Project>('/projects', 'POST', { name: 'First store' });
    const second = await request<Project>('/projects', 'POST', { name: 'Second store' });
    const firstPath = '/projects/' + first.id;
    const secondPath = '/projects/' + second.id;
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

    const firstData = await request<ProjectData>(firstPath);
    const auth = firstData.templates.find(template => template.category === 'AUTHENTICATION')!;
    const marketing = firstData.templates.find(template => template.category === 'MARKETING')!;
    const utility = firstData.templates.find(template => template.category === 'UTILITY')!;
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
    const one = await request<{ id: string }>(utilityPath, 'POST', update, headers);
    const two = await request<{ id: string }>(utilityPath, 'POST', update, headers);
    assert.equal(one.id, two.id);
    assert.ok((await request(firstPath + '/settings') as Settings).hasApiKey);

    const scheduledAt = new Date(Date.now() + 2400).toISOString();
    const campaign = await request<{ id: string }>(firstPath + '/campaigns', 'POST', {
      name: 'Retail launch', templateId: marketing.id, params: ['{{name}}'], tag: 'Retail', scheduledAt,
    });
    await env.restart();
    const readCampaign = () => request<Message[]>(firstPath + '/campaigns/' + campaign.id + '/messages');
    const delivery = await poll(readCampaign, items => items[0]?.status === 'delivered');
    assert.equal(delivery.length, 1);
    assert.match(delivery[0].text, /Casey/);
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
  } finally { await env.close(); }
});

test('private mode gates access and verifies signed webhook routing and the Cloud API contract', async () => {
  const env = await fixture('live');
  try {
    const { request, raw } = env;
    assert.equal((await raw('/projects')).status, 401);
    assert.equal((await raw('/setup', 'POST', { password: 'a-long-owner-password' })).status, 403);
    await request('/setup', 'POST', { password: 'a-long-owner-password' }, { 'x-setup-token': 'test-bootstrap-key' });
    assert.equal((await raw('/setup', 'POST', { password: 'a-long-owner-password' })).status, 409);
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
    const plain = await request<Message>(thread, 'POST', { text: 'Reply' });
    const utility = await request<Message>(thread, 'POST', { templateId: '555001', params: ['R-47'] });
    const otp = await request<{ requestId: string; messageId: string; demoCode?: string }>(secondPath + '/otp', 'POST',
      { phone: '919000012345', templateId: '555002' });
    assert.equal(otp.demoCode, undefined);
    const read = () => request<{ messages: Message[] }>(thread);
    const expected = [plain.id, utility.id, otp.messageId];
    await poll(read, data => expected.every(id => data.messages.some(message => message.id === id && message.status === 'accepted')));
    const event = { entry: [{ changes: [{ field: 'messages', value: {
      metadata: { phone_number_id: '123451234512' }, statuses: ['read', 'sent', 'delivered'].map(status => ({
        id: 'wamid.mock.' + plain.id, status, biz_opaque_callback_data: plain.id, timestamp: String(Date.now()),
      })),
    } }] }] };
    const statusSignature = 'sha256=' + createHmac('sha256', appSecret).update(JSON.stringify(event)).digest('hex');
    assert.equal((await raw(hook, 'POST', event, { 'X-Hub-Signature-256': statusSignature })).status, 200);
    assert.equal((await read()).messages.find(message => message.id === plain.id)?.status, 'read');
    await request('/logout', 'POST');
    assert.equal((await raw(firstPath)).status, 401);
    await request('/login', 'POST', { password: 'a-long-owner-password' });
    assert.equal((await raw(firstPath)).status, 200);
  } finally { await env.close(); }
});
