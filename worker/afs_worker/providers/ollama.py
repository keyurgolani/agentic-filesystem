"""Ollama as a provider of llm.chat, vlm.chat and embed.text.doc (TOOLS.md §2.2, §3.3).

Models come from GET /api/tags with their `capabilities`; rows with `remote_host` (Ollama cloud
models) send data off the machine, so they are offered as local=False and excluded unless the cloud is allowed for that
use (providers.cloud_allowed, chosen in the app, or providers.allow_remote, env only). GET /api/ps is the GPU tenancy
signal.
"""
import json
import time

from .. import config, ml
from .base import Provider, offer


class Ollama(Provider):
    id = 'ollama'
    title = 'Ollama'
    builtin = False

    def __init__(self):
        self._tags = (0, None)

    def configured(self):
        return bool(config.OLLAMA_URL)

    def version(self):
        return json.loads(ml._request(config.OLLAMA_URL, 'GET', '/api/version', retries=0)).get('version')

    def tags(self, max_age=60):
        t, v = self._tags
        if v is not None and time.time() - t < max_age:
            return v
        data = json.loads(ml._request(config.OLLAMA_URL, 'GET', '/api/tags', retries=0))
        v = data.get('models') or []
        self._tags = (time.time(), v)
        return v

    def probe(self):
        if not self.configured():
            return {'ok': False, 'detail': 'not configured'}
        try:
            ver = self.version()
            models = self.tags()
        except Exception as e:
            return {'ok': False, 'detail': f'unreachable ({e})', 'url': config.OLLAMA_URL}
        return {'ok': True, 'detail': f'Ollama {ver}', 'version': ver, 'url': config.OLLAMA_URL, 'models': len(models),
                'remote_models': sum(1 for m in models if m.get('remote_host'))}

    def models(self):
        """[{name, size, capabilities, remote, excluded}]"""
        try:
            tags = self.tags()
        except Exception:
            return []
        out = []
        for m in tags:
            remote = bool(m.get('remote_host'))
            out.append({'name': m.get('name') or m.get('model'), 'size': m.get('size'), 'capabilities': m.get('capabilities') or [],
                        'remote': remote, 'remote_host': m.get('remote_host'),
                        'excluded': remote and not config.ALLOW_REMOTE})
        return out

    @staticmethod
    def _gate(m, cap):
        from .registry import remote_ok
        excluded = m['remote'] and not remote_ok(cap)
        return dict(local=not m['remote'], healthy=not excluded,
                    note='cloud model: excluded (the cloud is not allowed for this use)' if excluded else None)

    def capabilities(self):
        if not self.configured():
            return []
        out = []
        for m in self.models():
            caps = set(m['capabilities'])
            if 'embedding' in caps:
                out.append(offer('embed.text.doc', self.id, m['name'], device='service', **self._gate(m, 'embed.text.doc')))
            elif 'completion' in caps:
                out.append(offer('llm.chat', self.id, m['name'], device='service', default=m['name'] == config.SUMMARY_MODEL,
                                 **self._gate(m, 'llm.chat')))
                if 'vision' in caps:
                    out.append(offer('vlm.chat', self.id, m['name'], device='service', default=m['name'] == config.VLM_MODEL,
                                     **self._gate(m, 'vlm.chat')))
        return out

    def loaded(self):
        """GPU tenancy: [{name, size_vram}] from /api/ps."""
        return ml.ollama_ps()
