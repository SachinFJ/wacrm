import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { resolve } from 'node:path';
import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import type { ConsentEvent, ConsentKeywords, Contact, Log, Project } from '../src/model';

export const demo = process.env.CRM_DEMO === '1';
const dataDir = resolve(process.env.CRM_DATA_DIR || (process.env.CRM_QUEUE_MODE === 'cron' ? resolve(homedir(), '.relaydesk') : 'data'));
mkdirSync(dataDir, { recursive: true, mode: 0o700 });
const keyPath = resolve(dataDir, 'master.key');
let secretKey: Buffer;
if (process.env.CRM_MASTER_KEY) {
  secretKey = Buffer.from(process.env.CRM_MASTER_KEY, 'hex');
} else {
  try {
    writeFileSync(keyPath, randomBytes(32).toString('hex'), { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  secretKey = Buffer.from(readFileSync(keyPath, 'utf8').trim(), 'hex');
}
if (secretKey.length !== 32) throw new Error('CRM_MASTER_KEY must be a 64-character hexadecimal key.');
export const key = secretKey;
export const db = new DatabaseSync(resolve(dataDir, 'relaydesk.sqlite'));
db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA foreign_keys = ON;
  PRAGMA busy_timeout = 5000;
  CREATE TABLE IF NOT EXISTS app_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS sessions (token TEXT PRIMARY KEY, expires INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS owner_login_challenges (
    token_hash TEXT PRIMARY KEY, code_hash TEXT NOT NULL, code_expires INTEGER NOT NULL,
    expires INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, last_send INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS owner_login_sends (id TEXT PRIMARY KEY, time INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS projects (id TEXT PRIMARY KEY, data TEXT NOT NULL, created TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS credentials (project TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE, data TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS records (
    project TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    kind TEXT NOT NULL,
    id TEXT NOT NULL,
    data TEXT NOT NULL,
    created TEXT NOT NULL,
    PRIMARY KEY(project, kind, id)
  );
  CREATE INDEX IF NOT EXISTS record_date ON records(project, kind, created DESC);
  CREATE UNIQUE INDEX IF NOT EXISTS contact_phone ON records(project, json_extract(data,'$.phone')) WHERE kind='contact';
  CREATE UNIQUE INDEX IF NOT EXISTS contact_whatsapp_user ON records(project, json_extract(data,'$.whatsappUserId')) WHERE kind='contact';
  CREATE INDEX IF NOT EXISTS message_contact ON records(project, json_extract(data,'$.contactId'), created) WHERE kind='message';
  CREATE INDEX IF NOT EXISTS message_provider ON records(project, json_extract(data,'$.providerId')) WHERE kind='message';
  CREATE INDEX IF NOT EXISTS message_campaign ON records(project, json_extract(data,'$.campaignId')) WHERE kind='message';
  CREATE TABLE IF NOT EXISTS jobs (
    id TEXT PRIMARY KEY, project TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    kind TEXT NOT NULL, data TEXT NOT NULL, due INTEGER NOT NULL, state TEXT NOT NULL DEFAULT 'pending', attempts INTEGER NOT NULL DEFAULT 0, priority INTEGER NOT NULL DEFAULT 25,
    message_id TEXT, started_at INTEGER
  );
  CREATE INDEX IF NOT EXISTS jobs_due ON jobs(state, due);
  CREATE TABLE IF NOT EXISTS webhook_events (
    project TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE, id TEXT NOT NULL,
    PRIMARY KEY(project,id)
  );
  CREATE TABLE IF NOT EXISTS otp (
    project TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    id TEXT NOT NULL, phone TEXT NOT NULL, digest TEXT NOT NULL,
    created INTEGER NOT NULL, expires INTEGER NOT NULL, tries INTEGER NOT NULL DEFAULT 0,
    used INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(project,id)
  );
  CREATE INDEX IF NOT EXISTS otp_phone ON otp(project,phone,created DESC);
`);

if (!db.prepare("SELECT 1 FROM pragma_table_info('jobs') WHERE name='priority'").get()) {
  db.exec('ALTER TABLE jobs ADD COLUMN priority INTEGER NOT NULL DEFAULT 25');
}
if (!db.prepare("SELECT 1 FROM pragma_table_info('jobs') WHERE name='message_id'").get()) {
  transaction(() => {
    db.exec('ALTER TABLE jobs ADD COLUMN message_id TEXT');
    const rows = db.prepare("SELECT id,data FROM jobs WHERE kind='send'").all() as { id: string; data: string }[];
    const update = db.prepare('UPDATE jobs SET message_id=? WHERE id=?');
    for (const row of rows) {
      const job = JSON.parse(decrypt(row.data)) as { messageId: string };
      update.run(job.messageId, row.id);
    }
  });
}
db.exec("CREATE INDEX IF NOT EXISTS jobs_message ON jobs(project, message_id) WHERE kind='send'");
if (!db.prepare("SELECT 1 FROM pragma_table_info('jobs') WHERE name='started_at'").get()) {
  transaction(() => {
    if (!db.prepare("SELECT 1 FROM pragma_table_info('jobs') WHERE name='started_at'").get()) {
      db.exec('ALTER TABLE jobs ADD COLUMN started_at INTEGER');
    }
  });
}

const mode = demo ? 'demo' : 'live';
const storedMode = db.prepare("SELECT value FROM app_settings WHERE key='workspace_mode'").get() as { value: string } | undefined;
const inconsistentProject = db.prepare("SELECT 1 FROM projects WHERE json_extract(data,'$.mode') != ? LIMIT 1").get(mode);
const ownerInDemo = demo && db.prepare("SELECT 1 FROM app_settings WHERE key='owner_password'").get();
if ((storedMode && storedMode.value !== mode) || inconsistentProject || ownerInDemo) {
  throw new Error('The data directory belongs to a different workspace mode. Use a separate CRM_DATA_DIR.');
}
db.prepare("INSERT OR IGNORE INTO app_settings(key,value) VALUES('workspace_mode',?)").run(mode);

export const uid = randomUUID;
export const now = () => new Date().toISOString();
export const sha256 = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
export const token = (size = 24) => randomBytes(size).toString('hex');

type Row = { data: string };
export function decode<T>(row: unknown): T | undefined {
  return row ? JSON.parse((row as Row).data) as T : undefined;
}
export function many<T>(rows: unknown[]): T[] {
  return rows.map(row => decode<T>(row)!);
}
export function transaction<T>(work: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = work();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function get<T>(project: string, kind: string, id: string): T | undefined {
  return decode<T>(db.prepare('SELECT data FROM records WHERE project=? AND kind=? AND id=?').get(project, kind, id));
}
export function all<T>(project: string, kind: string, limit = -1): T[] {
  return many<T>(db.prepare('SELECT data FROM records WHERE project=? AND kind=? ORDER BY created DESC,rowid DESC LIMIT ?').all(project, kind, limit));
}
export function put<T extends { id: string }>(project: string, kind: string, record: T, date = now()): T {
  db.prepare(`
    INSERT INTO records(project,kind,id,data,created) VALUES(?,?,?,?,?)
    ON CONFLICT(project,kind,id) DO UPDATE SET data=excluded.data
  `).run(project, kind, record.id, JSON.stringify(record), date);
  return record;
}
export function log(project: string, event: string, detail: string, level: Log['level'] = 'info') {
  const entry = { id: uid(), event, detail, level, time: now() };
  return put(project, 'log', entry, entry.time);
}
export function projectById(id: string) {
  return decode<Project>(db.prepare('SELECT data FROM projects WHERE id=?').get(id));
}
export function projects() {
  return many<Project>(db.prepare('SELECT data FROM projects ORDER BY created ASC,rowid ASC').all());
}
export function saveProject(project: Project) {
  db.prepare(`INSERT INTO projects(id,data,created) VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data`)
    .run(project.id, JSON.stringify(project), project.created);
  return project;
}

export function encrypt(value: string) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  return Buffer.concat([iv, cipher.update(value), cipher.final(), cipher.getAuthTag()]).toString('base64');
}
export function decrypt(value: string) {
  const packed = Buffer.from(value, 'base64');
  const decipher = createDecipheriv('aes-256-gcm', key, packed.subarray(0, 12));
  decipher.setAuthTag(packed.subarray(-16));
  return Buffer.concat([decipher.update(packed.subarray(12, -16)), decipher.final()]).toString('utf8');
}
export interface Credentials {
  phoneNumberId: string;
  wabaId: string;
  graphVersion: string;
  verifyToken: string;
  accessToken?: string;
  appSecret?: string;
  apiKeyHash?: string;
  callbackUrl?: string;
  callbackSecret?: string;
}
export function credentials(project: string): Credentials {
  const row = db.prepare('SELECT data FROM credentials WHERE project=?').get(project) as Row | undefined;
  return row ? JSON.parse(decrypt(row.data)) as Credentials : {
    phoneNumberId: '', wabaId: '', graphVersion: 'v24.0', verifyToken: '',
  };
}
export function saveCredentials(project: string, value: Credentials) {
  db.prepare(`INSERT INTO credentials(project,data) VALUES(?,?) ON CONFLICT(project) DO UPDATE SET data=excluded.data`)
    .run(project, encrypt(JSON.stringify(value)));
}
export function contactByPhone(project: string, phone: string) {
  return decode<Contact>(db.prepare("SELECT data FROM records WHERE project=? AND kind='contact' AND json_extract(data,'$.phone')=?").get(project, phone));
}
export function recordConsent(project: string, contact: Contact, source: ConsentEvent['source']) {
  const time = now();
  put<ConsentEvent>(project, 'consent', {
    id: uid(), contactId: contact.id, name: contact.name, optedIn: contact.optedIn, source, time,
  }, time);
}
export function consentKeywords(project: string): ConsentKeywords {
  return get<ConsentKeywords>(project, 'settings', 'consent') || { optIn: [], optOut: ['stop', 'unsubscribe', 'opt out'] };
}
export function addContact(project: string, phone: string, name: string,
  initial?: Partial<Pick<Contact, 'tags' | 'optedIn'>>, source: ConsentEvent['source'] = 'owner') {
  const contact = put<Contact>(project, 'contact', { id: uid(), phone, name, unread: 0, tags: [], optedIn: false, ...initial });
  if (contact.optedIn) recordConsent(project, contact, source);
  return contact;
}

export type InboundContact = Pick<Contact, 'phone' | 'whatsappUserId' | 'whatsappUsername' | 'name'>;

export function saveInboundContact(project: string, sender: InboundContact) {
  const byPhone = sender.phone ? contactByPhone(project, sender.phone) : undefined;
  const byUser = sender.whatsappUserId ? decode<Contact>(db.prepare(`
    SELECT data FROM records WHERE project=? AND kind='contact' AND json_extract(data,'$.whatsappUserId')=?
  `).get(project, sender.whatsappUserId)) : undefined;
  const conflictingPhone = byPhone?.whatsappUserId && sender.whatsappUserId && byPhone.whatsappUserId !== sender.whatsappUserId;
  const phoneContact = conflictingPhone ? undefined : byPhone;
  const existing = phoneContact || byUser;
  const contact: Contact = {
    id: existing?.id || uid(), unread: 0, tags: [], optedIn: false, name: sender.name,
    ...existing,
    phone: (conflictingPhone ? undefined : sender.phone) || existing?.phone,
    whatsappUserId: sender.whatsappUserId || existing?.whatsappUserId,
    whatsappUsername: sender.whatsappUsername || existing?.whatsappUsername,
  };
  if (phoneContact && byUser && phoneContact.id !== byUser.id) {
    const newer = (phoneContact.lastMessage || '') >= (byUser.lastMessage || '') ? phoneContact : byUser;
    db.prepare(`
      UPDATE records SET data=json_set(data,'$.contactId',?)
      WHERE project=? AND kind='message' AND json_extract(data,'$.contactId')=?
    `).run(contact.id, project, byUser.id);
    db.prepare(`
      WITH ranked AS (
        SELECT id, row_number() OVER (PARTITION BY json_extract(data,'$.campaignId')
          ORDER BY CASE json_extract(data,'$.status') WHEN 'failed' THEN 3 WHEN 'cancelled' THEN 3 WHEN 'queued' THEN 2 ELSE 1 END, created, id) AS position
        FROM records WHERE project=? AND kind='message' AND json_extract(data,'$.contactId')=?
          AND json_extract(data,'$.campaignId') IS NOT NULL
      )
      UPDATE records SET data=json_set(data,'$.status','cancelled','$.error','Duplicate recipient after contact histories were linked.')
      WHERE project=? AND kind='message' AND json_extract(data,'$.status')='queued'
        AND id IN (SELECT id FROM ranked WHERE position>1)
    `).run(project, contact.id, project);
    db.prepare("DELETE FROM records WHERE project=? AND kind='contact' AND id=?").run(project, byUser.id);
    contact.unread += byUser.unread;
    contact.tags = [...new Set([...contact.tags, ...byUser.tags])];
    contact.optedIn = phoneContact.optedIn && byUser.optedIn;
    if (contact.optedIn !== phoneContact.optedIn) recordConsent(project, contact, 'merge');
    contact.botPaused = phoneContact.botPaused || byUser.botPaused;
    contact.archived = Boolean(phoneContact.archived && byUser.archived);
    contact.notes = [phoneContact.notes, byUser.notes].filter(Boolean).filter((note, index, notes) => notes.indexOf(note) === index).join('\n').slice(0, 3000);
    contact.lastInbound = (phoneContact.lastInbound || '') >= (byUser.lastInbound || '') ? phoneContact.lastInbound : byUser.lastInbound;
    contact.lastMessage = newer.lastMessage;
    contact.lastText = newer.lastText;
    log(project, 'WhatsApp contact histories linked', contact.name);
  }
  return put(project, 'contact', contact);
}
export const phoneNumber = (input: string) => input.trim().replace(/[+()\s.-]/g, '');

export function createProject(name: string, description: string): Project {
  return transaction(() => {
    const project = saveProject({ id: uid(), name, description, created: now(), mode: demo ? 'demo' : 'live', connected: false });
    saveCredentials(project.id, { phoneNumberId: '', wabaId: '', verifyToken: token(16), graphVersion: 'v24.0' });
    log(project.id, 'Project created', project.name, 'success');
    return project;
  });
}
