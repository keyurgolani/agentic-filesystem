"""Photo sort plans, in the one plan format every organizer shares (see PLAN_FORMAT below).

Rules (each has a test in tests/test_plan.py):
- Bundles move together: Live Photos (Apple ContentIdentifier, else the same base name for a
  HEIC/JPG and a MOV), .AAE edits, XMP sidecars named IMG.xmp or IMG.jpg.xmp, and Google Takeout
  JSON (with its truncated names and misplaced "(1)").
- Target names are compared case-folded and NFC-normalised (the share is case-insensitive). A
  clash is resolved in the plan with " (2)", " (3)", ... for the whole bundle, never by overwriting.
- Nothing moves into its own subtree, and every path is under a NAS root.
- Junk is never in a plan: AppleDouble "._" files, photos under MIN_SHORT_SIDE, @eaDir, #snapshot,
  #recycle, hidden and cache folders (the scanner never collects them).
"""
import collections
import os
import re
from collections import defaultdict

from . import paths

# Plan format, version 2 (all organizers; applied on the host by bin/apply-plan):
#   {version: 2, id, organizer: photos | files | claude, title, folder, roots, stamp, ops, counts, summary, text}
#   ops, applied in order:
#     {op: mkdir,   path}
#     {op: move,    src, dst, bundle?, role?, size?}      dst's folder is created when missing
#     {op: rename,  src, dst}                             same folder, new name
#     {op: recycle, src, dst}                             dst in the volume's recycle bin (afs_apply.volumes)
#   Consecutive ops with the same bundle move together or not at all.
PLAN_VERSION = 2
RECYCLE_PREFIX = 'agentic-filesystem'

SUPP = '.supplemental-metadata'
LIVE_VIDEO_EXT = {'mov', 'mp4'}
PHOTO_KINDS = {'image', 'raw'}
_BAD_CHARS = re.compile(r'[\\/:*?"<>|\x00-\x1f]')


class PlanError(ValueError):
    pass


def safe_folder_name(name):
    s = _BAD_CHARS.sub('-', name).strip().rstrip('. ')
    return s or 'Folder'


def canonical_stem(name):
    """Base name shared by a photo, its edit and its sidecars: IMG_E1234 / IMG_O1234 -> IMG_1234."""
    stem = name.split('.', 1)[0] if not name.startswith('.') else name
    m = re.match(r'^(IMG_)[EO](\d{4,})$', stem, re.I)
    return paths.fold(m.group(1) + m.group(2) if m else stem)


def takeout_target(json_name, names):
    """The media file a Google Takeout JSON describes, or None.

    `names` maps folded names to the real names in the same folder. Handles
    `x.jpg.json`, `x.jpg.supplemental-metadata.json`, truncated `...supplemental-metad.json`,
    the misplaced counter `x.jpg(1).json` -> `x(1).jpg`, and media names cut short at 46 chars.
    """
    if not json_name.lower().endswith('.json'):
        return None
    base = json_name[:-5]
    dup = ''
    m = re.match(r'^(.*?)(\(\d+\))$', base)
    if m:
        base, dup = m.group(1), m.group(2)
    low = base.lower()
    i = low.rfind('.s')
    if i > 0 and len(low) - i >= 2 and SUPP.startswith(low[i:]) and '.' in base[:i]:
        base = base[:i]
    if dup:
        j = base.rfind('.')
        cand = base[:j] + dup + base[j:] if j > 0 else base + dup
    else:
        cand = base
    f = paths.fold(cand)
    if f in names and not f.endswith('.json'):
        return names[f]
    media = [n for k, n in names.items() if not k.endswith('.json') and not k.endswith('.xmp') and not k.endswith('.aae')]
    if len(json_name) >= 46 and len(cand) >= 20:
        hits = [n for n in media if paths.fold(n).startswith(f)]
        if len(hits) == 1:
            return hits[0]
    hits = [n for n in media if paths.fold(os.path.splitext(n)[0]) == f]
    if len(hits) == 1:
        return hits[0]
    return None


def make_bundles(files):
    """Group photos with the files that must move with them.

    `files`: dicts with id, path, dir, name, kind and meta ({'cid': ...}). Returns a list of
    bundles {id, primary, members: [file], roles: {file id: role}}; every photo is in exactly one.
    """
    by_dir = defaultdict(list)
    for f in files:
        by_dir[f['dir']].append(f)
    bundles = []
    owner = {}

    def new_bundle(primary):
        b = {'id': len(bundles) + 1, 'primary': primary, 'members': [primary], 'roles': {primary['id']: 'photo'}}
        bundles.append(b)
        owner[primary['id']] = b
        return b

    def attach(b, f, role):
        if f['id'] in owner:
            return
        b['members'].append(f)
        b['roles'][f['id']] = role
        owner[f['id']] = b

    # Photos sharing a canonical stem in a folder travel together (HEIC + JPG, RAW + JPG, IMG_E edits).
    stems = {}
    for d, fl in by_dir.items():
        groups = defaultdict(list)
        for f in fl:
            if f['kind'] in PHOTO_KINDS:
                groups[canonical_stem(f['name'])].append(f)
        for stem, members in groups.items():
            def prio(f):
                edited = bool(re.match(r'^IMG_E\d', f['name'], re.I))
                return (edited, f['kind'] == 'raw', paths.fold(f['name']))
            members.sort(key=prio)
            b = new_bundle(members[0])
            for m in members[1:]:
                attach(b, m, 'variant')
            stems[(d, stem)] = b

    # Live Photo videos: Apple ContentIdentifier first, then the same base name in the folder.
    by_cid = {}
    for b in bundles:
        for m in b['members']:
            cid = (m.get('meta') or {}).get('cid')
            if cid:
                by_cid.setdefault(cid, b)
    for f in files:
        if f['kind'] != 'video' or f['id'] in owner:
            continue
        cid = (f.get('meta') or {}).get('cid')
        if cid and cid in by_cid:
            attach(by_cid[cid], f, 'live')
            continue
        if paths.ext_of(f['name']) in LIVE_VIDEO_EXT:
            b = stems.get((f['dir'], canonical_stem(f['name'])))
            if b:
                attach(b, f, 'live')

    # Sidecars: .AAE, IMG.xmp / IMG.jpg.xmp, Takeout JSON.
    for d, fl in by_dir.items():
        names = {paths.fold(f['name']): f for f in fl}
        name_map = {paths.fold(f['name']): f['name'] for f in fl}
        for f in fl:
            if f['kind'] != 'sidecar' or f['id'] in owner:
                continue
            ext = paths.ext_of(f['name'])
            target = None
            if ext == 'aae':
                target = stems.get((d, canonical_stem(f['name'])))
                role = 'edits'
            elif ext == 'xmp':
                inner = f['name'][:-4]
                g = names.get(paths.fold(inner))
                target = owner.get(g['id']) if g else stems.get((d, canonical_stem(inner)))
                role = 'xmp'
            elif ext == 'json':
                real = takeout_target(f['name'], name_map)
                g = names.get(paths.fold(real)) if real else None
                target = owner.get(g['id']) if g else None
                role = 'takeout'
            if target:
                attach(target, f, role)
    return bundles


def suffixed(name, n):
    """'IMG_1.HEIC' -> 'IMG_1 (2).HEIC'; 'IMG_1.HEIC.xmp' -> 'IMG_1 (2).HEIC.xmp'."""
    if n <= 1:
        return name
    i = name.find('.', 1)
    return f'{name} ({n})' if i < 0 else f'{name[:i]} ({n}){name[i:]}'


def recycle_dir(src_dir, share, stamp, plan_id):
    """The recycle folder for a source folder: the share's #recycle, or the volume's Trash."""
    return paths.recycle_path(src_dir, RECYCLE_PREFIX, stamp, plan_id)


def build_plan(*, plan_id, stamp, folder, files, photos, categories, options, list_dir, roots, keepers=()):
    """Build a sort plan.

    - files: every file in the job (dicts: id, path, dir, name, kind, size, meta)
    - photos: {file id: {'category': key | 'unsure', 'year': int, 'dup_extra': bool}} for analysed photos
    - categories: [{key, name}] for the folders
    - options: dest ('inside' | 'other'), dest_folder, group_by_year, duplicates ('folder' | 'recycle' | 'leave'),
      unsure ('leave' | 'folder')
    - list_dir(dir) -> names in that folder (or [] when it doesn't exist yet)
    - keepers: [{group, members: [paths]}] duplicate groups; the ones the plan touches go into keep_groups (keeper
      invariants), so the applier keeps one copy of each outside the recycle bin whatever else is accepted
    """
    folder = paths.normalize(folder, roots)
    o = {
        'dest': options.get('dest', 'inside'),
        'dest_folder': options.get('dest_folder'),
        'group_by_year': bool(options.get('group_by_year', False)),
        'duplicates': options.get('duplicates', 'folder'),
        'unsure': options.get('unsure', 'leave'),
    }
    if o['dest'] not in ('inside', 'other'):
        raise PlanError('destination must be inside or other')
    if o['duplicates'] not in ('folder', 'recycle', 'leave') or o['unsure'] not in ('leave', 'folder'):
        raise PlanError('invalid option')
    base = folder if o['dest'] == 'inside' else paths.normalize(o['dest_folder'] or '', roots)
    if base in roots:
        raise PlanError('pick a folder inside a share, not the share itself')
    if any(paths.skip_dir(seg) for seg in base.split('/')[1:]):
        raise PlanError('the destination is inside a system, hidden or recycle folder')
    names = {c['key']: safe_folder_name(c['name']) for c in categories}
    warnings = []
    for p in {folder, base}:
        w = paths.sensitive_warning(p)
        if w:
            warnings.append(w)

    taken = {}

    def taken_in(d):
        k = paths.fold(d)
        if k not in taken:
            taken[k] = {paths.fold(n) for n in (list_dir(d) or [])}
        return taken[k]

    bundles = make_bundles(files)
    ops, dests = [], {}
    stats = {'in_place': 0, 'unsure_left': 0, 'dups_left': 0, 'renamed': 0, 'bundles': 0, 'bundled_files': 0}
    dup_files = dup_bytes = 0
    for b in bundles:
        prim = b['primary']
        info = photos.get(prim['id'])
        if not info:
            continue  # junk or not analysed: never moves
        cat = info.get('category')
        label = None
        # A bundle is a duplicate only when every photo in it is a spare copy.
        photo_members = [m for m in b['members'] if m['kind'] in PHOTO_KINDS and m['id'] in photos]
        if 'route' in info:
            # The organize workspace (redesign wave 2): the proposal decided each photo's folder (photo_org.routes).
            # The bundle goes where its primary goes; it is recycled only when every photo in it is.
            r = info['route']
            if r == 'recycle':
                keep = next((photos[m['id']]['route'] for m in photo_members if photos[m['id']].get('route') != 'recycle'), 'recycle')
                r = keep
            if r is None:
                stats['unsure_left'] += 1
                continue
            if r == 'recycle':
                label, target = 'Recycle Bin', None
            else:
                segs = [safe_folder_name(x) for x in r]
                label, target = segs[0], os.path.join(base, *segs)
        elif all(photos[m['id']].get('dup_extra') for m in photo_members):
            if o['duplicates'] == 'leave':
                stats['dups_left'] += 1
                continue
            label = 'Duplicates'
            target = os.path.join(base, 'Duplicates') if o['duplicates'] == 'folder' else None
        elif cat == 'unsure':
            if o['unsure'] == 'leave':
                stats['unsure_left'] += 1
                continue
            label = 'Unsure'
            target = os.path.join(base, 'Unsure')
        else:
            label = names.get(cat)
            if not label:
                continue
            target = os.path.join(base, label)
            if o['group_by_year'] and info.get('year'):
                target = os.path.join(target, str(info['year']))
            if info.get('event'):   # an album the owner named (P2)
                target = os.path.join(target, safe_folder_name(info['event']))
        share = paths.share_of(prim['path'], roots)
        member_dirs = {}
        for m in b['members']:
            if target is None:  # recycle keeps each file's place relative to the share
                member_dirs[m['id']] = recycle_dir(m['dir'], share, stamp, plan_id)
            else:
                member_dirs[m['id']] = target
        movers = [m for m in b['members'] if paths.fold(member_dirs[m['id']]) != paths.fold(m['dir'])]
        if not movers:
            stats['in_place'] += 1
            continue
        # One suffix for the whole bundle so its names stay matched.
        n = 1
        while True:
            new = {m['id']: suffixed(m['name'], n) for m in movers}
            seen = set()
            clash = False
            for m in movers:
                d = member_dirs[m['id']]
                key = (paths.fold(d), paths.fold(new[m['id']]))
                if key in seen or key[1] in taken_in(d):
                    clash = True
                    break
                seen.add(key)
            if not clash:
                break
            n += 1
            if n > 9999:
                raise PlanError(f'no free name for {prim["path"]}')
        if n > 1:
            stats['renamed'] += 1
        moved = []
        for m in movers:
            d = member_dirs[m['id']]
            dst = os.path.join(d, new[m['id']])
            src = m['path']
            if not paths.under_roots(src, roots) or not paths.under_roots(dst, roots):
                raise PlanError(f'outside the NAS roots: {src} -> {dst}')
            if paths.is_within(dst, src):
                raise PlanError(f'cannot move {src} into itself')
            if paths.share_of(src, roots) != paths.share_of(dst, roots):
                raise PlanError(f'moving across shares is not supported: {src} -> {dst}')
            taken_in(d).add(paths.fold(new[m['id']]))
            moved.append({'op': 'recycle' if target is None else 'move', 'src': src, 'dst': dst, 'bundle': b['id'],
                          'role': b['roles'][m['id']], 'category': 'duplicates' if label in ('Duplicates', 'Recycle Bin') else cat,
                          'size': m.get('size', 0)})
        if not moved:
            continue
        ops += moved
        if len(moved) > 1:
            stats['bundles'] += 1
            stats['bundled_files'] += len(moved)
        key = label
        e = dests.setdefault(key, {'name': label, 'dir': target or recycle_dir(folder, paths.share_of(folder, roots), stamp, plan_id),
                                   'files': 0, 'photos': 0, 'bytes': 0, 'samples': [], 'bundles': []})
        e['files'] += len(moved)
        e['photos'] += sum(1 for m in movers if m['kind'] in PHOTO_KINDS)
        e['bytes'] += sum(x['size'] or 0 for x in moved)
        if len(e['samples']) < 4:
            e['samples'].append({'src': moved[0]['src'], 'dst': moved[0]['dst']})
        if len(moved) > 1 and len(e['bundles']) < 3:
            e['bundles'].append([os.path.basename(x['src']) for x in moved])
        if label in ('Duplicates', 'Recycle Bin'):
            dup_files += len(moved)
            dup_bytes += sum(x['size'] or 0 for x in moved)
    validate_ops(ops, roots)
    rank = ['Events', 'Everyday'] + [names[c['key']] for c in categories] + ['Unsure', 'Duplicates', 'Recycle Bin']
    dest_list = sorted(dests.values(), key=lambda e: (rank.index(e['name']) if e['name'] in rank else len(rank), e['name']))
    summary = {
        'destinations': dest_list,
        'moves': len(ops),
        'photos': sum(e['photos'] for e in dest_list),
        'folders': len([e for e in dest_list if e['name'] not in ('Duplicates', 'Recycle Bin')]),
        'duplicates': {'files': dup_files, 'bytes': dup_bytes, 'to': 'recycle' if any('route' in v for v in photos.values()) else o['duplicates']},
        'warnings': warnings,
        **stats,
    }
    srcs = {op['src'] for op in ops}
    keep_groups = [{'group': str(g.get('group')), 'members': sorted(set(g['members']))} for g in keepers or ()
                   if len(g.get('members') or []) > 1 and any(m in srcs for m in g['members'])]
    return {'version': PLAN_VERSION, 'id': plan_id, 'organizer': 'photos', 'title': f'Sort photos in {os.path.basename(folder)}',
            'folder': folder, 'base': base, 'options': o, 'roots': list(roots), 'stamp': stamp, 'ops': ops,
            'counts': {e['name']: e['files'] for e in dest_list}, 'summary': summary, 'keep_groups': keep_groups}


def validate_draft(p):
    """Run the shared validator (afs_apply.validate, the applier's own checks) on a finished plan with
    the worker's volume policy. Raises PlanError listing what it refuses."""
    from afs_apply.validate import validate
    rs = validate(p, paths.policy())
    if rs:
        raise PlanError('; '.join(r.message for r in rs[:5]) + (f' (and {len(rs) - 5} more)' if len(rs) > 5 else ''))
    return p


def order_ops(ops):
    """The ops in an order the applier can run: an op that lands on a name another op frees (versions: the old
    `Report.docx` goes to `_versions/`, then `Report final (2).docx` becomes `Report.docx`) comes after it. Stable
    otherwise; an op that would need a cycle (two names swapped) is dropped, since renames never overwrite."""
    ops = list(ops)
    by_src = {}
    for i, o in enumerate(ops):
        if o.get('op') != 'mkdir':
            by_src[paths.fold(o['src'])] = i
    after = collections.defaultdict(list)   # i must run before every j in after[i]
    need = [0] * len(ops)
    for j, o in enumerate(ops):
        if o.get('op') in ('mkdir', 'recycle'):
            continue
        i = by_src.get(paths.fold(o['dst']))
        if i is not None and i != j:
            after[i].append(j)
            need[j] += 1
    import heapq
    ready = [i for i in range(len(ops)) if not need[i]]
    heapq.heapify(ready)
    out = []
    while ready:
        i = heapq.heappop(ready)
        out.append(ops[i])
        for j in after[i]:
            need[j] -= 1
            if not need[j]:
                heapq.heappush(ready, j)
    return out


def validate_ops(ops, roots):
    """Last checks on a finished plan: unique targets (case-folded), no source used twice,
    nothing into its own subtree, every path under a root."""
    dsts, srcs = set(), set()
    for op in ops:
        if op.get('op') == 'mkdir':
            if not paths.under_roots(op['path'], roots):
                raise PlanError(f"outside the NAS roots: {op['path']}")
            continue
        s, d = op['src'], op['dst']
        if op.get('op') == 'recycle':
            # A recycle lands in the source volume's own recycle bin (or Trash), which need not be a root.
            bin_ = paths.trash_of(s)[0] + '/'
            if not paths.under_roots(s, roots) or not d.startswith(bin_):
                raise PlanError(f'a recycle goes to the volume\'s recycle bin: {s} -> {d}')
        elif not paths.under_roots(s, roots) or not paths.under_roots(d, roots):
            raise PlanError(f'outside the NAS roots: {s} -> {d}')
        if paths.is_within(d, s):
            raise PlanError(f'cannot move {s} into itself')
        fd, fs = paths.fold(d), paths.fold(s)
        if fd in dsts:
            raise PlanError(f'two files would land on {d}')
        if fs in srcs:
            raise PlanError(f'{s} appears twice')
        dsts.add(fd)
        srcs.add(fs)
    # A name freed by a later op is still taken when this op runs (order_ops puts the freeing op first).
    later = {}
    for i, op in enumerate(ops):
        if op.get('op') != 'mkdir':
            later[paths.fold(op['src'])] = i
    for i, op in enumerate(ops):
        if op.get('op') in ('mkdir', 'recycle'):
            continue
        j = later.get(paths.fold(op['dst']))
        if j is not None and j > i:
            raise PlanError(f"{op['dst']} is only free after a later op moves it away: put that op first")


def plan_text(plan, fmt_bytes):
    """A readable summary for the request thread."""
    s = plan['summary']
    lines = [f"Sort photos in `{plan['folder']}`: {s['moves']} files ({s['photos']} photos) into "
             f"{s['folders']} folders."]
    if plan['base'] != plan['folder']:
        lines.append(f"Destination: `{plan['base']}`.")
    for e in s['destinations']:
        lines.append(f"- **{e['name']}**: {e['files']} files, {fmt_bytes(e['bytes'])} -> `{e['dir']}`")
    d = s['duplicates']
    if d['files']:
        where = 'a Duplicates folder' if d['to'] == 'folder' else 'the recycle bin'
        lines.append(f"Duplicates: {d['files']} files ({fmt_bytes(d['bytes'])}) set aside into {where}.")
    extra = []
    if s['bundled_files']:
        extra.append(f"{s['bundles']} bundles move together ({s['bundled_files']} files: Live Photos, edits, sidecars)")
    if s['unsure_left']:
        extra.append(f"{s['unsure_left']} unsure photos stay where they are")
    if s['in_place']:
        extra.append(f"{s['in_place']} already in place")
    if s['renamed']:
        extra.append(f"{s['renamed']} renamed with ' (2)' to avoid a clash")
    if extra:
        lines.append('; '.join(extra) + '.')
    for w in s['warnings']:
        lines.append(f'Warning: {w}')
    lines.append(f"Plan `{plan['id']}` (photos). Apply with `afs-apply {plan['id']}` (try `--dry-run` first).")
    return '\n'.join(lines)
