"""Questions with evidence (Claude-first wave 4, WP-C10) on a small synthetic library: a backup that holds code projects
asks whether to pull them out whole (F11, decision 7) and the answer moves each project whole into Code/; two owner
folders whose names mean the same ask whether to merge (F12) and the answer moves what is inside; Claude's question
carries its evidence (afs ask --evidence) and shows it; Claude's review asks become Clarify questions with the items as
evidence (RD for documents), answered as the owner's labels; a profile question's answer goes back to the server (PF).
Stdlib only, synthetic files only."""
import importlib
import json
import os
import shutil
import sys
import tempfile
import unittest

TMP = tempfile.mkdtemp(prefix='afs-qe-')
SHARE = os.path.join(TMP, 'nas', 'media')
DATA = os.path.join(TMP, 'data')
ROOT = os.path.join(SHARE, 'Laptop')
os.makedirs(SHARE)
os.makedirs(DATA)
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), '..'))
SAVED_ENV = {k: os.environ.get(k) for k in ('NAS_ROOTS', 'AFS_VOLUMES', 'DATA_DIR', 'ORGANIZE_HASH_GB')}

from afs_worker import config  # noqa: E402
from afs_worker import db, files_org, files_proposal as FP, questions, web  # noqa: E402


def use_own_env():
    os.environ.update({'NAS_ROOTS': SHARE, 'AFS_VOLUMES': SHARE, 'DATA_DIR': DATA, 'ORGANIZE_HASH_GB': '1'})
    importlib.reload(config)
    old = getattr(db._local, 'conn', None)
    if old is not None:
        old.close()
        db._local.conn = None


def w(rel, content):
    p = os.path.join(ROOT, rel)
    os.makedirs(os.path.dirname(p), exist_ok=True)
    with open(p, 'wb') as f:
        f.write(content if isinstance(content, bytes) else content.encode())


def run():
    rid = db.conn().execute("INSERT INTO org_runs (folder, status, created_at, updated_at, options) VALUES (?, 'queued', 0, 0, '{}')", (ROOT,)).lastrowid
    files_org.ORGANIZER._run(rid)
    return rid


def setUpModule():
    for k in range(3):
        w(f'Old Backup 2019/projects/app-{k}/package.json', '{"name": "app-%d"}' % k)
        w(f'Old Backup 2019/projects/app-{k}/.git/HEAD', 'ref: refs/heads/main\n')
        w(f'Old Backup 2019/projects/app-{k}/index.js', 'console.log(%d)\n' % k * 50)
    for k in range(20):
        w(f'Old Backup 2019/notes/note-{k}.txt', f'note {k} ' * 200)
    for k in range(4):
        w(f'Documents/letter-{k}.txt', f'letter {k} ' * 300)
        w(f'Docs/memo-{k}.txt', f'memo {k} ' * 300)
    w('Docs/letter-0.txt', 'a different letter ' * 100)   # a name Documents has: it stays put
    use_own_env()
    db.init()
    files_org.init()
    questions.init()
    from afs_worker import jobq
    jobq.init()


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


def open_q(template):
    return [q for q in questions.stack(limit=50)['questions'] if q['template'] == template]


class Evidence(unittest.TestCase):
    def test_1_projects_in_a_backup_and_merging_owner_folders(self):
        rid = run()
        f11 = open_q('F11')
        self.assertEqual(len(f11), 1, [q['template'] for q in questions.stack(limit=50)['questions']])
        q = f11[0]
        self.assertEqual(q['proposed'], 'keep', 'keep the backup as it was by default (decision 7: ask per backup)')
        self.assertEqual(q['n'], 3)
        self.assertEqual(len(q['meta']['evidence']), 3, 'the projects are its evidence')
        f12 = open_q('F12')
        self.assertEqual(len(f12), 1)
        self.assertIn('Docs', f12[0]['prompt'])
        self.assertEqual(f12[0]['proposed'], 'keep')
        # Nothing moves before the answers.
        prop, ops = FP.for_run(rid)
        self.assertFalse([o for o in ops if o.get('src', '').endswith('/app-0')])
        questions.answer(q['id'], 'pull')
        questions.answer(f12[0]['id'], 'merge')
        files_org.ORGANIZER._run(rid)
        FP._CACHE.clear()
        prop, ops = FP.for_run(rid)
        moved = {os.path.basename(o['src']): o['dst'] for o in ops if o['op'] == 'move'}
        for k in range(3):
            self.assertEqual(moved.get(f'app-{k}'), os.path.join(ROOT, 'Code', f'app-{k}'), 'each project moves whole into Code/')
        inside = [o for o in ops if o['op'] == 'move' and '/projects/app-' in o['src'] and not o['src'].endswith(tuple(f'app-{k}' for k in range(3)))]
        self.assertEqual(inside, [], 'never broken apart')
        self.assertEqual(moved.get('memo-0.txt'), os.path.join(ROOT, 'Documents', 'memo-0.txt'))
        self.assertNotIn('letter-0.txt', {os.path.basename(o['src']) for o in ops if o['op'] == 'move' and '/Docs/' in o['src']}, 'a name already there stays put')

    def test_2_claudes_question_carries_its_evidence(self):
        doc = os.path.join(ROOT, 'Documents', 'letter-1.txt')
        q = questions.ask({'type': 'single', 'prompt': 'Are these letters from your bank?', 'options': ['Yes', 'No'], 'organizer': 'files',
                           'evidence': [{'ref': '#5', 'id': 5, 'path': doc, 'family': 'document', 'name': 'letter-1.txt'}], 'folder': ROOT, 'n': 30})
        self.assertEqual(q['meta']['evidence'][0]['path'], doc)
        self.assertIn(doc, [a['path'] for a in q['about']])
        self.assertEqual(q['n'], 30)
        self.assertEqual(q['folder'], ROOT)

    def test_3_review_asks_become_clarify_questions(self):
        from afs_worker.attributes import best
        doc = os.path.join(ROOT, 'Documents', 'letter-2.txt')
        fid = db.conn().execute('SELECT id FROM files WHERE path = ?', (doc,)).fetchone()
        fid = fid['id'] if fid else 77
        db.conn().execute("INSERT OR REPLACE INTO files (id, path, dir, name, kind, size, mtime, sha1, seen_at) VALUES (?, ?, ?, ?, 'other', 1, 0, ?, 0)",
                          (fid, doc, os.path.dirname(doc), 'letter-2.txt', 'd' * 40))
        db.conn().execute('INSERT INTO agent_verdicts (batch, n, org, purpose, file_id, sha1, facet, proposed, verdict, value, reason, outcome, blind, model, created_at) '
                          "VALUES ('b0123456789', 1, 'o0123456789ab', 'review', ?, ?, 'doc_type', 'finance.receipt', 'change', 'finance.statement', 'a bank statement', 'ask', 0, NULL, 1)",
                          (fid, 'd' * 40))
        n = questions.refresh_review_documents([ROOT])
        self.assertEqual(n, 1)
        rd = open_q('RD')[0]
        self.assertEqual(rd['meta']['evidence'][0]['family'], 'document')
        self.assertEqual([o['value'] for o in rd['options']], ['finance.statement', 'finance.receipt'])
        questions.answer(rd['id'], 'finance.statement')
        self.assertEqual(best('d' * 40, 'doc_type')['value'], 'finance.statement')
        self.assertEqual(best('d' * 40, 'doc_type')['source'], 'owner', 'the owner\'s label wins')
        self.assertEqual(questions.refresh_review_documents([ROOT]), 0, 'answered: not asked again')

    def test_4_a_profile_question_goes_back_to_the_server(self):
        sent = []
        orig = web.post
        web.post = lambda path, body, ctype='application/json': sent.append((path, body)) or {}
        try:
            q = questions.ask_profile({'org': 'o0123456789ab', 'target': 'person', 'id': 'p2', 'prompt': 'Claude found “Maya” here. Name folders after them?',
                                       'options': [{'value': 'confirm', 'label': 'Yes'}, {'value': 'remove', 'label': 'No'}], 'organizer': 'files', 'folder': ROOT, 'n': 12})
            self.assertEqual(q['template'], 'PF')
            self.assertEqual(q['type'], 'name', 'a typed name renames them')
            questions.answer(q['id'], 'Maya R.')
            self.assertEqual(sent[-1], ('/api/internal/profile-answers', {'org': 'o0123456789ab', 'target': 'person', 'id': 'p2', 'action': 'rename', 'label': 'Maya R.'}))
            e = questions.ask_profile({'org': 'o0123456789ab', 'target': 'entity', 'id': 'e:acme2', 'into': 'e:acme', 'prompt': 'Is “ACME INC” the same employer as “Acme Corp”?',
                                       'options': [{'value': 'merge', 'label': 'The same'}, {'value': 'different', 'label': 'Different'}], 'organizer': 'files', 'folder': ROOT})
            questions.answer(e['id'], 'merge')
            self.assertEqual(sent[-1][1]['action'], 'merge')
            self.assertEqual(sent[-1][1]['into'], 'e:acme')
        finally:
            web.post = orig


if __name__ == '__main__':
    unittest.main()
