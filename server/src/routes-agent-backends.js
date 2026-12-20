// HTTP routes for the background agent's tools (docs/agent.md, "Choosing the background agent").
// Areas follow the token rules in index.js: ui (signed-in session; writes need CSRF), agent (agent or runner token).
import * as backends from './agent-backends.js';
import { AgentBackendError } from './agent-backends.js';

export function registerAgentBackendRoutes(h) {
  const { route, json, readBody, checkBody, mustApprove, broadcast, HttpError, ApiError, roleOf, leaseHolder, events, stepTarget = (b) => ({ thread: b.thread_id ?? null }), onSteps = () => {} } = h;
  const ID = '([a-z0-9][a-z0-9-]{0,40})';
  const wrap = (fn) => async (req, res, m, url) => {
    try {
      return await fn(req, res, m, url);
    } catch (e) {
      throw e instanceof AgentBackendError ? new ApiError(e.status, e.message) : e;
    }
  };
  const changed = (what) => broadcast('agents', { what });

  // ---- reading: Settings (UI) and `afs agents list` (agent; no key timing)
  route('GET', /^\/api\/v1\/agents$/, wrap(async (req, res) => json(req, res, 200, backends.view())));
  route('GET', /^\/api\/agent\/agents$/, wrap(async (req, res) => json(req, res, 200, backends.view({ forAgent: true }))));

  // ---- the host scan's agent tools (`afs agents scan` with the agent token; the applier's daily scan goes with its
  // host scan, routes-integrations.js). Describes only: it never picks a background agent.
  route('POST', /^\/api\/agent\/agents\/scan$/, wrap(async (req, res) => {
    if (roleOf(req) !== 'agent') throw new HttpError(403, 'the host scan is reported with the agent token (afs agents scan)');
    const body = checkBody('agents_scan', await readBody(req, 512 * 1024));
    const rec = backends.ingestScan(body.agents, { actor: 'agent', host: body.host });
    changed('scan');
    await json(req, res, 200, { found: rec.agents.filter((a) => a.found).map((a) => a.id), at: rec.at });
  }));

  // ---- keys typed into Settings: write-only
  route('PUT', new RegExp(`^/api/v1/agents/${ID}/key$`), wrap(async (req, res, m) => {
    mustApprove(req);
    const body = checkBody('agent_backend_key', await readBody(req, 16 * 1024));
    backends.putKey(m[1], body);
    changed('key');
    events.publish('agent.backend_key', { id: m[1], set: true }, { subject: { kind: 'agent', id: m[1] }, actor: { kind: 'user', id: 'admin' } });
    await json(req, res, 200, { ok: true });
  }));
  route('DELETE', new RegExp(`^/api/v1/agents/${ID}/key$`), wrap(async (req, res, m) => {
    mustApprove(req);
    backends.deleteKey(m[1]);
    changed('key');
    events.publish('agent.backend_key', { id: m[1], set: false }, { subject: { kind: 'agent', id: m[1] }, actor: { kind: 'user', id: 'admin' } });
    await json(req, res, 200, { ok: true });
  }));

  // ---- the runner (runner token only)
  const runnerOnly = (req) => {
    if (roleOf(req) !== 'runner') throw new HttpError(403, 'only the background agent calls this');
  };
  route('POST', /^\/api\/agent\/runner\/report$/, wrap(async (req, res) => {
    runnerOnly(req);
    const body = checkBody('runner_report', await readBody(req, 64 * 1024));
    const v = backends.runnerReport(body);
    changed('runner');
    await json(req, res, 200, { ok: true, at: v.at, ...backends.chosenSummary() });
  }));
  // The chosen tool's key from Settings, if the admin typed one: in the runner's memory for one run, then gone.
  route('GET', /^\/api\/agent\/runner\/credential$/, wrap(async (req, res, m, url) => {
    runnerOnly(req);
    const chosen = backends.chosenSummary().backend;
    const want = url.searchParams.get('backend') || chosen;
    if (want !== chosen) throw new HttpError(403, `only the chosen background agent's key (${chosen})`);
    const k = backends.readKey(chosen);
    await json(req, res, 200, { backend: chosen, key: k });
  }));
  // Per-step events (agent.step, schemas/agent-step.v1.json): the runner's runs (the tool calls, text, status) and an
  // interactive session's afs calls. By thread, or by agent task or organization (its conversation). The UI's step list
  // shows them live; the last 50 per thread stay. Fenced like a reply, except that a run's last steps may arrive after
  // its own reply freed the lease.
  route('POST', /^\/api\/agent\/runner\/steps$/, wrap(async (req, res) => {
    const body = checkBody('runner_steps', await readBody(req, 64 * 1024));
    const role = roleOf(req);
    const tgt = stepTarget(body);
    if (!tgt?.thread) return json(req, res, 200, { ok: true, kept: 0 });
    const holder = leaseHolder(tgt.thread);
    if (holder && String(holder.token) !== String(req.headers['x-afs-lease'] ?? '')) throw new ApiError(409, 'lease_lost: another agent holds this thread', { code: 'lease_lost' });
    // An interactive session's steps carry no model (it is the session's own); the runner's carry the provider's.
    const out = backends.addSteps(tgt.thread, { ...body, ...(role === 'runner' ? {} : { backend: null }), task: tgt.task ?? null, org: tgt.org ?? null });
    if (out.length) {
      broadcast('agent_step', { thread_id: tgt.thread, task: tgt.task ?? null, org: tgt.org ?? null, steps: out });
      onSteps(tgt, out);
    }
    await json(req, res, 200, { ok: true, kept: out.length, thread_id: tgt.thread });
  }));
  route('GET', /^\/api\/v1\/threads\/(\d+)\/steps$/, wrap(async (req, res, m) => json(req, res, 200, { steps: backends.stepsFor(Number(m[1])) })));
}
