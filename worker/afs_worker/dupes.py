"""Duplicates and similar shots.

- Exact copies: same SHA-1.
- Near-identical copies: 256-bit pHash within PHASH_MAX_DISTANCE bits and aspect within
  ASPECT_TOLERANCE (re-saves and resizes). Both count toward space to free.
- Similar shots: image cosine >= SIMILAR_COSINE, taken within SIMILAR_WINDOW_S of each other
  on the same camera. They become stacks with a top pick and never count as space to free.
"""
from collections import defaultdict

import numpy as np

from . import config, paths


class DSU:
    def __init__(self):
        self.p = {}

    def find(self, a):
        p = self.p
        p.setdefault(a, a)
        while p[a] != a:
            p[a] = p[p[a]]
            a = p[a]
        return a

    def union(self, a, b):
        ra, rb = self.find(a), self.find(b)
        if ra != rb:
            self.p[max(ra, rb)] = min(ra, rb)

    def groups(self):
        out = defaultdict(list)
        for a in list(self.p):
            out[self.find(a)].append(a)
        return [sorted(g) for g in out.values() if len(g) > 1]


def popcount_rows(x):
    """Bit counts of each row of a uint8 array."""
    return np.unpackbits(x, axis=-1).sum(axis=-1)


def near_pairs(ids, phashes, aspects, max_dist=None, aspect_tol=None, chunks=16, bucket_cap=4000):
    """Pairs (i, j) of near-identical photos, found by multi-index hashing.

    With `chunks` 16-bit chunks and at most `max_dist` <= 15 differing bits, two matching hashes
    share at least one identical chunk, so every true pair is a candidate.
    """
    max_dist = config.PHASH_MAX_DISTANCE if max_dist is None else max_dist
    aspect_tol = config.ASPECT_TOLERANCE if aspect_tol is None else aspect_tol
    n = len(ids)
    if n < 2:
        return []
    H = np.frombuffer(b''.join(phashes), dtype=np.uint8).reshape(n, -1)
    A = np.asarray(aspects, dtype=np.float64)
    width = H.shape[1] // chunks
    cand = set()
    for c in range(chunks):
        keys = H[:, c * width:(c + 1) * width]
        buckets = defaultdict(list)
        for i, k in enumerate(map(bytes, keys)):
            buckets[k].append(i)
        for members in buckets.values():
            if len(members) < 2 or len(members) > bucket_cap:
                continue
            for a in range(len(members)):
                for b in range(a + 1, len(members)):
                    cand.add((members[a], members[b]))
    if not cand:
        return []
    pairs = np.array(sorted(cand))
    dist = popcount_rows(np.bitwise_xor(H[pairs[:, 0]], H[pairs[:, 1]]))
    ok = (dist <= max_dist) & (np.abs(A[pairs[:, 0]] - A[pairs[:, 1]]) <= aspect_tol)
    return [(ids[i], ids[j], int(d)) for (i, j), d in zip(pairs[ok], dist[ok])]


def keep_rank(p):
    """Sort key for keep-best (lower is better): largest resolution, has EXIF/GPS, not a
    WhatsApp re-compress, then the bigger file, a name that is not a copy, the shorter path."""
    name = p['name']
    copyish = 1 if any(s in name.lower() for s in (' copy', '(1)', '(2)', '_1.', '-1.', ' - copy')) else 0
    return (
        -(p.get('width') or 0) * (p.get('height') or 0),
        0 if p.get('gps') else 1,
        0 if p.get('has_exif') else 1,
        1 if paths.is_whatsapp_name(name) else 0,
        -(p.get('size') or 0),
        copyish,
        len(p['path']),
        p.get('mtime') or 0,
        p['path'],
    )


def duplicate_groups(photos, keep_overrides=frozenset()):
    """Exact and near-identical groups with a keeper each.

    `photos`: list of dicts with id, path, name, size, mtime, sha1, width, height, aspect, phash,
    gps, has_exif. Returns groups [{kind, keep, extras, bytes, distance}] where extras count
    toward space to free.
    """
    by_id = {p['id']: p for p in photos}
    dsu = DSU()
    kind = {}
    by_sha = defaultdict(list)
    for p in photos:
        by_sha[p['sha1']].append(p['id'])
    for ids in by_sha.values():
        for i in ids[1:]:
            dsu.union(ids[0], i)
    # Near-identical: one representative per SHA-1.
    reps = [ids[0] for ids in by_sha.values() if by_id[ids[0]].get('phash')]
    pairs = near_pairs(reps, [by_id[i]['phash'] for i in reps], [by_id[i]['aspect'] or 1.0 for i in reps])
    near_dist = {}
    for a, b, d in pairs:
        dsu.union(a, b)
        near_dist[(a, b)] = d
    out = []
    for g in dsu.groups():
        members = [by_id[i] for i in g]
        shas = {m['sha1'] for m in members}
        forced = [m for m in members if m['id'] in keep_overrides]
        keep = forced[0] if forced else sorted(members, key=keep_rank)[0]
        extras = [m for m in members if m['id'] != keep['id']]
        k = 'exact' if len(shas) == 1 else 'near'
        out.append({
            'kind': k,
            'keep': keep['id'],
            'extras': [m['id'] for m in sorted(extras, key=keep_rank)],
            'bytes': int(sum(m['size'] for m in extras)),
            'members': len(members),
        })
    out.sort(key=lambda g: -g['bytes'])
    return out


def similar_stacks(photos, exclude=frozenset(), cosine=None, window_s=None):
    """Stacks of similar shots (same camera, close in time, cosine >= threshold) with a top pick.

    `photos`: dicts with id, vec (unit np array), taken (epoch seconds or None), camera, sharp,
    clip_lo, clip_hi, width, height. Photos in `exclude` (duplicate extras) are left out.
    """
    cosine = config.SIMILAR_COSINE if cosine is None else cosine
    window_s = config.SIMILAR_WINDOW_S if window_s is None else window_s
    cams = defaultdict(list)
    for p in photos:
        if p['id'] in exclude or p.get('taken') is None or not p.get('camera') or p.get('vec') is None:
            continue
        cams[p['camera']].append(p)
    dsu = DSU()
    for plist in cams.values():
        plist.sort(key=lambda p: p['taken'])
        times = [p['taken'] for p in plist]
        V = np.stack([p['vec'] for p in plist]).astype(np.float32)
        start = 0
        for i in range(len(plist)):
            while times[i] - times[start] > window_s:
                start += 1
            if i == start:
                continue
            sims = V[start:i] @ V[i]
            for j in np.flatnonzero(sims >= cosine):
                dsu.union(plist[start + j]['id'], plist[i]['id'])
    by_id = {p['id']: p for p in photos}
    stacks = []
    for g in dsu.groups():
        members = [by_id[i] for i in g]
        sharp = np.array([m.get('sharp') or 0.0 for m in members])
        # Sharpness relative to the stack, minus clipped highlights and shadows.
        score = np.log1p(sharp) - np.log1p(sharp.max() or 1.0) - 4 * np.array(
            [(m.get('clip_lo') or 0) + (m.get('clip_hi') or 0) for m in members])
        pick = members[int(np.argmax(score))]
        stacks.append({'top': pick['id'], 'members': [m['id'] for m in sorted(members, key=lambda m: m['taken'])]})
    stacks.sort(key=lambda s: -len(s['members']))
    return stacks
