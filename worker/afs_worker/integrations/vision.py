"""Cloud vision services by protocol ("more choices for every capability"): Google Cloud Vision (text and faces, with
an API key in the x-goog-api-key header) and Azure AI Vision's Read (text, key + your resource's address). Both are
cloud kinds: the registry offers them only for a use the admin allowed the cloud for, never over a local offer, and
the providers never send them an image that is sensitive or may be a document (providers/gate.py).

recognize(image bytes) answers like the built-in reader: {'lines': [{text, conf, box}], 'w', 'h', 'model'} with
boxes as fractions of the image ([x0, y0, x1, y1]), so the OCR features (attributes/ocr.py) read them the same way."""
import base64
import io

from . import http
from .base import Client


def _size(img):
    from PIL import Image
    with Image.open(io.BytesIO(img)) as im:
        return im.size


def _box(points, w, h):
    xs = [float(p.get('x') or 0) for p in points or []]
    ys = [float(p.get('y') or 0) for p in points or []]
    if not xs or not w or not h:
        return [0.0, 0.0, 0.0, 0.0]
    clip = lambda v: round(min(1.0, max(0.0, v)), 4)  # noqa: E731
    return [clip(min(xs) / w), clip(min(ys) / h), clip(max(xs) / w), clip(max(ys) / h)]


def _offers(cl, caps):
    from ..providers.base import offer
    out = []
    for cap in caps:
        if cl.offers_cap(cap):
            out.append(offer(cap, cl.id, cl.model_for(cap) or cl.kind, device='cloud', local=False, licence=cl.spec.get('pricing')))
    return out


# A 1x1 white PNG: the Test button's one (cheap) request, so a key is checked for real.
_PROBE = base64.b64decode('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4//8/AAX+Av4N70a4AAAAAElFTkSuQmCC')


class GoogleVision(Client):
    kind = 'google-vision'

    def headers(self):
        return {'x-goog-api-key': self.key['api_key']} if self.key.get('api_key') else {}

    def _annotate(self, img, feature, max_results=None):
        f = {'type': feature, **({'maxResults': max_results} if max_results else {})}
        d = self.call('POST', '/v1/images:annotate', body={'requests': [{'image': {'content': base64.b64encode(img).decode()}, 'features': [f]}]},
                      timeout=60.0, max_bytes=16 << 20).json()
        r = ((d or {}).get('responses') or [{}])[0] or {}
        if r.get('error'):
            raise http.HttpError(f"Google Cloud Vision: {str(r['error'].get('message') or 'error')[:160]}")
        return r

    def health(self):
        try:
            self._annotate(_PROBE, 'TEXT_DETECTION')
        except http.HttpError as e:
            return {'ok': False, 'status': e.status, 'error': str(e)[:200]}
        return {'ok': True, 'status': 200, 'detail': 'the key works'}

    def offers(self):
        return _offers(self, ('ocr.recognize', 'face.detect'))

    def recognize(self, img):
        w, h = _size(img)
        r = self._annotate(img, 'DOCUMENT_TEXT_DETECTION')
        lines = []
        for page in (r.get('fullTextAnnotation') or {}).get('pages') or []:
            pw, ph = page.get('width') or w, page.get('height') or h
            for block in page.get('blocks') or []:
                for para in block.get('paragraphs') or []:
                    words = [''.join(s.get('text', '') for s in wd.get('symbols') or []) for wd in para.get('words') or []]
                    text = ' '.join(x for x in words if x).strip()
                    if text:
                        lines.append({'text': text[:2000], 'conf': float(para.get('confidence', block.get('confidence', 0.9)) or 0.9),
                                      'box': _box((para.get('boundingBox') or {}).get('vertices'), pw, ph)})
        return {'lines': lines, 'w': w, 'h': h, 'model': self.model_for('ocr.recognize') or 'google-vision'}


class AzureVision(Client):
    """Azure AI Vision Image Analysis 4.0 `read` (synchronous): POST {your resource}/computervision/imageanalysis:analyze."""
    kind = 'azure-vision'
    API = '/computervision/imageanalysis:analyze?api-version=2024-02-01&features=read'

    def headers(self):
        return {'Ocp-Apim-Subscription-Key': self.key['api_key']} if self.key.get('api_key') else {}

    def _read(self, img):
        return self.call('POST', self.API, body=img, headers={'content-type': 'application/octet-stream'}, timeout=60.0, max_bytes=16 << 20).json()

    def health(self):
        try:
            self._read(_PROBE)
        except http.HttpError as e:
            return {'ok': False, 'status': e.status, 'error': str(e)[:200]}
        return {'ok': True, 'status': 200, 'detail': 'the key works'}

    def offers(self):
        return _offers(self, ('ocr.recognize',))

    def recognize(self, img):
        d = self._read(img) or {}
        meta = d.get('metadata') or {}
        w, h = meta.get('width'), meta.get('height')
        if not w or not h:
            w, h = _size(img)
        lines = []
        for block in (d.get('readResult') or {}).get('blocks') or []:
            for ln in block.get('lines') or []:
                ws = [float(x.get('confidence') or 0) for x in ln.get('words') or []]
                text = str(ln.get('text') or '').strip()
                if text:
                    lines.append({'text': text[:2000], 'conf': round(sum(ws) / len(ws), 3) if ws else 0.9, 'box': _box(ln.get('boundingPolygon'), w, h)})
        return {'lines': lines, 'w': w, 'h': h, 'model': self.model_for('ocr.recognize') or 'azure-read'}
