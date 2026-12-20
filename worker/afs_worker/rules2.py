"""Rules that persist (Claude-first wave 4, WP-C11; CLAUDE-ENGINE.md §2i; schemas/rule.v2.json).

A rule decides facets, never paths: `sets` {facet: value} for the items its `matcher` matches (every attribute predicate
in `attrs`, an entity alias, a name glob, a prototype of owner-confirmed items), inside its `scope` (global, a place or
folder, an organization). The composer turns facets into paths, so the same rules and answers always give the same tree.

- propose(rule, org, by)   an agent's (or an answer's) rule: stored as proposed. It changes nothing until the owner turns it
                           on (ask before a habit becomes a rule).
- simulate(rule, items)    what it would do: the items it matches (coverage), how many it would change, and its precision on
                           the items someone labelled (owner labels first) for that facet.
- approve(id)              on: its values are written as attributes (source rule, extractor rule:<id>, conf 0.97), which win
                           over every reading but the owner's; new items get them when they are composed (apply_on()).
- forget(id)               every value it wrote is removed: the next revision is as if it never existed.
"""
import fnmatch
import json
import os
import re
import secrets

from . import db, paths

RULE_CONF = 0.97


def _now():
    return db.now_ms()


def _row(r):
    if not r:
        return None
    rule = json.loads(r['json'])
    rule.update(id=r['id'], state=r['state'])
    if r['measured']:
        rule['measured'] = json.loads(r['measured'])
    rule['org'] = r['org']
    rule['by'] = r['by']
    return rule


def get(rid):
    return _row(db.conn().execute('SELECT * FROM rules_v2 WHERE id = ?', (rid,)).fetchone())


def list_rules(states=('proposed', 'on', 'off')):
    q = 'SELECT * FROM rules_v2 WHERE state IN (%s) ORDER BY created_at DESC' % ','.join('?' * len(states))
    return [_row(r) for r in db.conn().execute(q, list(states))]


def check(rule):
    """A rule this store takes: it sets at least one facet, and matches by something (never by a path alone)."""
    if not isinstance(rule, dict):
        raise ValueError('a rule is a rule.v2 object')
    sets = rule.get('sets') or {}
    if not sets or not all(isinstance(k, str) and isinstance(v, str) and v for k, v in sets.items()):
        raise ValueError('a rule sets at least one facet: "sets": {"doc_type": "tax.w2"}')
    if any(k in ('path', 'folder', 'dst') for k in sets):
        raise ValueError('a rule decides facets, never a path (the composer makes paths from facets)')
    m = rule.get('matcher') or {}
    if not (m.get('attrs') or m.get('alias') or m.get('glob') or m.get('prototype')):
        raise ValueError('a rule matches by attributes, an entity alias, a name glob or a prototype')
    for a in m.get('attrs') or []:
        if a.get('op') == 're':
            try:
                re.compile(str(a.get('value') or ''))
            except re.error as e:
                raise ValueError(f'{a.get("key")}: not a regular expression ({e})')
    return rule


def _scope_ok(rule, path):
    sc = rule.get('scope') or {'kind': 'global'}
    if sc.get('kind') in ('place', 'folder') and sc.get('path'):
        return bool(path) and paths.is_within(path, sc['path'])
    return True


def _val(best, key):
    b = best.get(key)
    if b is None:
        return None
    v = b.get('value') if isinstance(b, dict) else b
    if isinstance(v, dict):
        v = v.get('value', v.get('name', v.get('tier', json.dumps(v, sort_keys=True))))
    return v


def matches(rule, item):
    """item: {path, name, sha1, best: {key: {value, …}}, aliases: {entity id: [names]}}."""
    if not _scope_ok(rule, item.get('path')):
        return False
    m = rule.get('matcher') or {}
    best = item.get('best') or {}
    if m.get('glob') and not fnmatch.fnmatch((item.get('name') or '').lower(), m['glob'].lower()):
        return False
    for a in m.get('attrs') or []:
        v = _val(best, a['key'])
        op, want = a['op'], a.get('value')
        if op == 'exists' and v is None or op == 'missing' and v is not None:
            return False
        if op in ('exists', 'missing'):
            continue
        if v is None:
            return False
        s = str(v)
        if op == 'eq' and s != str(want) or op == 'ne' and s == str(want):
            return False
        if op == 'in' and s not in [str(x) for x in (want or [])]:
            return False
        if op == 're' and not re.search(str(want), s, re.I):
            return False
        try:
            if op == 'gte' and float(s) < float(want) or op == 'lte' and float(s) > float(want):
                return False
        except (TypeError, ValueError):
            return False
    if m.get('alias'):
        names = [n.lower() for n in (item.get('aliases') or {}).get(m['alias'], [])]
        ent = str(_val(best, 'entity') or '').lower()
        if not names or ent not in names:
            return False
    if m.get('prototype'):
        p = m['prototype']
        if str(_val(best, p['facet']) or '') != p['value']:
            return False
    return True


def _labels(facet):
    """{sha1: value} the owner (first) or an agent labelled for a facet."""
    out = {}
    for r in db.conn().execute("SELECT sha1, value, source FROM facet_labels WHERE facet = ? ORDER BY source = 'owner'", (facet,)):
        out[r['sha1']] = r['value']
    return out


def items_for(folders, cap=5000):
    """The items of folders (or files) as rules see them: path, name, sha1 and their best attribute values."""
    from .attributes import Item, best_all
    out = []
    stack = list(folders)
    while stack and len(out) < cap:
        d = stack.pop()
        fs = paths.to_fs(d)
        if os.path.isfile(fs):
            ents = [(d, False)]
        else:
            try:
                ents = [(d.rstrip('/') + '/' + e.name, e.is_dir(follow_symlinks=False)) for e in os.scandir(fs) if not e.name.startswith('.')]
            except OSError:
                continue
        for p, is_dir in ents:
            if is_dir:
                if not paths.skip_dir(os.path.basename(p)):
                    stack.append(p)
                continue
            if paths.content_protected(p):
                continue
            it = Item.lookup(path=p)
            sha = it.sha1 if it else None
            if not sha:
                r = db.conn().execute('SELECT sha1 FROM hash_cache WHERE path = ?', (p,)).fetchone() if _has_hash_cache() else None
                sha = r['sha1'] if r else None
            out.append({'path': p, 'name': os.path.basename(p), 'sha1': sha, 'best': best_all(sha) if sha else {}})
    return out


def _has_hash_cache():
    return bool(db.conn().execute("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'hash_cache'").fetchone())


def simulate(rule, items, aliases=None):
    """{matched, changes, coverage, precision, n_labelled, examples}: what turning it on would do to these items."""
    rule = check(rule)
    sets = rule['sets']
    labs = {f: _labels(f) for f in sets}
    hit, change, right, lab = 0, 0, 0, 0
    ex = []
    for it in items:
        it = {**it, 'aliases': aliases or {}}
        if not matches(rule, it):
            continue
        hit += 1
        for f, v in sets.items():
            cur = _val(it.get('best') or {}, f)
            if str(cur) != v:
                change += 1
            if it.get('sha1') in labs[f]:
                lab += 1
                right += int(labs[f][it['sha1']] == v)
        if len(ex) < 8:
            ex.append({'path': it['path'], 'name': it['name'], 'now': {f: _val(it.get('best') or {}, f) for f in sets}})
    return {'matched': hit, 'changes': change, 'items': len(items), 'coverage': round(hit / len(items), 3) if items else None,
            'precision': round(right / lab, 3) if lab else None, 'n_labelled': lab, 'examples': ex, 'at': _now()}


def propose(rule, org=None, by='agent', measured=None):
    rule = check(dict(rule))
    rid = 'r' + secrets.token_hex(5)
    body = {k: v for k, v in rule.items() if k not in ('id', 'state', 'measured', 'org', 'by')}
    body.setdefault('version', 2)
    body.setdefault('kind', 'filing')
    body.setdefault('name', ' and '.join(f'{k} = {v}' for k, v in rule['sets'].items()))
    body.setdefault('locations', [(body.get('scope') or {}).get('path')] if (body.get('scope') or {}).get('path') else [])
    body.setdefault('provenance', {'source': by, 'explicit': by == 'owner', 'at': _now()})
    body.setdefault('enabled', False)
    with db.tx() as w:
        w.execute('INSERT INTO rules_v2 (id, org, state, json, by, measured, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
                  (rid, org, 'proposed', json.dumps(body), by, json.dumps(measured) if measured else None, _now(), _now()))
    return get(rid)


def _write(rule, items, aliases=None):
    from .attributes import put
    n = 0
    with db.tx() as w:
        for it in items:
            if not it.get('sha1') or not matches(rule, {**it, 'aliases': aliases or {}}):
                continue
            for f, v in rule['sets'].items():
                put(it['sha1'], f, v, extractor=f'rule:{rule["id"]}', ver='1', source='rule', privacy=0, conf=RULE_CONF,
                    evidence={'rule': rule['id'], 'name': rule.get('name')}, w=w)
                n += 1
    return n


def approve(rid, items=(), aliases=None):
    """On: the rule's values for these items now (and for new items when they are composed)."""
    r = get(rid)
    if not r:
        raise KeyError(rid)
    if r['state'] == 'forgotten':
        raise ValueError('a forgotten rule stays forgotten: propose it again')
    body = json.loads(db.conn().execute('SELECT json FROM rules_v2 WHERE id = ?', (rid,)).fetchone()['json'])
    body['enabled'] = True
    with db.tx() as w:
        w.execute("UPDATE rules_v2 SET state = 'on', json = ?, updated_at = ? WHERE id = ?", (json.dumps(body), _now(), rid))
    return {'rule': get(rid), 'written': _write(get(rid), items, aliases)}


def turn_off(rid):
    with db.tx() as w:
        w.execute("UPDATE rules_v2 SET state = 'off', updated_at = ? WHERE id = ?", (_now(), rid))
        n = w.execute('DELETE FROM attrs WHERE extractor = ?', (f'rule:{rid}',)).rowcount
    return {'rule': get(rid), 'removed': n}


def forget(rid):
    """Forget: every value the rule wrote goes; the next revision is composed as if it never existed."""
    if not get(rid):
        raise KeyError(rid)
    with db.tx() as w:
        w.execute("UPDATE rules_v2 SET state = 'forgotten', updated_at = ? WHERE id = ?", (_now(), rid))
        n = w.execute('DELETE FROM attrs WHERE extractor = ?', (f'rule:{rid}',)).rowcount
    return {'rule': get(rid), 'removed': n}


def apply_on(items, aliases=None):
    """The rules that are on, for items being composed (rules persist across organizations: global and place rules apply to
    every organization whose items they match). Returns how many values were written."""
    n = 0
    for r in list_rules(('on',)):
        n += _write(r, items, aliases)
    return n
