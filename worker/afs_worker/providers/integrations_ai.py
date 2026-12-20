"""Offers from enabled connections (WP25; "more choices for every capability"): Ollama instances other than the main
one, OpenAI-compatible and Anthropic chat services, transcription, text-reading and place-name services, on this
machine, on the network or in the cloud. The provider id of each offer is the integration's id."""
from .base import Provider


class IntegrationsAI(Provider):
    id = 'integrations'
    title = 'Services you connected'
    builtin = False

    def probe(self):
        from .. import integrations
        n = len(integrations.rows(integrations.offer_kinds(), states=('enabled',)))
        return {'ok': True, 'detail': f'{n} enabled connection(s) that offer AI or tools'}

    def capabilities(self):
        from .. import integrations
        return integrations.ai_offers()
