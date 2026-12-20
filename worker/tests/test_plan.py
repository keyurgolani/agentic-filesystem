"""Plan builder rules: bundles, collisions, subtree, roots, junk. Stdlib only (runs on the host too)."""
import os
import sys
import unicodedata
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), '..'))
os.environ.setdefault('PHOTO_WARN_PREFIXES', '/srv/nas/media/adult')

from afs_worker import config, paths, plan  # noqa: E402

config.SENSITIVE_PREFIXES = ['/srv/nas/media/adult']

ROOTS = ['/srv/nas/media', '/srv/nas/homes']
CATS = [{'key': 'food', 'name': 'Food'}, {'key': 'travel', 'name': 'Travel'}, {'key': 'family', 'name': 'Family & friends'},
        {'key': 'docs', 'name': 'Receipts & docs'}]
BASE = '/srv/nas/media/photos/inbox'


def setUpModule():
    # Another module's tests may have reloaded config with their own shares.
    config.SHARES = list(ROOTS)
    # The phase 1 model: the shares are writable Synology shares (now AFS_WRITABLE_VOLUMES, AFS_RECYCLE).
    config.WRITE_ROOTS = list(ROOTS)
    config.RECYCLE = 'xdg,' + ','.join(r + '=synology' for r in ROOTS)
    config.SENSITIVE_PREFIXES = ['/srv/nas/media/adult']


class Files:
    def __init__(self):
        self.files = []

    def add(self, path, kind=None, meta=None, size=100):
        d, n = os.path.split(path)
        f = {'id': len(self.files) + 1, 'path': path, 'dir': d, 'name': n, 'kind': kind or paths.kind_of(n),
             'size': size, 'meta': meta or {}}
        self.files.append(f)
        return f


def build(files, photos, options=None, existing=None, folder=BASE):
    existing = existing or {}
    return plan.build_plan(plan_id='pt1', stamp='2026-11-21', folder=folder, files=files, photos=photos,
                           categories=CATS, options=options or {}, list_dir=lambda d: existing.get(d, []), roots=ROOTS)


def moves(p):
    return {op['src']: op['dst'] for op in p['ops']}


class BundleTests(unittest.TestCase):
    def test_live_photo_by_content_identifier(self):
        fs = Files()
        a = fs.add(f'{BASE}/IMG_0001.HEIC', meta={'cid': 'ABC-1'})
        v = fs.add(f'{BASE}/clips/live_0001.MOV', meta={'cid': 'ABC-1'})
        b = plan.make_bundles(fs.files)
        self.assertEqual(len(b), 1)
        self.assertEqual({m['id'] for m in b[0]['members']}, {a['id'], v['id']})
        p = build(fs.files, {a['id']: {'category': 'travel'}})
        self.assertEqual(moves(p), {a['path']: f'{BASE}/Travel/IMG_0001.HEIC', v['path']: f'{BASE}/Travel/live_0001.MOV'})

    def test_live_photo_by_base_name_heic_and_jpg(self):
        fs = Files()
        h = fs.add(f'{BASE}/IMG_0145.HEIC')
        hm = fs.add(f'{BASE}/IMG_0145.MOV')
        j = fs.add(f'{BASE}/IMG_0739.JPG')
        jm = fs.add(f'{BASE}/img_0739.mov')
        lone = fs.add(f'{BASE}/IMG_0611.MOV')
        p = build(fs.files, {h['id']: {'category': 'food'}, j['id']: {'category': 'family'}})
        m = moves(p)
        self.assertEqual(m[hm['path']], f'{BASE}/Food/IMG_0145.MOV')
        self.assertEqual(m[jm['path']], f'{BASE}/Family & friends/img_0739.mov')
        self.assertNotIn(lone['path'], m, 'a video with no photo stays put')

    def test_content_identifier_wins_over_base_name(self):
        fs = Files()
        a = fs.add(f'{BASE}/IMG_1.HEIC', meta={'cid': 'X'})
        b = fs.add(f'{BASE}/IMG_2.HEIC', meta={'cid': 'Y'})
        v = fs.add(f'{BASE}/IMG_1.MOV', meta={'cid': 'Y'})
        p = build(fs.files, {a['id']: {'category': 'food'}, b['id']: {'category': 'travel'}})
        self.assertEqual(moves(p)[v['path']], f'{BASE}/Travel/IMG_1.MOV')

    def test_aae_and_edited_variant(self):
        fs = Files()
        o = fs.add(f'{BASE}/IMG_1234.HEIC')
        e = fs.add(f'{BASE}/IMG_E1234.HEIC')
        aae = fs.add(f'{BASE}/IMG_1234.AAE')
        oaae = fs.add(f'{BASE}/IMG_O1234.AAE')
        p = build(fs.files, {o['id']: {'category': 'food'}, e['id']: {'category': 'travel'}})
        m = moves(p)
        for f in (o, e, aae, oaae):
            self.assertEqual(os.path.dirname(m[f['path']]), f'{BASE}/Food', f['name'])
        self.assertEqual(p['ops'][0]['src'], o['path'], 'the original leads the bundle')

    def test_xmp_both_names(self):
        fs = Files()
        j = fs.add(f'{BASE}/DSC_7.jpg')
        x1 = fs.add(f'{BASE}/DSC_7.xmp')
        x2 = fs.add(f'{BASE}/DSC_7.jpg.xmp')
        p = build(fs.files, {j['id']: {'category': 'travel'}})
        m = moves(p)
        self.assertEqual(m[x1['path']], f'{BASE}/Travel/DSC_7.xmp')
        self.assertEqual(m[x2['path']], f'{BASE}/Travel/DSC_7.jpg.xmp')

    def test_raw_and_jpeg_pair(self):
        fs = Files()
        r = fs.add(f'{BASE}/IMG_9.CR2')
        j = fs.add(f'{BASE}/IMG_9.JPG')
        b = plan.make_bundles(fs.files)
        self.assertEqual(len(b), 1)
        self.assertEqual(b[0]['primary']['id'], j['id'])
        self.assertIn(r['id'], b[0]['roles'])

    def test_takeout_json_quirks(self):
        names = ['IMG_1234.JPG', 'IMG_1234(1).JPG', 'PXL_20230101_101010.jpg', 'IMG_5.HEIC',
                 'Screenshot_2019-05-21-12-34-56-123_com.whatsapp.jpg', 'metadata.json']
        nm = {paths.fold(n): n for n in names}
        cases = {
            'IMG_1234.JPG.json': 'IMG_1234.JPG',
            'IMG_1234.JPG.supplemental-metadata.json': 'IMG_1234.JPG',
            'img_1234.jpg.supplemental-metad.json': 'IMG_1234.JPG',
            'IMG_1234.JPG.supp.json': 'IMG_1234.JPG',
            'IMG_1234.JPG(1).json': 'IMG_1234(1).JPG',
            'IMG_1234.JPG.supplemental-metadata(1).json': 'IMG_1234(1).JPG',
            'PXL_20230101_101010.jpg.supplemental-metadata.json': 'PXL_20230101_101010.jpg',
            'Screenshot_2019-05-21-12-34-56-123_com.whatsap.json': 'Screenshot_2019-05-21-12-34-56-123_com.whatsapp.jpg',
            'IMG_5.json': 'IMG_5.HEIC',
            'metadata.json': None,
            'print-subscriptions.json': None,
        }
        for js, want in cases.items():
            self.assertEqual(plan.takeout_target(js, nm), want, js)

    def test_takeout_json_moves_with_photo(self):
        fs = Files()
        j = fs.add(f'{BASE}/IMG_1234.JPG')
        js = fs.add(f'{BASE}/IMG_1234.JPG.supplemental-metadata.json')
        album = fs.add(f'{BASE}/metadata.json')
        p = build(fs.files, {j['id']: {'category': 'food'}})
        m = moves(p)
        self.assertEqual(m[js['path']], f'{BASE}/Food/IMG_1234.JPG.supplemental-metadata.json')
        self.assertNotIn(album['path'], m)


class CollisionTests(unittest.TestCase):
    def test_case_insensitive_collision_renames_whole_bundle(self):
        fs = Files()
        j = fs.add(f'{BASE}/IMG_1.JPG')
        v = fs.add(f'{BASE}/IMG_1.MOV')
        x = fs.add(f'{BASE}/IMG_1.JPG.xmp')
        p = build(fs.files, {j['id']: {'category': 'food'}}, existing={f'{BASE}/Food': ['img_1.jpg']})
        m = moves(p)
        self.assertEqual(m[j['path']], f'{BASE}/Food/IMG_1 (2).JPG')
        self.assertEqual(m[v['path']], f'{BASE}/Food/IMG_1 (2).MOV')
        self.assertEqual(m[x['path']], f'{BASE}/Food/IMG_1 (2).JPG.xmp')
        self.assertEqual(p['summary']['renamed'], 1)

    def test_collision_on_any_member_moves_the_suffix(self):
        fs = Files()
        j = fs.add(f'{BASE}/IMG_1.JPG')
        v = fs.add(f'{BASE}/IMG_1.MOV')
        p = build(fs.files, {j['id']: {'category': 'food'}},
                  existing={f'{BASE}/Food': ['IMG_1.mov', 'IMG_1 (2).JPG']})
        m = moves(p)
        self.assertEqual(m[j['path']], f'{BASE}/Food/IMG_1 (3).JPG')
        self.assertEqual(m[v['path']], f'{BASE}/Food/IMG_1 (3).MOV')

    def test_nfc_nfd_collision(self):
        fs = Files()
        nfc = unicodedata.normalize('NFC', 'Café.jpg')
        nfd = unicodedata.normalize('NFD', 'Café.jpg')
        j = fs.add(f'{BASE}/{nfc}')
        p = build(fs.files, {j['id']: {'category': 'food'}}, existing={f'{BASE}/Food': [nfd]})
        self.assertEqual(moves(p)[j['path']], f'{BASE}/Food/Café (2).jpg')

    def test_two_sources_same_name(self):
        fs = Files()
        a = fs.add(f'{BASE}/a/DSC_1.jpg')
        b = fs.add(f'{BASE}/b/dsc_1.JPG')
        p = build(fs.files, {a['id']: {'category': 'travel'}, b['id']: {'category': 'travel'}})
        m = moves(p)
        self.assertEqual(m[a['path']], f'{BASE}/Travel/DSC_1.jpg')
        self.assertEqual(m[b['path']], f'{BASE}/Travel/dsc_1 (2).JPG')
        plan.validate_ops(p['ops'], ROOTS)

    def test_validate_rejects_duplicate_targets_case_folded(self):
        ops = [{'src': f'{BASE}/a.jpg', 'dst': f'{BASE}/X/A.JPG'}, {'src': f'{BASE}/b/a.jpg', 'dst': f'{BASE}/x/a.jpg'}]
        with self.assertRaises(plan.PlanError):
            plan.validate_ops(ops, ROOTS)


class SafetyTests(unittest.TestCase):
    def test_never_into_own_subtree(self):
        with self.assertRaises(plan.PlanError):
            plan.validate_ops([{'src': f'{BASE}/trip', 'dst': f'{BASE}/trip/Travel/trip'}], ROOTS)
        self.assertTrue(paths.is_within(f'{BASE}/trip/x', f'{BASE}/trip'))
        self.assertFalse(paths.is_within(f'{BASE}/trip2/x', f'{BASE}/trip'))

    def test_every_path_under_a_root(self):
        fs = Files()
        j = fs.add(f'{BASE}/IMG_1.JPG')
        with self.assertRaises(paths.PathError):
            build(fs.files, {j['id']: {'category': 'food'}}, options={'dest': 'other', 'dest_folder': '/srv/photos'})
        with self.assertRaises(plan.PlanError):
            plan.validate_ops([{'src': f'{BASE}/a.jpg', 'dst': '/tmp/a.jpg'}], ROOTS)
        with self.assertRaises(paths.PathError):
            paths.normalize('/srv/nas/media/../../etc/passwd', ROOTS)

    def test_share_root_and_system_folders_refused(self):
        fs = Files()
        j = fs.add(f'{BASE}/IMG_1.JPG')
        with self.assertRaises(plan.PlanError):
            build(fs.files, {j['id']: {'category': 'food'}}, options={'dest': 'other', 'dest_folder': '/srv/nas/media'})
        with self.assertRaises(plan.PlanError):
            build(fs.files, {j['id']: {'category': 'food'}}, options={'dest': 'other', 'dest_folder': '/srv/nas/media/#recycle/x'})

    def test_no_moves_across_shares(self):
        fs = Files()
        j = fs.add(f'{BASE}/IMG_1.JPG')
        with self.assertRaises(plan.PlanError):
            build(fs.files, {j['id']: {'category': 'food'}}, options={'dest': 'other', 'dest_folder': '/srv/nas/homes/me/Pictures'})

    def test_junk_rules(self):
        for d in ('@eaDir', '#snapshot', '#recycle', '.thumbnails', '.hidden', 'Photos Library.photoslibrary', 'cache',
                  'node_modules', 'Thumbnails'):
            self.assertTrue(paths.skip_dir(d), d)
        for d in ('2019', 'Wedding', 'Cache Creek trip'):
            self.assertFalse(paths.skip_dir(d), d)
        for n in ('._IMG_1.JPG', '.DS_Store', 'Thumbs.db', '.hidden.jpg'):
            self.assertTrue(paths.junk_file(n), n)
        self.assertFalse(paths.junk_file('IMG_1.JPG'))

    def test_junk_and_unanalysed_never_move(self):
        fs = Files()
        good = fs.add(f'{BASE}/IMG_1.JPG')
        tiny = fs.add(f'{BASE}/icon.png')  # analysis marked it junk: not in `photos`
        p = build(fs.files, {good['id']: {'category': 'food'}})
        self.assertIn(good['path'], moves(p))
        self.assertNotIn(tiny['path'], moves(p))

    def test_sensitive_folder_warns(self):
        fs = Files()
        j = fs.add('/srv/nas/media/adult/x/IMG_1.JPG')
        p = build(fs.files, {j['id']: {'category': 'food'}}, folder='/srv/nas/media/adult/x')
        self.assertTrue(p['summary']['warnings'])


class OptionTests(unittest.TestCase):
    def setUp(self):
        self.fs = Files()
        self.a = self.fs.add(f'{BASE}/sub/IMG_1.JPG', size=10)
        self.av = self.fs.add(f'{BASE}/sub/IMG_1.MOV', size=5)
        self.b = self.fs.add(f'{BASE}/IMG_2.JPG', size=20)
        self.c = self.fs.add(f'{BASE}/IMG_3.JPG', size=30)
        self.d = self.fs.add(f'{BASE}/Food/IMG_4.JPG', size=40)
        self.photos = {
            self.a['id']: {'category': 'food', 'dup_extra': True, 'year': 2019},
            self.b['id']: {'category': 'unsure', 'year': 2020},
            self.c['id']: {'category': 'travel', 'year': 2021},
            self.d['id']: {'category': 'food', 'year': 2018},
        }

    def test_defaults(self):
        p = build(self.fs.files, self.photos)
        m = moves(p)
        self.assertEqual(m[self.a['path']], f'{BASE}/Duplicates/IMG_1.JPG')
        self.assertEqual(m[self.av['path']], f'{BASE}/Duplicates/IMG_1.MOV')
        self.assertNotIn(self.b['path'], m, 'unsure stays by default')
        self.assertNotIn(self.d['path'], m, 'already in place')
        self.assertEqual(p['summary']['in_place'], 1)
        self.assertEqual(p['summary']['unsure_left'], 1)
        self.assertEqual(p['summary']['duplicates'], {'files': 2, 'bytes': 15, 'to': 'folder'})

    def test_recycle_and_unsure_folder_and_years(self):
        p = build(self.fs.files, self.photos, options={'duplicates': 'recycle', 'unsure': 'folder', 'group_by_year': True})
        m = moves(p)
        rec = '/srv/nas/media/#recycle/agentic-filesystem-2026-11-21-pt1/photos/inbox/sub'
        self.assertEqual(m[self.a['path']], f'{rec}/IMG_1.JPG')
        self.assertEqual(m[self.av['path']], f'{rec}/IMG_1.MOV')
        self.assertEqual(m[self.b['path']], f'{BASE}/Unsure/IMG_2.JPG')
        self.assertEqual(m[self.c['path']], f'{BASE}/Travel/2021/IMG_3.JPG')
        self.assertEqual(m[self.d['path']], f'{BASE}/Food/2018/IMG_4.JPG')
        kinds = {op['src']: op['op'] for op in p['ops']}
        self.assertEqual(kinds[self.a['path']], 'recycle')
        self.assertEqual(kinds[self.c['path']], 'move')
        self.assertEqual((p['version'], p['organizer']), (2, 'photos'))
        self.assertEqual(p['counts']['Travel'], 1)

    def test_other_destination(self):
        p = build(self.fs.files, self.photos, options={'dest': 'other', 'dest_folder': '/srv/nas/media/Sorted'})
        self.assertEqual(moves(p)[self.c['path']], '/srv/nas/media/Sorted/Travel/IMG_3.JPG')
        self.assertEqual(moves(p)[self.d['path']], '/srv/nas/media/Sorted/Food/IMG_4.JPG')

    def test_bundle_with_a_keeper_is_not_a_duplicate(self):
        fs = Files()
        h = fs.add(f'{BASE}/IMG_7.HEIC')
        j = fs.add(f'{BASE}/IMG_7.JPG')
        p = build(fs.files, {h['id']: {'category': 'food', 'dup_extra': True}, j['id']: {'category': 'food'}})
        self.assertEqual(os.path.dirname(moves(p)[h['path']]), f'{BASE}/Food')

    def test_summary_text(self):
        p = build(self.fs.files, self.photos)
        txt = plan.plan_text(p, lambda n: f'{n} B')
        self.assertIn('Duplicates', txt)
        self.assertIn('afs-apply pt1', txt)


if __name__ == '__main__':
    unittest.main()
