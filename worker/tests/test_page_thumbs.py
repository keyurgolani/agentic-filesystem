"""First-page thumbnails for PDF and Word files (Claude-first wave 1, the new UI): drawn and cached by content, never
for protected or sensitive files. Hand-written synthetic files."""
import importlib
import io
import json
import os
import shutil
import sys
import tempfile
import unittest
import zipfile

import numpy as np

TMP = tempfile.mkdtemp(prefix='afs-page-')
SHARE = os.path.join(TMP, 'media')
DATA = os.path.join(TMP, 'data')
os.makedirs(SHARE)
os.makedirs(DATA)
ENV = {'NAS_ROOTS': SHARE, 'AFS_VOLUMES': SHARE, 'DATA_DIR': DATA, 'AFS_TOOLS_DIR': os.path.join(TMP, 'tools')}
SAVED = {k: os.environ.get(k) for k in ENV}
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), '..'))

from afs_worker import config  # noqa: E402
from afs_worker import db  # noqa: E402


def setUpModule():
    os.environ.update(ENV)
    importlib.reload(config)
    old = getattr(db._local, 'conn', None)
    if old is not None:
        old.close()
        db._local.conn = None
    db.init()


def tearDownModule():
    for k, v in SAVED.items():
        if v is None:
            os.environ.pop(k, None)
        else:
            os.environ[k] = v
    importlib.reload(config)
    old = getattr(db._local, 'conn', None)
    if old is not None:
        old.close()
        db._local.conn = None
    shutil.rmtree(TMP, ignore_errors=True)


def sha(n):
    return f'{n:040x}'


def add_file(path, sha1, name=None, meta=None, w=None, h=None, faces=None, category=None, source='zero-shot', conf=0.9, probs=None):
    c = db.conn()
    name = name or os.path.basename(path)
    c.execute('INSERT OR REPLACE INTO files (path, dir, name, kind, size, mtime, sha1, meta, seen_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
              (path, os.path.dirname(path), name, 'image', 100, 0, sha1, json.dumps(meta or {}), db.now_ms()))
    c.execute('INSERT OR REPLACE INTO analyses (sha1, model, prep, width, height, aspect, faces, thumb, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?)',
              (sha1, 'test', 'p', w, h, (w or 1) / (h or 1), json.dumps(faces or []), db.now_ms()))
    if category:
        c.execute('INSERT OR REPLACE INTO preds (sha1, category, suggestion, confidence, margin, source, probs, tags, version) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
                  (sha1, category, category, conf, 0.5, source, json.dumps(probs or {category: conf}), '[]', 'v1'))


def _pdf(text):
    """A one-page PDF with a line of text (hand-written, no library)."""
    stream = f'BT /F1 24 Tf 72 720 Td ({text}) Tj ET'.encode()
    objs = [b'<< /Type /Catalog /Pages 2 0 R >>', b'<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
            b'<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
            b'<< /Length ' + str(len(stream)).encode() + b' >>\nstream\n' + stream + b'\nendstream',
            b'<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>']
    out = io.BytesIO()
    out.write(b'%PDF-1.4\n')
    offs = []
    for i, o in enumerate(objs, 1):
        offs.append(out.tell())
        out.write(f'{i} 0 obj\n'.encode() + o + b'\nendobj\n')
    x = out.tell()
    out.write(f'xref\n0 {len(objs) + 1}\n0000000000 65535 f \n'.encode())
    for o in offs:
        out.write(f'{o:010d} 00000 n \n'.encode())
    out.write(f'trailer\n<< /Size {len(objs) + 1} /Root 1 0 R >>\nstartxref\n{x}\n%%EOF\n'.encode())
    return out.getvalue()


def _docx(paras):
    body = ''.join(f'<w:p><w:r><w:t>{p}</w:t></w:r></w:p>' for p in paras)
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, 'w') as z:
        z.writestr('[Content_Types].xml', '<Types/>')
        z.writestr('word/document.xml', f'<w:document xmlns:w="w"><w:body>{body}</w:body></w:document>')
    return buf.getvalue()


@unittest.skipUnless(shutil.which('pdftoppm') and shutil.which('pdftotext'), 'needs poppler')
class PageThumbs(unittest.TestCase):
    def write(self, name, data):
        fp = os.path.join(SHARE, 'Docs', name)
        os.makedirs(os.path.dirname(fp), exist_ok=True)
        with open(fp, 'wb') as f:
            f.write(data)
        return fp

    def test_a_pdf_and_a_word_file_get_a_first_page_cached_by_content(self):
        from PIL import Image
        from afs_worker.attributes import Item, page_thumb
        fp = self.write('Kitchen quote.pdf', _pdf('Kitchen remodel quote'))
        it = Item.for_path(fp)
        f1, (w, h) = page_thumb.render(it)
        self.assertTrue(os.path.exists(f1) and h > w, 'a portrait page')
        with Image.open(f1) as im:
            self.assertLess(np.asarray(im.convert('L')).min(), 128, 'the text is drawn')
        moved = self.write('Moved quote.pdf', _pdf('Kitchen remodel quote'))
        self.assertEqual(page_thumb.render(Item.for_path(moved))[0], f1, 'same content, same cached page')
        d = self.write('Notes.docx', _docx(['Garden plan', 'Tomatoes along the fence', 'Beans by the shed']))
        f2, (w2, h2) = page_thumb.render(Item.for_path(d))
        self.assertTrue(os.path.exists(f2) and h2 > w2)

    def test_never_for_protected_or_sensitive_files(self):
        from afs_worker.attributes import Item, page_thumb
        p = self.write('Passport scan.pdf', _pdf('Passport'))
        with self.assertRaises(page_thumb.Refused):
            page_thumb.render(Item.for_path(p))
        s = self.write('Lab results.pdf', _pdf('Laboratory report Patient name Reference range'))
        with self.assertRaises(page_thumb.Refused):
            page_thumb.render(Item.for_path(s))
        c = self.write('statement.pdf', _pdf('Statement period March 2024 Account number 000123456789 Closing balance'))
        with self.assertRaises(page_thumb.Refused):
            page_thumb.render(Item.for_path(c))
        k = self.write('server.key', b'not a real key, a protected name')
        with self.assertRaises(page_thumb.Refused):
            page_thumb.render(Item.for_path(k))


if __name__ == '__main__':
    unittest.main()
