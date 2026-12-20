"""capture_form: how an image was made (ATTRIBUTES.md §3.1). A hint only (safeguard S1): it may nudge the subject's
confidence by at most FORM_HINT_MAX (S3) and never chooses a destination; the composer reads meaning facets only.

Values: camera, screenshot, screen_recording, scan, chat_received, web_saved, edited_export, graphic, unknown. Each comes
with the signals that suggested it, and a confidence that says how strong they are (the phone's own screenshot tag is
strong; a phone-sized PNG with no camera is not).
"""
import re

import numpy as np

from .. import classify, paths, read
from . import Extractor, register

FORM_HINT_MAX = 0.15
_SCAN_NAME = re.compile(r'^(scan|scanned|img_scan|epson|canon_scan|hp_scan|doc\d)', re.I)
_HASHY = re.compile(r'([0-9a-f]{16,}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})', re.I)
_CHAT = re.compile(r'^(IMG|VID|PTT|STK)-\d{8}-WA\d{3,5}|^signal-\d{4}-\d{2}-\d{2}|^photo_\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}', re.I)
EDITORS = ('lightroom', 'snapseed', 'photoshop', 'vsco', 'darktable', 'capture one', 'gimp', 'affinity', 'picsart', 'facetune')
MONITORS = {(1280, 720), (1280, 800), (1366, 768), (1440, 900), (1536, 864), (1600, 900), (1680, 1050), (1920, 1080), (1920, 1200),
            (2560, 1440), (2560, 1600), (2880, 1800), (3024, 1964), (3456, 2234), (3840, 2160), (5120, 2880)}


def ui_band(thumb_file):
    """A status-bar band at the top of a portrait capture (and a home-indicator band at the bottom): flat rows with a few
    small marks. {'top': 0..1, 'bottom': 0..1}, or None when the thumbnail can't be read."""
    try:
        from PIL import Image
        with Image.open(thumb_file) as im:
            g = np.asarray(im.convert('L'), dtype=np.float32)
    except Exception:
        return None
    h, w = g.shape
    if h < 40 or w < 20:
        return None

    def flat(rows):
        band = g[rows]
        if band.size == 0:
            return 0.0
        # A status bar: the band's background is one colour (most pixels near the band's median) with marks in it.
        med = np.median(band)
        share = float((np.abs(band - med) < 8).mean())
        below = g[min(h - 1, rows.stop): min(h, rows.stop + max(2, rows.stop - rows.start))]
        differs = float(abs(np.median(below) - med) > 12) if below.size else 0.0
        return round(max(0.0, min(1.0, (share - 0.6) / 0.35)) * (0.7 + 0.3 * differs), 3)
    top = flat(slice(0, max(2, int(h * 0.04))))
    bottom = flat(slice(h - max(2, int(h * 0.025)), h))
    return {'top': top, 'bottom': bottom}


def capture_form(item, thumb=None):
    """(form, conf, signals) for an image."""
    m = item.meta or {}
    name = item.name or ''
    ext = item.ext
    w, h = item.width or m.get('w'), item.height or m.get('h')
    dims = (min(w, h), max(w, h)) if w and h else None
    camera = bool(m.get('make') or m.get('model') or m.get('lens'))
    sig = []
    if m.get('uc') == 'screenshot':
        sig.append('uc:screenshot')
    if paths.looks_like_screenshot_name(name):
        sig.append('name:screenshot')
    if ext == 'png' and not camera and dims in classify.PHONE_SCREENS:
        sig.append('png:phone-screen')
    if ext == 'png' and not camera and dims and (dims[1], dims[0]) in MONITORS:
        sig.append('png:monitor')
    band = ui_band(thumb) if thumb else None
    if band and band['top'] >= 0.6 and dims and dims[1] / max(1, dims[0]) >= 1.6:
        sig.append('ui:status-bar')
    if sig:
        strong = 'uc:screenshot' in sig or 'name:screenshot' in sig
        conf = 0.95 if strong else 0.6 + 0.1 * (len(sig) - 1)
        return ('screen_recording' if item.family == 'media' else 'screenshot'), round(min(conf, 0.97), 2), sig, band
    if _CHAT.match(name):
        return 'chat_received', 0.85, ['name:chat'], band
    sw = (m.get('sw') or '').lower()
    if camera:
        if any(e in sw for e in EDITORS):
            return 'edited_export', 0.7, ['meta:software'], band
        return 'camera', 0.9 if m.get('dto') else 0.75, ['meta:camera'], band
    if _SCAN_NAME.match(name):
        return 'scan', 0.6, ['name:scan'], band
    if ext in ('webp', 'avif') or (_HASHY.search(name) and not m.get('dto')):
        return 'web_saved', 0.5, ['name:web'], band
    if ext in ('png', 'gif', 'svg') and not m.get('dto'):
        return 'graphic', 0.4, ['png:no-camera'], band
    if ext in ('jpg', 'jpeg') and not m.get('dto'):
        return 'chat_received', 0.35, ['jpeg:stripped'], band
    return 'unknown', 0.0, [], band


def _run(item):
    if item.family != 'image':
        return None
    thumb = read.thumb_path(item.sha1) if item.sha1 else None
    form, conf, sig, band = capture_form(item, thumb)
    out = {'capture_form': (form, conf, {'signals': sig})}
    if band is not None:
        out['ui_band'] = (band, None, None)
    return out


EXTRACTOR = register(Extractor('capture_form', 1, ('capture_form', 'ui_band'), _run, cost='C1', privacy=0, families=('image',), role='hint',
                               needs=('meta', 'thumb'), source='heuristic',
                               description='How an image was made (camera, screenshot, scan, chat, web, export, graphic): a hint, never a destination.'))
