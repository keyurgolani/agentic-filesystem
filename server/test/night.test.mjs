// Cheaper bulk passes and night scheduling (Claude-first wave 4, WP-C12b): Deep work runs at night, never in the busy
// windows (a 02:00 system update by default, the index crawl at index.schedule), two runs at a time while it does; the easy
// tier stays off until both tiers' scores on the labelled set say it passed, and the routing says why and how to run it.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFile } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { window as nightWindow, parseRanges, crawlRange } from '../src/night.js';

const REPO = new URL('../../', import.meta.url).pathname;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'afs-night-'));
const VOL = path.join(tmp, 'vol');
const DATA = path.join(tmp, 'data');
const PW = 'test-only-password-night';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const run = (cmd, args, opts) => new Promise((res) => execFile(cmd, args, opts, (err, stdout, stderr) => res({ code: err ? err.code ?? 1 : 0, stdout, stderr })));
const freePort = () => new Promise((r) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => r(port)); }); });
const tok = (n) => fs.readFileSync(path.join(DATA, 'server', 'secrets', `${n}.token`), 'utf8').trim();
const AG = () => ({ authorization: 'Bearer ' + tok('agent'), 'content-type': 'application/json' });
const RU = () => ({ authorization: 'Bearer ' + tok('runner'), 'content-type': 'application/json' });
const at = (h, m = 0) => new Date(2026, 10, 23, h, m, 0).getTime();
let server;
let base;
let fake;

test('the night window: open at night, shut by day and in the busy windows (the update, the crawl)', () => {
  const o = { start: '22:00', end: '07:00', avoid: '01:45-02:45', crawlTime: '03:30' };
  assert.equal(nightWindow(at(23), o).open, true);
  assert.equal(nightWindow(at(5), o).open, true);
  const noon = nightWindow(at(12), o);
  assert.equal(noon.open, false);
  assert.equal(new Date(noon.next).getHours(), 22, 'opens at 22:00');
  assert.match(noon.why, /Deep work runs at night \(22:00–07:00, not 01:45–02:45 or 03:20–04:20\)/);
  const upd = nightWindow(at(2, 0), o);
  assert.equal(upd.open, false, 'the 02:00 update');
  assert.match(upd.why, /busy/);
  assert.equal(new Date(upd.next).getHours() * 60 + new Date(upd.next).getMinutes(), 2 * 60 + 45);
  assert.equal(nightWindow(at(3, 40), o).open, false, 'the 03:30 crawl');
  assert.equal(nightWindow(at(4, 30), o).open, true);
  assert.deepEqual(parseRanges('01:45-02:45, 3:20-4:20'), [[105, 165], [200, 260]]);
  assert.deepEqual(crawlRange('00:05'), [[1435, 55]], 'a window across midnight');
  assert.equal(nightWindow(at(0, 30), { ...o, crawlTime: '00:05' }).open, false);
});

before(async () => {
  fs.mkdirSync(path.join(VOL, 'lib'), { recursive: true });
  fs.writeFileSync(path.join(VOL, 'lib', 'a.txt'), 'a');
  fs.mkdirSync(DATA, { recursive: true });
  assert.equal((await run(process.execPath, [path.join(REPO, 'server/src/init.js')], { env: { PATH: process.env.PATH, DATA_ROOT: DATA } })).code, 0);
  fake = http.createServer((req, res) => {
    let b = '';
    req.on('data', (c) => (b += c));
    req.on('end', () => {
      const body = b ? JSON.parse(b) : null;
      res.setHeader('content-type', 'application/json');
      const send = (o, st = 200) => ((res.statusCode = st), res.end(JSON.stringify(o)));
      if (req.url === '/organize/analyze') return send({ run: { id: 1, folder: body.folder, status: 'queued' } }, 201);
      if (/^\/organize\/runs\/\d+\/decisions$/.test(req.url)) return send({ decisions: {} });
      if (req.url.startsWith('/organizers')) return send({ organizers: [] });
      if (req.url === '/agent/difficulty') return send({ agreement: null, margin: null, review: 0 });
      send({});
    });
  }).listen(0, '127.0.0.1');
  await new Promise((r) => fake.once('listening', r));
  const port = await freePort();
  // A night window that is shut now (it starts in two hours), whatever the clock says.
  const d = new Date(Date.now() + 2 * 3600_000);
  const e = new Date(Date.now() + 3 * 3600_000);
  const hm = (x) => `${String(x.getHours()).padStart(2, '0')}:${String(x.getMinutes()).padStart(2, '0')}`;
  server = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', path.join(REPO, 'server/src/index.js')], {
    env: { PATH: process.env.PATH, DATA_DIR: path.join(DATA, 'server'), AFS_VOLUMES: VOL, AFS_WRITABLE_VOLUMES: VOL, AFS_VOLUME_MODE: 'folders', AFS_RECYCLE: 'volume',
      PORT: String(port), CRAWL_TIME: '04:44', AFS_PASSWORD: PW, WORKER_URL: `http://127.0.0.1:${fake.address().port}`, AFS_NIGHT_START: hm(d), AFS_NIGHT_END: hm(e), AFS_NIGHT_AVOID: '' },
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

test('a Deep queue waits for the night; Quick and Thorough do not; the runner gets one run at a time by day', async () => {
  const h = await session();
  const o = (await call(h, 'POST', '/api/v1/organizations', { folders: [path.join(VOL, 'lib')], lens: 'files' })).body.organization;
  const v = await call(h, 'POST', `/api/v1/organizations/${o.id}/tasks`, { depth: 'deep', confirm: true });
  assert.equal(v.status, 200, JSON.stringify(v.body));
  const first = v.body.tasks[0];
  assert.equal(first.state, 'pending');
  assert.match(first.waiting, /Deep work runs at night/);
  const r = await call(RU(), 'GET', '/api/v1/agent/runner');
  assert.equal(r.body.concurrency, 1);
  assert.equal(r.body.night.open, false);
  // Thorough goes now.
  fs.mkdirSync(path.join(VOL, 'lib2'), { recursive: true });
  fs.writeFileSync(path.join(VOL, 'lib2', 'b.txt'), 'b');
  const o2 = (await call(h, 'POST', '/api/v1/organizations', { folders: [path.join(VOL, 'lib2')], lens: 'files' })).body.organization;
  const v2 = await call(h, 'POST', `/api/v1/organizations/${o2.id}/tasks`, { depth: 'thorough', confirm: true });
  assert.equal(v2.body.tasks[0].state, 'offered');
});

test('the easy tier: off with why and how; the server decides from both tiers\' scores', async () => {
  const g0 = await call(AG(), 'GET', '/api/v1/agent/routing');
  assert.equal(g0.body.routing.tiers.find((t) => t.tier === 'easy').on, false);
  assert.match(g0.body.routing.easy_gate.why, /needs Samples/);
  assert.match(g0.body.routing.easy_gate.how, /afs routing easy-gate/);
  const fail = await call(AG(), 'POST', '/api/v1/agent/routing/easy-gate', { report: { easy: { accuracy: 0.93, screenshots_precision: 0.96, recall: { P: 0.95, D: 0.91, F: 0.9 }, wrong_at_auto: 0.005, passed: true },
    normal: { accuracy: 0.96 }, n: 475 } });
  assert.equal(fail.status, 200, JSON.stringify(fail.body));
  assert.equal(fail.body.gate.passed, false, 'three points below normal: a boolean in the report is ignored');
  assert.match(fail.body.gate.report.why, /accuracy/);
  assert.equal(fail.body.routing.tiers.find((t) => t.tier === 'easy').on, false);
  const ok = await call(AG(), 'POST', '/api/v1/agent/routing/easy-gate', { report: { easy: { accuracy: 0.955, screenshots_precision: 0.96, recall: { P: 0.95, D: 0.91, F: 0.9 }, wrong_at_auto: 0.005 },
    normal: { accuracy: 0.962 }, n: 475 } });
  assert.equal(ok.body.gate.passed, true);
  assert.equal(ok.body.routing.tiers.find((t) => t.tier === 'easy').on, true);
  assert.equal(ok.body.routing.kinds.review, 'easy', 'bulk checks start at easy once it passed');
  assert.equal((await call(AG(), 'POST', '/api/v1/agent/routing/easy-gate', { report: { easy: {} } })).status, 400);
});
