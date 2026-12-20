// Volumes: which parts of the host the app shows. The host's / is mounted read-only at HOST_ROOT
// (/host); volumes are discovered from /proc/self/mountinfo. Two modes:
//   folders  only the listed folders (default: the NAS shares)
//   all      every real volume: Home (/home) for the root filesystem, plus each other disk and
//            network share, minus the always-excluded and system paths
// The mode lives in <data>/volumes.json (Settings -> Volumes, the UI layer of volumes.mode and
// volumes.selection) unless they are locked (AFS_LOCKED, or the deprecated AFS_VOLUMES_LOCK=1), when
// .env wins and the page is read-only. The worker reads the same file. Depends only on settings.js.
import fs from 'node:fs';
import path from 'node:path';
import { settings } from './settings.js';

const HOST_ROOT = (process.env.HOST_ROOT || '').replace(/\/+$/, '');
const DATA_DIR = process.env.DATA_DIR || '/data';
export const VOLUMES_FILE = path.join(DATA_DIR, 'volumes.json');
const plist = (v) => v.map((s) => String(s).trim().replace(/\/+$/, '')).filter(Boolean);
/** The configured volumes (AFS_VOLUMES, formerly NAS_ROOTS): always shown; dot-folders visible. */
export const NAS_ROOTS = plist(settings.get('volumes.folders'));
export const HOST_MOUNTED = !!HOST_ROOT;
export const LOCKED = settings.list().find((s) => s.key === 'volumes.mode').locked;

// Settings -> Volumes saves here: the UI layer of volumes.mode and volumes.selection.
settings.addUiLayer(() => {
  if (LOCKED) return {};
  try {
    const s = JSON.parse(fs.readFileSync(VOLUMES_FILE, 'utf8'));
    // Only what Settings -> Volumes saved (ui: true; phase 2 files have no flag and count as saved).
    if (s.ui === false || !s.mode) return {};
    return { 'volumes.mode': s.mode === 'all' || s.mode === 'host' ? 'host' : 'folders', ...(Array.isArray(s.folders) && s.folders.length ? { 'volumes.selection': s.folders.map(String) } : {}) };
  } catch {
    return {};
  }
});

/** Never listed, indexed, served or written, whatever the mode. */
export const ALWAYS_EXCLUDED = [
  '/proc', '/sys', '/dev', '/run', '/boot', '/snap', '/lost+found', '/swap.img', '/swapfile',
  '/var/lib/docker', '/var/lib/containerd', '/var/snap', '/var/lib/snapd',
  ...plist(settings.get('volumes.exclude')),
];
/** Top-level folders of the root filesystem that are system, not user data: not offered as places. */
export const SYSTEM_DIRS = new Set(
  'bin sbin lib lib32 lib64 libx32 usr etc var opt root boot snap proc sys dev run tmp lost+found cdrom'.split(' '),
);
// Docker Desktop shares (macOS and Windows file sharing) carry files too: their read-only flag is checked like a disk's.
const DISK_FS = new Set('ext2 ext3 ext4 xfs btrfs zfs f2fs vfat exfat ntfs ntfs3 fuseblk hfsplus apfs virtiofs fakeowner grpcfuse fuse.grpcfuse osxfs'.split(' '));
const NET_FS = new Set('cifs smb3 smbfs nfs nfs4 fuse.sshfs sshfs 9p fuse.rclone'.split(' '));

export const within = (p, r) => p === r || p.startsWith(r + '/');
export const isExcluded = (p) => ALWAYS_EXCLUDED.some((x) => within(p, x));

/** Real filesystems under the host mount (or at the configured folders when / is not mounted). */
export function discover(mountinfo = null) {
  let text = mountinfo;
  if (text == null) {
    try {
      text = fs.readFileSync('/proc/self/mountinfo', 'utf8');
    } catch {
      return [];
    }
  }
  const out = new Map();
  for (const line of text.split('\n')) {
    const f = line.split(' ');
    const dash = f.indexOf('-');
    if (f.length < 7 || dash < 0) continue;
    const mp = f[4].replace(/\\040/g, ' ');
    const fstype = f[dash + 1];
    const source = (f[dash + 2] || '').replace(/\\040/g, ' ');
    let host;
    if (HOST_ROOT) {
      if (mp !== HOST_ROOT && !mp.startsWith(HOST_ROOT + '/')) continue;
      host = mp.slice(HOST_ROOT.length) || '/';
    } else {
      if (!NAS_ROOTS.some((r) => within(mp, r) || within(r, mp))) continue;
      host = mp;
    }
    if (isExcluded(host) && host !== '/') continue;
    const top = host.split('/')[1] || '';
    if (host !== '/' && SYSTEM_DIRS.has(top)) continue;
    const auto = fstype === 'autofs';
    if (!auto && !DISK_FS.has(fstype) && !NET_FS.has(fstype)) continue;
    const prev = out.get(host);
    if (prev && !prev.auto && auto) continue; // the real mount beats its automount trigger
    out.set(host, {
      path: host,
      fstype: auto ? 'autofs' : fstype,
      source: auto ? '' : source,
      network: NET_FS.has(fstype) || (auto && NAS_ROOTS.some((r) => within(r, host) || within(host, r))),
      auto,
      readOnly: f[5].split(',').includes('ro'),
    });
  }
  return [...out.values()].sort((a, b) => a.path.localeCompare(b.path));
}

/** Every mount under the host mount must be read-only in this container (recursively). */
export function hostReadOnly(mountinfo = null) {
  let text = mountinfo;
  try {
    text ??= fs.readFileSync('/proc/self/mountinfo', 'utf8');
  } catch {
    return false;
  }
  // Data filesystems only: kernel and runtime mounts (nsfs, proc, tmpfs under /run, ...) carry no files.
  const under = (mp) => (HOST_ROOT ? within(mp, HOST_ROOT) : NAS_ROOTS.some((r) => within(mp, r)));
  const rows = text
    .split('\n')
    .map((l) => l.split(' '))
    .filter((f) => f.length > 5 && under(f[4].replace(/\\040/g, ' ')))
    .filter((f) => {
      const fstype = f[f.indexOf('-') + 1];
      const host = HOST_ROOT ? f[4].slice(HOST_ROOT.length) || '/' : f[4];
      return (DISK_FS.has(fstype) || NET_FS.has(fstype) || fstype === 'autofs') && (host === '/' || !isExcluded(host));
    });
  return rows.length > 0 && rows.every((f) => f[5].split(',').includes('ro'));
}

/**
 * {mode: all|folders, folders, locked, fallback}: volumes.mode (host = "all") and volumes.selection
 * (default: the configured volumes). Where the host's / can't be shown (not mounted at HOST_ROOT, or a
 * Docker Desktop file share), "all" falls back to the folders and `fallback` says why.
 */
export function readSettings() {
  settings.invalidate();
  const folders = plist(settings.get('volumes.selection'));
  let mode = settings.get('volumes.mode') === 'host' ? 'all' : 'folders';
  let fallback = '';
  if (mode === 'all' && HOST_ROOT) {
    const u = hostModeUsable();
    if (!u.ok) {
      mode = 'folders';
      fallback = u.reason;
    }
  }
  return { mode, folders: folders.length ? folders : [...NAS_ROOTS], locked: LOCKED, fallback };
}

/** The places (roots) for a mode: what the browser, the index and the organizers may read. */
export function rootsFor(settings, vols = discover()) {
  if (settings.mode !== 'all' || !HOST_MOUNTED) return [...new Set(settings.folders.map((f) => f.replace(/\/+$/, '')).filter((f) => f.startsWith('/') && f !== '/' && !isExcluded(f)))];
  const out = [];
  for (const v of vols) {
    if (v.path === '/') {
      if (exists('/home')) out.push('/home'); // the root filesystem opens at /home
    } else out.push(v.path);
  }
  for (const r of NAS_ROOTS) if (!out.some((x) => within(r, x))) out.push(r);
  // A volume inside another place (e.g. /home/me/mnt/x) stays its own place.
  return [...new Set(out)];
}

const exists = (p) => {
  try {
    return fs.statSync(HOST_ROOT + p).isDirectory();
  } catch {
    return false;
  }
};

export function effectiveRoots() {
  return rootsFor(readSettings());
}

/** Places where plans may change things: volumes.writable (AFS_WRITABLE_VOLUMES; formerly the shares plus AFS_WRITE_ROOTS). */
export function writeRoots() {
  return [...new Set(plist(settings.get('volumes.writable')))];
}
export const isWritable = (p) => writeRoots().some((r) => within(p, r));

const UID = Number(process.env.AFS_UID || 1000);
const HOME_ROOTS = plist(settings.get('volumes.home_prefixes'));
const STRATEGIES = new Set(['volume', 'synology', 'xdg']);
export const RECYCLE_PREFIX = 'agentic-filesystem';

/** 'volume,/srv/a=synology' -> {def: 'volume', per: [['/srv/a', 'synology']]} (longest path first). */
export function recycleRules(spec = settings.get('volumes.recycle')) {
  let def = 'volume';
  const per = [];
  for (const item of String(spec || '').split(',').map((x) => x.trim()).filter(Boolean)) {
    const i = item.lastIndexOf('=');
    if (i > 0) per.push([item.slice(0, i).trim().replace(/\/+$/, '') || '/', item.slice(i + 1).trim()]);
    else def = item;
  }
  for (const [, x] of [...per, [null, def]]) if (!STRATEGIES.has(x)) throw new Error(`unknown recycle strategy ${x} in AFS_RECYCLE`);
  per.sort((a, b) => b[0].length - a[0].length);
  return { def, per };
}
const writableRootOf = (p) => writeRoots().sort((a, b) => b.length - a.length).find((w) => within(p, w)) ?? null;
/** The volume a path belongs to for recycling: its writable volume, else its configured volume. */
const recycleRootOf = (p) => writableRootOf(p) ?? [...NAS_ROOTS].sort((a, b) => b.length - a.length).find((r) => within(p, r)) ?? null;
export function strategyFor(root, rules = recycleRules()) {
  if (root) for (const [path, s] of rules.per) if (within(root, path)) return s;
  return rules.def;
}

/**
 * Where "recycle" puts things for a path: {kind: recycle|volume|xdg, path (the bin), root (paths are
 * kept relative to it)}. synology = <volume>/#recycle; volume = <volume>/.afs-recycle; xdg = the
 * home's Trash or the filesystem's .Trash-<uid> (path without /files). Same rules as
 * applier/afs_apply/volumes.py.
 */
export function trashFor(p, vols = discover()) {
  const root = recycleRootOf(p);
  const s = strategyFor(root);
  if (root && s === 'synology') return { kind: 'recycle', path: root + '/#recycle', root, strategy: s };
  if (root && s === 'volume') return { kind: 'volume', path: root + '/.afs-recycle', root, strategy: s };
  for (const h of HOME_ROOTS) {
    const m = p.startsWith(h + '/') ? p.slice(h.length + 1).split('/')[0] : null;
    if (m) {
      // The home's own Trash, if the home is on the same volume.
      const home = `${h}/${m}`;
      const volHome = volumeOf(home, vols);
      if (volumeOf(p, vols)?.path === volHome?.path) return { kind: 'xdg', path: `${home}/.local/share/Trash`, root: home, strategy: 'xdg' };
    }
  }
  const v = volumeOf(p, vols);
  if (!v) return null;
  return { kind: 'xdg', path: (v.path === '/' ? '' : v.path) + `/.Trash-${UID}`, root: v.path, strategy: 'xdg' };
}

/** The folder a plan's recycled items go into, and the full target of one recycled path. */
export function recycleTarget(p, stamp, planId, vols = discover()) {
  const t = trashFor(p, vols);
  if (!t) return null;
  const bin = t.kind === 'xdg' ? t.path + '/files' : t.path;
  const dir = `${bin}/${t.kind === 'volume' ? `${stamp}-${planId}` : `${RECYCLE_PREFIX}-${stamp}-${planId}`}`;
  const rel = p === t.root ? '' : p.slice(t.root === '/' ? 1 : t.root.length + 1);
  return { dir, path: rel ? `${dir}/${rel}` : dir, strategy: t.strategy };
}

/** True for paths inside a recycle bin or Trash (only recycle ops may go there). */
export const inABin = (p) => {
  const segs = p.split('/');
  return segs.includes('#recycle') || segs.includes('.afs-recycle') || (p + '/').includes('/.local/share/Trash/') || segs.some((s) => s.startsWith('.Trash-'));
};

/** st_dev of a host path (or its nearest existing ancestor): moves stay inside one move domain. */
export function moveDomain(p) {
  let q = p;
  for (;;) {
    try {
      return fs.lstatSync(HOST_ROOT + q).dev;
    } catch {
      if (q === '/' || !q) return null;
      q = path.posix.dirname(q);
    }
  }
}

export function volumeOf(p, vols = discover()) {
  let best = null;
  for (const v of vols) if (within(p, v.path) || v.path === '/') if (!best || v.path.length > best.path.length) best = v;
  return best;
}

/** A stable id for a volume path: /srv/nas/media -> srv-nas-media, / -> root. */
export const volumeId = (p) => p.split('/').filter(Boolean).join('-').toLowerCase().replace(/[^a-z0-9_-]+/g, '_') || 'root';

/** Mounts under a volume's container path that are writable in this container (should be none). */
export function writableMounts(p, mountinfo = null) {
  let text = mountinfo;
  try {
    text ??= fs.readFileSync('/proc/self/mountinfo', 'utf8');
  } catch {
    return ['(no mountinfo)'];
  }
  const cp = HOST_ROOT + (p === '/' ? '' : p) || '/';
  const rows = text.split('\n').map((l) => l.split(' ')).filter((f) => f.length > 5);
  // The mount the volume sits on, plus every mount below it.
  let containing = null;
  for (const f of rows) {
    const mp = f[4].replace(/\\040/g, ' ');
    if (within(cp, mp) && (!containing || mp.length > containing[4].length)) containing = f;
  }
  const own = rows.filter((f) => within(f[4].replace(/\\040/g, ' '), cp));
  return [...new Set([...(containing ? [containing] : []), ...own])]
    .filter((f) => {
      const fstype = f[f.indexOf('-') + 1];
      return DISK_FS.has(fstype) || NET_FS.has(fstype) || fstype === 'autofs';
    })
    .filter((f) => !f[5].split(',').includes('ro'))
    .map((f) => f[4])
    .filter((mp, i, a) => a.indexOf(mp) === i);
}

/** Can the host's / be shown (host mode)? Not when /host is missing or a Docker Desktop file share. */
export function hostModeUsable(mountinfo = null) {
  if (!HOST_ROOT) return { ok: false, reason: 'HOST_ROOT is not set (the host’s / is not mounted)' };
  let text = mountinfo;
  try {
    text ??= fs.readFileSync('/proc/self/mountinfo', 'utf8');
  } catch {
    return { ok: false, reason: 'no /proc/self/mountinfo' };
  }
  const row = text.split('\n').map((l) => l.split(' ')).find((f) => f.length > 5 && f[4] === HOST_ROOT);
  if (!row) return { ok: false, reason: `the host’s / is not mounted at ${HOST_ROOT}` };
  const fstype = row[row.indexOf('-') + 1];
  if (/^(virtiofs|fakeowner|grpcfuse|osxfs|fuse\.grpcfuse)$/.test(fstype)) return { ok: false, reason: `${HOST_ROOT} is a Docker Desktop file share (${fstype}), not the host’s own disks` };
  return { ok: true, reason: '' };
}

/** Every place as a volume: id, label, host and container paths, writability, recycle bin, move domain. */
export function volumeTable(roots, vols = discover()) {
  return roots.map((r) => {
    const t = trashFor(r, vols);
    const v = volumeOf(r, vols);
    const dev = moveDomain(r);
    return {
      id: volumeId(r), label: r === '/home' ? 'Home' : path.posix.basename(r) || '/', host_path: r, container_path: HOST_ROOT + r,
      configured: NAS_ROOTS.some((x) => within(r, x)), writable: isWritable(r), mounted: exists(r),
      recycle: t ? { strategy: t.strategy, path: t.kind === 'xdg' ? t.path + '/files' : t.path } : null,
      move_domain: dev == null ? null : `st_dev:${dev}`, fstype: v?.fstype ?? null, network: !!v?.network,
      read_only: writableMounts(r).length === 0,
    };
  });
}

/** Trash places for the sidebar: one per writable place that has one. */
export function trashPlaces(roots, vols = discover()) {
  const out = [];
  for (const r of writeRoots()) {
    if (!roots.some((x) => within(r, x))) continue;
    const t = trashFor(r, vols);
    if (!t) continue;
    const browse = t.kind === 'xdg' ? t.path + '/files' : t.path;
    if (!roots.some((x) => within(browse, x))) continue;
    if (!out.some((o) => o.path === browse)) out.push({ path: browse, kind: t.kind === 'volume' ? 'recycle' : t.kind, strategy: t.strategy, for: r, exists: exists(browse) });
  }
  return out;
}

export function saveSettings(s) {
  if (LOCKED) throw Object.assign(new Error('Volumes are locked in .env (AFS_LOCKED or AFS_VOLUMES_LOCK)'), { status: 409 });
  const mode = s.mode === 'all' ? 'all' : 'folders';
  if (mode === 'all' && !HOST_MOUNTED) throw Object.assign(new Error('“All volumes” needs the host’s / mounted at /host (see docs/operations.md)'), { status: 400 });
  if (mode === 'all' && !hostModeUsable().ok) throw Object.assign(new Error(`“All volumes” is not possible here: ${hostModeUsable().reason}`), { status: 400 });
  const folders = (Array.isArray(s.folders) ? s.folders : []).map((f) => String(f).trim().replace(/\/+$/, '')).filter(Boolean);
  for (const f of folders) {
    if (!f.startsWith('/') || f.split('/').some((x) => x === '..' || x === '.')) throw Object.assign(new Error(`not an absolute path: ${f}`), { status: 400 });
    if (f === '/' || isExcluded(f) || SYSTEM_DIRS.has(f.split('/')[1])) throw Object.assign(new Error(`not allowed: ${f} (a system path)`), { status: 400 });
    if (HOST_MOUNTED && !exists(f)) throw Object.assign(new Error(`no such folder: ${f}`), { status: 400 });
  }
  if (mode === 'folders' && !folders.length) throw Object.assign(new Error('list at least one folder'), { status: 400 });
  const out = { ui: true, mode, folders: folders.length ? folders : NAS_ROOTS, updated_at: Date.now() };
  out.roots = rootsFor({ mode, folders: out.folders });
  out.writable = writeRoots();
  fs.writeFileSync(VOLUMES_FILE + '.tmp', JSON.stringify(out, null, 1));
  fs.renameSync(VOLUMES_FILE + '.tmp', VOLUMES_FILE);
  settings.invalidate();
  return out;
}

/** Publish the roots in use for the worker (it reads volumes.json). */
export function publishRoots(roots) {
  const writable = writeRoots();
  if (LOCKED) {
    try {
      fs.writeFileSync(VOLUMES_FILE, JSON.stringify({ ...readSettings(), roots, writable, locked: true, updated_at: Date.now() }, null, 1));
    } catch {
      /* read-only data dir in tests */
    }
    return;
  }
  try {
    const cur = JSON.parse(fs.readFileSync(VOLUMES_FILE, 'utf8'));
    if (JSON.stringify(cur.roots) === JSON.stringify(roots) && JSON.stringify(cur.writable) === JSON.stringify(writable)) return;
    fs.writeFileSync(VOLUMES_FILE, JSON.stringify({ ...cur, roots, writable }, null, 1));
  } catch {
    try {
      // Not a Settings save: no mode or folders, so .env keeps deciding them.
      fs.writeFileSync(VOLUMES_FILE, JSON.stringify({ ui: false, roots, writable, updated_at: Date.now() }, null, 1));
    } catch {
      /* no data dir yet */
    }
  }
}
