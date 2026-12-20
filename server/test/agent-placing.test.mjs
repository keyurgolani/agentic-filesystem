// Claude-first wave 3 (WP-C7, WP-C8, WP-C9) over HTTP with a fake worker: a thorough start queues the structure, label,
// review and audit tasks after the profile; the ones that look at items wait at Names while the next goes ahead; the
// structure task closes on a valid recipe.v1 (an invalid one is refused) and the owner's choice needs the session; labels,
// review and audit batches and verdicts need Samples; a review that leaves part of the band queues another; a blind audit
// reports its score; the owner's card reads what the reviews changed. The library's confirmed names reach the worker.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFile } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

const REPO = new URL('../../', import.meta.url).pathname;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'afs-placing-'));
const VOL = path.join(tmp, 'vol');
const LIB = path.join(VOL, 'lib');
const DATA = path.join(tmp, 'data');
const PW = 'test-only-password-placing';
const BATCH = 'b0123456789';
const AUDIT = 'b9876543210';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const run = (cmd, args, opts) => new Promise((res) => execFile(cmd, args, opts, (err, stdout, stderr) => res({ code: err ? err.code ?? 1 : 0, stdout, stderr })));
const freePort = () => new Promise((r) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => r(port)); }); });
const tok = (n) => fs.readFileSync(path.join(DATA, 'server', 'secrets', `${n}.token`), 'utf8').trim();
const AG = (extra = {}) => ({ authorization: 'Bearer ' + tok('agent'), 'content-type': 'application/json', ...extra });
let server;
let base;
let fake;
const calls = [];
const RECIPE = {
  recipe: 'household-v1', why: 'Statements from three banks and payslips from two employers.', top: 'family', evidence: ['folder:n0a1b2c3d4e'],
  families: { document: { levels: [{ facet: 'domain' }, { facet: 'entity', min_group: 3 }, { facet: 'period', granularity: 'year', only_if_over: 25 }] } },
  limits: { max_depth: 4, top_breadth: [3, 12], split_over: 25, min_folder: 3 }, existing: { mode: 'extend' }, units: { move_whole: 'ask' },
};

before(async () => {
  for (const [p, data] of [['lib/Downloads/statement.pdf', '%PDF-1.4'], ['lib/Phone/IMG_1.PNG', 'x'.repeat(4000)]]) {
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
      if (req.url === '/agent/difficulty') return send({ agreement: 0.4, margin: 0.03, review: 80 });
      if (req.url === '/agent/structure') return body.recipe ? send({ recipe: body.recipe, tree: { count: 2, children: [] }, stats: { placed: 2 }, warnings: [], anchors: [], samples: ['Documents/Finance'] })
        : send({ patterns: [{ id: 'P3', fit: 0.7 }], recipes: [{ id: 'household-v1', recipe: RECIPE, default: true }], items: 2 });
      if (req.url === '/agent/structure/set') return send({ folders: body.folders.length, recipe: body.recipe.recipe });
      if (req.url === '/agent/structure/get') return send({ recipe: RECIPE, chosen: true, alternatives: [{ ...RECIPE, recipe: 'person-first-v1' }] });
      if (req.url === '/agent/labels') return send({ batch: body.labels.batch, facet: body.labels.facet, accepted: body.labels.labels.length, rejected: [], retrained: {} });
      if (req.url === '/agent/review') return send({ id: BATCH, purpose: 'review', items: [{ n: 1, id: 23, family: 'image', label: 'screenshots', band: 'review' }], left: 30, difficulty: { agreement: 0.5, margin: 0.04 } }, 201);
      if (req.url === '/agent/audit') return send({ id: AUDIT, purpose: 'audit', blind: true, items: [{ n: 1, id: 23, family: 'image', label: null }] }, 201);
      if (req.url === '/agent/verdicts') {
        if (body.verdicts.batch === AUDIT) return send({ batch: AUDIT, purpose: 'audit', blind: true, refused: [], left: 0, audit: { checked: 100, right: 96, interval: [0.902, 0.984], line: '96 of 100 checked placements were right' } });
        return send({ batch: BATCH, purpose: 'review', blind: false, refused: [], left: 30, effect: { auto: 1, label: 0, ask: 0, sensitive: 0, refused: 0 } });
      }
      if (req.url === '/agent/results') return send({ review: { reviewed: 1, auto: 1, label: 0, ask: 0, sensitive: 0 }, audit: { checked: 100, right: 96, interval: [0.902, 0.984], per_100: 96, line: '96 of 100 checked placements were right (90–98 %)' }, batches: [], asks: [] });
      if (req.url === '/agent/library') return send({ people: (body.people ?? []).length, entities: (body.entities ?? []).length });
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
const tasks = async (h, org) => (await call(h, 'GET', `/api/v1/organizations/${org}/tasks`)).body.tasks;

let ORG;
test('a thorough start queues the placing tasks; at Names the ones that look at items wait and the next goes ahead', async () => {
  const h = await session();
  ORG = (await call(h, 'POST', '/api/v1/organizations', { folders: [LIB], lens: 'files' })).body.organization.id;
  const v = await call(h, 'POST', `/api/v1/organizations/${ORG}/tasks`, { depth: 'thorough', confirm: true });
  assert.equal(v.status, 200, JSON.stringify(v.body));
  const kinds = v.body.tasks.map((t) => t.kind);
  assert.deepEqual(kinds, ['profile', 'structure', 'label', 'review', 'audit', 'narrative'], 'wave 4: the narrative closes the queue');
  assert.equal(v.body.tasks[0].state, 'offered');
  const lab = v.body.tasks.find((t) => t.kind === 'label');
  assert.deepEqual([lab.difficulty.agreement, lab.difficulty.margin], [0.4, 0.03], 'measured difficulty from the worker');
  assert.equal(lab.tier, 'hard', 'low agreement and margin move it up two tiers (the easy tier stays off: it starts at normal)');
  // the profile is "done" by an agent: the structure task (names) comes next, label/review/audit wait for Samples
  const r = await call(AG(), 'POST', `/api/v1/agent/organizations/${ORG}/structure`, {});
  assert.equal(r.status, 200);
  assert.equal(r.body.recipes[0].id, 'household-v1');
});

test('the structure task: an invalid recipe is refused; a valid one closes the task; the owner chooses with the session', async () => {
  const h = await session();
  const bad = await call(AG(), 'PUT', `/api/v1/agent/organizations/${ORG}/structure`, { recipe: { recipe: 'Bad Name!', families: {} } });
  assert.equal(bad.status, 400);
  const ok = await call(AG(), 'PUT', `/api/v1/agent/organizations/${ORG}/structure`, { recipe: RECIPE, alternatives: [{ ...RECIPE, recipe: 'person-first-v1' }] });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal(ok.body.alternatives, 1);
  const set = calls.filter((c) => c.url === '/agent/structure/set').at(-1).body;
  assert.equal(set.recipe.recipe, 'household-v1');
  assert.equal(set.by, 'agent');
  const st = (await tasks(h, ORG)).find((t) => t.kind === 'structure');
  assert.equal(st.state, 'done');
  assert.equal(st.result.recipe, 'household-v1');
  assert.equal((await fetch(`${base}/api/v1/organizations/${ORG}/structure`, { method: 'PUT', headers: { ...h, 'x-afs-csrf': 'nope' }, body: JSON.stringify({ recipe: 'person-first-v1' }) })).status, 403);
  assert.equal((await call(AG(), 'PUT', `/api/v1/organizations/${ORG}/structure`, { recipe: 'person-first-v1' })).status, 403, 'an agent cannot choose for the owner');
  const own = await call(h, 'PUT', `/api/v1/organizations/${ORG}/structure`, { recipe: 'person-first-v1' });
  assert.equal(own.status, 200, JSON.stringify(own.body));
  assert.equal(calls.filter((c) => c.url === '/agent/structure/set').at(-1).body.by, 'you');
  const g = await call(h, 'GET', `/api/v1/organizations/${ORG}/structure?compile=0`);
  assert.equal(g.body.recipe.recipe, 'household-v1');
});

test('labels, reviews and audits need Samples; verdicts close their tasks, a review that leaves part of the band queues another', async () => {
  const h = await session();
  const labels = { batch: BATCH, facet: 'subject', model: { provider: 'claude-code', model: 'sonnet' }, labels: [{ item: 1, value: 'moment.people' }] };
  assert.equal((await call(AG(), 'PUT', `/api/v1/agent/organizations/${ORG}/labels`, { labels })).status, 403, 'Names: no labels');
  assert.equal((await call(AG(), 'POST', `/api/v1/agent/organizations/${ORG}/review`, {})).status, 403);
  assert.equal((await call(h, 'PUT', `/api/v1/organizations/${ORG}/consent`, { level: 'samples' })).status, 200);
  const bad = await call(AG(), 'PUT', `/api/v1/agent/organizations/${ORG}/labels`, { labels: { ...labels, labels: [{ item: '/srv/media/x.jpg', value: 'moment.people' }] } });
  assert.equal(bad.status, 400, 'never by a typed path');
  const l = await call(AG(), 'PUT', `/api/v1/agent/organizations/${ORG}/labels`, { labels });
  assert.equal(l.status, 200, JSON.stringify(l.body));
  assert.equal((await tasks(h, ORG)).find((t) => t.kind === 'label').state, 'done');
  const rb = await call(AG(), 'POST', `/api/v1/agent/organizations/${ORG}/review`, { family: 'image' });
  assert.equal(rb.status, 201);
  assert.equal(rb.body.batch.id, BATCH);
  const vr = await call(AG(), 'PUT', `/api/v1/agent/organizations/${ORG}/verdicts`, { verdicts: { batch: BATCH, model: { provider: 'claude-code', model: 'sonnet' }, verdicts: [{ item: 1, verdict: 'ok' }] } });
  assert.equal(vr.status, 200, JSON.stringify(vr.body));
  const change = await call(AG(), 'PUT', `/api/v1/agent/organizations/${ORG}/verdicts`, { verdicts: { batch: BATCH, model: { provider: 'claude-code', model: 'sonnet' }, verdicts: [{ item: 1, verdict: 'change' }] } });
  assert.equal(change.status, 400, 'a change needs a value and a reason');
  const ts = await tasks(h, ORG);
  assert.equal(ts.filter((t) => t.kind === 'review' && t.state === 'done').length, 1);
  assert.equal(ts.filter((t) => t.kind === 'review' && ['pending', 'offered'].includes(t.state)).length, 1, 'another review task for the rest of the band');
  const ab = await call(AG(), 'POST', `/api/v1/agent/organizations/${ORG}/audit`, {});
  assert.equal(ab.body.batch.blind, true);
  const va = await call(AG(), 'PUT', `/api/v1/agent/organizations/${ORG}/verdicts`, { verdicts: { batch: AUDIT, blind: true, model: { provider: 'claude-code', model: 'sonnet' }, verdicts: [{ item: 1, verdict: 'ok' }] } });
  assert.equal(va.status, 200);
  const au = (await tasks(h, ORG)).find((t) => t.kind === 'audit');
  assert.equal(au.state, 'done');
  assert.equal(au.result.right, 96);
  const res = await call(h, 'GET', `/api/v1/organizations/${ORG}/review`);
  assert.equal(res.status, 200);
  assert.match(res.body.audit.line, /96 of 100 checked placements were right/);
});
