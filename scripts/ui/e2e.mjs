#!/usr/bin/env node
// End-to-end journeys of the new design (WP-X1) against a test instance with a synthetic library, in a headless
// Chrome, checked on screen and on disk:
//   first-run        a brand-new instance: the checklist, "Where should we start?", a suggestion opens an organization
//   browse           browse → rename (F2) → the toast's Undo; the file is renamed and back on disk; the chat stays shut
//   photos           photos organize, every stage: Understand, Clarify (keys 1, Z), Propose (tree keys, Move to… on a
//                    photo, Structure, Duplicates' keep best, Categories), Approve, Apply, Done, Undo all (disk = before)
//   files            files organize, every stage: Understand (a code project kept whole, a why of ≤ 15 words), Clarify,
//                    Propose (versions: the newest under the original name, older ones in _versions/), then:
//   revise           by keyboard: a comment from a node's menu (Shift+F10), Revise; a fake agent posts revision 2 with
//                    `afs org revise`; Refine marks the differences in words and the note is resolved
//   apply            Approve → Stop after this file → Stopped → Resume → Done; the disk has the new layout (Report.docx
//                    is the newest version, CloudProject unchanged inside); Undo all of it puts every file back
//   settings         Settings → Connections: Test shows a result line; AI & Tools: Install from the download cache → Ready
//   phone-browse, phone-photos, phone-files   the same at 390 x 844 with touch: long press, the swipe deck and its
//                    buttons, event cards, the drill-down list and its ⋯ menu, Move to…, sheets, Approve, Undo; phone-files
//                    also consents (the Claude card at Samples, Start) and revises (a note sent with Revise, revision 2 with
//                    what Claude saw) from the phone (wave 4: start, consent, clarify, revise and approve on a phone)
// Needs: CDP_PORT, AFS_TEST_URL, AFS_TEST_PASSWORD_FILE (as check.mjs), AFS_TEST_LIBRARY (a writable synthetic library
// with "Camera Uploads" and "Downloads"), AFS_TEST_HOME (the test deployment folder, for the fake agent's afs CLI) and,
// for first-run, AFS_TEST_FRESH_URL (a brand-new instance with the same password, on another host name than
// AFS_TEST_URL, for example http://127.0.0.1:10992 next to http://localhost:10991: a browser shares cookies by host). The applier must be running; a
// slow one (AFS_TEST_RENAME_DELAY_MS=40) makes Stop reachable. The photos and files journeys forget the test instance's
// learned rules first (so Clarify asks again) and leave the library as it was (Undo all of it, checked on disk). The
// settings journey needs a realistic instance: a local model connection (AFS_OLLAMA_URL, any address: its card offers
// Test, and a test that fails shows its reason and the fix) and a fresh tools folder with the download cache mounted (so
// a capability still offers Install, from the cache). An instance whose tools are all installed has nothing to offer.
//   node scripts/ui/e2e.mjs [journey ...]        (default: all)
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { openPage, login, MOD } from './cdp.mjs';

const run = promisify(execFile);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const AFS = path.join(HERE, '../../cli/bin/afs');
const BASE = process.env.AFS_TEST_URL || 'http://localhost:10991';
const LIB = process.env.AFS_TEST_LIBRARY;
const HOME = process.env.AFS_TEST_HOME;
const ALL = ['first-run', 'browse', 'photos', 'files', 'settings', 'phone-browse', 'phone-photos', 'phone-files'];
const want = process.argv.slice(2).length ? process.argv.slice(2) : ALL;
if (!LIB) throw new Error('AFS_TEST_LIBRARY is required');

const results = [];
const check = (journey, name, ok, detail = '') => {
  results.push({ journey, name, ok: !!ok, detail });
  console.log(`${ok ? 'ok  ' : 'FAIL'} [${journey}] ${name}${detail ? ` (${detail})` : ''}`);
  return !!ok;
};

// ------------------------------------------------------------------ disk helpers

function manifest(root) {
  const out = new Map();
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      if (e.name.startsWith('.afs-')) continue;
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile()) out.set(path.relative(root, p), crypto.createHash('sha1').update(fs.readFileSync(p)).digest('hex'));
    }
  };
  walk(root);
  return out;
}
function sameFiles(a, b) {
  const diff = [];
  for (const [k, v] of a) if (b.get(k) !== v) diff.push(k);
  for (const k of b.keys()) if (!a.has(k)) diff.push('+' + k);
  return diff;
}
const sha = (p) => crypto.createHash('sha1').update(fs.readFileSync(p)).digest('hex');

// ------------------------------------------------------------------ page helpers

const p = await openPage();
const dialogs = [];
p.on('Page.javascriptDialogOpening', (d) => {
  dialogs.push(d.message);
  void p.send('Page.handleJavaScriptDialog', { accept: true });
});
const H = `
  const $all = (s) => [...document.querySelectorAll(s)];
  const byText = (s, re) => $all(s).find((x) => re.test(x.textContent));
`;
const ev = (body) => p.eval(`(async () => { ${H} ${body} })()`);
const clickText = (sel, re) => ev(`const b = byText(${JSON.stringify(sel)}, ${re}); if (!b) return false; b.scrollIntoView({ block: 'center' }); b.click(); return true;`);
const has = (sel, re) => ev(`return !!byText(${JSON.stringify(sel)}, ${re});`);
const waitFor = (expr, ms = 15000) => p.waitFor(`(() => { ${H} return ${expr}; })()`, ms).then(() => true, () => false);
const waitText = (re, ms = 15000, sel = 'body') => waitFor(`${re}.test(document.querySelector(${JSON.stringify(sel)})?.innerText ?? '')`, ms);
const hash = () => p.eval('location.hash');
const toasts = () => p.eval(`[...document.querySelectorAll('.ui-toast')].map((t) => t.innerText.replace(/\\n/g, ' '))`);
const errors = () => p.logs.filter((l) => /^(error|EXCEPTION)/.test(l) && !/favicon|ResizeObserver|Failed to load resource/.test(l));
const orgs = () => p.eval(`fetch('/api/v1/organizations').then((r) => r.json()).then((d) => d.organizations)`);
const org = (id) => p.eval(`fetch('/api/v1/organizations/${id}').then((r) => r.json()).then((d) => d.organization)`);
async function api(method, url, body) {
  return p.eval(`(async () => {
    const st = await fetch('/api/auth/status').then((r) => r.json());
    const r = await fetch(${JSON.stringify(url)}, { method: ${JSON.stringify(method)}, headers: { 'content-type': 'application/json', 'x-afs-csrf': st.csrf || '' }, body: ${JSON.stringify(body ? JSON.stringify(body) : undefined)} });
    return { status: r.status, body: await r.json().catch(() => null) };
  })()`);
}
async function untilOrg(id, ok, ms = 180000) {
  const t0 = Date.now();
  let o;
  while (Date.now() - t0 < ms) {
    o = await org(id);
    if (ok(o)) return o;
    await p.wait(700);
  }
  return o;
}
async function archiveScope(folder) {
  for (const o of await orgs()) if (o.scope.folders.length === 1 && o.scope.folders[0] === folder) await api('POST', `/api/v1/organizations/${o.id}/archive`, {});
}
async function desktop(theme = 'light') {
  await p.size(1440, 900);
  await p.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: theme }, { name: 'prefers-reduced-motion', value: 'no-preference' }] });
}
async function phone(theme = 'light') {
  await p.size(390, 844, true, true);
  await p.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: theme }, { name: 'prefers-reduced-motion', value: 'no-preference' }] });
}
async function open(route, theme = 'light') {
  await p.goto(BASE + '/api/health');
  await p.eval(`localStorage.setItem('nasb.theme', '${theme}'); localStorage.setItem('afs.welcome.v2', '1'); localStorage.setItem('nasb.view', '"list"'); 1`);
  p.logs.length = 0;
  await p.goto(BASE + '/' + route);
  await p.wait(1500);
}
const center = (sel) => p.rect(sel);
/** The row of an item in the (virtualized) list: scrolls the list until it is rendered, then centres it. */
async function rowOf(name) {
  const find = `$all('.v2-ft .ft-row[data-path]').find((x) => x.dataset.path.endsWith('/' + ${JSON.stringify(name)}))`;
  await ev(`const body = document.querySelector('.ft-body'); if (body) body.scrollTop = 0;`);
  for (let i = 0; i < 60; i++) {
    const hit = await ev(`const r = ${find}; if (!r) { const body = document.querySelector('.ft-body'); if (body) body.scrollTop += body.clientHeight * 0.8; return null; } r.scrollIntoView({ block: 'center' }); return true;`);
    if (hit) break;
    await p.wait(120);
  }
  await p.wait(250);
  return ev(`const r = ${find}; if (!r) return null; const b = r.getBoundingClientRect(); return { x: b.left + Math.min(120, b.width / 2), y: b.top + b.height / 2, path: r.dataset.path };`);
}
/** Open an item's menu: right-click on a desktop, a long press on a phone. */
async function itemMenu(name, touch) {
  await waitFor(`$all('.v2-ft .ft-row[data-path]').length > 0`, 15000);
  const r = await rowOf(name);
  if (!r) return false;
  if (touch) await p.longPress(r.x, r.y);
  else await p.click(r.x, r.y, { button: 'right', buttons: 2 });
  return waitFor(`!!document.querySelector('.menu')`, 4000);
}
async function startOrg(j, folderName, lens, touch) {
  await archiveScope(path.join(LIB, folderName));
  // A test instance forgets what it learned, so Clarify has questions again (answers become rules for a library).
  await api('POST', '/api/rules/reset', {});
  await open('#' + encodeURI(LIB));
  const menu = await itemMenu(folderName, touch);
  check(j, `the folder's menu opens (${touch ? 'long press' : 'right-click'})`, menu);
  // Lagoon 2's item menu: Organize ▸ opens a submenu with As photos, As files and Both.
  await clickText('.menu-item', /^Organize$/);
  await waitFor(`!!document.querySelector('.menu.sub')`, 3000);
  const picked = await clickText('.menu.sub .menu-item', lens === 'photos' ? /^As photos/ : /^As files/);
  const routed = await waitFor(`location.hash.startsWith('#!org/')`, 15000);
  check(j, `Organize as ${lens}… opens the organization`, picked && routed, await hash());
  return (await hash()).split('/')[1];
}

// ------------------------------------------------------------------ journeys

const J = {};

J['first-run'] = async () => {
  const j = 'first-run';
  const fresh = process.env.AFS_TEST_FRESH_URL;
  if (!fresh) return check(j, 'a brand-new instance (AFS_TEST_FRESH_URL)', false, 'not set: not verified');
  await login(p, fresh);
  for (const [size, set] of [['phone', phone], ['desktop', desktop]]) {
    await set();
    await p.goto(fresh + '/api/health');
    p.logs.length = 0;
    await p.goto(fresh + '/#!home');
    const shown = await waitFor(`!!document.querySelector('.v2-first')`, 20000);
    check(j, `${size}: the first-run page shows`, shown);
    check(j, `${size}: the checklist has places, other apps, photos and naming`, await ev(`return /Places/.test(document.body.innerText) && /Other apps/.test(document.body.innerText) && /Understand photos/.test(document.body.innerText) && /Naming and summaries/.test(document.body.innerText);`));
    check(j, `${size}: "Where should we start?" offers a suggestion`, await waitFor(`/Where should we start/.test(document.body.innerText) && $all('.v2-start-card button').some((b) => /^Start$/.test(b.textContent.trim()))`, 30000));
    check(j, `${size}: no horizontal scroll`, await p.eval('document.documentElement.scrollWidth <= innerWidth + 1'));
    check(j, `${size}: no console errors`, errors().length === 0, errors().slice(0, 2).join(' | '));
  }
  // A suggestion opens an organization (desktop).
  const ok = await ev(`const b = $all('.v2-start-card button').find((x) => /^Start$/.test(x.textContent.trim())); if (!b) return false; b.click(); return true;`);
  check(j, 'a suggestion opens an organization', ok && (await waitFor(`location.hash.startsWith('#!org/')`, 20000)), await hash());
  await login(p, BASE);
};

J.browse = async (touch = false) => {
  const j = touch ? 'phone-browse' : 'browse';
  if (touch) await phone();
  else await desktop();
  const dir = path.join(LIB, 'Downloads');
  const name = touch ? 'meeting-notes-4.md' : 'meeting-notes-3.md';
  const to = 'e2e-renamed-' + name;
  await open('#' + encodeURI(dir));
  await waitFor(`$all('.v2-ft .ft-row[data-path]').length > 5`, 15000);
  if (touch) {
    check(j, 'list rows are at least 44 px tall', await ev(`return $all('.v2-ft .ft-row[data-path]').every((r) => r.getBoundingClientRect().height >= 44);`));
    const menu = await itemMenu(name, true);
    check(j, 'a long press opens the item menu', menu);
    await clickText('.menu-item', /^Rename/);
  } else {
    const r = await rowOf(name);
    if (!r) return check(j, `the list shows ${name}`, false);
    await p.click(r.x, r.y);
    await p.key('F2');
  }
  const editing = await waitFor(`document.activeElement?.tagName === 'INPUT'`, 4000);
  check(j, 'the rename field opens', editing);
  await p.eval(`(() => { const i = document.activeElement; if (i && i.tagName === 'INPUT') i.select(); })()`);
  await p.type(to);
  await p.key('Enter');
  const toast = await waitFor(`$all('.ui-toast').some((t) => /Renamed/.test(t.textContent) && /Undo/.test(t.textContent))`, 20000);
  check(j, 'a toast with Undo appears', toast, (await toasts()).join(' / '));
  const t1 = Date.now();
  while (Date.now() - t1 < 10000 && !fs.existsSync(path.join(dir, to))) await p.wait(200);
  check(j, 'the file is renamed on disk', fs.existsSync(path.join(dir, to)) && !fs.existsSync(path.join(dir, name)));
  check(j, 'the chat drawer stays closed', await p.eval(`!document.querySelector('.ui-drawer')`));
  const undo = await ev(`const t = $all('.ui-toast').find((x) => /Renamed/.test(x.textContent)); const b = t && [...t.querySelectorAll('button')].find((x) => /Undo/.test(x.textContent)); if (!b) return false; b.click(); return true;`);
  const undone = undo && (await waitFor(`$all('.ui-toast').some((t) => /Undone/.test(t.textContent))`, 20000));
  check(j, 'Undo on the toast says Undone', undone, (await toasts()).join(' / '));
  const t0 = Date.now();
  while (Date.now() - t0 < 10000 && !fs.existsSync(path.join(dir, name))) await p.wait(300);
  check(j, 'the file is back on disk', fs.existsSync(path.join(dir, name)) && !fs.existsSync(path.join(dir, to)));
  check(j, 'no console errors', errors().length === 0, errors().slice(0, 2).join(' | '));
};

J.photos = async (touch = false) => {
  const j = touch ? 'phone-photos' : 'photos';
  if (touch) await phone();
  else await desktop();
  // A fresh copy of the camera roll: the worker keeps one analysis per folder (and its questions), so a copy is read,
  // asked about and proposed from scratch. It is removed at the end.
  const name = `Camera Uploads e2e ${touch ? 'phone' : 'desktop'}`;
  const root = path.join(LIB, name);
  fs.rmSync(root, { recursive: true, force: true });
  fs.cpSync(path.join(LIB, 'Camera Uploads'), root, { recursive: true, preserveTimestamps: true });
  const before = manifest(root);
  try {
    await photosJourney(j, touch, name, root, before);
  } finally {
    await archiveScope(root);
    fs.rmSync(root, { recursive: true, force: true });
  }
};

async function photosJourney(j, touch, name, root, before) {
  const id = await startOrg(j, name, 'photos', touch);
  if (!id) return;
  // Understand
  await p.goto(BASE + '/api/health');
  await p.goto(BASE + `/#!org/${id}/understand`);
  const steps = await waitFor(`document.querySelectorAll('.ws-step').length >= 4`, 30000);
  check(j, 'Understand shows its steps with numbers', steps && (await ev(`return /\\d/.test(document.querySelector('.ws-stage')?.innerText ?? '');`)));
  check(j, 'every progress bar or ring says its value', await ev(`return $all('[role=progressbar]').every((x) => x.hasAttribute('aria-valuenow') || x.hasAttribute('aria-valuetext') || x.getAttribute('aria-label'));`));
  const o1 = await untilOrg(id, (o) => ['clarifying', 'ready'].includes(o.state), 240000);
  check(j, 'reading finishes with questions (Clarify)', o1?.state === 'clarifying', `${o1?.state}, ${o1?.questions_open} questions`);
  // Clarify
  if (o1?.state === 'clarifying') {
    await p.goto(BASE + '/api/health');
    await p.goto(BASE + `/#!org/${id}/clarify`);
    await p.wait(2000);
    if (touch) {
      check(j, 'Clarify is a swipe deck with button twins', await waitFor(`!!document.querySelector('.ws-deck') && $all('.ws-deck-btn').length >= 1`, 15000));
      const n0 = (await org(id)).questions_open;
      const card = await center('.ws-card:not(.back)');
      if (card) await p.swipe(card.x, card.y, card.x + 220, card.y + 10);
      const swiped = await untilOrg(id, (o) => o.questions_open < n0 || o.state !== 'clarifying', 15000);
      check(j, 'a swipe answers the question', swiped.questions_open < n0 || swiped.state !== 'clarifying', `${n0} -> ${swiped.questions_open}`);
      if (swiped.state === 'clarifying') {
        await p.wait(800);
        const n1 = swiped.questions_open;
        await ev(`$all('.ws-deck-btn')[0]?.click()`);
        const tapped = await untilOrg(id, (o) => o.questions_open < n1 || o.state !== 'clarifying', 15000);
        check(j, 'its button twin answers too', tapped.questions_open < n1 || tapped.state !== 'clarifying', `${n1} -> ${tapped.questions_open}`);
        await p.wait(800);
        await clickText('.ws-deck-undo', /Undo the last answer/);
        const back = await untilOrg(id, (o) => o.questions_open > tapped.questions_open, 15000);
        check(j, 'Undo the last answer takes it back', back.questions_open > tapped.questions_open);
      }
      await p.wait(600);
      await clickText('.ws-sofar button, button', /^Show$|Show me the proposal|show me the plan|Review it side by side/);
    } else {
      const sofar = await ev(`return document.querySelector('.ws-rail, .tidy-sofar')?.innerText ?? '';`);
      check(j, 'Clarify shows the proposal so far', /proposal so far|plan so far/i.test(sofar));
      const before1 = await ev(`return $all('.ws-q.answered').length;`);
      // Option 2 (not the recommendation) so the answer changes something the rail shows.
      await p.key('2');
      const ans = await waitFor(`$all('.ws-q.answered').length > ${before1}`, 10000);
      check(j, 'a number key answers the active question', ans);
      const changed = await waitFor(`(document.querySelector('.ws-rail, .tidy-sofar')?.innerText ?? '') !== ${JSON.stringify(sofar)} || !!document.querySelector('.ws-flash')`, 5000);
      check(j, 'the proposal so far changes with the answer', changed);
      await p.key('z');
      check(j, 'Z takes the answer back', await waitFor(`$all('.ws-q.answered').length === ${before1}`, 10000));
      await p.key('1');
      await waitFor(`$all('.ws-q.answered').length > ${before1}`, 10000);
      await clickText('button', /Show me the proposal|Review it side by side|show me the plan/);
    }
    const o2 = await untilOrg(id, (o) => o.state === 'ready', 60000);
    check(j, 'Show me the proposal goes to Propose (ready)', o2?.state === 'ready', o2?.state);
  }
  // Propose
  await p.goto(BASE + '/api/health');
  await p.goto(BASE + `/#!org/${id}/propose`);
  await p.wait(3500);
  if (touch) {
    check(j, 'Propose shows events as cards', await waitFor(`$all('.ws-pcard, .ws-prow').length >= 1`, 15000));
    check(j, 'the bar has Suggest changes and Approve', await ev(`const b = document.querySelector('.ws-bar')?.innerText ?? ''; return /Suggest changes/.test(b) && /Approve/.test(b);`));
    check(j, 'Before, Duplicates, Categories and Structure are tabs', await ev(`return $all('.ws-headslot [role=tab]').length === 5;`));
    await ev(`(document.querySelector('.ws-pcard') ?? document.querySelector('.ws-prow'))?.click()`);
    await waitFor(`$all('.ws-ptile').length > 0`, 15000);
    const tile = await center('.ws-ptile');
    if (tile) await p.tap(tile.x, tile.y);
    const menu = await waitFor(`!!byText('.menu-item', /Move to/)`, 5000);
    check(j, 'a photo has Move to… (the twin of dragging)', menu);
    if (menu) {
      await clickText('.menu-item', /Move to/);
      await waitFor(`$all('.ws-moveto button').length > 1`, 5000);
      // The sheet slides up: tap its button once it has settled (a click during the slide can miss on a phone).
      await p.wait(600);
      const dest = await ev(`const bs = $all('.ws-moveto button'); const b = bs.find((x) => /Everyday/.test(x.textContent)) ?? bs.at(-1); if (!b) return null; b.scrollIntoView({ block: 'center' }); const q = b.getBoundingClientRect(); return { x: q.left + q.width / 2, y: q.top + q.height / 2 };`);
      if (dest) await p.tap(dest.x, dest.y);
      check(j, 'Move to… moves the photo (a toast)', await waitFor(`$all('.ui-toast').some((t) => /moved to/.test(t.textContent))`, 20000), (await toasts()).join(' / '));
    }
    await clickText('button', /^Events$/);
  } else {
    check(j, 'Propose has the Folders, Structure, Duplicates and Categories tabs', await waitFor(`$all('.ws-headslot [role=tab]').length === 4`, 15000));
    await ev(`$all('.ws-headslot [role=tab]').find((t) => /Folders/.test(t.textContent))?.click()`);
    await p.wait(800);
    await ev(`document.querySelector('.ws-tree [role=tree]')?.focus()`);
    await p.key('ArrowDown');
    await p.key('ArrowDown');
    check(j, 'arrow keys move in the tree', !!(await p.eval(`document.querySelector('.ws-tree [role=tree]')?.getAttribute('aria-activedescendant')`)));
    // an event: Move to… on a photo
    await ev(`const ev = $all('.ws-tree [role=treeitem]').find((i) => i.querySelector('.ico') && /calendar/.test(i.innerHTML) || i.getAttribute('aria-level') === '3'); ev?.click();`);
    await waitFor(`$all('.ws-tile').length > 0`, 15000);
    const tile = await center('.ws-tile');
    if (tile) await p.click(tile.x, tile.y, { button: 'right', buttons: 2 });
    const menu = await waitFor(`!!byText('.menu-item', /Move to/)`, 5000);
    check(j, 'a photo has Move to… (the twin of dragging)', menu);
    if (menu) {
      await clickText('.menu-item', /Move to/);
      await waitFor(`$all('.ws-moveto button').length > 1`, 5000);
      await ev(`const bs = $all('.ws-moveto button'); (bs.find((b) => /Everyday/.test(b.textContent)) ?? bs.at(-1))?.click();`);
      check(j, 'Move to… moves the photo (a toast)', await waitFor(`$all('.ui-toast').some((t) => /moved to/.test(t.textContent))`, 15000), (await toasts()).join(' / '));
    }
    // Structure: a + adds a level and the preview follows
    await ev(`$all('.ws-headslot [role=tab]').find((t) => /Structure/.test(t.textContent))?.click()`);
    const st = await waitFor(`$all('.ws-scheme').length >= 2`, 15000);
    check(j, 'Structure suggests at least two schemes', st);
    // Duplicates: keep the best of all
    await ev(`$all('.ws-headslot [role=tab]').find((t) => /Duplicates/.test(t.textContent))?.click()`);
    if (await waitFor(`!!byText('button', /Keep the best of all/)`, 15000)) {
      const before = await ev(`return document.querySelector('.ws-dhero')?.innerText + '|' + (document.querySelector('.ws-bar')?.innerText ?? '');`);
      await clickText('button', /Keep the best of all/);
      check(j, 'Duplicates: Keep the best of all N in one click', await waitFor(`(document.querySelector('.ws-dhero')?.innerText + '|' + (document.querySelector('.ws-bar')?.innerText ?? '')) !== ${JSON.stringify(before)} || $all('.ui-toast').length > 0`, 15000));
    } else check(j, 'Duplicates: Keep the best of all N in one click', false, 'no button');
    await ev(`$all('.ws-headslot [role=tab]').find((t) => /Categories/.test(t.textContent))?.click()`);
    check(j, 'Categories lists the categories with Other', await waitText(/Other/, 15000, '.ws-stage'));
    await ev(`$all('.ws-headslot [role=tab]').find((t) => /Folders/.test(t.textContent))?.click()`);
  }
  check(j, 'Propose has no console errors', errors().length === 0, errors().slice(0, 2).join(' | '));
  await applyAndUndo(j, id, root, before, { touch });
}

/** Approve, Apply, Done and Undo all of it; the disk equals `before` at the end. */
async function applyAndUndo(j, id, root, before, { touch = false, stop = false, after } = {}) {
  await p.wait(1000);
  const clicked = await ev(`const b = document.querySelector('.ws-approve'); if (!b || b.disabled) return false; b.click(); return true;`);
  // Approve is taken only when the organization leaves Ready: a plan the applier's checks refuse stays at Ready with a
  // toast saying why, and that is a failure here, not a wait for Done.
  const left = clicked ? await untilOrg(id, (o) => !['ready', 'stale'].includes(o.state), 30000) : null;
  const approved = clicked && left && !['ready', 'stale'].includes(left.state);
  check(j, 'Approve', approved, approved ? '' : clicked ? `still ${left?.state}: ${(await toasts()).join(' / ').slice(0, 200)}` : 'no Approve button');
  if (!approved) return;
  if (stop) {
    const applying = await untilOrg(id, (o) => o.state === 'applying' || /done/.test(o.state), 60000);
    await p.wait(300);
    const clicked = applying.state === 'applying' && (await clickText('button', /Stop after this file/));
    check(j, 'Stop after this file', clicked, applying.state);
    const stopped = await waitText(/Stopped/, 30000, '.ws-stage');
    check(j, 'the page says Stopped, with what is done', stopped);
    const o = await org(id);
    check(j, 'Stopped keeps what is done (paused, undoable)', o.state === 'paused' || o.state === 'done_with_skips', o.state);
    await clickText('button', /^Resume$/);
  }
  const done = await untilOrg(id, (o) => ['done', 'done_with_skips', 'failed'].includes(o.state), 300000);
  check(j, 'Apply finishes (Done)', ['done', 'done_with_skips'].includes(done?.state), done?.state);
  await waitFor(`location.hash.endsWith('/done')`, 15000);
  check(j, 'the Done page shows the result', await waitText(/is tidy|Applied|Done/, 15000, '.ws-stage'));
  if (after) await after();
  const changed = sameFiles(before, manifest(root)).length;
  check(j, 'the files changed on disk', changed > 0, `${changed} paths differ`);
  await clickText('button', /Undo all of it/);
  await waitFor(`!!byText('button', /Put all .* back/)`, 5000);
  await clickText('button', /Put all .* back/);
  const undone = await untilOrg(id, (o) => o.state === 'undone' || o.state === 'failed', 300000);
  check(j, 'Undo all of it finishes (Undone)', undone?.state === 'undone', undone?.state);
  const diff = sameFiles(before, manifest(root));
  check(j, 'every file is back where it was (disk = before)', diff.length === 0, diff.slice(0, 4).join(', '));
  check(j, 'no console errors', errors().length === 0, errors().slice(0, 2).join(' | '));
}

J.files = async (touch = false) => {
  const j = touch ? 'phone-files' : 'files';
  if (touch) await phone();
  else await desktop();
  // A fresh copy of the Downloads folder (a new folder is read and asked about from scratch); removed at the end.
  const name = `Downloads e2e ${touch ? 'phone' : 'desktop'}`;
  const root = path.join(LIB, name);
  fs.rmSync(root, { recursive: true, force: true });
  fs.cpSync(path.join(LIB, 'Downloads'), root, { recursive: true, preserveTimestamps: true });
  try {
    await filesJourney(j, touch, name, root);
  } finally {
    await archiveScope(root);
    fs.rmSync(root, { recursive: true, force: true });
  }
};

async function filesJourney(j, touch, name, root) {
  const before = manifest(root);
  const newest = sha(path.join(root, 'Report final (2).docx'));
  const project = [...before].filter(([k]) => k.startsWith('CloudProject/')).map(([k, v]) => [k.slice('CloudProject/'.length), v]);
  const id = await startOrg(j, name, 'files', touch);
  if (!id) return;
  const o1 = await untilOrg(id, (o) => ['clarifying', 'ready'].includes(o.state), 240000);
  check(j, 'reading finishes with questions (Clarify)', o1?.state === 'clarifying', `${o1?.state}, ${o1?.questions_open} questions`);
  // Understand
  await p.goto(BASE + '/api/health');
  await p.goto(BASE + `/#!org/${id}/understand`);
  await waitFor(`$all('.ws-urow').length > 3`, 20000);
  const rows = await ev(`return $all('.ws-urow').map((r) => ({ text: r.innerText, label: r.querySelector('.ws-treat')?.innerText ?? '' }));`);
  const proj = rows.find((r) => /CloudProject/.test(r.text));
  check(j, 'Understand: the code project is kept whole', !!proj && /whole/i.test(proj.label + proj.text), proj?.label);
  const runId = (await org(id)).sections.find((s) => s.lens === 'files').source.id;
  const whys = await p.eval(`fetch('/api/organize/understanding?run=${runId}').then((r) => r.json()).then((d) => d.understanding.rows.map((r) => r.why))`);
  const long = whys.filter((w) => !w || w.trim().split(/\s+/).length > 15);
  check(j, 'Understand: every part has a why of 15 words or fewer', whys.length > 0 && long.length === 0, long.slice(0, 2).join(' | '));
  // Consented from the phone (wave 4, WP-C14b): the Claude card at Samples, Quick, and Start confirms it.
  if (touch) {
    const card = await waitFor(`!!document.querySelector('.cw')`, 15000);
    check(j, 'the Claude card is on the phone', card);
    await ev(`const b = document.querySelector('.cw .cw-h button[aria-expanded=false]'); b?.click();`);
    await p.wait(400);
    await clickText('.cw button, .cw [role=radio]', /^Samples$/);
    await p.wait(600);
    await clickText('.cw button, .cw [role=radio]', /^Quick$/);
    await p.wait(400);
    check(j, 'the card says what is sent', await waitFor(`/thumbnails/i.test(document.querySelector('.cw-what')?.innerText ?? '')`, 5000));
    const tap = await ev(`const b = $all('.cw button').find((x) => /read samples and start/.test(x.textContent)); if (!b) return null; b.scrollIntoView({ block: 'center' }); const q = b.getBoundingClientRect(); return { x: q.left + q.width / 2, y: q.top + q.height / 2, h: q.height };`);
    check(j, 'Start is a 44 px target', tap && tap.h >= 44, tap ? `${Math.round(tap.h)} px` : 'no button');
    if (tap) await p.tap(tap.x, tap.y);
    const q = await (async () => {
      for (let i = 0; i < 40; i++) {
        const r = await p.eval(`fetch('/api/v1/organizations/${id}/tasks').then((r) => r.json())`);
        if (r?.queue) return r;
        await p.wait(300);
      }
      return null;
    })();
    check(j, 'Start on the phone queues the work at Samples', q?.queue?.consent?.level === 'samples' && q?.queue?.depth === 'quick', q?.queue ? `${q.queue.depth}, ${q.queue.consent?.level}` : 'no queue');
    await p.eval(`fetch('/api/v1/organizations/${id}/tasks/control', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: 'cancel' }) }).then(() => 0)`).catch(() => {});
  }
  // Clarify
  if (o1?.state === 'clarifying') {
    await p.goto(BASE + '/api/health');
    await p.goto(BASE + `/#!org/${id}/clarify`);
    await p.wait(2000);
    if (touch) {
      await waitFor(`$all('.ws-deck-btn').length >= 1`, 15000);
      const n0 = (await org(id)).questions_open;
      await ev(`$all('.ws-deck-btn').at(-1)?.click()`);
      const a = await untilOrg(id, (o) => o.questions_open < n0 || o.state !== 'clarifying', 15000);
      check(j, 'Clarify: a deck button answers the question', a.questions_open < n0 || a.state !== 'clarifying');
      await p.wait(700);
      await clickText('.ws-sofar button, button', /^Show$|Show me the proposal|show me the plan|Review it side by side/);
    } else {
      await p.key('1');
      await p.wait(1200);
      await clickText('button', /Show me the proposal|Review it side by side|show me the plan/);
    }
    const o2 = await untilOrg(id, (o) => o.state === 'ready', 90000);
    check(j, 'Show me the proposal goes to Propose (ready)', o2?.state === 'ready', o2?.state);
  }
  // Propose: versions renamed, the project untouched inside
  const prop = await p.eval(`fetch('/api/organize/runs/${(await org(id)).sections.find((s) => s.lens === 'files').source.id}/proposal').then((r) => r.json()).then((d) => d.proposal)`);
  const ops = prop.groups.flatMap((g) => g.items.filter((i) => i.on).flatMap((i) => i.ops));
  const inside = ops.filter((o) => o.src.includes('/CloudProject/'));
  check(j, 'Propose: nothing inside the code project changes', inside.length === 0, `${inside.length} ops inside`);
  const ver = ops.find((o) => /Report final \(2\)\.docx$/.test(o.src));
  check(j, 'Propose: the newest version takes the original name', !!ver && /\/Report\.docx$/.test(ver.dst ?? ''), ver ? `${path.basename(ver.src)} → ${ver.dst?.split('/').slice(-2).join('/')}` : 'no op');
  check(j, 'Propose: older versions go to _versions/', ops.some((o) => /_versions\/Report \(/.test(o.dst ?? '')));
  await p.goto(BASE + '/api/health');
  await p.goto(BASE + `/#!org/${id}/propose`);
  await p.wait(3500);
  if (touch) {
    check(j, 'Propose: the tree is a drill-down list', await waitFor(`$all('.ui-drill-row').length > 3`, 15000));
    check(j, 'Propose: rows are at least 44 px tall', await ev(`return $all('.ui-drill-main').every((b) => b.getBoundingClientRect().height >= 44);`));
    await ev(`$all('.ui-drill-main').find((b) => /Documents/.test(b.textContent))?.click()`);
    check(j, 'a folder opens in the drill-down list', await waitFor(`/Documents/.test(document.querySelector('.ui-drill-crumb')?.innerText ?? '')`, 5000));
    // A file's ⋯ (Resume.docx or another document in Documents).
    const more = await ev(`const r = $all('.ui-drill-row').find((x) => /\\.(docx|pdf|md|txt)/.test(x.textContent)); const b = r?.querySelector('.ui-drill-more'); if (!b) return null; b.scrollIntoView({ block: 'center' }); const q = b.getBoundingClientRect(); return { x: q.left + q.width / 2, y: q.top + q.height / 2 };`);
    if (more) await p.tap(more.x, more.y);
    const mv = await waitFor(`!!byText('.menu-item', /Move to/)`, 5000);
    check(j, 'a row’s ⋯ menu has Move to…', mv);
    if (mv) {
      await clickText('.menu-item', /Move to/);
      await waitFor(`$all('.ws-moveto button').length > 1`, 5000);
      await ev(`$all('.ws-moveto button')[0].click()`);
      check(j, 'Move to… changes the proposal (a toast)', await waitFor(`$all('.ui-toast').some((t) => /goes to/.test(t.textContent))`, 15000), (await toasts()).join(' / '));
    }
    await clickText('.ws-pfbar button', /Changes, by reason/);
    check(j, 'Changes, by reason opens as a bottom sheet', await waitFor(`!!document.querySelector('.ui-sheet.bottom .ws-changes')`, 5000));
    await p.key('Escape');
    await p.wait(500);
    await clickText('.ws-bar button', /Suggest changes/);
    const sheet = await waitFor(`!!document.querySelector('.ui-sheet.bottom .ws-ncompose textarea')`, 5000);
    check(j, 'Suggest changes opens Notes for Claude as a sheet', sheet);
    await ev(`document.querySelector('.ui-sheet.bottom .ws-ncompose textarea')?.focus()`);
    await p.type('A note from the phone');
    await p.key('Enter');
    check(j, 'a note is saved from the sheet', await waitFor(`$all('.ws-nnote.pending').some((n) => /from the phone/.test(n.textContent))`, 8000));
    // Revised from the phone (wave 4, WP-C14b): the note is sent with Revise, a fake agent writes revision 2 with a line
    // saying what it saw, and the note shows it.
    const rv = await ev(`const b = $all('.ui-sheet.bottom button').find((x) => /^Revise|Send to Claude/.test(x.textContent.trim())); if (!b) return null; b.scrollIntoView({ block: 'center' }); const q = b.getBoundingClientRect(); return { x: q.left + q.width / 2, y: q.top + q.height / 2 };`);
    check(j, 'the notes sheet has Revise', !!rv);
    if (rv) await p.tap(rv.x, rv.y);
    const refining = await untilOrg(id, (o) => o.state === 'refining', 15000);
    check(j, 'Revise from the phone sends the note (refining)', refining.state === 'refining', refining.state);
    if (refining.state === 'refining') {
      try {
        const env = { ...process.env, AFS_HOME: HOME };
        const { stdout } = await run(AFS, ['org', 'show', id, '--json'], { env });
        const req = JSON.parse(stdout);
        const note = (req.organization?.comments ?? []).find((c) => /from the phone/.test(c.text));
        const groups = (req.proposals ?? []).flatMap((x) => x.groups ?? []);
        const item = groups.flatMap((g) => g.items ?? []).find((i) => i.on && i.ops?.length && !/CloudProject|Report/.test(i.ops[0].src));
        await run(AFS, ['org', 'revise', id, '--leave', item?.ops[0].src, '--note', 'Left one item where it is.', '--resolution', `${note?.id}=I looked at it: it stays where it is.`], { env });
      } catch (e) {
        check(j, 'the fake agent posts revision 2', false, String(e.stderr || e.message).slice(0, 200));
      }
      const r2 = await untilOrg(id, (o) => o.revisions.length >= 2 && o.state === 'ready', 30000);
      check(j, 'revision 2 arrives on the phone (ready)', r2.state === 'ready' && r2.revisions.length >= 2, `${r2.revisions.length}, ${r2.state}`);
      check(j, 'the note is resolved with what Claude saw', r2.comments.some((c) => /from the phone/.test(c.text) && c.state === 'resolved' && /stays where it is/.test(c.resolution ?? '')));
    }
    await p.key('Escape');
    await p.wait(600);
    await applyAndUndo(j, id, root, before, { touch });
    return;
  }
  check(j, 'Propose: the After tree, changes by reason and the totals', await waitFor(`!!document.querySelector('.ws-fcol.after [role=tree]') && $all('.ws-cgroup').length > 0 && /changes/.test(document.querySelector('.ws-bar')?.innerText ?? '')`, 15000));
  check(j, 'Propose: Report.docx is marked RENAMED', await ev(`return $all('.ws-fcol.after [role=treeitem]').some((i) => /Report\\.docx/.test(i.textContent) && /renamed/i.test(i.textContent)) || $all('.ws-cgroup').some((g) => /Versions/.test(g.textContent));`));

  // ---- Revise round trip, by keyboard (a fake agent answers with `afs org revise`)
  {
    const jr = 'revise';
    await ev(`document.querySelector('.ws-fcol.after [role=tree]')?.focus()`);
    await p.key('ArrowDown');
    await p.key('ArrowDown');
    await p.key('F10', { modifiers: MOD.shift });
    const menu = await waitFor(`!!document.querySelector('.menu')`, 4000);
    check(jr, 'Shift+F10 opens the node menu', menu);
    check(jr, 'the menu has Move to… (the twin of dragging)', await has('.menu-item', /Move to/));
    await p.key('c'); // type-ahead: Comment for Claude…
    await p.key('Enter');
    const focused = await waitFor(`document.activeElement?.matches('.ws-ncompose textarea')`, 4000);
    check(jr, 'Comment for Claude… focuses the note field', focused);
    await p.type('Keep this where it is, please');
    await p.key('Enter');
    check(jr, 'the note is saved (not sent yet)', await waitFor(`$all('.ws-nnote.pending').some((n) => /where it is, please/.test(n.textContent))`, 8000));
    let onRevise = false;
    for (let i = 0; i < 6 && !onRevise; i++) {
      await p.key('Tab');
      onRevise = await p.eval(`/Revise/.test(document.activeElement?.textContent ?? '')`);
    }
    check(jr, 'Tab reaches Revise', onRevise);
    await p.key('Enter');
    const refining = await untilOrg(id, (o) => o.state === 'refining', 15000);
    check(jr, 'Revise sends the notes (refining)', refining.state === 'refining', refining.state);
    // the fake agent
    let posted = false;
    try {
      const env = { ...process.env, AFS_HOME: HOME };
      const { stdout } = await run(AFS, ['org', 'show', id, '--json'], { env });
      const req = JSON.parse(stdout);
      const note = (req.organization?.comments ?? []).find((c) => /where it is/.test(c.text));
      const groups = (req.proposals ?? []).flatMap((x) => x.groups ?? []);
      const item = groups.flatMap((g) => g.items ?? []).find((i) => i.on && i.ops?.length && !/CloudProject|Report/.test(i.ops[0].src));
      const leave = item?.ops[0].src;
      const args = ['org', 'revise', id, '--leave', leave, '--note', 'Left one item where it is, as you asked.'];
      if (note?.id) args.push('--resolves', String(note.id));
      await run(AFS, args, { env });
      posted = true;
    } catch (e) {
      check(jr, 'the fake agent posts revision 2', false, String(e.stderr || e.message).slice(0, 200));
    }
    if (posted) {
      const r2 = await untilOrg(id, (o) => o.revisions.length >= 2 && o.state === 'ready', 30000);
      check(jr, 'revision 2 arrives (ready)', r2.revisions.length >= 2 && r2.state === 'ready', `${r2.revisions.length} revisions, ${r2.state}`);
      check(jr, 'the note is resolved', r2.comments.some((c) => /where it is/.test(c.text) && c.state === 'resolved'));
      await p.goto(BASE + '/api/health');
      await p.goto(BASE + `/#!org/${id}/refine`);
      await p.wait(3500);
      check(jr, 'Refine marks the differences with words (legend)', await waitFor(`/Added/.test(document.querySelector('.ws-legend')?.innerText ?? '') && /Removed/.test(document.querySelector('.ws-legend')?.innerText ?? '')`, 15000));
      check(jr, 'diff rows carry their state for screen readers', await ev(`return $all('[role=treeitem][aria-description]').length > 0 || $all('.ui-tn .ui-sr').some((s) => /in this revision/.test(s.textContent));`));
      check(jr, 'Claude’s summary shows in the notes', await waitText(/Left one item where it is/, 8000));
    }
  }

  // ---- Apply → Stop → Resume → Done → Undo everything
  const ja = 'apply';
  await applyAndUndo(ja, id, root, before, {
    stop: true,
    after: async () => {
      const now = manifest(root);
      const report = [...now].find(([k, v]) => path.basename(k) === 'Report.docx' && v === newest);
      check(ja, 'on disk: Report.docx is the newest version', !!report, report?.[0]);
      check(ja, 'on disk: older versions are in _versions/', [...now.keys()].some((k) => /_versions\/Report \(/.test(k)));
      const projDir = [...now.keys()].find((k) => k.endsWith('CloudProject/package.json'))?.replace(/package\.json$/, '');
      const same = projDir != null && project.every(([k, v]) => now.get(projDir + k) === v);
      check(ja, 'on disk: CloudProject is unchanged inside', same, projDir);
      if (!report) console.log('   Report files now:', [...now].filter(([k]) => /Report/.test(k)).map(([k, v]) => `${k} ${v.slice(0, 8)}`).join(', '), 'newest', newest.slice(0, 8));
    },
  });
}

J.settings = async () => {
  const j = 'settings';
  await desktop();
  await open('#!settings/connections');
  await waitText(/Connections/, 10000);
  const tested = await ev(`const f = (c) => /Ollama/.test(c.textContent) && [...c.querySelectorAll('button')].some((b) => /^Test/.test(b.textContent.trim())); const card = $all('.s2-crow').find(f) ?? $all('.s2-conn, .ui-card').find(f); const b = card && [...card.querySelectorAll('button')].find((x) => /^Test/.test(x.textContent.trim())); if (!b) return false; b.click(); return true;`);
  check(j, 'Connections: Test is offered', tested);
  if (tested) check(j, 'Connections: Test shows a result line (pass, or the reason and the fix)', await waitText(/Passed just now|Passed|refused|Couldn’t|could not|failed|Fix:/i, 30000, '.s2-main'));
  await open('#!settings/ai');
  await waitText(/AI & Tools/, 10000);
  // The smallest capability that offers Install (video dates and thumbnails: FFmpeg, from the verified download cache).
  const inst = await ev(`
    const can = (c) => [...c.querySelectorAll('button')].find((b) => /^Install( now)?$/.test(b.textContent.trim()) && !b.disabled);
    const cards = $all('.s2-cap').filter(can);
    const card = cards.find((c) => /Video/i.test(c.textContent)) ?? cards.find((c) => /Faces/i.test(c.textContent)) ?? cards[0];
    if (!card) return null;
    card.setAttribute('data-e2e', 'installing');
    can(card).click();
    return card.querySelector('h3, b, .t')?.textContent ?? 'one';`);
  check(j, 'AI & Tools: Install is offered', !!inst, inst ?? 'nothing to install');
  if (inst) {
    const card = `document.querySelector('[data-e2e=installing]')`;
    check(j, 'AI & Tools: the install shows progress or finishes', await waitFor(`!!${card}?.querySelector('[role=progressbar]') || /Installing|Ready|Verifying|Queued|Copying/.test(${card}?.innerText ?? '')`, 30000));
    check(j, 'AI & Tools: Install from the cache ends Ready', await waitFor(`/Ready/.test(${card}?.innerText ?? '')`, 240000), await p.eval(`${card}?.innerText.replace(/\\n/g, ' ').slice(0, 160)`));
    // FFmpeg is removed again, so the next run has something to install (the test instance is left as it was).
    if (/Video/i.test(inst)) await api('POST', '/api/v1/tools/installed/ffmpeg/remove', {});
  }
  check(j, 'no console errors', errors().length === 0, errors().slice(0, 2).join(' | '));
};

J['phone-browse'] = () => J.browse(true);
J['phone-photos'] = () => J.photos(true);
J['phone-files'] = () => J.files(true);
J.revise = async () => {}; // part of files (needs its Propose)
J.apply = async () => {}; // part of files

await login(p, BASE);
for (const name of want) {
  if (!J[name]) {
    console.log(`unknown journey ${name}: ${Object.keys(J).join(', ')}`);
    continue;
  }
  console.log(`== ${name}`);
  try {
    await J[name]();
  } catch (e) {
    check(name, 'runs to the end', false, String(e.message).slice(0, 300));
  }
}
if (dialogs.length) console.log(`note: ${dialogs.length} native dialog(s): ${dialogs[0].slice(0, 120)}`);
await p.close();
const bad = results.filter((r) => !r.ok);
const byJ = {};
for (const r of results) (byJ[r.journey] ??= { ok: 0, fail: 0 })[r.ok ? 'ok' : 'fail']++;
console.log('\n' + Object.entries(byJ).map(([k, v]) => `${k}: ${v.fail ? 'FAIL' : 'pass'} (${v.ok}/${v.ok + v.fail})`).join('\n'));
console.log(bad.length ? `${bad.length} of ${results.length} checks failed` : `${results.length} checks passed`);
process.exit(bad.length ? 1 : 0);
