"""Local summary jobs: extract a little content, ask a local model (Ollama) for a title and a
few lines, and write kind=summary annotations through the web server.

- Files: text, Markdown and code (the head only), PDF (pdftotext), docx/xlsx/pptx text, images
  (the Photos pipeline: folder and tags), audio and video (metadata only), archives (the
  listing), everything else (type and size only). Content-protected paths are never read; they
  get "Not summarized: looks like a secret".
- Folders: bottom-up, from their children's summaries plus stats (counts by type, size, dates).
- Cached by SHA-1 (or path + size + mtime for metadata-only types) and model, so unchanged files
  are not redone; a job resumes after a restart.
- Checks Ollama's /api/ps before each call and waits while another large model is loaded.
"""
import collections
import datetime as dt
import hashlib
import json
import os
import re
import threading
import time
import traceback

from . import config, db, extractors, paths, providers, web

PROMPT_VERSION = 's3'
MAX_ITEMS = int(os.environ.get('SUMMARY_MAX_ITEMS', '20000'))

SCHEMA = """
CREATE TABLE IF NOT EXISTS summary_jobs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  spec TEXT NOT NULL,            -- JSON {paths, mode, recursive, thread_id, model}
  status TEXT NOT NULL,          -- queued | running | done | error | cancelled
  total INTEGER, done INTEGER NOT NULL DEFAULT 0, cached INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, finished_at INTEGER,
  seconds REAL NOT NULL DEFAULT 0, llm_calls INTEGER NOT NULL DEFAULT 0, error TEXT
);
CREATE TABLE IF NOT EXISTS summary_cache (
  key TEXT NOT NULL, model TEXT NOT NULL, prompt TEXT NOT NULL,
  title TEXT NOT NULL, body TEXT NOT NULL, created_at INTEGER NOT NULL,
  PRIMARY KEY (key, model, prompt)
);
"""

AUDIO_EXT = set('mp3 flac aac m4a m4b ogg oga opus wav wma aiff alac'.split())
META_ONLY = AUDIO_EXT | paths.VIDEO_EXT


def init():
    db.conn().executescript(SCHEMA)


# ------------------------------------------------------------------ talking to the web server

_post_web = web.post


def write_annotations(items):
    if not items:
        return
    body = '\n'.join(json.dumps(a) for a in items).encode()
    _post_web('/api/internal/annotations', body, 'application/x-ndjson')


def progress(thread_id, job_id, text, status=None):
    if not thread_id:
        return
    try:
        _post_web(f'/api/internal/threads/{thread_id}/progress', {'key': f'summary-{job_id}', 'text': text, 'status': status})
    except Exception as e:  # the thread may be gone; the job carries on
        print('progress post failed:', e, flush=True)


# ------------------------------------------------------------------ helpers

def fmt_bytes(n):
    n = float(n or 0)
    for u in ('B', 'KB', 'MB', 'GB', 'TB'):
        if n < 1024 or u == 'TB':
            return f'{n:.0f} {u}' if u == 'B' or n >= 10 else f'{n:.1f} {u}'
        n /= 1024


_EXIF = None


def media_meta(p):
    """Duration, codecs and tags from exiftool (one long-running process), or None without it."""
    global _EXIF
    import shutil
    if not shutil.which('exiftool'):
        return None
    if _EXIF is None:
        from .read import ExifTool
        _EXIF = ExifTool()
    return _EXIF.meta([p], tags=['-Duration', '-VideoCodec', '-CompressorID', '-AudioFormat', '-ImageSize', '-AvgBitrate',
                                 '-Title', '-Artist', '-Album', '-Year'], numeric=False).get(p, {})


SCHEMA_OUT = {
    'type': 'object',
    'properties': {'title': {'type': 'string'}, 'summary': {'type': 'string'}},
    'required': ['title', 'summary'],
}


def ask_model(model, prompt, items=None, send='content'):
    """{title, summary} from the chosen text model through the providers, waiting while the GPU is busy. `items`: what
    the prompt is about (a cloud model only when the gate clears them)."""
    while providers.busy(model):
        time.sleep(30)
    j = providers.complete(prompt, SCHEMA_OUT, model, items=items, send=send)
    title = re.sub(r'\s+', ' ', str(j.get('title', ''))).strip().strip('"').rstrip('.')[:120]
    return title, str(j.get('summary', '')).strip()[:4000]


FILE_PROMPT = """Summarize this file for someone browsing their NAS. Reply with JSON: "title" is one plain line
(at most 70 characters) saying what the file is; "summary" is 1-3 short sentences of Markdown with the
useful specifics (who, what, when, amounts, topics). Do not invent details that are not in the content.

File name: {name} (in a folder called {folder})
Size: {size}; modified {mtime}; read as: {how}
Content (may be cut short):
---
{text}
---"""

FOLDER_PROMPT = """Summarize this folder for someone browsing their NAS. Reply with JSON: "title" is one plain line
(at most 70 characters) saying what the folder holds; "summary" is 2-4 short Markdown lines: what is in it,
the time span, and anything notable. Base it only on the facts below.

Folder name: {path}
Stats: {stats}
Contents (summaries of its items, then other names):
{children}"""


# ------------------------------------------------------------------ jobs

class Runner:
    def __init__(self):
        self.lock = threading.Lock()
        self.wake = threading.Event()
        self.current = None

    def start(self):
        """Queued and interrupted jobs run as unified jobs (jobq type summaries.run)."""
        init()
        db.conn().execute("UPDATE summary_jobs SET status = 'queued' WHERE status = 'running'")
        for r in db.conn().execute("SELECT id FROM summary_jobs WHERE status = 'queued'").fetchall():
            self._enqueue(r[0])

    def _enqueue(self, jid):
        from . import jobq
        return jobq.enqueue('summaries.run', {'id': jid}, dedupe=f'summaries.run:{jid}', created_by='user')

    def run_job(self, ctx, spec):
        jid = spec['id']
        r = db.conn().execute('SELECT status FROM summary_jobs WHERE id = ?', (jid,)).fetchone()
        if not r or r[0] not in ('queued', 'running'):
            return {'status': r[0] if r else 'missing'}
        try:
            self._run(jid)
        except Exception as e:
            traceback.print_exc()
            db.conn().execute("UPDATE summary_jobs SET status = 'error', error = ?, updated_at = ? WHERE id = ?",
                              (f'{type(e).__name__}: {e}'[:400], db.now_ms(), jid))
            return {'_status': 'error'}
        return {'status': (db.conn().execute('SELECT status FROM summary_jobs WHERE id = ?', (jid,)).fetchone() or ['?'])[0]}

    def submit(self, spec):
        for p in spec['paths']:
            paths.normalize(p)
        if spec.get('mode') not in ('selected', 'files', 'folders'):
            raise ValueError('mode must be selected, files or folders')
        spec['model'] = spec.get('model') or config.SUMMARY_MODEL
        if not re.match(r'^[A-Za-z0-9._:/-]{1,80}$', spec['model']) or spec['model'].endswith('cloud'):
            raise ValueError('a local Ollama model name is required')
        now = db.now_ms()
        cur = db.conn().execute('INSERT INTO summary_jobs (spec, status, created_at, updated_at) VALUES (?, ?, ?, ?)',
                                (json.dumps(spec), 'queued', now, now))
        self._enqueue(cur.lastrowid)
        return self.get(cur.lastrowid)

    def get(self, jid):
        r = db.conn().execute('SELECT * FROM summary_jobs WHERE id = ?', (jid,)).fetchone()
        if not r:
            return None
        out = dict(r)
        out['spec'] = json.loads(out['spec'])
        out['model'] = out['spec'].get('model')
        return out

    def list(self):
        return [self.get(r[0]) for r in db.conn().execute('SELECT id FROM summary_jobs ORDER BY id DESC LIMIT 30')]

    def cancel(self, jid):
        db.conn().execute("UPDATE summary_jobs SET status = 'cancelled' WHERE id = ? AND status IN ('queued', 'running')", (jid,))

    def _plan(self, spec):
        """(files, folders) to summarize, folders deepest first."""
        files, folders = [], []

        def walk_dirs(top):
            for d, dirnames, filenames in os.walk(paths.to_fs(top)):
                dirnames[:] = sorted(x for x in dirnames if not paths.skip_dir(x))
                yield paths.from_fs(d), dirnames, sorted(f for f in filenames if not paths.junk_file(f))

        for p in spec['paths']:
            fp = paths.to_fs(p)
            if spec['mode'] == 'selected':
                if os.path.isdir(fp):
                    folders.append(p)
                else:
                    files.append(p)
            elif spec['mode'] == 'files':
                for d, _, fnames in walk_dirs(p):
                    files += [os.path.join(d, f) for f in fnames]
                    if not spec.get('recursive'):
                        break
            else:
                first = True
                for d, dnames, _ in walk_dirs(p):
                    if first:
                        folders += [os.path.join(d, x) for x in dnames]
                        first = False
                        if not spec.get('recursive'):
                            break
                    else:
                        folders += [os.path.join(d, x) for x in dnames]
            if len(files) + len(folders) > MAX_ITEMS:
                break
        folders.sort(key=lambda x: -x.count('/'))
        return files[:MAX_ITEMS], folders[:MAX_ITEMS]

    def _run(self, jid):
        job = self.get(jid)
        spec = job['spec']
        model = spec['model']
        thread = spec.get('thread_id')
        t0 = time.time()
        db.conn().execute("UPDATE summary_jobs SET status = 'running', updated_at = ? WHERE id = ?", (db.now_ms(), jid))
        files, folders = self._plan(spec)
        total = len(files) + len(folders)
        db.conn().execute('UPDATE summary_jobs SET total = ? WHERE id = ?', (total, jid))
        progress(thread, jid, f'Local summaries with `{model}`: 0 of {total} ({len(files)} files, {len(folders)} folders)…', 'working')
        stats = {'done': 0, 'cached': 0, 'llm': 0, 'llm_s': 0.0}
        pending = []
        last = [time.time()]
        file_summaries = {}

        def flush(force=False):
            if pending and (force or len(pending) >= 20):
                write_annotations(pending)
                pending.clear()
            if force or time.time() - last[0] > 4:
                last[0] = time.time()
                db.conn().execute('UPDATE summary_jobs SET done = ?, cached = ?, llm_calls = ?, seconds = ?, updated_at = ? WHERE id = ?',
                                  (stats['done'], stats['cached'], stats['llm'], time.time() - t0, db.now_ms(), jid))
                rate = f"; {stats['llm_s'] / stats['llm']:.1f} s per model call" if stats['llm'] else ''
                progress(thread, jid, f"Local summaries with `{model}`: {stats['done']} of {total} "
                                      f"({stats['cached']} from cache{rate})…")

        def stopped():
            r = db.conn().execute('SELECT status FROM summary_jobs WHERE id = ?', (jid,)).fetchone()
            return r and r[0] == 'cancelled'

        for p in files:
            if stopped():
                return
            title, body = self.summarize_file(p, model, stats)
            file_summaries[p] = title
            pending.append({'path': p, 'kind': 'summary', 'key': 'summary', 'title': title, 'body': body,
                            'author': f'local-model:{model}', 'thread_id': thread})
            stats['done'] += 1
            flush()
        for p in folders:
            if stopped():
                return
            title, body = self.summarize_folder(p, model, stats, file_summaries)
            file_summaries[p] = title
            pending.append({'path': p, 'kind': 'summary', 'key': 'summary', 'title': title, 'body': body,
                            'author': f'local-model:{model}', 'thread_id': thread})
            stats['done'] += 1
            flush()
        flush(force=True)
        secs = time.time() - t0
        db.conn().execute("UPDATE summary_jobs SET status = 'done', finished_at = ?, seconds = ? WHERE id = ?", (db.now_ms(), secs, jid))
        per = f"{stats['llm_s'] / stats['llm']:.1f} s per model call" if stats['llm'] else 'no model calls'
        progress(thread, jid, f"Local summaries done with `{model}`: {total} items in {secs:.0f} s "
                              f"({stats['cached']} from cache, {stats['llm']} model calls, {per}). "
                              f"They show on the rows as summary notes.")

    # ---------------------------------------------------------------- items

    def _cached(self, key, model):
        return db.conn().execute('SELECT title, body FROM summary_cache WHERE key = ? AND model = ? AND prompt = ?',
                                 (key, model, PROMPT_VERSION)).fetchone()

    def _store(self, key, model, title, body):
        db.conn().execute('INSERT OR REPLACE INTO summary_cache (key, model, prompt, title, body, created_at) VALUES (?, ?, ?, ?, ?, ?)',
                          (key, model, PROMPT_VERSION, title, body, db.now_ms()))

    def summarize_file(self, p, model, stats):
        name = os.path.basename(p)
        ext = paths.ext_of(name)
        if paths.content_protected(p):
            return 'Not summarized: looks like a secret', 'The name matches the content-protection rules, so its content was not read.'
        try:
            st = os.stat(paths.to_fs(p))
        except OSError:
            return 'Not summarized: the file is gone', ''
        size, mtime = st.st_size, dt.datetime.fromtimestamp(st.st_mtime).strftime('%Y-%m-%d')
        kind = paths.kind_of(name)
        if kind in ('image', 'raw'):
            return self._image(p, ext, size, mtime, stats)
        if ext in META_ONLY:
            key = f'meta:{p}:{size}:{int(st.st_mtime)}'
            hit = self._cached(key, 'meta')
            if hit:
                stats['cached'] += 1
                return hit['title'], hit['body']
            m = media_meta(p)
            if m is None:
                return f'{ext.upper()} file · {fmt_bytes(size)}', 'Not summarized: needs exiftool for media metadata.'
            parts = [f'{k}: {m[k]}' for k in ('Duration', 'VideoCodec', 'CompressorID', 'AudioFormat', 'ImageSize', 'AvgBitrate',
                                                'Title', 'Artist', 'Album', 'Year') if m.get(k)]
            what = 'Video' if ext in paths.VIDEO_EXT else 'Audio'
            dur = m.get('Duration', '')
            title = f"{what} · {ext.upper()}" + (f' · {dur}' if dur else '') + f' · {fmt_bytes(size)}'
            body = '; '.join(parts) or 'No metadata.'
            self._store(key, 'meta', title, body)
            return title, body
        how, text = 'none', ''
        x = extractors.for_ext(ext)
        if x:
            if size > config.MAX_INPUT_BYTES:
                return f'{ext.upper()} file · {fmt_bytes(size)}', 'Too large to read.'
            with open(paths.to_fs(p), 'rb') as f:
                h = hashlib.sha1()
                for chunk in iter(lambda: f.read(1 << 20), b''):
                    h.update(chunk)
            key = 'sha1:' + h.hexdigest()
            hit = self._cached(key, model)
            if hit:
                stats['cached'] += 1
                return hit['title'], hit['body']
            try:
                how, text = extractors.extract(p)
            except extractors.NeedsTool as e:
                return f'Not summarized: needs {e.tool}', f'Install `{e.tool}` in the worker to read {ext.upper()} files.'
        if not text.strip():
            title = f"{(ext.upper() + ' file') if ext else 'File'} · {fmt_bytes(size)}"
            return title, f'Modified {mtime}. No readable content{" (scanned or empty)" if how != "none" else ""}.'
        t1 = time.time()
        title, body = ask_model(model, FILE_PROMPT.format(name=name, folder=os.path.basename(os.path.dirname(p)), size=fmt_bytes(size),
                                                          mtime=mtime, how=how, text=text.strip()), items=[p])
        stats['llm'] += 1
        stats['llm_s'] += time.time() - t1
        title = title or name
        self._store(key, model, title, body)
        return title, body

    def _image(self, p, ext, size, mtime, stats):
        r = db.conn().execute(
            'SELECT p.category, p.tags FROM files f JOIN preds p ON p.sha1 = f.sha1 WHERE f.path = ?', (p,)).fetchone()
        if r:
            stats['cached'] += 1
            tags = [t[0] for t in json.loads(r['tags'] or '[]')][:4]
            return f"Photo · {r['category'].replace('-', ' ')} · {', '.join(tags[:3])}", f'Tags: {", ".join(tags)}. {fmt_bytes(size)}, modified {mtime}.'
        try:
            from . import read
            from .model import MODEL
            data, sha1 = read.read_file(p, config.MAX_INPUT_BYTES)
            a = read.analyze(p, data, paths.kind_of(os.path.basename(p)))
            vec, faces = providers.embed_image(a['jpeg'])
            if not MODEL.ready:
                MODEL.load()
            pred = MODEL.classify(vec[None, :], [{'name': os.path.basename(p), 'meta': {}, 'width': a['width'], 'height': a['height'], 'faces': faces}])[0]
            tags = [t[0] for t in pred['tags']][:4]
            folder = next((c['name'] for c in MODEL.categories if c['key'] == pred['suggestion']), pred['suggestion'])
            return f"Photo · {folder} · {', '.join(tags[:3])}", f"{a['width']}×{a['height']}, {len(faces)} face(s). Tags: {', '.join(tags)}. {fmt_bytes(size)}, modified {mtime}."
        except Exception as e:
            return f'{ext.upper()} image · {fmt_bytes(size)}', f'Could not read it ({type(e).__name__}).'

    def summarize_folder(self, p, model, stats, known):
        """Bottom-up: child summaries (this job's, or existing notes) plus stats over the subtree."""
        counts = collections.Counter()
        size = 0
        newest = oldest = None
        n_files = 0
        for d, dirnames, filenames in os.walk(paths.to_fs(p)):
            dirnames[:] = [x for x in dirnames if not paths.skip_dir(x)]
            for f in filenames:
                if paths.junk_file(f):
                    continue
                try:
                    st = os.lstat(os.path.join(d, f))
                except OSError:
                    continue
                n_files += 1
                size += st.st_size
                counts[paths.kind_of(f) if paths.kind_of(f) != 'other' else (paths.ext_of(f) or 'other')] += 1
                newest = st.st_mtime if newest is None else max(newest, st.st_mtime)
                oldest = st.st_mtime if oldest is None else min(oldest, st.st_mtime)
            if n_files > 200_000:
                break
        span = ''
        if newest:
            a, b = dt.datetime.fromtimestamp(oldest).year, dt.datetime.fromtimestamp(newest).year
            span = f'{a}' if a == b else f'{a}–{b}'
        top = ', '.join(f'{n} {k}' for k, n in counts.most_common(6))
        stat_line = f'{n_files} files, {fmt_bytes(size)}' + (f', {span}' if span else '') + (f'; {top}' if top else '')
        try:
            children = sorted(os.listdir(paths.to_fs(p)))
        except OSError:
            children = []
        lines, others, summarized = [], [], []
        for c in children:
            if paths.junk_file(c) or paths.skip_dir(c):
                continue
            cp = os.path.join(p, c)
            s = known.get(cp)
            if s:
                lines.append(f'- {c}: {s}')
                summarized.append(cp)
            else:
                others.append(c)
        if not children:
            return 'Empty folder', 'Nothing inside.'
        key = 'folder:' + hashlib.sha1((stat_line + '\n'.join(lines) + '\n'.join(others[:120])).encode()).hexdigest()
        hit = self._cached(key, model)
        if hit:
            stats['cached'] += 1
            return hit['title'], hit['body'] + f'\n\n_{stat_line}_'
        if paths.content_protected(p):
            return f'{n_files} files · {fmt_bytes(size)}', f'Not summarized: looks private. {stat_line}.'
        text = '\n'.join(lines[:80]) + ('\nOther items: ' + ', '.join(others[:120]) if others else '')
        # What the prompt holds: the folder's and the other items' names, and the summaries of the first 80 children.
        about = [(p, 'names')] + [(cp, 'content') for cp in summarized[:80]] + [(os.path.join(p, c), 'names') for c in others[:120]]
        t1 = time.time()
        title, body = ask_model(model, FOLDER_PROMPT.format(path=os.path.basename(p), stats=stat_line, children=text), items=about)
        stats['llm'] += 1
        stats['llm_s'] += time.time() - t1
        title = title or os.path.basename(p)
        self._store(key, model, title, body)
        return title, body + f'\n\n_{stat_line}_'


RUNNER = Runner()


def _register():
    from . import jobq
    jobq.job_type('summaries.run', resource='gpu')(lambda ctx, spec: RUNNER.run_job(ctx, spec))


_register()
