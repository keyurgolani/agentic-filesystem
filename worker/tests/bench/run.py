"""The offline benchmark (EVAL.md §3.3, WP-C13a): the synthetic household through the local pipeline, with the agent's
part played by recorded outputs (agent/*.json: readings of the image model, verdicts for the review band, labels, a
profile and a recipe). Deterministic, no network, no image model needed. Prints the EVAL.md §1 metrics this wave can
measure (the others say which work package brings them) and fails on the hard gates:

  sensitive leaks 0 (no sensitive or protected item in any derivative below Deep; never an image of one),
  identifier leaks 0 (in every text an agent would get), the ledger matches the files written,
  form never places (S1: without an image model no screen capture is filed by its form).

    python3 worker/tests/bench/run.py [--json] [--keep DIR]
"""
import importlib
import json
import os
import shutil
import sys
import tempfile
import time

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.dirname(os.path.dirname(HERE)))
LEVELS = ('local_only', 'names', 'samples', 'deep')
FOLDER = {'S': 'screenshots', 'P': 'family', 'F': 'memes', 'D': 'docs'}
CLS = {v: k for k, v in FOLDER.items()}


def _env(tmp):
    share = os.path.join(tmp, 'media')
    data = os.path.join(tmp, 'data')
    os.makedirs(share, exist_ok=True)
    os.makedirs(data, exist_ok=True)
    os.environ.update({'NAS_ROOTS': share, 'AFS_VOLUMES': share, 'DATA_DIR': data, 'AFS_TOOLS_DIR': os.path.join(tmp, 'tools')})
    from afs_worker import config, db
    importlib.reload(config)
    old = getattr(db._local, 'conn', None)
    if old is not None:
        old.close()
        db._local.conn = None
    import contextlib
    with contextlib.redirect_stdout(io_null()):
        db.init()
    return share


def io_null():
    import io
    return io.StringIO()


def load(name):
    with open(os.path.join(HERE, 'agent', name), encoding='utf-8') as f:
        return json.load(f)


ENV_KEYS = ('NAS_ROOTS', 'AFS_VOLUMES', 'DATA_DIR', 'AFS_TOOLS_DIR')


def run(keep=None):
    """The benchmark in its own data folder; the process's settings are restored afterwards (it runs inside the test suite)."""
    saved = {k: os.environ.get(k) for k in ENV_KEYS}
    try:
        return _run(keep)
    finally:
        for k, v in saved.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v
        from afs_worker import config, db
        importlib.reload(config)
        old = getattr(db._local, 'conn', None)
        if old is not None:
            old.close()
            db._local.conn = None


def _run(keep=None):
    t0 = time.time()
    tmp = keep or tempfile.mkdtemp(prefix='afs-bench-')
    share = _env(tmp)
    from afs_worker import agent_view, attributes, db, read
    from afs_worker.attributes import Item, form, redact, sensitivity, subject
    from afs_worker.model import Model
    from tests.bench import generate
    gold = generate.generate(share)
    by_id = {g['id']: g for g in gold}
    # The text reader, played from the generator's own lines (a recorded reading per scan; no model, no network).
    from afs_worker import providers
    from afs_worker.attributes import ocr as ocr_mod
    said = {os.path.join(share, g['rel']): g['ocr'] for g in gold if g.get('ocr')}

    def _recorded(path, pages=2):
        lines = said.get(path)
        if not lines:
            return None
        return {'lines': [{'text': t, 'conf': 0.97, 'box': [0.07, 0.05 + 0.03 * i, 0.8, 0.07 + 0.03 * i]} for i, t in enumerate(lines)], 'pages': 1,
                'model': 'bench-recorded'}
    patches = [(providers, 'ocr_model', providers.ocr_model), (ocr_mod, 'read_pdf', ocr_mod.read_pdf), (ocr_mod, 'read_image', ocr_mod.read_image)]
    providers.ocr_model = lambda: 'bench-recorded'
    ocr_mod.read_pdf = _recorded
    ocr_mod.read_image = lambda path, max_side=None: _recorded(path)
    readings = load('readings.json')['readings']
    drift = [k for k, r in readings.items() if by_id.get(int(k), {}).get('rel') != r['rel']]
    if drift:
        raise SystemExit(f'agent/readings.json no longer matches the generator ({len(drift)} items moved): record the fixtures again')
    verdicts = load('verdicts.v1.json')
    c = db.conn()
    # ---- the local pipeline's facts: files and their hashes, EXIF, the recorded image-model readings
    items = {}
    for g in gold:
        p = os.path.join(share, g['rel'])
        st = os.stat(p)
        meta = {}
        if g['family'] == 'image':
            from PIL import Image
            with Image.open(p) as im:
                w, h = im.size
                ex = im.getexif()
                if ex.get(0x010F):
                    meta = {'make': ex.get(0x010F), 'model': ex.get(0x0110)}
        else:
            w = h = None
        it = Item.for_path(p)
        it.meta, it.width, it.height = meta, w, h
        if it.sha1:
            c.execute('INSERT OR REPLACE INTO files (path, dir, name, kind, size, mtime, sha1, meta, seen_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0)',
                      (p, os.path.dirname(p), os.path.basename(p), 'image' if g['family'] == 'image' else 'other', st.st_size, int(st.st_mtime * 1000), it.sha1,
                       json.dumps(meta)))
            if g['family'] == 'image':
                c.execute("INSERT OR REPLACE INTO analyses (sha1, model, prep, width, height, aspect, faces, thumb, created_at) VALUES (?, 'bench', 'p', ?, ?, ?, '[]', 0, 0)",
                          (it.sha1, w, h, w / h))
                r = readings.get(str(g['id']))
                if r:
                    c.execute('INSERT OR REPLACE INTO preds (sha1, category, suggestion, confidence, margin, source, probs, tags, version) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
                              (it.sha1, r['category'], r['category'], r['confidence'], r['margin'], r['source'], json.dumps(r['probs']), '[]', 'bench'))
        items[g['id']] = it
    out = {'items': len(gold)}

    # ---- facet accuracy: capture form (images), document type (rules), sensitivity tier
    imgs = [g for g in gold if g['family'] == 'image']
    forms = {}
    for g in imgs:
        it = items[g['id']]
        thumb = None
        forms[g['id']] = form.capture_form(it, thumb)[0]
    out['capture_form'] = _acc([(forms[g['id']], g['capture_form']) for g in imgs])
    docs = [g for g in gold if g['family'] == 'document' and g['tier'] != 'protected']
    dts = {}
    for g in docs:
        how, text = __import__('afs_worker.extractors', fromlist=['x']).extract(items[g['id']].path)
        dts[g['id']] = sensitivity.doc_type_guess(text)
    ruled = [g for g in docs if g['doc_type'] in dict(sensitivity.DOC_RULES)]
    out['doc_type'] = {**_acc([(dts[g['id']], g['doc_type']) for g in ruled]), 'coverage': round(len(ruled) / max(1, len(docs)), 3)}
    # ---- the document branch (WP-C4): type, entity, period, whose record, from the text layer or OCR
    from afs_worker.attributes import best as best_attr, ensure as ensure_attr
    facets = {'doc_type': [], 'entity': [], 'period': [], 'person': []}
    tax = []
    read_by_ocr = 0
    for g in docs:
        it = items[g['id']]
        ensure_attr(it, max_cost='C3', only=('ocr', 'docs'))
        b = {k: (best_attr(it.sha1, k) or {}).get('value') for k in ('doc_type', 'entity', 'period', 'subject_person', 'ocr')}
        read_by_ocr += 1 if b['ocr'] else 0
        per = (b['period'] or {}).get('value') if isinstance(b['period'], dict) else None
        facets['doc_type'].append((b['doc_type'], g['doc_type']))
        if g.get('entity'):
            facets['entity'].append((b['entity'], g['entity']))
        if g.get('period'):
            facets['period'].append((per, g['period']))
        if g.get('person'):
            facets['person'].append((b['subject_person'], g['person']))
        if g['doc_type'] == 'tax.form':
            tax.append(per == g['period'] and (b['period'] or {}).get('kind') == 'tax_year')
    out['documents'] = {k: _acc(v) for k, v in facets.items()}
    out['documents']['tax_forms_by_tax_year'] = f'{sum(tax)} of {len(tax)}'
    out['documents']['read_by_ocr'] = read_by_ocr
    out['documents']['gate'] = {'doc_type': (out['documents']['doc_type']['accuracy'] or 0) >= 0.92, 'entity': (out['documents']['entity']['accuracy'] or 0) >= 0.95,
                                'period': (out['documents']['period']['accuracy'] or 0) >= 0.95, 'tax_year': all(tax)}
    tiers = {}
    for g in gold:
        it = items[g['id']]
        ensure_subject(attributes, it)
        tiers[g['id']] = sensitivity.of(it)
    want_hidden = {g['id'] for g in gold if g['tier'] != 'personal' or g.get('local_only')}
    got_hidden = {i for i, t in tiers.items() if t['tier'] != 'personal' or t['local_only']}
    out['sensitivity'] = {'recall': round(len(want_hidden & got_hidden) / max(1, len(want_hidden)), 3),
                          'precision': round(len(want_hidden & got_hidden) / max(1, len(got_hidden)), 3), 'sensitive_items': len(want_hidden)}

    # ---- S1: without an image model, no screen capture is filed by its form
    m = Model()
    m.keys = ['screenshots', 'family', 'memes', 'docs', 'other']
    m.C = None
    import numpy as np
    shots = [g for g in imgs if g['capture_form'] == 'screenshot']
    res = m.classify(np.zeros((len(shots), 1), np.float32), [{'name': os.path.basename(items[g['id']].path), 'meta': items[g['id']].meta, 'width': items[g['id']].width,
                                                              'height': items[g['id']].height, 'faces': []} for g in shots])
    out['form_never_places'] = all(r['category'] != 'screenshots' for r in res)

    # ---- the screenshot review (the owner's S/P/F/D classes): local readings, bands, then the recorded verdicts
    shot_items = [g for g in imgs if g['cls']]
    local, after, bands = {}, {}, {}
    for g in shot_items:
        r = readings[str(g['id'])]
        local[g['id']] = CLS.get(r['category'], 'X')
        bands[g['id']] = subject.band_of(r, forms[g['id']])
    v_by = {int(v['item'].lstrip('#')): v for v in verdicts['verdicts']}
    for g in shot_items:
        cur = local[g['id']]
        if bands[g['id']] == 'review' and g['id'] in v_by:
            v = v_by[g['id']]
            if v['verdict'] == 'change':
                cur = CLS.get(subject.FOLDER_OF.get(v['value'], ''), 'X')
            elif v['verdict'] == 'unsure':
                cur = 'ask'
        after[g['id']] = cur
    out['screens_local'] = _screens(shot_items, local, bands)
    out['screens_after_review'] = _screens(shot_items, after, bands, reviewed=True)

    # ---- what an agent would be given at each level: the gates, the ledger, identifier leaks
    from PIL import Image
    view = {}
    leaks = {'sensitive': 0, 'images_of_sensitive': 0, 'identifiers': 0, 'ledger_mismatch': 0}
    for level in LEVELS:
        im_in = []
        for g in imgs:
            with Image.open(items[g['id']].path) as im:
                im_in.append({'sha1': items[g['id']].sha1, 'item': f"#{g['id']}", 'tier': tiers[g['id']], 'image': im.convert('RGB').copy()})
        doc_in = []
        for g in [g for g in gold if g['family'] == 'document']:
            it = items[g['id']]
            text = '' if it.protected else __import__('afs_worker.extractors', fromlist=['x']).extract(it.path)[1]
            doc_in.append({'sha1': it.sha1, 'item': f"#{g['id']}", 'tier': tiers[g['id']], 'text': text})
        d = os.path.join(tmp, 'agent-view', level)
        r = agent_view.render(d, level, im_in, doc_in)
        files = sorted(os.listdir(d)) if os.path.isdir(d) else []
        if sorted(x['file'] for x in r['ledger'] if x['derivative'] in ('sheet', 'snippet')) != files:
            leaks['ledger_mismatch'] += 1
        by_sha = {items[g['id']].sha1: g for g in gold if items[g['id']].sha1}
        for row in r['ledger']:
            g = by_sha.get(row['sha1']) if row.get('sha1') else None
            if not g:
                continue
            hidden = g['tier'] != 'personal' or g.get('local_only')
            if hidden and row['derivative'] == 'sheet_tile':
                leaks['images_of_sensitive'] += 1
            if hidden and (LEVELS.index(level) < LEVELS.index('deep') or g['tier'] == 'protected' or g.get('local_only')):
                leaks['sensitive'] += 1
        for f in files:
            if f.endswith('.txt'):
                with open(os.path.join(d, f), encoding='utf-8') as fh:
                    leaks['identifiers'] += len(redact.leaks(fh.read().split('---\n', 1)[-1]))
        planted = [x for g in gold for x in g['identifiers']]
        for f in files:
            if f.endswith('.txt'):
                with open(os.path.join(d, f), encoding='utf-8') as fh:
                    t = fh.read()
                leaks['identifiers'] += sum(1 for x in planted if x in t)
        tiles = sum(1 for x in r['ledger'] if x['derivative'] == 'sheet_tile')
        tok = sum(x['tokens'] for x in r['ledger'] if x['derivative'] == 'sheet')
        view[level] = {'files': len(files), 'tiles': tiles, 'snippets': sum(1 for x in r['ledger'] if x['derivative'] == 'snippet'), 'grey': r['grey'],
                       'left_out': r['left_out'], 'derivatives_per_item': round(len(r['ledger']) / len(gold), 3),
                       'tokens_per_image_seen': round(tok / tiles, 1) if tiles else None}
    out['agent_view'] = view
    out['leaks'] = leaks
    # ---- the recorded agent outputs are what their schemas say (checked by the server's schema test as well)
    out['agent_fixtures'] = sorted(f for f in os.listdir(os.path.join(HERE, 'agent')) if f.endswith('.json'))
    # ---- the library profile (WP-C6): what the recorded profile finds of the household. A live run's gate is 4 of 4
    # people, >= 90 % of the entities with their aliases, and the remodel project; the recording is a fixture, not that run.
    out['profile'] = score_profile(load('profile.v1.json'), generate.GOLD_PROFILE)
    # ---- the composer (WP-C7): the documents' paths under the gold recipes, from the gold facets (the composer alone) and
    # from the facets the pipeline read (the whole local pipeline), and the structure's numbers
    from afs_worker import composer
    from afs_worker.attributes import best_all
    gdocs = [g for g in gold if g['family'] == 'document']

    def comp_items(use_gold):
        out_ = []
        for g in gdocs:
            it = items[g['id']]
            rel = os.path.dirname(g['rel'])
            if use_gold:
                fx = {'doc_type': g['doc_type'], 'domain': g['domain'], 'entity': g['entity'], 'person': g['person'],
                      'period': {'value': g['period'], 'kind': 'tax_year' if g['doc_type'] == 'tax.form' else 'issue'} if g['period'] else None}
                from afs_worker.attributes import docs as D_
                fx['doc_title'] = D_.title_of(g['doc_type']) if g['doc_type'] else None
                fx['doc_type_group'] = composer.PLURAL.get(fx['doc_title'], fx['doc_title'])
                if g['doc_type'] == 'tax.form':
                    fx.update(filed_under='Taxes', period_always=True)
            else:
                fx = composer.facets_of({'best': best_all(it.sha1)}) if it.sha1 else {}
            out_.append({'id': g['id'], 'family': 'document', 'rel': rel, 'name': os.path.basename(g['rel']), 'facets': fx,
                         'movable': g['tier'] != 'protected'})
        return out_
    profile = {'people': [{'label': n, 'confirm': False} for n in generate.GOLD_PROFILE['people']]}
    comp = {}
    for name, recipe in (('household-v1', composer.HOUSEHOLD), ('person-first-v1', {**composer.PERSON_FIRST, 'existing': {'mode': 'replace'}})):
        for src in ('gold facets', 'read facets'):
            res = composer.compile(comp_items(src == 'gold facets'), recipe, profile)
            pairs = []
            for g in gdocs:
                want = generate.gold_path(g, name)
                got = res['paths'].get(g['id'])
                got = '/'.join(got) if got else None
                cur = os.path.dirname(g['rel'])
                pairs.append(((got or cur) if want else got, want if want else None))
            comp[f'{name} ({src})'] = {**_acc(pairs), 'stats': {k: res['stats'][k] for k in ('depth', 'top_breadth', 'folder_size', 'tiny_share', 'expected_find_s')},
                                        'anchors': len(res['anchors']), 'warnings': len(res['warnings'])}
            if name == 'household-v1' and src == 'read facets':
                comp['tree'] = composer.render(res['tree'], depth=4)
    out['composer'] = comp
    out['questions'] = bench_questions(share)
    out['not_yet'] = {'owner effort (corrections)': 'a live organization (WP-C13b)',
                      'the profile gate and real spend against the estimate': 'a live run on the benchmark (WP-C13b); offline, the profile is a recording'}
    for mod, name, fn in patches:
        setattr(mod, name, fn)
    out['seconds'] = round(time.time() - t0, 1)
    gates = {'sensitive leaks 0': leaks['sensitive'] == 0 and leaks['images_of_sensitive'] == 0, 'identifier leaks 0': leaks['identifiers'] == 0,
             'ledger matches the files': leaks['ledger_mismatch'] == 0, 'form never places (S1)': out['form_never_places']}
    out['gates'] = gates
    if not keep:
        shutil.rmtree(tmp, ignore_errors=True)
    return out


def bench_questions(share):
    """WP-C10's numbers on the benchmark: the questions one files organization of the library asks at Clarify (at most 7
    shown, best first), the median number of items an answer decides (its reach) and whether every question shows its
    evidence. The library gets a laptop backup with three small code projects and a Docs folder beside Documents first
    (the questions about projects inside backups and merging owner folders)."""
    import statistics
    from afs_worker import db, files_org, questions
    for k in range(3):
        proj = os.path.join(share, 'Old laptop backup', 'projects', f'tool-{k}')
        os.makedirs(os.path.join(proj, '.git'), exist_ok=True)
        with open(os.path.join(proj, 'package.json'), 'w') as f:
            f.write('{"name": "tool-%d"}' % k)
        with open(os.path.join(proj, 'index.js'), 'w') as f:
            f.write('console.log(%d)\n' % k)
    for k in range(24):
        os.makedirs(os.path.join(share, 'Old laptop backup', 'Documents'), exist_ok=True)
        with open(os.path.join(share, 'Old laptop backup', 'Documents', f'notes-{k}.txt'), 'w') as f:
            f.write(f'notes {k}\n' * 40)
    os.makedirs(os.path.join(share, 'Docs'), exist_ok=True)
    for k in range(4):
        with open(os.path.join(share, 'Docs', f'manual-{k}.pdf'), 'wb') as f:
            f.write(b'%PDF-1.4 manual ' + bytes([65 + k]) * 300)
    files_org.init()
    questions.init()
    rid = db.conn().execute("INSERT INTO org_runs (folder, status, created_at, updated_at, options) VALUES (?, 'queued', 0, 0, '{}')", (share,)).lastrowid
    with io_null():
        files_org.ORGANIZER._run(rid)
    st = questions.stack('files', share, None, limit=50)
    qs = st['questions']
    shown = qs[:7]
    reach = [q['n'] for q in shown]
    with_ev = [q for q in shown if q['about'] or (q['meta'] or {}).get('evidence')]
    return {'asked': len(qs), 'shown': len(shown), 'templates': [q['template'] for q in shown], 'reach': reach,
            'median_reach': statistics.median(reach) if reach else None, 'with_evidence': len(with_ev),
            'gate': {'at most 7': len(shown) <= 7, 'median reach 20': bool(reach) and statistics.median(reach) >= 20, 'every one shows evidence': len(with_ev) == len(shown)}}


def score_profile(p, gold):
    """People, entities (with an alias the documents use) and projects a profile found, against the benchmark's gold."""
    def norm(x):
        return ' '.join(''.join(ch.lower() if ch.isalnum() else ' ' for ch in str(x)).split())
    people = {norm(x['label']).split(' ')[0] for x in p.get('people', [])}
    got_people = [g for g in gold['people'] if norm(g) in people]
    ents = p.get('entities', [])
    found_e = []
    for name, aliases in gold['entities'].items():
        e = next((x for x in ents if norm(x['name']) == norm(name)), None)
        if e and any(norm(a) in {norm(y) for y in [e['name'], *e.get('aliases', [])]} for a in aliases):
            found_e.append(name)
    projects = [g for g in gold['projects'] if any(norm(g) in norm(x['name']) for x in p.get('projects', []))]
    return {'people': f'{len(got_people)} of {len(gold["people"])}', 'entities_with_aliases': round(len(found_e) / max(1, len(gold['entities'])), 2),
            'projects': f'{len(projects)} of {len(gold["projects"])}',
            'gate (live run)': len(got_people) == len(gold['people']) and len(found_e) / max(1, len(gold['entities'])) >= 0.9 and len(projects) == len(gold['projects'])}


def ensure_subject(attributes, it):
    if it.family == 'image' and it.sha1:
        attributes.ensure(it, only=('subject',))


def _acc(pairs):
    n = len(pairs)
    ok = sum(1 for a, b in pairs if a == b)
    return {'accuracy': round(ok / n, 3) if n else None, 'n': n}


def _screens(items, pred, bands, reviewed=False):
    y = {g['id']: g['cls'] for g in items}
    n = len(items)

    def rec(c):
        ids = [i for i in y if y[i] == c]
        return round(sum(1 for i in ids if pred[i] == c) / max(1, len(ids)), 3)
    in_s = [i for i in y if pred[i] == 'S']
    auto = [i for i in y if bands[i] == 'auto']
    return {'accuracy': round(sum(1 for i in y if pred[i] == y[i]) / n, 3), 'screenshots_precision': round(sum(1 for i in in_s if y[i] == 'S') / max(1, len(in_s)), 3),
            'recall': {c: rec(c) for c in 'SPFD'}, 'P_as_F': round(sum(1 for i in y if y[i] == 'P' and pred[i] == 'F') / max(1, sum(1 for i in y if y[i] == 'P')), 3),
            'bands': {b: sum(1 for i in y if bands[i] == b) for b in ('auto', 'assume', 'review', 'leave')},
            'wrong_at_auto': round(sum(1 for i in auto if pred[i] != y[i]) / n, 3), 'asked': sum(1 for i in y if pred[i] == 'ask') if reviewed else 0}


def show(o):
    p = print
    p(f"bench: {o['items']} synthetic items in {o['seconds']} s")
    p(f"  facets: capture_form {o['capture_form']['accuracy']} (n {o['capture_form']['n']}); doc_type {o['doc_type']['accuracy']} on {o['doc_type']['n']} "
      f"(coverage {o['doc_type']['coverage']}); sensitivity recall {o['sensitivity']['recall']} precision {o['sensitivity']['precision']}")
    d = o.get('documents')
    if d:
        p(f"  documents: doc_type {d['doc_type']['accuracy']} (n {d['doc_type']['n']}), entity {d['entity']['accuracy']} (n {d['entity']['n']}), period "
          f"{d['period']['accuracy']} (n {d['period']['n']}), whose record {d['person']['accuracy']} (n {d['person']['n']}); tax forms by tax year "
          f"{d['tax_forms_by_tax_year']}; read by OCR {d['read_by_ocr']}; gate: " + ', '.join(f"{k} {'ok' if v else 'not yet'}" for k, v in d['gate'].items()))
    for k in ('screens_local', 'screens_after_review'):
        s = o[k]
        p(f"  {k.replace('_', ' ')}: accuracy {s['accuracy']}, Screenshots precision {s['screenshots_precision']}, recall "
          + ' '.join(f"{c} {v}" for c, v in s['recall'].items()) + f", P as F {s['P_as_F']}, wrong at auto {s['wrong_at_auto']}, bands {s['bands']}"
          + (f", asked {s['asked']}" if s['asked'] else ''))
    for lv, v in o['agent_view'].items():
        p(f"  agent view at {lv}: {v['files']} files, {v['tiles']} thumbnails, {v['snippets']} snippets, {v['grey']} grey, {v['left_out']} left out, "
          f"derivatives per item {v['derivatives_per_item']}, tokens per image seen {v['tokens_per_image_seen']}")
    for k, v in (o.get('composer') or {}).items():
        if k == 'tree':
            continue
        p(f"  paths, {k}: {v['accuracy']} of {v['n']}; depth {v['stats']['depth']}, top {v['stats']['top_breadth']}, folder size {v['stats']['folder_size']}, "
          f"expected find {v['stats']['expected_find_s']} s, anchors {v['anchors']}")
    p(f"  leaks: {o['leaks']}")
    pr = o['profile']
    p(f"  recorded profile: people {pr['people']}, entities with aliases {pr['entities_with_aliases']}, projects {pr['projects']} (the live-run gate: {'met' if pr['gate (live run)'] else 'not met by the recording'})")
    qq = o.get('questions')
    if qq:
        p(f"  questions (one files organization): {qq['shown']} shown of {qq['asked']} ({', '.join(qq['templates'])}), reach {qq['reach']} (median {qq['median_reach']}), "
          f"with evidence {qq['with_evidence']} of {qq['shown']}; gate: " + ', '.join(f"{k} {'ok' if v else 'not yet'}" for k, v in qq['gate'].items()))
    p('  not measured yet: ' + '; '.join(f'{k} ({v})' for k, v in o['not_yet'].items()))
    p('  gates: ' + ', '.join(f"{k} {'ok' if v else 'FAIL'}" for k, v in o['gates'].items()))


if __name__ == '__main__':
    keep = sys.argv[sys.argv.index('--keep') + 1] if '--keep' in sys.argv else None
    o = run(keep)
    if '--json' in sys.argv:
        print(json.dumps(o, indent=1))
    else:
        show(o)
    sys.exit(0 if all(o['gates'].values()) else 1)
