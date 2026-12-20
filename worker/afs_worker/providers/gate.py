"""What may go to a cloud service ("more choices for every capability"; docs/integrations.md, Cloud services).

A cloud offer is used only for a use the admin allowed the cloud for (registry.remote_ok). On top of that, every call
that would send something to one asks here first, with the items it is about; anything not cleared goes to a local
offer instead, or nowhere:

- protected items (manifests/protected-paths.json) never;
- sensitive items never: a sensitive folder or name, a Local only folder (by name, or a place an admin marked Local only
  in the app), or content the sensitive tier reads as identity, medical, legal, school records or a full statement
  (attributes/sensitivity.py);
- before the text reader has read it (OCR itself): an image only when the image model is sure it is not a photo of a
  document, and never a PDF or a scan;
- names only (a folder's listing): every name must be clear of the sensitive and Local only rules.

A caller that names no items sends nothing to a cloud service. When the tier can't be told, the answer is no.
"""
import os
import threading
import time

from .. import paths

_cache = {}
_lock = threading.Lock()
TTL = 600


def local_only_places():
    """The folders an admin marked Local only in the app (from the server's integrations view)."""
    try:
        from .. import integrations
        return [p for p in (integrations.state() or {}).get('local_only') or [] if isinstance(p, str)]
    except Exception:
        return []


def _names_clear(path, places):
    from ..attributes import sensitivity
    if not path or paths.content_protected(path):
        return False
    why, lo = sensitivity.path_reasons(path)
    if why or lo:
        return False
    return not any(paths.is_within(path, p) for p in places)


def _image_clear_before_ocr(path):
    """An image the image model reads as not a document (no doubt, no document subject). Never a PDF or a scan."""
    from ..attributes import best, sensitivity
    from ..attributes.item import Item
    it = Item.for_path(path)
    if not it or it.family != 'image' or not it.sha1:
        return False
    if sensitivity._doc_doubt(it):
        return False
    subj = best(it.sha1, 'subject')
    if subj is None or (isinstance(subj.get('value'), str) and subj['value'].startswith('document')):
        return False
    return True


def _content_clear(path, places):
    from ..attributes import sensitivity
    from ..attributes.item import Item
    it = Item.for_path(path)
    if not it:
        return False
    t = sensitivity.of(it, places)
    return t.get('tier') == 'personal' and not t.get('local_only')


def _one(path, mode, places):
    key = (path, mode)
    try:
        st = os.stat(paths.to_fs(path))
        stamp = (st.st_size, int(st.st_mtime))
    except OSError:
        stamp = None
    with _lock:
        hit = _cache.get(key)
        if hit and hit[0] == stamp and time.time() - hit[1] < TTL:
            return hit[2]
    try:
        ok = _names_clear(path, places)
        if ok and mode == 'before_ocr':
            ok = _image_clear_before_ocr(path)
        elif ok and mode == 'content':
            ok = _content_clear(path, places)
    except Exception:
        ok = False
    with _lock:
        if len(_cache) > 20000:
            _cache.clear()
        _cache[key] = (stamp, time.time(), ok)
    return ok


def may_send(items, mode='content'):
    """Whether every item may go to a cloud service. mode: 'content' (its content or a derivative of it), 'names'
    (only its name), 'before_ocr' (an image for the text reader itself). An item may also be a (path, mode) pair, for a
    prompt that holds some names and some summaries. No items: no."""
    pairs = [(x[0], x[1]) if isinstance(x, (tuple, list)) else (x, mode) for x in (items or [])]
    pairs = [(p, m) for p, m in pairs if p]
    if not pairs:
        return False
    places = local_only_places()
    return all(_one(p, m, places) for p, m in pairs)


def clear():
    with _lock:
        _cache.clear()
