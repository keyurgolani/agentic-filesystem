// Password login: one owner password, set at deploy time through .env.
//
//   AFS_PASSWORD_HASH  scrypt$N$r$p$salt$hash (base64url salt and hash), made by `bin/afs set-password`
//   AFS_PASSWORD       plaintext fallback, hashed in memory at startup (a warning says to switch)
//
// Neither set: the app stays open (the UI shows a banner). Sessions are random 256-bit ids in an
// HttpOnly, SameSite=Strict cookie; only their SHA-256 is stored (app.db). Changing the hash
// signs everyone out. Failed logins back off per client IP.
import crypto from 'node:crypto';
import { promisify } from 'node:util';

const scrypt = promisify(crypto.scrypt);
const b64 = (buf) => Buffer.from(buf).toString('base64url');

export const SCRYPT_DEFAULTS = { N: 32768, r: 8, p: 1, keylen: 32 };
const maxmem = (N, r, p) => 128 * N * r * p + 16 * 1024 * 1024;

/** A self-describing scrypt hash of a password. */
export async function makeHash(password, opts = {}) {
  const { N, r, p, keylen } = { ...SCRYPT_DEFAULTS, ...opts };
  const salt = crypto.randomBytes(16);
  const key = await scrypt(String(password).normalize('NFC'), salt, keylen, { N, r, p, maxmem: maxmem(N, r, p) });
  return `scrypt$${N}$${r}$${p}$${b64(salt)}$${b64(key)}`;
}

/** {N, r, p, salt, key} or null when the string is not a valid hash. */
export function parseHash(s) {
  if (typeof s !== 'string') return null;
  const m = /^scrypt\$(\d+)\$(\d+)\$(\d+)\$([A-Za-z0-9_-]{16,})\$([A-Za-z0-9_-]{16,})$/.exec(s.trim());
  if (!m) return null;
  const [N, r, p] = [Number(m[1]), Number(m[2]), Number(m[3])];
  if (N < 1024 || N > 2 ** 22 || (N & (N - 1)) !== 0 || r < 1 || r > 64 || p < 1 || p > 16) return null;
  const salt = Buffer.from(m[4], 'base64url');
  const key = Buffer.from(m[5], 'base64url');
  if (salt.length < 8 || key.length < 16) return null;
  return { N, r, p, salt, key };
}

/** Constant-time check of a password against a parsed hash. */
export async function verifyPassword(password, h) {
  if (!h || typeof password !== 'string' || password.length > 1024) return false;
  const got = await scrypt(password.normalize('NFC'), h.salt, h.key.length, { N: h.N, r: h.r, p: h.p, maxmem: maxmem(h.N, h.r, h.p) });
  return got.length === h.key.length && crypto.timingSafeEqual(got, h.key);
}

export const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');

export const COOKIE = 'afs_session';
export const REMEMBER_DAYS = 30;
const SESSION_IDLE_MS = 12 * 3600_000; // a session cookie (not "keep me signed in") expires after 12 h idle

/**
 * Set up auth from the environment. `db` provides sessions and meta storage (see appdb.js).
 * Returns { enabled, plaintext, check(req), login(req, res, body), logout, logoutAll, status } helpers.
 */
export async function createAuth(env, db, log = console) {
  let hashString = (env.AFS_PASSWORD_HASH || '').trim().replace(/^'(.*)'$/, '$1');
  let plaintext = false;
  let parsed = null;
  if (hashString) {
    parsed = parseHash(hashString);
    if (!parsed) {
      log.error('AFS_PASSWORD_HASH is not a valid scrypt$N$r$p$salt$hash string; the app refuses to start open. Run bin/afs set-password.');
      throw new Error('invalid AFS_PASSWORD_HASH');
    }
  } else if (env.AFS_PASSWORD) {
    hashString = await makeHash(env.AFS_PASSWORD);
    parsed = parseHash(hashString);
    plaintext = true;
    log.warn('auth: AFS_PASSWORD (plaintext) is set. Switch to a hash: run bin/afs set-password, then remove the AFS_PASSWORD line.');
  }
  const enabled = !!parsed;
  // A changed password (hash) signs everyone out. Plaintext passwords are fingerprinted by
  // themselves (not their random-salted hash), so restarts keep sessions.
  const fingerprint = enabled ? sha256(plaintext ? 'plain:' + sha256(env.AFS_PASSWORD) : 'hash:' + hashString) : 'open';
  if (db.getMeta('auth_fingerprint') !== fingerprint) {
    const n = db.clearSessions();
    db.setMeta('auth_fingerprint', fingerprint);
    if (n) log.log(`auth: password changed; signed out ${n} session(s)`);
  }

  // ---- rate limit per client IP
  const failures = new Map(); // ip -> { n, until }
  const ipOf = (req) => (req.socket.remoteAddress || '?').replace(/^::ffff:/, '');
  function lockedFor(ip) {
    const f = failures.get(ip);
    if (!f || !f.until) return 0;
    return Math.max(0, f.until - Date.now());
  }
  function fail(ip) {
    const f = failures.get(ip) ?? { n: 0, until: 0 };
    f.n++;
    if (f.n >= 5) f.until = Date.now() + Math.min(15 * 60_000, 1000 * 2 ** (f.n - 5));
    failures.set(ip, f);
    log.warn(`auth: failed sign-in from ${ip} (${f.n} in a row${f.until ? `, locked ${Math.round(lockedFor(ip) / 1000)} s` : ''})`);
    return f;
  }

  function cookieOf(req) {
    const h = req.headers.cookie || '';
    for (const part of h.split(';')) {
      const i = part.indexOf('=');
      if (i > 0 && part.slice(0, i).trim() === COOKIE) return part.slice(i + 1).trim();
    }
    return null;
  }

  /** The session row for this request, or null. Sliding expiry for session cookies. */
  function sessionOf(req) {
    if (!enabled) return null;
    const id = cookieOf(req);
    if (!id || !/^[A-Za-z0-9_-]{40,64}$/.test(id)) return null;
    const row = db.getSession(sha256(id));
    if (!row) return null;
    const now = Date.now();
    if (row.expires_at < now) {
      db.deleteSession(row.id_hash);
      return null;
    }
    if (now - row.last_seen > 60_000) db.touchSession(row.id_hash, now, row.persistent ? row.expires_at : now + SESSION_IDLE_MS);
    return row;
  }

  const cookieHeader = (value, maxAge) =>
    `${COOKIE}=${value}; HttpOnly; SameSite=Strict; Path=/${maxAge != null ? `; Max-Age=${maxAge}` : ''}`;

  return {
    enabled,
    plaintext,
    /** True when the request may use the user API. */
    allowed(req) {
      return !enabled || !!sessionOf(req);
    },
    status(req) {
      return { enabled, signedIn: enabled ? !!sessionOf(req) : false, open: !enabled };
    },
    /** The stored hash of the request's session (null when signed out or sign-in is off). */
    sessionHash(req) {
      return sessionOf(req)?.id_hash ?? null;
    },
    async login(req, body) {
      if (!enabled) return { status: 400, body: { error: 'no password is set' } };
      const ip = ipOf(req);
      const wait = lockedFor(ip);
      if (wait > 0) return { status: 429, body: { error: `Too many attempts. Try again in ${Math.ceil(wait / 1000)} s.`, retryAfter: Math.ceil(wait / 1000) }, headers: { 'retry-after': String(Math.ceil(wait / 1000)) } };
      const ok = await verifyPassword(typeof body.password === 'string' ? body.password : '', parsed);
      if (!ok) {
        const f = fail(ip);
        const locked = lockedFor(ip);
        return {
          status: 401,
          body: { error: locked ? `Wrong password. Wait ${Math.ceil(locked / 1000)} s before the next try.` : 'Wrong password.', attempts: f.n },
        };
      }
      failures.delete(ip);
      const id = crypto.randomBytes(32).toString('base64url');
      const remember = body.remember === true;
      const now = Date.now();
      const expires = remember ? now + REMEMBER_DAYS * 86_400_000 : now + SESSION_IDLE_MS;
      db.createSession({ id_hash: sha256(id), created_at: now, expires_at: expires, last_seen: now, persistent: remember ? 1 : 0, ua: String(req.headers['user-agent'] || '').slice(0, 200), ip });
      log.log(`auth: signed in from ${ip}${remember ? ' (kept for 30 days)' : ''}`);
      return { status: 200, body: { ok: true }, headers: { 'set-cookie': cookieHeader(id, remember ? REMEMBER_DAYS * 86400 : null) } };
    },
    logout(req) {
      const id = cookieOf(req);
      if (id) db.deleteSession(sha256(id));
      return { status: 200, body: { ok: true }, headers: { 'set-cookie': cookieHeader('', 0) } };
    },
    logoutAll(req) {
      const n = db.clearSessions();
      log.log(`auth: signed out everywhere (${n} session(s)) from ${ipOf(req)}`);
      return { status: 200, body: { ok: true, sessions: n }, headers: { 'set-cookie': cookieHeader('', 0) } };
    },
  };
}
