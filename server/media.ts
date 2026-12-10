import type { Project, TemplateMedia } from '../src/model';
import { graphUrl } from './messaging';
import { credentials, decrypt, get, put, uid } from './store';

const types = {
  'image/jpeg': { type: 'image', extensions: ['jpg', 'jpeg'], valid: (b: Buffer) => b[0] === 255 && b[1] === 216 },
  'image/png': { type: 'image', extensions: ['png'], valid: (b: Buffer) => b.subarray(0, 8).toString('hex') === '89504e470d0a1a0a' },
  'application/pdf': { type: 'document', extensions: ['pdf'], valid: (b: Buffer) => b.toString('latin1', 0, 5) === '%PDF-' },
  'video/mp4': { type: 'video', extensions: ['mp4'], valid: (b: Buffer) => b.toString('latin1', 4, 8) === 'ftyp' },
  'audio/mpeg': { type: 'audio', extensions: ['mp3'], valid: (b: Buffer) => b.toString('latin1', 0, 3) === 'ID3' || (b[0] === 255 && (b[1] & 224) === 224) },
  'audio/ogg': { type: 'audio', extensions: ['ogg', 'opus'], valid: (b: Buffer) => b.toString('latin1', 0, 4) === 'OggS' },
} as const;

export interface MediaInput { name: string; mime: string; contents: string }
export interface TemplateAsset extends MediaInput {
  id: string;
  kind: TemplateMedia;
  providerId?: string;
  senderId?: string;
  uploadedAt?: number;
}

export function validateMedia(input: MediaInput) {
  const definition = types[input.mime as keyof typeof types];
  const extension = input.name.split('.').at(-1)?.toLowerCase();
  if (!definition || !extension || !(definition.extensions as readonly string[]).includes(extension)) {
    throw new Error('Choose a JPG, PNG, PDF, MP4, MP3 or OGG file.');
  }
  const bytes = Buffer.from(input.contents, 'base64');
  if (!bytes.length || bytes.length > 5 * 1024 * 1024) throw new Error('Attachments must be between 1 byte and 5 MB.');
  if (!definition.valid(bytes)) throw new Error('The file does not match its declared media type.');
  return { bytes, type: definition.type };
}

export async function uploadWhatsAppMedia(project: Project, input: MediaInput, bytes: Buffer) {
  if (project.mode === 'demo') return 'demo-' + uid();
  const config = credentials(project.id);
  const form = new FormData();
  form.append('messaging_product', 'whatsapp');
  form.append('type', input.mime);
  form.append('file', new Blob([Uint8Array.from(bytes)], { type: input.mime }), input.name);
  const response = await fetch(graphUrl(config, config.phoneNumberId + '/media'), { method: 'POST',
    headers: { Authorization: 'Bearer ' + config.accessToken }, body: form, signal: AbortSignal.timeout(12000) });
  const result = await response.json().catch(() => ({})) as { id?: string };
  if (!response.ok || !result.id || !/^\d+$/.test(result.id)) throw new Error('Meta could not upload this attachment.');
  return result.id;
}

export async function templateAssetForSend(project: Project, id: string) {
  const asset = get<TemplateAsset>(project.id, 'template-asset', id);
  if (!asset) throw new Error('The template attachment could not be found.');
  const config = credentials(project.id);
  if (asset.providerId && asset.senderId === config.phoneNumberId && Date.now() - (asset.uploadedAt || 0) < 25 * 86400_000) {
    return { ...asset, providerId: asset.providerId };
  }
  const providerId = await uploadWhatsAppMedia(project, asset, Buffer.from(decrypt(asset.contents), 'base64'));
  const updated = { ...asset, providerId, senderId: config.phoneNumberId, uploadedAt: Date.now() };
  put(project.id, 'template-asset', updated);
  return updated;
}
