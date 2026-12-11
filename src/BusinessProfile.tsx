import { useEffect, useState, type FormEvent } from 'react';
import { Camera, ExternalLink, RefreshCw, Store } from 'lucide-react';
import { businessCategories, type BusinessDetails, type BusinessProfile as Profile } from './profile-model';
import { api, ApiError, base, Button, ErrorText, Field, Modal, PageTitle, Pill, readAttachment, Select } from './ui';
import type { PageProps } from './WorkspacePages';

const manager = 'https://business.facebook.com/latest/whatsapp_manager/phone_numbers/';
const label = (value: string) => value.toLowerCase().replaceAll('_', ' ').replace(/^./, character => character.toUpperCase());
const detailFields = [
  { key: 'about', label: 'About', limit: 139 },
  { key: 'description', label: 'Business description', limit: 512, multiline: true },
  { key: 'address', label: 'Business address', limit: 256 },
  { key: 'email', label: 'Public email', limit: 128, type: 'email' },
] as const;

function profileError(issue: unknown) {
  if (issue instanceof ApiError && /^Meta (10|200|403):/.test(issue.message)) {
    return 'Meta denied access to this profile action. Check this business number’s permissions for the RelayDesk system user in Meta Business Settings.';
  }
  if (issue instanceof ApiError && /^Meta 190:/.test(issue.message)) {
    return 'Meta rejected the access token. Update the token for this project in Settings.';
  }
  return (issue as Error).message;
}

export function BusinessProfile({ data, notify }: PageProps) {
  const path = base(data.project.id) + '/business-profile';
  const demo = data.project.mode === 'demo';
  const [profile, setProfile] = useState<Profile>();
  const [draft, setDraft] = useState<BusinessDetails>();
  const [photo, setPhoto] = useState<File>();
  const [preview, setPreview] = useState('');
  const [brokenPhoto, setBrokenPhoto] = useState('');
  const [busy, setBusy] = useState<'load' | 'save' | 'name' | ''>('load');
  const [error, setError] = useState('');
  const [needsSettings, setNeedsSettings] = useState(false);
  const [nameDraft, setNameDraft] = useState<string>();
  const [nameError, setNameError] = useState('');

  function apply(value: Profile) {
    setProfile(value);
    setDraft(value);
    setPhoto(undefined);
  }

  useEffect(() => {
    let current = true;
    void api<Profile>(path).then(value => { if (current) apply(value); })
      .catch(issue => {
        if (!current) return;
        setError(profileError(issue));
        setNeedsSettings(issue instanceof ApiError && issue.status === 409);
      }).finally(() => { if (current) setBusy(''); });
    return () => { current = false; };
  }, [path]);

  useEffect(() => {
    if (!photo) { setPreview(''); return; }
    const url = URL.createObjectURL(photo);
    setPreview(url);
    return () => URL.revokeObjectURL(url);
  }, [photo]);

  async function reload() {
    setBusy('load');
    setError('');
    setNeedsSettings(false);
    try { apply(await api<Profile>(path)); }
    catch (issue) {
      setError(profileError(issue));
      setNeedsSettings(issue instanceof ApiError && issue.status === 409);
    } finally { setBusy(''); }
  }

  const changes: Partial<BusinessDetails> = {};
  if (draft && profile) {
    for (const { key } of detailFields) {
      if (draft[key].trim() !== profile[key]) changes[key] = draft[key].trim();
    }
    if (draft.vertical !== profile.vertical) changes.vertical = draft.vertical;
    const websites = draft.websites.map(value => value.trim()).filter(Boolean);
    if (JSON.stringify(websites) !== JSON.stringify(profile.websites)) changes.websites = websites;
  }
  const dirty = Boolean(photo) || Object.keys(changes).length > 0;

  async function save(event: FormEvent) {
    event.preventDefault();
    if (!profile || !dirty || busy) return;
    setBusy('save');
    setError('');
    try {
      await api(path, 'PATCH', { phoneId: profile.phoneId, ...changes, ...(photo ? { photo: await readAttachment(photo) } : {}) });
      notify('WhatsApp profile saved.');
      setPhoto(undefined);
      await reload();
    } catch (issue) { setError(profileError(issue)); setBusy(''); }
  }

  async function submitName(event: FormEvent) {
    event.preventDefault();
    if (!profile || !nameDraft?.trim() || busy) return;
    setBusy('name');
    setNameError('');
    try {
      await api(path + '/display-name', 'POST', { phoneId: profile.phoneId, name: nameDraft.trim() });
      setNameDraft(undefined);
      notify(demo ? 'Demo display name saved.' : 'Display name submitted to Meta for review.');
      await reload();
    } catch (issue) { setNameError(profileError(issue)); setBusy(''); }
  }

  const photoSrc = preview || profile?.photoUrl || '';
  return <>
    <PageTitle title="WhatsApp profile" description={data.project.name} action={
      <Button disabled={Boolean(busy) || dirty} onClick={() => void reload()}><RefreshCw size={16} /> Refresh from {demo ? 'workspace' : 'Meta'}</Button>
    } />
    <ErrorText error={error} />
    {needsSettings && <a className="button button-secondary" href="#settings">Open connection settings</a>}
    {!profile || !draft ? (busy === 'load' && <div role="status" className="feedback">Loading the WhatsApp profile…</div>) : <>
      <div className="settings-grid">
        <section className="card settings-card business-identity" aria-label="WhatsApp identity">
          <div className="business-identity-head">
            <div className="business-photo">
              {photoSrc && photoSrc !== brokenPhoto ? <img src={photoSrc} alt="WhatsApp business profile" referrerPolicy="no-referrer"
                onError={() => setBrokenPhoto(photoSrc)} /> : <Store size={32} aria-hidden />}
            </div>
            <div><h2>{profile.name || 'WhatsApp business'}</h2>
              {profile.phone && <p>{profile.phone}</p>}
              {demo && <Pill text="Demo profile" tone="blue" />}
              {profile.nameStatus && <Pill text={label(profile.nameStatus)} tone={profile.nameStatus === 'APPROVED' ? 'green' : 'gray'} />}
            </div>
          </div>
          <Field label="Profile photo" hint="JPG or PNG, up to 5 MB. Preview it here, then save the profile.">
            <input key={photo ? 'with-photo' : 'without-photo'} type="file" accept="image/jpeg,image/png" disabled={Boolean(busy)}
              onChange={event => {
                const selected = event.target.files?.[0];
                const valid = selected && ['image/jpeg', 'image/png'].includes(selected.type) && selected.size > 0 && selected.size <= 5 * 1024 * 1024;
                setError(selected && !valid ? 'Choose a JPG or PNG photo up to 5 MB.' : '');
                setPhoto(valid ? selected : undefined);
              }} />
          </Field>
          {photo && <div className="form-actions"><Camera size={16} /><span>{photo.name}</span>
            <Button tone="ghost" disabled={Boolean(busy)} onClick={() => setPhoto(undefined)}>Discard photo</Button></div>}
          <div className="business-name">
            <h3>Display name</h3>
            {profile.requestedName && <p>Requested name <strong>{profile.requestedName}</strong>{profile.requestedNameStatus && <> · {label(profile.requestedNameStatus)}</>}</p>}
            <div className="form-actions">
              <Button disabled={Boolean(busy)} onClick={() => { setNameDraft(profile.name); setNameError(''); }}>Change display name</Button>
              {!demo && <a className="button button-ghost" href={manager} target="_blank" rel="noreferrer"><ExternalLink size={15} /> WhatsApp Manager</a>}
            </div>
          </div>
        </section>
        <section className="card settings-card">
          <h3>Business details</h3>
          <form className="settings-form" onSubmit={save}>
            {detailFields.map(field =>
              <Field key={field.key} label={field.label}>
                {'multiline' in field ? <textarea rows={3} maxLength={field.limit} disabled={Boolean(busy)} value={draft[field.key]}
                  onChange={event => setDraft({ ...draft, [field.key]: event.target.value })} /> :
                  <input type={'type' in field ? field.type : 'text'} maxLength={field.limit} disabled={Boolean(busy)} value={draft[field.key]}
                    onChange={event => setDraft({ ...draft, [field.key]: event.target.value })} />}
              </Field>)}
            <Field label="Business category">
              <Select value={draft.vertical} disabled={Boolean(busy)} onChange={event => setDraft({ ...draft, vertical: event.target.value })}>
                <option value="" disabled>Choose a category</option>
                {draft.vertical && !businessCategories.some(category => category === draft.vertical) && <option value={draft.vertical}>{label(draft.vertical)}</option>}
                {businessCategories.map(category => <option key={category} value={category}>{label(category)}</option>)}
              </Select>
            </Field>
            {[0, 1].map(index => <Field key={index} label={index ? 'Second website' : 'Website'}>
              <input type="url" maxLength={256} placeholder="https://example.com" disabled={Boolean(busy)} value={draft.websites[index] || ''}
                onChange={event => {
                  const websites = [draft.websites[0] || '', draft.websites[1] || ''];
                  websites[index] = event.target.value;
                  setDraft({ ...draft, websites });
                }} />
            </Field>)}
            <div className="form-actions">
              {dirty && <Button disabled={Boolean(busy)} onClick={() => apply(profile)}>Discard changes</Button>}
              <Button type="submit" tone="primary" disabled={!dirty || Boolean(busy)}>{busy === 'save' ? 'Saving…' : 'Save WhatsApp profile'}</Button>
            </div>
          </form>
        </section>
      </div>
      {nameDraft !== undefined && <Modal title="Change display name" onClose={() => { if (!busy) setNameDraft(undefined); }}>
        <form className="modal-form" onSubmit={submitName}>
          {!demo && <p className="form-hint">Meta reviews the new name. After approval, coordinate re-registration with your messaging provider. This action only submits the name for review.</p>}
          <Field label="New display name"><input required maxLength={128} disabled={Boolean(busy)} value={nameDraft} onChange={event => setNameDraft(event.target.value)} /></Field>
          <ErrorText error={nameError} />
          <div className="form-actions">
            <Button disabled={Boolean(busy)} onClick={() => setNameDraft(undefined)}>Cancel</Button>
            <Button type="submit" tone="primary" disabled={Boolean(busy) || !nameDraft.trim() || nameDraft.trim() === profile.name || nameDraft.trim() === profile.requestedName}>
              {busy === 'name' ? 'Submitting…' : demo ? 'Save demo name' : 'Submit to Meta for review'}
            </Button>
          </div>
        </form>
      </Modal>}
    </>}
  </>;
}
