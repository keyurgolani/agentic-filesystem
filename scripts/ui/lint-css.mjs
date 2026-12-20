#!/usr/bin/env node
// The design system's CSS rules (Lagoon 2, BUILD-PLAN WP-U0) for the new design's stylesheets:
//   - colours come from tokens: no literal hex, rgb()/rgba() or hsl() colour (white, black, transparent and
//     currentColor are allowed; rgb(var(--shadow-rgb) / a) is a token);
//   - font sizes are on the type ramp (11, 12, 13, 14, 16, 22, 30 px; 15, 17, 28 and 32 for the phone and the palette
//     input), in font-size and in the font shorthand;
//   - corner radii are on the scale (4, 6, 8, 12, 16, 24 px, full) or a --r-* token;
//   - a shadow with a blur (an elevation) is an --e* token; hairlines and rings may be composed from token colours.
// Errors in the new design's folders fail; photos/ and styles.css (the previous design) are reported only.
//   node scripts/ui/lint-css.mjs [--verbose]
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '../../web/src');
const STRICT = ['ui', 'shell', 'settings2', 'organize/workspace', 'browse', 'claude', 'dev'];
const REPORT = ['photos', 'styles.css'];
const verbose = process.argv.includes('--verbose');

const FONT_PX = new Set([11, 12, 13, 14, 15, 16, 17, 22, 28, 30, 32]);
const RADIUS_PX = new Set([0, 4, 6, 8, 12, 16, 24, 999]);

function files(rel) {
  const p = path.join(ROOT, rel);
  if (!fs.existsSync(p)) return [];
  if (fs.statSync(p).isFile()) return [p];
  return fs.readdirSync(p, { recursive: true }).filter((f) => f.endsWith('.css')).map((f) => path.join(p, f));
}

function lint(file) {
  const out = [];
  const src = fs.readFileSync(file, 'utf8');
  // Blank out comments but keep line numbers.
  const css = src.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '));
  const lines = css.split('\n');
  lines.forEach((line, i) => {
    const at = i + 1;
    const decl = line.match(/^\s*([a-z-]+)\s*:\s*(.+?);?\s*$/);
    // Literal colours anywhere in a declaration.
    for (const m of line.matchAll(/#[0-9a-fA-F]{3,8}\b/g)) if (decl) out.push([at, `literal colour ${m[0]}`]);
    for (const m of line.matchAll(/\b(rgba?|hsla?)\(\s*([^)]*)\)/g)) if (!/var\(/.test(m[2])) out.push([at, `literal colour ${m[0]}`]);
    if (!decl) return;
    const [, prop, value] = decl;
    if (prop === 'font-size') {
      const px = value.match(/^([\d.]+)px/);
      if (px && !FONT_PX.has(Number(px[1]))) out.push([at, `font-size ${px[1]}px is not on the type ramp`]);
    }
    if (prop === 'font') {
      const px = value.match(/(?:^|\s)([\d.]+)px(?:\s*\/|\s)/);
      if (px && !FONT_PX.has(Number(px[1]))) out.push([at, `font ${px[1]}px is not on the type ramp`]);
    }
    if (/^border(-(top|bottom)-(left|right))?-radius$/.test(prop)) {
      for (const tok of value.split(/\s+/)) {
        if (/^var\(--r-[a-z0-9]+\)$/.test(tok) || tok === 'inherit' || tok === '50%' || tok === '0' || tok === '/') continue;
        const px = tok.match(/^([\d.]+)px$/);
        if (!px || !RADIUS_PX.has(Number(px[1]))) out.push([at, `border-radius ${tok} is not on the scale`]);
      }
    }
    if (prop === 'box-shadow') {
      // Split layers on commas outside parentheses.
      let depth = 0;
      let cur = '';
      const layers = [];
      for (const ch of value) {
        if (ch === '(') depth++;
        if (ch === ')') depth--;
        if (ch === ',' && !depth) (layers.push(cur), (cur = ''));
        else cur += ch;
      }
      layers.push(cur);
      for (const l of layers.map((x) => x.trim())) {
        if (!l || l === 'none' || /^var\(--[a-z0-9-]+\)$/.test(l)) continue;
        const lens = l.replace(/\b(inset)\b/, '').replace(/(var|color-mix|rgb)\([^()]*(\([^()]*\)[^()]*)*\)/g, '').trim().split(/\s+/);
        const blur = lens[2] ? Number.parseFloat(lens[2]) : 0;
        if (blur > 2) out.push([at, `box-shadow "${l}" is an elevation: use an --e* token`]);
      }
    }
  });
  return out;
}

let errors = 0;
let reported = 0;
for (const [set, strict] of [
  [STRICT, true],
  [REPORT, false],
]) {
  for (const rel of set) {
    for (const f of files(rel)) {
      const found = lint(f);
      if (!found.length) continue;
      const name = path.relative(ROOT, f);
      if (strict) errors += found.length;
      else reported += found.length;
      if (strict || verbose) for (const [line, msg] of found) console.log(`${strict ? 'error' : 'note '} web/src/${name}:${line}: ${msg}`);
      else console.log(`note  web/src/${name}: ${found.length} (report only; --verbose lists them)`);
    }
  }
}
console.log(`lint-css: ${errors} error${errors === 1 ? '' : 's'} in the new design's styles; ${reported} in the previous design's (report only)`);
process.exit(errors ? 1 : 0);
