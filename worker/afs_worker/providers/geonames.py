"""The offline place-name list (decision 7) as the geo.reverse capability: GeoNames' cities over 1,000 people,
installed by the app (manifests/tools.json `geonames-cities1000`, a consent from the owner). Reverse lookups run in
afs_worker.geo; this provider only says whether the list is there."""
from .. import geo
from .base import Provider, offer


class GeoNames(Provider):
    id = 'geonames'
    title = 'Place names offline (GeoNames)'

    def probe(self):
        fp = geo.list_path()
        if not fp:
            return {'ok': False, 'detail': 'not installed (Settings -> AI & Tools: Place names offline)'}
        return {'ok': True, 'detail': 'ready', 'path': fp}

    def capabilities(self):
        if not self.probe()['ok']:
            return []
        return [offer('geo.reverse', self.id, geo.ENTRY, device='cpu', licence='CC-BY-4.0 (GeoNames)')]
