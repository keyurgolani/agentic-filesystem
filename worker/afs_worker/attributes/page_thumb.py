"""First-page thumbnails for PDF and Word (and other office) files (Claude-first wave 1: the new UI's page previews).

Cached by content (SHA-1) under photos/previews/pages/, so a moved or copied file reuses its picture. Never for a
protected file (its content is never read) or a sensitive one (identity, medical, legal, school records, full
statements): those keep the badge.

- PDF: poppler's pdftoppm renders page 1.
- docx, pptx, xlsx, odt, odp, ods: the picture the office app saved inside the file (docProps/thumbnail.*, ODF
  Thumbnails/thumbnail.png) when there is one; otherwise a page drawn from the document's first lines (a text page).
"""
import io
import os
import shutil
import subprocess
import zipfile

from .. import config, extractors
from . import Extractor, register

VERSION = 1
MAX_PX = 600
MAX_BYTES = 150 * 1024 * 1024   # a first page is not worth hashing a bigger file for (the content key needs its SHA-1)
PAGE_EXT = {'pdf', 'docx', 'doc', 'odt', 'rtf', 'pptx', 'odp', 'xlsx', 'ods', 'txt', 'md'}


class Refused(Exception):
    def __init__(self, why, status=403):
        super().__init__(why)
        self.status = status


def cache_path(sha1):
    return os.path.join(config.PREVIEWS_DIR, 'pages', sha1[:2], f'{sha1}.v{VERSION}.webp')


def _save(img, sha1):
    from PIL import Image
    img = img.convert('RGB')
    img.thumbnail((MAX_PX, MAX_PX), Image.LANCZOS)
    fp = cache_path(sha1)
    os.makedirs(os.path.dirname(fp), exist_ok=True)
    tmp = fp + f'.{os.getpid()}.tmp'
    img.save(tmp, 'WEBP', quality=80, method=4)
    os.replace(tmp, fp)
    return fp, img.size


def _pdf(fs):
    if not shutil.which('pdftoppm'):
        raise Refused('needs pdftoppm (poppler)', 415)
    import tempfile
    from PIL import Image
    with tempfile.TemporaryDirectory(prefix='afs-page-') as d:
        subprocess.run(['pdftoppm', '-f', '1', '-l', '1', '-scale-to', str(MAX_PX), '-png', '-singlefile', fs, os.path.join(d, 'page')],
                       capture_output=True, timeout=60)
        fp = os.path.join(d, 'page.png')
        if not os.path.exists(fp) or os.path.getsize(fp) == 0:
            raise Refused('the first page could not be drawn', 415)
        with Image.open(fp) as im:
            im.load()
            return im.copy()


def _embedded(fs):
    from PIL import Image
    try:
        with zipfile.ZipFile(fs) as z:
            names = z.namelist()
            for n in ('docProps/thumbnail.jpeg', 'docProps/thumbnail.jpg', 'docProps/thumbnail.png', 'Thumbnails/thumbnail.png'):
                if n in names:
                    data = z.read(n)
                    im = Image.open(io.BytesIO(data))
                    im.load()
                    if im.width >= 64 and im.height >= 64:
                        return im
    except (zipfile.BadZipFile, OSError, KeyError):
        return None
    except Exception:
        return None
    return None


def text_page(text, title=None):
    """A page drawn from the document's first lines: white, A4 proportions, the title larger."""
    from PIL import Image, ImageDraw, ImageFont
    W, H = 424, 600
    im = Image.new('RGB', (W, H), 'white')
    d = ImageDraw.Draw(im)

    def font(sz):
        try:
            return ImageFont.load_default(size=sz)
        except TypeError:
            return ImageFont.load_default()
    body, big = font(13), font(20)
    margin, y = 36, 40
    lines = [ln.strip() for ln in (text or '').replace('\r', '').split('\n')]
    lines = [ln for ln in lines if ln]
    if title is None and lines:
        title = lines.pop(0)
    if title:
        for chunk in _wrap(d, title[:120], big, W - 2 * margin)[:3]:
            d.text((margin, y), chunk, fill='#1a1a1a', font=big)
            y += 26
        y += 10
    for ln in lines:
        for chunk in _wrap(d, ln, body, W - 2 * margin):
            if y > H - 40:
                return im
            d.text((margin, y), chunk, fill='#444444', font=body)
            y += 18
        y += 6
    return im


def _wrap(d, s, f, width):
    out, cur = [], ''
    for word in s.split():
        t = (cur + ' ' + word).strip()
        if d.textlength(t, font=f) <= width or not cur:
            cur = t
        else:
            out.append(cur)
            cur = word
    if cur:
        out.append(cur)
    return out


def render(item):
    """(file, (w, h)) of an item's first page, made now or from the cache. Raises Refused."""
    from . import sensitivity
    if item.ext not in PAGE_EXT:
        raise Refused('no page preview for this type', 415)
    if item.protected:
        raise Refused('protected: its content is never read')
    if not item.sha1:
        raise Refused('the file could not be read', 404)
    fp = cache_path(item.sha1)
    s = sensitivity.of(item)
    if s['tier'] != 'personal':
        raise Refused(f"no preview: {s['tier']} ({'; '.join(s['why'][:2]) or 'sensitive'})")
    if os.path.exists(fp):
        from PIL import Image
        with Image.open(fp) as im:
            return fp, im.size
    fs = item.fs_path()
    if item.ext == 'pdf':
        img = _pdf(fs)
    else:
        img = _embedded(fs) if item.ext in ('docx', 'pptx', 'xlsx', 'odt', 'odp', 'ods') else None
        if img is None:
            try:
                how, text = extractors.extract(item.path)
            except extractors.NeedsTool as e:
                raise Refused(f'needs {e.tool}', 415)
            if how == 'protected':
                raise Refused('protected: its content is never read')
            if not (text or '').strip():
                raise Refused('no text to draw a page from', 415)
            img = text_page(text)
    return _save(img, item.sha1)


def _run(item):
    try:
        fp, (w, h) = render(item)
    except Refused as e:
        return {'page_thumb': ({'refused': str(e)}, None, None)}
    return {'page_thumb': ({'file': os.path.relpath(fp, config.PREVIEWS_DIR), 'w': w, 'h': h}, None, None)}


EXTRACTOR = register(Extractor('page_thumb', VERSION, ('page_thumb',), _run, cost='C2', privacy=1, families=('document',), role='hint',
                               needs=('content',), source='parser',
                               description='A first-page picture of a PDF or office document (never for protected or sensitive files).'))
