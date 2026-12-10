import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';

const directory = await mkdtemp(join(tmpdir(), 'relaydesk-owner-browser-'));
const socket = createServer();
await new Promise(resolve => socket.listen(0, '127.0.0.1', resolve));
const { port } = socket.address();
await new Promise(resolve => socket.close(resolve));
const email = 'owner@example.test';
const password = 'browser-fixture-owner-password';
const server = spawn(process.execPath, ['--import', './tests/owner-mail-fixture.mjs', '-e', "require('./server.js')"], {
  env: { ...process.env, PORT: String(port), CRM_HOST: '127.0.0.1', CRM_DATA_DIR: directory, CRM_DEMO: '0',
    CRM_QUEUE_MODE: 'continuous', CRM_MASTER_KEY: undefined, CRM_TRUST_PROXY: '0',
    CRM_OWNER_EMAIL: email, CRM_OWNER_PASSWORD: password,
    ZEPTO_API_TOKEN: 'relaydesk-fixture-token', SENDER_EMAIL: 'signin@example.test',
    ZEPTO_BASE_URL: 'https://cpaas.zoho.in', RELAYDESK_TEST_MAIL_FAILURE: undefined },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let browser;
try {
  await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('Could not start the owner sign-in browser test.')), 15000);
    server.stdout.on('data', data => { if (String(data).includes('RelayDesk listening')) { clearTimeout(timeout); resolve(); } });
    server.once('exit', status => { clearTimeout(timeout); reject(new Error('Owner sign-in app exited with status ' + status)); });
  });
  const executablePath = process.env.CHROMIUM_PATH || (existsSync('/usr/bin/chromium') ? '/usr/bin/chromium' : undefined);
  browser = await chromium.launch({ executablePath });
  const route = 'http://127.0.0.1:' + port;
  for (const viewport of [{ width: 1280, height: 800 }, { width: 390, height: 844 }]) {
    const page = await browser.newPage({ viewport });
    page.setDefaultTimeout(7000);
    const pageErrors = [];
    page.on('pageerror', error => pageErrors.push(error.message));
    await page.goto(route + '/#campaigns');
    await page.getByRole('heading', { name: 'Sign in to RelayDesk' }).waitFor();
    assert.equal(await page.getByRole('button', { name: /create account|sign up/i }).count(), 0);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), viewport.width);
    await page.getByLabel('Email address').fill(email);
    await page.getByLabel('Password', { exact: true }).fill(password);
    await page.getByRole('button', { name: 'Show password' }).click();
    assert.equal(await page.getByLabel('Password', { exact: true }).getAttribute('type'), 'text');
    await page.getByRole('button', { name: 'Hide password' }).click();
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    await page.getByRole('heading', { name: 'Check your email' }).waitFor();
    assert.equal((await page.request.get(route + '/api/projects')).status(), 401);
    await page.reload();
    await page.getByRole('heading', { name: 'Check your email' }).waitFor();
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), viewport.width);
    const messages = (await readFile(join(directory, 'fixture-mail.ndjson'), 'utf8')).trim().split('\n');
    const { code } = JSON.parse(messages.at(-1));
    await page.getByLabel('Email verification code').fill(code);
    await page.getByRole('button', { name: 'Verify email code' }).click();
    await page.getByRole('heading', { name: 'Create your first project' }).waitFor();
    assert.equal((await page.request.get(route + '/api/projects')).status(), 200);
    await page.getByRole('button', { name: 'Owner menu' }).click();
    await page.getByRole('button', { name: 'Sign out', exact: true }).click();
    await page.getByRole('heading', { name: 'Sign in to RelayDesk' }).waitFor();
    assert.deepEqual(pageErrors, []);
    await page.close();
  }
  console.log('Owner email, password and email-code browser checks passed at desktop and mobile widths.');
} finally {
  await browser?.close();
  if (server.exitCode === null) await new Promise(resolve => { server.once('exit', resolve); server.kill('SIGTERM'); });
  await rm(directory, { recursive: true, force: true });
}
