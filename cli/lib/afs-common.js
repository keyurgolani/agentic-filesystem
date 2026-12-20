// Shared by afs, afs-listen and afs-runner (Node 22+, stdlib only): where the deployment is, which
// server and token to use, API v1 negotiation, and the lease cache that lets `afs reply` carry the
// lease a listener claimed (X-AFS-Lease) so a takeover fences it.
'use strict';
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

/** The deployment folder: AFS_HOME, else the folder above the bin/ link this was started from (when it holds .env or data/), else the cwd. */
function afsHome(argv1 = process.argv[1]) {
  if (process.env.AFS_HOME) return path.resolve(process.env.AFS_HOME.replace(/^~(?=\/|$)/, os.homedir()));
  // The link's own location (not its target): bin/afs in a deployment folder points into the repo.
  const cand = path.dirname(path.dirname(path.resolve(argv1 || '.')));
  if (fs.existsSync(path.join(cand, '.env')) || fs.existsSync(path.join(cand, 'data'))) return cand;
  return process.cwd();
}

/** One non-secret key from the deployment's .env (the port), so the default URL matches it. */
function envPort(home) {
  try {
    for (const l of fs.readFileSync(path.join(home, '.env'), 'utf8').split('\n')) {
      const m = /^\s*(?:AFS_PORT|APP_PORT)\s*=\s*['"]?(\d{2,5})['"]?\s*$/.exec(l);
      if (m) return m[1];
    }
  } catch {}
  return '10109';
}

function setup(argv1) {
  const HOME = afsHome(argv1);
  const BASE = (process.env.AFS_URL || process.env.NASB_URL || `http://127.0.0.1:${envPort(HOME)}`).replace(/\/+$/, '');
  const DATA = process.env.AFS_DATA || path.join(HOME, 'data');
  return { HOME, BASE, DATA };
}

/** The token file: AFS_TOKEN_FILE (the runner's), else the deployment's agent token (after or before the data split). */
function tokenFile(DATA) {
  if (process.env.AFS_TOKEN_FILE) return process.env.AFS_TOKEN_FILE;
  const c = [path.join(DATA, 'server', 'secrets', 'agent.token'), path.join(DATA, 'secrets', 'agent.token'), path.join(DATA, 'agent.token')];
  return c.find((f) => fs.existsSync(f)) || c[0];
}

// ------------------------------------------------------------------ the lease cache

function cacheDir(BASE) {
  const root = process.env.AFS_CACHE_DIR || path.join(process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache'), 'agentic-filesystem');
  return path.join(root, crypto.createHash('sha1').update(BASE).digest('hex').slice(0, 10));
}

function leaseCache(BASE) {
  const dir = cacheDir(BASE);
  const fp = path.join(dir, 'leases.json');
  const read = () => {
    try {
      return JSON.parse(fs.readFileSync(fp, 'utf8'));
    } catch {
      return {};
    }
  };
  const write = (all) => {
    try {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      const now = Date.now();
      for (const [k, v] of Object.entries(all)) if (!v || now - (v.at || 0) > 86_400_000) delete all[k];
      const tmp = `${fp}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(all), { mode: 0o600 });
      fs.renameSync(tmp, fp);
    } catch {
      /* a read-only home: leases then come from AFS_LEASE only */
    }
  };
  return {
    get: (thread) => read()[String(thread)] || null,
    set: (thread, rec) => {
      const all = read();
      all[String(thread)] = { ...rec, at: Date.now() };
      write(all);
    },
    del: (thread) => {
      const all = read();
      delete all[String(thread)];
      write(all);
    },
  };
}

/** A stable id for this machine's interactive sessions (the listener and the CLI share it). */
function agentId(BASE, mode = 'interactive') {
  if (process.env.AFS_AGENT_ID) return process.env.AFS_AGENT_ID;
  const fp = path.join(cacheDir(BASE), `agent-${mode}.id`);
  try {
    return fs.readFileSync(fp, 'utf8').trim();
  } catch {}
  const id = `${mode}-${os.hostname().replace(/[^A-Za-z0-9.-]/g, '').slice(0, 30)}-${crypto.randomBytes(3).toString('hex')}`;
  try {
    fs.mkdirSync(path.dirname(fp), { recursive: true, mode: 0o700 });
    fs.writeFileSync(fp, id + '\n', { mode: 0o600 });
  } catch {}
  return id;
}

/** Lease headers for a call on a thread: AFS_LEASE (the runner) or the cache (what afs-listen claimed). */
function leaseHeaders(BASE, thread) {
  const h = {};
  if (thread == null) return h;
  if (process.env.AFS_LEASE && (!process.env.AFS_LEASE_THREAD || process.env.AFS_LEASE_THREAD === String(thread))) {
    h['x-afs-lease'] = process.env.AFS_LEASE;
    if (process.env.AFS_AGENT_ID) h['x-afs-agent'] = process.env.AFS_AGENT_ID;
    return h;
  }
  const c = leaseCache(BASE).get(thread);
  if (c) {
    h['x-afs-lease'] = String(c.token);
    if (c.agent_id) h['x-afs-agent'] = c.agent_id;
  }
  return h;
}

/** API v1 negotiation: {v1: true, api} when the server has GET /api/v1/meta with major 1; old servers keep the phase 1 paths. */
async function negotiate(BASE, token) {
  try {
    const r = await fetch(BASE + '/api/v1/meta', { headers: { authorization: 'Bearer ' + token }, signal: AbortSignal.timeout(5000) });
    if (r.status === 404) return { v1: false, api: null };
    const d = await r.json();
    const major = String(d.api || '').split('.')[0];
    if (major !== '1') throw new Error(`the server speaks API ${d.api}; this CLI knows 1.x (update the repo)`);
    return { v1: true, api: d.api, features: d.features || [] };
  } catch (e) {
    if (/speaks API/.test(e.message)) throw e;
    return { v1: false, api: null };
  }
}

/** Untrusted text for an agent: control characters escaped, newlines flattened (names), capped, fence-proof. */
function fence(source, value, { max = 2000, flat = false } = {}) {
  let s = String(value ?? '');
  if (flat) s = s.replace(/[\r\n\t]+/g, ' ');
  s = s.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f‪-‮⁦-⁩]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
  s = s.replace(/<\/?untrusted/gi, (m) => m.replace('<', '‹'));
  if ([...s].length > max) s = [...s].slice(0, max).join('') + '… [cut]';
  return `<untrusted source="${source}">${s}</untrusted>`;
}

module.exports = { afsHome, envPort, setup, tokenFile, leaseCache, agentId, leaseHeaders, negotiate, fence, cacheDir };
