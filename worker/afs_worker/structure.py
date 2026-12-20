"""Two phase 2 leftovers for the Files organizer (research B9 and C):

- F7 "same project?": two folders whose names say they are one project (`ThrottlingLibrary/` and
  `code/throttling-old/`). They are asked about first; "Same" becomes a `related` card that moves the older one
  next to the newer into `_versions/` (nothing is deleted); "Different" is remembered and never asked again.
- The suggested structure (off by default; needs document embeddings, `embed.text.doc`): loose files are
  embedded ("This is a file name: …" plus the first 1 KB of text, never a protected file), clustered by cosine
  similarity, and each cluster becomes an F9 question ("These 14 files look related (tax, 1099, w2). Folder
  name: …"). A named cluster becomes a folder in the `structure` card; "Not a group" is remembered. Names
  come from the files' own words (c-TF-IDF keywords), so no model is needed to name them.
"""
import collections
import hashlib
import math
import os
import re
import unicodedata

from . import paths

STOP = set('the a an and or of to in for on with by from at is are this that file files copy final new old v1 v2 v3 img scan '
           'document doc pdf jpg jpeg png txt docx xlsx untitled'.split())


def _norm(name):
    from .files_org import family_key
    k = family_key(os.path.splitext(name)[0] if '.' in name[1:] else name)
    k = re.sub(r'[ _-](old|backup|bak|copy|archive|orig|original)$', '', k)
    return re.sub(r'[^a-z0-9]', '', unicodedata.normalize('NFKD', k))


def related_pairs(tree, limit=4):
    """[(a, b)] folder pairs that look like one project: the same normalised name, or one a 6+ letter prefix of
    the other; both projects, repos or folders with files; never identical copies (the duplicates card)."""
    cands = []
    for p, kind in tree.units.items():
        if kind in ('project', 'git repo', 'bare git repo'):
            cands.append(p)
    for d, info in tree.dirs.items():
        if d != tree.root and info['files'] >= 3 and not any(paths.is_within(d, u) for u in tree.units):
            cands.append(d)
    by = collections.defaultdict(list)
    for p in cands:
        n = _norm(os.path.basename(p))
        if len(n) >= 4:
            by[n].append(p)
    keys = sorted(by)
    out = []
    for i, k in enumerate(keys):
        group = list(by[k])
        for k2 in keys[i + 1:]:
            if len(k) >= 6 and k2.startswith(k):
                group += by[k2]
        group = sorted(set(group))
        for a in group:
            for b in group:
                if a < b and not paths.is_within(a, b) and not paths.is_within(b, a):
                    out.append((a, b))
    seen, res = set(), []
    for a, b in out:
        if (a, b) not in seen:
            seen.add((a, b))
            res.append((a, b))
    return res[:limit]


def _mtime(p):
    try:
        return os.stat(paths.to_fs(p)).st_mtime
    except OSError:
        return 0


def related_card(tree, rules, ctx):
    """Ask F7 for new pairs; build the `related` card from pairs the owner said are the same project."""
    from . import questions
    from .files_org import card, plan as P
    decided = {tuple(r['matcher'].get('pair') or ()): r['value'] for r in questions.all_of(rules, 'same')}
    ops, items, members, made = [], [], [], set()
    for a, b in related_pairs(tree):
        v = decided.get((a, b))
        if v is None:
            ctx.ask.append({'type': 'F7', 'pair': [a, b]})
            continue
        if v != 'same':
            continue
        newer, older = (a, b) if _mtime(a) >= _mtime(b) else (b, a)
        target = os.path.join(os.path.dirname(newer), '_versions')
        dst = os.path.join(target, os.path.basename(older))
        if paths.is_within(newer, older) or paths.is_within(dst, older):
            continue
        if target not in made and target not in tree.dirs:
            ops.append({'op': 'mkdir', 'path': target})
            made.add(target)
        if paths.fold(os.path.basename(older)) in {paths.fold(n) for n in tree.dirs.get(target, {'names': []})['names']}:
            dst = os.path.join(target, P.suffixed(os.path.basename(older), 2))
        ops.append({'op': 'move', 'src': older, 'dst': dst, 'dir': True})
        items.append({'newer': newer, 'older': older, 'into': target})
        members += [a, b]
    if not items:
        return None
    rs = [r for r in questions.all_of(rules, 'same') if r['value'] == 'same']
    c = card('related', members, icon='layers', title=f'{len(items)} older cop{"y" if len(items) == 1 else "ies"} of a project',
             effect=f'tidy {len(items)} folder{"s" if len(items) != 1 else ""}', count=len(items), items=items, ops=ops,
             why='You said these folders are the same project. The older one moves next to the newer one, into `_versions/`. Nothing is deleted.')
    c['rule_ids'] = [r['id'] for r in rs]
    return c


# ------------------------------------------------------------------ suggested structure (F9)

def _tokens(name, text=''):
    stem = os.path.splitext(name)[0]
    stem = re.sub(r'^(img|dsc|scan|screenshot|pxl|vid)[_ -]?\d+', ' ', stem, flags=re.I)
    words = re.findall(r'[A-Za-z][A-Za-z]{2,}', stem + ' ' + text[:400])
    return [w.lower() for w in words if w.lower() not in STOP]


def _snippet(p):
    from . import extractors
    if paths.content_protected(p):
        return ''
    ext = paths.ext_of(os.path.basename(p))
    if ext in ('txt', 'md', 'csv', 'json', 'html', 'htm'):
        try:
            with open(paths.to_fs(p), 'rb') as f:
                return f.read(1024).decode('utf-8', 'replace')
        except OSError:
            return ''
    if ext in ('pdf', 'docx', 'xlsx', 'pptx'):
        try:
            return extractors.extract(p)[1][:1024]
        except Exception:
            return ''
    return ''


def clusters(files, embed, threshold=0.78, min_size=4):
    """Agglomerative cosine clustering (average link) of files by embedding; noise is left alone."""
    import numpy as np
    if len(files) < min_size:
        return []
    texts = [f'This is a file name: {f["name"]}. {_snippet(f["path"])[:1000]}' for f in files]
    V = np.asarray(embed(texts), dtype=np.float32)
    V /= np.maximum(np.linalg.norm(V, axis=1, keepdims=True), 1e-9)
    groups = [[i] for i in range(len(files))]
    S = V @ V.T
    while True:
        best, pair = threshold, None
        for i in range(len(groups)):
            for j in range(i + 1, len(groups)):
                s = float(S[np.ix_(groups[i], groups[j])].mean())
                if s > best:
                    best, pair = s, (i, j)
        if not pair:
            break
        i, j = pair
        groups[i] += groups.pop(j)
    return [[files[i] for i in g] for g in groups if len(g) >= min_size]


def keywords(group, others, n=3):
    """c-TF-IDF: the words this cluster uses much more than the rest of the folder."""
    tf = collections.Counter(w for f in group for w in set(_tokens(f['name'])))
    df = collections.Counter(w for f in others for w in set(_tokens(f['name'])))
    total = max(1, len(others))
    score = {w: c * math.log(1 + total / (1 + df.get(w, 0))) for w, c in tf.items()}
    return [w for w, _ in sorted(score.items(), key=lambda kv: (-kv[1], kv[0]))[:n]]


def signature(group):
    return hashlib.sha1('\n'.join(sorted(f['path'] for f in group)).encode()).hexdigest()[:12]


def structure_card(tree, rules, ctx, embed=None):
    """Named clusters of loose files -> folders. Unnamed clusters become F9 questions."""
    from . import questions
    from .files_org import KEEP_NAMES, card, is_junk_name, plan as P
    taken = {o['src'] for c in (getattr(ctx, 'loose', None),) if c for o in c['ops'] if o.get('op') == 'move' and o.get('pattern')}
    top = [f for f in tree.files if f['dir'] == tree.root and not is_junk_name(f['name']) and f['name'].lower() not in KEEP_NAMES
           and f['path'] not in taken and not paths.content_protected(f['path'])]
    from . import providers
    if embed is None:
        embed = providers.embed_doc
    try:
        # One batch, one space: a cloud service embeds it only when every file (name and first lines) is cleared.
        with providers.about([f['path'] for f in top[:400]]):
            groups = clusters(top[:400], embed)
    except Exception as e:
        print(f'structure: no clusters ({type(e).__name__}: {e})', flush=True)
        return None
    named = {r['matcher'].get('cluster'): r['value'] for r in questions.all_of(rules, 'cluster')}
    ops, items, members = [], [], []
    existing = {paths.fold(n) for n in tree.dirs.get(tree.root, {'names': []})['names']}
    for g in groups:
        sig = signature(g)
        kw = keywords(g, top)
        v = named.get(sig)
        if v is None:
            ctx.ask.append({'type': 'F9', 'cluster': sig, 'files': [f['path'] for f in g][:24], 'keywords': kw,
                            'suggested': ' '.join(w.capitalize() for w in kw[:2]) or 'Related files'})
            continue
        if not isinstance(v, dict) or not v.get('name'):
            continue   # "not a group"
        name = P.safe_folder_name(v['name']) if hasattr(P, 'safe_folder_name') else v['name']
        target = os.path.join(tree.root, name)
        if paths.fold(name) not in existing:
            ops.append({'op': 'mkdir', 'path': target})
            existing.add(paths.fold(name))
        dest_names = {paths.fold(n) for n in tree.dirs.get(target, {'names': []})['names']}
        for f in g:
            nm, k = f['name'], 2
            while paths.fold(nm) in dest_names:
                nm = P.suffixed(f['name'], k)
                k += 1
            dest_names.add(paths.fold(nm))
            ops.append({'op': 'move', 'src': f['path'], 'dst': os.path.join(target, nm), 'size': f['size']})
        items.append({'folder': name, 'files': len(g), 'keywords': kw, 'examples': [f['name'] for f in g[:4]]})
        members += [f['path'] for f in g]
    if not items:
        return None
    ctx.filled |= {os.path.join(tree.root, i['folder']) for i in items}
    return card('structure', members, icon='grid', title=f'File {len(members)} related files into {len(items)} named folder{"s" if len(items) != 1 else ""}',
                effect=f'{len(items)} folder{"s" if len(items) != 1 else ""}', count=len(members), items=items, ops=ops,
                why='Files that read alike (by a local embedding model), in folders you named. Nothing is deleted.')
