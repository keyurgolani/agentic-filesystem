"""The capability registry: every provider's offers, and one chosen offer per capability.

resolve(cap) considers, in order: the admin's pin (setting providers.<cap>: a provider id, an integration's id, a model,
a space, or provider/model), health, locality, built-in before optional providers (Immich ML is never the default while
a built-in offer exists), then the provider's own preference (its `default` flag: the right model for this device).

Locality: an offer with local=False (a cloud service, an Ollama cloud model) is usable only for a use the cloud is
allowed for: providers.cloud_allowed (the admin chose a cloud service for that use in the app) or providers.allow_remote
(env only, every use). Even then a local offer comes first unless the admin pinned the cloud one, and a caller with
something sensitive asks with cloud_ok=False (providers/gate.py), which leaves every cloud offer out.
"""
import threading
import time

from .. import config
from ..tools import manifests as M
from .base import CAPABILITIES

PIN_ATTR = {'embed.image': 'PIN_EMBED_IMAGE', 'face.detect': 'PIN_FACE_DETECT', 'llm.chat': 'PIN_LLM_CHAT', 'vlm.chat': 'PIN_VLM_CHAT',
            'embed.text.doc': 'PIN_EMBED_TEXT_DOC', 'ocr.recognize': 'PIN_OCR_RECOGNIZE', 'asr.transcribe': 'PIN_ASR_TRANSCRIBE',
            'geo.reverse': 'PIN_GEO_REVERSE'}
# What the built-in providers need, for "missing" rows (Settings -> Tools).
BUILTIN_CAPS = ('embed.image', 'embed.text', 'face.detect', 'video.probe', 'video.keyframes', 'geo.reverse')



def remote_ok(cap):
    """Whether a cloud offer may serve this use at all (the admin allowed the cloud for it, or for every use)."""
    return bool(config.ALLOW_REMOTE) or cap in (getattr(config, 'CLOUD_ALLOWED', None) or [])


def _cuda():
    """Whether ONNX Runtime lists a GPU here (None when it can't be told)."""
    try:
        from .onnx_siglip2 import cuda_listed
        return cuda_listed()
    except Exception:
        return None

class Registry:
    def __init__(self, providers):
        self.providers = list(providers)
        self.by_id = {p.id: p for p in self.providers}
        self._cache = (0, None)
        self._lock = threading.Lock()

    def invalidate(self):
        with self._lock:
            self._cache = (0, None)
        for p in self.providers:
            if hasattr(p, '_probe'):
                p._probe = (0, None)

    def offers(self, max_age=20):
        with self._lock:
            t, v = self._cache
            if v is not None and time.time() - t < max_age:
                return v
        out = []
        for p in self.providers:
            try:
                for o in p.capabilities():
                    o['builtin'] = p.builtin
                    out.append(o)
            except Exception as e:  # a broken provider must not hide the others
                out.append({'cap': None, 'provider': p.id, 'error': f'{type(e).__name__}: {e}'})
        with self._lock:
            self._cache = (time.time(), out)
        return out

    def usable(self, o):
        if not o.get('cap') or not o.get('healthy', True):
            return False
        if not o.get('local', True) and not remote_ok(o['cap']):
            return False
        return True

    def pin(self, cap):
        attr = PIN_ATTR.get(cap)
        v = getattr(config, attr, 'auto') if attr else 'auto'
        return (v or 'auto').strip()

    @staticmethod
    def _matches(o, pin):
        return pin in (o['provider'], o['model'], o.get('space_id'), f"{o['provider']}/{o['model']}")

    def resolve(self, cap, prefer=None, cloud_ok=True):
        """The chosen offer for a capability, or None. cloud_ok=False (something sensitive): cloud offers are left out,
        and a pinned cloud offer gives way to the best local one."""
        cands = [o for o in self.offers() if o.get('cap') == cap and self.usable(o)]
        local = [o for o in cands if o.get('local', True)]
        if not cloud_ok:
            cands = local
        if not cands:
            return None
        pin = prefer or self.pin(cap)
        if pin and pin not in ('auto', ''):
            if pin == 'none':
                return None
            hit = [o for o in cands if self._matches(o, pin)]
            if hit:
                return hit[0]
            if cloud_ok or not any(self._matches(o, pin) and not o.get('local', True) for o in self.offers() if o.get('cap') == cap):
                return None
        cands.sort(key=lambda o: (0 if o.get('local', True) else 1, 0 if o.get('builtin') else 1, 0 if o.get('default') else 1))
        return cands[0]

    def status(self):
        """GET /capabilities: per capability its offers, the chosen one and what would unlock more."""
        offers = self.offers(max_age=0)
        caps = {}
        for cap, desc in CAPABILITIES.items():
            mine = [o for o in offers if o.get('cap') == cap]
            chosen = self.resolve(cap)
            row = {'cap': cap, 'description': desc, 'offers': mine, 'chosen': chosen, 'pin': self.pin(cap), 'cloud_allowed': remote_ok(cap)}
            if not chosen or (cap in BUILTIN_CAPS and not any(o.get('builtin') for o in mine)):
                row['missing'] = True
                row['recommendations'] = M.recommendations(cap, cuda=_cuda())
            caps[cap] = row
        probes = {}
        for p in self.providers:
            try:
                probes[p.id] = {'title': p.title, 'builtin': p.builtin, **p.probe()}
            except Exception as e:
                probes[p.id] = {'title': p.title, 'builtin': p.builtin, 'ok': False, 'detail': f'{type(e).__name__}: {e}'}
        return {'capabilities': caps, 'providers': probes, 'allow_remote': config.ALLOW_REMOTE,
                'cloud_allowed': sorted(set(getattr(config, 'CLOUD_ALLOWED', None) or []))}
