#!/usr/bin/env node
// The icon registry (Lagoon 2, BUILD-PLAN WP-U1): Phosphor Icons (MIT, @phosphor-icons/core, a dev dependency) copied
// into web/src/icons.gen.ts as path data, so there is no icon package at runtime. The names are the app's own (the ones
// used before Phosphor), each mapped to a Phosphor icon; Regular for the UI, Fill for the selected sidebar item and the
// active phone tab, Duotone for kind glyphs at 24 px and up and the empty-state pools.
// Service marks for Settings -> Connections come from Simple Icons (CC0, a dev dependency) into
// web/src/ui/servicemarks.gen.ts; they identify the service and nothing else.
//   node scripts/icons.mjs           write both files
//   node scripts/icons.mjs --check   exit 1 when a generated file is out of date
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const PH = path.join(ROOT, 'web/node_modules/@phosphor-icons/core/assets');
const SI = path.join(ROOT, 'web/node_modules/simple-icons/icons');
const OUT = path.join(ROOT, 'web/src/icons.gen.ts');
const OUT_SI = path.join(ROOT, 'web/src/ui/servicemarks.gen.ts');

// app name -> Phosphor name ("|flip" mirrors it horizontally)
const MAP = {
  back: 'caret-left', forward: 'caret-right', up: 'arrow-up', chevron: 'caret-right', chevronDown: 'caret-down', chevronUp: 'caret-up',
  chevronLeft: 'caret-left', arrowRight: 'arrow-right', arrowLeft: 'arrow-left', home: 'house',
  list: 'list-bullets', columns: 'columns', grid: 'squares-four', panelRight: 'sidebar-simple|flip', sidebar: 'sidebar-simple', menu: 'list',
  search: 'magnifying-glass', refresh: 'arrow-clockwise', star: 'star', x: 'x', send: 'paper-plane-right', trash: 'trash', recycle: 'trash',
  folderPlus: 'folder-plus', move: 'folder-simple-dashed', copy: 'copy', pencil: 'pencil-simple', edit: 'pencil-simple', eye: 'eye', eyeOff: 'eye-slash',
  clipboard: 'clipboard-text', wand: 'magic-wand', open: 'arrow-square-out', external: 'arrow-square-out', link: 'link-simple', plus: 'plus',
  check: 'check', more: 'dots-three', undo: 'arrow-u-up-left', download: 'download-simple', pause: 'pause', play: 'play', stop: 'stop',
  filter: 'funnel-simple', sliders: 'sliders-horizontal', logout: 'sign-out', grip: 'dots-six-vertical', drag: 'arrows-out-cardinal',
  split: 'arrows-split', merge: 'arrows-merge', broom: 'broom', sync: 'arrows-clockwise', info: 'info', alert: 'warning', question: 'question',
  help: 'question', clock: 'clock', history: 'clock-counter-clockwise', activity: 'pulse', bell: 'bell', shield: 'shield', shieldCheck: 'shield-check',
  lock: 'lock-simple', key: 'key', target: 'target', bars: 'chart-bar', lines: 'text-align-left', sun: 'sun', moon: 'moon', monitor: 'monitor',
  tv: 'television-simple', chat: 'chat-circle', comment: 'chat-centered-text', drive: 'hard-drive', server: 'hard-drives', index: 'database',
  folder: 'folder', folderOpen: 'folder-open', folders: 'folders', file: 'file', doc: 'file-text', photo: 'image', image: 'image', film: 'film-strip',
  music: 'music-note', archive: 'archive', code: 'code', layers: 'stack', tag: 'tag', keyboard: 'keyboard', command: 'command', calendar: 'calendar-blank',
  pin: 'map-pin', face: 'user-focus', eyeScan: 'scan', settings: 'gear-six', plug: 'plug', cpu: 'cpu', camera: 'camera', users: 'users', user: 'user',
  inbox: 'tray', box: 'package', git: 'git-branch', phone: 'device-mobile', receipt: 'receipt', globe: 'globe-simple', mic: 'microphone',
  bolt: 'lightning', book: 'book-open', stack: 'stack-simple', sparkle: 'sparkle', sparkles: 'sparkle', updown: 'arrows-down-up',
  pdf: 'file-pdf', sheet: 'file-xls', zip: 'file-zip', subtitle: 'subtitles', video: 'film-strip', audio: 'music-note', event: 'calendar-dots',
  map: 'map-trifold', person: 'user', sort: 'sort-ascending', minus: 'minus', star4: 'star-four', gauge: 'gauge', graphics: 'graphics-card',
  terminal: 'terminal-window', tree: 'tree-structure', checks: 'checks', dots: 'dots-three', note: 'note-pencil', selection: 'selection-all',
  circle: 'circle', circleCheck: 'check-circle', warning: 'warning-circle', upload: 'upload-simple', cloud: 'cloud', robot: 'robot', translate: 'translate',
};
// Fill weight (the selected sidebar item, the active phone tab, filled marks)
const FILL = ['home', 'folder', 'wand', 'activity', 'settings', 'sliders', 'drive', 'server', 'image', 'inbox', 'camera', 'doc', 'film', 'music',
  'archive', 'plug', 'cpu', 'lock', 'info', 'layers', 'star', 'circleCheck', 'shieldCheck', 'users', 'pin'];
// Duotone weight (kind glyphs at 24 px and up, empty-state pools)
const DUO = ['folder', 'file', 'doc', 'image', 'film', 'music', 'archive', 'code', 'activity', 'inbox', 'wand', 'search', 'plug', 'cpu',
  'history', 'sheet', 'pdf', 'zip', 'subtitle', 'comment'];

// Simple Icons slugs for the integrations catalog (manifests/integrations.json kinds). Others get a letter tile.
const SERVICES = {
  qbittorrent: 'qbittorrent', transmission: 'transmission', deluge: 'deluge', radarr: 'radarr', sonarr: 'sonarr', plex: 'plex', jellyfin: 'jellyfin',
  emby: 'emby', audiobookshelf: 'audiobookshelf', frigate: 'frigate', syncthing: 'syncthing', nextcloud: 'nextcloud', 'synology-snapshot': 'synology',
  'zfs-snapshot': 'openzfs', 'btrfs-snapshot': 'linux', ollama: 'ollama', tika: 'apache', immich: 'immich', 'immich-ml': 'immich',
  paperless: 'paperlessngx', karakeep: 'karakeep', 'docker-mounts': 'docker',
  // the background agent's tools (Settings -> Claude -> Background agent); Codex and Antigravity have no mark there
  'claude-code': 'claudecode', opencode: 'opencode', 'gemini-cli': 'googlegemini',
};

/** Path data with its numbers rounded to `dp` decimals and written compactly. Relative coordinates are re-derived from
 * the rounded absolute positions, so rounding never accumulates along a path: every point stays within half a unit of
 * Phosphor's (at 16-24 px a 256-grid unit is under a tenth of a pixel). */
export function minify(d, dp) {
  const toks = d.match(/[a-zA-Z]|-?(?:\d+\.?\d*|\.\d+)(?:e-?\d+)?/g);
  const f = 10 ** dp;
  const R = (v) => Math.round(v * f) / f;
  const N = { m: 2, l: 2, h: 1, v: 1, c: 6, s: 4, q: 4, t: 2, a: 7, z: 0 };
  let i = 0;
  let cmd = '';
  let cx = 0, cy = 0, rx = 0, ry = 0, sx = 0, sy = 0, srx = 0, sry = 0;
  const parts = [];
  const num = (n) => {
    let t = String(R(n));
    if (t === '-0') t = '0';
    return t.replace(/^(-?)0\./, '$1.');
  };
  while (i < toks.length) {
    if (/[a-zA-Z]/.test(toks[i])) cmd = toks[i++];
    const lc = cmd.toLowerCase();
    const rel = cmd === lc;
    if (lc === 'z') {
      parts.push([cmd]);
      cx = sx; cy = sy; rx = srx; ry = sry;
      continue;
    }
    const a = toks.slice(i, i + N[lc]).map(Number);
    i += N[lc];
    const out = [];
    // a point (x, y) of this segment, relative or absolute: returns what to write
    const pt = (x, y) => {
      const ex = rel ? cx + x : x, ey = rel ? cy + y : y;
      const qx = R(ex), qy = R(ey);
      return { ex, ey, w: rel ? [qx - rx, qy - ry] : [qx, qy], qx, qy };
    };
    let end;
    if (lc === 'h' || lc === 'v') {
      const v = a[0];
      const e = lc === 'h' ? (rel ? cx + v : v) : rel ? cy + v : v;
      const q = R(e);
      out.push(rel ? q - (lc === 'h' ? rx : ry) : q);
      if (lc === 'h') { cx = e; rx = q; } else { cy = e; ry = q; }
    } else if (lc === 'a') {
      end = pt(a[5], a[6]);
      out.push(R(a[0]), R(a[1]), R(a[2]), a[3], a[4], ...end.w);
    } else {
      for (let k = 0; k < a.length; k += 2) {
        const p = pt(a[k], a[k + 1]);
        out.push(...p.w);
        end = p;
      }
    }
    if (end) { cx = end.ex; cy = end.ey; rx = end.qx; ry = end.qy; }
    if (lc === 'm') { sx = cx; sy = cy; srx = rx; sry = ry; cmd = rel ? 'l' : 'L'; parts.push([rel ? 'm' : 'M', ...out]); continue; }
    parts.push([cmd, ...out]);
  }
  let s = '';
  for (const [c, ...nums] of parts) {
    s += c;
    nums.forEach((n, k) => {
      const t = num(n);
      s += (k && !t.startsWith('-') ? ',' : '') + t;
    });
  }
  return s;
}
function svgPaths(file, dp = 0) {
  const s = fs.readFileSync(file, 'utf8');
  return [...s.matchAll(/<path d="([^"]+)"( opacity="([\d.]+)")?\/>/g)].map((m) => (m[3] ? [minify(m[1], dp), Number(m[3])] : minify(m[1], dp)));
}
function phosphor(name, weight) {
  const file = path.join(PH, weight, weight === 'regular' ? `${name}.svg` : `${name}-${weight}.svg`);
  if (!fs.existsSync(file)) throw new Error(`no Phosphor icon ${name} (${weight})`);
  return svgPaths(file);
}
const enc = (paths) => JSON.stringify(paths.length === 1 && typeof paths[0] === 'string' ? paths[0] : paths);

/** The app's names that the source uses (any quoted string equal to a name): only those are generated. */
function usedNames() {
  const src = path.join(ROOT, 'web/src');
  const seen = new Set();
  for (const f of fs.readdirSync(src, { recursive: true })) {
    if (!/\.(tsx?|mjs)$/.test(f) || f.endsWith('.gen.ts')) continue;
    for (const m of fs.readFileSync(path.join(src, f), 'utf8').matchAll(/['"`]([a-zA-Z][a-zA-Z0-9]*)['"`]/g)) seen.add(m[1]);
  }
  return seen;
}
// Names that are the same Phosphor icon as another name share its entry.
function build() {
  const used = usedNames();
  const flips = [];
  const alias = [];
  const firstFor = new Map();
  const reg = [];
  const fill = [];
  const duo = [];
  for (const [k, v] of Object.entries(MAP)) {
    if (!used.has(k)) continue;
    const [name, flag] = v.split('|');
    if (flag === 'flip') flips.push(k);
    if (firstFor.has(v) && !FILL.includes(k) && !DUO.includes(k)) {
      alias.push(`${k}: ${JSON.stringify(firstFor.get(v))}`);
      continue;
    }
    firstFor.set(v, k);
    reg.push(`  ${k}: ${enc(phosphor(name, 'regular'))},`);
    if (FILL.includes(k)) fill.push(`  ${k}: ${enc(phosphor(name, 'fill'))},`);
    if (DUO.includes(k)) duo.push(`  ${k}: ${enc(phosphor(name, 'duotone'))},`);
  }
  const head = '// Generated by scripts/icons.mjs from Phosphor Icons (MIT, @phosphor-icons/core 2.1.1): do not edit by hand.\n' +
    '// Each value is one path (a 256 x 256 grid, filled with currentColor) or a list of paths, [d, opacity] for duotone layers.\n' +
    'type P = string | (string | [string, number])[];\n';
  const ts = `${head}export const REGULAR: Record<string, P> = {\n${reg.join('\n')}\n};\nexport const FILL: Record<string, P> = {\n${fill.join('\n')}\n};\nexport const DUOTONE: Record<string, P> = {\n${duo.join('\n')}\n};\nexport const FLIP = new Set(${JSON.stringify(flips)});\nexport const ALIAS: Record<string, string> = { ${alias.join(', ')} };\n`;

  const marks = [];
  const data = JSON.parse(fs.readFileSync(path.join(SI, '../data/simple-icons.json'), 'utf8'));
  // The tile's hue from the brand colour (OKLCH hue; null for black, white and greys, which get a neutral tile).
  const hueOf = (hx) => {
    const [r, g, b] = [0, 2, 4].map((i) => Number.parseInt(hx.slice(i, i + 2), 16) / 255).map((c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
    const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
    const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
    const s2 = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
    const A = 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s2;
    const B = 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s2;
    if (Math.hypot(A, B) < 0.04) return null;
    return Math.round(((Math.atan2(B, A) * 180) / Math.PI + 360) % 360);
  };
  for (const [kind, slug] of Object.entries(SERVICES)) {
    const file = path.join(SI, `${slug}.svg`);
    if (!fs.existsSync(file)) throw new Error(`no Simple Icons mark ${slug}`);
    const s = fs.readFileSync(file, 'utf8');
    const d = minify(s.match(/<path d="([^"]+)"/)[1], 2);
    const title = s.match(/<title>([^<]+)<\/title>/)?.[1] ?? slug;
    const hx = data.find((x) => x.slug === slug)?.hex ?? '777777';
    marks.push(`  ${JSON.stringify(kind)}: { title: ${JSON.stringify(title)}, hue: ${hueOf(hx)}, d: ${JSON.stringify(d)} },`);
  }
  const si = '// Generated by scripts/icons.mjs from Simple Icons (CC0, simple-icons 16.37.0): do not edit by hand.\n' +
    '// Brand marks identify a service in Settings -> Connections and nothing else (24 x 24 grid). They remain their owners\' trademarks.\n' +
    `export const SERVICE_MARKS: Record<string, { title: string; hue: number | null; d: string }> = {\n${marks.join('\n')}\n};\n`;
  return { ts, si };
}

const { ts, si } = build();
if (process.argv.includes('--check')) {
  const stale = [[OUT, ts], [OUT_SI, si]].filter(([f, c]) => !fs.existsSync(f) || fs.readFileSync(f, 'utf8') !== c).map(([f]) => path.relative(ROOT, f));
  console.log(stale.length ? `icons: out of date: ${stale.join(', ')} (run node scripts/icons.mjs)` : 'icons: generated files are up to date');
  process.exit(stale.length ? 1 : 0);
}
fs.writeFileSync(OUT, ts);
fs.writeFileSync(OUT_SI, si);
console.log(`icons: ${Object.keys(MAP).length} regular, ${FILL.length} fill, ${DUO.length} duotone -> ${path.relative(ROOT, OUT)}; ${Object.keys(SERVICES).length} service marks -> ${path.relative(ROOT, OUT_SI)}`);
