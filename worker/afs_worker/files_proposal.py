"""One proposal for a folder (WP-F2, PRODUCT.md §6.2-6.5, mockup 11): every suggestion generator's work from one
analysis, compiled into the final state, with no toggles that re-run anything.

- The run's cards (duplicates, duplicate and contained folders, archives already extracted, wrappers, versions, junk,
  empty folders, loose files, the suggested structure, related projects) and Understand's parts (understand.py) are
  the inputs. Each part's treatment decides which changes may happen inside it: a code project or another unit is
  kept whole (only the rebuildable-caches offer, off by default, reaches inside), a photo dump is left to the photos
  lens, a backup copy kept as-is only loses junk, another app's folder is never touched.
- Structure is always part of it: loose files go to existing folders first, then by type; document collections and
  code projects are grouped at the top when the folder is messy (each a whole-folder move).
- Versions keep the newest under the original name ("Report final (2).docx" -> "Report.docx"); the older ones go to
  `_versions/` with their dates. The old original's move comes first so its name is free (plan.order_ops; the
  validator refuses the other order).
- The owner's decisions (and Claude's revision edits) are kept per folder in files_decisions, across runs: Look again
  never wipes them. A decision is: a change off (or on), the caches offer, another keeper for a set of versions, an
  item left where it is, sent to another folder, recycled, or a proposed folder renamed.
- The keeper invariant holds: a duplicate group always keeps one member outside the Recycle Bin, and never the copy
  in a backup kept as-is at the expense of the folder in use.

The result is the After and Before trees (with NEW / MOVED / RENAMED / KEPT WHOLE / KEPT AS-IS / AS PHOTOS /
UNWRAPPED tags and a reason on every change), the changes grouped by reason, the totals, and the ops for the plan.
"""
import collections
import datetime as dt
import hashlib
import json
import os
import time

from . import config, db, paths, plan

REASONS = [
    ('versions', 'Versions', 'layers'), ('structure', 'Structure', 'folders'), ('duplicates', 'Duplicates', 'copy'),
    ('unwrap', 'Unwrapped and extracted', 'archive'), ('junk', 'Junk and empty folders', 'broom'), ('caches', 'Rebuildable caches', 'code'),
    ('edits', 'Your changes and Claude’s', 'pencil'),
]
CARD_REASON = {'duplicates': 'duplicates', 'dupfolders': 'duplicates', 'contained': 'duplicates', 'archive': 'unwrap', 'wrappers': 'unwrap',
               'junk': 'junk', 'empty': 'junk', 'devjunk': 'caches', 'versions': 'versions', 'loose': 'structure', 'structure': 'structure',
               'related': 'structure', 'parts': 'structure', 'compose': 'structure', 'edits': 'edits', 'projects': 'structure', 'merge': 'structure'}
ORDER = ['junk', 'devjunk', 'duplicates', 'dupfolders', 'archive', 'contained', 'versions', 'related', 'loose', 'structure', 'parts', 'compose',
         'projects', 'merge', 'wrappers', 'edits', 'empty']
PART_HOME = {'code': 'Code', 'git': 'Code', 'documents': 'Documents'}
MESSY_TOP = 8
FILES_SHOWN = 40
RECYCLE_SHOWN = 200


# ------------------------------------------------------------------ decisions (kept per folder, across runs)

def decisions(folder):
    return {r['key']: json.loads(r['value']) for r in db.conn().execute('SELECT key, value FROM files_decisions WHERE folder = ?', (folder,))}


def decide(folder, key, value, by='you'):
    """Set (value not None) or clear (None) one decision."""
    if value is None:
        db.conn().execute('DELETE FROM files_decisions WHERE folder = ? AND key = ?', (folder, key))
    else:
        db.conn().execute('INSERT OR REPLACE INTO files_decisions (folder, key, value, by, at) VALUES (?, ?, ?, ?, ?)',
                          (folder, key, json.dumps(value), by, db.now_ms()))


def restore(folder, snapshot):
    """Put the decisions back to a saved set (going back to an earlier revision)."""
    with db.tx() as w:
        w.execute('DELETE FROM files_decisions WHERE folder = ?', (folder,))
        for k, v in (snapshot or {}).items():
            w.execute('INSERT INTO files_decisions (folder, key, value, by, at) VALUES (?, ?, ?, ?, ?)', (folder, k, json.dumps(v), 'restore', db.now_ms()))


# ------------------------------------------------------------------ the virtual tree (what a run saw)

class Node:
    __slots__ = ('name', 'dir', 'size', 'files', 'unit', 'kids', 'tag', 'was', 'src', 'why', 'reason', 'new', 'dirty', 'mtime', 'out')

    def __init__(self, name, is_dir, size=0, files=0, unit=None, mtime=0):
        self.name, self.dir, self.size, self.files, self.unit, self.mtime = name, is_dir, size, files, unit, mtime
        self.kids = {} if is_dir and not unit else None
        self.tag = self.was = self.src = self.why = self.reason = self.out = None
        self.new = False
        self.dirty = False


def build(snap):
    """The root Node from a run's tree snapshot (files_org.save_tree)."""
    dirs = snap['dirs']
    root = Node(os.path.basename(snap['root']), True)

    def fill(node, rel):
        for e in dirs.get(rel, []):
            n, k = e[0], e[1]
            if k == 'f':
                node.kids[paths.fold(n)] = Node(n, False, e[2], 1, mtime=e[3])
            elif k == 'u':
                node.kids[paths.fold(n)] = Node(n, True, e[2], e[3], unit=e[4] or 'unit')
            else:
                c = Node(n, True)
                node.kids[paths.fold(n)] = c
                fill(c, f'{rel}/{n}' if rel else n)
    fill(root, '')
    return root


def _walk_to(root, rel, create=False):
    """(parent node, child key, child or None) for rel ('a/b/c'); creates missing folders when create."""
    parts = [p for p in rel.split('/') if p]
    node = root
    for p in parts[:-1]:
        k = paths.fold(p)
        nxt = node.kids.get(k) if node.kids is not None else None
        if nxt is None:
            if not create or node.kids is None:
                return None, None, None
            nxt = Node(p, True)
            nxt.new = True
            nxt.tag = 'new'
            node.kids[k] = nxt
        node = nxt
    if node.kids is None:
        return None, None, None
    k = paths.fold(parts[-1]) if parts else ''
    return node, k, node.kids.get(k) if parts else node


def count(node):
    if not node.dir or node.unit:
        return node.files, node.size
    f = s = 0
    for c in node.kids.values():
        cf, cs = count(c)
        f += cf
        s += cs
    node.files, node.size = f, s
    return f, s


def mark_dirty(root, rel):
    node = root
    node.dirty = True
    for p in [p for p in rel.split('/') if p]:
        if node.kids is None:
            return
        node = node.kids.get(paths.fold(p))
        if node is None:
            return
        node.dirty = True


# ------------------------------------------------------------------ helpers

def fmt_bytes(n):
    from .files_org import fmt_bytes as f
    return f(n)


def plural(n, w, ws=None):
    return f'{n:,} {w if n == 1 else (ws or w + "s")}'


class Ctx:
    def __init__(self, run, snap):
        res = run['result']
        self.res = res
        self.root = res['folder']
        self.stamp, self.tag = res['stamp'], res['tag']
        self.rows = (res.get('understanding') or {}).get('rows') or []
        self.by_path = {r['path']: r for r in self.rows if r['dir'] or r['kind'] == 'extracted'}
        self.loose = next((r for r in self.rows if not r['dir'] and r['kind'] == 'loose'), None)
        self.sizes = {}
        self.mtimes = {}
        if snap:
            for rel, ents in snap['dirs'].items():
                d = os.path.join(self.root, rel) if rel else self.root
                for e in ents:
                    if e[1] == 'f':
                        self.sizes[os.path.join(d, e[0])] = e[2]
                        self.mtimes[os.path.join(d, e[0])] = e[3]
        self.exists = set(self.sizes)
        if snap:
            for rel, ents in snap['dirs'].items():
                d = os.path.join(self.root, rel) if rel else self.root
                self.exists.add(d)
                for e in ents:
                    self.exists.add(os.path.join(d, e[0]))

    def children(self, d):
        """{folded name: path} of what the run saw directly in folder d (built once)."""
        if not hasattr(self, '_kids'):
            self._kids = collections.defaultdict(dict)
            for p in self.exists:
                self._kids[os.path.dirname(p)][paths.fold(os.path.basename(p))] = p
        return self._kids.get(d, {})

    def part(self, p):
        """(row or None, treatment) for a path inside the folder."""
        root = self.root
        if not p.startswith(root + '/'):
            return None, 'tidy'
        rest = p[len(root) + 1:]
        if '/' not in rest:
            row = self.by_path.get(p)
            if row:
                return row, row['treatment']
            if self.loose:
                return self.loose, self.loose['treatment']
            return None, 'sort'
        top = os.path.join(root, rest.split('/', 1)[0])
        row = self.by_path.get(top)
        return (row, row['treatment']) if row else (None, 'tidy')

    def rel(self, p):
        return '' if p == self.root else p[len(self.root) + 1:] if p.startswith(self.root + '/') else p

    def recycle_dst(self, p):
        from .files_org import recycle_target
        return recycle_target(p, self.stamp, self.tag)


def allowed(card_type, treatment):
    from .understand import ALLOWED
    if card_type == 'devjunk':
        return True   # the caches offer is the one thing that reaches inside a project (off by default)
    if card_type == 'parts':
        return treatment in ('whole', 'tidy')
    if card_type == 'compose':
        return treatment in ('tidy', 'sort', 'unwrap')   # documents out of an intake folder (Downloads, Scans): never out of a unit
    if card_type in ('edits', 'projects', 'merge'):
        return treatment not in ('protected',)   # the owner's own edits and answers (pull projects out whole, merge folders)
    return card_type in ALLOWED.get(treatment, ALLOWED['tidy'])


# ------------------------------------------------------------------ changes from the cards

def _change(cid, ctype, title, why, ops, on=True, **kw):
    c = {'id': cid, 'type': ctype, 'reason': CARD_REASON[ctype], 'title': title, 'why': why, 'ops': ops, 'on': on}
    c.update(kw)
    return c


def changes_from_cards(ctx, d):
    cards = ctx.res.get('cards') or []
    out = []
    loose_dst = {}
    lc = next((c for c in cards if c['type'] == 'loose'), None)
    if lc and lc.get('state') != 'dismissed' and not d.get('off:reason:structure'):
        for o in lc['ops']:
            target = os.path.dirname(o.get('dst') or '')
            # Versions follow the loose files' structure only where that filing happens.
            if o['op'] == 'move' and allowed('loose', ctx.part(o['src'])[1]) and not d.get('off:loose:' + ctx.rel(target)) and \
                    not any(k.split(':', 1)[1] == o['src'] for k in d if k.startswith(('dest:', 'leave:', 'recycle:'))):
                loose_dst[o['src']] = target
    for c in cards:
        t = c['type']
        dismissed = c.get('state') == 'dismissed'
        if t == 'duplicates':
            for g in c.get('keep_groups') or []:
                out.append(_dup_change(ctx, g, c, dismissed))
        elif t in ('dupfolders', 'contained', 'archive'):
            byg = collections.defaultdict(list)
            for o in c['ops']:
                byg[o.get('group')].append(o)
            for it in c.get('items') or []:
                g = it.get('group')
                if t == 'contained':
                    ops = [o for o in c['ops'] if paths.is_within(o['src'], it['folder'])]
                    title = f'{os.path.basename(it["folder"])} is {it["pct"]:.0f} % inside {os.path.basename(it["inside"])}'
                    why = f'{plural(it["extra"], "extra file")} move into {os.path.basename(it["inside"])}; the copies go to the Recycle Bin'
                    cid = 'cont:' + ctx.rel(it['folder'])
                elif t == 'archive':
                    ops = byg.get(g, [])
                    title = f'{os.path.basename(it["zip"])} is already extracted'
                    why = 'Every file in the zip is in the folder next to it'
                    cid = 'arch:' + ctx.rel(it['zip'])
                else:
                    ops = byg.get(g, [])
                    title = f'{plural(len(it["extras"]), "copy", "copies")} of the folder {os.path.basename(it["keep"])}'
                    why = f'Identical to {ctx.rel(it["keep"]) or it["keep"]}'
                    cid = 'dupf:' + g
                if ops:
                    out.append(_change(cid, t, title, why, ops, on=not dismissed, keep_groups=[x for x in c.get('keep_groups') or [] if x['group'] == g]))
        elif t == 'wrappers':
            for it in c.get('items') or []:
                f = it['folder']
                ops = [o for o in c['ops'] if paths.is_within(o['src'], f)]
                if ops:
                    out.append(_change('wrap:' + ctx.rel(f), t, f'Unwrap {os.path.basename(f)}', it['why'][0].upper() + it['why'][1:], ops, on=not dismissed,
                                       unwrap=f, keep_groups=[g for g in c.get('keep_groups') or [] if any(paths.is_within(m, f) for m in g['members'])]))
        elif t == 'junk':
            out.append(_change('junk', t, c['title'], 'System files nobody opens: .DS_Store, Thumbs.db, desktop.ini, ~$ lock files', c['ops'], on=not dismissed))
        elif t == 'empty':
            out.append(_change('empty', t, c['title'], 'No files anywhere inside once the junk is gone', c['ops'], on=not dismissed))
        elif t == 'devjunk':
            continue   # the run's measured caches below (the same list, also when the old card is off)
        elif t == 'versions':
            for it in c.get('items') or []:
                if not it.get('files'):
                    continue
                out.append(_version_change(ctx, it, d, loose_dst, dismissed))
        elif t == 'loose':
            byt = collections.defaultdict(list)
            composed = compose_docs(ctx, c['ops'], d)
            lops = [dict(o, dst=composed[o['src']], why='by what it is') if o['op'] == 'move' and o['src'] in composed else o for o in c['ops']]
            for o in _subgroup_loose(ctx, lops):
                if o['op'] == 'move':
                    byt[os.path.dirname(o['dst'])].append(o)
            for target, ops in byt.items():
                mk = [{'op': 'mkdir', 'path': target}] if target not in ctx.exists else []
                pat = next((o.get('pattern') for o in ops if o.get('pattern')), None)
                why = f'Named like “{pat} …”, and that folder exists' if pat and not mk else 'Existing folder that fits' if not mk and not any(o.get('why') == 'by what it is' for o in ops) \
                    else 'By what they are: the area, who they are from, the year' if any(o.get('why') == 'by what it is' for o in ops) else 'By type'
                out.append(_change('loose:' + ctx.rel(target), t, f'{plural(len(ops), "loose file")} into {os.path.basename(target)}', why, mk + ops,
                                   on=not dismissed, target=target, srcs=[o['src'] for o in ops]))
        elif t in ('structure', 'related'):
            out.append(_change(c['id'], t, c['title'], (c.get('why') or '')[:160], c['ops'], on=not dismissed))
    for it in ctx.res.get('caches') or []:
        o = {'op': 'recycle', 'src': it['path'], 'dst': ctx.recycle_dst(it['path']), 'dir': True, 'size': it['bytes']}
        out.append(_change('cache:' + ctx.rel(it['path']), 'devjunk', f'{os.path.basename(it["path"])} in {os.path.basename(os.path.dirname(it["path"]))}',
                           it.get('why') or 'Rebuildable', [o], on=bool(d.get('offer:caches')), bytes=it['bytes'] or 0))
    return out, loose_dst


# ------------------------------------------------------------------ documents by what they are (Claude-first wave 3, WP-C7)

DOC_SAMPLE = 400
DOC_GROUP = {'documents', 'docs', 'pdfs', 'papers'}


def doc_items(paths_, root, movable=True, max_cost='C2'):
    """Composer items for documents: their facets read locally (attributes/docs.py; a scan by the OCR text the files run
    read, never inside a proposal unless max_cost is C3; cached by content)."""
    from . import composer
    from .attributes import Item, best_all, ensure
    out = []
    for p in paths_:
        try:
            it = Item.for_path(p)
            if not it or it.protected or not it.sha1:
                continue
            ensure(it, max_cost=max_cost, only=('ocr', 'docs'))
            _rules_on(it)
            fx = composer.facets_of({'best': best_all(it.sha1)})
        except Exception:
            continue
        rel = os.path.dirname(p)[len(root) + 1:] if p.startswith(root + '/') else ''
        out.append({'id': p, 'family': 'document', 'rel': rel, 'name': os.path.basename(p), 'facets': fx, 'movable': movable})
    return out


def _rules_on(it):
    """The owner's rules that are on (rule.v2, WP-C11) decide this item's facets before it is composed (lazily: an item seen
    for the first time, in any organization, gets them)."""
    from . import rules2
    from .attributes import best_all
    try:
        rules2.apply_on([{'path': it.path, 'name': os.path.basename(it.path or ''), 'sha1': it.sha1, 'best': best_all(it.sha1)}])
    except Exception:
        pass


def recipe_for(folder):
    """The structure recipe for a folder: the owner's choice (or Claude's, chosen in the app), else household-v1."""
    from . import composer
    d = decisions(folder)
    r = d.get('recipe')
    if isinstance(r, dict) and r.get('families'):
        return r
    return composer.HOUSEHOLD


def compose_docs(ctx, ops, d):
    """Loose documents bound for a type folder ("Documents") get their place from the composer instead: area, then the
    organisation, then the year (or the owner's anchor folders: Taxes/2023). Returns {src: new dst}. With the rename
    answer (decision 8, asked every run) they also get the name of their kind ("2024-03 Statement – Chase.pdf")."""
    from . import composer, questions
    from .attributes import item as item_mod
    cand = [o for o in ops if o['op'] == 'move' and not o.get('pattern') and item_mod.family_of(os.path.basename(o['src'])) == 'document'
            and paths.fold(os.path.basename(os.path.dirname(o['dst']))) in DOC_GROUP]
    if not cand:
        return {}
    root = ctx.root
    loose = doc_items([o['src'] for o in cand], root)
    # the owner's folders: a sample of the documents already filed, for the anchors (never moved here)
    owned = [p for p in ctx.sizes if item_mod.family_of(os.path.basename(p)) == 'document' and os.path.dirname(p) != root
             and p.count('/') - root.count('/') <= 4]
    owned = sorted(owned)[:DOC_SAMPLE]
    known = doc_items(owned, root, movable=False)
    recipe = recipe_for(root)
    fam_name = os.path.basename(os.path.dirname(cand[0]['dst']))
    recipe = {**recipe, 'families': {**recipe.get('families', {}), 'document': {**recipe['families']['document'], 'name': fam_name}}}
    from . import profiles_local
    res = composer.compile(loose + known, recipe, profiles_local.for_folder(root))
    rn = questions.decide(questions.rules_for('files', root), 'choice:rename')
    rename = bool(rn and rn['value'] == 'rename')
    taken = collections.defaultdict(set)
    out = {}
    by_src = {it['id']: it for it in loose}
    for o in cand:
        p = res['paths'].get(o['src'])
        if not p:
            continue
        target = os.path.join(root, *p)
        name = os.path.basename(o['dst'])
        sug = res.get('names', {}).get(o['src']) or (by_src.get(o['src']) or {}).get('facets', {}).get('suggested_name')
        if rename and sug:
            name = sug
        fold = taken[target]
        kids = ctx.children(target)
        base, k = name, 2
        while paths.fold(name) in fold or paths.fold(name) in kids:
            name = plan.suffixed(base, k)
            k += 1
        fold.add(paths.fold(name))
        out[o['src']] = os.path.join(target, name)
    return out


def intake_changes(ctx, d, taken):
    """Documents in intake folders below the root (Downloads, Desktop, Scans, Unsorted: the piles of P13) filed by what
    they are, with the composer (area, who they are from, the year; the owner's anchor folders first), one change per
    destination folder. The files already moved by another change are left to it."""
    from . import composer, questions
    from .attributes import item as item_mod
    root = ctx.root
    srcs = [p for p in ctx.sizes if item_mod.family_of(os.path.basename(p)) == 'document' and os.path.dirname(p) != root
            and paths.fold(p) not in taken and p.count('/') - root.count('/') <= 3
            and any(composer.INTAKE.match(seg) for seg in ctx.rel(os.path.dirname(p)).split('/'))
            and allowed('compose', ctx.part(p)[1])]
    if not srcs:
        return []
    srcs = sorted(srcs)[:2000]
    loose = doc_items(srcs, root)
    owned = sorted(p for p in ctx.sizes if item_mod.family_of(os.path.basename(p)) == 'document' and p not in set(srcs)
                   and os.path.dirname(p) != root and p.count('/') - root.count('/') <= 4)[:DOC_SAMPLE]
    known = doc_items(owned, root, movable=False)
    recipe = recipe_for(root)
    home = next((ctx.children(root)[k] for k in ctx.children(root) if k in DOC_GROUP), None)
    if home:
        recipe = {**recipe, 'families': {**recipe.get('families', {}), 'document': {**recipe['families']['document'], 'name': os.path.basename(home)}}}
    from . import profiles_local
    res = composer.compile(loose + known, recipe, profiles_local.for_folder(root))
    rn = questions.decide(questions.rules_for('files', root), 'choice:rename')
    rename = bool(rn and rn['value'] == 'rename')
    by_src = {it['id']: it for it in loose}
    groups = collections.defaultdict(list)
    used = collections.defaultdict(set)
    for p in srcs:
        segs = res['paths'].get(p)
        if not segs:
            continue
        target = os.path.join(root, *segs)
        if paths.fold(target) == paths.fold(os.path.dirname(p)):
            continue
        name = os.path.basename(p)
        sug = res.get('names', {}).get(p) or (by_src.get(p) or {}).get('facets', {}).get('suggested_name')
        if rename and sug:
            name = sug
        base, k = name, 2
        while paths.fold(name) in used[target] or paths.fold(name) in ctx.children(target):
            name = plan.suffixed(base, k)
            k += 1
        used[target].add(paths.fold(name))
        fx = (by_src.get(p) or {}).get('facets') or {}
        groups[target].append({'op': 'move', 'src': p, 'dst': os.path.join(target, name), 'size': ctx.sizes.get(p) or 0, 'why': composer.reason_line(fx),
                               **({'tag': 'renamed'} if name != os.path.basename(p) else {})})
    out = []
    for target, ops in sorted(groups.items()):
        rel = ctx.rel(target)
        out.append(_change('compose:' + rel, 'compose', f'{plural(len(ops), "document")} into {rel}', 'By what they are: the area, who they are from, the year',
                           ops, on=True, target=target, srcs=[o['src'] for o in ops]))
    return out


SUBGROUP_MIN = 5
WORD_STOP = {'img', 'dsc', 'pxl', 'scan', 'copy', 'final', 'new', 'old', 'file', 'document', 'doc', 'untitled', 'image', 'photo', 'screenshot',
             'screen', 'version', 'draft', 'the', 'and'}


def _subgroup_loose(ctx, ops):
    """Loose files filed into a new type folder ("Documents") are split by the word their names start with when at least
    SUBGROUP_MIN share one: invoice-0042.pdf, invoice-0043.pdf… -> Documents/Invoices/. Named from the files' own words, so
    no model is needed; an existing folder of that name is used first."""
    import re as _re
    by_target = collections.defaultdict(list)
    for o in ops:
        if o['op'] == 'move':
            by_target[os.path.dirname(o['dst'])].append(o)
    out = []
    for o in ops:
        if o['op'] != 'move':
            out.append(o)
            continue
        target = os.path.dirname(o['dst'])
        group = by_target[target]
        if len(group) < 2 * SUBGROUP_MIN or o.get('pattern') or o.get('why') == 'by what it is':
            out.append(o)
            continue
        words = collections.Counter()
        for x in group:
            m = _re.match(r'^([A-Za-z][A-Za-z]{2,24})', os.path.splitext(os.path.basename(x['src']))[0])
            if m and m.group(1).lower() not in WORD_STOP:
                words[m.group(1).lower()] += 1
        m = _re.match(r'^([A-Za-z][A-Za-z]{2,24})', os.path.splitext(os.path.basename(o['src']))[0])
        w_ = m.group(1).lower() if m else None
        if w_ and words.get(w_, 0) >= SUBGROUP_MIN and len(words) >= 1 and words[w_] < len(group):
            name = w_ if w_.endswith('s') else w_ + 's'
            name = name[:1].upper() + name[1:]
            # An existing subfolder of that name (any case) is used first.
            kids = ctx.children(target)
            have = kids.get(paths.fold(name)) or kids.get(paths.fold(w_))
            sub = have or os.path.join(target, name)
            out.append(dict(o, dst=os.path.join(sub, os.path.basename(o['dst'])), why=f'named like “{m.group(1)}…”'))
        else:
            out.append(o)
    return out


def _dup_change(ctx, g, card, dismissed):
    """One duplicate group: keep one copy, the others go to the Recycle Bin. The keeper is never a copy inside a backup
    kept as-is (or a part another app owns) while a member elsewhere exists; members in parts that allow no clean-up stay."""
    members = list(g['members'])
    keep = g.get('keep') if g.get('keep') in members else members[0]

    def frozen(p):
        row, tr = ctx.part(p)
        return tr in ('keep', 'ask', 'protected', 'whole', 'photos') or (row and row.get('kind') == 'backup')
    if frozen(keep):
        alt = next((m for m in members if not frozen(m)), None)
        if alt:
            keep = alt
    ops = []
    for m in members:
        if m == keep:
            continue
        ops.append({'op': 'recycle', 'src': m, 'dst': ctx.recycle_dst(m), 'size': ctx.sizes.get(m) or g.get('size') or 0, 'group': g['group']})
    n = len(ops)
    # A copy in each of several folders the owner made (a form prepared for each person) may be deliberate: offered, but
    # off until the owner says (docs/organization-model.md, duplicates). Copies in intake piles and stray copies go.
    deliberate = _deliberate_copies(ctx, members)
    why = f'Identical to {ctx.rel(keep)}' + ('; each copy sits in a folder you made, so they stay unless you turn this on' if deliberate else '')
    return _change('dup:' + g['group'], 'duplicates', f'{plural(n, "copy", "copies")} of {os.path.basename(keep)}',
                   why, ops, on=not dismissed and not deliberate, keep=keep, bytes=sum(o['size'] for o in ops),
                   keep_groups=[{'group': g['group'], 'keep': keep, 'members': members}])


def _deliberate_copies(ctx, members):
    """True when every copy sits in a different top folder the owner made (none at the root, none in an intake pile)."""
    from . import composer
    tops = []
    for m in members:
        rel = ctx.rel(os.path.dirname(m))
        parts = [p for p in rel.split('/') if p and p != '.']
        if not parts or any(composer.INTAKE.match(p) for p in parts):
            return False
        tops.append(paths.fold(parts[0]))
    return len(set(tops)) == len(tops) > 1


def _version_change(ctx, it, d, loose_dst, dismissed):
    from .files_org import version_ops, original_of
    files = sorted(it['files'], key=lambda f: -f['mtime'])
    cid = 'ver:' + os.path.join(ctx.rel(it['folder']), it.get('family') or files[0]['name'])
    original = next((f for f in files if f['name'] == it.get('original')), None) or original_of(files)
    keep_path = (d.get('ver:' + cid) or {}).get('keep')
    keeper = next((f for f in files if f['path'] == keep_path), files[0])
    # The set follows the loose files' structure: when the newest is filed into a folder, the set lands there.
    into = loose_dst.get(keeper['path']) or loose_dst.get(original['path'])
    try:
        names = os.listdir(paths.to_fs(os.path.join(into or it['folder'], '_versions')))
    except OSError:
        names = []
    ops = version_ops(it['folder'], files, original, keeper, names, into=into)
    vdir = os.path.join(into or it['folder'], '_versions')
    mk = [{'op': 'mkdir', 'path': vdir}] if vdir not in ctx.exists else []
    d0 = dt.date.fromtimestamp(keeper['mtime'])
    why = f'Kept the newest ({d0.day} {d0:%b}) under the plain name; the older ones go to _versions/ with their dates' \
        if keeper is files[0] else 'Kept the one you chose under the plain name; the others go to _versions/ with their dates'
    for o in ops:
        if o['src'] == keeper['path']:
            o['why'] = f'was “{keeper["name"]}”, ' + ('the newest' if keeper is files[0] else 'your choice')
            o['tag'] = 'renamed'
        else:
            o['why'] = 'an older version'
    stem = os.path.splitext(original['name'])[0]
    return _change(cid, 'versions', f'“{stem}” had {len(files)} versions', why, mk + ops, on=not dismissed, files=files, keeper=keeper['path'],
                   original=original['name'], srcs=[f['path'] for f in files], unsure=it.get('unsure'))


def parts_changes(ctx, d, taken_top):
    """Group the parts at the top by kind (code projects into Code/, document collections into Documents/) when the
    folder is messy: each a whole-folder move, never into a part's own subtree, never a backup, a photo dump or a
    folder another app owns."""
    rows = [r for r in ctx.rows if r['dir']]
    top = len(rows) + (ctx.loose['files'] if ctx.loose else 0)
    if top < MESSY_TOP:
        return []
    out = []
    existing = {paths.fold(r['name']): r for r in rows}
    for kind_home in sorted(set(PART_HOME.values())):
        kinds = [k for k, v in PART_HOME.items() if v == kind_home]
        mine = [r for r in rows if r['kind'] in kinds and r['treatment'] in ('whole', 'tidy') and paths.fold(r['name']) != paths.fold(kind_home)]
        if not mine or len(mine) >= 0.7 * len(rows):
            continue
        home = existing.get(paths.fold(kind_home))
        target = home['path'] if home else os.path.join(ctx.root, kind_home)
        if home and home['treatment'] in ('protected', 'keep', 'ask', 'photos'):
            continue
        mk = [] if home or target in ctx.exists else [{'op': 'mkdir', 'path': target}]
        for r in mine:
            dst = os.path.join(target, r['name'])
            if paths.fold(dst) in taken_top or dst in ctx.exists:
                continue
            why = 'moved as one unit' if r['treatment'] == 'whole' else f'a {r["kind_label"].lower()}'
            out.append(_change('part:' + ctx.rel(r['path']), 'parts', f'{r["name"]} into {kind_home}', why,
                               mk + [{'op': 'move', 'src': r['path'], 'dst': dst, 'dir': True, 'size': r.get('bytes') or 0, 'why': why}],
                               on=True, part=r['path']))
            mk = []
    return out


def answered_changes(ctx, d, taken_top):
    """What two Clarify answers change (WP-C10): a backup's code projects pulled out whole into Code/ (F11, decision 7:
    each project moves as one folder, never broken apart) and an owner folder merged into its twin (F12: what is inside
    moves; a name already there stays put). Nothing happens without the answer."""
    from . import questions
    out = []
    for r in ctx.rows:
        if not r['dir']:
            continue
        rules = questions.rules_for('files', r['path'])
        pull = questions.decide(rules, 'choice:pull_projects')
        if pull and pull['value'] == 'pull' and r['kind'] == 'backup':
            code = ctx.children(ctx.root).get(paths.fold('Code')) or os.path.join(ctx.root, 'Code')
            mk = [] if code in ctx.exists else [{'op': 'mkdir', 'path': code}]
            ops = []
            for pp in (r.get('facts') or {}).get('project_paths') or []:
                dst = os.path.join(code, os.path.basename(pp))
                if paths.fold(dst) in taken_top or dst in ctx.exists or not paths.is_within(pp, r['path']):
                    continue
                taken_top.add(paths.fold(dst))
                ops.append({'op': 'move', 'src': pp, 'dst': dst, 'dir': True, 'size': 0, 'why': 'a code project, moved whole out of the backup'})
            if ops:
                out.append(_change('projects:' + ctx.rel(r['path']), 'projects', f'{len(ops)} code project{"s" if len(ops) != 1 else ""} out of {r["name"]}',
                                   'You chose to pull them out; each moves whole into Code/', mk + ops, on=True, part=r['path']))
        m = questions.decide(rules, 'choice:merge_into')
        if m and isinstance(m['value'], dict) and m['value'].get('merge') and m['value'].get('into') in ctx.exists and r['path'] != m['value']['into']:
            into = m['value']['into']
            have = ctx.children(into)
            ops = []
            for k, p in sorted(ctx.children(r['path']).items()):
                dst = os.path.join(into, os.path.basename(p))
                if k in have or paths.fold(dst) in taken_top:
                    continue   # a name already there stays put (never an overwrite)
                taken_top.add(paths.fold(dst))
                ops.append({'op': 'move', 'src': p, 'dst': dst, 'dir': p not in ctx.sizes, 'size': ctx.sizes.get(p, 0), 'why': f'merged into {os.path.basename(into)}'})
            if ops:
                out.append(_change('merge:' + ctx.rel(r['path']), 'merge', f'{r["name"]} merged into {os.path.basename(into)}',
                                   'You chose to merge these folders; names already there stay put', ops, on=True, part=r['path']))
    return out


# ------------------------------------------------------------------ edits (yours by hand, Claude's in a revision)

EDIT_OPS = ('move', 'leave', 'recycle', 'rename', 'change', 'caches', 'keep_version', 'label')


def apply_edits(folder, edits, by='you', exists=None):
    """Turn edits into decisions. Each edit: {op: move, paths, to} | {op: leave, paths} | {op: recycle, paths} |
    {op: rename, folder, to} | {op: change, id, on} | {op: caches, on} | {op: keep_version, id, path}. Paths are absolute
    or relative to the folder; every one must be inside it (and exist, when `exists` is given). Raises ValueError."""
    def absp(p):
        p = str(p or '').strip()
        if not p:
            raise ValueError('an edit needs a path')
        p = p if p.startswith('/') else os.path.join(folder, p)
        p = os.path.normpath(p)
        if not paths.is_within(p, folder) or p == folder:
            raise ValueError(f'{p} is not inside {folder}')
        return p
    out = []
    for e in edits or []:
        op = (e or {}).get('op')
        if op not in EDIT_OPS:
            raise ValueError(f'unknown edit {op!r} (use {", ".join(EDIT_OPS)})')
        if op == 'label':
            # What an item is (WP-C11: Revise by looking): a label by Claude (the owner's own labels always win); the
            # composer files it by it. Never a unit, a protected file or another app's.
            from .attributes import Item, set_label
            facet = e.get('facet') or 'doc_type'
            if facet not in ('doc_type', 'domain', 'entity', 'subject_person', 'period', 'category'):
                raise ValueError(f'label: {facet} is not a facet a revision may set')
            val = str(e.get('value') or '').strip()
            if not val or len(val) > 80:
                raise ValueError('label: a value is required')
            for p in [absp(x) for x in (e.get('paths') or [])[:2000]]:
                if exists is not None and p not in exists:
                    raise ValueError(f'{p} is not in the folder (look again first if it is new)')
                it = Item.for_path(p)
                if not it or it.protected or not it.sha1:
                    raise ValueError(f'{p}: its content was not read (protected, or not a file)')
                if not (db.conn().execute("SELECT 1 FROM facet_labels WHERE sha1 = ? AND facet = ? AND source = 'owner'", (it.sha1, facet)).fetchone()):
                    set_label(it.sha1, facet, val, source='owner' if by == 'you' else 'agent')
            continue
        if op in ('move', 'leave', 'recycle'):
            ps = [absp(p) for p in (e.get('paths') or [])[:5000]]
            if not ps:
                raise ValueError(f'{op}: paths is empty')
            for p in ps:
                if exists is not None and p not in exists:
                    raise ValueError(f'{p} is not in the folder (look again first if it is new)')
            if op in ('move', 'leave') and by == 'you':
                # The owner sending items elsewhere (or keeping them) in Refine corrects their placement (drift, WP-C13b).
                from . import drift
                from .attributes import Item
                for p in ps[:500]:
                    it = Item.lookup(path=p)
                    if it and it.sha1:
                        drift.record(it.sha1, 'placement', 'proposed', op, kind=op)
            if op == 'move':
                to = e.get('to')
                to = folder if to in ('', '.', '/') else absp(to)
                if not paths.is_within(to, folder):
                    raise ValueError(f'{to} is not inside {folder}')
                for p in ps:
                    if paths.is_within(to, p):
                        raise ValueError(f'cannot move {p} into itself')
                    out.append(('dest:' + p, {'to': to, 'name': e.get('name') if len(ps) == 1 else None}))
                    out.append(('leave:' + p, None))
                    out.append(('recycle:' + p, None))
            elif op == 'leave':
                for p in ps:
                    out += [('leave:' + p, True), ('dest:' + p, None), ('recycle:' + p, None)]
            else:
                for p in ps:
                    out += [('recycle:' + p, True), ('dest:' + p, None), ('leave:' + p, None)]
        elif op == 'rename':
            f = absp(e.get('folder'))
            name = plan.safe_folder_name(str(e.get('to') or '').strip()) if e.get('to') else None
            if not name or '/' in name:
                raise ValueError('rename: give the new name')
            out.append(('rename:' + f, name))
        elif op == 'change':
            cid = str(e.get('id') or '')
            if not cid:
                raise ValueError('change: id is required')
            on = bool(e.get('on'))
            out += [('off:' + cid, None if on else True), ('on:' + cid, True if on else None)]
        elif op == 'caches':
            out.append(('offer:caches', True if e.get('on') else None))
        elif op == 'keep_version':
            out.append(('ver:' + str(e.get('id') or ''), {'keep': absp(e.get('path'))}))
    for k, v in out:
        decide(folder, k, v, by=by)
    return len(out)


def edit_changes(ctx, d, taken):
    """Ops from the decisions that add work: an item sent to another folder (dest), an item recycled."""
    ops = []
    for k, v in d.items():
        if k.startswith('dest:') and isinstance(v, dict):
            src = k[5:]
            if src not in ctx.exists:
                continue
            dst = os.path.join(v['to'], v.get('name') or os.path.basename(src))
            if dst == src:
                continue
            ops.append({'op': 'move', 'src': src, 'dst': dst, 'size': ctx.sizes.get(src) or 0, 'why': 'your change', 'edit': True})
        elif k.startswith('recycle:') and v:
            src = k[8:]
            if src in ctx.exists:
                ops.append({'op': 'recycle', 'src': src, 'dst': ctx.recycle_dst(src), 'size': ctx.sizes.get(src) or 0, 'why': 'your change', 'edit': True})
    if not ops:
        return []
    return [_change('edits', 'edits', plural(len(ops), 'change'), 'Moves and clean-ups made by hand or in a revision', ops, on=True)]


# ------------------------------------------------------------------ compile

def compile_proposal(run, snap, d=None):
    """(proposal, ops) for a finished run. `d`: the folder's decisions (read when None)."""
    t0 = time.time()
    ctx = Ctx(run, snap)
    d = decisions(ctx.root) if d is None else d
    changes, loose_dst = changes_from_cards(ctx, d)
    taken_top = {paths.fold(o['dst']) for c in changes for o in c['ops'] if o.get('dst')}
    changes += parts_changes(ctx, d, taken_top)
    changes += answered_changes(ctx, d, taken_top)
    taken_top |= {paths.fold(o['src']) for c in changes for o in c['ops'] if o.get('src')}
    changes += intake_changes(ctx, d, taken_top)
    changes += edit_changes(ctx, d, taken_top)
    off_reasons = {k[len('off:reason:'):] for k, v in d.items() if k.startswith('off:reason:') and v}
    for c in changes:
        if d.get('off:' + c['id']) or c['reason'] in off_reasons:
            c['on'] = False
        if d.get('on:' + c['id']):
            c['on'] = True
        c['by'] = 'you' if ('off:' + c['id'] in d or 'on:' + c['id'] in d) else None
    # Owner edits beat the cards: an item sent elsewhere, left alone or recycled by hand leaves every card's ops.
    edited = {k.split(':', 1)[1] for k in d if k.startswith(('dest:', 'leave:', 'recycle:'))}
    renames = {k[7:]: v for k, v in d.items() if k.startswith('rename:') and v}
    changes.sort(key=lambda c: ORDER.index(c['type']) if c['type'] in ORDER else 99)

    ops, consumed, used_dst, made, recycled_dirs, keep_groups = [], [], set(), set(), [], []
    dropped_by_part = collections.Counter()
    for c in changes:
        c['kept'] = 0
        if not c['on']:
            continue
        keep_groups += c.get('keep_groups') or []
        for o in c['ops']:
            if o['op'] == 'mkdir':
                continue
            if not c['type'] == 'edits' and o['src'] in edited:
                continue
            row, tr = ctx.part(o['src'])
            if not allowed(c['type'], tr):
                dropped_by_part[(row or {}).get('path')] += 1
                continue
            if any(paths.is_within(o['src'], x) for x in consumed) or paths.fold(o['dst']) in used_dst:
                continue   # an earlier change already moved it
            if o['op'] != 'recycle' and any(paths.is_within(o['dst'], r) for r in recycled_dirs):
                continue   # never into a folder that goes to the Recycle Bin
            if c['type'] == 'empty' and any(paths.is_within(x, o['src']) for x in made):
                continue   # something now moves into this "empty" folder
            op = {k: v for k, v in o.items() if k in ('op', 'src', 'dst', 'size', 'group')}
            if op['op'] == 'rename' and os.path.dirname(op['src']) != os.path.dirname(op['dst']):
                op['op'] = 'move'
            op['_c'] = c['id']
            op['_why'] = o.get('why')
            op['_tag'] = o.get('tag')
            ops.append(op)
            consumed.append(o['src'])
            used_dst.add(paths.fold(o['dst']))
            made.add(os.path.dirname(o['dst']))
            if o['op'] == 'recycle' and (o.get('dir') or o['src'] not in ctx.sizes):
                recycled_dirs.append(o['src'])
            c['kept'] += 1
    # Proposed folders the owner renamed: every destination inside follows.
    for old, name in renames.items():
        new = os.path.join(os.path.dirname(old), name)
        if paths.fold(new) in used_dst or new in ctx.exists:
            continue
        for op in ops:
            if op.get('dst') and paths.is_within(op['dst'], old) and op['op'] != 'recycle':
                op['dst'] = new + op['dst'][len(old):]
                if op['op'] == 'rename' and os.path.dirname(op['src']) != os.path.dirname(op['dst']):
                    op['op'] = 'move'
    from .files_org import enforce_keepers
    ops = enforce_keepers(ops, keep_groups)
    # mkdirs for every new parent (outermost first), then the ordering that frees names before they are taken.
    need = set()
    for op in ops:
        if op['op'] == 'recycle':
            continue
        p = os.path.dirname(op['dst'])
        while p and p != ctx.root and paths.is_within(p, ctx.root) and p not in ctx.exists and p not in need:
            need.add(p)
            p = os.path.dirname(p)
    mkdirs = [{'op': 'mkdir', 'path': p} for p in sorted(need, key=lambda x: (x.count('/'), x))]
    ops = mkdirs + plan.order_ops(ops)
    prop = render(ctx, snap, changes, ops, d, dropped_by_part)
    prop['ms'] = round((time.time() - t0) * 1000)
    return prop, ops


# ------------------------------------------------------------------ trees and totals

TAG_WORD = {'new': 'NEW', 'moved': 'MOVED', 'renamed': 'RENAMED', 'kept': 'KEPT WHOLE', 'asis': 'KEPT AS-IS', 'photos': 'AS PHOTOS',
            'unwrapped': 'UNWRAPPED'}


def render(ctx, snap, changes, ops, d, dropped):
    root_path = ctx.root
    before = build(snap) if snap else Node(os.path.basename(root_path), True)
    after = build(snap) if snap else Node(os.path.basename(root_path), True)
    bin_items = []
    change_of = {c['id']: c for c in changes}
    unwrapped_from = {c['unwrap'] for c in changes if c.get('unwrap') and c['on']}
    # Units the index has no totals for: the part's own numbers.
    for r in ctx.rows:
        if r['dir']:
            for t in (before, after):
                n = _walk_to(t, ctx.rel(r['path']))[2]
                if n is not None and n.unit and not n.files:
                    n.files, n.size = r.get('files') or 0, r.get('bytes') or 0
    count(before)
    for op in ops:
        if op['op'] == 'mkdir':
            parent, k, node = _walk_to(after, ctx.rel(op['path']), create=True)
            if parent is not None and node is None:
                n = Node(os.path.basename(op['path']), True)
                n.new, n.tag = True, 'new'
                parent.kids[k] = n
            mark_dirty(after, ctx.rel(op['path']))
            continue
        src_rel = ctx.rel(op['src'])
        parent, k, node = _walk_to(after, src_rel)
        if node is None or parent is None:
            continue
        del parent.kids[k]
        mark_dirty(after, os.path.dirname(src_rel))
        bnode = _walk_to(before, src_rel)[2]
        if op['op'] == 'recycle':
            if bnode is not None:
                bnode.out = 'recycle'
            c = change_of.get(op['_c'])
            why = op.get('_why') or (c['why'] if c else '')
            if c and c['type'] == 'duplicates':
                why = f'identical to {os.path.basename(c.get("keep") or "")}'
            elif c and c['type'] == 'archive':
                why = 'already extracted'
            elif c and c['type'] in ('junk',):
                why = 'system file'
            elif c and c['type'] == 'empty':
                why = 'empty'
            elif c and c['type'] == 'devjunk':
                why = 'rebuildable'
            elif c and c['type'] in ('contained', 'dupfolders', 'wrappers'):
                why = 'its files are kept elsewhere' if c['type'] != 'wrappers' else ('emptied by unwrapping' if node.dir else 'identical copy')
            count(node)
            bin_items.append({'id': '#recycle/' + src_rel, 'name': node.name, 'rel': src_rel, 'kind': 'folder' if node.dir else 'file',
                              'count': node.files if node.dir else 1, 'bytes': node.size, 'why': why, 'change': op['_c']})
            continue
        dst_rel = ctx.rel(op['dst'])
        dparent, dk, _ = _walk_to(after, dst_rel, create=True)
        if dparent is None:
            continue
        node.name = os.path.basename(op['dst'])
        same_dir = os.path.dirname(src_rel) == os.path.dirname(dst_rel)
        node.tag = op.get('_tag') or ('renamed' if same_dir else 'moved')
        if node.tag == 'moved' and any(paths.is_within(op['src'], w) for w in unwrapped_from):
            node.tag = 'unwrapped'
        node.was = os.path.basename(op['src']) if same_dir else src_rel
        node.src = src_rel  # where it is on disk now: a direct edit (Move to…, Leave it) names this path
        c = change_of.get(op['_c'])
        node.why = op.get('_why') or (c['why'] if c and c['type'] not in ('loose',) else None)
        if node.unit:
            node.why = 'moved as one unit'
        node.reason = c['reason'] if c else None
        if bnode is not None:
            bnode.out = 'renamed' if same_dir else 'moved'
        dparent.kids[dk] = node
        mark_dirty(after, dst_rel)
    # Parts the proposal keeps as they are, with their tag.
    for r in ctx.rows:
        if not r['dir']:
            continue
        rel = ctx.rel(r['path'])
        node = _walk_to(after, rel)[2]
        if node is None:
            # It moved: find it by name under the parts' homes.
            for c in changes:
                if c.get('part') == r['path'] and c['on'] and c['kept']:
                    node = _walk_to(after, ctx.rel(c['ops'][-1]['dst']))[2]
        if node is None:
            continue
        tag = {'whole': 'kept', 'keep': 'asis', 'ask': 'asis', 'photos': 'photos', 'protected': 'kept'}.get(r['treatment'])
        if tag and node.tag in (None, 'moved'):
            if node.tag == 'moved' and tag != 'kept':
                pass
            else:
                node.tag = tag if node.tag is None else node.tag
            node.why = node.why or ({'asis': 'your answer' if r.get('answered') else 'kept as-is until you answer' if r['treatment'] == 'ask' else 'a copy kept as-is',
                                     'photos': f'{plural(r["files"], "photo")}, organized as photos',
                                     'kept': 'moved as one unit' if node.tag == 'moved' else 'never touched' if r['treatment'] == 'protected' else
                                     r['kind_label'].lower()}.get(tag))
            if node.tag == 'moved' and tag == 'kept':
                node.tag = 'moved'
                node.why = 'moved as one unit'
        node.dirty = True if node.tag else node.dirty
    count(after)
    after_tree = _render_node(after, '', ctx, True)
    after_tree['id'] = '#root'
    if bin_items:
        bin_items.sort(key=lambda x: -(x['bytes'] or 0))
        node = {'id': '#recycle', 'name': 'To the Recycle Bin', 'kind': 'recycle', 'count': len(bin_items), 'bytes': sum(x['bytes'] or 0 for x in bin_items),
                'children': [{'id': x['id'], 'name': x['name'], 'kind': 'recycled', 'count': x['count'], 'bytes': x['bytes'], 'why': x['why'], 'was': x['rel'],
                              'change': x['change']} for x in bin_items[:RECYCLE_SHOWN]]}
        if len(bin_items) > RECYCLE_SHOWN:
            node['children'].append({'id': '#recycle/#more', 'name': f'… {len(bin_items) - RECYCLE_SHOWN:,} more', 'kind': 'more', 'count': len(bin_items) - RECYCLE_SHOWN})
        after_tree.setdefault('children', []).append(node)
    before_tree = _render_node(before, '', ctx, False)
    before_tree['id'] = '#root'
    # The changes by reason (the rail), with their items.
    groups = []
    for key, title, icon in REASONS:
        cs = [c for c in changes if c['reason'] == key and c['ops']]
        if not cs:
            continue
        on = [c for c in cs if c['on'] and c['kept']]
        items = []
        for c in cs:
            mine = [o for o in ops if o.get('_c') == c['id']]
            if c['on'] and not mine:
                continue   # nothing left of it here (another change took it, or the part allows no clean-up)
            items.append({'id': c['id'], 'type': c['type'], 'title': c['title'], 'why': c['why'], 'on': c['on'], 'by': c.get('by'),
                          'count': len(mine), 'bytes': sum(o.get('size') or 0 for o in mine if o['op'] == 'recycle'),
                          'ops': [{'op': o['op'], 'src': ctx.rel(o['src']), 'dst': ctx.rel(o['dst']) if o['op'] != 'recycle' else None,
                                   'why': o.get('_why')} for o in mine[:12]],
                          **({'files': [{'path': f['path'], 'name': f['name'], 'mtime': f['mtime'], 'size': f['size']} for f in c['files']],
                              'keeper': c['keeper'], 'original': c['original'], 'unsure': c.get('unsure')} if c['type'] == 'versions' else {}),
                          **({'bytes_total': c.get('bytes')} if c['type'] == 'devjunk' else {})})
        if not items:
            continue
        groups.append({'key': key, 'title': title, 'icon': icon, 'count': len(on), 'ops': sum(i['count'] for i in items if i['on']),
                       'bytes': sum(i['bytes'] for i in items if i['on']), 'items': items, 'summary': _summary(key, on, ops)})
    # Parts the proposal leaves whole or to another lens (info groups).
    whole = [r for r in ctx.rows if r['treatment'] in ('whole', 'protected', 'keep')]
    photos = [r for r in ctx.rows if r['treatment'] == 'photos']
    moves = [o for o in ops if o['op'] in ('move', 'rename')]
    rec = [o for o in ops if o['op'] == 'recycle']
    top_after = [k for k in (after_tree.get('children') or []) if k['kind'] != 'recycle']
    loose_before = len([e for e in (snap or {}).get('dirs', {}).get('', []) if e[1] == 'f'])
    loose_after = sum(1 for k in top_after if k['kind'] == 'file') + sum(k.get('count', 0) for k in top_after if k['kind'] == 'more')
    dup_groups = [c for c in changes if c['type'] == 'duplicates']
    totals = {
        'changes': len(ops), 'moves': sum(1 for o in moves if o['op'] == 'move'), 'renames': sum(1 for o in moves if o['op'] == 'rename'),
        'new_folders': sum(1 for o in ops if o['op'] == 'mkdir'), 'recycle': len(rec), 'recycle_bytes': sum(o.get('size') or 0 for o in rec),
        'top_before': len((snap or {}).get('dirs', {}).get('', [])), 'top_after': len(top_after), 'loose_before': loose_before, 'loose_after': loose_after,
        'dupes_before': len(dup_groups), 'dupes_after': sum(1 for c in dup_groups if not (c['on'] and c['kept'])),
    }
    version = hashlib.sha1(json.dumps([[o['op'], o.get('src') or o.get('path'), o.get('dst')] for o in ops]).encode()).hexdigest()[:16]
    NODES[ctx.res.get('run_id')] = (ctx, before, after)
    return {
        'run': ctx.res.get('run_id'), 'folder': root_path, 'stamp': ctx.stamp, 'version': version, 'tree': after_tree, 'before': before_tree,
        'groups': groups, 'totals': totals, 'understanding': {'rows': ctx.rows}, 'decisions': d,
        'whole': {'count': len(whole), 'parts': [{'path': r['path'], 'name': r['name'], 'kind_label': r['kind_label'], 'treatment': r['treatment'],
                                                   'treatment_label': r['treatment_label']} for r in whole][:50]},
        'photos': [{'path': r['path'], 'name': r['name'], 'files': r['files'], 'why': r['why']} for r in photos],
        'caches': {'on': bool(d.get('offer:caches')), 'bytes': sum(c.get('bytes') or 0 for c in changes if c['type'] == 'devjunk'),
                   'count': sum(1 for c in changes if c['type'] == 'devjunk')},
        'left_out': {k: v for k, v in dropped.items() if k},
        'syncthing': ctx.res.get('syncthing') or [],
    }


def _summary(key, on, ops):
    if key == 'versions':
        return 'Newest kept under the original name'
    if key == 'structure':
        files = sum(c['kept'] for c in on if c['type'] == 'loose')
        folders = len({c.get('target') for c in on if c['type'] == 'loose'})
        parts = sum(c['kept'] for c in on if c['type'] == 'parts')
        bits = []
        if files:
            bits.append(f'{plural(files, "loose file")} into {plural(folders, "folder")}')
        if parts:
            bits.append(f'{plural(parts, "folder")} grouped by kind')
        return ' · '.join(bits) or 'Existing folders first'
    if key == 'duplicates':
        b = sum(o.get('size') or 0 for o in ops if o['op'] == 'recycle' and any(o.get('_c') == c['id'] for c in on))
        return f'To the Recycle Bin · {fmt_bytes(b)}'
    if key == 'unwrap':
        w = sum(1 for c in on if c['type'] == 'wrappers')
        a = sum(1 for c in on if c['type'] == 'archive')
        return ' · '.join(x for x in (plural(w, 'download wrapper') if w else '', plural(a, 'zip') + ' already extracted' if a else '') if x)
    if key == 'junk':
        j = sum(c['kept'] for c in on if c['type'] == 'junk')
        e = sum(c['kept'] for c in on if c['type'] == 'empty')
        return ' · '.join(x for x in (plural(j, 'system file') if j else '', plural(e, 'empty folder') if e else '') if x)
    if key == 'caches':
        return 'Rebuilt from the lockfile when you need them'
    return plural(sum(c['kept'] for c in on), 'change')


def _render_node(node, rel, ctx, after, depth=0):
    out = {'id': rel or '#root', 'name': node.name, 'kind': 'unit' if node.unit else 'folder' if node.dir else 'file', 'count': node.files,
           'bytes': node.size}
    tag = node.tag if after else None
    if after and node.new and not tag:
        tag = 'new'
    if tag:
        out['tag'] = tag
    if node.was and after:
        out['was'] = node.was
    if node.src and after:
        out['src'] = node.src
    if node.why and after:
        out['why'] = node.why
    if node.out and not after:
        out['out'] = node.out
    if node.unit:
        out['unit'] = node.unit
    if not node.dir or node.unit:
        return out
    show = depth < 1 or node.dirty or node.new or (not after and any(_has_out(c) for c in node.kids.values()))
    if not show:
        out['folded'] = True
        return out
    kids = sorted(node.kids.values(), key=lambda c: (not c.dir, not (c.tag or c.out), paths.fold(c.name)))
    shown, files_shown, more = [], 0, 0
    for c in kids:
        crel = f'{rel}/{c.name}' if rel else c.name
        if not c.dir:
            changed = (c.tag if after else c.out)
            if files_shown >= FILES_SHOWN and not changed:
                more += 1
                continue
            files_shown += 1
        shown.append(_render_node(c, crel, ctx, after, depth + 1))
    if more:
        shown.append({'id': (rel or '#root') + '/#more', 'name': f'… {more:,} more file{"s" if more != 1 else ""}', 'kind': 'more', 'count': more})
    out['children'] = shown
    return out


NODES = {}


def node(rid, side, rel):
    """One folder of the After (or Before) tree with its children, for a folded folder the owner opens."""
    for_run(rid)
    got = NODES.get(rid)
    if not got:
        raise ValueError('no proposal')
    ctx, before, after = got
    t = after if side != 'before' else before
    n = _walk_to(t, rel)[2] if rel and rel != '#root' else t
    if n is None or not n.dir:
        raise ValueError('no such folder')
    return _render_node(n, '' if rel == '#root' else rel, ctx, side != 'before', depth=0)


def _has_out(n):
    if n.out:
        return True
    if n.dir and n.kids:
        return any(_has_out(c) for c in n.kids.values())
    return False


# ------------------------------------------------------------------ the run's proposal and its plan

_CACHE = {}


def for_run(rid, run=None):
    """(proposal, ops) of a finished run, cached on the run's update time and the folder's decisions."""
    from .files_org import ORGANIZER, load_tree
    run = run or ORGANIZER.get(rid, with_ops=True)
    if not run or not run['result']:
        raise ValueError('the analysis has not finished')
    run['result']['run_id'] = rid
    d = decisions(run['folder'])
    key = (rid, run['updated_at'], json.dumps(d, sort_keys=True))
    hit = _CACHE.get(rid)
    if hit and hit[0] == key:
        return hit[1], hit[2]
    snap = load_tree(rid)
    if snap is None:
        # A run from before snapshots: read the folder once more.
        from .files_org import Tree, save_tree
        tree = Tree(run['folder'])
        tree.scan()
        save_tree(rid, tree)
        snap = load_tree(rid)
    prop, ops = compile_proposal(run, snap, d)
    prop['run'] = rid
    if len(_CACHE) > 6:
        old = next(iter(_CACHE))
        _CACHE.pop(old)
        NODES.pop(old, None)
    _CACHE[rid] = (key, prop, ops)
    return prop, ops


def plan_for(rid, commit=False):
    """The plan draft of a run's proposal (what Approve sends): the compiled ops, checked by the shared validator."""
    from .files_org import ORGANIZER
    run = ORGANIZER.get(rid, with_ops=True)
    prop, ops = for_run(rid, run)
    res = run['result']
    clean = [{k: v for k, v in o.items() if not k.startswith('_')} for o in ops]
    if not [o for o in clean if o['op'] != 'mkdir']:
        raise ValueError('the proposal changes nothing')
    if not all(paths.under_roots(o.get('src') or o.get('path'), config.WRITE_ROOTS) for o in clean):
        raise ValueError(f"{res['folder']} is on a read-only place: plans only change the writable volumes (AFS_WRITABLE_VOLUMES)")
    plan.validate_ops([o for o in clean if o['op'] != 'mkdir'], config.WRITE_ROOTS)
    plan_id = 'p' + os.urandom(6).hex()
    stamp = res['stamp']
    taken = set()
    for o in clean:
        if o['op'] != 'recycle':
            continue
        old, new = paths.recycle_dir(o['src'], stamp, res['tag']), paths.recycle_dir(o['src'], stamp, plan_id)
        dd = new + o['dst'][len(old):] if o['dst'].startswith(old) else o['dst']
        base, k = dd, 2
        while any(x == paths.fold(dd) or x.startswith(paths.fold(dd) + '/') or paths.fold(dd).startswith(x + '/') for x in taken):
            dd = os.path.join(os.path.dirname(base), plan.suffixed(os.path.basename(base), k))
            k += 1
        o['dst'] = dd
        taken.add(paths.fold(dd))
    groups = []
    for g in prop_keep_groups(run, prop):
        if any(o['op'] == 'recycle' and any(paths.is_within(m, o['src']) for m in g['members']) for o in clean):
            groups.append({'group': g['group'], 'members': sorted(set(g['members']))})
    t = prop['totals']
    counts = {g['title']: g['ops'] for g in prop['groups'] if g['ops']}
    lines = [f"Organize `{res['folder']}`: {t['moves']} moves, {t['renames']} renames, {t['new_folders']} new folders, {t['recycle']} items to the "
             f"Recycle Bin ({fmt_bytes(t['recycle_bytes'])}, freed once the bin is emptied)."]
    lines += [f"- **{g['title']}**: {g['summary']}" for g in prop['groups'] if g['ops']]
    if prop.get('syncthing'):
        lines.append(f"Warning: Syncthing: changes here sync to other devices ({', '.join(prop['syncthing'][:3])}).")
    p = {
        'version': plan.PLAN_VERSION, 'id': plan_id, 'organizer': 'files', 'title': f"Organize {os.path.basename(res['folder'])}",
        'folder': res['folder'], 'roots': list(config.WRITE_ROOTS), 'stamp': stamp, 'ops': clean, 'counts': counts, 'keep_groups': groups,
        'units': [{'root': u['path'], 'type': u['kind'], 'policy': u['policy'], **({'label': u['label']} if u.get('label') else {})}
                  for u in res.get('units') or [] if u.get('policy') in ('protected', 'app-owned')][:300],
        'summary': {'moves': t['moves'] + t['renames'], 'recycled': t['recycle'], 'freed': t['recycle_bytes'], 'mkdirs': t['new_folders'], 'run': rid,
                    'proposal': prop['version'], 'warnings': [l[9:] for l in lines if l.startswith('Warning: ')]},
        'run_id': rid, 'created_at': dt.datetime.now().isoformat(timespec='seconds'), 'text': '\n'.join(lines),
    }
    plan.validate_draft(p)
    if commit:
        db.conn().execute('INSERT INTO plans (id, job_id, created_at, summary) VALUES (?, ?, ?, ?)', (plan_id, -rid, db.now_ms(), json.dumps(p['summary'])))
    preview = {k: p[k] for k in ('id', 'organizer', 'title', 'folder', 'counts', 'summary', 'text')}
    preview['saved'] = commit
    if commit:
        preview['_draft'] = p
    return preview


def prop_keep_groups(run, prop):
    """Keeper groups of the run's cards, with the proposal's keepers."""
    out = []
    for c in run['result'].get('cards') or []:
        out += c.get('keep_groups') or []
    return out


def revise(rid, edits, by='claude'):
    """Claude's revision as edits (or the owner's by hand): checked against what the run saw, kept as decisions, compiled
    and validated. Returns (proposal, applied count). Raises ValueError (nothing is kept then)."""
    from .files_org import ORGANIZER, load_tree
    run = ORGANIZER.get(rid, with_ops=True)
    if not run or not run['result']:
        raise ValueError('the analysis has not finished')
    folder = run['folder']
    snap = load_tree(rid)
    exists = Ctx(dict(run, result=dict(run['result'], run_id=rid)), snap).exists if snap else None
    before = decisions(folder)
    try:
        n = apply_edits(folder, edits, by=by, exists=exists)
        prop, ops = for_run(rid, run)
        clean = [{k: v for k, v in o.items() if not k.startswith('_')} for o in ops]
        plan.validate_ops([o for o in clean if o['op'] != 'mkdir'], config.WRITE_ROOTS)
        refusals = validate_shared(run, clean)
        if refusals:
            raise ValueError('the shared validator refused it: ' + '; '.join(r['message'] for r in refusals[:3]))
    except Exception:
        restore(folder, before)
        _CACHE.pop(rid, None)
        raise
    return prop, n


def validate_shared(run, ops):
    """The applier's own checks (afs_apply.validate) on the compiled ops, with this worker's view of the volumes."""
    from afs_apply.validate import validate
    res = run['result']
    draft = {'version': plan.PLAN_VERSION, 'id': 'p000000000000', 'organizer': 'files', 'folder': res['folder'], 'stamp': res['stamp'],
             'roots': list(config.WRITE_ROOTS), 'ops': [dict(o) for o in ops],
             'units': [{'root': u['path'], 'type': u['kind'], 'policy': u['policy']} for u in res.get('units') or [] if u.get('policy') in ('protected', 'app-owned')]}
    # Recycle targets carry the run's tag until a plan id names them (plan_for renames them): that check is left out.
    try:
        rs = validate(draft, paths.policy(), check_fs=False)
    except Exception as e:
        return [{'code': 'invalid', 'message': f'{type(e).__name__}: {e}'}]
    return [r.as_dict() for r in rs if r.code not in ('recycle_target',)]
