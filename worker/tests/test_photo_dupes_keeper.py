"""The keeper invariant when a photo is both an exact copy and a frame of a burst: "Keep the best of all" (every group
to best, every stack to its top pick) must still leave one copy of every group outside the Recycle Bin."""
import os
import sys
import types
import unittest
from unittest import mock

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), '..'))

from afs_worker import photo_dupes  # noqa: E402


class _Conn:
    def execute(self, *_a, **_k):
        return []


def _job():
    # Photo 1 and its exact copy 2 (same time, same camera), and frames 3 and 4 of the same burst. The copy is the
    # sharpest, so a stack ranked on every member would pick it; the group recycles it.
    by_id = {i: {'sha1': f'{i:040x}', 'size': 1000, 'sharp': s, 'clip_lo': 0, 'clip_hi': 0} for i, s in ((1, 50), (2, 90), (3, 80), (4, 10))}
    d = types.SimpleNamespace(by_id=by_id, groups=[{'keep': 1, 'extras': [2], 'kind': 'exact'}],
                              stacks=[{'members': [1, 2, 3, 4], 'top': 2}], screen_copies=[], set_aside=set())
    return d


class KeeperAcrossGroupsAndStacks(unittest.TestCase):
    def decide(self, modes):
        d = _job()
        sigs = {}
        with mock.patch.object(photo_dupes, 'db', types.SimpleNamespace(conn=lambda: _Conn())), \
                mock.patch.object(photo_dupes, 'items', lambda: {}), \
                mock.patch.object(photo_dupes, 'modes', lambda: sigs):
            g_sig = photo_dupes._sig([d.by_id[i]['sha1'] for i in (1, 2)])
            s_sig = photo_dupes._sig([d.by_id[i]['sha1'] for i in (1, 2, 3, 4)])
            sigs.update({g_sig: modes[0], s_sig: modes[1]})
            return photo_dupes.decide(d)

    def test_keep_the_best_of_all_keeps_a_copy_of_every_group(self):
        out = self.decide(('best', 'top'))
        for g in out['groups']:
            self.assertTrue(any(i not in out['recycle'] for i in g['ids']), g)
        stack = out['stacks'][0]
        self.assertNotIn(stack['top'], out['recycle'])          # the stack's pick is a photo that stays
        self.assertTrue(any(i not in out['recycle'] for i in stack['ids']))

    def test_keep_two_and_the_defaults(self):
        for modes in (('best', 'keep2'), ('best', 'all'), ('all', 'top')):
            out = self.decide(modes)
            self.assertTrue(all(any(i not in out['recycle'] for i in g['ids']) for g in out['groups']), modes)


if __name__ == '__main__':
    unittest.main()
