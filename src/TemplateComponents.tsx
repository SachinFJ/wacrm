import type { Template, TemplateMedia } from './model';
import { api, Field, readAttachment } from './ui';

const accept: Record<TemplateMedia, string> = { image: 'image/jpeg,image/png', video: 'video/mp4', document: 'application/pdf' };

export async function uploadTemplateMedia(root: string, file?: File) {
  return file ? (await api<{ id: string }>(root + '/template-media', 'POST', await readAttachment(file))).id : undefined;
}

export function TemplateComponents({ template, file, onFile, urls, onUrls }: {
  template?: Template; file?: File; onFile: (file?: File) => void; urls: string[]; onUrls: (urls: string[]) => void;
}) {
  if (!template) return null;
  return <>
    {template.mediaHeader && <Field label="Template header attachment" hint={file ? 'Selected file · ' + file.name : template.mediaHeader === 'document' ? 'PDF, up to 5 MB.' : 'Up to 5 MB.'}>
      <input type="file" required={!file} accept={accept[template.mediaHeader]} onChange={event => onFile(event.target.files?.[0])} />
    </Field>}
    {template.urlButtons?.map((button, index) => <Field key={button.index} label={`${button.text} URL suffix`} hint={button.url}>
      <input value={urls[index] || ''} required maxLength={1024} onChange={event => {
        const next = [...urls]; next[index] = event.target.value; onUrls(next);
      }} />
    </Field>)}
  </>;
}
