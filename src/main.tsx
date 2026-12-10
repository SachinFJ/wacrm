import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { createRoot } from 'react-dom/client';
import {
  Activity, ArrowRight, Bot, Boxes, ChevronDown, ChevronRight, CircleHelp, Code2, FileText, FlaskConical,
  KeyRound, LayoutGrid, LockKeyhole, LogOut, Menu, MessageSquareText, Plus, Send, Settings2, ShieldCheck, UsersRound, X,
} from 'lucide-react';
import { Bots, Otp, Settings } from './Automation';
import { Dashboard } from './Dashboard';
import { DeveloperDocs } from './DeveloperDocs';
import { Inbox } from './Inbox';
import type { Project, ProjectData } from './model';
import { ActivityLog, Campaigns, Consent, Contacts, Templates } from './WorkspacePages';
import { api, Avatar, base, Button, Empty, ErrorText, Field, FormActions, IconButton, Modal, SuccessMark } from './ui';
import './styles.css';

const nav = [
  { label: 'Workspace', pages: [
    { key: 'overview', label: 'Overview', icon: LayoutGrid },
    { key: 'inbox', label: 'Inbox', icon: MessageSquareText },
    { key: 'contacts', label: 'Contacts', icon: UsersRound },
  ] },
  { label: 'Messaging', pages: [
    { key: 'campaigns', label: 'Campaigns', icon: Send },
    { key: 'templates', label: 'Templates', icon: FileText },
    { key: 'bots', label: 'Bot builder', icon: Bot },
    { key: 'otp', label: 'OTP & verification', icon: KeyRound },
  ] },
  { label: 'Management', pages: [
    { key: 'consent', label: 'Consent', icon: ShieldCheck },
    { key: 'activity', label: 'Activity log', icon: Activity },
    { key: 'settings', label: 'Settings', icon: Settings2 },
    { key: 'developer-docs', label: 'Developer docs', icon: Code2 },
  ] },
] as const;
const allPages = nav.flatMap(group => [...group.pages]);
type Page = typeof allPages[number]['key'];
const pageFromHash = () => allPages.find(item => item.key === window.location.hash.slice(1))?.key || 'overview';
interface Session { authenticated: boolean; needsSetup: boolean; demo: boolean }

function Logo() {
  return <div className="brand"><div className="brand-mark"><MessageSquareText size={22} strokeWidth={2.05} /></div>
    <div><strong>RelayDesk</strong><small>WhatsApp CRM</small></div></div>;
}
function SignIn({ session, onSignIn }: { session: Session; onSignIn: () => void }) {
  const [password, setPassword] = useState('');
  const [setupKey, setSetupKey] = useState('');
  const [askSetupKey, setAskSetupKey] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function submit(event: FormEvent) {
    event.preventDefault(); setBusy(true); setError('');
    try {
      await api(session.needsSetup ? '/setup' : '/login', 'POST', { password }, setupKey ? { 'x-setup-token': setupKey } : undefined);
      onSignIn();
    } catch (issue) {
      const message = (issue as Error).message;
      setError(message); if (message.includes('setup key')) setAskSetupKey(true);
    } finally { setBusy(false); }
  }
  return <main className="auth-screen"><div className="auth-card card">
    <Logo /><div className="empty-icon"><LockKeyhole size={23} /></div>
    <h1>{session.needsSetup ? 'Set up your private workspace' : 'Sign in to RelayDesk'}</h1>
    <p>{session.needsSetup ? 'Create the password for your owner account.' : 'Enter the password for your owner account.'}</p>
    <form className="settings-form" onSubmit={submit}>
      <Field label="Owner password"><input required minLength={12} maxLength={128} type="password" autoComplete={session.needsSetup ? 'new-password' : 'current-password'}
        value={password} onChange={event => setPassword(event.target.value)} /></Field>
      {askSetupKey && <Field label="Server setup key"><input autoComplete="off" type="password" value={setupKey} required onChange={event => setSetupKey(event.target.value)} /></Field>}
      <ErrorText error={error} /><Button type="submit" tone="primary" disabled={busy}>{session.needsSetup ? 'Create owner account' : 'Sign in'} <ArrowRight size={16} /></Button>
    </form>
  </div></main>;
}
function Workspace({ session, onSignOut }: { session: Session; onSignOut: () => void }) {
  const [projects, setProjects] = useState<Project[]>([]);
  const [active, setActive] = useState(localStorage.getItem('relaydesk-project') || '');
  const [contact, setContact] = useState<string>();
  const [startNew, setStartNew] = useState(false);
  const [data, setData] = useState<ProjectData>();
  const [page, setPage] = useState<Page>(pageFromHash);
  const [days, setDays] = useState(7);
  const [loaded, setLoaded] = useState(false);
  const [newProject, setNewProject] = useState(false);
  const [sidebar, setSidebar] = useState(false);
  const [projectMenu, setProjectMenu] = useState(false);
  const [profileMenu, setProfileMenu] = useState(false);
  const [help, setHelp] = useState(false);
  const [busy, setBusy] = useState(false);
  const [projectError, setProjectError] = useState('');
  const [loadError, setLoadError] = useState('');
  const [toast, setToast] = useState('');
  const toastTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const selected = useRef({ active, days });
  selected.current = { active, days };
  const navEntry = allPages.find(item => item.key === page)!;
  const project = projects.find(item => item.id === active);
  const unread = data?.contacts.reduce((total, item) => total + (item.archived ? 0 : item.unread), 0) || 0;
  const projectMenuRef = useRef<HTMLDivElement>(null);
  const profileMenuRef = useRef<HTMLDivElement>(null);

  const notify = useCallback((message: string) => {
    setToast(message); clearTimeout(toastTimer.current);
    toastTimer.current = setTimeout(() => setToast(''), 3300);
  }, []);
  useEffect(() => () => clearTimeout(toastTimer.current), []);
  const loadProjects = useCallback(async () => {
    try {
      const found = await api<Project[]>('/projects');
      setProjects(found);
      setActive(current => found.some(item => item.id === current) ? current : found[0]?.id || '');
    } catch (issue) { setLoadError((issue as Error).message); } finally { setLoaded(true); }
  }, []);
  useEffect(() => { void loadProjects(); }, [loadProjects]);

  const refresh = useCallback(async () => {
    if (!active) return;
    try {
      const latest = await api<ProjectData>(base(active) + '?days=' + days);
      if (selected.current.active !== active || selected.current.days !== days) return;
      setLoadError('');
      setData(latest);
      setProjects(current => current.map(item => item.id === active ? latest.project : item));
    } catch (issue) {
      if (selected.current.active === active) setLoadError((issue as Error).message);
    }
  }, [active, days]);
  useEffect(() => {
    if (!active) return;
    localStorage.setItem('relaydesk-project', active);
    void refresh();
    const timer = setInterval(() => { if (!document.hidden) void refresh(); }, 4500);
    return () => clearInterval(timer);
  }, [refresh, active]);
  useEffect(() => {
    const hashChanged = () => { setPage(pageFromHash()); setContact(undefined); setStartNew(false); };
    window.addEventListener('hashchange', hashChanged);
    return () => window.removeEventListener('hashchange', hashChanged);
  }, []);
  useEffect(() => {
    const closeMenus = (event: PointerEvent) => {
      if (!(event.target instanceof Node)) return;
      if (!projectMenuRef.current?.contains(event.target)) setProjectMenu(false);
      if (!profileMenuRef.current?.contains(event.target)) setProfileMenu(false);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') { setProjectMenu(false); setProfileMenu(false); setSidebar(false); }
    };
    document.addEventListener('pointerdown', closeMenus); document.addEventListener('keydown', escape);
    return () => { document.removeEventListener('pointerdown', closeMenus); document.removeEventListener('keydown', escape); };
  }, []);
  function navigate(next: string, contactId?: string, create = false) {
    if (!allPages.some(item => item.key === next)) return;
    setPage(next as Page); setContact(contactId); setSidebar(false); setStartNew(create);
    window.history.pushState(null, '', '#' + next);
    window.scrollTo(0, 0);
  }
  function swap(project: Project) {
    setActive(project.id); setContact(undefined); setStartNew(false); setProjectMenu(false); setSidebar(false); setLoadError('');
  }
  function openProject() {
    setProjectMenu(false); setProjectError(''); setNewProject(true); setSidebar(false);
  }
  async function addProject(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); setBusy(true); setProjectError('');
    try {
      const input = Object.fromEntries(new FormData(event.currentTarget));
      const created = await api<Project>('/projects', 'POST', input);
      setProjects(items => [...items, created]); swap(created); setNewProject(false); navigate('overview'); notify('Project created.');
    } catch (issue) { setProjectError((issue as Error).message); } finally { setBusy(false); }
  }
  async function signOut() {
    try { await api('/logout', 'POST'); onSignOut(); } catch (issue) { notify((issue as Error).message); }
  }
  const visibleData = data?.project.id === active ? data : undefined;
  const props = visibleData ? { data: visibleData, refresh, notify } : undefined;
  return <div className="app-shell">
    {sidebar && <button className="mobile-scrim" aria-label="Close navigation" onClick={() => setSidebar(false)} />}
    <aside className={`sidebar ${sidebar ? 'sidebar-open' : ''}`}>
      <div className="sidebar-brand"><Logo /><IconButton className="icon-button sidebar-close" label="Close navigation" onClick={() => setSidebar(false)}><X size={20} /></IconButton></div>
      <div className="project-panel" ref={projectMenuRef}>
        <div className="section-label">Projects <button type="button" aria-label="Add project" title="Add project" onClick={openProject}><Plus size={16} /></button></div>
        <button className="project-switch" type="button" onClick={() => setProjectMenu(!projectMenu)} aria-expanded={projectMenu} aria-label="Switch project">
          <span className="project-key">{project?.name.trim()[0]?.toUpperCase() || <Boxes size={16} />}</span>
          <span className="project-switch-copy"><strong>{project?.name || 'Select project'}</strong><small>{projects.length} {projects.length === 1 ? 'project' : 'projects'}</small></span>
          <ChevronDown size={15} />
        </button>
        {projectMenu && <div className="dropdown project-dropdown">
          <span className="dropdown-caption">Your projects</span>
          {projects.map(item => <button type="button" key={item.id} onClick={() => swap(item)}><span className="project-key">{item.name[0].toUpperCase()}</span><span>{item.name}</span>{item.id === active && <SuccessMark />}</button>)}
          <button type="button" onClick={openProject}><Plus size={17} /><span>Add project</span></button>
        </div>}
      </div>
      <nav aria-label="Workspace navigation" className="side-nav">
        {nav.map(group => <div className="nav-group" key={group.label}><div className="section-label">{group.label}</div>
          {group.pages.map(({ key, label, icon: Icon }) => <a href={'#' + key} key={key} className={key === page ? 'nav-active' : ''} aria-current={page === key ? 'page' : undefined}
            aria-description={key === 'inbox' && unread > 0 ? `${unread} unread` : undefined}
            onClick={event => { event.preventDefault(); navigate(key); }}><Icon size={18} strokeWidth={1.8} /><span>{label}</span>
            {key === 'inbox' && unread > 0 && <small className="nav-counter" aria-hidden="true">{unread}</small>}</a>)}</div>)}
      </nav>
      <div className="sidebar-foot"><div className="owner-icon"><LockKeyhole size={16} /></div><div><strong>Private workspace</strong><small>Owner access only</small></div></div>
    </aside>
    <div className="shell-main">
      <header className="topbar">
        <div className="breadcrumb"><IconButton className="icon-button menu-toggle" label="Open navigation" onClick={() => setSidebar(true)}><Menu size={23} /></IconButton>
          <span className="breadcrumb-home">Workspace</span><ChevronRight className="breadcrumb-divider" size={15} /><strong>{navEntry.label}</strong></div>
        <div className="top-actions">
          {session.demo && <span className="demo-pill"><FlaskConical size={14} /> Demo mode</span>}
          <IconButton label="Help" onClick={() => setHelp(true)}><CircleHelp size={20} /></IconButton>
          <div className="top-divider" />
          <div className="profile-menu" ref={profileMenuRef}>
            <button type="button" className="profile-button" aria-label="Owner menu" aria-expanded={profileMenu} onClick={() => setProfileMenu(!profileMenu)}>
              <Avatar name="Owner" size="small" index={0} /><span>Owner</span><ChevronDown size={14} /></button>
            {profileMenu && <div className="dropdown profile-dropdown"><span className="dropdown-caption">Owner account</span>
              <button type="button" onClick={() => { setProfileMenu(false); navigate('settings'); }}><Settings2 size={16} /> Project settings</button>
              {!session.demo && <button type="button" onClick={() => void signOut()}><LogOut size={16} /> Sign out</button>}</div>}
          </div>
        </div>
      </header>
      <main className="main-content">
        <ErrorText error={loadError} />
        {!loaded || (active && !props && !loadError) ? <div className="loading card" role="status"><span className="loader" /> Loading workspace…</div> : !props
          ? <section className="card first-project"><Empty icon={<Boxes size={30} />} title="Create your first project"
            text="Each project has its own inbox, contact list and WhatsApp connection." action={<Button tone="primary" onClick={openProject}><Plus size={18} /> Add project</Button>} /></section>
          : <div key={active + ':' + page}>
            {page === 'overview' && <Dashboard data={props.data} navigate={navigate} days={days} setDays={setDays} />}
            {page === 'inbox' && <Inbox {...props} activeContact={contact} selectContact={setContact} />}
            {page === 'contacts' && <Contacts {...props} openChat={id => navigate('inbox', id)} />}
            {page === 'campaigns' && <Campaigns {...props} startNew={startNew} />}
            {page === 'templates' && <Templates {...props} openSettings={() => navigate('settings')} />}
            {page === 'bots' && <Bots {...props} startNew={startNew} />}
            {page === 'otp' && <Otp {...props} />}
            {page === 'consent' && <Consent {...props} />}
            {page === 'activity' && <ActivityLog {...props} />}
            {page === 'settings' && <Settings {...props} openDeveloperDocs={() => navigate('developer-docs')} />}
            {page === 'developer-docs' && <DeveloperDocs {...props} openSettings={() => navigate('settings')} />}
          </div>}
      </main>
    </div>
    {newProject && <Modal title="Add project" onClose={() => setNewProject(false)}>
      <form onSubmit={addProject} className="modal-form">
        <Field label="Project name"><input name="name" required maxLength={70} placeholder="e.g. Store support" /></Field>
        <Field label="Description"><textarea name="description" rows={3} maxLength={240} placeholder="What is this project for?" /></Field>
        <ErrorText error={projectError} /><FormActions label="Create project" loading={busy} onCancel={() => setNewProject(false)} />
      </form>
    </Modal>}
    {help && <Modal title="Workspace help" onClose={() => setHelp(false)}><div className="modal-form">
      <p>Use the project switcher to keep numbers, conversations and workflows separate.</p>
      {session.demo ? <div className="feedback"><FlaskConical size={17} /> Demo mode simulates messages and OTPs. No WhatsApp account is connected.</div>
        : <p>Open Settings to connect Meta and find your project's webhook and integration details.</p>}
      <div className="form-actions"><Button onClick={() => { setHelp(false); navigate('settings'); }}>Open settings <ArrowRight size={15} /></Button></div>
    </div></Modal>}
    {toast && <div className="toast" role="status"><span><SuccessMark /></span>{toast}<IconButton label="Dismiss notification" onClick={() => setToast('')}><X size={16} /></IconButton></div>}
  </div>;
}
function App() {
  const [session, setSession] = useState<Session>();
  const [error, setError] = useState('');
  function load() {
    setError('');
    void api<Session>('/session').then(setSession).catch(issue => setError(issue.message));
  }
  useEffect(load, []);
  if (error) return <main className="auth-screen"><div className="auth-card card"><Logo /><ErrorText error={error} /><Button onClick={load}>Try again</Button></div></main>;
  if (!session) return <main className="auth-screen"><div className="loading"><span className="loader" />Loading RelayDesk…</div></main>;
  return session.authenticated ? <Workspace session={session} onSignOut={load} /> : <SignIn session={session} onSignIn={load} />;
}
createRoot(document.getElementById('root')!).render(<App />);
