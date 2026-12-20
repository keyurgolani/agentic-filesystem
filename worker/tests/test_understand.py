"""Folder understanding (WP-F1): every kind on a synthetic 40-folder fixture (code projects in many languages, photo
dumps, document sets, backup copies, wrappers, installers, media libraries, app data), why lines of at most 15 words,
the local model only where the rules are unsure (and never over the markers), the GPU check, and corrections as rules.
Stdlib only (runs on the host)."""
import importlib
import os
import shutil
import struct
import sys
import tempfile
import unittest
import zipfile

TMP = tempfile.mkdtemp(prefix='afs-und-')
SHARE = os.path.join(TMP, 'nas', 'media')
DATA = os.path.join(TMP, 'data')
os.makedirs(SHARE)
os.makedirs(DATA)
ENV = {'NAS_ROOTS': SHARE, 'DATA_DIR': DATA, 'ORGANIZE_HASH_GB': '1'}
os.environ.update(ENV)
HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, '..'))

from afs_worker import config  # noqa: E402

importlib.reload(config)
from afs_worker import db, files_org, questions, understand  # noqa: E402

ROOT = os.path.join(SHARE, 'Downloads')


def use_own_env():
    os.environ.update(ENV)
    importlib.reload(config)
    old = getattr(db._local, 'conn', None)
    if old is not None:
        old.close()
        db._local.conn = None


def w(rel, content=b'x', mtime=None):
    p = os.path.join(ROOT, rel)
    os.makedirs(os.path.dirname(p), exist_ok=True)
    with open(p, 'wb') as f:
        f.write(content if isinstance(content, bytes) else content.encode())
    if mtime:
        os.utime(p, (mtime, mtime))
    return p


def jpeg(make, model, when):
    """A tiny JPEG with an EXIF APP1 segment (Make, Model, DateTimeOriginal)."""
    def ascii_entry(tag, text, off):
        b = text.encode() + b'\x00'
        return struct.pack('<HHII', tag, 2, len(b), off), b
    # IFD0 at 8: 3 entries (Make, Model, ExifIFD pointer), then the strings, then the Exif IFD.
    ifd0_n = 3
    data_off = 8 + 2 + ifd0_n * 12 + 4
    e1, s1 = ascii_entry(0x010F, make, data_off)
    e2, s2 = ascii_entry(0x0110, model, data_off + len(s1))
    exif_off = data_off + len(s1) + len(s2)
    e3 = struct.pack('<HHII', 0x8769, 4, 1, exif_off)
    d_off = exif_off + 2 + 12 + 4
    e4, s4 = ascii_entry(0x9003, when, d_off)
    tiff = b'II*\x00' + struct.pack('<I', 8) + struct.pack('<H', ifd0_n) + e1 + e2 + e3 + b'\x00' * 4 + s1 + s2 + \
        struct.pack('<H', 1) + e4 + b'\x00' * 4 + s4
    app1 = b'Exif\x00\x00' + tiff
    return b'\xff\xd8' + b'\xff\xe1' + struct.pack('>H', len(app1) + 2) + app1 + b'\xff\xda\x00\x02' + os.urandom(3000) + b'\xff\xd9'


EXPECT = {}


def expect(name, kind):
    EXPECT[os.path.join(ROOT, name)] = kind


def build():
    # Code projects in many languages (each a unit: kept whole), and a bare git repo.
    for name, marker in [('web-app', 'package.json'), ('py-tool', 'pyproject.toml'), ('rusty', 'Cargo.toml'), ('gosvc', 'go.mod'),
                         ('javalib', 'pom.xml'), ('rubygem', 'Gemfile'), ('phpsite', 'composer.json'), ('cproj', 'CMakeLists.txt')]:
        w(f'{name}/{marker}', '{}')
        w(f'{name}/src/main.txt', 'code ' * 200)
        expect(name, 'code')
    w('web-app/package-lock.json', '{}')
    w('web-app/node_modules/left-pad/index.js', 'module.exports = 1;\n' * 400)
    w('web-app/.git/HEAD', 'ref: refs/heads/main\n')
    w('dotnet/App.sln', 'sln')
    w('dotnet/Program.cs', 'class P {}')
    expect('dotnet', 'code')
    w('scratch-repo/.git/HEAD', 'ref: refs/heads/main\n')
    w('scratch-repo/notes.txt', 'hi')
    expect('scratch-repo', 'git')
    # Photo dumps: two with phone EXIF, one without, a screenshots folder.
    for i in range(16):
        w(f'Trip photos 2019/IMG_{i:04d}.jpg', jpeg('Apple', 'iPhone 8', f'2019:06:{3 + i % 12:02d} 10:00:00'))
        w(f'Camera Roll/PXL_{i:04d}.jpg', jpeg('Google', 'Pixel 7', '2023:01:05 09:00:00'))
        w(f'Old pics/pic{i}.jpg', os.urandom(2000))
        w(f'Screens/Screenshot 2024-01-{1 + i:02d}.png', os.urandom(1500))
    expect('Trip photos 2019', 'photos')
    expect('Camera Roll', 'photos')
    expect('Old pics', 'photos')
    expect('Screens', 'photos')
    # Document collections (a protected one is never opened).
    for i in range(8):
        w(f'Taxes/{2019 + i % 5}/return-{i}.pdf', f'%PDF tax return {i}' * 80)
        w(f'Manuals/manual-{i}.pdf', f'%PDF manual {i}' * 80)
        w(f'Letters/letter-{i}.docx', f'letter {i}' * 600)
        w(f'Notes/note-{i}.md', f'# Note {i}\nsome words' * 30)
    w('Notes/passwords-export.csv', 'site,user,password')
    for n in ('Taxes', 'Manuals', 'Letters', 'Notes'):
        expect(n, 'documents')
    # A backup copy (most files identical to Letters) and one named like a backup.
    for i in range(8):
        with open(os.path.join(ROOT, f'Letters/letter-{i}.docx'), 'rb') as f:
            w(f'Backup/letter-{i}.docx', f.read())
    w('Backup/extra.txt', 'only here' * 600)
    expect('Backup', 'backup')
    for i in range(5):
        w(f'old backup 2018/file-{i}.dat', os.urandom(5000))
    expect('old backup 2018', 'backup')
    # Wrappers: a Drive export holding one folder, a numbered archive, an X/X chain.
    w('drive-download-20240301T1010Z-001/Holiday Recipes/pie.txt', 'pie' * 400)
    w('drive-download-20240301T1010Z-001/Holiday Recipes/cake.txt', 'cake' * 400)
    expect('drive-download-20240301T1010Z-001', 'wrapper')
    w('Archive3/a.txt', 'a' * 900)
    w('Archive3/sub/b.txt', 'b' * 900)
    expect('Archive3', 'wrapper')
    w('Project Notes/Project Notes/today.md', 'hello\n' * 400)
    expect('Project Notes', 'wrapper')
    # Installers.
    for n in ('setup-tool-2.3.dmg', 'App.exe', 'thing.msi', 'other.pkg'):
        w(f'installers/{n}', os.urandom(4000), mtime=1680000000)
        w(f'More Installers/{n}', os.urandom(4000), mtime=1600000000)
    expect('installers', 'installers')
    expect('More Installers', 'installers')
    # Music and media libraries.
    for a in ('First Album', 'Second Album', 'Third'):
        for t in range(3):
            w(f'Music from Sam/{a}/{t + 1:02d} Song.mp3', os.urandom(3000))
    expect('Music from Sam', 'music')
    for t in range(4):
        w(f'Single Album/{t + 1:02d} Track.flac', os.urandom(3000))
    expect('Single Album', 'music')
    for t in ('Arrival (2016)', 'Heat (1995)', 'Up (2009)'):
        w(f'Movies/{t}/{t}.mkv', os.urandom(5000))
    expect('Movies', 'media')
    w('Show/Season 01/S01E01.mkv', os.urandom(4000))
    w('Show/Season 02/S02E01.mkv', os.urandom(4000))
    expect('Show', 'media')
    # App data: a restic repository, a PostgreSQL folder, a live SQLite database.
    for d in ('data', 'index', 'keys', 'snapshots'):
        os.makedirs(os.path.join(ROOT, 'restic-repo', d), exist_ok=True)
    w('restic-repo/config', 'x')
    w('restic-repo/data/ab/abcdef', os.urandom(3000))
    expect('restic-repo', 'repository')
    w('pgdata/PG_VERSION', '16')
    w('pgdata/base/1/123', os.urandom(2000))
    os.makedirs(os.path.join(ROOT, 'pgdata', 'global'), exist_ok=True)
    expect('pgdata', 'repository')
    w('appstate/app.db', os.urandom(2000))
    w('appstate/app.db-wal', os.urandom(100))
    expect('appstate', 'repository')
    # App libraries: an Obsidian vault, a Lightroom catalog, a Calibre library.
    w('Vault/.obsidian/app.json', '{}')
    w('Vault/Daily.md', 'today')
    expect('Vault', 'library')
    w('Lightroom/Catalog.lrcat', os.urandom(2000))
    expect('Lightroom', 'library')
    w('Books/metadata.db', os.urandom(2000))
    w('Books/Author/Title (1)/book.epub', os.urandom(2000))
    expect('Books', 'library')
    # Videos, a mixed folder, an empty one.
    for i in range(6):
        w(f'Clips/clip{i}.mp4', os.urandom(3000))
    expect('Clips', 'videos')
    w('Stuff/a.pdf', 'pdf' * 300)
    w('Stuff/b.jpg', os.urandom(900))
    w('Stuff/c.mp3', os.urandom(900))
    w('Stuff/d.zip', os.urandom(900))
    w('Stuff/e.bin', os.urandom(900))
    expect('Stuff', 'mixed')
    os.makedirs(os.path.join(ROOT, 'Empty Folder', 'deeper'))
    expect('Empty Folder', 'empty')
    # An archive already extracted next to its folder.
    w('Holiday/a.txt', 'content of a' * 50)
    w('Holiday/b.txt', 'content of b' * 50)
    with zipfile.ZipFile(os.path.join(ROOT, 'Holiday.zip'), 'w') as z:
        z.writestr('Holiday/a.txt', 'content of a' * 50)
        z.writestr('Holiday/b.txt', 'content of b' * 50)
    expect('Holiday.zip', 'extracted')
    # Loose files at the top.
    for i in range(10):
        w(f'invoice-{i:04d}.pdf', f'invoice {i}' * 200, mtime=1700000000 + i * 86400 * 20)
    w('Report.docx', 'r1' * 2000, mtime=1707000000)
    w('Report final.docx', 'r2' * 2000, mtime=1708000000)
    w('Report final (2).docx', 'r3' * 2000, mtime=1709300000)
    expect('', 'loose')


def run_for(folder):
    rid = db.conn().execute("INSERT INTO org_runs (folder, status, created_at, updated_at, options) VALUES (?, 'queued', 0, 0, '{}')",
                            (folder,)).lastrowid
    files_org.ORGANIZER._run(rid)
    return rid, files_org.ORGANIZER.get(rid, with_ops=True)


class UnderstandTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        build()
        use_own_env()
        db.init()
        files_org.init()
        understand.init()
        cls.rid, cls.out = run_for(ROOT)
        cls.u = cls.out['result']['understanding']
        cls.rows = {(r['path'] if r['dir'] or r['kind'] == 'extracted' else ''): r for r in cls.u['rows']}

    @classmethod
    def tearDownClass(cls):
        shutil.rmtree(TMP, ignore_errors=True)

    def test_every_kind_on_the_fixture(self):
        got = {}
        for p, kind in EXPECT.items():
            key = '' if p == os.path.join(ROOT, '') else p
            row = self.rows.get(key)
            got[os.path.basename(p) or '(loose)'] = (kind, row and row['kind'])
        right = sum(1 for k, (want, have) in got.items() if want == have)
        wrong = {k: v for k, v in got.items() if v[0] != v[1]}
        self.assertGreaterEqual(len(EXPECT), 40)
        self.assertGreaterEqual(right / len(EXPECT), 0.9, wrong)
        # The ones a wrong guess would hurt are always right.
        for name in ('web-app', 'py-tool', 'rusty', 'Trip photos 2019', 'Backup', 'drive-download-20240301T1010Z-001', 'restic-repo',
                     'pgdata', 'Music from Sam', 'Holiday.zip'):
            self.assertEqual(got[name][0], got[name][1], name)

    def test_treatments_follow_kinds(self):
        r = self.rows
        self.assertEqual(r[os.path.join(ROOT, 'web-app')]['treatment'], 'whole')
        self.assertEqual(r[os.path.join(ROOT, 'Trip photos 2019')]['treatment'], 'photos')
        self.assertEqual(r[os.path.join(ROOT, 'Backup')]['treatment'], 'ask')
        self.assertEqual(r[os.path.join(ROOT, 'restic-repo')]['treatment'], 'protected')
        self.assertEqual(r[os.path.join(ROOT, 'drive-download-20240301T1010Z-001')]['treatment'], 'unwrap')
        self.assertEqual(r[os.path.join(ROOT, 'Holiday.zip')]['treatment'], 'recycle')
        self.assertEqual(r['']['treatment'], 'sort')

    def test_every_why_is_short_and_plain(self):
        for row in self.u['rows']:
            self.assertTrue(row['why'], row['name'])
            self.assertLessEqual(len(row['why'].split(' ')), 15, row['why'])
            self.assertNotIn(SHARE, row['why'])

    def test_whys_say_what_was_measured(self):
        r = self.rows
        self.assertIn('package.json', r[os.path.join(ROOT, 'web-app')]['why'])
        self.assertIn('git history', r[os.path.join(ROOT, 'web-app')]['why'])
        self.assertEqual(r[os.path.join(ROOT, 'web-app')]['facts'].get('lang'), 'Node.js')
        self.assertIn('Letters', r[os.path.join(ROOT, 'Backup')]['why'])
        self.assertIn('%', r[os.path.join(ROOT, 'Backup')]['why'])
        trip = r[os.path.join(ROOT, 'Trip photos 2019')]
        self.assertIn('phone', trip['why'])
        self.assertIn('2019', trip['why'])
        self.assertIn('Holiday Recipes', r[os.path.join(ROOT, 'drive-download-20240301T1010Z-001')]['why'])

    def test_rebuildable_caches_are_offered_with_their_size(self):
        row = self.rows[os.path.join(ROOT, 'web-app')]
        self.assertTrue(any(c['path'].endswith('node_modules') and c['bytes'] > 0 for c in row.get('caches') or []))
        self.assertGreater(self.u['caches']['bytes'], 0)

    def test_a_protected_file_is_never_opened(self):
        self.assertGreaterEqual(self.u['how']['not_opened'], 1)

    def test_exif_camera(self):
        cam, when = understand.exif_camera(os.path.join(ROOT, 'Trip photos 2019', 'IMG_0001.jpg'))
        self.assertEqual(cam, 'Apple iPhone 8')
        self.assertTrue(when.startswith('2019:06:'))
        self.assertEqual(understand.exif_camera(os.path.join(ROOT, 'Old pics', 'pic1.jpg')), (None, None))

    def test_the_model_only_where_unsure_and_never_over_markers(self):
        asked = []

        def fake(prompt, schema, model, **kw):
            asked.append(prompt)
            if 'Stuff' in prompt:
                return {'kind': 'documents', 'confidence': 0.8, 'why': 'Receipts and a manual'}
            if 'web-app' in prompt:
                return {'kind': 'photos', 'confidence': 0.99, 'why': 'Holiday photos'}
            return {'kind': 'mixed', 'confidence': 0.3, 'why': 'This answer is far too long to be a why line, it rambles on and on and on'}
        tree = files_org.Tree(ROOT)
        tree.scan()
        res = files_org.ORGANIZER._cards(tree, self.rid)
        orig = (config.SUMMARY_MODEL, config.OLLAMA_URL)
        from afs_worker import providers
        busy = providers.busy
        try:
            config.SUMMARY_MODEL, config.OLLAMA_URL = 'gemma4:12b', 'http://ollama.invalid'
            providers.busy = lambda m: None
            db.conn().execute('DELETE FROM understand_cache')
            u = understand.understand(tree, res, files_org, complete=fake)
            rows = {r['path']: r for r in u['rows']}
            stuff = rows[os.path.join(ROOT, 'Stuff')]
            self.assertEqual((stuff['kind'], stuff['source'], stuff['why']), ('documents', 'model', 'Receipts and a manual'))
            self.assertEqual(rows[os.path.join(ROOT, 'web-app')]['kind'], 'code')        # markers win
            self.assertFalse(any('web-app' in p for p in asked), 'a unit with markers is not asked about')
            self.assertLessEqual(len(asked), understand.LLM_MAX)
            for r in u['rows']:
                self.assertLessEqual(len(r['why'].split(' ')), 15)
            # Cached: a second pass asks nothing.
            n = len(asked)
            understand.understand(tree, res, files_org, complete=fake)
            self.assertEqual(len(asked), n)
            # A large model in the GPU: no call at all, and the reason is named.
            providers.busy = lambda m: 'qwen3:32b is loaded (20.0 GB)'
            db.conn().execute('DELETE FROM understand_cache')
            u = understand.understand(tree, res, files_org, complete=fake)
            self.assertEqual(len(asked), n)
            self.assertIn('qwen3', u['llm']['waiting'])
        finally:
            config.SUMMARY_MODEL, config.OLLAMA_URL = orig
            providers.busy = busy

    def test_a_correction_is_a_rule_and_wins(self):
        p = os.path.join(ROOT, 'Stuff')
        out = files_org.ORGANIZER.correct(self.rid, p, treatment='whole')
        row = next(r for r in out['understanding']['rows'] if r['path'] == p)
        self.assertEqual((row['treatment'], row['source']), ('whole', 'you'))
        self.assertTrue(any(r['key'] == 'kind' and r['folder'] == p for r in questions.list_rules('files')))
        # A new analysis keeps it.
        _, run = run_for(ROOT)
        row = next(r for r in run['result']['understanding']['rows'] if r['path'] == p)
        self.assertEqual(row['treatment'], 'whole')
        files_org.ORGANIZER.correct(self.rid, p, forget=True)
        _, run = run_for(ROOT)
        row = next(r for r in run['result']['understanding']['rows'] if r['path'] == p)
        self.assertEqual(row['treatment'], 'tidy')
        with self.assertRaises(ValueError):
            files_org.ORGANIZER.correct(self.rid, os.path.join(ROOT, 'restic-repo'), treatment='tidy')

    def test_a_backup_copy_is_asked_in_plain_words(self):
        qs = questions.files_questions(self.rid, self.out["result"], questions.rules_for('files', ROOT))
        q = next(q for q in qs if q['folder'] == os.path.join(ROOT, 'Backup'))
        self.assertIn('a copy you keep as-is, or a folder you still use', q['prompt'])
        self.assertNotIn('working folder', q['prompt'] + str(q['options']))
        self.assertIn('identical to Letters', q['why'])

    def test_the_inspector_row(self):
        row = understand.row_for(os.path.join(ROOT, 'web-app'))
        self.assertEqual(row['kind'], 'code')


if __name__ == '__main__':
    unittest.main()
