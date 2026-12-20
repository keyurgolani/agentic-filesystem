"""The sensitive tier (Claude-first wave 1, WP-C3; ATTRIBUTES.md §8; DECISIONS 2): between protected (never read) and
personal (may reach an agent as a derivative under Samples consent).

Sensitive items are read locally like any file and filed by local rules and models, but an agent never sees them below
Deep consent, and then only as redacted text, never as an image. No first-page thumbnail is made for them either.

- protected   manifests/protected-paths.json (secrets, keys, databases): content never read by anything.
- sensitive   a folder or name that reads like identity, medical, legal, school records or full statements (the manifest's
              sensitive section); a document whose first pages read like one of the sensitive doc types, or hold more than
              max_identifiers identifiers; a scan or a photo of a document whose kind can't be read (no OCR model, or text
              in a script the reader can't read); anything in a Local only folder (adult or private). Recall over
              precision: when it can't tell, a document is sensitive.

Since wave 3 (WP-C4) scans and photos of documents are read by OCR when the model is installed (attributes/ocr.py), so
their tier comes from what they say, like a born-digital document's: a scanned receipt is personal, a scanned passport
sensitive. Without the model nothing changes: they stay sensitive.
- personal    everything else.

The content part is an attribute of the content (sensitivity@1, by SHA-1); the path part is read from where the item is
now, every time (of()).
"""
import fnmatch
import json
import re

from .. import extractors, paths, protect
from . import Extractor, best, register
from . import redact as R

_manifest = None


def manifest():
    global _manifest
    if _manifest is None:
        with open(protect.manifest_path(), encoding='utf-8') as f:
            s = json.load(f).get('sensitive') or {}
        _manifest = {
            'dir': re.compile(s['dir_words'], re.I) if s.get('dir_words') else None,
            'name': re.compile(s['name_words'], re.I) if s.get('name_words') else None,
            'local_only': re.compile(s['local_only_dir_words'], re.I) if s.get('local_only_dir_words') else None,
            'doc_types': list(s.get('doc_types') or []),
            'max_identifiers': int(s.get('max_identifiers', 2)),
            'exempt': {e.lower() for e in (protect.rules().exempt or set())},
        }
    return _manifest


# Doc-type rules on text: the document branch's vocabulary (attributes/docs.py, WP-C4), first match wins.
from .docs import TYPES as _DOC_TYPES  # noqa: E402

DOC_RULES = [(t, p) for t, _, _, _, p in _DOC_TYPES]


def doc_type_guess(text):
    from .docs import doc_type_rule
    return doc_type_rule(text)[0]


def _sensitive_type(dt):
    return bool(dt) and any(fnmatch.fnmatchcase(dt, g) for g in manifest()['doc_types'])


def path_reasons(path):
    """(sensitive reasons, local_only) from where an item is: its folders and its name."""
    M = manifest()
    if not path:
        return [], False
    segs = [s for s in path.split('/') if s]
    name = segs[-1] if segs else ''
    why = []
    local_only = bool(M['local_only']) and any(M['local_only'].search(s) for s in segs)
    if local_only:
        why.append('in a Local only folder')
    if M['dir'] and any(M['dir'].search(s) for s in segs[:-1]):
        why.append('in a folder of sensitive records')
    ext = paths.ext_of(name)
    if M['name'] and M['name'].search(name) and ext not in M['exempt']:
        why.append('its name reads like a sensitive record')
    return why, local_only


def content_reading(text):
    """{'doc_type', 'identifiers', 'checked', 'sensitive', 'why'} for a document's first pages."""
    dt = doc_type_guess(text)
    spans = R.scan(text or '')
    ids = [s for s in spans if s.kind not in ('email', 'phone', 'address')]
    hard = [s for s in ids if s.kind in ('ssn', 'aadhaar', 'pan', 'passport') or (s.kind == 'card' and s.checked)]
    why = []
    if _sensitive_type(dt):
        why.append(f'reads like {dt.replace(".", ": ").replace("_", " ")}')
    if len(ids) > manifest()['max_identifiers'] and dt != 'tax.form':
        why.append(f'{len(ids)} account or ID numbers')
    if hard and dt not in ('tax.form',) and not why:
        why.append('an ID number')
    return {'doc_type': dt, 'identifiers': len(ids), 'checked': sum(1 for s in ids if s.checked), 'sensitive': bool(why), 'why': why}


def _run(item):
    """The content part, by SHA-1 (documents and photos of documents)."""
    if item.protected:
        return {'sensitivity': ({'tier': 'protected', 'why': ['protected: its content is never read']}, 1.0, {'source': 'rule'})}
    if item.family == 'document':
        if not item.path:
            return None
        try:
            how, text = extractors.extract(item.path)
        except extractors.NeedsTool as e:
            return {'sensitivity': ({'tier': 'sensitive', 'why': [f'its text can\'t be read here (needs {e.tool})'], 'doc_type': None}, 0.5, {'source': 'rule'})}
        if how == 'protected':
            return {'sensitivity': ({'tier': 'protected', 'why': ['protected']}, 1.0, {'source': 'rule'})}
        if not (text or '').strip():
            # A scanned PDF (without the OCR model) or an office file without text: its kind can't be read, so it is
            # treated as sensitive.
            return {'sensitivity': ({'tier': 'sensitive', 'why': ['no readable text (a scan?): its kind can\'t be told'], 'doc_type': None}, 0.5, {'source': 'rule'})}
        r = content_reading(text)
        v = {'tier': 'sensitive' if r['sensitive'] else 'personal', 'why': r['why'], 'doc_type': r['doc_type'], 'identifiers': r['identifiers']}
        if how == 'ocr':
            v['read_by'] = 'ocr'
            ocr = best(item.sha1, 'ocr') if item.sha1 else None
            if not r['sensitive'] and _unreadable_script((ocr or {}).get('value')):
                v.update(tier='sensitive', why=['text in a script the reader can\'t read: its kind can\'t be told'])
        return {'sensitivity': (v, 0.9 if r['doc_type'] else 0.7, {'source': 'rule'})}
    if item.family == 'image':
        subj = best(item.sha1, 'subject') if item.sha1 else None
        doubt = _doc_doubt(item)
        is_doc = bool(subj and isinstance(subj['value'], str) and subj['value'].startswith('document'))
        if (doubt or is_doc) and _ocr_ready():
            # Read by OCR (wave 3): what it says decides, like a document's text; a script it can't read stays sensitive.
            from .ocr import features_of, text_of
            text = text_of(item)
            feats = features_of(item)
            if feats is not None:
                r = content_reading(text)
                if r['sensitive']:
                    return {'sensitivity': ({'tier': 'sensitive', 'why': r['why'], 'doc_type': r['doc_type'], 'read_by': 'ocr'}, 0.8, {'source': 'rule'})}
                if is_doc and _unreadable_script(feats):
                    return {'sensitivity': ({'tier': 'sensitive', 'why': ['a photo of a document in a script the reader can\'t read'], 'doc_type': None,
                                             'read_by': 'ocr'}, 0.5, {'source': 'rule'})}
                return {'sensitivity': ({'tier': 'personal', 'why': [], 'doc_type': r['doc_type'], 'read_by': 'ocr'}, 0.7, {'source': 'rule'})}
        if doubt and not is_doc:
            # The image model can't rule out a document (its reading gives one DOC_DOUBT or more): treated as one.
            return {'sensitivity': ({'tier': 'sensitive', 'why': [f'it may be a photo of a document ({doubt:.0%})'], 'doc_type': None}, 0.4, {'source': 'rule'})}
        if subj and isinstance(subj['value'], str) and subj['value'].startswith('document'):
            ocr = best(item.sha1, 'ocr_text') if item.sha1 else None
            if ocr and ocr.get('value'):
                r = content_reading(ocr['value'])
                return {'sensitivity': ({'tier': 'sensitive' if r['sensitive'] else 'personal', 'why': r['why'], 'doc_type': r['doc_type']}, 0.8, {'source': 'rule'})}
            return {'sensitivity': ({'tier': 'sensitive', 'why': ['a photo of a document: its kind can\'t be read without OCR'], 'doc_type': None}, 0.5, {'source': 'rule'})}
        return {'sensitivity': ({'tier': 'personal', 'why': []}, 0.6, {'source': 'rule'})}
    return {'sensitivity': ({'tier': 'personal', 'why': []}, 0.5, {'source': 'rule'})}


DOC_DOUBT = 0.15
UNREADABLE = {'low_conf_share': 0.5, 'min_lines': 5}


def _ocr_ready():
    try:
        from .. import providers
        return providers.ocr_model() is not None
    except Exception:
        return False


def _unreadable_script(feats):
    """Many lines the Latin reader is unsure of: text in another script (Gujarati, Hindi), so its kind can't be told."""
    return bool(feats) and feats.get('lines', 0) >= UNREADABLE['min_lines'] and feats.get('low_conf_share', 0) >= UNREADABLE['low_conf_share']


def _doc_doubt(item):
    """The image model's probability that this is a photo of a paper document, when it is DOC_DOUBT or more."""
    from .. import db
    r = db.conn().execute('SELECT probs, source FROM preds WHERE sha1 = ?', (item.sha1,)).fetchone() if item.sha1 else None
    if not r or r['source'] == 'label':
        return None
    try:
        p = float((json.loads(r['probs'] or '{}') or {}).get('docs', 0))
    except (ValueError, TypeError):
        return None
    return p if p >= DOC_DOUBT else None


def _inputs(item):
    if item.family == 'document':
        # a scan reads differently once the OCR model is there (and with another model)
        try:
            from .. import providers
            return f"ocr:{providers.ocr_model() or '-'}"
        except Exception:
            return 'ocr:-'
    if item.family != 'image' or not item.sha1:
        return None
    from .. import db
    s = best(item.sha1, 'subject')
    o = best(item.sha1, 'ocr_text')
    v = db.conn().execute('SELECT version, probs FROM preds WHERE sha1 = ?', (item.sha1,)).fetchone()
    try:
        from .. import providers
        om = providers.ocr_model() or '-'
    except Exception:
        om = '-'
    import zlib
    return f"{(s or {}).get('value')}|{bool(o)}|{(v['version'] + str(zlib.crc32((v['probs'] or '').encode()))) if v else '-'}|{om}"


EXTRACTOR = register(Extractor('sensitivity', 2, ('sensitivity',), _run, cost='C2', privacy=0, families=('document', 'image', 'media', 'other', 'archive', 'data', 'code', 'software'),
                               role='meaning', needs=('content',), source='rule', inputs=_inputs,
                               description='Protected, sensitive or personal: what an agent may never see below Deep (identity, medical, legal, school records, full statements).'))


def of(item, local_only_paths=()):
    """The tier of an item where it is now: {'tier', 'why', 'local_only'} (path rules + the content attribute)."""
    from . import ensure
    if item.protected:
        return {'tier': 'protected', 'why': ['protected: its content is never read'], 'local_only': False}
    why, lo = path_reasons(item.path)
    if item.path and any(paths.is_within(item.path, p) for p in local_only_paths):
        lo = True
        why.append('in a folder marked Local only')
    content = None
    if item.sha1:
        ensure(item, keys=('sensitivity',), max_cost='C2', only=('subject', 'sensitivity') if item.family == 'image' else ('sensitivity',))
        b = best(item.sha1, 'sensitivity')
        content = b['value'] if b else None
    elif item.family == 'document' and item.path:
        content = _run(item)['sensitivity'][0]
    if content and content.get('tier') == 'protected':
        return {'tier': 'protected', 'why': content.get('why', []), 'local_only': lo}
    if content and content.get('tier') == 'sensitive':
        why += content.get('why', [])
    tier = 'sensitive' if why else 'personal'
    return {'tier': tier, 'why': why, 'local_only': lo, 'doc_type': (content or {}).get('doc_type')}
