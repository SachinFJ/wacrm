import { useEffect, useRef, useState, type FormEvent } from 'react';
import { ArrowLeft, Bot, Check, CheckCheck, CircleAlert, Clock3, FileText, FlaskConical, MessageCircle, Paperclip, Send, UserRound } from 'lucide-react';
import { contactAddress, templateParameters } from './model';
import type { Contact, Message, ProjectData, Template } from './model';
import { api, Avatar, base, Button, Empty, ErrorText, Field, FormActions, fullTime, IconButton, Modal, PageTitle, Pill, SearchBox, Select, shortTime } from './ui';

export function ParameterFields({ template, values, setValues, startAt = 0 }: { template?: Template; values: string[]; setValues: (values: string[]) => void; startAt?: number }) {
  if (!template) return null;
  const keys = templateParameters(template).slice(startAt);
  return <div className="parameter-fields">
    <div className="template-preview">{template.body || 'The content is managed by WhatsApp.'}</div>
    {keys.map((key, index) => <Field key={key} label={`Parameter {{${key}}}`}><input required maxLength={1024} value={values[index] || ''} onChange={event => {
      const next = [...values]; next[index] = event.target.value; setValues(next);
    }} /></Field>)}
  </div>;
}
interface Props {
  data: ProjectData;
  activeContact?: string;
  selectContact: (id: string | undefined) => void;
  refresh: () => Promise<void>;
  notify: (message: string) => void;
}

function MessageStatus({ message }: { message: Message }) {
  if (message.direction === 'inbound') return null;
  if (message.status === 'failed' || message.status === 'uncertain' || message.status === 'cancelled') {
    return <CircleAlert size={14} className="message-failed" aria-label={message.error || message.status} />;
  }
  if (message.status === 'queued' || message.status === 'sending') return <Clock3 size={13} aria-label={message.status} />;
  if (message.status === 'delivered' || message.status === 'read') return <CheckCheck size={16} className={message.status === 'read' ? 'message-read' : ''} aria-label={message.status} />;
  return <Check size={14} aria-label={message.status} />;
}
export function Inbox({ data, activeContact, selectContact, refresh, notify }: Props) {
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<'all' | 'unread'>('all');
  const [mobileThread, setMobileThread] = useState(Boolean(activeContact));
  const [thread, setThread] = useState<Message[]>([]);
  const [older, setOlder] = useState<Message[]>([]);
  const [hasMore, setHasMore] = useState(false);
  const [olderMore, setOlderMore] = useState(true);
  const [text, setText] = useState('');
  const [error, setError] = useState('');
  const [modal, setModal] = useState<'template' | 'simulate' | 'contact' | 'media' | null>(null);
  const [requestedTemplate, setRequestedTemplate] = useState('');
  const [params, setParams] = useState<string[]>([]);
  const [sample, setSample] = useState('');
  const [file, setFile] = useState<File>();
  const [caption, setCaption] = useState('');
  const [busy, setBusy] = useState(false);
  const [marked, setMarked] = useState<string | undefined>();
  const bottom = useRef<HTMLDivElement>(null);
  const people = [...data.contacts].sort((one, two) => (two.lastMessage || '').localeCompare(one.lastMessage || '') || one.name.localeCompare(two.name));
  const visible = people.filter(item => (filter !== 'unread' || item.unread > 0) &&
    [item.name, contactAddress(item), item.whatsappUsername, item.whatsappUserId, item.lastText].some(value => value?.toLowerCase().includes(query.toLowerCase())));
  const contact = people.find(item => item.id === activeContact) || people[0];
  const root = base(data.project.id);
  const contactPath = contact && `${root}/contacts/${contact.id}`;
  const recent = thread.at(-1)?.id;
  const displayThread = [...new Map([...older, ...thread].map(message => [message.id, message])).values()];
  const isDemo = data.project.mode === 'demo';
  const windowOpen = Boolean(contact?.lastInbound && Date.now() - Date.parse(contact.lastInbound) < 24 * 3600_000);
  const templates = data.templates.filter(item => item.status === 'APPROVED' && item.category !== 'AUTHENTICATION' && item.supportsTextBody !== false);
  const activeTemplate = templates.find(item => item.id === requestedTemplate);

  useEffect(() => {
    setThread([]); setOlder([]); setHasMore(false); setOlderMore(true); setText(''); setError('');
    if (!contactPath) return;
    let current = true;
    const load = () => api<{ messages: Message[]; hasMore: boolean }>(contactPath + '/messages')
      .then(result => { if (current) { setThread(result.messages); setHasMore(result.hasMore); } })
      .catch(issue => { if (current) setError(issue.message); });
    void load();
    const timer = setInterval(load, 3000);
    return () => { current = false; clearInterval(timer); };
  }, [contactPath]);
  useEffect(() => {
    if (recent) bottom.current?.scrollIntoView({ block: 'nearest' });
  }, [recent, mobileThread]);

  function choose(item: Contact) {
    selectContact(item.id);
    setMobileThread(true);
    if (!item.unread) return;
    setMarked(item.id);
    void api(`${root}/contacts/${item.id}`, 'PATCH', { markRead: true }).then(refresh).catch(issue => setError(issue.message));
  }
  useEffect(() => {
    if (!activeContact || activeContact === marked || !contact?.unread || activeContact !== contact.id) return;
    setMarked(activeContact);
    void api(contactPath!, 'PATCH', { markRead: true }).then(refresh).catch(issue => setError(issue.message));
  }, [activeContact, marked, contact?.id]);
  async function send(event: FormEvent, kind: 'text' | 'template' | 'simulate' | 'media' = 'text') {
    event.preventDefault();
    if (!contactPath || !contact || busy) return;
    setError(''); setBusy(true);
    try {
      if (kind === 'simulate') {
        await api(root + '/simulate', 'POST', { contactId: contact.id, text: sample });
        setSample('');
        notify('Incoming message simulated.');
      } else if (kind === 'media') {
        if (!file || file.size > 5 * 1024 * 1024) throw new Error('Choose an attachment up to 5 MB.');
        const encoded = await new Promise<string>((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(String(reader.result).split(',', 2)[1] || '');
          reader.onerror = () => reject(new Error('Could not read the attachment.'));
          reader.readAsDataURL(file);
        });
        await api(contactPath + '/media', 'POST', { name: file.name, mime: file.type, contents: encoded, caption });
        notify('Attachment queued.');
      } else {
        await api(contactPath + '/messages', 'POST', kind === 'template'
          ? { templateId: requestedTemplate, params } : { text });
        setText('');
      }
      const result = await api<{ messages: Message[]; hasMore: boolean }>(contactPath + '/messages');
      setThread(result.messages); setHasMore(result.hasMore); setModal(null);
      await refresh();
    } catch (issue) { setError((issue as Error).message); } finally { setBusy(false); }
  }
  async function loadOlder() {
    const first = displayThread[0];
    if (!contactPath || !first) return;
    try {
      const result = await api<{ messages: Message[]; hasMore: boolean }>(contactPath + '/messages?before=' + encodeURIComponent(first.time) + '&beforeId=' + encodeURIComponent(first.id));
      setOlder(items => [...result.messages, ...items]); setOlderMore(result.hasMore);
    } catch (issue) { setError((issue as Error).message); }
  }
  async function updateContact(patch: { botPaused?: boolean; optedIn?: boolean }) {
    try { await api(contactPath!, 'PATCH', patch); await refresh(); notify('Contact updated.'); }
    catch (issue) { setError((issue as Error).message); }
  }
  function openModal(next: typeof modal) {
    setError(''); setRequestedTemplate(''); setParams([]); setFile(undefined); setCaption(''); setModal(next);
  }

  return <>
    <PageTitle title="Inbox" description="Read and reply to your WhatsApp conversations." />
    <section className={`inbox card ${mobileThread ? 'mobile-thread' : ''}`}>
      <div className="thread-list">
        <div className="thread-list-head"><SearchBox value={query} onChange={setQuery} placeholder="Search conversations" />
          <div className="segmented"><button onClick={() => setFilter('all')} className={filter === 'all' ? 'selected' : ''}>All chats</button>
            <button onClick={() => setFilter('unread')} className={filter === 'unread' ? 'selected' : ''}>Unread</button></div></div>
        <div className="thread-items">
          {visible.map((item, index) => <button className={`thread-row ${item.id === contact?.id ? 'active' : ''}`} key={item.id} onClick={() => choose(item)}>
            <Avatar name={item.name} index={index} /><span className="ellipsis"><strong>{item.name}</strong><small>{item.lastText || contactAddress(item)}</small></span>
            <span className="thread-time">{shortTime(item.lastMessage)}{item.unread > 0 && <b>{item.unread}</b>}</span>
          </button>)}
          {!visible.length && <Empty icon={<MessageCircle size={21} />} title="No chats found" text="Try a different search or add a contact." />}
        </div>
      </div>
      <div className="thread-panel">
        {!contact ? <Empty icon={<MessageCircle size={29} />} title="Your inbox is empty" text="New conversations will appear here." /> : <>
          <div className="thread-header">
            <IconButton label="Back to conversations" className="icon-button mobile-back" onClick={() => setMobileThread(false)}><ArrowLeft size={20} /></IconButton>
            <Avatar name={contact.name} /><div className="ellipsis"><strong>{contact.name}</strong><small>{contactAddress(contact)}</small></div>
            <div className="thread-actions">
              {isDemo && <IconButton label="Simulate incoming message" onClick={() => openModal('simulate')}><FlaskConical size={18} /></IconButton>}
              <IconButton label="Contact details" onClick={() => openModal('contact')}><UserRound size={18} /></IconButton>
            </div>
          </div>
          <div className="thread-messages">
            {hasMore && olderMore && <Button className="older-btn" onClick={() => void loadOlder()}>Load older messages</Button>}
            {displayThread.length ? displayThread.map((message, index) => {
              const day = new Date(message.time).toLocaleDateString();
              const newDay = index === 0 || new Date(displayThread[index - 1].time).toLocaleDateString() !== day;
              const attachmentUrl = '/api' + root + '/media/' + message.id;
              return <div key={message.id} className="message-group">
                {newDay && <div className="thread-date">{new Date(message.time).toLocaleDateString([], { month: 'long', day: 'numeric', year: 'numeric' })}</div>}
                <div className={`message message-${message.direction}`}>
                  {message.mediaId && (message.mediaType === 'image' || message.mediaType === 'sticker'
                    ? <a href={attachmentUrl} target="_blank" rel="noreferrer"><img src={attachmentUrl} alt="WhatsApp attachment" loading="lazy" /></a>
                    : <a href={attachmentUrl} target="_blank" rel="noreferrer"><FileText size={16} /> Open {message.mediaType}</a>)}
                  {message.text && <div className="message-text">{message.text}</div>}
                  <div className="message-time"><time title={fullTime(message.time)}>{shortTime(message.time)}</time><MessageStatus message={message} /></div>
                  {message.error && <div className="message-error">{message.error}</div>}
                </div>
              </div>;
            }) : <Empty icon={<MessageCircle size={25} />} title="Start a conversation" text="Send a template to reach this contact." />}
            <div ref={bottom} />
          </div>
          <div className="composer">
            {!modal && <ErrorText error={error} />}
            {!isDemo && !windowOpen && <div className="composer-hint"><Clock3 size={15} /> The reply window is closed. Choose a template to message this contact.</div>}
            {contact.botPaused && <div className="composer-hint"><Bot size={15} /> Bot paused for this conversation.</div>}
            <form className="composer-input" onSubmit={send}>
              <IconButton label="Send a template" onClick={() => openModal('template')}><FileText size={20} /></IconButton>
              <IconButton label="Attach a file" disabled={!isDemo && !windowOpen} onClick={() => openModal('media')}><Paperclip size={19} /></IconButton>
              <input placeholder="Type a message…" aria-label="Message" maxLength={4096} value={text} onChange={event => setText(event.target.value)} disabled={!isDemo && !windowOpen} />
              <Button tone="primary" type="submit" disabled={busy || !text.trim() || (!isDemo && !windowOpen)}><Send size={16} /> <span>Send</span></Button>
            </form>
          </div>
        </>}
      </div>
    </section>
    {modal === 'template' && <Modal title="Send a template" onClose={() => setModal(null)}>
      <form className="modal-form" onSubmit={event => void send(event, 'template')}>
        <Field label="Approved template"><Select required value={requestedTemplate} onChange={event => { setRequestedTemplate(event.target.value); setParams([]); }}>
          <option value="">Choose a template</option>{templates.map(item => <option key={item.id} value={item.id}>{item.name} · {item.language}</option>)}
        </Select></Field>
        <ParameterFields template={activeTemplate} values={params} setValues={setParams} />
        <ErrorText error={error} /><FormActions label="Send template" loading={busy} onCancel={() => setModal(null)} />
      </form>
    </Modal>}
    {modal === 'simulate' && <Modal title="Simulate an incoming message" onClose={() => setModal(null)}>
      <form className="modal-form" onSubmit={event => void send(event, 'simulate')}>
        <Field label="Customer message" hint="This is a demo message. It can also trigger an active bot.">
          <textarea value={sample} onChange={event => setSample(event.target.value)} required maxLength={4096} rows={3} />
        </Field><ErrorText error={error} /><FormActions label="Simulate message" loading={busy} onCancel={() => setModal(null)} />
      </form>
    </Modal>}
    {modal === 'media' && <Modal title="Send an attachment" onClose={() => setModal(null)}>
      <form className="modal-form" onSubmit={event => void send(event, 'media')}>
        <Field label="File" hint="JPG, PNG, PDF, MP4, MP3 or OGG, up to 5 MB."><input type="file" required
          accept="image/jpeg,image/png,application/pdf,video/mp4,audio/mpeg,audio/ogg"
          onChange={event => setFile(event.target.files?.[0])} /></Field>
        <Field label="Caption"><input value={caption} onChange={event => setCaption(event.target.value)} maxLength={1024} /></Field>
        <ErrorText error={error} /><FormActions label="Send attachment" loading={busy} onCancel={() => setModal(null)} />
      </form>
    </Modal>}
    {modal === 'contact' && contact && <Modal title="Contact details" onClose={() => setModal(null)}>
      <div className="modal-form">
        <div className="detail-person"><Avatar name={contact.name} size="large" /><div><strong>{contact.name}</strong><p>{contactAddress(contact)}</p></div></div>
        <div className="tag-list">{contact.tags.map(tag => <Pill key={tag} text={tag} tone="violet" />)}</div>
        <label className="check-field"><input type="checkbox" checked={contact.optedIn} onChange={event => void updateContact({ optedIn: event.target.checked })} /> Opted in to WhatsApp campaigns</label>
        <label className="check-field"><input type="checkbox" checked={Boolean(contact.botPaused)} onChange={event => void updateContact({ botPaused: event.target.checked })} /> Pause the bot for this contact</label>
        <ErrorText error={error} />
      </div>
    </Modal>}
  </>;
}
