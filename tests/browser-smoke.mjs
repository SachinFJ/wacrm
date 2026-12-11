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
const processEnv = { ...process.env, PORT: String(port), CRM_HOST: '127.0.0.1', CRM_DEMO: '1', CRM_DATA_DIR: directory };
const server = spawn(process.execPath, ['-e', "require('./server.js')"], { env: processEnv, stdio: ['ignore', 'pipe', 'pipe'] });
let browser;
try {
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Could not start the compiled app. Run npm run build first.')), 15000);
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
  await page.getByRole('heading', { name: 'Create your first project' }).waitFor();
  await page.getByRole('main').getByRole('button', { name: 'Add project', exact: true }).click();
  await page.getByLabel('Project name').fill('Field Service');
  await page.getByRole('button', { name: 'Create project', exact: true }).click();
  await page.getByRole('heading', { name: 'Field Service', exact: true }).waitFor();
  await page.getByRole('heading', { name: 'Overview', exact: true }).waitFor();
  const background = selector => page.locator(selector).first().evaluate(element => getComputedStyle(element).backgroundColor);
  assert.equal(await background('.hero'), 'rgb(0, 71, 247)');
  assert.equal(await background('.art-token-send'), 'rgb(250, 72, 2)');
  assert.equal(await background('.metric'), 'rgb(255, 255, 255)');
  assert.deepEqual(await page.locator('.metric-value').allTextContents(), ['0', '0', '—', '0']);
  await page.getByLabel('Activity date range').selectOption('30');
  await page.getByRole('img', { name: /sent and/ }).waitFor();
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
  await page.getByRole('button', { name: 'Contact details' }).click();
  await page.getByLabel('Private contact notes').fill('Prefers morning appointments.');
  await page.getByRole('button', { name: 'Save notes' }).click();
  await page.getByText('Contact updated.', { exact: true }).waitFor();
  await page.getByRole('button', { name: 'Close', exact: true }).click();
  await page.getByRole('button', { name: 'Saved replies' }).click();
  await page.getByLabel('Reply name').fill('Hours');
  await page.getByLabel('Reply text').fill('We open at nine.');
  await page.getByRole('button', { name: 'Save reply' }).click();
  await page.getByRole('button', { name: 'Use reply' }).click();
  assert.equal(await page.getByLabel('Message', { exact: true }).inputValue(), 'We open at nine.');
  await page.getByRole('button', { name: 'Archive conversation', exact: true }).click();
  await page.getByRole('button', { name: 'Archived', exact: true }).click();
  await page.getByRole('button', { name: 'Restore conversation', exact: true }).click();
  await page.getByRole('button', { name: 'All chats', exact: true }).click();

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
  async function createTemplate(name, category, body) {
    await page.getByRole('button', { name: 'New demo template' }).click();
    const dialog = page.getByRole('dialog', { name: 'Create demo template' });
    await dialog.getByLabel('Template name').fill(name);
    await dialog.getByLabel('Category', { exact: true }).selectOption(category);
    await dialog.getByLabel('Message body').fill(body);
    await dialog.getByRole('button', { name: 'Create template', exact: true }).click();
    await dialog.waitFor({ state: 'hidden' });
  }
  await createTemplate('login_code', 'AUTHENTICATION', '{{1}} is your verification code. Support: {{2}}.');
  await createTemplate('service_offer', 'MARKETING', 'Hi {{1}}, we have a new service offer.');
  await createTemplate('service_update', 'UTILITY', 'Hi {{1}}, your service {{2}} is confirmed.');
  await page.getByLabel('Filter by category').selectOption('AUTHENTICATION');
  await page.getByRole('button', { name: 'Preview', exact: true }).click();
  await page.getByRole('dialog').getByText(/your verification code/).waitFor();
  await page.getByRole('button', { name: 'Close', exact: true }).click();

  await go('Overview');
  await page.getByRole('button', { name: /Create a campaign/ }).click();
  await page.getByRole('dialog').getByRole('heading', { name: 'Create campaign' }).waitFor();
  await page.getByLabel('Campaign name').fill('Service reminder');
  await page.getByLabel('Template', { exact: true }).selectOption({ label: 'service_offer · en' });
  await page.getByLabel('Parameter {{1}}').fill('{{name}}');
  await page.getByLabel('Audience tag').selectOption({ label: 'Service' });
  await page.getByRole('button', { name: 'Preview audience', exact: true }).click();
  const review = page.getByRole('dialog', { name: 'Review campaign' });
  await review.getByText('1 eligible', { exact: true }).waitFor();
  await review.getByText('Hi Ayesha Rao, we have a new service offer.', { exact: true }).waitFor();
  await page.getByRole('button', { name: 'Queue campaign', exact: true }).click();
  await page.getByRole('button', { name: 'View Service reminder campaign' }).click();
  await page.getByRole('dialog').getByText('Ayesha Rao', { exact: true }).waitFor();
  await page.getByRole('dialog').getByLabel('Recipient status').selectOption('failed');
  await page.getByRole('dialog').getByText('No matching recipients.', { exact: true }).waitFor();
  const campaignDownload = page.waitForEvent('download');
  await page.getByRole('link', { name: 'Export report' }).click();
  assert.equal((await campaignDownload).suggestedFilename(), 'relaydesk-campaign.csv');
  await page.getByRole('button', { name: 'Close', exact: true }).click();
  await page.getByRole('button', { name: 'New campaign', exact: true }).click();
  await page.getByLabel('Campaign name').fill('Cancel this campaign');
  await page.getByLabel('Template', { exact: true }).selectOption({ label: 'service_offer · en' });
  await page.getByLabel('Parameter {{1}}').fill('{{name}}');
  const localSchedule = await page.evaluate(() => {
    const due = new Date(Date.now() + 60 * 60_000);
    return new Date(due.getTime() - due.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
  });
  await page.getByLabel('Schedule for').fill(localSchedule);
  await page.getByRole('button', { name: 'Preview audience', exact: true }).click();
  await page.getByRole('button', { name: 'Schedule campaign', exact: true }).click();
  await page.getByRole('button', { name: 'View Cancel this campaign campaign' }).click();
  await page.getByRole('button', { name: 'Cancel queued messages', exact: true }).click();
  await page.getByRole('button', { name: 'Confirm cancellation', exact: true }).click();
  await page.getByRole('dialog').getByRole('row', { name: /Ayesha Rao.*cancelled/i }).waitFor();
  await page.getByRole('button', { name: 'Close', exact: true }).click();

  await go('OTP & verification');
  await page.getByLabel('WhatsApp number').fill('919000090341');
  await page.getByLabel('Authentication template').selectOption({ label: 'login_code · en' });
  await page.getByLabel('Parameter {{2}}').fill('support@example.com');
  await page.getByRole('button', { name: 'Save as OTP default' }).click();
  await page.getByText('Default OTP profile saved.', { exact: true }).waitFor();
  await page.getByRole('button', { name: 'Send OTP', exact: true }).click();
  const demoCode = page.locator('.feedback strong');
  await demoCode.waitFor();
  const code = await demoCode.textContent();
  assert.match(code, /^\d{6}$/);
  await page.getByLabel('OTP delivery status').getByText('Delivered', { exact: true }).waitFor();
  await page.getByLabel('Six-digit code').fill(code);
  await page.getByRole('button', { name: 'Verify code', exact: true }).click();
  await page.locator('.otp-history tbody').getByText('Verified', { exact: true }).waitFor();
  await page.getByRole('textbox', { name: 'Search phone or request ID' }).fill('919000090341');
  await page.locator('.otp-history tbody').getByText('+919000090341', { exact: true }).waitFor();

  await go('Consent');
  await page.getByLabel('Opt-in keywords').fill('start, subscribe');
  await page.getByRole('button', { name: 'Save keywords', exact: true }).click();
  await page.getByText('Consent keywords saved.', { exact: true }).waitFor();
  await page.getByRole('row', { name: /Ayesha Rao.*Opted in.*Owner/i }).waitFor();

  await go('WhatsApp profile');
  await page.getByLabel('Business description').fill('Support for Field Service customers.');
  await page.getByLabel('Profile photo').setInputFiles({
    name: 'profile.png', mimeType: 'image/png',
    buffer: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64'),
  });
  await page.getByRole('img', { name: 'WhatsApp business profile' }).waitFor();
  await page.getByRole('button', { name: 'Save WhatsApp profile' }).click();
  await page.getByText('WhatsApp profile saved.', { exact: true }).waitFor();
  await page.getByRole('button', { name: 'Change display name' }).click();
  await page.getByRole('dialog').getByLabel('New display name').fill('Field Service Support');
  await page.getByRole('button', { name: 'Save demo name' }).click();
  await page.getByRole('heading', { name: 'Field Service Support', exact: true }).waitFor();
  await page.reload();
  await page.getByRole('heading', { name: 'Field Service Support', exact: true }).waitFor();
  assert.equal(await page.getByLabel('Business description').inputValue(), 'Support for Field Service customers.');
  assert.ok(await page.getByRole('img', { name: 'WhatsApp business profile' }).evaluate(image => image.complete && image.naturalWidth > 0));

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
  await page.getByLabel('Utility template').selectOption({ label: 'service_update · en' });
  const utility = await curl('Send utility message request');
  const delivery = await curl('Check delivery request', { REPLACE_WITH_MESSAGE_ID: utility.id });
  assert.equal(delivery.id, utility.id);

  await page.getByLabel('Example language').selectOption('node');
  const nodeHelper = await snippet('Node.js request helper');
  const nodeExample = await snippet('Send utility message request');
  const retried = await run(process.execPath, ['--input-type=module', '--eval',
    nodeHelper + '\n' + nodeExample + '\nconsole.log(JSON.stringify(message));'], { env: backendEnv, timeout: 5000 });
  assert.equal(JSON.parse(retried.stdout).id, utility.id);

  await page.getByRole('button', { name: 'Add project', exact: true }).click();
  await page.getByLabel('Project name').fill('Returns');
  await page.getByRole('button', { name: 'Create project', exact: true }).click();
  await page.getByRole('heading', { name: 'Returns', exact: true }).waitFor();
  await go('Contacts');
  await page.getByRole('heading', { name: 'No contacts found' }).waitFor();
  assert.equal(await page.getByText('Ayesha Rao', { exact: true }).count(), 0);
  await page.getByRole('button', { name: 'Import CSV', exact: true }).click();
  await page.getByLabel('CSV file').setInputFiles({ name: 'returns.csv', mimeType: 'text/csv',
    buffer: Buffer.from('name,phone,opted_in,tags\nMira Shah,12025550114,yes,Returns\nMira Duplicate,12025550114,yes,Returns\n') });
  await page.getByRole('button', { name: 'Import contacts', exact: true }).click();
  await page.getByText('Mira Shah', { exact: true }).waitFor();
  assert.equal(await page.getByText('Mira Duplicate', { exact: true }).count(), 0);

  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole('button', { name: 'Open navigation', exact: true }).click();
  await go('Inbox');
  await page.getByRole('button', { name: /Mira Shah/ }).click();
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
  await page.getByRole('button', { name: 'Open navigation', exact: true }).click();
  await go('WhatsApp profile');
  await page.getByRole('heading', { name: 'Returns', exact: true }).waitFor();
  assert.equal(await page.getByLabel('Business description').inputValue(), '');
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 390);

  assert.deepEqual(failures, []);
  console.log('Browser smoke passed at desktop and mobile widths.');
} finally {
  await browser?.close();
  if (server.exitCode === null) await new Promise(resolve => { server.once('exit', resolve); server.kill('SIGTERM'); });
  await rm(directory, { recursive: true, force: true });
}
