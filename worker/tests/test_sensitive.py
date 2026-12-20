"""Content protection in the worker: never read for summaries, snippets or embeddings."""
import os
import sys
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), '..'))
os.environ['AFS_HOME_ROOTS'] = '/home,/srv/nas/homes'
os.environ['AFS_DATA_HOST'] = '/home/me/stacks/afs/data'
from afs_worker import config, paths  # noqa: E402


class Protected(unittest.TestCase):
    def test_refused(self):
        for p in ['/srv/nas/media/backup/Backup/Chrome Passwords.csv', '/srv/nas/media/backup/Backup/Recovery Codes/a.txt',
                  '/srv/nas/media/x/backup-codes.txt', '/srv/nas/media/x/.env.local', '/srv/nas/media/x/vault.kdbx',
                  '/srv/nas/media/x/agent.token', '/srv/nas/media/x/index.db', '/srv/nas/media/x/.ssh/id_rsa',
                  '/home/me/.claude/settings.json', '/home/me/.bash_history', '/root/notes.txt', '/etc/shadow',
                  '/srv/nas/homes/me/.config/app.json', '/srv/nas/media/x/aws-credentials.csv']:
            self.assertTrue(paths.content_protected(p), p)

    def test_allowed(self):
        for p in ['/srv/nas/media/x/IMG_1.JPG', '/home/me/notes.md', '/srv/nas/media/movies/The Secret Life of Pets.mkv',
                  '/srv/nas/media/x/report.pdf', '/home/me/.local/share/Trash/files/old.jpg', '/mnt/data/.Trash-1000/files/a.pdf']:
            self.assertFalse(paths.content_protected(p), p)

    def test_volumes_rules(self):
        for p in ['/home/me/stacks/afs/data/app.db', '/home/me/stacks/afs/data/thumbs/x.webp', '/home/me/.mozilla/x/y',
                  '/home/me/code/.git/config', '/etc/ssl/certs/a.pem', '/root/.profile']:
            self.assertTrue(paths.content_protected(p), p)


class Trash(unittest.TestCase):
    """Recycle on non-NAS volumes: the home's Trash, or the volume's .Trash-<uid>."""
    def setUp(self):
        self.saved = (list(config.SHARES), dict(paths._mounts), config.RECYCLE)
        config.SHARES = ['/srv/nas/media']
        config.RECYCLE = 'xdg,/srv/nas/media=synology'   # the phase 1 model (now AFS_RECYCLE)
        paths._mounts.update(at=1e18, list=['/', '/mnt/data', '/srv/nas/media', '/home'])

    def tearDown(self):
        config.SHARES = self.saved[0]
        config.RECYCLE = self.saved[2]
        paths._mounts.clear()
        paths._mounts.update(self.saved[1])

    def test_targets(self):
        self.assertEqual(paths.trash_of('/srv/nas/media/x/a.jpg'), ('/srv/nas/media/#recycle', '/srv/nas/media'))
        self.assertEqual(paths.trash_of('/home/me/Documents/a.txt'), ('/home/me/.local/share/Trash/files', '/home/me'))
        self.assertEqual(paths.trash_of('/mnt/data/stuff/b'), ('/mnt/data/.Trash-1000/files', '/mnt/data'))
        self.assertEqual(paths.recycle_path('/mnt/data/stuff/b', 'agentic-filesystem', '2026-11-21', 'p1'),
                         '/mnt/data/.Trash-1000/files/agentic-filesystem-2026-11-21-p1/stuff/b')
        self.assertEqual(paths.recycle_path('/srv/nas/media/x/a.jpg', 'agentic-filesystem', '2026-11-21', 'p1'),
                         '/srv/nas/media/#recycle/agentic-filesystem-2026-11-21-p1/x/a.jpg')

    def test_places_follow_settings(self):
        import json
        import tempfile
        d = tempfile.mkdtemp()
        old_file, old_roots = config.VOLUMES_FILE, list(config.NAS_ROOTS)
        try:
            config.VOLUMES_FILE = os.path.join(d, 'volumes.json')
            with open(config.VOLUMES_FILE, 'w') as f:
                json.dump({'mode': 'all', 'roots': ['/home', '/mnt/data', '/srv/nas/media']}, f)
            self.assertTrue(config.reload_roots())
            self.assertEqual(config.NAS_ROOTS, ['/home', '/mnt/data', '/srv/nas/media'])
            self.assertFalse(config.reload_roots(), 'no change, no reload')
        finally:
            config.VOLUMES_FILE = old_file
            config.NAS_ROOTS[:] = old_roots


if __name__ == '__main__':
    unittest.main()
