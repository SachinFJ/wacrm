export interface Project {
  id: string;
  name: string;
  description: string;
  mode: 'demo' | 'live';
  connected: boolean;
  created: string;
}

export interface Contact {
  id: string;
  name: string;
  phone?: string;
  whatsappUserId?: string;
  whatsappUsername?: string;
  optedIn: boolean;
  tags: string[];
  unread: number;
  lastInbound?: string;
  lastMessage?: string;
  lastText?: string;
  botPaused?: boolean;
  archived?: boolean;
  notes?: string;
}

export interface ConsentEvent {
  id: string;
  contactId: string;
  name: string;
  optedIn: boolean;
  source: 'owner' | 'import' | 'keyword' | 'merge';
  time: string;
}

export interface QuickReply {
  id: string;
  name: string;
  text: string;
}

export interface ConsentKeywords {
  optIn: string[];
  optOut: string[];
}

export const contactAddress = (contact: Contact) => contact.phone ? '+' + contact.phone
  : contact.whatsappUsername ? '@' + contact.whatsappUsername : contact.whatsappUserId || '';

export type Category = 'MARKETING' | 'UTILITY' | 'AUTHENTICATION';
export type Status = 'queued' | 'sending' | 'accepted' | 'sent' | 'delivered' | 'read' | 'failed' | 'uncertain' | 'received' | 'cancelled';
export type TemplateMedia = 'image' | 'video' | 'document';

export interface TemplateValues {
  mediaId?: string;
  urlParams?: string[];
}

export interface Template {
  id: string;
  name: string;
  language: string;
  category: Category;
  body: string;
  status: string;
  componentFormat?: string;
  supportsTextBody?: boolean;
  mediaHeader?: TemplateMedia;
  urlButtons?: { index: number; text: string; url: string }[];
}

export function templateParameters(template: Template) {
  return [...new Set([...template.body.matchAll(/{{\s*([\w]+)\s*}}/g)].map(match => match[1]))];
}

export interface Message {
  id: string;
  contactId: string;
  direction: 'outbound' | 'inbound';
  text: string;
  status: Status;
  source: 'inbox' | 'campaign' | 'otp' | 'bot' | 'api';
  time: string;
  sentAt?: string;
  deliveredAt?: string;
  readAt?: string;
  failedAt?: string;
  providerId?: string;
  campaignId?: string;
  error?: string;
  category?: Category;
  mediaId?: string;
  mediaType?: string;
}

export interface Campaign {
  id: string;
  name: string;
  templateId: string;
  templateName: string;
  audience: string;
  scheduledAt: string;
  createdAt: string;
  total: number;
  cancelledAt?: string;
  timezone?: string;
}

export interface CampaignSummary extends Campaign {
  counts: Record<string, number>;
  status: 'Scheduled' | 'Sending' | 'Completed' | 'Needs attention' | 'Cancelled';
}

export interface CampaignAudienceInput {
  tag?: string;
  tags?: string[];
  phones?: string[];
}

export type AudienceReason = 'eligible' | 'duplicate' | 'opted_out' | 'unknown' | 'invalid' | 'unreachable';

export interface CampaignAudience {
  rows: { name?: string; address: string; reason: AudienceReason }[];
  total: number;
  counts: Partial<Record<AudienceReason, number>>;
  revision: string;
}

export interface QueueHealth {
  mode: 'continuous' | 'cron';
  pending: number;
  due: number;
  oldestDueAt?: string;
  lastRunAt?: string;
  lastRunProcessed?: number;
  lastWebhookAt?: string;
}

export interface OtpProfile {
  templateId: string;
  params: string[];
}

export interface OtpHistory {
  id: string;
  messageId: string;
  templateId: string;
  phone: string;
  created: string;
  expiresAt: string;
  status: 'pending' | 'verified' | 'expired' | 'locked' | 'replaced';
  verifiedAt?: string;
  delivery?: Status;
  error?: string;
}

export type StepType = 'reply' | 'template' | 'wait' | 'tag' | 'handoff' | 'condition';

export interface Step {
  id: string;
  type: StepType;
  value: string;
  next?: string;
  otherwise?: string;
}

export interface Flow {
  id: string;
  name: string;
  keyword: string;
  enabled: boolean;
  steps: Step[];
  published?: { keyword: string; steps: Step[] };
}

export interface Log {
  id: string;
  time: string;
  event: string;
  detail: string;
  level: 'info' | 'success' | 'warning' | 'error';
}

export interface AnalystDay {
  date: string;
  sent: number;
  received: number;
}

export interface ProjectData {
  project: Project;
  contacts: Contact[];
  templates: Template[];
  campaigns: CampaignSummary[];
  flows: Flow[];
  logs: Log[];
  queue: QueueHealth;
  series: AnalystDay[];
  stats: { sent: number; received: number; read: number; failed: number; delivered: number; contacts: number; activeBots: number };
}

export interface Settings {
  phoneNumberId: string;
  wabaId: string;
  graphVersion: string;
  verifyToken: string;
  hasToken: boolean;
  hasSecret: boolean;
  hasApiKey: boolean;
  callbackUrl?: string;
}
