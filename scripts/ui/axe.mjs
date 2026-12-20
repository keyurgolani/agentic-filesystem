#!/usr/bin/env node
// Accessibility (WP-X1): axe-core on every page of the new design, in light and dark, on a desktop (1440 x 900) and a
// phone (390 x 844), against a test instance with synthetic data. Fails on any serious or critical violation (WCAG 2.0,
// 2.1 and 2.2 A and AA rules, plus axe's best practices for reporting only).
//   CDP_PORT, AFS_TEST_URL, AFS_TEST_PASSWORD_FILE as for check.mjs; AFS_TEST_FOLDER: a folder to browse.
//   AXE_JSON=<file> writes every result (all impacts) for a before/after comparison.
//   node scripts/ui/axe.mjs [--phone-only|--desktop-only] [--only <page name regex>] [--compact]
//   --compact runs every state in the Compact density (Settings → General) instead of Comfortable.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openPage, login } from './cdp.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const AXE = fs.readFileSync(path.join(HERE, '../../web/node_modules/axe-core/axe.min.js'), 'utf8');
const BASE = process.env.AFS_TEST_URL || 'http://localhost:10991';
const args = process.argv.slice(2);
const only = args.includes('--only') ? new RegExp(args[args.indexOf('--only') + 1]) : null;
const density = args.includes('--compact') ? 'compact' : 'comfortable';
const sizes = args.includes('--phone-only') ? ['phone'] : args.includes('--desktop-only') ? ['desktop'] : ['desktop', 'phone'];

const p = await openPage();
await login(p, BASE);
await p.goto(BASE + '/api/health');
const orgs = await p.eval(`fetch('/api/v1/organizations').then(r => r.json()).then(d => d.organizations.map(o => ({ id: o.id, lenses: o.lenses, state: o.state, stage: o.stage })))`);
const photos = orgs.find((o) => o.lenses.length === 1 && o.lenses[0] === 'photos');
const files = orgs.find((o) => o.lenses.length === 1 && o.lenses[0] === 'files');
const both = orgs.find((o) => o.lenses.length > 1);
const folder = process.env.AFS_TEST_FOLDER;
const click = (sel) => `document.querySelector(${JSON.stringify(sel)})?.click()`;
const clickText = (sel, re) => `[...document.querySelectorAll(${JSON.stringify(sel)})].find(x => ${re}.test(x.textContent))?.click()`;

// name, route, optional script to reach a state (open a popover, a tab, a sheet)
const pages = [
  ['home', '#!home'],
  ['organizing', '#!organizing'],
  ['palette', '#!home', `document.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true }))`],
  ['activity', '#!home', `(${click('[data-activity-anchor]')}, ${click('.v2-tabs button:last-child')})`],
  ['activity-page', '#!activity'],
  ['chat', '#!home', `document.dispatchEvent(new KeyboardEvent('keydown', { key: 'j', ctrlKey: true, bubbles: true }))`],
  ...(folder ? [['browse', '#' + encodeURI(folder)], ['browse-icons', '#' + encodeURI(folder), clickText('.v2-top [role=radio], .v2-top button', '/^$/') + `; document.querySelector('[aria-label="Icons"]')?.click()`], ['browse-menu', '#' + encodeURI(folder), `(() => { const r = document.querySelector('.v2-ft .ft-row[data-path]'); r?.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 300, clientY: 300 })); })()`]] : []),
  ...['general', 'places', 'connections', 'ai', 'assistant', 'security', 'about'].map((s) => [`settings-${s}`, `#!settings/${s}`]),
];
const stagePages = (o, tag) => {
  if (!o) return [];
  const out = [];
  for (const st of ['understand', 'clarify', 'propose', 'refine', 'apply', 'done']) out.push([`${tag}-${st}`, `#!org/${o.id}/${st}`]);
  return out;
};
pages.push(...stagePages(photos, 'photos'), ...stagePages(files, 'files'), ...stagePages(both, 'both'));
if (photos)
  for (const t of ['structure', 'duplicates', 'categories'])
    pages.push([`photos-propose-${t}`, `#!org/${photos.id}/propose`, `(document.querySelector('#ws-prop-tab-${t}') ?? document.querySelector('#ws-pprop-tab-${t}'))?.click()`]);
if (files) pages.push(['files-propose-notes', `#!org/${files.id}/propose`, clickText('.ws-railtabs button, .ws-pfbar button', '/Notes for Claude/')]);
// The files proposal's Structure tab (Claude-first wave 3): the recipe, its numbers, the alternatives.
if (files) pages.push(['files-propose-structure', `#!org/${files.id}/propose`, clickText('.ws-railtabs button', '/^Structure$/')]);
// The organization's Claude card (Claude-first wave 2): What Claude saw and the preview of what it would receive.
if (photos)
  pages.push(['claude-saw', `#!org/${photos.id}/understand`, clickText('.cw button', '/^What Claude saw$/')],
    ['claude-preview', `#!org/${photos.id}/understand`, clickText('.cw button', '/Preview what Claude would receive/')]);

const RULES = { runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa', 'best-practice'] }, resultTypes: ['violations'] };
const all = [];
let serious = 0;
for (const size of sizes) {
  if (size === 'phone') await p.size(390, 844, true);
  else await p.size(1440, 900);
  for (const theme of ['light', 'dark']) {
    await p.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: theme }, { name: 'prefers-reduced-motion', value: 'reduce' }] });
    for (const [name, route, js] of pages) {
      if (only && !only.test(name)) continue;
      for (let attempt = 0; ; attempt++) {
        try {
          await p.goto(BASE + '/api/health');
          break;
        } catch (e) {
          if (attempt >= 2) throw e; // a busy browser: try again
          await p.wait(2000);
        }
      }
      await p.eval(`localStorage.setItem('nasb.theme', '${theme}'); localStorage.setItem('afs.welcome.v2', '1'); localStorage.setItem('nasb.view', '"list"'); localStorage.setItem('afs.density', '"${density}"'); 1`);
      await p.goto(BASE + '/' + route);
      await p.wait(2600);
      // A lost session (another instance on the same host name shares its cookies) shows the sign-in page: sign in again.
      if (!(await p.eval(`!!document.querySelector('.v2-app')`))) {
        await login(p, BASE);
        await p.eval(`localStorage.setItem('nasb.theme', '${theme}'); localStorage.setItem('afs.welcome.v2', '1'); 1`);
        await p.goto(BASE + '/' + route);
        await p.wait(2600);
      }
      if (js) {
        await p.eval(js).catch(() => {});
        await p.wait(900);
      }
      await p.eval(AXE);
      const res = await p.eval(`axe.run(document, ${JSON.stringify(RULES)}).then(r => r.violations.map(v => ({ id: v.id, impact: v.impact, help: v.help, n: v.nodes.length, nodes: v.nodes.slice(0, 4).map(n => ({ t: n.target.join(' '), s: n.failureSummary.split('\\n').slice(1, 3).join(' / ') })) })))`);
      const bad = res.filter((v) => v.impact === 'serious' || v.impact === 'critical');
      serious += bad.reduce((a, v) => a + v.n, 0);
      all.push({ page: name, size, theme, violations: res });
      const line = `${bad.length ? 'FAIL' : 'ok  '} ${size} ${theme} ${name}: ${res.length ? res.map((v) => `${v.id}(${v.impact[0]}×${v.n})`).join(' ') : 'no violations'}`;
      console.log(line);
      for (const v of bad) for (const n of v.nodes) console.log(`       ${v.id}: ${n.t} :: ${n.s}`.slice(0, 260));
    }
  }
}
if (process.env.AXE_JSON) fs.writeFileSync(process.env.AXE_JSON, JSON.stringify(all, null, 1));
const count = (imp) => all.reduce((a, r) => a + r.violations.filter((v) => v.impact === imp).reduce((b, v) => b + v.n, 0), 0);
console.log(`${all.length} page states · critical ${count('critical')} · serious ${count('serious')} · moderate ${count('moderate')} · minor ${count('minor')}`);
await p.close();
process.exit(serious ? 1 : 0);
