"""An item as the extractors see it: its content hash, where it is now, and what the worker already read about it."""
import json
import os

from .. import db, paths

DOC_EXT = set('pdf doc docx odt rtf pages txt md epub xls xlsx csv ods numbers tsv ppt pptx odp key eml msg'.split())
CODE_EXT = set('py js mjs ts tsx jsx go rs java kt c h cc cpp hpp cs rb php sh sql lua swift dart vue svelte'.split())
ARCHIVE_EXT = set('zip 7z rar tar tgz gz bz2 xz'.split())
SOFTWARE_EXT = set('dmg pkg exe msi deb rpm apk appimage'.split())
AUDIO_EXT = set('mp3 flac m4a m4b aac ogg opus wav'.split())


def family_of(name):
    """photo-like, document, media, software, code, archive, data or other (ATTRIBUTES.md §7: family)."""
    e = paths.ext_of(name)
    k = paths.kind_of(name)
    if k in ('image', 'raw'):
        return 'image'
    if k == 'video' or e in AUDIO_EXT:
        return 'media'
    if e in DOC_EXT:
        return 'document'
    if e in CODE_EXT:
        return 'code'
    if e in ARCHIVE_EXT:
        return 'archive'
    if e in SOFTWARE_EXT:
        return 'software'
    if e in ('json', 'sqlite', 'db', 'parquet'):
        return 'data'
    return 'other'


class Item:
    """sha1, path (where it is now, if known), name, ext, family, meta (compact EXIF), width, height, faces, pred."""

    def __init__(self, sha1=None, path=None, name=None, meta=None, width=None, height=None, faces=None, pred=None, file_id=None, size=None):
        self.sha1 = sha1
        self.path = path
        self.name = name or (os.path.basename(path) if path else '')
        self.ext = paths.ext_of(self.name)
        self.family = family_of(self.name)
        self.meta = meta or {}
        self.width, self.height = width, height
        self.faces = faces or []
        self.pred = pred
        self.file_id = file_id
        self.size = size
        self._protected = None

    @property
    def protected(self):
        if self._protected is None:
            self._protected = bool(self.path) and paths.content_protected(self.path)
        return self._protected

    def fs_path(self):
        return paths.to_fs(self.path) if self.path else None

    def public(self):
        return {'sha1': self.sha1, 'path': self.path, 'name': self.name, 'family': self.family, 'id': self.file_id,
                'size': self.size, 'width': self.width, 'height': self.height, 'protected': self.protected}

    @classmethod
    def from_row(cls, r):
        """From a files row joined (optionally) with analyses and preds columns."""
        d = dict(r)
        meta = d.get('meta')
        faces = d.get('faces')
        pred = None
        if d.get('category') is not None:
            pred = {'category': d['category'], 'suggestion': d.get('suggestion'), 'confidence': d.get('confidence'), 'margin': d.get('margin'),
                    'source': d.get('psource') or d.get('source'), 'probs': json.loads(d['probs']) if d.get('probs') else {}}
        return cls(sha1=d.get('sha1'), path=d.get('path'), name=d.get('name'), meta=json.loads(meta) if isinstance(meta, str) else meta,
                   width=d.get('width'), height=d.get('height'), faces=json.loads(faces) if isinstance(faces, str) else faces, pred=pred,
                   file_id=d.get('id'), size=d.get('size'))

    @classmethod
    def lookup(cls, path=None, sha1=None, file_id=None):
        """The worker's newest knowledge of an item, by path, SHA-1 or file id (None when it has never seen it)."""
        q = ('SELECT f.id, f.path, f.name, f.size, f.meta, f.sha1, a.width, a.height, a.faces, p.category, p.suggestion, p.confidence, '
             'p.margin, p.source AS psource, p.probs FROM files f LEFT JOIN analyses a ON a.sha1 = f.sha1 '
             'LEFT JOIN preds p ON p.sha1 = f.sha1 WHERE ')
        if file_id is not None:
            r = db.conn().execute(q + 'f.id = ? LIMIT 1', (int(file_id),)).fetchone()
        elif path:
            r = db.conn().execute(q + 'f.path = ? LIMIT 1', (path,)).fetchone()
        elif sha1:
            r = db.conn().execute(q + 'f.sha1 = ? ORDER BY f.seen_at DESC LIMIT 1', (sha1,)).fetchone()
        else:
            raise ValueError('a path, a SHA-1 or a file id')
        if r:
            return cls.from_row(r)
        if sha1:
            a = db.conn().execute('SELECT width, height, faces FROM analyses WHERE sha1 = ? LIMIT 1', (sha1,)).fetchone()
            return cls(sha1=sha1, width=a['width'] if a else None, height=a['height'] if a else None,
                       faces=json.loads(a['faces'] or '[]') if a else None)
        return cls(path=path) if path else None

    @classmethod
    def for_path(cls, path, hash_cap=2 * 1024 ** 3):
        """An item for a path on a volume: the worker's photo knowledge when it has some, else its SHA-1 from the hash
        cache (path, size, mtime) or by hashing it now (never a protected file; up to hash_cap bytes)."""
        it = cls.lookup(path=path)
        try:
            st = os.stat(paths.to_fs(path))
        except OSError:
            return it
        if it and it.sha1:
            r = db.conn().execute('SELECT size, mtime FROM files WHERE path = ?', (path,)).fetchone()
            if r and r['size'] == st.st_size and abs(int(r['mtime']) - int(st.st_mtime * 1000)) < 2000:
                return it
        it = cls(path=path, size=st.st_size)
        if it.protected or not os.path.isfile(paths.to_fs(path)):
            return it
        from .. import files_org
        db.conn().execute('CREATE TABLE IF NOT EXISTS hash_cache (path TEXT PRIMARY KEY, size INTEGER NOT NULL, mtime INTEGER NOT NULL, sha1 TEXT NOT NULL)')
        it.sha1 = files_org.sha1_of({'path': path, 'size': st.st_size, 'mtime': st.st_mtime}, {'left': hash_cap, 'used': 0})
        if it.sha1:
            known = cls.lookup(sha1=it.sha1)
            if known and known.width:
                it.width, it.height, it.faces = known.width, known.height, known.faces
            if known and known.pred:
                it.pred = known.pred
        return it
