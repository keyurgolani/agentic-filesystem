// Integrations (INTEGRATIONS.md; docs/integrations.md): services and markers the app can use or must
// protect. This module holds the rows, their keys (write-only files), the protections they add to
// plans (owned roots, in-use roots) and the applier's pre-flight.
//
// Rules that never bend:
// - A scan (host, network, marker) only creates or refreshes `found` rows. Only a signed-in admin
//   enables one, grants trust or opts into a write action (index.js checks the session and CSRF).
// - Integrations only restrict. Their facts can block or warn, never allow something the validator refuses.
// - Keys live in secrets/integrations/<id>.json (0600). The API never returns them; the worker fetches one
//   with its token when it builds a client. Nothing logs, publishes or prints a key.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { settings } from './config.js';
import * as db from './appdb.js';
import { SECRETS } from './tokens.js';

const c = db.conn;
export const STATES = ['found', 'enabled', 'needs_key', 'degraded', 'error', 'ignored'];
export const KEYS_DIR = path.join(SECRETS, 'integrations');

export class IntegrationError extends Error {
  constructor(status, message, extra = {}) {
    super(message);
    this.status = status;
    this.extra = extra;
  }
}

// ------------------------------------------------------------------ catalog

function loadCatalog() {
  const here = path.dirname(new URL(import.meta.url).pathname);
  for (const d of [process.env.AFS_MANIFESTS_DIR, path.join(here, '..', 'manifests'), path.join(here, '..', '..', 'manifests')].filter(Boolean)) {
    const fp = path.join(d, 'integrations.json');
    if (fs.existsSync(fp)) return JSON.parse(fs.readFileSync(fp, 'utf8'));
  }
  return { kinds: {}, uses: [] };
}
const FILE = loadCatalog();
export const CATALOG = FILE.kinds ?? {};
/** What the app can do and every way to do it (Settings -> AI & Tools -> Choices): built in, on your network, cloud, planned. */
export const USES = FILE.uses ?? [];
const kindOf = (k) => CATALOG[k] ?? null;
/** The capabilities a kind offers (its `provides`). */
export const capsOf = (kind) => (kindOf(kind)?.provides ?? []).map((p) => p.cap);
/** Does this kind need a key before it can do anything (beyond what its Docker mounts give)? */
export function needsKey(kind) {
  const a = kindOf(kind)?.auth ?? { kind: 'none' };
  return a.kind !== 'none' && !a.optional;
}

// ------------------------------------------------------------------ rows

const q = {
  all: c.prepare('SELECT * FROM integrations ORDER BY kind, id'),
  get: c.prepare('SELECT * FROM integrations WHERE id = ?'),
  byFp: c.prepare('SELECT * FROM integrations WHERE kind = ? AND fingerprint = ?'),
  byKind: c.prepare('SELECT * FROM integrations WHERE kind = ?'),
  ids: c.prepare('SELECT id FROM integrations WHERE kind = ?'),
  ins: c.prepare(`INSERT INTO integrations (id, kind, title, base_url, state, found_by, fingerprint, evidence, path_map, created_at, updated_at, seen_at)
                  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
  seen: c.prepare('UPDATE integrations SET evidence = ?, path_map = ?, base_url = COALESCE(base_url, ?), seen_at = ?, updated_at = ? WHERE id = ?'),
  setState: c.prepare('UPDATE integrations SET state = ?, updated_at = ? WHERE id = ?'),
  setHealth: c.prepare('UPDATE integrations SET last_health = ?, state = ?, base_url = COALESCE(?, base_url), updated_at = ? WHERE id = ?'),
  setRoots: c.prepare('UPDATE integrations SET owned_roots = ?, updated_at = ? WHERE id = ?'),
  patch: c.prepare('UPDATE integrations SET write_actions = ?, trust = ?, settings = ?, base_url = ?, path_map = ?, updated_at = ? WHERE id = ?'),
  del: c.prepare('DELETE FROM integrations WHERE id = ?'),
  log: c.prepare('INSERT INTO integration_log (integration_id, plan_id, at, actor, action, detail) VALUES (?, ?, ?, ?, ?, ?)'),
  logList: c.prepare('SELECT * FROM integration_log WHERE (? IS NULL OR integration_id = ?) ORDER BY id DESC LIMIT ?'),
  scanPut: c.prepare('INSERT OR REPLACE INTO integration_scans (source, at, report) VALUES (?, ?, ?)'),
  scanGet: c.prepare('SELECT * FROM integration_scans WHERE source = ?'),
  ackPut: c.prepare('INSERT OR REPLACE INTO plan_acks (plan_id, kind, at, user_id) VALUES (?, ?, ?, ?)'),
  ackGet: c.prepare('SELECT * FROM plan_acks WHERE plan_id = ?'),
};

const J = (s, d) => {
  try {
    return s ? JSON.parse(s) : d;
  } catch {
    return d;
  }
};
const parse = (r) =>
  r && {
    ...r,
    evidence: J(r.evidence, {}),
    write_actions: J(r.write_actions, []),
    path_map: J(r.path_map, []),
    owned_roots: J(r.owned_roots, []),
    settings: J(r.settings, {}),
    last_health: J(r.last_health, null),
  };
export const get = (id) => parse(q.get.get(id));
export const rows = () => q.all.all().map(parse);
export function log(id, action, { actor = 'admin', plan = null, detail = null } = {}) {
  q.log.run(id, plan, Date.now(), actor, action, detail == null ? null : JSON.stringify(detail).slice(0, 4000));
}
export const history = (id = null, limit = 100) => q.logList.all(id, id, limit).map((r) => ({ ...r, detail: J(r.detail, null) }));

function newId(kind) {
  const used = new Set(q.ids.all(kind).map((r) => r.id));
  for (let n = 1; ; n++) if (!used.has(`${kind}-${n}`)) return `${kind}-${n}`;
}

const within = (p, root) => p === root || p.startsWith(root.replace(/\/+$/, '') + '/');
const cap = (s, n = 300) => (typeof s === 'string' ? s.slice(0, n) : s);

// ------------------------------------------------------------------ keys (write-only)

const keyFile = (id) => {
  if (!/^[a-z0-9][a-z0-9-]{0,60}$/.test(id)) throw new IntegrationError(400, 'bad integration id');
  return path.join(KEYS_DIR, `${id}.json`);
};
export function hasKey(id) {
  try {
    return fs.statSync(keyFile(id)).mtimeMs;
  } catch {
    return 0;
  }
}
const keyUse = new Map(); // id -> last time the worker fetched it (Settings shows "last used")
/** Store a key the admin typed into the card. Only the allowed fields, short strings, no newlines. */
export function putKey(id, body) {
  const row = get(id);
  if (!row) throw new IntegrationError(404, `no integration ${id}`);
  const fields = kindOf(row.kind)?.auth?.fields ?? ['api_key'];
  const out = {};
  for (const [k, v] of Object.entries(body || {})) {
    if (!fields.includes(k)) throw new IntegrationError(400, `${row.kind} takes ${fields.join(', ')}`);
    if (typeof v !== 'string' || !v.length || v.length > 4096 || /[\r\n\0]/.test(v)) throw new IntegrationError(400, `${k} must be one line of text`);
    out[k] = v;
  }
  if (!Object.keys(out).length) throw new IntegrationError(400, 'nothing to store');
  fs.mkdirSync(KEYS_DIR, { recursive: true, mode: 0o700 });
  fs.chmodSync(KEYS_DIR, 0o700);
  const tmp = keyFile(id) + '.' + crypto.randomBytes(4).toString('hex') + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(out), { mode: 0o600, flag: 'wx' });
  fs.renameSync(tmp, keyFile(id));
  log(id, 'key set', { detail: { fields: Object.keys(out) } });
  if (row.state === 'needs_key') q.setState.run('enabled', Date.now(), id);
  return get(id);
}
export function deleteKey(id) {
  try {
    fs.unlinkSync(keyFile(id));
  } catch {
    /* not set */
  }
  log(id, 'key removed');
  const row = get(id);
  if (row && row.state === 'enabled' && needsKey(row.kind)) q.setState.run('needs_key', Date.now(), id);
}
/** For the worker only (its token): the key fields, kept in memory there while a client is alive. */
export function readKey(id) {
  const row = get(id);
  if (!row) throw new IntegrationError(404, `no integration ${id}`);
  if (!['enabled', 'degraded', 'needs_key'].includes(row.state)) throw new IntegrationError(403, `${id} is not enabled`);
  try {
    const k = JSON.parse(fs.readFileSync(keyFile(id), 'utf8'));
    keyUse.set(id, Date.now());
    return k;
  } catch {
    throw new IntegrationError(404, 'no key set');
  }
}

// ------------------------------------------------------------------ scan reports -> found rows

const SKIP_SOURCES = ['/proc', '/sys', '/dev', '/run', '/var/run', '/var/lib/docker', '/var/lib/containerd', '/etc/localtime', '/etc/timezone'];
const BROAD = ['/', '/home', '/mnt', '/srv', '/media', '/data', '/opt', '/var', '/usr', '/root', '/Users', '/Volumes'];

/** Owned and in-use roots from the containers' rw bind mounts. `volumeRoots`: the app's volumes (broader mounts only warn). */
export function dockerRoots(containers, volumeRoots = []) {
  const bySrc = new Map();
  for (const ct of containers || []) {
    for (const m of ct.mounts || []) {
      if (m.type !== 'bind' || !m.rw || typeof m.source !== 'string' || !m.source.startsWith('/')) continue;
      const src = m.source.replace(/\/+$/, '') || '/';
      if (SKIP_SOURCES.some((s) => within(src, s)) || /docker\.sock$/.test(src)) continue;
      if (!bySrc.has(src)) bySrc.set(src, []);
      bySrc.get(src).push({ container: cap(ct.name, 120), kind: ct.kind || null, destination: cap(m.destination, 300) });
    }
  }
  const roots = [];
  const broad = [];
  for (const [src, owners] of bySrc) {
    const isBroad = BROAD.includes(src) || /^\/home\/[^/]+$/.test(src) || volumeRoots.some((v) => v === src || within(v, src));
    const names = [...new Set(owners.map((o) => o.container))];
    if (isBroad) {
      broad.push({ host_path: src, owners: names });
      continue;
    }
    // A download client's own settings folder (/config) is app data, not downloads: owned, never "in use".
    const dl = owners.find((o) => kindOf(o.kind)?.download && !/(^|\/)(config|conf|etc|appdata|settings)(\/|$)/i.test(o.destination || ''));
    roots.push({
      host_path: src,
      owners: names,
      kinds: [...new Set(owners.map((o) => o.kind).filter(Boolean))],
      download: dl ? dl.kind : null,
      download_container: dl ? dl.container : null,
      accept_new: owners.some((o) => kindOf(o.kind)?.library),
      label: dl ? `Downloads of ${kindOf(dl.kind).title} (container ${dl.container})` : `Written by container ${names.slice(0, 3).join(', ')}${names.length > 3 ? ` and ${names.length - 3} more` : ''}`,
    });
  }
  roots.sort((a, b) => a.host_path.localeCompare(b.host_path));
  return { roots, broad };
}

function candidates(ct, k) {
  const out = [];
  const host = ct.parent || ct.name;
  const ports = (k.ports || []).filter((p) => (ct.exposed || []).includes(p));
  // The service's own ports it exposes; else what it exposes; else (an image that declares none) the kind's default.
  for (const p of ports.length ? ports : (ct.exposed || []).length ? ct.exposed.slice(0, 2) : (k.ports || []).slice(0, 1)) out.push(`http://${host}:${p}`);
  for (const p of ct.ports || []) {
    if (!p.host_port || p.proto !== 'tcp') continue;
    if (!(k.ports || []).includes(p.container_port) && ports.length) continue;
    if (p.host_ip && !['0.0.0.0', '::', ''].includes(p.host_ip)) continue; // bound to the host's loopback: containers can't reach it
    out.push(`http://host.docker.internal:${p.host_port}`);
  }
  return [...new Set(out)];
}

function upsertFound({ kind, fingerprint, found_by, base_url = null, evidence = {}, path_map = [], title = null }) {
  const k = kindOf(kind);
  if (!k) return null;
  const now = Date.now();
  let row = q.byFp.get(kind, fingerprint);
  // A service the admin already configured by URL (.env, Add integration): refresh that row instead.
  if (!row) {
    const cands = new Set([base_url, ...(evidence.candidates || [])].filter(Boolean));
    row = q.byKind.all(kind).find((r) => r.base_url && cands.has(r.base_url)) ?? null;
  }
  const ev = JSON.stringify({ ...evidence, found_by });
  if (row) {
    q.seen.run(ev, JSON.stringify(path_map), base_url, now, now, row.id);
    return row.id;
  }
  const id = newId(kind);
  q.ins.run(id, kind, title || k.title, base_url, 'found', found_by, fingerprint, ev, JSON.stringify(path_map), now, now, now);
  log(id, 'found', { actor: found_by, detail: { fingerprint } });
  return id;
}

/** A host scan's report (afs integrations scan, or the applier service's daily run): found rows only. */
export function ingestHostScan(rep, { actor = 'agent', volumeRoots = [] } = {}) {
  if (!rep || typeof rep !== 'object' || !Array.isArray(rep.containers)) throw new IntegrationError(400, 'not a host-scan report');
  const containers = rep.containers.slice(0, 500).map((ct) => ({
    name: cap(String(ct.name || ''), 120), image: cap(String(ct.image || ''), 200), kind: kindOf(ct.kind) ? ct.kind : null,
    parent: ct.parent ? cap(String(ct.parent), 120) : null, exposed: (ct.exposed || []).filter(Number.isInteger).slice(0, 20),
    ports: (ct.ports || []).slice(0, 40).map((p) => ({ container_port: p.container_port | 0, host_port: p.host_port ? p.host_port | 0 : null, host_ip: cap(p.host_ip ?? '', 40), proto: cap(p.proto ?? 'tcp', 8) })),
    networks: (ct.networks || []).slice(0, 10).map((n) => cap(String(n), 80)),
    mounts: (ct.mounts || []).slice(0, 60).map((m) => ({ type: cap(String(m.type || ''), 10), source: cap(String(m.source || ''), 1024), destination: cap(String(m.destination || ''), 1024), rw: !!m.rw })),
  }));
  const now = Date.now();
  const seenIds = [];
  // 1. Docker bind mounts: one row for the host, holding every rw mount as an owned or in-use root.
  if (rep.docker) {
    const { roots, broad } = dockerRoots(containers, volumeRoots);
    const id = upsertFound({
      kind: 'docker-mounts', fingerprint: `host:${cap(String(rep.host || 'local'), 64)}`, found_by: 'host-scan',
      evidence: { containers: containers.length, roots, broad, at: now },
    });
    seenIds.push(id);
  }
  // 2. Containers of a known kind: a row each, with candidate URLs and a path map from their mounts.
  for (const ct of containers) {
    if (!ct.kind) continue;
    const k = kindOf(ct.kind);
    const cands = candidates(ct, k);
    const path_map = ct.mounts.filter((m) => m.type === 'bind').map((m) => ({ service: m.destination, host: m.source, rw: m.rw }));
    const http = (rep.http || []).filter((h) => h.kind === ct.kind && ct.ports.some((p) => p.host_port === h.port)).slice(0, 4);
    seenIds.push(upsertFound({
      kind: ct.kind, fingerprint: `container:${ct.name}`, found_by: 'host-scan', base_url: cands[0] ?? null,
      evidence: { container: ct.name, image: ct.image, ports: ct.ports, networks: ct.networks, parent: ct.parent, candidates: cands, http }, path_map,
    }));
  }
  // 3. Native services: snaps (Plex), and localhost ports that answered with a service's own signature.
  const claimed = new Set(containers.flatMap((ct) => ct.ports.map((p) => p.host_port)).filter(Boolean));
  for (const s of (rep.snaps || []).slice(0, 200)) {
    const kind = Object.keys(CATALOG).find((k) => (CATALOG[k].snaps || []).includes(s.name));
    if (!kind) continue;
    const port = CATALOG[kind].ports?.[0];
    const http = (rep.http || []).filter((h) => h.kind === kind && h.port === port);
    seenIds.push(upsertFound({
      kind, fingerprint: `snap:${cap(s.name, 80)}`, found_by: 'host-scan', base_url: port ? `http://host.docker.internal:${port}` : null,
      evidence: { snap: cap(s.name, 80), version: cap(s.version, 60), http, candidates: port ? [`http://host.docker.internal:${port}`] : [] },
    }));
  }
  for (const h of (rep.http || []).slice(0, 64)) {
    if (!h.match || claimed.has(h.port) || !kindOf(h.kind)) continue;
    if ((rep.snaps || []).some((s) => (CATALOG[h.kind].snaps || []).includes(s.name))) continue;
    seenIds.push(upsertFound({
      kind: h.kind, fingerprint: `localhost:${h.port | 0}`, found_by: 'host-scan', base_url: `http://host.docker.internal:${h.port | 0}`,
      evidence: { port: h.port | 0, http: [h], candidates: [`http://host.docker.internal:${h.port | 0}`] },
    }));
  }
  q.scanPut.run('host-scan', now, JSON.stringify({
    at: now, actor, host: cap(String(rep.host || ''), 64), containers: containers.length, docker: !!rep.docker,
    binaries: Object.keys(rep.binaries || {}).slice(0, 40), snaps: (rep.snaps || []).length,
    config_paths: (rep.config_paths || []).slice(0, 40).map((x) => ({ kind: cap(x.kind, 40), path: cap(x.path, 400) })),
    units: (rep.units || []).slice(0, 40).map((u) => ({ name: cap(u.name, 120), scope: cap(u.scope, 10) })),
  }));
  return { found: [...new Set(seenIds.filter(Boolean))], rows: rows().length };
}

/** Findings from the worker: network probes and markers on volumes (`found` rows only). */
export function ingestFindings(findings, source) {
  const out = [];
  for (const f of (findings || []).slice(0, 200)) {
    if (!kindOf(f.kind) || typeof f.fingerprint !== 'string') continue;
    out.push(upsertFound({ kind: f.kind, fingerprint: cap(f.fingerprint, 600), found_by: source, base_url: f.base_url ? cap(f.base_url, 300) : null, evidence: f.evidence || {}, path_map: f.path_map || [] }));
  }
  return out.filter(Boolean);
}

/** Services configured in .env (AFS_OLLAMA_URL, AFS_IMMICH_ML_URL): the admin's own choice, so enabled. */
export function ensureEnvRows(log0 = console) {
  const src = Object.fromEntries(settings.list().map((s) => [s.key, s]));
  const env = [
    ['ollama', src['providers.ollama_url']],
    ['immich-ml', src['providers.immich_ml_url']],
  ];
  for (const [kind, s] of env) {
    const url = s?.source === 'env' ? s.value : '';
    if (!url) continue;
    const fp = `env:${url}`;
    let row = q.byFp.get(kind, fp) || q.byKind.all(kind).find((r) => r.base_url === url);
    if (!row) {
      const id = newId(kind);
      const now = Date.now();
      q.ins.run(id, kind, CATALOG[kind]?.title ?? kind, url, 'enabled', 'env', fp, JSON.stringify({ found_by: 'env', setting: kind === 'ollama' ? 'providers.ollama_url' : 'providers.immich_ml_url' }), '[]', now, now, now);
      log(id, 'enabled from .env', { actor: 'env' });
      log0.log(`integrations: ${id} configured in .env (${kind})`);
    }
  }
}

// ------------------------------------------------------------------ admin actions (index.js checks the session)

export function act(id, action, body = {}, actor = 'admin') {
  const row = get(id);
  if (!row) throw new IntegrationError(404, `no integration ${id}`);
  const k = kindOf(row.kind) ?? {};
  const now = Date.now();
  switch (action) {
    case 'enable': {
      if (k.detect_only) throw new IntegrationError(400, `${k.title} is detected only; its protection comes from its folders`);
      if (k.status === 'planned') throw new IntegrationError(400, `${k.title} is planned, not available yet`);
      if (k.where === 'cloud' && !row.base_url) throw new IntegrationError(400, `${k.title} needs its address first`, { code: 'needs_address' });
      if ((k.face_notice && body.features?.includes('faces')) && !body.faces_ack) throw new IntegrationError(400, 'confirm the face-model licence notice first', { code: 'faces_ack' });
      if (k.content_notice && !body.content_ack && !row.settings.send_content) throw new IntegrationError(400, `confirm that file contents are sent to ${k.title}`, { code: 'content_ack' });
      const state = needsKey(row.kind) && !hasKey(id) && !body.without_key ? 'needs_key' : 'enabled';
      if (k.content_notice) q.patch.run(JSON.stringify(row.write_actions), row.trust, JSON.stringify({ ...row.settings, send_content: true }), row.base_url, JSON.stringify(row.path_map), now, id);
      q.setState.run(state, now, id);
      log(id, state === 'enabled' ? 'enabled' : 'enabled, waiting for a key', { actor, detail: body.without_key ? { without_key: true } : null });
      break;
    }
    case 'disable':
      q.setState.run('found', now, id);
      log(id, 'disabled', { actor });
      break;
    case 'ignore':
      q.setState.run('ignored', now, id);
      log(id, 'ignored', { actor });
      break;
    case 'unignore':
      q.setState.run('found', now, id);
      log(id, 'no longer ignored', { actor });
      break;
    case 'forget':
      deleteKey(id);
      q.del.run(id);
      log(id, 'forgotten', { actor });
      return null;
    default:
      throw new IntegrationError(400, `unknown action ${action}`);
  }
  return get(id);
}

/** Lan-only base URLs (INTEGRATIONS §5): loopback, RFC1918, link-local, .local/.lan/.home.arpa, host.docker.internal, single-label names. */
export function lanUrl(u, allowRemote = settings.get('integrations.allow_remote')) {
  let url;
  try {
    url = new URL(u);
  } catch {
    return false;
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return false;
  if (allowRemote) return true;
  const h = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (h === 'localhost' || h === 'host.docker.internal' || /^[a-z0-9][a-z0-9_-]*$/.test(h)) return true;
  if (/\.(local|lan|home\.arpa|internal)$/.test(h)) return true;
  const m = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(h);
  if (m) {
    const [a, b] = [Number(m[1]), Number(m[2])];
    return a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254);
  }
  return h === '::1' || /^f[cd][0-9a-f]{2}:/.test(h) || /^fe80:/.test(h);
}

/** A cloud kind's address: HTTPS to one of the vendor's own hosts (the catalog's `hosts`; '*.' for a customer's own
 * subdomain, like an Azure resource), with no credentials, query or fragment in it. */
export function cloudUrl(kind, u) {
  const hosts = kindOf(kind)?.hosts ?? [];
  let url;
  try {
    url = new URL(u);
  } catch {
    return false;
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash || url.port) return false;
  const h = url.hostname.toLowerCase().replace(/\.$/, '');
  return hosts.some((p) => (p.startsWith('*.') ? h.endsWith(p.slice(1)) && h.length > p.length - 1 : h === p));
}

/** Whether an address may be used for a kind: a cloud kind only on its vendor's hosts, every other kind on the LAN. */
export function addressOk(kind, u) {
  return kindOf(kind)?.where === 'cloud' ? cloudUrl(kind, u) : lanUrl(u);
}
const addressRule = (kind) => (kindOf(kind)?.where === 'cloud'
  ? `the address must be HTTPS on ${(kindOf(kind).hosts || []).join(' or ')}`
  : 'the address must be on this machine or the local network (integrations.allow_remote is off)');

const MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,159}$/;
/** settings.models: {model: [caps]} for the capabilities the kind offers (what each model is used for). */
function checkModels(kind, models) {
  if (!models || typeof models !== 'object' || Array.isArray(models)) throw new IntegrationError(400, 'models is {model: [capabilities]}');
  const caps = capsOf(kind);
  const out = {};
  for (const [m, cs] of Object.entries(models).slice(0, 50)) {
    if (!MODEL_RE.test(m)) throw new IntegrationError(400, `"${String(m).slice(0, 40)}" is not a model name`);
    if (!Array.isArray(cs) || cs.some((x) => !caps.includes(x))) throw new IntegrationError(400, `${kindOf(kind)?.title ?? kind} offers ${caps.join(', ')}`);
    if (cs.length) out[m] = [...new Set(cs)];
  }
  return out;
}

export function patch(id, body, actor = 'admin') {
  const row = get(id);
  if (!row) throw new IntegrationError(404, `no integration ${id}`);
  const k = kindOf(row.kind) ?? {};
  let { write_actions, trust, settings: st, base_url, path_map } = row;
  if (body.write_actions !== undefined) {
    if (!Array.isArray(body.write_actions) || body.write_actions.some((w) => !(k.write_actions || []).includes(w)))
      throw new IntegrationError(400, `${k.title} offers ${(k.write_actions || []).join(', ') || 'no write actions'}`);
    write_actions = [...new Set(body.write_actions)];
    if (write_actions.length) trust = 'write';
  }
  if (body.trust !== undefined) {
    if (!['read', 'metadata', 'write'].includes(body.trust)) throw new IntegrationError(400, 'trust is read, metadata or write');
    trust = body.trust;
    if (trust !== 'write') write_actions = [];
  }
  if (body.settings !== undefined) {
    const allowed = ['send_content', 'faces_ack', 'names', 'rescan_delay_s', 'hash', 'models'];
    if (typeof body.settings !== 'object' || Object.keys(body.settings).some((x) => !allowed.includes(x))) throw new IntegrationError(400, `settings: ${allowed.join(', ')}`);
    const next = { ...body.settings };
    if (next.models !== undefined) next.models = checkModels(row.kind, next.models);
    st = { ...st, ...next };
  }
  if (body.base_url !== undefined) {
    if (body.base_url !== null && !addressOk(row.kind, body.base_url)) throw new IntegrationError(400, addressRule(row.kind));
    base_url = body.base_url;
  }
  if (body.path_map !== undefined) {
    if (!Array.isArray(body.path_map) || body.path_map.some((m) => typeof m?.service !== 'string' || typeof m?.host !== 'string' || !m.host.startsWith('/') || !m.service.startsWith('/')))
      throw new IntegrationError(400, 'path_map is [{service, host}] with absolute paths');
    path_map = body.path_map.slice(0, 50).map((m) => ({ service: m.service, host: m.host.replace(/\/+$/, ''), rw: !!m.rw }));
  }
  q.patch.run(JSON.stringify(write_actions), trust, JSON.stringify(st), base_url, JSON.stringify(path_map), Date.now(), id);
  log(id, 'changed', { actor, detail: { write_actions, trust, settings: Object.keys(body.settings || {}), base_url: body.base_url !== undefined, path_map: body.path_map !== undefined } });
  if (body.base_url !== undefined && kindOf(row.kind)?.where === 'cloud') log(id, 'address changed', { actor, detail: { base_url } });
  return get(id);
}

/** An admin adds a service by URL (Settings -> Connections -> Add, or a choice's Set up). A cloud service may leave
 * the address out: its vendor's own address is used (an Azure resource gives its own). */
export function addByUrl(kind, base_url, actor = 'admin', title = null) {
  const k = kindOf(kind);
  if (!k || kind === 'docker-mounts' || k.where === 'local') throw new IntegrationError(400, 'unknown kind');
  if (k.status === 'planned') throw new IntegrationError(400, `${k.title} is planned, not available yet`);
  const url = String(base_url || '').trim() || (k.where === 'cloud' ? k.defaults?.base_url ?? '' : '');
  if (!url && k.needs_address) throw new IntegrationError(400, `${k.title} needs your resource's address`, { code: 'needs_address' });
  if (!addressOk(kind, url)) throw new IntegrationError(400, addressRule(kind));
  const name = typeof title === 'string' && title.trim() ? title.trim().replace(/[\u0000-\u001f]/g, '').slice(0, 80) : null;
  const id = upsertFound({ kind, fingerprint: `url:${url}`, found_by: 'admin', base_url: url, evidence: { added: true }, title: name });
  log(id, 'added', { actor, detail: { base_url: url } });
  return get(id);
}

/** The worker's health check of an enabled row. */
export function reportHealth(id, h) {
  const row = get(id);
  if (!row) throw new IntegrationError(404, `no integration ${id}`);
  const prev = row.last_health || {};
  const ok = !!h.ok;
  const failures = ok ? 0 : (prev.failures || 0) + 1;
  const health = { ok, at: Date.now(), status: h.status ?? null, version: cap(h.version ?? null, 80), error: cap(h.error ?? null, 300), detail: cap(h.detail ?? null, 200), failures };
  let state = row.state;
  if (row.state === 'enabled' && !ok) state = 'degraded';
  else if (row.state === 'degraded' && ok) state = 'enabled';
  const base = h.base_url && addressOk(row.kind, h.base_url) ? h.base_url : null;
  q.setHealth.run(JSON.stringify(health), state, base, Date.now(), id);
  if (Array.isArray(h.owned_roots)) setOwnedRoots(id, h.owned_roots);
  if (state !== row.state) log(id, state === 'degraded' ? 'degraded' : 'healthy again', { actor: 'worker', detail: { error: health.error } });
  return get(id);
}

/** Roots the service itself reports (Radarr root folders, Plex library locations), already mapped to host paths. */
export function setOwnedRoots(id, roots) {
  const clean = (roots || []).slice(0, 200).filter((r) => typeof r?.host_path === 'string' && r.host_path.startsWith('/') && r.host_path !== '/')
    .map((r) => ({ host_path: r.host_path.replace(/\/+$/, ''), label: cap(String(r.label || ''), 200), accept_new: r.accept_new !== false }));
  q.setRoots.run(JSON.stringify(clean), Date.now(), id);
}

// ------------------------------------------------------------------ protections

const ACTIVE_FOUND = ['found', 'needs_key', 'degraded', 'error', 'enabled'];
/** {owned: [{host_path, label, accept_new, integration}], inUse: [{host_path, label, integration, client}]} */
export function protections() {
  const protectFound = settings.get('integrations.protect_found');
  const all = rows();
  const owned = [];
  const inUse = [];
  const clientFor = (kind, container) =>
    all.find((r) => r.kind === kind && r.evidence?.container === container && r.state !== 'ignored') ?? all.find((r) => r.kind === kind && r.state !== 'ignored') ?? null;
  for (const r of all) {
    if (r.state === 'ignored') continue;
    const k = kindOf(r.kind) ?? {};
    const active = r.state === 'enabled' || r.state === 'degraded' || (protectFound && ACTIVE_FOUND.includes(r.state) && (k.protective || r.kind === 'docker-mounts'));
    if (r.kind === 'docker-mounts' && active) {
      for (const root of r.evidence?.roots ?? []) {
        if (root.download) {
          const cl = clientFor(root.download, root.download_container);
          inUse.push({ host_path: root.host_path, label: root.label, integration: r.id, client: cl?.id ?? null, kind: root.download });
        } else owned.push({ host_path: root.host_path, label: root.label, accept_new: !!root.accept_new, integration: r.id });
      }
    }
    if ((r.state === 'enabled' || r.state === 'degraded') && k.library) {
      for (const root of r.owned_roots ?? []) owned.push({ host_path: root.host_path, label: root.label || `Managed by ${k.title}`, accept_new: root.accept_new !== false, integration: r.id });
    }
    if ((r.state === 'enabled' || r.state === 'degraded') && k.download) {
      for (const m of r.path_map ?? []) if (m.rw && m.host && !inUse.some((x) => x.host_path === m.host)) inUse.push({ host_path: m.host, label: `Downloads of ${k.title}`, integration: r.id, client: r.id, kind: r.kind });
    }
  }
  return { owned, inUse };
}

/** Problems with a plan's ops against the owned roots: [{i, path, reason, integration}]. Moving or recycling
 * something inside an owned root, the root itself or a folder holding it is refused; adding a file into a
 * library that accepts new files is allowed. */
export function ownedProblems(ops, prot = protections()) {
  const out = [];
  ops.forEach((op, i) => {
    if (!op || typeof op !== 'object') return;
    for (const r of prot.owned) {
      if (op.op !== 'mkdir' && typeof op.src === 'string' && (within(op.src, r.host_path) || within(r.host_path, op.src))) {
        out.push({ i, path: op.src, reason: `${r.label}: moving or recycling it here would break that app`, integration: r.integration, kind: 'owned' });
        break;
      }
      const d = op.op === 'mkdir' ? op.path : op.dst;
      if (typeof d === 'string' && op.op !== 'recycle' && d !== r.host_path && within(d, r.host_path) && !r.accept_new) {
        out.push({ i, path: d, reason: `${r.label}: only that app adds files there`, integration: r.integration, kind: 'owned' });
        break;
      }
    }
  });
  return out;
}

/** The integration units a plan carries (plan.units, source integration:<id>) so the applier's validator
 * enforces them again: owned roots touched by any op's source or destination. */
export function unitsFor(ops, prot = protections()) {
  const out = [];
  const touched = (root) => ops.some((op) => ['src', 'dst', 'path'].some((k) => typeof op?.[k] === 'string' && (within(op[k], root) || within(root, op[k]))));
  for (const r of prot.owned) if (touched(r.host_path)) out.push({ root: r.host_path, type: 'integration', policy: 'app-owned', accept_new: !!r.accept_new, source: `integration:${r.integration}`, label: r.label });
  return out.slice(0, 200);
}

/**
 * The applier's pre-flight (INTEGRATIONS §4.2): which sources must not move right now.
 * `askWorker(body)` -> {results: {<client id>: {available, error?, in_use: {path: reason}}}}.
 * A protecting service that can't be asked blocks its whole folder (Q31), unless the admin chose
 * "apply anyway" for this plan (logged); a confirmed in-use file is never overridden.
 */
export async function preflight(plan, askWorker) {
  const prot = protections();
  const ops = plan.ops || [];
  const srcs = ops.map((op, i) => ({ i, src: op.op === 'mkdir' ? null : op.src })).filter((x) => typeof x.src === 'string');
  const blocked = [];
  for (const p of ownedProblems(ops, prot)) if (ops[p.i].op !== 'mkdir') blocked.push({ src: ops[p.i].src, reason: p.reason, integration: p.integration, kind: 'owned' });
  const groups = new Map(); // client -> {roots, paths}
  for (const r of prot.inUse) {
    const hits = srcs.filter((s) => within(s.src, r.host_path) || within(r.host_path, s.src));
    if (!hits.length) continue;
    const key = r.client || `none:${r.kind}`;
    if (!groups.has(key)) groups.set(key, { client: r.client, kind: r.kind, label: r.label, paths: new Set() });
    for (const h of hits) groups.get(key).paths.add(h.src);
  }
  const ask = [...groups.values()].filter((g) => g.client && get(g.client)?.state === 'enabled');
  let results = {};
  let workerError = null;
  if (ask.length) {
    try {
      results = (await askWorker({ checks: ask.map((g) => ({ integration: g.client, paths: [...g.paths] })) }))?.results ?? {};
    } catch (e) {
      workerError = e.message || String(e);
    }
  }
  const acks = new Set(q.ackGet.all(plan.id).map((r) => r.kind));
  for (const g of groups.values()) {
    const title = kindOf(g.kind)?.title ?? g.kind;
    const r = g.client ? results[g.client] : null;
    if (r && r.available) {
      for (const [p, why] of Object.entries(r.in_use || {})) if (g.paths.has(p)) blocked.push({ src: p, reason: cap(String(why), 200), integration: g.client, kind: 'in_use' });
      continue;
    }
    const row = g.client ? get(g.client) : null;
    const STATE_WHY = { needs_key: 'waiting for a key', found: 'not enabled yet', degraded: 'not answering', error: 'failing', ignored: 'ignored' };
    const why = !row ? `${title} has no integration row` : row.state !== 'enabled' ? `${title} is ${STATE_WHY[row.state] ?? row.state}` : workerError ? `the worker can't be reached (${cap(workerError, 80)})` : `${title} can't be asked (${cap(r?.error ?? 'no answer', 120)})`;
    for (const p of g.paths) blocked.push({ src: p, reason: `${g.label}: ${why}, so files there may be in use and stay where they are`, integration: g.client, kind: 'unverified' });
  }
  const overridden = acks.has('unverified') ? blocked.filter((b) => b.kind === 'unverified') : [];
  if (overridden.length) log(null, 'apply anyway', { actor: 'applier', plan: plan.id, detail: { sources: overridden.length } });
  return { plan: plan.id, checked_at: Date.now(), blocked: blocked.filter((b) => !(acks.has('unverified') && b.kind === 'unverified')), overridden: overridden.length };
}

export function ack(planId, kind, user = 'admin') {
  if (!['unverified', 'synced'].includes(kind)) throw new IntegrationError(400, 'ack is unverified or synced');
  q.ackPut.run(planId, kind, Date.now(), user);
  log(null, kind === 'unverified' ? 'apply anyway chosen' : 'synced changes acknowledged', { actor: user, plan: planId });
}
export const acks = (planId) => q.ackGet.all(planId).map((r) => r.kind);

// ------------------------------------------------------------------ views

const ROW_EVIDENCE = ['container', 'image', 'ports', 'networks', 'parent', 'candidates', 'http', 'snap', 'version', 'port', 'roots', 'broad', 'containers', 'marker', 'paths', 'found_by', 'setting', 'added', 'models'];
/** What the API shows (never a key). */
export function publicRow(r, prot = null) {
  if (!r) return null;
  const k = kindOf(r.kind) ?? {};
  const ev = Object.fromEntries(Object.entries(r.evidence || {}).filter(([x]) => ROW_EVIDENCE.includes(x)));
  const p = prot ?? protections();
  const at = hasKey(r.id);
  return {
    // Address-less protective kinds always show the catalog's (plain) title, also on rows found before it changed.
    id: r.id, kind: r.kind, title: (k.protective && !r.base_url ? k.title : r.title) || k.title || r.kind, category: k.category ?? 'other', value: k.value ?? 'F', state: r.state, found_by: r.found_by,
    base_url: r.base_url, evidence: ev, trust: r.trust, write_actions: r.write_actions, allowed_write_actions: k.write_actions ?? [],
    path_map: r.path_map, owned_roots: r.owned_roots, settings: r.settings, last_health: r.last_health,
    key: { needed: needsKey(r.kind), set: !!at, set_at: at ? Math.round(at) : null, last_used: keyUse.get(r.id) ?? null, fields: k.auth?.fields ?? [] },
    auth: k.auth?.kind ?? 'none', unlocks: k.unlocks ?? '', least_privilege: k.least_privilege ?? '',
    protective: !!k.protective, download: !!k.download, library: !!k.library, detect_only: !!k.detect_only,
    content_notice: !!k.content_notice, face_notice: !!k.face_notice,
    where: k.where ?? 'network', protocol: k.protocol ?? null, offers: capsOf(r.kind), status: k.status ?? 'ready',
    data_leaves: k.data_leaves ?? null, docs_url: k.docs_url ?? null, pricing: k.pricing ?? null, licence: k.licence ?? null,
    needs_address: !!k.needs_address, suggested_models: k.defaults?.models ?? {}, models: r.settings?.models ?? {},
    protecting: {
      owned: p.owned.filter((x) => x.integration === r.id).length,
      in_use: p.inUse.filter((x) => x.integration === r.id || x.client === r.id).length,
    },
    created_at: r.created_at, updated_at: r.updated_at, seen_at: r.seen_at,
  };
}

export function list() {
  const prot = protections();
  const last = q.scanGet.get('host-scan');
  return {
    integrations: rows().map((r) => publicRow(r, prot)),
    protections: { owned: prot.owned, in_use: prot.inUse },
    last_scan: last ? J(last.report, null) : null,
    protect_found: settings.get('integrations.protect_found'),
  };
}

/** What the worker needs: rows (no keys), whether a key is set, and the protections. */
export function forWorker() {
  const prot = protections();
  return {
    integrations: rows().map((r) => ({
      id: r.id, kind: r.kind, state: r.state, base_url: r.base_url, path_map: r.path_map, owned_roots: r.owned_roots, settings: r.settings,
      write_actions: r.write_actions, trust: r.trust, has_key: !!hasKey(r.id),
      evidence: {
        candidates: r.evidence?.candidates ?? [], container: r.evidence?.container ?? null, paths: r.evidence?.paths ?? null, marker: r.evidence?.marker ?? null,
        // Docker mounts are checked on the host scan's findings (no address to probe).
        roots_count: Array.isArray(r.evidence?.roots) ? r.evidence.roots.length : null, containers: r.evidence?.containers ?? null,
      },
    })),
    protections: { owned: prot.owned, in_use: prot.inUse },
    allow_remote: settings.get('integrations.allow_remote'),
    // Places an admin marked Local only (Settings -> Places): nothing in them goes to a cloud service (providers/gate.py).
    local_only: localOnly(),
  };
}

let localOnlyFn = () => [];
/** index.js tells this module where the Local only places are (content.places(), level local_only). */
export function setLocalOnly(fn) {
  localOnlyFn = typeof fn === 'function' ? fn : () => [];
}
function localOnly() {
  try {
    return [...new Set((localOnlyFn() || []).filter((p) => typeof p === 'string' && p.startsWith('/')))].slice(0, 2000);
  } catch {
    return [];
  }
}
