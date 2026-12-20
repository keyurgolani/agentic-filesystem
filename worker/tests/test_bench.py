"""The offline benchmark (WP-C13a) as a test: its hard gates hold, and they do catch a leak when a gate is broken."""
import os
import sys
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), '..'))


class Bench(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        import contextlib
        import io
        from tests.bench import run
        cls.bench = run
        with contextlib.redirect_stdout(io.StringIO()):
            cls.out = run.run()

    def test_the_hard_gates_hold(self):
        self.assertEqual(self.out['gates'], {k: True for k in self.out['gates']}, self.out['leaks'])
        self.assertEqual(self.out['agent_view']['names']['files'], 0, 'Names: nothing for an agent')
        self.assertEqual(self.out['sensitivity']['recall'], 1.0, 'every sensitive item of the benchmark is found')

    def test_a_broken_gate_is_caught(self):
        import contextlib
        import io
        from afs_worker import agent_view
        orig = agent_view.gate
        agent_view.gate = lambda tier, level, d: (level in ('samples', 'deep'), '')
        try:
            with contextlib.redirect_stdout(io.StringIO()):
                out = self.bench.run()
        finally:
            agent_view.gate = orig
        self.assertFalse(out['gates']['sensitive leaks 0'])
        self.assertGreater(out['leaks']['images_of_sensitive'], 0)


if __name__ == '__main__':
    unittest.main()
