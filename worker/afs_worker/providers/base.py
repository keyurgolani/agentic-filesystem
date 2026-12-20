"""The provider interface (ARCHITECTURE §7.3).

A provider offers capabilities. Each offer names its model, the embedding space its vectors live
in (vectors from different spaces are never compared), the device, its VRAM need, whether it is
local, and its licence. The registry picks one offer per capability.
"""

CAPABILITIES = {
    'embed.image': 'bytes(JPEG) -> unit vector in space S',
    'embed.text': 'str -> unit vector in S (the image-text space)',
    'embed.text.doc': 'str -> vector (document space, e.g. bge-m3)',
    'vlm.chat': 'messages+images -> JSON (schema-constrained)',
    'llm.chat': 'messages -> JSON|text',
    'face.detect': 'image -> boxes + scores',
    'face.embed': 'aligned crop -> vector',
    'ocr.recognize': 'image -> [text, box, conf]',
    'asr.transcribe': 'audio -> segments',
    'video.probe': 'file -> meta',
    'video.keyframes': 'file -> [JPEG]',
    'geo.reverse': '(lat, lon) -> place name (offline list)',
}


def offer(cap, provider, model, *, space_id=None, device='cpu', vram_mb=0, max_batch=1, local=True, licence=None,
          note=None, healthy=True, default=True):
    """One capability offer (a plain dict, serialised as provider-status.v1)."""
    return {'cap': cap, 'provider': provider, 'model': model, 'space_id': space_id, 'device': device,
            'vram_mb': vram_mb, 'max_batch': max_batch, 'local': local, 'licence': licence, 'note': note,
            'healthy': healthy, 'default': default}


class Provider:
    """Base class: subclasses set `id` and implement probe(), capabilities() and the run methods."""
    id = 'provider'
    title = ''
    builtin = True

    def probe(self):
        """{'ok': bool, 'detail': str, ...}; no side effects."""
        return {'ok': False, 'detail': 'not implemented'}

    def capabilities(self):
        return []
