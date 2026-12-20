"""The worker's side of the agent's placing tasks (Claude-first wave 3: WP-C7 structure, WP-C8 labels, WP-C9 review and
audit; CLAUDE-ENGINE.md §2c, §2e, §2f, §7). The server checked the consent and validated the payload's schema; this
resolves every tile and id against the organization's own batches (never a typed path), applies it, and says what it
changed. Nothing here sends anything.

- structure(org, …, recipe)  the organization's items with their facets, compiled with a recipe.v1 (or the three
                             built-in recipes ranked by the patterns): the tree, its numbers, warnings, anchors, samples.
- set_structure(…)           the recipe the proposal uses for each of the organization's folders (files_decisions
                             'recipe'), plus the alternatives for the owner's scheme cards.
- labels(org, payload)       labels.v1: facet_labels (source agent); an owner's label is never overwritten. The heads
                             retrain when RETRAIN_EVERY new labels arrived (attributes/heads.py).
- review_batch(org, …)       a batch of the review band (the local models unsure, the image and the text disagreeing, a
                             likely document without a type) and high-impact items, hardest first, with the proposed
                             label on each tile; audit_batch(): a uniform 1-2 % of auto placements, blind (no label shown).
- verdicts(org, payload)     verdicts.v1: ok -> auto (the label counts as agreement), change -> a training label, or a
                             question when the local reading was confident (they disagree), unsure -> a question,
                             sensitive -> kept away from every later sheet. Blind batches are scored: N of M right, with
                             the Wilson interval.
- difficulty(batch)          agreement (image reading and text vote, or rule and head) and margin, for the task route.
"""
import json
import math
import os
import random
import secrets

from . import agent_frame, db, paths
from .attributes import Item, best, heads, item as item_mod, set_label, subject

IMAGE_FACETS = ('category', 'subject')
AUDIT_SHARE = (0.01, 100, 500)       # 1 % of the auto placements, at least 100 (or all of them), at most 500


# ------------------------------------------------------------------ facets for the composer (structure)

def items_for(org, folders, local_only=(), cap_docs=3000):
    """The organization's frame items as composer items (facets from what the worker read; documents up to cap_docs)."""
    from . import composer
    from .attributes import best_all, ensure
    agent_frame.frame(org, folders, local_only)
    rows = agent_frame._frame_items(org)
    out, docs = [], 0
    for r in rows:
        rel = os.path.dirname(agent_frame._rel(r['path'], r['root']))
        fam = r['family']
        it = {'id': r['path'], 'family': fam, 'rel': rel, 'name': os.path.basename(r['path']), 'facets': {}, 'unit': bool(r['unit'])}
        if r['unit']:
            u = json.loads(r['unit'])
            it['family'] = 'code' if fam == 'code' else fam
            it['facets']['unit'] = os.path.basename(r['path'])
            it['rel'] = os.path.dirname(rel) if rel else ''
            it['label'] = u.get('label')
        elif fam == 'document' and docs < cap_docs:
            docs += 1
            try:
                x = Item.for_path(r['path'])
                if x and x.sha1 and not x.protected:
                    ensure(x, max_cost='C2', only=('docs',))
                    from . import rules2
                    rules2.apply_on([{'path': x.path, 'name': os.path.basename(x.path), 'sha1': x.sha1, 'best': best_all(x.sha1)}])
                    it['facets'] = composer.facets_of({'best': best_all(x.sha1)})
            except Exception:
                pass
        elif fam == 'image':
            p = db.conn().execute('SELECT p.category FROM files f JOIN preds p ON p.sha1 = f.sha1 WHERE f.path = ?', (r['path'],)).fetchone()
            if p:
                it['facets']['content'] = p['category']
            if r['date']:
                it['facets']['event_year'] = r['date'][:4]
                it['facets']['period'] = {'value': r['date'], 'kind': 'capture'}
        out.append(it)
    return out


def structure(org, folders, local_only=(), recipe=None):
    from . import composer, profiles_local
    items = items_for(org, folders, local_only)
    prof = profiles_local.get()
    if recipe:
        res = composer.compile(items, recipe, prof)
        return {'recipe': recipe, 'tree': composer.render(res['tree']), 'stats': res['stats'], 'warnings': res['warnings'], 'anchors': res['anchors'][:40],
                'keep_score': res['keep_score'], 'samples': res['samples'], 'high_impact': len(res['high_impact']), 'items': len(items)}
    p = composer.propose(items, prof)
    for r in p['recipes']:
        res = composer.compile(items, r['recipe'], prof)
        r['tree'] = composer.render(res['tree'], depth=3, limit=12)
    return {'patterns': p['patterns'], 'recipes': p['recipes'], 'items': len(items)}


def get_structure(folders):
    from . import composer, files_proposal
    d = files_proposal.decisions(folders[0]) if folders else {}
    return {'recipe': d.get('recipe') or composer.HOUSEHOLD, 'chosen': bool(d.get('recipe')), 'alternatives': d.get('recipe_alternatives') or [],
            'builtin': [{'recipe': r['recipe']} for r in composer.BUILTIN.values()]}


def set_structure(org, folders, recipe, alternatives=(), by='agent'):
    """Store the recipe the proposals of the organization's folders use, and the alternatives for the owner."""
    from . import files_proposal
    for f in folders:
        files_proposal.decide(f, 'recipe', recipe, by=by)
        files_proposal.decide(f, 'recipe_alternatives', list(alternatives)[:4], by=by)
    return {'folders': len(folders), 'recipe': recipe.get('recipe')}


# ------------------------------------------------------------------ resolving tiles and ids (never paths)

def _members(bid):
    return {r['n']: dict(r) for r in db.conn().execute('SELECT * FROM agent_batch_items WHERE batch = ? ORDER BY n', (bid,))}


def resolve(org, bid, ref, tiles=None):
    """(batch row of the item) for a tile index (the n of the sheet, mapped to the batch's n), a #id or a SHA-1 of the
    batch; raises ValueError."""
    b = agent_frame.batch(bid)
    if not b or b['org'] != org:
        raise ValueError(f'{bid} is not a batch of this organization')
    mem = _members(bid)
    if isinstance(ref, int):
        n = (tiles or {}).get(ref, ref)
        if n not in mem:
            raise ValueError(f'tile {ref} is not in batch {bid}')
        return mem[n]
    s = str(ref)
    if s.startswith('#'):
        fid = int(s[1:])
        hit = next((m for m in mem.values() if m['file_id'] == fid), None)
    else:
        hit = next((m for m in mem.values() if m['sha1'] == s), None)
    if not hit:
        raise ValueError(f'{s} is not an item of batch {bid}')
    return hit


def _sha1_of(m):
    if m.get('sha1'):
        return m['sha1']
    it = Item.for_path(m['path'])
    return it.sha1 if it else None


def _value_for(facet, value):
    """The stored label for a facet: image subjects map to the photo folders (moment.people -> family)."""
    if facet == 'subject':
        if value in subject.FOLDER_OF:
            return 'category', subject.FOLDER_OF[value]
        if value.startswith('moment.people'):
            return 'category', 'family'
        top = value.split('.')[0]
        return 'category', {'moment': 'family', 'screen': 'screenshots', 'forward': 'memes', 'document': 'docs', 'art': 'other'}.get(top, value)
    return facet, value


# ------------------------------------------------------------------ labels (WP-C8)

def labels(org, payload, run=None):
    bid = payload['batch']
    facet = payload['facet']
    model = payload.get('model')
    tiles = _tiles(bid)
    acc, rej = 0, []
    for lab in payload['labels']:
        try:
            m = resolve(org, bid, lab['item'], tiles)
        except ValueError as e:
            rej.append({'item': lab['item'], 'why': str(e)})
            continue
        if lab.get('unsure'):
            rej.append({'item': lab['item'], 'why': 'unsure: not a training label'})
            continue
        sha = _sha1_of(m)
        if not sha:
            rej.append({'item': lab['item'], 'why': 'its content was not read yet'})
            continue
        f, v = _value_for(facet, lab['value'])
        if f == 'category':
            from .model import MODEL
            if MODEL.keys and v not in MODEL.keys:
                rej.append({'item': lab['item'], 'why': f'{v} is not a photo folder here ({", ".join(MODEL.keys[:12])})'})
                continue
        set_label(sha, f, v, source='agent', run=run or bid, model=model)
        acc += 1
    out = {'batch': bid, 'facet': facet, 'accepted': acc, 'rejected': rej[:50], 'retrained': _retrain()}
    return out


def _retrain():
    from .model import MODEL
    try:
        return heads.retrain_due(MODEL if MODEL.ready else None)
    except Exception as e:   # a failed retrain never refuses the labels
        return {'error': f'{type(e).__name__}: {e}'[:200]}


def _tiles(bid):
    """{tile n on the sheets: batch n} (sensitive grey tiles count; Local only items are not on sheets)."""
    r = db.conn().execute("SELECT summary FROM agent_batches WHERE id = ?", (bid,)).fetchone()
    s = json.loads(r['summary']) if r else {}
    return {int(k): int(v) for k, v in (s.get('tiles') or {}).items()}


# ------------------------------------------------------------------ review and audit batches (WP-C9)

def _band_of_image(sha1):
    b = best(sha1, 'subject')
    if not b:
        return None, None
    ev = db.conn().execute("SELECT evidence FROM attrs WHERE sha1 = ? AND key = 'subject' ORDER BY created_at DESC LIMIT 1", (sha1,)).fetchone()
    try:
        e = json.loads(ev['evidence']) if ev and ev['evidence'] else {}
    except ValueError:
        e = {}
    return e.get('band'), b


def candidates(org, purpose, family=None):
    """Items of the organization (its frame, made by the caller) for a review (the review band, hardest first) or an
    audit (auto placements)."""
    rows = agent_frame._frame_items(org, family)
    out = []
    c = db.conn()
    for r in rows:
        if r['unit']:
            continue
        if r['family'] == 'image':
            p = c.execute('SELECT f.sha1, p.category, p.confidence, p.margin, p.source FROM files f JOIN preds p ON p.sha1 = f.sha1 WHERE f.path = ?',
                          (r['path'],)).fetchone()
            if not p:
                continue
            from . import attributes
            it = Item(sha1=p['sha1'], path=r['path'])
            attributes.ensure(it, only=('subject',))
            band, b = _band_of_image(p['sha1'])
            lab = c.execute('SELECT 1 FROM labels WHERE sha1 = ?', (p['sha1'],)).fetchone()
            if lab:
                continue   # the owner said already
            hard = (1 - float(p['margin'] or 0)) + (0.5 if band == 'review' else 0)
            if purpose == 'review' and band in ('review', 'assume') or purpose == 'audit' and band == 'auto':
                out.append({'r': r, 'sha1': p['sha1'], 'label': p['category'], 'conf': p['confidence'], 'band': band, 'hard': hard})
        elif r['family'] == 'document':
            it = Item.for_path(r['path'])
            if not it or not it.sha1 or it.protected:
                continue
            dtp = best(it.sha1, 'doc_type')
            conf = float((dtp or {}).get('conf') or 0)
            band = 'auto' if dtp and (dtp.get('source') in ('rule', 'owner') or conf >= 0.92) else 'review'
            # Drift (WP-C13b): doc types the owner corrected often lately are reviewed, not placed at auto.
            if band == 'auto' and dtp.get('source') not in ('rule', 'owner'):
                from . import drift
                if drift.demoted('doc_type'):
                    band = 'review'
            if purpose == 'review' and band == 'review' or purpose == 'audit' and band == 'auto':
                out.append({'r': r, 'sha1': it.sha1, 'label': (dtp or {}).get('value'), 'conf': conf, 'band': band, 'hard': 1 - conf})
    return out


def _new_batch(org, purpose, chosen, task=None, blind=False, left=0):
    bid = 'b' + secrets.token_hex(5)
    items = []
    for i, x in enumerate(chosen, start=1):
        r = x['r']
        fid = agent_frame.file_id(r['path'], r['family'], r['size'], r['mtime'])
        items.append({'n': i, 'id': fid, 'family': r['family'], 'folder': os.path.dirname(agent_frame._rel(r['path'], r['root'])) or '.',
                      'name': os.path.basename(r['path']), 'size': int(r['size'] or 0), 'date': r['date'], 'stratum': r['stratum'][:80],
                      'cluster': r['cluster'], 'label': None if blind else x['label'], 'band': None if blind else x['band'], 'unit': None,
                      '_path': r['path'], '_sha1': x['sha1'], '_proposed': x['label'], '_conf': x['conf']})
    out = {'id': bid, 'org': org, 'purpose': purpose, 'family': None, 'cluster': None, 'task': task, 'blind': blind, 'left': left, 'created_at': db.now_ms(),
           'items': [{k: v for k, v in it.items() if not k.startswith('_')} for it in items], 'left_out': {},
           'proposed': {str(it['n']): {'value': it['_proposed'], 'conf': it['_conf']} for it in items}}
    with db.tx() as w:
        w.execute('INSERT INTO agent_batches (id, org, purpose, family, cluster, task, summary, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
                  (bid, org, purpose, None, None, task, json.dumps(out), out['created_at']))
        w.executemany('INSERT INTO agent_batch_items (batch, n, file_id, path, sha1, family) VALUES (?, ?, ?, ?, ?, ?)',
                      [(bid, it['n'], it['id'], it['_path'], it['_sha1'], it['family']) for it in items])
    return {k: v for k, v in out.items() if k != 'proposed'}


def _not_sensitive(x, local_only):
    from .attributes import sensitivity
    it = Item.for_path(x['r']['path'])
    t = sensitivity.of(it, local_only)
    return t['tier'] == 'personal' and not t['local_only']


def review_batch(org, folders, local_only=(), family=None, n=None, task=None, recheck=False):
    """The next review batch: the hardest of the review band first (48 images, 25 documents), never sensitive items. A
    re-check (Haiku-first, WP-C12b) is the items the easy tier changed or was unsure of, not yet looked at again."""
    agent_frame.frame(org, folders, local_only)
    rows = [dict(r) for r in db.conn().execute("SELECT sha1, outcome, model FROM agent_verdicts WHERE org = ? AND purpose = 'review' ORDER BY created_at", (org,))]
    done = {r['sha1'] for r in rows}
    if recheck:
        last = {}
        for r in rows:
            last[r['sha1']] = r
        tier = lambda r: (json.loads(r['model']) or {}).get('tier') if r['model'] else None
        disputed = {s for s, r in last.items() if r['outcome'] in ('label', 'ask') and tier(r) == 'easy'}
        cand = [x for x in candidates(org, 'review', family) if x['sha1'] in disputed]
    else:
        cand = [x for x in candidates(org, 'review', family) if x['sha1'] not in done]
    cand.sort(key=lambda x: -x['hard'])
    want = n or (48 if family in (None, 'image') else 25)
    chosen = []
    for x in cand:
        if len(chosen) >= want:
            break
        if _not_sensitive(x, local_only):
            chosen.append(x)
    if not chosen:
        return {'id': None, 'items': [], 'left': 0, 'why': 'nothing in the review band'}
    b = _new_batch(org, 'review', chosen, task, left=max(0, len(cand) - len(chosen)))
    b['difficulty'] = difficulty(b['id'])
    return b


def audit_batch(org, folders, local_only=(), n=None, task=None, seed=None):
    """A blind audit: a uniform sample of the auto placements (1 %, at least 100 or all, at most 500), no label shown."""
    agent_frame.frame(org, folders, local_only)
    cand = [x for x in candidates(org, 'audit') if _not_sensitive(x, local_only)]
    share, lo, hi = AUDIT_SHARE
    want = n or min(len(cand), max(lo, min(hi, int(math.ceil(len(cand) * share)))))
    rng = random.Random(seed if seed is not None else f'{org}:audit:{db.now_ms() // 86_400_000}')
    chosen = rng.sample(cand, min(want, len(cand))) if cand else []
    if not chosen:
        return {'id': None, 'items': [], 'why': 'no auto placements to check yet'}
    return _new_batch(org, 'audit', chosen, task, blind=True)


# ------------------------------------------------------------------ verdicts (WP-C9)

def wilson(k, n, z=1.96):
    if n == 0:
        return None
    p = k / n
    d = 1 + z * z / n
    c = (p + z * z / (2 * n)) / d
    h = z * math.sqrt(p * (1 - p) / n + z * z / (4 * n * n)) / d
    return [round(max(0.0, c - h), 3), round(min(1.0, c + h), 3)]


def verdicts(org, payload, run=None):
    bid = payload['batch']
    r = db.conn().execute('SELECT summary, purpose FROM agent_batches WHERE id = ?', (bid,)).fetchone()
    if not r:
        raise ValueError(f'{bid}: no such batch')
    summ = json.loads(r['summary'])
    if summ.get('org') != org:
        raise ValueError(f'{bid} is not a batch of this organization')
    purpose = r['purpose']
    # an audit batch is scored blind whatever the payload says (its labels were never shown); a review never is
    blind = purpose == 'audit'
    proposed = summ.get('proposed') or {}
    model = payload.get('model')
    facet = payload.get('facet') or 'category'
    tiles = _tiles(bid)
    counts = {'auto': 0, 'label': 0, 'ask': 0, 'sensitive': 0, 'refused': 0}
    right = checked = 0
    rows, refused = [], []
    for v in payload['verdicts']:
        try:
            m = resolve(org, bid, v['item'], tiles)
        except ValueError as e:
            counts['refused'] += 1
            refused.append({'item': v['item'], 'why': str(e)})
            continue
        sha = _sha1_of(m)
        prop = proposed.get(str(m['n'])) or {}
        pv, pc = prop.get('value'), float(prop.get('conf') or 0)
        fam = m['family']
        f = 'category' if fam == 'image' else ('doc_type' if fam == 'document' else facet)
        value = v.get('value')
        if value is not None:
            f2, value = _value_for(facet if fam != 'image' else ('subject' if '.' in value or value in subject.FOLDER_OF else 'category'), value)
            f = f2 if fam == 'image' else f
        verdict = v['verdict']
        if blind:
            # the agent named what it sees; it agrees when that is what was placed
            same = verdict == 'ok' or (verdict == 'change' and value == pv)
            outcome = 'right' if same else ('unsure' if verdict == 'unsure' else 'sensitive' if verdict == 'sensitive' else 'wrong')
            if verdict != 'unsure' and verdict != 'sensitive':
                checked += 1
                right += int(same)
        elif verdict == 'ok':
            outcome = 'auto'
            if sha and pv:
                set_label(sha, f, pv, source='agent', run=run or bid, model=model)
        elif verdict == 'change':
            confident = pc >= 0.9
            outcome = 'ask' if confident else 'label'
            if sha and not confident:
                set_label(sha, f, value, source='agent', run=run or bid, model=model)
        elif verdict == 'unsure':
            outcome = 'ask'
        else:
            outcome = 'sensitive'
        if verdict == 'sensitive' and sha:
            from .attributes import put
            put(sha, 'sensitivity', {'tier': 'sensitive', 'why': ['the agent saw that it is sensitive'], 'doc_type': None}, extractor='verdict', ver='1',
                source='agent_review', privacy=0, conf=1.0)
        if not blind:
            counts[outcome] += 1
        rows.append((bid, m['n'], org, purpose, m['file_id'], sha, f, pv, verdict, value, (v.get('reason') or '')[:200], outcome, int(blind),
                     json.dumps(model) if model else None, db.now_ms()))
    with db.tx() as w:
        w.executemany('INSERT OR REPLACE INTO agent_verdicts (batch, n, org, purpose, file_id, sha1, facet, proposed, verdict, value, reason, outcome, blind, model, '
                      'created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)', rows)
    out = {'batch': bid, 'purpose': purpose, 'blind': blind, 'refused': refused[:50], 'left': int(summ.get('left') or 0)}
    if not blind and counts['ask']:
        # Claude's asks become Clarify questions with the items as evidence (WP-C10): documents now, in their folder's files
        # organization; photos when the photos organization next lists its questions.
        try:
            from . import questions
            out['asked'] = questions.refresh_review_documents(payload.get('folders') or summ.get('folders') or [])
        except Exception as e:
            out['asked'] = {'error': f'{type(e).__name__}: {e}'[:200]}
    if blind:
        out['audit'] = {'checked': checked, 'right': right, 'interval': wilson(right, checked),
                        'line': f'{right} of {checked} checked placements were right' if checked else 'nothing checked'}
    else:
        out['effect'] = counts
        out['retrained'] = _retrain()
    return out


def results(org):
    """The owner's view: what the reviews changed, the audit score with its interval, by batch and overall."""
    c = db.conn()
    rev = {r['outcome']: r['n'] for r in c.execute("SELECT outcome, count(*) AS n FROM agent_verdicts WHERE org = ? AND purpose = 'review' GROUP BY outcome", (org,))}
    aud = c.execute("SELECT sum(outcome = 'right') AS r, sum(outcome IN ('right', 'wrong')) AS n FROM agent_verdicts WHERE org = ? AND purpose = 'audit'", (org,)).fetchone()
    k, n = int(aud['r'] or 0), int(aud['n'] or 0)
    batches = [dict(x) for x in c.execute("SELECT batch, purpose, count(*) AS items, min(created_at) AS at, group_concat(DISTINCT outcome) AS outcomes "
                                          "FROM agent_verdicts WHERE org = ? GROUP BY batch ORDER BY at DESC LIMIT 20", (org,))]
    asks = [dict(x) for x in c.execute("SELECT v.batch, v.n, v.file_id, v.proposed, v.value, v.verdict, v.reason, f.name FROM agent_verdicts v "
                                       "LEFT JOIN files f ON f.id = v.file_id WHERE v.org = ? AND v.outcome = 'ask' ORDER BY v.created_at DESC LIMIT 50", (org,))]
    per100 = round(100 * k / n) if n else None
    return {'review': {'reviewed': sum(rev.values()), **{x: rev.get(x, 0) for x in ('auto', 'label', 'ask', 'sensitive')}},
            'audit': {'checked': n, 'right': k, 'interval': wilson(k, n), 'per_100': per100,
                      'line': (f'{k} of {n} checked placements were right' + (f' ({round(100 * wilson(k, n)[0])}–{round(100 * wilson(k, n)[1])} %)' if n else ''))
                      if n else None},
            'batches': batches, 'asks': asks}


def org_difficulty(org, folders, local_only=(), cap=300):
    """{agreement, margin, review} over the organization's review band (at most `cap` items): what the label and review
    tasks are routed on (manifests/model-routing.json: escalate below 0.6 agreement or 0.05 margin)."""
    from .classify import ocr_vote
    agent_frame.frame(org, folders, local_only)
    cand = candidates(org, 'review')[:cap]
    agree = tot = 0
    margins = []
    for x in cand:
        margins.append(1 - x['hard'] if x['hard'] <= 1 else 0.0)
        o = db.conn().execute("SELECT value FROM attrs WHERE sha1 = ? AND key = 'ocr' ORDER BY created_at DESC LIMIT 1", (x['sha1'],)).fetchone()
        if o and x['r']['family'] == 'image':
            v = ocr_vote(json.loads(o['value']))
            if v is not None:
                tot += 1
                agree += int(v == x['label'] or (v == 'family' and x['label'] in subject.MOMENTS))
    return {'agreement': round(agree / tot, 3) if tot else None, 'margin': round(sum(margins) / len(margins), 3) if margins else None, 'review': len(cand)}


def difficulty(bid):
    """{agreement, margin, items} for a batch, from the readings of its items (the task's route uses them)."""
    mem = _members(bid)
    agree = tot = 0
    margins = []
    from .classify import ocr_vote
    for m in mem.values():
        if not m.get('sha1'):
            continue
        p = db.conn().execute('SELECT category, margin FROM preds WHERE sha1 = ?', (m['sha1'],)).fetchone()
        if p:
            margins.append(float(p['margin'] or 0))
            o = db.conn().execute("SELECT value FROM attrs WHERE sha1 = ? AND key = 'ocr' ORDER BY created_at DESC LIMIT 1", (m['sha1'],)).fetchone()
            if o:
                v = ocr_vote(json.loads(o['value']))
                if v is not None:
                    tot += 1
                    agree += int(v == p['category'] or (v == 'family' and p['category'] in subject.MOMENTS))
        else:
            d = best(m['sha1'], 'doc_type')
            if d:
                margins.append(float(d.get('conf') or 0))
    return {'agreement': round(agree / tot, 3) if tot else None, 'margin': round(sum(margins) / len(margins), 3) if margins else None, 'items': len(mem)}
