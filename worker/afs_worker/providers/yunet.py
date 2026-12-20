"""Built-in face detection: OpenCV's YuNet (MIT), run with cv2.FaceDetectorYN on the CPU.

Phase 1 uses only face boxes and scores (the selfie and group cues), so detection is all that is
needed; SFace vectors ("same person") come later. Boxes are returned relative to the frame, as
[x1, y1, x2, y2, score], the same shape the Immich adapter returns.
"""
import os
import threading

import numpy as np

from .. import config
from ..tools import manifests as M
from .base import Provider, offer
from .onnx_siglip2 import _installed

ENTRY = 'yunet-2023mar'


def _cv2():
    try:
        import cv2
        return cv2
    except ImportError:
        return None


class YuNet(Provider):
    id = 'yunet'
    title = 'Built-in face detector (YuNet)'

    def __init__(self):
        self._local = threading.local()

    def entry(self):
        return next((m for m in M.models() if m['id'] == ENTRY), None)

    def root(self):
        e = self.entry()
        return _installed(e) if e else None

    def probe(self):
        cv2 = _cv2()
        if not cv2:
            return {'ok': False, 'detail': 'OpenCV is not in this worker image (build feature faces)'}
        if not self.root():
            return {'ok': False, 'detail': 'model not installed (Settings -> Tools)', 'opencv': cv2.__version__}
        return {'ok': True, 'detail': 'ready', 'opencv': cv2.__version__}

    def capabilities(self):
        if not self.probe()['ok']:
            return []
        return [offer('face.detect', self.id, ENTRY, device='cpu', local=True, licence='MIT')]

    def _det(self, w, h):
        cv2 = _cv2()
        d = getattr(self._local, 'det', None)
        if d is None:
            fp = os.path.join(self.root(), 'face_detection_yunet_2023mar.onnx')
            d = cv2.FaceDetectorYN.create(fp, '', (w, h), float(config.YUNET_MIN_SCORE), 0.3, 5000)
            self._local.det = d
        d.setInputSize((w, h))
        return d

    def detect(self, jpeg):
        cv2 = _cv2()
        img = cv2.imdecode(np.frombuffer(jpeg, np.uint8), cv2.IMREAD_COLOR)
        if img is None:
            return []
        h, w = img.shape[:2]
        _, faces = self._det(w, h).detect(img)
        out = []
        for f in faces if faces is not None else []:
            x, y, fw, fh, score = float(f[0]), float(f[1]), float(f[2]), float(f[3]), float(f[14])
            x1, y1 = max(0.0, x) / w, max(0.0, y) / h
            x2, y2 = min(float(w), x + fw) / w, min(float(h), y + fh) / h
            out.append([round(x1, 4), round(y1, 4), round(x2, 4), round(y2, 4), round(score, 3)])
        return out
