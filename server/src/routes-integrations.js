// HTTP routes for integrations, the applier's pre-flight and action plans (INTEGRATIONS.md §1-§4).
// Areas follow the token rules in index.js: ui (signed-in session; writes need CSRF), agent (agent or
// runner token: read and report `found` only), applier (applier token), internal (worker token).
import crypto from 'node:crypto';
import * as integrations from './integrations.js';
import { IntegrationError } from './integrations.js';
import * as plans from './plans.js';
import * as db from './appdb.js';
import * as events from './events.js';
import * as agentBackends from './agent-backends.js';
import * as choices from './choices.js';

export function registerIntegrationRoutes(h) {
  const { route, json, readBody, mustApprove, photos, broadcast, HttpError, ApiError, volumeRoots, pushThread, deliverToAgents, settings, SettingError } = h;
  const err = (e) => (e instanceof IntegrationError ? new ApiError(e.status, e.message, e.extra || {}) : e);
  const changed = (id, what) => {
    broadcast('integrations', { id, what });
    events.publish('integration.changed', { id, what }, { subject: { kind: 'integration', id } });
  };
  const ID = '([a-z0-9][a-z0-9-]{0,60})';
  const wrap = (fn) => async (req, res, m, url) => {
    try {
      return await fn(req, res, m, url);
    } catch (e) {
      throw err(e);
    }
  };

  // ---- reading
  // Each row carries its last Test (when, how long, what it said): the page shows it with its time.
  const lastTest = (id) => {
    try {
      return JSON.parse(db.getMeta(`int-test:${id}`) || 'null');
    } catch {
      return null;
    }
  };
  route('GET', /^\/api\/v1\/integrations$/, wrap(async (req, res) => {
    const l = integrations.list();
    l.integrations = l.integrations.map((r) => ({ ...r, last_test: lastTest(r.id) }));
    await json(req, res, 200, { ...l, catalog: integrations.CATALOG, uses: integrations.USES });
  }));
  route('GET', /^\/api\/agent\/integrations$/, wrap(async (req, res) => {
    const l = integrations.list();
    // Agents see what was found and what it protects; never keys, never key timing.
    l.integrations = l.integrations.map(({ key, ...r }) => ({ ...r, key: { needed: key.needed, set: key.set } }));
    await json(req, res, 200, l);
  }));
  route('GET', new RegExp(`^/api/v1/integrations/${ID}/log$`), wrap(async (req, res, m) => json(req, res, 200, { log: integrations.history(m[1], 100) })));

  // ---- scans: found rows only (an agent, the admin's host scan, the applier service's daily run)
  const scan = (actor) => wrap(async (req, res) => {
    const rep = await readBody(req, 8 * 1024 * 1024);
    const r = integrations.ingestHostScan(rep, { actor, volumeRoots: volumeRoots() });
    changed(null, 'scan');
    // A host scan since this release also lists the agent tools it found (docs/agent.md).
    if (Array.isArray(rep.agents)) {
      agentBackends.ingestScan(rep.agents, { actor, host: rep.host });
      broadcast('agents', { what: 'scan' });
    }
    await json(req, res, 200, r);
  });
  route('POST', /^\/api\/agent\/integrations\/scan$/, scan('agent'));
  route('POST', /^\/api\/v1\/applier\/integrations\/scan$/, scan('applier-service'));
  // The UI's "Probe the network" (the worker's GET-only probes; at most once an hour from the UI).
  let lastProbe = 0;
  route('POST', /^\/api\/v1\/integrations\/probe$/, wrap(async (req, res) => {
    mustApprove(req);
    if (Date.now() - lastProbe < 3600_000) throw new ApiError(429, 'the network was probed less than an hour ago', { code: 'too_soon', retry_at: lastProbe + 3600_000 });
    lastProbe = Date.now();
    const r = await photos('POST', '/integrations/probe', {});
    changed(null, 'probe');
    await json(req, res, 200, r);
  }));

  // ---- admin actions (session + CSRF)
  route('POST', new RegExp(`^/api/v1/integrations/${ID}/(enable|disable|ignore|unignore|forget)$`), wrap(async (req, res, m) => {
    mustApprove(req);
    const body = await readBody(req, 16 * 1024);
    const row = integrations.act(m[1], m[2], body, 'admin');
    changed(m[1], m[2]);
    // Enabling checks the row at once (an address-less one, like Docker mounts, without a network probe).
    if (row && ['enable', 'disable'].includes(m[2])) photos('POST', '/integrations/refresh', m[2] === 'enable' ? { id: m[1] } : {}).catch(() => {});
    await json(req, res, 200, { integration: row ? integrations.publicRow(row) : null });
  }));
  route('PATCH', new RegExp(`^/api/v1/integrations/${ID}$`), wrap(async (req, res, m) => {
    mustApprove(req);
    const row = integrations.patch(m[1], await readBody(req, 64 * 1024), 'admin');
    changed(m[1], 'patch');
    photos('POST', '/integrations/refresh', {}).catch(() => {});
    await json(req, res, 200, { integration: integrations.publicRow(row) });
  }));
  route('POST', /^\/api\/v1\/integrations$/, wrap(async (req, res) => {
    mustApprove(req);
    const body = await readBody(req, 16 * 1024);
    const row = integrations.addByUrl(String(body.kind || ''), String(body.base_url || ''), 'admin', typeof body.title === 'string' ? body.title : null);
    changed(row.id, 'added');
    await json(req, res, 201, { integration: integrations.publicRow(row) });
  }));
  // Keys: write-only. The card posts here straight from the admin's browser; the key never passes an agent.
  route('PUT', new RegExp(`^/api/v1/integrations/${ID}/secret$`), wrap(async (req, res, m) => {
    mustApprove(req);
    const row = integrations.putKey(m[1], await readBody(req, 16 * 1024));
    changed(m[1], 'key');
    photos('POST', '/integrations/refresh', { id: m[1] }).catch(() => {});
    await json(req, res, 200, { integration: integrations.publicRow(row) });
  }));
  route('DELETE', new RegExp(`^/api/v1/integrations/${ID}/secret$`), wrap(async (req, res, m) => {
    mustApprove(req);
    integrations.deleteKey(m[1]);
    changed(m[1], 'key');
    photos('POST', '/integrations/refresh', { id: m[1] }).catch(() => {});
    await json(req, res, 200, { integration: integrations.publicRow(integrations.get(m[1])) });
  }));
  route('POST', new RegExp(`^/api/v1/integrations/${ID}/test$`), wrap(async (req, res, m) => {
    mustApprove(req);
    if (!integrations.get(m[1])) throw new HttpError(404, 'no such integration');
    const t0 = Date.now();
    let health;
    try {
      const r = await photos('POST', '/integrations/test', { id: m[1] });
      health = r.health ?? r;
    } catch (e) {
      health = { ok: false, error: e.message };
    }
    // Test always ends in a visible pass or fail line that stays with its time (Settings -> Connections).
    const test = {
      ok: !!health.ok, at: Date.now(), ms: Date.now() - t0, status: health.status ?? null, version: health.version ?? null,
      detail: health.detail ?? null, error: health.ok ? null : String(health.error ?? (health.status ? `HTTP ${health.status}` : 'no answer')).slice(0, 300),
    };
    db.setMeta(`int-test:${m[1]}`, JSON.stringify(test));
    changed(m[1], 'test');
    await json(req, res, 200, { health, test, integration: { ...integrations.publicRow(integrations.get(m[1])), last_test: test } });
  }));

  // ---- choices per use (Settings -> AI & Tools): every way to do each thing, and "Use this"
  const choiceView = async () => {
    let worker = null;
    try {
      worker = await photos('GET', '/capabilities', undefined, 5000);
    } catch {
      worker = null;
    }
    const rows = integrations.list().integrations.map((r) => ({ ...r, last_test: lastTest(r.id) }));
    return choices.view({ settings, rows, worker });
  };
  route('GET', /^\/api\/v1\/capabilities\/choices$/, wrap(async (req, res) => json(req, res, 200, await choiceView())));
  route('PUT', /^\/api\/v1\/capabilities\/choice$/, wrap(async (req, res) => {
    mustApprove(req);
    const body = await readBody(req, 16 * 1024);
    let p;
    try {
      p = choices.plan({ settings, rows: integrations.list().integrations, body });
    } catch (e) {
      if (e instanceof choices.ChoiceError) throw new ApiError(e.status, e.message, e.extra);
      throw e;
    }
    for (const c of p.changes) {
      try {
        settings.setUi(c.key, c.value);
      } catch (e) {
        if (SettingError && e instanceof SettingError) throw new HttpError(e.status, `${c.key}: ${e.message}`);
        throw e;
      }
    }
    console.log(`choices: ${p.use.id} now uses ${p.label}${p.cloud ? ' (cloud allowed for it)' : ''}`);
    if (integrations.get(p.label)) integrations.log(p.label, p.cloud ? 'chosen (cloud allowed)' : 'chosen', { detail: { use: p.use.id, caps: p.use.pin } });
    broadcast('settings', { key: 'providers.cloud_allowed' });
    photos('POST', '/integrations/refresh', {}).catch(() => {});
    await json(req, res, 200, await choiceView());
  }));

  // ---- the key card: an agent may ask the admin for a key (the card shows what it unlocks)
  route('POST', new RegExp(`^/api/agent/integrations/${ID}/ask-key$`), wrap(async (req, res, m) => {
    const body = await readBody(req, 16 * 1024);
    const row = integrations.get(m[1]);
    if (!row) throw new HttpError(404, 'no such integration');
    const k = integrations.CATALOG[row.kind] ?? {};
    let threadId = Number.isInteger(body.thread_id) && db.getThreadRow(body.thread_id) ? body.thread_id : null;
    const text = `${k.title} (${row.id}) can do more with a key: ${k.unlocks} Least privilege: ${k.least_privilege} ` +
      'Type it into the card (it goes straight to the app\'s key store and never through Claude), or in Settings -> Integrations.';
    if (!threadId) threadId = db.createThread({ title: `${k.title} needs a key`, role: 'system', text, selection: [], action: { type: 'integration_key', integration: row.id, kind: row.kind } }).thread.id;
    else db.addMessage(threadId, { role: 'system', text, selection: [], action: { type: 'integration_key', integration: row.id, kind: row.kind } });
    pushThread(threadId);
    broadcast('message', { thread_id: threadId });
    await json(req, res, 201, { thread_id: threadId, card: { integration: row.id, unlocks: k.unlocks, least_privilege: k.least_privilege } });
  }));

  // ---- the worker
  route('GET', /^\/api\/internal\/integrations$/, wrap(async (req, res) => json(req, res, 200, integrations.forWorker())));
  route('GET', new RegExp(`^/api/internal/integrations/${ID}/secret$`), wrap(async (req, res, m) => json(req, res, 200, { key: integrations.readKey(m[1]) })));
  route('POST', new RegExp(`^/api/internal/integrations/${ID}/health$`), wrap(async (req, res, m) => {
    const before = integrations.get(m[1])?.state;
    const row = integrations.reportHealth(m[1], await readBody(req, 256 * 1024));
    if (row.state !== before) changed(m[1], 'health');
    await json(req, res, 200, { state: row.state });
  }));
  route('POST', new RegExp(`^/api/internal/integrations/${ID}/log$`), wrap(async (req, res, m) => {
    const body = await readBody(req, 64 * 1024);
    if (!integrations.get(m[1])) throw new HttpError(404, 'no such integration');
    integrations.log(m[1], String(body.action || 'note').slice(0, 40), { actor: 'worker', plan: typeof body.plan === 'string' ? body.plan.slice(0, 20) : null, detail: body.detail ?? null });
    await json(req, res, 200, { ok: true });
  }));
  route('POST', /^\/api\/internal\/integrations\/found$/, wrap(async (req, res) => {
    const body = await readBody(req, 2 * 1024 * 1024);
    const source = ['net-probe', 'marker', 'mdns'].includes(body.source) ? body.source : 'net-probe';
    const ids = integrations.ingestFindings(body.findings, source);
    if (ids.length) changed(null, source);
    await json(req, res, 200, { found: ids });
  }));

  // ---- the applier's pre-flight: which sources must not move right now (seeding, owned, unverified)
  route('POST', /^\/api\/v1\/applier\/plans\/(p[0-9a-f]{6}(?:[0-9a-f]{6})?)\/preflight$/, wrap(async (req, res, m) => {
    let plan;
    try {
      plan = plans.readPlanFile(m[1]);
    } catch (e) {
      throw new HttpError(404, e.message);
    }
    const r = await integrations.preflight(plan, (body) => photos('POST', '/integrations/in-use', body));
    await json(req, res, 200, r);
  }));
  // The same check for a plan preview (UI): blocked sources, plus the warnings and the safety net.
  route('GET', /^\/api\/v1\/plans\/(p[0-9a-f]{6}(?:[0-9a-f]{6})?)\/facts$/, wrap(async (req, res, m) => {
    let plan;
    try {
      plan = plans.readPlanFile(m[1]);
    } catch (e) {
      throw new HttpError(404, e.message);
    }
    const pf = await integrations.preflight(plan, (body) => photos('POST', '/integrations/in-use', body));
    let facts = null;
    try {
      facts = await photos('POST', '/integrations/plan-facts', { ops: (plan.ops || []).slice(0, 20000) });
    } catch (e) {
      facts = { error: e.message };
    }
    await json(req, res, 200, { blocked: pf.blocked, overridden: pf.overridden, acks: integrations.acks(m[1]), facts });
  }));
  // The same for a draft (the Files and Photos previews): ops not stored yet.
  route('POST', /^\/api\/v1\/plans\/preview-facts$/, wrap(async (req, res) => {
    const body = await readBody(req, 8 * 1024 * 1024);
    const ops = (Array.isArray(body.ops) ? body.ops : []).filter((o) => o && typeof o === 'object').slice(0, 20000);
    const pf = await integrations.preflight({ id: 'preview', ops }, (b) => photos('POST', '/integrations/in-use', b));
    let facts = null;
    try {
      facts = await photos('POST', '/integrations/plan-facts', { ops });
    } catch (e) {
      facts = { error: e.message };
    }
    await json(req, res, 200, { blocked: pf.blocked, facts });
  }));
  // "Apply anyway" (a protecting service is down) and "I understand this syncs" (Q31, WP23): admin only, logged.
  route('POST', /^\/api\/v1\/plans\/(p[0-9a-f]{6}(?:[0-9a-f]{6})?)\/ack$/, wrap(async (req, res, m) => {
    mustApprove(req);
    const body = await readBody(req, 4096);
    if (!db.getPlan(m[1])) throw new HttpError(404, 'no such plan');
    integrations.ack(m[1], String(body.kind || ''), 'admin');
    broadcast('plans', { id: m[1], ack: body.kind });
    await json(req, res, 200, { acks: integrations.acks(m[1]) });
  }));

  // ---- action plans (writes to another service; schemas/action-plan.v1.json)
  const AP = '(a[0-9a-f]{12})';
  const apRow = (r) => r && { ...r, body: JSON.parse(r.body), result: r.result ? JSON.parse(r.result) : null };
  const apGet = db.conn.prepare('SELECT * FROM action_plans WHERE id = ?');
  const apIns = db.conn.prepare('INSERT INTO action_plans (id, sha256, body, state, created_at, created_by, thread_id) VALUES (?, ?, ?, ?, ?, ?, ?)');
  const apApprove = db.conn.prepare("UPDATE action_plans SET state = 'approved', approved_at = ?, approved_sha256 = ? WHERE id = ? AND state = 'proposed'");
  const apState = db.conn.prepare('UPDATE action_plans SET state = ?, done_at = ?, result = ? WHERE id = ?');
  const apApproved = db.conn.prepare("SELECT * FROM action_plans WHERE state = 'approved' ORDER BY created_at LIMIT 20");
  const canonical = plans.canonical;
  function storeActionPlan(body, created_by, threadId) {
    if (!body || !Array.isArray(body.ops) || !body.ops.length || body.ops.length > 2000) throw new HttpError(400, 'an action plan needs ops');
    for (const op of body.ops) {
      if (op?.op !== 'send_to' || typeof op.integration !== 'string' || typeof op.path !== 'string' || !op.path.startsWith('/')) throw new HttpError(400, 'ops are {op: send_to, integration, path, sha1}');
      const row = integrations.get(op.integration);
      if (!row || row.state !== 'enabled' || !row.write_actions.includes('send_to')) throw new ApiError(409, `${op.integration} is not enabled for send_to (an admin opts in, Settings -> Integrations)`, { code: 'not_opted_in' });
    }
    const id = 'a' + crypto.randomBytes(6).toString('hex');
    const plan = { version: 1, id, kind: 'action', title: String(body.title || `Send ${body.ops.length} file(s)`).slice(0, 200), ops: body.ops.map((o) => ({ op: 'send_to', integration: o.integration, path: o.path, sha1: o.sha1 ?? null })), created_by };
    const bytes = canonical(plan);
    apIns.run(id, crypto.createHash('sha256').update(bytes).digest('hex'), bytes, 'proposed', Date.now(), JSON.stringify(created_by), threadId);
    return apRow(apGet.get(id));
  }
  route('POST', /^\/api\/agent\/action-plans$/, wrap(async (req, res) => {
    const body = await readBody(req, 4 * 1024 * 1024);
    const threadId = Number.isInteger(body.thread_id) && db.getThreadRow(body.thread_id) ? body.thread_id : null;
    const r = storeActionPlan(body, { kind: 'agent', id: 'agent' }, threadId);
    if (threadId) {
      const msg = db.addMessage(threadId, { role: 'claude', text: `Proposed action plan \`${r.id}\`: ${r.body.title}. Approve it in the app to send the files; nothing on your volumes changes.`, selection: [], action: { type: 'action_proposal', plan: r.id, sha256: r.sha256 } });
      pushThread(threadId);
      broadcast('message', { thread_id: threadId, message: msg });
    }
    await json(req, res, 201, { action_plan: r });
  }));
  route('POST', /^\/api\/v1\/action-plans$/, wrap(async (req, res) => {
    mustApprove(req);
    const r = storeActionPlan(await readBody(req, 4 * 1024 * 1024), { kind: 'user', id: 'admin' }, null);
    await json(req, res, 201, { action_plan: r });
  }));
  route('GET', new RegExp(`^/api/v1/action-plans/${AP}$`), wrap(async (req, res, m) => {
    const r = apRow(apGet.get(m[1]));
    if (!r) throw new HttpError(404, 'no such action plan');
    await json(req, res, 200, { action_plan: r });
  }));
  route('POST', new RegExp(`^/api/v1/action-plans/${AP}/approve$`), wrap(async (req, res, m) => {
    mustApprove(req);
    const body = await readBody(req, 4096);
    const r = apGet.get(m[1]);
    if (!r) throw new HttpError(404, 'no such action plan');
    const actual = crypto.createHash('sha256').update(r.body).digest('hex');
    if (actual !== r.sha256 || (body.sha256 && body.sha256 !== r.sha256)) throw new HttpError(409, 'the action plan you saw is not the one on file');
    if (!apApprove.run(Date.now(), r.sha256, m[1]).changes) throw new HttpError(409, `action plan ${m[1]} is ${r.state}`);
    events.publish('action_plan.approved', { id: m[1] }, { subject: { kind: 'action_plan', id: m[1] }, actor: { kind: 'user', id: 'admin' } });
    photos('POST', '/integrations/action-plans/run', { id: m[1] }).catch(() => {});
    await json(req, res, 200, { action_plan: apRow(apGet.get(m[1])) });
  }));
  route('GET', /^\/api\/internal\/action-plans$/, wrap(async (req, res) => json(req, res, 200, { action_plans: apApproved.all().map(apRow) })));
  route('GET', new RegExp(`^/api/internal/action-plans/${AP}$`), wrap(async (req, res, m) => {
    const r = apRow(apGet.get(m[1]));
    if (!r) throw new HttpError(404, 'no such action plan');
    const actual = crypto.createHash('sha256').update(apGet.get(m[1]).body).digest('hex');
    await json(req, res, 200, { action_plan: r, approved: r.state === 'approved' && r.approved_sha256 === r.sha256 && actual === r.sha256 });
  }));
  route('POST', new RegExp(`^/api/internal/action-plans/${AP}/result$`), wrap(async (req, res, m) => {
    const body = await readBody(req, 1024 * 1024);
    const state = ['running', 'done', 'partial', 'failed'].includes(body.state) ? body.state : 'failed';
    apState.run(state, state === 'running' ? null : Date.now(), JSON.stringify(body.result ?? null), m[1]);
    const r = apRow(apGet.get(m[1]));
    if (state !== 'running' && r?.thread_id) {
      const ok = (body.result?.sent ?? []).length;
      const msg = db.addMessage(r.thread_id, { role: 'system', text: `Action plan \`${m[1]}\` ${state}: ${ok} sent${body.result?.problems?.length ? `, ${body.result.problems.length} problem(s)` : ''}. The files stay where they are until you approve a separate plan to recycle them.`, selection: [] });
      pushThread(r.thread_id);
      broadcast('message', { thread_id: r.thread_id, message: msg });
      deliverToAgents?.([]);
    }
    events.publish(`action_plan.${state}`, { id: m[1] }, { subject: { kind: 'action_plan', id: m[1] }, actor: { kind: 'worker', id: 'worker' } });
    await json(req, res, 200, { ok: true });
  }));
}
