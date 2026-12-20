"""What an agent is given (Claude-first wave 1, WP-C3): nothing below Samples; at Samples thumbnails of personal photos and
redacted snippets of personal documents, sensitive ones as grey tiles or not at all; at Deep sensitive documents as
redacted text only, never their images; protected and Local only items never. The ledger matches the files written.
Synthetic items only."""
import os
import shutil
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), '..'))

from afs_worker import agent_view  # noqa: E402
from afs_worker.attributes import redact  # noqa: E402

PERSONAL = {'tier': 'personal', 'why': [], 'local_only': False}
SENSITIVE = {'tier': 'sensitive', 'why': ['reads like identity: passport'], 'local_only': False, 'doc_type': 'identity.passport'}
PROTECTED = {'tier': 'protected', 'why': ['protected'], 'local_only': False}
LOCAL = {'tier': 'personal', 'why': ['in a Local only folder'], 'local_only': True}


def items():
    from PIL import Image
    imgs = [{'sha1': f'{i:040x}', 'item': f'#{i}', 'tier': t, 'image': Image.new('RGB', (120, 160), (40 * i % 255, 90, 160))}
            for i, t in enumerate([PERSONAL, PERSONAL, SENSITIVE, PROTECTED, LOCAL, PERSONAL], start=1)]
    docs = [{'sha1': f'{100 + i:040x}', 'item': f'#{100 + i}', 'tier': t, 'text': txt} for i, (t, txt) in enumerate([
        (PERSONAL, 'Kitchen remodel quote\nCabinets 12 x 400 = 4,800\nCall (555) 010-4477 or alex.rivera@example.com'),
        (SENSITIVE, 'UNITED STATES PASSPORT\nSurname RIVERA\nPassport no. X12345678\nNationality USA'),
        (PROTECTED, 'API_KEY=abc'),
        (PERSONAL, 'Chase card statement\nCard 4111 1111 1111 1111\nAccount number: 000123456789'),
    ], start=1)]
    return imgs, docs


class AgentView(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp(prefix='afs-view-')

    def tearDown(self):
        shutil.rmtree(self.dir, ignore_errors=True)

    def test_below_samples_nothing_is_written(self):
        imgs, docs = items()
        for level in ('local_only', 'names'):
            r = agent_view.render(os.path.join(self.dir, level), level, imgs, docs)
            self.assertEqual((r['files'], r['ledger']), ([], []))
            self.assertEqual(os.listdir(os.path.join(self.dir, level)), [])

    def test_samples_and_deep(self):
        imgs, docs = items()
        sens = {x['sha1'] for x in imgs + docs if x['tier']['tier'] != 'personal' or x['tier']['local_only']}
        for level in ('samples', 'deep'):
            out = os.path.join(self.dir, level)
            r = agent_view.render(out, level, imgs, docs)
            seen = {row['sha1'] for row in r['ledger'] if row.get('sha1')}
            image_rows = [row for row in r['ledger'] if row['derivative'] == 'sheet_tile']
            self.assertFalse({row['sha1'] for row in image_rows} & sens, f'{level}: no sensitive, protected or Local only image is shown')
            if level == 'samples':
                self.assertFalse(seen & sens, 'samples: nothing sensitive at all')
            else:
                self.assertEqual(seen & sens, {f'{102:040x}'}, 'deep: the passport only, as redacted text')
            self.assertEqual(r['grey'], 1, 'the sensitive photo is a grey tile')
            self.assertEqual(r['left_out'], 2 + (2 if level == 'samples' else 1), 'protected and Local only items are left out and counted')
            # The ledger matches the files: one row per sheet file and per snippet file.
            self.assertEqual(sorted(row['file'] for row in r['ledger'] if row['derivative'] in ('sheet', 'snippet')), sorted(os.listdir(out)))
            self.assertEqual(sorted(r['files']), sorted(os.listdir(out)))
            # Every text an agent receives is free of identifiers.
            for f in os.listdir(out):
                if f.endswith('.txt'):
                    with open(os.path.join(out, f), encoding='utf-8') as fh:
                        text = fh.read()
                    self.assertEqual(redact.leaks(text.split('---\n', 1)[1]), [], f)
                    self.assertNotIn('4111 1111 1111 1111', text)
                    self.assertNotIn('X12345678', text)

    def test_the_gate(self):
        self.assertEqual(agent_view.gate(SENSITIVE, 'deep', 'sheet_tile')[0], False, 'never an image of a sensitive item')
        self.assertEqual(agent_view.gate(PROTECTED, 'deep', 'snippet')[0], False)
        self.assertEqual(agent_view.gate(PERSONAL, 'names', 'sheet_tile')[0], False)
        self.assertEqual(agent_view.gate(PERSONAL, 'samples', 'sheet_tile')[0], True)


if __name__ == '__main__':
    unittest.main()
