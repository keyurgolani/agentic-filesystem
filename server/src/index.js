// Agentic Filesystem server. Files: a live read-only listing of the NAS shares with a
// background index for search and folder sizes. Photos: proxied to the photo worker. Both
// share one request queue that a Claude session serves. Nothing here ever writes under
// the NAS mount; the only files it writes are under DATA_DIR.
import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import net from 'node:net';
import { promisify } from 'node:util';
import { config, settings } from './config.js';
import { SettingError } from './settings.js';
import {
  HttpError, ROOTS, rootOf, isRoot, isNas, normalizeNasPath, resolveNasPath, kindOf, extOf, isSensitivePath, previewInfo, canThumb, toFs, SENSITIVE_RULES,
} from './paths.js';
import * as db from './appdb.js';
import * as volumes from './volumes.js';
import { startIndexer, indexStatus, onIndexEvent, folderTotals, indexEntry, search, reindex, photoFolderCounts, changedSince, homeStats, breakdown, breakdownIfReady } from './indexer.js';
import { thumbnail, pruneThumbs } from './thumbs.js';
import { createAuth } from './auth.js';
import * as tokens from './tokens.js';
import * as plans from './plans.js';
import { PlanError } from './plans.js';
import * as events from './events.js';
import * as leases from './leases.js';
import { LeaseError } from './leases.js';
import { createAgentHub } from './agents.js';
import * as tools from './tools.js';
import { ToolError } from './tools.js';
import { validate as schemaValidate, names as schemaNames } from './schema.js';
import * as integrations from './integrations.js';
import { organizerStatus } from './organizers.js';
import { createOrganizations, setClaudeSummary } from './organizations.js';
import { registerOrganizationRoutes } from './routes-organizations.js';
import { buildActivity } from './activity.js';
import { buildHome } from './home.js';
import { registerIntegrationRoutes } from './routes-integrations.js';
import { createContent, rank as contentRank } from './content.js';
import { registerContentRoutes } from './routes-content.js';
import { registerAgentBackendRoutes } from './routes-agent-backends.js';
import * as agentBackends from './agent-backends.js';
import { createAgentWork } from './agent-work.js';
import { createProfiles } from './profiles.js';
import { registerAgentWorkRoutes } from './routes-agent-work.js';
import { createChatConsent } from './chat-consent.js';
import { registerChatConsentRoutes } from './routes-chat-consent.js';

/** An API error with extra JSON fields (code, holder_mode, refusals, ...). */
class ApiError extends HttpError {
  constructor(status, message, extra = {}) {
    super(status, message);
    this.extra = extra;
  }
}
/** Schema-check a write body against schemas/api.v1.json#/$defs/<def> (400 with the first problems). */
function checkBody(def, body) {
  const errs = schemaValidate(`api.v1.json#/$defs/${def}`, body);
  if (errs.length) throw new ApiError(400, `invalid request: ${errs.slice(0, 3).join('; ')}`, { code: 'schema', errors: errs.slice(0, 20) });
  return body;
}

const gzip = promisify(zlib.gzip);
fs.mkdirSync(path.join(config.dataDir, 'thumbs'), { recursive: true });

// ------------------------------------------------------------------ tokens (scoped: agent, applier, worker)

tokens.ensureTokens(console);
const getWorkerToken = () => tokens.workerToken();
const WORKER_URL = (process.env.WORKER_URL || 'http://127.0.0.1:8090').replace(/\/+$/, '');
// With several workers (docker compose up --scale worker=N), the one holding the primary lease announces
// its own address; the UI's calls go there, so in-memory state (boards, the classifier) stays in one place.
let primaryWorker = { url: null, at: 0, owner: null };
const workerUrl = () => (primaryWorker.url && Date.now() - primaryWorker.at < 60_000 ? primaryWorker.url : WORKER_URL);
plans.importLegacyPlans(console);

// ------------------------------------------------------------------ sign-in

// UI values of settings live in app.db (settings table, "config:<key>").
settings.attachStore({ all: () => db.configValues(), set: (k, v) => db.setSetting('config:' + k, v), del: (k) => db.deleteSetting('config:' + k) });
// Integrations only restrict: a plan touching a folder another app owns is refused before it is stored,
// and the plan carries those roots as units, so the applier's validator enforces them again.
plans.setDraftHook((p) => {
  const probs = integrations.ownedProblems(p.ops || []);
  if (probs.length) throw new PlanError(409, `${probs[0].path}: ${probs[0].reason}${probs.length > 1 ? ` (and ${probs.length - 1} more)` : ''}`);
  const extra = integrations.unitsFor(p.ops || []);
  if (extra.length) p.units = [...(Array.isArray(p.units) ? p.units : []), ...extra];
});
integrations.ensureEnvRows(console);
// Organizations (WP-O1): one state machine for every organize session. Their state changes reach the UI as
// `organizations` events (stored, so a reconnecting page catches up); progress-only changes as `org_progress`.
const ORG_THREAD_STATUS = { understanding: 'working', proposing: 'working', refining: 'working', clarifying: 'needs_input', ready: 'needs_input', stale: 'needs_input' };
const orgs = createOrganizations(db.conn, {
  publish: (type, data, meta) => events.publish(type, data, meta),
  planProgress: (id) => db.getPlanProgress(id)?.data ?? null,
  onChange: (o, ev, prev) => {
    const moved = !prev || prev.state !== o.state;
    broadcast(moved ? 'organizations' : 'org_progress', { id: o.id, state: o.state, stage: o.stage, event: ev });
    // A conversation about an organization shows the organization's state (plan results set done, failed, undone).
    if (moved && o.thread_id && ORG_THREAD_STATUS[o.state] && db.getThreadRow(o.thread_id)) {
      db.setStatus(o.thread_id, ORG_THREAD_STATUS[o.state]);
      pushThread(o.thread_id);
    }
  },
});
// What an agent may see of each place and organization (content consent) and the ledger of what it was given.
const content = createContent(db.conn, { localOnlyWords: SENSITIVE_RULES.local_only_dir_words ?? null });
// Chat follows the consent levels too (wave 4, DECISIONS 9): a conversation's level, its consent requests and grants.
const chat = createChatConsent(db.conn, { content, db, orgs, volumeRoots: () => volumes.volumeTable(ROOTS).map((v) => v.host_path) });
const auth = await createAuth({ AFS_PASSWORD_HASH: settings.get('server.password_hash'), AFS_PASSWORD: settings.get('server.password') }, db, console);
setInterval(() => db.pruneSessions(), 3600_000).unref();

/** The UI sends this with every write; approvals and direct changes need it (with a session). */
function csrfOk(req) {
  const got = Buffer.from(String(req.headers['x-afs-csrf'] || ''));
  const want = Buffer.from(tokens.csrfFor(auth.sessionHash(req)));
  return got.length === want.length && crypto.timingSafeEqual(got, want);
}
function mustApprove(req) {
  if (tokens.roleOf(req)) throw new HttpError(403, 'only a signed-in person in the app can approve changes');
  if (!csrfOk(req)) throw new HttpError(403, 'missing or wrong CSRF token (reload the page)');
}

// ------------------------------------------------------------------ read-only guard

// Every mount under the host mount (/host, or the configured folders without it) must be read-only, recursively.
// One check per volume too: the mount each place sits on, and every mount below it, is read-only.
const nasMountsReadOnly = () => volumes.hostReadOnly() && ROOTS.every((r) => volumes.writableMounts(r).length === 0);
const readOnlyAtStart = nasMountsReadOnly();
if (!readOnlyAtStart) console.error('WARNING: a mount under the host mount is not read-only in this container');
// A share mounted on the host after this container started arrives through rslave propagation
// with its own (writable) flags. Fail closed: exit, and the restart mounts everything read-only again.
setInterval(() => {
  if (readOnlyAtStart && !nasMountsReadOnly()) {
    console.error('a writable mount appeared under the host mount; restarting to mount it read-only');
    process.exit(3);
  }
}, 30_000).unref();
volumes.publishRoots(ROOTS);

/** Changes only in writable places (volumes.writable, AFS_WRITABLE_VOLUMES). */
function mustWrite(paths) {
  for (const p of paths)
    if (!volumes.isWritable(p)) throw new HttpError(403, `${p} is on a read-only place: plans only change the writable volumes (AFS_WRITABLE_VOLUMES)`);
}

// ------------------------------------------------------------------ helpers

const json = async (req, res, status, obj, extra = {}) => {
  let body = Buffer.from(JSON.stringify(obj));
  const headers = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...extra };
  if (body.length > 2048 && /\bgzip\b/.test(req.headers['accept-encoding'] || '')) {
    body = await gzip(body, { level: 5 });
    headers['content-encoding'] = 'gzip';
    headers.vary = 'accept-encoding';
  }
  headers['content-length'] = body.length;
  res.writeHead(status, headers);
  res.end(body);
};

async function readBody(req, limit = 2 * 1024 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > limit) throw new HttpError(413, 'body too large');
    chunks.push(c);
  }
  if (!size) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new HttpError(400, 'invalid JSON');
  }
}

async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let i = 0;
  const worker = async () => {
    while (i < items.length) {
      const k = i++;
      out[k] = await fn(items[k], k);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

const fsError = (err) => {
  if (err instanceof HttpError) return err;
  if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return new HttpError(404, 'not found');
  if (err.code === 'EACCES' || err.code === 'EPERM') return new HttpError(403, 'permission denied');
  return new HttpError(502, `file system error (${err.code || 'unknown'})`);
};

// Requests to /api must come from this page: a same-origin Origin (when sent)
// and a Host that is an IP, a single-label name, a .local/.lan/.home.arpa name or
// one listed in ALLOWED_HOSTS (stops DNS-rebinding pages from queueing requests).
const allowedHosts = new Set(settings.get('server.allowed_hosts').map((s) => s.toLowerCase()));
function hostAllowed(hostHeader) {
  if (!hostHeader) return false;
  let host = hostHeader.toLowerCase();
  if (host.startsWith('[')) host = host.slice(1, host.indexOf(']'));
  else host = host.replace(/:\d+$/, '');
  if (net.isIP(host)) return true;
  if (!host.includes('.')) return true;
  if (/\.(local|lan|home\.arpa|internal|localhost)$/.test(host)) return true;
  return allowedHosts.has(host);
}
function sameOrigin(req) {
  const origin = req.headers.origin;
  if (!origin || origin === 'null') return !origin;
  try {
    return new URL(origin).host === req.headers.host;
  } catch {
    return false;
  }
}

// ------------------------------------------------------------------ SSE hub (web UI)

// Every broadcast goes through the event bus (events.js): stored with an id, so a browser that
// reconnects (EventSource sends Last-Event-ID) gets what it missed.
const uiClients = new Set();
const sseLine = (ev) => `${ev.id ? `id: ${ev.id}\n` : ''}event: ${ev.ui}\ndata: ${JSON.stringify(ev.data)}\n\n`;
function broadcast(event, data) {
  events.fromUi(event, data);
}
events.onEvent((ev) => {
  if (!ev.ui) return;
  const s = sseLine(ev);
  for (const res of uiClients) res.write(s);
});
setInterval(() => {
  for (const res of uiClients) res.write(': ping\n\n');
}, 25_000).unref();

// Agents: interactive sessions (afs-listen) and the background runner, with leases (AGENT.md §4).
const hub = createAgentHub({
  db, graceMs: () => settings.get('agent.interactive_grace_s') * 1000,
  onPresence: () => broadcast('presence', presence()), onDelivered: (id) => pushThread(id),
});
const presence = () => {
  const p = hub.presence();
  return {
    agentOnline: p.interactive + p.runner > 0, agents: p.interactive + p.runner, agentModes: p, applierOnline: appliers.size > 0,
    installRunner: [...appliers].some((r) => r.caps?.has('installs')),
    applierMode: settings.get('applier.mode'), runnerEnabled: settings.get('agent.runner.enabled'), runnerPaused: settings.get('agent.runner.paused'),
  };
};
setInterval(() => hub.ping(), 15_000).unref();

const pushThread = (id) => {
  const t = db.getSummary(id);
  if (t) broadcast('thread', t);
};
const pushPending = () => broadcast('pending', db.pendingPaths());

/** Offer new user messages to the agents (the lease holder, interactive first, then the runner). */
function deliverToAgents(messages) {
  hub.offer(messages);
}

/** The caller's agent identity for leases: mode from the token (runner token = runner), agent id and lease token from headers. */
function agentCtx(req) {
  const role = tokens.roleOf(req);
  const lease = req.headers['x-afs-lease'];
  return {
    mode: role === 'runner' ? 'runner' : 'interactive',
    agent_id: /^[A-Za-z0-9._:-]{1,80}$/.test(String(req.headers['x-afs-agent'] || '')) ? String(req.headers['x-afs-agent']) : null,
    token: lease != null && /^\d+$/.test(String(lease)) ? Number(lease) : null,
  };
}
function leaseErr(e) {
  if (e instanceof LeaseError) return new ApiError(e.status, e.message, { code: e.code, holder_mode: e.holder?.mode ?? null });
  return e;
}
/** Fencing for a mutating agent call on a thread (reply, status, propose, ask): 409 lease_lost when it isn't ours. */
function leaseCheck(req, threadId) {
  try {
    const l = leases.check(threadId, agentCtx(req));
    return l;
  } catch (e) {
    throw leaseErr(e);
  }
}

let lastIndexPush = 0;
onIndexEvent((ev) => {
  if (ev.type === 'status') {
    const now = Date.now();
    if (now - lastIndexPush > 1000 || ev.status.state === 'idle') {
      lastIndexPush = now;
      broadcast('index', ev.status);
    }
  }
});

// ------------------------------------------------------------------ actions

const STATUSES = new Set(db.STATUSES);
const validName = (n) => {
  if (typeof n !== 'string') throw new HttpError(400, 'name is required');
  const s = n.trim();
  if (!s || s.length > 255 || s.includes('/') || s.includes('\0') || s === '.' || s === '..')
    throw new HttpError(400, 'invalid name');
  return s;
};
const pathList = (v, field) => {
  if (!Array.isArray(v) || v.length === 0) throw new HttpError(400, `${field} must be a non-empty array`);
  if (v.length > 10_000) throw new HttpError(400, `too many ${field}`);
  return [...new Set(v.map((p) => normalizeNasPath(p)))];
};
const notRoot = (p) => {
  if (isRoot(p)) throw new HttpError(400, `${p} is a share root`);
  return p;
};
const base = (p) => path.posix.basename(p);
const dirname = (p) => path.posix.dirname(p);
const items = (paths) => (paths.length === 1 ? `“${base(paths[0])}”` : `${paths.length} items`);

function readPlan(id) {
  if (typeof id !== 'string' || !plans.PLAN_ID.test(id)) throw new HttpError(400, 'invalid plan id');
  try {
    return plans.readPlanFile(id);
  } catch {
    throw new HttpError(400, `plan ${id} not found`);
  }
}

function validateAction(a) {
  if (a == null) return { type: 'chat' };
  if (typeof a !== 'object') throw new HttpError(400, 'action must be an object');
  switch (a.type) {
    case 'chat':
      return { type: 'chat' };
    case 'move':
    case 'copy': {
      const sources = pathList(a.sources, 'sources').map(notRoot);
      const dest = normalizeNasPath(a.dest);
      mustWrite(a.type === 'move' ? [...sources, dest] : [dest]);
      for (const s of sources)
        if (dest === s || dest.startsWith(s + '/')) throw new HttpError(400, 'cannot put a folder inside itself');
      if (a.type === 'move' && sources.every((s) => dirname(s) === dest)) throw new HttpError(400, 'already in that folder');
      return { type: a.type, sources, dest };
    }
    case 'rename': {
      const source = notRoot(normalizeNasPath(a.source));
      mustWrite([source]);
      const newName = validName(a.newName);
      if (newName === base(source)) throw new HttpError(400, 'the name is unchanged');
      return { type: 'rename', source, newName };
    }
    case 'mkdir': {
      const parent = normalizeNasPath(a.parent);
      mustWrite([parent]);
      return { type: 'mkdir', parent, name: validName(a.name) };
    }
    case 'trash': {
      const sources = pathList(a.sources, 'sources').map(notRoot);
      mustWrite(sources);
      if (sources.some((s) => s.split('/').includes('#recycle'))) throw new HttpError(400, 'already in the Recycle Bin');
      return { type: 'trash', sources };
    }
    case 'organize': {
      const folder = normalizeNasPath(a.folder);
      mustWrite([folder]);
      return { type: 'organize', folder };
    }
    case 'summarize': {
      if (!['selected', 'files', 'folders'].includes(a.mode)) throw new HttpError(400, 'mode must be selected, files or folders');
      return { type: 'summarize', mode: a.mode, paths: pathList(a.paths, 'paths'), recursive: a.recursive === true };
    }
    case 'apply_plan': {
      const plan = readPlan(a.plan);
      const folder = normalizeNasPath(a.folder);
      mustWrite([folder]);
      if (plan.folder !== folder) throw new HttpError(400, 'the plan is for another folder');
      if (!['photos', 'files', 'claude', 'action'].includes(plan.organizer)) throw new HttpError(400, 'unknown organizer');
      if (a.organizer != null && a.organizer !== plan.organizer) throw new HttpError(400, 'organizer does not match the plan');
      const counts = {};
      for (const [k, v] of Object.entries(plan.counts ?? {})) if (Number.isFinite(v)) counts[String(k).slice(0, 80)] = v;
      return { type: 'apply_plan', plan: plan.id, organizer: plan.organizer, folder, counts };
    }
    default:
      throw new HttpError(400, 'unknown action type');
  }
}

function describe(a) {
  switch (a.type) {
    case 'move':
      return `Move ${items(a.sources)} to ${a.dest}`;
    case 'copy':
      return `Copy ${items(a.sources)} to ${a.dest}`;
    case 'rename':
      return `Rename “${base(a.source)}” to “${a.newName}” in ${dirname(a.source)}`;
    case 'mkdir':
      return `Create folder “${a.name}” in ${a.parent}`;
    case 'trash': {
      const bins = [...new Set(a.sources.map((s) => volumes.trashFor(s)?.path ?? rootOf(s) + '/#recycle'))];
      return `Move ${items(a.sources)} to the Recycle Bin (${bins.length === 1 ? bins[0] : bins.join(', ')})`;
    }
    case 'organize':
      return `Organize ${a.folder}`;
    case 'summarize':
      if (a.mode === 'selected') return `Summarize ${items(a.paths)}${a.paths.length === 1 ? ` in ${dirname(a.paths[0])}` : ''}`;
      return `Summarize every ${a.mode === 'files' ? 'file' : 'folder'} in ${a.paths.join(', ')}${a.recursive ? ' and below' : ''}`;
    case 'apply_plan': {
      const n = Object.values(a.counts).reduce((x, y) => x + y, 0);
      return `Apply ${a.organizer} plan ${a.plan} in ${a.folder} (${n} ops)`;
    }
    default:
      return '';
  }
}

const DIRECT = new Set(['move', 'rename', 'mkdir', 'trash']);
const pad2 = (n) => String(n).padStart(2, '0');
const localStamp = (d = new Date()) => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
const foldName = (s) => s.normalize('NFC').toLowerCase();
function namesIn(dir) {
  try {
    return new Set(fs.readdirSync(toFs(dir)).map(foldName));
  } catch {
    return new Set();
  }
}
/** Pre-conditions for a source: the applier skips it if it changed (files: size and mtime). */
function preOf(p) {
  let st;
  try {
    st = fs.lstatSync(toFs(p));
  } catch {
    throw new HttpError(404, `${p} is gone`);
  }
  return st.isFile() ? { size: st.size, mtime_ms: Math.floor(st.mtimeMs) } : undefined;
}
const writableRootOf = (p) => volumes.writeRoots().sort((a, b) => b.length - a.length).find((w) => p === w || p.startsWith(w + '/')) ?? null;
const sameDomain = (a, b) => writableRootOf(a) && writableRootOf(a) === writableRootOf(b) && volumes.moveDomain(a) === volumes.moveDomain(b);

/** A direct action as a one-plan draft (version 3), or null when it needs Claude (a copy). */
function compileAction(a) {
  const id = plans.newPlanId();
  const stamp = localStamp();
  const ops = [];
  let folder;
  switch (a.type) {
    case 'move': {
      const taken = namesIn(a.dest);
      for (const s of a.sources) {
        if (!sameDomain(s, a.dest)) return null;
        const n = base(s);
        if (taken.has(foldName(n))) throw new HttpError(409, `“${n}” already exists in ${a.dest}; rename one of them first`);
        taken.add(foldName(n));
        ops.push({ op: 'move', src: s, dst: `${a.dest}/${n}`, pre: preOf(s) });
      }
      folder = a.dest;
      break;
    }
    case 'rename': {
      if (foldName(a.newName) === foldName(base(a.source))) return null; // a case-only rename: Claude does it
      if (namesIn(dirname(a.source)).has(foldName(a.newName))) throw new HttpError(409, `“${a.newName}” already exists in ${dirname(a.source)}`);
      ops.push({ op: 'rename', src: a.source, dst: `${dirname(a.source)}/${a.newName}`, pre: preOf(a.source) });
      folder = dirname(a.source);
      break;
    }
    case 'mkdir': {
      if (namesIn(a.parent).has(foldName(a.name))) throw new HttpError(409, `“${a.name}” already exists in ${a.parent}`);
      ops.push({ op: 'mkdir', path: `${a.parent}/${a.name}` });
      folder = a.parent;
      break;
    }
    case 'trash': {
      for (const s of a.sources) {
        if (volumes.inABin(s)) throw new HttpError(400, `${s} is already in a recycle bin`);
        const t = volumes.recycleTarget(s, stamp, id);
        if (!t) return null;
        ops.push({ op: 'recycle', src: s, dst: t.path, pre: preOf(s) });
      }
      folder = dirname(a.sources[0]);
      break;
    }
    default:
      return null;
  }
  const line = describe(a);
  return { version: 3, id, organizer: 'action', title: line, folder, stamp, ops, counts: { [a.type]: ops.length }, text: line, summary: { action: a.type } };
}

function buildActionMessage(action, note) {
  const line = describe(action);
  return { role: 'user', text: note ? `${line}\n\n${note}` : line, selection: actionSelection(action), action, title: line };
}

const actionSelection = (a) =>
  a.type === 'move' || a.type === 'copy' || a.type === 'trash' ? a.sources
  : a.type === 'rename' ? [a.source]
  : a.type === 'mkdir' ? [a.parent]
  : a.type === 'organize' || a.type === 'apply_plan' ? [a.folder]
  : a.type === 'summarize' ? a.paths
  : [];

function buildUserMessage(body) {
  const action = validateAction(body.action);
  const note = typeof body.text === 'string' ? body.text.trim() : '';
  if (note.length > 50_000) throw new HttpError(400, 'text too long');
  let selection = Array.isArray(body.selection) ? body.selection : [];
  if (selection.length > 10_000) throw new HttpError(400, 'selection too large');
  selection = [...new Set(selection.map((p) => normalizeNasPath(p)))];
  if (action.type === 'chat') {
    if (!note) throw new HttpError(400, 'text is required');
    return { role: 'user', text: note, selection, action };
  }
  if (!selection.length) selection = actionSelection(action);
  const line = describe(action);
  if (action.type === 'apply_plan') {
    // The thread carries the plan's readable summary; the plan file has every op.
    const plan = readPlan(action.plan);
    const text = plan.text || line;
    return { role: 'user', text: note ? `${text}\n\n${note}` : text, selection, action, title: plan.title || `Apply plan in ${base(action.folder)}` };
  }
  return { role: 'user', text: note ? `${line}\n\n${note}` : line, selection, action, title: line };
}

const titleFrom = (s) => {
  const first = s.split('\n').find((l) => l.trim()) || 'Conversation';
  return first.length > 90 ? first.slice(0, 89).trimEnd() + '…' : first;
};

// ------------------------------------------------------------------ listing

async function listDir(p, showHidden) {
  const { path: dir, real } = await resolveNasPath(p);
  let dirents;
  try {
    const s = await fsp.stat(real);
    if (!s.isDirectory()) throw new HttpError(400, 'not a folder');
    dirents = await fsp.readdir(real, { withFileTypes: true });
  } catch (e) {
    throw fsError(e);
  }
  let hiddenCount = 0;
  // Always-excluded paths are never listed; dot-entries outside the NAS shares are hidden like
  // system folders unless "Show system folders" is on.
  dirents = dirents.filter((d) => !volumes.isExcluded(dir + '/' + d.name));
  const outsideNas = !isNas(dir);
  if (!showHidden)
    dirents = dirents.filter((d) => {
      const h = config.hiddenNames.has(d.name) || (outsideNas && d.name.startsWith('.'));
      if (h) hiddenCount++;
      return !h;
    });
  const totals = folderTotals(dir);
  const entries = await mapLimit(dirents, config.listStatConcurrency, async (d) => {
    const full = dir + '/' + d.name;
    const isLink = d.isSymbolicLink();
    let s = null;
    try {
      s = await fsp.stat(real + '/' + d.name);
    } catch {
      /* broken link or vanished entry */
    }
    const isDir = s ? s.isDirectory() : d.isDirectory();
    const e = {
      name: d.name,
      path: full,
      type: s ? (isDir ? 'dir' : s.isFile() ? 'file' : 'other') : 'other',
      size: s && !isDir ? s.size : 0,
      mtime: s ? Math.round(s.mtimeMs) : null,
      kind: kindOf(d.name, isDir),
      ext: isDir ? '' : extOf(d.name),
    };
    if (isLink) e.isLink = true;
    if (isDir) {
      const t = totals.get(d.name);
      e.totalSize = t?.totalSize ?? null;
      e.fileCount = t?.fileCount ?? null;
    }
    return e;
  });
  const byPath = new Map(entries.map((e) => [e.path, e]));
  const annotations = db.annotationsForListing(dir).map((a) => {
    const e = byPath.get(a.path);
    const stale = e ? (e.type === 'dir' ? a.item_mtime != null && e.mtime !== a.item_mtime : (a.item_size != null && e.size !== a.item_size) || (a.item_mtime != null && e.mtime !== a.item_mtime)) : false;
    return { ...a, stale };
  });
  return { path: dir, name: base(dir), parent: isRoot(dir) ? null : dirname(dir), entries, hiddenCount, indexed: totals.size > 0, annotations };
}

async function roots() {
  return Promise.all(
    ROOTS.map(async (r) => {
      const nas = isNas(r);
      const out = {
        name: r === '/home' ? 'Home' : base(r), path: r, total: null, used: null, free: null, available: false,
        kind: nas ? 'share' : r === '/home' || r.startsWith('/home/') ? 'home' : 'volume', writable: volumes.isWritable(r),
      };
      try {
        const s = await fsp.statfs(toFs(r));
        out.total = s.blocks * s.bsize;
        out.free = s.bavail * s.bsize;
        out.used = (s.blocks - s.bfree) * s.bsize;
        out.available = true;
      } catch {}
      const ix = indexEntry(r);
      out.totalSize = ix?.total_size ?? null;
      out.fileCount = ix?.file_count ?? null;
      return out;
    }),
  );
}

const shapeIndexRow = (r) => ({
  name: r.name,
  path: r.path,
  type: r.is_dir ? 'dir' : 'file',
  size: r.size,
  mtime: r.mtime,
  kind: r.kind || kindOf(r.name, !!r.is_dir),
  ext: r.is_dir ? '' : extOf(r.name),
  totalSize: r.is_dir ? r.total_size : undefined,
  fileCount: r.is_dir ? r.file_count : undefined,
  parent: dirname(r.path),
});

// ------------------------------------------------------------------ file streaming

async function serveFile(req, res, url) {
  const raw = url.searchParams.get('path');
  const norm = normalizeNasPath(raw);
  // Refuse sensitive names before touching the filesystem at all.
  if (isSensitivePath(norm)) throw new HttpError(403, 'preview refused: sensitive file name');
  const info = previewInfo(base(norm));
  if (!info) throw new HttpError(415, 'no preview for this file type');
  const { real, hostReal } = await resolveNasPath(norm);
  if (isSensitivePath(hostReal)) throw new HttpError(403, 'preview refused: sensitive file name');
  let s;
  try {
    s = await fsp.stat(real);
  } catch (e) {
    throw fsError(e);
  }
  if (!s.isFile()) throw new HttpError(400, 'not a file');
  if (info.category === 'text' && s.size > config.textPreviewMaxBytes) throw new HttpError(413, 'text file too large to preview');
  const headers = {
    'content-type': info.mime,
    'accept-ranges': 'bytes',
    'last-modified': new Date(s.mtimeMs).toUTCString(),
    'cache-control': 'private, max-age=300',
    'x-content-type-options': 'nosniff',
    'content-disposition': `inline; filename*=UTF-8''${encodeURIComponent(base(norm))}`,
  };
  if (info.category === 'text' || info.mime === 'image/svg+xml') headers['content-security-policy'] = "default-src 'none'; style-src 'unsafe-inline'; sandbox";
  let start = 0;
  let end = s.size - 1;
  let status = 200;
  const range = req.headers.range;
  if (range && s.size > 0) {
    const m = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
    if (!m || (m[1] === '' && m[2] === '')) {
      res.writeHead(416, { 'content-range': `bytes */${s.size}` });
      return res.end();
    }
    if (m[1] === '') {
      start = Math.max(0, s.size - Number(m[2]));
    } else {
      start = Number(m[1]);
      if (m[2] !== '') end = Math.min(Number(m[2]), s.size - 1);
    }
    if (start > end || start >= s.size) {
      res.writeHead(416, { 'content-range': `bytes */${s.size}` });
      return res.end();
    }
    status = 206;
    headers['content-range'] = `bytes ${start}-${end}/${s.size}`;
  }
  headers['content-length'] = s.size === 0 ? 0 : end - start + 1;
  res.writeHead(status, headers);
  if (req.method === 'HEAD' || s.size === 0) return res.end();
  const stream = fs.createReadStream(real, { start, end, highWaterMark: 1024 * 1024 });
  stream.on('error', () => res.destroy());
  res.on('close', () => stream.destroy());
  stream.pipe(res);
}

// First pages of documents (Claude-first wave 1): drawn by the worker (PDF with poppler, office files from their saved
// picture or their first lines), cached there by content, never for protected or sensitive files.
const PAGE_EXT = new Set('pdf docx doc odt rtf pptx odp xlsx ods txt md'.split(' '));
async function servePageThumb(req, res, norm, size) {
  let r;
  try {
    r = await fetch(`${workerUrl()}/page-thumb?${new URLSearchParams({ path: norm, size: size === 1600 ? '600' : '256' })}`, {
      headers: { 'x-afs-token': getWorkerToken() }, signal: AbortSignal.timeout(60_000),
    });
  } catch (e) {
    throw new HttpError(502, `photo worker unreachable (${e.cause?.code || e.name})`);
  }
  if (!r.ok) {
    const d = await r.json().catch(() => null);
    throw new HttpError(r.status === 404 ? 404 : r.status === 403 ? 403 : 415, d?.error || 'no page preview');
  }
  const buf = Buffer.from(await r.arrayBuffer());
  res.writeHead(200, { 'content-type': 'image/webp', 'content-length': buf.length, 'cache-control': 'private, max-age=604800', 'x-content-type-options': 'nosniff' });
  res.end(buf);
}

async function serveThumb(req, res, url) {
  const norm = normalizeNasPath(url.searchParams.get('path'));
  if (isSensitivePath(norm)) throw new HttpError(403, 'preview refused: sensitive file name');
  const size = url.searchParams.get('size') === '1600' ? 1600 : 256;
  if (!canThumb(base(norm))) {
    if (PAGE_EXT.has(extOf(base(norm)))) {
      const { hostReal } = await resolveNasPath(norm);
      if (isSensitivePath(hostReal)) throw new HttpError(403, 'preview refused: sensitive file name');
      return servePageThumb(req, res, norm, size);
    }
    throw new HttpError(415, 'no thumbnail for this file type');
  }
  const { real, hostReal } = await resolveNasPath(norm);
  if (isSensitivePath(hostReal)) throw new HttpError(403, 'preview refused: sensitive file name');
  let file;
  try {
    file = await thumbnail(real, size);
  } catch (e) {
    throw fsError(e);
  }
  const s = await fsp.stat(file);
  res.writeHead(200, {
    'content-type': 'image/webp',
    'content-length': s.size,
    'cache-control': 'private, max-age=604800',
    'x-content-type-options': 'nosniff',
  });
  fs.createReadStream(file).pipe(res);
}

// ------------------------------------------------------------------ static files

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.woff2': 'font/woff2', '.woff': 'font/woff',
  '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.txt': 'text/plain; charset=utf-8',
};
const staticCache = new Map();
async function serveStatic(req, res, pathname) {
  let rel = decodeURIComponent(pathname);
  if (rel.includes('\0')) throw new HttpError(400, 'bad path');
  let file = path.join(config.publicDir, path.posix.normalize(rel));
  if (!file.startsWith(config.publicDir)) throw new HttpError(404, 'not found');
  let st = null;
  try {
    st = await fsp.stat(file);
    if (st.isDirectory()) {
      file = path.join(file, 'index.html');
      st = await fsp.stat(file);
    }
  } catch {
    if (rel.startsWith('/assets/')) throw new HttpError(404, 'not found');
    file = path.join(config.publicDir, 'index.html');
    st = await fsp.stat(file);
  }
  const ext = path.extname(file);
  const immutable = file.includes(`${path.sep}assets${path.sep}`);
  const headers = {
    'content-type': MIME[ext] || 'application/octet-stream',
    'cache-control': immutable ? 'public, max-age=31536000, immutable' : 'no-cache',
    'x-content-type-options': 'nosniff',
  };
  const compressible = ['.html', '.js', '.css', '.svg', '.json'].includes(ext);
  if (compressible && /\bgzip\b/.test(req.headers['accept-encoding'] || '')) {
    const key = file + '|' + st.mtimeMs;
    let buf = staticCache.get(key);
    if (!buf) {
      buf = await gzip(await fsp.readFile(file), { level: 9 });
      staticCache.set(key, buf);
    }
    res.writeHead(200, { ...headers, 'content-encoding': 'gzip', vary: 'accept-encoding', 'content-length': buf.length });
    return res.end(buf);
  }
  res.writeHead(200, { ...headers, 'content-length': st.size });
  fs.createReadStream(file).pipe(res);
}

// ------------------------------------------------------------------ routes

const routes = [];
const route = (method, pattern, handler) => routes.push({ method, pattern, handler });
const threadId = (m) => {
  const id = Number.parseInt(m[1], 10);
  if (!db.getThreadRow(id)) throw new HttpError(404, 'thread not found');
  return id;
};

route('GET', /^\/api\/health$/, async (req, res) => {
  const ro = nasMountsReadOnly();
  await json(req, res, ro ? 200 : 503, { ok: ro, nasReadOnly: ro, readOnly: ro, index: indexStatus().state, signIn: auth.enabled, ...(auth.allowed(req) ? presence() : {}) });
});

const warnPrefixes = () => settings.get('volumes.warn_prefixes').map((s) => s.replace(/\/+$/, ''));
route('GET', /^\/api\/roots$/, async (req, res) => json(req, res, 200, { roots: await roots(), trash: volumes.trashPlaces(ROOTS), warnPrefixes: warnPrefixes() }));

// Settings -> Volumes
route('GET', /^\/api\/volumes$/, async (req, res) => {
  const vols = await Promise.all(
    volumes.discover().map(async (v) => {
      const out = { ...v, total: null, free: null };
      try {
        const s = await fsp.statfs(toFs(v.path === '/' ? '/' : v.path));
        out.total = s.blocks * s.bsize;
        out.free = s.bavail * s.bsize;
      } catch {}
      return out;
    }),
  );
  const s = volumes.readSettings();
  const host = volumes.hostModeUsable();
  await json(req, res, 200, {
    mode: s.mode, folders: s.folders, locked: s.locked, hostMounted: volumes.HOST_MOUNTED && host.ok, hostReason: host.reason, fallback: s.fallback, readOnly: nasMountsReadOnly(),
    places: volumes.volumeTable(ROOTS), recycle: volumes.recycleRules(),
    roots: ROOTS, pending: volumes.rootsFor(s), volumes: vols, writable: volumes.writeRoots(), trash: volumes.trashPlaces(ROOTS),
    excluded: volumes.ALWAYS_EXCLUDED, index: indexStatus(),
  });
});

// The effective volumes (host paths, container paths, writability, recycle bin, move domain).
const volumeList = async (req, res) => json(req, res, 200, { mode: volumes.readSettings().mode, volumes: volumes.volumeTable(ROOTS) });
route('GET', /^\/api\/v1\/volumes$/, volumeList);
route('GET', /^\/api\/agent\/volumes$/, volumeList);

route('POST', /^\/api\/volumes$/, async (req, res) => {
  const body = await readBody(req);
  let saved;
  try {
    saved = volumes.saveSettings(body);
  } catch (e) {
    throw new HttpError(e.status || 400, e.message);
  }
  await json(req, res, 200, { ...saved, restarting: true });
  // The places, the index and every path check follow the new setting after a restart.
  console.log(`volumes: mode ${saved.mode}; places ${saved.roots.join(', ')}; restarting`);
  setTimeout(() => process.exit(0), 300).unref();
});

route('GET', /^\/api\/list$/, async (req, res, m, url) =>
  json(req, res, 200, await listDir(url.searchParams.get('path'), url.searchParams.get('hidden') === '1')),
);

route('GET', /^\/api\/file$/, (req, res, m, url) => serveFile(req, res, url));
route('HEAD', /^\/api\/file$/, (req, res, m, url) => serveFile(req, res, url));
route('GET', /^\/api\/thumb$/, (req, res, m, url) => serveThumb(req, res, url));

route('GET', /^\/api\/index\/status$/, async (req, res) => json(req, res, 200, indexStatus()));
route('GET', /^\/api\/index\/entry$/, async (req, res, m, url) => {
  const p = normalizeNasPath(url.searchParams.get('path'));
  const r = indexEntry(p);
  await json(req, res, 200, { path: p, indexed: !!r, entry: r ? shapeIndexRow(r) : null, lastFullAt: indexStatus().lastFullAt });
});

route('GET', /^\/api\/search$/, async (req, res, m, url) => {
  const qtext = (url.searchParams.get('q') || '').slice(0, 200);
  const under = url.searchParams.get('under') ? normalizeNasPath(url.searchParams.get('under')) : null;
  const kind = url.searchParams.get('kind') || null;
  const limit = Number.parseInt(url.searchParams.get('limit') || '100', 10);
  const t0 = performance.now();
  const rows = qtext.trim() ? search({ q: qtext, kind, under, limit }) : [];
  const results = rows.filter((r) => !r.path.split('/').some((s) => config.hiddenNames.has(s))).map(shapeIndexRow);
  await json(req, res, 200, { q: qtext, results, ms: Math.round(performance.now() - t0), index: indexStatus() });
});

// --- user API (web UI, LAN, no auth)

route('GET', /^\/api\/threads$/, async (req, res) =>
  json(req, res, 200, { threads: db.listSummaries(), pending: db.pendingPaths(), ...presence() }),
);

// Synced folders (WP23): a move or recycle in a folder Syncthing (or another sync client) keeps in step repeats
// on every device, so it needs the admin's explicit "I understand" before it is approved. `acked`: the
// request's ack list, or the plan's stored acknowledgements. A worker that can't be asked doesn't block.
async function syncedGate(ops, acked = []) {
  if (!ops?.length || acked.includes('synced')) return;
  let f;
  try {
    f = await photos('POST', '/integrations/plan-facts', { ops: ops.slice(0, 5000) });
  } catch {
    return;
  }
  if (f?.synced?.length)
    throw new ApiError(409, `${f.synced[0].label}${f.synced.length > 1 ? ` (and ${f.synced.length - 1} more synced folder(s))` : ''}. Confirm to go ahead.`, { code: 'needs_ack', ack: 'synced', synced: f.synced.slice(0, 10) });
}
const actionOps = (a) => {
  try {
    return compileAction(a)?.ops ?? null;
  } catch {
    return null;
  }
};
const ackList = (body) => (Array.isArray(body?.ack) ? body.ack.filter((x) => typeof x === 'string').slice(0, 4) : []);

// Direct changes (drag and drop, rename, new folder, trash) and plan sends become approved plans: the
// user's drop or click is the approval. Auto mode: the applier applies them; agent mode: Claude does.
// A move across volumes or filesystems needs a copy, so it still goes to Claude as before.
function directPlan(req, msg, body, target) {
  if (msg.action.type === 'apply_plan') {
    mustApprove(req);
    let row = db.getPlan(msg.action.plan);
    if (!row) throw new HttpError(404, `plan ${msg.action.plan} is not stored on the server`);
    try {
      if (row.state === 'proposed') row = plans.approve(row.id, { via: 'ui' });
    } catch (e) {
      if (e instanceof PlanError) throw new HttpError(e.status, e.message);
      throw e;
    }
    return postPlanMessage(row, { note: typeof body.text === 'string' ? body.text.trim() : '', target });
  }
  if (!DIRECT.has(msg.action.type)) return null;
  mustApprove(req);
  const draft = compileAction(msg.action);
  if (!draft) return null;
  let row;
  try {
    row = plans.storeDraft(draft, { created_by: { kind: 'user', id: 'admin' }, origin: `action:${msg.action.type}` });
    row = plans.approve(row.id, { via: 'ui' });
  } catch (e) {
    if (e instanceof PlanError) throw new HttpError(e.status, e.message);
    throw e;
  }
  return postPlanMessage(row, { action: { ...msg.action, plan: row.id }, note: typeof body.text === 'string' ? body.text.trim() : '', target });
}

route('POST', /^\/api\/threads$/, async (req, res) => {
  const body = await readBody(req);
  const msg = buildUserMessage(body);
  if (DIRECT.has(msg.action.type)) await syncedGate(actionOps(msg.action), ackList(body));
  else if (msg.action.type === 'apply_plan' && db.getPlan(msg.action.plan)) await syncedGate(plans.readPlanFile(msg.action.plan).ops, [...ackList(body), ...integrations.acks(msg.action.plan)]);
  const direct = directPlan(req, msg, body, null);
  if (direct) return json(req, res, 201, { thread: db.getSummary(direct.thread.id), message: direct.message, plan: direct.message.action?.plan ?? msg.action.plan });
  const { thread, message } = db.createThread({ ...msg, title: titleFrom(msg.title || msg.text) });
  pushThread(thread.id);
  broadcast('message', { thread_id: thread.id, message });
  if (msg.action.type !== 'chat') pushPending();
  deliverToAgents([message]);
  await json(req, res, 201, { thread: db.getSummary(thread.id), message });
});

route('GET', /^\/api\/threads\/(\d+)$/, async (req, res, m) => {
  const id = threadId(m);
  await json(req, res, 200, { thread: db.getSummary(id), messages: db.getMessages(id) });
});

route('POST', /^\/api\/threads\/(\d+)\/messages$/, async (req, res, m) => {
  const id = threadId(m);
  const body = await readBody(req);
  const msg = buildUserMessage(body);
  if (DIRECT.has(msg.action.type)) await syncedGate(actionOps(msg.action), ackList(body));
  else if (msg.action.type === 'apply_plan' && db.getPlan(msg.action.plan)) await syncedGate(plans.readPlanFile(msg.action.plan).ops, [...ackList(body), ...integrations.acks(msg.action.plan)]);
  const direct = directPlan(req, msg, body, id);
  if (direct) return json(req, res, 201, { thread: db.getSummary(id), message: direct.message, plan: direct.message.action?.plan ?? msg.action.plan });
  const message = db.addMessage(id, msg);
  db.setStatus(id, 'queued');
  pushThread(id);
  broadcast('message', { thread_id: id, message });
  pushPending();
  deliverToAgents([message]);
  await json(req, res, 201, { thread: db.getSummary(id), message });
});

route('POST', /^\/api\/threads\/(\d+)\/read$/, async (req, res, m) => {
  const id = threadId(m);
  db.setUnread(id, false);
  pushThread(id);
  await json(req, res, 200, { ok: true });
});

route('DELETE', /^\/api\/threads\/(\d+)$/, async (req, res, m) => {
  const id = threadId(m);
  db.deleteThread(id);
  broadcast('thread_deleted', { id });
  pushPending();
  await json(req, res, 200, { ok: true });
});

route('GET', /^\/api\/events$/, async (req, res, m, url) => {
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  });
  res.write('retry: 3000\n\n');
  // Resume: replay what a reconnecting browser missed (EventSource sends Last-Event-ID); too many = resync.
  const last = Number.parseInt(req.headers['last-event-id'] ?? url.searchParams.get('last_event_id') ?? '', 10);
  if (Number.isFinite(last) && last > 0) {
    const missed = events.replay(last, 2001).filter((e) => e.ui);
    if (missed.length > 2000) res.write(`id: ${events.lastId()}\nevent: resync\ndata: {}\n\n`);
    else for (const ev of missed) res.write(sseLine(ev));
  } else res.write(`id: ${events.lastId()}\nevent: hello\ndata: {}\n\n`);
  res.write(`event: presence\ndata: ${JSON.stringify(presence())}\n\n`);
  res.write(`event: index\ndata: ${JSON.stringify(indexStatus())}\n\n`);
  uiClients.add(res);
  req.on('close', () => uiClients.delete(res));
});

// Event envelopes (schemas/event.v1.json) for agents and tools: ?after=<id>&types=a,b&limit=N.
const eventLog = async (req, res, m, url) => {
  const after = Math.max(0, Number.parseInt(url.searchParams.get('after') || '0', 10) || 0);
  const limit = Math.min(1000, Math.max(1, Number.parseInt(url.searchParams.get('limit') || '200', 10) || 200));
  const types = (url.searchParams.get('types') || '').replace(/[^a-z_.,]/g, '');
  await json(req, res, 200, { events: events.replay(after, limit, types), last_id: events.lastId() });
};
route('GET', /^\/api\/v1\/events\/log$/, eventLog);
route('GET', /^\/api\/v1\/agent\/events$/, eventLog);

// Version negotiation: clients refuse a major they don't know.
export const API_VERSION = '1.0';
route('GET', /^\/api\/v1\/meta$/, async (req, res) =>
  json(req, res, 200, {
    api: API_VERSION, schemas: Object.fromEntries(schemaNames().map((n) => [n.replace(/\.json$/, '').replace(/\.v(\d+)$/, ''), Number((/\.v(\d+)\.json$/.exec(n) || [])[1] || 1)])),
    features: ['events', 'leases', 'propose', 'tools', 'capabilities', 'jobs', 'index-per-volume', 'runner'],
  }),
);

// --- sign-in

const send = (req, res, r) => json(req, res, r.status, r.body, r.headers ?? {});
route('GET', /^\/api\/auth\/status$/, async (req, res) => json(req, res, 200, { ...auth.status(req), ...(auth.allowed(req) && !tokens.roleOf(req) ? { csrf: tokens.csrfFor(auth.sessionHash(req)) } : {}) }));
route('POST', /^\/api\/auth\/login$/, async (req, res) => send(req, res, await auth.login(req, await readBody(req, 8192))));
route('POST', /^\/api\/auth\/logout$/, async (req, res) => send(req, res, auth.logout(req)));
route('POST', /^\/api\/auth\/logout-all$/, async (req, res) => {
  const r = auth.logoutAll(req);
  broadcast('auth', { kind: 'signed-out-everywhere' });
  return send(req, res, r);
});

route('POST', /^\/api\/reindex$/, async (req, res) => {
  const body = await readBody(req);
  const paths = pathList(body.paths, 'paths').slice(0, 20);
  reindex(paths, true);
  broadcast('refresh', { dirs: paths });
  await json(req, res, 202, { ok: true, paths });
});

// --- annotations

const ANN_AUTHOR = /^(claude|system|local-model:[A-Za-z0-9_.:\/-]{1,80})$/;
async function annotationInput(a) {
  if (!a || typeof a !== 'object') throw new HttpError(400, 'annotation must be an object');
  const p = normalizeNasPath(a.path);
  const kind = String(a.kind || 'info');
  if (!db.ANNOTATION_KINDS.includes(kind)) throw new HttpError(400, `kind must be one of ${db.ANNOTATION_KINDS.join(', ')}`);
  if (kind === 'note') throw new HttpError(400, 'a note is a person\'s own (PUT /api/v1/notes in the app); agents write info, summary or suggestion');
  const title = String(a.title ?? '').replace(/\s+/g, ' ').trim();
  if (!title || title.length > 200) throw new HttpError(400, 'title is required (one line, up to 200 characters)');
  const body = typeof a.body === 'string' ? a.body : '';
  if (body.length > 100_000) throw new HttpError(400, 'body too long');
  const key = a.key == null ? '' : String(a.key);
  if (key.length > 100) throw new HttpError(400, 'key too long');
  const author = a.author == null ? 'claude' : String(a.author);
  if (!ANN_AUTHOR.test(author)) throw new HttpError(400, 'author must be claude, system or local-model:<name>');
  const thread_id = a.thread_id == null ? null : Number.parseInt(a.thread_id, 10);
  if (thread_id != null && !Number.isInteger(thread_id)) throw new HttpError(400, 'thread_id must be a number');
  let item_size = null;
  let item_mtime = null;
  try {
    const st = await fsp.lstat(toFs(p));
    item_mtime = Math.round(st.mtimeMs);
    item_size = st.isDirectory() ? (indexEntry(p)?.total_size ?? null) : st.size;
  } catch {
    /* annotating a path that is gone is allowed (it shows as out of date) */
  }
  return { path: p, kind, key, title, body, author, thread_id, item_size, item_mtime };
}

function annotationsChanged(paths) {
  const dirs = new Set();
  for (const p of paths) {
    dirs.add(p);
    dirs.add(dirname(p));
  }
  broadcast('annotations', { paths: [...dirs] });
}

async function upsertAnnotations(list) {
  if (!Array.isArray(list) || !list.length) throw new HttpError(400, 'no annotations');
  if (list.length > 20_000) throw new HttpError(400, 'too many annotations in one call');
  const inputs = [];
  for (const a of list) inputs.push(await annotationInput(a));
  const out = db.tx(() => inputs.map((a) => db.upsertAnnotation(a)));
  annotationsChanged(inputs.map((a) => a.path));
  return out;
}

async function readAnnotationBody(req) {
  // JSON {..one..}, JSON {items: [...]}, or NDJSON (one annotation per line).
  if (/^application\/x-ndjson\b/i.test(req.headers['content-type'] || '')) {
    const chunks = [];
    let size = 0;
    for await (const c of req) {
      size += c.length;
      if (size > 32 * 1024 * 1024) throw new HttpError(413, 'body too large');
      chunks.push(c);
    }
    const items = [];
    for (const line of Buffer.concat(chunks).toString('utf8').split('\n')) {
      if (!line.trim()) continue;
      try {
        items.push(JSON.parse(line));
      } catch {
        throw new HttpError(400, 'invalid JSON line');
      }
    }
    return items;
  }
  const b = await readBody(req, 32 * 1024 * 1024);
  return Array.isArray(b.items) ? b.items : [b];
}

route('POST', /^\/api\/agent\/annotations$/, async (req, res) => {
  const out = await upsertAnnotations(await readAnnotationBody(req));
  await json(req, res, 201, { annotations: out.length === 1 ? undefined : out.map((a) => ({ id: a.id, path: a.path, kind: a.kind })), annotation: out.length === 1 ? out[0] : undefined, count: out.length });
});
route('POST', /^\/api\/internal\/annotations$/, async (req, res) => {
  const out = await upsertAnnotations(await readAnnotationBody(req));
  await json(req, res, 201, { count: out.length });
});
const listAnnotations = (url) => {
  const p = normalizeNasPath(url.searchParams.get('path'));
  return url.searchParams.get('recursive') === '1' ? db.annotationsUnder(p) : db.annotationsAt(p);
};
route('POST', /^\/api\/agent\/summarize$/, async (req, res) => {
  const body = await readBody(req);
  const paths = pathList(body.paths, 'paths');
  if (!['selected', 'files', 'folders'].includes(body.mode ?? 'selected')) throw new HttpError(400, 'mode must be selected, files or folders');
  const thread_id = body.thread_id == null ? null : Number.parseInt(body.thread_id, 10);
  if (thread_id != null && !db.getThreadRow(thread_id)) throw new HttpError(404, 'thread not found');
  const r = await photos('POST', '/summaries/jobs', { paths, mode: body.mode ?? 'selected', recursive: body.recursive === true, thread_id, model: body.model || undefined });
  await json(req, res, 201, r);
});
route('GET', /^\/api\/agent\/summaries$/, async (req, res) => json(req, res, 200, await photos('GET', '/summaries/jobs')));

// Local-model summaries are derived from a file's content (Claude-first wave 2, decided: they need the Samples gate). An
// agent reads one only where it may read content: the organization's level (?org=, the item inside its folders) or the
// place's own level; below Samples it sees that a summary exists, never its words.
// In a conversation (?thread=, wave 4: chat follows the consent levels) a once grant naming the item for its text allows it too.
const isDerived = (a) => a.kind === 'summary' && String(a.author || '').startsWith('local-model');
function gateDerived(list, url) {
  const o = url.searchParams.get('org') ? orgs.get(url.searchParams.get('org')) : null;
  const orgLevel = o ? content.effective(o).level : null;
  const inside = (p) => o && o.scope.folders.some((f) => p === f || p.startsWith(f.replace(/\/+$/, '') + '/'));
  const t = /^\d+$/.test(url.searchParams.get('thread') || '') && db.getThreadRow(Number(url.searchParams.get('thread'))) ? Number(url.searchParams.get('thread')) : null;
  return list.map((a) => {
    if (!isDerived(a)) return a;
    const level = inside(a.path) ? orgLevel : content.forPath(a.path).level;
    if (contentRank(level) >= contentRank('samples')) return a;
    if (t != null && chat.covers(t, a.path, 'text').ok) return a;
    return { ...a, title: 'A local-model summary (withheld: it is derived from the file\'s content)', body: null,
      withheld: { needs: 'samples', level, ask: t != null ? `afs chat consent request ${t} --items <path> --reason "…"` : undefined } };
  });
}
route('GET', /^\/api\/agent\/annotations$/, async (req, res, m, url) => json(req, res, 200, { annotations: gateDerived(listAnnotations(url), url) }));
route('GET', /^\/api\/annotations$/, async (req, res, m, url) => json(req, res, 200, { annotations: listAnnotations(url) }));
route('DELETE', /^\/api\/agent\/annotations$/, async (req, res, m, url) => {
  const id = url.searchParams.get('id');
  let removed = 0;
  let paths = [];
  if (id) {
    const p = db.deleteAnnotation(Number.parseInt(id, 10));
    if (p) {
      removed = 1;
      paths = [p];
    }
  } else {
    const p = normalizeNasPath(url.searchParams.get('path'));
    const kind = url.searchParams.get('kind') || null;
    if (url.searchParams.get('recursive') === '1') {
      for (const a of db.annotationsUnder(p)) if (!kind || a.kind === kind) removed += db.deleteAnnotation(a.id) ? 1 : 0;
    } else removed = db.deleteAnnotationsAt(p, kind);
    paths = [p];
  }
  if (removed) annotationsChanged(paths);
  await json(req, res, 200, { removed });
});
route('GET', /^\/api\/annotations\/(\d+)$/, async (req, res, m) => {
  const a = db.getAnnotation(Number(m[1]));
  if (!a) throw new HttpError(404, 'annotation not found');
  await json(req, res, 200, { annotation: a });
});
route('POST', /^\/api\/annotations\/(\d+)\/(pin|dismiss)$/, async (req, res, m) => {
  const body = await readBody(req);
  const id = Number(m[1]);
  const on = body.value !== false;
  const a = m[2] === 'pin' ? db.setAnnotationPinned(id, on) : db.setAnnotationDismissed(id, on);
  if (!a) throw new HttpError(404, 'annotation not found');
  annotationsChanged([a.path]);
  await json(req, res, 200, { annotation: a });
});

// Progress of a local job, shown in its thread as one system message that updates in place.
route('POST', /^\/api\/internal\/threads\/(\d+)\/progress$/, async (req, res, m) => {
  const id = threadId(m);
  const body = await readBody(req);
  const text = String(body.text || '').slice(0, 20_000);
  if (!text) throw new HttpError(400, 'text is required');
  const msg = progressMessage(id, body.key || 'job', text, body.status);
  await json(req, res, 200, { message: msg });
});

// --- Settings (schemas/config.v1.json): defaults < .env < UI; env-only and locked keys refuse UI writes.

route('GET', /^\/api\/v1\/settings$/, async (req, res) => json(req, res, 200, { settings: settings.list() }));
route('GET', /^\/api\/agent\/settings$/, async (req, res) => json(req, res, 200, { settings: settings.list() }));
route('GET', /^\/api\/internal\/settings$/, async (req, res) => json(req, res, 200, { values: settings.valuesFor('worker') }));
route('PUT', /^\/api\/v1\/settings\/([a-z0-9_.]+)$/, async (req, res, m) => {
  // What serves each use (and whether the cloud may) is an admin's decision: a signed-in person with the page's CSRF token.
  if (m[1].startsWith('providers.')) mustApprove(req);
  const body = checkBody('settings_put', await readBody(req, 64 * 1024));
  if (!Object.hasOwn(body, 'value')) throw new HttpError(400, 'value is required (null resets to .env or the default)');
  let r;
  try {
    r = settings.setUi(m[1], body.value);
  } catch (e) {
    if (e instanceof SettingError) throw new HttpError(e.status, `${m[1]}: ${e.message}`);
    throw e;
  }
  console.log(`settings: ${m[1]} set in the app (now from ${r.source})`);
  broadcast('settings', { key: m[1] });
  await json(req, res, 200, { setting: settings.list().find((s) => s.key === m[1]) });
});

// ------------------------------------------------------------------ plans, approvals and the applier

const appliers = new Set(); // open applier streams (afs-apply serve); each has .caps (e.g. installs)
const applierOnline = () => appliers.size > 0;
/** An applier service that runs the installer on the host (afs-apply serve with Docker, caps=installs). */
const installRunner = () => [...appliers].find((r) => r.caps?.has('installs') && !r.destroyed && !r.writableEnded) ?? null;
const autoMode = () => settings.get('applier.mode') === 'auto';
setInterval(() => {
  const line = JSON.stringify({ type: 'ping', t: Date.now() }) + '\n';
  for (const r of appliers) r.write(line);
}, 15_000).unref();
function notifyAppliers(id, type = 'plan.approved') {
  const line = JSON.stringify({ type, id, t: Date.now() }) + '\n';
  for (const r of appliers) if (!r.destroyed && !r.writableEnded) r.write(line);
}

/** One system message per (thread, key) that updates in place: job progress, the applier's state.
 * `action` is set when the message is first written (plan_status: the UI shows the plan's state and Undo). */
function progressMessage(id, key, text, status, action = null) {
  const k = `progress:${id}:${String(key).slice(0, 60)}`;
  let msg = null;
  const prev = db.getMeta(k);
  if (prev) msg = db.updateMessageText(Number(prev), text);
  if (!msg) {
    msg = db.addMessage(id, { role: 'system', text, selection: [], action });
    db.setMeta(k, msg.id);
  }
  if (status && STATUSES.has(status)) db.setStatus(id, status);
  pushThread(id);
  broadcast('message', { thread_id: id, message: msg, update: true });
  return msg;
}

/**
 * Post the user's message for an approved plan. Auto mode: the applier service applies it and no
 * agent is offered the message (the thread shows as an action in progress, then done). Agent mode
 * ("Send every change through Claude"): Claude gets it and runs afs-apply.
 */
function postPlanMessage(row, { note = '', target = null, action = null } = {}) {
  const act = action ?? { type: 'apply_plan', plan: row.id, organizer: row.organizer, folder: row.folder };
  const msg = action ? buildActionMessage(action, note) : buildUserMessage({ action: act, text: note });
  let thread;
  let message;
  if (target) {
    message = db.addMessage(target, msg);
    db.setStatus(target, 'queued');
    thread = db.getSummary(target);
  } else ({ thread, message } = db.createThread({ ...msg, title: titleFrom(msg.title || msg.text) }));
  db.setPlanThread(row.id, thread.id);
  pushThread(thread.id);
  broadcast('message', { thread_id: thread.id, message });
  db.setPlanRoute(row.id, autoMode() ? 'applier' : 'agent');
  if (autoMode()) {
    db.markDeliveredNow(message.id);
    // A new key per plan: a second plan in the same thread gets its own status line.
    progressMessage(thread.id, `applier:${row.id}`, applierOnline() ? `Approved. Applying plan \`${row.id}\`…` : `Approved. Waiting for the applier service to apply plan \`${row.id}\`.`, 'working',
      { type: 'plan_status', plan: row.id });
    notifyAppliers(row.id);
  } else deliverToAgents([message]);
  pushPending();
  return { thread: db.getSummary(thread.id), message };
}

const fmtN = (n, one, many = one + 's') => `${n} ${n === 1 ? one : many}`;
/** "created 1 folder, moved 3 items, recycled 2 items" from the applier's per-op counts. */
export function opCounts(c) {
  if (c.done == null) return []; // an applier from before per-op counts: only the total
  const parts = [];
  if (c.created) parts.push(`created ${fmtN(c.created, 'folder')}`);
  if (c.moved) parts.push(`moved ${fmtN(c.moved, 'item')}`);
  if (c.renamed) parts.push(`renamed ${fmtN(c.renamed, 'item')}`);
  if (c.recycled) parts.push(`recycled ${fmtN(c.recycled, 'item')}`);
  return parts;
}
export function resultText(row, r) {
  const c = r.counts || {};
  if (r.status === 'undone') {
    const bits = [`moved back ${fmtN(c.moved_back ?? 0, 'item')}`];
    if (c.removed_dirs) bits.push(`removed ${fmtN(c.removed_dirs, 'empty folder')}`);
    if (c.dirs_kept) bits.push(`kept ${fmtN(c.dirs_kept, 'folder')} that is no longer empty`);
    if (c.left) bits.push(`${c.left} left where they are (their old place is taken)`);
    if (c.gone) bits.push(`${c.gone} gone from both places`);
    return `Undid plan \`${row.id}\`: ${bits.join(', ')}.`;
  }
  if (r.status === 'refused') return `The applier refused plan \`${row.id}\`: ${(r.problems || [])[0] || 'see its log'}.`;
  const parts = opCounts(c);
  const head = parts.length ? parts.join(', ') : `${fmtN(c.done ?? c.moved ?? 0, 'change')} done`;
  const lines = [`Applied plan \`${row.id}\`: ${head}${c.already ? `; ${c.already} already done` : ''}${c.skipped ? `; ${c.skipped} skipped` : ''}${c.errors ? `; ${fmtN(c.errors, 'error')}` : ''}.`];
  for (const p of (r.problems || []).slice(0, 10)) lines.push(`- ${p}`);
  lines.push(r.where === 'container'
    ? `Undo: \`docker compose exec applier afs-apply undo ${row.id}\` in the deployment folder.`
    : `Undo: \`afs-apply undo ${row.id}\` on the host.`);
  return lines.join('\n');
}

/** A plan's result as a thread status: done, failed or undone (a partial run that did something is done). */
export function threadStatusFor(status, c = {}) {
  if (status === 'undone') return 'undone';
  if (status === 'refused') return 'failed';
  if (status === 'partial') return c.errors && !(c.done ?? c.moved) ? 'failed' : 'done';
  return 'done';
}
/** The thread's status line for a plan: per plan since the status line moved to applier:<plan>; earlier plans kept 'applier'. */
const applierKey = (row) => (db.getMeta(`progress:${row.thread_id}:applier:${row.id}`) ? `applier:${row.id}` : db.getMeta(`progress:${row.thread_id}:applier`) ? 'applier' : `applier:${row.id}`);

function recordResult(id, r) {
  const row = db.getPlan(id);
  if (!row) throw new HttpError(404, `plan ${id} not found`);
  const status = ['done', 'partial', 'refused', 'undone', 'stopped'].includes(r.status) ? r.status : 'partial';
  // stopped: the admin pressed "Stop after this file"; what is done stays (undoable), Resume carries on from the journal.
  const state = { done: 'applied', partial: 'partial', refused: 'refused', undone: 'undone', stopped: 'stopped' }[status];
  const moves = Array.isArray(r.moves) ? r.moves.filter((x) => x && typeof x.src === 'string' && typeof x.dst === 'string').slice(0, 500_000) : [];
  const prev = row.result || {};
  const result = {
    status, counts: r.counts ?? {}, problems: (r.problems || []).slice(0, 200).map(String), refresh: (r.refresh || []).slice(0, 200).map(String),
    log_dir: typeof r.log_dir === 'string' ? r.log_dir : null, via: r.via === 'service' ? 'service' : 'cli', at: Date.now(),
    where: r.where === 'container' ? 'container' : 'host',
    moves: status === 'undone' ? prev.moves ?? [] : moves, undo_moves: status === 'undone' ? moves : prev.undo_moves ?? [],
  };
  db.setPlanResult(id, state, result);
  if (status === 'undone') db.delMeta(`undo:${id}`);
  if (status !== 'stopped') db.setPlanStop(id, false);
  // The thread follows every result of a plan the app routed to the applier, whoever ran it (the service, or
  // `afs-apply` / `afs-apply undo` on the host): done, failed or undone, never left "working".
  if (row.thread_id && db.getThreadRow(row.thread_id) && (result.via === 'service' || row.route === 'applier')) {
    const text = resultText(row, result);
    const c = result.counts || {};
    const tstatus = threadStatusFor(status, c);
    progressMessage(row.thread_id, applierKey(row), text, tstatus, { type: 'plan_status', plan: id });
    db.setUnread(row.thread_id, true);
    pushThread(row.thread_id);
    pushPending();
  }
  const dirs = result.refresh.filter((d) => rootOf(d));
  if (dirs.length) {
    broadcast('refresh', { dirs });
    reindex(dirs.slice(0, 40));
  }
  broadcast('plans', { id, state, counts: result.counts, thread_id: row.thread_id ?? null, organizer: row.organizer, origin: row.origin ?? null, problems: result.problems.slice(0, 3) });
  // An organization's plan: the organization moves on (done, done with skips, failed, undone) at once.
  try {
    orgs.onPlan(id, state, result.counts);
  } catch (e) {
    console.error('organizations: plan result', id, e.message);
  }
  events.publish(status === 'undone' ? 'plan.undone' : status === 'refused' ? 'plan.refused' : status === 'stopped' ? 'plan.stopped' : 'plan.applied', { id, state, counts: result.counts },
    { subject: { kind: 'plan', id }, actor: { kind: 'applier', id: result.via } });
  // The worker follows applied moves at once (no polling needed; it still polls as a fallback).
  if (status !== 'refused') photos('POST', '/events', { type: status === 'undone' ? 'plan.undone' : 'plan.applied', id }).catch(() => {});
  return { id, state };
}

// The applier (afs-apply serve, the container, or the CLI) with the applier token.
route('GET', /^\/api\/v1\/applier\/stream$/, async (req, res, m, url) => {
  res.writeHead(200, { 'content-type': 'application/x-ndjson', 'cache-control': 'no-cache, no-transform', 'x-accel-buffering': 'no' });
  res.write(JSON.stringify({ type: 'hello', t: Date.now(), mode: settings.get('applier.mode') }) + '\n');
  // What this applier can do besides plans: `installs` (it runs the installer container on the host).
  res.caps = new Set(String(url.searchParams.get('caps') || '').split(',').filter((c) => c === 'installs' || c === 'undo'));
  appliers.add(res);
  broadcast('presence', presence());
  req.on('close', () => {
    appliers.delete(res);
    broadcast('presence', presence());
  });
});
route('GET', /^\/api\/v1\/applier\/plans$/, async (req, res) => {
  // Approved in the app (not migrated from phase 1, which Claude applies) and not finished.
  const rows = [...db.plansInState('approved'), ...db.plansInState('applying')].filter((r) => r.route === 'applier' && db.latestApproval(r.id)?.via === 'ui');
  await json(req, res, 200, {
    mode: settings.get('applier.mode'), plans: rows.map((r) => ({ id: r.id, state: r.state, sha256: r.sha256, organizer: r.organizer, folder: r.folder, thread_id: r.thread_id })),
    undos: undoRequests().map((u) => ({ id: u.id, at: u.at })),
  });
});
route('GET', /^\/api\/v1\/applier\/plans\/(p[0-9a-f]{6}(?:[0-9a-f]{6})?)$/, async (req, res, m) => {
  const row = db.getPlan(m[1]);
  if (!row) throw new HttpError(404, `plan ${m[1]} not found`);
  const a = db.latestApproval(row.id);
  const u = undoRequest(row.id);
  await json(req, res, 200, {
    id: row.id, state: row.state, mode: settings.get('applier.mode'), plan_json: plans.planBytes(row.id).toString('utf8'),
    approval: a && a.sha256 === row.sha256 ? { sha256: a.sha256, at: a.at, via: a.via } : null,
    undo: u ? { at: u.at, via: 'ui', user_id: u.user_id } : null,
  });
});
route('POST', /^\/api\/v1\/applier\/plans\/(p[0-9a-f]{6}(?:[0-9a-f]{6})?)\/state$/, async (req, res, m) => {
  const body = await readBody(req);
  const row = db.getPlan(m[1]);
  if (!row) throw new HttpError(404, `plan ${m[1]} not found`);
  if (body.state !== 'applying') throw new HttpError(400, 'state must be applying');
  db.setPlanState(row.id, 'applying');
  if (row.thread_id && db.getThreadRow(row.thread_id) && (body.via === 'service' || row.route === 'applier'))
    progressMessage(row.thread_id, applierKey(row), `Applying plan \`${row.id}\`…`, 'working', { type: 'plan_status', plan: row.id });
  broadcast('plans', { id: row.id, state: 'applying', thread_id: row.thread_id ?? null });
  try {
    orgs.onPlan(row.id, 'applying');
  } catch (e) {
    console.error('organizations: plan applying', row.id, e.message);
  }
  await json(req, res, 200, { ok: true });
});
// The applier's progress on a plan, from its journal (WP-A1): done of total, counts by op, done per destination folder,
// the latest changes and the skipped ones with their reason. The reply tells it to stop after the current file.
route('POST', /^\/api\/v1\/applier\/plans\/(p[0-9a-f]{6}(?:[0-9a-f]{6})?)\/progress$/, async (req, res, m) => {
  const body = checkBody('applier_progress', await readBody(req, 4 * 1024 * 1024));
  const row = db.getPlan(m[1]);
  if (!row) throw new HttpError(404, `plan ${m[1]} not found`);
  const prev = db.getPlanProgress(row.id);
  const now = Date.now();
  const data = {
    done: body.done, total: body.total, counts: body.counts ?? {}, folders: body.folders ?? {}, recent: (body.recent ?? []).slice(-8),
    skipped: (body.skipped ?? []).slice(0, 200), started_at: body.started_at ?? prev?.data?.started_at ?? now, at: now,
  };
  // The rate over the run so far (changes a second), and the time left once it is steady (MOTION.md: never ahead of the data).
  const secs = Math.max(0.001, (now - data.started_at) / 1000);
  data.rate = body.done > 0 ? body.done / secs : null;
  data.eta_s = data.rate && body.done >= 20 ? Math.max(0, (body.total - body.done) / data.rate) : null;
  db.setPlanProgress(row.id, data);
  try {
    orgs.onPlanProgress(row.id, data);
  } catch (e) {
    console.error('organizations: plan progress', row.id, e.message);
  }
  await json(req, res, 200, { stop: !!db.getPlanProgress(row.id)?.stop });
});
route('POST', /^\/api\/v1\/applier\/plans\/(p[0-9a-f]{6}(?:[0-9a-f]{6})?)\/result$/, async (req, res, m) => {
  const body = checkBody('applier_result', await readBody(req, 64 * 1024 * 1024));
  await json(req, res, 200, recordResult(m[1], body));
});
// The host applier service and installs: the request it was handed, and how the installer container exited.
route('GET', /^\/api\/v1\/applier\/installs\/(\d+)$/, async (req, res, m) => {
  const r = tools.getInstall(Number(m[1]));
  if (!r) throw new HttpError(404, 'no such request');
  await json(req, res, 200, { install: { id: r.id, kind: r.kind, entry_id: r.entry_id, state: r.state, consented: !!r.consent_id } });
});
route('POST', /^\/api\/v1\/applier\/installs\/(\d+)\/result$/, async (req, res, m) => {
  const body = checkBody('applier_install_result', await readBody(req, 64 * 1024));
  let r = tools.getInstall(Number(m[1]));
  if (!r) throw new HttpError(404, 'no such request');
  const error = body.ok ? null : String(body.error || `the installer exited with code ${body.exit_code ?? '?'}`).slice(0, 1000);
  installRuns.set(r.id, { at: Date.now(), state: 'exited', ...(error ? { error } : {}) });
  // The installer reports done or failed itself; this covers a run that ended before it could (Docker, the image).
  if (!body.ok && ['approved', 'installing'].includes(r.state)) {
    r = tools.report(r.id, { state: 'failed', error });
    events.publish('tool.install.failed', { id: r.id, entry: r.entry_id }, { actor: { kind: 'applier', id: 'service' } });
    if (r.thread_id && db.getThreadRow(r.thread_id)) progressMessage(r.thread_id, `install-${r.id}`, `Installing \`${r.entry_id}\` failed: ${error}`, 'failed');
  }
  broadcast('tools', { kind: r.state, id: r.id });
  await json(req, res, 200, { install: installCard(r) });
});

// An undo the admin asked for in the app that the applier could not do (no journal on this host, say).
route('POST', /^\/api\/v1\/applier\/plans\/(p[0-9a-f]{6}(?:[0-9a-f]{6})?)\/undo-failed$/, async (req, res, m) => {
  const body = checkBody('applier_undo_failed', await readBody(req, 64 * 1024));
  const row = db.getPlan(m[1]);
  if (!row) throw new HttpError(404, `plan ${m[1]} not found`);
  db.delMeta(`undo:${row.id}`);
  const error = String(body.error || 'the applier could not undo it').slice(0, 600);
  if (row.thread_id && db.getThreadRow(row.thread_id))
    progressMessage(row.thread_id, applierKey(row), `Could not undo plan \`${row.id}\`: ${error}. Nothing was moved back. On the host: \`afs-apply undo ${row.id}\`.`, 'failed',
      { type: 'plan_status', plan: row.id });
  broadcast('plans', { id: row.id, state: row.state, thread_id: row.thread_id ?? null, undo_failed: error });
  for (const o of orgs.findByPlan(row.id)) if (o.state === 'undoing') orgs.apply(o.id, 'undo_failed', { error }, 'system');
  events.publish('plan.undo_failed', { id: row.id, error }, { subject: { kind: 'plan', id: row.id }, actor: { kind: 'applier', id: 'service' } });
  await json(req, res, 200, { id: row.id, state: row.state });
});

// The app (signed in): a plan's summary, and approving one that someone proposed.
route('GET', /^\/api\/v1\/plans\/(p[0-9a-f]{6}(?:[0-9a-f]{6})?)$/, async (req, res, m) => {
  const row = db.getPlan(m[1]);
  const s = plans.summary(row, true);
  if (!s) throw new HttpError(404, `plan ${m[1]} not found`);
  // Undo in the app: an applied plan the applier service can put back from its journal.
  const undoable = ['applied', 'partial', 'stopped'].includes(row.state) && (row.route === 'applier' || row.result?.via === 'service');
  await json(req, res, 200, { plan: { ...s, route: row.route ?? null, undoable, undo_requested: !!undoRequest(row.id), undo_online: [...appliers].some((r) => r.caps?.has('undo')) } });
});
route('POST', /^\/api\/v1\/plans\/(p[0-9a-f]{6}(?:[0-9a-f]{6})?)\/approve$/, async (req, res, m) => {
  mustApprove(req);
  const body = checkBody('approve', await readBody(req));
  if (db.getPlan(m[1])) await syncedGate(plans.readPlanFile(m[1]).ops, [...ackList(body), ...integrations.acks(m[1])]);
  let row;
  try {
    row = plans.approve(m[1], { sha256: typeof body.sha256 === 'string' ? body.sha256 : null, via: 'ui' });
  } catch (e) {
    if (e instanceof PlanError) throw new HttpError(e.status, e.message);
    throw e;
  }
  const target = row.thread_id && db.getThreadRow(row.thread_id) ? row.thread_id : null;
  const { thread } = postPlanMessage(row, { note: typeof body.note === 'string' ? body.note.slice(0, 20_000) : '', target });
  await json(req, res, 200, { plan: plans.summary(db.getPlan(row.id)), thread });
});
// Undo in the app (the toast's Undo, the conversation's Undo): the admin's click is the approval; the applier
// service puts everything back from the plan's journal (afs-apply undo) and reports it like any result.
const UNDO_TTL_MS = 3600_000;
const undoRequest = (id) => {
  try {
    const u = JSON.parse(db.getMeta(`undo:${id}`) || 'null');
    return u && Date.now() - u.at < UNDO_TTL_MS ? u : null;
  } catch {
    return null;
  }
};
const undoRequests = () => db.metaWithPrefix('undo:').map((r) => ({ id: r.key.slice(5), ...JSON.parse(r.value) }))
  .filter((u) => Date.now() - u.at < UNDO_TTL_MS && ['applied', 'partial', 'stopped'].includes(db.getPlan(u.id)?.state));
/** Ask the applier service to undo an applied plan (the caller checked the admin's click). Throws when it can't. */
function requestUndo(id) {
  const row = db.getPlan(id);
  if (!row) throw new HttpError(404, `plan ${id} not found`);
  if (!['applied', 'partial', 'stopped'].includes(row.state)) throw new ApiError(409, `plan ${row.id} is ${row.state}; only an applied plan can be undone`, { code: 'not_applied' });
  if (row.result?.via === 'cli' && row.route !== 'applier')
    throw new ApiError(409, `plan ${row.id} was applied outside the applier service; undo it on the host: afs-apply undo ${row.id}`, { code: 'host_only', command: `afs-apply undo ${row.id}` });
  const runner = [...appliers].find((r) => r.caps?.has('undo') && !r.destroyed && !r.writableEnded);
  if (!runner) throw new ApiError(409, `the applier service is not running; undo it on the host: afs-apply undo ${row.id}`, { code: 'no_applier', command: `afs-apply undo ${row.id}` });
  if (undoRequest(row.id)) return { id: row.id, state: row.state, undo: 'requested' };
  db.setMeta(`undo:${row.id}`, JSON.stringify({ at: Date.now(), user_id: 'admin' }));
  events.publish('plan.undo_requested', { id: row.id }, { subject: { kind: 'plan', id: row.id }, actor: { kind: 'user', id: 'admin' } });
  if (row.thread_id && db.getThreadRow(row.thread_id))
    progressMessage(row.thread_id, applierKey(row), `Undoing plan \`${row.id}\`…`, 'working', { type: 'plan_status', plan: row.id });
  broadcast('plans', { id: row.id, state: row.state, thread_id: row.thread_id ?? null, undo: 'requested' });
  notifyAppliers(row.id, 'plan.undo');
  for (const o of orgs.findByPlan(row.id)) if (o.state === 'done' || o.state === 'done_with_skips' || (o.state === 'paused' && o.stage === 'apply')) orgs.apply(o.id, 'undo', {}, 'admin');
  return { id: row.id, state: row.state, undo: 'requested' };
}
route('POST', /^\/api\/v1\/plans\/(p[0-9a-f]{6}(?:[0-9a-f]{6})?)\/undo$/, async (req, res, m) => {
  mustApprove(req);
  await json(req, res, 202, requestUndo(m[1]));
});

route('GET', /^\/api\/agent\/plans\/(p[0-9a-f]{6}(?:[0-9a-f]{6})?)$/, async (req, res, m) => {
  const row = db.getPlan(m[1]);
  if (!row) throw new HttpError(404, `plan ${m[1]} not found`);
  const p = readPlan(m[1]);
  await json(req, res, 200, { plan: { ...plans.summary(row, true), ops_preview: (p.ops || []).slice(0, 400), ops_total: (p.ops || []).length } });
});

// The worker: the places, and the moves of applied plans (so it follows files without re-reading).
route('GET', /^\/api\/internal\/volumes$/, async (req, res) =>
  json(req, res, 200, { roots: ROOTS, writable: volumes.writeRoots(), recycle: settings.get('volumes.recycle'), mode: volumes.readSettings().mode }),
);
route('GET', /^\/api\/internal\/plans\/(p[0-9a-f]{6}(?:[0-9a-f]{6})?)\/moves$/, async (req, res, m) => {
  const row = db.getPlan(m[1]);
  if (!row) throw new HttpError(404, `plan ${m[1]} not found`);
  await json(req, res, 200, { id: row.id, state: row.state, thread_id: row.thread_id ?? null, moves: row.result?.moves ?? [] });
});

// --- Photos (proxied to the photo worker, plus the hand-off to Claude)

async function photos(method, sub, body, timeoutMs = 300_000) {
  let r;
  try {
    r = await fetch(workerUrl() + sub, {
      method,
      headers: { 'x-afs-token': getWorkerToken(), ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    throw new HttpError(502, `photo worker unreachable (${e.cause?.code || e.name})`);
  }
  const data = await r.json().catch(() => null);
  if (!r.ok) throw new HttpError(r.status, data?.error || `photo worker: HTTP ${r.status}`);
  return data;
}

const suggestFilter = (p) => {
  const warn = warnPrefixes();
  if (warn.some((w) => p === w || p.startsWith(w + '/'))) return false;
  if (isRoot(p)) return false;
  return !p.split('/').some((seg) => seg.startsWith('.') || seg.startsWith('@') || seg.startsWith('#') || /\.(photoslibrary|aplibrary|lrdata|app)$/i.test(seg) || seg === 'node_modules');
};

route('GET', /^\/api\/photos\/suggest$/, async (req, res) => {
  const rows = photoFolderCounts().filter((r) => suggestFilter(r.path) && r.photos >= 40);
  const byPath = new Map(rows.map((r) => [r.path, r]));
  // Prefer the specific folder when one child holds nearly all of its parent's photos.
  const out = rows.filter((r) => {
    const kids = rows.filter((c) => dirname(c.path) === r.path);
    return !kids.some((c) => c.photos >= r.photos * 0.9);
  });
  out.sort((a, b) => b.photos - a.photos);
  await json(req, res, 200, {
    folders: out.slice(0, 12).map((r) => ({ path: r.path, photos: r.photos, bytes: r.bytes, parentPhotos: byPath.get(dirname(r.path))?.photos ?? null })),
    indexed: indexStatus().lastFullAt,
  });
});

// The sidebar's Organizers list (organizers.js): the worker's runs and jobs, with their latest plan's state from here.
route('GET', /^\/api\/v1\/organizers$/, async (req, res) => {
  const r = await photos('GET', '/organizers');
  const out = (r.organizers || []).map((o) => {
    const row = o.plan?.id ? db.getPlan(o.plan.id) : null;
    const plan = row ? { id: row.id, state: row.state, created_at: o.plan.created_at, thread_id: row.thread_id ?? null } : null;
    return { kind: o.kind, id: o.id, folder: o.folder, updated_at: o.updated_at, plan, ...organizerStatus(o, plan) };
  });
  await json(req, res, 200, { organizers: out });
});

/**
 * Compile a worker run's plan, store it, approve it and hand it to the applier (auto mode) or to Claude (agent
 * mode). The caller checked that the click is the admin's (mustApprove). Returns the plan row and its thread.
 */
async function approveWorkerDraft({ draftPath, draftBody, organizer, origin, body, threadId = null }) {
  const note = typeof body.note === 'string' ? body.note.trim().slice(0, 20_000) : '';
  const r = await photos('POST', draftPath, draftBody);
  if (!r.draft) throw new HttpError(502, 'the worker returned no plan draft (is it up to date?)');
  await syncedGate(r.draft.ops, ackList(body));
  let row;
  try {
    row = plans.storeDraft(r.draft, { created_by: { kind: 'worker', id: organizer }, origin });
    if (ackList(body).includes('synced')) integrations.ack(row.id, 'synced');
    row = plans.approve(row.id, { via: 'ui' });
  } catch (e) {
    if (e instanceof PlanError) throw new HttpError(e.status, e.message);
    throw e;
  }
  const target = threadId && db.getThreadRow(threadId) ? threadId : null;
  const { thread, message } = postPlanMessage(row, { note, target });
  await photos('POST', `/plans/${row.id}/thread`, { thread_id: thread.id }).catch(() => {});
  return { row, thread, message, r };
}

// Hand a plan to the applier (auto mode) or to Claude (agent mode). The user's click is the approval.
async function sendPlan(req, res, { draftPath, draftBody, organizer, origin, body, source }) {
  mustApprove(req);
  const threadId = Number.isInteger(body.threadId) ? body.threadId : null;
  const { row, thread, message, r } = await approveWorkerDraft({ draftPath, draftBody, organizer, origin, body, threadId });
  // The old design's Sort and Apply approve a plan for a run an organization wraps: it follows it.
  if (source) {
    try {
      orgs.adoptPlanFor(source.kind, source.id, row.id, { state: 'approved', created_at: row.created_at });
    } catch (e) {
      console.error('organizations: could not follow plan', row.id, e.message);
    }
  }
  await json(req, res, 201, { thread: db.getSummary(thread.id), message, plan: { ...r.plan, id: row.id, saved: true }, mode: settings.get('applier.mode') });
}

route('POST', /^\/api\/photos\/jobs\/(\d+)\/send$/, async (req, res, m) => {
  const body = await readBody(req);
  await sendPlan(req, res, { draftPath: `/jobs/${m[1]}/plan`, draftBody: { options: body.options ?? {}, commit: true }, organizer: 'photos', origin: 'photos-send', body, source: { kind: 'photos_job', id: Number(m[1]) } });
});

route('GET', /^\/api\/photos\/plans\/(p[0-9a-f]{6}(?:[0-9a-f]{6})?)$/, async (req, res, m) => {
  const p = readPlan(m[1]);
  const row = db.getPlan(m[1]);
  await json(req, res, 200, {
    plan: { id: p.id, organizer: p.organizer, title: p.title, folder: p.folder, base: p.base, options: p.options, summary: p.summary, counts: p.counts, text: p.text, job_id: p.job_id, state: row?.state ?? null },
  });
});

route('POST', /^\/api\/organize\/runs\/(\d+)\/send$/, async (req, res, m) => {
  const body = await readBody(req);
  await sendPlan(req, res, { draftPath: `/organize/runs/${m[1]}/plan`, draftBody: { commit: true }, organizer: 'files', origin: 'files-send', body, source: { kind: 'files_run', id: Number(m[1]) } });
});

// --- Questions: the stack lives in the worker; answers to Claude come back here as messages.

const WORKER_PREFIXES = ['/api/organize/', '/api/questions', '/api/rules'];

route('POST', /^\/api\/agent\/questions$/, async (req, res) => {
  const body = checkBody('agent_question', await readBody(req));
  const target = body.org ? (body.target ?? 'files') : body.target ?? body.organizer ?? body.thread_id;
  if (/^\d+$/.test(String(target)) && db.getThreadRow(Number(target))) leaseCheck(req, Number(target));
  const out = { type: body.type, prompt: body.prompt, why: body.why, options: body.options, apply_to_similar: body.apply_to_similar === true };
  if (/^\d+$/.test(String(target))) {
    const id = Number(target);
    if (!db.getThreadRow(id)) throw new HttpError(404, `thread ${id} not found`);
    out.thread_id = id;
    out.organizer = 'claude';
  } else if (['files', 'photos'].includes(target)) out.organizer = target;
  else throw new HttpError(400, 'give an organizer (files or photos) or a thread id');
  out.about = Array.isArray(body.about) ? [...new Set(body.about.slice(0, 24).map((p) => normalizeNasPath(p)))] : [];
  // Evidence (wave 4, WP-C10): the tiles and items the question is about, by reference (b…#n, #id, a SHA-1 or a path);
  // the card shows images as thumbnails and documents as redacted snippets. With an organization (--org) the question
  // goes to its Clarify: the photos part for images, the files part for the rest.
  if (Array.isArray(body.evidence) && body.evidence.length) {
    const d = await photos('POST', '/agent/items/describe', { refs: body.evidence.slice(0, 12), local_only: content.places().filter((x) => x.level === 'local_only').map((x) => x.scope.id) }, 60_000);
    if (d.unknown?.length) throw new ApiError(400, `evidence not found: ${d.unknown.slice(0, 5).join(', ')}`, { code: 'unknown_items' });
    out.evidence = d.items.filter((x) => x.tier !== 'protected' && x.tier !== 'local_only').map((x) => ({ ref: x.ref, id: x.id, sha1: x.sha1, path: x.path, family: x.family, name: x.name }));
  }
  if (body.org) {
    const o = orgs.get(String(body.org));
    if (!o) throw new HttpError(404, `organization ${body.org} not found`);
    const imgs = (out.evidence ?? []).filter((x) => x.family === 'image').length;
    const ph = o.sections.find((s) => s.source?.kind === 'photos_job');
    const fl = o.sections.find((s) => s.source?.kind === 'files_run');
    const sec = (imgs * 2 >= (out.evidence ?? []).length && ph) || fl || ph;
    if (!sec) throw new HttpError(409, 'this organization has no part to ask in yet');
    out.organizer = sec.lens === 'photos' ? 'photos' : 'files';
    out.org = o.id;
    if (sec.source.kind === 'photos_job') out.job_id = sec.source.id;
    else (out.run_id = sec.source.id), (out.folder = sec.folder);
    if (out.thread_id == null && o.thread_id) out.thread_id = o.thread_id;
  }
  if (Number.isInteger(body.n) && body.n > 0) out.n = Math.min(1_000_000, body.n);
  const r = await photos('POST', '/questions/ask', out);
  broadcast('questions', { kind: 'asked', id: r.question.id });
  await json(req, res, 201, r);
});

route('GET', /^\/api\/agent\/questions\/(\d+)$/, async (req, res, m) => json(req, res, 200, await photos('GET', `/questions/${m[1]}`)));

route('POST', /^\/api\/internal\/answers$/, async (req, res) => {
  const b = await readBody(req);
  const prompt = String(b.prompt || '').slice(0, 600);
  const answer = String(b.answer ?? '').slice(0, 4000);
  const about = Array.isArray(b.about) ? b.about.slice(0, 24).map(String) : [];
  const action = { type: 'answer', question: Number(b.question), value: b.value ?? null, state: b.state || 'answered', similar: b.similar === true, about };
  const text = `Answer to “${prompt}”: ${answer}${b.similar ? ' (apply to similar)' : ''}`;
  const msg = { role: 'user', text, selection: about, action };
  let thread;
  let message;
  const target = Number.isInteger(b.thread_id) && db.getThreadRow(b.thread_id) ? b.thread_id : null;
  if (target) {
    message = db.addMessage(target, msg);
    db.setStatus(target, 'queued');
    thread = db.getSummary(target);
  } else ({ thread, message } = db.createThread({ ...msg, title: titleFrom(`Answer: ${prompt}`) }));
  pushThread(thread.id);
  broadcast('message', { thread_id: thread.id, message });
  pushPending();
  deliverToAgents([message]);
  await json(req, res, 200, { thread_id: thread.id, message_id: message.id });
});

// Everything else under /api/photos/, /api/organize/, /api/questions and /api/rules goes to the worker as is.
async function proxyPhotos(req, res, url) {
  const sub = WORKER_PREFIXES.some((p) => url.pathname.startsWith(p)) ? url.pathname.slice('/api'.length) + url.search : url.pathname.slice('/api/photos'.length) + url.search;
  let body;
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    const chunks = [];
    let size = 0;
    for await (const c of req) {
      size += c.length;
      if (size > 4 * 1024 * 1024) throw new HttpError(413, 'body too large');
      chunks.push(c);
    }
    body = Buffer.concat(chunks);
  }
  let r;
  try {
    r = await fetch(workerUrl() + sub, {
      method: req.method,
      headers: { 'x-afs-token': getWorkerToken(), 'content-type': 'application/json' },
      body: body?.length ? body : undefined,
      signal: AbortSignal.timeout(300_000),
    });
  } catch (e) {
    throw new HttpError(502, `photo worker unreachable (${e.cause?.code || e.name})`);
  }
  const buf = Buffer.from(await r.arrayBuffer());
  const ctype = r.headers.get('content-type') || 'application/octet-stream';
  if (ctype.startsWith('application/json')) {
    // Folder edits and retraining change classifications: let every open board refresh.
    if (r.ok && req.method !== 'GET' && /^\/(categories|head\/train|jobs\/\d+\/(assign|accept|duplicates\/keep|set-aside|events|dupes|structure|assume|photos\/move|offers)|questions\/\d+\/(answer|undo)|rules)/.test(sub))
      broadcast('photos', { kind: 'changed', path: sub.split('?')[0] });
    if (r.ok && req.method !== 'GET' && /^\/(questions|rules|organize\/runs\/\d+\/cards)/.test(sub)) broadcast('questions', { kind: 'changed' });
    return json(req, res, r.status, JSON.parse(buf.toString('utf8') || 'null'));
  }
  res.writeHead(r.status, {
    'content-type': ctype,
    'content-length': buf.length,
    'cache-control': r.headers.get('cache-control') || 'no-store',
    'x-content-type-options': 'nosniff',
  });
  res.end(buf);
}

// --- Tools, models and capabilities (TOOLS.md): the worker scans; consents are UI-only.

const toolErr = (e) => (e instanceof ToolError ? new ApiError(e.status, e.message, e.code ? { code: e.code } : {}) : e);
// Installs from the app: the admin's yes (a consent row from this session) is what starts one. The server hands
// the approved request to the host applier service (caps=installs), which runs the installer container
// (`docker compose run --rm installer run <entry>`); the installer checks the consent again and reports its
// progress and result here. Without that service, the card shows the commands to run on the host.
const installRuns = new Map(); // install id -> {at, state: 'starting' | 'running' | 'exited', error?}
const HOST_COMMAND = (entry) => `afs tools install ${entry}`;
// The always-on installer service (decision 6, `installer serve`): alive while it reports every few seconds. It
// picks approved installs up by itself; the host applier's runner is the alternative when it is not running.
let installerSeen = 0;
const installerOnline = () => Date.now() - installerSeen < 20_000;
function installCard(r) {
  const f = tools.find(r.entry_id);
  const run = installRuns.get(r.id) ?? null;
  return { ...r, entry: f ? tools.describe(f.kind, f.entry) : null, run, host_command: HOST_COMMAND(r.entry_id), runner_online: !!installRunner() || installerOnline(), installer_online: installerOnline() };
}
/** Start an approved install: the installer service takes it within seconds, else the host applier service runs the
 * installer container. Returns true when one of them will. */
function startInstall(r) {
  if (!r || r.state !== 'approved' || !r.consent_id) return false;
  if (installerOnline()) {
    tools.handOff(r.id, 'service');
    installRuns.set(r.id, { at: Date.now(), state: 'starting', by: 'service' });
    events.publish('tool.install.started', { id: r.id, entry: r.entry_id, by: 'service' }, { subject: { kind: 'install', id: r.id }, actor: { kind: 'user', id: 'admin' } });
    broadcast('tools', { kind: 'starting', id: r.id });
    return true;
  }
  const runner = installRunner();
  if (!runner) return false;
  runner.write(JSON.stringify({ type: 'install.run', id: r.id, entry: r.entry_id, t: Date.now() }) + '\n');
  installRuns.set(r.id, { at: Date.now(), state: 'starting' });
  events.publish('tool.install.started', { id: r.id, entry: r.entry_id }, { subject: { kind: 'install', id: r.id }, actor: { kind: 'user', id: 'admin' } });
  broadcast('tools', { kind: 'starting', id: r.id });
  return true;
}
function installMessage(r, threadId) {
  const d = installCard(r).entry;
  if (!threadId || !db.getThreadRow(threadId) || !d) return;
  const mb = Math.round(d.size / 1e6);
  const text = `Asks to download **${d.title}** (${mb} MB, ${d.licence}) from ${d.source_host}. Unlocks: ${(d.unlocks || []).join(', ')}. ` +
    `Checksum pinned in the repo. Answer in the app (Settings -> Tools), or on this card.`;
  const msg = db.addMessage(threadId, { role: 'system', text, selection: [], action: { type: 'consent_request', install: r.id, entry: r.entry_id } });
  pushThread(threadId);
  broadcast('message', { thread_id: threadId, message: msg });
}
const toolsReport = async () => {
  let worker = null;
  try {
    worker = await photos('GET', '/tools');
  } catch (e) {
    worker = { error: e.message };
  }
  return { worker, catalog: tools.catalog(), installs: tools.recentInstalls(50).map(installCard), installer: { online: installerOnline(), last_seen: installerSeen || null } };
};
route('GET', /^\/api\/v1\/tools$/, async (req, res) => json(req, res, 200, await toolsReport()));
route('GET', /^\/api\/agent\/tools$/, async (req, res) => json(req, res, 200, await toolsReport()));
const rescan = async (req, res) => {
  const r = await photos('POST', '/tools/scan', {});
  broadcast('tools', { kind: 'scanned' });
  await json(req, res, 200, r);
};
route('POST', /^\/api\/v1\/tools\/scan$/, rescan);
route('POST', /^\/api\/agent\/tools\/scan$/, rescan);
const recommend = async (req, res, m, url) => json(req, res, 200, await photos('GET', '/tools/recommend?cap=' + encodeURIComponent(url.searchParams.get('cap') || '')));
route('GET', /^\/api\/v1\/tools\/recommend$/, recommend);
route('GET', /^\/api\/agent\/tools\/recommend$/, recommend);
const caps = async (req, res) => json(req, res, 200, await photos('GET', '/capabilities'));
route('GET', /^\/api\/v1\/capabilities$/, caps);
route('GET', /^\/api\/agent\/capabilities$/, caps);

// An agent asks (a pending card); the admin answers in the app. Agents never answer.
route('POST', /^\/api\/agent\/installs$/, async (req, res) => {
  const body = checkBody('install_request', await readBody(req));
  if (body.decision) throw new HttpError(403, 'only the admin can answer a download question, in the app');
  if (body.thread_id != null && db.getThreadRow(body.thread_id)) leaseCheck(req, body.thread_id);
  try {
    const ctx = agentCtx(req);
    const { install, created } = tools.request(body.entry_id, { by: { kind: 'agent', id: ctx.mode }, thread_id: body.thread_id ?? null, reason: body.reason ?? null, evidence: body.evidence ?? null });
    if (created) {
      events.publish('tool.install.requested', { id: install.id, entry: install.entry_id }, { subject: { kind: 'install', id: install.id }, actor: { kind: 'agent', id: ctx.mode } });
      installMessage(install, body.thread_id);
    }
    broadcast('tools', { kind: 'requested', id: install.id });
    await json(req, res, created ? 201 : 200, { install: installCard(install), created });
  } catch (e) {
    throw toolErr(e);
  }
});
route('GET', /^\/api\/agent\/installs$/, async (req, res, m, url) => {
  const entry = url.searchParams.get('entry');
  if (entry) return json(req, res, 200, { install: tools.lastFor(entry), approved: !!tools.approvedFor(entry) });
  await json(req, res, 200, { installs: tools.recentInstalls(50) });
});
route('GET', /^\/api\/v1\/tools\/installs$/, async (req, res) => json(req, res, 200, { installs: tools.recentInstalls(100).map(installCard) }));
// The admin: ask-and-approve in one step from the Install... sheet, or answer a pending card.
route('POST', /^\/api\/v1\/tools\/installs$/, async (req, res) => {
  mustApprove(req);
  const body = checkBody('install_request', await readBody(req));
  try {
    let { install } = tools.request(body.entry_id, { by: { kind: 'user', id: 'admin' }, reason: body.reason ?? 'asked in Settings -> Tools' });
    let fresh = false;
    if (body.decision === 'approved' && install.state === 'pending') (install = tools.decide(install.id, 'approved', { ip: req.socket.remoteAddress })), (fresh = true);
    events.publish(install.state === 'approved' ? 'tool.install.approved' : 'tool.install.requested', { id: install.id, entry: install.entry_id }, { actor: { kind: 'user', id: 'admin' } });
    const started = fresh && startInstall(install);
    broadcast('tools', { kind: install.state, id: install.id });
    await json(req, res, 201, { install: installCard(install), started, next: install.state === 'approved' && !started ? HOST_COMMAND(install.entry_id) : null });
  } catch (e) {
    throw toolErr(e);
  }
});
route('POST', /^\/api\/v1\/tools\/installs\/(\d+)\/decide$/, async (req, res, m) => {
  mustApprove(req);
  const body = checkBody('install_decide', await readBody(req));
  try {
    const r = tools.decide(Number(m[1]), body.decision, { ip: req.socket.remoteAddress });
    events.publish(`tool.install.${body.decision === 'approved' ? 'approved' : 'declined'}`, { id: r.id, entry: r.entry_id, decision: body.decision }, { actor: { kind: 'user', id: 'admin' } });
    const started = body.decision === 'approved' && startInstall(r);
    if (r.thread_id && db.getThreadRow(r.thread_id)) {
      const text = body.decision === 'approved'
        ? started
          ? `The admin approved downloading \`${r.entry_id}\`. The host applier service is installing it now.`
          : `The admin approved downloading \`${r.entry_id}\`. It installs the next time the installer runs (\`afs tools install ${r.entry_id}\` on the host).`
        : `The admin ${body.decision === 'never' ? 'said never to' : 'declined'} downloading \`${r.entry_id}\`.`;
      const msg = db.addMessage(r.thread_id, { role: 'user', text, selection: [], action: { type: 'answer', question: null, value: body.decision, state: 'answered', about: [] } });
      db.setStatus(r.thread_id, 'queued');
      pushThread(r.thread_id);
      broadcast('message', { thread_id: r.thread_id, message: msg });
      deliverToAgents([msg]);
    }
    broadcast('tools', { kind: r.state, id: r.id });
    await json(req, res, 200, { install: installCard(r), started, next: r.state === 'approved' && !started ? HOST_COMMAND(r.entry_id) : null });
  } catch (e) {
    throw toolErr(e);
  }
});
// "Install now" on an approved request (approved before this existed, or the service was down): the admin's click.
// A republished file (GeoNames) that no longer matches its pin: the admin approves that exact file by its checksum (the
// page shows it with its size and date), or declines. Session + CSRF. Approved: it installs at once (no second consent).
route('POST', /^\/api\/v1\/tools\/installs\/(\d+)\/checksum$/, async (req, res, m) => {
  mustApprove(req);
  const body = checkBody('install_checksum', await readBody(req));
  try {
    const r = tools.acceptChecksum(Number(m[1]), body.decision, body.sha256 ?? null);
    events.publish(`tool.install.checksum_${body.decision === 'approve' ? 'approved' : 'declined'}`, { id: r.id, entry: r.entry_id, sha256: r.accept?.sha256 ?? null },
      { subject: { kind: 'install', id: r.id }, actor: { kind: 'user', id: 'admin' } });
    const started = body.decision === 'approve' && startInstall(r);
    broadcast('tools', { kind: r.state, id: r.id });
    await json(req, res, 200, { install: installCard(tools.getInstall(r.id)), started });
  } catch (e) {
    throw toolErr(e);
  }
});
route('POST', /^\/api\/v1\/tools\/installs\/(\d+)\/run$/, async (req, res, m) => {
  mustApprove(req);
  const r = tools.getInstall(Number(m[1]));
  if (!r) throw new HttpError(404, 'no such request');
  if (r.state !== 'approved' || !r.consent_id) throw new ApiError(409, `the request is ${r.state}; only an approved download can be installed`, { code: 'not_approved' });
  const run = installRuns.get(r.id);
  if (run && run.state !== 'exited' && Date.now() - run.at < 3 * 3600_000) return json(req, res, 202, { install: installCard(r), started: true });
  if (!startInstall(r))
    throw new ApiError(409, 'the host applier service is not running (or has no Docker access); run the installer on the host', { code: 'no_runner', command: HOST_COMMAND(r.entry_id) });
  await json(req, res, 202, { install: installCard(tools.getInstall(r.id)), started: true });
});
route('POST', /^\/api\/v1\/tools\/installed\/([a-z0-9][a-z0-9._-]{0,80})\/remove$/, async (req, res, m) => {
  mustApprove(req);
  try {
    const r = tools.requestRemoval(m[1]);
    // The host applier service runs the installer's remove-pending now (the admin's click); else the command.
    const runner = installRunner();
    if (runner) {
      runner.write(JSON.stringify({ type: 'install.remove', id: r.id, entry: r.entry_id, t: Date.now() }) + '\n');
      installRuns.set(r.id, { at: Date.now(), state: 'starting' });
    }
    broadcast('tools', { kind: 'remove', id: r.id });
    await json(req, res, 201, { install: installCard(r), started: !!runner, next: runner ? null : 'docker compose run --rm installer remove-pending' });
  } catch (e) {
    throw toolErr(e);
  }
});
// The installer (worker token): it is alive (the service), what it may install, a claim, and its reports.
route('POST', /^\/api\/internal\/installer\/heartbeat$/, async (req, res) => {
  checkBody('installer_heartbeat', await readBody(req, 4096));
  if (!installerOnline()) console.log('installer: the installer service is running');
  installerSeen = Date.now();
  await json(req, res, 200, { ok: true });
});
route('POST', /^\/api\/internal\/installs\/(\d+)\/claim$/, async (req, res, m) => {
  const body = checkBody('install_claim', await readBody(req, 4096));
  try {
    const r = tools.claim(Number(m[1]), body.runner);
    installRuns.set(r.id, { at: Date.now(), state: 'running', by: body.runner });
    broadcast('tools', { kind: 'installing', id: r.id, progress: 0 });
    await json(req, res, 200, { install: r });
  } catch (e) {
    throw toolErr(e);
  }
});
route('GET', /^\/api\/internal\/installs$/, async (req, res, m, url) => {
  const state = url.searchParams.get('state') || 'approved';
  if (!['approved', 'remove'].includes(state)) throw new HttpError(400, 'state must be approved or remove');
  // ?handoff=1 (the installer service): only what an admin's click handed to it, never an older approval.
  const handed = url.searchParams.get('handoff') === '1';
  const list = tools.installsIn(state).filter((r) => !handed || state === 'remove' || r.result?.handoff);
  await json(req, res, 200, { installs: list.map((r) => ({ id: r.id, kind: r.kind, entry_id: r.entry_id, entry_sha256: r.entry_sha256, consent_id: r.consent_id, ...(r.accept ? { accept: r.accept } : {}) })) });
});
route('POST', /^\/api\/internal\/installs\/(\d+)\/state$/, async (req, res, m) => {
  const body = checkBody('install_state', await readBody(req, 1024 * 1024));
  try {
    const r = tools.report(Number(m[1]), body);
    if (installRuns.has(r.id) && body.state === 'installing') installRuns.set(r.id, { ...installRuns.get(r.id), state: 'running' });
    if (body.state !== 'installing' || body.progress == null || body.progress % 20 === 0)
      events.publish(`tool.install.${body.state === 'installing' ? 'progress' : body.state}`, { id: r.id, entry: r.entry_id, progress: r.progress }, { actor: { kind: 'worker', id: 'installer' } });
    broadcast('tools', { kind: r.state, id: r.id, progress: r.progress });
    if (body.state === 'done' || body.state === 'removed') photos('POST', '/tools/installed', {}).catch(() => {});
    if ((body.state === 'done' || body.state === 'failed') && r.thread_id && db.getThreadRow(r.thread_id)) {
      const rec = r.result?.receipt;
      const text = body.state === 'done' ? `Installed \`${r.entry_id}\` (${rec?.version ?? ''}, from ${rec?.source ?? '?'}; sha256 verified).` : `Installing \`${r.entry_id}\` failed: ${r.result?.error}`;
      progressMessage(r.thread_id, `install-${r.id}`, text, body.state === 'done' ? 'done' : 'failed');
    }
    await json(req, res, 200, { install: r });
  } catch (e) {
    throw toolErr(e);
  }
});

// Organizations (WP-O1): the routes, and the loop that follows the worker's runs (started after listen).
/**
 * Revise (WP-R1): the notes for Claude become one user message in the organization's thread (made if it has none),
 * with action {type: revise, organization, revision, notes}. It is offered like any message: the thread's lease holder,
 * an interactive session first, the background agent after the grace period. The listener prints kind=revise org=<id>.
 */
function requestRevision(o, notes) {
  const next = (o.revisions.at(-1)?.n ?? 0) + 1;
  const where = notes.map((c) => (c.label || c.node ? `on ${c.label || c.node}` : 'on the whole proposal')).slice(0, 3).join(', ');
  const text = `Revise “${o.title}”: ${notes.length} note${notes.length === 1 ? '' : 's'} for Claude (${where}${notes.length > 3 ? ', …' : ''}). Write revision ${next}: afs org show ${o.id}`;
  const msg = { role: 'user', text, selection: [...o.scope.folders], action: { type: 'revise', organization: o.id, revision: next, notes: notes.length } };
  let thread;
  let message;
  if (o.thread_id && db.getThreadRow(o.thread_id)) {
    message = db.addMessage(o.thread_id, msg);
    db.setStatus(o.thread_id, 'queued');
    thread = db.getSummary(o.thread_id);
  } else ({ thread, message } = db.createThread({ ...msg, title: titleFrom(`Organize ${o.title}`) }));
  pushThread(thread.id);
  broadcast('message', { thread_id: thread.id, message });
  deliverToAgents([message]);
  pushPending();
  return { thread, message };
}

const orgSync = registerOrganizationRoutes({
  route, json, readBody, checkBody, mustApprove, photos, HttpError, ApiError, orgs, db, plans, PlanError, postPlanMessage, approveWorkerDraft,
  requestUndo, proposeDraft, normalizeNasPath, roleOf: (req) => tokens.roleOf(req), changedSince, events, requestRevision, readPlan, notifyAppliers,
  applierOnline, content,
  agentOnline: () => {
    const p = hub.presence?.() ?? null;
    return p ? p.interactive + p.runner > 0 : null;
  },
  isDir: async (p) => {
    try {
      return (await fsp.stat(toFs(p))).isDirectory();
    } catch {
      return false;
    }
  },
  // The share of photo-sized images among the files below the folders (from the index): the lens Organize… picks.
  photoShare: (folders) => {
    const rows = photoFolderCounts();
    let photosN = 0;
    let files = 0;
    for (const f of folders) {
      photosN += rows.find((r) => r.path === f)?.photos ?? 0;
      files += indexEntry(f)?.file_count ?? 0;
    }
    return files ? photosN / files : 0;
  },
});

// Claude-first wave 1: consent per place and organization, the ledger, the agent work queue (wave 2), attributes, a
// folder's breakdown by kind, and your own notes.
registerContentRoutes({
  route, json, readBody, checkBody, mustApprove, photos, HttpError, ApiError, orgs, content, normalizeNasPath, breakdown, db, annotationsChanged, isSensitivePath,
  statPath: async (p) => {
    try {
      const st = await fsp.lstat(toFs(p));
      return { size: st.isDirectory() ? indexEntry(p)?.total_size ?? null : st.size, mtime: Math.round(st.mtimeMs) };
    } catch {
      return null;
    }
  },
});

// Activity (WP-S2): now, needs you, history; one server-side source for every status the UI shows.
route('GET', /^\/api\/v1\/activity$/, async (req, res, m, url) => {
  let workerJobs = [];
  try {
    workerJobs = (await photos('GET', '/unified-jobs?limit=60', undefined, 3000)).jobs ?? [];
  } catch {
    /* the worker is down: its jobs are not listed (organizations say Not responding) */
  }
  const before = Number(url.searchParams.get('before')) || null;
  const limit = Math.max(1, Math.min(200, Number(url.searchParams.get('limit')) || 50));
  await json(req, res, 200, buildActivity({
    orgs, db, installs: tools.recentInstalls(100).map(installCard), integrations: integrations.list().integrations, workerJobs,
    catalog: (r) => {
      const f = tools.find(r.entry_id);
      return f ? tools.describe(f.kind, f.entry) : null;
    },
    undoOnline: [...appliers].some((r) => r.caps?.has('undo') && !r.destroyed && !r.writableEnded), before, limit, metricsLine: (id) => workRoutes.metricsLine?.(id) ?? null,
  }));
});

// Home and first run (WP-H1): the checklist, "Where should we start?" from a quick scan of the index (in a worker
// thread; the first answer may come before it is ready: stats_ready false), Worth a look, places and protections.
route('GET', /^\/api\/v1\/home$/, async (req, res, m, url) => {
  const favs = url.searchParams.getAll('fav').slice(0, 20).map((p) => {
    try {
      return normalizeNasPath(p);
    } catch {
      return null;
    }
  }).filter(Boolean);
  const stats = await homeStats(favs, { wait: Number(url.searchParams.get('wait')) || 0 });
  const integ = integrations.list();
  const rs = await roots();
  // Space by kind per place: the full recursive breakdown when it is ready (index-breakdown.js), else the quick scan's.
  const full = Object.fromEntries(rs.map((r) => [r.path, breakdownIfReady(r.path)?.kinds ?? null]).filter(([, k]) => k));
  const stats2 = stats ? { ...stats, places: { ...(stats.places ?? {}), ...full } } : stats;
  await json(req, res, 200, buildHome({
    stats: stats2, roots: rs, writable: (p) => volumes.isWritable(p), orgs, plans: db.recentPlans(50), integrations: integ.integrations, protections: integ.protections,
    installs: tools.recentInstalls(50), catalog: tools.catalog(), welcomed: !!db.getMeta('home:welcomed'), sweepNotes: db.annotationsOfKind('suggestion', 10), favorites: favs,
  }));
});
// "Just look around": the first-run page has been seen (Home shows the usual page from now on).
route('POST', /^\/api\/v1\/welcome$/, async (req, res) => {
  db.setMeta('home:welcomed', String(Date.now()));
  await json(req, res, 200, { ok: true });
});

// The worker publishes its own events (jobs, organizers, tools): never plan, approval or lease ones.
registerIntegrationRoutes({
  route, json, readBody, mustApprove, photos, broadcast, HttpError, ApiError, pushThread, deliverToAgents, settings, SettingError,
  volumeRoots: () => volumes.volumeTable(ROOTS).map((v) => v.host_path),
});
// The worker keeps every Local only place away from cloud services (providers/gate.py).
integrations.setLocalOnly(() => content.places().filter((r) => r.level === 'local_only').map((r) => r.scope.id));
// Claude-first wave 2: the agent work queue (tasks offered in the organization's conversation), routing by difficulty,
// spend, the library profile, the sampling frame and the read-only agent tools (agent-work.js, profiles.js).
const ORG_COUNT_BANDS = { image: 'images', pdf: 'documents', doc: 'documents', sheet: 'documents' };
const work = createAgentWork(db.conn, {
  orgs, content, settings, db, leases, backends: agentBackends, events, broadcast, deliverToAgents, pushThread, pushPending, titleFrom, worker: (...a) => photos(...a),
  // Items under an organization's folders by family, from the index (the estimate's counts).
  counts: async (o) => {
    const out = { images: 0, documents: 0, other: 0 };
    for (const f of o.scope.folders) {
      const b = await breakdown(f);
      for (const [band, v] of Object.entries(b?.bands ?? {})) out[ORG_COUNT_BANDS[band] ?? 'other'] += v.files ?? 0;
    }
    return out;
  },
});
const profiles = createProfiles(db.conn);
setClaudeSummary((id) => work.summary(id));
const workRoutes = {
  route, json, readBody, checkBody, mustApprove, photos, HttpError, ApiError, orgs, content, work, profiles, roleOf: (req) => tokens.roleOf(req), agentCtx, leaseErr,
  normalizeNasPath, events, broadcast, chat, db,
};
registerAgentWorkRoutes(workRoutes);
// Chat follows the consent levels (wave 4, DECISIONS 9): consent cards in a conversation, the owner's answers, and the
// content an agent may be given in it (snippets, contact sheets) only where a grant or the place allows it.
registerChatConsentRoutes({
  route, json, readBody, checkBody, mustApprove, photos, HttpError, ApiError, chat, content, db, leaseCheck, leases, roleOf: (req) => tokens.roleOf(req), agentCtx,
  deliverToAgents, pushThread, pushPending, broadcast, events, work, normalizeNasPath,
});
// The background agent's tools (docs/agent.md): detection, the choice, keys, the runner's report and its steps (one
// agent.step event for a thread's run, an agent task's run and an interactive session's afs calls).
registerAgentBackendRoutes({
  route, json, readBody, checkBody, mustApprove, broadcast, HttpError, ApiError, roleOf: (req) => tokens.roleOf(req), leaseHolder: (t) => leases.holder(t), events,
  stepTarget: (b) => {
    if (b.thread_id) {
      const t = b.task ? work.getTask(b.task) : null;
      return { thread: b.thread_id, task: t && t.thread === b.thread_id ? t.id : null, org: t?.org ?? null };
    }
    if (b.task) {
      const t = work.getTask(b.task);
      return t?.thread ? { thread: t.thread, task: t.id, org: t.org } : null;
    }
    const o = b.org ? orgs.get(b.org) : null;
    return o?.thread_id && db.getThreadRow(o.thread_id) ? { thread: o.thread_id, task: null, org: o.id } : null;
  },
  onSteps: (tgt, out) => {
    if (tgt.task) work.stepped(tgt.task, out.length);
  },
});

// The primary worker's address (see workerUrl): a container hostname or IP on the app's network, port only.
route('POST', /^\/api\/internal\/worker\/announce$/, async (req, res) => {
  const body = await readBody(req, 4096);
  let u;
  try {
    u = new URL(String(body.url || ''));
  } catch {
    throw new HttpError(400, 'url required');
  }
  if (u.protocol !== 'http:' || u.pathname !== '/' || u.search || !/^[a-z0-9][a-z0-9._-]{0,62}$/i.test(u.hostname)) throw new HttpError(400, 'a plain http://<host>:<port> address');
  if (primaryWorker.owner !== body.owner) console.log(`worker: primary is ${String(body.owner || '?').slice(0, 64)} at ${u.origin}`);
  primaryWorker = { url: u.origin, at: Date.now(), owner: String(body.owner || '').slice(0, 64) };
  await json(req, res, 200, { ok: true });
});

route('POST', /^\/api\/internal\/events$/, async (req, res) => {
  const body = checkBody('internal_event', await readBody(req, 256 * 1024));
  const ev = events.publish(body.type, body.data ?? null, { subject: body.subject ?? null, actor: { kind: 'worker', id: 'worker' } });
  await json(req, res, 201, { id: ev.id });
});

// --- Plans proposed by an agent (afs propose): validated, stored as proposed, shown with Approve in the thread.

async function proposeDraft(req, draft, threadId, origin) {
  const ctx = agentCtx(req);
  const plan = { version: 3, id: plans.newPlanId(), organizer: 'claude', stamp: localStamp(), ...draft };
  delete plan.thread_id;
  if (!plan.folder) plan.folder = dirname(plan.ops[0].src ?? plan.ops[0].path);
  plan.counts = plan.counts ?? plan.ops.reduce((a, o) => ((a[o.op] = (a[o.op] ?? 0) + 1), a), {});
  for (const p of plan.ops.flatMap((o) => [o.src, o.dst, o.path].filter(Boolean))) normalizeNasPath(p);
  mustWrite(plan.ops.flatMap((o) => [o.src, o.dst, o.path].filter(Boolean)));
  // The shared validator (afs_apply.validate) runs in the worker with its view of the volumes.
  const v = await photos('POST', '/plans/validate', { plan });
  if (v.refusals?.length) throw new ApiError(422, `the plan was refused: ${v.refusals[0].message}`, { code: 'refused', refusals: v.refusals.slice(0, 50) });
  let row;
  try {
    row = plans.storeDraft(plan, { created_by: { kind: 'agent', id: ctx.mode }, origin, thread_id: threadId });
  } catch (e) {
    if (e instanceof PlanError) throw new HttpError(e.status, e.message);
    throw e;
  }
  events.publish('plan.proposed', { id: row.id, ops: row.ops }, { subject: { kind: 'plan', id: row.id }, actor: { kind: 'agent', id: ctx.mode } });
  if (threadId) {
    const n = row.ops;
    const text = `Proposed plan \`${row.id}\`: ${plan.title || `${n} changes`} (${Object.entries(plan.counts).map(([k, c]) => `${c} ${k}`).join(', ')}). Approve it in the app to apply it.`;
    const msg = db.addMessage(threadId, { role: 'claude', text, selection: [plan.folder], action: { type: 'proposal', plan: row.id, sha256: row.sha256, counts: plan.counts, title: plan.title ?? null }, on_behalf_of: db.getThreadRow(threadId).user_id ?? 'admin' });
    db.setStatus(threadId, 'needs_input');
    db.setUnread(threadId, true);
    leases.settle(threadId, 'needs_input');
    pushThread(threadId);
    broadcast('message', { thread_id: threadId, message: msg });
    pushPending();
  }
  broadcast('plans', { id: row.id, state: row.state });
  return row;
}
route('POST', /^\/api\/agent\/plans$/, async (req, res) => {
  const body = checkBody('propose', await readBody(req, 32 * 1024 * 1024));
  const threadIdN = body.thread_id ?? null;
  if (threadIdN != null) {
    if (!db.getThreadRow(threadIdN)) throw new HttpError(404, 'thread not found');
    leaseCheck(req, threadIdN);
  }
  const row = await proposeDraft(req, body, threadIdN, 'agent');
  await json(req, res, 201, { plan: plans.summary(row), approve_in: 'the app (the thread shows an Approve button)' });
});
// A direct action the agent should turn into a plan (agent mode, or a move the server could not compile).
route('POST', /^\/api\/agent\/plans\/from-action$/, async (req, res) => {
  const body = checkBody('propose_from_action', await readBody(req));
  if (!db.getThreadRow(body.thread_id)) throw new HttpError(404, 'thread not found');
  leaseCheck(req, body.thread_id);
  const msgs = db.getMessages(body.thread_id).filter((x) => x.role === 'user' && x.action && DIRECT.has(x.action.type));
  const msg = body.message_id ? msgs.find((x) => x.id === body.message_id) : msgs.at(-1);
  if (!msg) throw new HttpError(404, 'no move, rename, new folder or trash request in this thread');
  const draft = compileAction(validateAction(msg.action));
  if (!draft) throw new HttpError(409, 'this action can not be one plan (a copy, or a move across volumes): propose its ops with afs propose');
  const { id, version, stamp, organizer, ...rest } = draft;
  const row = await proposeDraft(req, { ...rest, title: draft.title }, body.thread_id, `agent:action:${msg.action.type}`);
  await json(req, res, 201, { plan: plans.summary(row) });
});

// --- The background runner's switches (AGENT.md §3.5). Pausing is always allowed; resuming is the admin's, in the app.
route('GET', /^\/api\/agent\/runner$/, async (req, res) =>
  json(req, res, 200, {
    enabled: settings.get('agent.runner.enabled'), paused: settings.get('agent.runner.paused'), paused_reason: db.getMeta('runner:paused_reason'),
    model: settings.get('agent.runner.model'), max_usd_run: settings.get('agent.runner.max_usd_run'), max_usd_day: settings.get('agent.runner.max_usd_day'),
    max_turns: settings.get('agent.runner.max_turns'), timeout_s: settings.get('agent.runner.timeout_s'),
    // Two at a time inside the night window while Deep work waits (WP-C12b); the setting otherwise.
    concurrency: work.concurrency(), night: (({ open, label, next }) => ({ open, label, next: next ?? null }))(work.night()),
    grace_s: settings.get('agent.interactive_grace_s'), presence: hub.presence(),
    // The chosen agent tool and its capability flags (vision, structured output, tiers, cost reporting), agent-neutral.
    ...agentBackends.chosenSummary(),
  }),
);
// The runner's one-line notices ("Background agent paused: ...") in a thread it did not claim.
route('POST', /^\/api\/agent\/runner\/notice$/, async (req, res) => {
  if (tokens.roleOf(req) !== 'runner') throw new HttpError(403, 'only the background agent posts notices');
  const body = checkBody('runner_notice', await readBody(req));
  if (!db.getThreadRow(body.thread_id)) throw new HttpError(404, 'thread not found');
  const msg = db.addMessage(body.thread_id, { role: 'system', text: body.text, selection: [], action: null });
  pushThread(body.thread_id);
  broadcast('message', { thread_id: body.thread_id, message: msg });
  await json(req, res, 201, { message: msg });
});
route('POST', /^\/api\/agent\/runner\/pause$/, async (req, res) => {
  const body = checkBody('runner_pause', await readBody(req));
  try {
    settings.setUi('agent.runner.paused', true);
  } catch (e) {
    if (!(e instanceof SettingError)) throw e; // locked by AFS_LOCKED: the env value stands
  }
  const reason = String(body.reason || 'paused').slice(0, 200);
  db.setMeta('runner:paused_reason', reason);
  console.log(`runner: paused (${reason})`);
  broadcast('settings', { key: 'agent.runner.paused' });
  broadcast('presence', presence());
  await json(req, res, 200, { paused: true, reason });
});

// --- agent API (Bearer token)

// The agent stream (v1): ?mode=interactive|runner&agent=<id>. The runner token is always mode runner.
route('GET', /^\/api\/agent\/stream$/, async (req, res, m, url) => {
  const role = tokens.roleOf(req);
  const mode = role === 'runner' ? 'runner' : 'interactive';
  const raw = url.searchParams.get('agent') || req.headers['x-afs-agent'] || '';
  const id = /^[A-Za-z0-9._:-]{1,80}$/.test(raw) ? raw : `${mode}-${crypto.randomBytes(4).toString('hex')}`;
  res.writeHead(200, { 'content-type': 'application/x-ndjson', 'cache-control': 'no-cache, no-transform', 'x-accel-buffering': 'no' });
  res.write(JSON.stringify({ type: 'hello', t: Date.now(), agent: id, mode, grace_s: settings.get('agent.interactive_grace_s'), api: API_VERSION }) + '\n');
  req.on('close', () => hub.remove(res));
  // ?agent_tasks=1: an interactive session that serves agent tasks too (afs-listen --agent-tasks); by default they are
  // the background runner's.
  hub.add(res, { id, mode, tasks: mode === 'runner' || url.searchParams.get('agent_tasks') === '1' });
});

// Leases: claim, read, release, take over (interactive only, the admin's explicit action).
route('POST', /^\/api\/agent\/leases$/, async (req, res) => {
  const body = checkBody('lease_claim', await readBody(req));
  if (!db.getThreadRow(body.thread_id)) throw new HttpError(404, 'thread not found');
  const ctx = agentCtx(req);
  try {
    const l = leases.claim(body.thread_id, { agent_id: body.agent_id || ctx.agent_id || `${ctx.mode}-cli`, mode: ctx.mode });
    broadcast('leases', { thread_id: l.thread_id, mode: l.mode, state: l.state });
    await json(req, res, 200, { lease: l });
  } catch (e) {
    throw leaseErr(e);
  }
});
route('GET', /^\/api\/agent\/leases$/, async (req, res) => json(req, res, 200, { leases: leases.live() }));
route('GET', /^\/api\/agent\/leases\/(\d+)$/, async (req, res, m) => json(req, res, 200, { lease: leases.holder(threadId(m)) }));
route('POST', /^\/api\/agent\/leases\/(\d+)\/release$/, async (req, res, m) => {
  const id = threadId(m);
  try {
    const ok = leases.release(id, agentCtx(req).token);
    broadcast('leases', { thread_id: id, mode: null, state: 'free' });
    await json(req, res, 200, { released: ok });
  } catch (e) {
    throw leaseErr(e);
  }
});
route('POST', /^\/api\/agent\/leases\/(\d+)\/takeover$/, async (req, res, m) => {
  const id = threadId(m);
  const ctx = agentCtx(req);
  if (ctx.mode !== 'interactive') throw new HttpError(403, 'only an interactive session can take a thread over');
  const l = leases.takeover(id, { agent_id: ctx.agent_id, mode: 'interactive' });
  broadcast('leases', { thread_id: id, mode: 'interactive', state: 'hard', takeover: true });
  hub.send('runner', { type: 'lease.changed', thread_id: id, token: l.token, mode: 'interactive' });
  await json(req, res, 200, { lease: l });
});

route('GET', /^\/api\/agent\/pending$/, async (req, res) =>
  json(req, res, 200, { threads: db.openThreads(), undelivered: db.undeliveredMessages().length }),
);

route('GET', /^\/api\/agent\/threads\/(\d+)$/, async (req, res, m) => {
  const id = threadId(m);
  // What the agent may see in this conversation (wave 4, DECISIONS 9): its level and grants, on every read of it.
  const v = chat.view(id);
  const consent = { level: v.level, source: v.source, org: v.org, grants: v.grants.map((g) => ({ id: g.id, state: g.state, items: g.items.length, what: g.what, folder: g.state === 'folder' ? g.folder : undefined })),
    pending: v.pending.map((g) => g.id) };
  await json(req, res, 200, { thread: db.getSummary(id), messages: db.getMessages(id), consent });
});

route('POST', /^\/api\/agent\/threads\/(\d+)\/messages$/, async (req, res, m) => {
  const id = threadId(m);
  const body = checkBody('reply', await readBody(req));
  leaseCheck(req, id);
  const text = typeof body.text === 'string' ? body.text.trim() : '';
  if (!text) throw new HttpError(400, 'text is required');
  if (text.length > 200_000) throw new HttpError(400, 'text too long');
  if (body.status != null && !STATUSES.has(body.status)) throw new HttpError(400, 'invalid status');
  const refresh = body.refresh == null ? [] : pathList(body.refresh, 'refresh');
  const onBehalf = db.getThreadRow(id).user_id ?? 'admin';
  const message = db.tx(() => {
    const msg = db.addMessage(id, { role: 'claude', text, selection: [], action: null, on_behalf_of: onBehalf });
    // Claude answered, so it has seen every user message in this thread.
    for (const um of db.getMessages(id)) if (um.role === 'user' && !um.delivered_at) db.markDelivered(um.id);
    const cur = db.getThreadRow(id).status;
    if (body.status) db.setStatus(id, body.status);
    else if (cur === 'queued') db.setStatus(id, 'seen');
    db.setUnread(id, true);
    return msg;
  });
  if (body.status) leases.settle(id, body.status);
  pushThread(id);
  broadcast('message', { thread_id: id, message });
  pushPending();
  if (refresh.length) {
    broadcast('refresh', { dirs: refresh });
    reindex(refresh);
  }
  await json(req, res, 201, { thread: db.getSummary(id), message, lease: leases.holder(id) });
});

route('POST', /^\/api\/agent\/threads\/(\d+)\/status$/, async (req, res, m) => {
  const id = threadId(m);
  const body = checkBody('status', await readBody(req));
  leaseCheck(req, id);
  db.setStatus(id, body.status);
  leases.settle(id, body.status);
  pushThread(id);
  pushPending();
  await json(req, res, 200, { thread: db.getSummary(id) });
});

route('POST', /^\/api\/agent\/reindex$/, async (req, res) => {
  const body = await readBody(req);
  const paths = pathList(body.paths, 'paths');
  reindex(paths, body.full !== false);
  broadcast('refresh', { dirs: paths });
  await json(req, res, 202, { ok: true, paths, full: body.full !== false });
});

// ------------------------------------------------------------------ server

// Reachable without a session: health, meta, and the sign-in endpoints themselves.
const PUBLIC_API = new Set(['health', 'meta', 'auth/status', 'auth/login', 'auth/logout']);
/** /api/v1/x and /api/x are the same endpoint (the phase 1 paths stay as aliases, Q21): the part after it. */
const apiRest = (p) => p.replace(/^\/api\/(?:v1\/)?/, '');
function findRoute(method, pathname) {
  const rest = apiRest(pathname);
  for (const cand of [pathname, '/api/' + rest, '/api/v1/' + rest]) {
    for (const r of routes) {
      if (r.method !== method) continue;
      const m = r.pattern.exec(cand);
      if (m) return { r, m };
    }
  }
  return null;
}
if (process.env.AFS_ROUTE_DUMP) {
  fs.writeFileSync(process.env.AFS_ROUTE_DUMP, JSON.stringify(routes.map((r) => ({ method: r.method, pattern: r.pattern.source }))));
  if (process.env.AFS_EXIT_AFTER_DUMP) process.exit(0); // scripts/gen-openapi.mjs
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://local');
  const pathname = url.pathname;
  try {
    if (pathname.startsWith('/api/')) {
      if (!hostAllowed(req.headers.host)) throw new HttpError(403, 'host not allowed');
      // Scoped tokens: each area takes exactly one kind of credential (the agent area: agent or runner).
      const rest = apiRest(pathname);
      const area = rest.startsWith('agent/') ? 'agent' : rest.startsWith('applier/') ? 'applier' : rest.startsWith('internal/') ? 'worker' : 'ui';
      const role = tokens.roleOf(req);
      if (area !== 'ui') {
        if (!role || role === 'invalid') throw new HttpError(401, `${area} token required`);
        if (role !== area && !(area === 'agent' && role === 'runner')) throw new HttpError(403, `this endpoint is for the ${area}, not the ${role} token`);
      } else if (!PUBLIC_API.has(rest)) {
        if (role) throw new HttpError(403, 'this endpoint needs a signed-in session in the app; tokens cannot use it');
        if (!auth.allowed(req)) {
          res.setHeader('x-afs-auth', 'required');
          throw new HttpError(401, 'sign in required');
        }
      }
      const isAgent = area === 'agent';
      const isInternal = area !== 'ui' && area !== 'agent';
      if (!isAgent && !isInternal && req.method !== 'GET' && req.method !== 'HEAD') {
        if (!sameOrigin(req)) throw new HttpError(403, 'cross-origin request refused');
        if ((req.method === 'POST' || req.method === 'PATCH' || req.method === 'PUT') && !/^application\/json\b/i.test(req.headers['content-type'] || ''))
          throw new HttpError(415, 'JSON body required');
      }
      const hit = findRoute(req.method, pathname);
      if (hit) return await hit.r.handler(req, res, hit.m, url);
      const legacy = '/api/' + rest;
      if ((legacy.startsWith('/api/photos/') || WORKER_PREFIXES.some((p) => legacy.startsWith(p))) && ['GET', 'POST', 'PATCH', 'DELETE'].includes(req.method))
        return await proxyPhotos(req, res, Object.assign(new URL(url), { pathname: legacy }));
      throw new HttpError(404, 'no such endpoint');
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(405, 'method not allowed');
    await serveStatic(req, res, pathname);
  } catch (err) {
    const e = err instanceof HttpError ? err : fsError(err);
    if (!(err instanceof HttpError) && e.status >= 500) console.error(req.method, pathname, err);
    if (res.headersSent) return res.destroy();
    await json(req, res, e.status, { error: e.message, ...(e.extra ?? {}) }).catch(() => res.destroy());
  }
});
server.keepAliveTimeout = 65_000;
server.requestTimeout = 0; // SSE and NDJSON streams stay open

startIndexer();
const prune = () => pruneThumbs().then((n) => n && console.log(`thumbs: pruned ${n} old files`), () => {});
setTimeout(prune, 60_000).unref();
setInterval(prune, 86_400_000).unref();
onIndexEvent((ev) => {
  if (ev.type === 'reindexed') broadcast('reindexed', { path: ev.path });
});

orgSync.start();
// Photo and question changes move organizations (questions answered in the old design's stack, a board edit).
events.onEvent((ev) => {
  if (ev.ui === 'questions' || ev.ui === 'photos') orgSync.soon();
});

server.listen(config.port, () => {
  console.log(
    `agentic-filesystem listening on :${config.port}; roots ${ROOTS.join(', ')}; worker ${WORKER_URL}; NAS read-only: ${readOnlyAtStart}; ` +
      `sign-in: ${auth.enabled ? (auth.plaintext ? 'password (plaintext AFS_PASSWORD)' : 'password hash') : 'off (no password set)'}`,
  );
});

const shutdown = () => {
  for (const r of uiClients) r.end();
  hub.endAll();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
