"""Unit detectors (ARCHITECTURE §7.6): folders that are one thing and must not be split.

A unit is {root, type, label, markers, policy, confidence, source}:
- atomic: moves only as a whole (a git repo, a project, an album, a Lightroom catalog);
- protected: no op inside it, and the organizers never move it (a backup repository, a database's data
  folder, a compose stack's data); their chunk files look like junk or duplicates and must never be touched;
- app-owned: left out entirely (Nextcloud data, Frigate recordings, a .photoslibrary, and every root an
  integration reports: Docker bind mounts, Radarr root folders, Plex libraries, torrent download folders).

Detectors run per folder on its child names (no file is opened), nearest first: a nested project inside a
git repo stays part of that repo because the repo is a unit and is never entered. `IntegrationUnitSource`
turns the integrations' owned and in-use roots into app-owned units; `detect_dir` asks every registered
detector, highest policy first.
"""
import os
import re

POLICY_RANK = {'app-owned': 0, 'protected': 1, 'atomic': 2}


class Unit(dict):
    """A dict with attribute access: root, type, label, policy, markers, confidence, source."""
    __getattr__ = dict.get


class UnitDetector:
    id = 'base'
    policy = 'atomic'
    priority = 50          # lower runs first; the first match wins

    def match(self, path, names, dirs):
        """`names`: the folder's child names (files and folders); `dirs`: the ones that are folders."""
        raise NotImplementedError

    def unit(self, path, label, markers=(), policy=None, confidence=1.0, type_=None):
        return Unit(root=path, type=type_ or self.id, label=label, markers=list(markers)[:6], policy=policy or self.policy,
                    confidence=confidence, source=f'detector:{self.id}')


DETECTORS = []


def register(cls):
    DETECTORS.append(cls())
    DETECTORS.sort(key=lambda d: (d.priority, d.id))
    return cls


def detect_dir(path, names, dirs):
    """The unit a folder is (given its child names), or None."""
    low = {n.lower() for n in names}
    ldirs = {d.lower() for d in dirs}
    best = None
    for d in DETECTORS:
        u = d.match(path, (names, low), (dirs, ldirs))
        if u and (best is None or POLICY_RANK[u.policy] < POLICY_RANK[best.policy]):
            best = u
            if u.policy == 'app-owned':
                break
    return best


def detectors():
    return [{'id': d.id, 'policy': d.policy, 'priority': d.priority} for d in DETECTORS]


class IntegrationUnitSource:
    """Owned and in-use roots from the integrations (server-side protections) as app-owned units."""

    def __init__(self, protections):
        self.owned = [(r['host_path'].rstrip('/'), r) for r in (protections or {}).get('owned', []) if r.get('host_path')]
        self.in_use = [(r['host_path'].rstrip('/'), r) for r in (protections or {}).get('in_use', []) if r.get('host_path')]
        self._units = None

    def units(self):
        if self._units is not None:
            return self._units
        out = [Unit(root=p, type='integration', label=r.get('label') or 'Managed by another app', policy='app-owned', markers=[],
                    confidence=1.0, source=f"integration:{r.get('integration')}", accept_new=bool(r.get('accept_new'))) for p, r in self.owned]
        out += [Unit(root=p, type='in-use', label=r.get('label') or 'In use by another app', policy='app-owned', markers=[],
                     confidence=1.0, source=f"integration:{r.get('client') or r.get('integration')}", accept_new=True) for p, r in self.in_use]
        self._units = out
        return out

    def covering(self, path):
        """The unit an integration owns at or above `path`, or None."""
        best = None
        for u in self.units():
            if path == u.root or path.startswith(u.root + '/'):
                if best is None or len(u.root) > len(best.root):
                    best = u
        return best

    def inside(self, path):
        """Units strictly below `path` (a folder holding them must not move either)."""
        return [u for u in self.units() if u.root.startswith(path.rstrip('/') + '/')]


from . import builtin  # noqa: E402,F401  (registers the built-in detectors)
