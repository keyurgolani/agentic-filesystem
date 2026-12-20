"""The shared volume policy (afs_apply.volumes) on real filesystems: two tmpfs volumes and a
bind-mounted folder. Move domains, .afs-recycle and Synology recycle paths, writability."""
import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from afs_apply.volumes import VolumePolicy  # noqa: E402
from fsfixture import run_in_volumes  # noqa: E402


class PolicyTests(unittest.TestCase):
    def test_paths_without_a_filesystem(self):
        p = VolumePolicy(writable=['/srv/media/', '/srv/nas/media'], recycle='volume,/srv/nas=synology', volumes=['/srv/archive'])
        self.assertEqual(p.recycle_path('/srv/media/a/b.txt', '2026-11-21', 'p1'), '/srv/media/.afs-recycle/2026-11-21-p1/a/b.txt')
        self.assertEqual(p.recycle_path('/srv/nas/media/x.jpg', '2026-11-21', 'p1'),
                         '/srv/nas/media/#recycle/agentic-filesystem-2026-11-21-p1/x.jpg')
        self.assertEqual(p.recycle_path('/srv/media', '2026-11-21', 'p1'), '/srv/media/.afs-recycle/2026-11-21-p1')
        self.assertEqual(p.recycle_path('/srv/archive/old', '2026-11-21', 'p1'), '/srv/archive/.afs-recycle/2026-11-21-p1/old',
                         'a read-only volume still has a bin path (the applier refuses the write)')
        self.assertTrue(p.is_writable('/srv/media/a') and not p.is_writable('/srv/archive/a') and not p.is_writable('/srv/mediax'))
        self.assertTrue(VolumePolicy.in_a_bin('/srv/media/.afs-recycle/x') and VolumePolicy.in_a_bin('/srv/nas/media/#recycle'))
        self.assertFalse(VolumePolicy.in_a_bin('/srv/media/recycled'))
        with self.assertRaises(ValueError):
            VolumePolicy(writable=['/srv'], recycle='shred')

    def test_two_volumes_and_a_bind_mount(self):
        r = run_in_volumes(r'''
from afs_apply.volumes import VolumePolicy
for p in (os.path.join(A, 'x'), os.path.join(B, 'y'), os.path.join(A, 'sub', 'z')):
    open(p, 'w').write('data')
pol = VolumePolicy(writable=[A, B, C], recycle='volume,' + B + '=synology')
out = {
  'cross': pol.same_domain(os.path.join(A, 'x'), os.path.join(B, 'new')),
  'same': pol.same_domain(os.path.join(A, 'x'), os.path.join(A, 'deeper', 'new')),
  'bind': pol.same_domain(os.path.join(C, 'z'), os.path.join(A, 'x')),
  'rec_a': pol.recycle_path(os.path.join(A, 'x'), 's', 'p1'),
  'rec_b': pol.recycle_path(os.path.join(B, 'y'), 's', 'p1'),
  'rec_c': pol.recycle_path(os.path.join(C, 'z'), 's', 'p1'),
}
try:
    os.rename(os.path.join(A, 'x'), os.path.join(B, 'x'))
    out['exdev'] = False
except OSError as e:
    out['exdev'] = e.errno == 18
print(json.dumps({**out, 'A': A, 'B': B, 'C': C}))
''')
        self.assertFalse(r['cross'], 'two tmpfs volumes are two move domains')
        self.assertTrue(r['same'])
        self.assertTrue(r['bind'], 'a bind-mounted folder is on the filesystem it came from')
        self.assertTrue(r['exdev'], 'a rename across volumes fails: it would need a copy')
        self.assertEqual(r['rec_a'], os.path.join(r['A'], '.afs-recycle', 's-p1', 'x'))
        self.assertEqual(r['rec_b'], os.path.join(r['B'], '#recycle', 'agentic-filesystem-s-p1', 'y'))
        self.assertEqual(r['rec_c'], os.path.join(r['C'], '.afs-recycle', 's-p1', 'z'))


if __name__ == '__main__':
    unittest.main()
