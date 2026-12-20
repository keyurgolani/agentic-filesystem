// A small JSON Schema (2020-12 subset) validator for the API's write bodies, with the contracts in
// schemas/*.json (the source of truth; the worker validates with the same files, the applier with its
// own stdlib checks). Supported: type, enum, const, properties, required, additionalProperties,
// items, minItems, maxItems, minLength, maxLength, pattern, minimum, maximum, minProperties, maxProperties, oneOf,
// anyOf, allOf, if/then/else, $ref (#/$defs/... and other-file.json#/...), discriminated unions via oneOf + const.
import fs from 'node:fs';
import path from 'node:path';

const DIRS = [process.env.AFS_SCHEMAS_DIR, new URL('../schemas', import.meta.url).pathname, new URL('../../schemas', import.meta.url).pathname].filter(Boolean);
export const SCHEMAS_DIR = DIRS.find((d) => fs.existsSync(path.join(d, 'config.v1.json'))) ?? DIRS[0];
const cache = new Map();

export function load(name) {
  if (!cache.has(name)) cache.set(name, JSON.parse(fs.readFileSync(path.join(SCHEMAS_DIR, name), 'utf8')));
  return cache.get(name);
}
export const names = () => fs.readdirSync(SCHEMAS_DIR).filter((f) => f.endsWith('.json')).sort();

function resolve(ref, file) {
  const [f, frag = ''] = ref.split('#');
  const doc = f ? load(f) : load(file);
  let node = doc;
  for (const part of frag.split('/').filter(Boolean)) node = node?.[decodeURIComponent(part.replace(/~1/g, '/').replace(/~0/g, '~'))];
  if (node === undefined) throw new Error(`schema ref not found: ${ref} in ${file}`);
  return { node, file: f || file };
}

const typeOf = (v) => (v === null ? 'null' : Array.isArray(v) ? 'array' : Number.isInteger(v) ? 'integer' : typeof v);
const typeOk = (v, t) => (Array.isArray(t) ? t.some((x) => typeOk(v, x)) : t === 'number' ? typeof v === 'number' && Number.isFinite(v) : t === typeOf(v) || (t === 'number' && typeOf(v) === 'integer'));

function check(s, v, at, file, errs) {
  if (errs.length > 20 || s === true || s == null) return;
  if (s === false) return void errs.push(`${at || '/'}: not allowed`);
  if (s.$ref) {
    const r = resolve(s.$ref, file);
    check(r.node, v, at, r.file, errs);
  }
  if (s.type && !typeOk(v, s.type)) return void errs.push(`${at || '/'}: must be ${[].concat(s.type).join(' or ')}`);
  if (s.const !== undefined && JSON.stringify(v) !== JSON.stringify(s.const)) errs.push(`${at || '/'}: must be ${JSON.stringify(s.const)}`);
  if (s.enum && !s.enum.some((e) => JSON.stringify(e) === JSON.stringify(v))) errs.push(`${at || '/'}: must be one of ${s.enum.map((e) => JSON.stringify(e)).join(', ')}`);
  if (typeof v === 'string') {
    if (s.minLength != null && [...v].length < s.minLength) errs.push(`${at || '/'}: too short`);
    if (s.maxLength != null && [...v].length > s.maxLength) errs.push(`${at || '/'}: too long (max ${s.maxLength})`);
    if (s.pattern && !new RegExp(s.pattern, 'u').test(v)) errs.push(`${at || '/'}: does not match ${s.pattern}`);
  }
  if (typeof v === 'number') {
    if (s.minimum != null && v < s.minimum) errs.push(`${at || '/'}: below ${s.minimum}`);
    if (s.maximum != null && v > s.maximum) errs.push(`${at || '/'}: above ${s.maximum}`);
  }
  if (Array.isArray(v)) {
    if (s.minItems != null && v.length < s.minItems) errs.push(`${at || '/'}: needs at least ${s.minItems} items`);
    if (s.maxItems != null && v.length > s.maxItems) errs.push(`${at || '/'}: at most ${s.maxItems} items`);
    if (s.items) for (let i = 0; i < v.length && errs.length < 20; i++) check(s.items, v[i], `${at}/${i}`, file, errs);
  }
  if (v && typeof v === 'object' && !Array.isArray(v)) {
    for (const k of s.required ?? []) if (!Object.hasOwn(v, k)) errs.push(`${at}/${k}: required`);
    const nk = Object.keys(v).length;
    if (s.minProperties != null && nk < s.minProperties) errs.push(`${at || '/'}: needs at least ${s.minProperties} entries`);
    if (s.maxProperties != null && nk > s.maxProperties) errs.push(`${at || '/'}: at most ${s.maxProperties} entries`);
    const props = s.properties ?? {};
    for (const [k, val] of Object.entries(v)) {
      if (props[k]) check(props[k], val, `${at}/${k}`, file, errs);
      else if (s.additionalProperties === false) errs.push(`${at}/${k}: unknown field`);
      else if (s.additionalProperties && typeof s.additionalProperties === 'object') check(s.additionalProperties, val, `${at}/${k}`, file, errs);
    }
  }
  if (s.allOf) for (const x of s.allOf) check(x, v, at, file, errs);
  if (s.if !== undefined) {
    const branch = validateNode(s.if, v, file).length === 0 ? s.then : s.else;
    if (branch !== undefined) check(branch, v, at, file, errs);
  }
  if (s.anyOf) {
    if (!s.anyOf.some((x) => validateNode(x, v, file).length === 0)) errs.push(`${at || '/'}: matches none of the allowed shapes`);
  }
  if (s.oneOf) {
    const ok = s.oneOf.map((x) => validateNode(x, v, file));
    const n = ok.filter((e) => e.length === 0).length;
    if (n !== 1) {
      // Report the branch whose discriminator matched, which is the useful message.
      const best = ok.filter((e) => e.length).sort((a, b) => a.length - b.length)[0];
      errs.push(...(n === 0 && best ? best.map((e) => (at && e.startsWith('/') ? at + e : e)) : [`${at || '/'}: matches ${n} of the allowed shapes`]));
    }
  }
}

function validateNode(s, v, file) {
  const errs = [];
  check(s, v, '', file, errs);
  return errs;
}

/** Validate a value against schemas/<name> (optionally a #/$defs/x fragment). Returns error strings. */
export function validate(name, v) {
  const [file, frag] = name.split('#');
  const s = frag ? resolve('#' + frag, file).node : load(file);
  return validateNode(s, v, file);
}
