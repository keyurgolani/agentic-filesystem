"""Rules that persist (Claude-first wave 4, WP-C11; rule.v2) on synthetic documents: a proposed rule changes nothing;
Simulate says what it would match and change and its precision on labelled items; turning it on sets the facet (source
rule, which wins over every reading but the owner's) for these items and, lazily, for new ones in any organization;
Forget removes every value it set, so the next composition is as if it never existed; a rule never names a path. The
R2 question asks before a proposed rule becomes one. Stdlib only."""
import importlib
import os
import shutil
import sys
import tempfile
import unittest

TMP = tempfile.mkdtemp(prefix='afs-r2-')
SHARE = os.path.join(TMP, 'media')
DATA = os.path.join(TMP, 'data')
os.makedirs(SHARE)
os.makedirs(DATA)
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), '..'))
SAVED_ENV = {k: os.environ.get(k) for k in ('NAS_ROOTS', 'AFS_VOLUMES', 'DATA_DIR', 'ORGANIZE_HASH_GB')}

from afs_worker import config  # noqa: E402
from afs_worker import db  # noqa: E402


def setUpModule():
    os.environ.update({'NAS_ROOTS': SHARE, 'AFS_VOLUMES': SHARE, 'DATA_DIR': DATA})
    importlib.reload(config)
    old = getattr(db._local, 'conn', None)
    if old is not None:
        old.close()
        db._local.conn = None
    import contextlib
    import io
    with contextlib.redirect_stdout(io.StringIO()):
        db.init()
    from afs_worker import questions, jobq, files_org
    questions.init()
    jobq.init()
    files_org.init()
    os.makedirs(os.path.join(SHARE, 'Inbox'))
    os.makedirs(os.path.join(SHARE, 'Later'))
    for k in range(4):
        with open(os.path.join(SHARE, 'Inbox', f'acme-letter-{k}.txt'), 'w') as f:
            f.write(f'ACME INC letter {k}\n' * 30)
    with open(os.path.join(SHARE, 'Inbox', 'other.txt'), 'w') as f:
        f.write('something else\n' * 30)


def tearDownModule():
    for k, v in SAVED_ENV.items():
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


def items(folder):
    from afs_worker import rules2
    from afs_worker.attributes import Item
    for n in sorted(os.listdir(folder)):
        Item.for_path(os.path.join(folder, n))   # hashed (the worker's knowledge of the item)
    return rules2.items_for([folder])


RULE = {'name': 'Letters from Acme are work letters', 'matcher': {'glob': 'acme-*'}, 'sets': {'doc_type': 'work.letter', 'entity': 'Acme'},
        'scope': {'kind': 'global'}}


class Rules(unittest.TestCase):
    def test_1_lifecycle(self):
        from afs_worker import rules2
        from afs_worker.attributes import best, set_label
        inbox = os.path.join(SHARE, 'Inbox')
        its = items(inbox)
        self.assertEqual(len(its), 5)
        with self.assertRaises(ValueError):
            rules2.check({'matcher': {'glob': '*'}, 'sets': {'path': 'Work/Acme'}})
        with self.assertRaises(ValueError):
            rules2.check({'sets': {'doc_type': 'x'}})
        sha = {it['name']: it['sha1'] for it in its}
        set_label(sha['acme-letter-0.txt'], 'doc_type', 'work.letter', source='owner')
        set_label(sha['acme-letter-1.txt'], 'doc_type', 'finance.statement', source='agent')
        sim = rules2.simulate(RULE, its)
        self.assertEqual(sim['matched'], 4)
        self.assertEqual(sim['n_labelled'], 2)
        self.assertEqual(sim['precision'], 0.5)
        r = rules2.propose(RULE, org='o0123456789ab', by='agent', measured=sim)
        self.assertEqual(r['state'], 'proposed')
        self.assertIsNone(best(sha['acme-letter-2.txt'], 'doc_type'), 'a proposed rule changes nothing')
        out = rules2.approve(r['id'], its)
        self.assertEqual(out['written'], 8, '4 items x 2 facets')
        b = best(sha['acme-letter-2.txt'], 'doc_type')
        self.assertEqual((b['value'], b['source']), ('work.letter', 'rule'))
        self.assertEqual(best(sha['acme-letter-0.txt'], 'doc_type')['source'], 'owner', 'the owner\'s label still wins')
        self.assertIsNone(best(sha['other.txt'], 'doc_type'))
        # Persists: a new item in another folder (another organization) gets it when it is composed.
        later = os.path.join(SHARE, 'Later', 'acme-memo.txt')
        with open(later, 'w') as f:
            f.write('ACME INC memo\n' * 30)
        new = items(os.path.join(SHARE, 'Later'))
        self.assertEqual(rules2.apply_on(new), 2)
        self.assertEqual(best(new[0]['sha1'], 'entity')['value'], 'Acme')
        # Forget: every value it set goes; the next composition is as if it never existed.
        f = rules2.forget(r['id'])
        self.assertEqual(f['removed'], 10)
        self.assertIsNone(best(sha['acme-letter-2.txt'], 'doc_type'))
        self.assertEqual(rules2.apply_on(new), 0, 'a forgotten rule no longer applies')
        with self.assertRaises(ValueError):
            rules2.approve(r['id'], its)

    def test_2_asked_before_it_is_a_rule(self):
        from afs_worker import questions, rules2
        from afs_worker.attributes import best
        inbox = os.path.join(SHARE, 'Inbox')
        its = items(inbox)
        sim = rules2.simulate(RULE, its)
        r = rules2.propose(RULE, org='o0123456789ab', by='agent', measured=sim)
        q = questions.ask_rule(r, sim, {'organizer': 'files', 'folder': inbox}, [inbox])
        self.assertEqual(q['template'], 'R2')
        self.assertEqual(q['proposed'], 'no', 'not a rule unless the owner says so')
        self.assertIn('4 items', q['why'])
        questions.answer(q['id'], 'on')
        self.assertEqual(rules2.get(r['id'])['state'], 'on')
        sha = next(it['sha1'] for it in its if it['name'] == 'acme-letter-3.txt')
        self.assertEqual(best(sha, 'entity')['value'], 'Acme')
        rules2.forget(r['id'])


if __name__ == '__main__':
    unittest.main()
