#!/usr/bin/env node
// End to end: Claude revises a photos proposal with simple edits, against a test instance with a synthetic library (no
// browser). A fresh copy of the library's photos folder is organized as photos; a note and Revise put a kind=revise
// line on the listener; `afs org show --tree` and `afs org sheet` (numbered contact sheets, written and decodable) let
// the agent look; a wrong revision is refused and keeps the organization waiting; `afs org revise --new-folder …
// --move @a-b --to …` posts revision N+1, whose stored tree has the change; Approve (session + CSRF) hands the plan to
// the applier, the disk has the new folder; Undo puts every file back (the disk equals the copy as it was).
// Needs: AFS_TEST_URL (default http://localhost:10991), AFS_TEST_PASSWORD_FILE, AFS_TEST_HOME (the test deployment
// folder: the agent token and data/agent-view), AFS_TEST_LIBRARY (a writable library holding AFS_TEST_PHOTOS, default
// "Phone": camera photos and screenshots) and an applier service for that instance.
//   node scripts/e2e-photos-revise.mjs
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const run = promisify(execFile);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(HERE, '../cli/bin');
const BASE = process.env.AFS_TEST_URL || 'http://localhost:10991';
const LIB = process.env.AFS_TEST_LIBRARY;
const HOME = process.env.AFS_TEST_HOME;
const SRC = process.env.AFS_TEST_PHOTOS || 'Phone';
if (!LIB || !HOME || !process.env.AFS_TEST_PASSWORD_FILE) throw new Error('AFS_TEST_LIBRARY, AFS_TEST_HOME and AFS_TEST_PASSWORD_FILE are required');
const ENV = { ...process.env, AFS_HOME: HOME, AFS_URL: BASE };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok: !!ok });
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ` (${detail})` : ''}`);
  return !!ok;
};

function manifest(root) {
  const out = new Map();
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      if (e.name.startsWith('.afs-') || e.name === '#recycle') continue;
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile()) out.set(path.relative(root, p), crypto.createHash('sha1').update(fs.readFileSync(p)).digest('hex'));
    }
  };
  walk(root);
  return out;
}
const same = (a, b) => a.size === b.size && [...a].every(([k, v]) => b.get(k) === v);

let H = null;
async function login() {
  const pw = fs.readFileSync(process.env.AFS_TEST_PASSWORD_FILE, 'utf8').trim();
  const r = await fetch(BASE + '/api/auth/login', { method: 'POST', headers: { 'content-type': 'application/json', Origin: BASE }, body: JSON.stringify({ password: pw }) });
  const cookie = r.headers.get('set-cookie').split(';')[0];
  const { csrf } = await (await fetch(BASE + '/api/auth/status', { headers: { cookie } })).json();
  H = { cookie, Origin: BASE, 'content-type': 'application/json', 'x-afs-csrf': csrf };
}
async function api(method, p, body) {
  const r = await fetch(BASE + p, { method, headers: H, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, body: await r.json().catch(() => null) };
}
const org = async (id) => (await api('GET', `/api/v1/organizations/${id}`)).body.organization;
async function until(id, pred, ms) {
  const t0 = Date.now();
  let o = null;
  while (Date.now() - t0 < ms) {
    o = await org(id);
    if (pred(o)) return o;
    await sleep(1500);
  }
  return o;
}
const afs = async (...args) => {
  try {
    const r = await run(process.execPath, [path.join(CLI, 'afs'), ...args], { env: ENV, maxBuffer: 32 * 1024 * 1024 });
    return { code: 0, out: r.stdout, err: r.stderr };
  } catch (e) {
    return { code: e.code ?? 1, out: e.stdout ?? '', err: e.stderr ?? '' };
  }
};

await login();
const name = `${SRC} revise e2e`;
const root = path.join(LIB, name);
const archive = async () => {
  for (const o of (await api('GET', '/api/v1/organizations')).body.organizations)
    if (o.scope.folders.length === 1 && o.scope.folders[0] === root) await api('POST', `/api/v1/organizations/${o.id}/archive`, {});
};
await archive();
fs.rmSync(root, { recursive: true, force: true });
fs.cpSync(path.join(LIB, SRC), root, { recursive: true, preserveTimestamps: true });
const before = manifest(root);
let lis = null;
try {
  const c = await api('POST', '/api/v1/organizations', { folders: [root], lens: 'photos' });
  const id = c.body.organization.id;
  let o = await until(id, (x) => ['clarifying', 'ready'].includes(x.state), 240000);
  if (o.state === 'clarifying') {
    await api('POST', `/api/v1/organizations/${id}/continue`, {});
    o = await until(id, (x) => x.state === 'ready', 120000);
  }
  check('the photos are read and proposed', o.state === 'ready', o.state);
  // Contact sheets send thumbnails: the owner sets the organization to Samples first (wave 4, DECISIONS 1 and 9).
  const cs = await api('PUT', `/api/v1/organizations/${id}/consent`, { level: 'samples' });
  check('the owner allows Samples for this organization', cs.status === 200, String(cs.status));
  // Revise: the listener prints the line the main session acts on.
  lis = spawn(process.execPath, [path.join(CLI, 'afs-listen')], { env: ENV, stdio: ['ignore', 'pipe', 'pipe'] });
  let lisOut = '';
  let lisErr = '';
  lis.stdout.on('data', (d) => (lisOut += d));
  lis.stderr.on('data', (d) => (lisErr += d));
  for (let i = 0; i < 40 && !/connected/.test(lisErr); i++) await sleep(250);
  await api('POST', `/api/v1/organizations/${id}/comments`, { text: 'The camera photos are not screenshots' });
  const rv = await api('POST', `/api/v1/organizations/${id}/revise`, {});
  const note = rv.body.organization.comments.at(-1).id;
  // The listener prints what is still queued first (earlier requests nobody took): wait for this organization's line.
  const mine = new RegExp(`kind=revise items=1 org=${id} rev=2 `);
  for (let i = 0; i < 60 && !mine.test(lisOut); i++) await sleep(250);
  check('Revise puts a kind=revise line on the listener', mine.test(lisOut), lisOut.trim().split('\n').at(-1));
  lis.kill();
  lis = null;
  // Look: the tree with every photo, then the contact sheets.
  const show = await afs('org', 'show', id, '--tree');
  // A Live Photo's video goes with its still: the tree lists photos, so count every file but the videos.
  const stills = [...before.keys()].filter((k) => !/\.(mov|mp4|m4v)$/i.test(k)).length;
  const listing = [...show.out.matchAll(/^ {6}#(\d+) {2}<untrusted source="filename">([^<]+)<\/untrusted> {2}(\S+) /gm)].map((m) => ({ id: Number(m[1]), name: m[2], category: m[3] }));
  check('afs org show --tree lists every photo with its id and category', show.code === 0 && listing.length === stills && listing.length > 10, `${listing.length} photos listed of ${stills} (${before.size} files)`);
  const sheet = await afs('org', 'sheet', id, '--per', '24');
  const dir = path.join(HOME, 'data', 'agent-view', id);   // the agent's view folder for this organization
  const sheets = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => /^sheet-\d+\.jpg$/.test(f)) : [];
  const jpeg = sheets.length && fs.readFileSync(path.join(dir, sheets[0])).subarray(0, 3).toString('hex') === 'ffd8ff';
  const map = fs.existsSync(path.join(dir, 'map.json')) ? JSON.parse(fs.readFileSync(path.join(dir, 'map.json'), 'utf8')) : { items: [] };
  check('afs org sheet writes numbered JPEG contact sheets and the n -> id map', sheet.code === 0 && jpeg && sheets.length === Math.ceil(map.items.length / 24) && map.items[0]?.n === 1,
    `${sheets.length} sheets, ${map.items.length} numbered`);
  const camera = map.items.filter((i) => /^IMG_\d+\.JPG$/i.test(i.name) && !/ copy/i.test(i.name));
  const ns = camera.map((i) => i.n).sort((a, b) => a - b);
  // A wrong revision is refused and keeps nothing; the organization still waits for one.
  const bad = await afs('org', 'revise', id, '--move', `@${ns[0]}`, '--to', 'No such folder');
  check('a wrong revision is refused with its reason', bad.code !== 0 && /refused: .*no folder/.test(bad.err), bad.err.trim().slice(0, 140));
  check('and the organization still waits for a revision', (await org(id)).state === 'refining');
  // The revision: the camera photos into a new folder (by sheet number), one left where it is.
  const target = 'Camera roll e2e';
  const keep = camera.at(-1);
  const moved = camera.slice(0, -1);
  const args = ['org', 'revise', id, '--new-folder', target, '--move', ...moved.map((i) => `@${i.n}`), '--to', target, '--leave', `@${keep.n}`,
    '--note', 'Camera photos out of Screenshots', '--resolves', note];
  const rev = await afs(...args);
  check('afs org revise --new-folder --move @n --to posts revision 2', rev.code === 0 && /posted revision 2 of/.test(rev.out), (rev.err || rev.out).trim().split('\n').at(-1));
  o = await org(id);
  check('revision 2 is Claude\'s, the note resolved, the organization ready', o.state === 'ready' && o.revisions.at(-1).by === 'claude' && o.comments.at(-1).state === 'resolved', o.state);
  let tree = null;
  for (let i = 0; i < 20 && !tree; i++) {
    tree = (await api('GET', `/api/v1/organizations/${id}/revisions/2`)).body?.trees?.[0]?.tree ?? null;
    if (!tree) await sleep(500);
  }
  const node = tree?.children?.find((x) => x.name === target);
  const stay = tree?.children?.find((x) => x.id === '#stay');
  check('revision 2\'s tree shows the new folder with the moved photos', node?.count === moved.length && node?.new, `${node?.count} of ${moved.length}`);
  check('and the photo left where it is', (stay?.count ?? 0) >= 1);
  // Approve (the owner's session and CSRF), apply, undo.
  const ap = await api('POST', `/api/v1/organizations/${id}/approve`, {});
  check('Approve hands the plan to the applier', ap.status === 200, JSON.stringify(ap.body).slice(0, 120));
  o = await until(id, (x) => ['done', 'done_with_skips', 'failed'].includes(x.state), 120000);
  // A Live Photo's video moves with its still, so count the stills.
  const onDisk = fs.existsSync(path.join(root, target)) ? fs.readdirSync(path.join(root, target)).filter((f) => !/\.(mov|mp4|m4v)$/i.test(f)).length : 0;
  check('applied: the new folder holds the moved photos on disk', o.state === 'done' && onDisk === moved.length, `${o.state}, ${onDisk} files`);
  check('the photo left where it is did not move', fs.existsSync(path.join(root, keep.path)), keep.path);
  const un = await api('POST', `/api/v1/organizations/${id}/undo`, {});
  check('Undo is accepted', un.status === 202, String(un.status));
  o = await until(id, (x) => ['undone', 'failed'].includes(x.state), 120000);
  check('undone: the disk is as it was', o.state === 'undone' && same(manifest(root), before), o.state);
} finally {
  lis?.kill();
  await archive();
  fs.rmSync(root, { recursive: true, force: true });
}
const failed = results.filter((r) => !r.ok).length;
console.log(`${results.length - failed} of ${results.length} checks passed`);
process.exit(failed ? 1 : 0);
