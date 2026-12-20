"""The installer (WP8) against a local HTTP fixture: a verified file installs with a receipt and a
`current` link; a wrong sha256, an oversized body, a redirect to another host or a path-escaping
archive is refused and leaves nothing in data/models or data/tools; a verified cached copy is used
with no request at all; nothing downloads without an approved request from the server; a tool's
binaries land on data/tools/bin and the scan finds them. Stdlib only."""
import hashlib
import http.server
import importlib
import io
import json
import os
import sys
import tarfile
import tempfile
import threading
import zipfile
import unittest

TMP = tempfile.mkdtemp(prefix='afs-tools-')
ENV = {'DATA_DIR': os.path.join(TMP, 'data'), 'AFS_MODELS_DIR': os.path.join(TMP, 'models'), 'AFS_TOOLS_DIR': os.path.join(TMP, 'tools'),
       'AFS_DOWNLOAD_CACHE': ''}
os.environ.update(ENV)
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), '..'))

from afs_worker.tools import install as I  # noqa: E402
from afs_worker.tools import manifests as M  # noqa: E402

FILES = {}
HITS = []


class Handler(http.server.BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def do_GET(self):
        HITS.append(self.path)
        if self.path.startswith('/redirect'):
            self.send_response(302)
            self.send_header('Location', 'https://evil.example/x')
            self.end_headers()
            return
        body = FILES.get(self.path)
        if body is None:
            self.send_response(404)
            self.end_headers()
            return
        self.send_response(200)
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)


SRV = http.server.ThreadingHTTPServer(('127.0.0.1', 0), Handler)
threading.Thread(target=SRV.serve_forever, daemon=True).start()
BASE = f'http://127.0.0.1:{SRV.server_address[1]}'
ALLOWED = ['127.0.0.1']


def sha(b):
    return hashlib.sha256(b).hexdigest()


def model_entry(files):
    return {'id': 'tiny-model', 'provider': 'onnx-siglip2', 'revision': 'r1', 'repo': 'x/y', 'unlocks': ['embed.image'],
            'files': [{'path': p, 'role': p, 'size': len(b), 'sha256': sha(b)} for p, b in files]}


def url_for(entry, f):
    return BASE + '/' + f['path']


def clean():
    import shutil
    for k in ('AFS_MODELS_DIR', 'AFS_TOOLS_DIR'):
        shutil.rmtree(os.environ[k], ignore_errors=True)
    HITS.clear()


def leftovers(base):
    out = []
    for root, dirs, files in os.walk(base):
        out += [os.path.join(root, n) for n in dirs + files]
    return out


class Service(unittest.TestCase):
    """The always-on installer (decision 6): it claims approved requests (skipping one another runner took),
    reports bytes, percent and speed, retries a failed download, and never retries a refusal."""

    class Client:
        def __init__(self, installs, taken=()):
            self.installs, self.taken, self.posts = installs, set(taken), []

        def get(self, path, timeout=15):
            return {'installs': list(self.installs) if 'state=approved' in path else []}

        def post(self, path, body, ctype=None):
            self.posts.append((path, body))
            if path.endswith('/claim') and int(path.split('/')[-2]) in self.taken:
                raise OSError('409: the request is installing')
            return {}

    def setUp(self):
        os.environ.update(ENV)
        clean()
        self.orig = I.install_model
        I.install_model = lambda e, c, progress=None, **k: self.orig(e, c, allowed=ALLOWED, allow_http_loopback=True, url_for=url_for, progress=progress)
        self.addCleanup(lambda: setattr(I, 'install_model', self.orig))

    def req(self, rid, e):
        return {'id': rid, 'kind': 'model', 'entry_id': e['id'], 'entry_sha256': M.entry_sha256(e), 'consent_id': f'c{rid}'}

    def test_claims_installs_with_progress_and_skips_a_taken_one(self):
        FILES['/big.onnx'] = os.urandom(300_000)
        e = model_entry([('big.onnx', FILES['/big.onnx'])])
        cl = self.Client([self.req(1, e), self.req(2, e)], taken={2})
        I.serve(client=cl, log=lambda *a: None, once=True, find=lambda i: ('model', e))
        paths = [p for p, _ in cl.posts]
        self.assertEqual(paths[0], '/api/v1/internal/installer/heartbeat')
        self.assertIn('/api/v1/internal/installs/1/claim', paths)
        self.assertIn('/api/v1/internal/installs/2/claim', paths)
        self.assertFalse([b for p, b in cl.posts if p == '/api/v1/internal/installs/2/state'], 'the taken one is left alone')
        states = [b for p, b in cl.posts if p == '/api/v1/internal/installs/1/state']
        self.assertEqual(states[-1]['state'], 'done')
        live = [b for b in states if b['state'] == 'installing' and 'bytes' in b]
        self.assertTrue(live, 'bytes reported')
        self.assertEqual(live[-1]['total'], 300_000)
        self.assertIn('rate', live[-1])
        self.assertTrue(all(b['progress'] <= 99 for b in live))

    def test_a_failed_download_is_tried_again(self):
        body = b'B' * 2000
        e = model_entry([('later.onnx', body)])
        waits = []

        def sleep(s):
            waits.append(s)
            FILES['/later.onnx'] = body   # the network comes back
        cl = self.Client([self.req(3, e)])
        I.serve(client=cl, log=lambda *a: None, once=True, sleep=sleep, find=lambda i: ('model', e))
        states = [b for p, b in cl.posts if p == '/api/v1/internal/installs/3/state']
        self.assertTrue(any('retrying' in (b.get('note') or '') for b in states))
        self.assertEqual(states[-1]['state'], 'done')
        self.assertEqual(waits[0], 2)

    def test_a_refusal_is_not_retried(self):
        FILES['/bad.onnx'] = b'C' * 100
        e = model_entry([('bad.onnx', b'D' * 100)])
        waits = []
        cl = self.Client([self.req(4, e)])
        I.serve(client=cl, log=lambda *a: None, once=True, sleep=waits.append, find=lambda i: ('model', e))
        states = [b for p, b in cl.posts if p == '/api/v1/internal/installs/4/state']
        self.assertEqual(states[-1]['state'], 'failed')
        self.assertIn('sha256', states[-1]['error'])
        self.assertEqual(waits, [], 'no retry for a checksum')


class Installer(unittest.TestCase):
    def setUp(self):
        os.environ.update(ENV)
        clean()

    def test_verified_model_installs(self):
        FILES['/a.onnx'] = b'A' * 1000
        FILES['/b.json'] = b'{"x": 1}'
        e = model_entry([('a.onnx', FILES['/a.onnx']), ('b.json', FILES['/b.json'])])
        rec = I.install_model(e, 'c1', allowed=ALLOWED, allow_http_loopback=True, url_for=url_for)
        root = os.path.join(os.environ['AFS_MODELS_DIR'], 'tiny-model')
        self.assertEqual(os.readlink(os.path.join(root, 'current')), 'r1')
        self.assertEqual(rec['consent_id'], 'c1')
        self.assertEqual(rec['entry_sha256'], M.entry_sha256(e))
        self.assertEqual(open(os.path.join(root, 'current', 'a.onnx'), 'rb').read(), FILES['/a.onnx'])
        self.assertEqual(I.installed()['tiny-model']['version'], 'r1')

    def test_wrong_sha_leaves_nothing(self):
        FILES['/a.onnx'] = b'A' * 1000
        e = model_entry([('a.onnx', FILES['/a.onnx'])])
        e['files'][0]['sha256'] = sha(b'something else')
        with self.assertRaises(I.InstallError) as cm:
            I.install_model(e, 'c1', allowed=ALLOWED, allow_http_loopback=True, url_for=url_for)
        self.assertIn('sha256 mismatch', str(cm.exception))
        self.assertEqual(leftovers(os.environ['AFS_MODELS_DIR']), [])

    def test_oversize_is_refused(self):
        FILES['/big.bin'] = b'B' * 5000
        e = model_entry([('big.bin', FILES['/big.bin'])])
        e['files'][0]['size'] = 1000
        with self.assertRaises(I.InstallError) as cm:
            I.install_model(e, 'c1', allowed=ALLOWED, allow_http_loopback=True, url_for=url_for)
        self.assertIn('larger than the pinned size', str(cm.exception))
        self.assertEqual(leftovers(os.environ['AFS_MODELS_DIR']), [])

    def test_redirect_off_the_allowed_hosts(self):
        e = model_entry([('redirect', b'x')])
        with self.assertRaises(I.InstallError) as cm:
            I.install_model(e, 'c1', allowed=ALLOWED, allow_http_loopback=True, url_for=lambda en, f: BASE + '/redirect')
        self.assertIn('not an allowed download host', str(cm.exception))
        self.assertEqual(leftovers(os.environ['AFS_MODELS_DIR']), [])

    def test_plain_http_is_refused_without_the_test_switch(self):
        e = model_entry([('a.onnx', b'A')])
        with self.assertRaises(I.InstallError):
            I.install_model(e, 'c1', allowed=ALLOWED, url_for=url_for)

    def test_cache_is_used_without_a_request(self):
        cache = os.path.join(TMP, 'cache')
        os.environ['AFS_DOWNLOAD_CACHE'] = cache
        try:
            FILES['/c.onnx'] = b'C' * 3000
            e = model_entry([('c.onnx', FILES['/c.onnx'])])
            I.install_model(e, 'c1', allowed=ALLOWED, allow_http_loopback=True, url_for=url_for)
            self.assertEqual(HITS, ['/c.onnx'])
            self.assertTrue(os.path.isfile(os.path.join(cache, 'by-sha256', sha(FILES['/c.onnx']))))
            clean()
            rec = I.install_model(e, 'c2', allowed=ALLOWED, allow_http_loopback=True, url_for=url_for)
            self.assertEqual(HITS, [], 'served from the verified cache')
            self.assertEqual(rec['source'], 'cache')
            # A tampered cache entry is not used: the network copy is fetched and verified instead.
            clean()
            with open(os.path.join(cache, 'by-sha256', sha(FILES['/c.onnx'])), 'wb') as f:
                f.write(b'tampered')
            rec = I.install_model(e, 'c3', allowed=ALLOWED, allow_http_loopback=True, url_for=url_for)
            self.assertEqual(rec['source'], 'network')
        finally:
            os.environ['AFS_DOWNLOAD_CACHE'] = ''

    def _tar(self, members):
        buf = io.BytesIO()
        with tarfile.open(fileobj=buf, mode='w:xz') as t:
            for name, data, mode in members:
                ti = tarfile.TarInfo(name)
                ti.size = len(data)
                ti.mode = mode
                t.addfile(ti, io.BytesIO(data))
        return buf.getvalue()

    def _tool(self, blob):
        FILES['/ff.tar.xz'] = blob
        return {'id': 'ffmpeg', 'version': '9.9', 'unlocks': ['video.probe'],
                'platforms': {M.this_platform(): {'url': BASE + '/ff.tar.xz', 'size': len(blob), 'sha256': sha(blob)}},
                'install': {'type': 'tar.xz', 'strip': 1, 'bins': ['bin/ffprobe']}}

    def test_tool_installs_and_scan_finds_it(self):
        script = b'#!/bin/sh\necho "ffprobe version 9.9-test Copyright"\n'
        e = self._tool(self._tar([('ffmpeg-9.9/bin/ffprobe', script, 0o755), ('ffmpeg-9.9/LICENSE.txt', b'LGPL', 0o644)]))
        rec = I.install_tool(e, 'c1', allowed=ALLOWED, allow_http_loopback=True)
        self.assertEqual(rec['bins'], ['bin/ffprobe'])
        link = os.path.join(os.environ['AFS_TOOLS_DIR'], 'bin', 'ffprobe')
        self.assertTrue(os.path.islink(link))
        from afs_worker.tools import scan
        found = {b['id']: b for b in scan.binaries()}
        self.assertEqual(found['ffprobe']['version'], '9.9-test')
        self.assertEqual(found['ffprobe']['source'], 'app')
        I.remove('tool', 'ffmpeg')
        self.assertFalse(os.path.lexists(link))
        self.assertFalse(os.path.exists(os.path.join(os.environ['AFS_TOOLS_DIR'], 'ffmpeg')))

    def test_archive_escape_is_refused(self):
        e = self._tool(self._tar([('x/../../evil', b'boom', 0o644)]))
        with self.assertRaises(Exception):
            I.install_tool(e, 'c1', allowed=ALLOWED, allow_http_loopback=True)
        self.assertEqual([p for p in leftovers(os.environ['AFS_TOOLS_DIR'])], [])
        self.assertFalse(os.path.exists(os.path.join(TMP, 'evil')))


    def test_data_zip_installs_only_the_named_file_and_geo_uses_it(self):
        """The GeoNames list (decision 7): a zip whose one named file lands in data/tools/<id>/current; reverse
        lookups then name the place, preferring a bigger town close by over a hamlet next door."""
        rows = ['1\tHamlet\tHamlet\t\t38.950\t-119.970\tP\tPPL\tUS\t\tCA\t\t\t\t1100\t\t\t\t',
                '2\tSouth Lake Tahoe\tSouth Lake Tahoe\t\t38.933\t-119.984\tP\tPPL\tUS\t\tCA\t\t\t\t21000\t\t\t\t',
                '3\tLisbon\tLisbon\t\t38.717\t-9.133\tP\tPPLC\tPT\t\t14\t\t\t\t500000\t\t\t\t']
        buf = io.BytesIO()
        with zipfile.ZipFile(buf, 'w') as z:
            z.writestr('cities1000.txt', '\n'.join(rows) + '\n')
            z.writestr('../evil.txt', 'no')
        blob = buf.getvalue()
        FILES['/cities1000.zip'] = blob
        e = {'id': 'geonames-cities1000', 'version': 't1', 'unlocks': ['geo.reverse'],
             'platforms': {M.this_platform(): {'url': BASE + '/cities1000.zip', 'size': len(blob), 'sha256': sha(blob)}},
             'install': {'type': 'zip', 'files': ['cities1000.txt']}}
        I.install_tool(e, 'c1', allowed=ALLOWED, allow_http_loopback=True)
        cur = os.path.join(os.environ['AFS_TOOLS_DIR'], 'geonames-cities1000', 'current')
        self.assertEqual(sorted(os.listdir(cur)), ['cities1000.txt', 'receipt.json'])
        self.assertFalse(os.path.exists(os.path.join(TMP, 'evil.txt')))
        from afs_worker import geo
        p = geo.reverse(38.951, -119.971)
        self.assertEqual((p['city'], p['admin1'], p['country']), ('South Lake Tahoe', 'CA', 'United States'))
        self.assertEqual(geo.reverse(38.72, -9.14)['country'], 'Portugal')
        self.assertIsNone(geo.reverse(0.0, -150.0))   # the open sea
        bad = dict(e, install={'type': 'zip', 'files': ['missing.txt']}, version='t2')
        with self.assertRaises(I.InstallError):
            I.install_tool(bad, 'c1', allowed=ALLOWED, allow_http_loopback=True)
        I.remove('tool', 'geonames-cities1000')


class Republished(unittest.TestCase):
    """GeoNames portability: the city list is republished daily, so a fresh install without the cache gets a file that no
    longer matches the pin. It is not installed and not refused for good: it is kept by its sha256, the service reports
    needs_checksum with the observed checksum, size and date, and after the admin approves that exact file it installs from
    the kept copy, with no second download. A pinned copy in the cache still installs as before."""

    def setUp(self):
        os.environ.update(ENV)
        clean()

    def entry(self, pinned):
        buf = io.BytesIO()
        with zipfile.ZipFile(buf, 'w') as z:
            z.writestr('cities1000.txt', '3\tLisbon\tLisbon\t\t38.717\t-9.133\tP\tPPLC\tPT\t\t14\t\t\t\t500000\t\t\t\t\n')
        return buf.getvalue(), {'id': 'geonames-cities1000', 'version': '2026-11-22', 'unlocks': ['geo.reverse'], 'republished': 'daily',
                                'platforms': {M.this_platform(): {'url': BASE + '/cities1000.zip', 'size': len(pinned), 'sha256': sha(pinned)}},
                                'install': {'type': 'zip', 'files': ['cities1000.txt']}}

    def test_a_newer_file_waits_for_the_admin_then_installs_from_the_kept_copy(self):
        today, _ = self.entry(b'')
        today, e = self.entry(os.urandom(len(today) - 7))   # yesterday's copy: about the same size, other bytes
        FILES['/cities1000.zip'] = today
        with self.assertRaises(I.ChecksumChanged) as cm:
            I.install_tool(e, 'c1', allowed=ALLOWED, allow_http_loopback=True)
        obs = cm.exception.observed
        self.assertEqual((obs['sha256'], obs['size']), (sha(today), len(today)))
        self.assertFalse(os.path.exists(os.path.join(os.environ['AFS_TOOLS_DIR'], 'geonames-cities1000')), 'nothing installed yet')
        # The service reports it as a question for the admin, never as a failure or a retry.
        cl = Service.Client([{'id': 9, 'kind': 'tool', 'entry_id': e['id'], 'entry_sha256': M.entry_sha256(e), 'consent_id': 'c9'}])
        orig = I.install_tool
        I.install_tool = lambda en, c, progress=None, **k: orig(en, c, allowed=ALLOWED, allow_http_loopback=True, progress=progress, **k)
        try:
            I.serve(client=cl, log=lambda *a: None, once=True, find=lambda i: ('tool', e))
        finally:
            I.install_tool = orig
        st = [b for p, b in cl.posts if p == '/api/v1/internal/installs/9/state']
        self.assertEqual(st[-1]['state'], 'needs_checksum')
        self.assertEqual(st[-1]['observed']['sha256'], sha(today))
        # Approved: the request carries the exact checksum; it installs from the kept copy (no request to the host).
        HITS.clear()
        FILES.pop('/cities1000.zip')
        rec = I.install_tool(e, 'c10', allowed=ALLOWED, allow_http_loopback=True, accept={'sha256': sha(today), 'size': len(today)})
        self.assertEqual(HITS, [])
        self.assertEqual((rec['approved_sha256'], rec['pinned_sha256']), (sha(today), e['platforms'][M.this_platform()]['sha256']))
        from afs_worker import geo
        self.assertEqual(geo.reverse(38.72, -9.14)['country'], 'Portugal')
        # A different file than the one approved is still refused to wait (asked again), never installed.
        I.remove('tool', 'geonames-cities1000')
        FILES['/cities1000.zip'] = today + b'x'
        with self.assertRaises(I.InstallError):
            I.install_tool(e, 'c11', allowed=ALLOWED, allow_http_loopback=True, accept={'sha256': sha(b'something else'), 'size': len(today)})
        self.assertFalse(os.path.exists(os.path.join(os.environ['AFS_TOOLS_DIR'], 'geonames-cities1000', 'current')))

    def test_the_pinned_copy_still_installs(self):
        pinned, e = self.entry(b'')
        e['platforms'][M.this_platform()].update(size=len(pinned), sha256=sha(pinned))
        FILES['/cities1000.zip'] = pinned
        rec = I.install_tool(e, 'c1', allowed=ALLOWED, allow_http_loopback=True)
        self.assertNotIn('approved_sha256', rec)
        I.remove('tool', 'geonames-cities1000')

    def test_an_entry_that_is_not_republished_is_refused_as_before(self):
        today, _ = self.entry(b'')
        today, e = self.entry(os.urandom(len(today)))
        del e['republished']
        FILES['/cities1000.zip'] = today
        with self.assertRaises(I.InstallError) as cm:
            I.install_tool(e, 'c1', allowed=ALLOWED, allow_http_loopback=True, accept={'sha256': sha(today), 'size': len(today)})
        self.assertNotIsInstance(cm.exception, I.ChecksumChanged)


class Consent(unittest.TestCase):
    """run() installs only what the server lists as approved, for this exact manifest entry."""

    class Client:
        def __init__(self, installs):
            self.installs, self.posts = installs, []

        def get(self, path, timeout=15):
            return {'installs': list(self.installs) if 'state=approved' in path else []}

        def post(self, path, body, ctype=None):
            self.posts.append((path, body))
            return {}

    def setUp(self):
        os.environ.update(ENV)
        clean()

    def test_no_approval_no_download(self):
        cl = self.Client([])
        self.assertEqual(I.run('yunet-2023mar', client=cl, log=lambda *a: None), 1)
        self.assertEqual(HITS, [])
        self.assertEqual(cl.posts, [])

    def test_changed_manifest_needs_new_consent(self):
        cl = self.Client([{'id': 7, 'kind': 'model', 'entry_id': 'yunet-2023mar', 'entry_sha256': '0' * 64, 'consent_id': 'k'}])
        self.assertEqual(I.run(client=cl, log=lambda *a: None), 1)
        self.assertEqual(cl.posts[-1][1]['state'], 'failed')
        self.assertIn('changed since the consent', cl.posts[-1][1]['error'])
        self.assertEqual(HITS, [])
        self.assertEqual(leftovers(os.environ['AFS_MODELS_DIR']) if os.path.exists(os.environ['AFS_MODELS_DIR']) else [], [])


class Manifests(unittest.TestCase):
    def test_entries_are_pinned(self):
        for m in M.models():
            for f in m['files']:
                self.assertRegex(f['sha256'], r'^[0-9a-f]{64}$')
                self.assertGreater(f['size'], 0)
            self.assertRegex(m['revision'], r'^[0-9a-f]{40}$')
        for t in M.tools():
            for plat, p in t['platforms'].items():
                self.assertTrue(p['url'].startswith('https://'))
                self.assertRegex(p['sha256'], r'^[0-9a-f]{64}$')
                self.assertGreater(p['size'], 0)

    def test_recommendations_fit_the_device(self):
        # A CPU-only worker is offered the CPU model first; a GPU worker the GPU one; unknown keeps the manifest order.
        self.assertEqual(M.recommendations('embed.image', cuda=False)[0], 'siglip2-base-256')
        self.assertEqual(M.recommendations('embed.image', cuda=True)[0], 'siglip2-so400m-384')
        self.assertEqual(M.recommendations('embed.image'), [m['id'] for m in M.models() if 'embed.image' in m['unlocks']])

    def test_hash_is_canonical(self):
        e = {'b': 1, 'a': [1, {'z': 'é', 'y': 2}]}
        self.assertEqual(M.canonical(e), '{"a":[1,{"y":2,"z":"é"}],"b":1}')
        self.assertEqual(M.entry_sha256(e), hashlib.sha256(M.canonical(e).encode()).hexdigest())


if __name__ == '__main__':
    unittest.main()
