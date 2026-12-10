import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { chromium } from 'playwright-core';

const run = promisify(execFile);
const chromiumPath = process.env.CHROMIUM_PATH || (existsSync('/usr/bin/chromium') ? '/usr/bin/chromium' : undefined);
const defaultShell = process.platform === 'win32'
  ? join(process.env.ProgramFiles || 'C:\\Program Files', 'Git', 'bin', 'sh.exe')
  : 'sh';
const testShell = process.env.CRM_TEST_SHELL || defaultShell;
const directory = await mkdtemp(join(tmpdir(), 'relaydesk-browser-'));
const socket = createServer();
await new Promise(resolve => socket.listen(0, '127.0.0.1', resolve));
const { port } = socket.address();
await new Promise(resolve => socket.close(resolve));
const processEnv = { ...process.env, PORT: String(port), CRM_DEMO: '1', CRM_DATA_DIR: directory };
const server = spawn(process.execPath, ['dist/server.mjs'], { env: processEnv, stdio: ['ignore', 'pipe', 'pipe'] });
let browser;
try {
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Could not start the compiled app. Run npm run build first.')), 5000);
    server.stdout.on('data', chunk => { if (String(chunk).includes('RelayDesk listening')) { clearTimeout(timer); resolve(); } });
    server.once('exit', code => { clearTimeout(timer); reject(new Error('RelayDesk exited with code ' + code)); });
  });
  browser = await chromium.launch({ executablePath: chromiumPath });
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, acceptDownloads: true });
  page.setDefaultTimeout(6000);
  const failures = [];
  page.on('pageerror', error => failures.push(error.message));
  const origin = 'http://127.0.0.1:' + port;
  await page.goto(origin);
  const go = async label => page.getByRole('navigation').getByRole('link', { name: label, exact: true }).click();
  await page.getByRole('heading', { name: 'Overview', exact: true }).waitFor();
  const background = selector => page.locator(selector).first().evaluate(element => getComputedStyle(element).backgroundColor);
  assert.equal(await background('.hero'), 'rgb(0, 71, 247)');
  assert.equal(await background('.art-token-send'), 'rgb(250, 72, 2)');
  assert.equal(await background('.metric'), 'rgb(255, 255, 255)');
  await page.getByLabel('Activity date range').selectOption('30');
  await page.getByRole('img', { name: /sent and/ }).waitFor();
  await page.getByRole('button', { name: 'Add project', exact: true }).click();
  await page.getByLabel('Project name').fill('Field Service');
  await page.getByRole('button', { name: 'Create project', exact: true }).click();
  await page.getByRole('heading', { name: 'Field Service', exact: true }).waitFor();
  await page.reload();
  await page.getByRole('heading', { name: 'Field Service', exact: true }).waitFor();

  await go('Contacts');
  await page.getByRole('button', { name: 'Add contact', exact: true }).click();
  await page.getByLabel('Full name').fill('Ayesha Rao');
  await page.getByLabel('WhatsApp number').fill('+91 90000 90341');
  await page.getByLabel('Tags').fill('Service');
  await page.getByLabel('Contact has opted in').check();
  await page.getByRole('button', { name: 'Save contact' }).click();
  await page.getByText('Ayesha Rao', { exact: true }).waitFor();
  await page.getByRole('button', { name: 'Open chat with Ayesha Rao' }).click();
  await page.getByLabel('Message', { exact: true }).fill('Thanks for contacting us.');
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  await page.locator('.message-text').getByText('Thanks for contacting us.', { exact: true }).waitFor();

  await go('Overview');
  await page.getByRole('button', { name: /Build a bot/ }).click();
  await page.getByRole('heading', { name: 'New bot', exact: true }).waitFor();
  await page.getByLabel('Bot name').fill('Booking assistant');
  await page.getByLabel('Trigger keyword').fill('booking');
  await page.getByRole('button', { name: 'Add step', exact: true }).click();
  await page.getByLabel('Message text').fill('Hi {{name}}, tell us your preferred day.');
  await page.getByRole('button', { name: 'Publish bot' }).click();
  await page.getByText('Bot published and active.').waitFor();
  await go('Inbox');
  await page.getByRole('button', { name: 'Simulate incoming message' }).click();
  await page.getByLabel('Customer message').fill('I need help with a booking');
  await page.getByRole('button', { name: 'Simulate message', exact: true }).click();
  await page.locator('.message-text').getByText('Hi Ayesha Rao, tell us your preferred day.', { exact: true }).waitFor();

  await go('Templates');
  await page.getByRole('button', { name: 'Sync from Meta', exact: true }).click();
  const syncDialog = page.getByRole('dialog', { name: 'Sync templates from Meta' });
  await syncDialog.getByText(/This project is in demo mode/).waitFor();
  assert.match(await syncDialog.getByRole('link', { name: 'Open WhatsApp Manager' }).getAttribute('href'), /message-templates/);
  await syncDialog.getByRole('button', { name: 'Close', exact: true }).click();
  await page.getByLabel('Filter by category').selectOption('AUTHENTICATION');
  await page.getByRole('button', { name: 'Preview', exact: true }).click();
  await page.getByRole('dialog').getByText(/your verification code/).waitFor();
  await page.getByRole('button', { name: 'Close', exact: true }).click();

  await go('Overview');
  await page.getByRole('button', { name: /Create a campaign/ }).click();
  await page.getByRole('dialog').getByRole('heading', { name: 'Create campaign' }).waitFor();
  await page.getByLabel('Campaign name').fill('Service reminder');
  await page.getByLabel('Template', { exact: true }).selectOption({ label: 'weekend_collection · en' });
  await page.getByLabel('Parameter {{1}}').fill('{{name}}');
  await page.getByLabel('Audience tag').selectOption({ label: 'Service' });
  await page.getByRole('button', { name: 'Queue campaign', exact: true }).click();
  await page.getByRole('button', { name: 'View Service reminder campaign' }).click();
  await page.getByRole('dialog').getByText('Ayesha Rao', { exact: true }).waitFor();
  await page.getByRole('button', { name: 'Close', exact: true }).click();

  await go('OTP & verification');
  await page.getByLabel('WhatsApp number').fill('919000090341');
  await page.getByLabel('Authentication template').selectOption({ label: 'login_code · en' });
  await page.getByRole('button', { name: 'Send OTP', exact: true }).click();
  const demoCode = page.locator('.feedback strong');
  await demoCode.waitFor();
  const code = await demoCode.textContent();
  assert.match(code, /^\d{6}$/);
  await page.getByLabel('Six-digit code').fill(code);
  await page.getByRole('button', { name: 'Verify code', exact: true }).click();
  await page.getByText('Verified', { exact: true }).waitFor();

  await go('Activity log');
  await page.getByText('OTP verified', { exact: true }).waitFor();
  await page.getByRole('textbox', { name: 'Search activity' }).fill('OTP verified');
  await page.locator('tbody tr').getByText('OTP verified', { exact: true }).waitFor();
  await page.waitForFunction(() => document.querySelectorAll('tbody tr').length === 1);
  const downloaded = page.waitForEvent('download');
  await page.getByRole('link', { name: 'Export all logs' }).click();
  assert.equal((await downloaded).suggestedFilename(), 'relaydesk-activity.csv');
  await go('Settings');
  await page.getByRole('button', { name: 'Developer docs', exact: true }).click();
  await page.getByRole('heading', { name: 'Developer docs', exact: true }).waitFor();
  const baseUrl = await page.getByRole('textbox', { name: 'API base URL', exact: true }).inputValue();
  const projectId = new URL(baseUrl).pathname.split('/').at(-1);
  assert.equal(baseUrl, origin + '/api/integrations/' + projectId);
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.getByRole('button', { name: 'Copy API base URL' }).click();
  await page.getByText('Copied to clipboard.', { exact: true }).waitFor();
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), baseUrl);

  const keyResponse = await page.request.post(origin + '/api/projects/' + projectId + '/settings/api-key');
  assert.ok(keyResponse.ok());
  const { key } = await keyResponse.json();
  const backendEnv = { ...process.env, RELAYDESK_BASE_URL: baseUrl, RELAYDESK_API_KEY: key };
  const snippet = label => page.locator('pre[aria-label="' + label + '"]').textContent();
  const curl = async (label, substitutions = {}) => {
    let command = await snippet(label);
    for (const [placeholder, value] of Object.entries(substitutions)) command = command.replace(placeholder, value);
    const { stdout } = await run(testShell, ['-c', command], { env: backendEnv, timeout: 5000 });
    return JSON.parse(stdout);
  };
  const sentOtp = await curl('Send OTP request');
  assert.match(sentOtp.demoCode, /^\d{6}$/);
  const verified = await curl('Verify OTP request', { REPLACE_WITH_REQUEST_ID: sentOtp.requestId, '012345': sentOtp.demoCode });
  assert.deepEqual(verified, { verified: true });
  await page.getByLabel('Utility template').selectOption({ label: 'shipping_update · en' });
  const utility = await curl('Send utility message request');
  const delivery = await curl('Check delivery request', { REPLACE_WITH_MESSAGE_ID: utility.id });
  assert.equal(delivery.id, utility.id);

  await page.getByLabel('Example language').selectOption('node');
  const nodeHelper = await snippet('Node.js request helper');
  const nodeExample = await snippet('Send utility message request');
  const retried = await run(process.execPath, ['--input-type=module', '--eval',
    nodeHelper + '\n' + nodeExample + '\nconsole.log(JSON.stringify(message));'], { env: backendEnv, timeout: 5000 });
  assert.equal(JSON.parse(retried.stdout).id, utility.id);

  await page.getByRole('button', { name: 'Switch project', exact: true }).click();
  await page.getByRole('button', { name: /Store Operations/ }).click();
  await go('Contacts');
  await page.getByText('Ananya Sharma', { exact: true }).waitFor();
  assert.equal(await page.getByText('Ayesha Rao', { exact: true }).count(), 0);

  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole('button', { name: 'Open navigation', exact: true }).click();
  await go('Inbox');
  await page.getByRole('button', { name: /Ananya Sharma/ }).click();
  await page.getByRole('button', { name: 'Back to conversations' }).waitFor();
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 390);
  await page.getByRole('button', { name: 'Back to conversations' }).click();
  await page.getByPlaceholder('Search conversations').waitFor();
  await page.getByRole('button', { name: 'Open navigation', exact: true }).click();
  await go('Developer docs');
  await page.getByRole('heading', { name: 'Quick start' }).waitFor();
  await page.getByRole('button', { name: 'Check delivery', exact: true }).click();
  await page.getByRole('heading', { name: 'Check delivery' }).waitFor();
  assert.equal(await page.evaluate(() => document.activeElement?.id), 'docs-delivery');
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 390);

  assert.deepEqual(failures, []);
  console.log('Browser smoke passed at desktop and mobile widths.');
} finally {
  await browser?.close();
  if (server.exitCode === null) await new Promise(resolve => { server.once('exit', resolve); server.kill('SIGTERM'); });
  await rm(directory, { recursive: true, force: true });
}
