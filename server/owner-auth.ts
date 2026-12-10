import type { Application, Request, Response } from 'express';
import { rateLimit } from 'express-rate-limit';
import { createHmac, randomInt, scrypt, scryptSync, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { db, demo, key, sha256, token, transaction } from './store';
import { ownerCodeMail } from './owner-mail';

type Fail = (status: number, message: string) => never;
type Challenge = {
  token_hash: string;
  code_hash: string;
  code_expires: number;
  expires: number;
  attempts: number;
  last_send: number;
};

const sessionCookie = 'relaydesk_session';
const challengeCookie = 'relaydesk_signin';
const sessionLifetime = 12 * 3600_000;
const codeLifetime = 5 * 60_000;
const challengeLifetime = 15 * 60_000;
const resendDelay = 60_000;
const cookieToken = /^[a-f\d]{64}$/;
const passwordOptions = { N: 32768, r: 8, p: 3, maxmem: 48 * 1024 * 1024 };
function digestPassword(password: string, salt: string) {
  return new Promise<Buffer>((resolve, reject) => {
    scrypt(password, salt, 64, passwordOptions, (error, hash) => error ? reject(error) : resolve(hash));
  });
}
const loopback = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const localHost = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);
const loginInput = z.object({ email: z.string().trim().min(1).max(254), password: z.string().min(1).max(128) });
const otpInput = z.object({ code: z.string().regex(/^\d{6}$/, 'Enter the six-digit code from your email.') });

export function secureEqual(left: string, right: string) {
  const first = Buffer.from(left);
  const second = Buffer.from(right);
  return first.length === second.length && timingSafeEqual(first, second);
}

function cookieValue(request: Request, name: string) {
  const value = request.headers.cookie?.split(';').map(item => item.trim())
    .find(item => item.startsWith(name + '='))?.slice(name.length + 1);
  return value && cookieToken.test(value) ? value : undefined;
}

function cookieOptions(request: Request) {
  return { httpOnly: true, sameSite: 'strict' as const, path: '/', secure: request.secure };
}

function hmac(value: string) {
  return createHmac('sha256', key).update(value).digest('hex');
}

function ownerConfiguration(emailOtp: boolean) {
  if (demo) return;
  const email = process.env.CRM_OWNER_EMAIL?.trim().toLowerCase();
  const password = process.env.CRM_OWNER_PASSWORD;
  if (!email || !password) return;
  if (!z.email().max(254).safeParse(email).success || password.length < 12 || password.length > 128) {
    throw new Error('Set a valid CRM_OWNER_EMAIL and a CRM_OWNER_PASSWORD of 12 to 128 characters.');
  }
  db.prepare("INSERT OR IGNORE INTO app_settings(key,value) VALUES('owner_auth_salt',?)").run(token(16));
  const { value: salt } = db.prepare("SELECT value FROM app_settings WHERE key='owner_auth_salt'").get() as { value: string };
  const passwordHash = scryptSync(password, salt, 64, passwordOptions).toString('hex');
  return {
    email,
    emailOtp,
    revision: hmac(JSON.stringify(['relaydesk-owner-v1', email, passwordHash, emailOtp ? '1' : '0'])),
    salt,
    passwordHash,
  };
}

export function registerOwnerAuth(app: Application, fail: Fail) {
  const mail = ownerCodeMail();
  const owner = ownerConfiguration(mail.required);
  const sendEmail = mail.send;
  const version = db.prepare("SELECT value FROM app_settings WHERE key='owner_auth_version'");
  const readVersion = () => (version.get() as { value: string } | undefined)?.value;
  if (!demo) transaction(() => {
    const revision = owner?.revision || 'disabled';
    if (readVersion() === revision) return;
    db.prepare('DELETE FROM sessions').run();
    db.prepare('DELETE FROM owner_login_challenges').run();
    db.prepare('DELETE FROM owner_login_sends').run();
    db.prepare("INSERT OR REPLACE INTO app_settings(key,value) VALUES('owner_auth_version',?)").run(revision);
  });
  const configurationCurrent = () => Boolean(owner && readVersion() === owner.revision);
  const allowedTransport = (request: Request) => request.secure ||
    Boolean(request.ip && loopback.has(request.ip) && localHost.has(request.hostname));
  function requireSameSite(request: Request) {
    if (!allowedTransport(request)) fail(403, 'Use HTTPS to sign in to RelayDesk.');
    const origin = request.get('origin');
    if (request.get('sec-fetch-site') === 'cross-site' ||
      (origin && origin !== request.protocol + '://' + request.get('host'))) {
      fail(403, 'This request must come from RelayDesk.');
    }
  }
  function authenticated(request: Request) {
    if (demo) return true;
    const session = cookieValue(request, sessionCookie);
    return Boolean(session && allowedTransport(request) && configurationCurrent() &&
      db.prepare('SELECT 1 FROM sessions WHERE token=? AND expires>?').get(sha256(session), Date.now()));
  }
  function createSession(request: Request) {
    const previous = cookieValue(request, sessionCookie);
    if (previous) db.prepare('DELETE FROM sessions WHERE token=?').run(sha256(previous));
    db.prepare('DELETE FROM sessions WHERE expires<=?').run(Date.now());
    const value = token(32);
    db.prepare('INSERT INTO sessions(token,expires) VALUES(?,?)').run(sha256(value), Date.now() + sessionLifetime);
    return value;
  }
  function finish(request: Request, response: Response, session: string) {
    response.clearCookie(challengeCookie, cookieOptions(request));
    response.cookie(sessionCookie, session, { ...cookieOptions(request), maxAge: sessionLifetime });
    response.json({ ok: true });
  }
  function challenge(request: Request) {
    const value = cookieValue(request, challengeCookie);
    return value && configurationCurrent() && owner?.emailOtp
      ? db.prepare('SELECT * FROM owner_login_challenges WHERE token_hash=? AND expires>?')
        .get(sha256(value), Date.now()) as Challenge | undefined
      : undefined;
  }
  function emailStep(current: Challenge) {
    const [name, domain] = owner!.email.split('@');
    return {
      address: name.slice(0, 1) + '•••@' + domain,
      expiresAt: current.code_expires,
      resendAt: current.last_send + resendDelay,
    };
  }
  function consumeEmailBudget(time: number) {
    db.prepare('DELETE FROM owner_login_sends WHERE time<=?').run(time - 3600_000);
    const { total } = db.prepare('SELECT count(*) AS total FROM owner_login_sends').get() as { total: number };
    if (total >= 5) fail(429, 'Too many sign-in emails. Try again later.');
    db.prepare('INSERT INTO owner_login_sends(id,time) VALUES(?,?)').run(token(12), time);
  }
  async function sendCode(code: string) {
    if (!sendEmail) return fail(503, 'Sign-in email is unavailable. Check the server mail configuration.');
    try { await sendEmail(owner!.email, code); }
    catch {
      console.error('RelayDesk could not send a sign-in email. Check the ZeptoMail configuration.');
      return fail(503, 'The sign-in email could not be sent. Try again shortly.');
    }
  }
  const codeHash = (challengeHash: string, code: string) => hmac('relaydesk-signin:' + challengeHash + ':' + code);
  const newCode = () => String(randomInt(0, 1_000_000)).padStart(6, '0');
  const throttle = rateLimit({ windowMs: 15 * 60_000, limit: 20, standardHeaders: 'draft-8', legacyHeaders: false,
    message: { error: 'Too many sign-in attempts. Try again later.' } });
  let passwordChecks = 0;

  app.get('/api/session', (request, response) => {
    const signedIn = authenticated(request);
    const pending = !signedIn && allowedTransport(request) ? challenge(request) : undefined;
    response.json({ authenticated: signedIn, configured: demo || configurationCurrent(), demo,
      ...(pending ? { emailCode: emailStep(pending) } : {}) });
  });
  app.post('/api/login', throttle, async (request, response) => {
    requireSameSite(request);
    if (!owner || !configurationCurrent()) return fail(503, 'Owner sign-in is unavailable.');
    const input = loginInput.parse(request.body);
    if (passwordChecks >= 2) return fail(429, 'Sign-in is busy. Try again shortly.');
    passwordChecks++;
    let actual: Buffer;
    try { actual = await digestPassword(input.password, owner.salt); }
    finally { passwordChecks--; }
    const passwordMatches = secureEqual(actual.toString('hex'), owner.passwordHash);
    if (!passwordMatches || !secureEqual(input.email.toLowerCase(), owner.email)) return fail(401, 'Email or password is incorrect.');
    if (!owner.emailOtp) {
      const session = transaction(() => {
        if (!configurationCurrent()) return fail(401, 'Sign in again.');
        return createSession(request);
      });
      finish(request, response, session);
      return;
    }
    if (!sendEmail) return fail(503, 'Sign-in email is unavailable. Check the server mail configuration.');
    const time = Date.now();
    const value = token(32);
    const hash = sha256(value);
    const code = newCode();
    const current = transaction(() => {
      if (!configurationCurrent()) return fail(401, 'Sign in again.');
      consumeEmailBudget(time);
      db.prepare('DELETE FROM owner_login_challenges WHERE expires<=?').run(time);
      db.prepare(`INSERT INTO owner_login_challenges(token_hash,code_hash,code_expires,expires,attempts,last_send)
        VALUES(?,?,?,?,0,?)`).run(hash, codeHash(hash, code), time + codeLifetime, time + challengeLifetime, time);
      return { token_hash: hash, code_hash: codeHash(hash, code), code_expires: time + codeLifetime,
        expires: time + challengeLifetime, attempts: 0, last_send: time };
    });
    try { await sendCode(code); }
    catch (error) {
      db.prepare('DELETE FROM owner_login_challenges WHERE token_hash=?').run(hash);
      throw error;
    }
    transaction(() => {
      if (!configurationCurrent()) return fail(401, 'Sign in again.');
      const previous = cookieValue(request, challengeCookie);
      if (previous) db.prepare('DELETE FROM owner_login_challenges WHERE token_hash=?').run(sha256(previous));
      const session = cookieValue(request, sessionCookie);
      if (session) db.prepare('DELETE FROM sessions WHERE token=?').run(sha256(session));
    });
    response.clearCookie(sessionCookie, cookieOptions(request));
    response.cookie(challengeCookie, value, { ...cookieOptions(request), maxAge: challengeLifetime });
    response.status(202).json({ emailCode: emailStep(current) });
  });
  app.post('/api/login/resend', throttle, async (request, response) => {
    requireSameSite(request);
    const time = Date.now();
    const current = transaction(() => {
      const row = challenge(request);
      if (!row) return fail(401, 'Sign in again to request a new code.');
      if (row.last_send + resendDelay > time) return fail(429, 'Wait before requesting another code.');
      consumeEmailBudget(time);
      db.prepare('UPDATE owner_login_challenges SET last_send=? WHERE token_hash=?').run(time, row.token_hash);
      return row;
    });
    let code = newCode();
    while (secureEqual(codeHash(current.token_hash, code), current.code_hash)) code = newCode();
    await sendCode(code);
    const updated = transaction(() => {
      const row = challenge(request);
      if (!row || row.token_hash !== current.token_hash || row.last_send !== time) return fail(401, 'Sign in again to request a new code.');
      const expires = Math.min(Date.now() + codeLifetime, row.expires);
      db.prepare('UPDATE owner_login_challenges SET code_hash=?,code_expires=? WHERE token_hash=?')
        .run(codeHash(row.token_hash, code), expires, row.token_hash);
      return { ...row, code_expires: expires };
    });
    response.json({ emailCode: emailStep(updated) });
  });
  app.post('/api/login/verify', throttle, (request, response) => {
    requireSameSite(request);
    const { code } = otpInput.parse(request.body);
    const result = transaction(() => {
      const current = challenge(request);
      if (!current) return { error: 'Sign in again to request a new code.' };
      if (current.code_expires <= Date.now()) return { error: 'The code expired. Request a new code.' };
      if (!secureEqual(current.code_hash, codeHash(current.token_hash, code))) {
        if (current.attempts >= 4) {
          db.prepare('DELETE FROM owner_login_challenges WHERE token_hash=?').run(current.token_hash);
          return { error: 'Too many incorrect codes. Sign in again.' };
        }
        db.prepare('UPDATE owner_login_challenges SET attempts=attempts+1 WHERE token_hash=?').run(current.token_hash);
        return { error: 'That code is incorrect.' };
      }
      db.prepare('DELETE FROM owner_login_challenges WHERE token_hash=?').run(current.token_hash);
      return { session: createSession(request) };
    });
    if (!result.session) return fail(401, result.error || 'Sign in again.');
    finish(request, response, result.session);
  });
  app.post('/api/logout', (request, response) => {
    requireSameSite(request);
    const session = cookieValue(request, sessionCookie);
    const pending = cookieValue(request, challengeCookie);
    transaction(() => {
      if (session) db.prepare('DELETE FROM sessions WHERE token=?').run(sha256(session));
      if (pending) db.prepare('DELETE FROM owner_login_challenges WHERE token_hash=?').run(sha256(pending));
    });
    response.clearCookie(sessionCookie, cookieOptions(request));
    response.clearCookie(challengeCookie, cookieOptions(request));
    response.json({ ok: true });
  });
  return authenticated;
}
