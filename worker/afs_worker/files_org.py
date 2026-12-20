"""Organize files here: read-only analysis of one folder into suggestion cards (mini-plans).

Order of work (see the files-organizer research, section B):
1. Units first. git repos, projects (nearest strong marker), macOS packages, Lightroom catalogs,
   Calibre libraries, music albums, `Season NN` folders and app-owned roots are bundles: plan ops
   may move a unit whole, but nothing inside one is ever a duplicate, junk or version suggestion.
2. Cards:
   duplicates  exact duplicate files: size groups, then a 4 KiB head hash, the tail, and a full
               SHA-1 (cached on path + size + mtime). Never acts on a partial hash. Keeper order:
               reference folders, location score (temp, download and trash paths lose), a clean
               name, the oldest mtime. Space returns only when #recycle is emptied.
   dupfolders  duplicate folders (content-only Merkle hash, highest ancestor only)
   contained   `X (n)` that is mostly inside its sibling `X`: extras move in, the rest goes to #recycle
   archive     an archive and its extracted folder, compared by the zip's central directory
               (name, size, CRC-32) without extracting
   wrappers    folders that only wrap others (Drive downloads, `Archive2`, X/X chains, __MACOSX)
   junk        .DS_Store, ._*, Thumbs.db, desktop.ini, ~$*, .crdownload/.part (keep-list: .stfolder,
               .gitkeep, .nomedia, __init__.py)
   empty       folders with no files left once junk is gone
   devjunk     rebuildable developer artefacts (only with a lockfile; off unless asked for)
   versions    `x (1)` / `x copy` / `x v2` / sync conflicts next to their base: keep everything,
               older versions move to `_versions/`; identical ones go to the duplicates card
   loose       loose top-level files go to existing folders first, else by type (or by year when
               the dates are trustworthy)
3. Combining accepted cards keeps one member of every duplicate group outside #recycle (the
   keeper invariant, also enforced by bin/apply-plan), drops ops that overlap earlier ones, and
   never moves anything into a folder being recycled.
Dismissals stick: a new card overlapping a dismissed one by Jaccard >= 0.8 starts dismissed.
Nothing here writes to the NAS.
"""
import collections
import datetime as dt
import fnmatch
import hashlib
import json
import os
import re
import sqlite3
import stat as _stat
import sys
import threading
import time
import traceback
import unicodedata
import zipfile
import zlib

from . import config, db, paths, plan, questions, units

SCHEMA = """
CREATE TABLE IF NOT EXISTS org_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  folder TEXT NOT NULL,
  status TEXT NOT NULL,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
  progress TEXT, result TEXT, error TEXT, sweep INTEGER NOT NULL DEFAULT 0,
  options TEXT
);
CREATE TABLE IF NOT EXISTS org_cards (
  run_id INTEGER NOT NULL, card TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'open',
  choice TEXT,
  PRIMARY KEY (run_id, card)
);
CREATE TABLE IF NOT EXISTS org_dismissals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  folder TEXT NOT NULL, type TEXT NOT NULL, members TEXT NOT NULL, created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS hash_cache (
  path TEXT PRIMARY KEY, size INTEGER NOT NULL, mtime INTEGER NOT NULL, sha1 TEXT NOT NULL
);
-- The head and tail blocks of same-size files (path + size + mtime): a re-run reads nothing it read before.
-- What a run saw (folders, files with size and mtime, units), compressed: the proposal's Before and After trees are
-- built from it without reading the folder again.
CREATE TABLE IF NOT EXISTS org_tree_snap (run_id INTEGER PRIMARY KEY, data BLOB NOT NULL);
-- The owner's (and Claude's) decisions on a folder's proposal, kept across runs: Look again never wipes them.
CREATE TABLE IF NOT EXISTS files_decisions (
  folder TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, by TEXT NOT NULL DEFAULT 'you', at INTEGER NOT NULL,
  PRIMARY KEY (folder, key)
);
CREATE TABLE IF NOT EXISTS block_cache (
  path TEXT PRIMARY KEY, size INTEGER NOT NULL, mtime INTEGER NOT NULL, head TEXT NOT NULL, tail TEXT NOT NULL
);
"""

def hash_budget():
    """Bytes one analysis may hash (files.organize_hash_gb)."""
    return int(float(config.ORGANIZE_HASH_GB) * 1e9)
MIN_DUP_SIZE = 4096
BLOCK = 4096
JUNK_NAMES = {'.ds_store', 'thumbs.db', 'desktop.ini', 'ehthumbs.db', '.localized', 'icon\r'}
JUNK_PATTERNS = ['._*', '~$*', '*.crdownload', '*.part', '*.partial']
KEEP_NAMES = {'.stfolder', '.stignore', '.gitkeep', '.keep', '.nomedia', '__init__.py', '.gitignore'}
UNIT_SUFFIXES = ('.app', '.framework', '.photoslibrary', '.photolibrary', '.fcpbundle', '.logicx', '.rtfd', '.xcodeproj',
                 '.xcworkspace', '.sparsebundle', '.bundle', '.plugin', '.lrdata', '.lrlibrary', '.aplibrary', '.imovielibrary',
                 '.band', '.musiclibrary', '.tvlibrary', '.pages', '.numbers', '.key', '.scriv')
PROJECT_MARKERS = {'package.json', 'pyproject.toml', 'setup.py', 'cargo.toml', 'go.mod', 'pom.xml', 'build.gradle',
                   'build.gradle.kts', 'gemfile', 'composer.json', 'pubspec.yaml', 'mix.exs', 'deno.json', 'cmakelists.txt'}
LOCKFILES = {'package-lock.json', 'yarn.lock', 'pnpm-lock.yaml', 'bun.lockb', 'poetry.lock', 'pipfile.lock', 'uv.lock',
             'cargo.lock', 'gemfile.lock', 'composer.lock', 'go.sum', 'requirements.txt'}
DEV_ALWAYS = {'__pycache__', '.mypy_cache', '.pytest_cache', '.tox', '.gradle', 'deriveddata', '.parcel-cache', '.turbo',
              '.next', '.nuxt', '.svelte-kit', '.angular'}
DEV_WITH_LOCK = {'node_modules', '.venv', 'venv', 'bower_components', '.pnpm-store'}
DEV_WITH_MARKER = {'build', 'dist', 'target'}
AUDIO = set('mp3 flac aac m4a wav ogg opus wma aiff alac ape'.split())
WRAPPER_RE = [
    (re.compile(r'^(archive)\d+$', re.I), 'an archive wrapper'),
    (re.compile(r'^drive[ -]download\b.*', re.I), 'a Google Drive download'),
    (re.compile(r'^shared file\b.*', re.I), 'a Drive shared-file download'),
    (re.compile(r'^new folder( \(\d+\))?$', re.I), 'an unnamed folder'),
]
NUMBERED = re.compile(r'^(.+?) \((\d+)\)$')
BAD_LOCATION = re.compile(r'(^|/)(tmp|temp|downloads?|drive[ -]download[^/]*|trash|\.trash[^/]*|#recycle|cache|caches|'
                          r'old|copy|[^/]* \(\d+\)|__macosx)(?=/|$)', re.I)
COPY_NAME = re.compile(r'( \(\d+\)| - copy| copy( \d+)?|^copy of |_v\d+$|-\d+$)', re.I)
TYPE_GROUPS = {
    'Documents': set('pdf doc docx odt rtf txt md pages xls xlsx ods csv ppt pptx odp key numbers epub'.split()),
    'Images': set('jpg jpeg png gif webp heic heif bmp tif tiff svg psd raw cr2 nef arw dng'.split()),
    'Audio': set('mp3 flac aac m4a wav ogg opus wma aiff'.split()),
    'Video': set('mp4 mkv mov avi wmv m4v webm mts 3gp'.split()),
    'Archives': set('zip rar 7z tar gz tgz bz2 xz'.split()),
    'Installers': set('dmg pkg exe msi apk deb rpm appimage iso'.split()),
    'Code': set('py js ts tsx jsx java go rs c cpp h cs rb php sh html css json yaml yml toml sql ipynb'.split()),
}
GROUP_ALIASES = {
    'Documents': ['documents', 'docs', 'pdfs', 'papers'], 'Images': ['images', 'pictures', 'photos', 'pics'],
    'Audio': ['audio', 'music', 'sounds'], 'Video': ['video', 'videos', 'movies', 'clips'], 'Archives': ['archives', 'zips'],
    'Installers': ['installers', 'apps', 'software'], 'Code': ['code', 'scripts', 'src'],
}
APP_OWNED = [p for p in os.environ.get('APP_OWNED_ROOTS', '').split(',') if p]


def _protections():
    """The integrations' owned and in-use roots (cached; empty when the server can't be asked)."""
    try:
        from . import integrations
        return integrations.protections()
    except Exception:
        return {}
REFERENCE = [p for p in os.environ.get('REFERENCE_FOLDERS', '').split(',') if p]


def init():
    db.conn().executescript(SCHEMA)
    questions.init()
    from . import understand
    understand.init()
    try:
        db.conn().execute('ALTER TABLE org_runs ADD COLUMN options TEXT')
    except sqlite3.OperationalError:
        pass


def fmt_bytes(n):
    n = float(n or 0)
    for u in ('B', 'KB', 'MB', 'GB', 'TB'):
        if n < 1024 or u == 'TB':
            return f'{n:.0f} {u}' if u == 'B' or n >= 10 else f'{n:.1f} {u}'
        n /= 1024


def plural(n, w, ws=None):
    return f'{n:,} {w if n == 1 else (ws or w + "s")}'


def signature(kind, members):
    """A stable id from a card's members, so the same suggestion keeps its id between runs."""
    h = hashlib.sha1('\n'.join([kind, *sorted(members)]).encode()).hexdigest()[:10]
    return f'{kind}-{h}'


def is_junk_name(name):
    low = name.lower()
    if low in KEEP_NAMES:
        return False
    return low in JUNK_NAMES or any(fnmatch.fnmatch(name, p) for p in JUNK_PATTERNS)


# ------------------------------------------------------------------ the index

_index = threading.local()


def _idx():
    c = getattr(_index, 'c', None)
    if c is None:
        fp = os.path.join(config.DATA_DIR, 'index.db')
        if not os.path.exists(fp):
            return None
        try:
            c = sqlite3.connect(f'file:{fp}?mode=ro', uri=True, timeout=5)
        except sqlite3.Error:
            return None
        _index.c = c
    return c


def index_totals(p):
    c = _idx()
    if not c:
        return None
    try:
        r = c.execute('SELECT total_size, file_count FROM entries WHERE path = ?', (p,)).fetchone()
    except sqlite3.Error:
        return None
    return (r[0], r[1]) if r and r[0] is not None else None


def measure(tree, paths_, budget_s=25.0, cap=5_000, progress=None):
    """Sizes of folders the scan does not enter (units, rebuildable caches): the index's totals, else a walk capped at
    `cap` entries per folder and `budget_s` in all (a network share answers every stat over the wire). Fills
    tree.sizes[p] = (bytes, files, exact); a folder past the budget stays unmeasured."""
    t0 = time.monotonic()
    done = 0
    for p in paths_:
        if p in tree.sizes:
            continue
        t = index_totals(p)
        if t:
            tree.sizes[p] = (t[0] or 0, t[1] or 0, True)
            continue
        if time.monotonic() - t0 > budget_s:
            break
        size = n = 0
        exact = True
        for d, _, fn in os.walk(paths.to_fs(p)):
            for f in fn:
                try:
                    size += os.lstat(os.path.join(d, f)).st_size
                except OSError:
                    pass
                n += 1
            if n > cap or time.monotonic() - t0 > budget_s:
                exact = False
                break
        tree.sizes[p] = (size, n, exact)
        done += 1
        if progress:
            progress(done)


def tree_size(p, cap=200_000):
    t = index_totals(p)
    if t:
        return t
    size = n = 0
    for d, dn, fn in os.walk(paths.to_fs(p)):
        for f in fn:
            try:
                size += os.lstat(os.path.join(d, f)).st_size
            except OSError:
                pass
            n += 1
        if n > cap:
            break
    return size, n


# ------------------------------------------------------------------ units

def unit_kind(d, names, dirs):
    """Why folder `d` (with these child names, of which `dirs` are folders) is a unit, or None (units/)."""
    u = units.detect_dir(d, names, dirs)
    return u.type if u else None


class Tree:
    """Files and folders under one folder. Units are recorded but not entered."""

    def __init__(self, root, dev=False, owned=None):
        self.root = root
        self.dev_wanted = dev
        self.files = []
        self.dirs = {}           # path -> {'names': [...], 'files': n}
        self.units = {}          # path -> kind
        self.unit_info = {}      # path -> units.Unit (policy, label, source)
        self.dev = []            # (path, size, count, why)
        self.sizes = {}          # path -> (bytes, files, exact) of folders the scan does not enter (measure())
        self.skipped = []
        self.synced = []         # folders holding a .stfolder (Syncthing)
        self.sync_clients = {}   # folder -> the client that syncs it (Syncthing, Resilio, Dropbox, ...)
        # Roots that integrations own (Docker mounts, *arr root folders, torrent downloads): app-owned units.
        self.owned = owned if owned is not None else units.IntegrationUnitSource(_protections())
        self.root_owner = self.owned.covering(root)

    def scan(self, progress=None):
        """Walk the folder once with scandir (types from the directory entries, one lstat per file): a NAS
        share answers every stat over the network, so this matters. Units are detected from the child
        listing, which is kept and reused when the walk enters that folder."""
        if self.root_owner:
            return True   # the whole folder belongs to another app: nothing to suggest here
        listings = {}
        last = [0.0]

        def tick(force=False):
            if progress and (force or time.monotonic() - last[0] > 0.5):
                last[0] = time.monotonic()
                progress(files=len(self.files), dirs=len(self.dirs), units=len(self.units))

        stack = [paths.to_fs(self.root)]
        while stack:
            fd = stack.pop()
            ents = listings.pop(fd, None)
            if ents is None:
                try:
                    ents = _listing(fd)
                except OSError:
                    continue
            d = paths.from_fs(fd)
            dirnames = [n for n, isdir, link, _ in ents if isdir and not link]
            # A link is never entered or moved; one to a file is still a name in its folder (as before).
            filenames = [n for n, isdir, link, e in ents if not isdir and not (link and _is_dir(e))]
            if '.stfolder' in dirnames or '.stfolder' in filenames:
                self.synced.append(d)
            who = units.builtin.sync_marker({n.lower() for n in filenames + dirnames}, {n.lower() for n in dirnames})
            if who:
                self.sync_clients[d] = who
            keep, unit_names = [], []
            for dn in dirnames:
                p = os.path.join(d, dn)
                low = dn.lower()
                if low in ('#recycle', '#snapshot', '@eadir', '.stfolder', '.git', '.zfs', '.snapshots') or any(paths.is_within(p, a) for a in APP_OWNED):
                    if low != '.git':
                        self.skipped.append(p)
                    continue
                owner = self.owned.covering(p)
                if owner:
                    self.units[p] = owner.type
                    self.unit_info[p] = owner
                    unit_names.append(dn)
                    continue
                cfd = os.path.join(fd, dn)
                try:
                    cents = _listing(cfd)
                except OSError:
                    continue
                child = [n for n, _, _, _ in cents]
                cdirs = [n for n, isdir, link, e in cents if isdir or (link and _is_dir(e))]
                u = units.detect_dir(p, child, cdirs)
                if u:
                    self.units[p] = u.type
                    self.unit_info[p] = u
                    unit_names.append(dn)
                    self._dev_in_unit(p, child, cdirs, u.type)
                    continue
                if low in DEV_ALWAYS:
                    self._dev(p, f'{dn} (a cache, always rebuildable)')
                    continue
                if low in ('node_modules', '.venv', 'venv'):
                    self.skipped.append(p)   # outside a project: leave it alone
                    continue
                keep.append(dn)
                listings[cfd] = cents
            keep.sort()
            self.dirs[d] = {'names': sorted(keep + unit_names + filenames), 'files': len(filenames)}
            for n, isdir, link, e in ents:
                if isdir or link:
                    continue
                try:
                    st = e.stat(follow_symlinks=False)
                except OSError:
                    continue
                if not _stat.S_ISREG(st.st_mode):
                    continue
                self.files.append({'path': os.path.join(d, n), 'dir': d, 'name': n, 'size': st.st_size, 'mtime': st.st_mtime})
            # Depth first in name order, like os.walk with sorted folders.
            stack.extend(os.path.join(fd, dn) for dn in reversed(keep))
            tick()
        tick(force=True)
        return True

    def _dev(self, p, why):
        if self.dev_wanted:
            self.dev.append((p, 0, 0, why))   # measured after the scan, within a time budget (measure_dev)

    def measure_dev(self, budget_s=20.0, progress=None):
        """Sizes for the rebuildable caches and the units at the top (bounded; see measure())."""
        top = [u for u in self.units if os.path.dirname(u) == self.root and (self.unit_info.get(u) or {}).get('policy', 'atomic') == 'atomic']
        measure(self, [p for p, *_ in self.dev] + top, budget_s=budget_s, progress=progress)
        self.dev = [(p, self.sizes.get(p, (0, 0, False))[0], self.sizes.get(p, (0, 0, False))[1], w) for p, _, _, w in self.dev]

    def _dev_in_unit(self, p, child, cdirs, kind):
        if not self.dev_wanted or kind not in ('project', 'git repo'):
            return
        lower = {c.lower() for c in child}
        for c in cdirs:
            low = c.lower()
            cp = os.path.join(p, c)
            if low in DEV_ALWAYS:
                self._dev(cp, f'{c} (a cache)')
            elif low in DEV_WITH_LOCK and lower & LOCKFILES:
                if low in ('.venv', 'venv') and not os.path.exists(os.path.join(paths.to_fs(cp), 'pyvenv.cfg')):
                    continue
                self._dev(cp, f'{c} (rebuildable from {sorted(lower & LOCKFILES)[0]})')
            elif low in DEV_WITH_MARKER and lower & PROJECT_MARKERS:
                self._dev(cp, f'{c} (build output next to {sorted(lower & PROJECT_MARKERS)[0]})')

    def in_unit(self, p):
        return any(paths.is_within(p, u) for u in self.units)

    def holds_fixed(self, p):
        """True when folder p is, or holds, a unit that must never move (protected or app-owned)."""
        return any(paths.is_within(u, p) for u, info in self.unit_info.items() if info.policy != 'atomic')


def _listing(fd):
    """[(name, is_dir, is_link, entry)] of one folder: one scandir, the types from the directory entries."""
    out = []
    with os.scandir(fd) as it:
        for e in it:
            try:
                isdir = e.is_dir(follow_symlinks=False)
                link = e.is_symlink()
            except OSError:
                continue
            out.append((e.name, isdir, link, e))
    return out


def _is_dir(e):
    try:
        return e.is_dir()
    except OSError:
        return False


def save_tree(rid, tree):
    """Keep what a run saw: {rel dir: [[name, 'f', size, mtime] | [name, 'd'] | [name, 'u', size, files, type]]}."""
    root = tree.root
    by_dir = collections.defaultdict(dict)
    for f in tree.files:
        by_dir[f['dir']][f['name']] = f
    out = {}
    for d, info in tree.dirs.items():
        rel = '' if d == root else d[len(root) + 1:]
        ents = []
        fs = by_dir.get(d, {})
        for n in info['names']:
            p = os.path.join(d, n)
            if n in fs:
                ents.append([n, 'f', fs[n]['size'], int(fs[n]['mtime'])])
            elif p in tree.units:
                # A unit is not entered by the scan: its size from the index, else a capped walk (protected and
                # app-owned ones are never walked: their size stays unknown).
                t = tree.sizes.get(p) or index_totals(p) or (0, 0)
                ents.append([n, 'u', t[0] or 0, t[1] or 0, tree.units[p]])
            elif p in tree.dirs:
                ents.append([n, 'd'])
        out[rel] = ents
    data = zlib.compress(json.dumps({'root': root, 'dirs': out}, separators=(',', ':')).encode(), 6)
    db.conn().execute('INSERT OR REPLACE INTO org_tree_snap (run_id, data) VALUES (?, ?)', (rid, data))


def load_tree(rid):
    r = db.conn().execute('SELECT data FROM org_tree_snap WHERE run_id = ?', (rid,)).fetchone()
    return json.loads(zlib.decompress(r[0])) if r else None


# ------------------------------------------------------------------ hashing

def _block(f, where):
    with open(paths.to_fs(f['path']), 'rb') as fh:
        if where == 'tail' and f['size'] > BLOCK:
            fh.seek(-BLOCK, os.SEEK_END)
        return hashlib.sha1(fh.read(BLOCK)).hexdigest()


def _blocks(f, cache, new):
    """(head, tail) block hashes: from the block cache when the file is unchanged, else one open for both."""
    key = (f['path'], f['size'], int(f['mtime']))
    hit = cache.get(f['path'])
    if hit and hit[0] == key[1] and hit[1] == key[2]:
        return hit[2], hit[3]
    with open(paths.to_fs(f['path']), 'rb') as fh:
        head = hashlib.sha1(fh.read(BLOCK)).hexdigest()
        if f['size'] > BLOCK:
            fh.seek(-BLOCK, os.SEEK_END)
            tail = hashlib.sha1(fh.read(BLOCK)).hexdigest()
        else:
            tail = head
    new.append((f['path'], key[1], key[2], head, tail))
    return head, tail


def _block_cache(paths_):
    """{path: (size, mtime, head, tail)} for these paths (one query per 500)."""
    out = {}
    c = db.conn()
    ps = list(paths_)
    for i in range(0, len(ps), 500):
        chunk = ps[i:i + 500]
        for r in c.execute(f'SELECT path, size, mtime, head, tail FROM block_cache WHERE path IN ({",".join("?" * len(chunk))})', chunk):
            out[r[0]] = (r[1], r[2], r[3], r[4])
    return out


def _save_blocks(rows):
    if not rows:
        return
    c = db.conn()
    c.execute('BEGIN')
    try:
        c.executemany('INSERT OR REPLACE INTO block_cache (path, size, mtime, head, tail) VALUES (?, ?, ?, ?, ?)', rows)
        c.execute('COMMIT')
    except Exception:
        c.execute('ROLLBACK')
        raise


def sha1_of(f, budget):
    """Full SHA-1 (cached on path + size + mtime), or None when the budget is spent or it fails."""
    c = db.conn()
    r = c.execute('SELECT sha1 FROM hash_cache WHERE path = ? AND size = ? AND mtime = ?',
                  (f['path'], f['size'], int(f['mtime']))).fetchone()
    if r:
        return r[0]
    if budget['left'] < f['size']:
        return None
    h = hashlib.sha1()
    try:
        with open(paths.to_fs(f['path']), 'rb') as fh:
            for chunk in iter(lambda: fh.read(1 << 20), b''):
                h.update(chunk)
    except OSError:
        return None
    budget['left'] -= f['size']
    budget['used'] += f['size']
    s = h.hexdigest()
    c.execute('INSERT OR REPLACE INTO hash_cache (path, size, mtime, sha1) VALUES (?, ?, ?, ?)', (f['path'], f['size'], int(f['mtime']), s))
    return s


def exact_groups(files, budget, progress=None):
    """[[file, ...]] of byte-identical files: size, head block, tail block, then full SHA-1. Block hashes and full
    hashes are cached on path + size + mtime, so a re-run (after an answer, a dismissal) reads only new files.
    progress(done, total, bytes): the files with a same-size partner, as they are compared."""
    by_size = collections.defaultdict(list)
    for f in files:
        if f['size'] >= MIN_DUP_SIZE:
            by_size[f['size']].append(f)
    groups = [(size, g) for size, g in sorted(by_size.items(), key=lambda kv: -kv[0] * (len(kv[1]) - 1)) if len(g) >= 2]
    total = sum(len(g) for _, g in groups)
    cache = _block_cache(f['path'] for _, g in groups for f in g) if total else {}
    new, done, last = [], 0, 0.0
    out, unhashed = [], 0
    try:
        for size, g in groups:
            stage = collections.defaultdict(list)
            for f in g:
                try:
                    stage[_blocks(f, cache, new)].append(f)
                except OSError:
                    pass
                done += 1
                if progress and time.monotonic() - last > 0.5:
                    last = time.monotonic()
                    progress(done, total, budget['used'])
            for cand in stage.values():
                if len(cand) < 2:
                    continue
                full = collections.defaultdict(list)
                for f in cand:
                    s = sha1_of(f, budget)
                    if s is None:
                        unhashed += 1   # never act on a partial hash
                    else:
                        f['sha1'] = s
                        full[s].append(f)
                out += [x for x in full.values() if len(x) > 1]
    finally:
        _save_blocks(new)
    if progress and total:
        progress(total, total, budget['used'])
    return out, unhashed


def keeper_rank(f, prefer=()):
    """Lower keeps: reference folders, then the owner's preferred folders, a good location, a clean name, the oldest."""
    ref = 0 if any(paths.is_within(f['path'], r) for r in REFERENCE) else 1
    pref = sum(-1 if paths.is_within(f['path'], k) else 1 if paths.is_within(f['path'], o) else 0 for k, o in prefer)
    loc = len(BAD_LOCATION.findall(f['dir']))
    name = 1 if COPY_NAME.search(os.path.splitext(f['name'])[0]) else 0
    return (ref, pref, loc, name, f['mtime'], len(f['path']), f['path'])


def _ties(pairs):
    """[(keep path, other path)] whose keeper was decided only by age: aggregate by folder pair."""
    agg = collections.Counter((os.path.dirname(k), os.path.dirname(o)) for k, o in pairs if os.path.dirname(k) != os.path.dirname(o))
    return [{'keep': k, 'other': o, 'files': n} for (k, o), n in agg.most_common(10)]


# ------------------------------------------------------------------ cards

def recycle_target(p, stamp, tag):
    """The volume's recycle bin (or Trash), keeping the path below the volume."""
    return paths.recycle_path(p, plan.RECYCLE_PREFIX, stamp, tag)


def card(kind, members, **kw):
    c = {'id': signature(kind, members), 'type': kind, 'members': sorted(members), 'preaccept': False, 'bytes': 0}
    c.update(kw)
    return c


def duplicates_card(groups, stamp, tag, prefer=()):
    if not groups:
        return None
    ops, items, keep_groups, total, members, ties = [], [], [], 0, [], []
    for g in groups:
        g.sort(key=lambda f: keeper_rank(f, prefer))
        keep, extras = g[0], g[1:]
        if keeper_rank(keep, prefer)[:4] == keeper_rank(extras[0], prefer)[:4]:
            ties.append((keep['path'], extras[0]['path']))
        gid = keep['sha1'][:12]
        for x in extras:
            ops.append({'op': 'recycle', 'src': x['path'], 'dst': recycle_target(x['path'], stamp, tag), 'size': x['size'], 'group': gid})
            total += x['size']
        keep_groups.append({'group': gid, 'keep': keep['path'], 'members': [m['path'] for m in g], 'size': keep['size']})
        items.append({'keep': keep['path'], 'extras': [x['path'] for x in extras], 'size': keep['size']})
        members += [m['path'] for m in g]
    n = len(ops)
    return card('duplicates', members, icon='copy', title=f'{plural(n, "duplicate file")} in {plural(len(groups), "group")}',
                effect=f'free {fmt_bytes(total)}', bytes=total, count=n, keep_groups=keep_groups, keeper_ties=_ties(ties),
                why='Byte-for-byte the same (size, then head, tail and a full SHA-1). The copy in the best place stays: reference '
                    'folders first, then not in a temp, download or copy folder, then a clean name, then the oldest. The space '
                    'comes back once the Recycle Bin is emptied.',
                items=items[:200], ops=ops)


def folder_cards(tree, groups, budget, stamp, tag, choice, prefer=()):
    """Duplicate folders (Merkle, highest only) and contained numbered copies."""
    sha_by_path = {f['path']: f['sha1'] for g in groups for f in g}
    files_by_dir = collections.defaultdict(list)
    for f in tree.files:
        files_by_dir[f['dir']].append(f)
    sig, count = {}, {}
    for d in sorted(tree.dirs, key=lambda x: -x.count('/')):
        parts, n, ok = [], 0, True
        for f in files_by_dir[d]:
            if is_junk_name(f['name']):
                continue
            s = sha_by_path.get(f['path'])
            if not s:
                ok = False   # a unique file: this folder cannot repeat
                break
            parts.append(s)
            n += 1
        if ok:
            for c in tree.dirs[d]['names']:
                cp = os.path.join(d, c)
                if cp in tree.units:
                    ok = False
                    break
                if cp in tree.dirs:
                    if sig.get(cp) is None:
                        ok = False
                        break
                    parts.append('d' + sig[cp])
                    n += count[cp]
        sig[d] = hashlib.sha1('\n'.join(sorted(parts)).encode()).hexdigest() if ok and n >= 2 else None
        count[d] = n
    by_sig = collections.defaultdict(list)
    for d, s in sig.items():
        if s and d != tree.root:
            by_sig[s].append(d)
    dup_sets = sorted((ds for ds in by_sig.values() if len(ds) > 1), key=lambda ds: min(x.count('/') for x in ds))
    reported = set()
    cards = []
    ops, items, members, total, ties = [], [], [], 0, []
    as_file = lambda x: {'path': x, 'dir': os.path.dirname(x), 'name': os.path.basename(x), 'mtime': 0}
    for ds in dup_sets:
        if any(any(paths.is_within(x, r) for r in reported) for x in ds):
            continue  # an ancestor set is already reported
        ds.sort(key=lambda x: keeper_rank(as_file(x), prefer))
        keep, extras = ds[0], ds[1:]
        if keeper_rank(as_file(keep), prefer)[:4] == keeper_rank(as_file(extras[0]), prefer)[:4]:
            ties.append((os.path.join(keep, 'x'), os.path.join(extras[0], 'x')))
        size, _ = tree_size(keep)
        g = 'd' + sig[keep][:11]
        for x in extras:
            ops.append({'op': 'recycle', 'src': x, 'dst': recycle_target(x, stamp, tag), 'dir': True, 'size': size, 'group': g})
            total += size
        reported.update(ds)
        items.append({'keep': keep, 'extras': extras, 'files': count[keep], 'size': size, 'group': g})
        members += ds
    if ops:
        cards.append(card('dupfolders', members, icon='folders', title=plural(len(items), 'duplicate folder set'),
                          effect=f'free {fmt_bytes(total)}', bytes=total, count=len(ops), items=items, ops=ops,
                          keep_groups=[{'group': i['group'], 'keep': i['keep'], 'members': [i['keep'], *i['extras']]} for i in items],
                          keeper_ties=[dict(t, files=count.get(t['keep'], t['files'])) for t in _ties(ties)],
                          why='Folders whose files are byte-for-byte the same (compared by content). Only the highest matching folder '
                              'is shown. The space comes back once the Recycle Bin is emptied.'))
    ops, items, members, total_c = [], [], [], 0
    for d in sorted(tree.dirs):
        m = NUMBERED.match(os.path.basename(d))
        if not m or d in reported or any(paths.is_within(d, r) for r in reported) or tree.holds_fixed(d):
            continue
        parent = os.path.dirname(d)
        sib = next((os.path.join(parent, n) for n in tree.dirs.get(parent, {'names': []})['names']
                    if paths.fold(n) == paths.fold(m.group(1)) and os.path.join(parent, n) in tree.dirs), None)
        if not sib:
            continue
        a_files = [f for f in tree.files if paths.is_within(f['dir'], d) and not is_junk_name(f['name'])]
        b_files = [f for f in tree.files if paths.is_within(f['dir'], sib)]
        if not a_files:
            continue
        b_by_size = collections.defaultdict(list)
        for f in b_files:
            b_by_size[f['size']].append(f)
        inside, extra = [], []
        for f in a_files:
            hit = None
            cands = b_by_size.get(f['size'], [])
            if cands:
                s = sha1_of(f, budget)
                if s:
                    hit = next((c for c in cands if sha1_of(c, budget) == s), None)
            (inside if hit else extra).append((f, hit))
        frac = len(inside) / len(a_files)
        if frac < 0.5:
            continue
        card_ops = []
        taken = {paths.fold(f['path']) for f in b_files} | {paths.fold(x) for x in tree.dirs if paths.is_within(x, sib)}
        for f, _ in extra:
            dst = os.path.join(sib, os.path.relpath(f['path'], d))
            if paths.fold(dst) in taken:
                if choice == 'skip':
                    continue
                k = 2
                while paths.fold(os.path.join(os.path.dirname(dst), plan.suffixed(os.path.basename(dst), k))) in taken:
                    k += 1
                dst = os.path.join(os.path.dirname(dst), plan.suffixed(os.path.basename(dst), k))
            taken.add(paths.fold(dst))
            card_ops.append({'op': 'move', 'src': f['path'], 'dst': dst, 'size': f['size']})
        moved = {o['src'] for o in card_ops}
        freed = sum(f['size'] for f in tree.files if paths.is_within(f['dir'], d) and f['path'] not in moved)
        g = 'c' + hashlib.sha1(d.encode()).hexdigest()[:11]
        card_ops.append({'op': 'recycle', 'src': d, 'dst': recycle_target(d, stamp, tag), 'dir': True, 'size': freed, 'group': g})
        ops += card_ops
        total_c += freed
        items.append({'folder': d, 'inside': sib, 'pct': round(frac * 100, 1), 'extra': len(extra), 'files': len(a_files), 'freed': freed,
                      'extras': [os.path.relpath(f['path'], d) for f, _ in extra[:8]], 'group': g})
        members.append(d)
    if items:
        n = len(items)
        cards.append(card('contained', members, icon='layers',
                          title=f'{plural(n, "numbered copy", "numbered copies")} mostly inside {"its" if n == 1 else "their"} original',
                          effect=f'merge {n} folder{"s" if n != 1 else ""}' + (f' · free {fmt_bytes(total_c)}' if total_c else ''),
                          bytes=total_c, count=n, items=items, ops=ops,
                          keep_groups=[{'group': i['group'], 'keep': i['inside'], 'members': [i['inside'], i['folder']]} for i in items],
                          why='`X (n)` next to `X`: files already in `X` (same SHA-1) go to the Recycle Bin with the copy; the extra files move into `X`.',
                          choices={'key': 'clash', 'value': choice, 'options': [['rename', 'Keep both when names clash: “ (2)”'], ['skip', 'Leave clashing extras behind']]}))
    return cards, reported


def archive_cards(tree, stamp, tag, choice):
    ops, items, members = [], [], []
    for f in tree.files:
        if paths.ext_of(f['name']) != 'zip' or tree.in_unit(f['path']):
            continue
        stem = f['name'][:-4]
        if stem.lower().endswith('.trimmed'):
            continue  # an earlier process's output: unique, ask about it instead
        folder = next((os.path.join(f['dir'], n) for n in tree.dirs.get(f['dir'], {'names': []})['names']
                       if paths.fold(n) == paths.fold(stem) and os.path.join(f['dir'], n) in tree.dirs), None)
        if not folder or tree.holds_fixed(folder):
            continue
        try:
            with zipfile.ZipFile(paths.to_fs(f['path'])) as z:
                entries = [i for i in z.infolist() if not i.is_dir() and not i.filename.startswith('__MACOSX/')]
        except (zipfile.BadZipFile, OSError):
            continue
        if not entries:
            continue
        first = {e.filename.split('/')[0] for e in entries}
        strip = (next(iter(first)) + '/') if len(first) == 1 and all('/' in e.filename for e in entries) and \
            paths.fold(next(iter(first))) == paths.fold(stem) else ''
        matched = 0
        for e in entries:
            fp = os.path.join(paths.to_fs(folder), e.filename[len(strip):])
            try:
                if os.path.getsize(fp) != e.file_size:
                    continue
                crc = 0
                with open(fp, 'rb') as fh:
                    for chunk in iter(lambda: fh.read(1 << 20), b''):
                        crc = zlib.crc32(chunk, crc)
                matched += (crc & 0xFFFFFFFF) == e.CRC
            except OSError:
                continue
        if matched != len(entries):
            continue
        size, _ = tree_size(folder)
        g = 'a' + hashlib.sha1(f['path'].encode()).hexdigest()[:11]
        if choice != 'both':
            target = f['path'] if choice != 'zip' else folder
            ops.append({'op': 'recycle', 'src': target, 'dst': recycle_target(target, stamp, tag), 'dir': target == folder,
                        'size': f['size'] if target == f['path'] else size, 'group': g})
        items.append({'zip': f['path'], 'folder': folder, 'files': len(entries), 'zip_size': f['size'], 'folder_size': size, 'group': g})
        members += [f['path'], folder]
    if not items:
        return []
    total = 0 if choice == 'both' else sum(i['zip_size'] if choice != 'zip' else i['folder_size'] for i in items)
    return [card('archive', members, icon='archive', title=f'{plural(len(items), "archive")} already extracted alongside',
                 effect=f'free {fmt_bytes(total)}' if total else 'keep both', bytes=total, count=len(items), items=items, ops=ops,
                 keep_groups=[{'group': i['group'], 'keep': i['folder'] if choice != 'zip' else i['zip'], 'members': [i['zip'], i['folder']]} for i in items],
                 why='Every file in the zip (name, size and CRC-32 from its central directory) is in the folder with the same name. Nothing was extracted to check.',
                 choices={'key': 'keep', 'value': choice, 'options': [['folder', 'Keep the folder; the zip goes to the Recycle Bin'],
                                                                     ['zip', 'Keep the zip; the folder goes'], ['both', 'Keep both']]})]


def _wrapper_reason(d, info, tree):
    name = os.path.basename(d)
    if name.lower() == '__macosx':
        return 'macOS zip metadata'
    if not info['names']:
        return None  # an empty folder wraps nothing: the empty-folders card handles it
    for rx, why in WRAPPER_RE:
        if rx.match(name):
            return why
    dirs = [n for n in info['names'] if os.path.join(d, n) in tree.dirs]
    if info['files'] == 0 and len(info['names']) == 1 and dirs and paths.fold(dirs[0]) == paths.fold(name):
        return f'a folder that only holds another “{dirs[0]}”'
    return None


def wrappers_card(tree, choice, stamp, tag, budget, skip):
    chosen = []
    for d in sorted(tree.dirs, key=lambda x: x.count('/')):
        if d == tree.root or d in tree.units or tree.holds_fixed(d) or any(paths.is_within(d, s) for s in skip) or any(paths.is_within(d, c) for c, _ in chosen):
            continue
        why = _wrapper_reason(d, tree.dirs[d], tree)
        if why:
            chosen.append((d, why))
    if not chosen:
        return None
    sizes = {f['path']: f for f in tree.files}
    ops, details, clashes = [], [], []

    def listing(p):
        return tree.dirs[p]['names'] if p in tree.dirs else []

    def merge(src_dir, dst_dir, out, taken):
        dst_names = {paths.fold(n): n for n in listing(dst_dir)}
        dst_names.update(taken.get(dst_dir, {}))
        for n in listing(src_dir):
            s, existing = os.path.join(src_dir, n), dst_names.get(paths.fold(n))
            s_dir = s in tree.dirs or s in tree.units
            if existing is None:
                out.append({'op': 'move', 'src': s, 'dst': os.path.join(dst_dir, n), 'dir': s_dir, 'size': sizes.get(s, {}).get('size', 0)})
                taken.setdefault(dst_dir, {})[paths.fold(n)] = n
                continue
            t = os.path.join(dst_dir, existing)
            if s in tree.dirs and t in tree.dirs:
                merge(s, t, out, taken)
                out.append({'op': 'recycle', 'src': s, 'dst': recycle_target(s, stamp, tag), 'dir': True, 'emptied': True})
            elif s in sizes and t in sizes and sizes[s]['size'] == sizes[t]['size'] and sha1_of(sizes[s], budget) and \
                    sha1_of(sizes[s], budget) == sha1_of(sizes[t], budget):
                g = 'w' + hashlib.sha1(t.encode()).hexdigest()[:11]
                out.append({'op': 'recycle', 'src': s, 'dst': recycle_target(s, stamp, tag), 'size': sizes[s]['size'], 'group': g, 'keeper': t})
            else:
                clashes.append({'src': s, 'dst': t})
                if choice == 'skip':
                    continue
                k = 2
                while paths.fold(plan.suffixed(n, k)) in dst_names or paths.fold(plan.suffixed(n, k)) in taken.get(dst_dir, {}):
                    k += 1
                cand = plan.suffixed(n, k)
                out.append({'op': 'move', 'src': s, 'dst': os.path.join(dst_dir, cand), 'dir': s_dir, 'clash': t, 'size': sizes.get(s, {}).get('size', 0)})
                taken.setdefault(dst_dir, {})[paths.fold(cand)] = cand

    taken = {}
    for d, why in chosen:
        size, count = tree_size(d)
        out = []
        if os.path.basename(d).lower() == '__macosx':
            out.append({'op': 'recycle', 'src': d, 'dst': recycle_target(d, stamp, tag), 'dir': True, 'size': size})
            into = None
        else:
            only = tree.dirs[d]['names'][0] if len(tree.dirs[d]['names']) == 1 else None
            if only and paths.fold(only) == paths.fold(os.path.basename(d)) and os.path.join(d, only) in tree.dirs:
                inner = os.path.join(d, only)
                merge(inner, d, out, taken)
                out.append({'op': 'recycle', 'src': inner, 'dst': recycle_target(inner, stamp, tag), 'dir': True, 'emptied': True})
                into = d
            else:
                into = os.path.dirname(d)
                merge(d, into, out, taken)
                out.append({'op': 'recycle', 'src': d, 'dst': recycle_target(d, stamp, tag), 'dir': True, 'emptied': True})
        ops += out
        details.append({'folder': d, 'why': why, 'into': into, 'items': count, 'bytes': size, 'moves': sum(1 for o in out if o['op'] == 'move')})
    n = len(chosen)
    kg = [{'group': o['group'], 'keep': o['keeper'], 'members': [o['keeper'], o['src']]} for o in ops if o.get('keeper')]
    freed = sum(o.get('size') or 0 for o in ops if o['op'] == 'recycle')
    return card('wrappers', [d for d, _ in chosen], icon='folders', title=f'Flatten {plural(n, "wrapper folder")}', bytes=freed,
                effect=f'flatten {n} folder{"s" if n != 1 else ""}', count=n, keep_groups=kg,
                why='Folders that only wrap other folders (Drive downloads, numbered archives, X/X chains, __MACOSX). Their contents '
                    'move up and merge folder by folder; identical files go to the Recycle Bin; real name clashes are your choice. '
                    'Split Drive downloads (1)…(5) merge rather than dedupe. Units (projects, repos, albums) are never flattened.',
                items=details[:100], clashes=clashes[:200], clash_count=len(clashes), ops=ops,
                choices={'key': 'clash', 'value': choice, 'options': [['rename', 'Keep both: rename the incoming item “ (2)”'], ['skip', 'Leave clashing items where they are']]})


def junk_cards(tree, stamp, tag, filled=()):
    cards = []
    junk = [f for f in tree.files if is_junk_name(f['name']) and '/__macosx/' not in (f['path'] + '/').lower()]
    if junk:
        total = sum(f['size'] for f in junk)
        cards.append(card('junk', [f['path'] for f in junk], icon='broom', title=plural(len(junk), 'system junk file'),
                          effect=f'free {fmt_bytes(total)}', bytes=total, count=len(junk),
                          why='.DS_Store, ._ AppleDouble files, Thumbs.db, desktop.ini, Office ~$ lock files and unfinished '
                              'downloads. Kept: .stfolder, .gitkeep, .nomedia, __init__.py, and anything inside units.',
                          items=[f['path'] for f in junk[:200]],
                          ops=[{'op': 'recycle', 'src': f['path'], 'dst': recycle_target(f['path'], stamp, tag), 'size': f['size']} for f in junk]))
    real = collections.Counter()
    for f in tree.files:
        if is_junk_name(f['name']):
            continue
        p = f['dir']
        while paths.is_within(p, tree.root):
            real[p] += 1
            if p == tree.root:
                break
            p = os.path.dirname(p)
    keep_dirs = {f['dir'] for f in tree.files if f['name'].lower() in KEEP_NAMES} | set(tree.synced)
    blockers = set(tree.units) | {p for p, *_ in tree.dev} | set(tree.skipped) | keep_dirs
    empties = [d for d in tree.dirs if d != tree.root and not real[d] and '__macosx' not in d.lower()
               and not any(paths.is_within(x, d) for x in blockers) and not any(paths.is_within(x, d) for x in filled)]
    empties = [d for d in empties if not any(d != e and paths.is_within(d, e) for e in empties)]
    if empties:
        cards.append(card('empty', empties, icon='folderPlus', title=plural(len(empties), 'empty folder'), effect=f'remove {len(empties):,}',
                          count=len(empties), why='No files anywhere inside once system junk is gone.', items=empties[:200],
                          ops=[{'op': 'recycle', 'src': d, 'dst': recycle_target(d, stamp, tag), 'dir': True} for d in empties]))
    if tree.dev:
        total = sum(s for _, s, _, _ in tree.dev)
        cards.append(card('devjunk', [p for p, *_ in tree.dev], icon='code', title=plural(len(tree.dev), 'rebuildable developer folder'),
                          effect=f'free {fmt_bytes(total)}', bytes=total, count=len(tree.dev),
                          why='Caches and dependencies inside projects that a lockfile (or the build) recreates.',
                          items=[{'path': p, 'bytes': s, 'files': n, 'why': w} for p, s, n, w in sorted(tree.dev, key=lambda x: -x[1])[:200]],
                          ops=[{'op': 'recycle', 'src': p, 'dst': recycle_target(p, stamp, tag), 'dir': True, 'size': s} for p, s, _, _ in tree.dev]))
    return cards


_FAMILY_STRIP = [
    re.compile(r'\.sync-conflict-\d{8}-\d{6}-[a-z0-9]+$'), re.compile(r" \(.*conflicted copy.*\)$"),
    re.compile(r' \(\d+\)$'), re.compile(r' - copy( \(\d+\))?$'), re.compile(r' copy( \d+)?$'), re.compile(r'^copy of '),
    re.compile(r'[ _-]v\d+$'), re.compile(r'[ _-](final|old|new|latest|edited|backup|bak)$'),
    re.compile(r'[ _-](19|20)\d{2}[-_]?\d{2}[-_]?\d{2}$'), re.compile(r' \d$'), re.compile(r'-\d$'),
]


def family_key(stem):
    """NFC, casefold, then strip copy, version, date and sync-conflict suffixes."""
    k = unicodedata.normalize('NFC', stem).casefold().strip()
    for _ in range(4):
        before = k
        for rx in _FAMILY_STRIP:
            k = rx.sub('', k).strip()
        if k == before:
            break
    return k


def versions_card(tree, choice, dup_paths, ask):
    by_dir = collections.defaultdict(list)
    for f in tree.files:
        if not tree.in_unit(f['path']) and not is_junk_name(f['name']):
            by_dir[f['dir']].append(f)
    sets = []
    for d, fl in by_dir.items():
        fams = collections.defaultdict(list)
        for f in fl:
            stem, ext = os.path.splitext(f['name'])
            fams[(family_key(stem), ext.lower())].append(f)
        for (key, ext), group in fams.items():
            if len(group) < 2 or len(key) < 2:
                continue
            if not any(family_key(os.path.splitext(g['name'])[0]) == unicodedata.normalize('NFC', os.path.splitext(g['name'])[0]).casefold().strip() for g in group):
                continue  # needs a sibling without a suffix
            group = [g for g in group if g['path'] not in dup_paths]
            if len(group) < 2:
                continue
            group.sort(key=lambda f: -f['mtime'])
            unsure = abs(group[0]['mtime'] - group[1]['mtime']) < 120 or group[0]['size'] < 0.5 * group[1]['size']
            if unsure:
                ask.append({'type': 'F6', 'dir': d, 'files': [g['path'] for g in group]})
            sets.append((d, group, unsure))
    if not sets:
        return None
    ops, items, members, made = [], [], [], set()
    for d, group, unsure in sets:
        newest, older = group[0], group[1:]
        if choice == 'original':
            # The newest takes the original name; the older ones go to _versions/ named with their dates (WP-F2).
            set_ops = version_ops(d, group, original_of(group), newest, tree.dirs.get(os.path.join(d, '_versions'), {'names': []})['names'])
            if os.path.join(d, '_versions') not in made and os.path.join(d, '_versions') not in tree.dirs and set_ops:
                ops.append({'op': 'mkdir', 'path': os.path.join(d, '_versions')})
                made.add(os.path.join(d, '_versions'))
            ops += set_ops
        elif choice == 'group':
            target = os.path.join(d, os.path.splitext(newest['name'])[0])
            if paths.fold(os.path.basename(target)) in {paths.fold(n) for n in tree.dirs.get(d, {'names': []})['names']}:
                continue
            ops.append({'op': 'mkdir', 'path': target})
            ops += [{'op': 'move', 'src': f['path'], 'dst': os.path.join(target, f['name']), 'size': f['size']} for f in group]
        else:
            target = os.path.join(d, '_versions')
            if target not in made and target not in tree.dirs:
                ops.append({'op': 'mkdir', 'path': target})
                made.add(target)
            ops += [{'op': 'move', 'src': f['path'], 'dst': os.path.join(target, f['name']), 'size': f['size']} for f in older]
        items.append({'folder': d, 'newest': newest['name'], 'older': [f['name'] for f in older], 'unsure': unsure,
                      'original': original_of(group)['name'], 'family': family_key(os.path.splitext(newest['name'])[0]),
                      'files': [{'path': f['path'], 'name': f['name'], 'mtime': int(f['mtime']), 'size': f['size']} for f in group]})
        members += [f['path'] for f in group]
    n = sum(1 for o in ops if o['op'] == 'move')
    if not n:
        return None
    return card('versions', members, icon='layers', title=plural(len(items), 'set of file versions', 'sets of file versions'),
                effect=f'tidy {n} file{"s" if n != 1 else ""}', count=n, items=items[:100], ops=ops,
                why='Different versions of one document side by side (“x (1)”, “x copy”, “x v2”, sync conflicts). Nothing is '
                    'deleted: older versions move to `_versions/`. Identical copies are in the duplicates card instead.',
                choices={'key': 'versions', 'value': choice, 'options': [['newest', 'Keep the newest in place; older ones to “_versions”'],
                                                                         ['original', 'Keep the newest under the original name; older ones to “_versions” with their dates'],
                                                                         ['group', 'Put each set in its own folder']]})


MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']


def original_of(group):
    """The member with the plain name (no copy, version or date suffix): the name the set keeps."""
    for f in group:
        stem = os.path.splitext(f['name'])[0]
        if family_key(stem) == unicodedata.normalize('NFC', stem).casefold().strip():
            return f
    return group[-1]


def dated_name(f, taken):
    """'Report (11 Feb 2024).docx' from the original's stem and f's date; ' 2', ' 3' when that name is taken."""
    stem, ext = os.path.splitext(f['original_name'] if 'original_name' in f else f['name'])
    d = dt.date.fromtimestamp(f['mtime'])
    name = f'{stem} ({d.day} {MON[d.month - 1]} {d.year}){ext}'
    k = 2
    while paths.fold(name) in taken:
        name = f'{stem} ({d.day} {MON[d.month - 1]} {d.year}) {k}{ext}'
        k += 1
    taken.add(paths.fold(name))
    return name


def version_ops(d, group, original, keeper, versions_names=(), into=None):
    """The ops of one set of versions: every other member moves to <into or d>/_versions/<original stem> (<date>)<ext>,
    then the keeper takes the original name in <into or d>. Order matters: the original's name is freed first (the
    applier checks each target right before its rename; the validator refuses the other order)."""
    base = into or d
    vdir = os.path.join(base, '_versions')
    taken = {paths.fold(n) for n in versions_names}
    out = []
    for f in group:
        if f is keeper:
            continue
        name = dated_name(dict(f, original_name=original['name']), taken)
        out.append({'op': 'move', 'src': f['path'], 'dst': os.path.join(vdir, name), 'size': f['size']})
    target = os.path.join(base, original['name'])
    if keeper['path'] != target:
        out.append({'op': 'rename' if os.path.dirname(keeper['path']) == base else 'move', 'src': keeper['path'], 'dst': target, 'size': keeper['size']})
    return out


def _intake_docs(tree):
    """How many documents sit in intake folders (Downloads, Desktop, Scans, Unsorted …) below the root (wave 3, WP-C7)."""
    from .composer import INTAKE
    from .attributes.item import family_of
    n = 0
    for f in tree.files:
        if f['dir'] == tree.root or family_of(f['name']) != 'document':
            continue
        rel = f['dir'][len(tree.root) + 1:] if f['dir'].startswith(tree.root + '/') else ''
        if rel.count('/') < 3 and any(INTAKE.match(seg) for seg in rel.split('/')):
            n += 1
    return n


SCAN_READ_MAX = 300


def _read_scans(tree):
    """OCR for the PDFs without a text layer at the root or in intake folders, when the text reader is installed (cached
    by content; at most SCAN_READ_MAX per run). Returns how many were read now."""
    from . import providers
    from .composer import INTAKE
    if providers.ocr_model() is None:
        return 0
    from .attributes import Item, ensure
    n = done = 0
    for f in tree.files:
        if done >= SCAN_READ_MAX:
            break
        if not f['name'].lower().endswith('.pdf'):
            continue
        rel = f['dir'][len(tree.root) + 1:] if f['dir'].startswith(tree.root + '/') else ''
        if f['dir'] != tree.root and not (rel.count('/') < 3 and any(INTAKE.match(seg) for seg in rel.split('/'))):
            continue
        done += 1
        try:
            it = Item.for_path(f['path'])
            if it and it.sha1 and 'ocr' in ensure(it, keys=('ocr_text',), max_cost='C3', only=('ocr',)):
                n += 1
        except Exception:
            traceback.print_exc()
    return n


def loose_card(tree, choice, patterns=()):
    """patterns: [(word, target folder name or None, 'always' | 'never')] from the owner's rules."""
    top = [f for f in tree.files if f['dir'] == tree.root and not is_junk_name(f['name']) and f['name'].lower() not in KEEP_NAMES]
    if len(top) < 8:
        return None
    days = collections.Counter(dt.datetime.fromtimestamp(f['mtime']).date() for f in top)
    trustworthy = days.most_common(1)[0][1] < 0.6 * len(top)
    if choice == 'year' and not trustworthy:
        choice = 'type'
    root_names = tree.dirs[tree.root]['names']
    existing = {paths.fold(n): n for n in root_names if os.path.join(tree.root, n) in tree.dirs}

    pats = {paths.fold(w): (t, mode) for w, t, mode in patterns}
    pattern_of = {}

    def target_for(f):
        e = paths.ext_of(f['name'])
        stem = os.path.splitext(f['name'])[0]
        word = re.match(r'^([A-Za-z][A-Za-z ]{2,30}?)[ _-]*[\d(]', stem)
        if word:   # an existing folder named for the file's pattern ("Screenshot …" -> Screenshots/)
            w = paths.fold(word.group(1).strip())
            rule = pats.get(w)
            if rule and rule[1] == 'never':
                return None, False
            if rule and rule[0]:
                pattern_of[f['path']] = word.group(1).strip()
                return (existing[paths.fold(rule[0])], True) if paths.fold(rule[0]) in existing else (rule[0], False)
            for cand in (w, w + 's', w + 'es'):
                if cand in existing:
                    pattern_of[f['path']] = word.group(1).strip()
                    return existing[cand], True
        if choice == 'year':
            return str(dt.datetime.fromtimestamp(f['mtime']).year), False
        g = next((g for g, exts in TYPE_GROUPS.items() if e in exts), None)
        if not g:
            return None, False
        for alias in GROUP_ALIASES[g]:
            if alias in existing:
                return existing[alias], True
        return g, False

    groups = collections.defaultdict(list)
    for f in top:
        t, ex = target_for(f)
        if t:
            groups[(t, ex)].append(f)
    if len(groups) < 2 and not any(ex for _, ex in groups):
        return None
    ops, items = [], []
    for (folder_name, exists), fl in sorted(groups.items()):
        target = os.path.join(tree.root, folder_name)
        if not exists:
            if paths.fold(folder_name) in {paths.fold(n) for n in root_names}:
                continue  # a file (or unit) has that name
            ops.append({'op': 'mkdir', 'path': target})
        taken = {paths.fold(n) for n in tree.dirs.get(target, {'names': []})['names']}
        for f in fl:
            name, k = f['name'], 2
            while paths.fold(name) in taken:
                name = plan.suffixed(f['name'], k)
                k += 1
            taken.add(paths.fold(name))
            op = {'op': 'move', 'src': f['path'], 'dst': os.path.join(target, name), 'size': f['size']}
            if f['path'] in pattern_of:
                op['pattern'] = pattern_of[f['path']]
            ops.append(op)
        items.append({'folder': folder_name, 'existing': exists, 'files': len(fl), 'bytes': sum(f['size'] for f in fl), 'examples': [f['name'] for f in fl[:4]]})
    moved = sum(1 for o in ops if o['op'] == 'move')
    if not moved:
        return None
    return card('loose', [f['path'] for f in top], icon='grid', title=f'File {plural(moved, "loose file")} into folders',
                effect=f'{len(items)} folder{"s" if len(items) != 1 else ""}', count=moved, items=items, ops=ops,
                why=f'{len(top)} files sit directly in this folder. Existing folders that fit come first'
                    f'{"" if trustworthy else "; most share one modified date (a copy date), so grouping by year is off"}.',
                choices={'key': 'group', 'value': choice, 'disabled': [] if trustworthy else ['year'],
                         'options': [['type', 'By type (existing folders first)'], ['year', 'By year' + ('' if trustworthy else ' (dates look like copy dates)')]]},
                trustworthy_dates=trustworthy)


# ------------------------------------------------------------------ runs

def jaccard(a, b):
    a, b = set(a), set(b)
    return len(a & b) / len(a | b) if a | b else 0.0


def enforce_keepers(ops, keep_groups):
    """Drop recycle ops that would leave a duplicate group with no member outside #recycle."""
    for g in keep_groups:
        members = sorted(g['members'])
        recycled = [o['src'] for o in ops if o['op'] == 'recycle']
        if any(not any(paths.is_within(m, r) for r in recycled) for m in members):
            continue
        keep = g.get('keep') if g.get('keep') in members else members[0]
        ops = [o for o in ops if not (o['op'] == 'recycle' and paths.is_within(keep, o['src']))]
    return ops


class Organizer:
    def __init__(self):
        self.wake = threading.Event()
        self._seen = {}

    def start(self, recover=True):
        """Queued and interrupted runs run as unified jobs (jobq type files.analyze); the sweeper stays (one
        worker on the host runs it: the `sweep` singleton)."""
        init()
        if recover:
            db.conn().execute("UPDATE org_runs SET status = 'queued' WHERE status = 'running'")
        # Every waiting run gets its job, also on a worker that is not the primary at start (after a restart the
        # old primary's lease is still live for a while, and queued runs used to wait for the next restart).
        # enqueue() returns the live job for a run that has one, so this never runs a run twice.
        self.enqueue_waiting()
        threading.Thread(target=self._sweeper, daemon=True, name='sweep').start()

    def enqueue_waiting(self):
        ids = [r[0] for r in db.conn().execute("SELECT id FROM org_runs WHERE status = 'queued'").fetchall()]
        for rid in ids:
            self._enqueue(rid)
        return ids

    def _enqueue(self, rid):
        from . import jobq
        return jobq.enqueue('files.analyze', {'run_id': rid}, dedupe=f'files.analyze:{rid}', created_by='user')

    def run_job(self, ctx, spec):
        rid = spec['run_id']
        r = db.conn().execute('SELECT status FROM org_runs WHERE id = ?', (rid,)).fetchone()
        if not r or r[0] not in ('queued', 'running'):
            return {'status': r[0] if r else 'missing'}
        try:
            self._run(rid)
        except Exception as e:
            traceback.print_exc()
            db.conn().execute("UPDATE org_runs SET status = 'error', error = ?, updated_at = ? WHERE id = ?",
                              (f'{type(e).__name__}: {e}'[:400], db.now_ms(), rid))
            return {'_status': 'error'}
        return {'status': 'done'}

    def analyze(self, folder, sweep=False, dev=False, structure=False):
        folder = paths.normalize(folder)
        if folder in config.NAS_ROOTS:
            raise ValueError('pick a folder inside a share')
        now = db.now_ms()
        cur = db.conn().execute('INSERT INTO org_runs (folder, status, created_at, updated_at, sweep, options) VALUES (?, ?, ?, ?, ?, ?)',
                                (folder, 'queued', now, now, 1 if sweep else 0, json.dumps({'dev': bool(dev), 'structure': bool(structure)})))
        self._enqueue(cur.lastrowid)
        return self.get(cur.lastrowid)

    def latest(self, folder):
        r = db.conn().execute('SELECT id FROM org_runs WHERE folder = ? AND sweep = 0 ORDER BY id DESC LIMIT 1', (folder,)).fetchone()
        return self.get(r[0]) if r else None

    def _dismissed(self, folder):
        """Dismissals are negative rules (questions.rules, key dismiss:<type>); rows of the phase 2 table still count."""
        legacy = [(r['type'], json.loads(r['members'])) for r in db.conn().execute('SELECT type, members FROM org_dismissals WHERE folder = ?', (folder,))]
        return legacy + [(t, m) for t, m, _ in questions.dismissals('files', folder)]

    def get(self, rid, with_ops=False):
        r = db.conn().execute('SELECT * FROM org_runs WHERE id = ?', (rid,)).fetchone()
        if not r:
            return None
        out = {k: r[k] for k in ('id', 'folder', 'status', 'created_at', 'updated_at', 'error', 'sweep')}
        out['options'] = json.loads(r['options'] or '{}')
        out['progress'] = json.loads(r['progress'] or 'null')
        res = json.loads(r['result']) if r['result'] else None
        states = {c['card']: dict(c) for c in db.conn().execute('SELECT * FROM org_cards WHERE run_id = ?', (rid,))}
        if res:
            dismissed = self._dismissed(res['folder'])
            cards = []
            for c in res['cards']:
                st = states.get(c['id'])
                if st:
                    c['state'] = st['state']
                elif any(t == c['type'] and jaccard(m, c['members']) >= 0.8 for t, m in dismissed):
                    c['state'] = 'dismissed'
                    c['dismissed_before'] = True
                else:
                    c['state'] = 'accepted' if c.get('preaccept') else 'open'
                c['ops_count'] = len(c['ops'])
                if not with_ops:
                    c = {k: v for k, v in c.items() if k not in ('ops', 'members', 'keep_groups')}
                cards.append(c)
            res['cards'] = cards
        out['result'] = res
        return out

    def set_card(self, rid, cid, state=None, choice=None):
        cur = db.conn().execute('SELECT state, choice FROM org_cards WHERE run_id = ? AND card = ?', (rid, cid)).fetchone()
        st = state or (cur['state'] if cur else 'open')
        ch = choice if choice is not None else (cur['choice'] if cur else None)
        if st not in ('open', 'accepted', 'dismissed'):
            raise ValueError('state must be open, accepted or dismissed')
        run = self.get(rid, with_ops=True)
        c = next((c for c in (run['result'] or {}).get('cards', []) if c['id'] == cid), None) if run else None
        if not c:
            raise ValueError('no such card')
        db.conn().execute('INSERT OR REPLACE INTO org_cards (run_id, card, state, choice) VALUES (?, ?, ?, ?)', (rid, cid, st, ch))
        if state == 'accepted' and c.get('state') != 'accepted':
            questions.note_accept(c['type'], ch or (c.get('choices') or {}).get('value'), run['folder'])
        if state == 'dismissed':
            # A negative rule keyed by the card's member signature: a changed card that overlaps it by Jaccard >= 0.8
            # stays dismissed. "What I've learned" lists it with Forget.
            questions.add_rule('files', 'folder', run['folder'], f"dismiss:{c['type']}", {'signature': c['id'], 'jaccard_min': 0.8},
                               f"Dismissed “{c['title']}” in `{questions._short(run['folder'])}`", matcher={'members': sorted(c['members'])[:5000]})
        elif state in ('open', 'accepted') and c.get('state') == 'dismissed':
            for r in db.conn().execute('SELECT id, members FROM org_dismissals WHERE folder = ? AND type = ?', (run['folder'], c['type'])).fetchall():
                if jaccard(json.loads(r['members']), c['members']) >= 0.8:
                    db.conn().execute('DELETE FROM org_dismissals WHERE id = ?', (r['id'],))
            for t, members, rule_id in questions.dismissals('files', run['folder']):
                if t == c['type'] and jaccard(members, c['members']) >= 0.8:
                    questions.forget(rule_id, replan=False)
        if choice is not None:
            self.recompute(rid)
        return self.get(rid)

    def _choices(self, rid):
        out = {}
        for c in db.conn().execute('SELECT card, choice FROM org_cards WHERE run_id = ? AND choice IS NOT NULL', (rid,)):
            out[c['card'].split('-')[0]] = c['choice']
        return out

    def _progress(self, rid, phase, **kw):
        """The run's stage for the UI: protections, scanning (files, dirs, units), hashing (done of total),
        suggestions (step), with what earlier stages found."""
        p = {**self._seen.get(rid, {}), **kw, 'phase': phase, 'at': db.now_ms()}
        self._seen[rid] = {k: v for k, v in p.items() if k in ('files', 'dirs', 'units', 'bytes')}
        db.conn().execute('UPDATE org_runs SET progress = ? WHERE id = ?', (json.dumps(p), rid))

    def _run(self, rid):
        run = db.conn().execute('SELECT * FROM org_runs WHERE id = ?', (rid,)).fetchone()
        t0 = time.time()
        self._seen[rid] = {}
        db.conn().execute("UPDATE org_runs SET status = 'running', updated_at = ?, progress = ? WHERE id = ?",
                          (db.now_ms(), json.dumps({'phase': 'protections', 'at': db.now_ms()}), rid))
        # Rebuildable caches are always measured (the new design offers them with their size, off by default); the old
        # design's card appears only when its "Look for developer artefacts" option is on.
        tree = Tree(run['folder'], dev=True)
        self._progress(rid, 'scanning', files=0, dirs=0, units=0)
        tree.scan(progress=lambda **kw: self._progress(rid, 'scanning', **kw))
        self._progress(rid, 'scanning', files=len(tree.files), dirs=len(tree.dirs), units=len(tree.units),
                       bytes=sum(f['size'] for f in tree.files))
        self._progress(rid, 'measuring')
        tree.measure_dev(progress=lambda n: self._progress(rid, 'measuring', done=n))
        result = self._cards(tree, rid, sweep=bool(run['sweep']))
        if not run['sweep']:
            try:
                save_tree(rid, tree)
            except Exception:
                traceback.print_exc()
            self._progress(rid, 'understanding')
            result['understanding'] = self._understand(tree, result, progress=lambda name: self._progress(rid, 'understanding', step=name))
        self._seen.pop(rid, None)
        result['seconds'] = round(time.time() - t0, 1)
        db.conn().execute("UPDATE org_runs SET status = 'done', result = ?, updated_at = ?, progress = NULL WHERE id = ?",
                          (json.dumps(result), db.now_ms(), rid))
        self._ask(rid, result)
        if run['sweep']:
            self._annotate(run['folder'], result)

    def _cards(self, tree, rid, sweep=False):
        stamp = dt.date.today().isoformat()
        tag = f'r{rid}'
        rules = questions.rules_for('files', tree.root)
        cited = collections.defaultdict(list)   # card type -> rules that shaped it
        ch = self._choices(rid)
        for t in ('loose', 'archive', 'versions', 'contained', 'wrappers'):
            r = questions.decide(rules, 'choice:' + t)
            if t not in ch and r:
                ch[t] = r['value']
                cited[t].append(r)
        prefer = [(r['value']['keep'], r['value']['over']) for r in questions.all_of(rules, 'prefer')]
        excluded = {t: {p for r in questions.all_of(rules, 'exclude:' + t) for p in r['matcher'].get('paths', [])}
                    for t in ('wrappers', 'versions')}
        patterns = [(r['matcher']['pattern'], r['value'].get('target'), r['value'].get('mode')) for r in questions.all_of(rules, 'pattern')]
        budget = {'left': hash_budget() if not sweep else min(hash_budget(), SWEEP_BUDGET['left']), 'used': 0}
        # The registered suggestion generators (suggestions/), in order, over one shared context.
        from . import suggestions
        opts = json.loads((db.conn().execute('SELECT options FROM org_runs WHERE id = ?', (rid,)).fetchone() or ['{}'])[0] or '{}')
        report = rid is not None and rid in self._seen
        ctx = suggestions.GenContext(stamp=stamp, tag=tag, budget=budget, choices=ch, prefer=prefer, excluded=excluded,
                                     patterns=patterns, options=opts,
                                     hash_progress=(lambda d, t, b: self._progress(rid, 'hashing', done=d, total=t, hashed=b)) if report else None)
        cards = suggestions.run(tree, tree.unit_info, rules, ctx,
                                on_step=(lambda gid: self._progress(rid, 'suggestions', step=gid)) if report else None)
        dev_card = next((c for c in cards if c['type'] == 'devjunk'), None)
        if not opts.get('dev'):
            cards = [c for c in cards if c['type'] != 'devjunk']
        ask, groups, unhashed = ctx.ask, ctx.groups, ctx.unhashed
        # Rules shape cards; they never accept one.
        for t, key in (('wrappers', 'exclude:wrappers'), ('versions', 'exclude:versions')):
            cited[t] += [r for r in questions.all_of(rules, key) if any(paths.is_within(p, tree.root) for p in r['matcher'].get('paths', []))]
        for c in cards:
            if c['type'] in ('duplicates', 'dupfolders') and prefer:
                kg = [m for g in c.get('keep_groups', []) for m in g['members']]
                cited[c['type']] += [r for r in questions.all_of(rules, 'prefer')
                                     if any(paths.is_within(m, r['value']['keep']) or paths.is_within(m, r['value']['over']) for m in kg)]
            if c['type'] == 'loose':
                used = {o.get('pattern', '').casefold() for o in c['ops']}
                cited['loose'] += [r for r in questions.all_of(rules, 'pattern') if r['matcher']['pattern'].casefold() in used]
            if c['type'] in ('related', 'structure'):
                key = 'same' if c['type'] == 'related' else 'cluster'
                cited[c['type']] += [r for r in questions.all_of(rules, key) if r['value'] not in (None, 'different') and r['value'] != {'name': None}]
        scope = questions.decide(rules, 'scope')
        if scope and scope['value'] == 'frozen':
            cards = [c for c in cards if c['type'] in FROZEN_OK]
        for c in cards:
            usual = questions.decide(rules, f'usual:{c["type"]}')
            if usual:
                c['usual'] = True
                cited[c['type']].append(usual)
            c['rules'] = [{'id': r['id'], 'text': r['text'], 'provenance': r['provenance']} for r in cited.get(c['type'], [])]
        cards.sort(key=lambda c: 0 if c.get('usual') else 1)
        if sweep:
            SWEEP_BUDGET['left'] -= budget['used']
        synced = list(tree.synced)
        a = os.path.dirname(tree.root)
        while a and a != '/' and paths.under_roots(a):
            if os.path.exists(os.path.join(paths.to_fs(a), '.stfolder')):
                synced.append(a)
                break
            a = os.path.dirname(a)
        trimmed = [f['path'] for f in tree.files if f['name'].lower().endswith('.trimmed.zip')]
        if trimmed:
            ask.append({'type': 'trimmed', 'files': trimmed[:20]})
        return {
            'folder': tree.root, 'stamp': stamp, 'tag': tag,
            'stats': {'files': len(tree.files), 'dirs': len(tree.dirs), 'bytes': sum(f['size'] for f in tree.files),
                      'hashed_bytes': budget['used'], 'unhashed': unhashed, 'skipped': tree.skipped[:50]},
            'units': [{'path': p, 'kind': k, 'policy': (tree.unit_info.get(p) or {}).get('policy', 'atomic'),
                       'label': (tree.unit_info.get(p) or {}).get('label'), 'source': (tree.unit_info.get(p) or {}).get('source')}
                      for p, k in sorted(tree.units.items())][:300],
            'owned_by': {'label': tree.root_owner.label, 'source': tree.root_owner.source} if tree.root_owner else None,
            'synced_by': sorted({w for w in tree.sync_clients.values()})[:5],
            'syncthing': sorted(set(synced))[:20], 'ask': ask[:50], 'cards': cards,
            'caches': [{'path': p, 'bytes': s_, 'files': n, 'why': w_} for p, s_, n, w_ in sorted(tree.dev, key=lambda x: -x[1])[:500]] if dev_card else [],
            'scope': {'id': scope['id'], 'value': scope['value'], 'text': scope['text']} if scope else None,
            'rules_used': len({r['id'] for rs in cited.values() for r in rs} | ({scope['id']} if scope else set())),
            # documents in intake folders below the root (Downloads, Scans …): the proposal files them by what they are;
            # their scans are read by OCR here, in the run, so a proposal never waits for it
            'intake_docs': _intake_docs(tree),
            'scans_read': _read_scans(tree),
        }

    def recompute(self, rid):
        run = db.conn().execute('SELECT folder, result, options FROM org_runs WHERE id = ?', (rid,)).fetchone()
        # Rebuildable caches are always measured (the new design offers them with their size, off by default); the old
        # design's card appears only when its "Look for developer artefacts" option is on.
        tree = Tree(run['folder'], dev=True)
        tree.scan()
        tree.measure_dev()
        result = self._cards(tree, rid)
        result['understanding'] = self._understand(tree, result)
        try:
            save_tree(rid, tree)
        except Exception:
            traceback.print_exc()
        if run['result']:
            result['seconds'] = json.loads(run['result']).get('seconds')
        db.conn().execute('UPDATE org_runs SET result = ?, updated_at = ? WHERE id = ?', (json.dumps(result), db.now_ms(), rid))
        self._ask(rid, result)

    def _understand(self, tree, result, progress=None):
        """What each part of the folder is (understand.py); a failure there never fails the run."""
        from . import understand
        try:
            return understand.understand(tree, result, sys.modules[__name__], progress=progress)
        except Exception:
            traceback.print_exc()
            return None

    def correct(self, rid, path, treatment=None, kind=None, forget=False):
        """The owner's correction of one part (understand.correct), applied to the run's stored understanding at once
        (no file is read again): the proposal follows, and a question it answers goes away."""
        from . import understand
        r = db.conn().execute('SELECT folder, result FROM org_runs WHERE id = ?', (rid,)).fetchone()
        if not r or not r['result']:
            raise ValueError('the analysis has not finished')
        res = json.loads(r['result'])
        u = res.get('understanding')
        if not u:
            raise ValueError('this run has no understanding yet: look again')
        row = next((x for x in u['rows'] if x['path'] == path), None)
        if not row:
            raise ValueError('no such part')
        if row['kind'] in ('owned', 'repository') and not forget:
            raise ValueError('another app owns it (or it is a backup repository): it is never moved or opened')
        rule = understand.correct(res['folder'], path, treatment=treatment, kind=kind, forget=forget)
        understand.apply_fixes(u['rows'], res['folder'])
        db.conn().execute('UPDATE org_runs SET result = ?, updated_at = ? WHERE id = ?', (json.dumps(res), db.now_ms(), rid))
        self._ask(rid, res)
        return {'rule': rule, 'understanding': u}

    def _ask(self, rid, result):
        try:
            qs = questions.files_questions(rid, result, questions.rules_for('files', result['folder']))
            questions.retire_files(result['folder'], set(questions.upsert(qs)))
        except Exception:
            traceback.print_exc()

    # ---------------------------------------------------------------- plans

    def build_plan(self, rid, commit=False):
        run = self.get(rid, with_ops=True)
        if not run or not run['result']:
            raise ValueError('the analysis has not finished')
        res = run['result']
        accepted = [c for c in res['cards'] if c['state'] == 'accepted']
        order = ['junk', 'devjunk', 'duplicates', 'dupfolders', 'archive', 'contained', 'versions', 'related', 'loose', 'structure', 'wrappers', 'empty']
        accepted.sort(key=lambda c: order.index(c['type']) if c['type'] in order else 99)
        ops, consumed, used_dst, per_card, dst_dirs, recycled_dirs, keep_groups = [], [], set(), [], set(), [], []
        for c in accepted:
            keep_groups += c.get('keep_groups', [])
            kept = 0
            for o in c['ops']:
                if c['type'] == 'empty' and any(paths.is_within(x, o['src']) for x in dst_dirs):
                    continue   # something now moves into this "empty" folder
                if o['op'] == 'mkdir':
                    if o['path'] not in used_dst:
                        ops.append({'op': 'mkdir', 'path': o['path']})
                        used_dst.add(o['path'])
                    continue
                if any(paths.is_within(o['src'], x) for x in consumed) or paths.fold(o['dst']) in used_dst:
                    continue   # an earlier card already moved it
                if o['op'] != 'recycle' and any(paths.is_within(o['dst'], r) for r in recycled_dirs):
                    continue   # never into a folder that goes to the Recycle Bin
                op = {k: v for k, v in o.items() if k in ('op', 'src', 'dst', 'size', 'group')}
                op['card'] = c['id']
                ops.append(op)
                consumed.append(o['src'])
                used_dst.add(paths.fold(o['dst']))
                dst_dirs.add(os.path.dirname(o['dst']))
                if o['op'] == 'recycle' and o.get('dir'):
                    recycled_dirs.append(o['src'])
                kept += 1
            per_card.append({'id': c['id'], 'title': c['title'], 'type': c['type'], 'ops': kept, 'effect': c['effect']})
        ops = enforce_keepers(ops, keep_groups)
        if not [o for o in ops if o['op'] != 'mkdir']:
            raise ValueError('accept at least one suggestion first')
        if not all(paths.under_roots(o.get('src') or o.get('path'), config.WRITE_ROOTS) for o in ops):
            raise ValueError(f"{res['folder']} is on a read-only place: plans only change the writable volumes (AFS_WRITABLE_VOLUMES)")
        plan.validate_ops([o for o in ops if o['op'] != 'mkdir'], config.WRITE_ROOTS)
        plan_id = 'p' + os.urandom(6).hex()
        stamp = res['stamp']
        taken_rec = set()
        for o in ops:
            if o['op'] != 'recycle':
                continue
            # Cards were planned under the run's tag; the plan's own id names the recycle folder.
            old, new = paths.recycle_dir(o['src'], stamp, res['tag']), paths.recycle_dir(o['src'], stamp, plan_id)
            d = new + o['dst'][len(old):] if o['dst'].startswith(old) else o['dst']
            base, k = d, 2
            while any(x == paths.fold(d) or x.startswith(paths.fold(d) + '/') or paths.fold(d).startswith(x + '/') for x in taken_rec):
                d = os.path.join(os.path.dirname(base), plan.suffixed(os.path.basename(base), k))
                k += 1
            o['dst'] = d
            taken_rec.add(paths.fold(d))
        recycled_ops = [o for o in ops if o['op'] == 'recycle']
        moved = [o for o in ops if o['op'] in ('move', 'rename')]
        freed = sum(o.get('size') or 0 for o in recycled_ops)
        warnings = []
        if res.get('syncthing'):
            warnings.append(f"Syncthing: changes here sync to other devices ({', '.join(res['syncthing'][:3])}).")
        lines = [f"Organize files in `{res['folder']}`: {len(moved)} moves, {len(recycled_ops)} items to the Recycle Bin"
                 f" ({fmt_bytes(freed)}, freed once the Recycle Bin is emptied), {sum(1 for o in ops if o['op'] == 'mkdir')} new folders."]
        lines += [f"- **{pc['title']}** ({pc['effect']}): {pc['ops']} ops" for pc in per_card]
        lines += [f'Warning: {w}' for w in warnings]
        lines.append(f'Plan `{plan_id}` (files). Apply with `afs-apply {plan_id}` (try `--dry-run` first).')
        groups_out = [{'group': g['group'], 'members': sorted(set(g['members']))} for g in keep_groups
                      if any(o['op'] == 'recycle' and any(paths.is_within(m, o['src']) for m in g['members']) for o in ops)]
        p = {
            'version': plan.PLAN_VERSION, 'id': plan_id, 'organizer': 'files', 'title': f"Organize files in {os.path.basename(res['folder'])}",
            'folder': res['folder'], 'roots': list(config.WRITE_ROOTS), 'stamp': stamp, 'ops': ops,
            'counts': {pc['title']: pc['ops'] for pc in per_card}, 'keep_groups': groups_out,
            # Folders that never move (backup repositories, databases, other apps' folders): the applier checks
            # them again, so no op can touch them even if a card were wrong.
            'units': [{'root': u['path'], 'type': u['kind'], 'policy': u['policy'], **({'label': u['label']} if u.get('label') else {})}
                      for u in res.get('units') or [] if u.get('policy') in ('protected', 'app-owned')][:300],
            'summary': {'cards': per_card, 'moves': len(moved), 'recycled': len(recycled_ops), 'freed': freed,
                        'mkdirs': sum(1 for o in ops if o['op'] == 'mkdir'), 'run': rid, 'warnings': warnings},
            'run_id': rid, 'created_at': dt.datetime.now().isoformat(timespec='seconds'), 'text': '\n'.join(lines),
        }
        plan.validate_draft(p)
        if commit:
            # The server writes the plan; the worker keeps a record to follow the moves.
            db.conn().execute('INSERT INTO plans (id, job_id, created_at, summary) VALUES (?, ?, ?, ?)', (plan_id, -rid, db.now_ms(), json.dumps(p['summary'])))
        preview = {k: p[k] for k in ('id', 'organizer', 'title', 'folder', 'counts', 'summary', 'text')}
        preview['ops_preview'] = [{k: o.get(k) for k in ('op', 'src', 'dst', 'path', 'size', 'card')} for o in ops[:400]]
        preview['saved'] = commit
        if commit:
            preview['_draft'] = p
        return preview

    # ---------------------------------------------------------------- nightly sweep

    def _annotate(self, folder, result):
        from .summarize import write_annotations
        cards = result['cards']
        if not cards:
            title, body = 'No suggestions', 'The nightly sweep found nothing to tidy.'
        else:
            parts = [f'{len(cards)} suggestion{"s" if len(cards) != 1 else ""}']
            for t, label in (('duplicates', 'duplicates'), ('dupfolders', 'duplicate folders')):
                c = next((c for c in cards if c['type'] == t), None)
                if c:
                    parts.append(f"{fmt_bytes(c['bytes'])} {label}")
            w = next((c for c in cards if c['type'] == 'wrappers'), None)
            if w:
                parts.append(f"{w['count']} wrapper folder{'s' if w['count'] != 1 else ''}")
            title = ' · '.join(parts)
            body = '\n'.join(f"- **{c['title']}** ({c['effect']})" for c in cards) + '\n\nOpen *Organize files here* on this folder to preview and accept them.'
            if result.get('syncthing'):
                body += '\n\nSyncthing: changes here sync to other devices.'
        try:
            write_annotations([{'path': folder, 'kind': 'suggestion', 'key': 'files-organizer', 'title': title, 'body': body, 'author': 'system'}])
        except Exception as e:
            print('sweep annotation failed:', e, flush=True)

    def sweep(self):
        roots = list(config.SUGGEST_ROOTS)
        SWEEP_BUDGET['left'] = int(float(config.SWEEP_HASH_GB) * 1e9)
        targets = []
        for r in roots:
            if any(paths.is_within(r, x) for x in config.SWEEP_EXCLUDE) or not paths.under_roots(r):
                continue
            try:
                kids = sorted(os.listdir(paths.to_fs(r)))
            except OSError:
                continue
            for k in kids:
                p = os.path.join(r, k)
                if os.path.isdir(paths.to_fs(p)) and not paths.skip_dir(k) and not any(paths.is_within(p, x) for x in config.SWEEP_EXCLUDE):
                    targets.append(p)
        for t in targets:
            self.analyze(t, sweep=True)
        return targets

    def _sweeper(self):
        when = config.SWEEP_TIME
        while True:
            h, m = (int(x) for x in when.split(':'))
            now = dt.datetime.now()
            nxt = now.replace(hour=h, minute=m, second=0, microsecond=0)
            if nxt <= now:
                nxt += dt.timedelta(days=1)
            time.sleep((nxt - now).total_seconds())
            from . import jobq
            if not jobq.hold('sweep', ttl_s=3600):
                continue   # another worker on this host runs tonight's sweep
            try:
                n = self.sweep()
                print(f'sweep: queued {len(n)} folders', flush=True)
            except Exception:
                traceback.print_exc()


SWEEP_BUDGET = {'left': 0}
FROZEN_OK = {'duplicates', 'dupfolders', 'archive', 'junk', 'empty'}
ORGANIZER = Organizer()


@questions.on_answer
def _replan(q, effects):
    """An answer (or a forgotten rule) re-runs the affected analyses, so the cards change live."""
    if not effects.get('replan') or q.get('organizer') not in ('files', '*'):
        return
    c = db.conn()
    if q.get('run_id'):
        ids = [q['run_id']]
    else:
        since = db.now_ms() - 6 * 3600_000
        rows = c.execute("SELECT MAX(id) FROM org_runs WHERE sweep = 0 AND updated_at > ? GROUP BY folder ORDER BY MAX(id) DESC LIMIT 5",
                         (since,)).fetchall()
        ids = [r[0] for r in rows]
    for rid in ids:
        latest = c.execute('SELECT MAX(id) FROM org_runs WHERE folder = (SELECT folder FROM org_runs WHERE id = ?) AND sweep = 0',
                           (rid,)).fetchone()[0] or rid
        cur = c.execute("UPDATE org_runs SET status = 'queued', updated_at = ?, progress = NULL WHERE id = ? AND status IN ('done', 'error')",
                        (db.now_ms(), latest))
        if cur.rowcount:
            # Runs are unified jobs since wave C: a re-queued run needs its job (nothing polls org_runs any more).
            ORGANIZER._enqueue(latest)


def _register():
    from . import jobq
    jobq.job_type('files.analyze', resource='io')(lambda ctx, spec: ORGANIZER.run_job(ctx, spec))


_register()
