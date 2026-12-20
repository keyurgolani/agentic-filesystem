"""The question stack: which questions a Files run asks, how they are ordered and capped, how an
answer becomes a rule that re-plans the cards (and how Forget, Undo and Reset take it back), the
ask-before-a-habit rule, and an agent question delivered back as an answer. Stdlib only."""
import importlib
import os
import shutil
import sys
import tempfile
import unittest

TMP = tempfile.mkdtemp(prefix='afs-q-')
NAS = os.path.join(TMP, 'nas')
SHARE = os.path.join(NAS, 'media')
DATA = os.path.join(TMP, 'data')
os.makedirs(SHARE)
os.makedirs(DATA)
os.environ.update({'NAS_ROOTS': SHARE, 'DATA_DIR': DATA, 'ORGANIZE_HASH_GB': '1'})
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), '..'))

from afs_worker import config  # noqa: E402

importlib.reload(config)
from afs_worker import db, files_org, questions, web  # noqa: E402


def use_own_env():
    """unittest discover imports every module before running any: put this module's settings back."""
    os.environ.update({'NAS_ROOTS': SHARE, 'DATA_DIR': DATA, 'ORGANIZE_HASH_GB': '1'})
    importlib.reload(config)
    old = getattr(db._local, 'conn', None)
    if old is not None:
        old.close()
        db._local.conn = None

ROOT = os.path.join(SHARE, 'Old Backup 2019')


def w(rel, content, mtime=None):
    p = os.path.join(ROOT, rel)
    os.makedirs(os.path.dirname(p), exist_ok=True)
    with open(p, 'wb') as f:
        f.write(content if isinstance(content, bytes) else content.encode())
    if mtime:
        os.utime(p, (mtime, mtime))


def run():
    rid = db.conn().execute("INSERT INTO org_runs (folder, status, created_at, updated_at, options) VALUES (?, 'queued', 0, 0, '{}')",
                            (ROOT,)).lastrowid
    files_org.ORGANIZER._run(rid)
    return rid, files_org.ORGANIZER.get(rid, with_ops=True)


def rerun(rid):
    """What the replan listener queues: the same run analysed again."""
    files_org.ORGANIZER._run(rid)
    return files_org.ORGANIZER.get(rid, with_ops=True)


def cards(res):
    return {c['type']: c for c in res['result']['cards']}


def open_q(template):
    return [q for q in questions.stack(limit=50)['questions'] if q['template'] == template]


class QuestionStackTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        same = os.urandom(9000)
        w('A/shared.bin', same)            # a duplicate whose keeper is a coin toss (same kind of place)
        w('B/shared.bin', same)
        w('A/shared2.bin', os.urandom(5000) * 2)
        with open(os.path.join(ROOT, 'A/shared2.bin'), 'rb') as f:
            w('B/shared2.bin', f.read())
        w('Drive Download Oct 27 2025/a.txt', 'a' * 3000)
        w('Drive Download Oct 27 2025/b.txt', 'b' * 3000)
        os.makedirs(os.path.join(ROOT, 'Screenshots'))
        for i in range(3):
            w(f'Screenshot 2024-0{i + 1}-01 at 10.00.00.png', os.urandom(4000), 1500000000 + i * 9e6)
        for i in range(4):
            w(f'notes{i}.txt', f'n{i}' * 900, 1400000000 + i * 9e6)
            w(f'pic{i}.jpg', os.urandom(3000), 1450000000 + i * 9e6)
        w('memo.docx', b'new' * 3000, 1600000000)
        w('memo (1).docx', b'old' * 3000, 1600000030)   # 30 s apart: unsure, so F6 asks
        w('.DS_Store', b'\0' * 5000)
        use_own_env()
        db.init()
        files_org.init()
        questions.init()
        cls.rid, cls.res = run()

    @classmethod
    def tearDownClass(cls):
        shutil.rmtree(TMP, ignore_errors=True)

    def test_1_generation(self):
        got = {q['template'] for q in questions.stack(limit=50)['questions']}
        self.assertTrue({'F1', 'F2', 'F3', 'F4', 'F5', 'F6'} <= got, got)
        f1 = open_q('F1')[0]
        self.assertEqual(f1['folder'], ROOT, 'the backup-looking folder itself')
        self.assertEqual([o['value'] for o in f1['options']], ['frozen', 'working'])
        f4 = open_q('F4')[0]
        self.assertIn('Screenshot', f4['prompt'])
        self.assertEqual(f4['n'], 3)
        f5 = open_q('F5')[0]
        self.assertEqual(sorted(o['value'] for o in f5['options'][:2]), [os.path.join(ROOT, 'A'), os.path.join(ROOT, 'B')])
        self.assertIn('Ask each time', [o['label'] for o in f5['options']])
        # Every card has "not sure" and "skip" in the UI; every question states a consequence.
        self.assertTrue(all(q['consequence'] for q in questions.stack(limit=50)['questions']))

    def test_2_order_novelty_cap_floor(self):
        st = questions.stack(limit=50)['questions']
        self.assertEqual(st[0]['template'], 'F1', 'scope and policy first')
        s = questions.stack(limit=3)
        self.assertEqual(len(s['questions']), 3)
        self.assertGreaterEqual(s['open'], 6)
        q = {'n': 1, 'uncertainty': 1, 'risk': 1, 'reach': 1, 'effort': 1}
        self.assertAlmostEqual(questions.score(q), 1.0)
        self.assertAlmostEqual(questions.score(dict(q, risk=2)), 2.0, msg='risk doubles when recycle ops unlock')
        self.assertAlmostEqual(questions.score(dict(q, effort=3)), 1 / 3, msg='typing costs 3')
        # Novelty: two questions of one template are not shown back to back when another is close in score.
        db.conn().execute("UPDATE questions SET n = 1, uncertainty = 1, risk = 1, reach = 1, effort = 1 WHERE state = 'open'")
        st = questions.stack(limit=50)['questions']
        self.assertTrue(all(a['template'] != b['template'] for a, b in zip(st, st[1:]) if a['template'] in ('F1', 'F2')))
        self.assertEqual(len(st), questions.stack(limit=50)['open'], 'novelty reorders; it never hides a question')
        db.conn().execute("UPDATE questions SET uncertainty = 0.05 WHERE template = 'F6'")
        self.assertNotIn('F6', {x['template'] for x in questions.stack(limit=50)['questions']}, 'below the floor')
        # Put the scores back for the next tests.
        files_org.ORGANIZER._ask(self.rid, files_org.ORGANIZER.get(self.rid, with_ops=True)['result'])

    def test_3_answer_rule_replan_forget(self):
        before = cards(rerun(self.rid))
        self.assertIn('loose', before)
        self.assertIn('wrappers', before)
        f2 = open_q('F2')[0]
        out = questions.answer(f2['id'], 'leave')
        self.assertTrue(out['effects']['replan'])
        rule = questions.decide(questions.rules_for('files', ROOT), 'choice:loose')
        self.assertEqual((rule['value'], rule['provenance'], rule['scope']), ('leave', 'explicit', 'folder'))
        after = cards(rerun(self.rid))
        self.assertNotIn('loose', after, 'the answer re-planned the cards')
        # Forget brings the card back, and the question may be asked again.
        questions.forget(rule['id'])
        self.assertIn('loose', cards(rerun(self.rid)))
        self.assertTrue(open_q('F2'))

    def test_4_scope_frozen_and_citation(self):
        f1 = open_q('F1')[0]
        questions.answer(f1['id'], 'frozen')
        res = rerun(self.rid)
        self.assertTrue(set(cards(res)) <= files_org.FROZEN_OK, set(cards(res)))
        self.assertEqual(res['result']['scope']['value'], 'frozen')
        self.assertIn('stays as it is', res['result']['scope']['text'], 'plain words, not "frozen archive"')
        self.assertNotIn('working folder', f1['prompt'])
        questions.undo(f1['id'])
        self.assertIsNone(questions.decide(questions.rules_for('files', ROOT), 'scope'), 'undo removes the rule')
        self.assertIn('loose', cards(rerun(self.rid)))

    def test_5_keeper_preference_and_wrapper_leave(self):
        # A/ and B/ hold the same files: a duplicate-folder card whose keeper was a coin toss.
        dup = cards(rerun(self.rid))['dupfolders']
        self.assertEqual(dup['keep_groups'][0]['keep'], os.path.join(ROOT, 'A'))
        f5 = open_q('F5')[0]
        b = os.path.join(ROOT, 'B')
        questions.answer(f5['id'], b)
        dup = cards(rerun(self.rid))['dupfolders']
        self.assertEqual(dup['keep_groups'][0]['keep'], b, 'B keeps now')
        self.assertTrue(any('Keep copies in' in r['text'] for r in dup['rules']), 'the card cites the rule')
        f3 = next(q for q in open_q('F3') if 'Drive Download' in q['prompt'])
        questions.answer(f3['id'], 'leave')
        self.assertNotIn('wrappers', cards(rerun(self.rid)))
        self.assertFalse(any('Drive Download' in q['prompt'] for q in open_q('F3')), 'not asked again')

    def test_6_pattern_always_files_without_the_folder(self):
        f4 = open_q('F4')[0]
        questions.answer(f4['id'], 'always')
        r = questions.all_of(questions.rules_for('files', '/anywhere/else'), 'pattern')
        self.assertEqual(r[0]['scope'], 'global')
        lc = cards(rerun(self.rid))['loose']
        self.assertTrue(any(o.get('pattern') == 'Screenshot' for o in lc['ops']))
        self.assertTrue(any('Screenshot' in x['text'] for x in lc['rules']))

    def test_7_habit_is_asked_not_assumed(self):
        for i in range(2):
            questions.note_accept('junk', None, f'/x/{i}')
        self.assertFalse(open_q('infer'))
        questions.note_accept('junk', None, '/x/2')
        q = open_q('infer')[0]
        self.assertIn('3 folders', q['prompt'])
        self.assertIsNone(questions.decide(questions.rules_for('files', ROOT), 'usual:junk'), 'no rule until the owner says yes')
        questions.answer(q['id'], 'yes')
        res = rerun(self.rid)
        first = res['result']['cards'][0]
        self.assertEqual((first['type'], first['usual'], first['state']), ('junk', True, 'open'), 'listed first, never pre-accepted')
        self.assertEqual(questions.list_rules('files')[0]['provenance'], 'inferred')

    def test_8_agent_question_round_trip(self):
        sent = []
        orig = web.post
        web.post = lambda path, body, ctype='application/json': sent.append((path, body)) or {'thread_id': 42}
        try:
            q = questions.ask({'organizer': 'files', 'thread_id': 42, 'about': [os.path.join(ROOT, 'A')], 'type': 'single',
                               'options': ['Keep', 'Recycle'], 'prompt': 'Keep folder A?', 'apply_to_similar': True})
            self.assertEqual(questions.stack('files', ROOT)['questions'][0]['id'], q['id'], 'Claude’s questions come first')
            with self.assertRaises(ValueError):
                questions.answer(q['id'], 'Maybe')
            questions.answer(q['id'], 'Recycle', similar=True)
            path, body = sent[-1]
            self.assertEqual(path, '/api/internal/answers')
            self.assertEqual((body['question'], body['thread_id'], body['answer'], body['similar']), (q['id'], 42, 'Recycle', True))
            with self.assertRaises(ValueError):
                questions.undo(q['id'])
            q2 = questions.ask({'organizer': 'claude', 'prompt': 'Anything else?', 'type': 'text'})
            questions.answer(q2['id'], skip=True)
            self.assertEqual(sent[-1][1]['state'], 'skipped', 'a skip is delivered too, so Claude is not left waiting')
            for bad in ({'prompt': 'x', 'type': 'single', 'options': ['only one']}, {'prompt': '', 'type': 'yesno'},
                        {'prompt': 'x', 'type': 'nope'}, {'prompt': 'x', 'type': 'yesno', 'about': ['/etc/passwd']}):
                with self.assertRaises(Exception):
                    questions.ask(bad)
        finally:
            web.post = orig

    def test_9_reset(self):
        self.assertGreater(len(questions.list_rules()), 0)
        questions.reset()
        self.assertEqual(questions.list_rules(), [])


class PhotoQuestionsTest(unittest.TestCase):
    """P1 labels, P4 bursts and P5 copies from a stub board; answers call the board and undo reverts them."""

    @classmethod
    def setUpClass(cls):
        use_own_env()
        db.init()
        questions.init()

    def setUp(self):
        import numpy as np
        from afs_worker import board
        from afs_worker.model import MODEL
        self.board, self.calls = board, []
        self.saved = (board.data, board.assign, board.keep, board.invalidate, getattr(MODEL, 'categories', None))
        MODEL.categories = [{'key': 'food', 'name': 'Food'}, {'key': 'travel', 'name': 'Travel'}, {'key': 'docs', 'name': 'Receipts & docs'}]
        v = np.eye(8, dtype=np.float32)
        v[1] = v[0] * 0.95 + v[1] * 0.05
        v[1] /= np.linalg.norm(v[1])

        def ph(i, **kw):
            p = {'id': i, 'sha1': f'{i:040x}', 'path': f'/s/p/IMG_{i}.JPG', 'name': f'IMG_{i}.JPG', 'assigned': 'food', 'labelled': False,
                 'probs': {}, 'width': 4032, 'height': 3024, 'gps': True, 'has_exif': True}
            p.update(kw)
            return p
        photos = [ph(0, assigned='unsure', probs={'food': 0.55, 'travel': 0.3, 'docs': 0.15}),
                  ph(1, assigned='unsure', probs={'food': 0.5, 'travel': 0.4, 'docs': 0.1}),
                  ph(2), ph(3), ph(4), ph(5), ph(6), ph(7, name='IMG-20240101-WA0001.jpg')]

        class D:
            job = {'folder': '/s/p'}
            V = v
            index = {p['id']: p['id'] for p in photos}
            by_id = {p['id']: p for p in photos}
            stacks = [{'top': 2, 'members': [2, 3, 4]}]
            groups = [{'kind': 'near', 'keep': 6, 'extras': [7]}]
        D.photos = photos
        board.data = lambda jid: D
        board.assign = lambda jid, ids, cat, source='review': self.calls.append(('assign', list(ids), cat)) or len(ids)
        board.keep = lambda jid, fid: self.calls.append(('keep', fid))
        board.invalidate = lambda *a: None

    def tearDown(self):
        from afs_worker.model import MODEL
        self.board.data, self.board.assign, self.board.keep, self.board.invalidate, MODEL.categories = self.saved

    def test_generate_answer_undo(self):
        self.assertEqual(questions.photo_questions(9), 4)
        got = {q['template']: q for q in questions.stack('photos', job_id=9, limit=50)['questions'] if q['job_id'] == 9}
        self.assertEqual(set(got), {'P1', 'P4', 'P5'})
        p1 = next(q for q in questions.stack('photos', job_id=9, limit=50)['questions'] if q['template'] == 'P1' and q['meta']['id'] == 0)
        self.assertEqual([o['value'] for o in p1['options']], ['food', 'travel', 'docs'])
        self.assertTrue(p1['similar'], 'a look-alike exists')
        questions.answer(p1['id'], 'travel', similar=True)
        self.assertEqual(self.calls[-1], ('assign', [0, 1], 'travel'), 'the look-alike is labelled too')
        questions.undo(p1['id'])
        self.assertEqual(self.calls[-1], ('assign', [0, 1], None), 'undo removes the labels')
        p4 = got['P4']
        questions.answer(p4['id'], 'top')
        aside = {r[0] for r in db.conn().execute('SELECT sha1 FROM set_aside')}
        self.assertEqual(aside, {f'{3:040x}', f'{4:040x}'}, 'the top pick stays; the others are set aside')
        questions.undo(p4['id'])
        self.assertEqual(db.conn().execute('SELECT COUNT(*) FROM set_aside').fetchone()[0], 0)
        p5 = got['P5']
        self.assertIn('WhatsApp', ' '.join(o['label'] for o in p5['options']))
        questions.answer(p5['id'], '7')
        self.assertEqual(self.calls[-1], ('keep', 7))
        questions.undo(p5['id'])
        self.assertEqual(self.calls[-1], ('keep', 6), 'undo restores the previous keeper')


if __name__ == '__main__':
    unittest.main()
