"""One composer for every family (Claude-first wave 3, WP-C7; DECISION-TREE.md §6): facets plus a structure recipe
(schemas/recipe.v1.json) make a multi-level tree, deterministically. Claude proposes the recipe (and two alternatives),
the owner chooses, this compiles it. Changing the structure never needs a re-classification.

    items      [{id, family, facets...}]: what each item is (facets_of): family, domain, entity, person, doc_type, period,
               event, content, unit, platform, provenance, project, place, subject, screen_shows, status, plus where it
               is now (rel: its folder below the organized root) and whether it may move (sensitive items do, by local
               facets; units only whole)
    recipe     families -> levels (facet, name, group, by_year, otherwise, min_group, only_if_over, granularity, threshold),
               top ('family' or 'none'), limits (max_depth 4, top_breadth [3, 12], split_over 25, min_folder 3),
               existing (extend | replace | keep, anchors), units (move_whole ask | yes | no), rename (per kind)
    compile()  {id: (segment, ...)} | None (left where it is), the tree with counts, the stats (depth, breadth, folder
               sizes, unplaced share, Bergman's expected find time), the warnings (same facet at another depth, a top
               level outside 3-12, a level that splits nothing) and sample paths

The rules (DECISION-TREE.md §6.3-6.6):
- a level appears only where it splits: a value shared by fewer than min_group items stays at the parent (no Misc
  folder), only_if_over makes a level adaptive (only in nodes bigger than that), split_over adds the period level
  under a node that grew too big; same facet, same depth (an adaptive level may be absent, never elsewhere);
- single-child period chains collapse (no one-year folder of 3 files); depth is at most max_depth (the lowest adaptive
  level goes first);
- names: Title Case or the library's own style, YYYY, YYYY-MM, tax years and school years as they are, NFC, no
  `\\ / : * ? " < > |`, no trailing dot or space, at most 80 characters, case-insensitive collisions merged;
- the owner's folders are kept and extended: an owner folder whose items share one facet value (purity >= 0.7) is an
  anchor for that value, the items with that value go there (new levels only below it), new top folders only for values
  no anchor covers, and "Keep my folders" scores the tree (the mean anchor purity, by items). In extend mode an item
  already in an owner folder stays unless that folder is an intake (Downloads, Desktop, Unsorted, Scans, Inbox ...);
  moving an item out of an owner folder is high impact (always reviewed);
- units (code projects, app libraries, vaults) are atomic: placed whole, never entered; moved only when the owner says
  so (decision 7);
- people name a folder only once the owner confirmed them (the profile's people with confirm false).
"""
import math
import os
import re
import unicodedata
from collections import Counter, defaultdict

from . import naming

LIMITS = {'max_depth': 4, 'top_breadth': [3, 12], 'split_over': 25, 'min_folder': 3}
FAMILY_FOLDER = {'document': 'Documents', 'image': 'Photos', 'media': 'Media', 'code': 'Code', 'software': 'Software', 'archive': 'Archive',
                 'data': 'Data', 'other': None}
INTAKE = re.compile(r'(?i)^(downloads?|desktop|unsorted|to sort|new folder( \(\d+\))?|inbox|scans?|incoming|temp|tmp|misc|stuff|untitled folder)$')
PERIOD_FACETS = {'period'}
ADAPTIVE_DEFAULT = {'period'}
BAD = re.compile(r'[\\/:*?"<>|\x00-\x1f]')
PLURAL = {'Statement': 'Statements', 'Tax form': 'Tax forms', 'Payslip': 'Payslips', 'Receipt': 'Receipts', 'Invoice': 'Invoices', 'Bill': 'Bills',
          'Lab report': 'Lab reports', 'Prescription': 'Prescriptions', 'Medical record': 'Medical records', 'Report card': 'School records',
          'Ticket': 'Tickets', 'Manual': 'Manuals', 'Insurance policy': 'Insurance', 'Lease': 'Leases', 'Offer letter': 'Letters', 'Letter': 'Letters',
          'Passport': 'Identity', 'Visa': 'Identity', 'ID card': 'Identity', 'Certificate': 'Certificates', 'Paper': 'Papers'}
DOMAIN_ORDER = ['Finance', 'Work', 'Home', 'Health', 'Education', 'Vehicles', 'Travel', 'Identity & legal', 'Family', 'Reference', 'Personal']

# ------------------------------------------------------------------ recipes (built in; Claude writes its own, recipe.v1)

# What can't be placed with confidence goes to one Inbox to review, never to a guessed folder (docs/organization-model.md).
UNCERTAIN = {'folder': 'Inbox', 'below': 0.7}

HOUSEHOLD = {
    'recipe': 'household-v1', 'top': 'family',
    'families': {
        'document': {'levels': [{'facet': 'domain', 'otherwise': None}, {'facet': 'entity', 'min_group': 3, 'otherwise': None},
                                {'facet': 'period', 'granularity': 'year', 'only_if_over': 25}]},
        'image': {'levels': [{'facet': 'fixed', 'name': 'Photos'}, {'facet': 'event', 'group': 'Events', 'by_year': True, 'otherwise': 'Everyday'},
                             {'facet': 'content', 'threshold': 60}]},
        'code': {'levels': [{'facet': 'unit'}]},
        'software': {'levels': [{'facet': 'platform'}]},
        'archive': {'levels': [{'facet': 'provenance'}]},
        'media': {'levels': [{'facet': 'content'}]},
    },
    'limits': dict(LIMITS), 'existing': {'mode': 'extend'}, 'units': {'move_whole': 'ask'}, 'uncertain': dict(UNCERTAIN),
}
PERSON_FIRST = {
    'recipe': 'person-first-v1', 'top': 'family',
    'families': {
        'document': {'levels': [{'facet': 'person', 'group': 'Family', 'otherwise': None}, {'facet': 'domain', 'otherwise': None},
                                {'facet': 'entity', 'min_group': 3, 'otherwise': None}, {'facet': 'period', 'granularity': 'year', 'only_if_over': 25}]},
        **{k: v for k, v in HOUSEHOLD['families'].items() if k != 'document'},
    },
    'limits': dict(LIMITS), 'existing': {'mode': 'extend'}, 'units': {'move_whole': 'ask'}, 'uncertain': dict(UNCERTAIN),
}
TIME_FIRST = {
    'recipe': 'time-first-v1', 'top': 'family',
    'families': {
        'document': {'levels': [{'facet': 'period', 'granularity': 'year'}, {'facet': 'domain', 'otherwise': None}]},
        **{k: v for k, v in HOUSEHOLD['families'].items() if k != 'document'},
    },
    'limits': dict(LIMITS), 'existing': {'mode': 'extend'}, 'units': {'move_whole': 'ask'}, 'uncertain': dict(UNCERTAIN),
}
# The organization model (docs/organization-model.md): a person's own records (who they are, their health, schooling and
# work) under that person; what the household shares (money, the home, vehicles, travel) by area, then by the asset or the
# organisation; one Inbox for what can't be placed with confidence, never a guess.
PERSONAL_DOMAINS = ['Identity & legal', 'Health', 'Education', 'Work']
OWNER_FIRST = {
    'recipe': 'owner-first-v1', 'top': 'family',
    'families': {
        'document': {'levels': [{'facet': 'person', 'domains': PERSONAL_DOMAINS, 'min_group': 1, 'otherwise': None},
                                {'facet': 'domain', 'min_group': 1, 'otherwise': None},
                                {'facet': 'doc_type', 'min_group': 3, 'otherwise': None}, {'facet': 'entity', 'min_group': 3, 'only_if_over': 12, 'otherwise': None},
                                {'facet': 'period', 'granularity': 'year', 'only_if_over': 25}]},
        **{k: v for k, v in HOUSEHOLD['families'].items() if k != 'document'},
    },
    'limits': dict(LIMITS), 'existing': {'mode': 'extend'}, 'units': {'move_whole': 'ask'}, 'uncertain': dict(UNCERTAIN),
}
BUILTIN = {r['recipe']: r for r in (HOUSEHOLD, PERSON_FIRST, TIME_FIRST, OWNER_FIRST)}


# ------------------------------------------------------------------ names

def clean(name, case='Title'):
    """A safe folder name: NFC, no reserved characters, no trailing dot or space, at most 80 characters."""
    s = unicodedata.normalize('NFC', str(name or '')).strip()
    s = BAD.sub('-', s)
    s = re.sub(r'\s+', ' ', s).rstrip(' .')
    if case == 'Title' and s and s == s.lower() and not re.match(r'^\d', s):
        s = ' '.join(w[:1].upper() + w[1:] for w in s.split())
    elif case == 'lower':
        s = s.lower()
    return s[:80].rstrip(' .') or '_'


def style_of(names):
    """The library's naming style from its folder names: {'case': Title | lower | keep, 'sep': ' ' | '_' | '-'}."""
    names = [n for n in names if n and not re.match(r'^\d', n)]
    if not names:
        return {'case': 'Title', 'sep': ' '}
    low = sum(1 for n in names if n == n.lower()) / len(names)
    sep = Counter('_' if '_' in n else '-' if re.search(r'[a-z]-[a-z]', n) else ' ' for n in names if len(n.split()) > 1 or '_' in n or '-' in n)
    return {'case': 'lower' if low > 0.6 else 'Title', 'sep': sep.most_common(1)[0][0] if sep else ' '}


# ------------------------------------------------------------------ the segment of one level for one item

def _period_value(per, granularity):
    """A period ({kind, value, ...} or 'YYYY[-MM]') at a granularity: year -> YYYY (a tax year and a school year keep
    their own label), month -> YYYY-MM."""
    if not per:
        return None
    v = per.get('value') if isinstance(per, dict) else str(per)
    kind = per.get('kind') if isinstance(per, dict) else None
    if not v:
        return None
    if kind == 'school_year' or granularity == 'school_year':
        return v
    if kind == 'tax_year' or granularity == 'tax_year':
        return v.split('–')[0] if granularity == 'year' and '–' in v and kind != 'tax_year' else v
    if granularity == 'month' and re.match(r'^\d{4}-\d{2}', v):
        return v[:7]
    if granularity == 'decade' and re.match(r'^\d{4}', v):
        return f'{v[:3]}0s'
    m = re.match(r'^(\d{4})', v)
    return m.group(1) if m else v


def segment(item, L, ctx):
    """The folder name one level gives one item, or None (the item stays at the parent for this level)."""
    f = L['facet']
    fx = item.get('facets') or {}
    if L.get('domains') and fx.get('domain') not in L['domains']:
        return None   # a level for some areas only: a person's own records under the person, shared ones not
    if f == 'fixed':
        return L.get('name') or 'Files'
    if f == 'family':
        return FAMILY_FOLDER.get(item.get('family'))
    if f == 'domain':
        return fx.get('domain') or L.get('otherwise')
    if f == 'entity':
        if fx.get('filed_under'):
            return fx['filed_under']   # tax forms file under Taxes, by tax year (DECISION-TREE.md §3)
        e = ctx['aliases'].get((fx.get('entity') or '').lower(), fx.get('entity'))
        return e or L.get('otherwise')
    if f == 'person':
        p = (fx.get('person') or '').lower()
        name = ctx['people'].get(p) or (ctx['people'].get(p.split()[0]) if p else None)
        return name or L.get('otherwise')
    if f == 'doc_type':
        if fx.get('filed_under'):
            return fx['filed_under']   # tax forms are a kind of their own: Taxes, by tax year
        t = fx.get('doc_title')
        return PLURAL.get(t, t) if t else L.get('otherwise')
    if f == 'period':
        return _period_value(fx.get('period'), L.get('granularity', 'year')) or L.get('otherwise')
    if f == 'event':
        ev = fx.get('event')
        return ev or L.get('otherwise')
    if f in ('content', 'unit', 'platform', 'provenance', 'project', 'place', 'subject', 'screen_shows', 'status'):
        return fx.get(f) or L.get('otherwise')
    return None


# ------------------------------------------------------------------ anchors (the owner's folders)

ANCHOR_FACETS = ('doc_type_group', 'domain', 'entity', 'person', 'event', 'content', 'project')


def anchors(items, min_items=3, purity=0.7):
    """The owner's folders that stand for one facet value: [{rel, facet, value, purity, items}] (DECISION-TREE.md §6.6)."""
    by_dir = defaultdict(list)
    for it in items:
        rel = it.get('rel') or ''
        parts = [p for p in rel.split('/') if p]
        for i in range(1, len(parts) + 1):
            by_dir['/'.join(parts[:i])].append(it)
    out = []
    for d, its in by_dir.items():
        if len(its) < min_items or INTAKE.match(d.rsplit('/', 1)[-1]):
            continue
        best = None
        for f in ANCHOR_FACETS:
            vals = Counter(((it.get('facets') or {}).get(f) for it in its))
            vals.pop(None, None)
            if not vals:
                continue
            v, n = vals.most_common(1)[0]
            p = n / len(its)
            if p >= purity and (best is None or p > best['purity'] or (p == best['purity'] and ANCHOR_FACETS.index(f) < ANCHOR_FACETS.index(best['facet']))):
                best = {'rel': d, 'facet': f, 'value': v, 'purity': round(p, 3), 'items': len(its)}
        if best:
            kids = {((it.get('rel') or '')[len(d) + 1:].split('/') or [''])[0] for it in its if (it.get('rel') or '').startswith(d + '/')}
            best['by_period'] = bool(kids) and sum(1 for k in kids if _is_period(k)) / len(kids) >= 0.6
            out.append(best)
    # the shallowest folder for a (facet, value) wins: Taxes rather than Taxes/2021
    out.sort(key=lambda a: (a['rel'].count('/'), -a['items']))
    seen, keep = set(), []
    for a in out:
        k = (a['facet'], str(a['value']).lower())
        if k in seen:
            continue
        seen.add(k)
        keep.append(a)
    return keep


def keep_score(items, anc):
    """'Keep my folders': the mean purity of the owner's folders, weighted by their items (> 0.6: only file loose items)."""
    owned = [it for it in items if it.get('rel')]
    if not owned:
        return 0.0
    by = {a['rel']: a for a in anc}
    tot = w = 0.0
    for it in owned:
        top = (it['rel'].split('/') or [''])[0]
        a = by.get(top)
        tot += 1
        w += a['purity'] if a else 0.0
    return round(w / tot, 3)


# ------------------------------------------------------------------ the compiler

def _merge_key(seg):
    return unicodedata.normalize('NFC', seg).casefold()


def compile(items, recipe, profile=None, existing=None):
    """{'paths': {id: (segment, ...) | None}, 'tree', 'stats', 'warnings', 'anchors', 'keep_score', 'high_impact': [ids],
    'samples': [path strings]} for the items under a recipe (recipe.v1)."""
    lim = {**LIMITS, **(recipe.get('limits') or {})}
    ex = recipe.get('existing') or {}
    mode = ex.get('mode', 'extend')
    ctx = _ctx(profile, items)
    anc = anchors(items) if mode != 'replace' else []
    allow = {a.casefold() for a in ex.get('anchors') or []}
    if allow:
        anc = [a for a in anc if a['rel'].casefold() in allow or a['rel'].rsplit('/', 1)[-1].casefold() in allow]
    by_val = {(a['facet'], str(a['value']).lower()): a for a in anc}
    ks = keep_score(items, anc)
    paths, impact, warn = {}, [], []
    fams = recipe.get('families') or {}
    groups = defaultdict(list)
    inbox = set()
    for it in items:
        fam = it.get('family')
        spec = fams.get(fam) or (fams.get('other') if 'other' in fams else None)
        if spec is None or not it.get('movable', True):
            paths[it['id']] = None
            continue
        if it.get('unit') and (recipe.get('units') or {}).get('move_whole', 'ask') != 'yes':
            paths[it['id']] = None   # units stay where they are until the owner says to move them whole (decision 7)
            continue
        if mode == 'keep':
            paths[it['id']] = None
            continue
        if mode == 'extend' and _in_owner_folder(it) and not _in_anchor_for(it, by_val):
            paths[it['id']] = None   # an owner folder that is not an anchor for it: it stays (moving it out is a question)
            continue
        groups[fam].append(it)
    for fam, its in groups.items():
        spec = fams.get(fam) or fams.get('other')
        top = []
        if recipe.get('top', 'family') == 'family':
            nm = (spec.get('name') if isinstance(spec, dict) else None) or FAMILY_FOLDER.get(fam)
            if nm and not (spec['levels'] and spec['levels'][0].get('facet') == 'fixed'):
                top = [nm]
        unc = recipe.get('uncertain') if fam == 'document' else None
        shaky = {it['id'] for it in its if unc and _uncertain(it, unc, spec['levels'], ctx)}
        placed = _levels([it for it in its if it['id'] not in shaky], spec['levels'], lim, ctx) + [(it, None) for it in its if it['id'] in shaky]
        for it, segs in placed:
            if segs is None:
                # not placed with confidence: one Inbox to review, never a guessed folder (and never renamed)
                path = top + [unc.get('folder') or 'Inbox']
                inbox.add(it['id'])
            else:
                path = _anchor(it, top + segs, spec['levels'], by_val, ctx)
            segs = [clean(s, ctx['case']) for s in path if s]
            segs = [x for i, x in enumerate(segs) if i == 0 or x.casefold() != segs[i - 1].casefold()]   # never Taxes/Taxes
            if it.get('unit') and segs:
                segs[-1] = clean(path[-1], 'keep')   # a unit keeps its own name (decision 7: never renamed)
            paths[it['id']] = tuple(segs)
            if _in_owner_folder(it) and paths[it['id']] and '/'.join(paths[it['id']]).casefold() != (it.get('rel') or '').casefold():
                impact.append(it['id'])
    paths = _merge_case(_owner_spelling(paths, items))
    # Depth counts the family's own levels: with top = family, Documents/ itself is the family, not a level of it.
    paths = _depth(paths, lim['max_depth'] + (1 if recipe.get('top', 'family') == 'family' else 0))
    tree = tree_of(paths, items)
    st = stats(tree, paths, items)
    warn += warnings(tree, recipe, lim, st)
    samples = sorted({'/'.join(p) for p in paths.values() if p}, key=lambda p: (-p.count('/'), p))[:12]
    names = names_for(items, paths, ctx, skip=inbox)
    return {'recipe': recipe.get('recipe'), 'paths': paths, 'tree': tree, 'stats': st, 'warnings': warn, 'anchors': anc, 'keep_score': ks,
            'high_impact': impact, 'samples': samples, 'names': names, 'inbox': sorted(inbox, key=str)}


def _person_of(fx, ctx):
    p = fx.get('person') or ''
    p = (p.get('name', '') if isinstance(p, dict) else str(p)).lower()
    return ctx['people'].get(p) or (ctx['people'].get(p.split()[0]) if p.split() else None)


def _uncertain(it, unc, levels=(), ctx=None):
    """A document not placed with confidence: in the organized root or an intake pile (never one the owner filed), and
    either what it is was read below the recipe's confidence, nothing about it is known, or it is someone's own record
    (a person level for its area) but whose isn't known while the library has confirmed people: owner unknown."""
    if _in_owner_folder(it):
        return False
    fx = it.get('facets') or {}
    conf = fx.get('conf')
    if conf is not None and conf < float(unc.get('below', 0.7)):
        return True
    if not (fx.get('doc_type') or fx.get('domain') or fx.get('entity')):
        return True
    for L in levels:
        if L.get('facet') == 'person' and L.get('domains') and fx.get('domain') in L['domains'] and ctx and ctx['people'] and not _person_of(fx, ctx):
            return True
    return False


def name_for(it, path, ctx):
    """The file name the organization model gives a document at path (naming.py): '<date> <What> - <issuer> - <Person>.<ext>',
    leaving out what the folders already say. None for what keeps its own name: photos, units, papers, letters, and a
    document whose kind isn't known."""
    fx = it.get('facets') or {}
    if it.get('family') != 'document' or it.get('unit'):
        return None
    dt = fx.get('doc_type') or ''
    what = fx.get('name_title') or fx.get('doc_title')
    if not what or dt.startswith(('reference.', 'personal.')):
        return None
    ext = os.path.splitext(it.get('name') or '')[1]
    date = None if dt.startswith('identity.') else naming.date_label(fx.get('period'))
    ent = fx.get('entity')
    ent = ctx['aliases'].get(ent.lower(), ent) if isinstance(ent, str) else None
    person = _person_of(fx, ctx)
    if fx.get('filed_under') and ent and ent.casefold() == str(fx['filed_under']).casefold():
        ent = None
    return naming.file_name(what, ext, date=date, detail=ent, person=person, path_says=tuple(path or ()))


def names_for(items, paths, ctx, skip=()):
    """{id: new file name} for the placed documents, siblings that would share a name numbered 01, 02 (naming.py)."""
    by_dir = defaultdict(dict)
    for it in items:
        p = paths.get(it['id'])
        if not p or it['id'] in skip:
            continue
        n = name_for(it, p, ctx)
        if n:
            by_dir[tuple(x.casefold() for x in p)][it['id']] = n
    scans = {it['id'] for it in items if (it.get('facets') or {}).get('capture_form') == 'scan' or naming.is_scanner_name(it.get('name'))}
    out = {}
    for group in by_dir.values():
        out.update(naming.number_siblings(group, pages=scans))
    return out


def _ctx(profile, items):
    p = profile or {}
    aliases = {}
    for e in p.get('entities') or []:
        if e.get('removed'):
            continue
        for a in [e.get('name'), *(e.get('aliases') or [])]:
            if a:
                aliases[str(a).lower()] = e['name']
    people = {}
    for x in p.get('people') or []:
        if x.get('confirm') or x.get('removed'):
            continue   # never name a folder after a person the owner hasn't confirmed
        label = re.sub(r'\s*\(.*\)$', '', str(x.get('label') or '')).strip()
        for a in [label, *(x.get('aliases') or [])]:
            if a:
                people[str(a).lower()] = label
                people[str(a).split()[0].lower()] = label
    st = style_of([seg for it in items for seg in (it.get('rel') or '').split('/') if seg])
    return {'aliases': aliases, 'people': people, 'case': (p.get('conventions') or {}).get('case') or st['case'], 'split_over': LIMITS['split_over']}


def _in_owner_folder(it):
    """In a folder the owner made (not the organized root, and not an intake such as Downloads or Scans)."""
    rel = it.get('rel') or ''
    if not rel:
        return False
    return not any(INTAKE.match(p) for p in rel.split('/'))


def _in_anchor_for(it, by_val):
    rel = (it.get('rel') or '').casefold()
    fx = it.get('facets') or {}
    for f in ANCHOR_FACETS:
        a = by_val.get((f, str(fx.get(f)).lower()))
        if a and (rel == a['rel'].casefold() or rel.startswith(a['rel'].casefold() + '/')):
            return True
    return False


def _anchor(it, path, levels, by_val, ctx):
    """An item whose facet value has an owner's anchor folder goes there (extend: new levels only below it): the anchor,
    then the item's period when the anchor already files by period or has grown past split_over."""
    fx = it.get('facets') or {}
    for f in ANCHOR_FACETS:
        a = by_val.get((f, str(fx.get(f)).lower()))
        if not a:
            continue
        per = next((L for L in levels if L['facet'] == 'period'), None)
        rest = []
        if per is not None and (a.get('by_period') or a['items'] > ctx.get('split_over', 25)):
            pv = _period_value(fx.get('period'), per.get('granularity', 'year'))
            if pv:
                rest = [pv]
        return a['rel'].split('/') + rest
    return path


def _levels(items, levels, lim, ctx):
    """Assign each item its segments, level by level, with min_group, only_if_over, threshold and split_over."""
    groups = {(): list(items)}
    seg_of = {it['id']: [] for it in items}
    for li, L in enumerate(levels):
        new = defaultdict(list)
        for prefix, its in groups.items():
            n_over = L.get('only_if_over') or L.get('threshold')
            if n_over and len(its) <= n_over and not (L['facet'] == 'period' and all((it.get('facets') or {}).get('period_always') for it in its)):
                new[prefix] += its
                continue
            vals = {it['id']: segment(it, L, ctx) for it in its}
            cnt = Counter(v for v in vals.values() if v)
            # Years (and the other period labels) are exempt from the minimum folder size unless the level sets one; so
            # are the fixed and family levels, events and units (DECISION-TREE.md §6.4).
            mg = L.get('min_group') or (lim['min_folder'] if L['facet'] not in ('fixed', 'family', 'event', 'unit', 'period') else 1)
            for it in its:
                v = vals[it['id']]
                fx = it.get('facets') or {}
                if v and cnt[v] < mg and L['facet'] not in ('fixed', 'family') and not (L['facet'] in ('entity', 'doc_type') and fx.get('filed_under')):
                    v = L.get('otherwise') if L.get('otherwise') and cnt.get(L.get('otherwise'), 0) + cnt[v] >= mg else None
                if v and L.get('group') and v != L.get('otherwise'):
                    y = fx.get('event_year') if L['facet'] == 'event' and L.get('by_year') else None
                    v = '\x1f'.join([L['group']] + ([y] if y else []) + [v])
                parts = v.split('\x1f') if v else []
                for p_ in parts:
                    seg_of[it['id']].append(p_)
                new[prefix + tuple(parts)].append(it)
        groups = new
    # split_over: a folder that grew too big gets the period level (by year) if the recipe didn't place one there
    so = lim.get('split_over')
    if so:
        for prefix, its in list(groups.items()):
            if len(its) <= so or any(L['facet'] == 'period' for L in levels if not L.get('only_if_over')):
                continue
            if any(_is_period(p) for p in prefix):
                continue
            years = Counter(_period_value((it.get('facets') or {}).get('period'), 'year') for it in its)
            years.pop(None, None)
            if 2 <= len(years) <= 30:
                for it in its:
                    y = _period_value((it.get('facets') or {}).get('period'), 'year')
                    if y and years[y] >= 2:
                        seg_of[it['id']].append(y)
    # collapse: a period folder that is its parent's only child, with no loose items beside it
    by_parent = defaultdict(lambda: defaultdict(int))
    for it in items:
        s = seg_of[it['id']]
        if s:
            by_parent[tuple(s[:-1])][s[-1]] += 1
    for it in items:
        s = seg_of[it['id']]
        if s and _is_period(s[-1]) and not (it.get('facets') or {}).get('period_always'):
            kids = by_parent[tuple(s[:-1])]
            if len(kids) == 1:
                s.pop()
    return [(it, seg_of[it['id']]) for it in items]


def _is_period(seg):
    return bool(re.match(r'^(\d{4}(-\d{2})?|\d{4}–\d{2}( .*)?|\d{3}0s)$', str(seg)))


# Folder names that mean the same thing (docs/organization-model.md, lessons: Identification beside Identity, Employment
# beside Work). A new folder never sits beside the owner's folder for the same thing: the owner's spelling wins.
SYNONYMS = [
    {'health', 'medical', 'medical records', 'healthcare'}, {'identity', 'identity & legal', 'identification', 'ids', 'id documents'},
    {'work', 'employment', 'career', 'jobs'}, {'education', 'academics', 'school', 'studies'}, {'finance', 'financial', 'finances', 'money'},
    {'taxes', 'tax', 'tax returns'}, {'vehicles', 'vehicle', 'cars', 'auto'}, {'travel', 'trips'}, {'receipts', 'recipts', 'reciepts'},
    {'statements', 'bank statements'}, {'insurance', 'insurance policies'}, {'lab reports', 'reports', 'lab results'},
]
_SYN = {w: frozenset(g) for g in SYNONYMS for w in g}


def _owner_spelling(paths, items):
    """A new folder whose name is a synonym of a folder the owner already has at the same place takes the owner's
    name (one folder per meaning)."""
    have = defaultdict(dict)   # parent (casefolded tuple) -> {synonym group: the owner's spelling}
    for it in items:
        parts = [p for p in (it.get('rel') or '').split('/') if p]
        for i, p in enumerate(parts):
            g = _SYN.get(p.casefold())
            if g:
                have[tuple(x.casefold() for x in parts[:i])].setdefault(g, p)
    if not have:
        return paths
    out = {}
    for k, p in paths.items():
        if not p:
            out[k] = p
            continue
        new, acc = [], ()
        for seg in p:
            g = _SYN.get(seg.casefold())
            mine = have.get(acc, {}).get(g) if g else None
            seg = mine or seg
            new.append(seg)
            acc = acc + (seg.casefold(),)
        out[k] = tuple(new)
    return out


def _merge_case(paths):
    """Case-insensitive collisions (SMB): the first spelling of a folder wins for all."""
    first = {}
    out = {}
    for k, p in paths.items():
        if not p:
            out[k] = p
            continue
        acc, new = (), []
        for seg in p:
            key = acc + (_merge_key(seg),)
            first.setdefault(key, seg)
            new.append(first[key])
            acc = key
        out[k] = tuple(new)
    return out


def _depth(paths, max_depth):
    """At most max_depth folders below the root (the deepest adaptive period level goes first)."""
    out = {}
    for k, p in paths.items():
        if p and len(p) > max_depth:
            q = list(p)
            while len(q) > max_depth:
                i = next((j for j in range(len(q) - 1, -1, -1) if _is_period(q[j])), len(q) - 1)
                q.pop(i)
            out[k] = tuple(q)
        else:
            out[k] = p
    return out


# ------------------------------------------------------------------ the tree, its numbers, its warnings

def tree_of(paths, items):
    by = {it['id']: it for it in items}
    root = {'name': '', 'count': 0, 'children': {}, 'files': 0}
    for k, p in paths.items():
        if not p:
            continue
        node = root
        node['count'] += 1
        for seg in p:
            node = node['children'].setdefault(seg, {'name': seg, 'count': 0, 'children': {}, 'files': 0})
            node['count'] += 1
        node['files'] += 1
        node.setdefault('samples', [])
        if len(node['samples']) < 6:
            node['samples'].append(by[k].get('name') or str(k))
    return root


def _walk(node, depth=0):
    yield node, depth
    for c in node['children'].values():
        yield from _walk(c, depth + 1)


def stats(tree, paths, items):
    """Depth, breadth, folder sizes, the unplaced share and Bergman's expected find time (EVAL.md §1.2)."""
    nodes = [(n, d) for n, d in _walk(tree) if d > 0]
    leaves = [(n, d) for n, d in nodes if n['files']]
    placed = [p for p in paths.values() if p]
    depths = [len(p) for p in placed]
    sizes = sorted(n['files'] for n, _ in leaves)
    breadth = sorted(len(n['children']) for n, _ in nodes if n['children'])
    eft = [4.956 + 2.236 * len(p) + 0.106 * 0 for p in placed]
    size_of = {}
    for n, d in leaves:
        size_of[id(n)] = n['files']
    fsum = 0.0
    for p in placed:
        node = tree
        for seg in p:
            node = node['children'][seg]
        fsum += 4.956 + 2.236 * len(p) + 0.106 * node['files']
    tiny = sum(1 for n, d in leaves if n['files'] < 3 and not _is_period(n['name']))
    return {
        'placed': len(placed), 'left': sum(1 for p in paths.values() if p is None), 'items': len(paths),
        'unplaced_share': round(sum(1 for p in paths.values() if p is None) / max(1, len(paths)), 3),
        'depth': {'mean': round(sum(depths) / len(depths), 2) if depths else 0, 'max': max(depths) if depths else 0},
        'top_breadth': len(tree['children']), 'breadth': {'median': breadth[len(breadth) // 2] if breadth else 0, 'p90': breadth[int(len(breadth) * 0.9)] if breadth else 0},
        'folder_size': {'median': sizes[len(sizes) // 2] if sizes else 0, 'p90': sizes[int(len(sizes) * 0.9)] if sizes else 0, 'max': sizes[-1] if sizes else 0},
        'folders': len(nodes), 'tiny_share': round(tiny / max(1, len(leaves)), 3),
        'expected_find_s': round(fsum / len(placed), 2) if placed else None,
    }


def warnings(tree, recipe, lim, st):
    out = []
    lo, hi = lim.get('top_breadth', [3, 12])
    # With a family folder at the top (Documents/), one is fine; a top level of its own wants 3 to 12.
    few = st['top_breadth'] < lo and recipe.get('top', 'family') != 'family'
    if st['top_breadth'] and (few or st['top_breadth'] > hi) and st['placed'] >= 30:
        n = st['top_breadth']
        out.append({'text': f'{n} folder{"" if n == 1 else "s"} at the top (aim for {lo}-{hi})', 'kind': 'breadth'})
    if st['depth']['max'] > lim['max_depth']:
        out.append({'text': f'{st["depth"]["max"]} levels deep (at most {lim["max_depth"]})', 'kind': 'depth'})
    big = [n for n, d in _walk(tree) if d > 0 and n['files'] > max(lim.get('split_over', 25) * 2, 50) and not _is_period(n['name'])]
    for n in big[:3]:
        out.append({'text': f'“{n["name"]}” holds {n["files"]} files: no facet splits it well', 'kind': 'size'})
    return out


def render(tree, depth=4, limit=40):
    """The tree as nested lists for the API (children sorted: periods newest first, then by size)."""
    def kids(n, d):
        cs = list(n['children'].values())
        cs.sort(key=lambda c: (0 if _is_period(c['name']) else 1, ''.join(chr(0x10FFFF - ord(ch)) for ch in c['name']) if _is_period(c['name']) else '',
                               -c['count'], c['name'].lower()))
        return [{'name': c['name'], 'count': c['count'], 'files': c['files'], 'samples': c.get('samples', []),
                 **({'children': kids(c, d + 1)} if c['children'] and d < depth else {})} for c in cs[:limit]]
    return {'count': tree['count'], 'children': kids(tree, 1)}


# ------------------------------------------------------------------ patterns (DECISION-TREE.md §6.2, RESEARCH.md §6)

PATTERNS = {
    'P1': 'Chronological', 'P2': 'Event and trip first', 'P3': 'Life domains', 'P4': 'Entity first', 'P5': 'Person first', 'P6': 'PARA',
    'P7': 'Johnny.Decimal', 'P8': 'A-Z reference', 'P9': 'Project or unit', 'P10': 'Media type', 'P11': 'Provenance', 'P12': 'Client and shoot',
    'P13': 'Workflow stage', 'P14': 'Topic library', 'P15': 'Family archive',
}


def patterns(items, profile=None):
    """Scores 0-1 for the 15 patterns from the items' facets and folders, best first: [{id, title, family, fit, why}]."""
    n = max(1, len(items))
    fam = Counter(it.get('family') for it in items)
    docs = [it for it in items if it.get('family') == 'document']
    imgs = [it for it in items if it.get('family') == 'image']
    nd, ni = max(1, len(docs)), max(1, len(imgs))
    fx = lambda it, k: (it.get('facets') or {}).get(k)  # noqa: E731
    dated = sum(1 for it in items if fx(it, 'period') or fx(it, 'event_year')) / n
    in_ev = sum(1 for it in imgs if fx(it, 'event')) / ni
    doms = Counter(fx(it, 'domain') for it in docs if fx(it, 'domain'))
    ents = Counter(fx(it, 'entity') for it in docs if fx(it, 'entity'))
    top30 = sum(c for _, c in ents.most_common(30)) / nd
    people = Counter(fx(it, 'person') for it in docs if fx(it, 'person'))
    person_share = sum(people.values()) / nd
    names = [seg for it in items for seg in (it.get('rel') or '').split('/') if seg]
    tops = {s.lower() for s in names}
    para = len(tops & {'projects', 'areas', 'resources', 'archive', 'archives'}) / 4
    jd = sum(1 for s in set(names) if re.match(r'^\d\d([-.]\d\d)? ', s)) / max(1, len(set(names)))
    units = sum(1 for it in items if it.get('unit')) / n
    media = fam.get('media', 0) / n
    prov = sum(1 for s in set(names) if re.search(r'(?i)backup|takeout|old laptop|phone|iphone|android|usb|export|dcim', s)) / max(1, len(set(names)))
    raw = sum(1 for it in imgs if fx(it, 'camera_shoot')) / ni
    recent = sum(1 for it in items if it.get('recent')) / n
    ref = sum(1 for it in docs if (fx(it, 'doc_type') or '').startswith('reference.')) / nd
    scans = sum(1 for it in items if fx(it, 'capture_form') == 'scan') / n
    sc = {
        'P1': (dated * (1 - in_ev), 'image' if imgs else 'document', f'{round(dated * 100)} % of items have a date that files them'),
        'P2': (in_ev if imgs else 0, 'image', f'{round(in_ev * 100)} % of the photos sit in trips and occasions'),
        'P3': (min(1.0, (len(docs) / n) * 2) * min(1.0, sum(1 for c in doms.values() if c >= 5) / 4) if docs else 0, 'document',
               f'documents across {sum(1 for c in doms.values() if c >= 5)} areas ({", ".join(d for d, _ in doms.most_common(4))})'),
        'P4': (top30 if len(ents) >= 2 else 0, 'document', f'{round(top30 * 100)} % of the documents come from {min(30, len(ents))} organisations'),
        'P5': (person_share if len(people) >= 3 else person_share * 0.3, 'document', f'{len(people)} people are the subject of {round(person_share * 100)} % of the documents'),
        'P6': (para, 'mixed', 'Projects, Areas, Resources and Archive folders'), 'P7': (jd, 'mixed', 'numbered folders (Johnny.Decimal)'),
        'P8': (0.2 if docs and len(ents) > 15 and top30 < 0.5 else 0.0, 'document', 'many small topics, a few files each'),
        'P9': (units, 'code', f'{round(units * 100)} % of the items are inside code projects and other units'),
        'P10': (media, 'media', 'music, films and books with their tags'), 'P11': (prov, 'archive', 'folders named after devices, backups and exports'),
        'P12': (raw, 'image', 'photos from a dedicated camera, RAW'), 'P13': (recent, 'mixed', 'most items arrived in the last 30 days'),
        'P14': (ref, 'document', 'papers and e-books with no personal names'), 'P15': (scans, 'image', 'scans of prints'),
    }
    out = [{'id': k, 'title': PATTERNS[k], 'family': f, 'fit': round(float(s), 3), 'why': w} for k, (s, f, w) in sc.items()]
    out.sort(key=lambda x: -x['fit'])
    return out


def propose(items, profile=None):
    """The recommended recipe and two alternatives for these items, each compiled: [{recipe, why, tradeoff, fit, stats,
    samples, warnings, default}]. The patterns choose (DECISION-TREE.md §6.2); Claude reviews them in the structure task."""
    pats = {p['id']: p for p in patterns(items, profile)}
    cands = []
    p3, p4, p5, p1 = pats['P3']['fit'], pats['P4']['fit'], pats['P5']['fit'], pats['P1']['fit']
    cands.append((HOUSEHOLD, max(p3, p4) + 0.05, 'Documents by area, then the organisation they come from, then the year when a folder grows past 25: '
                  f'{pats["P3"]["why"]}; {pats["P4"]["why"]}.', 'Family records split across areas (a child’s school and medical records sit apart).'))
    cands.append((PERSON_FIRST, p5, f'Family records per person first: {pats["P5"]["why"]}.', 'Finance splits across people.'))
    cands.append((TIME_FIRST, p1 * 0.8, f'By year first: {pats["P1"]["why"]}.', 'A bank’s statements spread over many folders.'))
    # The organization model: each confirmed person's own records under them, shared things by area and asset.
    ctx = _ctx(profile, items)
    docs = [it for it in items if it.get('family') == 'document']
    mine = Counter()
    for it in docs:
        fx = it.get('facets') or {}
        who = str(fx.get('person') or '').lower()
        label = ctx['people'].get(who) or (ctx['people'].get(who.split()[0]) if who.split() else None)
        if label and fx.get('domain') in PERSONAL_DOMAINS:
            mine[label] += 1
    share = sum(mine.values()) / max(1, len(docs))
    # Once two or more confirmed people have their own records and those are 30 % of the documents, people come first.
    fit = 1.1 * min(1.0, share / 0.3) if len(mine) >= 2 else share * 0.3
    cands.append((OWNER_FIRST, fit, f'Each person’s own records under their name ({", ".join(f"{k} {v}" for k, v in mine.most_common(4)) or "no confirmed people yet"}); '
                  'money, the home and vehicles shared by area; one Inbox for what can’t be placed.',
                  'Shared and personal records sit apart: a joint tax return is under Finance, not under each person.'))
    cands.sort(key=lambda c: -c[1])
    out = []
    for i, (r, fit, why, trade) in enumerate(cands):
        res = compile(items, r, profile)
        out.append({'recipe': r, 'id': r['recipe'], 'fit': round(fit, 3), 'why': why, 'tradeoff': trade, 'stats': res['stats'], 'samples': res['samples'],
                    'warnings': res['warnings'], 'keep_score': res['keep_score'], 'default': i == 0})
    return {'patterns': list(pats.values()), 'recipes': out}


def facets_of(row):
    """Facets for the composer from an item's best attributes (attr_best values) and what the worker knows of it."""
    b = row.get('best') or {}
    v = lambda k: (b.get(k) or {}).get('value') if isinstance(b.get(k), dict) else b.get(k)  # noqa: E731
    doc = v('doc') or {}
    dt = v('doc_type')
    from .attributes import docs as D
    out = {'doc_type': dt, 'doc_title': D.title_of(dt) if dt else None, 'domain': v('domain'), 'entity': v('entity'), 'person': v('subject_person'),
           'period': v('period'), 'capture_form': v('capture_form'), 'subject': v('subject'), 'screen_shows': v('screen_shows')}
    if dt:
        out['doc_type_group'] = PLURAL.get(out['doc_title'], out['doc_title'])
    if dt == 'tax.form':
        out['filed_under'] = 'Taxes'
        out['period_always'] = True
    if isinstance(doc, dict) and doc.get('suggested_name'):
        out['suggested_name'] = doc['suggested_name']
    if isinstance(doc, dict) and doc.get('title'):
        out['name_title'] = doc['title']   # "W-2" rather than "Tax form" in a file name
    c = (b.get('doc_type') or {}).get('conf') if isinstance(b.get('doc_type'), dict) else None
    if dt and isinstance(c, (int, float)):
        out['conf'] = c
    return out


def reason_line(fx):
    """The reason a document goes where it goes, in plain words, from its facets (deterministic; no tokens):
    "A 2023 W-2 from Acme; filed by tax year", "A statement from Chase (2024-03)"."""
    fx = fx or {}
    t = fx.get('doc_title')
    if not t:
        return 'By what it is'
    per = fx.get('period') if isinstance(fx.get('period'), dict) else None
    ent = fx.get('entity')
    who = f' from {ent}' if ent else ''
    if fx.get('doc_type') == 'tax.form' and per:
        return f'A {per.get("value")} {t}{who}; filed by tax year'
    art = 'An' if t[:1].lower() in 'aeiou' else 'A'
    when = f' ({per["value"]})' if per and per.get('conf', 1) >= 0.7 and per.get('value') else ''
    person = f' for {fx["person"]}' if fx.get('person') and fx.get('doc_type', '').startswith(('health.', 'education.', 'identity.')) else ''
    return f'{art} {t.lower() if t[1:2].islower() else t}{who}{person}{when}'
