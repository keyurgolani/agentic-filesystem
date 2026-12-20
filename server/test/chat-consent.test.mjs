// Chat follows the consent levels (Claude-first wave 4; DECISIONS 9, the owner: "Gate chat too"), over HTTP with a fake
// worker and raw agent and runner tokens: a conversation starts at its place's level (Names); at Names an agent gets no
// snippet, no contact sheet, no local-model summary and no OCR text of an item (its attributes withhold them); asking puts
// a consent card in the thread (fenced by the lease; an agent can never answer it); Allow once opens exactly those items
// and kinds in that thread, Allow for this folder sets the folder to Samples, Don't keeps everything closed; every grant
// and every derivative is a ledger row with the thread ("What Claude saw"); a Local only place is never asked about; a
// grant withdrawn closes again. The listener prints the owner's answer as kind=consent with request= and choice=, and the
// real CLI (afs chat consent request|status|show, afs read --thread, afs chat sheet) runs against the server.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFile } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

const REPO = new URL('../../', import.meta.url).pathname;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'afs-chat-'));
const VOL = path.join(tmp, 'vol');
const LIB = path.join(VOL, 'lib');
const DATA = path.join(tmp, 'data');
const PW = 'test-only-password-chat';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const run = (cmd, args, opts) => new Promise((res) => execFile(cmd, args, opts, (err, stdout, stderr) => res({ code: err ? err.code ?? 1 : 0, stdout, stderr })));
const freePort = () => new Promise((r) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => r(port)); }); });
const tok = (n) => fs.readFileSync(path.join(DATA, 'server', 'secrets', `${n}.token`), 'utf8').trim();
const AG = (extra = {}) => ({ authorization: 'Bearer ' + tok('agent'), 'content-type': 'application/json', ...extra });
const RU = (extra = {}) => ({ authorization: 'Bearer ' + tok('runner'), 'content-type': 'application/json', ...extra });
const DOC = () => path.join(LIB, 'Docs', 'lease-2024.pdf');
const DOC2 = () => path.join(LIB, 'Docs', 'insurance.pdf');
const IMG = () => path.join(LIB, 'Phone', 'IMG_1.JPG');
const ADULT = () => path.join(VOL, 'adult', 'x.jpg');
let server;
let base;
let log = '';
let fake;
const calls = [];

before(async () => {
  for (const [p, data] of [['lib/Docs/lease-2024.pdf', '%PDF-1.4 lease'], ['lib/Docs/insurance.pdf', '%PDF-1.4 ins'], ['lib/Phone/IMG_1.JPG', 'x'.repeat(4000)],
    ['lib/Phone/IMG_2.JPG', 'y'.repeat(4000)], ['adult/x.jpg', 'z']]) {
    fs.mkdirSync(path.dirname(path.join(VOL, p)), { recursive: true });
    fs.writeFileSync(path.join(VOL, p), data);
  }
  fs.mkdirSync(DATA, { recursive: true });
  assert.equal((await run(process.execPath, [path.join(REPO, 'server/src/init.js')], { env: { PATH: process.env.PATH, DATA_ROOT: DATA } })).code, 0);
  const ids = new Map([[DOC(), 17], [DOC2(), 18], [IMG(), 23], [path.join(LIB, 'Phone', 'IMG_2.JPG'), 24], [ADULT(), 30]]);
  const byId = new Map([...ids].map(([p, i]) => [`#${i}`, p]));
  fake = http.createServer((req, res) => {
    let b = '';
    req.on('data', (c) => (b += c));
    req.on('end', () => {
      const body = b ? JSON.parse(b) : null;
      calls.push({ method: req.method, url: req.url, body });
      res.setHeader('content-type', 'application/json');
      const send = (o, st = 200) => ((res.statusCode = st), res.end(JSON.stringify(o)));
      if (req.url.startsWith('/organizers')) return send({ organizers: [] });
      if (req.url === '/agent/items/describe') {
        const items = [];
        const unknown = [];
        for (const ref of body.refs) {
          const p = byId.get(ref) ?? (ids.has(ref) ? ref : null);
          if (!p) unknown.push(ref);
          else items.push({ ref, path: p, id: ids.get(p), sha1: String(ids.get(p)).repeat(40).slice(0, 40), name: path.basename(p), family: /\.jpg$/i.test(p) ? 'image' : 'document',
            size: 10, tier: p.includes('/adult/') ? 'local_only' : p.endsWith('insurance.pdf') ? 'sensitive' : 'personal', can: /\.jpg$/i.test(p) ? ['image'] : ['text'] });
        }
        return send({ items, unknown });
      }
      if (req.url === '/agent/read') {
        if (!['samples', 'deep'].includes(body.level)) return send({ error: 'names: no snippet for an agent' }, 403);
        return send({ id: ids.get(body.ref) ?? 17, sha1: 'b'.repeat(40), name: path.basename(body.ref), family: 'document', card: 'type guess: legal.lease\n---\nThis lease [ADDRESS, City]', bytes: 40, tokens: 10 });
      }
      if (req.url === '/agent/items/sheets') {
        if (!['samples', 'deep'].includes(body.level)) return send({ error: 'names: no content for an agent' }, 403);
        return send({ sheets: [{ file: `${body.prefix}-01.jpg`, jpeg: Buffer.from('JPEG').toString('base64'), w: 1408, h: 190, first: 1, last: body.items.length }],
          items: body.items.map((x, i) => ({ n: i + 1, id: x.id, name: path.basename(x.path), sensitive: false })),
          ledger: [{ derivative: 'sheet', file: `${body.prefix}-01.jpg`, bytes: 4, tokens: 300 }, ...body.items.map((x) => ({ derivative: 'sheet_tile', item: `#${x.id}`, sha1: 'c'.repeat(40), file: `${body.prefix}-01.jpg` }))],
          left_out: 0, grey: 0 });
      }
      if (req.url === '/agent/items/sample') return send({ items: [{ n: 1, id: 23, family: 'image', name: 'IMG_1.JPG', folder: path.join(LIB, 'Phone'), size: 4000, date: '2024-05' }], of: 2, left_out: { protected: 0, local_only: 0 } });
      if (req.url.startsWith('/attrs?')) return send({ item: { path: DOC(), sha1: 'b'.repeat(40) }, attrs: [{ key: 'ocr_text', value: 'Tenant: Jane Q. Example, 1 Test Way' }, { key: 'doc_type', value: 'legal.lease' },
        { key: 'subject_person', value: 'Jane Q. Example' }, { key: 'doc', value: { amounts: [1200, 1300], ids: 1 } }], labels: [], best: { ocr_text: { value: 'Tenant: Jane' }, doc_type: { value: 'legal.lease' } } });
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
const cliEnv = () => ({ PATH: process.env.PATH, AFS_DATA: DATA, AFS_URL: base, AFS_CACHE_DIR: path.join(tmp, 'cache'), XDG_CACHE_HOME: path.join(tmp, 'xdg'), HOME: tmp });
const afs = (args) => run(process.execPath, [path.join(REPO, 'cli/bin/afs'), ...args], { env: cliEnv() });

async function newThread(s, selection, text = 'What does this lease say about pets?') {
  const r = await call(s, 'POST', '/api/v1/threads', { text, selection, action: { type: 'chat' } });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return r.body.thread.id;
}
async function claim(t, h = AG()) {
  const r = await call(h, 'POST', '/api/v1/agent/leases', { thread_id: t, agent_id: 'test-agent' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body.lease.token;
}

test('a conversation starts at Names: no snippet, sheet, summary or OCR text for agent or runner tokens', async () => {
  const s = await session();
  const t = await newThread(s, [DOC()]);
  const v = await call(AG(), 'GET', `/api/v1/agent/threads/${t}/consent`);
  assert.equal(v.status, 200);
  assert.equal(v.body.consent.level, 'names');
  assert.deepEqual(v.body.consent.grants, []);
  const show = await call(AG(), 'GET', `/api/v1/agent/threads/${t}`);
  assert.equal(show.body.consent.level, 'names', 'afs show carries the level');
  for (const H of [AG(), RU()]) {
    const r = await call(H, 'GET', `/api/v1/agent/read?ref=${encodeURIComponent(DOC())}&thread=${t}`);
    assert.equal(r.status, 403);
    assert.equal(r.body.code, 'consent_needed');
    assert.match(r.body.error, /afs chat consent request/);
    const sh = await call(H, 'POST', `/api/v1/agent/threads/${t}/sheets`, { items: [IMG()] });
    assert.equal(sh.status, 403);
    assert.equal(sh.body.code, 'consent_needed');
    // A path outside any organization and conversation: the place (Names) decides.
    assert.equal((await call(H, 'GET', `/api/v1/agent/read?ref=${encodeURIComponent(DOC())}`)).status, 403);
  }
  assert.ok(!calls.some((c) => c.url === '/agent/read' || c.url === '/agent/items/sheets'), 'nothing was even rendered');
  // Attributes never carry the file's words; below Samples not whom it is about or its amounts either.
  const a = await call(AG(), 'GET', `/api/v1/agent/attrs?path=${encodeURIComponent(DOC())}`);
  assert.equal(a.status, 200);
  const val = (k) => a.body.attrs.find((x) => x.key === k).value;
  assert.ok(val('ocr_text').withheld, 'OCR text withheld');
  assert.ok(val('subject_person').withheld, 'the person withheld at Names');
  assert.equal(val('doc_type'), 'legal.lease', 'the doc-type name is a Names fact');
  assert.equal(val('doc').amounts.count, 2);
  assert.ok(a.body.best.ocr_text.value.withheld);
  assert.ok(!JSON.stringify(a.body).includes('Jane'), 'no words of the file');
  const ui = await call(s, 'GET', `/api/v1/attrs?path=${encodeURIComponent(DOC())}`);
  assert.equal(ui.body.attrs.find((x) => x.key === 'ocr_text').value, 'Tenant: Jane Q. Example, 1 Test Way', 'the owner sees everything');
  // A local-model summary is derived from content: withheld at Names in a conversation too.
  const w = await call({ 'x-afs-token': tok('worker'), 'content-type': 'application/json' }, 'POST', '/api/v1/internal/annotations',
    { path: DOC(), kind: 'summary', key: 'local', title: 'A lease for 2024 with a pet clause', body: 'Pets allowed with a deposit.', author: 'local-model:gemma4' });
  assert.equal(w.status, 201, JSON.stringify(w.body));
  const an = await call(AG(), 'GET', `/api/v1/agent/annotations?path=${encodeURIComponent(DOC())}&thread=${t}`);
  assert.equal(an.body.annotations[0].body, null);
  assert.ok(an.body.annotations[0].withheld.ask.includes(`afs chat consent request ${t}`));
});

test('asking puts a consent card in the thread; Allow once opens exactly those items and kinds there, in the ledger', async () => {
  const s = await session();
  const t = await newThread(s, [path.join(LIB, 'Docs')]);
  const lease = await claim(t);
  // Without the lease it is fenced; an agent can never answer.
  const fenced = await call(AG({ 'x-afs-lease': String(lease + 999) }), 'POST', `/api/v1/agent/threads/${t}/consent/requests`, { items: ['#17'], reason: 'To say what the lease says about pets.' });
  assert.equal(fenced.status, 409);
  const r = await call(AG({ 'x-afs-lease': String(lease) }), 'POST', `/api/v1/agent/threads/${t}/consent/requests`,
    { items: ['#17', DOC2(), ADULT()], what: ['text'], reason: 'To say what the lease says about pets, I need to read its first page.' });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const q = r.body.request;
  assert.match(q.id, /^c[0-9a-f]{10}$/);
  assert.equal(q.items.length, 2, 'the Local only item is never on the card');
  assert.equal(r.body.never.length, 1);
  const ins = q.items.find((x) => x.path === DOC2());
  assert.deepEqual(ins.sends, [], 'a sensitive item sends nothing at Samples');
  assert.match(ins.why, /sensitive/);
  assert.equal(q.folder, path.join(LIB, 'Docs'));
  const th = await call(s, 'GET', `/api/v1/threads/${t}`);
  const card = th.body.messages.find((m) => m.action?.type === 'content_consent');
  assert.equal(card.action.request, q.id);
  assert.equal(card.role, 'claude');
  assert.equal(th.body.thread.status, 'needs_input');
  // Tokens can't answer (the app's area), and a session without CSRF can't either.
  assert.equal((await call(AG(), 'POST', `/api/v1/threads/${t}/consent/${q.id}`, { choice: 'once' })).status, 403);
  assert.equal((await call({ cookie: s.cookie, Origin: base, 'content-type': 'application/json' }, 'POST', `/api/v1/threads/${t}/consent/${q.id}`, { choice: 'once' })).status, 403);
  const ans = await call(s, 'POST', `/api/v1/threads/${t}/consent/${q.id}`, { choice: 'once' });
  assert.equal(ans.status, 200, JSON.stringify(ans.body));
  assert.equal(ans.body.request.state, 'once');
  assert.equal(ans.body.message.action.type, 'consent');
  assert.equal(ans.body.message.action.choice, 'once');
  assert.equal((await call(s, 'POST', `/api/v1/threads/${t}/consent/${q.id}`, { choice: 'deny' })).status, 409, 'answered once only');
  // Now the lease is readable as text, by either token, in this thread only; not as an image, not the other file.
  for (const H of [AG(), RU()]) {
    const ok = await call(H, 'GET', `/api/v1/agent/read?ref=%2317&thread=${t}`);
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal(ok.body.consent.via, 'once');
    assert.match(ok.body.card, /\[ADDRESS, City\]/);
  }
  assert.equal((await call(AG(), 'GET', `/api/v1/agent/read?ref=${encodeURIComponent(DOC())}`)).status, 403, 'outside the conversation the place decides');
  const other = await newThread(s, [DOC()]);
  assert.equal((await call(AG(), 'GET', `/api/v1/agent/read?ref=%2317&thread=${other}`)).status, 403, 'another conversation has no grant');
  assert.equal((await call(AG(), 'POST', `/api/v1/agent/threads/${t}/sheets`, { items: ['#17'] })).status, 403, 'text was allowed, not images');
  // Summaries of the granted item are readable here now.
  const an = await call(AG(), 'GET', `/api/v1/agent/annotations?path=${encodeURIComponent(DOC())}&thread=${t}`);
  assert.equal(an.body.annotations.find((x) => x.kind === 'summary')?.body, 'Pets allowed with a deposit.');
  // What Claude saw in this conversation: the grant and two snippets.
  const v = await call(s, 'GET', `/api/v1/threads/${t}/consent`);
  assert.equal(v.body.consent.grants.length, 1);
  assert.equal(v.body.consent.grants[0].used, 2);
  const kinds = v.body.consent.rows.map((x) => x.derivative);
  assert.deepEqual(kinds.filter((k) => k === 'grant').length, 1);
  assert.equal(kinds.filter((k) => k === 'snippet').length, 2);
  assert.match(v.body.consent.seen.line, /redacted snippet/);
  assert.ok(v.body.consent.rows.every((x) => x.thread === t));
  // Withdrawn: closed again.
  const wd = await call(s, 'POST', `/api/v1/threads/${t}/consent/${q.id}/withdraw`, {});
  assert.equal(wd.body.request.state, 'withdrawn');
  assert.equal((await call(AG(), 'GET', `/api/v1/agent/read?ref=%2317&thread=${t}`)).status, 403);
});

test('Allow for this folder sets the folder to Samples; Don\'t keeps it closed; a Local only place is never asked about', async () => {
  const s = await session();
  const t = await newThread(s, [path.join(LIB, 'Phone')], 'Who is in these photos?');
  const lease = await claim(t, RU());
  const r = await call(RU({ 'x-afs-lease': String(lease) }), 'POST', `/api/v1/agent/threads/${t}/consent/requests`, { items: ['#23', '#24'], what: ['image'], reason: 'To say who is in them I need to see small thumbnails.' });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.equal(r.body.request.asked_by, 'runner');
  // Deny first on another request; then folder.
  const r2 = await call(RU({ 'x-afs-lease': String(lease) }), 'POST', `/api/v1/agent/threads/${t}/consent/requests`, { items: ['#23'], what: ['image'], reason: 'Just one, then.' });
  assert.equal((await call(s, 'POST', `/api/v1/threads/${t}/consent/${r2.body.request.id}`, { choice: 'deny' })).body.request.state, 'denied');
  assert.equal((await call(RU(), 'POST', `/api/v1/agent/threads/${t}/sheets`, { items: ['#23'] })).status, 403, 'Don\'t opens nothing');
  const ans = await call(s, 'POST', `/api/v1/threads/${t}/consent/${r.body.request.id}`, { choice: 'folder' });
  assert.equal(ans.status, 200, JSON.stringify(ans.body));
  assert.equal(ans.body.place.level, 'samples');
  const places = await call(s, 'GET', '/api/v1/consent');
  const row = places.body.places.find((p) => p.scope.id === path.join(LIB, 'Phone'));
  assert.equal(row.level, 'samples');
  assert.equal(row.via, 'chat');
  const sh = await call(RU(), 'POST', `/api/v1/agent/threads/${t}/sheets`, { items: ['#23', '#24'] });
  assert.equal(sh.status, 200, JSON.stringify(sh.body));
  assert.equal(sh.body.items.length, 2);
  const led = await call(s, 'GET', `/api/v1/threads/${t}/ledger`);
  assert.equal(led.body.rows.filter((x) => x.derivative === 'sheet_tile').length, 2);
  assert.ok(led.body.rows.filter((x) => x.derivative === 'sheet_tile').every((x) => x.agent === 'runner' && x.consent_level === 'samples'));
  // Any conversation about that folder now reads samples of it (the place is at Samples).
  const t2 = await newThread(s, [IMG()]);
  assert.equal((await call(AG(), 'GET', `/api/v1/agent/threads/${t2}/consent`)).body.consent.level, 'samples');
  // A Local only place: nothing to ask.
  const t3 = await newThread(s, [path.join(VOL, 'adult')]);
  const lease3 = await claim(t3);
  assert.equal((await call(AG(), 'GET', `/api/v1/agent/threads/${t3}/consent`)).body.consent.level, 'local_only');
  const lo = await call(AG({ 'x-afs-lease': String(lease3) }), 'POST', `/api/v1/agent/threads/${t3}/consent/requests`, { items: ['#30'], reason: 'please' });
  assert.equal(lo.status, 403);
  assert.equal(lo.body.code, 'local_only');
});

test('the listener prints the owner\'s answer as kind=consent; the CLI asks, shows, reads and looks', async () => {
  const s = await session();
  const t = await newThread(s, [path.join(LIB, 'Docs')], 'Summarize the lease');
  // The listener claims the thread as it prints the line (an interactive session).
  const lis = spawn(process.execPath, [path.join(REPO, 'cli/bin/afs-listen')], { env: cliEnv() });
  let lines = '';
  lis.stdout.on('data', (d) => (lines += d));
  try {
    for (let i = 0; i < 100 && !lines.includes('kind=chat'); i++) await sleep(100);
    // The new thread's message may have been delivered before the listener connected: post another to be sure.
    if (!lines.includes(`thread=${t} `)) await call(s, 'POST', `/api/v1/threads/${t}/messages`, { text: 'and the deposit?', selection: [path.join(LIB, 'Docs')], action: { type: 'chat' } });
    for (let i = 0; i < 100 && !lines.includes(`thread=${t} `); i++) await sleep(100);
    assert.match(lines, new RegExp(`AFS thread=${t} msg=\\d+ kind=chat`));
    const st = await afs(['chat', 'consent', 'status', String(t)]);
    assert.equal(st.code, 0, st.stderr);
    assert.match(st.stdout, new RegExp(`thread ${t}: Names`));
    assert.match(st.stdout, /To read content: afs chat consent request/);
    const rd = await afs(['read', DOC(), '--thread', String(t)]);
    assert.equal(rd.code, 3, 'a refusal exits 3');
    assert.match(rd.stderr, /afs chat consent request/);
    const rq = await afs(['chat', 'consent', 'request', String(t), '--items', '17', '--reason', 'To summarize the lease I need its first page.']);
    assert.equal(rq.code, 0, rq.stderr);
    const id = /consent request (c[0-9a-f]{10})/.exec(rq.stdout)?.[1];
    assert.ok(id, rq.stdout);
    assert.match((await afs(['chat', 'consent', 'show', id])).stdout, /pending|waiting for the owner/);
    await call(s, 'POST', `/api/v1/threads/${t}/consent/${id}`, { choice: 'once' });
    for (let i = 0; i < 100 && !new RegExp(`thread=${t} msg=\\d+ kind=consent`).test(lines); i++) await sleep(100);
    assert.match(lines, new RegExp(`AFS thread=${t} msg=\\d+ kind=consent items=0 request=${id} choice=once text="Allowed once: Claude may read 1 item`));
    const rd2 = await afs(['read', '17', '--thread', String(t)]);
    assert.equal(rd2.code, 0, rd2.stderr);
    assert.match(rd2.stdout, /\[ADDRESS, City\]/);
    const st2 = await afs(['chat', 'consent', 'status', String(t)]);
    assert.match(st2.stdout, new RegExp(`${id}  once`));
    assert.match(st2.stdout, /1 redacted snippet/);
    const sh = await afs(['chat', 'sheet', String(t), '--items', '23', '--out', path.join(tmp, 'view')]);
    assert.equal(sh.code, 0, `the Phone folder is at Samples since the folder grant: ${sh.stderr}`);
    assert.match(sh.stdout, /wrote 1 contact sheet of 1 tile/);
    assert.ok(fs.readdirSync(path.join(tmp, 'view')).some((f) => f.endsWith('.jpg')));
    const sh2 = await afs(['chat', 'sheet', String(t), '--items', '17']);
    assert.equal(sh2.code, 3, 'text was allowed for the lease, not its image');
    const sm = await afs(['sample', '--thread', String(t), '--in', path.join(LIB, 'Phone')]);
    assert.equal(sm.code, 0, sm.stderr);
    assert.match(sm.stdout, /#23/);
  } finally {
    lis.kill();
  }
});
