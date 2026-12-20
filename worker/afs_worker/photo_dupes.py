"""Duplicates and similar shots in the organize workspace (PRODUCT.md §5.5, WP-P3).

The groups come from dupes.py (exact copies by SHA-1, near-identical re-saves by strict pHash) and the stacks of
similar shots (bursts on one camera within seconds). This module adds the owner's decisions on top:
- a group's mode: best (keep the best copy, the default for copies) or all; a stack's mode: all (the default:
  similar shots never count as space to free unless you keep fewer), top (keep the top pick) or keep2;
- a photo's own decision: keep or recycle (beats the mode);
- "Not a duplicate": a rule that keeps two photos from ever being grouped again (it survives a re-analysis);
- "Keep the best of all N": every group to best and every stack to top, in one click.

The keeper invariant holds whatever is decided: every group keeps at least one copy outside the Recycle Bin (the
best one, if every copy was set to recycle), and the plan declares each group so the applier checks it too.
"""
import json

from . import db
from .events import signature

GROUP_MODES = ('best', 'all')
STACK_MODES = ('top', 'keep2', 'all')


def _sig(sha1s):
    return signature(sha1s)


def not_dupes():
    """{(a, b)} pairs (a < b) the owner said are not duplicates."""
    try:
        return {(r[0], r[1]) for r in db.conn().execute('SELECT a, b FROM not_dupes')}
    except Exception:
        return set()


def split_not_dupes(groups, sha_of, pairs=None):
    """Drop members the owner marked as not duplicates of the rest; groups left with one member disappear.
    `groups`: lists of photo ids; `sha_of`: id -> sha1. Returns the remaining groups (lists of ids)."""
    pairs = not_dupes() if pairs is None else pairs
    if not pairs:
        return groups
    out = []
    for g in groups:
        keep = list(g)
        for i in g:
            si = sha_of.get(i)
            others = [sha_of.get(j) for j in keep if j != i]
            if any((min(si, o), max(si, o)) in pairs for o in others if o and si and o != si):
                keep.remove(i)
        if len(keep) > 1:
            out.append(keep)
    return out


def modes():
    return {r[0]: r[1] for r in db.conn().execute('SELECT sig, mode FROM dup_modes')}


def items():
    return {r[0]: r[1] for r in db.conn().execute('SELECT sha1, decision FROM dup_items')}


def version():
    c = db.conn()
    a = c.execute('SELECT count(*), coalesce(max(created_at), 0) FROM dup_modes').fetchone()
    b = c.execute('SELECT count(*), coalesce(max(created_at), 0) FROM dup_items').fetchone()
    n = c.execute('SELECT count(*), coalesce(max(created_at), 0) FROM not_dupes').fetchone()
    return (tuple(a), tuple(b), tuple(n))


def decide(d):
    """Every group and stack of a job (board.JobData) with its decisions.
    Returns {groups, stacks, recycle: {id}, decided_by_you, decided_by_rules, freed}."""
    by_id = d.by_id
    md, it = modes(), items()
    legacy_keep = {r[0] for r in db.conn().execute('SELECT file_id FROM keep_choices')}
    out_groups, out_stacks = [], []
    recycle = set()
    by_you = by_rules = 0
    for g in list(d.groups) + list(getattr(d, 'screen_copies', [])):
        ids = [g['keep']] + g['extras']
        shas = [by_id[i]['sha1'] for i in ids]
        sig = _sig(shas)
        # A screenshot of a photo you have is offered, never recycled by default (DECISION-TREE.md Q4).
        mode = md.get(sig, 'all' if g['kind'] == 'screen_copy' else 'best')
        mine = sig in md or any(by_id[i]['sha1'] in it for i in ids) or any(i in legacy_keep for i in ids)
        keep = set(ids) if mode == 'all' else {g['keep']}
        for i in ids:
            dec = it.get(by_id[i]['sha1'])
            if dec == 'keep':
                keep.add(i)
            elif dec == 'recycle':
                keep.discard(i)
        forced = False
        if not keep:   # the keeper invariant: one copy always stays
            keep = {g['keep']}
            forced = True
        rec = [i for i in ids if i not in keep]
        recycle.update(rec)
        by_you += 1 if mine else 0
        by_rules += 0 if mine else 1
        out_groups.append({'sig': sig, 'kind': g['kind'], 'mode': mode, 'ids': ids, 'best': g['keep'], 'keep': sorted(keep, key=ids.index),
                           'recycle': rec, 'bytes': sum(by_id[i]['size'] for i in rec), 'by_you': mine, 'forced_keep': forced})
    set_aside = getattr(d, 'set_aside', set())
    for s in d.stacks:
        ids = list(s['members'])
        shas = [by_id[i]['sha1'] for i in ids]
        sig = _sig(shas)
        default = 'top' if any(i in set_aside for i in ids) else 'all'
        mode = md.get(sig, default)
        # A copy a duplicate group already recycles never stands for the stack: rank the photos still kept, so the
        # stack's pick is one that stays (else the group's copy and the rest of the burst could all go).
        live = [i for i in ids if i not in recycle] or ids
        ranked = rank_stack(live, s['top'] if s['top'] in live else live[0], by_id) + [i for i in ids if i not in live]
        keep = set(ids) if mode == 'all' else set(ranked[:2]) if mode == 'keep2' else {ranked[0]}
        for i in ids:
            dec = it.get(by_id[i]['sha1'])
            if dec == 'keep':
                keep.add(i)
            elif dec == 'recycle':
                keep.discard(i)
        if not keep:
            keep = {ranked[0]}
        mine = sig in md or any(by_id[i]['sha1'] in it for i in ids)
        rec = [i for i in ids if i not in keep and i not in recycle]
        recycle.update(rec)
        if mode != 'all' or rec:
            by_you += 1 if mine else 0
            by_rules += 0 if mine else 1
        out_stacks.append({'sig': sig, 'mode': mode, 'ids': ids, 'top': ranked[0], 'ranked': ranked, 'keep': sorted(keep, key=ids.index),
                           'recycle': rec, 'bytes': sum(by_id[i]['size'] for i in rec), 'by_you': mine,
                           'span_s': _span_s(ids, by_id)})
    # The keeper invariant across both: a group whose kept copy a stack recycled (a burst frame that is also an exact
    # copy) keeps its best copy after all, and that stack keeps it too.
    for g in out_groups:
        if all(i in recycle for i in g['ids']):
            b = g['best']
            recycle.discard(b)
            g['keep'], g['forced_keep'] = [b], True
            g['recycle'] = [i for i in g['recycle'] if i != b]
            g['bytes'] = sum(by_id[i]['size'] for i in g['recycle'])
            for st in out_stacks:
                if b in st['recycle']:
                    st['recycle'].remove(b)
                    st['keep'] = sorted(set(st['keep']) | {b}, key=st['ids'].index)
                    st['bytes'] = sum(by_id[i]['size'] for i in st['recycle'])
    return {'groups': out_groups, 'stacks': out_stacks, 'recycle': recycle, 'by_you': by_you, 'by_rules': by_rules,
            'freed': sum(by_id[i]['size'] for i in recycle)}


def _span_s(ids, by_id):
    ts = [by_id[i]['taken'] for i in ids if by_id[i].get('taken')]
    return round((max(ts) - min(ts)).total_seconds()) if len(ts) > 1 else 0


def rank_stack(ids, top, by_id):
    """The stack's photos, best first: the top pick, then by sharpness and exposure."""
    def score(i):
        p = by_id[i]
        return (0 if i == top else 1, -(p.get('sharp') or 0) + 400 * ((p.get('clip_lo') or 0) + (p.get('clip_hi') or 0)), i)
    return sorted(ids, key=score)


# ------------------------------------------------------------------ changes (each is a rule for this library)

def set_mode(sig, mode):
    if mode not in GROUP_MODES + STACK_MODES:
        raise ValueError('mode must be best, all, top or keep2')
    db.conn().execute('INSERT OR REPLACE INTO dup_modes (sig, mode, created_at) VALUES (?, ?, ?)', (sig, mode, db.now_ms()))


def set_item(sha1, decision):
    if decision not in ('keep', 'recycle', None):
        raise ValueError('decision must be keep or recycle')
    if decision is None:
        db.conn().execute('DELETE FROM dup_items WHERE sha1 = ?', (sha1,))
    else:
        db.conn().execute('INSERT OR REPLACE INTO dup_items (sha1, decision, created_at) VALUES (?, ?, ?)', (sha1, decision, db.now_ms()))


def not_duplicate(sha1, others):
    """Never group this photo with these again (a rule; it survives a re-analysis)."""
    now = db.now_ms()
    with db.tx() as w:
        for o in others:
            if o and o != sha1:
                w.execute('INSERT OR IGNORE INTO not_dupes (a, b, created_at) VALUES (?, ?, ?)', (min(sha1, o), max(sha1, o), now))
        w.execute('DELETE FROM dup_items WHERE sha1 = ?', (sha1,))


def undo_not_duplicate(sha1):
    db.conn().execute('DELETE FROM not_dupes WHERE a = ? OR b = ?', (sha1, sha1))


def best_of_all(dec):
    """Keep the best of every group and the top pick of every stack; a photo's own Keep or Recycle goes back to the rule."""
    now = db.now_ms()
    with db.tx() as w:
        for g in dec['groups']:
            w.execute('INSERT OR REPLACE INTO dup_modes (sig, mode, created_at) VALUES (?, ?, ?)', (g['sig'], 'best', now))
            for sha in g.get('shas') or []:
                w.execute('DELETE FROM dup_items WHERE sha1 = ?', (sha,))
        for s in dec['stacks']:
            w.execute('INSERT OR REPLACE INTO dup_modes (sig, mode, created_at) VALUES (?, ?, ?)', (s['sig'], 'top', now))
            for sha in s.get('shas') or []:
                w.execute('DELETE FROM dup_items WHERE sha1 = ?', (sha,))


def clear_items(shas):
    with db.tx() as w:
        for s in shas:
            w.execute('DELETE FROM dup_items WHERE sha1 = ?', (s,))


def not_dupe_list(by_sha):
    """[{a, b}] the owner's "not a duplicate" pairs that are in this job (for the rail)."""
    out = []
    for a, b in sorted(not_dupes()):
        if a in by_sha or b in by_sha:
            out.append({'a': by_sha.get(a), 'b': by_sha.get(b), 'sha1s': [a, b]})
    return out


def as_json(o):
    return json.dumps(o)
