"""subject and screen_shows: what an image shows (ATTRIBUTES.md §3.2, §3.3), from the photo classifier's reading (zero-shot,
the trained head, the screen check) or the owner's label. The photo folders are reframed as subject values, and
Screenshots means screen content: a screenshot of a family photo is subject moment.people with screen_shows photo.

Each value carries its band (DECISION-TREE.md §5): auto, assume, review, ask or leave. Disagreement between the form
hint and the content reading with a margin under 0.3 is review, never the rule (S4).
"""
from .. import db
from . import Extractor, register

SUBJECT_OF = {
    'selfies': 'moment.people.selfie', 'family': 'moment.people', 'food': 'moment.food', 'nature': 'moment.scene.nature',
    'places': 'moment.scene.places', 'pets': 'moment.pets', 'things': 'moment.things', 'screenshots': 'screen.ui', 'memes': 'forward',
    'docs': 'document', 'other': 'other',
}
FOLDER_OF = {v: k for k, v in SUBJECT_OF.items()}
MOMENTS = {k for k, v in SUBJECT_OF.items() if v.startswith('moment.')}
SCREEN_SHOWS = {'screen.ui': 'ui', 'forward': 'forward', 'document': 'document'}
DISAGREE_MARGIN = 0.3   # S4
# The screen check's confidence that reaches auto. Wave 1: at 0.95, 249 of the 475 reviewed captures reached auto and 6 of
# them (1.3 %) were wrong. Wave 3 (WP-C4): with the OCR reading's nudges and its vote (a capture whose text alone points
# elsewhere goes to review, S4), at 0.97 229 reach auto and 4 of them (0.84 %) are wrong, on both halves alike (2 + 2).
# The rest are assume or review: the review band is Claude's (CLAUDE-ENGINE.md §2f), at Samples consent.
AUTO_CONF = {'head': None, 'zero-shot': 0.9, 'screen': 0.97}


def subject_of(category):
    if not category or category == 'unsure':
        return None
    return SUBJECT_OF.get(category, f'custom.{category.replace("-", "_")[:40]}')


def screen_shows_of(subject):
    if subject is None:
        return None
    if subject.startswith('moment.'):
        return 'photo'
    return SCREEN_SHOWS.get(subject, 'other')


# The text's document vote (WP-C13b), measured on the owner's labelled captures (numbers only): documents read as screens
# or forwards without much confidence go to Claude's review.
DOC_VOTE = {'doc_words': 3, 'money': 1, 'max_ui': 1, 'max_conf': 0.9}


def band_of(pred, form=None, ocr=None):
    """auto | assume | review | leave for one classifier reading (and the capture form hint, and the numbers of its OCR
    reading: when what the text alone says disagrees with the image reading, review, S4)."""
    if not pred:
        return 'leave'
    src = pred.get('source')
    if src == 'label':
        return 'auto'
    cat, conf, margin = pred.get('category'), float(pred.get('confidence') or 0), float(pred.get('margin') or 0)
    if cat in (None, 'unsure'):
        return 'review' if pred.get('suggestion') else 'leave'
    probs = pred.get('probs') or {}
    screenish = form in ('screenshot', 'screen_recording') or src in ('screen', 'screen_head')
    if screenish and ocr:
        from ..classify import ocr_vote
        v = ocr_vote(ocr)
        if v is not None and v != cat and not (v == 'family' and cat in MOMENTS):
            return 'review'
        # S4 for documents (wave 4, WP-C13b): text that reads like a document (document words and an amount, few app words)
        # while the image reads as a screen or a forward without much confidence goes to review, not to a folder.
        cues = ocr.get('cues') or {}
        if (cat in ('screenshots', 'memes') and conf < DOC_VOTE['max_conf'] and ocr.get('lines', 0) >= 5 and cues.get('doc', 0) >= DOC_VOTE['doc_words']
                and cues.get('money', 0) >= DOC_VOTE['money'] and cues.get('ui', 0) <= DOC_VOTE['max_ui']):
            return 'review'
    if screenish and probs:
        ui = float(probs.get('screenshots', 0))
        other = max((float(v) for k, v in probs.items() if k != 'screenshots'), default=0.0)
        if abs((other if cat == 'screenshots' else float(probs.get(cat, conf))) - ui) < DISAGREE_MARGIN and cat != 'screenshots':
            return 'review'
        if cat == 'screenshots' and ui - other < DISAGREE_MARGIN:
            return 'review'
    band = _band_core(src, cat, conf, margin)
    # A facet the owner corrected often over the last organizations is demoted: auto becomes assume (WP-C13b drift).
    if band == 'auto' and src != 'label':
        try:
            from .. import drift
            if drift.demoted('category'):
                return 'assume'
        except Exception:
            pass
    return band


def _band_core(src, cat, conf, margin):
    if src == 'head':
        return 'auto'   # decide() already applied the head's 95 %-precision thresholds
    if src == 'screen_head':
        # the screen head's own thresholds (99 % precision on held-out labels: the 1 % wrong-at-auto gate)
        from . import heads
        from ..model import MODEL
        h = heads.screen_head(MODEL.space)
        th = ((h or {}).get('thresholds') or {}).get(cat)
        if th is not None and th < 1.0 and conf >= th and margin >= 0.1:
            return 'auto'
        return 'assume' if conf >= 0.6 and margin >= 0.1 else 'review'
    cut = AUTO_CONF.get(src, 0.9)
    if conf >= cut and margin >= 0.1:
        return 'auto'
    return 'assume' if conf >= 0.6 else 'review'


def _pred_version(item):
    r = db.conn().execute('SELECT version, category, confidence FROM preds WHERE sha1 = ?', (item.sha1,)).fetchone() if item.sha1 else None
    lab = db.conn().execute('SELECT category FROM labels WHERE sha1 = ?', (item.sha1,)).fetchone() if item.sha1 else None
    o = db.conn().execute("SELECT ver FROM attrs WHERE sha1 = ? AND key = 'ocr' LIMIT 1", (item.sha1,)).fetchone() if item.sha1 else None
    return f"{r['version'] if r else '-'}:{r['category'] if r else '-'}:{round(r['confidence'] or 0, 3) if r else '-'}:{lab['category'] if lab else '-'}:{'ocr' if o else '-'}"


def _run(item):
    if item.family != 'image' or not item.sha1:
        return None
    pred = item.pred
    if pred is None:
        r = db.conn().execute('SELECT category, suggestion, confidence, margin, source, probs FROM preds WHERE sha1 = ?', (item.sha1,)).fetchone()
        if not r:
            return None
        import json
        pred = {**dict(r), 'probs': json.loads(r['probs'] or '{}')}
    lab = db.conn().execute('SELECT category FROM labels WHERE sha1 = ?', (item.sha1,)).fetchone()
    form_row = db.conn().execute("SELECT value FROM attrs WHERE sha1 = ? AND key = 'capture_form'", (item.sha1,)).fetchone()
    form = form_row['value'].strip('"') if form_row else None
    if lab:
        pred = {'category': lab['category'], 'confidence': 1.0, 'margin': 1.0, 'source': 'label'}
    subj = subject_of(pred.get('category'))
    o = db.conn().execute("SELECT value FROM attrs WHERE sha1 = ? AND key = 'ocr' ORDER BY created_at DESC LIMIT 1", (item.sha1,)).fetchone()
    import json as _json
    band = band_of(pred, form, _json.loads(o['value']) if o else None)
    source = {'label': 'owner', 'head': 'head', 'screen_head': 'head', 'zero-shot': 'zero_shot', 'screen': 'zero_shot', 'rule': 'heuristic'}.get(pred.get('source'), 'local')
    ev = {'source': source, 'band': band, 'from': pred.get('source'), 'folder': pred.get('category')}
    if subj is None and pred.get('suggestion'):
        ev['suggestion'] = subject_of(pred.get('suggestion'))
    out = {'subject': (subj, round(float(pred.get('confidence') or 0), 4), ev)}
    if form in ('screenshot', 'screen_recording') or pred.get('source') in ('screen', 'screen_head'):
        out['screen_shows'] = (screen_shows_of(subj), round(float(pred.get('confidence') or 0), 4), dict(ev))
    return out


EXTRACTOR = register(Extractor('subject', 2, ('subject', 'screen_shows'), _run, cost='C1', privacy=1, families=('image',), role='meaning',
                               needs=('pred',), source='zero_shot', inputs=_pred_version,
                               description='What an image shows (moment, document, screen, forward, art) from the photo classifier or your label, with its band.'))
