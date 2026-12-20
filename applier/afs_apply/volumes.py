"""Volumes as the applier sees them: which host paths are writable, where a recycled path goes, and
which moves stay on one filesystem (stdlib only; the worker uses the same code for its plans).

Policy comes from the applier's own settings (AFS_WRITABLE_VOLUMES, AFS_RECYCLE, AFS_HOME_PREFIXES),
never from a plan. Recycle strategies, per writable volume:
  volume    <volume>/.afs-recycle/<stamp>-<plan>/<path below the volume>
  synology  <volume>/#recycle/agentic-filesystem-<stamp>-<plan>/<path below the volume>
  xdg       the home's ~/.local/share/Trash/files or the filesystem's .Trash-<uid>/files, in an
            agentic-filesystem-<stamp>-<plan>/ folder (the desktop Trash lists it)
Every recycle is a rename on the volume's own filesystem; nothing ever empties a bin.
"""
import os

from . import settings as _settings

PREFIX = 'agentic-filesystem'
BIN_NAMES = ('#recycle', '.afs-recycle')


def is_within(child, parent):
    if not parent:
        return False
    if parent == '/':
        return child.startswith('/')
    return child == parent or child.startswith(parent.rstrip('/') + '/')


def _clean(p):
    p = str(p).strip()
    return p.rstrip('/') or '/'


def mount_top_by_dev(p, to_fs=lambda x: x):
    """The mount point of the filesystem p is on: walk up while st_dev stays the same."""
    q = p
    while q != '/' and not os.path.lexists(to_fs(q)):
        q = os.path.dirname(q)
    try:
        dev = os.lstat(to_fs(q)).st_dev
    except OSError:
        return '/'
    while q != '/':
        up = os.path.dirname(q)
        try:
            if os.lstat(to_fs(up)).st_dev != dev:
                return q
        except OSError:
            return q
        q = up
    return '/'


class VolumePolicy:
    def __init__(self, writable=(), recycle='volume', volumes=(), home_prefixes=('/home',), uid=None, to_fs=None, mount_top=None):
        self.writable = sorted({_clean(w) for w in writable if str(w).startswith('/')}, key=len, reverse=True)
        self.volumes = sorted({_clean(v) for v in volumes if str(v).startswith('/')}, key=len, reverse=True)
        self.default, self.per = _settings.recycle_rules(recycle)
        self.homes = [_clean(h) for h in home_prefixes if str(h).startswith('/')]
        self.uid = os.getuid() if uid is None and hasattr(os, 'getuid') else (uid if uid is not None else 1000)
        self.to_fs = to_fs or (lambda x: x)
        self._mount_top = mount_top or (lambda p: mount_top_by_dev(p, self.to_fs))

    @classmethod
    def from_values(cls, v, **kw):
        """From settings values ({'volumes.writable': [...], ...})."""
        return cls(writable=v.get('volumes.writable') or [], recycle=v.get('volumes.recycle') or 'volume',
                   volumes=v.get('volumes.folders') or [], home_prefixes=v.get('volumes.home_prefixes') or ['/home'], **kw)

    # ---------------------------------------------------------------- writability

    def writable_root(self, p):
        return next((w for w in self.writable if is_within(p, w)), None)

    def is_writable(self, p):
        return self.writable_root(p) is not None

    def strategy(self, root):
        for path, s in self.per:
            if root and is_within(root, path):
                return s
        return self.default

    # ---------------------------------------------------------------- recycle

    def _root(self, p):
        return self.writable_root(p) or next((v for v in self.volumes if is_within(p, v)), None)

    def recycle_bin(self, p):
        """(bin, top, strategy): the folder that holds per-plan recycle folders, and the folder that
        recycled paths are kept relative to."""
        root = self._root(p)
        s = self.strategy(root)
        if root and s == 'synology':
            return os.path.join(root, '#recycle'), root, s
        if root and s == 'volume':
            return os.path.join(root, '.afs-recycle'), root, s
        # xdg: the home's own Trash when the home is on the same filesystem, else the filesystem's .Trash-<uid>.
        for h in self.homes:
            if p.startswith(h + '/'):
                home = '/'.join(p.split('/')[:len(h.split('/')) + 1])
                if self._mount_top(home) == self._mount_top(p):
                    return os.path.join(home, '.local/share/Trash/files'), home, 'xdg'
        top = self._mount_top(p)
        return os.path.join(top, f'.Trash-{self.uid}', 'files'), top, 'xdg'

    @staticmethod
    def folder_name(strategy, stamp, plan_id):
        return f'{stamp}-{plan_id}' if strategy == 'volume' else f'{PREFIX}-{stamp}-{plan_id}'

    def recycle_dir(self, p, stamp, plan_id):
        bin_, _, s = self.recycle_bin(p)
        return os.path.join(bin_, self.folder_name(s, stamp, plan_id))

    def recycle_path(self, p, stamp, plan_id):
        """Where p goes when plan `plan_id` recycles it."""
        bin_, top, s = self.recycle_bin(p)
        rel = os.path.relpath(p, top)
        base = os.path.join(bin_, self.folder_name(s, stamp, plan_id))
        return base if rel == '.' else os.path.join(base, rel)

    @staticmethod
    def in_a_bin(p):
        """True for paths inside any recycle bin or Trash (only recycle ops may go there)."""
        segs = p.split('/')
        return any(b in segs for b in BIN_NAMES) or '/.local/share/Trash/' in p + '/' or any(s.startswith('.Trash-') for s in segs)

    # ---------------------------------------------------------------- move domains

    def device(self, p):
        """st_dev of p, or of its nearest existing ancestor (a move domain)."""
        q = p
        while True:
            try:
                return os.lstat(self.to_fs(q)).st_dev
            except OSError:
                if q == '/':
                    return None
                q = os.path.dirname(q)

    def same_domain(self, a, b):
        da, db = self.device(a), self.device(b)
        return da is not None and da == db

    def describe(self):
        return {'writable': self.writable, 'recycle': {'default': self.default, 'per_volume': dict(self.per)}}
