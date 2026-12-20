"""WP21-WP28 in the worker, against stub services on 127.0.0.1 (no real service is touched):
seeding torrents (qBittorrent, Transmission) mapped through the Docker path map; library roots and the opt-in
rescan (zero write calls when off, exactly one when on); Plex and Syncthing; snapshots as the plan preview's
safety net (same size and modified time only); backup repositories and databases as units the duplicates
card never looks inside; Ollama cloud models excluded, an OpenAI-compatible server used for embed.text.doc,
a basic-auth transcription service; Tika as a remote extractor that never receives a protected file and falls
back on an outage; Immich by SHA-1 with asset.read only (bulk-upload-check never called); Paperless by
SHA-256 with the MD5 fallback, and send_to only from an approved action plan; the LAN-only HTTP client."""
import base64
import hashlib
import importlib
import json
import os
import shutil
import sys
import tempfile
import threading
import unittest
import zipfile
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

TMP = tempfile.mkdtemp(prefix='afs-integ-')
NAS = os.path.join(TMP, 'nas')
SHARE = os.path.join(NAS, 'media')
DATA = os.path.join(TMP, 'data')
os.makedirs(SHARE)
os.makedirs(DATA)
ENV = {'NAS_ROOTS': SHARE, 'DATA_DIR': DATA, 'ORGANIZE_HASH_GB': '1'}
os.environ.update(ENV)
HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, '..'))
from afs_worker import config  # noqa: E402

importlib.reload(config)
from afs_worker import db, integrations, web  # noqa: E402
from afs_worker.integrations import http as ih  # noqa: E402

CALLS = []   # (method, path, headers) seen by the stubs
STUB = {}    # path -> handler(req) -> (status, body, headers)


class Stub(BaseHTTPRequestHandler):
    protocol_version = 'HTTP/1.1'

    def log_message(self, *a):
        pass

    def _do(self):
        n = int(self.headers.get('Content-Length') or 0)
        body = self.rfile.read(n) if n else b''
        CALLS.append((self.command, self.path, dict(self.headers), body))
        key = (self.command, self.path.split('?')[0])
        fn = STUB.get(key) or STUB.get(self.path.split('?')[0])
        st, out, hdrs = fn(self, body) if fn else (404, b'{}', {})
        if isinstance(out, (dict, list)):
            out = json.dumps(out).encode()
        elif isinstance(out, str):
            out = out.encode()
        self.send_response(st)
        for k, v in (hdrs or {}).items():
            self.send_header(k, v)
        self.send_header('Content-Length', str(len(out)))
        self.end_headers()
        self.wfile.write(out)

    do_GET = do_POST = do_PUT = _do


SRV = ThreadingHTTPServer(('127.0.0.1', 0), Stub)
threading.Thread(target=SRV.serve_forever, daemon=True).start()
BASE = f'http://127.0.0.1:{SRV.server_address[1]}'


def w(rel, content=b'x', mtime=None):
    p = os.path.join(SHARE, rel)
    os.makedirs(os.path.dirname(p), exist_ok=True)
    with open(p, 'wb') as f:
        f.write(content if isinstance(content, bytes) else content.encode())
    if mtime:
        os.utime(p, (mtime, mtime))
    return p


def row(id_, kind, state='enabled', **kw):
    r = {'id': id_, 'kind': kind, 'state': state, 'base_url': BASE, 'path_map': [], 'owned_roots': [], 'settings': {}, 'write_actions': [],
         'trust': 'read', 'has_key': True, 'evidence': {'candidates': []}}
    r.update(kw)
    return r


KEYS = {}
POSTED = []


def use(rows, protections=None):
    integrations.set_state({'integrations': rows, 'protections': protections or {'owned': [], 'in_use': []}, 'allow_remote': False})
    for r in rows:
        ih._breakers.pop(r['id'], None)


class Base(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        os.environ.update(ENV)
        importlib.reload(config)
        cls._key_for, cls._post = integrations.key_for, web.post
        integrations.key_for = lambda inst: KEYS.get(inst['id'])
        web.post = lambda path, body, ctype='application/json': POSTED.append((path, body)) or {}

    @classmethod
    def tearDownClass(cls):
        integrations.key_for, web.post = cls._key_for, cls._post

    def setUp(self):
        CALLS.clear()
        STUB.clear()
        POSTED.clear()
        KEYS.clear()
        ih.LOG.clear()


class Torrents(Base):
    def test_qbittorrent_seeding_file_is_in_use_through_the_path_map(self):
        dl = os.path.join(SHARE, 'downloads')
        STUB['/api/v2/torrents/info'] = lambda r, b: (200, [
            {'name': 'Show.S01', 'content_path': '/downloads/Show.S01', 'save_path': '/downloads', 'state': 'stalledUP', 'ratio': 1.31},
            {'name': 'film.mkv', 'content_path': '/downloads/film.mkv', 'save_path': '/downloads', 'state': 'downloading', 'ratio': 0.0},
            {'name': 'elsewhere', 'content_path': '/other/elsewhere', 'save_path': '/other', 'state': 'uploading', 'ratio': 2}], {})
        use([row('qbittorrent-1', 'qbittorrent', path_map=[{'service': '/downloads', 'host': dl, 'rw': True}])])
        KEYS['qbittorrent-1'] = {'api_key': 'test-key'}
        r = integrations.in_use([{'integration': 'qbittorrent-1', 'paths': [f'{dl}/Show.S01/e01.mkv', f'{dl}/film.mkv', f'{dl}/done.iso', dl]}])
        got = r['results']['qbittorrent-1']
        self.assertTrue(got['available'])
        self.assertEqual(set(got['in_use']), {f'{dl}/Show.S01/e01.mkv', f'{dl}/film.mkv', dl})
        self.assertIn('Seeding in qBittorrent: Show.S01, ratio 1.3', got['in_use'][f'{dl}/Show.S01/e01.mkv'])
        self.assertIn('Downloading', got['in_use'][f'{dl}/film.mkv'])
        self.assertEqual(CALLS[-1][2].get('Authorization'), 'Bearer test-key')
        self.assertTrue(all(m == 'GET' for m, *_ in CALLS), 'read-only: no torrent control')

    def test_down_client_is_not_available(self):
        use([row('qbittorrent-1', 'qbittorrent', base_url='http://127.0.0.1:9')])
        got = integrations.in_use([{'integration': 'qbittorrent-1', 'paths': ['/x']}])['results']['qbittorrent-1']
        self.assertFalse(got['available'])

    def test_transmission_session_dance(self):
        state = {'n': 0}

        def rpc(r, b):
            if r.headers.get('X-Transmission-Session-Id') != 'sid1':
                return 409, '', {'X-Transmission-Session-Id': 'sid1'}
            return 200, {'arguments': {'torrents': [{'name': 'a.iso', 'downloadDir': '/data', 'status': 6, 'uploadRatio': 0.5}]}}, {}
        STUB['/transmission/rpc'] = rpc
        use([row('transmission-1', 'transmission', has_key=False, path_map=[{'service': '/data', 'host': '/srv/t', 'rw': True}])])
        got = integrations.in_use([{'integration': 'transmission-1', 'paths': ['/srv/t/a.iso', '/srv/t/b.iso']}])['results']['transmission-1']
        self.assertEqual(list(got['in_use']), ['/srv/t/a.iso'])


class Libraries(Base):
    def test_arr_roots_and_rescan_only_when_opted_in(self):
        STUB['/api/v3/rootfolder'] = lambda r, b: (200, [{'path': '/movies'}], {})
        STUB[('POST', '/api/v3/command')] = lambda r, b: (201, {'id': 1}, {})
        movies = os.path.join(SHARE, 'movies')
        base = row('radarr-1', 'radarr', path_map=[{'service': '/movies', 'host': movies, 'rw': True}])
        KEYS['radarr-1'] = {'api_key': 'k'}
        use([base])
        roots = integrations.client('radarr-1').owned_roots()
        self.assertEqual(roots, [{'host_path': movies, 'label': 'Managed by Radarr', 'accept_new': True}])
        moves = [{'src': f'{SHARE}/inbox/new.mkv', 'dst': f'{movies}/New (2026)/new.mkv'}]
        # Rescan off: zero write calls.
        use([{**base, 'owned_roots': roots}])
        self.assertEqual(integrations.notify_applied('p0123456789ab', moves), [])
        self.assertFalse([c for c in CALLS if c[0] == 'POST'])
        # Rescan on: exactly one call for the affected root.
        use([{**base, 'owned_roots': roots, 'write_actions': ['rescan'], 'trust': 'write'}])
        done = integrations.notify_applied('p0123456789ab', moves)
        self.assertEqual(len(done), 1)
        self.assertEqual([(c[0], c[1]) for c in CALLS if c[0] == 'POST'], [('POST', '/api/v3/command')])
        self.assertEqual(json.loads([c for c in CALLS if c[0] == 'POST'][0][3])['name'], 'RescanMovie')
        # A move elsewhere: no call.
        CALLS.clear()
        integrations.notify_applied('p0123456789ab', [{'src': f'{SHARE}/a', 'dst': f'{SHARE}/b'}])
        self.assertFalse([c for c in CALLS if c[0] == 'POST'])

    def test_plex_libraries_and_partial_rescan(self):
        STUB['/library/sections'] = lambda r, b: (200, {'MediaContainer': {'Directory': [{'key': '3', 'title': 'Movies', 'Location': [{'path': '/data/movies'}]}]}}, {})
        STUB['/library/sections/3/refresh'] = lambda r, b: (200, '', {})
        use([row('plex-1', 'plex', path_map=[{'service': '/data', 'host': '/srv/media', 'rw': False}])])
        KEYS['plex-1'] = {'token': 't'}
        cl = integrations.client('plex-1')
        self.assertEqual(cl.owned_roots()[0]['host_path'], '/srv/media/movies')
        cl.act('rescan', {'paths': ['/srv/media/movies/New']})
        self.assertTrue(any(c[1].startswith('/library/sections/3/refresh?path=/data/movies') for c in CALLS))
        self.assertTrue(all(c[2].get('X-Plex-Token') == 't' for c in CALLS))

    def test_syncthing_synced_devices(self):
        STUB['/rest/config/folders'] = lambda r, b: (200, [{'id': 'abc', 'label': 'Backup', 'path': '/var/syncthing/Backup', 'devices': [{}, {}, {}, {}], 'type': 'sendreceive'}], {})
        use([row('syncthing-1', 'syncthing', path_map=[{'service': '/var/syncthing', 'host': '/srv/sync', 'rw': True}])])
        KEYS['syncthing-1'] = {'api_key': 'k'}
        got = integrations.client('syncthing-1').synced(['/srv/sync/Backup/a.txt', '/srv/other'])
        self.assertEqual(list(got), ['/srv/sync/Backup/a.txt'])
        self.assertEqual(got['/srv/sync/Backup/a.txt']['devices'], 3)
        self.assertEqual(CALLS[-1][2].get('X-Api-Key'), 'k')


class Snapshots(Base):
    def test_restorable_only_with_the_same_size_and_mtime(self):
        a = w('docs/a.txt', b'hello', mtime=1700000000)
        b = w('docs/b.txt', b'world', mtime=1700000000)
        snap = os.path.join(SHARE, '#snapshot', 'GMT-08-2026.11.16-04.00.02', 'docs')
        os.makedirs(snap)
        shutil.copy2(a, os.path.join(snap, 'a.txt'))
        with open(os.path.join(snap, 'b.txt'), 'wb') as f:
            f.write(b'world')   # same size, different mtime
        os.utime(os.path.join(snap, 'b.txt'), (1600000000, 1600000000))
        use([])
        fa = integrations.snapshot_fact(a)
        self.assertEqual(fa['label'], 'Restorable from the snapshot of 2026-11-16 04:00')
        self.assertIsNone(integrations.snapshot_fact(b))
        f = integrations.plan_facts([{'op': 'recycle', 'src': a, 'dst': '/x'}, {'op': 'recycle', 'src': b, 'dst': '/y'}])
        self.assertEqual(f['snapshot']['restorable'], 1)
        self.assertIn('1 of 2 recycled items', f['snapshot']['label'])
        self.assertEqual(integrations.find_markers()[0]['kind'], 'synology-snapshot')

    def test_synced_marker_needs_ack(self):
        w('sync/.stfolder/.keep', b'')
        p = w('sync/notes.txt', b'n')
        use([])
        f = integrations.plan_facts([{'op': 'recycle', 'src': p, 'dst': '/x'}])
        self.assertEqual(f['needs_ack'], ['synced'])
        self.assertEqual(f['synced'][0]['by'], 'Syncthing')


class Units(Base):
    def test_backup_repos_and_databases_are_units_the_duplicates_card_never_enters(self):
        from afs_worker import files_org
        root = os.path.join(SHARE, 'backups')
        same = os.urandom(8000)
        # restic, borg, kopia, a Postgres data folder, a Time Machine backup: each holds a chunk identical to a loose file.
        for rel in ('restic/config', 'restic/keys/k', 'restic/index/i', 'restic/snapshots/s', 'restic/data/00/chunk',
                    'borg/README', 'borg/config', 'borg/index.5', 'borg/data/0/1', 'kopia/kopia.repository.f', 'kopia/p0/chunk',
                    'pg/PG_VERSION', 'pg/base/1/1', 'tm/Backups.backupdb/mac/x'):
            w(os.path.join('backups', rel), same if rel.endswith(('chunk', '1/1', '0/1', '/x')) else os.urandom(50))
        w('backups/loose/copy.bin', same)
        w('backups/loose/copy2.bin', same)
        db.init()
        files_org.init()
        use([])
        rid = db.conn().execute("INSERT INTO org_runs (folder, status, created_at, updated_at, options) VALUES (?, 'queued', 0, 0, '{}')", (root,)).lastrowid
        files_org.ORGANIZER._run(rid)
        res = files_org.ORGANIZER.get(rid, with_ops=True)['result']
        units = {os.path.relpath(u['path'], root): (u['kind'], u['policy']) for u in res['units']}
        for name, kind in (('restic', 'restic'), ('borg', 'borg'), ('kopia', 'kopia'), ('pg', 'postgres'), ('tm', 'time-machine')):
            self.assertEqual(units.get(name), (kind, 'protected'), name)
        touched = [o.get('src') or o.get('path') for c in res['cards'] for o in c['ops']]
        for name in ('restic', 'borg', 'kopia', 'pg', 'tm'):
            self.assertFalse(any(x and x.startswith(os.path.join(root, name)) for x in touched), name)
        dup = next(c for c in res['cards'] if c['type'] == 'duplicates')
        self.assertEqual(dup['count'], 1, 'only the loose copies are duplicates')

    def test_integration_roots_are_left_out(self):
        from afs_worker import files_org
        root = os.path.join(SHARE, 'lib')
        same = os.urandom(6000)
        w('lib/movies/a.mkv', same)
        w('lib/inbox/a copy.mkv', same)
        w('lib/inbox/b copy.mkv', same)
        db.init()
        files_org.init()
        use([], {'owned': [{'host_path': os.path.join(root, 'movies'), 'label': 'Managed by Radarr', 'accept_new': True, 'integration': 'radarr-1'}], 'in_use': []})
        rid = db.conn().execute("INSERT INTO org_runs (folder, status, created_at, updated_at, options) VALUES (?, 'queued', 0, 0, '{}')", (root,)).lastrowid
        files_org.ORGANIZER._run(rid)
        res = files_org.ORGANIZER.get(rid, with_ops=True)['result']
        self.assertEqual([u['label'] for u in res['units'] if u['path'].endswith('movies')], ['Managed by Radarr'])
        touched = [o.get('src') for c in res['cards'] for o in c['ops']]
        self.assertFalse(any(x and '/movies' in x for x in touched))
        # The organizer run on the owned folder itself: nothing to suggest.
        rid = db.conn().execute("INSERT INTO org_runs (folder, status, created_at, updated_at, options) VALUES (?, 'queued', 0, 0, '{}')", (os.path.join(root, 'movies'),)).lastrowid
        files_org.ORGANIZER._run(rid)
        res = files_org.ORGANIZER.get(rid)['result']
        self.assertEqual(res['cards'], [])
        self.assertEqual(res['owned_by']['label'], 'Managed by Radarr')
        use([])


class AI(Base):
    def test_ollama_cloud_models_are_excluded(self):
        STUB['/api/tags'] = lambda r, b: (200, {'models': [{'name': 'gemma4:12b', 'capabilities': ['completion', 'vision']},
                                                           {'name': 'bge-m3', 'capabilities': ['embedding']},
                                                           {'name': 'gpt-oss:120b-cloud', 'capabilities': ['completion'], 'remote_host': 'https://ollama.com'}]}, {})
        use([row('ollama-2', 'ollama', has_key=False)])
        offers = integrations.client('ollama-2').offers()
        caps = {(o['cap'], o['model']): o for o in offers}
        self.assertIn(('vlm.chat', 'gemma4:12b'), caps)
        self.assertIn(('embed.text.doc', 'bge-m3'), caps)
        cloud = caps[('llm.chat', 'gpt-oss:120b-cloud')]
        self.assertFalse(cloud['local'])
        self.assertFalse(cloud['healthy'], 'excluded unless providers.allow_remote')

    def test_openai_compatible_server_serves_embed_text_doc(self):
        STUB['/v1/models'] = lambda r, b: (200, {'data': [{'id': 'nomic-embed-text'}, {'id': 'qwen3-8b'}]}, {})
        STUB[('POST', '/v1/embeddings')] = lambda r, b: (200, {'data': [{'index': i, 'embedding': [3.0, 4.0]} for i, _ in enumerate(json.loads(b)['input'])]}, {})
        use([row('openai-compat-1', 'openai-compat', has_key=False)])
        from afs_worker import providers
        providers.REGISTRY.invalidate()
        o = providers.REGISTRY.resolve('embed.text.doc', prefer='openai-compat-1')
        self.assertEqual((o['provider'], o['model']), ('openai-compat-1', 'nomic-embed-text'))
        v = providers.embed_doc(['a', 'b'], prefer='openai-compat-1')
        self.assertEqual(len(v), 2)
        self.assertAlmostEqual(float(v[0][0]), 0.6)

    def test_basic_auth_transcription_service(self):
        audio = w('rec/meeting.m4a', os.urandom(3000))
        secret_audio = w('rec/password reset.txt', b'secret')

        def guard(fn):
            def h(r, b):
                if r.headers.get('Authorization') != 'Basic ' + base64.b64encode(b'admin:pw').decode():
                    return 401, {'error': 'auth'}, {'WWW-Authenticate': 'Basic'}
                return fn(r, b)
            return h
        STUB['/health'] = lambda r, b: (200, {'ok': True}, {})
        STUB['/v1/models'] = guard(lambda r, b: (200, {'data': [{'id': 'parakeet'}]}, {}))
        STUB[('POST', '/v1/audio/transcriptions')] = guard(lambda r, b: (200, {'text': 'hello team'}, {}))
        inst = row('openai-audio-1', 'openai-audio', settings={'send_content': True})
        use([inst])
        KEYS['openai-audio-1'] = {'username': 'admin', 'password': 'wrong'}
        self.assertFalse(integrations.client('openai-audio-1').health()['ok'], 'wrong credentials fail the check')
        integrations._clients.clear()
        KEYS['openai-audio-1'] = {'username': 'admin', 'password': 'pw'}
        cl = integrations.client('openai-audio-1')
        self.assertTrue(cl.health()['ok'])
        self.assertEqual(cl.transcribe(audio, model='parakeet')['text'], 'hello team')
        with self.assertRaises(ih.HttpError):
            cl.transcribe(secret_audio)


class Extractors(Base):
    def test_tika_reads_what_the_built_ins_cannot_and_never_gets_a_protected_file(self):
        from afs_worker import extractors
        doc = w('docs/old.doc', b'\xd0\xcf\x11\xe0legacy word')
        secret = w('docs/passwords.doc', b'\xd0\xcf\x11\xe0hunter2')
        STUB[('PUT', '/tika')] = lambda r, b: (200, 'Legacy text from Tika', {})
        use([row('tika-1', 'tika', has_key=False, settings={'send_content': True})])
        self.assertEqual(extractors.extract(doc), ('tika', 'Legacy text from Tika'))
        self.assertEqual(extractors.extract(secret), ('protected', ''))
        self.assertEqual([c for c in CALLS if c[0] == 'PUT' and b'hunter2' in c[3]], [], 'the protected file was never sent')
        self.assertEqual(len([c for c in CALLS if c[0] == 'PUT']), 1)
        # Not allowed to send contents (the notice was not acknowledged): nothing is sent.
        CALLS.clear()
        use([row('tika-1', 'tika', has_key=False, settings={})])
        self.assertEqual(extractors.extract(doc), ('none', ''))
        self.assertFalse(CALLS)

    def test_outage_falls_back_to_the_built_ins(self):
        from afs_worker import extractors
        p = w('docs/r.docx', b'')
        with zipfile.ZipFile(os.path.join(SHARE, 'docs', 'r.docx'), 'w') as z:
            z.writestr('word/document.xml', '<w:p>built-in text</w:p>')
        use([row('tika-1', 'tika', base_url='http://127.0.0.1:9', has_key=False, settings={'send_content': True})])
        how, text = extractors.extract(p)
        self.assertEqual(how, 'office')
        self.assertIn('built-in text', text)


class Archives(Base):
    def test_immich_already_in_by_sha1_and_never_bulk_upload_check(self):
        data = os.urandom(5000)
        sha1 = hashlib.sha1(data).hexdigest()
        want = base64.b64encode(bytes.fromhex(sha1)).decode()
        STUB[('POST', '/api/search/metadata')] = lambda r, b: (200, {'assets': {'items': [{'id': 'a1', 'originalFileName': 'IMG_1.jpg'}] if json.loads(b)['checksum'] == want else []}}, {})
        use([row('immich-1', 'immich')])
        KEYS['immich-1'] = {'api_key': 'read-only'}
        got = integrations.already_in([sha1, '0' * 40])
        self.assertEqual(list(got), [sha1])
        self.assertEqual(got[sha1]['label'], 'Already in Immich (IMG_1.jpg)')
        self.assertTrue(all(c[2].get('X-Api-Key') == 'read-only' or c[2].get('x-api-key') == 'read-only' for c in CALLS))
        with self.assertRaises(ih.HttpError):
            integrations.client('immich-1').call('POST', '/api/assets/bulk-upload-check', body={})
        self.assertFalse([c for c in CALLS if 'bulk-upload-check' in c[1]])

    def test_paperless_sha256_md5_fallback_and_send_to_only_when_opted_in(self):
        pdf = w('scans/receipt.pdf', b'%PDF-1.4 receipt 42')
        md5 = hashlib.md5(open(pdf, 'rb').read()).hexdigest()

        def docs(r, b):
            q = r.path.split('checksum__iexact=')[1].split('&')[0]
            return 200, {'count': 1 if q == md5 else 0, 'results': [{'id': 7, 'title': 'Receipt'}] if q == md5 else []}, {}
        STUB['/api/documents/'] = docs
        use([row('paperless-1', 'paperless')])
        KEYS['paperless-1'] = {'token': 'view-only'}
        got = integrations.already_in(paths_=[pdf])
        self.assertEqual(got[pdf]['hash'], 'md5', 'an older instance: found by the MD5 fallback')
        self.assertTrue(all(c[2].get('Authorization') == 'Token view-only' for c in CALLS))
        cl = integrations.client('paperless-1')
        with self.assertRaises(ih.HttpError):
            cl.act('send_to', {'path': pdf})   # not opted in
        self.assertFalse([c for c in CALLS if c[0] == 'POST'])
        # An approved action plan runs send_to; the server's approval is checked first.
        STUB[('POST', '/api/documents/post_document/')] = lambda r, b: (200, '"task-1"', {})
        use([row('paperless-1', 'paperless', write_actions=['send_to'], trust='write')])
        integrations._clients.clear()
        fake = {'approved': False, 'action_plan': {'body': {'ops': [{'op': 'send_to', 'integration': 'paperless-1', 'path': pdf}]}}}
        old_get = web.get
        web.get = lambda path, timeout=15: fake
        try:
            self.assertEqual(integrations.run_action_plan('a0123456789ab'), {'error': 'not approved'})
            fake['approved'] = True
            r = integrations.run_action_plan('a0123456789ab')
        finally:
            web.get = old_get
        self.assertEqual(r['sent'][0]['task'], 'task-1')
        self.assertEqual(r['archived'], [pdf], 'confirmed by checksum afterwards')
        self.assertTrue(os.path.exists(pdf), 'the local file stays until a separate recycle plan')


class LanOnly(Base):
    def test_remote_addresses_and_redirects_off_the_lan_are_refused(self):
        for u in ('http://example.com/x', 'https://8.8.8.8/', 'http://user:pw@nas.lan/'):
            with self.assertRaises(ih.HttpError, msg=u):
                ih.request('GET', u)
        STUB['/hop'] = lambda r, b: (302, '', {'Location': 'http://example.com/steal'})
        with self.assertRaises(ih.HttpError):
            ih.request('GET', BASE + '/hop')
        STUB['/big'] = lambda r, b: (200, b'x' * (ih.MAX_BYTES + 10), {})
        with self.assertRaises(ih.HttpError):
            ih.request('GET', BASE + '/big', inst='big')
        self.assertTrue(all('Authorization' not in json.dumps(e) for e in ih.LOG), 'the log never holds headers')



class AddressLess(Base):
    def test_docker_mounts_and_snapshots_check_without_a_network_probe(self):
        snap = os.path.join(SHARE, '#snapshot')
        os.makedirs(os.path.join(snap, 'GMT-08-2026.11.20'), exist_ok=True)
        use([row('docker-mounts-1', 'docker-mounts', base_url=None, has_key=False, evidence={'candidates': [], 'roots_count': 63, 'containers': 74}),
             row('synology-snapshot-1', 'synology-snapshot', base_url=None, has_key=False, evidence={'candidates': [], 'marker': snap}),
             row('docker-mounts-2', 'docker-mounts', base_url=None, has_key=False, evidence={'candidates': []})])
        h = integrations.check('docker-mounts-1')
        self.assertTrue(h['ok'], h)
        self.assertIn('63 folders', h['detail'])
        self.assertEqual(CALLS, [], 'no network call')
        self.assertEqual(POSTED[-1][0], '/api/v1/internal/integrations/docker-mounts-1/health')
        self.assertTrue(integrations.check('synology-snapshot-1')['ok'])
        h = integrations.check('docker-mounts-2')
        self.assertFalse(h['ok'])
        self.assertIn('host scan', h['error'])
        self.assertNotIn('no address', h['error'])
        self.assertEqual(CALLS, [])


if __name__ == '__main__':
    unittest.main()
