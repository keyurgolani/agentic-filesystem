"""The WP7 switch thresholds (Q11) on shadow reports. Stdlib + numpy."""
import os
import sys
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), '..'))


class Thresholds(unittest.TestCase):
    def rep(self, overlaps, speed, pa=None, pb=None):
        return {'search': [{'q': str(i), 'overlap': o} for i, o in enumerate(overlaps)], 'throughput': {'b_per_s': speed},
                'device_b': 'cuda', 'precision': {'a': pa or {'note': 'no labels'}, 'b': pb or {'note': 'no labels'}}}

    def test_pass_fail_incomplete(self):
        from afs_worker.embed_jobs import thresholds
        t = thresholds(self.rep([8, 9, 7, 10, 7], 31.0))
        self.assertTrue(t['search']['pass'])
        self.assertTrue(t['speed']['pass'])
        self.assertIsNone(t['precision']['pass'])
        self.assertEqual(t['verdict'], 'incomplete', 'no labels: precision cannot be judged')
        self.assertEqual(thresholds(self.rep([8, 6, 9, 9, 9], 31.0))['verdict'], 'fail')
        self.assertEqual(thresholds(self.rep([8, 8, 9, 9, 9], 9.5))['verdict'], 'fail')
        pa = {'folders': {'food': {'precision': 0.95}, 'docs': {'precision': 0.90}}}
        pb = {'folders': {'food': {'precision': 0.94}, 'docs': {'precision': 0.885}}}
        t = thresholds(self.rep([8] * 5, 20, pa, pb))
        self.assertTrue(t['precision']['pass'])
        self.assertEqual(t['verdict'], 'pass')
        pb['folders']['docs']['precision'] = 0.86
        self.assertEqual(thresholds(self.rep([8] * 5, 20, pa, pb))['verdict'], 'fail')


if __name__ == '__main__':
    unittest.main()
