import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import { config, settings } from './config.js';
import { NAS_ROOTS, isExcluded, within } from './volumes.js';

export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export const ROOTS = config.roots;

// Host paths are what the API, the index, threads and the agent use. Inside the container they
// map to HOST_ROOT + path. With the host's / mounted at /host, HOST_ROOT=/host; when folders are
// mounted at their own paths, HOST_ROOT is empty. Stored paths never change.
export const HOST_ROOT = (process.env.HOST_ROOT || '').replace(/\/+$/, '');
export const toFs = (p) => HOST_ROOT + p;
export const fromFs = (p) => (HOST_ROOT && (p === HOST_ROOT || p.startsWith(HOST_ROOT + '/')) ? p.slice(HOST_ROOT.length) || '/' : p);

/** The place a path is in (the deepest one, when places nest). */
export function rootOf(p) {
  let best = null;
  for (const r of ROOTS) if ((p === r || p.startsWith(r + '/')) && (!best || r.length > best.length)) best = r;
  return best;
}
export const isNas = (p) => NAS_ROOTS.some((r) => within(p, r));

export function isRoot(p) {
  return ROOTS.includes(p);
}

/**
 * Syntactic check: an absolute path under one of the shares, with no `.`/`..`
 * segments. Returns the normalised path (no trailing slash). Throws HttpError.
 */
export function normalizeNasPath(p) {
  if (typeof p !== 'string' || p.length === 0) throw new HttpError(400, 'path is required');
  if (p.length > 4096) throw new HttpError(400, 'path too long');
  if (p.includes('\0')) throw new HttpError(400, 'invalid path');
  if (!p.startsWith('/')) throw new HttpError(400, 'path must be absolute');
  const segs = p.split('/');
  if (segs.some((s) => s === '..' || s === '.')) throw new HttpError(400, 'relative segments are not allowed');
  const norm = path.posix.normalize(p).replace(/\/+$/, '') || '/';
  if (!rootOf(norm) || isExcluded(norm)) throw new HttpError(403, 'path is outside the places this app shows');
  return norm;
}

/** Full check: syntactic, then the real path (symlinks resolved) must stay under the shares. */
export async function resolveNasPath(p) {
  const norm = normalizeNasPath(p);
  let real;
  try {
    real = await fs.realpath(toFs(norm));
  } catch (err) {
    if (err.code === 'ENOENT' || err.code === 'ENOTDIR') throw new HttpError(404, 'not found');
    throw new HttpError(502, `cannot read path (${err.code || 'error'})`);
  }
  // `real` is the container path; its host form must stay under the shares.
  if (!rootOf(fromFs(real))) throw new HttpError(403, 'symlink leads outside the volumes');
  return { path: norm, real, hostReal: fromFs(real) };
}

// ---------------------------------------------------------------- kinds

const KIND_EXT = {
  video: 'mkv mp4 m4v avi mov wmv flv webm mpg mpeg ts m2ts mts 3gp vob ogv divx rmvb asf',
  audio: 'mp3 flac aac m4a m4b ogg oga opus wav wma aiff aif alac ape mka dsf dff',
  image: 'jpg jpeg png gif webp avif heic heif bmp tif tiff svg raw cr2 cr3 nef arw dng orf rw2 raf psd ico jxl',
  subtitle: 'srt ass ssa sub idx vtt sup smi',
  doc: 'pdf doc docx odt rtf txt md markdown xls xlsx ods csv tsv ppt pptx odp epub mobi azw azw3 pages numbers key nfo log',
  archive: 'zip rar 7z tar gz tgz bz2 xz zst iso dmg img tbz2 lz lzma cab jar deb rpm apk',
  code:
    'js mjs cjs ts tsx jsx py rb go rs java kt c h cc cpp hpp cs php sh bash zsh fish ps1 json yaml yml toml ini cfg conf xml html htm css scss less sql lua pl swift dart vue svelte gradle ipynb',
};
const EXT_KIND = new Map();
for (const [kind, exts] of Object.entries(KIND_EXT)) for (const e of exts.split(' ')) EXT_KIND.set(e, kind);

export function extOf(name) {
  const i = name.lastIndexOf('.');
  return i > 0 ? name.slice(i + 1).toLowerCase() : '';
}

export function kindOf(name, isDir) {
  if (isDir) return 'folder';
  const lower = name.toLowerCase();
  if (lower === 'dockerfile' || lower === 'makefile') return 'code';
  return EXT_KIND.get(extOf(name)) ?? 'other';
}

// ---------------------------------------------------------------- content protection
// One rule set, manifests/protected-paths.json, shared with the worker (afs_worker/protect.py) and the
// agent guard hook. Names may be listed; content is never served, thumbnailed, summarized or sent to a
// model or an integration. Without the manifest the server refuses to start rather than run unprotected.

function loadProtectedManifest() {
  const here = path.dirname(new URL(import.meta.url).pathname);
  const cands = [process.env.AFS_MANIFESTS_DIR, path.join(here, '..', 'manifests'), path.join(here, '..', '..', 'manifests')].filter(Boolean);
  for (const d of cands) {
    const fp = path.join(d, 'protected-paths.json');
    if (fsSync.existsSync(fp)) return JSON.parse(fsSync.readFileSync(fp, 'utf8'));
  }
  throw new Error('manifests/protected-paths.json is missing: content protection cannot run');
}
/** fnmatch-style glob (* ? [..]) as an anchored, case-insensitive RegExp. */
export function globRe(g) {
  let out = '';
  for (let i = 0; i < g.length; i++) {
    const c = g[i];
    if (c === '*') out += '.*';
    else if (c === '?') out += '.';
    else if (c === '[') {
      const j = g.indexOf(']', i + 1);
      if (j < 0) out += '\\[';
      else {
        let cls = g.slice(i + 1, j).replace(/\\/g, '\\\\');
        if (cls.startsWith('!')) cls = '^' + cls.slice(1);
        out += `[${cls}]`;
        i = j;
      }
    } else out += c.replace(/[.+^${}()|\\/]/g, '\\$&');
  }
  return new RegExp(`^${out}$`, 'is');
}
const PM = loadProtectedManifest();
/** The manifest's sensitive tier (Claude-first wave 1): names that are filed locally but never shown to an agent below Deep. */
export const SENSITIVE_RULES = PM.sensitive ?? {};
export const PROTECT_RULES = {
  version: PM.version,
  prefixes: (PM.prefixes || []).map((s) => s.replace(/\/+$/, '')),
  homeDot: PM.home_dot_folders !== false,
  homeAllow: new RegExp(PM.home_dot_allow || '(?!x)x'),
  dirNames: new Set((PM.dir_names || []).map((s) => s.toLowerCase())),
  dirWords: PM.dir_words ? new RegExp(PM.dir_words, 'i') : null,
  nameGlobs: (PM.name_globs || []).map(globRe),
  nameRegex: (PM.name_regex || []).map((r) => new RegExp(r, 'i')),
  nameWords: PM.name_words ? new RegExp(PM.name_words, 'i') : null,
  exempt: new Set((PM.word_exempt_ext || []).map((s) => s.toLowerCase())),
  pathGlobs: (PM.path_globs || []).map(globRe),
};

const plist = (v) => (v || '').split(',').map((s) => s.trim().replace(/\/+$/, '')).filter(Boolean);
/** The host path of this app's own data folder: AFS_DATA_HOST, else the source of the /data bind mount. */
function dataHostPath() {
  if (process.env.AFS_DATA_HOST) return plist(process.env.AFS_DATA_HOST);
  try {
    const want = process.env.DATA_DIR || '/data';
    const row = fsSync.readFileSync('/proc/self/mountinfo', 'utf8').split('\n').map((l) => l.split(' ')).find((f) => f[4] === want);
    if (!row || !row[3] || row[3] === '/') return [];
    const src = row[3].replace(/\\040/g, ' ');
    // data/server or data/worker: protect the whole data folder (both halves).
    return [/\/(server|worker)$/.test(want) && /\/(server|worker)$/.test(src) ? path.posix.dirname(src) : src];
  } catch {
    return [];
  }
}
// Whole trees whose content is never read: the manifest's prefixes (/root, /etc), the app's own data
// folder, AFS_PROTECTED.
export const PROTECTED_PREFIXES = [...PROTECT_RULES.prefixes, ...settings.get('volumes.protected').map((s) => s.replace(/\/+$/, '')), ...dataHostPath()];
// Inside a home folder, every dot-folder (.ssh, .config, .mozilla, ...) is private; the Trash is not.
const HOME_ROOTS = settings.get('volumes.home_prefixes').map((s) => s.replace(/\/+$/, '')).filter(Boolean);

function inHomeDotFolder(p) {
  if (!PROTECT_RULES.homeDot) return false;
  for (const h of [...HOME_ROOTS, '/root']) {
    if (!p.startsWith(h + '/')) continue;
    const rest = p.slice(h.length + 1).split('/').slice(1); // after the user's folder
    if (rest.some((s) => s.startsWith('.')) && !PROTECT_RULES.homeAllow.test(p)) return true;
  }
  return false;
}

/** True when a path's content must never be served, thumbnailed, summarized or sent to a model. */
export function isSensitivePath(p) {
  const R = PROTECT_RULES;
  if (PROTECTED_PREFIXES.some((x) => p === x || p.startsWith(x + '/'))) return true;
  if (inHomeDotFolder(p)) return true;
  const segs = p.split('/').filter(Boolean);
  const base = segs[segs.length - 1] ?? '';
  if (segs.slice(0, -1).some((s) => R.dirNames.has(s.toLowerCase()) || (R.dirWords && R.dirWords.test(s)))) return true;
  if (R.dirNames.has(base.toLowerCase())) return true;
  if (R.nameGlobs.some((re) => re.test(base))) return true;
  if (R.nameRegex.some((re) => re.test(base))) return true;
  if (R.pathGlobs.some((re) => re.test(p))) return true;
  if (R.exempt.has(extOf(base))) return false;
  return !!(R.nameWords && R.nameWords.test(base));
}

// ---------------------------------------------------------------- preview types

const MIME = {
  mp4: 'video/mp4', m4v: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime', mkv: 'video/x-matroska', ogv: 'video/ogg',
  mp3: 'audio/mpeg', m4a: 'audio/mp4', m4b: 'audio/mp4', aac: 'audio/aac', ogg: 'audio/ogg', oga: 'audio/ogg',
  opus: 'audio/ogg', wav: 'audio/wav', flac: 'audio/flac',
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp', avif: 'image/avif',
  bmp: 'image/bmp', svg: 'image/svg+xml', ico: 'image/x-icon',
  pdf: 'application/pdf',
};
const TEXT_EXT = new Set(
  ('txt md markdown log nfo srt vtt ass ssa csv tsv json yaml yml toml ini cfg conf xml sh bash zsh py js mjs ts tsx jsx ' +
    'css scss html htm sql go rs java kt c h cpp hpp rb php lua pl swift dart vue svelte gradle').split(' '),
);

/** { mime, category } for a previewable file, or null. */
export function previewInfo(name) {
  const ext = extOf(name);
  if (MIME[ext]) {
    const mime = MIME[ext];
    const category = mime === 'application/pdf' ? 'pdf' : mime.split('/')[0];
    return { mime, category };
  }
  if (TEXT_EXT.has(ext)) return { mime: 'text/plain; charset=utf-8', category: 'text' };
  return null;
}

const THUMB_EXT = new Set('jpg jpeg png gif webp avif tif tiff svg heic heif jxl'.split(' '));
export function canThumb(name) {
  return THUMB_EXT.has(extOf(name));
}
