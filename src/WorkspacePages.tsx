import { useEffect, useRef, useState, type FormEvent } from 'react';
import Papa from 'papaparse';
import { Activity, ArrowDownToLine, ArrowRight, CloudDownload, FileSpreadsheet, FileText, MessageSquare, Send, Upload, UsersRound } from 'lucide-react';
import type { CampaignAudience, CampaignSummary, ConsentEvent, ConsentKeywords, Contact, Log, Message, ProjectData, Template } from './model';
import { contactAddress } from './model';
import { ParameterFields } from './Inbox';
import { TemplateComponents, uploadTemplateMedia } from './TemplateComponents';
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
      action={<><a className="button button-secondary" href={'/api' + root + '/contacts/export'}><ArrowDownToLine size={16} /> Export CSV</a>
        <Button onClick={() => open('import')}><Upload size={16} /> Import CSV</Button><NewButton text="Add contact" onClick={() => open('new')} /></>} />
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
  const [moreTags, setMoreTags] = useState<string[]>([]);
  const [numbers, setNumbers] = useState('');
  const [when, setWhen] = useState('');
  const [params, setParams] = useState<string[]>([]);
  const [urlParams, setUrlParams] = useState<string[]>([]);
  const [file, setFile] = useState<File>();
  const [mediaId, setMediaId] = useState<string>();
  const [preview, setPreview] = useState<CampaignAudience & { message: string }>();
  const [testContact, setTestContact] = useState('');
  const [testResult, setTestResult] = useState<Message>();
  const [statusFilter, setStatusFilter] = useState('all');
  const [recipientSearch, setRecipientSearch] = useState('');
  const [resultPage, setResultPage] = useState(1);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const campaignRequest = useRef<{ body: string; key: string } | undefined>(undefined);
  const templates = data.templates.filter(item => item.category !== 'AUTHENTICATION' && item.status === 'APPROVED' && item.supportsTextBody !== false);
  const active = templates.find(item => item.id === template);
  const tags = [...new Set(data.contacts.flatMap(contact => contact.tags))].sort();
  const audienceTags = [tag, ...moreTags].filter(Boolean);
  const eligible = data.contacts.filter(contact => contact.optedIn && (!audienceTags.length || contact.tags.some(item => audienceTags.includes(item)))).length;
  const contacts = new Map(data.contacts.map(contact => [contact.id, contact]));
  const reportRows = results.filter(message => {
    const contact = contacts.get(message.contactId);
    const search = recipientSearch.trim().toLowerCase();
    return (statusFilter === 'all' || message.status === statusFilter) &&
      (!search || [contact?.name, contact && contactAddress(contact), message.error].some(value => value?.toLowerCase().includes(search)));
  });
  const campaigns = data.campaigns.filter(item => [item.name, item.audience, item.status].some(value => value.toLowerCase().includes(query.toLowerCase())));
  const detail = data.campaigns.find(item => item.id === detailId);
  const root = base(data.project.id);
  function start() {
    campaignRequest.current = undefined;
    setOpen(true); setName(''); setTag(''); setMoreTags([]); setNumbers(''); setWhen(''); setTemplate(''); setParams([]);
    setUrlParams([]); setFile(undefined); setMediaId(undefined); setPreview(undefined); setTestContact(''); setTestResult(undefined); setError('');
  }
  function audience() {
    return { tag, tags: moreTags, phones: numbers.split(/[\r\n,;]+/).map(value => value.trim()).filter(Boolean) };
  }
  async function importNumbers(file?: File) {
    if (!file) return;
    setError('');
    try {
      if (file.size > 2_000_000) throw new Error('Choose a CSV smaller than 2 MB.');
      const result = Papa.parse<string[]>(await file.text(), { skipEmptyLines: 'greedy' });
      if (result.errors.length || !result.data.length) throw new Error('The CSV could not be read.');
      const header = result.data[0].findIndex(value => /^(phone|mobile|number|whatsapp number)$/i.test(value.trim()));
      if (header < 0 && result.data.some(row => row.length !== 1)) throw new Error('Use a phone, mobile or number column in the CSV.');
      const phones = (header < 0 ? result.data : result.data.slice(1)).map(row => row[Math.max(header, 0)]?.trim()).filter(Boolean);
      if (!phones.length || phones.length > 2000) throw new Error('Choose a CSV with 1 to 2,000 numbers.');
      setNumbers(phones.join('\n'));
    } catch (issue) { setError((issue as Error).message); }
  }
  async function review(event: FormEvent) {
    event.preventDefault();
    setBusy(true); setError('');
    try {
      const asset = mediaId || await uploadTemplateMedia(root, file);
      setMediaId(asset);
      setPreview(await api<CampaignAudience & { message: string }>(root + '/campaigns/preview', 'POST',
        { templateId: template, params, urlParams, mediaId: asset, ...audience() }));
      setTestResult(undefined);
    } catch (issue) { setError((issue as Error).message); } finally { setBusy(false); }
  }
  async function sendTest() {
    setBusy(true); setError('');
    try {
      setTestResult(await api<Message>(root + '/campaigns/test', 'POST', { contactId: testContact, templateId: template, params, urlParams, mediaId }));
      notify('Test message queued for one contact.');
    } catch (issue) { setError((issue as Error).message); } finally { setBusy(false); }
  }
  async function create(event: FormEvent) {
    event.preventDefault();
    if (!preview?.total) return;
    setBusy(true); setError('');
    try {
      const payload = {
        name, templateId: template, params, urlParams, mediaId, ...audience(), audienceRevision: preview.revision,
        ...(when ? { scheduledAt: new Date(when).toISOString() } : {}),
      };
      const body = JSON.stringify(payload);
      if (campaignRequest.current?.body !== body) campaignRequest.current = { body, key: crypto.randomUUID() };
      await api(root + '/campaigns', 'POST', payload, { 'Idempotency-Key': campaignRequest.current.key });
      await refresh(); setOpen(false); notify(when ? 'Campaign scheduled.' : 'Campaign queued.');
    } catch (issue) { setError((issue as Error).message); } finally { setBusy(false); }
  }
  function show(item: CampaignSummary) {
    setError(''); setResults([]); setConfirmCancel(false); setLoadingResults(true); setStatusFilter('all'); setRecipientSearch(''); setResultPage(1); setDetailId(item.id);
  }
  const testId = testResult?.id;
  const testStatus = testResult?.status;
  useEffect(() => {
    if (!testId || !testStatus || ['delivered', 'read', 'failed', 'uncertain', 'cancelled'].includes(testStatus)) return;
    let current = true;
    const timer = setInterval(() => {
      void api<Pick<Message, 'status' | 'error'>>(root + '/messages/' + testId).then(update => {
        if (current) setTestResult(previous => previous?.id === testId ? { ...previous, ...update } : previous);
      }).catch(issue => { if (current) setError(issue.message); });
    }, 3000);
    return () => { current = false; clearInterval(timer); };
  }, [root, testId, testStatus]);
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
    {open && <Modal title={preview ? 'Review campaign' : 'Create campaign'} onClose={() => setOpen(false)} wide={Boolean(preview)}>
      {!preview ? <form className="modal-form" onSubmit={review}>
        <Field label="Campaign name"><input required value={name} onChange={event => setName(event.target.value)} placeholder="Weekend collection" /></Field>
        <Field label="Template"><Select required value={template} onChange={event => {
          setTemplate(event.target.value); setParams([]); setUrlParams([]); setFile(undefined); setMediaId(undefined);
        }}>
          <option value="">Choose an approved template</option>{templates.map(item => <option key={item.id} value={item.id}>{item.name} · {item.language}</option>)}
        </Select></Field>
        <ParameterFields template={active} values={params} setValues={setParams} />
        <TemplateComponents key={template} template={active} file={file} onFile={value => { setFile(value); setMediaId(undefined); }} urls={urlParams} onUrls={setUrlParams} />
        {active && <p className="form-hint">Use <code>{'{{name}}'}</code> or <code>{'{{phone}}'}</code> in parameters to personalize each message.</p>}
        <Field label="Audience tag" hint={`${eligible} opted-in ${eligible === 1 ? 'contact' : 'contacts'} in the selected tags.`}><Select value={tag} onChange={event => setTag(event.target.value)}>
          <option value="">Any tag</option>{tags.map(item => <option key={item}>{item}</option>)}
        </Select></Field>
        {tags.length > 1 && <details className="audience-options"><summary>Additional tags</summary>
          <div className="tag-list">{tags.filter(item => item !== tag).map(item => <label className="check-field" key={item}>
            <input type="checkbox" checked={moreTags.includes(item)} onChange={event => setMoreTags(current =>
              event.target.checked ? [...current, item] : current.filter(value => value !== item))} /> {item}
          </label>)}</div>
        </details>}
        <details className="audience-options"><summary>Paste or import numbers</summary>
          <Field label="Recipient numbers" hint="Include country codes. Only existing opted-in contacts will receive the campaign.">
            <textarea value={numbers} rows={3} onChange={event => setNumbers(event.target.value)} />
          </Field>
          <Field label="Audience CSV"><input type="file" accept=".csv,text/csv" onChange={event => {
            void importNumbers(event.target.files?.[0]); event.currentTarget.value = '';
          }} /></Field>
        </details>
        <Field label="Schedule for" hint="Leave blank to queue it now. The time uses your device’s time zone."><input type="datetime-local" value={when} onChange={event => setWhen(event.target.value)} /></Field>
        <ErrorText error={error} /><FormActions label="Preview audience" loading={busy} onCancel={() => setOpen(false)} />
      </form> : <form className="modal-form" onSubmit={create}>
        <div className="report-summary"><strong>{name}</strong>
          <span>{when ? fullTime(new Date(when).toISOString()) : 'Send after confirmation'}</span>
        </div>
        <div className="template-preview">{preview.message}</div>
        <div className="tag-list">
          <Pill text={`${preview.total} eligible`} tone="green" />
          {Object.entries(preview.counts).filter(([reason]) => reason !== 'eligible').map(([reason, count]) =>
            <Pill key={reason} text={`${count} ${reason.replace('_', ' ')}`} tone="amber" />)}
        </div>
        {preview.rows.length > 0 && <div className="table-wrap audience-preview"><table><thead><tr><th>Recipient</th><th>Review</th></tr></thead>
          <tbody>{preview.rows.map((row, index) => <tr key={index}><td><strong>{row.name || row.address || 'Unknown'}</strong>
            {row.name && <small>{row.address}</small>}</td><td><StatusPill status={row.reason} /></td></tr>)}</tbody></table></div>}
        {Object.values(preview.counts).reduce((sum, count) => sum + count, 0) > preview.rows.length && <p className="form-hint">Showing the first {preview.rows.length} entries.</p>}
        <div className="form-grid">
          <Field label="Test recipient"><Select value={testContact} onChange={event => { setTestContact(event.target.value); setTestResult(undefined); }}>
            <option value="">Choose an opted-in contact</option>
            {data.contacts.filter(item => item.optedIn && (item.phone || item.whatsappUserId)).map(item =>
              <option key={item.id} value={item.id}>{item.name} · {contactAddress(item)}</option>)}
          </Select></Field>
          <div className="form-actions"><Button disabled={busy || !testContact || Boolean(testResult)} onClick={() => void sendTest()}>Send test message</Button>
            {testResult && <StatusPill status={testResult.status} />}</div>
        </div>
        <ErrorText error={error || testResult?.error || ''} />
        <div className="form-actions"><Button disabled={busy} onClick={() => { setPreview(undefined); setError(''); }}>Back to edit</Button>
          <Button type="submit" tone="primary" disabled={busy || !preview.total}>{when ? 'Schedule campaign' : 'Queue campaign'}</Button></div>
      </form>}
    </Modal>}
    {detail && <Modal title={detail.name} onClose={() => setDetailId(undefined)} wide>
      <div className="modal-form">
        <div className="report-summary"><StatusPill status={detail.status} /> <span>{detail.total} recipients</span><span>{fullTime(detail.scheduledAt)}</span>
          <a className="button button-secondary" href={'/api' + root + '/campaigns/' + detail.id + '/export'}><ArrowDownToLine size={16} /> Export report</a>
          {Boolean(detail.counts.queued) && !confirmCancel && <Button tone="danger" onClick={() => setConfirmCancel(true)}>Cancel queued messages</Button>}</div>
        <div className="tag-list">{['queued', 'sending', 'accepted', 'sent', 'delivered', 'read', 'failed', 'uncertain', 'cancelled'].map(status =>
          (detail.counts[status] || ['queued', 'sent', 'delivered', 'read', 'failed'].includes(status)) ?
            <Pill key={status} text={`${detail.counts[status] || 0} ${status}`} /> : null)}
        </div>
        <div className="list-toolbar report-toolbar"><SearchBox value={recipientSearch}
          onChange={value => { setRecipientSearch(value); setResultPage(1); }} placeholder="Search recipients or errors" />
          <Select aria-label="Recipient status" value={statusFilter} onChange={event => { setStatusFilter(event.target.value); setResultPage(1); }}>
            <option value="all">All statuses</option>{['queued', 'sending', 'accepted', 'sent', 'delivered', 'read', 'failed', 'uncertain', 'cancelled']
              .map(status => <option key={status} value={status}>{status}</option>)}
          </Select></div>
        {confirmCancel && <div className="feedback">This stops queued messages. Messages already handed to WhatsApp can still be delivered.
          <div className="form-actions"><Button onClick={() => setConfirmCancel(false)} disabled={busy}>Keep campaign</Button>
            <Button tone="danger" onClick={() => void cancelCampaign()} disabled={busy}>Confirm cancellation</Button></div></div>}
        <ErrorText error={error} />
        {loadingResults ? <p className="muted">Loading recipients…</p> : reportRows.length ? <div className="table-wrap"><table><thead>
          <tr><th>Recipient</th><th>Status</th><th>Sent</th><th>Delivered</th><th>Read</th><th>Details</th></tr></thead>
          <tbody>{reportRows.slice((resultPage - 1) * 30, resultPage * 30).map(message => {
            const contact = contacts.get(message.contactId);
            return <tr key={message.id}><td><strong>{contact?.name || message.contactId}</strong>{contact && <small>{contactAddress(contact)}</small>}</td>
              <td><StatusPill status={message.status} /></td>
              <td>{message.sentAt ? fullTime(message.sentAt) : '—'}</td><td>{message.deliveredAt ? fullTime(message.deliveredAt) : '—'}</td>
              <td>{message.readAt ? fullTime(message.readAt) : '—'}</td><td>{message.error || '—'}</td></tr>;
          })}</tbody></table></div> : <p className="muted">No matching recipients.</p>}
        {reportRows.length > 30 && <div className="form-actions">
          <Button disabled={resultPage === 1} onClick={() => setResultPage(page => page - 1)}>Previous</Button>
          <Button disabled={resultPage * 30 >= reportRows.length} onClick={() => setResultPage(page => page + 1)}>Next</Button>
        </div>}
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
      const url = String(values.get('buttonUrl') || '').trim();
      const result = await api<Template>(root + '/templates', 'POST', {
        name: values.get('name'), language: values.get('language'), category: values.get('category'), body: values.get('body'),
        header: values.get('header') || undefined, footer: values.get('footer') || undefined,
        examples: String(values.get('examples') || '').split('\n').map(item => item.trim()).filter(Boolean),
        button: url ? { text: values.get('buttonText'), url, example: values.get('buttonExample') || undefined } : undefined,
      });
      await refresh(); setModal(false); notify(demo ? 'Demo template created.' : 'Meta template status · ' + result.status);
    } catch (issue) { setError((issue as Error).message); } finally { setBusy(false); }
  }
  return <>
    <PageTitle title="Templates" description="Submit text templates to Meta and sync approval status and media templates."
      action={<>
        <Button onClick={() => { setError(''); setModal(true); }} disabled={!demo && !data.project.connected}>{demo ? 'New demo template' : 'New template'}</Button>
        {!demo && <a className="button button-secondary" href={whatsappManagerUrl} target="_blank" rel="noreferrer">WhatsApp Manager <ArrowRight size={15} /></a>}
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
    {modal && <Modal title={demo ? 'Create demo template' : 'Submit a template to Meta'} onClose={() => setModal(false)}>
      <form className="modal-form" onSubmit={create}>
        <Field label="Template name" hint="Lowercase letters, digits and underscores."><input name="name" placeholder="order_update" required pattern="[a-z0-9_]+" /></Field>
        <div className="form-grid"><Field label="Category"><Select name="category"><option value="UTILITY">Utility</option><option value="MARKETING">Marketing</option>{demo && <option value="AUTHENTICATION">Authentication</option>}</Select></Field>
          <Field label="Language"><input name="language" defaultValue="en" required /></Field></div>
        <Field label="Message body"><textarea name="body" placeholder="Hi {{1}}, your order {{2}} is ready." rows={4} required maxLength={1024} /></Field>
        {!demo && <>
          <Field label="Body variable examples" hint="Enter one sample per numbered variable, in order."><textarea name="examples" rows={2} /></Field>
          <Field label="Text header"><input name="header" maxLength={60} /></Field>
          <Field label="Footer"><input name="footer" maxLength={60} /></Field>
          <details className="audience-options"><summary>URL button</summary>
            <Field label="Button text"><input name="buttonText" maxLength={25} /></Field>
            <Field label="Button URL" hint="Use a fixed HTTPS URL or end the URL in {{1}}."><input name="buttonUrl" maxLength={1024} /></Field>
            <Field label="Complete example URL" hint="Required for a dynamic button."><input name="buttonExample" type="url" maxLength={1024} /></Field>
          </details>
        </>}
        <ErrorText error={error} /><FormActions label={demo ? 'Create template' : 'Submit to Meta'} loading={busy} onCancel={() => setModal(false)} />
      </form>
    </Modal>}
    {preview && <Modal title={preview.name} onClose={() => setPreview(undefined)}><div className="modal-form">
      <div className="tag-list"><StatusPill status={preview.status} /><Pill text={preview.category.toLowerCase()} tone="violet" /><Pill text={preview.language} /></div>
      <div className="template-preview">{preview.body || 'The body is managed by WhatsApp.'}</div>
      {preview.mediaHeader && <Pill text={preview.mediaHeader + ' header'} />}
      {preview.urlButtons?.map(button => <p className="form-hint" key={button.index}>{button.text} · {button.url}</p>)}
      {preview.supportsTextBody === false && preview.category !== 'AUTHENTICATION' && <p className="form-hint">This template includes a component RelayDesk cannot send.</p>}
    </div></Modal>}
  </>;
}

export function Consent({ data, notify }: PageProps) {
  const root = base(data.project.id);
  const [records, setRecords] = useState<ConsentEvent[]>([]);
  const [optIn, setOptIn] = useState('');
  const [optOut, setOptOut] = useState('');
  const [query, setQuery] = useState('');
  const [busy, setBusy] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState('');
  const apply = (keywords: ConsentKeywords) => { setOptIn(keywords.optIn.join(', ')); setOptOut(keywords.optOut.join(', ')); };
  useEffect(() => {
    let current = true;
    void api<{ keywords: ConsentKeywords; events: ConsentEvent[] }>(root + '/consent').then(result => {
      if (current) { apply(result.keywords); setRecords(result.events); setLoaded(true); }
    }).catch(issue => { if (current) setError(issue.message); });
    return () => { current = false; };
  }, [root]);
  async function save(event: FormEvent) {
    event.preventDefault(); setBusy(true); setError('');
    const list = (value: string) => value.split(',').map(word => word.trim()).filter(Boolean);
    try {
      apply(await api<ConsentKeywords>(root + '/consent', 'PUT', { optIn: list(optIn), optOut: list(optOut) }));
      notify('Consent keywords saved.');
    } catch (issue) { setError((issue as Error).message); } finally { setBusy(false); }
  }
  const results = records.filter(item => [item.name, item.source].some(value => value.toLowerCase().includes(query.toLowerCase())));
  return <>
    <PageTitle title="Consent" description="Manage permission to send campaigns on WhatsApp." />
    <p className="feedback section-help">An opt-in lets a contact receive campaigns from this project. Ordinary customer messages can still appear in Inbox. A configured opt-out message such as STOP removes that contact from campaign audiences.</p>
    <div className="settings-grid">
      <section className="card settings-card">
        <h3>Opt-in and opt-out keywords</h3>
        <form className="settings-form" onSubmit={save}>
          <Field label="Opt-in keywords" hint="Optional. Use a word like START when you tell customers it subscribes them to campaigns. Separate words with commas."><input disabled={!loaded || busy} value={optIn} onChange={event => setOptIn(event.target.value)} /></Field>
          <Field label="Opt-out keywords" hint="STOP always works. Separate additional words or phrases with commas."><input disabled={!loaded || busy} value={optOut} onChange={event => setOptOut(event.target.value)} required /></Field>
          <ErrorText error={error} /><FormActions label="Save keywords" loading={!loaded || busy} />
        </form>
      </section>
      <section className="card list-card">
        <div className="card-head"><div><h3>Consent history</h3><p>See when contacts subscribed or opted out.</p></div></div>
        <div className="list-toolbar"><SearchBox value={query} onChange={setQuery} placeholder="Search consent history" /></div>
        {results.length ? <div className="table-wrap"><table><thead><tr><th>Contact</th><th>Consent</th><th>Source</th><th>Time</th></tr></thead>
          <tbody>{results.map(item => <tr key={item.id}><td>{item.name}</td>
            <td><Pill text={item.optedIn ? 'Opted in' : 'Opted out'} tone={item.optedIn ? 'green' : 'amber'} /></td>
            <td className="capitalized">{item.source}</td><td>{fullTime(item.time)}</td></tr>)}</tbody></table></div>
          : <Empty icon={<UsersRound size={21} />} title="No consent changes found" text="Changes from contacts, imports and WhatsApp keywords appear here." />}
      </section>
    </div>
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
