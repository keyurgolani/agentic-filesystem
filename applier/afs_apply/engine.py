"""Applying a validated plan: rename only, bundle by bundle, with pre-conditions checked right
before each rename, the keeper invariant enforced again at run time, and every step journaled.

Never copies, overwrites, deletes or follows a symlink out of its volume. Exit meaning (cli):
0 every op done, 2 some skipped, 1 refused.
"""
import errno
import json
import os

from . import journal as J
from . import ops as O
from .plan import Refused
from .validate import check
from .volumes import is_within


def bundles(ops):
    out, cur, key = [], [], object()
    for op in ops:
        b = op.get('bundle')
        if b is None:
            b = object()  # no bundle: on its own
        if b != key and cur:
            out.append(cur)
            cur = []
        key = b
        cur.append(op)
    if cur:
        out.append(cur)
    return out


# Run counts by operation: `done` is every change made; created/moved/renamed/recycled split it by op
# (a mkdir is "created", not "moved"). already, skipped and errors are as before.
OP_COUNT = {'mkdir': 'created', 'move': 'moved', 'rename': 'renamed', 'recycle': 'recycled'}


class Result:
    def __init__(self):
        self.counts = {'done': 0, 'created': 0, 'moved': 0, 'renamed': 0, 'recycled': 0, 'already': 0, 'skipped': 0, 'errors': 0}
        self.problems = []
        self.refresh = set()
        self.moves = []      # completed moves, for the server and the worker (follow without re-reading)
        self.log_dir = None

    def did(self, op):
        self.counts['done'] += 1
        self.counts[OP_COUNT.get(op or 'move', 'moved')] += 1

    @property
    def status(self):
        return 'done' if not self.counts['skipped'] and not self.counts['errors'] else 'partial'

    def as_dict(self):
        return {'status': self.status, 'counts': dict(self.counts), 'problems': self.problems[:200],
                'refresh': sorted(self.refresh), 'moves': self.moves, 'log_dir': self.log_dir}


def _keeper_groups(plan):
    """[[members]] of the keeper invariants (v2 keep_groups included)."""
    return [[m for m in inv.get('members') or [] if isinstance(m, str)]
            for inv in plan.get('_invariants') or [] if inv.get('type') == 'keeper']


def _now(p, moved_now):
    """Where a planned path is now, after this run's earlier moves (a moved folder carries its contents)."""
    for s, d in reversed(moved_now):
        if is_within(p, s):
            return d + p[len(s):]
    return p


def _keeper_alive(plan, op, groups, to_fs, moved_now):
    """Right before a recycle: every keeper group with a member at or below op's source must keep a
    member that exists, that no op of the plan recycles, and that this op does not take with it."""
    src = op['src']
    planned = [o['src'] for o in plan['ops'] if o.get('op') == 'recycle']
    for members in groups:
        if not any(is_within(m, src) for m in members):
            continue
        if not any(not any(is_within(m, r) for r in planned) and os.path.lexists(to_fs(_now(m, moved_now))) for m in members):
            return False
    return True


def _code(reason):
    """A skip reason as a short code the app turns into plain words."""
    r = reason or ''
    for key, code in (('changed since', 'changed'), ('source is gone', 'gone'), ('vanished', 'gone'), ('taken', 'taken'), ('appeared', 'taken'),
                      ('cross filesystems', 'cross'), ('no other copy', 'keeper'), ('keeper', 'keeper'), ('not a folder', 'taken')):
        if key in r:
            return code
    return 'blocked'


def apply(plan, cfg, dry_run=False, out=None, rename=None, applied_fp=None, write_undo_sh=None, stop=None, blocked=None, progress=None):
    """Run a plan. `cfg` gives .policy and .state_dir. Returns a Result. Raises Refused.
    `blocked`: {src: reason} from the server's pre-flight (seeding torrents, folders another app owns, a
    protecting service that can't be asked): a bundle with a blocked source is skipped whole (exit 2).
    `progress(op, status, code=None, reason=None)`: called for every op as the journal records it (status done,
    already, skipped or error), so the app can show done of total, folders filling up and what was skipped.
    `stop()`: checked between bundles; True stops there ("Stop after this file"), and the journal resumes the rest."""
    tell = progress or (lambda *a, **k: None)
    import io
    out = out or io.StringIO()
    rename = rename or O.rename_noreplace
    policy = cfg.policy
    to_fs = policy.to_fs
    check(plan, policy)
    res = Result()
    ldir = J.log_dir(cfg.state_dir, plan)
    res.log_dir = ldir
    done_before, dirs_made, _, _ = J.read(os.path.join(ldir, 'log.jsonl'))
    listings = O.Listings(to_fs)
    groups = _keeper_groups(plan)
    moved_now = []
    jr = J.Journal(ldir, dry_run=dry_run)
    applied_f = open(applied_fp, 'a', encoding='utf-8') if applied_fp and not dry_run else None
    if write_undo_sh is None:
        write_undo_sh = plan.get('version') == 2
    jr.write({'op': 'run', 'status': 'started', 'plan': plan['id'], 'version': plan.get('version'), 'sha256': plan.get('_sha256'),
              'dry_run': dry_run})

    def target_taken(dst):
        d, n = os.path.split(dst)
        return os.path.lexists(to_fs(dst)) or O.fold(n) in listings.names(d)

    def skip(group, reason, already=0, done_ops=()):
        res.counts['skipped'] += len(group) - already
        res.problems.append(reason)
        jr.write({'op': 'bundle', 'status': 'skipped', 'bundle': group[0].get('bundle'), 'reason': reason, 'files': [o.get('src') for o in group]})
        for o in group:
            if not any(o is d for d in done_ops):
                tell(o, 'skipped', _code(reason), reason)

    res.stopped = False
    try:
        for group in bundles(plan['ops']):
            if stop and stop():
                res.stopped = True   # between two bundles; the journal resumes the rest next time
                break
            if group[0].get('op') == 'mkdir':
                p = group[0]['path']
                if os.path.isdir(to_fs(p)):
                    res.counts['already'] += 1
                    tell(group[0], 'already')
                elif os.path.lexists(to_fs(p)):
                    res.counts['skipped'] += 1
                    res.problems.append(f'not a folder: {p}')
                    jr.write({'op': 'mkdir', 'path': p, 'status': 'skipped', 'reason': 'a file has that name'})
                    tell(group[0], 'skipped', 'taken', f'not a folder: {p}')
                elif dry_run:
                    out.write(f'would create {p}\n')
                    res.did('mkdir')
                else:
                    for m in O.make_dirs(p, to_fs):
                        dirs_made.append(m)
                        jr.write({'op': 'mkdir', 'path': m, 'status': 'done'})
                    res.did('mkdir')
                    res.refresh.add(os.path.dirname(p))
                    tell(group[0], 'done')
                continue
            todo, bad, already = [], None, 0
            hit = next((op['src'] for op in group if blocked and op.get('src') in blocked), None)
            if hit:
                skip(group, f'{blocked[hit]}: {hit}')
                continue
            freed = set()   # names an earlier op of this bundle moves away (they are free by the time its turn comes)
            done_ops = []   # ops of this bundle found done already (not reported again when the bundle is skipped)
            for op in group:
                s, d = op['src'], op['dst']
                src_there = os.path.lexists(to_fs(s))
                planned_size = op.get('size', (op.get('pre') or {}).get('size'))
                # Done in an earlier run (the journal says so and the target is there). The source may exist again:
                # a later op of the plan took its freed name (versions: Report.docx -> _versions/, then a newer file
                # became Report.docx), so the journal decides, not the source.
                if (s, d) in done_before and os.path.lexists(to_fs(d)):
                    res.counts['already'] += 1
                    already += 1
                    freed.add(O.fold(s))
                    tell(op, 'already')
                    done_ops.append(op)
                    continue
                if not src_there and os.path.lexists(to_fs(d)) and planned_size is not None and _size(to_fs(d)) == planned_size:
                    res.counts['already'] += 1
                    already += 1
                    tell(op, 'already')
                    done_ops.append(op)
                    continue
                if not src_there:
                    bad = f'source is gone: {s}'
                    break
                pre = op.get('pre') or {}
                if pre:
                    st = _stat(to_fs(s))
                    is_dir = st is not None and os.path.isdir(to_fs(s)) and not os.path.islink(to_fs(s))
                    if st is None or ('size' in pre and not is_dir and st.st_size != pre['size']) or \
                            ('mtime_ms' in pre and int(st.st_mtime * 1000) != pre['mtime_ms']):
                        bad = f'changed since it was planned: {s}'
                        break
                if target_taken(d) and O.fold(d) not in freed:
                    bad = f'target name is taken: {d}'
                    break
                if not policy.same_domain(s, os.path.dirname(d)):
                    bad = f'would cross filesystems (a rename never copies): {s} -> {d}'
                    break
                freed.add(O.fold(s))
                todo.append(op)
            if bad:
                skip(group, bad, already, done_ops)
                continue
            for op in todo:
                s, d = op['src'], op['dst']
                parent = os.path.dirname(d)
                if dry_run:
                    out.write(f"would {op.get('op', 'move')} {s}\n        -> {d}\n")
                    res.did(op.get('op'))
                    listings.add(parent, os.path.basename(d))
                    tell(op, 'done')
                    continue
                # Check again right before the rename.
                if not os.path.lexists(to_fs(s)):
                    res.counts['skipped'] += 1
                    res.problems.append(f'source vanished: {s}')
                    jr.write({'op': 'move', 'src': s, 'dst': d, 'status': 'skipped', 'reason': 'source vanished'})
                    tell(op, 'skipped', 'gone', f'source vanished: {s}')
                    continue
                if target_taken(d):
                    res.counts['skipped'] += 1
                    res.problems.append(f'target appeared: {d}')
                    jr.write({'op': 'move', 'src': s, 'dst': d, 'status': 'skipped', 'reason': 'target name taken'})
                    tell(op, 'skipped', 'taken', f'target appeared: {d}')
                    continue
                if op.get('op') == 'recycle' and not _keeper_alive(plan, op, groups, to_fs, moved_now):
                    res.counts['skipped'] += 1
                    res.problems.append(f'no other copy of {s} is left, so it stays')
                    jr.write({'op': 'move', 'src': s, 'dst': d, 'status': 'skipped', 'reason': 'keeper missing'})
                    tell(op, 'skipped', 'keeper', f'no other copy of {s} is left, so it stays')
                    continue
                if not os.path.isdir(to_fs(parent)):
                    for m in O.make_dirs(parent, to_fs):
                        dirs_made.append(m)
                        jr.write({'op': 'mkdir', 'path': m, 'status': 'done'})
                try:
                    st = os.lstat(to_fs(s))
                    rename(to_fs(s), to_fs(d))
                except FileExistsError:
                    res.counts['skipped'] += 1
                    res.problems.append(f'target appeared: {d}')
                    jr.write({'op': 'move', 'src': s, 'dst': d, 'status': 'skipped', 'reason': 'target name taken'})
                    tell(op, 'skipped', 'taken', f'target appeared: {d}')
                    continue
                except OSError as e:
                    res.counts['errors'] += 1
                    res.problems.append(f'{s}: {e.strerror or e}')
                    jr.write({'op': 'move', 'src': s, 'dst': d, 'status': 'error', 'reason': str(e)})
                    tell(op, 'error', 'error', f'{s}: {e.strerror or e}')
                    if e.errno == errno.EXDEV:
                        raise Refused('a move crossed filesystems; stopped (no copies are made)', 'exdev')
                    continue
                listings.add(parent, os.path.basename(d))
                listings.drop(os.path.dirname(s), os.path.basename(s))
                res.did(op.get('op'))
                moved_now.append((s, d))
                is_dir = os.path.isdir(to_fs(d)) and not os.path.islink(to_fs(d))
                entry = {'op': 'move', 'kind': op.get('op', 'move'), 'src': s, 'dst': d, 'status': 'done', 'size': st.st_size,
                         'mtime': int(st.st_mtime * 1000), 'dir': is_dir, 'bundle': op.get('bundle'), 'category': op.get('category')}
                jr.write(entry)
                done_before[(s, d)] = entry
                tell(op, 'done')
                move = {'op': op.get('op', 'move'), 'src': s, 'dst': d, 'size': st.st_size, 'mtime': int(st.st_mtime * 1000), 'dir': is_dir}
                res.moves.append(move)
                if applied_f:
                    applied_f.write(json.dumps(move, ensure_ascii=False) + '\n')
                    applied_f.flush()
                res.refresh.add(os.path.dirname(s))
                res.refresh.add(parent)
    finally:
        if not dry_run:
            jr.write({'op': 'run', 'status': 'finished', 'counts': res.counts})
            infos = J.trash_info(plan, done_before, to_fs)
            if write_undo_sh:
                J.write_undo_sh(os.path.join(ldir, 'undo.sh'), done_before, dirs_made, plan['id'], infos)
        jr.close()
        if applied_f:
            applied_f.close()
    return res


def _size(p):
    try:
        return os.lstat(p).st_size
    except OSError:
        return None


def _stat(p):
    try:
        return os.lstat(p)
    except OSError:
        return None


def undo(plan_id, cfg, out=None, rename=None):
    """Replay a plan's journal backwards: every done move goes back if its old place is free; then the
    folders the plan created are removed if empty, and its Trash entries. Idempotent."""
    import io
    out = out or io.StringIO()
    rename = rename or O.rename_noreplace
    to_fs = cfg.policy.to_fs
    ldir = J.find_log_dir(cfg.state_dir, plan_id)
    if not ldir:
        raise Refused(f'no journal for plan {plan_id} in {cfg.state_dir}', 'not_found')
    done, dirs, _, _ = J.read(os.path.join(ldir, 'log.jsonl'))
    jr = J.Journal(ldir)
    counts = {'moved_back': 0, 'left': 0, 'gone': 0, 'removed_dirs': 0, 'dirs_kept': 0}
    problems, refresh, moves = [], set(), []
    try:
        jr.write({'op': 'undo-run', 'status': 'started', 'plan': plan_id})
        for (src, dst), e in reversed(list(done.items())):
            if os.path.lexists(to_fs(dst)) and not os.path.lexists(to_fs(src)):
                parent = os.path.dirname(src)
                if not os.path.isdir(to_fs(parent)):
                    O.make_dirs(parent, to_fs)
                try:
                    rename(to_fs(dst), to_fs(src))
                except OSError as ex:
                    counts['left'] += 1
                    problems.append(f'{dst}: {ex.strerror or ex}')
                    continue
                counts['moved_back'] += 1
                jr.write({'op': 'undo', 'src': src, 'dst': dst, 'status': 'done'})
                moves.append({'op': 'move', 'src': dst, 'dst': src, 'dir': bool(e.get('dir'))})
                refresh.update((os.path.dirname(src), os.path.dirname(dst)))
            elif os.path.lexists(to_fs(dst)):
                counts['left'] += 1
                problems.append(f'kept (old place taken): {dst}')
            elif not os.path.lexists(to_fs(src)):
                counts['gone'] += 1
                problems.append(f'gone from both places: {src}')
        for d in reversed(dirs):
            if not os.path.isdir(to_fs(d)):
                continue
            try:
                os.rmdir(to_fs(d))
            except OSError as ex:
                counts['dirs_kept'] += 1
                problems.append(f'kept folder (not empty): {d}')
                jr.write({'op': 'undo-rmdir', 'path': d, 'status': 'kept', 'reason': ex.strerror or str(ex)})
                continue
            counts['removed_dirs'] += 1
            jr.write({'op': 'undo-rmdir', 'path': d, 'status': 'done'})
            refresh.add(os.path.dirname(d))
        # Trash entries written for this plan (xdg recycling).
        tag = '-' + plan_id + '.trashinfo'
        for (_, dst) in done:
            i = dst.find('/files/agentic-filesystem-')
            if i >= 0:
                info_dir = os.path.join(dst[:i], 'info')
                try:
                    for n in os.listdir(to_fs(info_dir)):
                        if n.endswith(tag):
                            os.remove(to_fs(os.path.join(info_dir, n)))
                except OSError:
                    pass
        jr.write({'op': 'undo-run', 'status': 'done', 'counts': counts})
    finally:
        jr.close()
    for p in problems[:15]:
        out.write(f'  ! {p}\n')
    return {'counts': counts, 'problems': problems, 'refresh': sorted(refresh), 'moves': moves, 'log_dir': ldir}
