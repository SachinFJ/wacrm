import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { ArrowLeft, ArrowRight, Eye, EyeOff, LoaderCircle, LockKeyhole, Mail, ShieldCheck } from 'lucide-react';
import { api, ApiError, Button, ErrorText, Field } from './ui';

interface EmailCode {
  address: string;
  expiresAt: number;
  resendAt: number;
}

export interface OwnerSession {
  authenticated: boolean;
  configured: boolean;
  demo: boolean;
  emailCode?: EmailCode;
}

export function AuthFrame({ brand, children }: { brand: ReactNode; children: ReactNode }) {
  return <main className="auth-screen">
    <div className="auth-layout">
      <div className="auth-brand">
        {brand}
        <div className="auth-illustration" aria-hidden="true">
          <div className="auth-illustration-lock"><LockKeyhole size={53} strokeWidth={1.25} /></div>
        </div>
        <div className="auth-brand-caption"><ShieldCheck size={17} /> Private owner workspace</div>
      </div>
      <section className="auth-card" aria-labelledby="auth-title">{children}</section>
    </div>
  </main>;
}

const remaining = (time: number, clock: number) => Math.max(0, Math.ceil((time - clock) / 1000));
const duration = (seconds: number) => Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0');

export function SignIn({ session, brand, onSignIn }: {
  session: OwnerSession; brand: ReactNode; onSignIn: () => void;
}) {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [visible, setVisible] = useState(false);
  const [challenge, setChallenge] = useState(session.emailCode);
  const [code, setCode] = useState('');
  const [clock, setClock] = useState(Date.now);
  const [busy, setBusy] = useState<'login' | 'verify' | 'resend' | 'back'>();
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const codeInput = useRef<HTMLInputElement>(null);
  const resendIn = challenge ? remaining(challenge.resendAt, clock) : 0;
  const expiresIn = challenge ? remaining(challenge.expiresAt, clock) : 0;

  useEffect(() => {
    if (!challenge) return;
    codeInput.current?.focus();
    const timer = setInterval(() => setClock(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [challenge]);

  async function recoverChallenge() {
    const latest = await api<OwnerSession>('/session');
    if (latest.authenticated) onSignIn();
    else setChallenge(latest.emailCode);
  }

  async function login(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    setBusy('login'); setError(''); setNotice('');
    try {
      const result = await api<{ emailCode?: EmailCode }>('/login', 'POST', { email, password });
      setPassword(''); setVisible(false);
      if (result.emailCode) { setClock(Date.now()); setCode(''); setChallenge(result.emailCode); }
      else onSignIn();
    } catch (issue) { setError((issue as Error).message); } finally { setBusy(undefined); }
  }

  async function verify(event: FormEvent) {
    event.preventDefault();
    if (busy || !expiresIn) return;
    setBusy('verify'); setError(''); setNotice('');
    try { await api('/login/verify', 'POST', { code }); setCode(''); onSignIn(); }
    catch (issue) {
      setCode(''); setError((issue as Error).message);
      if (issue instanceof ApiError && issue.status === 401) {
        await recoverChallenge().catch(() => {});
        codeInput.current?.focus();
      }
    } finally { setBusy(undefined); }
  }

  async function resend() {
    if (busy || resendIn) return;
    setBusy('resend'); setError(''); setNotice('');
    try {
      const result = await api<{ emailCode: EmailCode }>('/login/resend', 'POST');
      setClock(Date.now()); setCode(''); setChallenge(result.emailCode); setNotice('A new code is on its way.');
    } catch (issue) {
      setError((issue as Error).message);
      await recoverChallenge().catch(() => {});
    } finally { setBusy(undefined); }
  }

  async function back() {
    if (busy) return;
    setBusy('back'); setError(''); setNotice('');
    try { await api('/logout', 'POST'); setChallenge(undefined); setCode(''); }
    catch (issue) { setError((issue as Error).message); }
    finally { setBusy(undefined); }
  }

  return <AuthFrame brand={brand}>
    <div className="auth-heading">
      <span className="auth-heading-icon" aria-hidden="true">{challenge ? <Mail size={22} /> : <LockKeyhole size={21} />}</span>
      <h1 id="auth-title">{challenge ? 'Check your email' : 'Sign in to RelayDesk'}</h1>
      {challenge
        ? <p>Enter the six-digit code sent to <strong>{challenge.address}</strong>.</p>
        : <p>Enter your owner email and password to open the workspace.</p>}
    </div>
    {!session.configured ? <p className="feedback" role="status">Owner sign-in needs server configuration. Set the owner email and password before signing in.</p>
      : challenge ? <form className="auth-form" onSubmit={verify}>
        <Field label="Email verification code"><input ref={codeInput} className="auth-code" name="code" type="text"
          inputMode="numeric" autoComplete="one-time-code" pattern="[0-9]{6}" maxLength={6} required
          placeholder="000000" value={code} onChange={event => setCode(event.target.value.replace(/\D/g, ''))} /></Field>
        <div className="auth-code-meta">
          <span>{expiresIn ? `Expires in ${duration(expiresIn)}` : 'Code expired'}</span>
          <Button tone="ghost" disabled={Boolean(busy) || resendIn > 0} onClick={() => void resend()}>
            {busy === 'resend' ? 'Sending code…' : resendIn > 0 ? `Resend in ${duration(resendIn)}` : 'Resend code'}
          </Button>
        </div>
        {notice && <p className="auth-notice" role="status">{notice}</p>}
        <ErrorText error={error} />
        <Button className="auth-submit" tone="primary" type="submit" disabled={Boolean(busy) || !expiresIn || code.length !== 6}>
          {busy === 'verify' ? <>Verifying… <LoaderCircle className="spin" size={17} /></> : <>Verify email code <ArrowRight size={17} /></>}
        </Button>
        <Button tone="ghost" className="auth-back" disabled={Boolean(busy)} onClick={() => void back()}>
          <ArrowLeft size={16} /> Back to sign in
        </Button>
      </form> : <form className="auth-form" onSubmit={login}>
        <Field label="Email address"><input name="username" type="email" autoComplete="username" autoCapitalize="none" spellCheck={false}
          maxLength={254} placeholder="you@example.com" required value={email} onChange={event => setEmail(event.target.value)} /></Field>
        <div className="auth-password">
          <Field label="Password"><input name="password" type={visible ? 'text' : 'password'} autoComplete="current-password"
            maxLength={128} required value={password} onChange={event => setPassword(event.target.value)} /></Field>
          <button type="button" className="icon-button" aria-label={visible ? 'Hide password' : 'Show password'}
            onClick={() => setVisible(current => !current)}>{visible ? <EyeOff size={19} /> : <Eye size={19} />}</button>
        </div>
        <ErrorText error={error} />
        <Button className="auth-submit" type="submit" tone="primary" disabled={Boolean(busy)}>
          {busy === 'login' ? <>Signing in… <LoaderCircle className="spin" size={17} /></> : <>Sign in <ArrowRight size={17} /></>}
        </Button>
      </form>}
  </AuthFrame>;
}
