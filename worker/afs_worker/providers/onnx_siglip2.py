"""The built-in image-text provider: SigLIP 2 exported to ONNX, run by onnxruntime (TOOLS.md §3.1).

The model files come from manifests/models.json through the installer (data/models/<id>/current).
Automatic choice (Q10): So400m/16-384 fp16 on a CUDA GPU, Base/16-256 on the CPU. Each model is its
own embedding space, `onnx:<base model>@<revision>:<precision>:p1`.

Preprocessing follows the model's preprocessor_config.json: resize to the model's size (bilinear),
rescale 1/255, normalise with its mean and std. Text is lowercased, stripped of punctuation and
padded to 64 tokens, the way the model was trained (open_clip's "canonicalize" for SigLIP).
"""
import io
import json
import os
import re
import string
import threading
import time

import numpy as np

from ..tools import manifests as M
from .base import Provider, offer

TEXT_LEN = 64
_PUNCT = str.maketrans('', '', string.punctuation)


def canonicalize(text):
    """open_clip's canonicalize: lower case, no punctuation, single spaces."""
    t = text.lower().translate(_PUNCT)
    return re.sub(r'\s+', ' ', t).strip()


def models_dir():
    return os.environ.get('AFS_MODELS_DIR', '/data/models')


def _installed(entry):
    d = os.path.join(models_dir(), entry['id'], 'current')
    fp = os.path.join(d, 'receipt.json')
    try:
        with open(fp) as f:
            rec = json.load(f)
    except (OSError, ValueError):
        return None
    if rec.get('version') != entry['revision']:
        return None
    return d


def space_id(entry):
    return f"onnx:{entry['base_model']}@{entry['revision'][:12]}:{entry['precision']}:p1"


# ONNX Runtime 1.3x ships Microsoft telemetry; it must never send anything (ARCHITECTURE §0.5).
os.environ.setdefault('ORT_DISABLE_TELEMETRY', '1')
_TELEMETRY_OFF = [False]


def _ort():
    try:
        import onnxruntime as ort
    except ImportError:
        return None
    if not _TELEMETRY_OFF[0]:
        try:
            ort.disable_telemetry_events()
        except Exception:
            pass
        # The gpu image gets CUDA and cuDNN as pip wheels (nvidia/cu13, nvidia/cudnn): load them before
        # a session asks for them, or the CUDA provider fails to load and the session silently runs on the CPU.
        if 'CUDAExecutionProvider' in ort.get_available_providers() and hasattr(ort, 'preload_dlls'):
            try:
                ort.preload_dlls(cuda=True, cudnn=True, msvc=False)
            except Exception:
                pass
        _TELEMETRY_OFF[0] = True
    return ort


def cuda_listed():
    ort = _ort()
    return bool(ort) and 'CUDAExecutionProvider' in ort.get_available_providers() and \
        os.environ.get('AFS_ONNX_DEVICE', '').lower() != 'cpu'


class _Model:
    """Sessions and preprocessing for one installed model."""

    def __init__(self, entry, root, device):
        self.entry = entry
        self.root = root
        self.device = device
        self.lock = threading.Lock()
        self.vision = None
        self.text = None
        self.tok = None
        with open(os.path.join(root, 'preprocessor_config.json')) as f:
            pc = json.load(f)
        size = pc.get('size') or {}
        self.w = int(size.get('width') or entry['image_size'])
        self.h = int(size.get('height') or entry['image_size'])
        self.rescale = float(pc.get('rescale_factor', 1 / 255))
        self.mean = np.asarray(pc.get('image_mean', [0.5, 0.5, 0.5]), dtype=np.float32)
        self.std = np.asarray(pc.get('image_std', [0.5, 0.5, 0.5]), dtype=np.float32)
        self.resample = int(pc.get('resample', 2))
        self.used_device = None

    def _file(self, role):
        f = next(x for x in self.entry['files'] if x['role'] == role)
        return os.path.join(self.root, f['path'])

    def _session(self, role):
        ort = _ort()
        so = ort.SessionOptions()
        so.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL
        so.log_severity_level = 3
        provs = ['CPUExecutionProvider']
        if self.device == 'cuda':
            provs = [('CUDAExecutionProvider', {'device_id': 0, 'arena_extend_strategy': 'kSameAsRequested'}), 'CPUExecutionProvider']
        s = ort.InferenceSession(self._file(role), sess_options=so, providers=provs)
        used = s.get_providers()[0]
        self.used_device = 'cuda' if used == 'CUDAExecutionProvider' else 'cpu'
        return s

    @staticmethod
    def _out_name(sess, prefer):
        names = [o.name for o in sess.get_outputs()]
        for p in prefer:
            if p in names:
                return p
        for o in sess.get_outputs():
            if len(o.shape) == 2:
                return o.name
        return names[0]

    def _vision(self):
        with self.lock:
            if self.vision is None:
                s = self._session('vision')
                inp = s.get_inputs()[0]
                self.vision = (s, inp.name, np.float16 if 'float16' in inp.type else np.float32,
                               self._out_name(s, ('pooler_output', 'image_embeds')))
        return self.vision

    def _text(self):
        with self.lock:
            if self.text is None:
                from tokenizers import Tokenizer
                tok = Tokenizer.from_file(self._file('tokenizer'))
                pad = tok.token_to_id('<pad>')
                self.tok = (tok, 0 if pad is None else pad)
                s = self._session('text')
                names = [i.name for i in s.get_inputs()]
                self.text = (s, names, self._out_name(s, ('pooler_output', 'text_embeds')))
        return self.text

    def preprocess(self, jpeg):
        from PIL import Image
        im = Image.open(io.BytesIO(jpeg)).convert('RGB').resize((self.w, self.h), resample=self.resample)
        x = np.asarray(im, dtype=np.float32) * self.rescale
        x = (x - self.mean) / self.std
        return x.transpose(2, 0, 1)

    def images(self, jpegs, batch=16):
        s, name, dtype, out = self._vision()
        res = []
        for i in range(0, len(jpegs), batch):
            x = np.stack([self.preprocess(j) for j in jpegs[i:i + batch]]).astype(dtype)
            y = s.run([out], {name: x})[0].astype(np.float32)
            res.append(y)
        v = np.concatenate(res) if res else np.zeros((0, self.entry['dim']), np.float32)
        return v / np.maximum(np.linalg.norm(v, axis=1, keepdims=True), 1e-12)

    def tokens(self, texts):
        tok, pad = self.tok
        ids = np.full((len(texts), TEXT_LEN), pad, dtype=np.int64)
        for i, t in enumerate(texts):
            e = tok.encode(canonicalize(t)).ids[:TEXT_LEN]
            ids[i, :len(e)] = e
        return ids

    def texts(self, texts, batch=32):
        s, names, out = self._text()
        res = []
        for i in range(0, len(texts), batch):
            ids = self.tokens(texts[i:i + batch])
            feed = {}
            for n in names:
                if n == 'input_ids':
                    feed[n] = ids
                elif n == 'attention_mask':
                    feed[n] = np.ones_like(ids)
                elif n == 'position_ids':
                    feed[n] = np.broadcast_to(np.arange(TEXT_LEN, dtype=np.int64), ids.shape).copy()
            res.append(s.run([out], feed)[0].astype(np.float32))
        v = np.concatenate(res) if res else np.zeros((0, self.entry['dim']), np.float32)
        return v / np.maximum(np.linalg.norm(v, axis=1, keepdims=True), 1e-12)


class OnnxSiglip2(Provider):
    id = 'onnx-siglip2'
    title = 'Built-in SigLIP 2 (ONNX Runtime)'

    def __init__(self):
        self._models = {}
        self._lock = threading.Lock()
        self._probe = (0, None)

    def entries(self):
        return [m for m in M.models() if m.get('provider') == self.id]

    def available_models(self):
        """[(entry, root, device)] for every installed model, best first for this machine."""
        if not _ort():
            return []
        cuda = cuda_listed()
        out = []
        for e in self.entries():
            root = _installed(e)
            if not root:
                continue
            dev = 'cuda' if (cuda and e['device'] == 'cuda') else 'cpu'
            # Q10: on a GPU the large model first; on the CPU the base model first.
            rank = (0 if e['device'] == 'cuda' else 1) if cuda else (0 if e['device'] == 'cpu' else 1)
            out.append((rank, e, root, dev))
        out.sort(key=lambda r: r[0])
        return [(e, root, dev) for _, e, root, dev in out]

    def model(self, entry_id=None):
        av = self.available_models()
        if entry_id:
            av = [a for a in av if a[0]['id'] == entry_id]
        if not av:
            return None
        e, root, dev = av[0]
        with self._lock:
            m = self._models.get(e['id'])
            if m is None:
                m = self._models[e['id']] = _Model(e, root, dev)
        return m

    def probe(self):
        t, r = self._probe
        if r and time.time() - t < 30:
            return r
        ort = _ort()
        if not ort:
            r = {'ok': False, 'detail': 'onnxruntime is not in this worker image (build feature onnx)'}
        else:
            av = self.available_models()
            r = {'ok': bool(av), 'onnxruntime': ort.__version__, 'execution_providers': ort.get_available_providers(),
                 'installed': [e['id'] for e, _, _ in av],
                 'detail': 'ready' if av else 'no model installed (Settings -> Tools)'}
        self._probe = (time.time(), r)
        return r

    def capabilities(self):
        out = []
        for i, (e, _, dev) in enumerate(self.available_models()):
            sp = space_id(e)
            vram = e.get('vram_mb', 0) if dev == 'cuda' else 0
            for cap in ('embed.image', 'embed.text'):
                out.append(offer(cap, self.id, e['id'], space_id=sp, device=dev, vram_mb=vram, max_batch=16, local=True,
                                 licence=e.get('licence'), default=(i == 0)))
        return out

    def space_of(self, entry_id):
        e = next((m for m in self.entries() if m['id'] == entry_id), None)
        return space_id(e) if e else None

    def entry_for_space(self, sp):
        for e in self.entries():
            if space_id(e) == sp:
                return e
        return None

    # ---------------------------------------------------------------- running

    def _for_space(self, sp):
        e = self.entry_for_space(sp)
        m = self.model(e['id']) if e else None
        if not m:
            raise RuntimeError(f'model for {sp} is not installed')
        return m

    def embed_images(self, jpegs, space=None):
        m = self._for_space(space) if space else self.model()
        return m.images(jpegs)

    def embed_texts(self, texts, space=None):
        m = self._for_space(space) if space else self.model()
        return m.texts(list(texts))

    def device_in_use(self, space=None):
        m = self._for_space(space) if space else self.model()
        return m.used_device or m.device
