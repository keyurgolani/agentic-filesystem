#!/usr/bin/env node
// The README's screenshots and recordings, from a demo instance (docs/demo.md): a headless Chrome drives the app over
// the demo library and writes docs/screenshots/*.png and *.gif. Every organization it starts is undone or archived at
// the end, so the library is left as it was.
//   CDP_PORT, AFS_TEST_URL, AFS_TEST_PASSWORD_FILE, AFS_TEST_LIBRARY (the demo library), AFS_TEST_HOME (the demo
//   deployment, for the stand-in agent's `afs org revise`), and ffmpeg for the recordings.
//   node scripts/demo/capture.mjs [browse] [photos] [files] [documents] [settings] [phone]   (default: all)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { openPage, login, MOD } from '../ui/cdp.mjs';

const run = promisify(execFile);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const OUT = path.join(HERE, '../../docs/screenshots');
const AFS = path.join(HERE, '../../cli/bin/afs');
const BASE = process.env.AFS_TEST_URL || 'http://localhost:10991';
const LIB = process.env.AFS_TEST_LIBRARY;
const HOME = process.env.AFS_TEST_HOME;
if (!LIB || !HOME) throw new Error('AFS_TEST_LIBRARY and AFS_TEST_HOME are required');
const W = 1280, Hh = 800;
const want = process.argv.slice(2).length ? process.argv.slice(2) : ['browse', 'photos', 'files', 'documents', 'settings', 'phone', 'home'];
fs.mkdirSync(OUT, { recursive: true });

// A listening session, so the app shows Claude online; it only prints the offers (--no-claim), and the stand-in agent
// below answers the one Revise the recording needs.
const listener = spawn(path.join(HERE, '../../cli/bin/afs-listen'), ['--no-claim'], { env: { ...process.env, AFS_HOME: HOME, AFS_URL: BASE }, stdio: 'ignore' });
const p = await openPage();
await login(p, BASE);
const H = `const $all = (s) => [...document.querySelectorAll(s)]; const byText = (s, re) => $all(s).find((x) => re.test(x.textContent));`;
const ev = (body) => p.eval(`(async () => { ${H} ${body} })()`);
const clickText = (sel, re) => ev(`const b = byText(${JSON.stringify(sel)}, ${re}); if (!b) return false; b.scrollIntoView({ block: 'center' }); b.click(); return true;`);
const waitFor = (expr, ms = 15000) => p.waitFor(`(() => { ${H} return ${expr}; })()`, ms).then(() => true, () => false);
const org = (id) => p.eval(`fetch('/api/v1/organizations/${id}').then((r) => r.json()).then((d) => d.organization)`);
const orgs = () => p.eval(`fetch('/api/v1/organizations').then((r) => r.json()).then((d) => d.organizations)`);
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
async function api(method, url, body) {
  return p.eval(`(async () => {
    const st = await fetch('/api/auth/status').then((r) => r.json());
    const r = await fetch(${JSON.stringify(url)}, { method: ${JSON.stringify(method)}, headers: { 'content-type': 'application/json', 'x-afs-csrf': st.csrf || '' }, body: ${JSON.stringify(body ? JSON.stringify(body) : undefined)} });
    return { status: r.status, body: await r.json().catch(() => null) };
  })()`);
}
async function untilOrg(id, ok, ms = 300000) {
  const t0 = Date.now();
  let o;
  while (Date.now() - t0 < ms) {
    o = await org(id);
    if (ok(o)) return o;
    await p.wait(700);
  }
  return o;
}
async function desktop(theme = 'light') {
  await p.send('Emulation.setDeviceMetricsOverride', { width: W, height: Hh, deviceScaleFactor: 2, mobile: false });
  await p.send('Emulation.setTouchEmulationEnabled', { enabled: false });
  await p.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: theme }, { name: 'prefers-reduced-motion', value: 'no-preference' }] });
}
async function phone() {
  await p.size(390, 844, true, true);
  await p.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'light' }, { name: 'prefers-reduced-motion', value: 'no-preference' }] });
}
async function open(route, theme = 'light') {
  await p.goto(BASE + '/api/health');
  await p.eval(`localStorage.setItem('nasb.theme', '${theme}'); localStorage.setItem('afs.welcome.v2', '1'); localStorage.setItem('afs.tidy.hint', '1'); localStorage.setItem('nasb.view', '"list"'); 1`);
  await p.goto(BASE + '/' + route);
  await p.wait(1800);
}
const shot = async (name) => {
  await p.wait(700);
  await p.shot(path.join(OUT, name));
  log('wrote', name);
};

// ------------------------------------------------------------------ the recorder (CDP screencast -> ffmpeg -> GIF)

let rec = null;
p.on('Page.screencastFrame', (f) => {
  void p.send('Page.screencastFrameAck', { sessionId: f.sessionId }).catch(() => {});
  if (rec && rec.on) rec.frames.push({ data: f.data, t: f.metadata.timestamp });
});
async function recStart() {
  rec = { frames: [], on: true, cuts: [] };
  await p.send('Page.startScreencast', { format: 'jpeg', quality: 88, maxWidth: W, maxHeight: Hh, everyNthFrame: 1 });
}
const recPause = () => {
  rec.on = false;
  rec.cuts.push(rec.frames.length);
};
const recResume = () => (rec.on = true);
/** Hold the current screen for `s` seconds in the recording (a still frame, since nothing changes). */
const hold = async (s) => {
  await p.wait(s * 1000);
  const last = rec.frames.at(-1);
  if (last && rec.on) rec.frames.push({ data: last.data, t: last.t + s });
};
async function recStop(name, { width = 800, fps = 10 } = {}) {
  await p.send('Page.stopScreencast');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'afs-rec-'));
  const fr = rec.frames;
  const cut = new Set(rec.cuts);
  const lines = [];
  fr.forEach((f, i) => {
    const file = path.join(dir, `f${String(i).padStart(5, '0')}.jpg`);
    fs.writeFileSync(file, Buffer.from(f.data, 'base64'));
    // A frame lasts until the next one, at most 2.5 s (idle stretches collapse), and a pause cuts to the next frame.
    const next = fr[i + 1];
    const d = !next ? 2.5 : cut.has(i + 1) ? 0.4 : Math.min(2.5, Math.max(1 / fps, next.t - f.t));
    lines.push(`file '${file}'`, `duration ${d.toFixed(3)}`);
  });
  lines.push(`file '${path.join(dir, `f${String(fr.length - 1).padStart(5, '0')}.jpg`)}'`);
  fs.writeFileSync(path.join(dir, 'list.txt'), lines.join('\n'));
  const out = path.join(OUT, name);
  // The repository takes no file over 5 MB (scripts/check-private.sh): step the size and frame rate down until it fits.
  const tries = [[width, fps], [720, fps], [720, 8], [640, 8], [560, 6]];
  for (const [w, f] of tries) {
    execFileSync('ffmpeg', ['-loglevel', 'error', '-y', '-f', 'concat', '-safe', '0', '-i', path.join(dir, 'list.txt'),
      '-vf', `fps=${f},scale=${w}:-1:flags=lanczos,split[a][b];[a]palettegen=max_colors=128:stats_mode=diff[pal];[b][pal]paletteuse=dither=bayer:bayer_scale=4:diff_mode=rectangle`,
      '-loop', '0', out]);
    if (fs.statSync(out).size <= 4.9 * 1024 * 1024) break;
    log(name, `${(fs.statSync(out).size / 1e6).toFixed(1)} MB at ${w} px, ${f} fps: smaller`);
  }
  fs.rmSync(dir, { recursive: true, force: true });
  rec = null;
  log('wrote', name, `${(fs.statSync(out).size / 1e6).toFixed(1)} MB`, `${fr.length} frames`);
}

// ------------------------------------------------------------------ helpers for organizations

async function rowOf(name) {
  const find = `$all('.v2-ft .ft-row[data-path]').find((x) => x.dataset.path.endsWith('/' + ${JSON.stringify(name)}))`;
  for (let i = 0; i < 40; i++) {
    const hit = await ev(`const r = ${find}; if (!r) { const b = document.querySelector('.ft-body'); if (b) b.scrollTop += b.clientHeight * 0.8; return null; } r.scrollIntoView({ block: 'center' }); return true;`);
    if (hit) break;
    await p.wait(120);
  }
  await p.wait(250);
  return ev(`const r = ${find}; if (!r) return null; const b = r.getBoundingClientRect(); return { x: b.left + Math.min(120, b.width / 2), y: b.top + b.height / 2 };`);
}
async function archiveScope(folder) {
  for (const o of await orgs()) if (o.scope.folders.length === 1 && o.scope.folders[0] === folder) await api('POST', `/api/v1/organizations/${o.id}/archive`, {});
}
/** Right-click a folder of the library → Organize → As photos / As files, as a person would. */
async function startOrg(folderName, lens) {
  await archiveScope(path.join(LIB, folderName));
  await api('POST', '/api/rules/reset', {});
  if ((await p.eval('location.hash')) !== '#' + encodeURI(LIB)) await open('#' + encodeURI(LIB));
  await waitFor(`$all('.v2-ft .ft-row[data-path]').length > 0`, 15000);
  const r = await rowOf(folderName);
  await p.click(r.x, r.y);
  await p.wait(500);
  await p.click(r.x, r.y, { button: 'right', buttons: 2 });
  await waitFor(`!!document.querySelector('.menu')`, 4000);
  await p.wait(700);
  await clickText('.menu-item', /^Organize$/);
  await waitFor(`!!document.querySelector('.menu.sub')`, 3000);
  await p.wait(600);
  await clickText('.menu.sub .menu-item', lens === 'photos' ? /^As photos/ : /^As files/);
  await waitFor(`location.hash.startsWith('#!org/')`, 15000);
  return (await p.eval('location.hash')).split('/')[1];
}
async function stage(id, s) {
  await p.goto(BASE + '/api/health');
  await p.goto(BASE + `/#!org/${id}/${s}`);
  await p.wait(2500);
}
async function undoAll(id) {
  const o = await org(id);
  if (!['done', 'done_with_skips'].includes(o.state)) return;
  const r = await api('POST', `/api/v1/organizations/${id}/undo`, {});
  log('undo', id, r.status);
  await untilOrg(id, (x) => ['undone', 'failed'].includes(x.state), 600000);
}

// ------------------------------------------------------------------ the scenes

const S = {};
const made = [];

S.browse = async () => {
  await desktop();
  const dir = path.join(LIB, 'Downloads');
  await open('#' + encodeURI(dir));
  await waitFor(`$all('.v2-ft .ft-row[data-path]').length > 5`, 15000);
  await recStart();
  await hold(1.2);
  const r = await rowOf('OfferLetter_Acme.pdf');
  await p.click(r.x, r.y);
  await hold(0.8);
  if (!(await p.eval(`!!document.querySelector('.v2-understand, .insp-sec')`))) await p.key('i', { modifiers: MOD.ctrl });
  await waitFor(`!!document.querySelector('.insp-sec')`, 5000);
  await ev(`let el = document.querySelector('.v2-ft .ft-row[data-path]'); while (el && el.scrollHeight <= el.clientHeight + 1) el = el.parentElement; if (el) el.scrollTop = 0;`);
  await hold(2.2);
  await shot('browse.png');
  await p.key(' ');
  await hold(2.0);
  await p.key('Escape');
  await hold(0.6);
  await p.key('k', { modifiers: MOD.ctrl });
  await hold(0.6);
  for (const ch of 'organize down') {
    await p.type(ch);
    await p.wait(70);
  }
  await hold(1.8);
  await p.key('Escape');
  await hold(0.6);
  const n = await rowOf('meeting-notes-2.md');
  await p.click(n.x, n.y);
  await p.key('F2');
  await waitFor(`document.activeElement?.tagName === 'INPUT'`, 4000);
  await p.eval(`(() => { const i = document.activeElement; if (i && i.tagName === 'INPUT') i.select(); })()`);
  for (const ch of 'Weekly sync 2.md') {
    await p.type(ch);
    await p.wait(55);
  }
  await p.key('Enter');
  await waitFor(`$all('.ui-toast').some((t) => /Renamed/.test(t.textContent))`, 20000);
  await hold(2.0);
  await ev(`const t = $all('.ui-toast').find((x) => /Renamed/.test(x.textContent)); [...(t?.querySelectorAll('button') ?? [])].find((x) => /Undo/.test(x.textContent))?.click();`);
  await waitFor(`$all('.ui-toast').some((t) => /Undone/.test(t.textContent))`, 20000);
  await hold(2.0);
  await recStop('browse.gif');
};

// Scroll the folder behind the tray to the first big day (an event), so the shot shows a full photo grid rather than
// the newest days, which hold one screenshot each.
const denseGrid = () =>
  ev(`const sc = document.querySelector('.tidy-folder .pg-scroll');
    if (!sc) return -1;
    const frame = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    for (let y = 0; y < sc.scrollHeight; y += 360) {
      sc.scrollTop = y;
      await frame();
      const top = sc.getBoundingClientRect().top;
      const d = [...sc.querySelectorAll('.pg-day')].find((x) => parseInt(x.querySelector('.ui-muted')?.textContent ?? '0', 10) >= 12 && x.getBoundingClientRect().top >= top);
      if (d) {
        sc.scrollTop += d.getBoundingClientRect().top - top - 4;
        await frame();
        return sc.scrollTop;
      }
    }
    sc.scrollTop = 0;
    return 0;`);

S.photos = async () => {
  await desktop();
  // Open the library before recording, so the recording starts on it and not on the previous scene.
  await open('#' + encodeURI(LIB));
  await waitFor(`$all('.v2-ft .ft-row[data-path]').length > 0`, 15000);
  await recStart();
  const id = await startOrg('Camera Uploads', 'photos');
  made.push(id);
  await stage(id, 'understand');
  await hold(5);
  recPause();
  const o1 = await untilOrg(id, (o) => ['clarifying', 'ready'].includes(o.state), 900000);
  await stage(id, 'understand');
  await denseGrid();
  await p.wait(1500);
  await shot('understand.png');
  if (o1.state === 'clarifying') {
    await stage(id, 'clarify');
    recResume();
    await denseGrid();
    await hold(1.5);
    await shot('clarify.png');
    await p.key('1');
    await hold(2.2);
    await clickText('button', /Review it side by side|show me the plan|Show me the proposal/);
    await untilOrg(id, (o) => o.state === 'ready', 120000);
  } else recResume();
  await stage(id, 'propose');
  await hold(3.5);
  await shot('organize-photos.png');
  await ev(`$all('.ws-headslot [role=tab]').find((t) => /Duplicates/.test(t.textContent))?.click()`);
  await hold(3);
  await shot('duplicates.png');
  await ev(`$all('.ws-headslot [role=tab]').find((t) => /Structure/.test(t.textContent))?.click()`);
  await hold(3);
  await ev(`$all('.ws-headslot [role=tab]').find((t) => /Folders/.test(t.textContent))?.click()`);
  await hold(2);
  await recStop('photos.gif');
};

S.files = async () => {
  await desktop();
  // Open the library before recording, so the recording starts on it and not on the previous scene.
  await open('#' + encodeURI(LIB));
  await waitFor(`$all('.v2-ft .ft-row[data-path]').length > 0`, 15000);
  await recStart();
  const id = await startOrg('Downloads', 'files');
  made.push(id);
  await stage(id, 'understand');
  await hold(2);
  recPause();
  const o1 = await untilOrg(id, (o) => ['clarifying', 'ready'].includes(o.state), 600000);
  await stage(id, 'understand');
  recResume();
  await hold(3);
  if (o1.state === 'clarifying') {
    await stage(id, 'clarify');
    await hold(2);
    await p.key('1');
    await hold(1.5);
    await clickText('button', /Review it side by side|show me the plan|Show me the proposal/);
    await untilOrg(id, (o) => o.state === 'ready', 120000);
  }
  await stage(id, 'propose');
  await hold(3);
  await shot('organize-files.png');
  for (const tab of [/Structure/, /Duplicates/, /Folders|Changes|After/]) {
    await ev(`$all('.ws-headslot [role=tab]').find((t) => ${tab}.test(t.textContent))?.click()`);
    await hold(2.2);
  }
  // A note for Claude on a folder, Revise, and a stand-in agent writes revision 2 (the same CLI Claude uses).
  recPause();
  await ev(`document.querySelector('.ws-fcol.after [role=tree]')?.focus()`);
  await ev(`document.querySelector('.ws-suggest')?.click()`);
  await waitFor(`!!document.querySelector('.ws-ncompose textarea')`, 5000);
  await ev(`document.querySelector('.ws-ncompose textarea')?.focus()`);
  await p.type('Keep the installers where they are, I still need them.');
  await p.key('Enter');
  await p.wait(800);
  await clickText('button', /^Revise|Send to Claude/);
  const refining = await untilOrg(id, (o) => o.state === 'refining', 20000);
  if (refining.state === 'refining') {
    const env = { ...process.env, AFS_HOME: HOME };
    const { stdout } = await run(AFS, ['org', 'show', id, '--json'], { env });
    const req = JSON.parse(stdout);
    const note = (req.organization?.comments ?? []).find((c) => /installers/.test(c.text));
    const items = (req.proposals ?? []).flatMap((x) => x.groups ?? []).flatMap((g) => g.items ?? []);
    const inst = items.filter((i) => i.on && i.ops?.length && /\.(dmg|exe)$/.test(i.ops[0].src)).map((i) => i.ops[0].src);
    const args = ['org', 'revise', id];
    for (const s of inst) args.push('--leave', s);
    args.push('--note', 'Left the installers in Downloads.', '--resolution', `${note?.id}=I looked at them: ${inst.length} installers stay where they are.`);
    await run(AFS, args, { env }).catch((e) => log('revise failed', String(e.stderr || e.message).slice(0, 300)));
    await untilOrg(id, (o) => o.revisions.length >= 2 && o.state === 'ready', 60000);
    await stage(id, 'refine');
    await shot('refine.png');
    recResume();
    await hold(3);
  } else recResume();
  // Approve, watch it apply, and the Done page.
  await stage(id, 'propose');
  await hold(1);
  await ev(`document.querySelector('.ws-approve')?.click()`);
  await untilOrg(id, (o) => o.state === 'applying' || /done/.test(o.state), 60000);
  await stage(id, 'apply');
  await hold(2);
  await untilOrg(id, (o) => ['done', 'done_with_skips', 'failed'].includes(o.state), 600000);
  await stage(id, 'done');
  await hold(3);
  await shot('done.png');
  await recStop('files.gif');
  await undoAll(id);
  // Put away once undone, so the later shots' sidebars show only what is still being organized.
  await api('POST', `/api/v1/organizations/${id}/archive`, {});
};

S.documents = async () => {
  await desktop();
  const id = await startOrg('Documents', 'files');
  made.push(id);
  const o1 = await untilOrg(id, (o) => ['clarifying', 'ready'].includes(o.state), 600000);
  if (o1.state === 'clarifying') {
    await stage(id, 'clarify');
    await shot('clarify-files.png');
    await clickText('button', /Review it side by side|show me the plan|Show me the proposal/);
    await untilOrg(id, (o) => o.state === 'ready', 120000);
  }
  await stage(id, 'propose');
  await p.wait(2000);
  await shot('organize-documents.png');
};

S.settings = async () => {
  await desktop();
  await open('#!settings/ai');
  await p.wait(1500);
  await shot('settings.png');
};

S.home = async () => {
  await desktop();
  await open('#!home');
  await p.wait(2500);
  await shot('home.png');
  await open('#!home', 'dark');
  await p.wait(2500);
  await shot('home-dark.png');
};

S.phone = async () => {
  await phone();
  const ph = (await orgs()).find((o) => o.lenses.includes('photos') && o.state === 'ready');
  await open('#!home');
  await p.wait(1500);
  await p.shot(path.join(os.tmpdir(), 'afs-phone-1.png'));
  if (ph) {
    await stage(ph.id, 'propose');
    await p.wait(2500);
  }
  await p.shot(path.join(os.tmpdir(), 'afs-phone-2.png'));
  const fl = (await orgs()).find((o) => o.lenses.includes('files') && o.state === 'ready');
  if (fl) await stage(fl.id, 'propose');
  await p.wait(2500);
  await p.shot(path.join(os.tmpdir(), 'afs-phone-3.png'));
  execFileSync('ffmpeg', ['-loglevel', 'error', '-y', '-i', path.join(os.tmpdir(), 'afs-phone-1.png'), '-i', path.join(os.tmpdir(), 'afs-phone-2.png'), '-i', path.join(os.tmpdir(), 'afs-phone-3.png'),
    '-filter_complex', '[0]pad=iw+48:ih:24:0:color=0xF3EEE8[a];[1]pad=iw+48:ih:24:0:color=0xF3EEE8[b];[2]pad=iw+48:ih:24:0:color=0xF3EEE8[c];[a][b][c]hstack=3,pad=iw+48:ih+96:24:48:color=0xF3EEE8',
    path.join(OUT, 'phone.png')]);
  log('wrote phone.png');
};

for (const name of want) {
  log('==', name);
  try {
    await S[name]();
  } catch (e) {
    log('FAILED', name, e.message);
    if (rec) await p.send('Page.stopScreencast').catch(() => {});
    rec = null;
  }
}
log('organizations made:', made.join(', '), '(archive them, or keep them for the phone shots)');
listener.kill();
await p.close();
process.exit(0);
