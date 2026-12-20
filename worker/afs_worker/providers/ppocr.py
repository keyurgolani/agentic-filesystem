"""Built-in text reading (ocr.recognize): PaddleOCR's PP-OCR models through ONNX Runtime (Claude-first wave 3, WP-C4).

Two pinned entries in manifests/models.json, one per device (like SigLIP 2): ppocr-v5-server (the PP-OCRv5 server
detector, for a GPU) and ppocr-mobile (the small PP-OCRv3 mobile detector, for the CPU); both read with the PP-OCRv5
English recogniser. Apache-2.0, from the pinned Hugging Face revision; Install in Settings -> AI & Tools is the consent.

The pipeline is PaddleOCR's own, in numpy and OpenCV (no extra packages):
- detect: the image as BGR, the longer side at most `limit` (multiples of 32), ImageNet mean and std; a DB probability
  map, thresholded (THRESH), boxes from its contours (minimum-area rectangles) kept when their mean probability reaches
  BOX_THRESH, grown by the DB unclip distance (area x UNCLIP / perimeter);
- recognise: each box cut out upright (a perspective warp; tall ones turned), 48 px high, (x / 255 - 0.5) / 0.5, CTC
  greedy decoding with the model's dictionary (blank first, a space last).

recognize(image) returns {'lines': [{'text', 'conf', 'box': [x0, y0, x1, y1] as shares of the frame}], 'w', 'h', 'ms',
'model'}. Pixels only: nothing leaves the machine. Results are cached by content (attributes/ocr.py), never here.
"""
import os
import threading
import time

import numpy as np

from ..tools import manifests as M
from .base import Provider, offer
from .onnx_siglip2 import _installed, _ort, cuda_listed

ENTRIES = ('ppocr-v5-server', 'ppocr-mobile')
THRESH, BOX_THRESH, UNCLIP, MIN_SIDE = 0.3, 0.6, 1.5, 3
MEAN = np.array([0.485, 0.456, 0.406], np.float32)
STD = np.array([0.229, 0.224, 0.225], np.float32)
REC_H, REC_MAX_W, REC_BATCH = 48, 1600, 16
MAX_BOXES = 300


def _cv2():
    try:
        import cv2
        return cv2
    except ImportError:
        return None


class PPOCR(Provider):
    id = 'ppocr'
    title = 'Built-in text reader (PP-OCR)'

    def __init__(self):
        self._lock = threading.Lock()
        self._sessions = {}

    # ---------------------------------------------------------------- which model
    def entries(self):
        return [m for m in M.models() if m['id'] in ENTRIES]

    def installed(self):
        """[(entry, root)] of the installed entries, the one built for this device first."""
        want = 'cuda' if cuda_listed() else 'cpu'
        out = [(e, _installed(e)) for e in self.entries()]
        out = [(e, r) for e, r in out if r]
        out.sort(key=lambda x: 0 if x[0].get('device') == want else 1)
        return out

    def probe(self):
        if not _ort():
            return {'ok': False, 'detail': 'ONNX Runtime is not in this worker image'}
        if not _cv2():
            return {'ok': False, 'detail': 'OpenCV is not in this worker image (build feature faces)'}
        got = self.installed()
        if not got:
            return {'ok': False, 'detail': 'model not installed (Settings -> AI & Tools: Read text in images)'}
        return {'ok': True, 'detail': 'ready', 'model': got[0][0]['id']}

    def capabilities(self):
        got = self.installed() if _ort() and _cv2() else []
        out = []
        for i, (e, _) in enumerate(got):
            out.append(offer('ocr.recognize', self.id, e['id'], device=e.get('device', 'cpu'), vram_mb=e.get('vram_mb', 0), local=True,
                             licence='Apache-2.0', default=i == 0))
        return out

    def _model(self, entry_id=None):
        got = self.installed()
        if entry_id:
            got = [x for x in got if x[0]['id'] == entry_id]
        if not got:
            return None
        e, root = got[0]
        with self._lock:
            s = self._sessions.get(e['id'])
            if s is None:
                s = self._sessions[e['id']] = _Model(e, root)
        return s

    def recognize(self, image, entry_id=None, limit=None):
        m = self._model(entry_id)
        if m is None:
            return None
        return m.recognize(image, limit=limit)


def _file(entry, root, role):
    f = next(x for x in entry['files'] if x['role'] == role)
    return os.path.join(root, f['path'])


class _Model:
    def __init__(self, entry, root):
        self.entry, self.root = entry, root
        self.lock = threading.Lock()
        self.det = self.rec = None
        with open(_file(entry, root, 'dict'), encoding='utf-8') as f:
            chars = [ln.rstrip('\r\n') for ln in f]
        self.chars = [c for c in chars if c != ''] if chars and chars[-1] == '' else chars
        self.limit = int(entry.get('limit_side', 960))
        self.used_device = None

    def _session(self, role):
        ort = _ort()
        so = ort.SessionOptions()
        so.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL
        so.log_severity_level = 3
        provs = ['CPUExecutionProvider']
        if cuda_listed() and self.entry.get('device') == 'cuda':
            provs = [('CUDAExecutionProvider', {'device_id': 0, 'arena_extend_strategy': 'kSameAsRequested'}), 'CPUExecutionProvider']
        s = ort.InferenceSession(_file(self.entry, self.root, role), sess_options=so, providers=provs)
        self.used_device = 'cuda' if s.get_providers()[0] == 'CUDAExecutionProvider' else 'cpu'
        return s

    def _sessions(self):
        with self.lock:
            if self.det is None:
                self.det = self._session('detector')
                self.rec = self._session('recogniser')
                n = self.rec.get_outputs()[0].shape[-1]
                # blank first, then the dictionary, then a space (use_space_char); some exports have no space
                self.table = [''] + self.chars + ([' '] if not isinstance(n, int) or n == len(self.chars) + 2 else [])
        return self.det, self.rec

    # ---------------------------------------------------------------- detection
    def detect(self, bgr, limit=None):
        cv2 = _cv2()
        det, _ = self._sessions()
        h, w = bgr.shape[:2]
        lim = int(limit or self.limit)
        r = min(1.0, lim / max(h, w))
        nh, nw = max(32, int(round(h * r / 32)) * 32), max(32, int(round(w * r / 32)) * 32)
        x = cv2.resize(bgr, (nw, nh)).astype(np.float32) / 255.0
        x = ((x - MEAN) / STD).transpose(2, 0, 1)[None]
        prob = det.run(None, {det.get_inputs()[0].name: x})[0][0, 0]
        bitmap = (prob > THRESH).astype(np.uint8)
        cs, _ = cv2.findContours(bitmap, cv2.RETR_LIST, cv2.CHAIN_APPROX_SIMPLE)
        boxes = []
        sx, sy = w / nw, h / nh
        for c in cs[:1000]:
            if len(c) < 4:
                continue
            rect = cv2.minAreaRect(c)
            if min(rect[1]) < MIN_SIDE:
                continue
            score = _box_score(prob, c)
            if score < BOX_THRESH:
                continue
            (cx, cy), (rw, rh), ang = rect
            area, peri = rw * rh, 2 * (rw + rh)
            d = area * UNCLIP / max(peri, 1e-6)
            pts = cv2.boxPoints(((cx, cy), (rw + 2 * d, rh + 2 * d), ang))
            if min(rw + 2 * d, rh + 2 * d) < MIN_SIDE + 2:
                continue
            pts[:, 0] = np.clip(pts[:, 0] * sx, 0, w - 1)
            pts[:, 1] = np.clip(pts[:, 1] * sy, 0, h - 1)
            boxes.append((_order(pts), float(score)))
        boxes.sort(key=lambda b: (round(b[0][:, 1].min() / 10), b[0][:, 0].min()))
        return boxes[:MAX_BOXES]

    # ---------------------------------------------------------------- recognition
    def _crop(self, bgr, quad):
        cv2 = _cv2()
        wd = int(max(np.linalg.norm(quad[0] - quad[1]), np.linalg.norm(quad[2] - quad[3])))
        ht = int(max(np.linalg.norm(quad[0] - quad[3]), np.linalg.norm(quad[1] - quad[2])))
        if wd < 2 or ht < 2:
            return None
        dst = np.array([[0, 0], [wd, 0], [wd, ht], [0, ht]], np.float32)
        img = cv2.warpPerspective(bgr, cv2.getPerspectiveTransform(quad.astype(np.float32), dst), (wd, ht),
                                  borderMode=cv2.BORDER_REPLICATE, flags=cv2.INTER_CUBIC)
        if ht / max(wd, 1) >= 1.5:
            img = np.rot90(img)
        return img

    def read(self, crops):
        cv2 = _cv2()
        _, rec = self._sessions()
        name = rec.get_inputs()[0].name
        order = sorted(range(len(crops)), key=lambda i: crops[i].shape[1] / max(1, crops[i].shape[0]))
        out = [None] * len(crops)
        for b in range(0, len(order), REC_BATCH):
            idx = order[b:b + REC_BATCH]
            ratio = max(crops[i].shape[1] / max(1, crops[i].shape[0]) for i in idx)
            W = int(min(REC_MAX_W, max(REC_H * ratio, 32)))
            x = np.zeros((len(idx), 3, REC_H, W), np.float32)
            for j, i in enumerate(idx):
                c = crops[i]
                cw = int(min(W, max(1, round(REC_H * c.shape[1] / max(1, c.shape[0])))))
                r = cv2.resize(c, (cw, REC_H)).astype(np.float32) / 255.0
                x[j, :, :, :cw] = ((r - 0.5) / 0.5).transpose(2, 0, 1)
            y = rec.run(None, {name: x})[0]
            for j, i in enumerate(idx):
                out[i] = self._ctc(y[j])
        return out

    def _ctc(self, probs):
        ids = probs.argmax(axis=1)
        conf = probs.max(axis=1)
        chars, cs, last = [], [], -1
        for k, c in zip(ids, conf):
            if k != last and k != 0 and k < len(self.table):
                chars.append(self.table[k])
                cs.append(float(c))
            last = k
        return ''.join(chars), (float(np.mean(cs)) if cs else 0.0)

    def recognize(self, image, limit=None):
        """image: an RGB array, a PIL image or JPEG/PNG bytes."""
        t0 = time.perf_counter()
        bgr = _bgr(image)
        h, w = bgr.shape[:2]
        boxes = self.detect(bgr, limit)
        crops, keep = [], []
        for quad, s in boxes:
            c = self._crop(bgr, quad)
            if c is not None:
                crops.append(c)
                keep.append((quad, s))
        texts = self.read(crops) if crops else []
        lines = []
        for (quad, s), (text, conf) in zip(keep, texts):
            x0, y0 = float(quad[:, 0].min()) / w, float(quad[:, 1].min()) / h
            x1, y1 = float(quad[:, 0].max()) / w, float(quad[:, 1].max()) / h
            lines.append({'text': text, 'conf': round(conf, 3), 'det': round(s, 3), 'box': [round(x0, 4), round(y0, 4), round(x1, 4), round(y1, 4)]})
        return {'lines': lines, 'w': w, 'h': h, 'ms': round((time.perf_counter() - t0) * 1000, 1), 'model': self.entry['id'],
                'device': self.used_device}


def _bgr(image):
    if isinstance(image, (bytes, bytearray)):
        import io
        from PIL import Image
        with Image.open(io.BytesIO(image)) as im:
            a = np.asarray(im.convert('RGB'))
    elif hasattr(image, 'convert'):
        a = np.asarray(image.convert('RGB'))
    else:
        a = np.asarray(image)
        if a.ndim == 2:
            a = np.stack([a] * 3, -1)
    return np.ascontiguousarray(a[:, :, ::-1])


def _order(pts):
    """The quad as top-left, top-right, bottom-right, bottom-left."""
    pts = np.asarray(pts, np.float32)
    s = pts.sum(axis=1)
    d = np.diff(pts, axis=1)[:, 0]
    return np.array([pts[np.argmin(s)], pts[np.argmin(d)], pts[np.argmax(s)], pts[np.argmax(d)]], np.float32)


def _box_score(prob, contour):
    cv2 = _cv2()
    h, w = prob.shape
    c = contour.reshape(-1, 2)
    x0, x1 = int(np.clip(c[:, 0].min(), 0, w - 1)), int(np.clip(c[:, 0].max(), 0, w - 1))
    y0, y1 = int(np.clip(c[:, 1].min(), 0, h - 1)), int(np.clip(c[:, 1].max(), 0, h - 1))
    mask = np.zeros((y1 - y0 + 1, x1 - x0 + 1), np.uint8)
    cv2.fillPoly(mask, [(c - [x0, y0]).astype(np.int32)], 1)
    return float(cv2.mean(prob[y0:y1 + 1, x0:x1 + 1], mask)[0])
