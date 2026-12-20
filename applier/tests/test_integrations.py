"""WP20-WP24 in the applier: fixed units (another app's folders, backup repositories, databases) never move and
nothing inside them moves, while a library root may receive a new file; the server's pre-flight skips the
bundle of a source a torrent is seeding (exit 2, the reason shown), and everything else applies; the daily
host scan's timing; the host scan's container classification and service signatures. Stdlib only."""
import datetime as dt
import io
import json
import os
import sys
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.dirname(HERE))
sys.path.insert(0, HERE)
from afs_apply import engine, hostscan, serve  # noqa: E402
from afs_apply.validate import validate  # noqa: E402
from test_validate import STAMP, Tree  # noqa: E402


class FixedUnits(unittest.TestCase):
    def setUp(self):
        self.t = Tree()
        t = self.t
        self.lib = f'{t.media}/movies'
        self.movie = t.f('media/movies/Film (2020)/Film.mkv')
        self.repo = f'{t.media}/backup/restic'
        t.f('media/backup/restic/config')
        self.inbox = t.f('media/inbox/new.mkv')
        self.units = {'units': [
            {'root': self.lib, 'type': 'integration', 'policy': 'app-owned', 'accept_new': True, 'source': 'integration:docker-mounts-1', 'label': 'Written by container radarr'},
            {'root': self.repo, 'type': 'restic', 'policy': 'protected', 'label': 'a restic backup repository'},
        ]}

    def tearDown(self):
        self.t.close()

    def codes(self, ops):
        return {r.code for r in validate(self.t.plan(ops, **self.units), self.t.cfg.policy)}

    def test_nothing_inside_moves_and_the_root_never_moves(self):
        t = self.t
        self.assertIn('owned', self.codes([{'op': 'move', 'src': self.movie, 'dst': f'{t.media}/inbox/Film.mkv'}]))
        self.assertIn('owned', self.codes([{'op': 'move', 'src': self.lib, 'dst': f'{t.media}/old-movies'}]), 'the root itself')
        self.assertIn('owned', self.codes([{'op': 'move', 'src': f'{t.media}/backup', 'dst': f'{t.media}/old-backup'}]), 'a folder holding one')
        self.assertIn('owned', self.codes([{'op': 'recycle', 'src': f'{self.repo}/config', 'dst': t.rec(f'{self.repo}/config')}]))
        self.assertIn('owned', self.codes([{'op': 'mkdir', 'path': f'{self.repo}/new'}]))
        self.assertIn('owned', self.codes([{'op': 'move', 'src': self.inbox, 'dst': f'{self.repo}/new.mkv'}]), 'protected: nothing moves in')

    def test_a_library_accepts_a_new_file(self):
        t = self.t
        self.assertEqual(self.codes([{'op': 'move', 'src': self.inbox, 'dst': f'{self.lib}/new.mkv'}]), set())
        self.assertEqual(self.codes([{'op': 'mkdir', 'path': f'{self.lib}/New (2026)'}]), set())

    def test_preflight_blocks_skip_their_bundle_and_the_rest_applies(self):
        t = self.t
        seeding = t.f('media/downloads/seeding.mkv')
        sub = t.f('media/downloads/seeding.srt')
        other = t.f('media/downloads/done.iso')
        os.makedirs(f'{t.media}/Docs')
        ops = [{'op': 'move', 'src': seeding, 'dst': f'{t.media}/Docs/seeding.mkv', 'bundle': 'b1'},
               {'op': 'move', 'src': sub, 'dst': f'{t.media}/Docs/seeding.srt', 'bundle': 'b1'},
               {'op': 'move', 'src': other, 'dst': f'{t.media}/Docs/done.iso'}]
        plan = t.plan(ops)
        res = engine.apply(plan, t.cfg, out=io.StringIO(), blocked={seeding: 'Seeding in qBittorrent: seeding.mkv, ratio 1.3'})
        self.assertEqual(res.status, 'partial')
        self.assertEqual(res.counts['skipped'], 2, 'the whole bundle stays')
        self.assertEqual(res.counts['moved'], 1)
        self.assertTrue(os.path.exists(seeding) and os.path.exists(sub))
        self.assertTrue(os.path.exists(f'{t.media}/Docs/done.iso'))
        self.assertTrue(any('Seeding in qBittorrent' in p for p in res.problems))


class DailyScan(unittest.TestCase):
    def test_due(self):
        at = '04:10'
        now = dt.datetime(2026, 11, 21, 5, 0)
        self.assertTrue(serve.scan_due(None, now, at), 'never ran')
        self.assertFalse(serve.scan_due(dt.datetime(2026, 11, 21, 4, 30), now, at), 'ran after today\'s time')
        self.assertTrue(serve.scan_due(dt.datetime(2026, 11, 21, 3, 0), now, at), 'ran before today\'s time')
        self.assertFalse(serve.scan_due(dt.datetime(2026, 11, 20, 23, 0), dt.datetime(2026, 11, 21, 3, 0), at), 'today\'s time not reached')


class HostScan(unittest.TestCase):
    def test_classify_by_image_and_name(self):
        kinds = hostscan.catalog()
        c = lambda image, name='x': hostscan.classify({'image': image, 'name': name}, kinds)  # noqa: E731
        self.assertEqual(c('lscr.io/linuxserver/qbittorrent:latest'), 'qbittorrent')
        self.assertEqual(c('ghcr.io/paperless-ngx/paperless-ngx:2.1@sha256:abc'), 'paperless')
        self.assertIsNone(c('clusterzx/paperless-ai:latest'), 'not Paperless itself')
        self.assertEqual(c('ghcr.io/karakeep-app/karakeep:release'), 'karakeep')
        self.assertIsNone(c('ghcr.io/karakeep-app/karakeep-chrome:release'))
        self.assertEqual(c('apache/tika:3.3.3.0'), 'tika')
        self.assertEqual(c('registry.example/immich-machine-x:release'), 'immich-ml')
        self.assertEqual(c('ghcr.io/immich-app/immich-server:release'), 'immich')
        self.assertEqual(c('plexinc/pms-docker'), 'plex')
        self.assertEqual(c('some/custom:1', 'radarr'), 'radarr', 'by container name')
        self.assertIsNone(c('postgres:16', 'db'))

    def test_signatures_need_the_service_itself(self):
        s = hostscan.signature
        self.assertTrue(s('ollama', 200, '{"version":"0.40.17"}'))
        self.assertFalse(s('ollama', 200, '<html>hello</html>'))
        self.assertTrue(s('tika', 200, 'Apache Tika 3.3.3'))
        self.assertTrue(s('radarr', 200, '{"status":"OK"}'))
        self.assertFalse(s('radarr', 404, ''))
        self.assertTrue(s('transmission', 409, '', {'X-Transmission-Session-Id': 'x'}))
        self.assertTrue(s('immich', 200, '{"res":"pong"}'))
        self.assertTrue(s('plex', 200, '<MediaContainer size="0" machineIdentifier="x"/>'))

    def test_scan_reads_no_file_contents(self):
        # Config paths are checked for existence only: the scan never opens them.
        import builtins
        opened = []
        real = builtins.open

        def spy(p, *a, **k):
            opened.append(str(p))
            return real(p, *a, **k)
        builtins.open = spy
        try:
            hostscan.native()
        finally:
            builtins.open = real
        for p in opened:
            self.assertFalse(any(x in p for x in ('config.xml', 'Preferences.xml', 'rclone.conf', 'info.json', 'nextcloud.cfg')), p)


if __name__ == '__main__':
    unittest.main()
