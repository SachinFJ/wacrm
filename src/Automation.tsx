import { useEffect, useState, type FormEvent } from 'react';
import { ArrowDown, ArrowLeft, ArrowUp, Bot, Clock3, Code2, Copy, Fingerprint, GitBranch, GripVertical, KeyRound, Link, MessageSquare, Plus, ShieldCheck, Tag, Trash2, UserRoundCheck, Zap } from 'lucide-react';
import type { Flow, OtpHistory, OtpProfile, Settings as ConnectionSettings, Step, StepType } from './model';
import { templateParameters } from './model';
import type { PageProps } from './WorkspacePages';
import { ParameterFields } from './Inbox';
import { api, base, Button, Empty, ErrorText, Field, FormActions, fullTime, IconButton, Modal, NewButton, PageTitle, Pill, SearchBox, Select, StatusPill } from './ui';

const stepChoices = [
  { key: 'reply', label: 'Send reply', icon: MessageSquare, tone: 'violet' },
  { key: 'template', label: 'Send template', icon: Code2, tone: 'blue' },
  { key: 'condition', label: 'Branch on keyword', icon: GitBranch, tone: 'amber' },
  { key: 'wait', label: 'Wait', icon: Clock3, tone: 'blue' },
  { key: 'tag', label: 'Add contact tag', icon: Tag, tone: 'green' },
  { key: 'handoff', label: 'Hand off to inbox', icon: UserRoundCheck, tone: 'rose' },
] as const;

const newFlow = (): Flow => ({ id: '', name: '', keyword: '', steps: [], enabled: false });

export function Bots({ data, refresh, notify, startNew }: PageProps & { startNew?: boolean }) {
  const [draft, setDraft] = useState<Flow | undefined>(() => startNew ? newFlow() : undefined);
  const [type, setType] = useState<StepType>('reply');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [dragging, setDragging] = useState<string>();
  const root = base(data.project.id);
  const templates = data.templates.filter(item => item.category !== 'AUTHENTICATION' && item.status === 'APPROVED' && item.supportsTextBody !== false &&
    !item.mediaHeader && !item.urlButtons?.length);
  function edit(flow?: Flow) {
    setError('');
    setDraft(flow ? structuredClone(flow) : newFlow());
  }
  function patchStep(id: string, value: Partial<Step>) {
    if (draft) setDraft({ ...draft, steps: draft.steps.map(step => step.id === id ? { ...step, ...value } : step) });
  }
  function moveStep(id: string, to: number) {
    if (!draft || to < 0 || to >= draft.steps.length) return;
    const source = draft.steps.findIndex(step => step.id === id);
    if (source === -1 || to === source) return;
    const steps = [...draft.steps];
    const [moved] = steps.splice(source, 1);
    steps.splice(to, 0, moved);
    setDraft({ ...draft, steps: steps.map((step, index) => {
      const later = steps.slice(index + 1);
      return { ...step, next: later.some(item => item.id === step.next) ? step.next : undefined,
        otherwise: later.some(item => item.id === step.otherwise) ? step.otherwise : undefined };
    }) });
  }
  function removeStep(id: string) {
    if (draft) setDraft({ ...draft, steps: draft.steps.filter(step => step.id !== id).map(step => ({
      ...step, next: step.next === id ? undefined : step.next, otherwise: step.otherwise === id ? undefined : step.otherwise,
    })) });
  }
  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!draft || busy) return;
    const publish = (event.nativeEvent as SubmitEvent).submitter?.getAttribute('value') === 'publish';
    setBusy(true); setError('');
    try {
      const result = await api<Flow>(root + '/flows', 'POST', {
        id: draft.id || undefined, name: draft.name, keyword: draft.keyword, steps: draft.steps, publish,
      });
      setDraft(result);
      await refresh(); notify(publish ? 'Bot published and active.' : 'Bot draft saved.');
    } catch (issue) { setError((issue as Error).message); } finally { setBusy(false); }
  }
  async function toggle(flow: Flow) {
    try {
      await api(root + '/flows/' + flow.id, 'PATCH', { enabled: !flow.enabled });
      await refresh(); notify(flow.enabled ? 'Bot paused.' : 'Bot enabled.');
    } catch (issue) { setError((issue as Error).message); }
  }
  if (!draft) return <>
    <PageTitle title="Bot builder" description="Create flows that reply, route and tag conversations automatically."
      action={<NewButton text="Create bot" onClick={() => edit()} />} />
    <ErrorText error={error} />
    {data.flows.length ? <div className="flow-grid">{data.flows.map(flow => <article className="card flow-card" key={flow.id}>
      <div className="flow-card-head"><span className="metric-icon tile-violet"><Bot size={21} /></span>
        <StatusPill status={flow.enabled ? 'Active' : flow.published ? 'Paused' : 'Draft'} /></div>
      <h3>{flow.name}</h3><p><Zap size={14} /> {flow.published?.keyword || flow.keyword}</p>
      <div className="flow-card-foot"><span>{flow.steps.length} {flow.steps.length === 1 ? 'step' : 'steps'}</span>
        <div className="table-actions">{flow.published && <Button tone="ghost" onClick={() => void toggle(flow)}>{flow.enabled ? 'Pause' : 'Enable'}</Button>}
          <Button onClick={() => edit(flow)}>Edit flow</Button></div></div>
    </article>)}</div> : <section className="card"><Empty icon={<Bot size={26} />} title="No bots yet" text="Create a flow from a message trigger and one or more actions."
      action={<NewButton text="Create your first bot" onClick={() => edit()} />} /></section>}
  </>;
  return <>
    <div className="back-row"><Button tone="ghost" onClick={() => { setDraft(undefined); setError(''); }}><ArrowLeft size={16} /> All bots</Button></div>
    <PageTitle title={draft.id ? draft.name : 'New bot'} description="Set a trigger, then connect the steps your bot should run."
      action={<StatusPill status={draft.enabled ? 'Active' : draft.published ? 'Paused' : 'Draft'} />} />
    <form onSubmit={save} className="builder-grid">
      <aside className="card builder-side">
        <h3>Flow settings</h3>
        <Field label="Bot name"><input required maxLength={100} value={draft.name} onChange={event => setDraft({ ...draft, name: event.target.value })} /></Field>
        <Field label="Trigger keyword" hint="Matches part of an incoming message. Use * to match any message."><input required maxLength={100} placeholder="order" value={draft.keyword} onChange={event => setDraft({ ...draft, keyword: event.target.value })} /></Field>
        {draft.published && <p className="form-hint">Draft changes take effect when you publish. Messages already in a flow keep their published steps.</p>}
        <ErrorText error={error} />
        <div className="builder-buttons"><Button type="submit" value="draft" disabled={busy}>Save draft</Button>
          <Button tone="primary" type="submit" value="publish" disabled={busy}><Zap size={16} /> Publish bot</Button></div>
      </aside>
      <section className="card builder-canvas" aria-label="Bot workflow">
        <div className="trigger-node"><span className="quick-icon tile-violet"><Zap size={18} /></span><span><strong>Incoming message</strong><small>{draft.keyword ? `Matches “${draft.keyword}”` : 'Waiting for a keyword'}</small></span></div>
        {draft.steps.map((step, index) => {
          const details = stepChoices.find(item => item.key === step.type)!;
          const Icon = details.icon;
          const later = draft.steps.slice(index + 1);
          const nextOptions = later.map((item, offset) => <option key={item.id} value={item.id}>Step {index + offset + 2} · {stepChoices.find(choice => choice.key === item.type)?.label}</option>);
          const [template, ...parameters] = step.type === 'template' ? step.value.split('|') : [''];
          return <div className="flow-node-wrap" key={step.id} onDragOver={event => event.preventDefault()} onDrop={event => {
            event.preventDefault(); if (dragging) moveStep(dragging, index); setDragging(undefined);
          }}>
            <div className="flow-connector" />
            <div className="flow-node">
              <header className="flow-node-head">
                <span className={`quick-icon tile-${details.tone}`}><Icon size={16} /></span><strong>{details.label}</strong>
                <div className="flow-node-actions">
                  <span className="drag-handle" title="Drag to reorder" draggable onDragStart={event => { setDragging(step.id); event.dataTransfer.setData('text/plain', step.id); }} onDragEnd={() => setDragging(undefined)}><GripVertical size={17} /></span>
                  <IconButton label={`Move step ${index + 1} up`} disabled={index === 0} onClick={() => moveStep(step.id, index - 1)}><ArrowUp size={15} /></IconButton>
                  <IconButton label={`Move step ${index + 1} down`} disabled={!later.length} onClick={() => moveStep(step.id, index + 1)}><ArrowDown size={15} /></IconButton>
                  <IconButton label={`Remove step ${index + 1}`} onClick={() => removeStep(step.id)}><Trash2 size={15} /></IconButton>
                </div>
              </header>
              <div className="flow-node-content">
                {step.type === 'reply' && <Field label="Message text" hint="Use {{name}} or {{phone}} for contact details."><textarea rows={2} maxLength={4096} value={step.value} onChange={event => patchStep(step.id, { value: event.target.value })} /></Field>}
                {step.type === 'wait' && <Field label="Minutes"><input type="number" min="1" max="10080" value={step.value} onChange={event => patchStep(step.id, { value: event.target.value })} /></Field>}
                {step.type === 'tag' && <Field label="Tag"><input maxLength={36} value={step.value} onChange={event => patchStep(step.id, { value: event.target.value })} /></Field>}
                {step.type === 'condition' && <Field label="Incoming message contains"><input maxLength={120} value={step.value} onChange={event => patchStep(step.id, { value: event.target.value })} /></Field>}
                {step.type === 'handoff' && <p className="form-hint">The bot pauses for this contact until you resume it in the inbox.</p>}
                {step.type === 'template' && <>
                  <Field label="Template"><Select value={template} onChange={event => patchStep(step.id, { value: event.target.value })}>
                    <option value="">Choose approved template</option>{templates.map(item => <option key={item.id} value={item.id}>{item.name} · {item.language}</option>)}
                  </Select></Field>
                  <ParameterFields template={templates.find(item => item.id === template)} values={parameters}
                    setValues={values => patchStep(step.id, { value: [template, ...values].join('|') })} />
                </>}
                {step.type === 'condition' && later.length > 0 && <div className="form-grid">
                  <Field label="If matched"><Select value={step.next || ''} onChange={event => patchStep(step.id, { next: event.target.value || undefined })}><option value="">Next step</option>{nextOptions}</Select></Field>
                  <Field label="If not matched"><Select value={step.otherwise || ''} onChange={event => patchStep(step.id, { otherwise: event.target.value || undefined })}><option value="">End flow</option>{nextOptions}</Select></Field>
                </div>}
              </div>
            </div>
          </div>;
        })}
        <div className="flow-connector" />
        <div className="add-step"><Select aria-label="Choose step type" value={type} onChange={event => setType(event.target.value as StepType)}>
          {stepChoices.map(choice => <option key={choice.key} value={choice.key}>{choice.label}</option>)}</Select>
          <Button onClick={() => setDraft({ ...draft, steps: [...draft.steps, { id: crypto.randomUUID(), type, value: type === 'wait' ? '1' : '' }] })}><Plus size={16} /> Add step</Button></div>
      </section>
    </form>
  </>;
}

export function Otp({ data, refresh, notify }: PageProps) {
  const root = base(data.project.id);
  const [template, setTemplate] = useState('');
  const [phone, setPhone] = useState('');
  const [params, setParams] = useState<string[]>([]);
  const [code, setCode] = useState('');
  const [request, setRequest] = useState<{ requestId: string; messageId: string; expiresAt: string; demoCode?: string }>();
  const [delivery, setDelivery] = useState<{ status: string; error?: string }>();
  const [deliveryError, setDeliveryError] = useState('');
  const [verified, setVerified] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [action, setAction] = useState<'send' | 'verify'>('send');
  const [defaultTemplate, setDefaultTemplate] = useState('');
  const [profileError, setProfileError] = useState('');
  const [savingProfile, setSavingProfile] = useState(false);
  const [historyPage, setHistoryPage] = useState(1);
  const [historySearch, setHistorySearch] = useState('');
  const [history, setHistory] = useState<{ items: OtpHistory[]; hasMore: boolean }>({ items: [], hasMore: false });
  const [historyError, setHistoryError] = useState('');
  const templates = data.templates.filter(item => item.category === 'AUTHENTICATION' && item.status === 'APPROVED');
  const selectedTemplate = templates.find(item => item.id === template);
  const messageId = request?.messageId;
  useEffect(() => {
    let active = true;
    void api<OtpProfile | null>(root + '/otp/profile').then(profile => {
      if (active && profile) { setDefaultTemplate(profile.templateId); setTemplate(profile.templateId); setParams(profile.params); }
    }).catch(issue => { if (active) setProfileError(issue.message); });
    return () => { active = false; };
  }, [root]);
  useEffect(() => {
    let active = true;
    let pending = false;
    const url = root + '/otp/history?' + new URLSearchParams({ search: historySearch, page: String(historyPage) });
    async function load() {
      if (pending || document.hidden) return;
      pending = true;
      try {
        const result = await api<typeof history>(url);
        if (active) { setHistory(result); setHistoryError(''); }
      } catch (issue) { if (active) setHistoryError((issue as Error).message); }
      finally { pending = false; }
    }
    const debounce = setTimeout(load, 180);
    const timer = setInterval(load, 3500);
    return () => { active = false; clearTimeout(debounce); clearInterval(timer); };
  }, [root, historyPage, historySearch, messageId, verified]);
  async function saveProfile(clear = false) {
    setSavingProfile(true); setProfileError('');
    try {
      const saved = await api<OtpProfile | null>(root + '/otp/profile', 'PUT', { templateId: clear ? '' : template, params });
      setDefaultTemplate(saved?.templateId || '');
      notify(saved ? 'Default OTP profile saved.' : 'Default OTP profile cleared.');
    } catch (issue) { setProfileError((issue as Error).message); } finally { setSavingProfile(false); }
  }
  useEffect(() => {
    if (!messageId) return;
    let current = true;
    let pending = false;
    async function checkDelivery() {
      if (pending || document.hidden) return;
      pending = true;
      try {
        const result = await api<{ status: string; error?: string }>(root + '/messages/' + messageId);
        if (!current) return;
        setDelivery(result);
        setDeliveryError('');
        if (['delivered', 'read', 'failed'].includes(result.status)) clearInterval(timer);
      } catch (issue) { if (current) setDeliveryError((issue as Error).message); }
      finally { pending = false; }
    }
    const timer = setInterval(checkDelivery, 3000);
    void checkDelivery();
    return () => { current = false; clearInterval(timer); };
  }, [messageId, root]);
  async function send(event: FormEvent) {
    event.preventDefault(); setError(''); setBusy(true); setAction('send');
    try {
      const issued = await api<NonNullable<typeof request>>(root + '/otp', 'POST', { phone, templateId: template, params });
      setDelivery({ status: 'queued' }); setDeliveryError(''); setRequest(issued);
      setCode(''); setVerified(false); await refresh(); notify('OTP queued.');
    } catch (issue) { setError((issue as Error).message); } finally { setBusy(false); }
  }
  async function verify(event: FormEvent) {
    event.preventDefault(); if (!request) return;
    setError(''); setBusy(true); setAction('verify');
    try {
      await api(root + '/otp/verify', 'POST', { requestId: request.requestId, code });
      setVerified(true); setCode(''); await refresh(); notify('OTP verified.');
    } catch (issue) { setError((issue as Error).message); } finally { setBusy(false); }
  }
  return <>
    <PageTitle title="OTP & verification" description="Test WhatsApp login codes for the selected project." />
    <p className="feedback section-help">RelayDesk sends these codes from this project’s WhatsApp number. To use them for customer sign-in, connect your website or app using <a href="#developer-docs">Developer docs</a>.</p>
    <div className="settings-grid">
      <section className="card settings-card">
        <div className="settings-heading"><span className="metric-icon tile-violet"><KeyRound size={20} /></span><div><h3>Send a verification code</h3><p>Use a number you control. The code expires after 5 minutes.</p></div></div>
        {!templates.length && <p className="form-hint" role="status">Create an Authentication template with a Copy Code button in WhatsApp Manager, then <a href="#templates">sync approved templates</a> into this project.</p>}
        {!data.project.connected && data.project.mode === 'live' && <p className="form-hint"><a href="#settings">Verify the WhatsApp connection</a> to send a test code.</p>}
        <form className="settings-form" onSubmit={send}>
          <Field label="WhatsApp number"><input required type="tel" value={phone} onChange={event => setPhone(event.target.value)} placeholder="+91 98765 43210" /></Field>
          <Field label="Authentication template"><Select required value={template} onChange={event => { setTemplate(event.target.value); setParams([]); }}><option value="">Choose a template</option>
            {templates.map(item => <option key={item.id} value={item.id}>{item.name} · {item.language}</option>)}</Select></Field>
          {selectedTemplate && templateParameters(selectedTemplate).length > 1 && <>
            <p className="form-hint">RelayDesk generates the first parameter as the verification code. Fill in the remaining template parameters.</p>
            <ParameterFields template={selectedTemplate} values={params} setValues={setParams} startAt={1} />
          </>}
          {action === 'send' && <ErrorText error={error} />}
          <div className="form-actions"><Button type="submit" tone="primary" disabled={busy || !selectedTemplate || (data.project.mode === 'live' && !data.project.connected)}>Send OTP</Button></div>
        </form>
        <div className="profile-controls">
          <div className="form-actions">
            <Button disabled={!selectedTemplate || savingProfile} onClick={() => void saveProfile()}>Save as OTP default</Button>
            {defaultTemplate && <Button tone="ghost" disabled={savingProfile} onClick={() => void saveProfile(true)}>Clear default</Button>}
          </div>
          {defaultTemplate && <p className="form-hint">The integration can send OTP using this default template and its saved extra parameters.</p>}
          <ErrorText error={profileError} />
        </div>
      </section>
      <section className="card settings-card">
        <div className="settings-heading"><span className="metric-icon tile-green"><ShieldCheck size={20} /></span><div><h3>Verify a code</h3><p>Enter the six digits from the test phone to check that the code works.</p></div></div>
        {!request ? <Empty icon={<Fingerprint size={23} />} title="No code requested" text="Send an OTP to start a verification." /> :
          <form className="settings-form" onSubmit={verify}>
            <div className="code-meta"><small>Request ID</small><code>{request.requestId}</code><small>Expires {fullTime(request.expiresAt)}</small></div>
            {delivery && <div className="tag-list" aria-label="OTP delivery status"><StatusPill status={delivery.status} /></div>}
            <ErrorText error={deliveryError || delivery?.error || ''} />
            {request.demoCode && !verified && <div className="feedback">Demo code <strong>{request.demoCode}</strong></div>}
            {verified ? <Pill text="Verified" tone="green" dot /> :
              <Field label="Six-digit code"><input required inputMode="numeric" autoComplete="one-time-code" pattern="[0-9]{6}" maxLength={6} placeholder="000000" value={code} onChange={event => setCode(event.target.value.replace(/\D/g, ''))} /></Field>}
            {action === 'verify' && <ErrorText error={error} />}{!verified && <FormActions label="Verify code" loading={busy} />}
          </form>}
      </section>
    </div>
    <section className="card list-card otp-history">
      <div className="card-head"><div><h3>OTP history</h3><p>Delivery and verification are tracked separately.</p></div></div>
      <div className="list-toolbar"><SearchBox value={historySearch} onChange={value => { setHistorySearch(value); setHistoryPage(1); }}
        placeholder="Search phone or request ID" /></div>
      <ErrorText error={historyError} />
      {history.items.length ? <div className="table-wrap"><table><thead>
        <tr><th>Recipient</th><th>Request</th><th>Delivery</th><th>Verification</th><th>Requested</th><th>Verified</th></tr></thead>
        <tbody>{history.items.map(item => <tr key={item.id}><td>+{item.phone}</td><td><code>{item.id}</code></td>
          <td>{item.delivery ? <StatusPill status={item.delivery} /> : '—'}{item.error && <small>{item.error}</small>}</td>
          <td><StatusPill status={item.status} /></td><td>{fullTime(item.created)}</td><td>{item.verifiedAt ? fullTime(item.verifiedAt) : '—'}</td>
        </tr>)}</tbody></table></div> : <Empty icon={<KeyRound size={21} />} title="No OTP requests found" text="New requests appear here after sending." />}
      {(historyPage > 1 || history.hasMore) && <div className="list-foot form-actions">
        <Button disabled={historyPage === 1} onClick={() => setHistoryPage(page => page - 1)}>Previous</Button>
        <Button disabled={!history.hasMore} onClick={() => setHistoryPage(page => page + 1)}>Next</Button>
      </div>}
    </section>
  </>;
}

export function Settings({ data, refresh, notify, openDeveloperDocs }: PageProps & { openDeveloperDocs: () => void }) {
  const root = base(data.project.id);
  const [settings, setSettings] = useState<ConnectionSettings>();
  const [name, setName] = useState(data.project.name);
  const [description, setDescription] = useState(data.project.description);
  const [phoneNumberId, setPhoneNumberId] = useState('');
  const [wabaId, setWabaId] = useState('');
  const [version, setVersion] = useState('v24.0');
  const [accessToken, setAccessToken] = useState('');
  const [appSecret, setAppSecret] = useState('');
  const [newKey, setNewKey] = useState('');
  const [newCallbackSecret, setNewCallbackSecret] = useState('');
  const [callbackUrl, setCallbackUrl] = useState('');
  const [rotate, setRotate] = useState(false);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const demo = data.project.mode === 'demo';
  const callback = window.location.origin + '/api/webhooks/whatsapp';
  const integration = window.location.origin + '/api/integrations/' + data.project.id;
  async function load() {
    const result = await api<ConnectionSettings>(root + '/settings');
    setSettings(result); setPhoneNumberId(result.phoneNumberId); setWabaId(result.wabaId); setVersion(result.graphVersion); setCallbackUrl(result.callbackUrl || '');
  }
  useEffect(() => { void load().catch(issue => setError(issue.message)); }, [root]);
  async function work(action: string, handler: () => Promise<void>) {
    setBusy(action); setError('');
    try { await handler(); }
    catch (issue) { setError((issue as Error).message); } finally { setBusy(''); }
  }
  async function copy(text: string) {
    try { await navigator.clipboard.writeText(text); notify('Copied to clipboard.'); }
    catch { setError('Clipboard unavailable. Select and copy the value manually.'); }
  }
  return <>
    <PageTitle title="Settings" description="Manage this project, its WhatsApp number and integration access." />
    <ErrorText error={error} />
    <div className="settings-grid">
      <section className="card settings-card">
        <div className="settings-heading"><span className="metric-icon tile-violet"><MessageSquare size={20} /></span><div><h3>Project details</h3><p>Settings apply to {data.project.name}.</p></div></div>
        <form className="settings-form" onSubmit={event => { event.preventDefault(); void work('project', async () => {
          await api(root, 'PATCH', { name, description }); await refresh(); notify('Project updated.');
        }); }}>
          <Field label="Project name"><input required maxLength={70} value={name} onChange={event => setName(event.target.value)} /></Field>
          <Field label="Description"><textarea rows={3} maxLength={240} value={description} onChange={event => setDescription(event.target.value)} /></Field>
          <FormActions label="Save project" loading={busy === 'project'} />
        </form>
      </section>
      <section className="card settings-card">
        <div className="settings-heading"><span className="metric-icon tile-green"><Link size={20} /></span><div><h3>WhatsApp Cloud API</h3><p>Connect one business number to this project.</p></div>
          <Pill text={demo ? 'Demo' : data.project.connected ? 'Connected' : 'Not verified'} tone={demo || data.project.connected ? 'green' : 'gray'} dot /></div>
        {demo && <div className="feedback">This preview simulates sending and receiving. Live credentials can be saved in the private installation.</div>}
        <form className="settings-form" onSubmit={event => { event.preventDefault(); void work('connection', async () => {
          await api(root + '/settings', 'PUT', { phoneNumberId, wabaId, graphVersion: version, ...(accessToken ? { accessToken } : {}), ...(appSecret ? { appSecret } : {}) });
          setAccessToken(''); setAppSecret(''); await Promise.all([load(), refresh()]); notify('Credentials saved. Test the connection next.');
        }); }}>
          <div className="form-grid"><Field label="Phone Number ID"><input required value={phoneNumberId} onChange={event => setPhoneNumberId(event.target.value)} disabled={demo} /></Field>
            <Field label="WhatsApp Business Account ID"><input required value={wabaId} onChange={event => setWabaId(event.target.value)} disabled={demo} /></Field></div>
          <Field label="Graph API version"><input required value={version} onChange={event => setVersion(event.target.value)} disabled={demo} /></Field>
          <Field label="Access token"><input type="password" autoComplete="off" placeholder={settings?.hasToken ? 'Saved · enter to replace' : ''} required={!settings?.hasToken && !demo} value={accessToken} onChange={event => setAccessToken(event.target.value)} disabled={demo} /></Field>
          <Field label="Meta app secret"><input type="password" autoComplete="off" placeholder={settings?.hasSecret ? 'Saved · enter to replace' : ''} required={!settings?.hasSecret && !demo} value={appSecret} onChange={event => setAppSecret(event.target.value)} disabled={demo} /></Field>
          <div className="form-actions"><Button disabled={demo || Boolean(busy)} onClick={() => void work('check', async () => {
            await api(root + '/settings/check', 'POST'); await refresh(); notify('WhatsApp connection verified.');
          })}>Test connection</Button><Button tone="primary" type="submit" disabled={demo || Boolean(busy)}>Save credentials</Button></div>
        </form>
      </section>
      <section className="card settings-card">
        <div className="settings-heading"><span className="metric-icon tile-blue"><Code2 size={20} /></span><div><h3>Webhooks & integration</h3><p>Connect Meta and your website or store.</p></div></div>
        <div className="settings-form">
          <div className="copy-row"><Field label="Webhook callback URL"><input readOnly value={callback} /></Field><IconButton label="Copy callback URL" onClick={() => void copy(callback)}><Copy size={17} /></IconButton></div>
          <div className="copy-row"><Field label="Webhook verify token"><input readOnly value={settings?.verifyToken || ''} /></Field><IconButton label="Copy verify token" onClick={() => void copy(settings?.verifyToken || '')}><Copy size={17} /></IconButton></div>
          <div className="copy-row"><Field label="Integration API base URL"><input readOnly value={integration} /></Field><IconButton label="Copy API base URL" onClick={() => void copy(integration)}><Copy size={17} /></IconButton></div>
          {!demo && <><p className="form-hint">Add this callback in your Meta app and subscribe to the messages field. Then subscribe this WhatsApp Business Account here.</p>
            <div><Button disabled={Boolean(busy) || !data.project.connected} onClick={() => void work('subscription', async () => {
              await api(root + '/settings/subscribe', 'POST'); await refresh(); notify('WhatsApp Business Account subscribed.');
            })}>Subscribe to webhooks</Button></div></>}
          <div className="docs-settings-actions">
            <Button disabled={Boolean(busy)} onClick={() => setRotate(true)}><KeyRound size={16} /> {settings?.hasApiKey ? 'Rotate API key' : 'Generate API key'}</Button>
            <Button tone="ghost" onClick={openDeveloperDocs}><Code2 size={16} /> Developer docs</Button>
          </div>
        </div>
      </section>
      <section className="card settings-card">
        <div className="settings-heading"><span className="metric-icon tile-blue"><Link size={20} /></span><div>
          <h3>Outbound integration webhook</h3><p>Send signed incoming-message, delivery and OTP verification events to your server.</p>
        </div></div>
        <form className="settings-form" onSubmit={event => { event.preventDefault(); void work('callback', async () => {
          const result = await api<{ callbackUrl?: string; secret?: string }>(root + '/settings/callback', 'PUT', { url: callbackUrl });
          setNewCallbackSecret(result.secret || ''); await load(); notify(result.callbackUrl ? 'Integration webhook saved.' : 'Integration webhook disabled.');
        }); }}>
          <Field label="Integration callback URL" hint="Public HTTPS URL. Clear this field to disable callbacks. Saving a URL issues a new signing secret.">
            <input type="url" value={callbackUrl} onChange={event => setCallbackUrl(event.target.value)} />
          </Field>
          <FormActions label="Save integration webhook" loading={busy === 'callback'} />
        </form>
      </section>
    </div>
    {rotate && <Modal title={settings?.hasApiKey ? 'Rotate project API key' : 'Generate project API key'} onClose={() => setRotate(false)}>
      <div className="modal-form"><p>{settings?.hasApiKey ? 'Rotating revokes the current key immediately. Update connected integrations with the new key.' : 'Copy the new key into your server’s secret manager. RelayDesk shows it once.'}</p>
        <ErrorText error={error} /><div className="form-actions"><Button onClick={() => setRotate(false)}>Cancel</Button>
          <Button tone="primary" disabled={Boolean(busy)} onClick={() => void work('key', async () => {
            const response = await api<{ key: string }>(root + '/settings/api-key', 'POST');
            setNewKey(response.key); setRotate(false); await load();
          })}>{settings?.hasApiKey ? 'Rotate key' : 'Generate key'}</Button></div>
      </div>
    </Modal>}
    {newKey && <Modal title="Your project API key" onClose={() => setNewKey('')}>
      <div className="modal-form"><div className="copy-row"><Field label="Key"><input readOnly value={newKey} /></Field>
        <IconButton label="Copy API key" onClick={() => void copy(newKey)}><Copy size={17} /></IconButton></div>
        <p className="form-hint">Keep this key in your server’s secrets.</p><div className="form-actions"><Button onClick={() => setNewKey('')}>Done</Button></div></div>
    </Modal>}
    {newCallbackSecret && <Modal title="Webhook signing secret" onClose={() => setNewCallbackSecret('')}>
      <div className="modal-form"><div className="copy-row"><Field label="Signing secret"><input readOnly value={newCallbackSecret} /></Field>
        <IconButton label="Copy signing secret" onClick={() => void copy(newCallbackSecret)}><Copy size={17} /></IconButton></div>
        <p className="form-hint">Store this value on your server to verify webhook signatures. It is shown once.</p>
        <div className="form-actions"><Button onClick={() => setNewCallbackSecret('')}>Done</Button></div>
      </div>
    </Modal>}
  </>;
}
