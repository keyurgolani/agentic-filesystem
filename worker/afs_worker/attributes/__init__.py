"""The attribute store and the extractor registry (Claude-first wave 1, WP-C1; the design's ATTRIBUTES.md).

Everything the organizer may know about an item, keyed by its content (SHA-1), so every copy shares one analysis and a
move keeps everything. Each value carries its provenance (schemas/attrs.v1.json): the extractor and its version, the
source (fs, meta, parser, heuristic, zero_shot, head, local, rule, agent, agent_review, owner), a confidence, a privacy
level (P0 metadata .. P3 never leaves) and whether it is a *hint* or a *meaning* facet.

- Hints never place anything (safeguard S1: capture_form is how an image was made, never where it goes); the composer
  reads meaning facets only (MEANING_KEYS).
- attr_best (a view) picks the winner per (sha1, key): owner > rule > agent_review > agent > head > zero_shot > local >
  heuristic > parser > meta > fs, then confidence, then the newest. Owner labels (facet_labels) always win.
- Lazy recompute: an extractor's version is part of its row; ensure() recomputes only the keys whose extractor version
  moved on, and only when the item is in scope again. Nothing is invalidated in bulk.

An extractor: Extractor(name, version, keys, fn, cost=C0..C4, privacy=0..3, families, role, needs). fn(item) returns
{key: value} or {key: (value, conf, evidence)} for the keys it fills; None skips the item (not applicable).
"""
import json
import re

from .. import db

SOURCES = ('fs', 'meta', 'parser', 'heuristic', 'zero_shot', 'head', 'local', 'rule', 'agent', 'agent_review', 'owner')
COSTS = ('C0', 'C1', 'C2', 'C3', 'C4')
KEY_RE = re.compile(r'^[a-z][a-z0-9_]{0,40}(\.[a-z0-9_]{1,40}){0,2}$')
# The facets a destination may be chosen from (DECISION-TREE.md §2.1 S1): never capture_form, ui_band or a name template.
MEANING_KEYS = frozenset({'subject', 'screen_shows', 'doc_type', 'entity', 'subject_person', 'period', 'event', 'project', 'domain',
                          'category', 'copy_of', 'sensitivity'})
HINT_KEYS = frozenset({'capture_form', 'ui_band', 'name_template'})


class Extractor:
    def __init__(self, name, version, keys, fn, *, cost='C1', privacy=0, families=('*',), role='meaning', needs=(), source='heuristic',
                 description='', inputs=None):
        if cost not in COSTS:
            raise ValueError(f'cost must be one of {COSTS}')
        if role not in ('hint', 'meaning'):
            raise ValueError('role is hint or meaning')
        if source not in SOURCES:
            raise ValueError(f'source must be one of {SOURCES}')
        for k in keys:
            if not KEY_RE.match(k):
                raise ValueError(f'bad attribute key {k!r}')
            if role == 'hint' and k in MEANING_KEYS:
                raise ValueError(f'a hint extractor cannot write the meaning facet {k}')
        self.name, self.version, self.keys, self.fn = name, str(version), tuple(keys), fn
        self.cost, self.privacy, self.families, self.role, self.needs, self.source = cost, int(privacy), tuple(families), role, tuple(needs), source
        self.description = description
        # inputs(item) -> a short string of what else the values depend on (a classifier version): a change recomputes too
        self.inputs = inputs

    @property
    def tag(self):
        return f'{self.name}@{self.version}'

    def applies(self, item):
        return '*' in self.families or item.family in self.families

    def public(self):
        return {'name': self.name, 'version': self.version, 'keys': list(self.keys), 'cost': self.cost, 'privacy': self.privacy,
                'families': list(self.families), 'role': self.role, 'needs': list(self.needs), 'description': self.description}


REGISTRY = {}


def register(x):
    REGISTRY[x.name] = x
    return x


def registry():
    _load_builtin()
    return dict(REGISTRY)


_loaded = False


def _load_builtin():
    """The built-in extractors register themselves on import."""
    global _loaded
    if _loaded:
        return
    _loaded = True
    import importlib.util
    for name in BUILTIN:
        if importlib.util.find_spec(f'{__name__}.{name}') is not None:
            importlib.import_module(f'{__name__}.{name}')


# In registration order: the hints first (subject's band reads capture_form), then meaning (OCR before the sensitivity
# and document readings that use its text), then derived files.
BUILTIN = ('form', 'subject', 'ocr', 'sensitivity', 'docs', 'page_thumb')


# ------------------------------------------------------------------ the store

def _row_out(r):
    d = dict(r)
    d['value'] = json.loads(d['value'])
    d['evidence'] = json.loads(d['evidence']) if d.get('evidence') else None
    d['model'] = json.loads(d['model']) if d.get('model') else None
    name = d.get('extractor') or ''
    x = REGISTRY.get(name)
    d['extractor'] = f"{name}@{d.get('ver')}"
    d['stale'] = bool(x) and d.get('ver') != x.version
    return d


def put(sha1, key, value, *, extractor, ver, source, privacy, conf=None, role='meaning', evidence=None, model=None, w=None):
    """Store one value (replaces the same sha1, key and extractor)."""
    if not re.match(r'^[0-9a-f]{40}$', sha1 or ''):
        raise ValueError('a SHA-1 is required')
    if not KEY_RE.match(key):
        raise ValueError(f'bad attribute key {key!r}')
    if source not in SOURCES:
        raise ValueError(f'source must be one of {SOURCES}')
    if role == 'hint' and key in MEANING_KEYS:
        raise ValueError(f'{key} is a meaning facet: a hint cannot set it')
    c = w or db.conn()
    c.execute('INSERT OR REPLACE INTO attrs (sha1, key, extractor, ver, value, conf, source, privacy, role, evidence, model, created_at) '
              'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
              (sha1, key, extractor, str(ver), json.dumps(value, separators=(',', ':')), None if conf is None else float(conf), source,
               int(privacy), role, json.dumps(evidence, separators=(',', ':')) if evidence is not None else None,
               json.dumps(model) if model else None, db.now_ms()))


def get(sha1, key=None):
    _load_builtin()
    c = db.conn()
    rows = c.execute('SELECT * FROM attrs WHERE sha1 = ?' + (' AND key = ?' if key else '') + ' ORDER BY key, extractor',
                     (sha1, key) if key else (sha1,)).fetchall()
    return [_row_out(r) for r in rows]


def best(sha1, key):
    r = db.conn().execute('SELECT * FROM attr_best WHERE sha1 = ? AND key = ?', (sha1, key)).fetchone()
    if not r:
        return None
    d = dict(r)
    d['value'] = json.loads(d['value'])
    return d


def best_all(sha1):
    return {r['key']: {**dict(r), 'value': json.loads(r['value'])} for r in db.conn().execute('SELECT * FROM attr_best WHERE sha1 = ?', (sha1,))}


def set_label(sha1, facet, value, source='owner', run=None, model=None):
    """An owner (or agent) label for any facet: it trains the heads and wins in attr_best (owner always)."""
    if source not in ('owner', 'agent'):
        raise ValueError('labels come from the owner or an agent')
    prev = best(sha1, facet) if source == 'owner' else None
    db.conn().execute('INSERT OR REPLACE INTO facet_labels (sha1, facet, value, source, run, model, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
                      (sha1, facet, str(value), source, run, json.dumps(model) if model else None, db.now_ms()))
    # The owner correcting what a facet decided is a correction against it (drift, WP-C13b).
    if prev and prev.get('source') != 'owner':
        pv = prev.get('value')
        pv = pv.get('value', pv) if isinstance(pv, dict) else pv
        if str(pv) != str(value):
            from .. import drift
            drift.record(sha1, facet, pv, value, kind='label')


def ensure(item, keys=None, max_cost='C2', only=None):
    """Compute what is missing or stale for one item (lazily: only extractors whose stored version differs). Returns the
    names of the extractors that ran."""
    _load_builtin()
    if not item.sha1:
        return []
    done_names = {}
    for r in db.conn().execute('SELECT extractor, ver, evidence FROM attrs WHERE sha1 = ?', (item.sha1,)):
        ev = json.loads(r['evidence']) if r['evidence'] else None
        done_names[r['extractor']] = (r['ver'], ev.get('inputs') if isinstance(ev, dict) else None)
    ran = []
    for x in REGISTRY.values():
        if only and x.name not in only:
            continue
        if keys and not set(keys) & set(x.keys):
            continue
        if COSTS.index(x.cost) > COSTS.index(max_cost) or not x.applies(item):
            continue
        have = done_names.get(x.name)
        want_inputs = x.inputs(item) if x.inputs else None
        if have and have[0] == x.version and (x.inputs is None or have[1] == want_inputs):
            continue
        if 'content' in x.needs and item.protected:
            continue
        out = x.fn(item)
        if out is None:
            continue
        with db.tx() as w:
            w.execute('DELETE FROM attrs WHERE sha1 = ? AND extractor = ?', (item.sha1, x.name))
            for k, v in out.items():
                val, conf, ev = (v + (None, None))[:3] if isinstance(v, tuple) else (v, None, None)
                src = x.source
                if isinstance(ev, dict) and ev.get('source') in SOURCES:
                    ev = dict(ev)
                    src = ev.pop('source')
                if want_inputs is not None:
                    ev = {**(ev if isinstance(ev, dict) else {}), 'inputs': want_inputs}
                put(item.sha1, k, val, extractor=x.name, ver=x.version, source=src, privacy=x.privacy, conf=conf, role=x.role, evidence=ev, w=w)
        ran.append(x.name)
    return ran


def for_item(item, compute=True, max_cost='C1'):
    """Every value of an item with its source (afs attrs), after computing the cheap missing ones."""
    ran = ensure(item, max_cost=max_cost) if compute and item.sha1 else []
    rows = get(item.sha1) if item.sha1 else []
    labels = [dict(r) for r in db.conn().execute('SELECT facet, value, source, run, created_at FROM facet_labels WHERE sha1 = ?', (item.sha1,))] if item.sha1 else []
    legacy = db.conn().execute('SELECT category, source, created_at FROM labels WHERE sha1 = ?', (item.sha1,)).fetchone() if item.sha1 else None
    if legacy:
        labels.append({'facet': 'category', 'value': legacy['category'], 'source': 'agent' if legacy['source'] == 'claude' else 'owner',
                       'run': None, 'created_at': legacy['created_at']})
    return {'item': item.public(), 'attrs': rows, 'labels': labels, 'best': best_all(item.sha1) if item.sha1 else {}, 'computed': ran,
            'extractors': [x.public() for x in REGISTRY.values()]}


from .item import Item  # noqa: E402,F401
