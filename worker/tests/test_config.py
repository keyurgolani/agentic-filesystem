"""Worker settings: values come from schemas/config.v1.json through afs_apply.settings, and UI
values reported by the web app take effect for the UI-editable keys only."""
import importlib
import os
import sys
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), '..'))
from afs_worker import config  # noqa: E402


class ConfigTests(unittest.TestCase):
    def setUp(self):
        self.saved = {a: getattr(config, a) for a in config.UI_ATTRS.values()}

    def tearDown(self):
        for a, v in self.saved.items():
            setattr(config, a, v)

    def test_ui_values_apply_to_ui_editable_keys_only(self):
        changed = config.apply_ui({'photos.zs_min_prob': 0.61, 'questions.per_session': '7', 'providers.ollama_url': 'http://x:1',
                                   'photos.unsure_margin': 'wide'})
        self.assertEqual(sorted(changed), ['photos.zs_min_prob', 'questions.per_session'])
        self.assertEqual(config.ZS_MIN_PROB, 0.61)
        self.assertEqual(config.QUESTIONS_PER_SESSION, 7)
        self.assertNotEqual(config.OLLAMA_URL, 'http://x:1', 'env-only keys never come from the UI')
        self.assertEqual(config.apply_ui({'photos.zs_min_prob': 0.61}), [], 'no change, nothing reported')

    def test_deprecated_names_still_configure_the_worker(self):
        old = dict(os.environ)
        try:
            for k in list(os.environ):
                if k.startswith(('AFS_', 'NAS_')) or k in ('ZS_MIN_PROB', 'SWEEP_EXCLUDE', 'OLLAMA_URL'):
                    del os.environ[k]
            os.environ.update({'NAS_ROOTS': '/srv/nas/a,/srv/nas/b', 'ZS_MIN_PROB': '0.5', 'SWEEP_EXCLUDE': '/srv/nas/a/tv'})
            importlib.reload(config)
            self.assertEqual(config.SHARES, ['/srv/nas/a', '/srv/nas/b'])
            self.assertEqual(config.WRITE_ROOTS, ['/srv/nas/a', '/srv/nas/b'])
            self.assertEqual(config.ZS_MIN_PROB, 0.5)
            self.assertEqual(config.SWEEP_EXCLUDE, ['/srv/nas/a/tv'])
            self.assertEqual(config.OLLAMA_URL, 'http://host.docker.internal:11434', 'the generic default')
            os.environ.update({'AFS_VOLUMES': '/srv/media', 'AFS_WRITABLE_VOLUMES': '/srv/media'})
            del os.environ['NAS_ROOTS']
            importlib.reload(config)
            self.assertEqual(config.SHARES, ['/srv/media'])
            self.assertEqual(config.WRITE_ROOTS, ['/srv/media'])
        finally:
            os.environ.clear()
            os.environ.update(old)
            importlib.reload(config)


if __name__ == '__main__':
    unittest.main()
