import express, { type NextFunction, type Request, type Response } from 'express';
import helmet from 'helmet';
import { rateLimit } from 'express-rate-limit';
import { createHmac, randomInt, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { resolve } from 'node:path';
import { z } from 'zod';
import type { AnalystDay, Campaign, Contact, Flow, Log, Message, Settings, Template } from '../src/model';
import {
  addContact, all, contactByPhone, createProject, credentials, db, demo, get, key, log, many, now,
  phoneNumber, projectById, projects, put, saveCredentials, saveProject, sha256, token, transaction, uid,
} from './store';
import {
  campaignSummaries, contactText, deliveryEvent, dispatchNow, enqueueMessage, graph, graphUrl, ProviderError, queueMode,
  receiveMessage, runQueue, startWorker, templatePayload, templatePreview, withinWindow,
} from './messaging';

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
function validateTemplate(template: Template, values: string[], forOtp = false) {
  try { return templatePayload(template, values, forOtp); }
  catch (error) { return fail(400, error instanceof Error ? error.message : 'Invalid template.'); }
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
      addContact(id, contact.phone, contact.name, contact);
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
    botPaused: z.boolean().optional(), markRead: z.literal(true).optional() }).parse(request.body);
  const { markRead, ...updates } = input;
  response.json(transaction(() => {
    if (updates.optedIn !== undefined && updates.optedIn !== contact.optedIn) log(id, updates.optedIn ? 'Contact opted in' : 'Contact opted out', contact.name);
    if (updates.botPaused !== undefined && updates.botPaused !== contact.botPaused) log(id, updates.botPaused ? 'Bot paused for contact' : 'Bot resumed for contact', contact.name);
    return put(id, 'contact', { ...contact, ...updates, unread: markRead ? 0 : contact.unread });
  }));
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
  text: required(4096).optional(), templateId: templateKey.optional(), params: stringValues.default([]),
}).refine(value => Boolean(value.text) !== Boolean(value.templateId), 'Enter a message or select a template.');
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
  const payload = template ? validateTemplate(template, input.params) : { type: 'text', text: { body: input.text } };
  const queued = transaction(() => {
    const message = enqueueMessage(project.id, contact, {
      source: 'inbox', text: template ? templatePreview(template, input.params) : input.text!, payload, category: template?.category,
    });
    log(project.id, 'Inbox reply queued', `${message.id} · ${contact.name}`);
    return message;
  });
  await dispatchNow(project.id, queued.id);
  response.status(202).json(get<Message>(project.id, 'message', queued.id) || queued);
});
const supportedMedia: Record<string, { type: string; extension: string[] }> = {
  'image/jpeg': { type: 'image', extension: ['jpg', 'jpeg'] },
  'image/png': { type: 'image', extension: ['png'] },
  'application/pdf': { type: 'document', extension: ['pdf'] },
  'video/mp4': { type: 'video', extension: ['mp4'] },
  'audio/mpeg': { type: 'audio', extension: ['mp3'] },
  'audio/ogg': { type: 'audio', extension: ['ogg', 'opus'] },
};

owner.post('/projects/:projectId/contacts/:contactId/media', async (request, response) => {
  const project = loadProject(request);
  const contactId = String(request.params.contactId);
  const contact = loadContact(project.id, contactId);
  checkConnection(project);
  if (project.mode === 'live' && !withinWindow(contact)) return fail(409, 'The customer service window is closed.');
  const input = z.object({ name: required(160), mime: required(100), contents: z.base64().max(7_000_000),
    caption: z.string().trim().max(1024).default('') }).parse(request.body);
  const definition = supportedMedia[input.mime];
  if (!definition || !definition.extension.includes(input.name.split('.').at(-1)?.toLowerCase() || '')) {
    return fail(400, 'Choose a JPG, PNG, PDF, MP4, MP3 or OGG file.');
  }
  const bytes = Buffer.from(input.contents, 'base64');
  if (!bytes.length || bytes.length > 5 * 1024 * 1024) return fail(400, 'Attachments must be between 1 byte and 5 MB.');
  const header = bytes.subarray(0, 12).toString('latin1');
  const valid = input.mime === 'image/jpeg' ? bytes[0] === 255 && bytes[1] === 216
    : input.mime === 'image/png' ? bytes.subarray(0, 8).toString('hex') === '89504e470d0a1a0a'
    : input.mime === 'application/pdf' ? header.startsWith('%PDF-')
    : input.mime === 'video/mp4' ? header.slice(4, 8) === 'ftyp'
    : input.mime === 'audio/ogg' ? header.startsWith('OggS')
    : header.startsWith('ID3') || (bytes[0] === 255 && (bytes[1] & 224) === 224);
  if (!valid) return fail(400, 'The file does not match its declared media type.');
  let mediaId: string;
  if (project.mode === 'demo') {
    mediaId = 'demo-' + uid();
  } else {
    const config = credentials(project.id);
    const form = new FormData();
    form.append('messaging_product', 'whatsapp');
    form.append('type', input.mime);
    form.append('file', new Blob([Uint8Array.from(bytes)], { type: input.mime }), input.name);
    const uploaded = await fetch(graphUrl(config, config.phoneNumberId + '/media'), { method: 'POST',
      headers: { Authorization: 'Bearer ' + config.accessToken }, body: form, signal: AbortSignal.timeout(20000) });
    const result = await uploaded.json().catch(() => ({})) as { id?: string };
    if (!uploaded.ok || !result.id) return fail(502, 'Meta could not upload this attachment.');
    mediaId = result.id;
  }
  const body = { id: mediaId,
    ...(['image', 'video', 'document'].includes(definition.type) && input.caption ? { caption: input.caption } : {}),
    ...(definition.type === 'document' ? { filename: input.name } : {}),
  };
  const queued = transaction(() => {
    if (project.mode === 'demo') put(project.id, 'media', { id: mediaId, mime: input.mime, contents: input.contents });
    const message = enqueueMessage(project.id, loadContact(project.id, contactId), {
      source: 'inbox', text: input.caption || input.name, payload: { type: definition.type, [definition.type]: body },
      media: { id: mediaId, type: definition.type },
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
  body: required(1024) });
owner.post('/projects/:projectId/templates', (request, response) => {
  const project = loadProject(request);
  const value = templateSchema.parse(request.body);
  if (project.mode !== 'demo') return fail(409, 'Create live templates in WhatsApp Manager, then sync them here.');
  if (all<Template>(project.id, 'template').some(item => item.name === value.name && item.language === value.language)) return fail(409, 'This template already exists.');
  response.status(201).json(transaction(() => {
    const result = put<Template>(project.id, 'template', { ...value, id: uid(), status: 'APPROVED' });
    log(project.id, 'Demo template created', result.name, 'success');
    return result;
  }));
});
interface RemoteTemplate { id: string; name: string; language: string; category: Template['category']; status: string; parameter_format?: string;
  components: { type: string; format?: string; text?: string; buttons?: { type: string; url?: string }[] }[] }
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
      const supportsTextBody = !source.some(component =>
        (component.type === 'HEADER' && (component.format !== 'TEXT' || component.text?.includes('{{'))) ||
        (component.type === 'BUTTONS' && component.buttons?.some(button => button.type === 'URL' && button.url?.includes('{{'))));
      put<Template>(project.id, 'template', {
        id: item.id, name: item.name, language: item.language, category: item.category, body, status: item.status,
        componentFormat: item.parameter_format, supportsTextBody,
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
const campaignInput = z.object({ name: required(120), templateId: templateKey, tag: z.string().trim().max(36).default(''),
  params: stringValues.default([]), scheduledAt: z.iso.datetime().optional() });
owner.post('/projects/:projectId/campaigns', (request, response) => {
  const project = loadProject(request);
  const input = campaignInput.parse(request.body);
  const requestKey = z.uuid().optional().parse(request.get('Idempotency-Key'));
  const fingerprint = requestKey ? sha256(JSON.stringify(input)) : undefined;
  if (requestKey) {
    const prior = get<{ campaignId: string; fingerprint: string }>(project.id, 'campaign-request', requestKey);
    if (prior) {
      if (prior.fingerprint !== fingerprint) return fail(409, 'This request key already belongs to a different campaign.');
      return response.status(202).json(get<Campaign>(project.id, 'campaign', prior.campaignId));
    }
  }
  checkConnection(project);
  const template = loadTemplate(project.id, input.templateId);
  validateTemplate(template, input.params);
  const audience = all<Contact>(project.id, 'contact').filter(contact => contact.optedIn && (!input.tag || contact.tags.includes(input.tag)));
  if (!audience.length) return fail(400, 'There are no opted-in contacts in this audience.');
  if (input.params.some(value => value.includes('{{phone}}')) && audience.some(contact => !contact.phone)) {
    return fail(400, 'Some recipients have no saved phone number. Remove {{phone}} from the parameters or choose a different audience.');
  }
  const due = input.scheduledAt ? Date.parse(input.scheduledAt) : Date.now();
  if (input.scheduledAt && due < Date.now() - 10_000) return fail(400, 'Choose a send time in the future.');
  const campaign = transaction(() => {
    const result = put<Campaign>(project.id, 'campaign', {
      id: uid(), name: input.name, templateId: template.id, templateName: template.name,
      audience: input.tag || 'Opted-in contacts', total: audience.length, createdAt: now(), scheduledAt: new Date(due).toISOString(),
    });
    for (const contact of audience) {
      const parameters = input.params.map(value => contactText(value, contact));
      enqueueMessage(project.id, contact, {
        text: templatePreview(template, parameters), category: template.category, payload: validateTemplate(template, parameters),
        source: 'campaign', due, campaignId: result.id,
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
  const csv = (value: string) => '"' + value.replace(/^[\s]*[=+@-]/, match => "'" + match).replaceAll('"', '""') + '"';
  response.set('Content-Type', 'text/csv; charset=utf-8');
  response.attachment('relaydesk-activity.csv');
  response.write('Time,Event,Details,Level\r\n');
  for (const row of rows) {
    const entry = JSON.parse(String(row.data)) as Log;
    response.write([entry.time, entry.event, entry.detail, entry.level].map(csv).join(',') + '\r\n');
  }
  response.end();
});

owner.get('/projects/:projectId/settings', (request, response) => {
  const project = loadProject(request);
  const config = credentials(project.id);
  const settings: Settings = {
    phoneNumberId: config.phoneNumberId, wabaId: config.wabaId, graphVersion: config.graphVersion, verifyToken: config.verifyToken,
    hasToken: Boolean(config.accessToken), hasSecret: Boolean(config.appSecret), hasApiKey: Boolean(config.apiKeyHash),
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
const sendOtp = async (request: Request, response: Response) => {
  const project = loadProject(request);
  const input = z.object({ phone: validPhone, templateId: templateKey, params: stringValues.default([]) }).parse(request.body);
  checkConnection(project);
  const template = loadTemplate(project.id, input.templateId);
  if (template.category !== 'AUTHENTICATION') return fail(400, 'Choose an authentication template.');
  const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
  const payload = validateTemplate(template, [code, ...input.params], true);
  const requestId = uid();
  const created = Date.now();
  const expires = created + 5 * 60_000;
  const message = transaction(() => {
    const last = db.prepare('SELECT created FROM otp WHERE project=? AND phone=? ORDER BY created DESC LIMIT 1').get(project.id, input.phone) as { created: number } | undefined;
    if (last && created - last.created < 60_000) return fail(429, 'Wait 60 seconds before requesting another code.');
    const recent = db.prepare('SELECT count(*) AS total FROM otp WHERE project=? AND phone=? AND created>?').get(project.id, input.phone, created - 3600_000) as { total: number };
    if (recent.total >= 5) return fail(429, 'Too many codes were requested for this number.');
    db.prepare('UPDATE otp SET used=1 WHERE project=? AND phone=? AND used=0').run(project.id, input.phone);
    db.prepare('DELETE FROM otp WHERE project=? AND expires<?').run(project.id, created - 86400_000);
    db.prepare('INSERT INTO otp(project,id,phone,digest,created,expires) VALUES(?,?,?,?,?,?)')
      .run(project.id, requestId, input.phone, otpDigest(project.id, requestId, code), created, expires);
    const contact = contactByPhone(project.id, input.phone) || addContact(project.id, input.phone, '+' + input.phone);
    const queued = enqueueMessage(project.id, contact, { text: 'Verification code requested', source: 'otp', category: 'AUTHENTICATION', payload, otpId: requestId });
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
  response.json({ id: message.id, status: message.status, error: message.error, time: message.time });
};
owner.get('/projects/:projectId/messages/:messageId', outboundStatus);
api.get('/integrations/:projectId/messages/:messageId', requireProjectKey, outboundStatus);
api.post('/integrations/:projectId/messages', requireProjectKey, async (request, response) => {
  const project = loadProject(request);
  checkConnection(project);
  const input = z.object({ phone: validPhone, templateId: templateKey, params: stringValues.default([]),
    eventId: required(150) }).parse(request.body);
  const template = loadTemplate(project.id, input.templateId);
  if (template.category !== 'UTILITY') return fail(400, 'This integration endpoint accepts utility templates.');
  const payload = validateTemplate(template, input.params);
  const message = transaction(() => {
    const id = sha256(input.eventId);
    const prior = get<{ id: string; messageId: string }>(project.id, 'event', id);
    if (prior) return get<Message>(project.id, 'message', prior.messageId)!;
    const contact = contactByPhone(project.id, input.phone) || addContact(project.id, input.phone, '+' + input.phone);
    const sent = enqueueMessage(project.id, contact, { source: 'api', text: templatePreview(template, input.params), payload, category: template.category });
    put(project.id, 'event', { id, messageId: sent.id });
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
