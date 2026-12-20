"""Claude's revision of a photos proposal as simple edits, and the views it needs to look at the photos.

    listing(job, folder)        every folder of the After tree with its photos (id, name, category, confidence, source)
    sheets(job, folder, per)    numbered contact sheets (JPEG grids of the thumbnails) and the n -> photo map
    revise(job, edits, by)      the edits, checked against what the analysis read, kept as labels (source 'claude') and
                                destinations (rules for this library), compiled and validated by the shared validator;
                                a refused revision keeps nothing

Edits (schemas/api.v1.json photos_edit; photos are file ids, absolute paths or paths relative to the folder):
    {op: move, photos, to}          to a folder of the proposal, a folder named by new_folder, or a category
    {op: category, photos, category}
    {op: new_folder, name}          a folder (relative to the organized folder) that moves may target
    {op: rename, folder, to}        an event (its name) or any folder of the proposal
    {op: merge, folders, to?}       events become one event; other folders go into the first one
    {op: split, folder, by|at}      an event: one per day (by: day) or in two at a photo (at)
    {op: leave, photos}             left where they are
    {op: recycle, photos}           duplicates only, and never the last copy of a group (the keeper invariant)
"""
import base64
import io
import re

from . import board, db, paths, photo_dupes, photo_org, plan, questions, read
from .model import MODEL

MAX_EDITS = 200
MAX_PHOTOS = 5000
SPECIAL = {'#recycle': 'Recycle Bin', '#stay': 'Left where they are'}


# ------------------------------------------------------------------ the proposal as Claude reads it

def current(job_id):
    """(JobData, routes {id: segments | 'recycle' | None}, events) of the proposal as it stands."""
    d = board.data(job_id)
    folder = d.job['folder']
    rs = photo_org.rules(folder)
    cfg = photo_org.settings(folder, rs)
    res = photo_org.events_for(d, rs, cfg['assume']['name_format'])
    dec = photo_dupes.decide(d)
    recs = photo_org.records(d, res, cfg, dec)
    levels, options, _ = photo_org._structure(cfg, recs, res)
    rt, _ = photo_org.route_all(d, res, cfg, dec, recs, levels, options)
    return d, rt, res['events']


def key_of(seg):
    if seg == 'recycle':
        return '#recycle'
    if seg is None:
        return '#stay'
    return '/'.join(s for s, _, _ in seg)


def _label_sources(shas):
    out = {}
    c = db.conn()
    shas = list(shas)
    for i in range(0, len(shas), 500):
        chunk = shas[i:i + 500]
        for r in c.execute(f'SELECT sha1, source FROM labels WHERE sha1 IN ({",".join("?" * len(chunk))})', chunk):
            out[r[0]] = r[1]
    return out


def _row(d, p, labels, base):
    rel = p['path'][len(base) + 1:] if p['path'].startswith(base + '/') else p['path']
    return {'id': p['id'], 'name': p['name'], 'path': rel, 'category': p['category'], 'confidence': round(p['confidence'] or 0.0, 3),
            'source': p['source'], 'label_by': labels.get(p['sha1']), 'dup': ('keep' if p['dup_group']['keep'] == p['id'] else 'extra') if p.get('dup_group') else None}


def _order(rt, d):
    """Folders in reading order (the tree's order roughly: alphabetical paths, Recycle Bin and Left where they are last), each
    with its photos by date."""
    import datetime as dt
    groups = {}
    for pid, seg in rt.items():
        if pid in d.by_id:
            groups.setdefault(key_of(seg), []).append(pid)
    keys = sorted((k for k in groups if not k.startswith('#')), key=lambda k: k.lower()) + [k for k in SPECIAL if k in groups]
    for k in keys:
        groups[k].sort(key=lambda i: (d.by_id[i]['taken'] or dt.datetime.min, d.by_id[i]['name'].lower(), i))
    return keys, groups


def _in_folder(key, want):
    if not want:
        return True
    w = paths.fold(want.strip('/'))
    return paths.fold(key) == w or paths.fold(key).startswith(w + '/')


def listing(job_id, folder=None, per=None):
    """{folders: [{path, count, photos: [...]}], events: [...], categories: [...], photos} for `afs org show --tree`."""
    d, rt, events = current(job_id)
    base = d.job['folder'].rstrip('/')
    keys, groups = _order(rt, d)
    labels = _label_sources(p['sha1'] for p in d.photos)
    out = []
    for k in keys:
        if not _in_folder(k, folder):
            continue
        ids = groups[k]
        out.append({'path': k, 'name': SPECIAL.get(k, k), 'count': len(ids),
                    'photos': [_row(d, d.by_id[i], labels, base) for i in (ids[:per] if per else ids)]})
    evs = [{'id': e['id'], 'name': e['display'], 'folder': e['folder'], 'count': len(e['ids'])} for e in events]
    cats = [{'key': c['key'], 'name': c['name']} for c in MODEL.categories]
    return {'folder': base, 'photos': len(d.photos), 'folders': out, 'events': evs, 'categories': cats}


# ------------------------------------------------------------------ contact sheets

def sheets(job_id, folder=None, per=60, start=0, cols=10, limit=600, local_only=()):
    """Numbered contact sheets of the photos (in `folder` of the proposal, or all), `per` to a sheet, numbered from
    start + 1. Returns {sheets: [{first, last, w, h, jpeg (base64)}], items: [{n, id, sha1, sensitive, ...}], total, left_out}.

    What an agent sees (Claude-first wave 1, WP-C3): a sensitive photo (a document photo whose kind can't be read, a name
    or folder of sensitive records) is a grey tile marked "sensitive", so the agent knows it exists but never sees it; a
    photo in a Local only folder (adult or private, or one the owner marked) is left out entirely and only counted.
    Tiles are 120 x 150 px at most, with no location and no file data (the server decides whether sheets may be made at
    all, from the organization's consent, and records each tile in the ledger)."""
    from PIL import Image, ImageDraw, ImageFont
    from .attributes import Item, sensitivity
    d, rt, _ = current(job_id)
    base = d.job['folder'].rstrip('/')
    keys, groups = _order(rt, d)
    ids = []
    where = {}
    left_out = 0
    tiers = {}
    for k in keys:
        if _in_folder(k, folder):
            for i in groups[k]:
                p = d.by_id[i]
                t = sensitivity.of(Item(sha1=p['sha1'], path=p['path'], name=p['name']), local_only_paths=local_only)
                if t['local_only'] or t['tier'] == 'protected':
                    left_out += 1
                    continue
                tiers[i] = t
                ids.append(i)
                where[i] = SPECIAL.get(k, k)
    if folder and not ids:
        raise ValueError(f'no photos in a folder called “{folder}” in this proposal (afs org show <org> --tree lists them)')
    total = len(ids)
    per = max(1, min(int(per or 60), 200))
    cols = max(2, min(int(cols or 10), 16))
    start = max(0, int(start or 0))
    ids = ids[start:start + max(1, min(int(limit or 600), 2000))]
    labels = _label_sources(d.by_id[i]['sha1'] for i in ids)
    tw, th, lab = 120, 150, 20
    try:
        font = ImageFont.load_default(size=15)
    except TypeError:   # an older Pillow: the bitmap font
        font = ImageFont.load_default()
    out_sheets, items = [], []
    for s0 in range(0, len(ids), per):
        chunk = ids[s0:s0 + per]
        rows = (len(chunk) + cols - 1) // cols
        sheet = Image.new('RGB', (cols * tw, rows * (th + lab)), 'white')
        draw = ImageDraw.Draw(sheet)
        for j, pid in enumerate(chunk):
            n = start + s0 + j + 1
            p = d.by_id[pid]
            x, y = (j % cols) * tw, (j // cols) * (th + lab)
            hidden = tiers[pid]['tier'] != 'personal'
            if hidden:
                draw.rectangle((x + 3, y + 3, x + tw - 3, y + th - 3), fill='#9a9a9a')
                draw.text((x + 14, y + th // 2 - 8), 'sensitive', fill='#ffffff', font=font)
            else:
                try:
                    with Image.open(read.thumb_path(p['sha1'])) as im:
                        im = im.convert('RGB')   # pixels only: no EXIF, no location
                        im.thumbnail((tw - 6, th - 6))
                        sheet.paste(im, (x + (tw - im.width) // 2, y + (th - im.height) // 2))
                except OSError:
                    draw.rectangle((x + 3, y + 3, x + tw - 3, y + th - 3), outline='#bbbbbb')
                    draw.text((x + 8, y + th // 2 - 8), 'no thumbnail', fill='#888888')
            draw.rectangle((x, y + th, x + tw - 1, y + th + lab - 1), fill='#111111')
            draw.text((x + 4, y + th + 2), f'{n}  {(p["category"] or "")[:9]}', fill='#ffffff', font=font)
            row = _row(d, p, labels, base)
            items.append({'n': n, 'folder': where[pid], **row, 'sha1': p['sha1'], 'sensitive': hidden,
                          **({'why': tiers[pid]['why'][:2]} if hidden else {})})
        buf = io.BytesIO()
        sheet.save(buf, 'JPEG', quality=82)
        out_sheets.append({'first': start + s0 + 1, 'last': start + s0 + len(chunk), 'w': sheet.width, 'h': sheet.height,
                           'jpeg': base64.b64encode(buf.getvalue()).decode()})
    return {'folder': base, 'total': total, 'start': start, 'sheets': out_sheets, 'items': items, 'left_out': left_out}


# ------------------------------------------------------------------ edits

def _clean_name(x, what='folder name'):
    x = str(x or '').strip()
    if not x or len(x) > 120 or any(c in x for c in '\\\0\n\r') or x in ('.', '..') or x[0] in '.#@':
        raise ValueError(f'“{x[:60]}” is not a usable {what}')
    return x


def _segments(path):
    segs = [s.strip() for s in str(path or '').strip().strip('/').split('/') if s.strip()]
    if not segs:
        raise ValueError('a folder is required')
    return [_clean_name(s) for s in segs]


class _Ctx:
    """What the edits are checked against: the analysed photos, their bundles, the folders and events of the proposal."""

    def __init__(self, job_id):
        self.job_id = job_id
        self.d, self.rt, self.events = current(job_id)
        self.base = self.d.job['folder'].rstrip('/')
        self.by_path = {paths.fold(p['path']): p['id'] for p in self.d.photos}
        self.primary = {}
        for b in self.d.bundles:
            prim = b['primary']['id']
            for m in b['members']:
                self.primary[m['id']] = prim
        self.files = {paths.fold(f['path']): f['id'] for f in self.d.files}
        self.folders = {}           # folded path -> (display path, [names])
        self.event_at = {}          # folded path -> event id
        for seg in self.rt.values():
            if not isinstance(seg, tuple):
                continue
            for k in range(1, len(seg) + 1):
                names = [s for s, _, _ in seg[:k]]
                key = paths.fold('/'.join(names))
                self.folders.setdefault(key, ('/'.join(names), names))
                kind, extra = seg[k - 1][1], dict(seg[k - 1][2] or ())
                if kind == 'event' and extra.get('event'):
                    self.event_at[key] = extra['event']
        self.new = {}               # folded path -> names (new_folder)
        self.cats = {}
        for c in MODEL.categories:
            for name in (c['key'], c['name'], photo_org.TOP_LEVEL.get(c['key'])):
                if name:
                    self.cats[paths.fold(name)] = c['key']

    def photos(self, refs, errors, what):
        out = []
        if not isinstance(refs, list) or not refs:
            errors.append(f'{what}: name the photos (ids or paths)')
            return out
        if len(refs) > MAX_PHOTOS:
            errors.append(f'{what}: at most {MAX_PHOTOS} photos in one edit')
            return out
        bad = []
        for r in refs:
            fid = None
            if isinstance(r, int) or (isinstance(r, str) and re.fullmatch(r'#?\d{1,12}', r.strip())):
                fid = int(str(r).strip().lstrip('#'))
            elif isinstance(r, str) and r.strip():
                p = r.strip()
                p = p if p.startswith('/') else self.base + '/' + p.lstrip('./')
                fid = self.files.get(paths.fold(p.rstrip('/')))
            pid = fid if fid in self.d.by_id else self.primary.get(fid)
            if pid is None or pid not in self.d.by_id:
                bad.append(str(r)[:120])
            elif pid not in out:
                out.append(pid)
        if bad:
            errors.append(f'{what}: not photos of this organization: {", ".join(bad[:8])}' + (f' (and {len(bad) - 8} more)' if len(bad) > 8 else ''))
        return out

    def event_of(self, f):
        """The event id of a folder found by folder(), or None."""
        if not f:
            return None
        return f[2] if len(f) > 2 else self.event_at.get(paths.fold(f[0]))

    def category(self, name):
        return self.cats.get(paths.fold(str(name or '').strip()))

    def folder(self, ref, errors, what, allow_new=True):
        """(display path, [names]) of a folder of the proposal (full path, a unique last name, or an event id), or of a
        new folder named in this revision."""
        ref = str(ref or '').strip().strip('/')
        if not ref:
            errors.append(f'{what}: a folder is required')
            return None
        if re.fullmatch(r'e[0-9a-f]{12}', ref):
            ev = next((e for e in self.events if e['id'] == ref), None)
            if not ev:
                errors.append(f'{what}: no event {ref} in this proposal')
                return None
            hit = next((v for k, v in self.folders.items() if self.event_at.get(k) == ref), None)
            # An event too small for a folder of its own (its photos sit under Everyday) is still an event.
            return hit or (f'event {ref}', None, ref)
        key = paths.fold(ref)
        if allow_new and key in self.new:
            return ('/'.join(self.new[key]), self.new[key])
        if key in self.folders:
            return self.folders[key]
        last = [v for k, v in self.folders.items() if paths.fold(v[1][-1]) == key]
        if len(last) == 1:
            return last[0]
        if len(last) > 1:
            errors.append(f'{what}: “{ref[:80]}” is the name of {len(last)} folders; give the whole path ({", ".join(v[0] for v in last[:4])})')
        else:
            errors.append(f'{what}: no folder “{ref[:80]}” in this proposal (add it with new_folder / --new-folder, or name a category)')
        return None


def _check(ctx, edits):
    """The edits as actions to apply, or ValueError listing every problem (nothing applied)."""
    if not isinstance(edits, list) or not edits:
        raise ValueError('no edits')
    if len(edits) > MAX_EDITS:
        raise ValueError(f'at most {MAX_EDITS} edits in one revision')
    errors, actions = [], []
    for i, e in enumerate(edits):
        if not isinstance(e, dict):
            errors.append(f'edit {i + 1}: not an object')
            continue
        if e.get('op') == 'new_folder':
            try:
                names = _segments(e.get('name'))
            except ValueError as x:
                errors.append(f'edit {i + 1} (new_folder): {x}')
                continue
            ctx.new[paths.fold('/'.join(names))] = names
    for i, e in enumerate(edits):
        if not isinstance(e, dict):
            continue
        op = e.get('op')
        what = f'edit {i + 1} ({op})'
        refs = e.get('photos') if e.get('photos') is not None else e.get('paths')
        if op == 'new_folder':
            continue
        if op == 'move':
            ids = ctx.photos(refs, errors, what)
            to = str(e.get('to') or '').strip().strip('/')
            key = paths.fold(to)
            named = any(paths.fold(v[1][-1]) == key for v in ctx.folders.values())
            if key in ctx.new or key in ctx.folders or (named and ctx.category(to) is None):
                f = ctx.folder(to, errors, what)
                if f:
                    # A folder named like a category (Screenshots, Family & friends) also gives the photos that category.
                    actions.append(('route', ids, f[1], ctx.category(f[1][-1])))
            elif ctx.category(to):
                actions.append(('label', ids, ctx.category(to)))
            else:
                ctx.folder(to, errors, what)
        elif op == 'category':
            ids = ctx.photos(refs, errors, what)
            cat = ctx.category(e.get('category'))
            if not cat:
                errors.append(f'{what}: no category “{str(e.get("category"))[:60]}” (one of: {", ".join(c["name"] for c in MODEL.categories)})')
            else:
                actions.append(('label', ids, cat))
        elif op == 'leave':
            actions.append(('route', ctx.photos(refs, errors, what), 'stay', None))
        elif op == 'recycle':
            ids = ctx.photos(refs, errors, what)
            loose = [ctx.d.by_id[i]['name'] for i in ids if not ctx.d.by_id[i].get('dup_group')]
            if loose:
                errors.append(f'{what}: only duplicates go to the Recycle Bin; not a duplicate: {", ".join(loose[:6])}')
            actions.append(('route', ids, 'recycle', None))
        elif op == 'rename':
            f = ctx.folder(e.get('folder'), errors, what, allow_new=False)
            try:
                to = _clean_name(e.get('to') or e.get('name'), 'name')
            except ValueError as x:
                errors.append(f'{what}: {x}')
                continue
            if f:
                ev = ctx.event_of(f)
                actions.append(('event', ev, 'rename', {'name': to}) if ev else ('folder_edit', f[1], {'kind': 'rename', 'to': to}))
        elif op == 'merge':
            fs = [ctx.folder(x, errors, what, allow_new=False) for x in (e.get('folders') or [])]
            if len(fs) < 2:
                errors.append(f'{what}: name two folders or more')
                continue
            if not all(fs):
                continue
            evs = [ctx.event_of(f) for f in fs]
            if all(evs):
                actions.append(('event', evs[0], 'merge', {'with': evs[1:]}))
            else:
                for f in fs[1:]:
                    actions.append(('folder_edit', f[1], {'kind': 'merge', 'into': fs[0][1]}))
            if e.get('to'):
                try:
                    to = _clean_name(e['to'], 'name')
                except ValueError as x:
                    errors.append(f'{what}: {x}')
                    continue
                actions.append(('rename_after_merge', fs[0], to, evs[0] if all(evs) else None))
        elif op == 'split':
            f = ctx.folder(e.get('folder'), errors, what, allow_new=False)
            ev = ctx.event_of(f)
            if f and not ev:
                errors.append(f'{what}: only an event splits (by day, or at a photo); “{f[0][:80]}” is not one')
            elif ev:
                if e.get('at') is not None:
                    at = ctx.photos([e['at']], errors, what)
                    if at:
                        actions.append(('event', ev, 'split', {'at': ctx.d.by_id[at[0]]['sha1']}))
                else:
                    actions.append(('event', ev, 'split', {'by': 'day'}))
        else:
            errors.append(f'{what}: unknown edit (move, category, new_folder, rename, merge, split, leave, recycle)')
    if errors:
        raise ValueError('; '.join(errors[:12]) + (f' (and {len(errors) - 12} more)' if len(errors) > 12 else ''))
    return actions


def _snapshot(folder, shas):
    c = db.conn()
    rules = [dict(r) for r in c.execute("SELECT * FROM rules WHERE organizer = 'photos' AND scope = 'folder' AND folder = ?", (folder,))]
    labels = {}
    shas = list(shas)
    for i in range(0, len(shas), 500):
        chunk = shas[i:i + 500]
        for r in c.execute(f'SELECT * FROM labels WHERE sha1 IN ({",".join("?" * len(chunk))})', chunk):
            labels[r['sha1']] = dict(r)
    return rules, labels


def _restore(job_id, folder, snap, shas):
    rules, labels = snap
    with db.tx() as w:
        w.execute("DELETE FROM rules WHERE organizer = 'photos' AND scope = 'folder' AND folder = ?", (folder,))
        for r in rules:
            cols = list(r)
            w.execute(f'INSERT INTO rules ({",".join(cols)}) VALUES ({",".join("?" * len(cols))})', [r[k] for k in cols])
        for s in shas:
            w.execute('DELETE FROM labels WHERE sha1 = ?', (s,))
            if s in labels:
                r = labels[s]
                w.execute('INSERT INTO labels (sha1, category, source, created_at) VALUES (?, ?, ?, ?)', (r['sha1'], r['category'], r['source'], r['created_at']))
    board._relabel(list(shas))
    board.invalidate(job_id)
    photo_org.invalidate(job_id)


def _short(n, what='photo'):
    return f'{n} {what}{"s" if n != 1 else ""}'


def revise(job_id, edits, by='claude'):
    """Apply Claude's edits to a photos proposal. Returns {proposal, applied, changes}; raises ValueError when refused
    (nothing is kept then)."""
    ctx = _Ctx(job_id)
    actions = _check(ctx, edits)
    d = ctx.d
    folder = d.job['folder']
    shas = {d.by_id[i]['sha1'] for a in actions if a[0] in ('label', 'route') for i in a[1]}
    snap = _snapshot(folder, shas)
    who = 'Claude' if by == 'claude' else 'You'
    changes = []
    try:
        for a in actions:
            if a[0] == 'label':
                _, ids, cat = a
                if ids:
                    board.assign(job_id, ids, cat, source='claude' if by == 'claude' else 'move')
                    changes.append(f'{_short(len(ids))} are {next((c["name"] for c in MODEL.categories if c["key"] == cat), cat)}')
            elif a[0] == 'route':
                _, ids, to, cat = a
                if not ids:
                    continue
                if cat:
                    board.assign(job_id, ids, cat, source='claude' if by == 'claude' else 'move')
                members = [d.by_id[i]['sha1'] for i in ids]
                files = [d.by_id[i]['path'] for i in ids]
                what = ('left where it is' if len(ids) == 1 else 'left where they are') if to == 'stay' else \
                    'to the Recycle Bin' if to == 'recycle' else f'to {"/".join(to)}'
                questions.add_rule('photos', 'folder', folder, 'route', {'to': to, 'by': by}, f'{who}: {_short(len(ids))} {what}',
                                   matcher={'members': members, 'files': files})
                changes.append(f'{_short(len(ids))} {what}')
            elif a[0] == 'folder_edit':
                _, src, v = a
                questions.add_rule('photos', 'folder', folder, 'folder_edit', {**v, 'by': by},
                                   f'{who}: “{"/".join(src)}” ' + (f'renamed “{v["to"]}”' if v['kind'] == 'rename' else f'merged into “{"/".join(v["into"])}”'),
                                   matcher={'path': src})
                changes.append(f'“{"/".join(src)}” ' + (f'renamed “{v["to"]}”' if v['kind'] == 'rename' else f'merged into “{"/".join(v["into"])}”'))
            elif a[0] == 'event':
                _, eid, action, body = a
                photo_org.edit_event(job_id, eid, action, body)
                changes.append({'rename': f'event renamed “{body.get("name")}”', 'merge': f'{_short(len(body.get("with") or []) + 1, "event")} merged',
                                'split': 'event split ' + ('by day' if body.get('by') == 'day' else 'in two')}[action])
            elif a[0] == 'rename_after_merge':
                _, f, to, first_event = a
                photo_org.invalidate(job_id)
                if first_event:
                    # The merged event is the one holding the first event's photos now.
                    first = next((e['ids'][0] for e in ctx.events if e['id'] == first_event and e['ids']), None)
                    _, _, events = current(job_id)
                    ev = next((e for e in events if first in e['ids']), None)
                    if ev:
                        photo_org.edit_event(job_id, ev['id'], 'rename', {'name': to})
                else:
                    questions.add_rule('photos', 'folder', folder, 'folder_edit', {'kind': 'rename', 'to': to, 'by': by},
                                       f'{who}: “{f[0]}” renamed “{to}”', matcher={'path': f[1]})
                changes.append(f'merged folder named “{to}”')
        photo_org.invalidate(job_id)
        _, rt, _ = current(job_id)
        d2 = board.data(job_id)
        # The keeper invariant: a duplicate group keeps a copy outside the Recycle Bin.
        for g in d2.groups:
            ids = [g['keep']] + g['extras']
            if ids and all(rt.get(i) == 'recycle' for i in ids if i in rt) and any(i in rt for i in ids):
                raise ValueError(f'that would recycle every copy of {d2.by_id[g["keep"]]["name"]}: keep one (leave it or move it)')
        # The plan the owner would approve, through the shared validator (the applier's own checks).
        d2.plan({}, commit=False, proposal=True)
    except (ValueError, plan.PlanError, KeyError) as e:
        _restore(job_id, folder, snap, shas)
        raise ValueError(str(e).strip("'")) from None
    except Exception:
        _restore(job_id, folder, snap, shas)
        raise
    photo_org.invalidate(job_id)
    return {'proposal': photo_org.proposal(job_id, fresh=True), 'applied': len(actions), 'changes': changes}
