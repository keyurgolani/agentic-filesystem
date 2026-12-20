// Claude-first wave 2 (WP-C5, WP-C6, WP-C12a) over HTTP with a fake worker: the work queue starts only from the owner's
// card (session + CSRF), its task is offered in the organization's conversation and claimed with that thread's lease;
// content tools follow the organization's consent (names: samples and maps only; samples: sheets and snippets, every one in
// the ledger); the profile is refused when a claim is uncited or cites what this organization never gave the agent, keeps
// agent-proposed names unconfirmed until the owner agrees, and closes the task; spend per thread, organization, task and
// day with no limit unless the owner sets one; limits pause the queue and lifting them resumes it; an attempt that ends
// without a result goes back to the queue; steps carry the task; local-model summaries need Samples; routing keeps the
// easy tier off until its gate passes. Plus the cost model, routing and the profile checks as units (the benchmark's
// recorded profile is the fixture).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFile } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { kindTokens } from '../src/agent-work.js';
import { refusals, citedRefs, createProfiles } from '../src/profiles.js';
import { validate } from '../src/schema.js';

const REPO = new URL('../../', import.meta.url).pathname;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'afs-work-'));
const VOL = path.join(tmp, 'vol');
const LIB = path.join(VOL, 'lib');
const DATA = path.join(tmp, 'data');
const PW = 'test-only-password-work';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const run = (cmd, args, opts) => new Promise((res) => execFile(cmd, args, opts, (err, stdout, stderr) => res({ code: err ? err.code ?? 1 : 0, stdout, stderr })));
const freePort = () => new Promise((r) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => r(port)); }); });
const tok = (n) => fs.readFileSync(path.join(DATA, 'server', 'secrets', `${n}.token`), 'utf8').trim();
const AG = (extra = {}) => ({ authorization: 'Bearer ' + tok('agent'), 'content-type': 'application/json', ...extra });
const RU = (extra = {}) => ({ authorization: 'Bearer ' + tok('runner'), 'content-type': 'application/json', ...extra });
const BATCH = 'b0123456789';
const NODE = 'n0a1b2c3d4e';
let server;
let base;
let log = '';
let fake;
const calls = [];

async function until(fn, ms = 12000, what = 'condition') {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    const v = await fn();
    if (v) return v;
    await sleep(100);
  }
  throw new Error(`timed out waiting for ${what}`);
}

before(async () => {
  for (const [p, data] of [['lib/Taxes/W2_2023.pdf', '%PDF-1.4'], ['lib/Phone/IMG_1.JPG', 'x'.repeat(4000)], ['lib/Phone/IMG_2.JPG', 'y'.repeat(4000)], ['lib/notes.txt', 'hello'],
    ['lib/Health/summary-me.txt', 'derived']]) {
    fs.mkdirSync(path.dirname(path.join(VOL, p)), { recursive: true });
    fs.writeFileSync(path.join(VOL, p), data);
  }
  fs.mkdirSync(DATA, { recursive: true });
  assert.equal((await run(process.execPath, [path.join(REPO, 'server/src/init.js')], { env: { PATH: process.env.PATH, DATA_ROOT: DATA } })).code, 0);
  fake = http.createServer((req, res) => {
    let b = '';
    req.on('data', (c) => (b += c));
    req.on('end', () => {
      const body = b ? JSON.parse(b) : null;
      calls.push({ method: req.method, url: req.url, body });
      res.setHeader('content-type', 'application/json');
      const send = (o, st = 200) => ((res.statusCode = st), res.end(JSON.stringify(o)));
      if (req.url === '/organize/analyze') return send({ run: { id: 1, folder: body.folder, status: 'queued' } }, 201);
      if (/^\/organize\/runs\/\d+\/decisions$/.test(req.url)) return send({ decisions: {} });
      if (req.url.startsWith('/organizers')) return send({ organizers: [] });
      if (req.url === '/agent/frame') return send({ org: body.org, items: 3, families: { document: 1, image: 2 }, strata: [{ id: 'document:Taxes:2023', items: 1 }], clusters: [], left_out: { protected: 0 } });
      if (req.url === '/agent/map') return send({ org: body.org, nodes: [{ id: NODE, path: 'lib/Taxes', files: 1, kinds: { document: 1 } }] });
      if (req.url === '/agent/samples') return send({ id: BATCH, org: body.org, purpose: body.purpose, created_at: 1, items: [{ n: 1, id: 17, family: 'document', name: 'W2_2023.pdf' }, { n: 2, id: 23, family: 'image', name: 'IMG_1.JPG' }] }, 201);
      if (req.url === `/agent/samples/${BATCH}/sheets`) {
        if (!['samples', 'deep'].includes(body.level)) return send({ error: 'names: no content for an agent' }, 403);
        return send({ batch: BATCH, sheets: [{ file: `${BATCH}-01.jpg`, jpeg: Buffer.from('JPEG').toString('base64'), w: 1408, h: 1140, first: 1, last: 1 }], items: [{ n: 1, batch_n: 2, id: 23, sensitive: false }],
          ledger: [{ derivative: 'sheet', file: `${BATCH}-01.jpg`, bytes: 4, tokens: 2140 }, { derivative: 'sheet_tile', sha1: 'a'.repeat(40), item: '#23', file: `${BATCH}-01.jpg` }], left_out: 0, grey: 0 });
      }
      if (req.url === '/agent/read') {
        if (body.ref === '#99') return send({ error: 'sensitive: no snippet for an agent' }, 403);
        return send({ id: 17, sha1: 'b'.repeat(40), card: 'type guess: tax.form\nidentifiers replaced: 1\n---\nForm W-2 [ID]', bytes: 40, tokens: 10 });
      }
      if (req.url === '/agent/evidence') {
        const mine = new Set([17, 23]);
        return send({ members: (body.ids ?? []).filter((x) => mine.has(x)), nodes: (body.nodes ?? []).filter((x) => x === NODE), batches: (body.batches ?? []).includes(BATCH) ? { [BATCH]: 2 } : {}, clusters: [] });
      }
      if (req.url === '/agent/preview') return send({ sheet: Buffer.from('JPEG').toString('base64'), snippet: 'type guess: unknown\n---\nhello' });
      if (req.url === '/agent/corrections') return send({ items: 50, corrections: 2, per_100: 4, by_facet: { doc_type: { n: 2, per_100: 4 } } });
      if (req.url === '/agent/results') return send({ review: { reviewed: 10, auto: 8, label: 1, ask: 1, sensitive: 0 }, audit: { checked: 100, right: 96, interval: [0.902, 0.984], line: '96 of 100 checked placements were right (90–98 %)' } });
      if (req.url === '/agent/drift') return send({ drift: { doc_type: { rate: 0.06, orgs: 2, demoted: true } } });
      if (req.url === '/agent/left') return send({ units: [{ name: 'tasks-app', path: '/x/tasks-app', kind: 'project' }], n_units: 1, protected: 2, local_only: 0, app_owned: 0, sensitive: [{ name: 'passport.pdf', folder: 'Docs', why: 'a passport' }], n_sensitive: 1 });
      if (req.url === '/agent/rules/propose') return send({ rule: { id: 'r0123456789', state: 'proposed', name: body.rule.name, sets: body.rule.sets }, simulation: { matched: 3, changes: 2, items: 9, precision: null, n_labelled: 0, examples: [] }, question: { id: 5 } }, 201);
      if (req.url.startsWith('/rules2?')) return send({ rules: [{ id: 'r0123456789', state: 'proposed', name: 'Letters from Acme', sets: { entity: 'Acme' }, org: body?.org ?? null }] });
      if (/^\/rules2\/r0123456789\/(approve|forget)$/.test(req.url)) return send({ rule: { id: 'r0123456789', state: req.url.endsWith('approve') ? 'on' : 'forgotten' }, written: 3, removed: 3 });
      send({});
    });
  }).listen(0, '127.0.0.1');
  await new Promise((r) => fake.once('listening', r));
  const port = await freePort();
  server = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', path.join(REPO, 'server/src/index.js')], {
    env: { PATH: process.env.PATH, DATA_DIR: path.join(DATA, 'server'), AFS_VOLUMES: VOL, AFS_WRITABLE_VOLUMES: VOL, AFS_VOLUME_MODE: 'folders', AFS_RECYCLE: 'volume',
      PORT: String(port), CRAWL_TIME: '04:44', AFS_PASSWORD: PW, WORKER_URL: `http://127.0.0.1:${fake.address().port}` },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  server.stdout.on('data', (d) => (log += d));
  server.stderr.on('data', (d) => (log += d));
  base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 100 && !(await fetch(base + '/api/health').catch(() => null)); i++) await sleep(100);
});
after(async () => {
  server?.kill();
  fake?.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

async function session() {
  const r = await fetch(base + '/api/auth/login', { method: 'POST', headers: { 'content-type': 'application/json', Origin: base }, body: JSON.stringify({ password: PW }) });
  const cookie = r.headers.get('set-cookie').split(';')[0];
  const { csrf } = await (await fetch(base + '/api/auth/status', { headers: { cookie } })).json();
  return { cookie, Origin: base, 'content-type': 'application/json', 'x-afs-csrf': csrf };
}
const call = async (h, method, p, body) => {
  const r = await fetch(base + p, { method, headers: h, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, body: await r.json().catch(() => null) };
};
const PROFILE = () => ({
  summary: 'A small household archive: tax forms and phone photos.',
  people: [{ id: 'p1', label: 'Alex', evidence: ['doc:17'], source: 'agent' }, { id: 'p2', label: 'Maya', role: 'child', evidence: [`img:${BATCH}#2`], source: 'agent' }],
  entities: [{ id: 'e:acme', type: 'employer', name: 'Acme', aliases: ['Acme Corp'], domain: 'Work', evidence: ['doc:17'] }],
  sensitive_zones: [{ node: NODE, why: 'tax forms', count: 1 }],
  observations: [{ text: 'Phone photos sit next to the tax forms.', evidence: [`sheet:${BATCH}#1`, `folder:${NODE}`] }],
});

// ------------------------------------------------------------------ units

test('the cost model: content tokens only at Samples, more for deeper tiers (CLAUDE-ENGINE.md §5.1)', () => {
  const c = { images: 70000, documents: 20000, other: 10000 };
  const names = kindTokens(c, 'thorough', 'names');
  const samp = kindTokens(c, 'thorough', 'samples');
  assert.equal(names.profile.images, 0, 'no thumbnails at Names');
  assert.equal(samp.profile.images, 20 * 48, 'thorough reads 20 profile sheets');
  assert.ok(kindTokens(c, 'deep', 'samples').review.tokens > samp.review.tokens);
  assert.ok(kindTokens(c, 'quick', 'samples').profile.tokens < samp.profile.tokens);
});

test('the profile check: the benchmark\'s recorded profile is accepted with its evidence, refused without it', () => {
  const fx = JSON.parse(fs.readFileSync(path.join(REPO, 'worker/tests/bench/agent/profile.v1.json'), 'utf8'));
  assert.deepEqual(validate('profile.v1.json', fx), []);
  const refs = citedRefs(fx);
  assert.deepEqual(refs.ids.sort((a, b) => a - b), [1, 13, 17, 23]);
  const known = { items: new Set([1, 13, 17, 23]), sheets: new Set([1]), sheetBatches: new Set(), batches: new Map(), nodes: new Set(['n-health']), clusters: new Set(), answers: new Set(), notes: new Set() };
  // The fixture's sensitive zone cites a node "n-health" (not a map id): refused until it cites one.
  const errs = refusals(fx, known);
  assert.ok(errs.every((e) => /sensitive_zones/.test(e.message)), JSON.stringify(errs));
  const fixed = { ...fx, sensitive_zones: [{ node: 'n0a1b2c3d4e', why: 'lab reports', count: 4 }] };
  assert.deepEqual(refusals(fixed, { ...known, nodes: new Set(['n0a1b2c3d4e']) }), []);
  const empty = { items: new Set(), sheets: new Set(), sheetBatches: new Set(), batches: new Map(), nodes: new Set(), clusters: new Set(), answers: new Set(), notes: new Set() };
  assert.ok(refusals(fixed, empty).length >= 6, 'nothing was given to the agent: every citation is refused');
  const uncited = structuredClone(fixed);
  delete uncited.people[1].evidence;
  assert.ok(refusals(uncited, known).some((e) => e.code === 'schema' && /evidence: required/.test(e.message)), 'an uncited person is refused');
  assert.ok(refusals({ ...fixed, observations: [{ text: 'x', evidence: ['face:c3'] }] }, known).some((e) => /face clusters/.test(e.message)));
});

test('the library-wide store: agent names stay unconfirmed; the owner\'s confirmation and removal stick', () => {
  const conn = new DatabaseSync(':memory:');
  conn.exec(fs.readFileSync(new URL('../migrations/011_agent_work.sql', import.meta.url), 'utf8'));
  const p = createProfiles(conn);
  const m1 = p.merge('o0123456789ab', PROFILE());
  assert.ok(m1.profile.people.every((x) => x.confirm === true));
  p.store('o0123456789ab', m1.profile, { author: 'runner' });
  assert.equal(p.library().people.length, 2);
  p.correct('o0123456789ab', { target: 'person', id: 'p2', action: 'confirm' });
  p.correct('o0123456789ab', { target: 'entity', id: 'e:acme', action: 'remove' });
  const m2 = p.merge('o0123456789ac', PROFILE());
  assert.equal(m2.profile.people.find((x) => x.label === 'Maya').confirm, false, 'a second organization starts knowing Maya');
  assert.equal(m2.profile.entities.length, 0, 'a removed entity is not proposed again');
  assert.match(m2.dropped.join(' '), /Acme/);
  assert.equal(p.latest('o0123456789ab').author, 'owner');
});

// ------------------------------------------------------------------ over HTTP

let ORG;
let TASK;
let THREAD;
test('nothing starts without the owner: the queue is empty, and a start needs a session and the card', async () => {
  const h = await session();
  const o = await call(h, 'POST', '/api/v1/organizations', { folders: [LIB], lens: 'files' });
  assert.ok([200, 201].includes(o.status), JSON.stringify(o.body));
  ORG = o.body.organization.id;
  const v = await call(h, 'GET', `/api/v1/organizations/${ORG}/tasks`);
  assert.equal(v.status, 200);
  assert.equal(v.body.queue, null);
  assert.deepEqual(v.body.tasks, []);
  assert.equal(v.body.kinds.profile.available, true);
  assert.equal(v.body.kinds.review.available, true, 'wave 3: structure, label, review and audit are available');
  assert.equal(v.body.kinds.narrative.available, true, 'wave 4: the narrative (afs-explain)');
  assert.equal(v.body.limits.organization, null, 'no money limit by default');
  assert.equal(v.body.limits.day, null);
  assert.equal(v.body.limits.run, null);
  assert.ok(v.body.estimates.by_depth.thorough.all.tokens_in > 0, 'the estimate is always there');
  assert.equal(v.body.routing.tiers.find((t) => t.tier === 'easy').on, false, 'the easy tier is off until its gate passes');
  assert.equal(v.body.routing.kinds.review, 'normal');
  assert.equal(v.body.routing.kinds.profile, 'normal');
  assert.equal((await fetch(`${base}/api/v1/organizations/${ORG}/tasks`, { method: 'POST', headers: { ...h, 'x-afs-csrf': 'nope' }, body: JSON.stringify({ depth: 'thorough', confirm: true }) })).status, 403);
  assert.equal((await fetch(`${base}/api/v1/organizations/${ORG}/tasks`, { method: 'POST', headers: AG(), body: JSON.stringify({ depth: 'thorough', confirm: true }) })).status, 403, 'an agent cannot start it');
  assert.equal((await call(h, 'POST', `/api/v1/organizations/${ORG}/tasks`, { depth: 'thorough' })).status, 400, 'the card\'s confirmation is required');
  const r = await fetch(base + '/api/v1/agent/runner', { headers: AG() });
  const rj = await r.json();
  assert.equal(rj.max_usd_run, null, 'no per-run money cap by default');
  assert.equal(rj.max_usd_day, null, 'no daily money cap by default');
  assert.equal(rj.max_turns, 40, 'the turn cap stays');
});

test('content follows consent: at Names a sample and the map, never a sheet or a snippet', async () => {
  const s = await call(AG(), 'POST', `/api/v1/agent/organizations/${ORG}/samples`, { purpose: 'profile' });
  assert.equal(s.status, 201);
  assert.equal(s.body.sample.id, BATCH);
  assert.equal((await call(AG(), 'GET', `/api/v1/agent/organizations/${ORG}/map`)).status, 200);
  const sh = await call(AG(), 'GET', `/api/v1/agent/organizations/${ORG}/samples/${BATCH}/sheets`);
  assert.equal(sh.status, 403);
  assert.equal(sh.body.code, 'consent_needed');
  const rd = await call(AG(), 'GET', `/api/v1/agent/read?ref=%2317&org=${ORG}`);
  assert.equal(rd.status, 403);
  assert.equal(rd.body.needed, 'samples');
  const out = await call(AG(), 'GET', `/api/v1/agent/read?ref=${encodeURIComponent(path.join(LIB, 'notes.txt'))}`);
  assert.equal(out.status, 403, 'outside an organization the place decides: Names');
  assert.ok(!calls.some((c) => c.url === '/agent/read' || /\/sheets$/.test(c.url)), 'the worker was never asked for content');
});

test('the owner starts it: the profile task is offered in the organization\'s conversation and claimed with its lease', async () => {
  const h = await session();
  const v = await call(h, 'POST', `/api/v1/organizations/${ORG}/tasks`, { depth: 'thorough', confirm: true });
  assert.equal(v.status, 200, JSON.stringify(v.body));
  assert.equal(v.body.queue.depth, 'thorough');
  const t = v.body.tasks.find((x) => x.kind === 'profile');
  assert.ok(t);
  assert.equal(t.state, 'offered');
  assert.equal(t.tier, 'normal');
  assert.deepEqual(t.route, { provider: 'claude-code', model: 'sonnet', tier: 'normal' });
  assert.deepEqual(validate('agent-task.v1.json', t), [], 'a task is an agent-task.v1 row');
  TASK = t.id;
  THREAD = t.thread;
  const th = await call(h, 'GET', `/api/v1/threads/${THREAD}`);
  const msg = th.body.messages.at(-1);
  assert.deepEqual([msg.role, msg.action.type, msg.action.task, msg.action.organization, msg.action.kind], ['user', 'agent_task', TASK, ORG, 'profile']);
  const org = await call(h, 'GET', `/api/v1/organizations/${ORG}`);
  assert.match(org.body.organization.claude.line, /build the library profile/i);
  assert.equal((await call(AG(), 'POST', `/api/v1/agent/tasks/${TASK}/claim`, {})).status, 200, 'an interactive session claims it like a thread');
  const lease = (await call(RU(), 'POST', '/api/v1/agent/leases', { thread_id: THREAD, agent_id: 'runner-test' }));
  assert.equal(lease.status, 409, 'the interactive session holds the thread now');
  assert.equal((await call(AG(), 'POST', `/api/v1/agent/leases/${THREAD}/release`, {})).status, 200);
  const l = (await call(RU(), 'POST', '/api/v1/agent/leases', { thread_id: THREAD, agent_id: 'runner-test' })).body.lease;
  const c = await call(RU({ 'x-afs-lease': String(l.token), 'x-afs-agent': 'runner-test' }), 'POST', `/api/v1/agent/tasks/${TASK}/claim`, { provider: 'claude-code', model: 'sonnet', tier: 'normal' });
  assert.equal(c.status, 200, JSON.stringify(c.body));
  assert.equal(c.body.task.state, 'claimed');
  assert.equal(c.body.skill, 'afs-understand-library');
  assert.equal(c.body.consent.level, 'names');
  assert.ok(c.body.steps.some((s) => s.includes(`afs org profile ${ORG}`)));
  RUN_LEASE = l.token;
});
let RUN_LEASE;

test('at Samples: sheets and snippets, each in the ledger with the task; the preview is the owner\'s only', async () => {
  const h = await session();
  assert.equal((await call(h, 'PUT', `/api/v1/organizations/${ORG}/consent`, { level: 'samples' })).status, 200);
  const hdr = RU({ 'x-afs-task': TASK, 'x-afs-run': 'run-1', 'x-afs-lease': String(RUN_LEASE) });
  const sh = await call(hdr, 'GET', `/api/v1/agent/organizations/${ORG}/samples/${BATCH}/sheets`);
  assert.equal(sh.status, 200, JSON.stringify(sh.body));
  assert.equal(sh.body.sheets.length, 1);
  assert.equal(sh.body.ledger, undefined, 'the ledger rows stay on the server');
  const rd = await call(hdr, 'GET', `/api/v1/agent/read?ref=%2317&org=${ORG}&pages=1-1`);
  assert.equal(rd.status, 200);
  assert.match(rd.body.card, /\[ID\]/);
  assert.equal(rd.body.file, 'snippet-17.txt');
  assert.equal((await call(hdr, 'GET', `/api/v1/agent/read?ref=%2399&org=${ORG}`)).status, 403, 'a sensitive item is refused by the worker\'s gate');
  const led = await call(h, 'GET', `/api/v1/organizations/${ORG}/ledger`);
  const rows = led.body.rows.filter((r) => ['sheet', 'sheet_tile', 'snippet'].includes(r.derivative));
  assert.equal(rows.length, 3);
  assert.ok(rows.every((r) => r.task === TASK && r.run === 'run-1' && r.consent_level === 'samples' && r.agent === 'claude-code'), JSON.stringify(rows));
  assert.match(led.body.summary.line, /1 thumbnail, 1 redacted snippet, 0 originals/);
  const pv = await call(h, 'GET', `/api/v1/organizations/${ORG}/consent/preview`);
  assert.equal(pv.status, 200);
  assert.ok(pv.body.preview.sheet);
  assert.equal((await call(AG(), 'GET', `/api/v1/organizations/${ORG}/consent/preview`)).status, 403);
  assert.equal((await call(h, 'GET', `/api/v1/organizations/${ORG}/ledger`)).body.rows.length, led.body.rows.length, 'the preview is not in the ledger');
});

test('the profile: refused when uncited or citing what was never given; accepted with evidence; the task is done', async () => {
  const hdr = RU({ 'x-afs-task': TASK, 'x-afs-lease': String(RUN_LEASE) });
  const bad = PROFILE();
  bad.people[0].evidence = ['doc:999'];
  bad.entities[0].evidence = ['owner:said'];
  const r1 = await call(hdr, 'PUT', `/api/v1/agent/organizations/${ORG}/profile`, { profile: bad, task: TASK });
  assert.equal(r1.status, 400);
  assert.equal(r1.body.code, 'refused');
  assert.ok(r1.body.refusals.some((e) => /doc:999/.test(e.message)));
  assert.ok(r1.body.refusals.some((e) => /unknown evidence kind owner/.test(e.message)));
  const none = PROFILE();
  delete none.people[0].evidence;
  assert.equal((await call(hdr, 'PUT', `/api/v1/agent/organizations/${ORG}/profile`, { profile: none })).status, 400, 'an uncited claim is refused');
  const own = PROFILE();
  own.people[0].source = 'owner';
  const ok = await call(hdr, 'PUT', `/api/v1/agent/organizations/${ORG}/profile`, { profile: own, task: TASK });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal(ok.body.rev, 1);
  assert.match(ok.body.notes.join(' '), /Alex: kept as the agent's/);
  assert.deepEqual(ok.body.to_confirm.sort(), ['Acme', 'Alex', 'Maya']);
  // WP-C10: the people to confirm become questions at the organization's Clarify, with what Claude cited as evidence.
  await until(() => calls.filter((c) => c.url === '/questions/profile').length >= 2, 5000, 'the profile questions');
  const pq = calls.filter((c) => c.url === '/questions/profile');
  assert.deepEqual(pq.map((c) => c.body.id).sort(), ['p1', 'p2']);
  assert.ok(pq.every((c) => c.body.org === ORG && c.body.target === 'person' && c.body.organizer === 'files' && c.body.run_id === 1));
  assert.ok(calls.some((c) => c.url === '/agent/items/describe' && c.body.refs.includes('#17')), 'doc:17 is the evidence of Alex');
  const h = await session();
  const v = await call(h, 'GET', `/api/v1/organizations/${ORG}/tasks`);
  const t = v.body.tasks.find((x) => x.id === TASK);
  assert.equal(t.state, 'done');
  assert.deepEqual(t.result, { profile_rev: 1, summary: PROFILE().summary });
  const p = await call(h, 'GET', `/api/v1/organizations/${ORG}/profile`);
  assert.deepEqual(p.body.profile.model, { provider: 'claude-code', model: 'sonnet', tier: 'normal' }, 'the route that made it, not the agent\'s word');
  assert.ok(p.body.profile.profile.people.every((x) => x.confirm === true));
  const c = await call(h, 'POST', `/api/v1/organizations/${ORG}/profile/correct`, { target: 'person', id: 'p2', action: 'confirm' });
  assert.equal(c.status, 200);
  assert.equal(c.body.profile.rev, 2);
  assert.equal(c.body.library.people.find((x) => x.label === 'Maya').confirmed, true);
  assert.equal((await call(AG(), 'POST', `/api/v1/organizations/${ORG}/profile/correct`, { target: 'person', id: 'p2', action: 'remove' })).status, 403, 'corrections are the owner\'s');
  // The owner's answer to a profile question (the worker posts it with its token) corrects the profile too.
  const wt = { 'x-afs-token': tok('worker'), 'content-type': 'application/json' };
  const pa = await call(wt, 'POST', '/api/v1/internal/profile-answers', { org: ORG, target: 'person', id: 'p1', action: 'rename', label: 'Alex R.' });
  assert.equal(pa.status, 200, JSON.stringify(pa.body));
  assert.equal(pa.body.rev, 3);
  assert.equal((await call(AG(), 'POST', '/api/v1/internal/profile-answers', { org: ORG, target: 'person', id: 'p1', action: 'remove' })).status, 403, 'only the worker posts answers');
  const lib = await call(h, 'GET', '/api/v1/library');
  assert.ok(lib.body.people.some((x) => x.label === 'Alex R.' && x.confirmed));
});

test('the narrative (WP-C11): refused when it cites what was never given; kept and shown; rules are proposed, never applied by an agent', async () => {
  const hdr = RU({ 'x-afs-lease': String(RUN_LEASE) });
  const bad = { summary: { text: 'Tax forms by year.', cites: ['doc:999', 'folder:n9999999999'] }, folders: [{ node: 'Taxes', text: 'W-2s.', cites: ['shrug:1'] }] };
  const r1 = await call(hdr, 'PUT', `/api/v1/agent/organizations/${ORG}/narrative`, { narrative: bad });
  assert.equal(r1.status, 400);
  assert.equal(r1.body.code, 'refused');
  assert.ok(r1.body.refusals.some((e) => /#999/.test(e.message)));
  assert.ok(r1.body.refusals.some((e) => /n9999999999/.test(e.message)));
  assert.ok(r1.body.refusals.some((e) => /shrug:1/.test(e.message)));
  const good = { summary: { text: 'Tax forms by tax year; phone photos by event.', cites: ['doc:17', `folder:${NODE}`] }, folders: [{ node: 'Taxes/2023', text: 'The 2023 W-2.', cites: ['doc:17'] }],
    left_in_place: ['Nothing.'], assumed: ['Screenshots of photos go with the photos.'] };
  const r2 = await call(hdr, 'PUT', `/api/v1/agent/organizations/${ORG}/narrative`, { narrative: good });
  assert.equal(r2.status, 200, JSON.stringify(r2.body));
  const h = await session();
  const v = await call(h, 'GET', `/api/v1/organizations/${ORG}/narrative`);
  assert.equal(v.body.narrative.narrative.summary.text, good.summary.text);
  assert.equal(v.body.narrative.author, 'runner');
  // Rules: an agent proposes (asked at Clarify), only the owner turns one on.
  const rule = { id: 'new', kind: 'filing', name: 'Letters from Acme', locations: [], enabled: false, provenance: { source: 'agent', explicit: false }, version: 2, matcher: { glob: 'acme-*' }, sets: { entity: 'Acme' } };
  const p = await call(AG(), 'POST', `/api/v1/agent/organizations/${ORG}/rules`, { rule });
  assert.equal(p.status, 201, JSON.stringify(p.body));
  const sent = calls.filter((c) => c.url === '/agent/rules/propose').at(-1).body;
  assert.equal(sent.org, ORG);
  assert.equal(sent.where.organizer, 'files', 'asked at the organization\'s Clarify');
  assert.equal((await call(AG(), 'POST', '/api/v1/rules2/r0123456789/approve', {})).status, 403, 'an agent never turns a rule on');
  assert.equal((await call(h, 'POST', '/api/v1/rules2/r0123456789/approve', { org: ORG })).body.rule.state, 'on');
  assert.deepEqual(calls.filter((c) => c.url === '/rules2/r0123456789/approve').at(-1).body.folders, [LIB]);
  assert.equal((await call(h, 'POST', '/api/v1/rules2/r0123456789/forget', {})).body.rule.state, 'forgotten');
  // A second organization starts with the first one's people and entities (the library is the owner's, WP-C11).
  fs.mkdirSync(path.join(VOL, 'lib3'), { recursive: true });
  fs.writeFileSync(path.join(VOL, 'lib3', 'a.txt'), 'a');
  const o2 = (await call(h, 'POST', '/api/v1/organizations', { folders: [path.join(VOL, 'lib3')], lens: 'files' })).body.organization;
  const p2 = await call(AG(), 'GET', `/api/v1/agent/organizations/${o2.id}/profile`);
  assert.equal(p2.body.profile, null, 'nothing learned about this library yet');
  assert.ok(p2.body.library.people.some((x) => x.label === 'Maya' && x.confirmed), 'but it knows who Maya is');
  assert.ok(p2.body.library.entities.some((x) => x.name === 'Acme'), 'and Acme');
});

test('how it went (WP-C13b): corrections per 100, the audit, questions, revisions, cost, drift; left in place is the owner\'s', async () => {
  const h = await session();
  const r = await call(h, 'GET', `/api/v1/organizations/${ORG}/metrics`);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const m = r.body.metrics;
  assert.equal(m.corrections.per_100, 4);
  assert.equal(m.audit.right, 96);
  assert.deepEqual(m.drift, [{ facet: 'doc_type', rate: 0.06, orgs: 2, demoted: true }]);
  assert.match(m.line, /audit 96\/100 · 4 corrections per 100/);
  const sent = calls.filter((c) => c.url === '/agent/drift').at(-1).body;
  assert.ok(sent.orgs.length >= 1 && sent.orgs.length <= 2, 'the last two organizations');
  const l = await call(h, 'GET', `/api/v1/organizations/${ORG}/left`);
  assert.equal(l.body.left.n_sensitive, 1);
  assert.equal((await call(AG(), 'GET', `/api/v1/organizations/${ORG}/left`)).status, 403, 'the names of sensitive items are the owner\'s');
  assert.equal((await call(AG(), 'GET', `/api/v1/agent/organizations/${ORG}/metrics`)).status, 200);
});

test('spend: per thread, organization, task and day; no limit by default; a limit pauses, lifting it resumes', async () => {
  const h = await session();
  const sp = await call(RU(), 'POST', '/api/v1/agent/runner/spend', { thread_id: THREAD, org: ORG, task: TASK, backend: 'claude-code', model: 'sonnet', tier: 'normal', usd: 0.12, tokens_in: 4000, tokens_out: 600, billing: 'subscription' });
  assert.equal(sp.status, 200, JSON.stringify(sp.body));
  assert.equal((await call(AG(), 'POST', '/api/v1/agent/runner/spend', { backend: 'claude-code', usd: 1 })).status, 403, 'only the runner reports spend');
  const ts = await call(h, 'GET', `/api/v1/threads/${THREAD}/spend`);
  assert.equal(ts.body.spend.spent.usd, 0.12);
  assert.equal(ts.body.spend.api_equivalent, true, 'a subscription: API-equivalent amounts');
  assert.equal(ts.body.spend.limit, null);
  assert.deepEqual(validate('spend.v1.json', ts.body.spend), []);
  const os_ = await call(h, 'GET', `/api/v1/organizations/${ORG}/spend`);
  assert.equal(os_.body.spend.spent.usd, 0.12);
  assert.equal(os_.body.spend.by_tier.normal.usd, 0.12);
  assert.deepEqual(validate('spend.v1.json', os_.body.spend), []);
  const day = await call(h, 'GET', '/api/v1/spend');
  assert.equal(day.body.spend.spent.usd, 0.12);
  assert.equal(day.body.limits.day, null);
  // A limit the owner sets (lower than spent): a new start waits; removing it resumes the queue.
  assert.equal((await call(h, 'PUT', `/api/v1/organizations/${ORG}/budget`, { limit_usd: 0.1 })).status, 200);
  // (wave 3: the thorough start queued the structure task after the profile; it was offered when the profile closed)
  assert.ok((await call(h, 'GET', `/api/v1/organizations/${ORG}/tasks`)).body.tasks.some((x) => x.kind === 'structure' && x.state === 'offered'));
  assert.equal((await call(h, 'POST', `/api/v1/organizations/${ORG}/tasks/control`, { action: 'cancel' })).status, 200);
  const st = await call(h, 'POST', `/api/v1/organizations/${ORG}/tasks`, { depth: 'quick', confirm: true });
  const q = st.body.tasks.find((x) => x.depth === 'quick' && x.kind === 'profile');
  assert.equal(q.state, 'paused');
  assert.match(q.waiting, /limit \(\$0\.1\) is spent/);
  assert.match((await call(h, 'GET', `/api/v1/organizations/${ORG}`)).body.organization.claude.line, /waiting: this organization's limit/);
  await call(h, 'PUT', `/api/v1/organizations/${ORG}/budget`, { limit_usd: null });
  const v = await call(h, 'GET', `/api/v1/organizations/${ORG}/tasks`);
  assert.equal(v.body.tasks.find((x) => x.id === q.id).state, 'offered', 'lifting the limit offers it again');
  assert.equal((await call(h, 'PUT', '/api/v1/settings/agent.runner.max_usd_day', { value: 0.05 })).status, 200);
  assert.equal((await call(h, 'GET', '/api/v1/spend')).body.limits.day, 0.05);
  assert.equal((await call(h, 'PUT', '/api/v1/settings/agent.runner.max_usd_day', { value: null })).status, 200);
  assert.equal((await call(h, 'GET', '/api/v1/spend')).body.limits.day, null, 'back to no limit');
});

test('an attempt that ends without its result goes back to the queue (and pauses before the next offer)', async () => {
  const h = await session();
  const v = await call(h, 'GET', `/api/v1/organizations/${ORG}/tasks`);
  const t = v.body.tasks.find((x) => x.state === 'offered');
  // The first run replied and freed its lease (the runner does that when it finishes).
  assert.equal((await call(RU({ 'x-afs-lease': String(RUN_LEASE) }), 'POST', `/api/v1/agent/leases/${t.thread}/release`, {})).status, 200);
  const l = (await call(RU(), 'POST', '/api/v1/agent/leases', { thread_id: t.thread, agent_id: 'runner-2' })).body.lease;
  const hdr = RU({ 'x-afs-lease': String(l.token), 'x-afs-agent': 'runner-2' });
  assert.equal((await call(hdr, 'POST', `/api/v1/agent/tasks/${t.id}/claim`, {})).status, 200);
  const st = await call(hdr, 'POST', '/api/v1/agent/runner/steps', { task: t.id, backend: 'claude-code', model: 'sonnet', tier: 'normal', steps: [{ kind: 'tool', title: 'Making contact sheets', tool: 'afs org sheet' }] });
  assert.equal(st.status, 200);
  assert.equal(st.body.thread_id, t.thread);
  const steps = (await call(h, 'GET', `/api/v1/threads/${t.thread}/steps`)).body.steps;
  assert.equal(steps.at(-1).task, t.id);
  assert.equal(steps.at(-1).org, ORG);
  assert.deepEqual(validate('agent-step.v1.json', steps.at(-1)), []);
  const f = await call(hdr, 'POST', `/api/v1/agent/tasks/${t.id}/finish`, { ok: false, reason: 'timed out after 15 min' });
  assert.equal(f.status, 200);
  assert.equal(f.body.task.state, 'pending');
  assert.equal(f.body.task.attempts, 1);
  assert.match(f.body.task.reason, /timed out/);
  const after = (await call(h, 'GET', `/api/v1/organizations/${ORG}/tasks`)).body.tasks.find((x) => x.id === t.id);
  assert.equal(after.steps, 1, 'the task counts its steps');
  assert.match(after.waiting, /trying again/);
  assert.equal((await call(h, 'POST', `/api/v1/organizations/${ORG}/tasks/control`, { action: 'cancel' })).body.queue.state, 'cancelled');
});

test('Local only: no work queue, no frame, no sample', async () => {
  const h = await session();
  assert.equal((await call(h, 'PUT', `/api/v1/organizations/${ORG}/consent`, { level: 'local_only' })).status, 200);
  const st = await call(h, 'POST', `/api/v1/organizations/${ORG}/tasks`, { depth: 'thorough', confirm: true });
  assert.equal(st.status, 409);
  assert.equal(st.body.code, 'local_only');
  assert.equal((await call(AG(), 'POST', `/api/v1/agent/organizations/${ORG}/samples`, { purpose: 'profile' })).status, 403);
  assert.equal((await call(AG(), 'GET', `/api/v1/agent/organizations/${ORG}/frame`)).status, 403);
  await call(h, 'PUT', `/api/v1/organizations/${ORG}/consent`, { level: 'names' });
});

test('local-model summaries are derived from content: an agent reads them only at Samples', async () => {
  const h = await session();
  const p = path.join(LIB, 'Health', 'summary-me.txt');
  const w = await fetch(base + '/api/v1/internal/annotations', { method: 'POST', headers: { 'x-afs-token': tok('worker'), 'content-type': 'application/json' },
    body: JSON.stringify({ path: p, kind: 'summary', key: 'summary', title: 'Lab results for Maya: hemoglobin normal', body: 'x', author: 'local-model:gemma4' }) });
  assert.equal(w.status, 201);
  const at = async (q = '') => (await call(AG(), 'GET', `/api/v1/agent/annotations?path=${encodeURIComponent(p)}${q}`)).body.annotations[0];
  const hidden = await at();
  assert.match(hidden.title, /withheld/);
  assert.equal(hidden.withheld.needs, 'samples');
  assert.match((await call(h, 'GET', `/api/v1/annotations?path=${encodeURIComponent(p)}`)).body.annotations[0].title, /hemoglobin/, 'the owner sees it');
  await call(h, 'PUT', `/api/v1/organizations/${ORG}/consent`, { level: 'samples' });
  assert.match((await at(`&org=${ORG}`)).title, /hemoglobin/, 'inside an organization at Samples it is shown');
  assert.match((await at()).title, /withheld/, 'outside it, the place (Names) decides');
  await call(h, 'PUT', `/api/v1/organizations/${ORG}/consent`, { level: 'names' });
});

// The coordinator's rule: agent tasks are the background runner's. An interactive listener without --agent-tasks never
// receives one (so it never claims its lease); with ?agent_tasks=1 it gets it first, as any request.
async function stream(headers, q) {
  const ctrl = new AbortController();
  const r = await fetch(`${base}/api/v1/agent/stream?${q}`, { headers, signal: ctrl.signal });
  const lines = [];
  (async () => {
    const dec = new TextDecoder();
    let buf = '';
    try {
      for await (const c of r.body) {
        buf += dec.decode(c, { stream: true });
        let i;
        while ((i = buf.indexOf('\n')) >= 0) {
          const l = buf.slice(0, i).trim();
          buf = buf.slice(i + 1);
          if (l) lines.push(JSON.parse(l));
        }
      }
    } catch {}
  })();
  return { lines, close: () => ctrl.abort() };
}
test('agent tasks go to the runner, not to an interactive session unless it opted in (--agent-tasks)', async () => {
  const h = await session();
  fs.mkdirSync(path.join(VOL, 'lib2'), { recursive: true });
  fs.writeFileSync(path.join(VOL, 'lib2', 'a.txt'), 'x');
  const o = (await call(h, 'POST', '/api/v1/organizations', { folders: [path.join(VOL, 'lib2')], lens: 'files' })).body.organization;
  const inter = await stream(AG(), 'mode=interactive&agent=int-plain');
  const runner = await stream(RU(), 'mode=runner&agent=runner-x');
  await sleep(300);
  const tasksMsgs = (s) => s.lines.filter((l) => l.type === 'message' && l.message?.action?.type === 'agent_task' && l.message.action.organization === o.id);
  await call(h, 'POST', `/api/v1/organizations/${o.id}/tasks`, { depth: 'quick', confirm: true });
  await until(() => tasksMsgs(runner).length === 1, 5000, 'the runner to get the task');
  assert.equal(tasksMsgs(inter).length, 0, 'the plain interactive listener never sees it');
  assert.equal(tasksMsgs(runner)[0].offer.mode, 'runner');
  // A chat message still goes to the interactive session first.
  const t = (await call(h, 'POST', '/api/v1/threads', { text: 'hello', action: { type: 'chat' } })).body.thread;
  await until(() => inter.lines.some((l) => l.type === 'message' && l.message.thread_id === t.id), 5000, 'the chat line');
  assert.ok(!runner.lines.some((l) => l.type === 'message' && l.message.thread_id === t.id), 'chat stays interactive-first');
  inter.close();
  runner.close();
  await call(h, 'POST', `/api/v1/organizations/${o.id}/tasks/control`, { action: 'cancel' });
  // Opted in: the interactive session gets the next task first.
  const opt = await stream(AG(), 'mode=interactive&agent=int-tasks&agent_tasks=1');
  await sleep(300);
  await call(h, 'POST', `/api/v1/organizations/${o.id}/tasks`, { depth: 'thorough', confirm: true });
  await until(() => tasksMsgs(opt).length >= 1, 5000, 'the opted-in session to get the task');
  assert.equal(tasksMsgs(opt).at(-1).offer.mode, 'interactive');
  opt.close();
});
