"""The shared plan validator (stdlib only). The worker runs it on every plan draft before the server
stores it, and the applier runs it again before every run. Policy (writable volumes, recycle bins,
move domains) comes from the caller's VolumePolicy, never from the plan.

validate(plan, policy) returns a list of Refusal; an empty list means the plan may run.
"""
import os
import unicodedata

from .plan import MOVES, OPS
from .volumes import VolumePolicy, is_within


class Refusal:
    def __init__(self, code, message, op=None):
        self.code, self.message, self.op = code, message, op

    def __repr__(self):
        return f'Refusal({self.code!r}, {self.message!r}, op={self.op})'

    def as_dict(self):
        return {'code': self.code, 'message': self.message, 'op': self.op}


def fold(p):
    return unicodedata.normalize('NFC', p).casefold()


def _clean(p):
    return (isinstance(p, str) and p.startswith('/') and '\0' not in p and '\n' not in p and len(p) <= 4096
            and not any(s in ('.', '..') for s in p.split('/')) and os.path.normpath(p) == (p.rstrip('/') or '/'))


def _keeps_extension(s, d):
    a = os.path.splitext(os.path.basename(s))[1].lower()
    return not a or a == os.path.splitext(os.path.basename(d))[1].lower()


def _paths(op):
    return [op[k] for k in ('src', 'dst', 'path') if k in op]


def keepers_left(plan, recycled):
    """[(group, members)] of keeper invariants whose every member is recycled (in `recycled` paths)."""
    broken = []
    for inv in plan.get('_invariants') or []:
        if inv.get('type') != 'keeper':
            continue
        members = [m for m in inv.get('members') or [] if isinstance(m, str)]
        if members and all(any(is_within(m, r) for r in recycled) for m in members):
            broken.append((inv.get('group'), members))
    return broken


def validate(plan, policy: VolumePolicy, check_fs=True):
    if '_invariants' not in plan:
        from .plan import derive
        derive(plan)
    out = []
    ops = plan.get('ops') or []
    stamp, pid = plan.get('stamp') or '', plan.get('id') or ''
    # Atomic units move only whole; fixed ones (protected, app-owned: another app's folders, backup repos,
    # databases) never move, and nothing inside them moves. A library root that accepts new files may
    # receive a move into it.
    units = [u['root'].rstrip('/') for u in plan.get('_units') or [] if u.get('policy') not in ('protected', 'app-owned')]
    fixed = [(u['root'].rstrip('/'), bool(u.get('accept_new')), u.get('label') or u.get('type') or 'a protected folder')
             for u in plan.get('_units') or [] if u.get('policy') in ('protected', 'app-owned')]

    def fixed_refusal(i, s, d, kind):
        for root, accept_new, label in fixed:
            if s is not None and (is_within(s, root) or is_within(root, s)):
                return f'op {i}: {s} is (or holds) {root}, {label}: it never moves, and nothing in it does'
            if d is not None and kind != 'recycle' and d != root and is_within(d, root) and not accept_new:
                return f'op {i}: {d} is inside {root}, {label}: only that app adds things there'
        return None

    def refuse(code, msg, i=None):
        out.append(Refusal(code, msg, i))

    # A version 2 plan's roots can only narrow the policy, never widen it.
    roots = [r.rstrip('/') for r in plan.get('roots') or [] if isinstance(r, str)] if plan.get('version') == 2 else []
    if roots and not all(policy.is_writable(r) or any(is_within(w, r) for w in policy.writable) for r in roots):
        refuse('roots', 'a root of the plan is not on a writable volume: ' + ', '.join(r for r in roots if not policy.is_writable(r)))
    seen_bundles, last_bundle = set(), object()
    srcs, dsts, moved, recycled = set(), set(), [], []
    for i, op in enumerate(ops):
        kind = op.get('op') if isinstance(op, dict) else None
        if kind not in OPS:
            refuse('unknown_op', f'op {i}: unknown op {kind!r} (allowed: {", ".join(OPS)})', i)
            continue
        # paths_normalised
        need = ['path'] if kind == 'mkdir' else ['src', 'dst']
        if any(not _clean(op.get(k)) for k in need):
            refuse('bad_path', f'op {i}: a path is not absolute and normalised: {[op.get(k) for k in need]!r}', i)
            continue
        if 'pre' in op:
            pre = op['pre']
            if not isinstance(pre, dict) or not all(isinstance(pre.get(k), int) and not isinstance(pre.get(k), bool) and pre.get(k) >= 0
                                                    for k in ('size', 'mtime_ms') if k in pre):
                refuse('bad_pre', f'op {i}: pre must hold integer size and mtime_ms', i)
        # bundles_contiguous
        b = op.get('bundle')
        if b is not None and b != last_bundle and b in seen_bundles:
            refuse('bundle_split', f'op {i}: bundle {b!r} is not contiguous', i)
        if b is not None:
            seen_bundles.add(b)
        last_bundle = b if b is not None else object()
        if kind == 'mkdir':
            p = op['path']
            if roots and not any(is_within(p, r) for r in roots):
                refuse('outside_roots', f'op {i}: outside the plan roots: {p}', i)
            if not policy.is_writable(p):
                refuse('not_writable', f'op {i}: {p} is not on a writable volume', i)
            if VolumePolicy.in_a_bin(p):
                refuse('into_bin', f'op {i}: only recycle ops may go into a recycle bin: {p}', i)
            if any(is_within(p, r) for r in recycled):
                refuse('into_recycled', f'op {i}: {p} is inside a folder this plan recycles', i)
            if any(p != u and is_within(p, u) for u in units):
                refuse('unit', f'op {i}: {p} is inside a unit that moves only as a whole', i)
            why = fixed_refusal(i, None, p, 'mkdir')
            if why:
                refuse('owned', why, i)
            continue
        s, d = op['src'], op['dst']
        if roots and (not any(is_within(s, r) for r in roots) or (kind != 'recycle' and not any(is_within(d, r) for r in roots))):
            refuse('outside_roots', f'op {i}: outside the plan roots: {s} -> {d}', i)
        root = policy.writable_root(s)
        if not root:
            refuse('not_writable', f'op {i}: {s} is not on a writable volume', i)
            continue
        if s == root:
            refuse('volume_root', f'op {i}: a volume root cannot move: {s}', i)
        if is_within(d, s):
            refuse('own_subtree', f'op {i}: cannot move {s} into itself', i)
        if kind == 'rename' and os.path.dirname(s) != os.path.dirname(d):
            refuse('rename_moves', f'op {i}: a rename stays in its folder: {s} -> {d}', i)
        if kind in ('move', 'rename') and check_fs and os.path.isfile(s) and not _keeps_extension(s, d):
            # A destination is always the full new path of the file: a folder given as dst turns bill.pdf into a file
            # named like the folder ("Receipts/Medical"), with no extension (docs/organization-model.md, lessons).
            refuse('lost_extension', f'op {i}: {d} drops the file\'s extension {os.path.splitext(s)[1]!r}: give the file\'s full new name, '
                                     'not its folder', i)
        if kind == 'recycle':
            want = policy.recycle_dir(s, stamp, pid)
            if d == want or not is_within(d, want):
                refuse('recycle_target', f'op {i}: a recycle goes to {want}/: {d}', i)
        else:
            if policy.writable_root(d) != root:
                refuse('cross_volume', f'op {i}: moving across volumes needs a copy, which the applier never makes: {s} -> {d}', i)
            if VolumePolicy.in_a_bin(d):
                refuse('into_bin', f'op {i}: only recycle ops may go into a recycle bin: {d}', i)
            if any(is_within(d, r) for r in recycled):
                refuse('into_recycled', f'op {i}: {d} is inside a folder this plan recycles', i)
        if check_fs and kind != 'recycle' and policy.writable_root(d) == root:
            ds, dd = policy.device(s), policy.device(os.path.dirname(d))
            if ds is not None and dd is not None and ds != dd:
                refuse('cross_device', f'op {i}: {s} and {os.path.dirname(d)} are on different filesystems (a rename would fail)', i)
        fs_, fd = fold(s), fold(d)
        if fd in dsts:
            refuse('double_target', f'op {i}: two ops land on {d} (compared case-folded and NFC)', i)
        if fs_ in srcs:
            refuse('double_source', f'op {i}: {s} is moved twice', i)
        if any(is_within(fs_, fold(e)) for e in moved):
            refuse('inside_moved', f'op {i}: {s} is inside a folder an earlier op already moved', i)
        for u in units:
            touches = [x for x in (s, d) if x != u and is_within(x, u)]
            if touches and not (s == u):
                refuse('unit', f'op {i}: {touches[0]} is inside the unit {u}, which moves only as a whole', i)
        why = fixed_refusal(i, s, d, kind)
        if why:
            refuse('owned', why, i)
        dsts.add(fd)
        srcs.add(fs_)
        moved.append(s)
        if kind == 'recycle':
            recycled.append(s)
    # Destinations that an op created before a later op recycles their folder.
    for i, op in enumerate(ops):
        if isinstance(op, dict) and op.get('op') in ('move', 'rename', 'mkdir'):
            d = op.get('dst') or op.get('path')
            if isinstance(d, str) and any(is_within(d, r) for r in recycled) and not any(r.code == 'into_recycled' and r.op == i for r in out):
                refuse('into_recycled', f'op {i}: {d} is inside a folder this plan recycles', i)
    # A target freed by a later op is still taken when this op runs: the applier checks each target right before its
    # rename and never overwrites, so the op that frees a name (old Report.docx -> _versions/) must come first.
    frees = {}
    for i, op in enumerate(ops):
        if isinstance(op, dict) and op.get('op') in MOVES and isinstance(op.get('src'), str):
            frees[fold(op['src'])] = i
    for i, op in enumerate(ops):
        if not isinstance(op, dict) or op.get('op') not in MOVES or op.get('op') == 'recycle' or not isinstance(op.get('dst'), str):
            continue
        j = frees.get(fold(op['dst']))
        if j is not None and j > i:
            refuse('freed_later', f'op {i}: {op["dst"]} is only free after op {j} moves it away; put op {j} first', i)
    for group, members in keepers_left(plan, recycled):
        refuse('keeper', f'every copy in duplicate group {group} would go to the recycle bin ({members[0]} …)')
    return out


def check(plan, policy, check_fs=True):
    """Raise plan.Refused with the first refusal (all of them in .all)."""
    from .plan import Refused
    rs = validate(plan, policy, check_fs=check_fs)
    if rs:
        e = Refused(rs[0].message, rs[0].code, rs[0].op)
        e.all = rs
        raise e
