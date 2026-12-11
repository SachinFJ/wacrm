import { z } from 'zod';
import { businessCategories, type BusinessProfile } from '../src/profile-model';
import type { Project } from '../src/model';
import { validateMedia } from './media';
import { graph, graphResponse, graphUrl, ProviderError } from './messaging';
import { get, put, type Credentials } from './store';

const publicWebsite = z.string().trim().max(256).pipe(z.url({ protocol: /^https?$/ }));
export const profileChanges = z.strictObject({
  phoneId: z.string().min(1).max(80),
  about: z.string().trim().max(139).optional(),
  description: z.string().trim().max(512).optional(),
  address: z.string().trim().max(256).optional(),
  email: z.string().trim().max(128).pipe(z.union([z.literal(''), z.email()])).optional(),
  websites: z.array(publicWebsite).max(2).optional(),
  vertical: z.enum(businessCategories).optional(),
  photo: z.strictObject({
    name: z.string().min(1).max(160),
    mime: z.enum(['image/jpeg', 'image/png']),
    contents: z.base64().max(7_000_000),
  }).optional(),
}).refine(({ phoneId, ...changes }) => Object.keys(changes).length > 0, 'Change at least one profile field.');

interface MetaProfile {
  about?: string;
  description?: string;
  address?: string;
  email?: string;
  websites?: string[];
  vertical?: string;
  profile_picture_url?: string;
}

interface MetaPhone {
  verified_name?: string;
  display_phone_number?: string;
  name_status?: string;
  new_display_name?: string;
  new_name_status?: string;
}

function query(config: Credentials, endpoint: string, params: Record<string, string>) {
  const url = graphUrl(config, endpoint);
  url.search = new URLSearchParams(params).toString();
  return url;
}

const profilePath = (config: Credentials) => config.phoneNumberId + '/whatsapp_business_profile';

function demoProfile(project: Project): BusinessProfile {
  return get<BusinessProfile>(project.id, 'settings', 'business-profile') || {
    phoneId: project.id, phone: '', name: project.name, about: '', description: '',
    address: '', email: '', websites: [], vertical: '',
  };
}

export async function readBusinessProfile(project: Project, config: Credentials): Promise<BusinessProfile> {
  if (project.mode === 'demo') return demoProfile(project);
  const [profile, phone] = await Promise.all([
    graph<{ data: Array<MetaProfile & { business_profile?: MetaProfile }> }>(config, query(config, profilePath(config), {
      fields: 'about,address,description,email,profile_picture_url,websites,vertical',
    })),
    graph<MetaPhone>(config, query(config, config.phoneNumberId, {
      fields: 'verified_name,display_phone_number,name_status,new_display_name,new_name_status',
    })),
  ]);
  const data = profile.data?.[0]?.business_profile || profile.data?.[0];
  if (!data || !phone.display_phone_number) throw new ProviderError('Meta did not return this WhatsApp profile.', 502);
  return {
    phoneId: config.phoneNumberId, phone: phone.display_phone_number, name: phone.verified_name || '',
    nameStatus: phone.name_status, requestedName: phone.new_display_name, requestedNameStatus: phone.new_name_status,
    about: data.about || '', description: data.description || '', address: data.address || '',
    email: data.email || '', websites: data.websites || [], vertical: data.vertical || '',
    photoUrl: data.profile_picture_url,
  };
}

async function uploadProfilePhoto(config: Credentials, photo: NonNullable<z.infer<typeof profileChanges>['photo']>, bytes: Buffer) {
  const app = await graph<{ id: string }>(config, 'app?fields=id');
  if (!/^\d+$/.test(app.id)) throw new ProviderError('Meta did not identify the app that owns this access token.', 502);
  const session = await graph<{ id: string }>(config, query(config, app.id + '/uploads', {
    file_name: photo.mime === 'image/png' ? 'profile.png' : 'profile.jpg',
    file_length: String(bytes.length), file_type: photo.mime,
  }), 'POST');
  if (!session.id?.startsWith('upload:')) throw new ProviderError('Meta did not open a profile photo upload session.', 502);
  const uploaded = await graphResponse<{ h?: string }>(await fetch(graphUrl(config, session.id), {
    method: 'POST', headers: { Authorization: 'OAuth ' + config.accessToken, file_offset: '0',
      'Content-Type': 'application/octet-stream' },
    body: Uint8Array.from(bytes), redirect: 'error', signal: AbortSignal.timeout(15000),
  }));
  if (!uploaded.h) throw new ProviderError('Meta did not return a handle for the uploaded photo.', 502);
  return uploaded.h;
}

export function profilePhotoBytes(photo: z.infer<typeof profileChanges>['photo']) {
  return photo ? validateMedia(photo).bytes : undefined;
}

export async function writeBusinessProfile(project: Project, config: Credentials, input: z.infer<typeof profileChanges>,
  bytes: Buffer | undefined, assertCurrent: () => void) {
  const { phoneId, photo, ...changes } = input;
  if (project.mode === 'demo') {
    const current = demoProfile(project);
    put(project.id, 'settings', { ...current, ...changes, id: 'business-profile',
      ...(photo ? { photoUrl: `data:${photo.mime};base64,${photo.contents}` } : {}) });
    return;
  }
  const handle = photo && bytes ? await uploadProfilePhoto(config, photo, bytes) : undefined;
  assertCurrent();
  const result = await graph<{ success?: boolean }>(config, profilePath(config), 'POST', {
    messaging_product: 'whatsapp', ...changes, ...(handle ? { profile_picture_handle: handle } : {}),
  });
  if (!result.success) throw new ProviderError('Meta did not confirm the profile update.', 502);
}

export async function requestDisplayName(project: Project, config: Credentials, name: string) {
  if (project.mode === 'demo') {
    const current = demoProfile(project);
    put(project.id, 'settings', { ...current, id: 'business-profile', name });
    return;
  }
  const result = await graph<{ success?: boolean }>(config, query(config, config.phoneNumberId, { new_display_name: name }), 'POST');
  if (!result.success) throw new ProviderError('Meta did not confirm the display name request.', 502);
}
