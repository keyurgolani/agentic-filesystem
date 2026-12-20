// WP-O1 and WP-S2 over HTTP, with a fake worker and the real applier service (afs-apply serve): start an
// organization (and resume it from another browser), follow its run through Clarify to Ready, answer, approve
// (session + CSRF only), apply, Undo, Look again (answers and notes stay), archive; the agent's view and
// revision; the Activity feed; truthful status: the thread is done within a second of the applier's result,
// a finished run shows no spinner, and a silent run reads "Not responding".
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFile } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

const REPO = new URL('../../', import.meta.url).pathname;
const APPLY = path.join(REPO, 'applier/bin/afs-apply');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'afs-org-'));
const VOL = path.join(tmp, 'vol');
const HOME = path.join(tmp, 'deploy');
const DATA = path.join(HOME, 'data');
const STATE = path.join(tmp, 'state');
const PW = 'test-only-password-org';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const run = (cmd, args, opts) => new Promise((res) => execFile(cmd, args, opts, (err, stdout, stderr) => res({ code: err ? err.code ?? 1 : 0, stdout, stderr })));
const freePort = () => new Promise((r) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => r(port)); }); });
async function until(fn, ms = 12000, what = 'condition') {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (await fn()) return Date.now() - t0;
    await sleep(100);
  }
  throw new Error(`timed out waiting for ${what}`);
}
let server;
let base;
let log = '';
let fake;
let svc;
const calls = [];
// What the fake worker reports for its runs; the tests move it along.
const runs = new Map();
const photoQ = { job: null, qs: [] };
const BOTH = { run: null, job: null };
const PH = { job: null, edits: [], items: [1, 2, 3].map((n) => ({ n, id: 40 + n, name: `IMG_${n}.PNG`, path: `IMG_${n}.PNG`, folder: 'Screenshots', category: 'screenshots', confidence: 0.9, source: 'screen', label_by: null, sha1: String(n).repeat(40), sensitive: n === 3 })) };
const tok = (n) => fs.readFileSync(path.join(DATA, 'server', 'secrets', `${n}.token`), 'utf8').trim();

const INBOX = () => path.join(VOL, 'inbox');
const BIG = () => path.join(VOL, 'big');
const W3 = {
  run: null,
  decisions: {},
  proposal() {
    const n = Object.keys(this.decisions).length;
    return { version: `v${n}`, decisions: { ...this.decisions }, totals: { changes: 31 + n, moves: 30, recycle: 0 },
      groups: [{ key: 'structure', title: 'Structure', summary: '30 loose files into 1 folder', ops: 30 + n }],
      tree: { id: '#root', name: 'big', count: 30, children: [{ id: 'Sorted', name: 'Sorted', kind: 'folder', tag: 'new', count: 30 + n }] },
      before: { id: '#root', name: 'big', count: 30, children: [] }, understanding: { rows: [] } };
  },
  draft() {
    const ops = [{ op: 'mkdir', path: path.join(BIG(), 'Sorted') }];
    for (let i = 0; i < 30; i++) {
      const src = path.join(BIG(), `f${i}.txt`);
      if (fs.existsSync(src)) ops.push({ op: 'move', src, dst: path.join(BIG(), 'Sorted', `f${i}.txt`), pre: preOf(src) });
    }
    return { version: 3, organizer: 'files', title: 'Tidy big', folder: BIG(), stamp: '2026-11-22', ops };
  },
};
function draft() {
  return {
    version: 3, organizer: 'files', title: 'Tidy inbox', folder: INBOX(), stamp: '2026-11-21',
    ops: [{ op: 'mkdir', path: path.join(INBOX(), 'Notes') }, { op: 'move', src: path.join(INBOX(), 'a.txt'), dst: path.join(INBOX(), 'Notes', 'a.txt'), pre: preOf(path.join(INBOX(), 'a.txt')) }],
  };
}
const preOf = (p) => {
  const s = fs.statSync(p);
  return { size: s.size, mtime_ms: Math.floor(s.mtimeMs) }; // the applier compares int(st_mtime * 1000)
};

before(async () => {
  fs.mkdirSync(INBOX(), { recursive: true });
  fs.writeFileSync(path.join(INBOX(), 'a.txt'), 'a note');
  fs.mkdirSync(path.join(VOL, 'camera'), { recursive: true });
  fs.mkdirSync(DATA, { recursive: true });
  assert.equal((await run(process.execPath, [path.join(REPO, 'server/src/init.js')], { env: { PATH: process.env.PATH, DATA_ROOT: DATA } })).code, 0);
  let nextRun = 1;
  fake = http.createServer((req, res) => {
    let b = '';
    req.on('data', (c) => (b += c));
    req.on('end', () => {
      const body = b ? JSON.parse(b) : null;
      calls.push({ method: req.method, url: req.url, body });
      res.setHeader('content-type', 'application/json');
      const send = (o, st = 200) => ((res.statusCode = st), res.end(JSON.stringify(o)));
      if (req.url === '/organize/analyze') {
        const id = nextRun++;
        runs.set(`files:${id}`, { kind: 'files', id, folder: body.folder, state: 'running', detail: 'Scanning', questions: 0, pending: 0, updated_at: Date.now(), heartbeat: Date.now(), created_at: Date.now(), progress: { done: 1, total: 4 } });
        return send({ run: { id, folder: body.folder, status: 'queued' } }, 201);
      }
      if (req.url === '/jobs') {
        const id = 50 + nextRun++;
        runs.set(`photos:${id}`, { kind: 'photos', id, folder: body.folder, state: 'running', detail: 'Analysing', questions: 0, pending: 0, updated_at: Date.now(), heartbeat: Date.now(), created_at: Date.now() });
        return send({ job: { id, folder: body.folder, status: 'queued' } }, 201);
      }
      if (req.url.startsWith('/organizers')) return send({ organizers: [...runs.values()] });
      if (/^\/questions\/77$/.test(req.url)) return send({ question: { id: 77, organizer: 'files', run_id: 1, folder: INBOX() } });
      if (/^\/questions\/88$/.test(req.url)) return send({ question: { id: 88, organizer: 'files', run_id: 999, folder: '/elsewhere' } });
      if (/^\/questions\/77\/answer$/.test(req.url)) return send({ effects: { replan: true } });
      // Wave 3: the files proposal of run W3.run (decisions kept here), its edits, Claude's revision and going back.
      const w3 = req.url.match(/^\/organize\/runs\/(\d+)\/(proposal|decide|revise|decisions)$/);
      if (w3 && Number(w3[1]) === W3.run) {
        if (w3[2] === 'decide' && body.key) W3.decisions[body.key] = body.value;
        if (w3[2] === 'decide' && body.edits) W3.decisions['dest:x'] = { to: 'y' };
        if (w3[2] === 'revise') {
          if (body.edits.some((e) => e.op === 'explode')) return send({ error: 'unknown edit explode' }, 400);
          W3.decisions['claude'] = body.edits.length;
        }
        if (w3[2] === 'decisions' && req.method === 'POST') W3.decisions = { ...body.decisions };
        if (w3[2] === 'decisions' && req.method === 'GET') return send({ decisions: W3.decisions });
        return send({ proposal: W3.proposal() });
      }
      if (/^\/organize\/runs\/\d+\/plan$/.test(req.url) && W3.run && req.url === `/organize/runs/${W3.run}/plan`) return send({ plan: { counts: { move: 30 } }, draft: W3.draft() }, 201);
      if (BOTH.run && req.url === `/organize/runs/${BOTH.run}/plan`) {
        const src = path.join(VOL, 'mixed', 'notes.txt');
        return send({ plan: { counts: { move: 1 } }, draft: { version: 3, organizer: 'files', title: 'Tidy mixed', folder: path.join(VOL, 'mixed'), stamp: '2026-11-22',
          ops: [{ op: 'mkdir', path: path.join(VOL, 'mixed', 'Notes') }, { op: 'move', src, dst: path.join(VOL, 'mixed', 'Notes', 'notes.txt'), pre: preOf(src) }] } }, 201);
      }
      if (BOTH.job && req.url === `/jobs/${BOTH.job}/plan`) return send({ error: 'nothing to move: every photo is already in place or left where it is' }, 400);
      if (/^\/organize\/runs\/\d+\/plan$/.test(req.url)) return send({ plan: { counts: { move: 1, mkdir: 1 } }, draft: draft() }, 201);
      // Photos questions (Clarify, wave 2): two open questions for job `photoQ.job`; undo and skip close or reopen them.
      if (req.url.startsWith('/questions?') && req.url.includes('clarify=1')) return send({ questions: photoQ.qs.filter((q) => q.state === 'open') });
      const pq = req.url.match(/^\/questions\/(50[123])(?:\/(answer|skip|undo))?$/);
      if (pq) {
        const q = photoQ.qs.find((x) => x.id === Number(pq[1]));
        if (pq[2]) q.state = pq[2] === 'undo' ? 'open' : pq[2] === 'skip' ? 'skipped' : 'answered';
        return send(pq[2] ? { question: q, effects: { proposal_job: photoQ.job } } : { question: q });
      }
      // Claude's photos revision (fix 2): the listing, the contact sheets and the edits of job PH.job.
      if (PH.job && req.url.startsWith(`/jobs/${PH.job}/listing`)) return send({ folder: path.join(VOL, 'camera3'), photos: 3, events: [{ id: 'e0123456789ab', name: 'Lake · Jul 2024', folder: 'Lake · Jul 2024', count: 1 }],
        categories: [{ key: 'family', name: 'Family & friends' }, { key: 'screenshots', name: 'Screenshots' }],
        folders: [{ path: 'Screenshots', name: 'Screenshots', count: 3, photos: PH.items.map((i) => ({ id: i.id, name: i.name, path: i.name, category: 'screenshots', confidence: 0.9, source: 'screen', label_by: null })) }] });
      if (PH.job && req.url.startsWith(`/jobs/${PH.job}/sheets`)) return send({ folder: path.join(VOL, 'camera3'), total: 3, start: 0, sheets: [{ first: 1, last: 3, jpeg: Buffer.from('not really a jpeg').toString('base64') }], items: PH.items });
      if (PH.job && req.url === `/jobs/${PH.job}/revise`) {
        if (body.edits.some((e) => e.to === 'Nowhere')) return send({ error: 'edit 1 (move): no folder “Nowhere” in this proposal' }, 400);
        PH.edits.push(body.edits);
        return send({ applied: body.edits.length, changes: ['2 photos to Family & friends'], totals: { photos_moving: 3, moves: 3, recycle: 0 }, photos: 3 });
      }
      if (/^\/jobs\/\d+\/proposal$/.test(req.url)) return send({ tree: { id: '#root', name: 'camera2', count: 1, children: [{ id: 'Events', name: 'Events', count: 1 }] }, totals: { moves: 1, new_folders: 1, recycle: 0 } });
      if (/^\/jobs\/\d+\/plan$/.test(req.url)) {
        const src = path.join(VOL, 'camera2', 'p.jpg');
        return send({ plan: { counts: { move: 1 } }, draft: { version: 3, organizer: 'photos', title: 'Sort photos', folder: path.join(VOL, 'camera2'), stamp: '2026-11-22',
          ops: [{ op: 'mkdir', path: path.join(VOL, 'camera2', 'Events') }, { op: 'move', src, dst: path.join(VOL, 'camera2', 'Events', 'p.jpg'), pre: preOf(src) }] } }, 201);
      }
      if (req.url === '/plans/validate') return send({ refusals: [] });
      if (req.url.startsWith('/tools') || req.url === '/capabilities') return send({ capabilities: {}, ok: true });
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
  await until(async () => (await fetch(base + '/api/health').catch(() => null))?.status, 10000, 'the server');
  svc = spawn('python3', [APPLY, 'serve', '--poll', '1'], { env: { PATH: process.env.PATH, AFS_HOME: HOME, AFS_URL: base, AFS_WRITABLE_VOLUMES: VOL, AFS_RECYCLE: 'volume', AFS_STATE_DIR: STATE, AFS_APPLIER_INSTALLS: '0' }, stdio: ['ignore', 'pipe', 'pipe'] });
  svc.out = '';
  svc.stdout.on('data', (d) => (svc.out += d));
  svc.stderr.on('data', (d) => (svc.out += d));
  await until(() => svc.out.includes('connected to the applier stream'), 8000, 'the applier service');
});
after(async () => {
  svc?.kill('SIGKILL');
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
const api = async (h, method, p, body) => {
  const r = await fetch(base + p, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, body: await r.json().catch(() => null) };
};
const org = async (h, id) => (await api(h, 'GET', `/api/v1/organizations/${id}`)).body.organization;
const setRun = (key, patch) => runs.set(key, { ...runs.get(key), updated_at: Date.now(), heartbeat: Date.now(), ...patch });

let orgId;
test('start an organization; another browser resumes the same one; tokens cannot start one', async () => {
  const a = await session();
  const b = await session();
  const r = await api(a, 'POST', '/api/v1/organizations', { folders: [INBOX()], lens: 'files' });
  assert.equal(r.status, 201, log);
  orgId = r.body.organization.id;
  assert.match(orgId, /^o[0-9a-f]{12}$/);
  assert.equal(r.body.organization.state, 'understanding');
  assert.equal(r.body.organization.stage, 'understand');
  assert.ok(calls.some((c) => c.url === '/organize/analyze' && c.body.folder === INBOX()), 'the analysis started');
  const again = await api(b, 'POST', '/api/v1/organizations', { folders: [INBOX() + '/'], lens: 'files' });
  assert.equal(again.status, 200);
  assert.equal(again.body.resumed, true);
  assert.equal(again.body.organization.id, orgId);
  const list = await api(b, 'GET', '/api/v1/organizations');
  assert.deepEqual(list.body.organizations.map((o) => o.id), [orgId]);
  const agent = await fetch(base + '/api/v1/organizations', { method: 'POST', headers: { authorization: 'Bearer ' + tok('agent'), 'content-type': 'application/json' }, body: JSON.stringify({ folders: [INBOX()] }) });
  assert.equal(agent.status, 403);
  const bad = await api(a, 'POST', '/api/v1/organizations', { folders: [path.join(VOL, 'nope')] });
  assert.equal(bad.status, 400);
  const unauth = await fetch(base + '/api/v1/organizations');
  assert.equal(unauth.status, 401);
});

test('the run reports progress, then questions (Clarify); an answer goes to the worker; then Ready', async () => {
  const h = await session();
  await until(async () => (await org(h, orgId)).progress?.done === 1, 8000, 'progress');
  assert.equal((await org(h, orgId)).status.text, 'Understanding · 25%');
  setRun('files:1', { state: 'finished', questions: 1, pending: 2, detail: '2 suggestions', progress: null, finished_at: Date.now() });
  await until(async () => (await org(h, orgId)).state === 'clarifying', 8000, 'clarifying');
  const o = await org(h, orgId);
  assert.equal(o.status.text, '1 question');
  assert.equal(o.status.running, false, 'no spinner once the run stopped');
  const foreign = await api(h, 'POST', `/api/v1/organizations/${orgId}/answer`, { question: 88, value: 'x' });
  assert.equal(foreign.status, 404, 'a question of another run');
  const ans = await api(h, 'POST', `/api/v1/organizations/${orgId}/answer`, { question: 77, value: 'Still in use' });
  assert.equal(ans.status, 200);
  assert.ok(calls.some((c) => c.url === '/questions/77/answer' && c.body.value === 'Still in use'));
  assert.equal(ans.body.organization.answers.length, 1);
  setRun('files:1', { questions: 0 });
  await until(async () => (await org(h, orgId)).state === 'ready', 8000, 'ready');
  const ready = await org(h, orgId);
  assert.deepEqual([ready.stage, ready.status.text, ready.revisions.length], ['propose', 'Ready to review', 1]);
});

test('approve needs the session and its CSRF token; the applier applies it; the organization and thread are done within a second', async () => {
  const h = await session();
  const noCsrf = await api({ ...h, 'x-afs-csrf': 'nope' }, 'POST', `/api/v1/organizations/${orgId}/approve`, {});
  assert.equal(noCsrf.status, 403);
  const r = await api(h, 'POST', `/api/v1/organizations/${orgId}/approve`, {});
  assert.equal(r.status, 200, JSON.stringify(r.body) + log);
  assert.equal(r.body.organization.state, 'approved');
  const planId = r.body.plans[0];
  await until(() => fs.existsSync(path.join(INBOX(), 'Notes', 'a.txt')), 8000, 'the move');
  const tDone = await until(async () => (await org(h, orgId)).state === 'done', 3000, 'done');
  assert.ok(tDone < 1500, `done ${tDone} ms after the file moved`);
  const o = await org(h, orgId);
  assert.deepEqual([o.stage, o.status.text, o.plan_id], ['done', 'Done · undo available', planId]);
  const th = (await api(h, 'GET', `/api/threads/${o.thread_id}`)).body.thread;
  assert.equal(th.status, 'done', 'the conversation follows the plan');
  // Activity: the change is in History with Undo.
  const act = (await api(h, 'GET', '/api/v1/activity')).body;
  const entry = act.history.find((e) => e.plan_id === planId);
  assert.ok(entry, JSON.stringify(act).slice(0, 500));
  assert.equal(entry.undoable, true);
  assert.equal(act.now.length, 0, 'nothing running');
});

test('Undo puts it back (undone); Look again keeps the answers and notes; archive', async () => {
  const h = await session();
  const r = await api(h, 'POST', `/api/v1/organizations/${orgId}/undo`, {});
  assert.equal(r.status, 202, JSON.stringify(r.body));
  await until(() => fs.existsSync(path.join(INBOX(), 'a.txt')), 8000, 'the undo');
  await until(async () => (await org(h, orgId)).state === 'undone', 3000, 'undone');
  const bad = await api(h, 'POST', `/api/v1/organizations/${orgId}/approve`, {});
  assert.equal(bad.status, 409, 'an undone organization is not approved again without Look again');
  const la = await api(h, 'POST', `/api/v1/organizations/${orgId}/look-again`, {});
  assert.equal(la.status, 200);
  const o = la.body.organization;
  assert.equal(o.state, 'understanding');
  assert.equal(o.answers.length, 1, 'answers stay');
  assert.equal(o.history.length, 1, 'the finished round is history');
  assert.equal(o.sections[0].source.id, 2, 'a new run');
  setRun('files:2', { state: 'finished', pending: 1, questions: 0, finished_at: Date.now() });
  await until(async () => (await org(h, orgId)).state === 'ready', 8000, 'ready again');
  assert.equal((await api(h, 'POST', `/api/v1/organizations/${orgId}/archive`, {})).status, 200);
  assert.equal((await api(h, 'GET', '/api/v1/organizations')).body.organizations.length, 0);
  assert.equal((await api(h, 'GET', '/api/v1/organizations?archived=1')).body.organizations.length, 1);
});

test('Claude revises: notes go with Revise (refining); the agent proposes revision 2, validated, approved only in the app', async () => {
  const h = await session();
  fs.mkdirSync(path.join(VOL, 'docs'), { recursive: true });
  fs.writeFileSync(path.join(VOL, 'docs', 'b.txt'), 'b');
  const c = await api(h, 'POST', '/api/v1/organizations', { folders: [path.join(VOL, 'docs')], lens: 'files' });
  const id = c.body.organization.id;
  setRun('files:3', { state: 'finished', pending: 1, questions: 0, finished_at: Date.now() });
  await until(async () => (await org(h, id)).state === 'ready', 8000, 'ready');
  const empty = await api(h, 'POST', `/api/v1/organizations/${id}/revise`, {});
  assert.equal(empty.status, 400);
  const rv = await api(h, 'POST', `/api/v1/organizations/${id}/revise`, { comments: [{ node: path.join(VOL, 'docs'), text: 'Put b in Archive' }] });
  assert.equal(rv.status, 200);
  assert.equal(rv.body.organization.state, 'refining');
  const A = { authorization: 'Bearer ' + tok('agent'), 'content-type': 'application/json' };
  const view = await (await fetch(`${base}/api/v1/agent/organizations/${id}`, { headers: A })).json();
  assert.equal(view.organization.comments[0].state, 'sent');
  const cid = view.organization.comments[0].id;
  const src = path.join(VOL, 'docs', 'b.txt');
  const plan = { title: 'Archive b', ops: [{ op: 'mkdir', path: path.join(VOL, 'docs', 'Archive') }, { op: 'move', src, dst: path.join(VOL, 'docs', 'Archive', 'b.txt'), pre: preOf(src) }] };
  const pr = await fetch(`${base}/api/v1/agent/organizations/${id}/revisions`, { method: 'POST', headers: A, body: JSON.stringify({ plan, resolves: [cid], note: 'b goes to Archive' }) });
  assert.equal(pr.status, 201, await pr.clone().text());
  const o = await org(h, id);
  assert.deepEqual([o.state, o.stage, o.revisions.at(-1).n, o.revisions.at(-1).by, o.comments[0].state], ['ready', 'refine', 2, 'claude', 'resolved']);
  const ok = await api(h, 'POST', `/api/v1/organizations/${id}/approve`, { revision: 2 });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  await until(() => fs.existsSync(path.join(VOL, 'docs', 'Archive', 'b.txt')), 8000, 'revision 2 applied').catch(async (e) => {
    throw new Error(e.message + '\n' + JSON.stringify((await org(h, id)).plans) + '\n' + svc.out.slice(-1500));
  });
  await until(async () => (await org(h, id)).state === 'done', 3000, 'done');
});

test('Activity: a silent run is "Not responding"; a photos job appears in Now with its progress, and the old design\'s organizers alias still answers', async () => {
  const h = await session();
  const c = await api(h, 'POST', '/api/v1/organizations', { folders: [path.join(VOL, 'camera')], lens: 'photos' });
  assert.equal(c.status, 201);
  const id = c.body.organization.id;
  const key = [...runs.keys()].find((k) => k.startsWith('photos:'));
  setRun(key, { progress: { done: 40, total: 100, rate: 12.5, eta_s: 5 } });
  await until(async () => (await org(h, id)).progress?.done === 40, 8000, 'photos progress');
  const act = (await api(h, 'GET', '/api/v1/activity')).body;
  const now = act.now.find((e) => e.organization_id === id);
  assert.ok(now, JSON.stringify(act.now));
  assert.deepEqual([now.progress.done, now.progress.total], [40, 100]);
  assert.equal(act.summary.running, 1, JSON.stringify(act.now));
  // The worker stops reporting: the next look says Not responding (the heartbeat is 61 s old).
  runs.set(key, { ...runs.get(key), heartbeat: Date.now() - 61_000, updated_at: Date.now() - 61_000 });
  await until(async () => (await org(h, id)).status.text === 'Not responding', 8000, 'not responding');
  const o = await org(h, id);
  assert.ok(o.status.since <= Date.now() - 60_000);
  const act2 = (await api(h, 'GET', '/api/v1/activity')).body;
  assert.ok(act2.needs_you.some((e) => e.organization_id === id && /Not responding/.test(e.status)), 'it needs you');
  // It reports again: recovered.
  setRun(key, { progress: { done: 41, total: 100 } });
  await until(async () => (await org(h, id)).status.text === 'Understanding · 41%', 8000, 'recovered');
  const alias = await api(h, 'GET', '/api/v1/organizers');
  assert.equal(alias.status, 200);
});

test('Clarify (wave 2): the questions page, an answer and its undo, Show me the proposal skips the rest; the revision keeps its tree; approve compiles the proposal', async () => {
  const h = await session();
  fs.mkdirSync(path.join(VOL, 'camera2'), { recursive: true });
  fs.writeFileSync(path.join(VOL, 'camera2', 'p.jpg'), 'jpeg');
  const c = await api(h, 'POST', '/api/v1/organizations', { folders: [path.join(VOL, 'camera2')], lens: 'photos' });
  const id = c.body.organization.id;
  const key = [...runs.keys()].filter((k) => k.startsWith('photos:')).at(-1);
  const job = runs.get(key).id;
  photoQ.job = job;
  photoQ.qs = [501, 502].map((qid, i) => ({ id: qid, job_id: job, organizer: 'photos', template: i ? 'P7' : 'P2', state: 'open', prompt: i ? 'Where should screenshots go?' : 'What should I call this trip?', score: 3 - i }));
  // Claude's own question about photos (afs ask --organizer photos) has no job; Clarify asks it first and takes the answer.
  photoQ.qs.push({ id: 503, job_id: null, source: 'agent', organizer: 'photos', template: 'agent', state: 'open', prompt: 'Keep the blurry ones?', score: 1, score_now: 100 });
  setRun(key, { state: 'finished', questions: 2, pending: 10, progress: null, finished_at: Date.now() });
  await until(async () => (await org(h, id)).state === 'clarifying', 8000, 'clarifying');
  const qs = (await api(h, 'GET', `/api/v1/organizations/${id}/questions`)).body;
  assert.deepEqual([qs.questions.map((q) => q.id), qs.assumed.length, qs.answered.length, qs.max], [[503, 501, 502], 0, 0, 7]);
  const a = await api(h, 'POST', `/api/v1/organizations/${id}/answer`, { question: 501, value: 'Lake Tahoe' });
  assert.equal(a.status, 200);
  assert.deepEqual(a.body.effects, { proposal_job: job });
  assert.equal((await api(h, 'GET', `/api/v1/organizations/${id}/questions`)).body.answered[0].id, 501);
  const u = await api(h, 'POST', `/api/v1/organizations/${id}/answer`, { question: 501, state: 'undo' });
  assert.equal(u.status, 200);
  assert.equal(u.body.organization.answers.length, 0);
  assert.ok(calls.some((x) => x.url === '/questions/501/undo'));
  assert.equal((await api(h, 'POST', `/api/v1/organizations/${id}/answer`, { question: 503, value: 'Yes' })).status, 200, "Claude's photos question is this organization's to answer");
  const cont = await api(h, 'POST', `/api/v1/organizations/${id}/continue`, {});
  assert.equal(cont.status, 200);
  assert.deepEqual([cont.body.skipped, cont.body.organization.state], [2, 'proposing']);
  setRun(key, { questions: 0 });
  await until(async () => (await org(h, id)).state === 'ready', 8000, 'ready');
  await until(async () => (await api(h, 'GET', `/api/v1/organizations/${id}/revisions/1`)).body?.trees?.length === 1, 8000, 'the revision tree');
  const rev = (await api(h, 'GET', `/api/v1/organizations/${id}/revisions/1`)).body;
  assert.deepEqual([rev.trees[0].section, rev.trees[0].tree.children[0].name, rev.trees[0].approved], ['photos', 'Events', false]);
  const ok = await api(h, 'POST', `/api/v1/organizations/${id}/approve`, {});
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal(calls.filter((x) => /^\/jobs\/\d+\/plan$/.test(x.url)).at(-1).body.proposal, true, 'the workspace approves the proposal it shows');
  assert.equal((await api(h, 'GET', `/api/v1/organizations/${id}/revisions/1`)).body.trees[0].approved, true);
  await until(() => fs.existsSync(path.join(VOL, 'camera2', 'Events', 'p.jpg')), 8000, 'applied');
});

test('photos: Claude looks at contact sheets (afs org sheet) and revises with simple edits (afs org revise --move @n --to); a refused revision keeps the organization waiting', async () => {
  const h = await session();
  fs.mkdirSync(path.join(VOL, 'camera3'), { recursive: true });
  fs.writeFileSync(path.join(VOL, 'camera3', 'IMG_1.PNG'), 'png');
  const c = await api(h, 'POST', '/api/v1/organizations', { folders: [path.join(VOL, 'camera3')], lens: 'photos' });
  const id = c.body.organization.id;
  const key = [...runs.keys()].filter((k) => k.startsWith('photos:')).at(-1);
  PH.job = runs.get(key).id;
  setRun(key, { state: 'finished', questions: 0, pending: 3, progress: null, finished_at: Date.now() });
  await until(async () => (await org(h, id)).state === 'ready', 8000, 'ready');
  await api(h, 'POST', `/api/v1/organizations/${id}/comments`, { text: 'These screenshots are family photos' });
  const rv = await api(h, 'POST', `/api/v1/organizations/${id}/revise`, {});
  assert.equal(rv.body.organization.state, 'refining');
  const cid = rv.body.organization.comments.at(-1).id;
  const CLI = path.join(REPO, 'cli/bin/afs');
  const env = { PATH: process.env.PATH, AFS_HOME: HOME, AFS_URL: base };
  const show = await run(process.execPath, [CLI, 'org', 'show', id, '--tree'], { env });
  assert.equal(show.code, 0, show.stderr);
  assert.match(show.stdout, /#41 {2}<untrusted source="filename">IMG_1\.PNG<\/untrusted> {2}screenshots 0\.90 screen/);
  assert.match(show.stdout, /event e0123456789ab/);
  assert.match(show.stdout, /afs org sheet/);
  // Contact sheets send thumbnails to the agent: refused at Names (every organization's default), with where to allow it.
  const no = await run(process.execPath, [CLI, 'org', 'sheet', id, '--folder', 'Screenshots', '--per', '60'], { env });
  assert.equal(no.code, 3, no.stdout);
  assert.match(no.stderr, /Names \(names only\)/);
  assert.match(no.stderr, /Claude’s card → choose “Samples”/);
  assert.equal(calls.filter((x) => x.url.startsWith(`/jobs/${PH.job}/sheets`)).length, 0, 'the worker drew nothing');
  // The gate is the server's, whatever client asks: a raw call with the agent token or the runner's is refused too.
  for (const t of ['agent', 'runner']) {
    const raw = await fetch(`${base}/api/v1/agent/organizations/${id}/sheets?per=60`, { headers: { authorization: 'Bearer ' + tok(t) } });
    assert.equal(raw.status, 403, t);
    assert.equal((await raw.json()).code, 'consent_needed');
  }
  assert.equal(calls.filter((x) => x.url.startsWith(`/jobs/${PH.job}/sheets`)).length, 0, 'still nothing drawn');
  assert.equal((await api({ ...h, 'x-afs-csrf': 'nope' }, 'PUT', `/api/v1/organizations/${id}/consent`, { level: 'samples' })).status, 403, 'consent needs the CSRF token');
  assert.equal((await api(h, 'PUT', `/api/v1/organizations/${id}/consent`, { level: 'deep' })).status, 400, 'Deep is per place');
  const on = await api(h, 'PUT', `/api/v1/organizations/${id}/consent`, { level: 'samples' });
  assert.equal(on.status, 200);
  assert.equal(on.body.consent.level, 'samples');
  assert.match(on.body.consent.what.sees[0], /thumbnails/);
  const sh = await run(process.execPath, [CLI, 'org', 'sheet', id, '--folder', 'Screenshots', '--per', '60'], { env });
  assert.equal(sh.code, 0, sh.stderr);
  const dir = path.join(DATA, 'agent-view', id);
  assert.equal(fs.readFileSync(path.join(dir, 'sheet-01.jpg'), 'utf8'), 'not really a jpeg');
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'map.json'), 'utf8')).items.length, 3);
  assert.match(sh.stdout, / {3}2 {2}#42 {2}<untrusted source="filename">Screenshots<\/untrusted>/);
  assert.equal(calls.filter((x) => x.url.startsWith(`/jobs/${PH.job}/sheets`)).at(-1).url, `/jobs/${PH.job}/sheets?folder=Screenshots&per=60`);
  // The ledger: one row per sheet file and one per tile shown (a grey sensitive tile is not "seen").
  const led = await api(h, 'GET', `/api/v1/organizations/${id}/ledger`);
  assert.equal(led.body.summary.by_derivative.sheet.rows, fs.readdirSync(dir).filter((f) => /^sheet-\d+\.jpg$/.test(f)).length);
  assert.equal(led.body.summary.by_derivative.sheet_tile.items, 2);
  assert.equal(led.body.summary.originals, 0);
  assert.deepEqual(led.body.rows.filter((r) => r.derivative === 'sheet_tile').map((r) => [r.item, r.file, r.consent_level]), [['#41', 'sheet-01.jpg', 'samples'], ['#42', 'sheet-01.jpg', 'samples']]);
  const oc = await run(process.execPath, [CLI, 'org', 'consent', id], { env });
  assert.match(oc.stdout, /samples \(rev 1, from the organization\)/);
  assert.match(oc.stdout, /2 thumbnails, 0 originals/);
  // A refused revision: 400 with the worker's reason, nothing posted, still refining.
  const bad = await run(process.execPath, [CLI, 'org', 'revise', id, '--move', '@1', '--to', 'Nowhere'], { env });
  assert.notEqual(bad.code, 0);
  assert.match(bad.stderr, /refused: edit 1 \(move\): no folder/);
  assert.equal((await org(h, id)).state, 'refining');
  const rev = await run(process.execPath, [CLI, 'org', 'revise', id, '--new-folder', 'Family & friends', '--move', '@1', '@2', '--to', 'Family & friends',
    '--move', '#43', '--to', 'Screenshots', '--category', 'docs=IMG_3.PNG', '--rename', 'e0123456789ab=Lake trip', '--merge', 'A+B=C', '--split', 'e0123456789ab@41',
    '--leave', '41', '--recycle', '42', '--note', 'People photos out of Screenshots', '--resolves', cid], { env });
  assert.equal(rev.code, 0, rev.stderr + rev.stdout);
  assert.match(rev.stdout, /2 photos to Family & friends/);
  assert.match(rev.stdout, /posted revision 2 of .*: 3 photos moving/);
  assert.deepEqual(PH.edits.at(-1), [
    { op: 'new_folder', name: 'Family & friends' },
    { op: 'move', paths: ['41', '42'], to: 'Family & friends' },
    { op: 'move', paths: ['43'], to: 'Screenshots' },
    { op: 'category', category: 'docs', photos: ['IMG_3.PNG'] },
    { op: 'merge', folders: ['A', 'B'], to: 'C' },
    { op: 'split', folder: 'e0123456789ab', at: 41 },
    { op: 'leave', paths: ['41'] },
    { op: 'recycle', paths: ['42'] },
    { op: 'rename', folder: 'e0123456789ab', to: 'Lake trip' },
  ]);
  const o = await org(h, id);
  assert.deepEqual([o.state, o.revisions.at(-1).n, o.revisions.at(-1).by, o.revisions.at(-1).plan_id, o.revisions.at(-1).summary, o.comments.at(-1).state],
    ['ready', 2, 'claude', null, 'People photos out of Screenshots', 'resolved']);
  assert.equal(o.edits.at(-1).lens, 'photos');
  await until(async () => (await api(h, 'GET', `/api/v1/organizations/${id}/revisions/2`)).body?.trees?.length === 1, 8000, 'revision 2 keeps its tree');
});

test('installs: the always-on installer runs only what a click handed to it (an older approval waits for Install now), claims it once; bytes and speed reach the page and Activity', async () => {
  const h = await session();
  const W = { 'x-afs-token': tok('worker'), 'content-type': 'application/json' };
  // An approval made while no installer ran (before installs moved into the app) is never started on its own.
  const old = await api(h, 'POST', '/api/v1/tools/installs', { entry_id: 'ffmpeg', decision: 'approved' });
  assert.equal(old.body.started, false);
  const hb = await fetch(base + '/api/v1/internal/installer/heartbeat', { method: 'POST', headers: W, body: '{}' });
  assert.equal(hb.status, 200);
  const mine = async () => (await (await fetch(base + '/api/v1/internal/installs?state=approved&handoff=1', { headers: W })).json()).installs.map((x) => x.id);
  assert.deepEqual(await mine(), [], 'the service sees no older approval');
  const c0 = await fetch(`${base}/api/v1/internal/installs/${old.body.install.id}/claim`, { method: 'POST', headers: W, body: '{"runner":"service"}' });
  assert.equal(c0.status, 409);
  assert.ok((await api(h, 'GET', '/api/v1/activity')).body.needs_you.some((e) => e.install_id === old.body.install.id), 'Activity asks for Install now');
  const now = await api(h, 'POST', `/api/v1/tools/installs/${old.body.install.id}/run`, {});
  assert.equal(now.status, 202, 'Install now hands it over');
  assert.deepEqual(await mine(), [old.body.install.id]);
  const r = await api(h, 'POST', '/api/v1/tools/installs', { entry_id: 'yunet-2023mar', decision: 'approved' });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.equal(r.body.started, true, 'the installer service takes it (no host command)');
  const id = r.body.install.id;
  const c1 = await fetch(`${base}/api/v1/internal/installs/${id}/claim`, { method: 'POST', headers: W, body: '{"runner":"service"}' });
  assert.equal(c1.status, 200);
  const c2 = await fetch(`${base}/api/v1/internal/installs/${id}/claim`, { method: 'POST', headers: W, body: '{"runner":"applier"}' });
  assert.equal(c2.status, 409, 'only one runner');
  await fetch(`${base}/api/v1/internal/installs/${id}/state`, { method: 'POST', headers: W, body: JSON.stringify({ state: 'installing', progress: 40, bytes: 400, total: 1000, rate: 100, eta_s: 6 }) });
  const tools = (await api(h, 'GET', '/api/v1/tools')).body;
  const card = tools.installs.find((x) => x.id === id);
  assert.deepEqual([card.progress, card.result.bytes, card.result.rate, card.installer_online], [40, 400, 100, true]);
  const act = (await api(h, 'GET', '/api/v1/activity')).body;
  const live = act.now.find((e) => e.install_id === id);
  assert.deepEqual([live.progress.percent, live.progress.done, live.progress.total], [40, 400, 1000]);
  assert.match(act.summary.line, /running|Installing/);
});

test('wave 3: files edits, notes for Claude delivered as a revise request, Claude\'s revision as edits, going back; Apply progress, Stop after this file, Resume', async () => {
  const h = await session();
  fs.mkdirSync(BIG(), { recursive: true });
  for (let i = 0; i < 30; i++) fs.writeFileSync(path.join(BIG(), `f${i}.txt`), `file ${i}`);
  const c = await api(h, 'POST', '/api/v1/organizations', { folders: [BIG()], lens: 'files' });
  const id = c.body.organization.id;
  W3.run = c.body.organization.sections[0].source.id;
  setRun(`files:${W3.run}`, { state: 'finished', pending: 3, questions: 0, finished_at: Date.now() });
  await until(async () => (await org(h, id)).state === 'ready', 8000, 'ready');
  // The proposal's tree is kept with revision 1, with the decisions it was made of.
  await until(async () => (await api(h, 'GET', `/api/v1/organizations/${id}/revisions/1`)).body?.trees?.length > 0, 8000, 'the tree of revision 1');
  const r1 = (await api(h, 'GET', `/api/v1/organizations/${id}/revisions/1`)).body.trees[0];
  assert.equal(r1.section, 'files');
  assert.deepEqual(r1.state.decisions, {});
  // A direct edit: instant, kept by the worker for the folder, in the organization's edits, and the tree follows.
  const e = await api(h, 'POST', `/api/v1/organizations/${id}/edit`, { key: 'offer:caches', value: true });
  assert.equal(e.status, 200, JSON.stringify(e.body));
  assert.equal(e.body.proposal.decisions['offer:caches'], true);
  assert.equal(e.body.organization.edits.at(-1).key, 'offer:caches');
  assert.equal((await api(h, 'GET', `/api/v1/organizations/${id}/revisions/1`)).body.trees[0].state.decisions['offer:caches'], true);
  // Notes for Claude wait until Revise; a pending one can change or go.
  const n1 = await api(h, 'POST', `/api/v1/organizations/${id}/comments`, { node: 'Sorted', label: 'Sorted', text: 'Split these by year' });
  assert.equal(n1.status, 200);
  const cid = n1.body.organization.comments.at(-1).id;
  assert.equal(n1.body.organization.comments.at(-1).state, 'pending');
  const n2 = await api(h, 'POST', `/api/v1/organizations/${id}/comments`, { text: 'temp' });
  const gone = n2.body.organization.comments.at(-1).id;
  assert.equal((await api(h, 'POST', `/api/v1/organizations/${id}/comments`, { id: gone, delete: true })).body.organization.comments.length, 1);
  // Revise: one message in the organization's thread, offered to an agent. The listener (as the main session runs it,
  // agent-listen: NASB prefix) prints kind=revise org=<id> rev=2; `afs org show` reads the request; `afs org revise` posts
  // revision 2 as edits.
  const A = { authorization: 'Bearer ' + tok('agent'), 'content-type': 'application/json' };
  const CLI = path.join(REPO, 'cli/bin');
  const env = { PATH: process.env.PATH, AFS_HOME: HOME, AFS_URL: base };
  fs.mkdirSync(path.join(tmp, 'bin'), { recursive: true });
  const legacy = path.join(tmp, 'bin', 'agent-listen');
  if (!fs.existsSync(legacy)) fs.symlinkSync(path.join(CLI, 'afs-listen'), legacy);
  const lis = spawn(process.execPath, [legacy, '--no-claim'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let lisOut = '';
  let lisErr = '';
  lis.stdout.on('data', (d) => (lisOut += d));
  lis.stderr.on('data', (d) => (lisErr += d));
  await until(() => /connected/.test(lisErr), 8000, 'the listener');
  const rv = await api(h, 'POST', `/api/v1/organizations/${id}/revise`, {});
  assert.equal(rv.status, 200, JSON.stringify(rv.body));
  assert.equal(rv.body.organization.state, 'refining');
  assert.ok(rv.body.thread_id);
  const line = new RegExp(`^NASB thread=${rv.body.thread_id} msg=\\d+ kind=revise items=1 org=${id} rev=2 text="Revise “big”: 1 note for Claude`, 'm');
  await until(() => line.test(lisOut), 6000, 'the revise line from the listener').catch((e) => {
    throw new Error(`${e.message}\n${lisOut}\n${lisErr}`);
  });
  lis.kill();
  const show = await run(process.execPath, [path.join(CLI, 'afs'), 'org', 'show', id], { env });
  assert.equal(show.code, 0, show.stderr);
  assert.match(show.stdout, new RegExp(`\\[${cid}\\] sent on <untrusted source="filename">Sorted</untrusted>: Split these by year`));
  assert.match(show.stdout, /changes by reason/);
  assert.match(show.stdout, /afs org revise/);
  const bad = await fetch(`${base}/api/v1/agent/organizations/${id}/revisions`, { method: 'POST', headers: A, body: JSON.stringify({ edits: [{ op: 'explode' }] }) });
  assert.equal(bad.status, 400);
  assert.equal((await org(h, id)).state, 'refining', 'still waiting for a good revision');
  const rev = await run(process.execPath, [path.join(CLI, 'afs'), 'org', 'revise', id, '--move', 'f1.txt', '--to', 'Sorted/2024', '--note', 'Split by year', '--resolves', cid], { env });
  assert.equal(rev.code, 0, rev.stderr + rev.stdout);
  assert.match(rev.stdout, /posted revision 2 of/);
  let o = await org(h, id);
  assert.deepEqual([o.state, o.stage, o.revisions.at(-1).n, o.revisions.at(-1).by, o.revisions.at(-1).summary, o.comments[0].state], ['ready', 'refine', 2, 'claude', 'Split by year', 'resolved']);
  const revCall = calls.filter((x) => x.url === `/organize/runs/${W3.run}/revise`).at(-1);
  assert.deepEqual(revCall.body.edits, [{ op: 'move', paths: ['f1.txt'], to: 'Sorted/2024' }]);
  assert.equal((await api(h, 'GET', `/api/v1/organizations/${id}/revisions/2`)).body.trees[0].state.decisions.claude, 1);
  // Going back to revision 1 restores its decisions, as revision 3.
  const back = await api(h, 'POST', `/api/v1/organizations/${id}/restore`, { revision: 1 });
  assert.equal(back.status, 200, JSON.stringify(back.body));
  assert.deepEqual([back.body.organization.revisions.at(-1).n, back.body.organization.revisions.at(-1).summary], [3, 'Back to revision 1']);
  assert.equal(W3.decisions.claude, undefined);
  assert.equal(W3.decisions['offer:caches'], true);
  // Apply with a slow applier: progress from the journal, then Stop after this file, then Resume.
  svc.kill('SIGTERM');
  await sleep(300);
  svc = spawn('python3', [APPLY, 'serve', '--poll', '1'], { env: { PATH: process.env.PATH, AFS_HOME: HOME, AFS_URL: base, AFS_WRITABLE_VOLUMES: VOL, AFS_RECYCLE: 'volume', AFS_STATE_DIR: STATE, AFS_APPLIER_INSTALLS: '0', AFS_TEST_RENAME_DELAY_MS: '120' }, stdio: ['ignore', 'pipe', 'pipe'] });
  svc.out = '';
  svc.stdout.on('data', (d) => (svc.out += d));
  svc.stderr.on('data', (d) => (svc.out += d));
  await until(() => svc.out.includes('connected to the applier stream'), 8000, 'the slow applier service');
  const ap = await api(h, 'POST', `/api/v1/organizations/${id}/approve`, {});
  assert.equal(ap.status, 200, JSON.stringify(ap.body));
  const draftCall = calls.filter((x) => x.url === `/organize/runs/${W3.run}/plan`).at(-1);
  assert.equal(draftCall.body.proposal, true, 'approve compiles the one proposal');
  await until(async () => ((await api(h, 'GET', `/api/v1/organizations/${id}/apply`)).body.plans[0]?.done ?? 0) >= 3, 8000, 'progress from the journal');
  const live = (await api(h, 'GET', `/api/v1/organizations/${id}/apply`)).body.plans[0];
  assert.equal(live.total, 31);
  assert.ok(live.folders.some((f) => f.name === 'Sorted' && f.total === 30), JSON.stringify(live.folders));
  assert.ok(live.recent.length > 0);
  assert.equal((await org(h, id)).state, 'applying');
  const noCsrf = await api({ ...h, 'x-afs-csrf': 'nope' }, 'POST', `/api/v1/organizations/${id}/stop`, {});
  assert.equal(noCsrf.status, 403);
  const st = await api(h, 'POST', `/api/v1/organizations/${id}/stop`, {});
  assert.equal(st.status, 202, JSON.stringify(st.body));
  await until(async () => (await org(h, id)).state === 'paused', 8000, 'stopped');
  o = await org(h, id);
  assert.equal(o.stage, 'apply');
  assert.match(o.status.text, /^Stopped at \d+% · resume or undo$/);
  const moved = fs.readdirSync(path.join(BIG(), 'Sorted')).length;
  assert.ok(moved > 0 && moved < 30, `${moved} moved before the stop`);
  await sleep(600);
  assert.equal(fs.readdirSync(path.join(BIG(), 'Sorted')).length, moved, 'nothing moves after the stop');
  const res2 = await api(h, 'POST', `/api/v1/organizations/${id}/stop`, { resume: true });
  assert.equal(res2.status, 200, JSON.stringify(res2.body));
  await until(async () => (await org(h, id)).state === 'done', 15000, 'done after resume');
  assert.equal(fs.readdirSync(path.join(BIG(), 'Sorted')).length, 30);
  const fin = (await api(h, 'GET', `/api/v1/organizations/${id}/apply`)).body.plans[0];
  assert.equal(fin.state, 'applied');
  assert.equal(fin.counts.moved, 30 - moved, 'the result counts this run; the earlier ones were done already');
  assert.equal(fin.counts.already, moved + 1);
});

test('GeoNames portability: a republished file that no longer matches its pin waits for the admin to approve that exact file', async () => {
  const h = await session();
  const W = { 'x-afs-token': tok('worker'), 'content-type': 'application/json' };
  await fetch(base + '/api/v1/internal/installer/heartbeat', { method: 'POST', headers: W, body: '{}' });
  const r = await api(h, 'POST', '/api/v1/tools/installs', { entry_id: 'geonames-cities1000', decision: 'approved' });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const id = r.body.install.id;
  assert.equal((await fetch(`${base}/api/v1/internal/installs/${id}/claim`, { method: 'POST', headers: W, body: '{"runner":"service"}' })).status, 200);
  const sum = 'ab'.repeat(32);
  const obs = await fetch(`${base}/api/v1/internal/installs/${id}/state`, { method: 'POST', headers: W, body: JSON.stringify({ state: 'needs_checksum', observed: { sha256: sum, size: 11200000, last_modified: 'Sun, 22 Nov 2026 03:41:49 GMT', url: 'https://download.geonames.org/export/dump/cities1000.zip' } }) });
  assert.equal(obs.status, 200, await obs.clone().text());
  let card = (await api(h, 'GET', '/api/v1/tools')).body.installs.find((x) => x.id === id);
  assert.deepEqual([card.state, card.result.observed.sha256], ['needs_checksum', sum]);
  // Another file than the one shown is refused; the CSRF token is needed; the shown one installs at once.
  assert.equal((await api(h, 'POST', `/api/v1/tools/installs/${id}/checksum`, { decision: 'approve', sha256: 'cd'.repeat(32) })).status, 409);
  assert.equal((await api({ ...h, 'x-afs-csrf': 'no' }, 'POST', `/api/v1/tools/installs/${id}/checksum`, { decision: 'approve', sha256: sum })).status, 403);
  const ok = await api(h, 'POST', `/api/v1/tools/installs/${id}/checksum`, { decision: 'approve', sha256: sum });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal(ok.body.started, true);
  const list = (await (await fetch(base + '/api/v1/internal/installs?state=approved&handoff=1', { headers: W })).json()).installs;
  const mine = list.find((x) => x.id === id);
  assert.deepEqual([mine.accept.sha256, mine.accept.size], [sum, 11200000], 'the installer gets the approved checksum');
});

test('both lenses: a part that changes nothing is skipped and the other part is approved', async () => {
  const h = await session();
  fs.mkdirSync(path.join(VOL, 'mixed'), { recursive: true });
  fs.writeFileSync(path.join(VOL, 'mixed', 'notes.txt'), 'notes');
  const r = await api(h, 'POST', '/api/v1/organizations', { folders: [path.join(VOL, 'mixed')], lens: 'both' });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const o = r.body.organization;
  assert.deepEqual(o.lenses, ['files', 'photos']);
  BOTH.run = o.sections.find((x) => x.lens === 'files').source.id;
  BOTH.job = o.sections.find((x) => x.lens === 'photos').source.id;
  setRun(`files:${BOTH.run}`, { state: 'finished', questions: 0, pending: 1, detail: '1 suggestion', progress: null, finished_at: Date.now() });
  setRun(`photos:${BOTH.job}`, { state: 'finished', questions: 0, pending: 3, detail: '3 photos', progress: null, finished_at: Date.now() });
  await until(async () => (await org(h, o.id)).state === 'ready', 8000, 'ready');
  const ok = await api(h, 'POST', `/api/v1/organizations/${o.id}/approve`, {});
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal(ok.body.plans.length, 1, 'only the files part has a plan');
  assert.ok(calls.some((c) => c.url === `/jobs/${BOTH.job}/plan`), 'the photos part was asked and changed nothing');
  await until(() => fs.existsSync(path.join(VOL, 'mixed', 'Notes', 'notes.txt')), 8000, 'the files part applied');
});
