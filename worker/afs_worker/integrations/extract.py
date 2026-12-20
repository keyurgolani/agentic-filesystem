"""Remote extractors (WP26): Apache Tika, Docling serve and Gotenberg, tried after the built-in extractors.
Sending file contents to another process is opt-in per integration (the card's notice; settings.send_content),
and content-protected files are never sent (checked here again, whatever the caller did)."""
import os

from .. import paths
from . import http
from .ai import multipart
from .base import Client

MAX_SEND = 20 * 1024 * 1024
TEXT_CAP = 6000
TIKA_EXTS = set('pdf doc docx dot dotx xls xlsx ppt pptx odt ods odp rtf epub pages numbers key msg eml html htm xml txt md '
                'csv wpd wps vsd vsdx pub one mobi azw3 fb2 djvu'.split())
DOCLING_EXTS = set('pdf docx pptx xlsx html htm md png jpg jpeg tif tiff bmp webp'.split())
GOTENBERG_EXTS = set('doc docx dot dotx odt ott rtf xls xlsx ods ppt pptx odp pages numbers key wpd'.split())


class Protected(Exception):
    pass


def _read(host_path):
    if paths.content_protected(host_path):
        raise Protected(host_path)
    fs = paths.to_fs(host_path)
    if os.path.getsize(fs) > MAX_SEND:
        raise http.HttpError(f'larger than {MAX_SEND >> 20} MB: not sent')
    with open(fs, 'rb') as f:
        return f.read(MAX_SEND + 1)


class RemoteExtractor(Client):
    exts = set()

    def allowed(self):
        return bool((self.inst.get('settings') or {}).get('send_content'))

    def handles(self, ext):
        return ext in self.exts


class Tika(RemoteExtractor):
    kind = 'tika'
    exts = TIKA_EXTS

    def version_of(self, r):
        return {'version': r.text.strip()[:40]}

    def extract(self, host_path):
        data = _read(host_path)
        r = self.call('PUT', '/tika', body=data, headers={'Accept': 'text/plain', 'Content-Type': 'application/octet-stream'},
                      timeout=30.0, max_bytes=4 << 20)
        return r.text[:TEXT_CAP]


class Docling(RemoteExtractor):
    kind = 'docling'
    exts = DOCLING_EXTS

    def extract(self, host_path):
        data = _read(host_path)
        body, ctype = multipart({'to_formats': 'md', 'do_ocr': 'true'}, 'files', os.path.basename(host_path), data)
        d = self.call('POST', '/v1/convert/file', body=body, headers={'content-type': ctype}, timeout=120.0, max_bytes=8 << 20).json()
        doc = d.get('document') or {}
        return str(doc.get('md_content') or doc.get('text_content') or '')[:TEXT_CAP]


class Gotenberg(RemoteExtractor):
    """Office -> PDF; the built-in pdftotext then reads the PDF (never written to a volume: a temp file)."""
    kind = 'gotenberg'
    exts = GOTENBERG_EXTS

    def to_pdf(self, host_path):
        data = _read(host_path)
        body, ctype = multipart({}, 'files', os.path.basename(host_path), data)
        r = self.call('POST', '/forms/libreoffice/convert', body=body, headers={'content-type': ctype}, timeout=120.0, max_bytes=64 << 20)
        return r.body

    def extract(self, host_path):
        import subprocess
        import tempfile
        pdf = self.to_pdf(host_path)
        with tempfile.NamedTemporaryFile(suffix='.pdf') as t:
            t.write(pdf)
            t.flush()
            out = subprocess.run(['pdftotext', '-l', '3', '-enc', 'UTF-8', t.name, '-'], capture_output=True, timeout=60).stdout
        return out.decode('utf-8', 'replace')[:TEXT_CAP]
