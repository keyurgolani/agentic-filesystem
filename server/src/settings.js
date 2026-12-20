// Settings from schemas/config.v1.json. Precedence: the key's default < the environment (its
// x-env name, then the deprecated x-aliases) < UI values (app.db). Keys matching AFS_LOCKED
// (comma-separated globs) ignore UI values, and so do keys with x-ui-editable false (env only).
// applier/afs_apply/settings.py implements the same rules; test/settings.test.mjs compares them.
import fs from 'node:fs';
import { isMainThread } from 'node:worker_threads';

function schemaFile() {
  if (process.env.AFS_SCHEMAS_DIR) return `${process.env.AFS_SCHEMAS_DIR}/config.v1.json`;
  for (const rel of ['../schemas/config.v1.json', '../../schemas/config.v1.json']) {
    const p = new URL(rel, import.meta.url).pathname;
    if (fs.existsSync(p)) return p;
  }
  throw new Error('schemas/config.v1.json not found (set AFS_SCHEMAS_DIR)');
}

export const SCHEMA = JSON.parse(fs.readFileSync(schemaFile(), 'utf8'));
export const KEYS = SCHEMA.properties;
const MODE_WORDS = { all: 'host', host: 'host', folders: 'folders' };

export class SettingError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

/** A typed value from an environment string or a JSON value (UI). */
export function parse(defn, raw) {
  // A nullable key (type [x, "null"], e.g. an optional money limit): null, '' or none/null/off is null (no value).
  if (Array.isArray(defn.type)) {
    if (raw === null || (typeof raw === 'string' && /^(|null|none|off)$/i.test(raw.trim()))) return null;
    return parse({ ...defn, type: defn.type.find((x) => x !== 'null') }, raw);
  }
  const t = defn.type;
  if (t === 'array') {
    let vals;
    if (Array.isArray(raw)) vals = raw.map((x) => String(x).trim());
    else {
      const s = String(raw).trim();
      if (s.startsWith('[')) {
        try {
          vals = JSON.parse(s).map((x) => String(x).trim());
        } catch {
          throw new SettingError('not a JSON list');
        }
      } else vals = s.split(',').map((x) => x.trim());
    }
    return vals.filter(Boolean);
  }
  let v;
  if (t === 'integer') {
    if (typeof raw === 'boolean') throw new SettingError('not an integer');
    if (typeof raw === 'number') {
      if (!Number.isInteger(raw)) throw new SettingError('not an integer');
      v = raw;
    } else {
      const s = String(raw).trim();
      if (!/^-?\d+$/.test(s)) throw new SettingError(`not an integer: ${JSON.stringify(s)}`);
      v = Number.parseInt(s, 10);
    }
  } else if (t === 'number') {
    if (typeof raw === 'boolean' || raw === '' || raw == null) throw new SettingError('not a number');
    v = Number(raw);
    if (!Number.isFinite(v)) throw new SettingError(`not a finite number: ${JSON.stringify(raw)}`);
  } else if (t === 'boolean') {
    if (typeof raw === 'boolean') return raw;
    const s = String(raw).trim().toLowerCase();
    if (['1', 'true', 'yes', 'on'].includes(s)) return true;
    if (['0', 'false', 'no', 'off'].includes(s)) return false;
    throw new SettingError(`not a boolean: ${JSON.stringify(raw)}`);
  } else {
    v = String(raw).trim();
    if (defn.enum && !defn.enum.includes(v)) throw new SettingError(`must be one of ${defn.enum.join(', ')}`);
    return v;
  }
  if (defn.minimum != null && v < defn.minimum) throw new SettingError(`must be at least ${defn.minimum}`);
  if (defn.maximum != null && v > defn.maximum) throw new SettingError(`must be at most ${defn.maximum}`);
  return v;
}

const isSet = (env, name) => env[name] != null && String(env[name]).trim() !== '';
const globRe = (g) => new RegExp('^' + g.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.') + '$');

export function lockedGlobs(env) {
  const globs = String(env.AFS_LOCKED || '').split(',').map((g) => g.trim()).filter(Boolean);
  if (/^(1|true|yes)$/i.test(String(env.AFS_VOLUMES_LOCK || '').trim())) globs.push('volumes.*');
  return globs;
}
export const isLocked = (key, env) => lockedGlobs(env).some((g) => globRe(g).test(key));

/** [value, env name] from the environment, or null. Empty values count as unset. */
export function fromEnv(key, defn, env, warn) {
  if (key === 'volumes.mode') {
    if (isSet(env, 'AFS_VOLUME_MODE')) return [parse(defn, env.AFS_VOLUME_MODE), 'AFS_VOLUME_MODE'];
    const legacy = String(env.AFS_VOLUMES || '').trim().toLowerCase();
    if (MODE_WORDS[legacy]) {
      warn?.('AFS_VOLUMES=' + legacy, 'AFS_VOLUME_MODE');
      return [MODE_WORDS[legacy], 'AFS_VOLUMES'];
    }
    return null;
  }
  if (key === 'volumes.folders') {
    if (isSet(env, 'AFS_VOLUMES') && !MODE_WORDS[String(env.AFS_VOLUMES).trim().toLowerCase()]) return [parse(defn, env.AFS_VOLUMES), 'AFS_VOLUMES'];
    if (isSet(env, 'NAS_ROOTS')) {
      warn?.('NAS_ROOTS', 'AFS_VOLUMES');
      return [parse(defn, env.NAS_ROOTS), 'NAS_ROOTS'];
    }
    return null;
  }
  if (key === 'volumes.writable') {
    if (isSet(env, 'AFS_WRITABLE_VOLUMES')) return [parse(defn, env.AFS_WRITABLE_VOLUMES), 'AFS_WRITABLE_VOLUMES'];
    const legacy = [...(isSet(env, 'NAS_ROOTS') ? parse(defn, env.NAS_ROOTS) : []), ...(isSet(env, 'AFS_WRITE_ROOTS') ? parse(defn, env.AFS_WRITE_ROOTS) : [])];
    if (legacy.length) {
      warn?.('NAS_ROOTS/AFS_WRITE_ROOTS as writable places', 'AFS_WRITABLE_VOLUMES');
      return [[...new Set(legacy)], 'NAS_ROOTS+AFS_WRITE_ROOTS'];
    }
    return null;
  }
  if (key === 'volumes.recycle') {
    if (isSet(env, 'AFS_RECYCLE')) return [parse(defn, env.AFS_RECYCLE), 'AFS_RECYCLE'];
    if (isSet(env, 'NAS_ROOTS') && !isSet(env, 'AFS_WRITABLE_VOLUMES')) {
      const shares = parse({ type: 'array' }, env.NAS_ROOTS);
      return [['xdg', ...shares.map((s) => s.replace(/\/+$/, '') + '=synology')].join(','), 'NAS_ROOTS'];
    }
    return null;
  }
  const names = [defn['x-env'], ...(defn['x-aliases'] || [])];
  for (const [i, name] of names.entries()) {
    if (isSet(env, name)) {
      if (i) warn?.(name, defn['x-env']);
      return [parse(defn, env[name]), name];
    }
  }
  return null;
}

/** {key: {value, source: default|env|ui, env, locked}} for every key. */
export function resolve(env = process.env, ui = {}, warn) {
  const out = {};
  for (const [key, defn] of Object.entries(KEYS)) {
    let value = defn.default;
    let source = 'default';
    let name = null;
    let hit = null;
    try {
      hit = fromEnv(key, defn, env, warn);
    } catch (e) {
      console.error(`config: ${key}: ignoring the environment value (${e.message})`);
    }
    if (hit) {
      [value, name] = hit;
      source = 'env';
    }
    const locked = isLocked(key, env);
    if (Object.hasOwn(ui, key) && defn['x-ui-editable'] && !locked) {
      try {
        value = parse(defn, ui[key]);
        source = 'ui';
      } catch {
        /* a stored value that no longer parses is ignored */
      }
    }
    out[key] = { value, source, env: name, locked };
  }
  return out;
}

/**
 * The process's settings. `store` (attached once app.db is open) holds UI values:
 * { all() -> {key: value}, set(key, value), del(key) }. Extra UI layers (volumes.json for the
 * Volumes page) can be added with addUiLayer(fn -> {key: value}).
 */
export function createSettings(env = process.env, log = console) {
  let store = null;
  const layers = [];
  const warned = new Set();
  let cache = null;
  let cachedFor = '';
  // Every environment name a key can come from: a change (tests set process.env) re-resolves.
  const names = [...new Set(Object.values(KEYS).flatMap((d) => [d['x-env'], ...(d['x-aliases'] || [])]).concat(['AFS_VOLUME_MODE', 'AFS_VOLUMES', 'NAS_ROOTS', 'AFS_WRITE_ROOTS', 'AFS_WRITABLE_VOLUMES', 'AFS_RECYCLE', 'AFS_LOCKED', 'AFS_VOLUMES_LOCK']))];
  const fingerprint = () => names.map((n) => env[n] ?? '\u0000').join('\u0001');
  const ui = () => Object.assign({}, ...layers.map((f) => f() || {}), store ? store.all() : {});
  const current = () => {
    const fp = fingerprint();
    if (cache && fp === cachedFor) return cache;
    cachedFor = fp;
    const seen = [];
    cache = resolve(env, ui(), (o, n) => seen.push(`${o} -> ${n}`));
    const fresh = [...new Set(seen)].filter((x) => !warned.has(x));
    if (fresh.length) {
      fresh.forEach((x) => warned.add(x));
      log.warn(`config: deprecated names in use (still read): ${fresh.join(', ')}`);
    }
    return cache;
  };
  const api = {
    attachStore(s) {
      store = s;
      cache = null;
    },
    addUiLayer(fn) {
      layers.push(fn);
      cache = null;
    },
    invalidate() {
      cache = null;
    },
    get(key) {
      if (!KEYS[key]) throw new Error(`unknown setting ${key}`);
      return current()[key].value;
    },
    /** Every key for the API; secrets are reported as set or not, never their value. */
    list() {
      const cur = current();
      return Object.entries(KEYS).map(([key, d]) => {
        const c = cur[key];
        const secret = !!d['x-secret'];
        return {
          key, value: secret ? null : c.value, ...(secret ? { set: c.value !== '' && c.value != null } : {}), source: c.source, env: d['x-env'],
          from_env: c.env, locked: c.locked, ui_editable: !!d['x-ui-editable'], secret, default: secret ? null : d.default, type: d.type,
          ...(d.enum ? { enum: d.enum } : {}), scope: d['x-scope'], description: d.description,
        };
      });
    },
    /** Effective values of the keys a component reads (no secrets). */
    valuesFor(scope) {
      const cur = current();
      const out = {};
      for (const [key, d] of Object.entries(KEYS)) if (!d['x-secret'] && (d['x-scope'] || []).includes(scope)) out[key] = cur[key].value;
      return out;
    },
    setUi(key, value) {
      const d = KEYS[key];
      if (!d) throw new SettingError(`unknown setting ${key}`, 404);
      if (!d['x-ui-editable']) throw new SettingError(`${key} is set in .env only (${d['x-env']})`, 403);
      if (isLocked(key, env)) throw new SettingError(`${key} is locked by AFS_LOCKED in .env`, 403);
      if (!store) throw new SettingError('settings are not ready', 503);
      if (value === null) store.del(key);
      else store.set(key, parse(d, value));
      cache = null;
      return current()[key];
    },
  };
  return api;
}

// Index crawler threads load this module too: only the main thread reports deprecated names.
const quietInThreads = isMainThread ? console : { ...console, warn() {} };
export const settings = createSettings(process.env, quietInThreads);
