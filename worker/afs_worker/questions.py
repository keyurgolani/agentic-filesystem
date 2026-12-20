"""The question stack: one decision per card, asked only when the answer is worth the interruption.

Sources: the Files organizer (templates F1-F6, F8), the Photos organizer (P1, P4, P5), behaviour
(after three consistent accepts it *asks* before making a rule) and the agent (`afs ask`).

Order: score = log2(1 + files affected) x uncertainty x risk x novelty / effort, where risk doubles
when the answer unlocks recycle ops, novelty halves for a template that was just shown, and a tap
costs 1 while typing costs 3. Policy questions (scope, grouping, patterns) get a reach boost so they
come first. A stack shows at most about 12, and nothing under the floor score.

Answers become rules {organizer, scope (global | folder), key, matcher, value, provenance
(explicit | inferred), source question, date}. Explicit folder rules beat explicit global rules,
which beat inferred ones. Rules only shape suggestion cards: nothing is applied without an
accepted card and a plan the owner sends. Photo answers also become classifier labels.
"""
import json
import math
import os
import re
import threading
import time
import traceback

from . import config, db, paths, web

SCHEMA = """
CREATE TABLE IF NOT EXISTS questions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  key TEXT NOT NULL UNIQUE,
  source TEXT NOT NULL,            -- files | photos | agent | behaviour
  organizer TEXT NOT NULL,         -- files | photos | claude
  template TEXT NOT NULL,          -- F1..F8, P1, P4, P5, infer, agent
  folder TEXT,                     -- the folder the question is about (stack context)
  job_id INTEGER, run_id INTEGER, thread_id INTEGER,
  type TEXT NOT NULL,              -- single | multi | yesno | text
  prompt TEXT NOT NULL,
  why TEXT, consequence TEXT,
  about TEXT NOT NULL DEFAULT '[]',     -- [{path, sha1?, size?, label?}]
  options TEXT NOT NULL DEFAULT '[]',   -- [{value, label, hint?, disabled?}]
  proposed TEXT,                   -- the value a right swipe picks
  similar INTEGER NOT NULL DEFAULT 0,   -- offers "apply to similar"
  n INTEGER NOT NULL DEFAULT 1, uncertainty REAL NOT NULL DEFAULT 1, risk REAL NOT NULL DEFAULT 1,
  effort REAL NOT NULL DEFAULT 1, reach REAL NOT NULL DEFAULT 1,
  meta TEXT NOT NULL DEFAULT '{}',
  state TEXT NOT NULL DEFAULT 'open',   -- open | answered | skipped | unsure | stale
  answer TEXT, answered_at INTEGER, effects TEXT,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS questions_state ON questions (state, organizer);
CREATE TABLE IF NOT EXISTS rules (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  organizer TEXT NOT NULL,         -- files | photos | *
  scope TEXT NOT NULL,             -- global | folder
  folder TEXT,
  key TEXT NOT NULL,               -- scope | choice:<card> | exclude:<card> | pattern | prefer | usual:<card>
  matcher TEXT NOT NULL DEFAULT '{}',
  value TEXT NOT NULL,
  text TEXT NOT NULL,
  provenance TEXT NOT NULL,        -- explicit | inferred
  question_id INTEGER,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS accept_log (
  type TEXT NOT NULL, choice TEXT NOT NULL, folder TEXT NOT NULL, created_at INTEGER NOT NULL,
  PRIMARY KEY (type, choice, folder)
);
CREATE TABLE IF NOT EXISTS set_aside (
  sha1 TEXT PRIMARY KEY, reason TEXT NOT NULL, question_id INTEGER, created_at INTEGER NOT NULL
);
"""

def cap():
    """Questions per session (questions.per_session; the UI can change it)."""
    return int(config.QUESTIONS_PER_SESSION)
FLOOR = 0.6
TYPES = ('single', 'multi', 'yesno', 'text', 'name')   # name: pick a suggested name, type one, or say it isn't a group
_lock = threading.RLock()
_listeners = []   # callbacks(question, effects) after an answer: re-plans, deliveries


def init():
    db.conn().executescript(SCHEMA)


def on_answer(fn):
    _listeners.append(fn)
    return fn


# ------------------------------------------------------------------ question generators (ARCHITECTURE §7.9)

class QuestionGenerator:
    """One template: candidates(ctx) -> question drafts; on_answer(q, value, similar) -> effects
    (a rule, a label, a card choice, a delivery). Every question offers Not sure and Skip (the UI), states one
    decision with its consequence and its reason, and is not asked when a rule already decides it."""
    id = ''
    organizer = 'files'

    def candidates(self, ctx):
        return []

    def on_answer(self, q, value, similar):
        return {}


GENERATORS = {}


def generator(cls):
    GENERATORS[cls.id] = cls()
    return cls


# ------------------------------------------------------------------ scoring

def score(q):
    return math.log2(1 + max(1, q['n'])) * q['uncertainty'] * q['risk'] * q['reach'] / max(q['effort'], 0.1)


def _public(r):
    q = {k: r[k] for k in ('id', 'key', 'source', 'organizer', 'template', 'folder', 'job_id', 'run_id', 'thread_id', 'type',
                           'prompt', 'why', 'consequence', 'proposed', 'n', 'state', 'answered_at', 'created_at')}
    q['about'] = json.loads(r['about'])
    q['options'] = json.loads(r['options'])
    q['similar'] = bool(r['similar'])
    q['meta'] = json.loads(r['meta'])
    q['answer'] = json.loads(r['answer']) if r['answer'] else None
    for k in ('uncertainty', 'risk', 'effort', 'reach'):
        q[k] = r[k]
    q['score'] = round(score(q), 3)
    return q


def upsert(qs):
    """Insert new questions; refresh open ones. Answered, skipped and unsure ones are left alone."""
    now = db.now_ms()
    keys = []
    with _lock, db.tx() as w:
        for q in qs:
            keys.append(q['key'])
            cols = {
                'source': q['source'], 'organizer': q['organizer'], 'template': q['template'], 'folder': q.get('folder'),
                'job_id': q.get('job_id'), 'run_id': q.get('run_id'), 'thread_id': q.get('thread_id'), 'type': q.get('type', 'single'),
                'prompt': q['prompt'], 'why': q.get('why'), 'consequence': q.get('consequence'),
                'about': json.dumps(q.get('about', [])[:24]), 'options': json.dumps(q.get('options', [])),
                'proposed': q.get('proposed'), 'similar': 1 if q.get('similar') else 0,
                'n': int(q.get('n', 1)), 'uncertainty': float(q.get('uncertainty', 1)), 'risk': float(q.get('risk', 1)),
                'effort': float(q.get('effort', 3 if q.get('type') == 'text' else 1)), 'reach': float(q.get('reach', 1)),
                'meta': json.dumps(q.get('meta', {})),
            }
            row = w.execute('SELECT id, state FROM questions WHERE key = ?', (q['key'],)).fetchone()
            if row is None:
                w.execute(f"INSERT INTO questions ({', '.join(cols)}, key, state, created_at, updated_at) VALUES "
                          f"({', '.join('?' * len(cols))}, ?, 'open', ?, ?)", (*cols.values(), q['key'], now, now))
            elif row['state'] in ('open', 'stale'):
                w.execute(f"UPDATE questions SET {', '.join(k + ' = ?' for k in cols)}, state = 'open', updated_at = ? WHERE id = ?",
                          (*cols.values(), now, row['id']))
    return keys


def retire(prefix_keys, keep_keys):
    """Open questions from one source that the latest analysis no longer produces go stale."""
    with _lock, db.tx() as w:
        for prefix in prefix_keys:
            rows = w.execute("SELECT id, key FROM questions WHERE state = 'open' AND key LIKE ?", (prefix + '%',)).fetchall()
            for r in rows:
                if r['key'] not in keep_keys:
                    w.execute("UPDATE questions SET state = 'stale', updated_at = ? WHERE id = ?", (db.now_ms(), r['id']))


def retire_files(folder, keep_keys):
    """After a Files run: its folder's open questions that it no longer produces go stale."""
    with _lock, db.tx() as w:
        for r in w.execute("SELECT id, key, folder FROM questions WHERE state = 'open' AND source = 'files'").fetchall():
            if r['folder'] and paths.is_within(r['folder'], folder) and r['key'] not in keep_keys:
                w.execute("UPDATE questions SET state = 'stale', updated_at = ? WHERE id = ?", (db.now_ms(), r['id']))


def get(qid):
    r = db.conn().execute('SELECT * FROM questions WHERE id = ?', (qid,)).fetchone()
    return _public(r) if r else None


# The questions the organize workspace asks at Clarify (the rest live where they matter: a duplicate group, Review).
CLARIFY = {'photos': ('P2', 'P3', 'P6', 'P7', 'P8', 'P9', 'RV', 'PF', 'R2', 'agent')}   # Claude's own questions about these photos too, and its review's


def stack(organizer=None, folder=None, job_id=None, limit=None, include_agent=True, templates=None):
    """The next questions for a context, best first, with novelty and the floor applied."""
    limit = cap() if limit is None else limit
    sql, args = "SELECT * FROM questions WHERE state = 'open'", []
    if templates:
        sql += f" AND template IN ({','.join('?' * len(templates))})"
        args += list(templates)
    if organizer:
        sql += ' AND (organizer = ?' + (" OR source = 'agent'" if include_agent else '') + ')'
        args.append(organizer)
    rows = [_public(r) for r in db.conn().execute(sql, args).fetchall()]
    if folder:
        rows = [q for q in rows if q['source'] == 'agent' and include_agent or not q['folder'] or
                paths.is_within(q['folder'], folder) or paths.is_within(folder, q['folder'])]
    if job_id is not None:
        rows = [q for q in rows if q['job_id'] in (None, job_id)]
    total = len(rows)
    picked, last = [], {}
    pool = list(rows)
    while pool and len(picked) < limit:
        def eff(q):
            s = q['score'] * (100 if q['source'] == 'agent' else 1)
            return s * (0.5 ** last.get(q['template'], 0))
        pool.sort(key=lambda q: (-eff(q), q['id']))
        q = pool.pop(0)
        if q['score'] < FLOOR and q['source'] != 'agent':
            continue   # not worth the interruption (novelty only reorders; it never hides a question)
        q['score_now'] = round(eff(q), 3)
        picked.append(q)
        last = {k: v + 1 for k, v in last.items() if v < 2}
        last[q['template']] = last.get(q['template'], 0) + 1
    return {'questions': picked, 'open': total, 'cap': limit, 'floor': FLOOR}


def counts():
    out = {'open': 0, 'files': 0, 'photos': 0, 'agent': 0}
    for r in db.conn().execute("SELECT organizer, source, COUNT(*) AS n FROM questions WHERE state = 'open' GROUP BY organizer, source"):
        out['open'] += r['n']
        out['agent' if r['source'] == 'agent' else r['organizer']] = out.get('agent' if r['source'] == 'agent' else r['organizer'], 0) + r['n']
    return out


# ------------------------------------------------------------------ rules

def add_rule(organizer, scope, folder, key, value, text, provenance='explicit', matcher=None, question_id=None):
    with _lock, db.tx() as w:
        # One live rule per (organizer, scope, folder, key, matcher): a newer answer replaces the older one.
        m = json.dumps(matcher or {}, sort_keys=True)
        w.execute('DELETE FROM rules WHERE organizer = ? AND scope = ? AND IFNULL(folder, "") = ? AND key = ? AND matcher = ?',
                  (organizer, scope, folder or '', key, m))
        cur = w.execute('INSERT INTO rules (organizer, scope, folder, key, matcher, value, text, provenance, question_id, created_at) '
                        'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
                        (organizer, scope, folder, key, m, json.dumps(value), text, provenance, question_id, db.now_ms()))
        return cur.lastrowid


def _rule(r):
    out = {'id': r['id'], 'organizer': r['organizer'], 'scope': r['scope'], 'folder': r['folder'], 'key': r['key'],
           'matcher': json.loads(r['matcher']), 'value': json.loads(r['value']), 'text': r['text'],
           'provenance': r['provenance'], 'question_id': r['question_id'], 'created_at': r['created_at']}
    if out['key'] == 'scope' and out['folder']:
        out['text'] = scope_text(out['folder'], out['value'])
    out['v1'] = rule_v1(out)
    return out


RULE_KIND = {'scope': 'scope_policy', 'pattern': 'filing', 'prefer': 'keeper_prefer', 'same': 'grouping', 'cluster': 'naming',
             'event': 'naming', 'event_edit': 'grouping', 'structure': 'filing', 'scheme': 'filing'}


def rule_v1(r):
    """The rule in schemas/rule.v1.json's shape (tfeldmann/organize-like), for the API and "What I've learned"."""
    key = r['key']
    kind = RULE_KIND.get(key) or {'choice': 'choice', 'exclude': 'exclude', 'usual': 'order', 'dismiss': 'dismiss'}.get(key.split(':')[0], 'choice')
    m, v = r['matcher'] or {}, r['value']
    filters, actions = [], []
    if key == 'pattern':
        filters = [{'name': {'startswith': m.get('pattern')}}]
        if isinstance(v, dict) and v.get('target'):
            actions = [{'move': '{location}/' + v['target'] + '/'}]
    elif key.startswith('dismiss:'):
        filters = [{'cluster_signature': (v or {}).get('signature'), 'jaccard_min': (v or {}).get('jaccard_min', 0.8)}]
    elif m.get('paths'):
        filters = [{'path': m['paths'][:20]}]
    elif m.get('pair'):
        filters = [{'path': m['pair']}]
    return {'id': r['id'], 'name': r['text'], 'kind': kind, 'organizer': r['organizer'], 'key': key,
            'locations': [r['folder']] if r['scope'] == 'folder' and r['folder'] else [], 'subfolders': True,
            'targets': 'dirs' if key in ('same', 'scope') or key.startswith(('exclude:wrappers', 'dismiss:')) else 'files',
            'filter_mode': 'all', 'filters': filters, 'actions': actions, 'decision': v,
            'provenance': {'source': f"question:{r['question_id']}" if r['question_id'] else 'behaviour' if r['provenance'] == 'inferred' else 'card',
                           'at': r['created_at'], 'explicit': r['provenance'] == 'explicit', 'user_id': 'admin'},
            'enabled': True}


def dismissals(organizer, folder):
    """[(card type, members, rule id)] negative rules that apply to cards of `folder`."""
    out = []
    for r in rules_for(organizer, folder):
        if r['key'].startswith('dismiss:') and (r['folder'] == folder or r['scope'] == 'global'):
            out.append((r['key'].split(':', 1)[1], r['matcher'].get('members') or [], r['id']))
    return out


def list_rules(organizer=None):
    sql, args = 'SELECT * FROM rules', []
    if organizer:
        sql += ' WHERE organizer IN (?, "*")'
        args.append(organizer)
    return [_rule(r) for r in db.conn().execute(sql + ' ORDER BY created_at DESC', args)]


def forget(rule_id, replan=True):
    with _lock, db.tx() as w:
        r = w.execute('SELECT * FROM rules WHERE id = ?', (rule_id,)).fetchone()
        if not r:
            return None
        w.execute('DELETE FROM rules WHERE id = ?', (rule_id,))
        if r['question_id']:
            # The question may come back the next time its organizer runs.
            w.execute("UPDATE questions SET state = 'stale', updated_at = ? WHERE id = ?", (db.now_ms(), r['question_id']))
    rule = _rule(r)
    if replan:
        _notify({'organizer': rule['organizer'], 'folder': rule['folder'] or (rule['matcher'].get('paths') or [None])[0],
                 'template': 'forget', 'source': 'rules'}, {'replan': True, 'rule_forgotten': rule_id})
    return rule


def forget_key(organizer, folder, key):
    """Drop the folder's rule for a key (a structure set back to the suggested one)."""
    with _lock, db.tx() as w:
        return w.execute('DELETE FROM rules WHERE organizer = ? AND scope = ? AND folder = ? AND key = ?', (organizer, 'folder', folder, key)).rowcount


def reset(organizer=None):
    """Forget every learned rule (and the behaviour log), and reopen nothing."""
    with _lock, db.tx() as w:
        if organizer:
            n = w.execute('DELETE FROM rules WHERE organizer = ?', (organizer,)).rowcount
            if organizer == 'files':
                w.execute('DELETE FROM accept_log')
        else:
            n = w.execute('DELETE FROM rules').rowcount
            w.execute('DELETE FROM accept_log')
        w.execute("UPDATE questions SET state = 'stale' WHERE state IN ('answered', 'unsure') AND source != 'agent'" +
                  (' AND organizer = ?' if organizer else ''), (organizer,) if organizer else ())
    _notify({'organizer': organizer or '*', 'folder': None, 'template': 'reset', 'source': 'rules'}, {'replan': True})
    return n


def rules_for(organizer, folder):
    """Rules that apply to a folder, best first: explicit folder (deepest first), explicit global, then inferred."""
    out = []
    for r in db.conn().execute('SELECT * FROM rules WHERE organizer IN (?, "*")', (organizer,)):
        if r['scope'] == 'folder' and r['folder'] and not (paths.is_within(folder, r['folder'])):
            continue
        out.append(_rule(r))

    def rank(r):
        return (0 if r['provenance'] == 'explicit' else 1, 0 if r['scope'] == 'folder' else 1,
                -(r['folder'] or '').count('/'), -r['created_at'])
    return sorted(out, key=rank)


def decide(rules, key):
    """The winning rule for a key, or None."""
    return next((r for r in rules if r['key'] == key), None)


def all_of(rules, key):
    return [r for r in rules if r['key'] == key]


# ------------------------------------------------------------------ answers

def _notify(q, effects):
    for fn in _listeners:
        try:
            fn(q, effects)
        except Exception:
            traceback.print_exc()


def answer(qid, value=None, similar=False, unsure=False, skip=False):
    q = get(qid)
    if not q:
        raise KeyError(qid)
    if q['state'] not in ('open', 'stale'):
        raise ValueError('this question was already answered; undo it first')
    if skip:
        state, value = 'skipped', None
    elif unsure:
        state, value = 'unsure', None
    else:
        value = _check_value(q, value)
        state = 'answered'
    effects = {}
    if state == 'answered':
        g = GENERATORS.get(q['template'])
        effects = (g.on_answer(q, value, similar) if g else APPLY.get(q['template'], _apply_none)(q, value, similar)) or {}
    elif q['source'] == 'agent':
        effects = {'deliver': True}
    with _lock, db.tx() as w:
        w.execute('UPDATE questions SET state = ?, answer = ?, answered_at = ?, effects = ?, updated_at = ? WHERE id = ?',
                  (state, json.dumps({'value': value, 'similar': bool(similar), 'state': state}), db.now_ms(),
                   json.dumps(effects), db.now_ms(), qid))
    q = get(qid)
    _notify(q, effects)
    return {'question': q, 'effects': effects}


def undo(qid):
    """Take an answer back: its rule goes, labels and set-asides are reverted, and the question reopens."""
    r = db.conn().execute('SELECT * FROM questions WHERE id = ?', (qid,)).fetchone()
    if not r:
        raise KeyError(qid)
    if r['source'] == 'agent' and r['state'] == 'answered':
        raise ValueError('answers to Claude were already delivered')
    effects = json.loads(r['effects'] or '{}')
    with _lock, db.tx() as w:
        w.execute('DELETE FROM rules WHERE question_id = ?', (qid,))
        w.execute('DELETE FROM set_aside WHERE question_id = ?', (qid,))
        w.execute("UPDATE questions SET state = 'open', answer = NULL, answered_at = NULL, effects = NULL, updated_at = ? WHERE id = ?",
                  (db.now_ms(), qid))
    if effects.get('labelled'):
        from . import board
        try:
            board.assign(effects['job_id'], effects['labelled'], None)
        except Exception:
            traceback.print_exc()
    if effects.get('kept_before') is not None and effects.get('job_id') is not None:
        from . import board
        try:
            board.keep(effects['job_id'], effects['kept_before'])
        except Exception:
            traceback.print_exc()
    q = get(qid)
    _notify(q, {'replan': True, 'undone': True, 'job_id': effects.get('job_id')})
    return {'question': q}


def _check_value(q, value):
    vals = [o['value'] for o in q['options'] if not o.get('disabled')]
    if q['type'] == 'name':
        if value in vals:
            return value
        if not isinstance(value, str) or not value.strip() or len(value.strip()) > 80 or re.search(r'[/\\\0\n]', value):
            raise ValueError('type a folder name (no slashes), or pick one of the options')
        return value.strip()
    if q['type'] == 'text':
        if not isinstance(value, str) or not value.strip():
            raise ValueError('type an answer')
        return value.strip()[:2000]
    if q['type'] == 'multi':
        if not isinstance(value, list) or not value or any(v not in vals for v in value):
            raise ValueError('pick one or more of the options')
        return value
    if value not in vals:
        raise ValueError('pick one of the options')
    return value


def _apply_none(q, value, similar):
    return {}


# ------------------------------------------------------------------ Files templates

BACKUPISH = re.compile(r'(^|[ _-])(backups?|old|archives?|time machine|bak|copy of)([ _-]|$)', re.I)


def _short(p, n=2):
    parts = p.rstrip('/').split('/')
    return '/'.join(parts[-n:]) if len(parts) > n else p


def files_questions(rid, res, rules):
    """Questions from one Files organizer run: every registered Files generator (F1-F9), in order."""
    ctx = {'rid': rid, 'res': res, 'rules': rules, 'folder': res['folder'], 'cards': {c['type']: c for c in res['cards']},
           'base': dict(source='files', organizer='files', run_id=rid)}
    out = []
    for g in GENERATORS.values():
        if g.organizer == 'files':
            out += g.candidates(ctx) or []
    return out


@generator
class _F1(QuestionGenerator):
    """F1 Scope: a backup-looking folder with no scope rule yet."""
    id, organizer = 'F1', 'files'

    def candidates(self, ctx):
        rid, res, rules, folder, cards, base = ctx['rid'], ctx['res'], ctx['rules'], ctx['folder'], ctx['cards'], ctx['base']
        lc = cards.get('loose')
        out = []
        chain = [folder]
        while chain[-1] != os.path.dirname(chain[-1]) and paths.under_roots(os.path.dirname(chain[-1])):
            chain.append(os.path.dirname(chain[-1]))
        backupish = next((p for p in chain if BACKUPISH.search(os.path.basename(p))), None)
        # A part of the folder that Understand found to be a backup copy (WP-F1): asked in plain words, with what was
        # measured ("94 % of its files are identical to Documents").
        for row in (res.get('understanding') or {}).get('rows') or []:
            if row.get('kind') != 'backup' or row.get('answered') or row.get('source') == 'you' or not row.get('dir'):
                continue
            ov = (row.get('facts') or {}).get('overlap')
            out.append(dict(base, key=f'F1:{row["path"]}', template='F1', folder=row['path'], type='single', reach=4,
                            prompt=f'Is `{row["name"]}` a copy you keep as-is, or a folder you still use?',
                            why=(f'{ov["pct"]} % of its files are identical to {ov["with"]}. ' if ov else 'Its name looks like a backup. ') +
                                'A copy kept as-is only loses exact copies of files kept elsewhere, and junk.',
                            consequence=f'Decides what happens inside `{row["name"]}` ({row["files"]:,} files).',
                            about=[{'path': row['path'], 'label': row['name'], 'size': row.get('bytes')}],
                            options=[{'value': 'frozen', 'label': 'A copy I keep as-is', 'hint': 'only exact copies and junk are cleaned'},
                                     {'value': 'working', 'label': 'A folder I still use', 'hint': 'tidied like the rest'}],
                            proposed='frozen', n=row['files'], uncertainty=1.0, risk=1.0, meta={'node': row['path']}))
        if backupish and not decide(rules, 'scope') and res['cards'] and not any(q['folder'] == backupish for q in out):
            out.append(dict(base, key=f'F1:{backupish}', template='F1', folder=backupish, type='single', reach=4,
                            prompt=f'Should `{_short(backupish)}` stay as it is, or do you still change things in it?',
                            why='Its name looks like a backup. A backup kept as it is only gets exact copies and junk cleaned.',
                            consequence='Applies to this folder and everything inside it.',
                            options=[{'value': 'frozen', 'label': 'Keep it as it is', 'hint': 'only exact copies and junk get cleaned'},
                                     {'value': 'working', 'label': 'I still use it', 'hint': 'every kind of suggestion'}],
                            proposed='frozen', n=res['stats']['files'], uncertainty=1.0, risk=1.0))
        return out

    def on_answer(self, q, value, similar):
        return _a_f1(q, value, similar)

@generator
class _F2(QuestionGenerator):
    """F2 Grouping for loose files."""
    id, organizer = 'F2', 'files'

    def candidates(self, ctx):
        rid, res, rules, folder, cards, base = ctx['rid'], ctx['res'], ctx['rules'], ctx['folder'], ctx['cards'], ctx['base']
        lc = cards.get('loose')
        out = []
        lc = cards.get('loose')
        if lc and not decide(rules, 'choice:loose'):
            samples = [e for it in lc['items'] for e in it['examples']][:6]
            disabled = set((lc.get('choices') or {}).get('disabled') or [])
            out.append(dict(base, key=f'F2:{folder}', template='F2', folder=folder, type='single', reach=3,
                            prompt=f'How should the {lc["count"]} loose files in `{_short(folder)}` be filed?',
                            why='They sit directly in the folder. Existing folders that fit always come first.',
                            consequence='Shapes the “loose files” suggestion here; nothing moves until you accept it.',
                            about=[{'path': os.path.join(folder, s), 'label': s} for s in samples],
                            options=[{'value': 'type', 'label': 'By type'},
                                     {'value': 'year', 'label': 'By year', 'disabled': 'year' in disabled,
                                      'hint': 'dates look like copy dates' if 'year' in disabled else None},
                                     {'value': 'leave', 'label': 'Leave them'}],
                            proposed='type', n=lc['count'], uncertainty=0.8, risk=1.0))
        return out

    def on_answer(self, q, value, similar):
        return _a_f2(q, value, similar)

@generator
class _F4(QuestionGenerator):
    """F4 Pattern: several files named alike going to an existing folder."""
    id, organizer = 'F4', 'files'

    def candidates(self, ctx):
        rid, res, rules, folder, cards, base = ctx['rid'], ctx['res'], ctx['rules'], ctx['folder'], ctx['cards'], ctx['base']
        lc = cards.get('loose')
        out = []
        if lc:
            pats = {}
            for o in lc['ops']:
                if o['op'] == 'move' and o.get('pattern'):
                    pats.setdefault((o['pattern'], os.path.basename(os.path.dirname(o['dst']))), []).append(o['src'])
            for (pat, target), srcs in pats.items():
                if len(srcs) < 2 or any(r['matcher'].get('pattern') == pat for r in all_of(rules, 'pattern')):
                    continue
                out.append(dict(base, key=f'F4:{folder}:{pat}', template='F4', folder=folder, type='single', reach=2.5,
                                prompt=f'{len(srcs)} files are named like `{pat} …`. Always file them into `{target}/`?',
                                why='A folder with that name already exists here.',
                                consequence='“Always” makes a rule for every folder; “Just these” only answers this time.',
                                about=[{'path': s, 'label': os.path.basename(s)} for s in srcs[:6]],
                                options=[{'value': 'always', 'label': 'Always'}, {'value': 'just', 'label': 'Just these'},
                                         {'value': 'no', 'label': 'No'}],
                                proposed='always', n=len(srcs), uncertainty=0.7, risk=1.0, meta={'pattern': pat, 'target': target}))
        return out

    def on_answer(self, q, value, similar):
        return _a_f4(q, value, similar)

@generator
class _F3(QuestionGenerator):
    """F3 Wrapper: named wrappers (Drive downloads, numbered archives), not obvious X/X chains."""
    id, organizer = 'F3', 'files'

    def candidates(self, ctx):
        rid, res, rules, folder, cards, base = ctx['rid'], ctx['res'], ctx['rules'], ctx['folder'], ctx['cards'], ctx['base']
        lc = cards.get('loose')
        out = []
        wc = cards.get('wrappers')
        if wc:
            excluded = {p for r in all_of(rules, 'exclude:wrappers') for p in r['matcher'].get('paths', [])}
            for it in wc['items']:
                if it['folder'] in excluded or it['why'].startswith('a folder that only holds') or it['why'] == 'macOS zip metadata':
                    continue
                out.append(dict(base, key=f'F3:{it["folder"]}', template='F3', folder=folder, type='single', reach=1,
                                prompt=f'`{os.path.basename(it["folder"])}` only wraps {it["items"]} items. Flatten it?',
                                why=f'It looks like {it["why"]}.',
                                consequence=f'Flatten moves its contents into `{_short(it["into"] or folder)}`; identical files go to the Recycle Bin.',
                                about=[{'path': it['folder']}],
                                options=[{'value': 'flatten', 'label': 'Flatten'}, {'value': 'leave', 'label': 'Leave it'}],
                                proposed='flatten', n=it['items'], uncertainty=0.6, risk=2.0, meta={'wrapper': it['folder']}))
        return out

    def on_answer(self, q, value, similar):
        return _a_f3(q, value, similar)

@generator
class _F5(QuestionGenerator):
    """F5 Keeper: the same files in two folders and the keeper was a coin toss."""
    id, organizer = 'F5', 'files'

    def candidates(self, ctx):
        rid, res, rules, folder, cards, base = ctx['rid'], ctx['res'], ctx['rules'], ctx['folder'], ctx['cards'], ctx['base']
        lc = cards.get('loose')
        out = []
        for t in ('duplicates', 'dupfolders'):
            c = cards.get(t)
            if not c:
                continue
            for pair in c.get('keeper_ties', [])[:6]:
                a, b, n = pair['keep'], pair['other'], pair['files']
                if any(r['matcher'].get('pair') == sorted([a, b]) for r in all_of(rules, 'prefer')):
                    continue
                out.append(dict(base, key=f'F5:{min(a, b)}|{max(a, b)}', template='F5', folder=folder, type='single', reach=1.5,
                                prompt=f'The same {n} file{"s are" if n != 1 else " is"} in `{_short(a)}` and `{_short(b)}`. Keep the copies in…',
                                why='Neither folder looks more like the original (same kind of place, clean names).',
                                consequence='The other copies go to the Recycle Bin when you accept the duplicates suggestion.',
                                about=[{'path': a}, {'path': b}],
                                options=[{'value': a, 'label': _short(a)}, {'value': b, 'label': _short(b)},
                                         {'value': 'ask', 'label': 'Ask each time'}],
                                proposed=a, n=n, uncertainty=0.9, risk=2.0, meta={'pair': sorted([a, b])}))
        return out

    def on_answer(self, q, value, similar):
        return _a_f5(q, value, similar)

@generator
class _F6(QuestionGenerator):
    """F6 Versions with unclear dates."""
    id, organizer = 'F6', 'files'

    def candidates(self, ctx):
        rid, res, rules, folder, cards, base = ctx['rid'], ctx['res'], ctx['rules'], ctx['folder'], ctx['cards'], ctx['base']
        lc = cards.get('loose')
        out = []
        for a in res.get('ask', []):
            if a.get('type') != 'F6':
                continue
            files = a['files']
            newest = os.path.basename(files[0])
            out.append(dict(base, key='F6:' + '|'.join(sorted(files)), template='F6', folder=folder, type='single', reach=1,
                            prompt=f'Are these versions of one document? Newest looks like `{newest}`.',
                            why='Their dates are within two minutes of each other, or the newest is much smaller.',
                            consequence='Versions keep the newest in place and move older ones to `_versions/`. Nothing is deleted.',
                            about=[{'path': f} for f in files[:6]],
                            options=[{'value': 'newest', 'label': f'Keep {newest} in place', 'hint': 'older → _versions/'},
                                     {'value': 'different', 'label': 'Different documents'}],
                            proposed='newest', n=len(files), uncertainty=0.9, risk=1.0, meta={'files': files}))
        return out

    def on_answer(self, q, value, similar):
        return _a_f6(q, value, similar)

@generator
class _F8(QuestionGenerator):
    """F8 Archive and its extracted folder."""
    id, organizer = 'F8', 'files'

    def candidates(self, ctx):
        rid, res, rules, folder, cards, base = ctx['rid'], ctx['res'], ctx['rules'], ctx['folder'], ctx['cards'], ctx['base']
        lc = cards.get('loose')
        out = []
        ac = cards.get('archive')
        if ac and not decide(rules, 'choice:archive'):
            for it in ac['items'][:4]:
                out.append(dict(base, key=f'F8:{it["zip"]}', template='F8', folder=os.path.dirname(it['zip']), type='single', reach=1,
                                prompt=f'`{os.path.basename(it["zip"])}` and `{os.path.basename(it["folder"])}/` hold the same {it["files"]} files. Keep…',
                                why='Every entry in the zip (name, size, CRC-32) matches a file in the folder.',
                                consequence='The other one goes to the Recycle Bin when you accept the archive suggestion. Applies to this folder.',
                                about=[{'path': it['zip'], 'size': it['zip_size']}, {'path': it['folder'], 'size': it['folder_size']}],
                                options=[{'value': 'folder', 'label': 'The folder'}, {'value': 'zip', 'label': 'The zip'},
                                         {'value': 'both', 'label': 'Both'}],
                                proposed='folder', n=it['files'], uncertainty=0.5, risk=2.0))
        return out

    def on_answer(self, q, value, similar):
        return _a_f8(q, value, similar)

@generator
class _F7(QuestionGenerator):
    """F7 Same project: two folders whose names say they are one project."""
    id, organizer = 'F7', 'files'

    def candidates(self, ctx):
        out = []
        for a in ctx['res'].get('ask', []):
            if a.get('type') != 'F7':
                continue
            x, y = a['pair']
            out.append(dict(ctx['base'], key=f'F7:{x}|{y}', template='F7', folder=ctx['folder'], type='single', reach=1.5,
                            prompt=f'Are `{_short(x)}` and `{_short(y)}` the same project?',
                            why='Their names match once copy and version words are left out.',
                            consequence='“Same” suggests moving the older one next to the newer one, into `_versions/`. Nothing is deleted.',
                            about=[{'path': x}, {'path': y}],
                            options=[{'value': 'same', 'label': 'Same project'}, {'value': 'different', 'label': 'Different'}],
                            proposed='same', n=2, uncertainty=0.8, risk=1.0, meta={'pair': [x, y]}))
        return out

    def on_answer(self, q, value, similar):
        a, b = q['meta']['pair']
        add_rule('files', 'global', None, 'same', value,
                 f'`{_short(a)}` and `{_short(b)}` are {"one project" if value == "same" else "different projects"}', matcher={'pair': [a, b]},
                 question_id=q['id'])
        return _replan_files(q)


@generator
class _F9(QuestionGenerator):
    """F9 Cluster: files that read alike, from the suggested structure; the answer names their folder."""
    id, organizer = 'F9', 'files'

    def candidates(self, ctx):
        out = []
        for a in ctx['res'].get('ask', []):
            if a.get('type') != 'F9':
                continue
            n = len(a['files'])
            kw = ', '.join(a.get('keywords') or []) or 'similar names'
            out.append(dict(ctx['base'], key=f"F9:{ctx['folder']}:{a['cluster']}", template='F9', folder=ctx['folder'], type='name', reach=2,
                            prompt=f'These {n} files look related ({kw}). Folder name:',
                            why='A local embedding model finds them alike by name and first words.',
                            consequence='A name makes a “suggested structure” card that files them into that folder; nothing moves until you accept it.',
                            about=[{'path': p} for p in a['files'][:6]],
                            options=[{'value': a['suggested'], 'label': a['suggested']}, {'value': '__none', 'label': 'Not a group'}],
                            proposed=a['suggested'], n=n, uncertainty=0.8, risk=1.0, effort=1,
                            meta={'cluster': a['cluster'], 'files': a['files']}))
        return out

    def on_answer(self, q, value, similar):
        name = None if value == '__none' else value
        add_rule('files', 'folder', q['folder'], 'cluster', {'name': name},
                 f'{len(q["meta"]["files"])} related files in `{_short(q["folder"])}`: ' + (f'folder “{name}”' if name else 'not a group'),
                 matcher={'cluster': q['meta']['cluster']}, question_id=q['id'])
        return _replan_files(q)


@generator
class _F10(QuestionGenerator):
    """F10 Rename (decision 8, asked every run): give the loose documents the name of their kind, with an example per kind
    ("2024-03 Statement – Chase.pdf"). Photos, units and other apps' files are never renamed. The last answer is the
    default; the question comes back on the next run (its key carries the run)."""
    id, organizer = 'F10', 'files'

    def candidates(self, ctx):
        from . import files_proposal
        from .attributes import item as item_mod
        card = ctx['cards'].get('loose')
        if not card:
            return []
        srcs = [o['src'] for o in card.get('ops') or [] if o.get('op') == 'move' and item_mod.family_of(os.path.basename(o['src'])) == 'document']
        if len(srcs) < 3:
            return []
        items = files_proposal.doc_items(srcs[:200], ctx['folder'])
        kinds = {}
        for it in items:
            sug = it['facets'].get('suggested_name')
            t = it['facets'].get('doc_title')
            if sug and t and sug != it['name']:
                kinds.setdefault(t, []).append((it['name'], sug))
        n = sum(len(v) for v in kinds.values())
        if n < 3:
            return []
        last = decide(ctx['rules'], 'choice:rename')
        ex = [{'kind': k, 'count': len(v), 'from': v[0][0], 'to': v[0][1]} for k, v in sorted(kinds.items(), key=lambda kv: -len(kv[1]))[:4]]
        return [dict(ctx['base'], key=f"F10:{ctx['folder']}:{ctx['rid']}", template='F10', folder=ctx['folder'], type='single', reach=2,
                     prompt=f'Rename {n} documents to one pattern?',
                     why='; '.join(f'{e["count"]} {e["kind"].lower()}{"s" if e["count"] != 1 and not e["kind"].endswith("s") else ""}: “{e["from"]}” → “{e["to"]}”' for e in ex)
                         + ('. Last time you said ' + ('yes.' if last['value'] == 'rename' else 'no.') if last else '.'),
                     consequence='Only loose documents being filed get the new name; photos, projects and other apps’ files keep theirs.',
                     about=[{'path': p} for p in srcs[:6]],
                     options=[{'value': 'keep', 'label': 'Keep their names', 'hint': None},
                              {'value': 'rename', 'label': 'Rename them', 'hint': ex[0]['to'] if ex else None}],
                     proposed=(last or {}).get('value') or 'keep', n=n, uncertainty=0.7, risk=1.0, meta={'examples': ex})]

    def on_answer(self, q, value, similar):
        add_rule('files', 'folder', q['folder'], 'choice:rename', value,
                 f'Loose documents in `{_short(q["folder"])}` ' + ('get the name of their kind' if value == 'rename' else 'keep their names'), question_id=q['id'])
        return _replan_files(q)


@generator
class _F11(QuestionGenerator):
    """F11 Projects inside a backup (decision 7, asked per backup): pull the code projects out whole into Code/, or keep the
    backup as it was (the default). Evidence: the projects' names."""
    id, organizer = 'F11', 'files'

    def candidates(self, ctx):
        res, rules, folder, base = ctx['res'], ctx['rules'], ctx['folder'], ctx['base']
        out = []
        for row in (res.get('understanding') or {}).get('rows') or []:
            f = row.get('facts') or {}
            if row.get('kind') != 'backup' or not row.get('dir') or (f.get('projects') or 0) < 2:
                continue
            if decide(rules_for('files', row['path']), 'choice:pull_projects'):
                continue
            projs = f.get('project_paths') or []
            out.append(dict(base, key=f'F11:{row["path"]}', template='F11', folder=row['path'], type='single', reach=3.5,
                            prompt=f'`{row["name"]}` holds {f["projects"]} code projects. Pull them out into Code/, or keep the backup as it was?',
                            why='Projects move only whole, never broken apart. Pulled out, each keeps everything inside it.',
                            consequence=f'“Pull them out” moves each project folder whole into `Code/` at the top of `{_short(folder)}`; nothing else in the backup changes.',
                            about=[{'path': pp, 'label': os.path.basename(pp)} for pp in projs[:8]],
                            options=[{'value': 'keep', 'label': 'Keep the backup as it was', 'hint': 'Default'},
                                     {'value': 'pull', 'label': 'Pull the projects out into Code/', 'hint': 'each moved whole'}],
                            proposed='keep', n=max(len(projs), f['projects']), uncertainty=0.9, risk=1.0,
                            meta={'node': row['path'], 'projects': projs, 'evidence': [{'path': pp, 'family': 'code', 'name': os.path.basename(pp)} for pp in projs[:8]]}))
        return out

    def on_answer(self, q, value, similar):
        add_rule('files', 'folder', q['folder'], 'choice:pull_projects', value,
                 f'Code projects in `{_short(q["folder"])}` ' + ('are pulled out into Code/, whole' if value == 'pull' else 'stay in the backup as they were'), question_id=q['id'])
        return {'replan': True, 'folder': q['folder']}


# Folder names that mean the same thing (WP-C10: "Docs and Documents hold the same kinds of files: merge into Documents?").
SAME_NAMES = [('documents', 'docs', 'my documents', 'document', 'papers'), ('photos', 'pictures', 'images', 'my pictures', 'pics', 'photo'),
              ('downloads', 'download'), ('music', 'my music', 'songs'), ('videos', 'movies', 'my videos', 'video'), ('code', 'projects', 'src', 'dev', 'repos')]


def _same_name(a, b):
    a, b = a.lower().strip(), b.lower().strip()
    if a == b:
        return False
    return any(a in g and b in g for g in SAME_NAMES)


@generator
class _F12(QuestionGenerator):
    """F12 Merging owner folders: two sibling folders whose names mean the same and that hold the same kinds of files.
    Never a merge without asking (DECISION-TREE §6.6); the default keeps both."""
    id, organizer = 'F12', 'files'

    def candidates(self, ctx):
        res, folder, base = ctx['res'], ctx['folder'], ctx['base']
        rows = [r for r in (res.get('understanding') or {}).get('rows') or [] if r.get('dir') and r.get('kind') not in ('owned', 'repository', 'code', 'git', 'backup', 'empty')]
        out = []
        seen = set()
        for i, a in enumerate(rows):
            for b in rows[i + 1:]:
                if os.path.dirname(a['path']) != os.path.dirname(b['path']) or not _same_name(a['name'], b['name']):
                    continue
                ma, mb = set(((a.get('facts') or {}).get('mix') or {}).keys()), set(((b.get('facts') or {}).get('mix') or {}).keys())
                if ma and mb and not (ma & mb):
                    continue
                # The usual name of the pair wins (Documents over Docs), else the fuller folder.
                canon = lambda r: next((0 if r['name'].lower().strip() == g[0] else 1 for g in SAME_NAMES if r['name'].lower().strip() in g), 1)
                keep, other = sorted((a, b), key=lambda r: (canon(r), -(r.get('files') or 0)))
                key = f'F12:{keep["path"]}+{other["path"]}'
                if key in seen or decide(rules_for('files', other['path']), 'choice:merge_into'):
                    continue
                seen.add(key)
                out.append(dict(base, key=key, template='F12', folder=other['path'], type='single', reach=3,
                                prompt=f'`{other["name"]}` and `{keep["name"]}` hold the same kinds of files. Merge them into `{keep["name"]}`?',
                                why=f'Two folders for one thing make files hard to find: {plural(other.get("files") or 0, "file")} in `{other["name"]}`, '
                                    f'{plural(keep.get("files") or 0, "file")} in `{keep["name"]}`.',
                                consequence=f'“Merge” moves what is in `{other["name"]}` into `{keep["name"]}` (a name already there stays put); your folders are never merged without asking.',
                                about=[{'path': other['path'], 'label': other['name']}, {'path': keep['path'], 'label': keep['name']}],
                                options=[{'value': 'keep', 'label': 'Keep both', 'hint': 'Default'},
                                         {'value': 'merge', 'label': f'Merge into {keep["name"]}', 'hint': f'{plural(other.get("files") or 0, "file")} move'}],
                                proposed='keep', n=max(1, other.get('files') or 0), uncertainty=0.8, risk=1.5,
                                meta={'into': keep['path'], 'from': other['path'],
                                      'evidence': [{'path': other['path'], 'family': 'folder', 'name': other['name']}, {'path': keep['path'], 'family': 'folder', 'name': keep['name']}]}))
        return out

    def on_answer(self, q, value, similar):
        add_rule('files', 'folder', q['meta']['from'], 'choice:merge_into', {'merge': value == 'merge', 'into': q['meta']['into']},
                 f'`{os.path.basename(q["meta"]["from"])}` ' + (f'merges into `{os.path.basename(q["meta"]["into"])}`' if value == 'merge' else 'stays its own folder'),
                 question_id=q['id'])
        return {'replan': True, 'folder': q['folder']}


def plural(n, w):
    return f'{n:,} {w}{"" if n == 1 else "s"}'


# ------------------------------------------------------------------ Claude's review, asked (WP-C10)
#
# A review verdict Claude was unsure of, or one that disagrees with a confident local reading, is an "ask" (agent_verdicts
# outcome 'ask'). Clarify asks them grouped by what was proposed and what Claude saw, with the items as evidence:
# photos as thumbnails (template RV, in the photos organization of those photos), documents as redacted snippets
# (template RD, in the files organization of their folder). The answer is the owner's label, which always wins.

def _review_asks(sha1s=None, within=None):
    c = db.conn()
    try:
        rows = [dict(r) for r in c.execute("SELECT v.batch, v.n, v.org, v.file_id, v.sha1, v.facet, v.proposed, v.verdict, v.value, v.reason, f.path FROM agent_verdicts v "
                                           "LEFT JOIN files f ON f.id = v.file_id WHERE v.outcome = 'ask' AND v.purpose = 'review' ORDER BY v.created_at")]
    except Exception:
        return []
    done = {r[0] for r in c.execute('SELECT sha1 FROM labels')} | {r[0] for r in c.execute("SELECT sha1 FROM facet_labels WHERE source = 'owner'")}
    out = []
    for r in rows:
        if not r['sha1'] or r['sha1'] in done:
            continue
        if sha1s is not None and r['sha1'] not in sha1s:
            continue
        if within and not (r['path'] and paths.is_within(r['path'], within)):
            continue
        out.append(r)
    return out


def review_photo_questions(job_id, d, base):
    """RV: Claude's review asks about this job's photos, one card per (what it was filed as, what Claude saw)."""
    from .model import MODEL
    names = {c['key']: c['name'] for c in MODEL.categories} if MODEL.categories else {}
    by_sha = {p['sha1']: p for p in d.photos if p.get('sha1')}
    groups = {}
    for r in _review_asks(set(by_sha)):
        groups.setdefault((r['proposed'] or '', r['value'] or ''), []).append(r)
    out = []
    for (prop, val), rs in sorted(groups.items(), key=lambda kv: -len(kv[1])):
        ids = [by_sha[r['sha1']]['id'] for r in rs]
        label = lambda k: names.get(k, k or 'something else')
        unsure = not val
        opts = ([{'value': val, 'label': label(val), 'hint': 'Claude’s reading'}] if val else []) + \
               ([{'value': prop, 'label': label(prop), 'hint': 'as filed'}] if prop else [])
        if unsure or len(opts) < 2:
            opts = [{'value': k, 'label': n} for k, n in list(names.items())[:6]]
        n = len(rs)
        reasons = [r['reason'] for r in rs if r.get('reason')][:2]
        out.append(dict(base, key=f'RV:{job_id}:{prop}:{val}', template='RV', type='single', reach=2.5,
                        prompt=(f'Claude couldn’t tell what {"this photo is" if n == 1 else f"these {n} photos are"} (filed as {label(prop)}). What {"is it" if n == 1 else "are they"}?'
                                if unsure else f'Claude looked at {"a photo" if n == 1 else f"{n} photos"} filed as {label(prop)} and thinks {"it is" if n == 1 else "they are"} {label(val)}. Which is right?'),
                        why=('Claude’s look and the local model disagree. ' if not unsure else 'Claude looked and wasn’t sure. ') + (f'Claude: “{reasons[0]}”' if reasons else ''),
                        consequence='Your answer labels them (your labels always win) and moves them with the next proposal.',
                        about=[{'path': by_sha[r['sha1']]['path'], 'sha1': r['sha1'], 'id': by_sha[r['sha1']]['id']} for r in rs[:12]],
                        options=opts, proposed=(val or prop) if not unsure else (opts[0]['value'] if opts else None), n=n, uncertainty=1.0, risk=1.0,
                        meta={'ids': ids, 'evidence': [{'ref': f'{r["batch"]}#{r["n"]}', 'id': r['file_id'], 'sha1': r['sha1'], 'family': 'image'} for r in rs[:12]]}))
    return out


def refresh_review_documents(folders):
    """RD questions for the folders an organization covers, now (after a review's verdicts)."""
    n = 0
    for f in folders or []:
        qs = GENERATORS['RD'].candidates({'folder': f, 'base': dict(source='files', organizer='files', run_id=None)})
        upsert(qs)
        n += len(qs)
    return n


def ask_profile(body):
    """PF (WP-C10): a question from the library profile, made by the server: is this person someone to name folders after,
    are two names one entity. Its answer goes back to the server, which corrects the profile and the library."""
    target = body.get('target')
    if target not in ('person', 'entity'):
        raise ValueError('target is person or entity')
    ev = [e for e in (body.get('evidence') or []) if isinstance(e, dict) and e.get('path')][:8]
    key = f'PF:{body.get("org")}:{target}:{body.get("id")}'
    upsert([dict(source='agent', organizer=body.get('organizer') or 'files', template='PF', key=key, folder=body.get('folder'), job_id=body.get('job_id'),
                 run_id=body.get('run_id'), thread_id=body.get('thread_id'), type='name' if target == 'person' else 'single',
                 prompt=str(body.get('prompt') or '')[:600], why=str(body.get('why') or '')[:600] or None,
                 about=[{'path': e['path'], **({'sha1': e['sha1']} if e.get('sha1') and e.get('family') == 'image' else {})} for e in ev],
                 options=[o for o in (body.get('options') or []) if isinstance(o, dict) and o.get('value')][:4],
                 proposed=((body.get('options') or [{}])[0] or {}).get('value'), n=max(1, int(body.get('n') or 1)), uncertainty=1, risk=1, reach=3,
                 meta={'org': body.get('org'), 'target': target, 'id': body.get('id'), 'into': body.get('into'),
                       'evidence': [{k: e.get(k) for k in ('ref', 'id', 'sha1', 'path', 'family', 'name') if e.get(k) is not None} for e in ev]})])
    r = db.conn().execute('SELECT id FROM questions WHERE key = ?', (key,)).fetchone()
    return get(r['id'])


def _a_pf(q, value, similar):
    m = q['meta']
    if m['target'] == 'person':
        body = {'target': 'person', 'id': m['id'], 'action': 'remove' if value == 'remove' else 'confirm' if value == 'confirm' else 'rename'}
        if body['action'] == 'rename':
            body['label'] = value
    else:
        if value != 'merge':
            return {}
        body = {'target': 'entity', 'id': m['id'], 'action': 'merge', 'into': m.get('into')}
    try:
        web.post('/api/internal/profile-answers', {'org': m['org'], **body})
    except Exception:
        traceback.print_exc()
    return {'profile': True}


def ask_rule(rule, sim, where, folders):
    """R2 (WP-C11, ask before a habit becomes a rule): Claude proposes a rule; the owner sees what it would do (Simulate) and
    turns it on, or not. A proposed rule changes nothing."""
    n = sim.get('matched') or 0
    prec = sim.get('precision')
    key = f'R2:{rule["id"]}'
    upsert([dict(source='agent', organizer=where.get('organizer') or 'files', template='R2', key=key, folder=where.get('folder'), job_id=where.get('job_id'),
                 run_id=where.get('run_id'), thread_id=where.get('thread_id'), type='single',
                 prompt=f'Make this a rule? {rule.get("name")}',
                 why=f'It matches {n:,} item{"s" if n != 1 else ""} here and would change {sim.get("changes") or 0:,}' +
                     (f'; it agrees with {round(100 * prec)} % of the {sim["n_labelled"]} labelled ones.' if prec is not None else '; none of them is labelled yet.'),
                 consequence='A rule keeps deciding this for new files too, in every organization it fits. You can Forget it any time (Settings → Assistant).',
                 about=[{'path': e['path'], 'label': e['name']} for e in (sim.get('examples') or [])[:6]],
                 options=[{'value': 'on', 'label': 'Turn it on', 'hint': f'{sim.get("changes") or 0} change{"" if (sim.get("changes") or 0) == 1 else "s"}'}, {'value': 'no', 'label': 'Not as a rule', 'hint': 'Default'}],
                 proposed='no', n=max(1, n), uncertainty=0.8, risk=1.5, reach=3,
                 meta={'rule': rule['id'], 'folders': list(folders)[:20],
                       'evidence': [{'path': e['path'], 'name': e['name'], 'family': item_family(e['path'])} for e in (sim.get('examples') or [])[:6]]})])
    r = db.conn().execute('SELECT id FROM questions WHERE key = ?', (key,)).fetchone()
    return get(r['id'])


def _a_r2(q, value, similar):
    from . import rules2
    if value != 'on':
        return {}
    items = rules2.items_for(q['meta'].get('folders') or []) if q['meta'].get('folders') else []
    r = rules2.approve(q['meta']['rule'], items)
    return {'replan': True, 'rule2': q['meta']['rule'], 'written': r['written']}


def _a_rv(q, value, similar):
    from . import board
    board.assign(q['job_id'], q['meta']['ids'], value, source='review')
    return {'labelled': q['meta']['ids'], 'job_id': q['job_id'], 'photos': True}


@generator
class _RD(QuestionGenerator):
    """RD: Claude's review asks about documents of this folder (their type), with redacted snippets as evidence."""
    id, organizer = 'RD', 'files'

    def candidates(self, ctx):
        folder, base = ctx['folder'], ctx['base']
        groups = {}
        for r in _review_asks(within=folder):
            if r['facet'] != 'doc_type':
                continue
            groups.setdefault((r['proposed'] or '', r['value'] or ''), []).append(r)
        out = []
        word = lambda k: (k or 'unknown').replace('.', ' ').replace('_', ' ')
        for (prop, val), rs in sorted(groups.items(), key=lambda kv: -len(kv[1])):
            n = len(rs)
            opts = [x for x in ([{'value': val, 'label': word(val), 'hint': 'Claude’s reading'}] if val else []) +
                    ([{'value': prop, 'label': word(prop), 'hint': 'the local reading'}] if prop else [])]
            if len(opts) < 2:
                opts.append({'value': 'other', 'label': 'Something else', 'hint': 'left where it is'})
            out.append(dict(base, key=f'RD:{folder}:{prop}:{val}', template='RD', folder=folder, type='single', reach=2.5,
                            prompt=f'{"Is this document" if n == 1 else f"Are these {n} documents"} {word(val) if val else "of a kind Claude couldn’t tell"}' +
                                   (f', or {word(prop)}?' if prop and val else '?'),
                            why='Claude read the first lines (identifiers blanked out) and the local reading disagrees.' if val else 'Claude read the first lines and wasn’t sure.',
                            consequence='Your answer sets their type (your labels always win), which decides where they are filed.',
                            about=[{'path': r['path'], 'label': os.path.basename(r['path'])} for r in rs[:8] if r['path']],
                            options=opts, proposed=opts[0]['value'], n=n, uncertainty=1.0, risk=1.0,
                            meta={'sha1s': [r['sha1'] for r in rs], 'evidence': [{'ref': f'#{r["file_id"]}', 'id': r['file_id'], 'sha1': r['sha1'], 'path': r['path'], 'family': 'document'}
                                                                                 for r in rs[:8] if r['path']]}))
        return out

    def on_answer(self, q, value, similar):
        from .attributes import set_label
        if value != 'other':
            for s in q['meta'].get('sha1s') or []:
                set_label(s, 'doc_type', value, source='owner')
        return {'replan': True, 'folder': q['folder']}


def _replan_files(q):
    return {'replan': True, 'folder': q['folder'], 'run_id': q['run_id']}


def scope_text(folder, value):
    """The scope rule in plain words (also for rules saved with the old "frozen archive / working folder" wording)."""
    if value == 'frozen':
        return f'`{_short(folder)}` stays as it is (a copy you keep as-is): only exact copies and junk are suggested'
    return f'`{_short(folder)}` is a folder you still use: every kind of suggestion is shown'


def _a_f1(q, value, similar):
    add_rule('files', 'folder', q['folder'], 'scope', value, scope_text(q['folder'], value), question_id=q['id'])
    return _replan_files(q)


def _a_f2(q, value, similar):
    label = {'type': 'by type', 'year': 'by year', 'leave': 'left where they are'}[value]
    add_rule('files', 'folder', q['folder'], 'choice:loose', value, f'Loose files in `{_short(q["folder"])}` are filed {label}', question_id=q['id'])
    return _replan_files(q)


def _a_f3(q, value, similar):
    if value == 'leave':
        w = q['meta']['wrapper']
        add_rule('files', 'global', None, 'exclude:wrappers', True, f'Never flatten `{_short(w)}`', matcher={'paths': [w]}, question_id=q['id'])
        return _replan_files(q)
    return {}


def _a_f4(q, value, similar):
    pat, target = q['meta']['pattern'], q['meta']['target']
    if value == 'always':
        add_rule('files', 'global', None, 'pattern', {'target': target, 'mode': 'always'},
                 f'Files named like “{pat} …” go into `{target}/`', matcher={'pattern': pat}, question_id=q['id'])
    elif value == 'no':
        add_rule('files', 'folder', q['folder'], 'pattern', {'target': None, 'mode': 'never'},
                 f'Files named like “{pat} …” stay loose in `{_short(q["folder"])}`', matcher={'pattern': pat}, question_id=q['id'])
    else:
        return {}
    return _replan_files(q)


def _a_f5(q, value, similar):
    if value == 'ask':
        return {}
    pair = q['meta']['pair']
    other = pair[1] if value == pair[0] else pair[0]
    add_rule('files', 'global', None, 'prefer', {'keep': value, 'over': other},
             f'Keep copies in `{_short(value)}` over `{_short(other)}`', matcher={'pair': pair}, question_id=q['id'])
    return _replan_files(q)


def _a_f6(q, value, similar):
    if value == 'different':
        add_rule('files', 'global', None, 'exclude:versions', True, 'Not versions: ' + ', '.join(os.path.basename(f) for f in q['meta']['files'][:4]),
                 matcher={'paths': q['meta']['files']}, question_id=q['id'])
        return _replan_files(q)
    return {}


def _a_f8(q, value, similar):
    label = {'folder': 'keep the extracted folder', 'zip': 'keep the zip', 'both': 'keep both'}[value]
    add_rule('files', 'folder', q['folder'], 'choice:archive', value, f'Archives in `{_short(q["folder"])}`: {label}', question_id=q['id'])
    return _replan_files(q)


# ------------------------------------------------------------------ behaviour (ask before making a rule)

CARD_LABELS = {'junk': 'system junk', 'empty': 'empty folders', 'duplicates': 'duplicate files', 'dupfolders': 'duplicate folders',
               'wrappers': 'wrapper folders', 'versions': 'file versions', 'loose': 'loose files', 'archive': 'archives already extracted',
               'contained': 'numbered copies', 'devjunk': 'developer artefacts'}


def note_accept(card_type, choice, folder):
    """After 3 accepts of one kind in different folders, ask whether to make it a rule. Never silently."""
    choice = choice or ''
    with _lock, db.tx() as w:
        w.execute('INSERT OR IGNORE INTO accept_log (type, choice, folder, created_at) VALUES (?, ?, ?, ?)',
                  (card_type, choice, folder, db.now_ms()))
        n = w.execute('SELECT COUNT(*) FROM accept_log WHERE type = ? AND choice = ?', (card_type, choice)).fetchone()[0]
    if n < 3 or any(r['key'] == f'usual:{card_type}' for r in list_rules('files')):
        return None
    label = CARD_LABELS.get(card_type, card_type)
    upsert([dict(source='behaviour', organizer='files', template='infer', key=f'infer:{card_type}:{choice}', folder=None, type='yesno',
                 prompt=f'You accepted “{label}” suggestions in {n} folders. Show them first from now on?',
                 why='Three consistent accepts. I ask before turning a habit into a rule.',
                 consequence='The suggestion is listed first and marked “usually accepted”. You still accept it each time.',
                 options=[{'value': 'yes', 'label': 'Yes, show first'}, {'value': 'no', 'label': 'No'}],
                 proposed='yes', n=n, uncertainty=0.7, risk=1.0, reach=2, meta={'type': card_type, 'choice': choice})])
    return True


def _a_infer(q, value, similar):
    if value == 'yes':
        t = q['meta']['type']
        add_rule('files', 'global', None, f'usual:{t}', True, f'“{CARD_LABELS.get(t, t)}” suggestions are listed first',
                 provenance='inferred', question_id=q['id'])
        return {'replan': True}
    return {}


# ------------------------------------------------------------------ Photos templates

def photo_questions(job_id):
    """P1 labels near the threshold, P4 bursts, P5 copies whose keeper is not obvious."""
    from . import board
    from .classify import UNSURE
    from .model import MODEL
    d = board.data(job_id)
    names = {c['key']: c['name'] for c in MODEL.categories}
    folder = d.job['folder']
    base = dict(source='photos', organizer='photos', job_id=job_id, folder=folder)
    out = []
    unsure = [p for p in d.photos if p['assigned'] == UNSURE and not p['labelled'] and p['probs']]
    unsure.sort(key=lambda p: -max(p['probs'].values()))
    import numpy as np
    for p in unsure[:8]:
        alts = sorted(p['probs'].items(), key=lambda kv: -kv[1])[:3]
        near = []
        if len(unsure) > 1:
            V = np.stack([d.V[d.index[u['id']]] for u in unsure])
            sims = V @ d.V[d.index[p['id']]]
            near = [unsure[i]['id'] for i in np.argsort(-sims) if sims[i] >= 0.9 and unsure[i]['id'] != p['id']][:40]
        out.append(dict(base, key=f'P1:{job_id}:{p["sha1"]}', template='P1', type='single', reach=1,
                        prompt='This photo is…',
                        why=f'The classifier is unsure (best guess {names.get(alts[0][0], alts[0][0])}, {alts[0][1]:.0%}).',
                        consequence='Your answer labels it and teaches the classifier.' + (f' “Apply to similar” also labels {len(near)} look-alikes.' if near else ''),
                        about=[{'path': p['path'], 'sha1': p['sha1'], 'id': p['id']}],
                        options=[{'value': k, 'label': names.get(k, k)} for k, _ in alts if k in names],
                        proposed=alts[0][0] if alts[0][0] in names else None, similar=bool(near),
                        n=1 + len(near), uncertainty=1 - abs(alts[0][1] - 0.5), risk=1.0, meta={'id': p['id'], 'near': near}))
    decided = {r[0] for r in db.conn().execute('SELECT sha1 FROM set_aside')}
    for s in sorted(d.stacks, key=lambda s: -len(s['members']))[:6]:
        if len(s['members']) < 3:
            continue
        top = d.by_id[s['top']]
        others = [d.by_id[i] for i in s['members'] if i != s['top']]
        if any(o['sha1'] in decided for o in others):
            continue
        out.append(dict(base, key=f'P4:{job_id}:{top["sha1"]}', template='P4', type='yesno', reach=1,
                        prompt=f'Keep only the top pick of these {len(s["members"])} shots?',
                        why='Taken within seconds on the same camera and nearly identical. The top pick is the sharpest, least clipped one.',
                        consequence=f'The other {len(others)} go to the Duplicates folder in the plan (not deleted).',
                        about=[{'path': top['path'], 'sha1': top['sha1'], 'id': top['id'], 'label': 'top pick'}] +
                              [{'path': o['path'], 'sha1': o['sha1'], 'id': o['id']} for o in others[:7]],
                        options=[{'value': 'top', 'label': 'Keep the top pick'}, {'value': 'all', 'label': 'Keep all'}],
                        proposed='top', n=len(s['members']), uncertainty=0.6, risk=2.0,
                        meta={'top': top['id'], 'others': [o['sha1'] for o in others]}))
    for g in d.groups:
        if g['kind'] != 'near':
            continue
        keep, first = d.by_id[g['keep']], d.by_id[g['extras'][0]]
        px = lambda p: (p['width'] or 0) * (p['height'] or 0)
        close = px(first) >= 0.9 * px(keep) and keep['gps'] == first['gps'] and keep['has_exif'] == first['has_exif']
        if not close:
            continue
        members = [keep] + [d.by_id[i] for i in g['extras']][:3]

        def label(p):
            bits = [f'{p["width"]}×{p["height"]}']
            if p['gps']:
                bits.append('GPS')
            if paths.is_whatsapp_name(p['name']):
                bits.append('WhatsApp')
            return f'{p["name"]} ({", ".join(bits)})'
        out.append(dict(base, key=f'P5:{job_id}:' + ','.join(sorted(m['sha1'] for m in members)), template='P5', type='single', reach=1,
                        prompt='Which copy should stay?',
                        why='Near-identical copies with the same resolution and metadata, so the pick was close.',
                        consequence='The others go to the Duplicates folder in the plan.',
                        about=[{'path': m['path'], 'sha1': m['sha1'], 'id': m['id'], 'label': label(m)} for m in members],
                        options=[{'value': str(m['id']), 'label': label(m)} for m in members],
                        proposed=str(keep['id']), n=len(members), uncertainty=0.7, risk=2.0, meta={'keep': keep['id']}))
    try:
        out += clarify_questions(job_id, d, base)
    except Exception:
        traceback.print_exc()
    out += people_questions(job_id, d, base)
    try:
        out += review_photo_questions(job_id, d, base)
    except Exception:
        traceback.print_exc()
    keys = upsert(out)
    retire([f'P1:{job_id}:', f'P4:{job_id}:', f'P5:{job_id}:', f'P2:{job_id}:', f'P3:{job_id}:', f'P6:{job_id}:', f'P7:{job_id}:',
            f'P8:{job_id}:', f'P9:{job_id}:', f'RV:{job_id}:'], set(keys))
    return len(out)


def _about(d, ids, n=8):
    step = max(1, len(ids) // n)
    return [{'path': d.by_id[i]['path'], 'sha1': d.by_id[i]['sha1'], 'id': i} for i in list(ids)[::step][:n] if i in d.by_id]


def _part(d, ids):
    """'Sat 9 Mar 2024 · 4 to 11 pm · 88 photos' for one side of a one-or-two question."""
    ts = sorted(d.by_id[i]['taken'] for i in ids if i in d.by_id and d.by_id[i]['taken'])
    if not ts:
        return {'count': len(ids)}
    a, b = ts[0], ts[-1]
    fmt = lambda t: t.strftime('%-I %p').lower().replace(' ', '').replace('am', ' am').replace('pm', ' pm')
    with_faces = sum(1 for i in ids if d.by_id.get(i, {}).get('faces')) / max(1, len(ids))
    return {'day': a.strftime('%a %-d %b %Y'), 'hours': f'{fmt(a)} to {fmt(b)}' if a.date() == b.date() else f'until {b:%a %-d %b}',
            'count': len(ids), 'people': round(with_faces, 2)}


def clarify_questions(job_id, d, base):
    """The photos questions asked together at Clarify (redesign wave 2): what to call an event whose name is a
    guess (P2), one event or two when it was close (P6), where screenshots go (P7), and whether camera shoots stay
    apart from phone photos (P8). Each has evidence (photos) and a default that the proposal uses until answered."""
    from . import photo_org, events as E
    from .photo_structure import is_dedicated_camera, camera_label
    res = photo_org.events_for(d)
    out = []
    sha_to_id = {p['sha1']: p['id'] for p in d.photos}
    for e in sorted(res['events'], key=lambda e: -len(e['ids'])):
        if e['name_source'] == 'you' or e['confidence'] >= 0.6:
            continue
        word = {'trip': 'trip', 'outing': 'day out', 'occasion': 'occasion', 'day': 'day'}[e['type']]
        sug = e['display']
        km = e.get('away_km')
        where = (e.get('place') or {}).get('city') if km is None or km > 50 else ('at home' if km < 20 else None)
        out.append(dict(base, key=f'P2:{job_id}:{e["sig"]}', template='P2', type='name', reach=2,
                        prompt=f'What should I call this {word}?',
                        why=f'{len(e["ids"]):,} photos, {E.dates_label(e["start"], e["end"])}' + (f', {where}' if where else '') + '. ' +
                            {'dates': 'I could only name it from the dates.', 'occasion': 'I named it from what’s in the photos; I don’t know whose it was.',
                             'llm': 'The local model suggested this name; it may be wrong.', 'place': 'I named it from the place, but I’m not sure.'}.get(e['name_source'], ''),
                        consequence='The name becomes the event’s folder; you can rename it later on the proposal.',
                        about=_about(d, e['ids']),
                        options=[{'value': sug, 'label': sug}, {'value': '__none', 'label': 'Not one event', 'hint': 'sort them by what’s in them'}],
                        proposed=sug, n=len(e['ids']), uncertainty=1 - e['confidence'], risk=1.0, effort=1,
                        meta={'event': e['sig'], 'members': e['sha1s'], 'start': e['start'].isoformat(), 'end': e['end'].isoformat(),
                              'count': len(e['ids']), 'where': where, 'dates': E.dates_label(e['start'], e['end']), 'type': e['type']}))
    for c in (res.get('close_calls') or [])[:4]:
        a = [sha_to_id[x] for x in c['a'] if x in sha_to_id]
        b = [sha_to_id[x] for x in c['b'] if x in sha_to_id]
        if len(a) < 8 or len(b) < 8:
            continue
        ev = E.match(res['events'], c['a'] + c['b'], 0.5)
        party = ev is not None and ev['type'] == 'occasion'
        noun = 'celebration' if party else 'event'
        name = ev['display'] if ev and c['merged'] else None
        sig = E.signature(c['a'] + c['b'])
        why = (f'Same people, {c["gap_h"]:g} hours apart' if c['people'] else f'{c["gap_h"]:g} hours apart, different people') + \
              (', and the scenes are alike.' if c['cos'] >= 0.8 else ', but the scenes differ.')
        out.append(dict(base, key=f'P6:{job_id}:{sig}', template='P6', type='single', reach=2,
                        prompt=f'One {noun} or two?', why=f"I'd say {'one' if c['merged'] else 'two'}: {why[0].lower() + why[1:]}",
                        consequence='Decides whether these photos share one folder.', about=_about(d, a, 6) + _about(d, b, 6),
                        options=[{'value': 'one', 'label': f'One: “{name}”' if name else 'One event', 'hint': 'the same people, the next day' if c['people'] else None},
                                 {'value': 'two', 'label': 'Two events', 'hint': None},
                                 {'value': 'none', 'label': 'Not events', 'hint': 'sort them by what’s in them'}],
                        proposed='one' if c['merged'] else 'two', n=len(a) + len(b), uncertainty=0.8, risk=1.0,
                        meta={'a': c['a'], 'b': c['b'], 'parts': [_part(d, a), _part(d, b)], 'merged': c['merged']}))
    shots = [p for p in d.photos if p['category'] == 'screenshots']
    if len(shots) >= 20 and not decide(rules_for('photos', d.job['folder']), 'choice:screenshots'):
        import datetime as _dt
        old = sum(1 for p in shots if p['taken'] and p['taken'] < _dt.datetime.now() - _dt.timedelta(days=730))
        out.append(dict(base, key=f'P7:{job_id}', template='P7', type='single', reach=2.5, prompt='Where should screenshots go?',
                        why=f'{len(shots):,} screenshots: they aren’t moments, so they don’t make events.',
                        consequence='Shapes the Screenshots part of the proposal.', about=_about(d, [p['id'] for p in shots], 5),
                        options=[{'value': 'folder', 'label': 'A Screenshots folder', 'hint': 'Default'},
                                 {'value': 'event', 'label': 'With their event', 'hint': 'When taken that day'},
                                 {'value': 'recycle_old', 'label': 'Recycle old ones', 'hint': f'Older than 2 years: {old:,}', 'disabled': not old}],
                        proposed='folder', n=len(shots), uncertainty=0.6, risk=2.0 if old else 1.0, meta={'old': old}))
    # P9 (decision 6, asked every run): screenshots of photos (captures that show a photo, not a screen) with that day's
    # photos, marked as screenshots, or kept in Screenshots. The last answer is the default; the question comes back on
    # the next run (its key carries the run).
    from .classify import NOT_MOMENTS, UNSURE, rule_for
    sp = [p for p in d.photos if p['category'] not in NOT_MOMENTS and p['category'] != UNSURE
          and rule_for(p['name'], {'uc': p.get('uc'), 'make': p.get('make')}, p.get('width'), p.get('height'))]
    if sp:
        last = decide(rules_for('photos', d.job['folder']), 'choice:screen_photos')
        run = d.job.get('started_at') or d.job.get('created_at') or 0
        out.append(dict(base, key=f'P9:{job_id}:{run}', template='P9', type='single', reach=2.5,
                        prompt='Screenshots of photos: with the photos, or kept in Screenshots?',
                        why=f'{len(sp):,} screenshot{"s" if len(sp) != 1 else ""} show{"" if len(sp) != 1 else "s"} a photo (people, places, food), not a screen.'
                            + (' Last time you chose ' + ('“with the photos”.' if last['value'] == 'with_photos' else '“keep in Screenshots”.') if last else ''),
                        consequence='“With the photos” files each with that day’s photos (an event or Everyday), marked as a screenshot.',
                        about=_about(d, [p['id'] for p in sp], 6),
                        options=[{'value': 'with_photos', 'label': 'With that day’s photos', 'hint': 'marked as screenshots'},
                                 {'value': 'screenshots', 'label': 'Keep in Screenshots', 'hint': None}],
                        proposed=(last or {}).get('value') or 'with_photos', n=len(sp), uncertainty=0.7, risk=1.0, meta={'count': len(sp)}))
    cams = [p for p in d.photos if p['kind'] == 'raw' or is_dedicated_camera(p.get('make'), p.get('model'))]
    if len(cams) >= 20 and len(cams) >= 0.1 * len(d.photos) and not decide(rules_for('photos', d.job['folder']), 'choice:shoots'):
        from collections import Counter
        top = Counter((p.get('make') or 'camera').split()[0].title() for p in cams).most_common(1)[0][0]
        raw = sum(1 for p in cams if p['kind'] == 'raw')
        out.append(dict(base, key=f'P8:{job_id}', template='P8', type='single', reach=2,
                        prompt=f'Keep your {top}{" RAW" if raw > len(cams) / 2 else ""} shoots apart from phone photos?',
                        why=f'{len(cams):,} photos come from a dedicated camera' + (f' ({raw:,} RAW)' if raw else '') + '.',
                        consequence=f'“Apart” files them as dated shoots in a {top} shoots folder; phone photos go by event.',
                        about=_about(d, [p['id'] for p in cams], 6),
                        options=[{'value': 'apart', 'label': f'Yes, a {top} shoots folder', 'hint': 'one folder per day of shooting'},
                                 {'value': 'together', 'label': 'No, with everything else', 'hint': 'by event and content'}],
                        proposed=photo_org.default_shoots(len(cams) / max(1, len(d.photos))), n=len(cams), uncertainty=0.6, risk=1.0, meta={'make': top, 'raw': raw,
                                                                                          'camera': camera_label(cams[0]) if cams else None}))
    return out


EVENT_SKIP = {'screenshots', 'memes', 'docs', 'things'}


def photo_events(photos, gap_h=12, min_photos=15, max_days=7):
    """[(members, start, end)]: runs of photos with no gap over `gap_h` hours, at least `min_photos`, within `max_days`."""
    ps = sorted((p for p in photos if p.get('taken') and p.get('category') not in EVENT_SKIP), key=lambda p: p['taken'])
    out, cur = [], []
    for p in ps:
        if cur and (p['taken'] - cur[-1]['taken']).total_seconds() > gap_h * 3600:
            out.append(cur)
            cur = []
        cur.append(p)
    if cur:
        out.append(cur)
    return [(g, g[0]['taken'], g[-1]['taken']) for g in out if len(g) >= min_photos and (g[-1]['taken'] - g[0]['taken']).days <= max_days]


def event_signature(members):
    import hashlib
    return hashlib.sha1('\n'.join(sorted(m['sha1'] for m in members if m.get('sha1'))).encode()).hexdigest()[:12]


def _span(a, b):
    if a.date() == b.date():
        return a.strftime('%-d %b %Y')
    if (a.year, a.month) == (b.year, b.month):
        return f"{a.day}–{b.day} {a.strftime('%b %Y')}"
    return f"{a.strftime('%-d %b')} – {b.strftime('%-d %b %Y')}"


def events_named(rules):
    """{signature: name or None} from the owner's P2 answers."""
    return {r['matcher'].get('event'): (r['value'] or {}).get('name') for r in all_of(rules, 'event')}


def event_questions(job_id, d, base):
    """P2 Event: a run of photos taken close together. The answer names an album folder for them in the plan."""
    named = events_named(rules_for('photos', d.job['folder']))
    out = []
    for members, a, b in photo_events(d.photos)[:6]:
        sig = event_signature(members)
        if sig in named:
            continue   # a rule already decides it
        cats = {}
        for m in members:
            cats[m['category']] = cats.get(m['category'], 0) + 1
        top = max(cats, key=cats.get)
        word = {'travel': 'Trip', 'events': 'Event', 'nature': 'Outdoors', 'food': 'Meals'}.get(top)
        span = _span(a, b)
        suggested = f'{word}, {a.strftime("%b %Y")}' if word else span
        out.append(dict(base, key=f'P2:{job_id}:{sig}', template='P2', type='name', reach=2,
                        prompt=f'{len(members)} photos, {span}. Album name:',
                        why='Taken close together, with no gap longer than half a day.',
                        consequence='A name puts them in their own folder inside their category when you sort; nothing moves until you send the plan.',
                        about=[{'path': m['path'], 'sha1': m['sha1'], 'id': m['id']} for m in members[:8]],
                        options=[{'value': suggested, 'label': suggested}, {'value': '__none', 'label': 'Not one event'}],
                        proposed=suggested, n=len(members), uncertainty=0.7, risk=1.0, effort=1,
                        meta={'event': sig, 'start': a.isoformat(), 'end': b.isoformat(), 'count': len(members)}))
    return out


def people_questions(job_id, d, base):
    """P3 Person, gated (WP27): only with an enabled Immich integration whose people names the admin turned on
    (with the face-model licence notice). Photos Immich already has (by SHA-1) show the names Immich knows."""
    try:
        from . import integrations
        imm = [r for r in integrations.rows('immich', states=('enabled',)) if (r.get('settings') or {}).get('names') and (r.get('settings') or {}).get('faces_ack')]
        if not imm:
            return []
        cand = [p for p in d.photos if p.get('faces') and p.get('sha1')][:60]
        hits = integrations.already_in([p['sha1'] for p in cand])
        cl = integrations.client(imm[0])
    except Exception:
        return []
    out = []
    for p in cand:
        h = hits.get(p['sha1'])
        if not h or not h.get('asset'):
            continue
        try:
            names = cl.people(h['asset'])
        except Exception:
            continue
        if not names:
            continue
        shown = ', '.join(names[:4])
        out.append(dict(base, key=f'P3:{job_id}:{p["sha1"]}', template='P3', type='yesno', reach=1,
                        prompt=f'Immich knows {shown} in this photo. Add them as people here?',
                        why='The same photo (same SHA-1) is in Immich, and its people have names there.',
                        consequence='Adds a “People” note to the photo here. Immich found the faces with InsightFace models (non-commercial use only).',
                        about=[{'path': p['path'], 'sha1': p['sha1'], 'id': p['id']}],
                        options=[{'value': 'yes', 'label': 'Add the names'}, {'value': 'no', 'label': 'No'}],
                        proposed='yes', n=1, uncertainty=0.5, risk=1.0, meta={'names': names[:20], 'path': p['path']}))
        if len(out) >= 6:
            break
    return out


def _a_p2(q, value, similar):
    name = None if value == '__none' else value
    m = {'event': q['meta']['event']}
    if q['meta'].get('members'):
        m['members'] = q['meta']['members']
    add_rule('photos', 'folder', q['folder'], 'event', {'name': name},
             f'{q["meta"]["count"]} photos from {q["meta"].get("dates") or q["meta"]["start"][:10]}: ' + (f'album “{name}”' if name else 'not one event'),
             matcher=m, question_id=q['id'])
    return {'proposal_job': q['job_id'], 'photos': True}


def _a_p6(q, value, similar):
    a, b = q['meta']['a'], q['meta']['b']
    folder = q['folder']
    if value == 'one':
        add_rule('photos', 'folder', folder, 'event_edit', {'kind': 'merge'}, f'{q["meta"]["parts"][0].get("day", "")} and the next day: one event',
                 matcher={'members': a + b}, question_id=q['id'])
    elif value == 'two':
        add_rule('photos', 'folder', folder, 'event_edit', {'kind': 'split', 'at': b[0]}, f'{q["meta"]["parts"][0].get("day", "")}: two events',
                 matcher={'members': a + b}, question_id=q['id'])
    else:
        add_rule('photos', 'folder', folder, 'event_edit', {'kind': 'not'}, f'{len(a)} photos from {q["meta"]["parts"][0].get("day", "")}: not an event',
                 matcher={'members': a}, question_id=q['id'])
        add_rule('photos', 'folder', folder, 'event_edit', {'kind': 'not'}, f'{len(b)} photos from {q["meta"]["parts"][1].get("day", "")}: not an event',
                 matcher={'members': b}, question_id=q['id'])
    return {'proposal_job': q['job_id'], 'photos': True}


def _a_p7(q, value, similar):
    label = {'folder': 'go to a Screenshots folder', 'event': 'go with their event', 'recycle_old': 'older than 2 years go to the Recycle Bin'}[value]
    add_rule('photos', 'folder', q['folder'], 'choice:screenshots', value, f'Screenshots in `{_short(q["folder"])}` {label}', question_id=q['id'])
    return {'proposal_job': q['job_id'], 'photos': True}


def _a_p9(q, value, similar):
    label = {'with_photos': 'go with that day’s photos (marked as screenshots)', 'screenshots': 'stay in Screenshots'}[value]
    add_rule('photos', 'folder', q['folder'], 'choice:screen_photos', value, f'Screenshots of photos in `{_short(q["folder"])}` {label}', question_id=q['id'])
    return {'proposal_job': q['job_id'], 'photos': True}


def _a_p8(q, value, similar):
    make = q['meta'].get('make') or 'Camera'
    add_rule('photos', 'folder', q['folder'], 'choice:shoots', value,
             f'{make} shoots in `{_short(q["folder"])}` ' + ('stay apart, by day' if value == 'apart' else 'go with everything else'), question_id=q['id'])
    return {'proposal_job': q['job_id'], 'photos': True}


def _a_p3(q, value, similar):
    if value != 'yes':
        return {}
    from .summarize import write_annotations
    write_annotations([{'path': q['meta']['path'], 'kind': 'info', 'key': 'people', 'title': 'People (from Immich)',
                        'body': ', '.join(q['meta']['names']), 'author': 'system'}])
    return {'job_id': q['job_id'], 'photos': True, 'annotated': q['meta']['path']}


def _a_p1(q, value, similar):
    from . import board
    ids = [q['meta']['id']] + (q['meta'].get('near', []) if similar else [])
    board.assign(q['job_id'], ids, value, source='review')
    return {'labelled': ids, 'job_id': q['job_id'], 'photos': True}


def _a_p4(q, value, similar):
    if value != 'top':
        return {}
    with _lock, db.tx() as w:
        for s in q['meta']['others']:
            w.execute('INSERT OR REPLACE INTO set_aside (sha1, reason, question_id, created_at) VALUES (?, ?, ?, ?)',
                      (s, 'burst', q['id'], db.now_ms()))
    from . import board
    board.invalidate(q['job_id'])
    return {'job_id': q['job_id'], 'photos': True, 'set_aside': len(q['meta']['others'])}


def _a_p5(q, value, similar):
    from . import board
    board.keep(q['job_id'], int(value))
    return {'job_id': q['job_id'], 'photos': True, 'kept_before': q['meta']['keep']}


# ------------------------------------------------------------------ the agent

def ask(body):
    """A question from Claude (`afs ask`). The answer goes back to its thread as a message of kind `answer`."""
    typ = body.get('type') or 'single'
    if typ not in TYPES:
        raise ValueError('type must be single, multi, yesno or text')
    prompt = str(body.get('prompt') or '').strip()
    if not prompt:
        raise ValueError('the question text is required')
    about = [paths.normalize(p) for p in (body.get('about') or [])][:24]
    opts = [str(o).strip() for o in (body.get('options') or []) if str(o).strip()][:10]
    if typ == 'yesno' and not opts:
        opts = ['Yes', 'No']
    if typ in ('single', 'multi') and len(opts) < 2:
        raise ValueError('give at least two --option values')
    organizer = body.get('organizer') or 'claude'
    if organizer not in ('files', 'photos', 'claude'):
        raise ValueError('organizer must be files, photos or a thread id')
    thread = body.get('thread_id')
    # Evidence (wave 4, WP-C10): the tiles and items Claude looked at (resolved by the server: id, sha1, path, family). A
    # question with evidence shows it on its card: images as thumbnails, documents as redacted snippets (for the owner).
    ev = [e for e in (body.get('evidence') or []) if isinstance(e, dict) and e.get('path')][:12]
    for e in ev:
        if e['path'] not in about:
            about.append(paths.normalize(e['path']))
    folder = body.get('folder') or (os.path.commonpath(about) if about else None)
    if folder and about and len(about) == 1 and folder == about[0] and not os.path.isdir(paths.to_fs(folder)):
        folder = os.path.dirname(folder)
    sha = {e['path']: e.get('sha1') for e in ev}
    key = f'agent:{int(time.time() * 1000)}:{os.urandom(3).hex()}'
    meta = {'evidence': [{k: e.get(k) for k in ('ref', 'id', 'sha1', 'path', 'family', 'name') if e.get(k) is not None} for e in ev]} if ev else {}
    if body.get('org'):
        meta['org'] = str(body['org'])[:20]
    reach = max(1.0, min(4.0, float(body.get('reach') or 1)))
    upsert([dict(source='agent', organizer=organizer, template='agent', key=key, folder=folder, thread_id=thread, type=typ,
                 job_id=body.get('job_id'), run_id=body.get('run_id'),
                 prompt=prompt[:600], why=(body.get('why') or None) and str(body['why'])[:600],
                 about=[{'path': p, **({'sha1': sha[p]} if sha.get(p) and item_family(p) == 'image' else {})} for p in about],
                 options=[{'value': o, 'label': o} for o in opts],
                 proposed=opts[0] if typ in ('single', 'yesno') and opts else None, similar=bool(body.get('apply_to_similar')),
                 n=max(1, int(body.get('n') or 0) or len(about)), uncertainty=1, risk=1, effort=3 if typ == 'text' else 1, reach=reach, meta=meta)])
    r = db.conn().execute('SELECT id FROM questions WHERE key = ?', (key,)).fetchone()
    return get(r['id'])


def item_family(p):
    from .attributes.item import family_of
    return family_of(os.path.basename(p))


def _a_agent(q, value, similar):
    return {'deliver': True}


APPLY = {'F1': _a_f1, 'F2': _a_f2, 'F3': _a_f3, 'F4': _a_f4, 'F5': _a_f5, 'F6': _a_f6, 'F8': _a_f8, 'infer': _a_infer,
         'P2': _a_p2, 'P3': _a_p3, 'P6': _a_p6, 'P7': _a_p7, 'P8': _a_p8, 'P9': _a_p9,
         'P1': _a_p1, 'P4': _a_p4, 'P5': _a_p5, 'RV': _a_rv, 'PF': _a_pf, 'R2': _a_r2, 'agent': _a_agent}


@on_answer
def _deliver(q, effects):
    """Answers to Claude (skips and "not sure" too) go back to its thread as a message of kind `answer`."""
    if q.get('source') != 'agent' or not effects.get('deliver'):
        return
    a = q['answer'] or {}
    r = web.post('/api/internal/answers', {
        'question': q['id'], 'thread_id': q.get('thread_id'), 'organizer': q['organizer'], 'prompt': q['prompt'],
        'answer': answer_text(q), 'value': a.get('value'), 'state': a.get('state'), 'similar': bool(a.get('similar')),
        'about': [x['path'] for x in q['about']],
    })
    if r.get('thread_id') and not q.get('thread_id'):
        db.conn().execute('UPDATE questions SET thread_id = ? WHERE id = ?', (r['thread_id'], q['id']))


def answer_text(q):
    a = q['answer'] or {}
    if a.get('state') == 'skipped':
        return 'skipped'
    if a.get('state') == 'unsure':
        return 'not sure'
    v = a.get('value')
    if isinstance(v, list):
        return ', '.join(v)
    return str(v)


# The photo templates are generators too (their candidates come from photo_questions, one pass per board).
for _tid in ('P1', 'P2', 'P3', 'P4', 'P5', 'P6', 'P7', 'P8', 'P9', 'RV', 'PF', 'R2'):
    GENERATORS.setdefault(_tid, type(f'_{_tid}', (QuestionGenerator,), {
        'id': _tid, 'organizer': 'photos', 'on_answer': (lambda self, q, v, s, _f=APPLY[_tid]: _f(q, v, s))})())
