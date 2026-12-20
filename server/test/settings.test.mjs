// Settings (schemas/config.v1.json): precedence default < env < UI, deprecated names, locks, env-only
// keys, secrets, the same answers from the Python resolver (applier/afs_apply/settings.py), and the
// HTTP API on the real server.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createSettings, resolve, KEYS } from '../src/settings.js';

const REPO = new URL('../../', import.meta.url).pathname;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'afs-set-'));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));
const quiet = { warn() {}, log() {}, error() {} };
const memStore = () => {
  const m = new Map();
  return { all: () => Object.fromEntries(m), set: (k, v) => m.set(k, v), del: (k) => m.delete(k) };
};

test('precedence: default < environment < UI', () => {
  const env = {};
  const s = createSettings(env, quiet);
  s.attachStore(memStore());
  assert.equal(s.get('index.schedule'), '03:30');
  env.AFS_INDEX_SCHEDULE = '02:15';
  assert.equal(s.get('index.schedule'), '02:15', 'an environment change is seen');
  s.setUi('index.schedule', '01:00');
  assert.equal(s.get('index.schedule'), '01:00');
  assert.equal(s.list().find((x) => x.key === 'index.schedule').source, 'ui');
  s.setUi('index.schedule', null);
  assert.equal(s.get('index.schedule'), '02:15', 'null removes the UI value');
});

test('deprecated names are read, the new name wins, and one line says so', () => {
  const lines = [];
  const s = createSettings({ CRAWL_TIME: '04:00', ZS_MIN_PROB: '0.5', AFS_ZS_MIN_PROB: '0.6', APP_BIND: '0.0.0.0' }, { ...quiet, warn: (l) => lines.push(l) });
  assert.equal(s.get('index.schedule'), '04:00');
  assert.equal(s.get('photos.zs_min_prob'), 0.6);
  assert.equal(s.get('server.bind'), '0.0.0.0');
  assert.equal(lines.length, 1);
  assert.match(lines[0], /CRAWL_TIME -> AFS_INDEX_SCHEDULE/);
  assert.match(lines[0], /APP_BIND -> AFS_BIND/);
  assert.doesNotMatch(lines[0], /ZS_MIN_PROB/, 'the new name was set');
});

test('volumes: the old NAS_ROOTS model maps onto volumes.* (writable shares, Synology recycle there)', () => {
  const r = resolve({ NAS_ROOTS: '/srv/nas/a,/srv/nas/b/', AFS_WRITE_ROOTS: '/mnt/data', AFS_VOLUMES: 'folders' });
  assert.deepEqual(r['volumes.folders'].value, ['/srv/nas/a', '/srv/nas/b/']);
  assert.equal(r['volumes.mode'].value, 'folders');
  assert.deepEqual(r['volumes.writable'].value, ['/srv/nas/a', '/srv/nas/b/', '/mnt/data']);
  assert.equal(r['volumes.recycle'].value, 'xdg,/srv/nas/a=synology,/srv/nas/b=synology');
  const n = resolve({ AFS_VOLUMES: '/srv/media,/srv/photos', AFS_WRITABLE_VOLUMES: '/srv/media', AFS_RECYCLE: 'volume' });
  assert.deepEqual(n['volumes.folders'].value, ['/srv/media', '/srv/photos']);
  assert.equal(n['volumes.mode'].value, 'host', 'all volumes by default (Linux)');
  assert.deepEqual(n['volumes.writable'].value, ['/srv/media']);
  const none = resolve({});
  assert.deepEqual(none['volumes.writable'].value, [], 'nothing is writable unless .env says so');
  assert.equal(none['volumes.recycle'].value, 'volume');
  assert.equal(resolve({ AFS_VOLUMES: 'all' })['volumes.mode'].value, 'host');
});

test('locks and env-only keys refuse UI values; bad values are refused', () => {
  const env = { AFS_LOCKED: 'photos.*,applier.mode' };
  const s = createSettings(env, quiet);
  const store = memStore();
  s.attachStore(store);
  assert.throws(() => s.setUi('photos.zs_min_prob', 0.5), (e) => e.status === 403 && /locked/.test(e.message));
  assert.throws(() => s.setUi('applier.mode', 'agent'), (e) => e.status === 403);
  assert.throws(() => s.setUi('volumes.writable', ['/srv/x']), (e) => e.status === 403 && /\.env only/.test(e.message));
  assert.throws(() => s.setUi('server.password', 'x'), (e) => e.status === 403);
  assert.throws(() => s.setUi('nope.key', 1), (e) => e.status === 404);
  assert.throws(() => s.setUi('index.max_age_h', 'soon'), (e) => e.status === 400);
  assert.throws(() => s.setUi('index.concurrency', 0), (e) => e.status === 400, 'below the minimum');
  assert.throws(() => s.setUi('applier.mode', 'sometimes'), (e) => e.status === 403);
  // A UI value stored before a key was locked is ignored.
  store.set('photos.zs_min_prob', 0.9);
  s.invalidate();
  assert.equal(s.get('photos.zs_min_prob'), 0.45);
  const v = createSettings({ AFS_VOLUMES_LOCK: '1' }, quiet);
  v.attachStore(memStore());
  assert.throws(() => v.setUi('volumes.mode', 'folders'), (e) => e.status === 403, 'the deprecated AFS_VOLUMES_LOCK locks volumes.*');
  const ok = createSettings({}, quiet);
  ok.attachStore(memStore());
  assert.throws(() => ok.setUi('applier.mode', 'sometimes'), (e) => e.status === 400);
  assert.equal(ok.setUi('applier.mode', 'agent').value, 'agent');
});

test('secrets are never listed, only whether they are set', () => {
  const s = createSettings({ AFS_PASSWORD: 'not-for-printing' }, quiet);
  const row = s.list().find((x) => x.key === 'server.password');
  assert.equal(row.value, null);
  assert.equal(row.set, true);
  assert.equal(JSON.stringify(s.list()).includes('not-for-printing'), false);
  assert.equal(JSON.stringify(s.valuesFor('worker')).includes('not-for-printing'), false);
});

test('every key has a type, a default of that type, an env name and a scope', () => {
  for (const [key, d] of Object.entries(KEYS)) {
    // A nullable key is [type, "null"] (an optional money limit: null by default, DECISIONS 4).
    const nullable = Array.isArray(d.type) && d.type.length === 2 && d.type[1] === 'null';
    const type = nullable ? d.type[0] : d.type;
    assert.ok(['string', 'integer', 'number', 'boolean', 'array'].includes(type), key);
    assert.match(d['x-env'], /^[A-Z][A-Z0-9_]*$/, key);
    assert.ok(Array.isArray(d['x-scope']) && d['x-scope'].length, key);
    const t = (nullable && d.default === null) || (type === 'array' ? Array.isArray(d.default) : type === 'integer' ? Number.isInteger(d.default) : typeof d.default === type);
    assert.ok(t, `${key}: default ${JSON.stringify(d.default)} is not a ${d.type}`);
    if (d.enum) assert.ok(d.enum.includes(d.default), key);
  }
});

// The phase 1 environment: each old name, its value, the key it now feeds and the typed value.
const PHASE1 = [
  ['NAS_ROOTS', '/srv/nas/homes,/srv/nas/media,/srv/nas/cameras', 'volumes.folders', ['/srv/nas/homes', '/srv/nas/media', '/srv/nas/cameras']],
  ['HIDDEN_NAMES', '#snapshot,@eaDir', 'volumes.hidden_names', ['#snapshot', '@eaDir']],
  ['CRAWL_SKIP', '#snapshot,@eaDir', 'volumes.crawl_skip', ['#snapshot', '@eaDir']],
  ['CRAWL_CONCURRENCY', '4', 'index.concurrency', 4],
  ['CRAWL_TIME', '03:30', 'index.schedule', '03:30'],
  ['CRAWL_MAX_AGE_HOURS', '24', 'index.max_age_h', 24],
  ['ALLOWED_HOSTS', '', 'server.allowed_hosts', []],
  ['APP_BIND', '0.0.0.0', 'server.bind', '0.0.0.0'],
  ['APP_PORT', '10109', 'server.port', 10109],
  ['IMMICH_ML_URL', 'http://ml.example.lan:3003', 'providers.immich_ml_url', 'http://ml.example.lan:3003'],
  ['CLIP_MODEL', 'ViT-SO400M-16-SigLIP2-384__webli', 'photos.clip_model', 'ViT-SO400M-16-SigLIP2-384__webli'],
  ['FACE_MODEL', 'antelopev2', 'photos.face_model', 'antelopev2'],
  ['ML_CONCURRENCY', '6', 'photos.ml_concurrency', 6],
  ['READ_THREADS', '8', 'photos.read_threads', 8],
  ['OLLAMA_URL', 'http://ollama.example.lan:11434', 'providers.ollama_url', 'http://ollama.example.lan:11434'],
  ['VLM_MODEL', 'qwen3.5:4b', 'photos.vlm_model', 'qwen3.5:4b'],
  ['VLM_BUSY_GB', '9', 'photos.vlm_busy_gb', 9],
  ['PHOTO_WARN_PREFIXES', '/srv/nas/media/private', 'volumes.warn_prefixes', ['/srv/nas/media/private']],
  ['ZS_MIN_PROB', '0.45', 'photos.zs_min_prob', 0.45],
  ['UNSURE_MARGIN', '0.10', 'photos.unsure_margin', 0.1],
  ['HEAD_MIN_LABELS', '30', 'photos.head_min_labels', 30],
  ['PHASH_MAX_DISTANCE', '12', 'photos.phash_max_distance', 12],
  ['SIMILAR_COSINE', '0.95', 'photos.similar_cosine', 0.95],
  ['SIMILAR_WINDOW_S', '300', 'photos.similar_window_s', 300],
  ['SUMMARY_MODEL', 'gemma4:12b', 'summaries.model', 'gemma4:12b'],
  ['SUMMARY_FAST_MODEL', 'qwen3.5:4b', 'summaries.fast_model', 'qwen3.5:4b'],
  ['ORGANIZE_HASH_GB', '20', 'files.organize_hash_gb', 20],
  ['SUGGEST_ROOTS', '/srv/nas/media/backup,/srv/nas/homes', 'files.suggest_roots', ['/srv/nas/media/backup', '/srv/nas/homes']],
  ['SWEEP_EXCLUDE', '/srv/nas/media/movies,/srv/nas/cameras', 'files.sweep_exclude', ['/srv/nas/media/movies', '/srv/nas/cameras']],
  ['SWEEP_TIME', '04:30', 'files.sweep_time', '04:30'],
  ['SWEEP_HASH_GB', '20', 'files.sweep_hash_gb', 20],
  ['QUESTIONS_PER_SESSION', '12', 'questions.per_session', 12],
  ['AFS_VOLUMES', 'folders', 'volumes.mode', 'folders'],
  ['AFS_EXCLUDE', '', 'volumes.exclude', []],
  ['AFS_HOME_ROOTS', '/home,/srv/nas/homes', 'volumes.home_prefixes', ['/home', '/srv/nas/homes']],
  ['AFS_PROTECTED', '', 'volumes.protected', []],
  ['TZ', 'Europe/Berlin', 'tz', 'Europe/Berlin'],
];
const PHASE1_ENV = Object.fromEntries(PHASE1.map(([k, v]) => [k, v]));

test('a phase 1 .env gives the phase 1 values, key by key', () => {
  const r = resolve(PHASE1_ENV);
  for (const [name, , key, want] of PHASE1) assert.deepEqual(r[key].value, want, `${name} -> ${key}`);
  // Writability and recycling keep their phase 1 meaning: the shares, with #recycle.
  assert.deepEqual(r['volumes.writable'].value, ['/srv/nas/homes', '/srv/nas/media', '/srv/nas/cameras']);
  assert.equal(r['volumes.recycle'].value, 'xdg,/srv/nas/homes=synology,/srv/nas/media=synology,/srv/nas/cameras=synology');
});

test('the Python resolver (worker, applier) gives the same values', () => {
  const fixtures = [{}, PHASE1_ENV, { AFS_VOLUMES: '/srv/a', AFS_WRITABLE_VOLUMES: '/srv/a', AFS_RECYCLE: 'volume', AFS_LOCKED: 'photos.*', ORGANIZE_HASH_GB: '2.5' }, { AFS_VOLUMES: 'all', AFS_VOLUMES_LOCK: 'yes', CRAWL_MAX_AGE_HOURS: 'x' }];
  const ui = { 'photos.zs_min_prob': 0.5, 'index.schedule': '05:00', 'volumes.writable': ['/nope'] };
  for (const env of fixtures) {
    const script = `import json,sys; sys.path.insert(0, ${JSON.stringify(path.join(REPO, 'applier'))}); from afs_apply import settings as s; env=json.loads(sys.argv[1]); ui=json.loads(sys.argv[2]); print(json.dumps({k: [v['value'], v['source'], v['locked']] for k, v in s.resolve(env, ui).items()}))`;
    const py = JSON.parse(execFileSync('python3', ['-c', script, JSON.stringify(env), JSON.stringify(ui)], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }));
    const js = Object.fromEntries(Object.entries(resolve(env, ui, null)).map(([k, v]) => [k, [v.value, v.source, v.locked]]));
    assert.deepEqual(py, JSON.parse(JSON.stringify(js)), JSON.stringify(env));
  }
});

// ---------------------------------------------------------------- the real server

const freePort = () =>
  new Promise((resolveP) => {
    const s = net.createServer().listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolveP(port));
    });
  });

test('server: GET/PUT /api/v1/settings, the agent and worker views', async () => {
  const data = path.join(tmp, 'data');
  const share = path.join(tmp, 'share');
  fs.mkdirSync(data);
  fs.mkdirSync(share);
  const port = await freePort();
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', new URL('../src/index.js', import.meta.url).pathname], {
    env: { PATH: process.env.PATH, DATA_DIR: data, NAS_ROOTS: share, PORT: String(port), CRAWL_TIME: '04:44', AFS_LOCKED: 'photos.unsure_margin', AFS_PASSWORD: 'secret-pw-123', WORKER_URL: 'http://127.0.0.1:9' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  child.stdout.on('data', (d) => (log += d));
  child.stderr.on('data', (d) => (log += d));
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 200; i++) {
    try {
      if ((await fetch(base + '/api/health')).status) break;
    } catch {}
    await new Promise((r) => setTimeout(r, 50));
  }
  try {
    const login = await fetch(base + '/api/auth/login', { method: 'POST', headers: { 'content-type': 'application/json', Origin: base }, body: JSON.stringify({ password: 'secret-pw-123' }) });
    const cookie = login.headers.get('set-cookie').split(';')[0];
    const h = { cookie, Origin: base, 'content-type': 'application/json' };
    assert.equal((await fetch(base + '/api/v1/settings')).status, 401, 'sign-in required');
    const list = (await (await fetch(base + '/api/v1/settings', { headers: h })).json()).settings;
    const by = Object.fromEntries(list.map((s) => [s.key, s]));
    assert.equal(by['index.schedule'].value, '04:44');
    assert.equal(by['index.schedule'].source, 'env');
    assert.equal(by['server.password'].value, null);
    assert.equal(JSON.stringify(list).includes('secret-pw-123'), false);
    const put = (key, value) => fetch(`${base}/api/v1/settings/${key}`, { method: 'PUT', headers: h, body: JSON.stringify({ value }) });
    let r = await put('applier.mode', 'agent');
    assert.equal(r.status, 200, log);
    assert.equal((await r.json()).setting.source, 'ui');
    assert.equal((await put('volumes.writable', ['/x'])).status, 403, 'env only');
    assert.equal((await put('photos.unsure_margin', 0.2)).status, 403, 'locked');
    assert.equal((await put('photos.zs_min_prob', 'high')).status, 400);
    assert.equal((await put('photos.zs_min_prob', 0.5)).status, 200);
    const token = fs.readFileSync(path.join(data, 'secrets', 'agent.token'), 'utf8').trim();
    const agent = await fetch(base + '/api/agent/settings', { headers: { authorization: 'Bearer ' + token } });
    assert.equal(agent.status, 200);
    assert.equal((await agent.json()).settings.find((s) => s.key === 'applier.mode').value, 'agent');
    const wtok = fs.readFileSync(path.join(data, 'secrets', 'worker.token'), 'utf8').trim();
    const w = await (await fetch(base + '/api/internal/settings', { headers: { 'x-afs-token': wtok } })).json();
    assert.equal(w.values['photos.zs_min_prob'], 0.5, 'the worker sees the UI value');
    assert.equal(Object.hasOwn(w.values, 'server.password'), false);
    assert.match(log, /deprecated names in use \(still read\): .*CRAWL_TIME -> AFS_INDEX_SCHEDULE/);
  } finally {
    child.kill('SIGTERM');
  }
});

test('compose.yaml passes every setting (and its old names) to both web and worker', () => {
  const text = fs.readFileSync(path.join(REPO, 'compose.yaml'), 'utf8');
  const block = text.slice(text.indexOf('x-afs-env:'), text.indexOf('\nservices:'));
  const names = new Set([...block.matchAll(/^ {2}([A-Z][A-Z0-9_]*):/gm)].map((m) => m[1]));
  for (const [key, d] of Object.entries(KEYS)) {
    if (d['x-secret'] || ['server.bind', 'server.port', 'applier.state_dir', 'agent.runner.enabled', 'integrations.allow_remote'].includes(key)) continue;
    for (const n of [d['x-env'], ...d['x-aliases']]) assert.ok(names.has(n), `${key}: ${n} is not in compose.yaml's x-afs-env`);
  }
  assert.equal((text.match(/<<: \*afs-env/g) || []).length >= 2, true, 'web and worker both merge it');
  assert.match(text, /AFS_PASSWORD_HASH: \$\{AFS_PASSWORD_HASH:-\}/);
});

test('.env.example lists every setting once, with its env name (and no old names)', () => {
  const text = fs.readFileSync(path.join(REPO, '.env.example'), 'utf8');
  const names = [...text.matchAll(/^([A-Z][A-Z0-9_]*)=/gm)].map((m) => m[1]);
  const dup = names.filter((n, i) => names.indexOf(n) !== i);
  assert.deepEqual(dup, [], `listed twice: ${dup.join(', ')}`);
  const current = new Set(Object.values(KEYS).map((d) => d['x-env']));
  for (const [key, d] of Object.entries(KEYS)) {
    assert.ok(names.includes(d['x-env']), `${key}: ${d['x-env']} is missing from .env.example`);
    // (AFS_VOLUMES is both a current name and volumes.mode's old all|folders switch)
    for (const old of d['x-aliases']) assert.ok(current.has(old) || !names.includes(old), `${key}: the old name ${old} is in .env.example`);
  }
});
