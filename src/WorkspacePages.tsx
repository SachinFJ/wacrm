import { useEffect, useRef, useState, type FormEvent } from 'react';
import Papa from 'papaparse';
import { Activity, ArrowDownToLine, ArrowRight, CloudDownload, FileSpreadsheet, FileText, MessageSquare, Send, Upload, UsersRound } from 'lucide-react';
import type { CampaignSummary, Contact, Log, Message, ProjectData, Template } from './model';
import { contactAddress } from './model';
import { ParameterFields } from './Inbox';
import { api, base, Button, ContactLine, Empty, ErrorText, Field, FormActions, fullTime, Modal, NewButton, PageTitle, Pill, SearchBox, Select, StatusPill } from './ui';

export interface PageProps {
  data: ProjectData;
  refresh: () => Promise<void>;
  notify: (message: string) => void;
}
export function Contacts({ data, refresh, notify, openChat }: PageProps & { openChat: (id: string) => void }) {
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState('all');
  const [mode, setMode] = useState<'new' | 'edit' | 'import' | null>(null);
  const [selected, setSelected] = useState<Contact>();
  const [name, setName] = useState('');
  const [phone, setPhone] = useState('');
  const [tags, setTags] = useState('');
  const [optedIn, setOptedIn] = useState(false);
  const [upload, setUpload] = useState<File>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const root = base(data.project.id);
  const contacts = data.contacts.filter(contact =>
    (filter === 'all' || contact.optedIn === (filter === 'yes')) &&
    [contact.name, contactAddress(contact), contact.whatsappUsername, contact.whatsappUserId, ...contact.tags]
      .some(value => value?.toLowerCase().includes(query.toLowerCase())));
  function open(next: typeof mode, contact?: Contact) {
    setError(''); setUpload(undefined); setSelected(contact); setName(contact?.name || ''); setPhone(contact?.phone ? '+' + contact.phone : '');
    setTags(contact?.tags.join(', ') || ''); setOptedIn(Boolean(contact?.optedIn)); setMode(next);
  }
  async function save(event: FormEvent) {
    event.preventDefault(); setBusy(true); setError('');
    try {
      if (mode === 'import') {
        if (!upload) throw new Error('Choose a CSV file.');
        if (upload.size > 2_000_000) throw new Error('Choose a CSV smaller than 2 MB.');
        const csv = Papa.parse<Record<string, string>>(await upload.text(), { header: true, skipEmptyLines: 'greedy', transformHeader: value => value.trim().toLowerCase() });
        if (csv.errors.length || !csv.meta.fields?.includes('name') || !csv.meta.fields?.includes('phone')) throw new Error('The CSV must have valid name and phone columns.');
        const contacts = csv.data.map(row => ({
          name: row.name, phone: row.phone, optedIn: /^(yes|true|1)$/i.test(row.opted_in?.trim() || ''),
          tags: row.tags?.split('|').map(item => item.trim()).filter(Boolean) || [],
        }));
        const result = await api<{ created: number; skipped: number }>(root + '/contacts/import', 'POST', contacts);
        notify(`${result.created} contacts imported. ${result.skipped} duplicates skipped.`);
      } else {
        const values = { name, optedIn, tags: tags.split(',').map(item => item.trim()).filter(Boolean) };
        if (selected) {
          await api(root + '/contacts/' + selected.id, 'PATCH', values);
          notify('Contact updated.');
        } else {
          await api(root + '/contacts', 'POST', { ...values, phone });
          notify('Contact added.');
        }
      }
      await refresh(); setMode(null);
    } catch (issue) { setError((issue as Error).message); } finally { setBusy(false); }
  }
  return <>
    <PageTitle title="Contacts" description="Manage your customers, consent and audience tags."
      action={<><Button onClick={() => open('import')}><Upload size={16} /> Import CSV</Button><NewButton text="Add contact" onClick={() => open('new')} /></>} />
    <section className="card list-card">
      <div className="list-toolbar"><SearchBox value={query} onChange={setQuery} placeholder="Search contacts" />
        <Select aria-label="Filter by consent" value={filter} onChange={event => setFilter(event.target.value)}>
          <option value="all">All contacts</option><option value="yes">Opted in</option><option value="no">Not opted in</option></Select></div>
      {contacts.length ? <div className="table-wrap"><table><thead><tr><th>Contact</th><th>Tags</th><th>Campaign consent</th><th className="right">Actions</th></tr></thead>
        <tbody>{contacts.map(item => <tr key={item.id}><td><ContactLine contact={item} /></td>
          <td><div className="tag-list">{item.tags.map(tag => <Pill text={tag} tone="violet" key={tag} />)}{!item.tags.length && '—'}</div></td>
          <td><Pill text={item.optedIn ? 'Opted in' : 'Not opted in'} tone={item.optedIn ? 'green' : 'gray'} dot /></td>
          <td className="right"><div className="table-actions"><Button tone="ghost" onClick={() => open('edit', item)}>Edit</Button>
            <Button tone="ghost" onClick={() => openChat(item.id)} aria-label={`Open chat with ${item.name}`}><MessageSquare size={16} /></Button></div></td>
        </tr>)}</tbody></table></div> : <Empty icon={<UsersRound size={25} />} title="No contacts found" text="Add a contact or import a CSV to get started." />}
      <div className="list-foot">{contacts.length} {contacts.length === 1 ? 'contact' : 'contacts'}</div>
    </section>
    {mode && <Modal title={mode === 'import' ? 'Import contacts' : mode === 'edit' ? 'Edit contact' : 'Add contact'} onClose={() => setMode(null)}>
      <form className="modal-form" onSubmit={save}>
        {mode === 'import' ? <>
          <div className="feedback"><FileSpreadsheet size={18} /> Use columns <code>name</code> and <code>phone</code>. Optional columns are <code>opted_in</code> and <code>tags</code>.</div>
          <Field label="CSV file" hint="Include a country code for each phone. Use yes for confirmed opt-in and separate multiple tags with |.">
            <input type="file" accept=".csv,text/csv" required onChange={event => setUpload(event.target.files?.[0])} />
          </Field>
        </> : <>
          <Field label="Full name"><input value={name} onChange={event => setName(event.target.value)} required maxLength={120} /></Field>
          {mode === 'edit' && selected && !selected.phone ? <Field label="WhatsApp identity"><input readOnly value={contactAddress(selected)} /></Field>
            : <Field label="WhatsApp number" hint="Include the country code."><input type="tel" placeholder="+91 98765 43210" value={phone} onChange={event => setPhone(event.target.value)} required disabled={mode === 'edit'} /></Field>}
          <Field label="Tags" hint="Separate tags with commas."><input placeholder="Orders, Returning" value={tags} onChange={event => setTags(event.target.value)} /></Field>
          <label className="check-field"><input type="checkbox" checked={optedIn} onChange={event => setOptedIn(event.target.checked)} /> Contact has opted in to WhatsApp campaigns</label>
        </>}
        <ErrorText error={error} /><FormActions label={mode === 'import' ? 'Import contacts' : 'Save contact'} loading={busy} onCancel={() => setMode(null)} />
      </form>
    </Modal>}
  </>;
}

export function Campaigns({ data, refresh, notify, startNew }: PageProps & { startNew?: boolean }) {
  const [open, setOpen] = useState(Boolean(startNew));
  const [detailId, setDetailId] = useState<string>();
  const [loadingResults, setLoadingResults] = useState(false);
  const [confirmCancel, setConfirmCancel] = useState(false);
  const [results, setResults] = useState<Message[]>([]);
  const [query, setQuery] = useState('');
  const [name, setName] = useState('');
  const [template, setTemplate] = useState('');
  const [tag, setTag] = useState('');
  const [when, setWhen] = useState('');
  const [params, setParams] = useState<string[]>([]);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const campaignRequest = useRef<{ body: string; key: string } | undefined>(undefined);
  const templates = data.templates.filter(item => item.category !== 'AUTHENTICATION' && item.status === 'APPROVED' && item.supportsTextBody !== false);
  const active = templates.find(item => item.id === template);
  const tags = [...new Set(data.contacts.flatMap(contact => contact.tags))].sort();
  const eligible = data.contacts.filter(contact => contact.optedIn && (!tag || contact.tags.includes(tag))).length;
  const campaigns = data.campaigns.filter(item => [item.name, item.audience, item.status].some(value => value.toLowerCase().includes(query.toLowerCase())));
  const detail = data.campaigns.find(item => item.id === detailId);
  const root = base(data.project.id);
  function start() {
    campaignRequest.current = undefined;
    setOpen(true); setName(''); setTag(''); setWhen(''); setTemplate(''); setParams([]); setError('');
  }
  async function create(event: FormEvent) {
    event.preventDefault(); setBusy(true); setError('');
    try {
      const payload = {
        name, templateId: template, tag, params, ...(when ? { scheduledAt: new Date(when).toISOString() } : {}),
      };
      const body = JSON.stringify(payload);
      if (campaignRequest.current?.body !== body) campaignRequest.current = { body, key: crypto.randomUUID() };
      await api(root + '/campaigns', 'POST', payload, { 'Idempotency-Key': campaignRequest.current.key });
      await refresh(); setOpen(false); notify(when ? 'Campaign scheduled.' : 'Campaign queued.');
    } catch (issue) { setError((issue as Error).message); } finally { setBusy(false); }
  }
  function show(item: CampaignSummary) {
    setError(''); setResults([]); setConfirmCancel(false); setLoadingResults(true); setDetailId(item.id);
  }
  useEffect(() => {
    if (!detailId) return;
    let current = true;
    let pending = false;
    async function load() {
      if (pending || document.hidden) return;
      pending = true;
      try {
        const messages = await api<Message[]>(root + '/campaigns/' + detailId + '/messages');
        if (current) setResults(messages);
      } catch (issue) { if (current) setError((issue as Error).message); }
      finally { if (current) setLoadingResults(false); pending = false; }
    }
    void load();
    const timer = setInterval(load, 3000);
    return () => { current = false; clearInterval(timer); };
  }, [detailId, root]);
  async function cancelCampaign() {
    if (!detail || busy) return;
    setBusy(true); setError('');
    try {
      await api(root + '/campaigns/' + detail.id + '/cancel', 'POST');
      await refresh();
      setConfirmCancel(false);
      notify('Queued campaign messages cancelled.');
    } catch (issue) { setError((issue as Error).message); } finally { setBusy(false); }
  }
  return <>
    <PageTitle title="Campaigns" description="Schedule broadcasts and track each recipient’s delivery status."
      action={<NewButton text="New campaign" onClick={start} />} />
    <section className="card list-card">
      <div className="list-toolbar"><SearchBox value={query} onChange={setQuery} placeholder="Search campaigns" /></div>
      {campaigns.length ? <div className="table-wrap"><table><thead><tr><th>Campaign</th><th>Audience</th><th>Send time</th><th>Status</th><th className="right">Recipients</th><th /></tr></thead>
        <tbody>{campaigns.map(item => <tr key={item.id}><td><strong>{item.name}</strong><small>{item.templateName}</small></td>
          <td>{item.audience}</td><td>{fullTime(item.scheduledAt)}</td><td><StatusPill status={item.status} /></td>
          <td className="right">{item.total}</td><td className="right"><Button tone="ghost" onClick={() => void show(item)} aria-label={`View ${item.name} campaign`}><ArrowRight size={17} /></Button></td>
        </tr>)}</tbody></table></div> : <Empty icon={<Send size={23} />} title="No campaigns found" text="Create a broadcast with an approved template." />}
    </section>
    {open && <Modal title="Create campaign" onClose={() => setOpen(false)}>
      <form className="modal-form" onSubmit={create}>
        <Field label="Campaign name"><input required value={name} onChange={event => setName(event.target.value)} placeholder="Weekend collection" /></Field>
        <Field label="Template"><Select required value={template} onChange={event => { setTemplate(event.target.value); setParams([]); }}>
          <option value="">Choose an approved template</option>{templates.map(item => <option key={item.id} value={item.id}>{item.name} · {item.language}</option>)}
        </Select></Field>
        <ParameterFields template={active} values={params} setValues={setParams} />
        {active && <p className="form-hint">Use <code>{'{{name}}'}</code> or <code>{'{{phone}}'}</code> in parameters to personalize each message.</p>}
        <Field label="Audience tag" hint={`${eligible} opted-in ${eligible === 1 ? 'contact' : 'contacts'} will receive this campaign.`}><Select value={tag} onChange={event => setTag(event.target.value)}>
          <option value="">All opted-in contacts</option>{tags.map(item => <option key={item}>{item}</option>)}
        </Select></Field>
        <Field label="Schedule for" hint="Leave blank to queue it now. The time uses your device’s time zone."><input type="datetime-local" value={when} onChange={event => setWhen(event.target.value)} /></Field>
        <ErrorText error={error} /><FormActions label={when ? 'Schedule campaign' : 'Queue campaign'} loading={busy} onCancel={() => setOpen(false)} />
      </form>
    </Modal>}
    {detail && <Modal title={detail.name} onClose={() => setDetailId(undefined)} wide>
      <div className="modal-form">
        <div className="report-summary"><StatusPill status={detail.status} /> <span>{detail.total} recipients</span><span>{fullTime(detail.scheduledAt)}</span>
          {Boolean(detail.counts.queued) && !confirmCancel && <Button tone="danger" onClick={() => setConfirmCancel(true)}>Cancel queued messages</Button>}</div>
        {confirmCancel && <div className="feedback">This stops queued messages. Messages already handed to WhatsApp can still be delivered.
          <div className="form-actions"><Button onClick={() => setConfirmCancel(false)} disabled={busy}>Keep campaign</Button>
            <Button tone="danger" onClick={() => void cancelCampaign()} disabled={busy}>Confirm cancellation</Button></div></div>}
        <ErrorText error={error} />
        {loadingResults ? <p className="muted">Loading recipients…</p> : <div className="table-wrap"><table><thead><tr><th>Recipient</th><th>Status</th><th>Details</th></tr></thead>
          <tbody>{results.map(message => <tr key={message.id}><td>{data.contacts.find(item => item.id === message.contactId)?.name || message.contactId}</td>
            <td><StatusPill status={message.status} /></td><td>{message.error || '—'}</td></tr>)}</tbody></table></div>}
      </div>
    </Modal>}
  </>;
}

const whatsappManagerUrl = 'https://business.facebook.com/wa/manage/message-templates/';

export function Templates({ data, refresh, notify, openSettings }: PageProps & { openSettings: () => void }) {
  const [query, setQuery] = useState('');
  const [category, setCategory] = useState('all');
  const [modal, setModal] = useState(false);
  const [syncSetup, setSyncSetup] = useState(false);
  const [preview, setPreview] = useState<Template>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const demo = data.project.mode === 'demo';
  const templates = data.templates.filter(item => (category === 'all' || category === item.category) && item.name.toLowerCase().includes(query.toLowerCase()));
  const root = base(data.project.id);
  async function sync() {
    setError('');
    if (demo || !data.project.connected) {
      setSyncSetup(true);
      return;
    }
    setBusy(true);
    try {
      const result = await api<{ count: number }>(root + '/templates/sync', 'POST');
      await refresh();
      notify(`${result.count} ${result.count === 1 ? 'template' : 'templates'} synced from Meta.`);
    } catch (issue) { setError((issue as Error).message); } finally { setBusy(false); }
  }
  async function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); const values = new FormData(event.currentTarget); setBusy(true); setError('');
    try {
      await api(root + '/templates', 'POST', Object.fromEntries(values)); await refresh(); setModal(false); notify('Demo template created.');
    } catch (issue) { setError((issue as Error).message); } finally { setBusy(false); }
  }
  return <>
    <PageTitle title="Templates" description="Create templates in WhatsApp Manager and sync their status here."
      action={<>
        {demo ? <Button onClick={() => { setError(''); setModal(true); }}>New demo template</Button>
          : <a className="button button-secondary" href={whatsappManagerUrl} target="_blank" rel="noreferrer">WhatsApp Manager <ArrowRight size={15} /></a>}
        <Button tone="primary" onClick={() => void sync()} disabled={busy}><CloudDownload size={17} /> {busy && !demo ? 'Syncing…' : 'Sync from Meta'}</Button>
      </>} />
    {!modal && <ErrorText error={error} />}
    <section className="card list-card">
      <div className="list-toolbar"><SearchBox value={query} onChange={setQuery} placeholder="Search templates" />
        <Select aria-label="Filter by category" value={category} onChange={event => setCategory(event.target.value)}>
          <option value="all">All categories</option><option value="MARKETING">Marketing</option><option value="UTILITY">Utility</option><option value="AUTHENTICATION">Authentication</option>
        </Select></div>
      {templates.length ? <div className="table-wrap"><table><thead><tr><th>Template</th><th>Category</th><th>Language</th><th>Status</th><th /></tr></thead>
        <tbody>{templates.map(item => <tr key={item.id}><td><div className="contact-line"><span className="quick-icon tile-violet"><FileText size={17} /></span>
          <strong>{item.name}</strong></div></td><td className="capitalized">{item.category.toLowerCase()}</td><td>{item.language}</td><td><StatusPill status={item.status} /></td>
          <td className="right"><Button tone="ghost" onClick={() => setPreview(item)}>Preview</Button></td></tr>)}</tbody></table></div>
        : <Empty icon={<FileText size={24} />} title="No templates found" text={query || category !== 'all' ? 'Try another search or category.' : 'Create templates in WhatsApp Manager, then select Sync from Meta.'} />}
    </section>
    {syncSetup && <Modal title="Sync templates from Meta" onClose={() => setSyncSetup(false)}>
      <div className="modal-form">
        <p>{demo
          ? 'This project is in demo mode. Live sync is available in a RelayDesk installation connected to WhatsApp.'
          : 'Connect and test your WhatsApp Business Account in Settings to sync templates for this project.'}</p>
        <p>Create and submit your template in WhatsApp Manager. Return here and select <strong>Sync from Meta</strong> to see it and check its approval status.</p>
        <div className="form-actions">
          {demo ? <a className="button button-primary" href={whatsappManagerUrl} target="_blank" rel="noreferrer">Open WhatsApp Manager <ArrowRight size={15} /></a>
            : <Button tone="primary" onClick={openSettings}>Open Settings <ArrowRight size={15} /></Button>}
        </div>
      </div>
    </Modal>}
    {modal && <Modal title="Create demo template" onClose={() => setModal(false)}>
      <form className="modal-form" onSubmit={create}>
        <Field label="Template name" hint="Lowercase letters, digits and underscores."><input name="name" placeholder="order_update" required pattern="[a-z0-9_]+" /></Field>
        <div className="form-grid"><Field label="Category"><Select name="category"><option value="UTILITY">Utility</option><option value="MARKETING">Marketing</option><option value="AUTHENTICATION">Authentication</option></Select></Field>
          <Field label="Language"><input name="language" defaultValue="en" required /></Field></div>
        <Field label="Message body"><textarea name="body" placeholder="Hi {{1}}, your order {{2}} is ready." rows={4} required maxLength={1024} /></Field>
        <ErrorText error={error} /><FormActions label="Create template" loading={busy} onCancel={() => setModal(false)} />
      </form>
    </Modal>}
    {preview && <Modal title={preview.name} onClose={() => setPreview(undefined)}><div className="modal-form">
      <div className="tag-list"><StatusPill status={preview.status} /><Pill text={preview.category.toLowerCase()} tone="violet" /><Pill text={preview.language} /></div>
      <div className="template-preview">{preview.body || 'The body is managed by WhatsApp.'}</div>
      {preview.supportsTextBody === false && preview.category !== 'AUTHENTICATION' && <p className="form-hint">This template needs a media header or additional button parameters.</p>}
    </div></Modal>}
  </>;
}

export function ActivityLog({ data }: PageProps) {
  const [query, setQuery] = useState('');
  const [level, setLevel] = useState('all');
  const [page, setPage] = useState(1);
  const [error, setError] = useState('');
  const [result, setResult] = useState<{ logs: Log[]; hasMore: boolean }>({ logs: data.logs.slice(0, 50), hasMore: data.logs.length > 50 });
  const root = base(data.project.id);
  const lastEvent = page === 1 ? data.logs[0]?.id : undefined;
  useEffect(() => {
    let current = true;
    const params = new URLSearchParams({ query, level, page: String(page) });
    const timer = setTimeout(() => {
      void api<{ logs: Log[]; hasMore: boolean }>(root + '/logs?' + params)
        .then(value => { if (current) { setResult(value); setError(''); } })
        .catch(issue => { if (current) setError(issue.message); });
    }, 150);
    return () => { current = false; clearTimeout(timer); };
  }, [root, query, level, page, lastEvent]);
  return <>
    <PageTitle title="Activity log" description="Review message delivery, bot actions, OTP events and project changes."
      action={<a className="button button-secondary" href={'/api' + root + '/logs/export'}><ArrowDownToLine size={16} /> Export all logs</a>} />
    <ErrorText error={error} />
    <section className="card list-card">
      <div className="list-toolbar"><SearchBox value={query} onChange={value => { setQuery(value); setPage(1); }} placeholder="Search activity" />
        <Select aria-label="Filter by level" value={level} onChange={event => { setLevel(event.target.value); setPage(1); }}>
          <option value="all">All levels</option><option value="info">Info</option><option value="success">Success</option><option value="warning">Warning</option><option value="error">Error</option>
        </Select></div>
      {result.logs.length ? <div className="table-wrap"><table><thead><tr><th>Event</th><th>Details</th><th>Level</th><th>Time</th></tr></thead>
        <tbody>{result.logs.map(item => <tr key={item.id}><td><strong>{item.event}</strong></td><td className="long-cell">{item.detail}</td>
          <td><StatusPill status={item.level} /></td><td>{fullTime(item.time)}</td></tr>)}</tbody></table></div> :
        <Empty icon={<Activity size={24} />} title="No matching activity" text="Project and message events are recorded here." />}
      <div className="list-foot log-pager"><span>Page {page}</span><div className="table-actions">
        <Button tone="ghost" onClick={() => setPage(page - 1)} disabled={page === 1}>Previous</Button>
        <Button tone="ghost" onClick={() => setPage(page + 1)} disabled={!result.hasMore}>Next</Button>
      </div></div>
    </section>
  </>;
}
