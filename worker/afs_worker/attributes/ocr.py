"""Text in images and scans (Claude-first wave 3, WP-C4; ATTRIBUTES.md §3.3, §4): OCR through the ocr.recognize provider
(providers/ppocr.py), cached by content.

- ocr_text  what the image (or an image-only PDF's first pages) says, at most TEXT_CAP characters (P1: read locally;
            an agent only ever gets it redacted, in a snippet card, at the consent level that allows it).
- ocr       numbers about it, for the screen check and the document branch: lines, characters, words, the share of
            the frame that is text, the mean confidence, the share of lines the Latin reader is unsure of (another
            script: Gujarati, Hindi), the tallest line, and cue counts (chat and app words, document words, money,
            web addresses, news). Numbers only: no text.

Keyed by (SHA-1, ocr@VERSION, the OCR model): a copy or a moved file reuses it; a new model reads again, lazily, the
next time the item is in scope. Without an installed OCR model nothing is computed and nothing changes (the item keeps
what it had: a document with no readable text stays sensitive).

Which items: images that may be screens, documents or forwards (screen candidates, the photo classifier reading
docs, memes or screenshots, or a docs probability of DOC_DOUBT or more), scans, and PDFs whose text layer is empty.
"""
import json
import os
import re
import shutil
import subprocess
import tempfile

from .. import db, paths
from . import Extractor, register

VERSION = 1
TEXT_CAP = 6000
MAX_SIDE = 1600          # the image is read at this size (the original, not the 1024 px analysis copy)
PDF_PAGES = 2
LOW_CONF = 0.7
DOC_DOUBT = 0.15

CUES = {
    'chat': r'\b(reply|replied|message|messages|type a message|online|last seen|delivered|typing|forwarded|whatsapp|chats|video call|voice call|'
            r'yesterday|today|unread|sent|you:|tap to|missed call|end-to-end)\b',
    'ui': r'\b(settings|search|cancel|done|edit|share|back|next|menu|home|profile|notifications?|download|install|open|sign in|sign up|log ?in|'
          r'password|allow|continue|submit|follow|following|followers|like|likes|comment|comments|subscribe|retweet|repost|view all|see all|'
          r'add to cart|buy now|checkout|order|track|wallet|upi|pay|balance|update|close|skip|apply|filter|sort|more|options|privacy|account)\b',
    'doc': r'\b(invoice|receipt|bill|total|subtotal|sub total|amount|tax|gst|vat|qty|quantity|rate|price|date|account|statement|balance|payment|'
           r'paid|due|customer|ref|reference|dear|sincerely|regards|subject|address|signature|name|policy|certificate|form|no\.|number|'
           r'patient|doctor|hospital|clinic|school|student|class|marks|grade|employee|salary|pay slip|payslip|bank|branch|ifsc)\b',
    'money': r'(₹|\$|€|£|\brs\.?\s?\d|\binr\b|\busd\b|\b\d{1,3}(?:,\d{2,3})+(?:\.\d{2})?\b|\b\d+\.\d{2}\b)',
    'web': r'(https?://|www\.|\.com\b|\.in\b|\.org\b|\.net\b|@\w{3,})',
    'news': r'\b(news|times|express|herald|samachar|bhaskar|epaper|e-paper|edition|page \d+|breaking|reporter|correspondent|editorial)\b',
}
_CUES = {k: re.compile(v, re.I) for k, v in CUES.items()}
_TIME = re.compile(r'\b([01]?\d|2[0-3]):[0-5]\d\b')


def features(res):
    """The `ocr` numbers for one reading ({'lines': [{text, conf, box}], ...}): no text."""
    lines = res.get('lines') or []
    n = len(lines)
    text = '\n'.join(l['text'] for l in lines)
    area = sum(max(0.0, (l['box'][2] - l['box'][0]) * (l['box'][3] - l['box'][1])) for l in lines)
    hs = sorted(max(0.0, l['box'][3] - l['box'][1]) for l in lines)
    words = len(re.findall(r'[A-Za-z]{2,}', text))
    low = sum(1 for l in lines if l['conf'] < LOW_CONF)
    cues = {k: len(rx.findall(text)) for k, rx in _CUES.items()}
    cues['time'] = len(_TIME.findall(text))
    top_time = sum(1 for l in lines if l['box'][3] <= 0.06 and _TIME.search(l['text']))
    wide = sum(1 for l in lines if l['box'][2] - l['box'][0] >= 0.6)
    return {
        'lines': n, 'chars': len(text.replace('\n', '')), 'words': words, 'ratio': round(min(1.0, area), 4),
        'conf': round(sum(l['conf'] for l in lines) / n, 3) if n else 0.0, 'low_conf_share': round(low / n, 3) if n else 0.0,
        'max_h': round(hs[-1], 4) if hs else 0.0, 'med_h': round(hs[len(hs) // 2], 4) if hs else 0.0, 'wide_share': round(wide / n, 3) if n else 0.0,
        'status_time': top_time, 'cues': cues,
    }


def _text(res):
    return '\n'.join(l['text'] for l in res.get('lines') or [] if l['conf'] >= 0.5)[:TEXT_CAP]


def read_image(path, max_side=MAX_SIDE):
    """The OCR reading of an image file (read only), or None without a provider."""
    from .. import providers
    import pyvips
    with open(paths.to_fs(path), 'rb') as f:
        data = f.read()
    im = pyvips.Image.thumbnail_buffer(data, max_side, height=max_side, size='down')
    if im.bands == 4:
        im = im.flatten(background=[255, 255, 255])
    if im.bands == 1:
        im = im.colourspace('srgb')
    import numpy as np
    arr = np.ndarray(buffer=im.write_to_memory(), dtype=np.uint8, shape=[im.height, im.width, im.bands])[:, :, :3]
    # The path lets the gate decide whether a text-reading service may see it (never a document; providers/gate.py).
    return providers.recognize_text(arr, path=path)


def read_pdf(path, pages=PDF_PAGES):
    """OCR of a PDF's first pages (drawn with pdftoppm), joined, or None without a provider or poppler."""
    from .. import providers
    if not shutil.which('pdftoppm') or providers.ocr_model() is None:
        return None
    from PIL import Image
    out = {'lines': [], 'pages': 0}
    with tempfile.TemporaryDirectory(prefix='afs-ocr-') as d:
        subprocess.run(['pdftoppm', '-f', '1', '-l', str(pages), '-scale-to', str(MAX_SIDE), '-png', paths.to_fs(path), os.path.join(d, 'p')],
                       capture_output=True, timeout=120)
        for f in sorted(os.listdir(d)):
            with Image.open(os.path.join(d, f)) as im:
                r = providers.recognize_text(im.convert('RGB'))   # no path: a scan is read on this machine only
            if not r:
                return None
            k = out['pages']
            for l in r['lines']:
                b = l['box']
                out['lines'].append({**l, 'box': [b[0], (b[1] + k) / pages, b[2], (b[3] + k) / pages]})
            out['pages'] += 1
            out['model'] = r['model']
    return out


def candidate(item):
    """Whether an item is worth reading: an image that may be a screen, a document or a forward; a scan; an image-only PDF."""
    if item.protected or not item.path:
        return False
    if item.family == 'image':
        from ..jobs import screen_candidate
        name = os.path.basename(item.path)
        if screen_candidate(name, item.meta or {}) or re.search(r'(?i)\bscan', name):
            return True
        r = db.conn().execute('SELECT category, probs, source FROM preds WHERE sha1 = ?', (item.sha1,)).fetchone() if item.sha1 else None
        if r:
            if r['category'] in ('docs', 'memes', 'screenshots'):
                return True
            try:
                return float((json.loads(r['probs'] or '{}') or {}).get('docs', 0)) >= DOC_DOUBT
            except (ValueError, TypeError):
                return False
        return False
    if item.family == 'document' and paths.ext_of(os.path.basename(item.path)) == 'pdf':
        from .. import extractors
        try:
            how, text = extractors.extract(item.path, ocr=False)
        except extractors.NeedsTool:
            return True
        return how != 'protected' and not (text or '').strip()
    return False


def _model(item):
    from .. import providers
    return providers.ocr_model() or '-'


def _run(item):
    from .. import providers
    if providers.ocr_model() is None or not candidate(item):
        return None
    try:
        res = read_pdf(item.path) if item.family == 'document' else read_image(item.path)
    except Exception:
        res = None
    if not res:
        return None
    f = features(res)
    f['model'] = res.get('model')
    if res.get('pages'):
        f['pages'] = res['pages']
    conf = f['conf']
    return {'ocr_text': (_text(res), conf, {'source': 'local'}), 'ocr': (f, conf, {'source': 'local'})}


EXTRACTOR = register(Extractor('ocr', VERSION, ('ocr_text', 'ocr'), _run, cost='C3', privacy=1, families=('image', 'document'), role='meaning',
                               needs=('content',), source='local', inputs=_model,
                               description='What an image or a scan says (OCR, read locally), and numbers about it: lines, text share, cue words.'))


def text_of(item):
    """The cached OCR text of an item (computing it when the provider is installed and the item is a candidate), or ''."""
    from . import best, ensure
    if not item.sha1:
        return ''
    ensure(item, keys=('ocr_text',), max_cost='C3', only=('ocr',))
    b = best(item.sha1, 'ocr_text')
    return (b or {}).get('value') or ''


def features_of(item):
    from . import best
    if not item.sha1:
        return None
    b = best(item.sha1, 'ocr')
    return (b or {}).get('value')
