"""Document understanding and OCR (Claude-first wave 3, WP-C4): the OCR numbers and the screen check's cues, the document
branch (types, entities and their canonical names, tax years, statement periods, school years, whose record), scans read
by OCR in the read path and in the sensitive tier (a fake OCR provider: no model needed), the pinned OCR entries, and the
heads trained on labels (WP-C8). Synthetic text and test identifiers only."""
import hashlib
import importlib
import json
import os
import shutil
import sys
import tempfile
import unittest
from unittest import mock

import numpy as np

TMP = tempfile.mkdtemp(prefix='afs-docs-')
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


def reading(lines):
    """A fake OCR reading: [(text, conf, box)]."""
    return {'lines': [{'text': t, 'conf': c, 'box': list(b)} for t, c, b in lines], 'w': 1000, 'h': 2000, 'ms': 1.0, 'model': 'fake'}


def scanned_pdf(path):
    """A one-page PDF with no text layer (a scan)."""
    os.makedirs(os.path.dirname(path), exist_ok=True)
    body = b'%PDF-1.4\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj\n' \
           b'3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >> endobj\ntrailer << /Root 1 0 R >>\n%%EOF\n'
    with open(path, 'wb') as f:
        f.write(body)


class OcrNumbers(unittest.TestCase):
    def test_features_are_numbers_only(self):
        from afs_worker.attributes import ocr
        r = reading([('10:42', 0.99, (0.05, 0.01, 0.15, 0.03)), ('Reply to Maya', 0.97, (0.1, 0.2, 0.6, 0.23)),
                     ('Total $1,880.00', 0.95, (0.1, 0.3, 0.7, 0.33)), ('???', 0.3, (0.1, 0.4, 0.9, 0.5))])
        f = ocr.features(r)
        self.assertEqual(f['lines'], 4)
        self.assertEqual(f['status_time'], 1)
        self.assertEqual(f['cues']['chat'], 1)
        self.assertGreaterEqual(f['cues']['money'], 1)
        self.assertAlmostEqual(f['low_conf_share'], 0.25)
        self.assertNotIn('text', json.dumps(f).lower().replace('"', ' ').split())
        for v in f.values():
            self.assertIsInstance(v, (int, float, dict))

    def test_cues_and_vote(self):
        from afs_worker import classify
        keys = ['screenshots', 'memes', 'docs', 'family']
        forward = {'lines': 60, 'ratio': 0.5, 'conf': 0.6, 'low_conf_share': 0.8, 'cues': {'money': 0, 'doc': 0, 'ui': 0}}
        z = classify.ocr_adjust(keys, forward)
        self.assertGreaterEqual(z[keys.index('memes')], 1.5)
        self.assertEqual(classify.ocr_vote(forward), 'memes')
        screen = {'lines': 40, 'ratio': 0.2, 'conf': 0.96, 'low_conf_share': 0.05, 'cues': {'ui': 6, 'doc': 4}}
        self.assertEqual(classify.ocr_vote(screen), 'screenshots')
        self.assertEqual(classify.ocr_adjust(keys, screen)[keys.index('docs')], 0.0)   # app words: not a paper document
        self.assertEqual(classify.ocr_vote({'lines': 2, 'ratio': 0.01, 'conf': 0.9, 'low_conf_share': 0.0}), 'family')
        self.assertIsNone(classify.ocr_adjust(keys, None))

    def test_disagreement_goes_to_review(self):
        from afs_worker.attributes import subject
        pred = {'category': 'screenshots', 'confidence': 0.99, 'margin': 0.98, 'source': 'screen', 'probs': {'screenshots': 0.99, 'memes': 0.01}}
        self.assertEqual(subject.band_of(pred, 'screenshot'), 'auto')
        forward = {'lines': 60, 'ratio': 0.5, 'conf': 0.6, 'low_conf_share': 0.8}
        self.assertEqual(subject.band_of(pred, 'screenshot', forward), 'review')
        photo = {'lines': 1, 'ratio': 0.0, 'conf': 0.9, 'low_conf_share': 0.0}
        p2 = {'category': 'selfies', 'confidence': 0.99, 'margin': 0.9, 'source': 'screen', 'probs': {'selfies': 0.99, 'screenshots': 0.0}}
        self.assertEqual(subject.band_of(p2, 'screenshot', photo), 'auto')   # a selfie is a photo: the vote agrees


class DocumentBranch(unittest.TestCase):
    def test_statement(self):
        from afs_worker.attributes import docs
        u = docs.understand('JPMORGAN CHASE BANK, N.A.\nStatement period 03/01/2024 - 03/31/2024\nAccount number: 1030012345678\n'
                            'Closing balance 1,630.10', 'Chase_statement.pdf')
        self.assertEqual((u['doc_type'], u['domain'], u['entity'], u['entity_kind']), ('finance.statement', 'Finance', 'Chase', 'bank'))
        self.assertEqual(u['entity_raw'], 'JPMORGAN CHASE BANK, N.A')
        self.assertEqual(u['period']['value'], '2024-03')
        self.assertEqual(u['suggested_name'], '2024-03-31 Statement - Chase.pdf')   # the day the period ends
        self.assertEqual(u['identifiers'], 1)
        self.assertNotIn('1030012345678', json.dumps(u))

    def test_tax_form_files_by_tax_year(self):
        from afs_worker.attributes import docs
        u = docs.understand('Form W-2 Wage and Tax Statement 2023\nEmployee SSN 078-05-1120\nEmployer Acme Corp\nIssued 01/15/2024', 'W2.pdf')
        self.assertEqual((u['doc_type'], u['entity'], u['entity_kind']), ('tax.form', 'Acme', 'employer'))
        self.assertEqual(u['period']['kind'], 'tax_year')
        self.assertEqual(u['period']['value'], '2023')
        self.assertEqual(u['suggested_name'], '2023 W-2 - Acme.pdf')   # the tax year, not the day it was issued
        # Issued in January without a printed year: the year before
        u = docs.understand('Form 1099-INT\nPayer Ally Bank\nDate 01/28/2025', '1099.pdf')
        self.assertEqual(u['period']['value'], '2024')
        # India: assessment year 2024-25 is the income of 2023-24
        u = docs.understand('Income Tax Return acknowledgement\nAssessment Year 2024-25', 'itr.pdf')
        self.assertEqual(u['period']['value'], '2023–24')

    def test_whose_record(self):
        from afs_worker.attributes import docs
        u = docs.understand('Laboratory report\nPatient name: Maya Rivera\nKaiser Permanente\nDate of service 2024-02-11', 'lab.pdf')
        self.assertEqual(u['subject_person'], {'name': 'Maya Rivera', 'role': 'patient'})
        self.assertEqual(u['entity'], 'Kaiser Permanente')
        u = docs.understand('Springfield Elementary School\nReport card 2024-25\nStudent: Sam Rivera  Grade 5', 'rc.pdf')
        self.assertEqual(u['period']['value'], '2024–25 Grade 5')
        self.assertEqual(u['entity_kind'], 'school')
        self.assertEqual(u['subject_person']['name'], 'Sam Rivera')
        u = docs.understand('SPECIMEN\nPASSPORT\nSurname RIVERA\nGiven names ALEX\nNationality USA', 'p.pdf')
        self.assertEqual((u['doc_type'], u['subject_person']['name']), ('identity.passport', 'Alex Rivera'))
        self.assertEqual(u['suggested_name'], 'Passport.pdf')   # no date (an identity document's first date is a birth date); never a number

    def test_canonical_names(self):
        from afs_worker.attributes import docs
        self.assertEqual(docs.canonical('JPMORGAN CHASE BANK, N.A.'), 'Chase')
        self.assertEqual(docs.canonical('ACME INC'), 'Acme')
        self.assertEqual(docs.canonical('Home Builders Supply LLC'), 'Home Builders Supply')

    def test_entity_spans_redact_keyed_ids(self):
        from afs_worker.attributes import docs, redact
        text = 'Member ID: XK4471902 and Student ID 20231187'
        out, spans = redact.redact(text, ner=docs.entity_spans)
        self.assertNotIn('XK4471902', out)
        self.assertNotIn('20231187', out)


class ScansReadByOcr(unittest.TestCase):
    def setUp(self):
        from afs_worker import providers
        self.p = [mock.patch.object(providers, 'ocr_model', lambda: 'fake')]
        for p in self.p:
            p.start()

    def tearDown(self):
        for p in self.p:
            p.stop()

    def _pdf(self, name):
        p = os.path.join(SHARE, 'Scans', name)
        scanned_pdf(p)
        with open(p, 'ab') as f:   # a distinct file (and SHA-1) per test
            f.write(name.encode())
        return p

    def test_receipt_scan_is_personal_and_readable(self):
        from afs_worker import extractors
        from afs_worker.attributes import Item, ocr, sensitivity
        p = self._pdf('scan0001.pdf')
        r = reading([('Home Builders Supply', 0.98, (0.1, 0.05, 0.6, 0.08)), ('Receipt  Total 1,880.00', 0.97, (0.1, 0.2, 0.6, 0.23))])
        with mock.patch.object(ocr, 'read_pdf', lambda path, pages=2: {**r, 'pages': 1}):
            how, text = extractors.extract(p)
            self.assertEqual(how, 'ocr')
            self.assertIn('Receipt', text)
            t = sensitivity.of(Item.for_path(p))
        self.assertEqual(t['tier'], 'personal')

    def test_passport_scan_stays_sensitive(self):
        from afs_worker.attributes import Item, ocr, sensitivity
        p = self._pdf('scan0002.pdf')
        r = reading([('PASSPORT', 0.99, (0.1, 0.05, 0.6, 0.08)), ('Surname RIVERA Given names ALEX Nationality USA', 0.95, (0.1, 0.2, 0.9, 0.23))])
        with mock.patch.object(ocr, 'read_pdf', lambda path, pages=2: {**r, 'pages': 1}):
            t = sensitivity.of(Item.for_path(p))
        self.assertEqual(t['tier'], 'sensitive')

    def test_without_the_model_a_scan_is_sensitive(self):
        from afs_worker import providers
        from afs_worker.attributes import Item, sensitivity
        p = self._pdf('scan0003.pdf')
        with mock.patch.object(providers, 'ocr_model', lambda: None):
            t = sensitivity.of(Item.for_path(p))
        self.assertEqual(t['tier'], 'sensitive')
        self.assertTrue(any('no readable text' in w for w in t['why']))

    def test_unreadable_script_stays_sensitive(self):
        from afs_worker.attributes import Item, ocr, sensitivity
        p = self._pdf('scan0004.pdf')
        r = reading([('????', 0.3, (0.1, 0.05 + i * 0.05, 0.9, 0.09 + i * 0.05)) for i in range(8)])
        with mock.patch.object(ocr, 'read_pdf', lambda path, pages=2: {**r, 'pages': 1}):
            t = sensitivity.of(Item.for_path(p))
        self.assertEqual(t['tier'], 'sensitive')

    def test_document_facets_from_ocr(self):
        from afs_worker.attributes import Item, best, ensure, ocr
        p = self._pdf('scan0005.pdf')
        r = reading([('Form W-2 Wage and Tax Statement 2022', 0.98, (0.1, 0.05, 0.9, 0.08)), ('Employer Acme Corp', 0.97, (0.1, 0.2, 0.6, 0.23))])
        with mock.patch.object(ocr, 'read_pdf', lambda path, pages=2: {**r, 'pages': 1}):
            it = Item.for_path(p)
            ensure(it, max_cost='C3', only=('ocr', 'docs'))
        self.assertEqual(best(it.sha1, 'doc_type')['value'], 'tax.form')
        self.assertEqual(best(it.sha1, 'period')['value']['value'], '2022')
        self.assertEqual(best(it.sha1, 'entity')['value'], 'Acme')
        m = db.conn().execute("SELECT count(*) FROM mentions WHERE sha1 = ? AND extractor = 'docs'", (it.sha1,)).fetchone()[0]
        self.assertGreater(m, 0)


class Manifest(unittest.TestCase):
    def test_ocr_entries_are_pinned(self):
        from afs_worker.tools import manifests as M
        ids = {m['id']: m for m in M.models()}
        for e in ('ppocr-v5-server', 'ppocr-mobile'):
            m = ids[e]
            self.assertEqual(m['unlocks'], ['ocr.recognize'])
            self.assertRegex(m['revision'], r'^[0-9a-f]{40}$')
            roles = {f['role'] for f in m['files']}
            self.assertTrue({'detector', 'recogniser', 'dict'} <= roles)
            for f in m['files']:
                self.assertRegex(f['sha256'], r'^[0-9a-f]{64}$')
                self.assertGreater(f['size'], 0)
        self.assertEqual(M.recommendations('ocr.recognize', cuda=False)[0], 'ppocr-mobile')
        self.assertEqual(M.recommendations('ocr.recognize', cuda=True)[0], 'ppocr-v5-server')

    def test_provider_without_models(self):
        from afs_worker.providers import ppocr
        p = ppocr.PPOCR()
        with mock.patch.object(ppocr, '_installed', lambda e: None):
            self.assertFalse(p.probe()['ok'])
            self.assertEqual(p.capabilities(), [])

    def test_ctc_and_quads(self):
        from afs_worker.providers import ppocr
        m = ppocr._Model.__new__(ppocr._Model)
        m.table = ['', 'a', 'b', ' ']
        probs = np.array([[0, 1, 0, 0], [0, 1, 0, 0], [1, 0, 0, 0], [0, 1, 0, 0], [0, 0, 0, 1], [0, 0, 1, 0]], np.float32)
        self.assertEqual(m._ctc(probs)[0], 'aa b')
        q = ppocr._order(np.array([[10, 0], [10, 5], [0, 5], [0, 0]], np.float32))
        self.assertEqual(q.tolist(), [[0, 0], [10, 0], [10, 5], [0, 5]])


class Heads(unittest.TestCase):
    def test_owner_wins_and_holdout_is_stable(self):
        from afs_worker.attributes import heads, set_label
        s1 = hashlib.sha1(b'a').hexdigest()
        set_label(s1, 'doc_type', 'finance.receipt', source='agent')
        set_label(s1, 'doc_type', 'finance.invoice', source='owner')
        self.assertEqual(heads.labels('doc_type')[s1], ('finance.invoice', 'owner'))
        lab = {hashlib.sha1(str(i).encode()).hexdigest(): ('x', 'agent') for i in range(400)}
        tr, ho = heads.split(lab)
        self.assertTrue(60 <= len(ho) <= 100)
        self.assertEqual(heads.split(lab)[1].keys(), ho.keys())
        owner = {k: (v, 'owner') for k, (v, _) in lab.items()}
        self.assertEqual(len(heads.split(owner)[1]), 0)

    def test_doc_type_head_learns_and_reports(self):
        from afs_worker.attributes import heads
        rng = np.random.default_rng(1)
        words = {'work.timesheet': 'hours worked shift supervisor approved timesheet week', 'home.utility': 'meter kwh tariff units usage supply',
                 'finance.quote': 'quotation valid until estimate labour materials'}
        rows = []
        for i in range(120):
            t = list(words)[i % 3]
            txt = ' '.join(rng.choice(words[t].split(), 12)) + f' item {i}'
            rows.append((hashlib.sha1(f'd{i}'.encode()).hexdigest(), heads.text_features(txt), t, 'agent'))
        rep = heads.train('doc_type', heads.DOC_SPACE, rows)
        self.assertGreater(rep['cv_accuracy'], 0.9)
        self.assertIsNotNone(rep['holdout'])
        f = heads.doc_type_head()
        self.assertEqual(f('meter kwh tariff units usage supply meter kwh tariff units usage supply')[0], 'home.utility')

    def test_head_inactive_when_not_better(self):
        from afs_worker.attributes import heads
        rows, base = [], {}
        rng = np.random.default_rng(2)
        for i in range(60):
            v = 'screenshots' if i % 2 else 'memes'
            s = hashlib.sha1(f's{i}'.encode()).hexdigest()
            rows.append((s, rng.normal(size=8).astype(np.float32), v, 'owner'))   # features carry nothing
            base[s] = v                                                              # the screen check was right on all
        rep = heads.train('category', 'screen:test:v1', rows, target=0.99, baseline=base)
        self.assertFalse(rep['active'])


if __name__ == '__main__':
    unittest.main()
