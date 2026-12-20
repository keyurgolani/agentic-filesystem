#!/usr/bin/env node
// UI checks for the new shell (WP-D0, WP-S1) against a test instance with synthetic data, in a headless Chrome:
//   - the component gallery (#/dev/ui) renders with no console error in light, dark and reduced motion;
//   - with prefers-reduced-motion, no transform animation runs (a toast, a popover, an entering block, the
//     stepper): sampled every frame, their transforms never change; with full motion they do;
//   - the keys: ⌘K/Ctrl+K opens the palette, Esc closes it, ⌘J opens the chat, ⌘I toggles the inspector;
//   - the chat drawer stays closed when a change is made (a rename) and a toast with Undo appears;
//   - the phone layout (390 x 844, wave 4): the bottom tabs, no horizontal scroll, touch targets of at least 44 px on
//     Home, Organizing, Settings and Browse, the Organize tab, the Activity tab (the Activity page), Info as a bottom
//     sheet (that fades with reduced motion);
//   - the organize workspace (wave 2) on a photos organization (AFS_TEST_ORG, or the first one): Understand in both
//     themes, Clarify (keys 1 and Z, the live rail, no global question badge), Propose (tabs, tree keys, the Structure
//     preview under 300 ms, no flight with reduced motion) and the phone deck;
//   - the files lens (wave 3) on a files organization (AFS_TEST_FILES_ORG, or the first one): Understand's rows (a why
//     of 15 words or fewer, the treatment menu), Propose (trees, changes by reason, totals, a note for Claude saved and
//     deleted), Refine's diff legend, Apply and Done, reduced motion, keys and the phone.
// Needs: a Chrome with remote debugging (CDP_PORT, default 9222), for example
//   docker run -d --rm --network host --user 1000:1000 gcr.io/zenika-hub/alpine-chrome:123 --no-sandbox \
//     --disable-gpu --remote-debugging-address=127.0.0.1 --remote-debugging-port=9222 about:blank
// and AFS_TEST_URL (default http://localhost:10991), AFS_TEST_PASSWORD_FILE, AFS_TEST_FOLDER (a folder of the
// test library with at least one file to rename, not a synced folder; it is renamed back afterwards by Undo).
import { openPage, login, MOD } from './cdp.mjs';

const BASE = process.env.AFS_TEST_URL || 'http://localhost:10991';
const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ` (${detail})` : ''}`);
};

const p = await openPage();
// A native dialog (the synced-folder "go ahead" asks with window.confirm) would block the page: say no and note it.
const dialogs = [];
p.on('Page.javascriptDialogOpening', (d) => {
  dialogs.push(d.message);
  void p.send('Page.handleJavaScriptDialog', { accept: false });
});
await p.size(1440, 900);
await login(p, BASE);
const reduced = (on) => p.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: on ? 'reduce' : 'no-preference' }] });

// ---- the gallery in light, dark and reduced motion
for (const mode of ['light', 'dark', 'reduced']) {
  await reduced(mode === 'reduced');
  await p.goto(BASE + '/api/health');
  await p.eval(`localStorage.setItem('nasb.theme', '${mode === 'dark' ? 'dark' : 'light'}'); localStorage.removeItem('afs.motion')`);
  p.logs.length = 0;
  await p.goto(BASE + '/#/dev/ui');
  await p.waitFor(`!!document.querySelector('[data-testid=gallery]')`, 10000);
  await p.wait(800);
  for (const b of ['Toast with Undo', 'Popover', 'Next stage']) await p.eval(`[...document.querySelectorAll('button')].find(x => x.textContent.trim() === ${JSON.stringify(b)})?.click()`);
  await p.wait(700);
  const errs = p.logs.filter((l) => /^(error|EXCEPTION)/.test(l));
  check(`gallery renders without console errors (${mode})`, errs.length === 0, errs.slice(0, 2).join(' | '));
}

// ---- reduced motion: transforms never animate
async function sampleTransforms(trigger, sel = '.ui-toast-slot, .ui-popover, [data-testid=gal-enter], .ui-step-bg, .ui-sheet, .ui-drawer') {
  return p.eval(`(async () => {
    const seen = new Map();
    const pick = () => [...document.querySelectorAll('${sel}')];
    ${trigger}
    for (let f = 0; f < 30; f++) {
      await new Promise((r) => setTimeout(r, 16));
      for (const el of pick()) {
        const t = getComputedStyle(el).transform;
        if (!seen.has(el)) seen.set(el, new Set());
        seen.get(el).add(t);
      }
    }
    // An instant change (reduced motion) leaves two values; an animation leaves many in between.
    return [...seen.values()].map((s) => s.size);
  })()`);
}
const TRIGGER = `[...document.querySelectorAll('button')].find(x => x.textContent.trim() === 'Toast with Undo').click();
  [...document.querySelectorAll('button')].find(x => x.textContent.trim() === 'Sheet').click();
  [...document.querySelectorAll('button')].find(x => x.textContent.trim() === 'Next stage').click();`;
for (const on of [true, false]) {
  await reduced(on);
  await p.goto(BASE + '/api/health'); // a real navigation (a hash-only one fires no load event)
  await p.goto(BASE + '/#/dev/ui');
  await p.waitFor(`!!document.querySelector('[data-testid=gallery]')`, 10000);
  await p.wait(600);
  const counts = await sampleTransforms(TRIGGER);
  const moving = counts.filter((n) => n > 2).length;
  if (on) check('reduced motion: no transform animation runs', moving === 0, `${counts.length} elements sampled, ${moving} moved`);
  else check('full motion: transforms do animate (the sampler sees motion)', moving > 0, `${moving} of ${counts.length} moved`);
  await p.key('Escape');
}
await reduced(false);

// ---- the shell: keys, the drawer, a rename with a toast
await p.goto(BASE + '/api/health');
await p.goto(BASE + '/');
await p.waitFor(`!!document.querySelector('.v2-app')`, 10000);
await p.wait(1200);
await p.key('k', { modifiers: MOD.ctrl });
await p.wait(400);
check('Ctrl+K opens the palette', await p.eval(`!!document.querySelector('.v2-pal')`));
await p.key('Escape');
await p.wait(400);
check('Esc closes the palette', await p.eval(`!document.querySelector('.v2-pal')`));
check('the chat drawer is closed at start', await p.eval(`!document.querySelector('.ui-drawer')`));
await p.key('j', { modifiers: MOD.ctrl });
await p.wait(500);
check('Ctrl+J opens the chat drawer', await p.eval(`!!document.querySelector('.ui-drawer')`));
await p.key('Escape');
await p.wait(1000); // the exit animation finishes before the element leaves
check('Esc closes the chat drawer', await p.eval(`!document.querySelector('.ui-drawer')`));

const folder = process.env.AFS_TEST_FOLDER;
if (folder) {
  await p.eval(`location.hash = '#' + encodeURI(${JSON.stringify(folder)})`);
  await p.waitFor(`document.querySelectorAll('.ft-row[data-path]').length > 0`, 10000).catch(() => {});
  await p.wait(500);
  const before = await p.eval(`!!document.querySelector('.v2-insp')`);
  await p.key('i', { modifiers: MOD.ctrl });
  await p.wait(400);
  const after = await p.eval(`!!document.querySelector('.v2-insp')`);
  check('Ctrl+I toggles the inspector', before !== after);
  await p.key('i', { modifiers: MOD.ctrl });
  const file = await p.eval(`[...document.querySelectorAll('.ft-row[data-path]')].map(r => r.dataset.path).find(p => /\\.(txt|md|pdf|csv)$/.test(p))`);
  check('the folder lists its files', !!file);
  if (file) {
    await p.clickSel(`[data-path="${file}"]`);
    await p.key('F2');
    await p.wait(300);
    const name = file.split('/').pop();
    await p.eval(`(() => { const i = document.activeElement; if (i && i.tagName === 'INPUT') i.select(); })()`);
    await p.type('renamed-by-check-' + name);
    await p.key('Enter');
    await p.waitFor(`[...document.querySelectorAll('.ui-toast')].some(t => /Renamed/.test(t.textContent) && /Undo/.test(t.textContent))`, 10000).catch(() => {});
    const toast = await p.eval(`[...document.querySelectorAll('.ui-toast')].map(t => t.innerText.replace(/\\n/g, ' '))`);
    check('a rename shows a toast with Undo', toast.some((t) => /Renamed/.test(t) && /Undo/.test(t)), toast.join(' / '));
    check('the chat drawer stays closed after a change', await p.eval(`!document.querySelector('.ui-drawer')`));
    await p.key('z', { modifiers: MOD.ctrl });
    await p.waitFor(`[...document.querySelectorAll('.ui-toast')].some(t => /Undone/.test(t.textContent))`, 10000).catch(() => {});
    check('Ctrl+Z undoes it (the toast says Undone)', await p.eval(`[...document.querySelectorAll('.ui-toast')].some(t => /Undone/.test(t.textContent))`));
  }
}

if (dialogs.length) console.log(`note: ${dialogs.length} native dialog(s) answered no: ${dialogs[0].slice(0, 120)}`);

// ---- the organize workspace (redesign wave 2): a photos organization of the test library (AFS_TEST_ORG, or the
// first photos organization). Understand, Clarify (keys, the live rail, no global question badge), Propose (tabs, the
// tree's arrow keys, the Structure preview's speed), the flight from the heap only with full motion, and the phone.
const orgs = await p.eval(`fetch('/api/v1/organizations').then(r => r.json()).then(d => d.organizations.map(o => ({ id: o.id, lenses: o.lenses, state: o.state, job: (o.sections.find(s => s.source && s.source.kind === 'photos_job') || {}).source })))`);
const org = orgs.find((o) => o.id === process.env.AFS_TEST_ORG) ?? orgs.find((o) => o.lenses.includes('photos') && o.job);
if (org) {
  const open = async (stage, { light = true, motion = 'full' } = {}) => {
    await p.goto(BASE + '/api/health');
    await p.eval(`localStorage.setItem('nasb.theme', '${light ? 'light' : 'dark'}'); ${motion === 'full' ? "sessionStorage.removeItem('afs.ws.flown." + org.id + "')" : '1'}`);
    p.logs.length = 0;
    await p.goto(BASE + `/#!org/${org.id}/${stage}`);
    await p.wait(3000);
  };
  await p.size(1440, 900);
  for (const light of [true, false]) {
    await open('understand', { light });
    const steps = await p.eval(`document.querySelectorAll('.ws-step').length`);
    const errs = p.logs.filter((l) => /^(error|EXCEPTION)/.test(l));
    check(`workspace: Understand shows its steps without console errors (${light ? 'light' : 'dark'})`, steps >= 4 && errs.length === 0, `${steps} steps; ${errs.slice(0, 2).join(' | ')}`);
  }
  await open('clarify');
  check('workspace: Clarify shows the proposal so far', await p.eval(`/The proposal so far|The plan so far|Here’s your plan/.test(document.body.innerText)`));
  check('workspace: no global question badge or stack', await p.eval(`!document.querySelector('.q-btn, .q-layer, .q-sheet')`));
  const qs = await p.eval(`document.querySelectorAll('.ws-q.active').length`);
  if (qs) {
    const before = await p.eval(`document.querySelectorAll('.ws-q.answered').length`);
    await p.key('1');
    await p.waitFor(`document.querySelectorAll('.ws-q.answered').length > ${before}`, 8000).catch(() => {});
    const mid = await p.eval(`document.querySelectorAll('.ws-q.answered').length`);
    check('Clarify: key 1 answers the active question', mid === before + 1, `${before} -> ${mid}`);
    await p.key('z');
    await p.waitFor(`document.querySelectorAll('.ws-q.answered').length === ${before}`, 8000).catch(() => {});
    check('Clarify: Z takes the answer back', (await p.eval(`document.querySelectorAll('.ws-q.answered').length`)) === before);
  } else console.log('note: no open question on this organization: the Clarify keys were not checked');
  if (['ready', 'stale', 'done', 'done_with_skips'].includes(org.state) || (await p.eval(`!document.querySelector('.ws-q.active')`))) {
    await p.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
    await open('propose', { motion: 'full' });
    check('reduced motion: no photo flies from the heap', await p.eval(`!document.querySelector('.ws-flyer, .ws-heap')`));
    await p.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] });
    await open('propose', { motion: 'full' });
    check('workspace: Propose has the Folders, Structure, Duplicates and Categories tabs', (await p.eval(`document.querySelectorAll('.ws-headslot [role=tab]').length`)) === 4);
    // The tab a person chose last is remembered: open Folders first.
    await p.eval(`[...document.querySelectorAll('.ws-headslot [role=tab]')].find(t => /Folders/.test(t.textContent))?.click()`);
    await p.wait(800);
    const tree = await p.eval(`(() => { const t = document.querySelector('.ws-tree [role=tree]'); if (!t) return null; t.focus(); return document.activeElement === t; })()`);
    if (tree) {
      await p.key('ArrowDown');
      await p.key('ArrowDown');
      const sel = await p.eval(`document.querySelector('.ws-tree [role=tree]').getAttribute('aria-activedescendant')`);
      check('Propose: arrow keys move in the tree', !!sel, sel ?? '');
    } else check('Propose: the tree is there', false);
    const ms = await p.eval(`fetch('/api/photos/jobs/${org.job?.id}/structure/preview', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ levels: [{ facet: 'year' }, { facet: 'event', otherwise: 'Everyday' }, { facet: 'content', threshold: 60 }] }) }).then(r => r.json()).then(d => d.ms)`);
    check('Structure: the preview compiles within 300 ms', typeof ms === 'number' && ms < 300, `${ms} ms`);
  }
  await p.size(390, 844, true);
  await open('clarify');
  check('phone: Clarify is a deck (or says every question is answered) with button twins', await p.eval(`!!document.querySelector('.ws-deck') && (!!document.querySelector('.ws-deck-btn') || /Every question answered/.test(document.body.innerText))`));
  check('phone: the workspace has no horizontal scroll', await p.eval(`document.documentElement.scrollWidth <= window.innerWidth + 1`));
  await p.size(1440, 900);
} else console.log('note: no photos organization on the test instance: the workspace was not checked');

// ---- the files lens (redesign wave 3): a files organization (AFS_TEST_FILES_ORG, or the first one with a files run).
// Understand (a row per part, a why on each, a label that opens the treatment menu), Propose (Before and After trees,
// the changes by reason, the totals bar, Notes for Claude with a note saved and deleted), Refine's diff legend when
// it has two revisions, Apply and Done (no console errors), in both themes, reduced motion, keyboard and the phone.
const forg = (await p.eval(`fetch('/api/v1/organizations').then(r => r.json()).then(d => d.organizations.map(o => ({ id: o.id, lenses: o.lenses, state: o.state, stage: o.stage, revs: o.revisions.length, claude: o.revisions.some((r) => r.by === 'claude'), run: (o.sections.find(s => s.source && s.source.kind === 'files_run') || {}).source })))`))
  .filter((o) => o.lenses.length === 1 && o.lenses[0] === 'files' && o.run && !['understanding', 'created'].includes(o.state));
const fo = forg.find((o) => o.id === process.env.AFS_TEST_FILES_ORG) ?? forg.find((o) => ['ready', 'stale'].includes(o.state)) ?? forg[0];
if (fo) {
  const openF = async (stage, { light = true, motion = 'full', size = [1440, 900] } = {}) => {
    await p.size(size[0], size[1], size[0] < 760);
    await p.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: motion === 'reduce' ? 'reduce' : 'no-preference' }, { name: 'prefers-color-scheme', value: light ? 'light' : 'dark' }] });
    await p.goto(BASE + '/api/health');
    await p.eval(`localStorage.setItem('nasb.theme', '${light ? 'light' : 'dark'}')`);
    p.logs.length = 0;
    await p.goto(BASE + `/#!org/${fo.id}/${stage}`);
    await p.wait(3000);
  };
  const errs = () => p.logs.filter((l) => /^(error|EXCEPTION)/.test(l));
  for (const light of [true, false]) {
    await openF('understand', { light });
    const rows = await p.eval(`[...document.querySelectorAll('.ws-urow')].map(r => ({ why: r.querySelector('.why')?.innerText ?? '', label: r.querySelector('.ws-treat')?.innerText ?? '' }))`);
    check(`files: Understand has a row per part with a why and a treatment (${light ? 'light' : 'dark'})`, rows.length > 0 && rows.every((r) => r.why.trim() && r.label.trim()) && errs().length === 0, `${rows.length} rows; ${errs().slice(0, 2).join(' | ')}`);
  }
  const why = await p.eval(`fetch('/api/organize/understanding?run=${fo.run.id}').then(r => r.json()).then(d => d.understanding.rows.map(r => r.why.split(' ').length))`);
  check('files: every why is 15 words or fewer', why.length > 0 && why.every((n) => n <= 15), `longest ${Math.max(0, ...why)}`);
  const menu = await p.eval(`(() => { const b = document.querySelector('button.ws-treat'); if (!b) return null; b.focus(); b.click(); return true; })()`);
  await p.wait(400);
  check('files: a row label opens how to treat it', !!menu && (await p.eval(`/Keep it whole|Sort them into folders/.test(document.body.innerText)`)));
  await p.key('Escape');
  await openF('propose');
  const prop = await p.eval(`({ after: !!document.querySelector('.ws-fcol.after [role=tree]'), groups: document.querySelectorAll('.ws-cgroup').length, bar: document.querySelector('.ws-bar')?.innerText ?? '' })`);
  check('files: Propose shows the After tree, the changes by reason and the totals', prop.after && prop.groups > 0 && /changes|moved/.test(prop.bar) && /undo/i.test(prop.bar), JSON.stringify(prop).slice(0, 200));
  check('files: Propose without console errors', errs().length === 0, errs().slice(0, 2).join(' | '));
  const tree = await p.eval(`(() => { const t = document.querySelector('.ws-fcol.after [role=tree]'); if (!t) return false; t.focus(); return document.activeElement === t; })()`);
  if (tree) {
    await p.key('ArrowDown');
    check('files: arrow keys move in the After tree', !!(await p.eval(`document.querySelector('.ws-fcol.after [role=tree]').getAttribute('aria-activedescendant')`)));
  }
  if (['ready', 'stale'].includes(fo.state)) {
    await p.eval(`[...document.querySelectorAll('.ws-railtabs button')].find(b => /Notes for Claude/.test(b.textContent)).click()`);
    await p.wait(300);
    await p.eval(`(() => { const t = document.querySelector('.ws-ncompose textarea'); t.focus(); })()`);
    await p.type('A note from the UI check');
    await p.key('Enter');
    await p.waitFor(`[...document.querySelectorAll('.ws-nnote.pending')].some(n => /A note from the UI check/.test(n.textContent))`, 8000).catch(() => {});
    check('files: a note for Claude is saved (pending)', await p.eval(`[...document.querySelectorAll('.ws-nnote.pending')].some(n => /A note from the UI check/.test(n.textContent))`));
    await p.eval(`[...document.querySelectorAll('.ws-nnote.pending')].find(n => /A note from the UI check/.test(n.textContent))?.querySelector('button')?.click()`);
    await p.waitFor(`![...document.querySelectorAll('.ws-nnote')].some(n => /A note from the UI check/.test(n.textContent))`, 8000).catch(() => {});
    check('files: a pending note can be deleted', await p.eval(`![...document.querySelectorAll('.ws-nnote')].some(n => /A note from the UI check/.test(n.textContent))`));
  }
  await openF('propose', { motion: 'reduce' });
  const counts = await sampleTransforms(`document.querySelector('.ws-cgroup-h')?.click()`);
  check('files: reduced motion, nothing moves', counts.filter((n) => n > 2).length === 0);
  if (fo.claude) {
    await openF('refine');
    check('files: Refine marks the differences with words', await p.eval(`/Added/.test(document.querySelector('.ws-legend')?.innerText ?? '') || /since revision/.test(document.body.innerText)`));
  }
  for (const stage of ['apply', 'done'])
    if (['done', 'done_with_skips', 'undone', 'paused'].includes(fo.state)) {
      await openF(stage);
      check(`files: ${stage} renders without console errors`, errs().length === 0, errs().slice(0, 2).join(' | '));
    }
  await openF('understand', { size: [390, 844] });
  check('files phone: Understand has no horizontal scroll', await p.eval(`document.documentElement.scrollWidth <= window.innerWidth + 1`));
  await openF('propose', { size: [390, 844] });
  check('files phone: Propose has no horizontal scroll', await p.eval(`document.documentElement.scrollWidth <= window.innerWidth + 1`));
  await p.size(1440, 900);
  await reduced(false);
} else console.log('note: no files organization on the test instance: the files lens was not checked');

// ---- the phone layout (WP-M1): bottom tabs, the phone header, sheets, 44 px targets, no horizontal scroll
await p.size(390, 844, true);
await p.goto(BASE + '/api/health');
await p.eval(`localStorage.setItem('afs.welcome.v2', '1'); 1`);
await p.goto(BASE + '/');
await p.wait(1800);
check('phone: bottom tabs', await p.eval(`!!document.querySelector('.v2-tabs')`));
check('phone: no horizontal scroll', await p.eval(`document.documentElement.scrollWidth <= window.innerWidth + 1`));
// Every visible control on these pages is at least 44 x 44 px (text inputs and links inside sentences aside).
const SMALL = `(() => {
  const out = [];
  for (const el of document.querySelectorAll('button, a[href], [role=button], [role=tab], [role=menuitem], [role=switch], select, .ui-input')) {
    const r = el.getBoundingClientRect();
    if (!r.width || !r.height || r.right <= 0 || r.left >= innerWidth || r.bottom <= 0 || r.top >= innerHeight) continue;
    if (getComputedStyle(el).visibility === 'hidden' || el.closest('.v2-skip, .ws-psegs, p')) continue;
    // A switch or a box inside its label: the label is the target.
    const lab = el.matches('input') ? el.closest('label')?.getBoundingClientRect() : null;
    if (lab && lab.height >= 43.5 && lab.width >= 43.5) continue;
    if (r.height < 43.5 || r.width < 43.5) out.push((el.getAttribute('aria-label') || el.textContent || el.className).trim().slice(0, 30) + ' ' + Math.round(r.width) + 'x' + Math.round(r.height));
  }
  return out;
})()`;
for (const [name, route] of [['Home', '#!home'], ['Organizing', '#!organizing'], ['Settings', '#!settings/general'], ['Browse', folder ? '#' + encodeURI(folder) : '#!home']]) {
  await p.goto(BASE + '/api/health');
  await p.goto(BASE + '/' + route);
  await p.wait(2000);
  const small = await p.eval(SMALL);
  check(`phone: ${name} has touch targets of at least 44 px`, small.length === 0, small.slice(0, 4).join(' | '));
  check(`phone: ${name} has no horizontal scroll`, await p.eval(`document.documentElement.scrollWidth <= window.innerWidth + 1`));
}
await p.goto(BASE + '/api/health');
await p.goto(BASE + '/#!home');
await p.wait(1500);
await p.eval(`[...document.querySelectorAll('.v2-tabs button')][2].click()`);
await p.wait(800);
check('phone: the Organize tab lists the organizations', await p.eval(`location.hash === '#!organizing' && !!document.querySelector('.v2-orglist')`));
await p.eval(`[...document.querySelectorAll('.v2-tabs button')][3].click()`);
await p.wait(900);
check('phone: the Activity tab opens the Activity page', await p.eval(`location.hash === '#!activity' && !!document.querySelector('.act-page')`));
// A bottom sheet (Info from an item's menu): a grabber and Close; with reduced motion it fades, it does not slide.
const OPEN_INFO = `(() => { const r = document.querySelector('.ft-row[data-path]'); if (!r) return false; const b = r.getBoundingClientRect(); r.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: b.left + 40, clientY: b.top + 10 })); setTimeout(() => [...document.querySelectorAll('.menu-item')].find((x) => /^Info/.test(x.textContent))?.click(), 60); return true; })()`;
if (folder) {
  await p.goto(BASE + '/api/health');
  await p.goto(BASE + '/#' + encodeURI(folder));
  await p.wait(2000);
  await p.eval(OPEN_INFO);
  await p.wait(900);
  check('phone: Info is a bottom sheet with a grabber and Close', await p.eval(`!!document.querySelector('.ui-sheet.bottom .ui-sheet-grab') && !!document.querySelector('.ui-sheet.bottom [aria-label=Close]')`));
  await p.eval(`document.querySelector('.ui-sheet.bottom [aria-label=Close]')?.click()`);
  // With reduced motion (set before the page loads, as a person's setting would be): the sheet fades in and out.
  await reduced(true);
  await p.goto(BASE + '/api/health');
  await p.goto(BASE + '/#' + encodeURI(folder));
  await p.wait(2000);
  const sheetMoves = await sampleTransforms(`${OPEN_INFO}; setTimeout(() => document.querySelector('.ui-sheet.bottom [aria-label=Close]')?.click(), 450);`, '.ui-sheet, .ui-drawer');
  check('phone, reduced motion: the bottom sheet fades, it does not slide', sheetMoves.length > 0 && sheetMoves.filter((n) => n > 2).length === 0, `${sheetMoves.length} sampled`);
  await reduced(false);
  await p.eval(`document.querySelector('.ui-sheet.bottom [aria-label=Close]')?.click()`);
}

await p.close();
const bad = results.filter((r) => !r.ok);
console.log(bad.length ? `${bad.length} of ${results.length} checks failed` : `${results.length} checks passed`);
process.exit(bad.length ? 1 : 0);
