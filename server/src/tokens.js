// Scoped tokens in <data>/secrets (0700; files 0600). Rotate one by deleting it and restarting.
//   agent    the interactive Claude session: read, reply, propose, ask, annotate, leases
//   runner   the background runner (profile agent): the same agent API, always as mode runner
//   applier  afs-apply (host service, container or CLI): fetch approved plans, report results
//   worker   the worker's internal API (events, annotations, progress, plan drafts)
// None of them can approve a plan or change a setting: those need a signed-in UI session.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.js';

export const SECRETS = path.join(config.dataDir, 'secrets');
export const NAMES = ['agent', 'runner', 'applier', 'worker'];
const cache = new Map();

/** Create the secrets folder and any missing token; move a pre-split <data>/<name>.token in. */
export function ensureTokens(log = console) {
  fs.mkdirSync(SECRETS, { recursive: true, mode: 0o700 });
  fs.chmodSync(SECRETS, 0o700);
  for (const name of NAMES) {
    const fp = path.join(SECRETS, `${name}.token`);
    const legacy = path.join(config.dataDir, `${name}.token`);
    if (!fs.existsSync(fp) && fs.existsSync(legacy)) {
      fs.renameSync(legacy, fp);
      log.log(`tokens: moved ${name}.token into secrets/`);
    }
    try {
      fs.writeFileSync(fp, crypto.randomBytes(32).toString('base64url') + '\n', { mode: 0o600, flag: 'wx' });
      log.log(`tokens: created ${name}.token`);
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
    }
    fs.chmodSync(fp, 0o600);
  }
  // The CSRF key signs the per-session token the UI sends with approvals.
  const key = path.join(SECRETS, 'csrf.key');
  try {
    fs.writeFileSync(key, crypto.randomBytes(32).toString('base64url') + '\n', { mode: 0o600, flag: 'wx' });
  } catch (e) {
    if (e.code !== 'EEXIST') throw e;
  }
}

export function token(name) {
  if (!cache.has(name)) cache.set(name, Buffer.from(fs.readFileSync(path.join(SECRETS, `${name}.token`), 'utf8').trim()));
  return cache.get(name);
}
const same = (a, b) => a.length === b.length && crypto.timingSafeEqual(a, b);

/** The role of a request's credentials: agent | runner | applier (Bearer), worker (x-afs-token), or null. */
export function roleOf(req) {
  const m = /^Bearer\s+(.+)$/i.exec(req.headers.authorization || '');
  if (m) {
    const got = Buffer.from(m[1].trim());
    for (const name of ['agent', 'runner', 'applier']) {
      let t;
      try {
        t = token(name);
      } catch {
        continue; // a token file that does not exist yet (runner before the first init)
      }
      if (same(got, t)) return name;
    }
    return 'invalid';
  }
  const w = req.headers['x-afs-token'];
  if (w != null) return same(Buffer.from(String(w)), token('worker')) ? 'worker' : 'invalid';
  return null;
}

export const workerToken = () => token('worker').toString();

/** The CSRF token for a session (sign-in off: one per server). */
export function csrfFor(sessionIdHash) {
  const key = fs.readFileSync(path.join(SECRETS, 'csrf.key'), 'utf8').trim();
  return crypto.createHmac('sha256', key).update('csrf:' + (sessionIdHash || 'open')).digest('base64url');
}
