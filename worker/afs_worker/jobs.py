"""Analysis jobs: persistent, resumable, pausable. One job runs at a time.

scan   walk the chosen folder(s), skipping junk; remember path, size and mtime of every file
read   for each photo whose (path, size, mtime) has no SHA-1 yet: read it once, hash it; if that
       content has no analysis for (model, preprocessing) yet, decode, hash, embed and classify
done   everything cached; a re-run only touches changed files
"""
import collections
import io
import json
import os
import threading
import time
import traceback
from concurrent.futures import ThreadPoolExecutor

import numpy as np

from . import config, db, jobq, paths, providers, read
from .model import MODEL

# Analyses made without an image model (rules, hashes and quality only) use this space id.
NO_SPACE = 'none'
STATUSES = ('queued', 'scanning', 'analyzing', 'paused', 'cancelled', 'done', 'error')
ACTIVE = ('queued', 'scanning', 'analyzing')


class Live:
    """In-memory progress of the running job: rate window and a ring of recent results."""

    def __init__(self):
        self.lock = threading.Lock()
        self.reset(None)

    def reset(self, job_id):
        with getattr(self, 'lock', threading.Lock()):
            self.job_id = job_id
            self.seq = 0
            self.ring = collections.deque(maxlen=1000)
            self.times = collections.deque(maxlen=4000)
            self.phase = None
            self.note = None

    def push(self, item):
        with self.lock:
            self.seq += 1
            item['seq'] = self.seq
            self.ring.append(item)
            self.times.append(time.time())

    def tick(self):
        with self.lock:
            self.times.append(time.time())

    def rate(self):
        with self.lock:
            now = time.time()
            recent = [t for t in self.times if now - t <= 30]
        if len(recent) < 2:
            return 0.0
        span = max(now - recent[0], 1.0)
        return round(len(recent) / span, 2)

    def since(self, seq, limit=600):
        with self.lock:
            return [x for x in self.ring if x['seq'] > seq][-limit:]


LIVE = Live()
_wake = threading.Event()
_exif = read.ExifTool()
_listeners = []  # called with job_id after a job's data changes


def on_change(fn):
    _listeners.append(fn)


def _changed(job_id):
    for fn in _listeners:
        try:
            fn(job_id)
        except Exception:
            pass


def get_job(job_id):
    r = db.conn().execute('SELECT * FROM jobs WHERE id = ?', (job_id,)).fetchone()
    if not r:
        return None
    j = dict(r)
    j['paths'] = json.loads(j['paths'])
    j['counts'] = json.loads(j['counts'] or '{}')
    return j


def list_jobs(limit=50):
    rows = db.conn().execute('SELECT id FROM jobs ORDER BY updated_at DESC LIMIT ?', (limit,)).fetchall()
    return [public(get_job(r[0])) for r in rows]


def public(j):
    if not j:
        return None
    out = {k: j[k] for k in ('id', 'folder', 'paths', 'status', 'created_at', 'updated_at', 'started_at', 'finished_at', 'error')}
    out['counts'] = j['counts']
    out['warning'] = paths.sensitive_warning(j['folder'])
    if LIVE.job_id == j['id'] and j['status'] in ACTIVE:
        out['rate'] = LIVE.rate()
        out['phase'] = LIVE.phase
        out['note'] = LIVE.note
        c = j['counts']
        left = max((c.get('photos', 0) or 0) - (c.get('small', 0) or 0) - (c.get('done', 0) or 0), 0)
        out['eta_s'] = round(left / out['rate']) if out['rate'] else None
    return out


def create_job(folder, selection=None):
    folder = paths.normalize(folder)
    sel = [paths.normalize(p) for p in (selection or [])] or [folder]
    for p in sel:
        if not paths.is_within(p, folder):
            raise paths.PathError(f'{p} is not inside {folder}')
    c = db.conn()
    # Re-use the job for the same folder and selection: a re-run is incremental anyway.
    for r in c.execute('SELECT id, paths, status FROM jobs WHERE folder = ? ORDER BY id DESC', (folder,)).fetchall():
        if sorted(json.loads(r['paths'])) == sorted(sel):
            if r['status'] not in ACTIVE:
                set_status(r['id'], 'queued', error=None)
            _enqueue(r['id'])
            return get_job(r['id'])
    now = db.now_ms()
    cur = c.execute('INSERT INTO jobs (folder, paths, status, created_at, updated_at, counts) VALUES (?, ?, ?, ?, ?, ?)',
                    (folder, json.dumps(sel), 'queued', now, now, '{}'))
    _enqueue(cur.lastrowid)
    return get_job(cur.lastrowid)


def _enqueue(job_id):
    """The analysis runs as a unified job (jobq): one at a time on the gpu resource, resumable."""
    return jobq.enqueue('photos.analyze', {'job_id': job_id}, dedupe=f'photos.analyze:{job_id}', created_by='user')


def set_status(job_id, status, **extra):
    sets = ['status = ?', 'updated_at = ?']
    vals = [status, db.now_ms()]
    for k, v in extra.items():
        sets.append(f'{k} = ?')
        vals.append(v)
    vals.append(job_id)
    db.conn().execute(f'UPDATE jobs SET {", ".join(sets)} WHERE id = ?', vals)


def control(job_id, action):
    j = get_job(job_id)
    if not j:
        raise KeyError(job_id)
    if action == 'pause' and j['status'] in ACTIVE:
        set_status(job_id, 'paused')
    elif action == 'resume' and j['status'] in ('paused', 'cancelled', 'error', 'done'):
        set_status(job_id, 'queued', error=None)
        _enqueue(job_id)
    elif action == 'cancel' and j['status'] in ACTIVE + ('paused',):
        set_status(job_id, 'cancelled')
    return public(get_job(job_id))


def delete_job(job_id):
    db.conn().execute('DELETE FROM jobs WHERE id = ?', (job_id,))


def _save_counts(job_id, counts):
    db.conn().execute('UPDATE jobs SET counts = ?, updated_at = ? WHERE id = ?', (json.dumps(counts), db.now_ms(), job_id))


_ctx = threading.local()


def _should_stop(job_id):
    c = getattr(_ctx, 'ctx', None)
    if c is not None and c.lost:
        return True   # another worker took the job over (our lease ran out)
    r = db.conn().execute('SELECT status FROM jobs WHERE id = ?', (job_id,)).fetchone()
    return (not r) or r[0] in ('paused', 'cancelled')


# ------------------------------------------------------------------ applied plans

def _applied_moves(plan_id):
    """The completed moves of an applied plan: from the server (the applier reports them there), or
    from <data>/plans/<id>.applied.jsonl in a pre-split data folder. None while not applied."""
    fp = os.path.join(config.PLANS_DIR, f'{plan_id}.applied.jsonl')
    if os.path.exists(fp):
        out = []
        with open(fp, encoding='utf-8') as f:
            for line in f:
                try:
                    out.append(json.loads(line))
                except ValueError:
                    continue
        return out
    from . import web
    try:
        r = web.get(f'/api/internal/plans/{plan_id}/moves')
    except Exception:
        return None
    return r.get('moves') or [] if r.get('state') in ('applied', 'partial', 'undone') else None


def ingest_applied():
    """Follow files that the applier moved, so a re-scan keeps their SHA-1 without re-reading.

    Each move is {src, dst, size, mtime, dir}. A row follows only when the file at dst still has that
    size and mtime. Plans older than 30 days that were never applied are left alone.
    """
    c = db.conn()
    since = db.now_ms() - 30 * 86_400_000
    for r in c.execute('SELECT id FROM plans WHERE applied_at IS NULL AND created_at > ?', (since,)).fetchall():
        moves = _applied_moves(r[0])
        if moves is None:
            continue
        moved = 0
        with db.tx() as w:
            for e in moves:
                try:
                    st = os.lstat(paths.to_fs(e['dst']))
                except (KeyError, OSError, TypeError):
                    continue
                if e.get('dir'):
                    # A moved folder: every known file under it follows (prefix rewrite).
                    src, dst = e['src'].rstrip('/'), e['dst'].rstrip('/')
                    w.execute('DELETE FROM files WHERE path >= ? AND path < ?', (dst + '/', dst + '0'))
                    w.execute("UPDATE files SET path = ? || substr(path, ?), dir = ? || substr(dir, ?) "
                              "WHERE path >= ? AND path < ?", (dst, len(src) + 1, dst, len(src) + 1, src + '/', src + '0'))
                    continue
                if st.st_size != e.get('size') or int(st.st_mtime * 1000) != e.get('mtime'):
                    continue
                d, n = os.path.split(e['dst'])
                w.execute('DELETE FROM files WHERE path = ?', (e['dst'],))
                cur = w.execute('UPDATE files SET path = ?, dir = ?, name = ? WHERE path = ?', (e['dst'], d, n, e['src']))
                moved += cur.rowcount
        c.execute('UPDATE plans SET applied_at = ? WHERE id = ?', (db.now_ms(), r[0]))


# ------------------------------------------------------------------ scan

def _scan(job):
    LIVE.phase = 'scanning'
    counts = {'files': 0, 'photos': 0, 'videos': 0, 'sidecars': 0, 'junk': 0, 'small': 0, 'done': 0, 'cached': 0,
              'errors': 0, 'bytes_read': 0, 'skipped_dirs': 0}
    last = [time.time()]
    ids = []
    batch = []
    now = db.now_ms()
    c = db.conn()

    def flush():
        if not batch:
            return
        with db.tx() as w:
            for (p, d, n, kind, size, mtime) in batch:
                r = w.execute('SELECT id, size, mtime FROM files WHERE path = ?', (p,)).fetchone()
                if r is None:
                    cur = w.execute('INSERT INTO files (path, dir, name, kind, size, mtime, seen_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
                                    (p, d, n, kind, size, mtime, now))
                    ids.append(cur.lastrowid)
                else:
                    if r['size'] != size or r['mtime'] != mtime:
                        w.execute('UPDATE files SET size = ?, mtime = ?, kind = ?, sha1 = NULL, junk = NULL, meta = NULL, seen_at = ? WHERE id = ?',
                                  (size, mtime, kind, now, r['id']))
                    else:
                        w.execute('UPDATE files SET seen_at = ?, kind = ? WHERE id = ?', (now, kind, r['id']))
                    ids.append(r['id'])
        batch.clear()

    def visit(p, name, st):
        kind = paths.kind_of(name)
        if kind == 'other':
            return
        counts['files'] += 1
        counts['photos' if kind in ('image', 'raw') else 'videos' if kind == 'video' else 'sidecars'] += 1
        batch.append((p, os.path.dirname(p), name, kind, st.st_size, int(st.st_mtime * 1000)))
        if len(batch) >= 2000:
            flush()

    # Folders another app owns (Immich's library, an *arr root folder, torrent downloads): never scanned for
    # sorting. Plans that touched them would be refused anyway; skipping them keeps the board honest.
    try:
        from . import integrations, units
        owned = units.IntegrationUnitSource(integrations.protections())
    except Exception:
        owned = None
    for root in job['paths']:
        froot = paths.to_fs(root)
        if owned and owned.covering(root):
            counts['skipped_dirs'] += 1
            continue
        try:
            st = os.lstat(froot)
        except OSError:
            continue
        if not os.path.isdir(froot):
            name = os.path.basename(root)
            if not paths.junk_file(name) and os.path.isfile(froot):
                visit(root, name, st)
            continue
        for fd, dirnames, filenames in os.walk(froot):
            d = paths.from_fs(fd)
            keep = []
            for dn in dirnames:
                u = owned.covering(os.path.join(d, dn)) if owned else None
                if u is not None:
                    # Left out on purpose, and said so on the Understand page ("1 folder Immich manages").
                    counts['skipped_dirs'] += 1
                    od = counts.setdefault('owned_dirs', [])
                    if len(od) < 8:
                        od.append({'path': os.path.join(d, dn), 'label': u.label})
                elif paths.skip_dir(dn) or os.path.islink(os.path.join(fd, dn)):
                    counts['skipped_dirs'] += 1
                    counts['hidden_dirs'] = counts.get('hidden_dirs', 0) + 1
                else:
                    keep.append(dn)
            dirnames[:] = sorted(keep)
            for name in filenames:
                if paths.junk_file(name):
                    counts['junk'] += 1
                    continue
                fp = os.path.join(fd, name)
                try:
                    st = os.lstat(fp)
                except OSError:
                    continue
                if not os.path.isfile(fp) or os.path.islink(fp):
                    continue
                visit(os.path.join(d, name), name, st)
            if time.time() - last[0] > 1.0:
                last[0] = time.time()
                LIVE.note = f'Scanning {d}'
                _save_counts(job['id'], counts)
                if _should_stop(job['id']):
                    flush()
                    return None
    flush()
    with db.tx() as w:
        w.execute('DELETE FROM job_files WHERE job_id = ?', (job['id'],))
        w.executemany('INSERT OR IGNORE INTO job_files (job_id, file_id) VALUES (?, ?)', [(job['id'], i) for i in ids])
    _save_counts(job['id'], counts)
    return counts


# ------------------------------------------------------------------ analyse

def _todo(job_id, sp):
    return db.conn().execute(
        """SELECT f.* FROM job_files jf JOIN files f ON f.id = jf.file_id
           WHERE jf.job_id = ? AND f.kind IN ('image', 'raw') AND f.junk IS NULL
             AND (f.sha1 IS NULL OR f.meta IS NULL OR NOT EXISTS (
                  SELECT 1 FROM analyses a WHERE a.sha1 = f.sha1 AND a.model = ? AND a.prep = ?))
           ORDER BY f.dir, f.name""",
        (job_id, sp, config.PREP_VERSION)).fetchall()


def _process(row, sp=None):
    """Runs in the pool: read once, hash, decode, embed (in space `sp`). Returns a result dict."""
    p, kind = row['path'], row['kind']
    out = {'id': row['id'], 'path': p}
    try:
        data, sha1 = read.read_file(p, config.MAX_INPUT_BYTES)
    except read.Junk as e:
        out['junk'] = str(e)
        return out
    except OSError as e:
        out['error'] = f'read failed: {e.strerror or e}'
        return out
    out['sha1'] = sha1
    out['bytes'] = len(data)
    have = db.conn().execute('SELECT 1 FROM analyses WHERE sha1 = ? AND model = ? AND prep = ?',
                             (sha1, sp, config.PREP_VERSION)).fetchone()
    if have:
        out['cached'] = True
        return out
    try:
        a = read.analyze(p, data, kind)
    except read.Junk as e:
        out['junk'] = str(e)
        return out
    except Exception as e:  # a decoder crash on one file must not stop the job
        out['junk'] = f'unreadable: {type(e).__name__}'
        return out
    del data
    if sp is None:
        # No image model: keep the photo (hash, size, pHash, sharpness, rules) without a vector.
        vec, faces = None, (providers.detect_faces(a['jpeg']) or [])
    else:
        try:
            vec, faces = providers.embed_image(a['jpeg'], sp=sp)
        except Exception as e:
            out['error'] = f'machine learning: {e}'
            return out
    if sp is not None and screen_candidate(os.path.basename(p)):
        out['crop'] = _crop(a['jpeg'], sp)
    read.write_thumb(sha1, a.pop('thumb_webp'))
    a.pop('jpeg')
    a['vec'] = vec
    a['faces'] = faces
    out['analysis'] = a
    return out


# ------------------------------------------------------------------ what a screen shows (Claude-first wave 1, WP-C2)

def screen_candidate(name, meta=None):
    """A capture that may be a screen: the phone's screenshot tag, a screenshot name, or a PNG or WebP (no JPEG photo
    pays for a second embedding)."""
    return (meta or {}).get('uc') == 'screenshot' or paths.looks_like_screenshot_name(name) or paths.ext_of(name) in ('png', 'webp')


def _crop(jpeg, sp):
    """(box, vector) of a capture's inner content crop (attributes/screen.py), or (None, None) when it shows no
    photographic region. Pixels of the 1024 px decode the analysis made; one more embedding when there is a crop."""
    from PIL import Image
    from .attributes import screen
    try:
        with Image.open(io.BytesIO(jpeg)) as im:
            box = screen.inner_crop(np.asarray(im.convert('RGB')))
        cj = screen.crop_jpeg(jpeg, box) if box else None
        if not cj:
            return (None, None)
        vec, _ = providers.embed_image(cj, faces=False, sp=sp)
        return (box, vec)
    except Exception:
        return (None, None)


def _store_crop(w, sha1, sp, crop):
    box, vec = crop
    w.execute('INSERT OR REPLACE INTO crop_vecs (sha1, model, prep, box, vec, created_at) VALUES (?, ?, ?, ?, ?, ?)',
              (sha1, sp, config.PREP_VERSION, json.dumps(box) if box else None,
               np.asarray(vec, dtype=np.float16).tobytes() if vec is not None else None, db.now_ms()))


def crops_for(shas, sp):
    """{sha1: crop vector} for the captures that have one, in space sp."""
    out = {}
    shas = [s for s in shas if s]
    for i in range(0, len(shas), 500):
        chunk = shas[i:i + 500]
        for r in db.conn().execute(f'SELECT sha1, vec FROM crop_vecs WHERE model = ? AND prep = ? AND vec IS NOT NULL AND sha1 IN ({",".join("?" * len(chunk))})',
                                   [sp, config.PREP_VERSION, *chunk]):
            out[r['sha1']] = np.frombuffer(r['vec'], dtype=np.float16).astype(np.float32)
    return out


def backfill_crops(job_id, sp, should_stop=lambda: False):
    """Inner crops for the job's screen captures analysed before there were crops (re-read from the volume, read only).
    Returns how many captures were looked at."""
    if sp is None:
        return 0
    rows = db.conn().execute(
        """SELECT DISTINCT f.path, f.name, f.kind, f.meta, f.sha1 FROM job_files jf JOIN files f ON f.id = jf.file_id
           JOIN analyses a ON a.sha1 = f.sha1 AND a.model = ? AND a.prep = ?
           LEFT JOIN crop_vecs c ON c.sha1 = f.sha1 AND c.model = ? AND c.prep = ?
           WHERE jf.job_id = ? AND f.kind = 'image' AND f.junk IS NULL AND c.sha1 IS NULL""",
        (sp, config.PREP_VERSION, sp, config.PREP_VERSION, job_id)).fetchall()
    todo, seen = [], set()
    for r in rows:
        if r['sha1'] in seen or not screen_candidate(r['name'], json.loads(r['meta'] or '{}')):
            continue
        seen.add(r['sha1'])
        todo.append(r)
    n = 0
    for r in todo:
        if should_stop():
            break
        try:
            data, sha1 = read.read_file(r['path'], config.MAX_INPUT_BYTES)
            if sha1 != r['sha1']:
                continue   # changed since its analysis: the next analysis makes its crop
            thumb, _, _ = read.decode(data)
            crop = _crop(thumb.jpegsave_buffer(Q=85, strip=True), sp)
        except (read.Junk, OSError):
            crop = (None, None)
        with db.tx() as w:
            _store_crop(w, r['sha1'], sp, crop)
        n += 1
    return n


def ocr_for(shas):
    """{sha1: OCR numbers} (attributes/ocr.py) for the items that have a reading."""
    out = {}
    shas = [s for s in shas if s]
    for i in range(0, len(shas), 500):
        chunk = shas[i:i + 500]
        for r in db.conn().execute(f"SELECT sha1, value FROM attrs WHERE key = 'ocr' AND sha1 IN ({','.join('?' * len(chunk))}) ORDER BY created_at",
                                   chunk):
            out[r['sha1']] = json.loads(r['value'])
    return out


def backfill_ocr(job_id, should_stop=lambda: False):
    """OCR for the job's images that may be screens, documents or forwards (attributes/ocr.candidate), when the text
    reader is installed: read from the volume (read only), cached by content. Returns how many were read now."""
    from . import attributes
    from .attributes import Item, ocr
    if providers.ocr_model() is None:
        return 0
    rows = db.conn().execute(
        """SELECT DISTINCT f.id, f.path, f.name, f.meta, f.sha1 FROM job_files jf JOIN files f ON f.id = jf.file_id
           WHERE jf.job_id = ? AND f.kind = 'image' AND f.junk IS NULL AND f.sha1 IS NOT NULL""", (job_id,)).fetchall()
    n, seen = 0, set()
    for r in rows:
        if should_stop():
            break
        if r['sha1'] in seen:
            continue
        seen.add(r['sha1'])
        it = Item(sha1=r['sha1'], path=r['path'], name=r['name'], meta=json.loads(r['meta'] or '{}'), file_id=r['id'])
        if not ocr.candidate(it):
            continue
        try:
            if 'ocr' in attributes.ensure(it, keys=('ocr',), max_cost='C3', only=('ocr',)):
                n += 1
        except Exception:
            traceback.print_exc()
    return n


def screen_copies(job_id, sp):
    """copy_of for the job's screen captures: the camera photo of the same job a capture's inner crop shows (cosine >=
    screen.COPY_COS). It puts the capture in the duplicates as "a screenshot of a photo you have"; never recycled
    automatically. Returns how many captures show a photo the library has."""
    from . import attributes
    from .attributes import screen
    if sp is None:
        return 0
    c = db.conn()
    lib = c.execute("""SELECT DISTINCT f.sha1, a.vec, f.meta FROM job_files jf JOIN files f ON f.id = jf.file_id
                        JOIN analyses a ON a.sha1 = f.sha1 AND a.model = ? AND a.prep = ? WHERE jf.job_id = ? AND a.vec IS NOT NULL""",
                     (sp, config.PREP_VERSION, job_id)).fetchall()
    cams = [(r['sha1'], r['vec']) for r in lib if (json.loads(r['meta'] or '{}').get('make'))]
    shots = crops_for([r['sha1'] for r in lib], sp)
    if not cams or not shots:
        return 0
    shas = [s for s, _ in cams]
    M = np.stack([np.frombuffer(v, dtype=np.float16).astype(np.float32) for _, v in cams])
    n = 0
    with db.tx() as w:
        for sha, vec in shots.items():
            hit = screen.copy_of(vec, (shas, M))
            w.execute("DELETE FROM attrs WHERE sha1 = ? AND key = 'copy_of'", (sha,))
            if hit and hit[0] != sha:
                attributes.put(sha, 'copy_of', hit[0], extractor='copy_of', ver='1', source='local', privacy=1, conf=round(hit[1], 4),
                               evidence={'cos': round(hit[1], 4), 'why': 'its inner crop matches a camera photo of this library'}, w=w)
                n += 1
    return n


def _takeout_ts(job_id):
    """Takeout photoTakenTime per JSON sidecar path (read once, cached in files.meta)."""
    c = db.conn()
    rows = c.execute("""SELECT f.id, f.path, f.meta FROM job_files jf JOIN files f ON f.id = jf.file_id
                        WHERE jf.job_id = ? AND f.kind = 'sidecar' AND lower(f.name) LIKE '%.json' AND f.meta IS NULL""",
                     (job_id,)).fetchall()
    for r in rows:
        meta = {}
        try:
            if os.path.getsize(paths.to_fs(r['path'])) < 512_000:
                with open(paths.to_fs(r['path']), encoding='utf-8') as f:
                    j = json.load(f)
                ts = ((j.get('photoTakenTime') or {}).get('timestamp')) if isinstance(j, dict) else None
                if ts:
                    meta['tk'] = int(ts)
        except (OSError, ValueError):
            pass
        c.execute('UPDATE files SET meta = ? WHERE id = ?', (json.dumps(meta), r['id']))


def _video_meta(job_id):
    """ContentIdentifier of videos, for pairing Live Photos."""
    rows = db.conn().execute("""SELECT f.id, f.path FROM job_files jf JOIN files f ON f.id = jf.file_id
                                WHERE jf.job_id = ? AND f.kind = 'video' AND f.meta IS NULL""", (job_id,)).fetchall()
    for i in range(0, len(rows), 64):
        chunk = rows[i:i + 64]
        try:
            meta = _exif.meta([r['path'] for r in chunk])
        except Exception:
            meta = {}
        with db.tx() as w:
            for r in chunk:
                w.execute('UPDATE files SET meta = ? WHERE id = ?', (json.dumps(read.compact_meta(meta.get(r['path']))), r['id']))
        if _should_stop(job_id):
            return False
    return True


def _store(job_id, results, metas, counts, sp=None):
    """Write a batch of results and classify the new analyses (space `sp`; None = no vectors)."""
    new_items, new_vecs = [], []
    with db.tx() as w:
        for r in results:
            m = metas.get(r['path'])
            meta_json = json.dumps(read.compact_meta(m)) if m is not None else None
            if 'junk' in r:
                w.execute('UPDATE files SET junk = ?, sha1 = ?, meta = coalesce(?, meta) WHERE id = ?',
                          (r['junk'][:200], r.get('sha1'), meta_json, r['id']))
                counts['small'] += 1
                continue
            if 'error' in r:
                counts['errors'] += 1
                counts['last_error'] = r['error'][:200]
                continue
            w.execute('UPDATE files SET sha1 = ?, meta = coalesce(?, meta, ?) WHERE id = ?', (r['sha1'], meta_json, '{}', r['id']))
            counts['done'] += 1
            counts['bytes_read'] += r.get('bytes', 0)
            if r.get('cached'):
                counts['cached'] += 1
                continue
            a = r['analysis']
            w.execute(
                'INSERT OR REPLACE INTO analyses (sha1, model, prep, width, height, aspect, phash, dhash, sharp, clip_lo, clip_hi, '
                'faces, vec, thumb, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)',
                (r['sha1'], sp or NO_SPACE, config.PREP_VERSION, a['width'], a['height'], a['aspect'], a['phash'], a['dhash'],
                 a['sharp'], a['clip_lo'], a['clip_hi'], json.dumps(a['faces']),
                 a['vec'].astype(np.float16).tobytes() if a['vec'] is not None else None, db.now_ms()),
            )
            if r.get('crop') is not None:
                _store_crop(w, r['sha1'], sp, r['crop'])
            new_vecs.append(a['vec'])
            new_items.append({'sha1': r['sha1'], 'id': r['id'], 'name': os.path.basename(r['path']),
                              'meta': read.compact_meta(m) if m else {}, 'width': a['width'], 'height': a['height'],
                              'faces': a['faces'], 'crop': (r.get('crop') or (None, None))[1]})
    if new_items and MODEL.ready:
        labels = dict(db.conn().execute(
            f'SELECT sha1, category FROM labels WHERE sha1 IN ({",".join("?" * len(new_items))})',
            [it['sha1'] for it in new_items]).fetchall())
        for it in new_items:
            it['label'] = labels.get(it['sha1'])
        preds = MODEL.classify(np.stack(new_vecs) if sp else np.zeros((len(new_items), 1), np.float32), new_items)
        upsert_preds([(it['sha1'], p) for it, p in zip(new_items, preds)])
        for it, p in zip(new_items, preds):
            LIVE.push({'id': it['id'], 'sha1': it['sha1'], 'category': p['category'], 'suggestion': p['suggestion']})
    cached = [r for r in results if r.get('cached')]
    if cached:
        # Cached photos land on the board too, so its live counts stay exact.
        got = dict(db.conn().execute(
            f'SELECT p.sha1, coalesce(l.category, p.category) FROM preds p LEFT JOIN labels l ON l.sha1 = p.sha1 '
            f'WHERE p.sha1 IN ({",".join("?" * len(cached))})', [r['sha1'] for r in cached]).fetchall())
        for r in cached:
            cat = got.get(r['sha1'])
            if cat:
                LIVE.push({'id': r['id'], 'sha1': r['sha1'], 'category': cat, 'suggestion': cat, 'cached': True})
            else:
                LIVE.tick()
    for r in results:
        if ('junk' in r) or ('error' in r):
            LIVE.tick()


def upsert_preds(pairs):
    with db.tx() as w:
        w.executemany(
            'INSERT OR REPLACE INTO preds (sha1, category, suggestion, confidence, margin, source, probs, tags, vlm, version) '
            'VALUES (?, ?, ?, ?, ?, ?, ?, ?, (SELECT vlm FROM preds WHERE sha1 = ?), ?)',
            [(s, p['category'], p['suggestion'], p['confidence'], p['margin'], p['source'], json.dumps(p['probs']),
              json.dumps(p['tags']), s, p['version']) for s, p in pairs])


def _analyze(job, counts):
    LIVE.phase = 'reading'
    if not MODEL.ready or MODEL.stale():
        LIVE.note = 'Loading folder prompts and tag vocabulary'
        MODEL.load()
    sp = MODEL.space
    todo = _todo(job['id'], sp or NO_SPACE)
    small = db.conn().execute(
        """SELECT count(*) FROM job_files jf JOIN files f ON f.id = jf.file_id
           WHERE jf.job_id = ? AND f.kind IN ('image', 'raw') AND f.junk IS NOT NULL""", (job['id'],)).fetchone()[0]
    counts['small'] = small
    counts['done'] = max(0, counts['photos'] - len(todo) - small)
    counts['cached'] = counts['done']
    _save_counts(job['id'], counts)
    if sp is None:
        counts['note'] = 'no image model: rules only (Settings -> Tools)'
    batch_size = 48
    with ThreadPoolExecutor(max_workers=config.READ_THREADS) as pool:
        for i in range(0, len(todo), batch_size):
            chunk = todo[i:i + batch_size]
            need_meta = [r['path'] for r in chunk if r['meta'] is None or r['sha1'] is None]
            try:
                metas = _exif.meta(need_meta) if need_meta else {}
            except Exception:
                metas = {}
            for pth in need_meta:
                metas.setdefault(pth, {})
            results = list(pool.map(lambda r: _process(r, sp), chunk))
            _store(job['id'], results, metas, counts, sp)
            LIVE.note = None
            _save_counts(job['id'], counts)
            _changed(job['id'])
            if _should_stop(job['id']):
                return False
    return True


def reclassify(job_id=None, force=False):
    """Bring preds up to date with the current folders and head (all photos of a job, or all)."""
    if not MODEL.ready or MODEL.stale():
        MODEL.load()
    c = db.conn()
    q = """SELECT DISTINCT f.sha1, f.name, f.meta, a.width, a.height, a.faces, a.vec, l.category AS label
           FROM files f JOIN analyses a ON a.sha1 = f.sha1 AND a.model = ? AND a.prep = ?
           LEFT JOIN preds p ON p.sha1 = f.sha1 LEFT JOIN labels l ON l.sha1 = f.sha1"""
    args = [MODEL.space or NO_SPACE, config.PREP_VERSION]
    where = []
    if job_id is not None:
        q += ' JOIN job_files jf ON jf.file_id = f.id'
        where.append('jf.job_id = ?')
        args.append(job_id)
    if not force:
        where.append('(p.sha1 IS NULL OR p.version != ?)')
        args.append(MODEL.version)
    if where:
        q += ' WHERE ' + ' AND '.join(where)
    rows = c.execute(q, args).fetchall()
    seen = set()
    rows = [r for r in rows if not (r['sha1'] in seen or seen.add(r['sha1']))]
    for i in range(0, len(rows), 2000):
        chunk = rows[i:i + 2000]
        V = np.stack([np.frombuffer(r['vec'], dtype=np.float16).astype(np.float32) for r in chunk]) if MODEL.space \
            else np.zeros((len(chunk), 1), np.float32)
        crops = crops_for([r['sha1'] for r in chunk], MODEL.space) if MODEL.space else {}
        texts = ocr_for([r['sha1'] for r in chunk])
        items = [{'name': r['name'], 'meta': json.loads(r['meta'] or '{}'), 'width': r['width'], 'height': r['height'],
                  'faces': json.loads(r['faces'] or '[]'), 'label': r['label'], 'sha1': r['sha1'], 'crop': crops.get(r['sha1']),
                  'ocr': texts.get(r['sha1'])} for r in chunk]
        preds = MODEL.classify(V, items)
        upsert_preds([(r['sha1'], p) for r, p in zip(chunk, preds)])
    return len(rows)


def _run(job_id):
    job = get_job(job_id)
    LIVE.reset(job_id)
    set_status(job_id, 'scanning', started_at=db.now_ms(), finished_at=None, error=None)
    try:
        ingest_applied()
        counts = _scan(job)
        if counts is None:
            return
        set_status(job_id, 'analyzing')
        _takeout_ts(job_id)
        if not _video_meta(job_id):
            return
        if not _analyze(job, counts):
            return
        LIVE.phase = 'looking at screen captures'
        crops = backfill_crops(job_id, MODEL.space, lambda: _should_stop(job_id))
        if _should_stop(job_id):
            return
        LIVE.phase = 'reading the text in screenshots and scans'
        read_n = backfill_ocr(job_id, lambda: _should_stop(job_id))
        if _should_stop(job_id):
            return
        LIVE.phase = 'classifying'
        reclassify(job_id, force=bool(crops or read_n))
        if read_n:
            # what the text said moved some photos to Receipts & docs or Forwards: read those too, then classify once more
            more = backfill_ocr(job_id, lambda: _should_stop(job_id))
            if more:
                reclassify(job_id, force=True)
        try:
            screen_copies(job_id, MODEL.space)
        except Exception:
            traceback.print_exc()
        _finish(job_id, counts)
        counts['finished'] = True
        _save_counts(job_id, counts)
        set_status(job_id, 'done', finished_at=db.now_ms())
        _after(job_id)
    except Exception as e:
        traceback.print_exc()
        set_status(job_id, 'error', error=f'{type(e).__name__}: {e}'[:500])
    finally:
        LIVE.phase = None
        _changed(job_id)


def _finish(job_id, counts):
    """Before the job reports done (redesign wave 2): events, similar shots and the Clarify questions, timed, so the
    organization moves to Clarify with its questions ready, and Understand shows each step's real duration."""
    from . import board, photo_org, questions
    try:
        LIVE.phase = 'events'
        t = time.time()
        board.invalidate(job_id)
        d = board.data(job_id)
        photo_org.events_for(d)
        counts['events_s'] = round(time.time() - t, 1)
        LIVE.phase = 'similar'
        t = time.time()
        from . import photo_dupes
        photo_dupes.decide(d)
        counts['similar_s'] = round(time.time() - t, 1)
        LIVE.phase = 'questions'
        try:
            photo_org.fill_immich_places(job_id)
        except Exception:
            traceback.print_exc()
        questions.photo_questions(job_id)
    except Exception:
        traceback.print_exc()   # the analysis is done either way; the board builds again on demand


def _after(job_id):
    """After done, in the background: event names from the local model (when it is free), then the vision offer."""
    def run():
        from . import board, photo_org, questions
        try:
            photo_org.name_with_llm(job_id)
            questions.photo_questions(job_id)
        except Exception:
            traceback.print_exc()
        try:
            photo_org.explain_schemes(job_id)
        except Exception:
            traceback.print_exc()
        try:
            m = db.get_meta(f'job.{job_id}.offers', {}) or {}
            if m.get('vision', photo_org.vision_available()):
                d = board.data(job_id)
                if any(p['assigned'] == 'unsure' and not p['vlm'] for p in d.photos):
                    board.VISION.start(job_id)
        except Exception:
            traceback.print_exc()
    threading.Thread(target=run, daemon=True, name=f'photos-after-{job_id}').start()


@jobq.job_type('photos.analyze', resource='gpu')
def _job_body(ctx, spec):
    """The unified job for one photos analysis job (its progress lives in photos.db `jobs`)."""
    jid = spec['job_id']
    j = get_job(jid)
    if not j:
        return {'missing': True}
    if j['status'] in ('paused', 'cancelled'):
        return {'_status': j['status']}
    _ctx.ctx = ctx
    try:
        _run(jid)
    finally:
        _ctx.ctx = None
    st = (get_job(jid) or {}).get('status')
    if st in ('paused', 'cancelled'):
        return {'_status': st}
    if st == 'error':
        return {'_status': 'error', 'error': (get_job(jid) or {}).get('error')}
    if ctx.lost:
        return {'_status': 'paused'}
    return {'status': st}


def start():
    """Jobs interrupted by a restart pick up where they were: queued again, as unified jobs."""
    db.init()
    jobq.init()
    db.conn().execute("UPDATE jobs SET status = 'queued' WHERE status IN ('scanning', 'analyzing')")
    for r in db.conn().execute("SELECT id FROM jobs WHERE status = 'queued'").fetchall():
        _enqueue(r[0])
