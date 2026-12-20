// The background agent's tools (docs/agent.md, "Choosing the background agent"): which agent tools are installed on
// the host (the host scan), which ones the runner's image has (the runner's own report), the one the owner chose
// (agent.runner.backend) and the credentials typed into Settings.
//
// Rules that never bend:
// - A key lives in secrets/agents/<id>.json (0600). The API never returns it; only the runner token reads the
//   chosen tool's key (GET /api/v1/agent/runner/credential), and it never reaches the agent's own tools.
// - The host scan and the runner report only describe; neither changes a setting. Only a signed-in admin picks the
//   background agent (PUT /api/v1/settings/agent.runner.backend) or sets a key.
// - Nothing here logs, publishes or prints a key, a token or a sign-in file.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { settings } from './config.js';
import * as db from './appdb.js';
import { SECRETS } from './tokens.js';

export const KEYS_DIR = path.join(SECRETS, 'agents');
export class AgentBackendError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function loadCatalog() {
  const here = path.dirname(new URL(import.meta.url).pathname);
  for (const d of [process.env.AFS_MANIFESTS_DIR, path.join(here, '..', 'manifests'), path.join(here, '..', '..', 'manifests')].filter(Boolean)) {
    const fp = path.join(d, 'agents.json');
    if (fs.existsSync(fp)) return JSON.parse(fs.readFileSync(fp, 'utf8'));
  }
  return { default: 'claude-code', agents: {} };
}
export const CATALOG = loadCatalog();
export const ADAPTERS = Object.entries(CATALOG.agents).filter(([, a]) => a.adapter).map(([id]) => id);

const cap = (s, n) => (s == null ? null : String(s).replace(/[\r\n\0]/g, ' ').slice(0, n));
const bool3 = (v) => (v === true ? true : v === false ? false : null);

// ------------------------------------------------------------------ the host scan's rows

/** Keep only known tools and typed, short fields from a scan (an `afs agents scan` or the applier's daily scan). */
export function ingestScan(rows, { actor = 'agent', host = null } = {}) {
  if (!Array.isArray(rows)) throw new AgentBackendError(400, 'agents must be a list');
  const out = [];
  for (const r of rows.slice(0, 50)) {
    if (!r || typeof r !== 'object' || !Object.hasOwn(CATALOG.agents, r.id)) continue;
    out.push({
      id: r.id, found: !!r.found, path: cap(r.path, 300), version: cap(r.version, 40),
      config_paths: (Array.isArray(r.config_paths) ? r.config_paths : []).slice(0, 8).map((p) => cap(p, 300)),
      login_marker: !!r.login_marker, logged_in: bool3(r.logged_in), method: cap(r.method, 40),
      providers: (Array.isArray(r.providers) ? r.providers : []).slice(0, 20).map((p) => ({ name: cap(p?.name, 60), type: cap(p?.type, 12) })),
    });
  }
  const rec = { at: Date.now(), actor, host: cap(host, 64), agents: out };
  db.setMeta('agents:scan', JSON.stringify(rec));
  return rec;
}
const lastScan = () => {
  try {
    return JSON.parse(db.getMeta('agents:scan') || 'null');
  } catch {
    return null;
  }
};

// ------------------------------------------------------------------ the runner's own view (its image, its credentials)

let runnerView = null;
/** The runner says, at start and every few minutes, which tools its image has and which credential each one has. */
export function runnerReport(body) {
  const backends = {};
  for (const [id, b] of Object.entries(body?.backends || {})) {
    if (!Object.hasOwn(CATALOG.agents, id) || !b || typeof b !== 'object') continue;
    backends[id] = {
      installed: !!b.installed, version: cap(b.version, 40),
      credential: ['key', 'env', 'login', 'none'].includes(b.credential) ? b.credential : 'none',
      problem: cap(b.problem, 200),
    };
  }
  runnerView = { at: Date.now(), agent_id: cap(body?.agent_id, 80), active: Object.hasOwn(CATALOG.agents, body?.active) ? body.active : null, backends };
  db.setMeta('agents:runner', JSON.stringify(runnerView));
  return runnerView;
}
const runnerSeen = () => {
  if (runnerView) return runnerView;
  try {
    return (runnerView = JSON.parse(db.getMeta('agents:runner') || 'null'));
  } catch {
    return null;
  }
};

// ------------------------------------------------------------------ keys typed into Settings (write-only)

const keyFile = (id) => {
  if (!ADAPTERS.includes(id)) throw new AgentBackendError(404, `no background agent ${id}`);
  return path.join(KEYS_DIR, `${id}.json`);
};
const keySpec = (id) => (CATALOG.agents[id].credentials || []).find((c) => c.kind === 'key');
export function hasKey(id) {
  try {
    return fs.statSync(keyFile(id)).mtimeMs;
  } catch {
    return 0;
  }
}
/** The provider id stored next to an OpenCode key (not secret: shown in Settings). */
function keyMeta(id) {
  try {
    return JSON.parse(fs.readFileSync(keyFile(id) + '.meta', 'utf8'));
  } catch {
    return {};
  }
}
export function putKey(id, body) {
  keyFile(id); // 404 for a tool without an adapter
  const spec = keySpec(id);
  if (!spec) throw new AgentBackendError(400, `${id} takes no key in Settings`);
  const allowed = [spec.field, ...(spec.provider_field ? [spec.provider_field] : [])];
  const out = {};
  for (const [k, v] of Object.entries(body || {})) {
    if (!allowed.includes(k)) throw new AgentBackendError(400, `${id} takes ${allowed.join(', ')}`);
    if (typeof v !== 'string' || !v.length || v.length > 4096 || /[\r\n\0]/.test(v)) throw new AgentBackendError(400, `${k} must be one line of text`);
    out[k] = v.trim();
  }
  if (!out[spec.field]) throw new AgentBackendError(400, `${spec.field} is required`);
  if (spec.provider_field) {
    const p = out[spec.provider_field] || '';
    if (!/^[a-z0-9][a-z0-9._-]{0,40}$/.test(p)) throw new AgentBackendError(400, `${spec.provider_field} is the provider's id in ${CATALOG.agents[id].title} (for example anthropic or openrouter)`);
  }
  fs.mkdirSync(KEYS_DIR, { recursive: true, mode: 0o700 });
  fs.chmodSync(KEYS_DIR, 0o700);
  const tmp = keyFile(id) + '.' + crypto.randomBytes(4).toString('hex') + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(out), { mode: 0o600, flag: 'wx' });
  fs.renameSync(tmp, keyFile(id));
  const meta = spec.provider_field ? { provider: out[spec.provider_field] } : {};
  fs.writeFileSync(keyFile(id) + '.meta', JSON.stringify(meta), { mode: 0o600 });
  console.log(`agents: a key for ${id} was set in Settings`);
}
export function deleteKey(id) {
  for (const f of [keyFile(id), keyFile(id) + '.meta']) {
    try {
      fs.unlinkSync(f);
    } catch {
      /* not set */
    }
  }
  console.log(`agents: the key for ${id} was removed`);
}
/** For the runner token only: the chosen tool's key fields, kept in the runner's memory for one run. */
export function readKey(id) {
  try {
    return JSON.parse(fs.readFileSync(keyFile(id), 'utf8'));
  } catch {
    return null;
  }
}

// ------------------------------------------------------------------ the view (Settings, `afs agents list`, the runner)

/** Models per tier for a tool: the catalog's, replaced by agent.runner.models entries (tool:tier=model). */
export function tiersFor(id) {
  const t = { ...(CATALOG.agents[id]?.tiers || {}) };
  for (const e of settings.get('agent.runner.models') || []) {
    const m = /^([a-z0-9-]+):(easy|normal|hard)=(.+)$/.exec(String(e).trim());
    if (m && m[1] === id) t[m[2]] = m[3].trim();
  }
  return t;
}

/** Price rows per tier ({in, out, cache_read, cache_write} USD per million tokens) from the catalog, or null when the
 * tool reports tokens only (the estimate is then in tokens). Only a tool whose models are the catalog's own has them:
 * a tier replaced in agent.runner.models has no price. */
export function pricesFor(id) {
  const a = CATALOG.agents[id];
  if (!a?.prices) return null;
  const t = tiersFor(id);
  const out = {};
  for (const k of ['easy', 'normal', 'hard']) if (a.prices[k] && t[k] === a.tiers?.[k]) out[k] = a.prices[k];
  return Object.keys(out).length ? out : null;
}

/** Can the runner serve with this tool now? (installed in its image, a credential, an adapter) */
function readiness(id, rv) {
  const a = CATALOG.agents[id];
  if (!a.adapter) return { ok: false, why: a.reason || 'no adapter' };
  const b = rv?.backends?.[id];
  if (!rv) return { ok: null, why: 'The background agent hasn’t reported yet (is it running?).' };
  if (!b?.installed) return { ok: false, why: `It isn’t installed in the background agent’s image: add ${id} to AFS_RUNNER_AGENT_CLIS and rebuild.` };
  const cred = hasKey(id) ? 'key' : b.credential;
  if (!cred || cred === 'none') return { ok: false, why: 'It has no credential yet: open Set up.' };
  if (b.problem) return { ok: false, why: b.problem.charAt(0).toUpperCase() + b.problem.slice(1) + (/[.!?]$/.test(b.problem) ? '' : '.') };
  return { ok: true, why: null, credential: cred };
}

export function view({ forAgent = false } = {}) {
  const scan = lastScan();
  const rv = runnerSeen();
  const chosen = settings.get('agent.runner.backend') || CATALOG.default;
  const agents = Object.entries(CATALOG.agents).map(([id, a]) => {
    const host = scan?.agents?.find((r) => r.id === id) ?? null;
    const ready = readiness(id, rv);
    const k = hasKey(id);
    return {
      id, title: a.title, vendor: a.vendor, headless: !!a.headless, adapter: !!a.adapter, reason: a.reason ?? null,
      headless_how: a.headless_how ?? null, capabilities: a.capabilities, tiers: a.adapter ? tiersFor(id) : {}, tier_note: a.tier_note ?? null,
      image: a.image ?? null, notice: a.notice ?? null, docs: a.docs || [],
      credentials: (a.credentials || []).map(({ kind, env, label, warning, mount, files }) => ({ kind, env: env ?? null, label, warning: warning ?? null, mount: mount ?? null, files: files ?? null })),
      host, runner: rv?.backends?.[id] ?? null, ready: ready.ok, ready_why: ready.why, credential: ready.credential ?? null,
      key: forAgent ? { set: !!k } : { set: !!k, at: k || null, ...keyMeta(id) },
      chosen: id === chosen, provider: descriptor(id),
    };
  });
  return { chosen, default: CATALOG.default, scanned_at: scan?.at ?? null, scanned_by: scan?.actor ?? null, runner_at: rv?.at ?? null, runner_active: rv?.active ?? null, agents };
}

/** An agent tool as the engine's contract describes it (schemas/agent-provider.v1.json): capability flags and the
 * model per tier ('default' = the tool's own default model). Adapters only. */
export function descriptor(id) {
  const a = CATALOG.agents[id];
  if (!a?.adapter) return null;
  const c = a.capabilities || {};
  const t = tiersFor(id);
  const pr = pricesFor(id) || {};
  const tier = (m, k) => ({
    model: String(m || 'default').slice(0, 120),
    ...(pr[k] ? { usd_in_per_mtok: pr[k].in, usd_out_per_mtok: pr[k].out, ...(pr[k].cache_read != null ? { usd_cache_read_per_mtok: pr[k].cache_read } : {}) } : {}),
  });
  return {
    id, title: a.title.slice(0, 60), default: id === CATALOG.default,
    capabilities: { vision: !!c.vision, structured_output: !!c.structured_output, tools: c.tools || [] },
    tiers: { easy: tier(t.easy, 'easy'), normal: tier(t.normal, 'normal'), hard: tier(t.hard, 'hard') },
    ...(a.notice ? { terms: a.notice.slice(0, 300) } : {}),
  };
}

/** For GET /api/v1/agent/runner: the chosen tool, its tiers and capability flags, and its agent-provider.v1 descriptor. */
export function chosenSummary() {
  const id = settings.get('agent.runner.backend') || CATALOG.default;
  const a = CATALOG.agents[id] || CATALOG.agents[CATALOG.default];
  return { backend: id, backend_title: a?.title ?? id, capabilities: a?.capabilities ?? {}, tiers: tiersFor(id), provider: descriptor(id) };
}

// ------------------------------------------------------------------ steps (the runner's per-step events)

// One event for every step (schemas/agent-step.v1.json; event agent.step): {thread, task?, org?, n, kind, title, tool,
// model, at}. A thread's own request has no task; an agent task's run adds it (and its organization). The runner posts
// the steps of its runs; an interactive session's afs calls post theirs (no model: the session's own).
const steps = new Map(); // thread -> {n, list}
const KINDS = new Set(['look', 'read', 'tool', 'write', 'think', 'wait', 'done', 'failed']);
export function addSteps(thread, { backend, model, tier, steps: list, task = null, org = null }) {
  const cur = steps.get(thread) || { n: 0, list: [] };
  const out = [];
  const provider = Object.hasOwn(CATALOG.agents, backend) ? backend : null;
  for (const s of (Array.isArray(list) ? list : []).slice(0, 20)) {
    if (!s || !KINDS.has(s.kind) || typeof s.title !== 'string' || !s.title.trim()) continue;
    out.push({
      thread, ...(task ? { task } : {}), ...(org ? { org } : {}), n: ++cur.n, kind: s.kind, title: cap(s.title, 160), ...(s.tool ? { tool: cap(s.tool, 60) } : {}),
      ...(provider ? { model: { provider, model: cap(model || 'default', 120), ...(['easy', 'normal', 'hard'].includes(tier) ? { tier } : {}) } } : {}),
      at: Date.now(),
    });
  }
  cur.list = cur.list.concat(out).slice(-50);
  steps.set(thread, cur);
  if (steps.size > 200) steps.delete(steps.keys().next().value);
  return out;
}
export const stepsFor = (thread) => steps.get(thread)?.list || [];
