import { templateParameters } from '../src/model';
import type { Campaign, CampaignSummary, Contact, Flow, Message, Project, QueueHealth, Status, Step, Template, TemplateValues } from '../src/model';
import { all, consentKeywords, credentials, db, decrypt, encrypt, get, log, many, now, projectById, put, recordConsent, saveInboundContact, transaction, uid, type Credentials, type InboundContact } from './store';
import { deliverCallback, enqueueCallback, type CallbackJob } from './callbacks';
import { templateAssetForSend } from './media';

export type MetaPayload = Record<string, unknown>;
export class ProviderError extends Error {
  constructor(message: string, public status: number, public code?: number, public subcode?: number) {
    super(message);
  }
}
export function graphUrl(config: Credentials, endpoint: string) {
  return new URL(`https://graph.facebook.com/${config.graphVersion}/${endpoint}`);
}
export async function graph<T>(config: Credentials, endpoint: string | URL, method = 'GET', body?: MetaPayload) {
  const response = await fetch(typeof endpoint === 'string' ? graphUrl(config, endpoint) : endpoint, {
    method, headers: { Authorization: `Bearer ${config.accessToken}`, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(12000),
  });
  return graphResponse<T>(response);
}

export async function graphResponse<T>(response: Response) {
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    const code = Number.isInteger(payload.error?.code) ? Number(payload.error.code) : undefined;
    const subcode = Number.isInteger(payload.error?.error_subcode) ? Number(payload.error.error_subcode) : undefined;
    const detail = typeof payload.error?.message === 'string' ? payload.error.message : 'Request failed';
    throw new ProviderError(`Meta ${code || response.status}: ${detail.slice(0, 240)}`, response.status, code, subcode);
  }
  return payload as T;
}

export const withinWindow = (contact: Contact) => Boolean(contact.lastInbound && Date.now() - Date.parse(contact.lastInbound) < 24 * 3600_000);

export function contactText(text: string, contact: Contact) {
  return text.replaceAll('{{name}}', () => contact.name).replaceAll('{{phone}}', () => contact.phone ? '+' + contact.phone : '');
}
export function templatePayload(template: Template, params: string[], forOtp = false, values: TemplateValues = {}): MetaPayload {
  if (template.status !== 'APPROVED') throw new Error('Choose an approved template.');
  const names = templateParameters(template);
  if (template.category === 'AUTHENTICATION') {
    if (!forOtp) throw new Error('Authentication templates can only be sent from OTP.');
    if (names.length === 0 || params.length !== names.length || params.some(value => !value.trim())) {
      throw new Error(`Fill in all ${Math.max(0, names.length - 1)} additional authentication template parameters.`);
    }
  } else {
    if (template.supportsTextBody === false) throw new Error('This template requires media or structured parameters.');
    if (names.length !== params.length || params.some(value => !value.trim())) throw new Error('Fill in every template parameter.');
  }
  const components: MetaPayload[] = params.length ? [{
    type: 'body',
    parameters: params.map((text, index) => ({
      type: 'text', text, ...(template.componentFormat === 'NAMED' ? { parameter_name: names[index] } : {}),
    })),
  }] : [];
  if (!forOtp) {
    if (Boolean(template.mediaHeader) !== Boolean(values.mediaId)) {
      throw new Error(template.mediaHeader ? 'Upload the attachment required by this template.' : 'This template has no media header.');
    }
    if (template.mediaHeader && values.mediaId) {
      components.unshift({ type: 'header', parameters: [{ type: template.mediaHeader, [template.mediaHeader]: { id: values.mediaId } }] });
    }
    const urls = values.urlParams || [];
    if (urls.length !== (template.urlButtons?.length || 0) || urls.some(value => !value.trim() || /\s/.test(value))) {
      throw new Error('Enter the URL suffix for each dynamic button without spaces.');
    }
    template.urlButtons?.forEach((button, index) => components.push({
      type: 'button', sub_type: 'url', index: String(button.index), parameters: [{ type: 'text', text: urls[index] }],
    }));
  }
  if (forOtp) components.push({ type: 'button', sub_type: 'url', index: '0', parameters: [{ type: 'text', text: params[0] }] });
  return { type: 'template', template: { name: template.name, language: { code: template.language }, components } };
}
export function templatePreview(template: Template, params: string[]) {
  const keys = templateParameters(template);
  return template.body.replace(/{{\s*([\w]+)\s*}}/g, (value, name: string) => params[keys.indexOf(name)] ?? value);
}

interface SendData { messageId: string; phone?: string; payload: MetaPayload; otpId?: string; phoneNumberId?: string; templateMediaId?: string }
interface BotData { contactId: string; flowId: string; stepId: string; steps: Step[]; incoming: string; inboundTime: string }
interface Job { id: string; project: string; kind: 'send' | 'bot' | 'callback'; data: string; due: number; state: string; attempts: number }

function enqueue(project: string, kind: 'send' | 'bot', data: SendData | BotData, due: number, priority = 20) {
  db.prepare('INSERT INTO jobs(id,project,kind,data,due,priority,message_id) VALUES(?,?,?,?,?,?,?)')
    .run(uid(), project, kind, encrypt(JSON.stringify(data)), due, priority, 'messageId' in data ? data.messageId : null);
}

export function enqueueMessage(project: string, contact: Contact, options: {
  text: string; source: Message['source']; payload: MetaPayload; due?: number; campaignId?: string; category?: Template['category']; otpId?: string;
  media?: { id: string; type: string }; templateMediaId?: string;
}) {
  const message = put<Message>(project, 'message', {
    id: uid(), contactId: contact.id, source: options.source, text: options.text, time: now(),
    direction: 'outbound', status: 'queued', ...(options.campaignId ? { campaignId: options.campaignId } : {}),
    ...(options.category ? { category: options.category } : {}),
    ...(options.media ? { mediaId: options.media.id, mediaType: options.media.type } : {}),
  });
  const priority = { otp: 0, inbox: 10, bot: 20, api: 25, campaign: 30 };
  const phoneNumberId = projectById(project)?.mode === 'live' ? credentials(project).phoneNumberId : undefined;
  enqueue(project, 'send', {
    messageId: message.id, phone: contact.phone, payload: options.payload, otpId: options.otpId, phoneNumberId, templateMediaId: options.templateMediaId,
  },
    options.due || Date.now(), priority[options.source]);
  if (!options.campaignId) {
    put(project, 'contact', { ...contact, lastMessage: message.time, lastText: message.text });
  }
  return message;
}

const progress: Partial<Record<Status, number>> = {
  queued: 0, sending: 1, accepted: 2, sent: 3, failed: 4, uncertain: 4, delivered: 5, read: 6,
};

export function setMessageStatus(project: string, id: string, status: Status, options: { providerId?: string; error?: string; occurredAt?: string } = {}) {
  const old = get<Message>(project, 'message', id);
  if (!old || old.direction !== 'outbound' || old.status === 'cancelled') return;
  const correction = ['uncertain', 'failed'].includes(old.status) && ['sent', 'delivered', 'read'].includes(status);
  const outdated = (progress[status] ?? 0) < (progress[old.status] ?? 0) && !correction;
  const time = options.occurredAt || now();
  const times = {
    sentAt: (status === 'sent' && options.occurredAt) || old.sentAt || (['accepted', 'sent', 'delivered', 'read'].includes(status) ? time : undefined),
    deliveredAt: old.deliveredAt || (status === 'delivered' ? time : undefined),
    readAt: old.readAt || (status === 'read' ? time : undefined),
    failedAt: old.failedAt || (status === 'failed' ? time : undefined),
  };
  if (outdated) {
    if ((options.providerId && !old.providerId) || (options.occurredAt &&
      (times.sentAt !== old.sentAt || times.deliveredAt !== old.deliveredAt))) {
      put(project, 'message', { ...old, sentAt: times.sentAt, deliveredAt: times.deliveredAt, providerId: old.providerId || options.providerId });
    }
    return old;
  }
  if (old.status === status && (!options.providerId || options.providerId === old.providerId) && options.error === old.error) return old;
  const updated = put<Message>(project, 'message', {
    ...old, status, providerId: options.providerId || old.providerId, error: options.error, ...times,
  });
  log(project, `Message ${status}`, [id, old.source, options.error].filter(Boolean).join(' · '),
    status === 'failed' ? 'error' : status === 'uncertain' ? 'warning' : ['delivered', 'read'].includes(status) ? 'success' : 'info');
  if (old.status !== status && status !== 'sending') {
    enqueueCallback(project, 'message.status', {
      messageId: id, contactId: old.contactId, campaignId: old.campaignId, source: old.source, status, time, error: options.error,
    });
  }
  return updated;
}

export function campaignSummaries(project: string, campaigns: Campaign[]): CampaignSummary[] {
  const rows = db.prepare(`
    SELECT json_extract(data,'$.campaignId') AS campaign, json_extract(data,'$.status') AS status, count(*) AS total
    FROM records WHERE project=? AND kind='message' AND json_extract(data,'$.campaignId') IS NOT NULL
    GROUP BY campaign,status
  `).all(project) as { campaign: string; status: string; total: number }[];
  const groups = new Map<string, Record<string, number>>();
  for (const row of rows) {
    const counts = groups.get(row.campaign) || {};
    counts[row.status] = row.total;
    groups.set(row.campaign, counts);
  }
  return campaigns.map(campaign => {
    const counts = groups.get(campaign.id) || {};
    const pending = (counts.queued || 0) + (counts.sending || 0);
    return {
      ...campaign, counts, status: campaign.cancelledAt ? 'Cancelled' : pending
        ? (Date.parse(campaign.scheduledAt) > Date.now() ? 'Scheduled' : 'Sending')
        : (counts.failed || counts.uncertain ? 'Needs attention' : 'Completed'),
    };
  });
}

function inboxPreview(message: Message) {
  return message.mediaType ? `[${message.mediaType}]` : message.text;
}

export function receiveMessage(project: string, sender: Contact | InboundContact, providerId: string, text: string, time: string,
  media?: { id: string; type: string }) {
  if (!db.prepare('INSERT OR IGNORE INTO webhook_events(project,id) VALUES(?,?)').run(project, 'in:' + providerId).changes) return;
  const contact = 'id' in sender ? sender : saveInboundContact(project, sender);
  const message = put<Message>(project, 'message', {
    id: uid(), contactId: contact.id, text, status: 'received', direction: 'inbound', source: 'inbox', providerId, time,
    ...(media ? { mediaId: media.id, mediaType: media.type } : {}),
  }, time);
  const keyword = text.trim().replace(/[.!?]+$/, '').trim().toLowerCase();
  const keywords = consentKeywords(project);
  const optOut = keywords.optOut.includes(keyword);
  const optIn = !optOut && keywords.optIn.includes(keyword);
  const next = put<Contact>(project, 'contact', {
    ...contact, unread: contact.unread + 1,
    ...(time >= (contact.lastInbound || '') ? { lastInbound: time, archived: false } : {}),
    ...(time >= (contact.lastMessage || '') ? { lastMessage: time, lastText: inboxPreview(message) } : {}),
    ...(optOut || optIn && time >= (contact.lastInbound || '') ? { optedIn: optIn } : {}),
  });
  if (contact.optedIn !== next.optedIn) {
    recordConsent(project, next, 'keyword');
    log(project, next.optedIn ? 'Contact opted in' : 'Contact opted out', next.name, next.optedIn ? 'success' : 'warning');
  }
  log(project, 'Message received', `${message.id} · ${next.name}`, 'success');
  enqueueCallback(project, 'message.inbound', { messageId: message.id, contactId: next.id, phone: next.phone, text, mediaType: media?.type, time });
  if (next.botPaused || time !== next.lastInbound || optOut || optIn) return message;
  const rules = all<Flow>(project, 'flow').filter(flow => flow.enabled && flow.published?.steps.length);
  const normalized = text.trim().toLowerCase();
  const flow = rules.find(item => item.published!.keyword.trim() !== '*' && normalized.includes(item.published!.keyword.trim().toLowerCase()))
    || rules.find(item => item.published!.keyword.trim() === '*');
  if (flow?.published) {
    const { steps } = flow.published;
    enqueue(project, 'bot', { contactId: next.id, flowId: flow.id, steps, stepId: steps[0].id, incoming: text, inboundTime: time }, Date.now());
    log(project, 'Bot triggered', `${flow.name} · ${next.name}`, 'info');
  }
  return message;
}

export function deliveryEvent(project: string, providerId: string, callbackId: string, status: string, timestamp: string, error?: string) {
  if (!(status === 'sent' || status === 'delivered' || status === 'read' || status === 'failed')) return;
  const match = (callbackId && get<Message>(project, 'message', callbackId)) ||
    many<Message>(db.prepare("SELECT data FROM records WHERE project=? AND kind='message' AND json_extract(data,'$.providerId')=? LIMIT 1").all(project, providerId))[0];
  if (!match || (match.providerId && providerId !== match.providerId)) return;
  if (!db.prepare('INSERT OR IGNORE INTO webhook_events(project,id) VALUES(?,?)').run(project, [providerId, status, timestamp].join(':')).changes) return;
  const ms = /^\d{1,11}$/.test(timestamp) ? Number(timestamp) * 1000 : Number.NaN;
  setMessageStatus(project, match.id, status, { providerId, error, occurredAt: Number.isFinite(ms) ? new Date(ms).toISOString() : undefined });
}

function runBot(project: string, data: BotData) {
  const contact = get<Contact>(project, 'contact', data.contactId);
  const flow = get<Flow>(project, 'flow', data.flowId);
  const index = data.steps.findIndex(step => step.id === data.stepId);
  if (!contact || !flow?.enabled || contact.botPaused || index < 0) return;
  const step = data.steps[index];
  let nextId = step.next || data.steps[index + 1]?.id;
  let due = Date.now();
  if (step.type === 'condition') {
    if (!data.incoming.toLowerCase().includes(step.value.toLowerCase())) nextId = step.otherwise || '';
  } else if (step.type === 'wait') {
    due += Number(step.value) * 60_000;
  } else if (step.type === 'handoff') {
    put(project, 'contact', { ...contact, botPaused: true });
    log(project, 'Bot handed off', `${flow.name} · ${contact.name}`, 'info');
    return;
  } else if (step.type === 'tag') {
    put(project, 'contact', { ...contact, tags: [...new Set([...contact.tags, step.value])] });
  } else if (step.type === 'reply') {
    if (!withinWindow(contact)) {
      log(project, 'Bot reply skipped', `${flow.name} · Customer service window expired`, 'warning');
    } else {
      const body = contactText(step.value, contact);
      enqueueMessage(project, contact, { text: body, source: 'bot', payload: { type: 'text', text: { body } } });
    }
  } else if (step.type === 'template') {
    const [id, ...parameters] = step.value.split('|');
    const template = get<Template>(project, 'template', id);
    if (!template) throw new Error('Bot template no longer exists.');
    if (template.category === 'MARKETING' && !contact.optedIn) {
      log(project, 'Bot template skipped', `${flow.name} · Contact has not opted in`, 'warning');
    } else {
      const values = parameters.map(value => contactText(value, contact));
      enqueueMessage(project, contact, {
        text: templatePreview(template, values), source: 'bot', category: template.category, payload: templatePayload(template, values),
      });
    }
  }
  if (nextId && data.steps.findIndex(candidate => candidate.id === nextId) > index) {
    enqueue(project, 'bot', { ...data, stepId: nextId }, due);
  }
}

const removeJob = (id: string) => db.prepare('DELETE FROM jobs WHERE id=?').run(id);
function finishJob(job: Job, data: SendData, status: Status, options: { providerId?: string; error?: string } = {}) {
  transaction(() => {
    setMessageStatus(job.project, data.messageId, status, options);
    removeJob(job.id);
  });
}

function messageWhenSent(project: string, contact: Contact, message: Message) {
  if (!contact.lastMessage || contact.lastMessage <= message.time || message.source === 'campaign') {
    const activity = now();
    if (activity >= (contact.lastMessage || '')) {
      put(project, 'contact', { ...contact, lastMessage: activity, lastText: message.text });
    }
  }
}

async function sendJob(job: Job, project: Project, data: SendData) {
  const message = get<Message>(project.id, 'message', data.messageId);
  const contact = message && get<Contact>(project.id, 'contact', message.contactId);
  if (!message || !contact || message.status === 'cancelled') return removeJob(job.id);
  if ((message.category === 'MARKETING' || message.source === 'campaign') && !contact.optedIn) return finishJob(job, data, 'failed', { error: 'Contact opted out before send.' });
  if (data.payload.type !== 'template' && project.mode === 'live' && !withinWindow(contact)) {
    return finishJob(job, data, 'failed', { error: 'Customer service window expired. Send an approved template.' });
  }
  if (message.source === 'otp') {
    const valid = data.otpId && db.prepare('SELECT 1 FROM otp WHERE project=? AND id=? AND used=0 AND expires>?').get(project.id, data.otpId, Date.now());
    if (!valid) return finishJob(job, data, 'failed', { error: 'OTP expired or was replaced before send.' });
  }
  if (project.mode === 'demo') {
    transaction(() => {
      setMessageStatus(project.id, message.id, 'delivered', { providerId: 'demo-' + message.id });
      messageWhenSent(project.id, contact, message);
      removeJob(job.id);
    });
    return;
  }
  const config = credentials(project.id);
  if (data.phoneNumberId && config.phoneNumberId !== data.phoneNumberId) {
    return finishJob(job, data, 'failed', { error: 'The WhatsApp number assigned to this project has changed.' });
  }
  if (!project.connected || !config.accessToken) return finishJob(job, data, 'failed', { error: 'Connect and verify WhatsApp in Settings.' });
  const phone = data.phone && contact.phone === data.phone ? data.phone : undefined;
  const whatsappUserId = !phone && message.source !== 'otp' && message.source !== 'api' ? contact.whatsappUserId : undefined;
  if (!phone && !whatsappUserId) return finishJob(job, data, 'failed', { error: 'The recipient address is unavailable or has changed.' });
  let payload = data.payload;
  if (data.templateMediaId) {
    try {
      const asset = await templateAssetForSend(project, data.templateMediaId);
      const template = payload.template as { components: MetaPayload[] };
      const header = { type: 'header', parameters: [{ type: asset.kind, [asset.kind]: {
        id: asset.providerId, ...(asset.kind === 'document' ? { filename: asset.name } : {}),
      } }] };
      payload = { ...payload, template: { ...template, components: [header, ...template.components.filter(item => item.type !== 'header')] } };
    } catch {
      return finishJob(job, data, 'failed', { error: 'Meta could not upload the template attachment.' });
    }
    const latest = get<Contact>(project.id, 'contact', contact.id);
    if (!latest || (message.category === 'MARKETING' || message.source === 'campaign') && !latest.optedIn ||
        credentials(project.id).phoneNumberId !== config.phoneNumberId || latest.phone !== contact.phone ||
        latest.whatsappUserId !== contact.whatsappUserId) {
      return finishJob(job, data, 'failed', { error: 'Recipient consent, address or sender changed during the attachment upload.' });
    }
  }
  setMessageStatus(project.id, message.id, 'sending');
  try {
    const result = await graph<{ messages?: { id: string }[] }>(config, config.phoneNumberId + '/messages', 'POST', {
      ...payload, ...(phone ? { to: phone } : { recipient: whatsappUserId }),
      messaging_product: 'whatsapp', biz_opaque_callback_data: message.id,
    });
    const providerId = result.messages?.[0]?.id;
    if (!providerId) return finishJob(job, data, 'uncertain', { error: 'Meta did not return a message ID.' });
    transaction(() => {
      setMessageStatus(project.id, message.id, 'accepted', { providerId });
      const current = get<Contact>(project.id, 'contact', contact.id);
      if (current) messageWhenSent(project.id, current, message);
      removeJob(job.id);
    });
  } catch (error) {
    if (error instanceof ProviderError && error.status === 429 && job.attempts < 4) {
      transaction(() => {
        db.prepare("UPDATE jobs SET state='pending',due=?,started_at=NULL WHERE id=?").run(Date.now() + 30_000 * job.attempts, job.id);
        const current = get<Message>(project.id, 'message', message.id);
        if (current?.status === 'sending') put(project.id, 'message', { ...current, status: 'queued' });
        log(project.id, 'Send rate limited', message.id, 'warning');
      });
      return;
    }
    const rejected = error instanceof ProviderError && error.status >= 400 && error.status < 500;
    const detail = message.source === 'otp'
      ? (error instanceof ProviderError ? `Meta rejected or interrupted the OTP request (HTTP ${error.status}${error.code ? `, code ${error.code}` : ''}${error.subcode ? `, subcode ${error.subcode}` : ''}).` : 'Network error while sending OTP.')
      : (error instanceof ProviderError ? error.message : 'Network error while contacting Meta.');
    finishJob(job, data, rejected ? 'failed' : 'uncertain', { error: detail });
  }
}

export const queueMode = process.env.CRM_QUEUE_MODE === 'cron' ? 'cron' : 'continuous';

export function queueHealth(project: string): QueueHealth {
  const pending = db.prepare(`SELECT count(*) AS pending, count(CASE WHEN due<=? THEN 1 END) AS due, min(due) AS oldest
    FROM jobs WHERE project=? AND state='pending'`).get(Date.now(), project) as { pending: number; due: number; oldest: number | null };
  const run = db.prepare("SELECT value FROM app_settings WHERE key='last_queue_run'").get() as { value: string } | undefined;
  const webhook = get<{ time: string }>(project, 'settings', 'last-webhook');
  return { mode: queueMode, pending: pending.pending, due: pending.due,
    ...(pending.due && pending.oldest ? { oldestDueAt: new Date(pending.oldest).toISOString() } : {}),
    ...(run ? JSON.parse(run.value) as Pick<QueueHealth, 'lastRunAt' | 'lastRunProcessed'> : {}), lastWebhookAt: webhook?.time };
}

function recoverInterrupted() {
  const deadline = Date.now() - 120_000;
  const stale = "FROM jobs WHERE state='running' AND (started_at IS NULL OR started_at <= ?)";
  if (!db.prepare(`SELECT 1 ${stale} LIMIT 1`).get(deadline)) return;
  transaction(() => {
    const interrupted = db.prepare(`SELECT * ${stale}`).all(deadline) as unknown as Job[];
    for (const job of interrupted) {
      if (job.kind === 'send') {
        const data = JSON.parse(decrypt(job.data)) as SendData;
        setMessageStatus(job.project, data.messageId, 'uncertain', { error: 'The send was interrupted. Await a delivery event.' });
        removeJob(job.id);
      } else {
        db.prepare("UPDATE jobs SET state='pending',started_at=NULL WHERE id=?").run(job.id);
      }
    }
  });
}

async function runJob(job: Job) {
  const project = projectById(job.project);
  if (!project) return removeJob(job.id);
  let data: SendData | BotData | CallbackJob | undefined;
  try {
    data = JSON.parse(decrypt(job.data)) as SendData | BotData | CallbackJob;
    if (job.kind === 'send') await sendJob(job, project, data as SendData);
    else if (job.kind === 'callback') await deliverCallback(project.id, job.id, job.attempts, data as CallbackJob);
    else transaction(() => { runBot(project.id, data as BotData); removeJob(job.id); });
  } catch (error) {
    if (job.kind === 'send' && data && 'messageId' in data) {
      finishJob(job, data, 'uncertain', { error: 'Internal error during send.' });
    } else {
      transaction(() => {
        log(project.id, 'Queue job failed', job.kind === 'bot' && error instanceof Error ? error.message : 'The send job could not be read.', 'error');
        removeJob(job.id);
      });
    }
  }
}

export async function dispatchNow(project: string, messageId: string) {
  if (queueMode !== 'cron') return;
  const time = Date.now();
  const job = db.prepare(`UPDATE jobs SET state='running',attempts=attempts+1,started_at=?
    WHERE id=(SELECT id FROM jobs WHERE project=? AND kind='send' AND message_id=? AND state='pending' AND due<=? LIMIT 1)
    RETURNING *`).get(time, project, messageId, time) as unknown as Job | undefined;
  if (job) await runJob(job);
}

export async function runQueue() {
  recoverInterrupted();
  const deadline = Date.now() + 40_000;
  let processed = 0;
  while (processed < 25 && Date.now() < deadline) {
    const time = Date.now();
    const job = db.prepare(`UPDATE jobs SET state='running',attempts=attempts+1,started_at=?
      WHERE id=(SELECT id FROM jobs WHERE state='pending' AND due<=? ORDER BY priority,due,rowid LIMIT 1)
      RETURNING *`).get(time, time) as unknown as Job | undefined;
    if (!job) break;
    await runJob(job);
    processed++;
  }
  if (queueMode === 'cron') db.prepare("INSERT OR REPLACE INTO app_settings(key,value) VALUES('last_queue_run',?)")
    .run(JSON.stringify({ lastRunAt: now(), lastRunProcessed: processed }));
  return processed;
}

export function startWorker() {
  let busy = false;
  const tick = async () => {
    if (busy) return;
    busy = true;
    try {
      await runQueue();
    } catch (error) {
      console.error('Queue iteration failed:', error instanceof Error ? error.message : error);
    } finally {
      busy = false;
    }
  };
  return setInterval(() => void tick(), 250).unref();
}
