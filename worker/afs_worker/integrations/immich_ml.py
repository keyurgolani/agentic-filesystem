"""Immich's machine-learning service: an integration (WP27) that offers provider capabilities (DECISIONS
Override 2). Moved here from providers/immich_ml.py without changing its output.

Detect-only and never the default: it is offered only while an immich-ml integration is enabled (the one
AFS_IMMICH_ML_URL configures counts as enabled; integrations/__init__.py keeps config.IMMICH_ML_URL in step)
and no built-in provider offers the capability, or when the admin pins it. Its vectors live in their own
space (immich:<model>:p1), so they are never compared with the built-in model's. Its face models
(antelopev2, buffalo_l) are InsightFace models licensed for non-commercial research only.
"""
from .. import config, ml
from ..providers.base import Provider, offer

FACE_LICENCE = 'InsightFace models (antelopev2, buffalo_l): non-commercial research use only'


def space_id(model=None):
    return f'immich:{model or config.CLIP_MODEL}:p1'


class ImmichML(Provider):
    id = 'immich-ml'
    title = 'Immich machine learning (optional)'
    builtin = False

    def configured(self):
        return bool(config.IMMICH_ML_URL)

    def probe(self):
        if not self.configured():
            return {'ok': False, 'detail': 'not configured (AFS_IMMICH_ML_URL is empty)', 'configured': False}
        ok = ml.ml_ping()
        return {'ok': ok, 'detail': 'pong' if ok else f'no answer from {config.IMMICH_ML_URL}', 'configured': True,
                'url': config.IMMICH_ML_URL}

    def capabilities(self):
        if not self.configured():
            return []
        sp = space_id()
        return [
            offer('embed.image', self.id, config.CLIP_MODEL, space_id=sp, device='service', local=True,
                  licence='model licence per Immich', default=False),
            offer('embed.text', self.id, config.CLIP_MODEL, space_id=sp, device='service', local=True, default=False),
            offer('face.detect', self.id, config.FACE_MODEL, device='service', local=True, licence=FACE_LICENCE, default=False,
                  note='non-commercial face models'),
        ]

    # ---------------------------------------------------------------- running

    def embed_image(self, jpeg, faces=True):
        return ml.predict_image(jpeg, faces=faces)

    def embed_texts(self, texts):
        return [ml.embed_text_one(t) for t in texts]
