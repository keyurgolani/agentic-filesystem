"""The sensitive tier and redaction (Claude-first wave 1, WP-C3): folders and names, first-page text, unreadable
documents counted as sensitive, every planted identifier caught (test ranges only). Synthetic text only."""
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

TMP = tempfile.mkdtemp(prefix='afs-sens-')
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


class Sensitivity(unittest.TestCase):
    def test_paths(self):
        from afs_worker.attributes import sensitivity as S
        self.assertTrue(S.path_reasons(os.path.join(SHARE, 'Documents', 'Immigration', 'scan.pdf'))[0])
        self.assertTrue(S.path_reasons(os.path.join(SHARE, 'Docs', 'Passport renewal.pdf'))[0])
        self.assertFalse(S.path_reasons(os.path.join(SHARE, 'Docs', 'W2_2023.pdf'))[0])
        self.assertFalse(S.path_reasons(os.path.join(SHARE, 'Movies', 'The Visa Interview (2019).mkv'))[0], 'media titles are exempt')
        why, lo = S.path_reasons(os.path.join(SHARE, 'adult', 'x', 'IMG_1.JPG'))
        self.assertTrue(lo and why)

    def test_content(self):
        from afs_worker.attributes import sensitivity as S
        self.assertTrue(S.content_reading('UNITED STATES PASSPORT\nSurname RIVERA\nGiven names ALEX\nNationality USA')['sensitive'])
        self.assertTrue(S.content_reading('Laboratory report\nPatient name: Maya Rivera\nReference range 3.5-5.0')['sensitive'])
        self.assertTrue(S.content_reading('Chase\nStatement period 03/01/2024 - 03/31/2024\nAccount number 000123456789')['sensitive'])
        w2 = S.content_reading('Form W-2 Wage and Tax Statement 2023\nEmployee SSN 078-05-1120\nEmployer Acme Corp')
        self.assertEqual((w2['doc_type'], w2['sensitive']), ('tax.form', False), 'a W-2 is personal; its SSN is redacted, not a reason to hide it')
        self.assertFalse(S.content_reading('Kitchen remodel quote\nCabinets 12 x 400 = 4,800')['sensitive'])

    def test_unreadable_documents_count_as_sensitive(self):
        from afs_worker.attributes import Item, sensitivity as S
        fp = os.path.join(SHARE, 'scan0001.pdf')
        with open(fp, 'wb') as f:
            f.write(b'%PDF-1.4\n%%EOF\n')
        self.assertEqual(S.of(Item(path=fp))['tier'], 'sensitive')


class Redaction(unittest.TestCase):
    def test_every_planted_identifier_is_caught(self):
        from afs_worker.attributes import redact as R
        aad = '23456789012'
        aad += R.verhoeff_digit(aad)
        planted = {
            'card': '4111 1111 1111 1111', 'card2': '5555-5555-5555-4444', 'amex': '378282246310005',
            'iban': 'GB82 WEST 1234 5698 7654 32', 'ssn': '078-05-1120', 'aadhaar': f'{aad[:4]} {aad[4:8]} {aad[8:]}', 'pan': 'ABCPE1234F',
            'account': 'Account number: 000123456789', 'policy': 'Policy No. HX-55512-90', 'passport': 'Passport no. X12345678',
            'routing': 'Routing number 011000015', 'email': 'alex.rivera@example.com', 'phone': '(555) 010-4477',
        }
        text = '\n'.join(f'{k}: {v}' for k, v in planted.items()) + '\nAddress: 1428 Elm Street, Springfield'
        red, spans = R.redact(text)
        for k, v in planted.items():
            raw = v.split(': ')[-1].split('. ')[-1].replace('Routing number ', '')
            self.assertNotIn(raw, red, f'{k} leaked')
        self.assertIn('[CARD …1111]', red)
        self.assertIn('[ACCOUNT …6789]', red)
        self.assertIn('[EMAIL]', red)
        self.assertIn('[PHONE]', red)
        self.assertIn('[ADDRESS]', red)
        self.assertEqual(R.leaks(red), [], 'nothing left for the identifier-leak gate')
        self.assertTrue(R.luhn_ok('4111111111111111') and not R.luhn_ok('4111111111111112'))
        self.assertTrue(R.verhoeff_ok(aad) and not R.verhoeff_ok(aad[:-1] + str((int(aad[-1]) + 1) % 10)))
        self.assertTrue(R.iban_ok('GB82WEST12345698765432'))
        for m in R.mentions(spans):
            self.assertNotIn('4111111111111111', m['text_norm'], 'mentions keep a hash and the last four only')

    def test_ordinary_numbers_stay(self):
        from afs_worker.attributes import redact as R
        red, _ = R.redact('Invoice total 1,234.56 on 2024-03-15; 12 cabinets; order of 3 items')
        self.assertIn('1,234.56', red)
        self.assertIn('2024-03-15', red)


if __name__ == '__main__':
    unittest.main()
