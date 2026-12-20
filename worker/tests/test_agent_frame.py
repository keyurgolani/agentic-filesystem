"""The sampling frame and the read-only agent tools (Claude-first wave 2, WP-C5) on the synthetic household (the benchmark's
generator): the frame lists items by family and stratum, units are one item, protected and Local only items are never
listed; a profile sample holds no sensitive item and gives every member an id; afs read is refused below Samples, for
protected, Local only and sensitive items (sensitive at Deep as redacted text) and outside the organization's folders,
and its card holds no identifier; a 48-image batch sheet stays under 2,200 image tokens and grey-tiles sensitive photos;
the preview is what an agent would get. Synthetic items only."""
import importlib
import os
import shutil
import sys
import tempfile
import unittest

TMP = tempfile.mkdtemp(prefix='afs-frame-')
SHARE = os.path.join(TMP, 'media')
DATA = os.path.join(TMP, 'data')
os.makedirs(SHARE)
os.makedirs(DATA)
ENV = {'NAS_ROOTS': SHARE, 'AFS_VOLUMES': SHARE, 'DATA_DIR': DATA, 'AFS_TOOLS_DIR': os.path.join(TMP, 'tools')}
SAVED = {k: os.environ.get(k) for k in ENV}
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), '..'))

from afs_worker import config  # noqa: E402
from afs_worker import db  # noqa: E402

ORG = 'o0123456789ab'
GOLD = []


def setUpModule():
    os.environ.update(ENV)
    importlib.reload(config)
    old = getattr(db._local, 'conn', None)
    if old is not None:
        old.close()
        db._local.conn = None
    import contextlib
    import io
    with contextlib.redirect_stdout(io.StringIO()):
        db.init()
    from tests.bench import generate
    GOLD.extend(generate.generate(SHARE))
    # a code project (a unit: one item, never entered) and more photos for a full sheet
    proj = os.path.join(SHARE, 'Backup', 'projects', 'budget-app')
    os.makedirs(os.path.join(proj, '.git'))
    os.makedirs(os.path.join(proj, 'src'))
    with open(os.path.join(proj, 'package.json'), 'w') as f:
        f.write('{"name": "budget-app"}')
    with open(os.path.join(proj, 'src', 'index.js'), 'w') as f:
        f.write('console.log(1)\n')
    from PIL import Image
    os.makedirs(os.path.join(SHARE, 'Phone', 'more'))
    for i in range(40):
        Image.new('RGB', (640, 480), (i * 5 % 255, 120, 200)).save(os.path.join(SHARE, 'Phone', 'more', f'IMG_{5000 + i}.JPG'), 'JPEG')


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


def rel(gold_rel):
    return os.path.join(SHARE, gold_rel)


class Frame(unittest.TestCase):
    def test_frame_and_map(self):
        from afs_worker import agent_frame
        f = agent_frame.frame(ORG, [SHARE])
        self.assertGreater(f['families'].get('document', 0), 20)
        self.assertGreater(f['families'].get('image', 0), 50)
        self.assertEqual(f['families'].get('code'), 1, 'the git project is one item')
        self.assertGreaterEqual(f['left_out']['protected'], 1, 'aws-credentials.txt is never listed')
        self.assertGreaterEqual(f['left_out']['local_only'], 1, 'the adult folder is left out')
        listed = {r['path'] for r in db.conn().execute('SELECT path FROM agent_frame_items WHERE org = ?', (ORG,))}
        self.assertNotIn(rel('Documents/old/aws-credentials.txt'), listed)
        self.assertFalse(any('/adult/' in p for p in listed))
        self.assertFalse(any('/budget-app/' in p for p in listed), 'never inside a unit')
        m = agent_frame.folder_map(ORG, [SHARE])
        paths_ = {n['path'] for n in m['nodes']}
        self.assertIn('media/Documents/Health', paths_)
        n = next(x for x in m['nodes'] if x['path'] == 'media/Documents/Health')
        self.assertEqual(n['files'], 4)
        self.assertEqual(agent_frame.nodes_exist(ORG, [n['id'], 'n0000000000']), [n['id']])

    def test_profile_sample_has_no_sensitive_items(self):
        from afs_worker import agent_frame
        s = agent_frame.sample(ORG, [SHARE], 'profile')
        self.assertRegex(s['id'], r'^b[0-9a-f]{10}$')
        by_rel = {os.path.join(SHARE, g['rel']): g for g in GOLD}
        got = {it['family'] for it in s['items']}
        self.assertTrue({'image', 'document'} <= got)
        for it in s['items']:
            self.assertIsInstance(it['id'], int)
            p = db.conn().execute('SELECT path FROM files WHERE id = ?', (it['id'],)).fetchone()['path']
            g = by_rel.get(p)
            if g and it['family'] == 'document':
                self.assertEqual(g['tier'], 'personal', f'{g["rel"]} is {g["tier"]}: never a member')
        self.assertGreater(s['left_out']['sensitive'], 0)
        self.assertEqual(agent_frame.members(ORG, [s['items'][0]['id'], 999999]), [s['items'][0]['id']])


class Read(unittest.TestCase):
    def test_gates(self):
        from afs_worker import agent_frame
        from afs_worker.attributes import redact
        w2 = rel('Downloads/W2_2021.pdf')
        with self.assertRaises(agent_frame.Refused):
            agent_frame.read_item(w2, 'names', [SHARE])
        r = agent_frame.read_item(w2, 'samples', [SHARE])
        self.assertIn('type guess: tax.form', r['card'])
        self.assertNotIn('078-05-1120', r['card'], 'the SSN is redacted')
        self.assertEqual(redact.leaks(r['card'].split('---\n', 1)[1]), [])
        self.assertLessEqual(len(r['card'].split('---\n', 1)[1]), 1200)
        lab = rel('Documents/Health/lab_1.pdf')
        with self.assertRaises(agent_frame.Refused) as e:
            agent_frame.read_item(lab, 'samples', [SHARE])
        self.assertIn('sensitive', str(e.exception))
        deep = agent_frame.read_item(lab, 'deep', [SHARE])
        self.assertIn('Laboratory report', deep['card'])
        with self.assertRaises(agent_frame.Refused):
            agent_frame.read_item(rel('Documents/old/aws-credentials.txt'), 'deep', [SHARE])
        with self.assertRaises(agent_frame.Refused):
            agent_frame.read_item(w2, 'samples', [os.path.join(SHARE, 'Documents')])
        with self.assertRaises(agent_frame.Refused):
            agent_frame.read_item(rel('Downloads/W2_2021.pdf'), 'local_only', [SHARE])
        r1 = agent_frame.read_item(f"#{r['id']}", 'samples', [SHARE], pages=[1, 1])
        self.assertIn('read: pages 1-1', r1['card'])


class Sheets(unittest.TestCase):
    def test_batch_sheet_tokens_and_grey_tiles(self):
        from afs_worker import agent_frame
        s = agent_frame.sample(ORG, [SHARE], 'profile', family='image', n=48)
        self.assertEqual(len(s['items']), 48)
        sh = agent_frame.batch_sheets(s['id'], 'samples')
        self.assertEqual(len(sh['sheets']), 1)
        w, h = sh['sheets'][0]['w'], sh['sheets'][0]['h']
        self.assertLess(w * h / 750, 2200, f'{w}x{h}: under 2,200 image tokens for 48 tiles')
        tiles = [r for r in sh['ledger'] if r['derivative'] == 'sheet_tile']
        self.assertEqual(len(tiles) + sh['grey'], len(sh['items']))
        with self.assertRaises(agent_frame.Refused):
            agent_frame.batch_sheets(s['id'], 'samples', org='o999999999999')
        names = agent_frame.batch_sheets(s['id'], 'names')
        self.assertEqual(names['sheets'], [], 'nothing at Names')

    def test_preview(self):
        from afs_worker import agent_frame
        p = agent_frame.preview(ORG, [SHARE])
        self.assertTrue(p['sheet'])
        self.assertTrue(p['snippet'] is None or 'type guess' in p['snippet'])


class Conversations(unittest.TestCase):
    """Wave 4 (DECISIONS 9: chat follows the consent levels): what a consent card lists for each item (its tier and what could
    be sent; protected items send nothing), sheets of given images with grey tiles for sensitive ones and nothing at Names,
    and a names-only spread of a conversation's folder that never lists sensitive or protected items."""

    def test_describe(self):
        from afs_worker import agent_frame
        w2 = rel('Downloads/W2_2021.pdf')
        lab = rel('Documents/Health/lab_1.pdf')
        sec = rel('Documents/old/aws-credentials.txt')
        img = os.path.join(SHARE, 'Phone', 'more', 'IMG_5001.JPG')
        d = agent_frame.describe([w2, lab, sec, img, '/nowhere/x.pdf', '#99999999'])
        by = {x['path']: x for x in d['items']}
        self.assertEqual(by[w2]['tier'], 'personal')
        self.assertEqual(by[w2]['can'], ['text'])
        self.assertEqual(by[lab]['tier'], 'sensitive')
        self.assertEqual(by[sec]['tier'], 'protected')
        self.assertEqual(by[sec]['can'], [])
        self.assertEqual(by[img]['family'], 'image')
        self.assertIn('image', by[img]['can'])
        self.assertEqual(sorted(d['unknown']), ['#99999999', '/nowhere/x.pdf'])
        again = agent_frame.describe([f"#{by[w2]['id']}"]) if by[w2]['id'] else {'items': [by[w2]]}
        self.assertEqual(again['items'][0]['path'], w2, '#id resolves to the same item')

    def test_items_sheets_and_sample(self):
        from afs_worker import agent_frame
        imgs = [{'path': os.path.join(SHARE, 'Phone', 'more', f'IMG_{5000 + i}.JPG')} for i in range(5)]
        sh = agent_frame.items_sheets(imgs + [{'path': rel('Downloads/W2_2021.pdf')}], 'samples', prefix='t12')
        self.assertEqual(len(sh['sheets']), 1)
        self.assertTrue(sh['sheets'][0]['file'].startswith('t12-'))
        self.assertEqual(len(sh['items']), 5)
        self.assertEqual([x['why'] for x in sh['skipped']], ['not an image'])
        self.assertEqual(len([r for r in sh['ledger'] if r['derivative'] == 'sheet_tile']), 5)
        self.assertEqual(agent_frame.items_sheets(imgs, 'names')['sheets'], [], 'nothing at Names')
        s = agent_frame.items_sample([os.path.join(SHARE, 'Documents')], n=200)
        names = {it['name'] for it in s['items']}
        self.assertNotIn('aws-credentials.txt', names, 'protected: never listed')
        self.assertNotIn('lab_1.pdf', names, 'sensitive by its folder name: never listed')
        self.assertGreater(s['left_out']['sensitive'] + s['left_out']['protected'], 0)
        self.assertTrue(all(isinstance(it['id'], int) for it in s['items']))


if __name__ == '__main__':
    unittest.main()
