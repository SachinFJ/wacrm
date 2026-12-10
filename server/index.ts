import express, { type NextFunction, type Request, type Response } from 'express';
import helmet from 'helmet';
import { rateLimit } from 'express-rate-limit';
import { createHmac, randomInt, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { resolve } from 'node:path';
import { z } from 'zod';
import type { AnalystDay, AudienceReason, Campaign, CampaignAudience, ConsentEvent, ConsentKeywords, Contact, Flow, Log, Message, OtpHistory, OtpProfile, QuickReply, Settings, Template, TemplateMedia, TemplateValues } from '../src/model';
import {
  addContact, all, consentKeywords, contactByPhone, createProject, credentials, db, demo, encrypt, get, key, log, many, now,
  phoneNumber, projectById, projects, put, recordConsent, saveCredentials, saveProject, sha256, token, transaction, uid,
} from './store';
import {
  campaignSummaries, contactText, deliveryEvent, dispatchNow, enqueueMessage, graph, graphUrl, ProviderError, queueHealth, queueMode,
  receiveMessage, runQueue, startWorker, templatePayload, templatePreview, withinWindow,
} from './messaging';
import { templateParameters } from '../src/model';
import { callbackAddress, enqueueCallback } from './callbacks';
import { uploadWhatsAppMedia, validateMedia, type TemplateAsset } from './media';

class HttpError extends Error {
  constructor(public status: number, message: string) { super(message); }
}
const fail = (status: number, message: string): never => { throw new HttpError(status, message); };
const derivePassword = promisify(scrypt);
const secureEqual = (left: string, right: string) => {
  const first = Buffer.from(left);
  const second = Buffer.from(right);
  return first.length === second.length && timingSafeEqual(first, second);
};

const app = express();
if (process.env.CRM_TRUST_PROXY === '1') app.set('trust proxy', 1);
app.disable('x-powered-by');
app.use(helmet({
  crossOriginEmbedderPolicy: false,
  contentSecurityPolicy: { directives: { 'img-src': ["'self'", 'data:', 'blob:'], 'font-src': ["'self'", 'data:'], 'upgrade-insecure-requests': null } },
}));
app.use('/api', (_request, response, next) => { response.set('Cache-Control','no-store'); next(); });
app.use('/api', express.json({ limit: '10mb', verify: (request, _response, body) => {
  if (request.url?.startsWith('/webhooks/')) (request as Request & { rawBody: Buffer }).rawBody = body;
} }));

const settingsValue = (name: string) => (db.prepare('SELECT value FROM app_settings WHERE key=?').get(name) as { value: string } | undefined)?.value;
const authCookie = 'relaydesk_session';
const sessionLifetime = 7 * 86400_000;
function sessionId(request: Request) {
  return /^([a-f\d]{64})$/.exec(request.headers.cookie?.split(/;\s*/).find(cookie => cookie.startsWith(authCookie + '='))?.slice(authCookie.length + 1) || '')?.[1];
}
function authenticated(request: Request) {
  if (demo) return true;
  const session = sessionId(request);
  return Boolean(session && db.prepare('SELECT 1 FROM sessions WHERE token=? AND expires>?').get(sha256(session), Date.now()));
}
function setSession(request: Request, response: Response) {
  const value = token(32);
  db.prepare('DELETE FROM sessions WHERE expires<=?').run(Date.now());
  db.prepare('INSERT INTO sessions(token,expires) VALUES(?,?)').run(sha256(value), Date.now() + sessionLifetime);
  response.cookie(authCookie, value, { httpOnly: true, sameSite: 'strict', path: '/', secure: request.secure, maxAge: sessionLifetime });
}
const loginRate = rateLimit({ windowMs: 15 * 60_000, limit: 12, standardHeaders: 'draft-8', legacyHeaders: false,
  message: { error: 'Too many login attempts. Try again in 15 minutes.' } });
const passwordInput = z.object({ password: z.string().min(12, 'Use at least 12 characters.').max(128) });
app.get('/api/session', (request, response) => response.json({ authenticated: authenticated(request), needsSetup: !demo && !settingsValue('owner_password'), demo }));
app.post('/api/setup', loginRate, async (request, response) => {
  if (demo || settingsValue('owner_password')) return fail(409, 'The owner account is already configured.');
  if (process.env.CRM_SETUP_TOKEN && !secureEqual(request.get('x-setup-token') || '', process.env.CRM_SETUP_TOKEN)) {
    return fail(403, 'Enter the setup key configured on the server.');
  }
  if (request.get('sec-fetch-site') === 'cross-site') return fail(403, 'This request must come from RelayDesk.');
  const { password } = passwordInput.parse(request.body);
  const salt = token(16);
  const hash = await derivePassword(password, salt, 64) as Buffer;
  if (!db.prepare("INSERT OR IGNORE INTO app_settings(key,value) VALUES('owner_password',?)").run(salt + ':' + hash.toString('hex')).changes) {
    return fail(409, 'The owner account is already configured.');
  }
  setSession(request, response);
  response.json({ ok: true });
});
app.post('/api/login', loginRate, async (request, response) => {
  const saved = settingsValue('owner_password');
  if (demo || !saved) return fail(409, 'Owner login is unavailable.');
  const { password } = passwordInput.parse(request.body);
  const [salt, hash] = saved.split(':');
  const actual = await derivePassword(password, salt, 64) as Buffer;
  if (!secureEqual(hash, actual.toString('hex'))) return fail(401, 'Incorrect password.');
  setSession(request, response);
  response.json({ ok: true });
});
app.post('/api/logout', (request, response) => {
  const value = sessionId(request);
  if (value) db.prepare('DELETE FROM sessions WHERE token=?').run(sha256(value));
  response.clearCookie(authCookie, { httpOnly: true, sameSite: 'strict', path: '/', secure: request.secure }).json({ ok: true });
});

app.post('/api/internal/queue', async (request, response) => {
  const queueToken = process.env.CRM_QUEUE_TOKEN;
  if (demo || queueMode !== 'cron' || !queueToken || !/^[a-f0-9]{64}$/.test(queueToken)) {
    return fail(404, 'Endpoint not found.');
  }
  const supplied = request.get('authorization')?.match(/^Bearer ([a-f0-9]{64})$/)?.[1];
  if (!supplied || !secureEqual(supplied, queueToken)) return fail(401, 'A valid queue token is required.');
  response.json({ processed: await runQueue() });
});

const validPhone = z.string().max(40).transform(phoneNumber).pipe(z.string().regex(/^[1-9]\d{7,14}$/, 'Use an international phone number with its country code.'));
const stringValues = z.array(z.string().min(1).max(1024)).max(30);
const required = (max = 100) => z.string().trim().min(1).max(max);
const identifier = z.uuid();
const templateKey = z.string().regex(/^[a-zA-Z\d-]{1,80}$/);
const templateValueFields = { mediaId: z.uuid().optional(), urlParams: stringValues.optional() };
const mediaInput = z.object({ name: required(160), mime: required(100), contents: z.base64().max(7_000_000) });
const csvRow = (values: Array<string | undefined>) => values.map(value =>
  '"' + (value || '').replace(/^[\s]*[=+@-]/, match => "'" + match).replaceAll('"', '""') + '"').join(',') + '\r\n';
const contactSchema = z.object({ name: required(120), phone: validPhone, optedIn: z.boolean().default(false),
  tags: z.array(required(36)).max(15).default([]) });
const projectSchema = z.object({ name: required(70), description: z.string().trim().max(240).default('') });
const api = express.Router();
const owner = express.Router();

function loadProject(request: Request) {
  return projectById(String(request.params.projectId)) || fail(404, 'Project not found.');
}
function loadContact(project: string, id: string) {
  return get<Contact>(project, 'contact', id) || fail(404, 'Contact not found.');
}
function loadTemplate(project: string, id: string) {
  return get<Template>(project, 'template', id) || fail(404, 'Template not found.');
}
function validateTemplate(template: Template, values: string[], forOtp = false, components: TemplateValues = {}) {
  try { return templatePayload(template, values, forOtp, components); }
  catch (error) { return fail(400, error instanceof Error ? error.message : 'Invalid template.'); }
}
function checkTemplateAsset(project: string, template: Template, mediaId?: string) {
  if (!mediaId) return;
  const asset = get<TemplateAsset>(project, 'template-asset', mediaId);
  if (!asset || asset.kind !== template.mediaHeader) fail(400, 'Upload the media type required by this template.');
}
function checkConnection(project: ReturnType<typeof loadProject>) {
  if (project.mode === 'live' && !project.connected) fail(409, 'Connect and test WhatsApp in project Settings first.');
}
function requireProjectKey(request: Request, _response: Response, next: NextFunction) {
  const project = loadProject(request);
  const hash = credentials(project.id).apiKeyHash;
  const provided = request.get('authorization')?.match(/^Bearer ([a-f\d]{64})$/i)?.[1];
  if (!hash || !provided || !secureEqual(sha256(provided), hash)) fail(401, 'The project API key is missing or invalid.');
  next();
}

owner.use((request, _response, next) => {
  if (!authenticated(request)) fail(401, 'Sign in to continue.');
  if (request.method !== 'GET' && request.get('sec-fetch-site') === 'cross-site') fail(403, 'This request must come from RelayDesk.');
  next();
});

owner.get('/projects', (_request, response) => response.json(projects()));
owner.post('/projects', (request, response) => {
  const { name, description } = projectSchema.parse(request.body);
  response.status(201).json(createProject(name, description));
});
owner.patch('/projects/:projectId', (request, response) => {
  const project = loadProject(request);
  const input = projectSchema.parse(request.body);
  response.json(transaction(() => {
    log(project.id, 'Project updated', input.name);
    return saveProject({ ...project, ...input });
  }));
});

owner.get('/projects/:projectId', (request, response) => {
  const project = loadProject(request);
  const range = z.coerce.number().int().refine(value => value === 7 || value === 30).catch(7).parse(request.query.days);
  const day = new Date();
  day.setUTCHours(0, 0, 0, 0);
  const dates = Array.from({ length: range }, (_, index) => new Date(day.getTime() - (range - 1 - index) * 86400_000).toISOString().slice(0, 10));
  const series: AnalystDay[] = dates.map(date => ({ date, sent: 0, received: 0 }));
  const daily = db.prepare(`
    SELECT substr(coalesce(json_extract(data,'$.sentAt'),created),1,10) AS date,
      json_extract(data,'$.status') AS status, count(*) AS total
    FROM records WHERE project=? AND kind='message' AND (created>=? OR json_extract(data,'$.sentAt')>=?) GROUP BY date,status
  `).all(project.id, dates[0], dates[0]) as { date: string; status: string; total: number }[];
  const contacts = all<Contact>(project.id, 'contact');
  const flows = all<Flow>(project.id, 'flow');
  const stats = { sent: 0, received: 0, read: 0, failed: 0, delivered: 0, contacts: contacts.length, activeBots: flows.filter(flow => flow.enabled).length };
  for (const row of daily) {
    const bucket = series.find(item => item.date === row.date);
    if (!bucket) continue;
    if (row.status === 'received') { bucket.received += row.total; stats.received += row.total; }
    if (['accepted', 'sent', 'delivered', 'read'].includes(row.status)) { bucket.sent += row.total; stats.sent += row.total; }
    if (['delivered', 'read'].includes(row.status)) stats.delivered += row.total;
    if (row.status === 'read') stats.read += row.total;
    if (row.status === 'failed') stats.failed += row.total;
  }
  response.json({
    project, contacts, flows, stats, series, templates: all<Template>(project.id, 'template'),
    campaigns: campaignSummaries(project.id, all<Campaign>(project.id, 'campaign')),
    logs: all<Log>(project.id, 'log', 100),
    queue: queueHealth(project.id),
  });
});

owner.post('/projects/:projectId/contacts', (request, response) => {
  const { id } = loadProject(request);
  const input = contactSchema.parse(request.body);
  if (contactByPhone(id, input.phone)) return fail(409, 'A contact with this number already exists in this project.');
  const contact = transaction(() => {
    const entry = addContact(id, input.phone, input.name, input);
    log(id, 'Contact added', entry.name);
    return entry;
  });
  response.status(201).json(contact);
});
owner.post('/projects/:projectId/contacts/import', (request, response) => {
  const { id } = loadProject(request);
  const contacts = z.array(contactSchema).min(1).max(2000).parse(request.body);
  const created = transaction(() => {
    let count = 0;
    for (const contact of contacts) {
      if (contactByPhone(id, contact.phone)) continue;
      addContact(id, contact.phone, contact.name, contact, 'import');
      count++;
    }
    log(id, 'Contacts imported', `${count} added · ${contacts.length - count} skipped`, 'success');
    return count;
  });
  response.json({ created, skipped: contacts.length - created });
});
owner.patch('/projects/:projectId/contacts/:contactId', (request, response) => {
  const { id } = loadProject(request);
  const contact = loadContact(id, String(request.params.contactId));
  const input = z.object({ name: required(120).optional(), optedIn: z.boolean().optional(), tags: z.array(required(36)).max(15).optional(),
    notes: z.string().trim().max(3000).optional(), archived: z.boolean().optional(),
    botPaused: z.boolean().optional(), markRead: z.literal(true).optional() }).parse(request.body);
  const { markRead, ...updates } = input;
  response.json(transaction(() => {
    const updated = { ...contact, ...updates, unread: markRead ? 0 : contact.unread };
    if (updates.optedIn !== undefined && updates.optedIn !== contact.optedIn) {
      log(id, updates.optedIn ? 'Contact opted in' : 'Contact opted out', contact.name);
      recordConsent(id, updated, 'owner');
    }
    if (updates.botPaused !== undefined && updates.botPaused !== contact.botPaused) log(id, updates.botPaused ? 'Bot paused for contact' : 'Bot resumed for contact', contact.name);
    return put(id, 'contact', updated);
  }));
});

owner.get('/projects/:projectId/contacts/export', (request, response) => {
  const { id } = loadProject(request);
  response.type('text/csv').attachment('relaydesk-contacts.csv');
  const columns = 'name,phone,opted_in,tags\r\n';
  response.send(columns + all<Contact>(id, 'contact').filter(contact => contact.phone).map(contact =>
    csvRow([contact.name, contact.phone, contact.optedIn ? 'yes' : 'no', contact.tags.join('|')])).join(''));
});

owner.get('/projects/:projectId/consent', (request, response) => {
  const { id } = loadProject(request);
  const contactId = z.uuid().optional().parse(request.query.contactId);
  const rows = db.prepare(`SELECT data FROM records WHERE project=? AND kind='consent'
    AND (?='' OR json_extract(data,'$.contactId')=?) ORDER BY created DESC,rowid DESC LIMIT 100`)
    .all(id, contactId || '', contactId || '');
  response.json({ keywords: consentKeywords(id), events: many<ConsentEvent>(rows) });
});

owner.put('/projects/:projectId/consent', (request, response) => {
  const { id } = loadProject(request);
  const keywords = z.object({
    optIn: z.array(required(40)).max(20), optOut: z.array(required(40)).min(1).max(20),
  }).parse(request.body);
  const normalize = (items: string[]) => [...new Set(items.map(value => value.replace(/[.!?]+$/, '').trim().toLowerCase()).filter(Boolean))];
  const optIn = normalize(keywords.optIn);
  const optOut = [...new Set(['stop', ...normalize(keywords.optOut)])];
  if (optIn.some(word => optOut.includes(word))) return fail(400, 'Use distinct opt-in and opt-out keywords.');
  response.json(transaction(() => {
    const saved = put<ConsentKeywords & { id: string }>(id, 'settings', { id: 'consent', optIn, optOut });
    log(id, 'Consent keywords updated', 'WhatsApp opt-in and opt-out keywords');
    return saved;
  }));
});

owner.get('/projects/:projectId/quick-replies', (request, response) => {
  response.json(all<QuickReply>(loadProject(request).id, 'quick-reply'));
});

owner.post('/projects/:projectId/quick-replies', (request, response) => {
  const { id } = loadProject(request);
  const input = z.object({ name: required(60), text: required(4096) }).parse(request.body);
  response.status(201).json(transaction(() => {
    if (all(id, 'quick-reply', 51).length >= 50) return fail(400, 'Remove a saved reply before adding another.');
    return put<QuickReply>(id, 'quick-reply', { id: uid(), ...input });
  }));
});

owner.delete('/projects/:projectId/quick-replies/:replyId', (request, response) => {
  const { id } = loadProject(request);
  db.prepare("DELETE FROM records WHERE project=? AND kind='quick-reply' AND id=?").run(id, String(request.params.replyId));
  response.sendStatus(204);
});

owner.get('/projects/:projectId/contacts/:contactId/messages', (request, response) => {
  const { id } = loadProject(request);
  const contact = loadContact(id, String(request.params.contactId));
  const cursor = z.object({ before: z.iso.datetime().optional(), beforeId: identifier.optional() }).parse(request.query);
  const cutoff = cursor.before || '9999';
  const rows = db.prepare(`
    SELECT data FROM records WHERE project=? AND kind='message' AND json_extract(data,'$.contactId')=?
    AND (created<? OR (created=? AND id<?))
    ORDER BY created DESC,id DESC LIMIT 101
  `).all(id, contact.id, cutoff, cutoff, cursor.beforeId || '');
  const messages = many<Message>(rows);
  response.json({ messages: messages.slice(0, 100).reverse(), hasMore: messages.length > 100 });
});
const messageInput = z.object({
  text: required(4096).optional(), templateId: templateKey.optional(), params: stringValues.default([]), ...templateValueFields,
}).refine(value => Boolean(value.text) !== Boolean(value.templateId) && (!!value.templateId || (!value.mediaId && !value.urlParams?.length)),
  'Enter a message or select a template.');
owner.post('/projects/:projectId/contacts/:contactId/messages', async (request, response) => {
  const project = loadProject(request);
  const contact = loadContact(project.id, String(request.params.contactId));
  const input = messageInput.parse(request.body);
  checkConnection(project);
  const template = input.templateId ? loadTemplate(project.id, input.templateId) : undefined;
  if (!template && project.mode === 'live' && !withinWindow(contact)) {
    return fail(409, 'The 24-hour customer service window is closed. Use an approved template.');
  }
  if (template?.category === 'MARKETING' && !contact.optedIn) return fail(409, 'This contact has not opted in to marketing.');
  if (template) checkTemplateAsset(project.id, template, input.mediaId);
  const payload = template ? validateTemplate(template, input.params, false, input) : { type: 'text', text: { body: input.text } };
  const queued = transaction(() => {
    const message = enqueueMessage(project.id, contact, {
      source: 'inbox', text: template ? templatePreview(template, input.params) : input.text!, payload, category: template?.category,
      templateMediaId: input.mediaId,
    });
    log(project.id, 'Inbox reply queued', `${message.id} · ${contact.name}`);
    return message;
  });
  await dispatchNow(project.id, queued.id);
  response.status(202).json(get<Message>(project.id, 'message', queued.id) || queued);
});
function readMedia(input: z.infer<typeof mediaInput>) {
  try { return validateMedia(input); }
  catch (error) { return fail(400, (error as Error).message); }
}

function saveTemplateMedia(request: Request, response: Response) {
  const project = loadProject(request);
  const input = mediaInput.parse(request.body);
  const { type } = readMedia(input);
  if (type === 'audio') return fail(400, 'Choose an image, video or PDF for the template header.');
  const asset = put<TemplateAsset>(project.id, 'template-asset', { id: uid(), ...input, contents: encrypt(input.contents), kind: type });
  response.status(201).json({ id: asset.id, kind: asset.kind });
}
owner.post('/projects/:projectId/template-media', saveTemplateMedia);
api.post('/integrations/:projectId/template-media', requireProjectKey, saveTemplateMedia);

owner.post('/projects/:projectId/contacts/:contactId/media', async (request, response) => {
  const project = loadProject(request);
  const contactId = String(request.params.contactId);
  const contact = loadContact(project.id, contactId);
  checkConnection(project);
  if (project.mode === 'live' && !withinWindow(contact)) return fail(409, 'The customer service window is closed.');
  const input = mediaInput.extend({ caption: z.string().trim().max(1024).default('') }).parse(request.body);
  const { bytes, type } = readMedia(input);
  let mediaId: string;
  try { mediaId = await uploadWhatsAppMedia(project, input, bytes); }
  catch (error) { return fail(502, (error as Error).message); }
  const body = { id: mediaId,
    ...(['image', 'video', 'document'].includes(type) && input.caption ? { caption: input.caption } : {}),
    ...(type === 'document' ? { filename: input.name } : {}),
  };
  const queued = transaction(() => {
    if (project.mode === 'demo') put(project.id, 'media', { id: mediaId, mime: input.mime, contents: input.contents });
    const message = enqueueMessage(project.id, loadContact(project.id, contactId), {
      source: 'inbox', text: input.caption || input.name, payload: { type, [type]: body },
      media: { id: mediaId, type },
    });
    log(project.id, 'Attachment queued', message.id);
    return message;
  });
  await dispatchNow(project.id, queued.id);
  response.status(202).json(get<Message>(project.id, 'message', queued.id) || queued);
});

owner.get('/projects/:projectId/media/:messageId', async (request, response) => {
  const project = loadProject(request);
  const message = get<Message>(project.id, 'message', String(request.params.messageId));
  if (project.mode === 'demo' && message?.mediaId) {
    const item = get<{ mime: string; contents: string }>(project.id, 'media', message.mediaId);
    if (!item) return fail(404, 'Attachment not found.');
    if (item.mime === 'application/pdf') response.attachment('attachment.pdf');
    response.type(item.mime).send(Buffer.from(item.contents, 'base64'));
    return;
  }
  if (!message?.mediaId || !/^\d+$/.test(message.mediaId)) return fail(404, 'Attachment not found.');
  const config = credentials(project.id);
  const source = await graph<{ url: string }>(config, message.mediaId);
  const address = new URL(source.url);
  if (address.protocol !== 'https:' || !['lookaside.fbsbx.com', 'lookaside.facebook.com'].includes(address.hostname)) return fail(502, 'Invalid attachment source.');
  const media = await fetch(address, { headers: { Authorization: `Bearer ${config.accessToken}` }, redirect: 'error', signal: AbortSignal.timeout(15000) });
  if (!media.ok || !media.body) return fail(502, 'Could not retrieve the attachment.');
  const contentType = media.headers.get('content-type') || 'application/octet-stream';
  const canDisplay = /^(image\/(jpeg|png|webp|gif)|audio\/|video\/)/i.test(contentType);
  response.set('Content-Type', canDisplay ? contentType : 'application/octet-stream');
  if (!canDisplay) response.set('Content-Disposition', 'attachment; filename="whatsapp-attachment"');
  const { pipeline } = await import('node:stream/promises');
  const { Readable } = await import('node:stream');
  await pipeline(Readable.fromWeb(media.body as unknown as import('node:stream/web').ReadableStream), response);
});

const templateSchema = z.object({ name: z.string().trim().regex(/^[a-z0-9_]{1,100}$/, 'Use lowercase letters, numbers, and underscores.'),
  language: z.string().regex(/^[a-z]{2,3}(?:_[A-Z]{2})?$/), category: z.enum(['MARKETING', 'UTILITY', 'AUTHENTICATION']),
  body: required(1024), header: z.string().trim().max(60).optional(), footer: z.string().trim().max(60).optional(),
  examples: stringValues.optional(),
  button: z.object({ text: required(25), url: required(1024), example: required(1024).optional() }).optional(),
});
owner.post('/projects/:projectId/templates', async (request, response) => {
  const project = loadProject(request);
  const value = templateSchema.parse(request.body);
  if (all<Template>(project.id, 'template').some(item => item.name === value.name && item.language === value.language)) return fail(409, 'This template already exists.');
  const { name, language, category, body, header, footer, button, examples } = value;
  const template: Template = { id: uid(), name, language, category, body, status: 'APPROVED' };
  if (button) {
    const baseUrl = button.url.replace(/{{1}}$/, '');
    const address = z.url({ protocol: /^https$/ }).safeParse(baseUrl);
    if (!address.success || baseUrl.includes('{{') || (button.url !== baseUrl && !button.example)) {
      return fail(400, 'Use an HTTPS button URL. Dynamic URLs end in {{1}} and require a full sample URL.');
    }
    if (button.url !== baseUrl) template.urlButtons = [{ index: 0, text: button.text, url: button.url }];
  }
  if (project.mode === 'live') {
    checkConnection(project);
    if (category === 'AUTHENTICATION') return fail(400, 'Create authentication templates in WhatsApp Manager and sync them here.');
    const params = templateParameters(template);
    if (params.some((name, index) => name !== String(index + 1)) || params.length !== (examples?.length || 0) || /{{/.test((header || '') + (footer || ''))) {
      return fail(400, 'Use sequential body variables such as {{1}} and provide one sample per variable. Text headers and footers use fixed text.');
    }
    const components: Record<string, unknown>[] = [{ type: 'BODY', text: body, ...(examples?.length ? { example: { body_text: [examples] } } : {}) }];
    if (header) components.unshift({ type: 'HEADER', format: 'TEXT', text: header });
    if (footer) components.push({ type: 'FOOTER', text: footer });
    if (button) components.push({ type: 'BUTTONS', buttons: [{ type: 'URL', text: button.text, url: button.url, ...(button.example ? { example: [button.example] } : {}) }] });
    const config = credentials(project.id);
    const result = await graph<{ id: string; status: string; category?: Template['category'] }>(config, config.wabaId + '/message_templates', 'POST',
      { name, language, category, components });
    if (!result.id || credentials(project.id).wabaId !== config.wabaId) return fail(409, 'The template account changed. Check WhatsApp Manager, then sync.');
    template.id = result.id;
    template.status = result.status || 'PENDING';
    template.category = result.category || category;
  }
  response.status(201).json(transaction(() => {
    const result = put<Template>(project.id, 'template', template);
    log(project.id, project.mode === 'demo' ? 'Demo template created' : 'Template submitted to Meta', result.name, 'success');
    return result;
  }));
});
interface RemoteTemplate { id: string; name: string; language: string; category: Template['category']; status: string; parameter_format?: string;
  components: { type: string; format?: string; text?: string; buttons?: { type: string; url?: string; text?: string }[] }[] }
owner.post('/projects/:projectId/templates/sync', async (request, response) => {
  const project = loadProject(request);
  if (project.mode === 'demo') return fail(409, 'Create test templates in this workspace. Meta sync requires a connected account.');
  checkConnection(project);
  const config = credentials(project.id);
  const next = graphUrl(config, config.wabaId + '/message_templates');
  next.searchParams.set('fields', 'id,name,language,category,status,components,parameter_format');
  next.searchParams.set('limit', '100');
  const found: RemoteTemplate[] = [];
  const cursors = new Set<string>();
  while (true) {
    const page: { data: RemoteTemplate[]; paging?: { next?: string; cursors?: { after?: string } } } = await graph(config, next);
    found.push(...page.data);
    if (!page.paging?.next) break;
    const after = page.paging.cursors?.after;
    if (!after || cursors.has(after)) return fail(502, 'Meta returned an incomplete template list. Try syncing again.');
    cursors.add(after);
    next.searchParams.set('after', after);
  }
  const current = credentials(project.id);
  if (!projectById(project.id)?.connected || current.wabaId !== config.wabaId ||
      current.graphVersion !== config.graphVersion || current.accessToken !== config.accessToken) {
    return fail(409, 'The WhatsApp connection changed during sync. Try syncing again.');
  }
  transaction(() => {
    const existing = new Set(all<Template>(project.id, 'template').map(template => template.id));
    for (const item of found) {
      const source = item.components || [];
      const body = source.find(component => component.type === 'BODY')?.text || '';
      const header = source.find(component => component.type === 'HEADER');
      const format = header?.format?.toLowerCase();
      const mediaHeader = format && ['image', 'video', 'document'].includes(format) ? format as TemplateMedia : undefined;
      const buttons = source.find(component => component.type === 'BUTTONS')?.buttons || [];
      const urlButtons = buttons.flatMap((button, index) => button.type === 'URL' && button.url?.includes('{{')
        ? [{ index, text: button.text || 'URL button ' + (index + 1), url: button.url }] : []);
      const supportsTextBody = (!header || Boolean(mediaHeader) || format === 'text' && !header.text?.includes('{{')) &&
        source.every(component => ['HEADER', 'BODY', 'FOOTER', 'BUTTONS'].includes(component.type)) &&
        buttons.every(button => ['URL', 'PHONE_NUMBER', 'QUICK_REPLY'].includes(button.type));
      put<Template>(project.id, 'template', {
        id: item.id, name: item.name, language: item.language, category: item.category, body, status: item.status,
        componentFormat: item.parameter_format, supportsTextBody, mediaHeader, urlButtons,
      });
      existing.delete(item.id);
    }
    for (const stale of existing) {
      const item = get<Template>(project.id, 'template', stale);
      if (item) put(project.id, 'template', { ...item, status: 'DELETED' });
    }
    log(project.id, 'Templates synced', `${found.length} templates`, 'success');
  });
  response.json({ count: found.length });
});
const audienceFields = {
  tag: z.string().trim().max(36).default(''), tags: z.array(required(36)).max(30).default([]),
  phones: z.array(z.string().trim().max(80)).max(2000).default([]),
};
const campaignMessageFields = { templateId: templateKey, params: stringValues.default([]), ...templateValueFields };
const campaignInput = z.object({ name: required(120), ...campaignMessageFields, ...audienceFields,
  scheduledAt: z.iso.datetime().optional(), audienceRevision: z.string().regex(/^[a-f0-9]{64}$/).optional() });
const audienceInput = z.object(audienceFields);

function campaignValues(input: TemplateValues & { params: string[] }, contact: Contact) {
  return {
    params: input.params.map(value => contactText(value, contact)),
    mediaId: input.mediaId,
    urlParams: input.urlParams?.map(value => value.replace(/{{(?:name|phone)}}/g, word => encodeURIComponent(contactText(word, contact)))),
  };
}

function campaignAudience(project: string, input: z.infer<typeof audienceInput>, needsPhone = false) {
  const tags = new Set([input.tag, ...input.tags].filter(Boolean));
  const contacts = all<Contact>(project, 'contact');
  const byPhone = new Map(contacts.filter(item => item.phone).map(item => [item.phone, item]));
  const selected = contacts.filter(item => tags.size ? item.tags.some(tag => tags.has(tag)) : !input.phones.length);
  const rows: CampaignAudience['rows'] = [];
  const recipients: Contact[] = [];
  const seen = new Set<string>();
  const counts: Partial<Record<AudienceReason, number>> = {};
  function addRow(address: string, contact: Contact | undefined, issue?: AudienceReason) {
    const reason = issue || (!contact ? 'unknown' : seen.has(contact.id) ? 'duplicate' :
      !contact.optedIn ? 'opted_out' : !(contact.phone || contact.whatsappUserId) || needsPhone && !contact.phone ? 'unreachable' : 'eligible');
    if (contact) seen.add(contact.id);
    if (contact && reason === 'eligible') recipients.push(contact);
    counts[reason] = (counts[reason] || 0) + 1;
    if (rows.length < 30) rows.push({ address, name: contact?.name, reason });
  }
  for (const contact of selected) addRow(contact.phone ? '+' + contact.phone : contact.whatsappUserId || '', contact);
  const seenPhones = new Set<string>();
  for (const value of input.phones) {
    const phone = phoneNumber(value);
    if (!/^[1-9]\d{7,14}$/.test(phone)) {
      addRow(value, undefined, 'invalid');
    } else if (seenPhones.has(phone)) {
      addRow('+' + phone, byPhone.get(phone), 'duplicate');
    } else {
      seenPhones.add(phone);
      addRow('+' + phone, byPhone.get(phone));
    }
  }
  const revision = sha256(JSON.stringify(recipients.map(contact => [contact.id, contact.phone, contact.whatsappUserId, contact.name]).sort()));
  const preview: CampaignAudience = { rows, counts, total: recipients.length, revision };
  return { recipients, preview };
}

owner.post('/projects/:projectId/campaigns/preview', (request, response) => {
  const { id } = loadProject(request);
  const input = audienceInput.extend(campaignMessageFields).parse(request.body);
  const template = loadTemplate(id, input.templateId);
  checkTemplateAsset(id, template, input.mediaId);
  validateTemplate(template, input.params, false, input);
  const { preview, recipients } = campaignAudience(id, input, [...input.params, ...(input.urlParams || [])].some(value => value.includes('{{phone}}')));
  const sample = recipients[0];
  const values = sample ? campaignValues(input, sample) : input;
  validateTemplate(template, values.params, false, values);
  response.json({ ...preview,
    message: templatePreview(template, values.params),
  });
});

owner.post('/projects/:projectId/campaigns/test', async (request, response) => {
  const project = loadProject(request);
  checkConnection(project);
  const input = z.object({ contactId: identifier, ...campaignMessageFields }).parse(request.body);
  const contact = loadContact(project.id, input.contactId);
  if (!contact.optedIn || (!contact.phone && !contact.whatsappUserId)) return fail(409, 'Choose an opted-in WhatsApp test contact.');
  const template = loadTemplate(project.id, input.templateId);
  checkTemplateAsset(project.id, template, input.mediaId);
  const values = campaignValues(input, contact);
  const payload = validateTemplate(template, values.params, false, values);
  const result = transaction(() => {
    const message = enqueueMessage(project.id, contact, { source: 'campaign', text: templatePreview(template, values.params),
      category: template.category, payload, templateMediaId: input.mediaId });
    log(project.id, 'Campaign test queued', message.id);
    return message;
  });
  await dispatchNow(project.id, result.id);
  response.status(202).json(get<Message>(project.id, 'message', result.id) || result);
});
owner.post('/projects/:projectId/campaigns', (request, response) => {
  const project = loadProject(request);
  const input = campaignInput.parse(request.body);
  const requestKey = z.uuid().optional().parse(request.get('Idempotency-Key'));
  const fingerprint = requestKey ? sha256(JSON.stringify(input)) : undefined;
  if (requestKey) {
    const prior = get<{ campaignId: string; fingerprint: string }>(project.id, 'campaign-request', requestKey);
    if (prior) {
      const legacy = !input.tags.length && !input.phones.length && !input.mediaId && !input.urlParams && !input.audienceRevision
        ? sha256(JSON.stringify({ name: input.name, templateId: input.templateId, tag: input.tag, params: input.params, scheduledAt: input.scheduledAt }))
        : undefined;
      if (prior.fingerprint !== fingerprint && prior.fingerprint !== legacy) return fail(409, 'This request key already belongs to a different campaign.');
      return response.status(202).json(get<Campaign>(project.id, 'campaign', prior.campaignId));
    }
  }
  checkConnection(project);
  const template = loadTemplate(project.id, input.templateId);
  checkTemplateAsset(project.id, template, input.mediaId);
  validateTemplate(template, input.params, false, input);
  const { recipients: audience, preview } = campaignAudience(project.id, input,
    [...input.params, ...(input.urlParams || [])].some(value => value.includes('{{phone}}')));
  if (input.audienceRevision && input.audienceRevision !== preview.revision) return fail(409, 'The audience changed. Review it again before sending.');
  if (!audience.length) return fail(400, 'There are no opted-in contacts in this audience.');
  if (!input.audienceRevision && preview.counts.unreachable) return fail(400, 'Some recipients do not have a reachable WhatsApp address or a phone needed for personalization.');
  const due = input.scheduledAt ? Date.parse(input.scheduledAt) : Date.now();
  if (input.scheduledAt && due < Date.now() - 10_000) return fail(400, 'Choose a send time in the future.');
  const campaign = transaction(() => {
    const result = put<Campaign>(project.id, 'campaign', {
      id: uid(), name: input.name, templateId: template.id, templateName: template.name,
      audience: [input.tag, ...input.tags, ...(input.phones.length ? ['Selected numbers'] : [])].filter(Boolean).join(', ') || 'Opted-in contacts',
      total: audience.length, createdAt: now(), scheduledAt: new Date(due).toISOString(),
    });
    for (const contact of audience) {
      const values = campaignValues(input, contact);
      enqueueMessage(project.id, contact, {
        text: templatePreview(template, values.params), category: template.category,
        payload: validateTemplate(template, values.params, false, values),
        source: 'campaign', due, campaignId: result.id, templateMediaId: input.mediaId,
      });
    }
    if (requestKey) put(project.id, 'campaign-request', { id: requestKey, campaignId: result.id, fingerprint });
    log(project.id, 'Campaign queued', `${result.name} · ${audience.length} contacts`, 'success');
    return result;
  });
  response.status(202).json(campaign);
});
owner.get('/projects/:projectId/campaigns/:campaignId/messages', (request, response) => {
  const { id } = loadProject(request);
  const campaign = get<Campaign>(id, 'campaign', String(request.params.campaignId)) || fail(404, 'Campaign not found.');
  response.json(many<Message>(db.prepare("SELECT data FROM records WHERE project=? AND kind='message' AND json_extract(data,'$.campaignId')=? ORDER BY created,rowid").all(id, campaign.id)));
});

owner.get('/projects/:projectId/campaigns/:campaignId/export', (request, response) => {
  const { id } = loadProject(request);
  const campaign = get<Campaign>(id, 'campaign', String(request.params.campaignId));
  if (!campaign) return fail(404, 'Campaign not found.');
  const contacts = new Map(all<Contact>(id, 'contact').map(contact => [contact.id, contact]));
  const rows = db.prepare("SELECT data FROM records WHERE project=? AND kind='message' AND json_extract(data,'$.campaignId')=? ORDER BY created,id")
    .iterate(id, campaign.id);
  response.type('text/csv').attachment('relaydesk-campaign.csv');
  response.write('Name,Phone,Status,Queued UTC,Sent UTC,Delivered UTC,Read UTC,Failed UTC,Error\r\n');
  for (const row of rows) {
    const message = JSON.parse(String(row.data)) as Message;
    const contact = contacts.get(message.contactId);
    response.write(csvRow([contact?.name, contact?.phone, message.status, message.time, message.sentAt, message.deliveredAt,
      message.readAt, message.failedAt, message.error]));
  }
  response.end();
});
owner.post('/projects/:projectId/campaigns/:campaignId/cancel', (request, response) => {
  const { id } = loadProject(request);
  const campaign = get<Campaign>(id, 'campaign', String(request.params.campaignId)) || fail(404, 'Campaign not found.');
  if (campaign.cancelledAt) return response.json(campaign);
  const updated = transaction(() => {
    const queued = db.prepare(`
      SELECT id FROM records WHERE project=? AND kind='message' AND json_extract(data,'$.campaignId')=? AND json_extract(data,'$.status')='queued'
    `).all(id, campaign.id) as { id: string }[];
    if (!queued.length) return fail(409, 'This campaign has no queued messages to cancel.');
    const remove = db.prepare("DELETE FROM jobs WHERE project=? AND kind='send' AND message_id=? AND state='pending'");
    const cancel = db.prepare(`
      UPDATE records SET data=json_set(data,'$.status','cancelled','$.error','Campaign cancelled by owner.')
      WHERE project=? AND kind='message' AND id=?
    `);
    for (const message of queued) {
      remove.run(id, message.id);
      cancel.run(id, message.id);
    }
    log(id, 'Campaign cancelled', `${campaign.name} · ${queued.length} queued messages stopped`, 'warning');
    return put(id, 'campaign', { ...campaign, cancelledAt: now() });
  });
  response.json(updated);
});

const stepSchema = z.object({ id: identifier, type: z.enum(['reply', 'template', 'wait', 'tag', 'handoff', 'condition']),
  value: z.string().trim().max(4096), next: identifier.optional(), otherwise: identifier.optional() });
const flowSchema = z.object({ id: identifier.optional(), name: required(100), keyword: required(100),
  steps: z.array(stepSchema).max(40), publish: z.boolean().default(false) });
owner.post('/projects/:projectId/flows', (request, response) => {
  const project = loadProject(request);
  const input = flowSchema.parse(request.body);
  const old = input.id ? get<Flow>(project.id, 'flow', input.id) : undefined;
  if (input.id && !old) return fail(404, 'Bot not found.');
  const ids = new Set(input.steps.map(step => step.id));
  if (ids.size !== input.steps.length) return fail(400, 'Bot steps must be unique.');
  if (input.publish) {
    if (!input.steps.length) return fail(400, 'Add a step before publishing.');
    input.steps.forEach((step, index) => {
      if (step.type !== 'handoff' && !step.value) fail(400, `Fill in step ${index + 1}.`);
      if (step.type === 'wait' && (!/^\d+$/.test(step.value) || Number(step.value) < 1 || Number(step.value) > 10080)) {
        fail(400, 'Wait steps must be between 1 and 10,080 minutes.');
      }
      if (step.type === 'tag' && step.value.length > 36) fail(400, 'Tags can have up to 36 characters.');
      for (const dest of [step.next, step.otherwise]) {
        if (dest && !input.steps.slice(index + 1).some(candidate => candidate.id === dest)) fail(400, 'Branches must target a later step.');
      }
      if (step.type === 'template') {
        const [templateId, ...params] = step.value.split('|');
        validateTemplate(loadTemplate(project.id, templateId), params);
      }
    });
  }
  const published = input.publish ? { keyword: input.keyword, steps: input.steps } : old?.published;
  response.json(transaction(() => {
    const flow = put<Flow>(project.id, 'flow', {
      id: old?.id || uid(), name: input.name, keyword: input.keyword, steps: input.steps,
      enabled: input.publish || old?.enabled || false, published,
    });
    log(project.id, input.publish ? 'Bot published' : 'Bot draft saved', flow.name, input.publish ? 'success' : 'info');
    return flow;
  }));
});
owner.patch('/projects/:projectId/flows/:flowId', (request, response) => {
  const project = loadProject(request);
  const flow = get<Flow>(project.id, 'flow', String(request.params.flowId)) || fail(404, 'Bot not found.');
  const { enabled } = z.object({ enabled: z.boolean() }).parse(request.body);
  if (enabled && !flow.published) return fail(409, 'Publish the bot before enabling it.');
  response.json(transaction(() => {
    log(project.id, enabled ? 'Bot enabled' : 'Bot paused', flow.name);
    return put(project.id, 'flow', { ...flow, enabled });
  }));
});

owner.get('/projects/:projectId/logs', (request, response) => {
  const project = loadProject(request);
  const input = z.object({ query: z.string().trim().max(300).default(''), level: z.enum(['all', 'info', 'success', 'warning', 'error']).default('all'),
    page: z.coerce.number().int().min(1).max(Number.MAX_SAFE_INTEGER / 50).default(1) }).parse(request.query);
  const level = input.level === 'all' ? '' : input.level;
  const rows = db.prepare(`
    SELECT data FROM records WHERE project=? AND kind='log'
    AND (?='' OR json_extract(data,'$.level')=?)
    AND (?='' OR instr(lower(json_extract(data,'$.event') || ' ' || json_extract(data,'$.detail')), lower(?))>0)
    ORDER BY created DESC,rowid DESC LIMIT 51 OFFSET ?
  `).all(project.id, level, level, input.query, input.query, (input.page - 1) * 50);
  response.json({ logs: many<Log>(rows.slice(0, 50)), hasMore: rows.length > 50 });
});
owner.get('/projects/:projectId/logs/export', (request, response) => {
  const project = loadProject(request);
  const rows = db.prepare("SELECT data FROM records WHERE project=? AND kind='log' ORDER BY created DESC,rowid DESC").iterate(project.id);
  response.set('Content-Type', 'text/csv; charset=utf-8');
  response.attachment('relaydesk-activity.csv');
  response.write('Time,Event,Details,Level\r\n');
  for (const row of rows) {
    const entry = JSON.parse(String(row.data)) as Log;
    response.write(csvRow([entry.time, entry.event, entry.detail, entry.level]));
  }
  response.end();
});

owner.get('/projects/:projectId/settings', (request, response) => {
  const project = loadProject(request);
  const config = credentials(project.id);
  const settings: Settings = {
    phoneNumberId: config.phoneNumberId, wabaId: config.wabaId, graphVersion: config.graphVersion, verifyToken: config.verifyToken,
    hasToken: Boolean(config.accessToken), hasSecret: Boolean(config.appSecret), hasApiKey: Boolean(config.apiKeyHash),
    callbackUrl: config.callbackUrl,
  };
  response.json(settings);
});
owner.put('/projects/:projectId/settings', (request, response) => {
  const project = loadProject(request);
  if (project.mode === 'demo') return fail(409, 'Meta credentials are disabled in preview. Run the private app in live mode.');
  const input = z.object({ phoneNumberId: z.string().regex(/^\d{5,35}$/), wabaId: z.string().regex(/^\d{5,35}$/),
    graphVersion: z.string().regex(/^v\d+\.\d+$/), accessToken: required(4096).optional(), appSecret: required(256).optional() }).parse(request.body);
  if (projects().some(candidate => candidate.id !== project.id && credentials(candidate.id).phoneNumberId === input.phoneNumberId)) {
    return fail(409, 'This WhatsApp number is already assigned to another project.');
  }
  transaction(() => {
    const old = credentials(project.id);
    saveCredentials(project.id, { ...old, ...input });
    saveProject({ ...project, connected: false });
    log(project.id, 'WhatsApp settings saved', 'Connection needs verification.');
  });
  response.json({ ok: true });
});
owner.post('/projects/:projectId/settings/check', async (request, response) => {
  const project = loadProject(request);
  if (project.mode === 'demo') return fail(409, 'Demo projects use a simulated connection.');
  const config = credentials(project.id);
  if (!config.phoneNumberId || !config.wabaId || !config.accessToken || !config.appSecret) return fail(400, 'Save all WhatsApp credentials first.');
  const endpoint = graphUrl(config, config.phoneNumberId);
  endpoint.searchParams.set('fields', 'id,display_phone_number,verified_name');
  const phone = await graph<{ id: string; display_phone_number?: string }>(config, endpoint);
  await graph(config, config.wabaId);
  const latest = credentials(project.id);
  if (JSON.stringify(latest) !== JSON.stringify(config)) return fail(409, 'Credentials changed during verification. Test again.');
  transaction(() => {
    saveProject({ ...projectById(project.id)!, connected: phone.id === config.phoneNumberId });
    log(project.id, 'WhatsApp connection verified', phone.display_phone_number || config.phoneNumberId, 'success');
  });
  response.json({ phone: phone.display_phone_number });
});
owner.post('/projects/:projectId/settings/subscribe', async (request, response) => {
  const project = loadProject(request);
  if (project.mode === 'demo') return fail(409, 'Demo projects simulate webhooks.');
  checkConnection(project);
  const config = credentials(project.id);
  await graph(config, config.wabaId + '/subscribed_apps', 'POST', {});
  log(project.id, 'WhatsApp webhooks subscribed', config.wabaId, 'success');
  response.json({ ok: true });
});
owner.post('/projects/:projectId/settings/api-key', (request, response) => {
  const project = loadProject(request);
  const value = token(32);
  transaction(() => {
    saveCredentials(project.id, { ...credentials(project.id), apiKeyHash: sha256(value) });
    log(project.id, 'Integration API key rotated', 'A new project key was issued.', 'warning');
  });
  response.json({ key: value });
});

owner.put('/projects/:projectId/settings/callback', (request, response) => {
  const { id } = loadProject(request);
  const { url } = z.object({ url: z.string().trim().max(1500) }).parse(request.body);
  let callbackUrl: string | undefined;
  if (url) {
    try { callbackUrl = callbackAddress(url).toString(); }
    catch { return fail(400, 'Use a public HTTPS URL without credentials or a query string.'); }
  }
  const callbackSecret = callbackUrl ? token(32) : undefined;
  transaction(() => {
    saveCredentials(id, { ...credentials(id), callbackUrl, callbackSecret });
    db.prepare("DELETE FROM jobs WHERE project=? AND kind='callback' AND state='pending'").run(id);
    log(id, callbackUrl ? 'Integration callback updated' : 'Integration callback disabled', 'Outbound event notifications');
  });
  response.json({ callbackUrl, secret: callbackSecret });
});
owner.post('/projects/:projectId/simulate', (request, response) => {
  const project = loadProject(request);
  if (project.mode !== 'demo') return fail(404, 'Message simulation is available only in demo.');
  const { contactId, text } = z.object({ contactId: identifier, text: required(4096) }).parse(request.body);
  const contact = loadContact(project.id, contactId);
  const message = transaction(() => receiveMessage(project.id, contact, 'demo-' + uid(), text, now()));
  response.json(message);
});

const otpDigest = (project: string, id: string, code: string) =>
  createHmac('sha256', key).update(`otp:${project}:${id}:${code}`).digest('hex');
const profileInput = z.object({ templateId: templateKey, params: stringValues.default([]) });
owner.get('/projects/:projectId/otp/profile', (request, response) => {
  response.json(get<OtpProfile>(loadProject(request).id, 'settings', 'otp-profile') || null);
});
owner.put('/projects/:projectId/otp/profile', (request, response) => {
  const { id } = loadProject(request);
  if (request.body?.templateId === '') {
    db.prepare("DELETE FROM records WHERE project=? AND kind='settings' AND id='otp-profile'").run(id);
    return response.json(null);
  }
  const profile = profileInput.parse(request.body);
  const template = loadTemplate(id, profile.templateId);
  if (template.category !== 'AUTHENTICATION') return fail(400, 'Choose an approved authentication template.');
  validateTemplate(template, ['000000', ...profile.params], true);
  response.json(put(id, 'settings', { id: 'otp-profile', ...profile }));
});

owner.get('/projects/:projectId/otp/history', (request, response) => {
  const { id } = loadProject(request);
  const filters = z.object({ search: z.string().trim().max(75).default(''),
    page: z.coerce.number().int().min(1).max(10_000).default(1) }).parse(request.query);
  const searchPhone = phoneNumber(filters.search);
  const results = many<OtpHistory>(db.prepare(`SELECT data FROM records WHERE project=? AND kind='otp-history'
    AND (?='' OR instr(id,?)>0 OR (?<>'' AND instr(json_extract(data,'$.phone'),?)>0))
    ORDER BY created DESC,rowid DESC LIMIT 26 OFFSET ?`).all(id, filters.search, filters.search, searchPhone, searchPhone, (filters.page - 1) * 25));
  response.json({ hasMore: results.length > 25, items: results.slice(0, 25).map(item => {
    const message = get<Message>(id, 'message', item.messageId);
    return { ...item, status: item.status === 'pending' && Date.parse(item.expiresAt) <= Date.now() ? 'expired' : item.status,
      delivery: message?.status, error: message?.error };
  }) });
});

const sendOtp = async (request: Request, response: Response) => {
  const project = loadProject(request);
  const input = z.object({ phone: validPhone, templateId: templateKey.optional(), params: stringValues.optional() }).parse(request.body);
  checkConnection(project);
  const profile = get<OtpProfile>(project.id, 'settings', 'otp-profile');
  const templateId = input.templateId || profile?.templateId;
  if (!templateId) return fail(400, 'Choose an authentication template or set a default OTP profile.');
  const template = loadTemplate(project.id, templateId);
  if (template.category !== 'AUTHENTICATION') return fail(400, 'Choose an authentication template.');
  const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
  const payload = validateTemplate(template, [code, ...(input.params || (profile?.templateId === templateId ? profile.params : []))], true);
  const requestId = uid();
  const created = Date.now();
  const expires = created + 5 * 60_000;
  const message = transaction(() => {
    const last = db.prepare('SELECT created FROM otp WHERE project=? AND phone=? ORDER BY created DESC LIMIT 1').get(project.id, input.phone) as { created: number } | undefined;
    if (last && created - last.created < 60_000) return fail(429, 'Wait 60 seconds before requesting another code.');
    const recent = db.prepare('SELECT count(*) AS total FROM otp WHERE project=? AND phone=? AND created>?').get(project.id, input.phone, created - 3600_000) as { total: number };
    if (recent.total >= 5) return fail(429, 'Too many codes were requested for this number.');
    db.prepare('UPDATE otp SET used=1 WHERE project=? AND phone=? AND used=0').run(project.id, input.phone);
    db.prepare(`UPDATE records SET data=json_set(data,'$.status','replaced') WHERE project=? AND kind='otp-history'
      AND json_extract(data,'$.phone')=? AND json_extract(data,'$.status')='pending' AND json_extract(data,'$.expiresAt')>?`)
      .run(project.id, input.phone, new Date(created).toISOString());
    db.prepare('DELETE FROM otp WHERE project=? AND expires<?').run(project.id, created - 86400_000);
    db.prepare("DELETE FROM records WHERE project=? AND kind='otp-history' AND created<?").run(project.id, new Date(created - 90 * 86400_000).toISOString());
    db.prepare('INSERT INTO otp(project,id,phone,digest,created,expires) VALUES(?,?,?,?,?,?)')
      .run(project.id, requestId, input.phone, otpDigest(project.id, requestId, code), created, expires);
    const contact = contactByPhone(project.id, input.phone) || addContact(project.id, input.phone, '+' + input.phone);
    const queued = enqueueMessage(project.id, contact, { text: 'Verification code requested', source: 'otp', category: 'AUTHENTICATION', payload, otpId: requestId });
    const createdAt = new Date(created).toISOString();
    put<OtpHistory>(project.id, 'otp-history', { id: requestId, messageId: queued.id, phone: input.phone, templateId,
      created: createdAt, expiresAt: new Date(expires).toISOString(), status: 'pending' }, createdAt);
    log(project.id, 'OTP requested', `${requestId} · ${queued.id}`, 'info');
    return queued;
  });
  await dispatchNow(project.id, message.id);
  response.status(202).json({ requestId, messageId: message.id, expiresAt: new Date(expires).toISOString(), ...(project.mode === 'demo' ? { demoCode: code } : {}) });
};
const verifyOtp = (request: Request, response: Response) => {
  const { id } = loadProject(request);
  const { requestId, code } = z.object({ requestId: identifier, code: z.string().regex(/^\d{6}$/) }).parse(request.body);
  const verified = transaction(() => {
    const record = db.prepare('SELECT * FROM otp WHERE project=? AND id=?').get(id, requestId) as
      { expires: number; digest: string; tries: number; used: number } | undefined;
    if (!record || record.used || record.expires <= Date.now() || record.tries >= 5) return false;
    const success = secureEqual(otpDigest(id, requestId, code), record.digest);
    db.prepare('UPDATE otp SET tries=tries+1, used=? WHERE project=? AND id=?').run(success ? 1 : 0, id, requestId);
    const history = get<OtpHistory>(id, 'otp-history', requestId);
    if (history && (success || record.tries === 4)) {
      const verifiedAt = success ? now() : undefined;
      put<OtpHistory>(id, 'otp-history', { ...history, status: success ? 'verified' : 'locked', verifiedAt }, history.created);
      if (success) enqueueCallback(id, 'otp.verified', { requestId, messageId: history.messageId, verifiedAt });
    }
    log(id, success ? 'OTP verified' : 'OTP verification failed', requestId, success ? 'success' : 'warning');
    return success;
  });
  if (!verified) return fail(400, 'Invalid or expired verification code.');
  response.json({ verified });
};
owner.post('/projects/:projectId/otp', sendOtp);
owner.post('/projects/:projectId/otp/verify', verifyOtp);
api.post('/integrations/:projectId/otp', requireProjectKey, sendOtp);
api.post('/integrations/:projectId/otp/verify', requireProjectKey, verifyOtp);
const outboundStatus = (request: Request, response: Response) => {
  const project = loadProject(request);
  const message = get<Message>(project.id, 'message', String(request.params.messageId));
  if (!message || message.direction !== 'outbound') return fail(404, 'Message not found.');
  response.json({ id: message.id, status: message.status, error: message.error, time: message.time,
    sentAt: message.sentAt, deliveredAt: message.deliveredAt, readAt: message.readAt, failedAt: message.failedAt });
};
owner.get('/projects/:projectId/messages/:messageId', outboundStatus);
api.get('/integrations/:projectId/messages/:messageId', requireProjectKey, outboundStatus);
api.post('/integrations/:projectId/messages', requireProjectKey, async (request, response) => {
  const project = loadProject(request);
  checkConnection(project);
  const input = z.object({ phone: validPhone, templateId: templateKey, params: stringValues.default([]), ...templateValueFields,
    eventId: required(150) }).parse(request.body);
  const message = transaction(() => {
    const id = sha256(input.eventId);
    const fingerprint = sha256(JSON.stringify(input));
    const prior = get<{ id: string; messageId: string; fingerprint?: string }>(project.id, 'event', id);
    if (prior) {
      if (prior.fingerprint && prior.fingerprint !== fingerprint) return fail(409, 'This event ID belongs to a different notification.');
      return get<Message>(project.id, 'message', prior.messageId)!;
    }
    const template = loadTemplate(project.id, input.templateId);
    if (template.category !== 'UTILITY') return fail(400, 'This integration endpoint accepts utility templates.');
    checkTemplateAsset(project.id, template, input.mediaId);
    const payload = validateTemplate(template, input.params, false, input);
    const contact = contactByPhone(project.id, input.phone) || addContact(project.id, input.phone, '+' + input.phone);
    const sent = enqueueMessage(project.id, contact, { source: 'api', text: templatePreview(template, input.params), payload, category: template.category,
      templateMediaId: input.mediaId });
    put(project.id, 'event', { id, messageId: sent.id, fingerprint });
    log(project.id, 'Utility message queued', sent.id, 'info');
    return sent;
  });
  await dispatchNow(project.id, message.id);
  response.status(202).json({ id: message.id, status: get<Message>(project.id, 'message', message.id)?.status || message.status });
});

const webhookPaths = ['/webhooks/whatsapp', '/webhooks/whatsapp/:projectId'];
function webhookProjects(request: Request) {
  const scope = request.params.projectId;
  const candidates = scope ? [projectById(String(scope))] : projects();
  return candidates.filter(project => project?.mode === 'live')
    .map(project => ({ project: project!, config: credentials(project!.id) }));
}
api.get(webhookPaths, (request, response) => {
  const provided = request.query['hub.verify_token'];
  if (typeof provided !== 'string' || request.query['hub.mode'] !== 'subscribe' ||
      !webhookProjects(request).some(({ config }) => config.verifyToken && secureEqual(provided, config.verifyToken))) {
    return fail(403, 'Webhook verification failed.');
  }
  response.type('text').send(String(request.query['hub.challenge'] || ''));
});
interface WebhookValue {
  metadata?: { phone_number_id?: string };
  contacts?: { wa_id?: string; user_id?: string; profile?: { name?: string; username?: string } }[];
  messages?: { id: string; from?: string; from_user_id?: string; timestamp: string; type: string; text?: { body?: string };
    button?: { text?: string }; interactive?: { button_reply?: { title?: string }; list_reply?: { title?: string } };
    image?: { id: string; caption?: string }; video?: { id: string; caption?: string };
    audio?: { id: string }; document?: { id: string; caption?: string }; sticker?: { id: string } }[];
  statuses?: { id: string; status: string; timestamp: string; biz_opaque_callback_data?: string; errors?: { title?: string; code?: number }[] }[];
}
api.post(webhookPaths, (request, response) => {
  const raw = (request as Request & { rawBody?: Buffer }).rawBody;
  const auth = request.get('x-hub-signature-256') || '';
  if (!raw || !/^sha256=[a-f\d]{64}$/.test(auth)) return fail(403, 'Invalid webhook signature.');
  const candidates = webhookProjects(request).filter(({ config }) => Boolean(config.appSecret) &&
    secureEqual(auth, 'sha256=' + createHmac('sha256', config.appSecret!).update(raw).digest('hex')));
  if (!candidates.length) return fail(403, 'Invalid webhook signature.');
  const byPhone = new Map(candidates.map(({ project, config }) => [config.phoneNumberId, project]));
  const incoming = request.body as { entry?: { changes?: { field: string; value: WebhookValue }[] }[] };
  transaction(() => {
    for (const entry of incoming.entry || []) {
      for (const change of entry.changes || []) {
        const value = change.value;
        if (change.field !== 'messages' || !value?.metadata?.phone_number_id) continue;
        const project = byPhone.get(value.metadata.phone_number_id);
        if (!project) continue;
        put(project.id, 'settings', { id: 'last-webhook', time: now() });
        for (const item of value.messages || []) {
          const phone = typeof item.from === 'string' && /^[1-9]\d{7,14}$/.test(item.from) ? item.from : undefined;
          const profile = value.contacts?.find(candidate =>
            (phone && candidate.wa_id === phone) || (item.from_user_id && candidate.user_id === item.from_user_id));
          const possibleUserId = item.from_user_id || profile?.user_id;
          const whatsappUserId = typeof possibleUserId === 'string' && /^[A-Z]{2}\.[A-Za-z0-9]{1,128}$/.test(possibleUserId) ? possibleUserId : undefined;
          if (!item.id || (!phone && !whatsappUserId) || !/^\d{1,10}$/.test(item.timestamp)) continue;
          const whatsappUsername = profile?.profile?.username;
          const name = profile?.profile?.name?.trim() || whatsappUsername || (phone ? '+' + phone : whatsappUserId!);
          const type = item.type;
          const attachment = item.image || item.video || item.audio || item.document || item.sticker;
          const text = item.text?.body || item.button?.text || item.interactive?.button_reply?.title ||
            item.interactive?.list_reply?.title || (attachment && 'caption' in attachment && typeof attachment.caption === 'string' ? attachment.caption : '') || (attachment ? '' : `[${type}]`);
          receiveMessage(project.id, { phone, whatsappUserId, whatsappUsername, name }, item.id, text,
            new Date(Number(item.timestamp) * 1000).toISOString(), attachment?.id ? { type, id: attachment.id } : undefined);
        }
        for (const item of value.statuses || []) {
          const error = item.errors?.[0];
          deliveryEvent(project.id, item.id, item.biz_opaque_callback_data || '', item.status, item.timestamp,
            error ? [error.code, error.title].filter(Boolean).join(' · ') : undefined);
        }
      }
    }
  });
  response.sendStatus(200);
});
app.use('/api', api);
app.use('/api', owner);
app.use('/api', (_request, _response, _next) => fail(404, 'Endpoint not found.'));
const clientDir = resolve(import.meta.dirname, '../dist/client');
app.use(express.static(clientDir));
app.get('/{*path}', (_request, response) => response.sendFile(resolve(clientDir, 'index.html')));
app.use((error: unknown, _request: Request, response: Response, next: NextFunction) => {
  if (response.headersSent) return next(error);
  if (error instanceof z.ZodError) return response.status(400).json({ error: error.issues.map(issue => issue.message).join(' ') });
  if (error instanceof HttpError) return response.status(error.status).json({ error: error.message });
  if (error instanceof ProviderError) return response.status(502).json({ error: error.message });
  const status = (error as { status?: number })?.status;
  if (status === 400 || status === 413) return response.status(status).json({ error: status === 413 ? 'Request is too large.' : 'Invalid request body.' });
  console.error(error);
  return response.status(500).json({ error: 'RelayDesk could not complete this request.' });
});

if (process.argv.includes('--queue-once')) {
  runQueue().then(count => console.log(`RelayDesk queue processed ${count} jobs.`)).catch(error => {
    console.error('RelayDesk queue failed:', error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
} else {
  if (!demo && queueMode === 'cron' && !settingsValue('owner_password') && !process.env.CRM_SETUP_TOKEN) {
    throw new Error('Set CRM_SETUP_TOKEN before starting a new shared-hosting workspace.');
  }
  if (queueMode === 'continuous') startWorker();
  const port = Number(process.env.PORT || 3000);
  const host = process.env.CRM_HOST || '0.0.0.0';
  app.listen(port, host, () => console.log(`RelayDesk listening on port ${port} (${demo ? 'demo' : 'private'}, ${queueMode} queue)`));
}
