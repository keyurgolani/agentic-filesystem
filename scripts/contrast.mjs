#!/usr/bin/env node
// WCAG 2.2 contrast of the design tokens (Lagoon 2, DESIGN-LANGUAGE §2.6), read from web/src/tokens.css itself, so a
// token that drifts fails here. The pairs are the generator's (scripts/palette.mjs: 47 pairs, text 4.5:1, focus rings,
// field edges, chart marks and kind glyphs 3:1), checked on the values the browser will use (every :root block merged,
// var() references resolved, translucent colours blended), plus the first Lagoon's alias names that screens still
// use, the toast, and that the system-dark and explicit-dark blocks hold the same values.
//   node scripts/contrast.mjs          a table of every pair; exit 1 when one fails
//   node scripts/contrast.mjs --quiet  only failures and a total
import fs from 'node:fs';
import { PAIRS as GEN } from './palette.mjs';

const FILE = new URL('../web/src/tokens.css', import.meta.url).pathname;
const css = fs.readFileSync(FILE, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
const quiet = process.argv.includes('--quiet');

/** Every block whose selector matches `re`, merged in order. */
function blocks(re) {
  const out = {};
  for (const m of css.matchAll(re)) {
    const start = m.index + m[0].length;
    let depth = 1;
    let i = start;
    while (depth && i < css.length) {
      if (css[i] === '{') depth++;
      else if (css[i] === '}') depth--;
      i++;
    }
    for (const d of css.slice(start, i - 1).matchAll(/(--[a-z0-9-]+)\s*:\s*([^;]+);/g)) out[d[1]] = d[2].replace(/\s+/g, ' ').trim();
  }
  return out;
}
const light = blocks(/^:root\s*\{/gm);
const darkExplicitOnly = blocks(/^:root\[data-theme='dark'\]\s*\{/gm);
const darkSystemOnly = blocks(/:root:not\(\[data-theme='light'\]\)\s*\{/g);
const darkExplicit = { ...light, ...darkExplicitOnly };
const darkSystem = { ...light, ...darkSystemOnly };

const hexRgb = (c) => {
  const s = c.replace('#', '');
  return [0, 2, 4].map((i) => Number.parseInt(s.slice(i, i + 2), 16) / 255);
};
const toHex = (rgb) => '#' + rgb.map((v) => Math.round(Math.max(0, Math.min(1, v)) * 255).toString(16).padStart(2, '0')).join('');
function resolve(theme, name, seen = new Set()) {
  const v = theme[name];
  if (v == null) throw new Error(`no token ${name}`);
  const ref = v.match(/^var\((--[a-z0-9-]+)\)$/);
  if (ref) {
    if (seen.has(name)) throw new Error(`token loop at ${name}`);
    seen.add(name);
    return resolve(theme, ref[1], seen);
  }
  return v;
}
/** A colour as hex: a token, #hex, rgb()/rgba() (blended over `under`), or color-mix(in oklab, A p%, B|transparent)
 * approximated in sRGB (enough for the aliases checked here). */
function color(theme, v, under) {
  const s = v.startsWith('--') ? resolve(theme, v) : v;
  if (s.startsWith('#')) return s.length === 4 ? '#' + [...s.slice(1)].map((c) => c + c).join('') : s.slice(0, 7);
  const v1 = s.match(/^var\((--[a-z0-9-]+)\)$/);
  if (v1) return color(theme, v1[1], under);
  let m = s.match(/^rgba?\(([^)]+)\)$/);
  if (m) {
    const parts = m[1].includes(',') ? m[1].split(',') : m[1].replace('/', ' ').split(/\s+/);
    const [r, g, b, a = 1] = parts.filter(Boolean).map((x) => Number(x.trim()));
    const base = hexRgb(color(theme, under ?? '--canvas'));
    return toHex([r / 255, g / 255, b / 255].map((c, i) => c * a + base[i] * (1 - a)));
  }
  m = s.match(/^color-mix\(in oklab, (.+?) ([\d.]+)%, (.+)\)$/);
  if (m) {
    const a = hexRgb(color(theme, m[1].trim(), under));
    const p = Number(m[2]) / 100;
    const other = m[3].trim();
    const b = other === 'transparent' ? hexRgb(color(theme, under ?? '--canvas')) : other === 'white' ? [1, 1, 1] : other === 'black' ? [0, 0, 0] : hexRgb(color(theme, other, under));
    return toHex(a.map((c, i) => c * p + b[i] * (1 - p)));
  }
  throw new Error(`not a colour: ${v} = ${s}`);
}
const lum = (c) => {
  const ch = (x) => (x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4);
  const [r, g, b] = hexRgb(c).map(ch);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const ratio = (a, b) => {
  const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
};

const TEXT = 4.5;
const UI = 3;
// [foreground, background, use, needed ratio]: the generator's 47, then the aliases older screens still use.
const PAIRS = [
  ...GEN.map(([fg, bg, need, use]) => [`--${fg}`, `--${bg}`, use, need]),
  ['--text', '--surface-2', 'alias --text on surface-2 (rails, wells)', TEXT],
  ['--text-3', '--surface-2', 'meta on surface-2', TEXT],
  ['--accent-text', '--accent-soft', 'alias: accent text on accent-soft (pills)', TEXT],
  ['--claude-text', '--claude-soft', "alias: Claude's text on clay-soft", TEXT],
  ['--claude-text', '--claude-soft-2', "alias: Claude's text on clay-soft-2", TEXT],
  ['--ok', '--ok-soft', 'alias: success pill', TEXT],
  ['--warn', '--warn-soft', 'alias: warning pill', TEXT],
  ['--danger', '--danger-soft', 'alias: danger pill', TEXT],
  ['--info', '--info-soft', 'alias: info pill', TEXT],
  ['--toast-fg', '--toast-bg', 'toast text', TEXT],
  ['--accent', '--surface', 'alias: focus ring, selected outline (UI)', UI],
];

let fails = 0;
for (const [name, theme] of [
  ['light', light],
  ['dark', darkExplicit],
]) {
  if (!quiet) console.log(`\n**Lagoon 2, ${name}**\n\n| Pair | Use | Ratio | Needs | Result |\n|---|---|---|---|---|`);
  for (const [fg, bg, use, need] of PAIRS) {
    const b = color(theme, bg);
    const f = color(theme, fg, bg);
    const r = ratio(f, b);
    const ok = r >= need;
    if (!ok) fails++;
    if (!quiet || !ok) console.log(`| \`${fg}\` ${f} on \`${bg}\` ${b} | ${use} | ${r.toFixed(2)}:1 | ${need}:1 | ${ok ? 'pass' : 'FAIL'} (${name}) |`);
  }
}
// The two dark blocks must agree (one is for "system", one for the explicit choice).
for (const k of new Set([...Object.keys(darkExplicitOnly), ...Object.keys(darkSystemOnly)])) {
  if (darkExplicit[k] !== darkSystem[k]) {
    fails++;
    console.log(`FAIL: ${k} differs between the system-dark (${darkSystem[k]}) and explicit-dark (${darkExplicit[k]}) blocks`);
  }
}
console.log(fails ? `contrast: ${fails} failing` : `contrast: ${PAIRS.length} pairs pass in light and dark (${GEN.length} generated + ${PAIRS.length - GEN.length} aliases); the dark blocks agree`);
process.exit(fails ? 1 : 0);
