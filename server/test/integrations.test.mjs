// WP20-WP23 on the server: a host scan only creates `found` rows; Docker bind mounts become owned and in-use
// roots (broad mounts only warn); agents and the applier can report scans but never enable, grant trust or set
// keys; a key is write-only (never in the API, the events or the log); a plan touching another app's folder
// is refused before it is stored; the applier's pre-flight blocks seeding files and, while a protecting
// service can't be asked, its whole folder (until the admin chooses "apply anyway"); synced changes need an
// explicit acknowledgement; no compose service gets the Docker socket.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFile } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

const REPO = new URL('../../', import.meta.url).pathname;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'afs-int-'));
const VOL = path.join(tmp, 'vol');
const DATA = path.join(tmp, 'data');
const PW = 'test-only-password-int';
const KEY = 'sk-test-ONLY-0123456789abcdef-not-real';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const run = (cmd, args, opts) => new Promise((res) => execFile(cmd, args, opts, (err, stdout, stderr) => res({ code: err ? err.code ?? 1 : 0, stdout, stderr })));
const freePort = () => new Promise((r) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => r(port)); }); });
let server;
let worker;
let base;
let log = '';
const workerCalls = [];
let inUseAnswer = () => ({ results: {} });
let factsAnswer = () => ({ snapshot: { checked: 0, restorable: 0, label: null }, synced: [], needs_ack: [] });

const tok = (n) => fs.readFileSync(path.join(DATA, 'server', 'secrets', `${n}.token`), 'utf8').trim();
const agentH = () => ({ authorization: 'Bearer ' + tok('agent'), 'content-type': 'application/json' });
const applierH = () => ({ authorization: 'Bearer ' + tok('applier'), 'content-type': 'application/json' });
const workerH = () => ({ 'x-afs-token': tok('worker'), 'content-type': 'application/json' });
async function session() {
  const r = await fetch(base + '/api/auth/login', { method: 'POST', headers: { 'content-type': 'application/json', Origin: base }, body: JSON.stringify({ password: PW }) });
  const cookie = r.headers.get('set-cookie').split(';')[0];
  const { csrf } = await (await fetch(base + '/api/auth/status', { headers: { cookie } })).json();
  return { cookie, Origin: base, 'content-type': 'application/json', 'x-afs-csrf': csrf };
}
const J = async (r) => ({ status: r.status, body: await r.json().catch(() => null) });

const DL = () => path.join(VOL, 'downloads');
const MOVIES = () => path.join(VOL, 'movies');
function report() {
  return {
    version: 1, source: 'host-scan', host: 'testhost', docker: true,
    containers: [
      { name: 'qbittorrent', image: 'lscr.io/linuxserver/qbittorrent:latest', kind: 'qbittorrent', exposed: [8080], ports: [], networks: [], parent: 'vpn',
        mounts: [{ type: 'bind', source: DL(), destination: '/downloads', rw: true }, { type: 'bind', source: '/var/run/docker.sock', destination: '/var/run/docker.sock', rw: true }] },
      { name: 'radarr', image: 'lscr.io/linuxserver/radarr:latest', kind: 'radarr', exposed: [7878], ports: [{ container_port: 7878, host_port: 17878, host_ip: '0.0.0.0', proto: 'tcp' }], networks: ['lan'],
        mounts: [{ type: 'bind', source: MOVIES(), destination: '/movies', rw: true }, { type: 'bind', source: DL(), destination: '/downloads', rw: true }] },
      { name: 'filebrowser', image: 'filebrowser/filebrowser', kind: null, exposed: [80], ports: [], networks: [], mounts: [{ type: 'bind', source: VOL, destination: '/srv', rw: true }] },
      { name: 'appdb', image: 'postgres:16', kind: null, exposed: [5432], ports: [], networks: [], mounts: [{ type: 'bind', source: path.join(VOL, 'stack', 'db'), destination: '/var/lib/postgresql/data', rw: true }] },
    ],
    snaps: [{ name: 'plexmediaserver', version: '1.43' }], binaries: {}, units: [], config_paths: [],
    http: [{ kind: 'plex', port: 32400, path: '/identity', status: 200, match: true }],
  };
}

before(async () => {
  for (const d of ['downloads/done', 'movies/Film (2020)', 'stack/db', 'inbox', 'Docs']) fs.mkdirSync(path.join(VOL, d), { recursive: true });
  fs.writeFileSync(path.join(VOL, 'downloads', 'done', 'seeding.mkv'), 'x'.repeat(100));
  fs.writeFileSync(path.join(VOL, 'downloads', 'done', 'finished.iso'), 'y'.repeat(100));
  fs.writeFileSync(path.join(VOL, 'movies', 'Film (2020)', 'Film.mkv'), 'z'.repeat(100));
  fs.writeFileSync(path.join(VOL, 'inbox', 'a.txt'), 'a');
  fs.mkdirSync(DATA, { recursive: true });
  assert.equal((await run(process.execPath, [path.join(REPO, 'server/src/init.js')], { env: { PATH: process.env.PATH, DATA_ROOT: DATA } })).code, 0);
  // A stand-in worker: answers the integration routes the server calls and records them.
  const wport = await freePort();
  worker = http.createServer(async (req, res) => {
    let b = '';
    for await (const c of req) b += c;
    workerCalls.push({ url: req.url, body: b });
    const body = b ? JSON.parse(b) : {};
    const out = req.url === '/integrations/in-use' ? inUseAnswer(body) : req.url === '/integrations/plan-facts' ? factsAnswer(body) : req.url === '/plans/validate' ? { refusals: [] } : { ok: true };
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(out));
  }).listen(wport, '127.0.0.1');
  const port = await freePort();
  server = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', path.join(REPO, 'server/src/index.js')], {
    env: { PATH: process.env.PATH, DATA_DIR: path.join(DATA, 'server'), AFS_VOLUMES: VOL, AFS_WRITABLE_VOLUMES: VOL, AFS_VOLUME_MODE: 'folders', AFS_RECYCLE: 'volume',
      PORT: String(port), CRAWL_TIME: '04:44', AFS_PASSWORD: PW, WORKER_URL: `http://127.0.0.1:${wport}` },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  server.stdout.on('data', (d) => (log += d));
  server.stderr.on('data', (d) => (log += d));
  base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 100 && !(await fetch(base + '/api/health').catch(() => null)); i++) await sleep(100);
});
after(async () => {
  server?.kill();
  worker?.close();
  await sleep(200);
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('a host scan (agent token) creates found rows only, with owned and in-use roots from the Docker mounts', async () => {
  const r = await J(await fetch(base + '/api/v1/agent/integrations/scan', { method: 'POST', headers: agentH(), body: JSON.stringify(report()) }));
  assert.equal(r.status, 200, log);
  const l = (await J(await fetch(base + '/api/v1/agent/integrations', { headers: agentH() }))).body;
  const kinds = Object.fromEntries(l.integrations.map((x) => [x.kind, x]));
  for (const k of ['docker-mounts', 'qbittorrent', 'radarr', 'plex']) assert.equal(kinds[k]?.state, 'found', k);
  assert.equal(kinds.qbittorrent.base_url, 'http://vpn:8080', 'a container in another one\'s network is reached through it');
  assert.equal(kinds.radarr.base_url, 'http://radarr:7878');
  // downloads: an in-use root (a download client writes it), not "owned" by radarr; movies: owned, accepts new files.
  assert.deepEqual(l.protections.in_use.map((x) => x.host_path), [DL()]);
  const owned = Object.fromEntries(l.protections.owned.map((x) => [x.host_path, x]));
  assert.ok(owned[MOVIES()]?.accept_new);
  assert.ok(owned[path.join(VOL, 'stack', 'db')] && !owned[path.join(VOL, 'stack', 'db')].accept_new);
  assert.ok(!owned[VOL], 'a container writing a whole volume only warns (too broad to protect)');
  assert.ok(!l.protections.owned.some((x) => x.host_path.includes('docker.sock')));
  assert.equal(kinds['docker-mounts'].evidence.broad[0].host_path, VOL);
  // A second scan refreshes; it never creates duplicates.
  await fetch(base + '/api/v1/agent/integrations/scan', { method: 'POST', headers: agentH(), body: JSON.stringify(report()) });
  const l2 = (await J(await fetch(base + '/api/v1/agent/integrations', { headers: agentH() }))).body;
  assert.equal(l2.integrations.length, l.integrations.length);
  // The applier service's daily scan uses its own route and token.
  assert.equal((await fetch(base + '/api/v1/applier/integrations/scan', { method: 'POST', headers: applierH(), body: JSON.stringify(report()) })).status, 200);
});

test('agents and the applier can never enable, change trust or set a key; the admin can (session + CSRF)', async () => {
  const id = 'qbittorrent-1';
  for (const [url, method, body] of [[`/api/v1/integrations/${id}/enable`, 'POST', '{}'], [`/api/v1/integrations/${id}`, 'PATCH', '{"trust":"write"}'], [`/api/v1/integrations/${id}/secret`, 'PUT', JSON.stringify({ api_key: KEY })]]) {
    for (const h of [agentH(), applierH(), workerH()]) assert.equal((await fetch(base + url, { method, headers: h, body })).status, 403, `${method} ${url}`);
  }
  const h = await session();
  assert.equal((await fetch(`${base}/api/v1/integrations/${id}/enable`, { method: 'POST', headers: { ...h, 'x-afs-csrf': 'nope' }, body: '{}' })).status, 403, 'CSRF');
  let r = await J(await fetch(`${base}/api/v1/integrations/${id}/enable`, { method: 'POST', headers: h, body: '{}' }));
  assert.equal(r.body.integration.state, 'needs_key');
  r = await J(await fetch(`${base}/api/v1/integrations/${id}/secret`, { method: 'PUT', headers: h, body: JSON.stringify({ api_key: KEY }) }));
  assert.equal(r.status, 200);
  assert.equal(r.body.integration.state, 'enabled');
  assert.equal(r.body.integration.key.set, true);
  const fp = path.join(DATA, 'server', 'secrets', 'integrations', `${id}.json`);
  assert.equal(fs.statSync(fp).mode & 0o777, 0o600);
  // The worker can read it (its token), only for an enabled row.
  r = await J(await fetch(`${base}/api/v1/internal/integrations/${id}/secret`, { headers: workerH() }));
  assert.equal(r.body.key.api_key, KEY);
  assert.equal((await fetch(`${base}/api/v1/internal/integrations/radarr-1/secret`, { headers: workerH() })).status, 403);
  // Nowhere else: not in the API (UI or agent), the event log, the integration log or the server log.
  const everything = [
    await (await fetch(base + '/api/v1/integrations', { headers: h })).text(),
    await (await fetch(base + '/api/v1/agent/integrations', { headers: agentH() })).text(),
    await (await fetch(base + '/api/v1/events/log?after=0&limit=1000', { headers: h })).text(),
    await (await fetch(`${base}/api/v1/integrations/${id}/log`, { headers: h })).text(),
    log,
  ].join('\n');
  assert.ok(!everything.includes(KEY), 'the key leaked');
  assert.ok(everything.includes('key set'), 'the log says a key was set');
});

test('a plan that moves something inside another app\'s folder is refused before it is stored', async () => {
  const h = await session();
  // Moving a file out of Radarr's library: refused (owned root).
  let r = await J(await fetch(base + '/api/threads', { method: 'POST', headers: h, body: JSON.stringify({ text: '', action: { type: 'move', sources: [path.join(MOVIES(), 'Film (2020)')], dest: path.join(VOL, 'Docs') } }) }));
  assert.equal(r.status, 409, JSON.stringify(r.body));
  assert.match(r.body.error, /Written by container radarr/);
  // Recycling the stack's database folder: refused.
  r = await J(await fetch(base + '/api/threads', { method: 'POST', headers: h, body: JSON.stringify({ text: '', action: { type: 'trash', sources: [path.join(VOL, 'stack')] } }) }));
  assert.equal(r.status, 409);
  // Adding a file to the library (it accepts new files) is fine, and the plan carries the root as a unit.
  r = await J(await fetch(base + '/api/threads', { method: 'POST', headers: h, body: JSON.stringify({ text: '', action: { type: 'move', sources: [path.join(VOL, 'inbox', 'a.txt')], dest: MOVIES() } }) }));
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const plan = JSON.parse(fs.readFileSync(path.join(DATA, 'server', 'plans', `${r.body.plan}.json`), 'utf8'));
  assert.deepEqual(plan.units.map((u) => [u.root, u.policy, u.accept_new, u.source]), [[MOVIES(), 'app-owned', true, 'integration:docker-mounts-1']]);
});

test('pre-flight: a seeding file stays; while qBittorrent can\'t be asked its folder stays (until "apply anyway"); owned roots stay', async () => {
  const h = await session();
  const seeding = path.join(DL(), 'done', 'seeding.mkv');
  const finished = path.join(DL(), 'done', 'finished.iso');
  // A plan Claude proposed (stored as proposed) that moves both downloads and one more file.
  const ops = [{ op: 'move', src: seeding, dst: path.join(VOL, 'Docs', 'seeding.mkv') }, { op: 'move', src: finished, dst: path.join(VOL, 'Docs', 'finished.iso') }];
  // In-use folders are not owned: an agent's plan there can be proposed, the pre-flight decides at apply time.
  let r = await J(await fetch(base + '/api/v1/agent/plans', { method: 'POST', headers: agentH(), body: JSON.stringify({ title: 'downloads', ops }) }));
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const pid = r.body.plan.id;
  // qBittorrent enabled with a key: the worker answers; only the seeding file is blocked.
  inUseAnswer = (b) => ({ results: { 'qbittorrent-1': { available: true, in_use: { [seeding]: 'Seeding in qBittorrent: seeding.mkv, ratio 1.3' } } } });
  r = await J(await fetch(`${base}/api/v1/applier/plans/${pid}/preflight`, { method: 'POST', headers: applierH(), body: '{}' }));
  assert.deepEqual(r.body.blocked.map((b) => [b.src, b.kind]), [[seeding, 'in_use']]);
  assert.match(r.body.blocked[0].reason, /Seeding in qBittorrent/);
  const ask = workerCalls.filter((c) => c.url === '/integrations/in-use').at(-1);
  assert.deepEqual(JSON.parse(ask.body).checks[0].paths.sort(), [finished, seeding].sort());
  // qBittorrent can't be asked: both are blocked as unverified.
  inUseAnswer = () => ({ results: { 'qbittorrent-1': { available: false, error: 'cannot reach vpn:8080' } } });
  r = await J(await fetch(`${base}/api/v1/applier/plans/${pid}/preflight`, { method: 'POST', headers: applierH(), body: '{}' }));
  assert.deepEqual(r.body.blocked.map((b) => b.kind), ['unverified', 'unverified']);
  // The admin chooses "apply anyway": unverified blocks go, logged; an agent can't choose it.
  assert.equal((await fetch(`${base}/api/v1/plans/${pid}/ack`, { method: 'POST', headers: agentH(), body: '{"kind":"unverified"}' })).status, 403);
  assert.equal((await fetch(`${base}/api/v1/plans/${pid}/ack`, { method: 'POST', headers: h, body: '{"kind":"unverified"}' })).status, 200);
  r = await J(await fetch(`${base}/api/v1/applier/plans/${pid}/preflight`, { method: 'POST', headers: applierH(), body: '{}' }));
  assert.deepEqual(r.body.blocked, []);
  assert.equal(r.body.overridden, 2);
  // ...but a confirmed seeding file is never overridden.
  inUseAnswer = () => ({ results: { 'qbittorrent-1': { available: true, in_use: { [seeding]: 'Seeding in qBittorrent' } } } });
  r = await J(await fetch(`${base}/api/v1/applier/plans/${pid}/preflight`, { method: 'POST', headers: applierH(), body: '{}' }));
  assert.deepEqual(r.body.blocked.map((b) => b.src), [seeding]);
  // A disabled qBittorrent: the folder is blocked without asking the worker.
  await fetch(`${base}/api/v1/integrations/qbittorrent-1/disable`, { method: 'POST', headers: h, body: '{}' });
  const before = workerCalls.length;
  const r2 = await J(await fetch(base + '/api/v1/agent/plans', { method: 'POST', headers: agentH(), body: JSON.stringify({ title: 'again', ops: [ops[1]] }) }));
  r = await J(await fetch(`${base}/api/v1/applier/plans/${r2.body.plan.id}/preflight`, { method: 'POST', headers: applierH(), body: '{}' }));
  assert.equal(r.body.blocked[0].kind, 'unverified');
  assert.match(r.body.blocked[0].reason, /Downloads of qBittorrent/);
  assert.equal(workerCalls.slice(before).filter((c) => c.url === '/integrations/in-use').length, 0);
});

test('ignoring an integration drops its protection; protect_found off means only enabled ones protect', async () => {
  const h = await session();
  const get = async () => (await J(await fetch(base + '/api/v1/integrations', { headers: h }))).body;
  assert.ok((await get()).protections.owned.some((x) => x.host_path === MOVIES()));
  await fetch(`${base}/api/v1/integrations/docker-mounts-1/ignore`, { method: 'POST', headers: h, body: '{}' });
  assert.ok(!(await get()).protections.owned.some((x) => x.host_path === MOVIES()));
  await fetch(`${base}/api/v1/integrations/docker-mounts-1/unignore`, { method: 'POST', headers: h, body: '{}' });
  assert.equal((await fetch(base + '/api/v1/settings/integrations.protect_found', { method: 'PUT', headers: h, body: '{"value":false}' })).status, 200);
  assert.ok(!(await get()).protections.owned.some((x) => x.host_path === MOVIES()), 'found only: no protection');
  await fetch(`${base}/api/v1/integrations/docker-mounts-1/enable`, { method: 'POST', headers: h, body: '{}' });
  assert.ok((await get()).protections.owned.some((x) => x.host_path === MOVIES()), 'confirmed: protected');
  await fetch(base + '/api/v1/settings/integrations.protect_found', { method: 'PUT', headers: h, body: '{"value":null}' });
});

test('a change in a synced folder needs the admin\'s acknowledgement; the UI sends it with ack', async () => {
  const h = await session();
  factsAnswer = () => ({ synced: [{ by: 'Syncthing', label: 'Synced by Syncthing: a move or recycle here repeats on every synced device', folder: path.join(VOL, 'inbox') }], needs_ack: ['synced'] });
  fs.writeFileSync(path.join(VOL, 'inbox', 'b.txt'), 'b');
  const body = { text: '', action: { type: 'trash', sources: [path.join(VOL, 'inbox', 'b.txt')] } };
  let r = await J(await fetch(base + '/api/threads', { method: 'POST', headers: h, body: JSON.stringify(body) }));
  assert.equal(r.status, 409);
  assert.equal(r.body.code, 'needs_ack');
  assert.equal(r.body.ack, 'synced');
  r = await J(await fetch(base + '/api/threads', { method: 'POST', headers: h, body: JSON.stringify({ ...body, ack: ['synced'] }) }));
  assert.equal(r.status, 201, JSON.stringify(r.body));
  factsAnswer = () => ({ synced: [], needs_ack: [] });
});

test('base URLs must be on the LAN; keys only take the kind\'s fields', async () => {
  const h = await session();
  for (const u of ['http://example.com:8080', 'https://8.8.8.8', 'http://user:pw@nas.lan:5000', 'ftp://nas.lan'])
    assert.equal((await fetch(base + '/api/v1/integrations', { method: 'POST', headers: h, body: JSON.stringify({ kind: 'tika', base_url: u }) })).status, 400, u);
  const ok = await J(await fetch(base + '/api/v1/integrations', { method: 'POST', headers: h, body: JSON.stringify({ kind: 'tika', base_url: 'http://tika.example.lan:9998' }) }));
  assert.equal(ok.status, 201);
  assert.equal((await fetch(`${base}/api/v1/integrations/radarr-1/secret`, { method: 'PUT', headers: h, body: JSON.stringify({ password: 'x' }) })).status, 400);
  // A content-sending integration can't be enabled without the notice.
  const e = await J(await fetch(`${base}/api/v1/integrations/${ok.body.integration.id}/enable`, { method: 'POST', headers: h, body: '{}' }));
  assert.equal(e.status, 400);
  assert.equal(e.body.code, 'content_ack');
  assert.equal((await fetch(`${base}/api/v1/integrations/${ok.body.integration.id}/enable`, { method: 'POST', headers: h, body: '{"content_ack":true}' })).status, 200);
});

test('cloud services: their own hosts over HTTPS only; the key is write-only; Azure needs your resource', async () => {
  const h = await session();
  const add = async (body) => J(await fetch(base + '/api/v1/integrations', { method: 'POST', headers: h, body: JSON.stringify(body) }));
  for (const u of ['http://api.openai.com/v1', 'https://api.openai.com.evil.example/v1', 'https://api.openai.com:8443/v1', 'https://user:pw@api.openai.com/v1',
    'https://api.openai.com/v1?x=1', 'https://198.51.100.5/v1', 'https://api.anthropic.com/v1'])
    assert.equal((await add({ kind: 'openai', base_url: u })).status, 400, u);
  const o = await add({ kind: 'openai' });
  assert.equal(o.status, 201);
  assert.equal(o.body.integration.base_url, 'https://api.openai.com/v1', 'the vendor\'s own address by default');
  assert.equal(o.body.integration.where, 'cloud');
  assert.ok(o.body.integration.data_leaves && o.body.integration.pricing && o.body.integration.docs_url);
  assert.equal((await add({ kind: 'azure-openai' })).status, 400, 'Azure: your resource\'s address is needed');
  assert.equal((await add({ kind: 'azure-openai', base_url: 'https://example.openai.azure.com.evil.example/openai/v1' })).status, 400);
  assert.equal((await add({ kind: 'azure-openai', base_url: 'https://my-resource.openai.azure.com/openai/v1' })).status, 201);
  assert.equal((await add({ kind: 'docker-mounts', base_url: 'http://nas.example.lan' })).status, 400, 'local kinds are found, not added');
  const id = o.body.integration.id;
  // Enabling a cloud service shows what leaves the machine first.
  const e = await J(await fetch(`${base}/api/v1/integrations/${id}/enable`, { method: 'POST', headers: h, body: '{}' }));
  assert.equal(e.body.code, 'content_ack');
  assert.equal((await fetch(`${base}/api/v1/integrations/${id}/secret`, { method: 'PUT', headers: h, body: JSON.stringify({ api_key: KEY }) })).status, 200);
  assert.equal((await fetch(`${base}/api/v1/integrations/${id}/enable`, { method: 'POST', headers: h, body: '{"content_ack":true}' })).status, 200);
  // Models: names only, for the capabilities the kind offers.
  const p = (models) => fetch(`${base}/api/v1/integrations/${id}`, { method: 'PATCH', headers: h, body: JSON.stringify({ settings: { models } }) });
  assert.equal((await p({ 'gpt-5': ['llm.chat'] })).status, 200);
  assert.equal((await p({ 'gpt-5': ['face.embed'] })).status, 400, 'faces never go to a cloud service');
  assert.equal((await p({ '../etc': ['llm.chat'] })).status, 400);
  const texts = [
    await (await fetch(base + '/api/v1/integrations', { headers: h })).text(),
    await (await fetch(base + '/api/v1/agent/integrations', { headers: agentH() })).text(),
    await (await fetch(base + '/api/v1/capabilities/choices', { headers: h })).text(),
    await (await fetch(base + '/api/v1/events/log?after=0&limit=1000', { headers: h })).text(),
    await (await fetch(`${base}/api/v1/integrations/${id}/log`, { headers: h })).text(),
    log,
  ];
  for (const t of texts) assert.ok(!t.includes(KEY), 'the key is never returned or logged');
});

test('choices per use: grouped by where they run; a cloud one only with a confirmation, for that use only', async () => {
  const h = await session();
  const view = async () => (await J(await fetch(base + '/api/v1/capabilities/choices', { headers: h }))).body;
  const v = await view();
  const names = v.uses.find((u) => u.id === 'names');
  assert.ok(names, 'the "names" use');
  const where = new Set(names.choices.map((c) => c.where));
  for (const w of ['network', 'cloud']) assert.ok(where.has(w), `names has a ${w} choice`);
  const places = v.uses.find((u) => u.id === 'places');
  for (const w of ['builtin', 'network', 'cloud']) assert.ok(places.choices.some((c) => c.where === w), `places has a ${w} choice`);
  assert.ok(names.choices.some((c) => c.status === 'planned' && c.note), 'planned choices say why');
  assert.ok(names.choices.every((c) => c.data_leaves || c.status === 'planned'), 'each says what leaves the machine');
  const faces = v.uses.find((u) => u.id === 'faces');
  assert.ok(!faces.choices.some((c) => c.where === 'cloud' && c.status === 'ready'));
  assert.equal(names.current['llm.chat'], 'auto');
  const openai = names.connections.find((r) => r.kind === 'openai');
  assert.ok(openai, 'the OpenAI connection serves names');
  const PUT = async (body, hh = h) => {
    const r = await fetch(base + '/api/v1/capabilities/choice', { method: 'PUT', headers: hh, body: JSON.stringify(body) });
    return { status: r.status, body: await r.json().catch(() => null) };
  };
  for (const hh of [agentH(), applierH(), workerH(), { ...h, 'x-afs-csrf': 'nope' }])
    assert.equal((await PUT({ use: 'names', choice: openai.id, cloud: true }, hh)).status, 403);
  let r = await PUT({ use: 'names', choice: openai.id });
  assert.equal(r.status, 400);
  assert.equal(r.body.code, 'cloud_ack', 'a cloud service needs the admin\'s confirmation');
  assert.equal((await PUT({ use: 'faces', choice: openai.id, cloud: true })).status, 400, 'OpenAI does not offer faces');
  assert.equal((await PUT({ use: 'nope', choice: 'auto' })).status, 404);
  assert.equal((await PUT({ use: 'names', choice: openai.id, model: 'bad model!', cloud: true })).status, 400);
  r = await PUT({ use: 'names', choice: openai.id, model: 'gpt-5', cloud: true });
  assert.equal(r.status, 200);
  let n = r.body.uses.find((u) => u.id === 'names');
  assert.equal(n.current['llm.chat'], `${openai.id}/gpt-5`);
  assert.deepEqual(r.body.cloud_allowed, ['llm.chat'], 'the cloud is allowed for that use only');
  assert.equal(r.body.uses.find((u) => u.id === 'describe').cloud, false);
  assert.ok(workerCalls.some((c) => c.url === '/integrations/refresh'), 'the worker follows at once');
  // Back to automatic: the allowance goes with it.
  r = await PUT({ use: 'names', choice: 'auto' });
  assert.equal(r.status, 200);
  n = r.body.uses.find((u) => u.id === 'names');
  assert.equal(n.current['llm.chat'], 'auto');
  assert.deepEqual(r.body.cloud_allowed, []);
  // A built-in choice is fine; one that is not built in is not.
  assert.equal((await PUT({ use: 'ocr', choice: 'ppocr' })).status, 200);
  assert.equal((await PUT({ use: 'ocr', choice: 'tesseract-from-nowhere' })).status, 404);
  assert.equal((await PUT({ use: 'ocr', choice: 'auto' })).status, 200);
  // What serves each use is the admin's: setting providers.* directly needs the session and its CSRF token too.
  assert.equal((await fetch(base + '/api/v1/settings/providers.cloud_allowed', { method: 'PUT', headers: { ...h, 'x-afs-csrf': 'nope' }, body: '{"value":["llm.chat"]}' })).status, 403);
  assert.equal((await fetch(base + '/api/v1/settings/providers.cloud_allowed', { method: 'PUT', headers: h, body: '{"value":[]}' })).status, 200);
});

test('no compose service mounts the Docker socket', () => {
  for (const f of ['compose.yaml', 'compose.gpu-nvidia.yaml', 'compose.override.example.yaml']) {
    const text = fs.readFileSync(path.join(REPO, f), 'utf8');
    assert.ok(!/docker\.sock/.test(text.replace(/#.*$/gm, '')), f);
  }
});
