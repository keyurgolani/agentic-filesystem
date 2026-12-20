"""Content extractors, one per kind of file, each declaring the tools it needs.

extract(path) returns (how, text) for a model to read. When a tool is missing the extractor
raises NeedsTool, and callers annotate "needs <tool>" instead of failing. Content-protected
paths are refused before any extractor runs (here too, whatever the caller checked).

After the built-ins, the remote extractors of enabled integrations are tried (WP26): Docling, then
Apache Tika, then Gotenberg (office -> PDF -> pdftotext), only where the admin allowed sending file
contents to them. A remote outage falls back to what the built-ins read.

Then OCR (Claude-first wave 3, WP-C4): a PDF with no text layer (a scan) and an image that may be a document, a screen
or a forward are read by the built-in OCR model when it is installed (attributes/ocr.py; cached by content). `how` is
then 'ocr'. Without the model they read as before (an empty text).
"""
import html
import re
import shutil
import subprocess
import tarfile
import zipfile

from . import paths

TEXT_CAP = 6000


class NeedsTool(Exception):
    def __init__(self, tool):
        super().__init__(tool)
        self.tool = tool


class Extractor:
    def __init__(self, name, exts, fn, tools=()):
        self.name, self.exts, self.fn, self.tools = name, set(exts), fn, tuple(tools)

    def missing(self):
        return [t for t in self.tools if not shutil.which(t)]


def _fs(p):
    return paths.to_fs(p)


def _text(p, ext):
    with open(_fs(p), 'rb') as f:
        return f.read(TEXT_CAP).decode('utf-8', 'replace')


def _pdf(p, ext):
    out = subprocess.run(['pdftotext', '-l', '3', '-enc', 'UTF-8', _fs(p), '-'], capture_output=True, timeout=60).stdout
    return out.decode('utf-8', 'replace')[:TEXT_CAP]


def _xml_text(data):
    t = re.sub(r'<w:tab/>|</w:p>|</a:p>|<w:br/>', '\n', data)
    t = re.sub(r'<[^>]+>', ' ', t)
    return re.sub(r'[ \t]+', ' ', html.unescape(t))


def _office(p, ext):
    with zipfile.ZipFile(_fs(p)) as z:
        names = z.namelist()
        if ext == 'docx':
            txt = _xml_text(z.read('word/document.xml').decode('utf-8', 'replace'))
        elif ext == 'pptx':
            slides = sorted((n for n in names if re.match(r'ppt/slides/slide\d+\.xml$', n)), key=lambda n: int(re.findall(r'\d+', n)[-1]))
            txt = '\n'.join(f'[slide {i + 1}] ' + _xml_text(z.read(n).decode('utf-8', 'replace')) for i, n in enumerate(slides[:30]))
        else:
            sheets = re.findall(r'name="([^"]+)"', z.read('xl/workbook.xml').decode('utf-8', 'replace'))
            strings = _xml_text(z.read('xl/sharedStrings.xml').decode('utf-8', 'replace')) if 'xl/sharedStrings.xml' in names else ''
            txt = 'Sheets: ' + ', '.join(sheets[:30]) + '\n' + strings
    return re.sub(r'\n\s*\n+', '\n', txt)[:TEXT_CAP]


def _fmt(n):
    n = float(n or 0)
    for u in ('B', 'KB', 'MB', 'GB', 'TB'):
        if n < 1024 or u == 'TB':
            return f'{n:.0f} {u}' if u == 'B' else f'{n:.1f} {u}'
        n /= 1024


def _archive(p, ext):
    fp = _fs(p)
    if zipfile.is_zipfile(fp):
        with zipfile.ZipFile(fp) as z:
            infos = z.infolist()
            names = [f'{i.filename} ({_fmt(i.file_size)})' for i in infos[:80]]
            total = len(infos)
    else:
        with tarfile.open(fp) as t:
            members = []
            for m in t:
                members.append(m)
                if len(members) > 2000:
                    break
            names = [f'{m.name} ({_fmt(m.size)})' for m in members[:80]]
            total = len(members)
    return f'{total} entries:\n' + '\n'.join(names)


def _seven(p, ext):
    out = subprocess.run(['7z', 'l', '-ba', _fs(p)], capture_output=True, timeout=60).stdout.decode('utf-8', 'replace')
    return out[:TEXT_CAP]


REGISTRY = [
    Extractor('text', 'txt md markdown rst log nfo csv tsv json yaml yml toml ini cfg conf xml html htm srt vtt tex'.split(), _text),
    Extractor('code', 'py js mjs cjs ts tsx jsx go rs java kt c h cc cpp hpp cs rb php sh bash zsh ps1 sql lua pl swift dart vue svelte css scss r m scala'.split(), _text),
    Extractor('pdf', ['pdf'], _pdf, tools=['pdftotext']),
    Extractor('office', ['docx', 'xlsx', 'pptx'], _office),
    Extractor('archive', ['zip', 'tar', 'tgz', 'gz', 'bz2', 'xz', 'jar', 'apk'], _archive),
    Extractor('archive-7z', ['7z', 'rar'], _seven, tools=['7z']),
]
_BY_EXT = {e: x for x in REGISTRY for e in x.exts}


class _Remote:
    """A stand-in for for_ext(): an enabled remote extractor reads this extension."""
    def __init__(self, ext):
        self.name, self.exts, self.tools = 'remote', {ext}, ()

    def missing(self):
        return []


def _remote_available(ext):
    try:
        from . import integrations
        return bool(integrations.extractors_for(ext))
    except Exception:
        return False


def for_ext(ext):
    return _BY_EXT.get(ext) or (_Remote(ext) if ext and _remote_available(ext) else None)


def _remote(p, ext):
    try:
        from . import integrations
        return integrations.remote_extract(p, ext)
    except Exception:
        return None


def _ocr(p):
    """('ocr', text) from the OCR cache (reading it now when the model is installed and the file is a candidate), or None."""
    try:
        from .attributes import Item, ocr
        it = Item.for_path(p)
        if not it or it.protected or not it.sha1 or not ocr.candidate(it):
            return None
        t = ocr.text_of(it)
        return ('ocr', t) if t.strip() else None
    except Exception:
        return None


def extract(p, ocr=True):
    """(how, text) for a file, or ('none', '') when no extractor reads it. Raises NeedsTool. ocr=False: never OCR."""
    if paths.content_protected(p):
        return 'protected', ''
    ext = paths.ext_of(p.rsplit('/', 1)[-1])
    x = _BY_EXT.get(ext)
    if not x:
        got = _remote(p, ext)
        if not got and ocr and paths.kind_of(p.rsplit('/', 1)[-1]) == 'image':
            got = _ocr(p)
        return got if got else ('none', '')
    miss = x.missing()
    if miss:
        got = _remote(p, ext)
        if got:
            return got
        raise NeedsTool(miss[0])
    try:
        how, text = x.name, x.fn(p, ext) or ''
    except (OSError, zipfile.BadZipFile, tarfile.TarError, KeyError, subprocess.SubprocessError, UnicodeError):
        how, text = x.name, ''
    if not text.strip() and x.name in ('pdf', 'office'):
        got = _remote(p, ext)   # a scanned PDF, an office file the zip reader can't parse
        if got:
            return got
        if ocr and x.name == 'pdf':
            got = _ocr(p)
            if got:
                return got
    return how, text


def extract_range(p, pages=None, lines=None, cap=TEXT_CAP):
    """(how, text, info) for part of a file (afs read --pages a-b | --lines a-b): PDF pages with pdftotext -f/-l, lines of a
    text file (read up to 4 MB), else what extract() reads. info has page_count and producer for a PDF when pdfinfo is
    there, and the range read. Protected paths are refused here too. Raises NeedsTool."""
    if paths.content_protected(p):
        return 'protected', '', {}
    ext = paths.ext_of(p.rsplit('/', 1)[-1])
    info = {}
    if ext == 'pdf' and shutil.which('pdfinfo'):
        try:
            out = subprocess.run(['pdfinfo', _fs(p)], capture_output=True, timeout=30).stdout.decode('utf-8', 'replace')
            m = re.search(r'^Pages:\s+(\d+)', out, re.M)
            if m:
                info['page_count'] = int(m.group(1))
            m = re.search(r'^Producer:\s+(.+)$', out, re.M)
            if m:
                info['producer'] = m.group(1).strip()[:80]
        except (OSError, subprocess.SubprocessError):
            pass
    if ext == 'pdf' and pages:
        a, b = pages
        if not shutil.which('pdftotext'):
            raise NeedsTool('pdftotext')
        try:
            out = subprocess.run(['pdftotext', '-f', str(a), '-l', str(b), '-enc', 'UTF-8', _fs(p), '-'], capture_output=True, timeout=60).stdout
        except (OSError, subprocess.SubprocessError):
            out = b''
        info['pages'] = [a, b]
        text = out.decode('utf-8', 'replace')[:cap]
        if not text.strip():
            got = _ocr(p)   # a scan: the OCR of its first pages (the range can't be chosen for OCR text)
            if got:
                info['pages'] = 'the first pages, read by OCR'
                return got[0], got[1][:cap], info
        return 'pdf', text, info
    if lines and (ext in REGISTRY[0].exts or ext in REGISTRY[1].exts):
        a, b = lines
        got = []
        try:
            with open(_fs(p), 'rb') as f:
                data = f.read(4 * 1024 * 1024).decode('utf-8', 'replace')
        except OSError:
            data = ''
        all_lines = data.split('\n')
        got = all_lines[a - 1:b]
        info['lines'] = [a, min(b, len(all_lines))]
        info['line_count'] = len(all_lines)
        return 'text', '\n'.join(got)[:cap], info
    how, text = extract(p)
    if pages:
        info['pages'] = 'whole file (no page ranges for this kind)'
    return how, text, info


def status():
    """Which extractors work on this machine, for health and the UI."""
    out = {x.name: ('ok' if not x.missing() else 'needs ' + ', '.join(x.missing())) for x in REGISTRY}
    try:
        from . import providers
        out['ocr'] = 'ok' if providers.ocr_model() else 'needs the text reader (Settings -> AI & Tools)'
    except Exception:
        out['ocr'] = 'needs the text reader (Settings -> AI & Tools)'
    return out
