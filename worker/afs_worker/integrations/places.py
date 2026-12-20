"""Place names (geo.reverse) from a service, by protocol: Nominatim (your own, or OpenStreetMap's public one under its
usage policy: at most one request a second, cached), Photon (your own), Google's Geocoding API and Mapbox (cloud,
with a key). The built-in GeoNames list stays the default; a service is used only when the admin chose it.

Only a point is sent, rounded first (about 100 m for your own server, about 1 km for a cloud one): a city name needs no
more. Answers have the GeoNames shape ({city, admin1, cc, country, source}) so events read them the same way."""
import urllib.parse

from . import http
from .base import Client


def _place(city, cc, admin1, source):
    from ..geo import place
    if not city and not admin1:
        return None
    return place(str(city or admin1)[:120], (str(cc or '').upper()[:2] or None), (str(admin1)[:120] if admin1 else None), source=source)


class _Geo(Client):
    def digits(self):
        return 2 if self.cloud else 3

    def point(self, lat, lon):
        n = self.digits()
        return round(float(lat), n), round(float(lon), n)

    def offers(self):
        from ..providers.base import offer
        if not self.offers_cap('geo.reverse'):
            return []
        return [offer('geo.reverse', self.id, self.model_for('geo.reverse') or self.kind, device='cloud' if self.cloud else 'service',
                      local=not self.cloud, licence=self.spec.get('pricing') or self.spec.get('licence'))]


class Nominatim(_Geo):
    kind = 'nominatim'

    def health(self):
        try:
            r = self.call('GET', '/status?format=json', timeout=5.0)
        except http.HttpError as e:
            return {'ok': False, 'status': e.status, 'error': str(e)[:200]}
        return {'ok': True, 'status': r.status}

    def reverse(self, lat, lon):
        la, lo = self.point(lat, lon)
        q = urllib.parse.urlencode({'format': 'jsonv2', 'lat': la, 'lon': lo, 'zoom': 10, 'addressdetails': 1, 'accept-language': 'en'})
        d = self.call('GET', '/reverse?' + q, timeout=10.0).json() or {}
        a = d.get('address') or {}
        city = a.get('city') or a.get('town') or a.get('village') or a.get('municipality') or a.get('county')
        return _place(city, a.get('country_code'), a.get('state'), self.kind)


class Photon(_Geo):
    kind = 'photon'

    def reverse(self, lat, lon):
        la, lo = self.point(lat, lon)
        d = self.call('GET', '/reverse?' + urllib.parse.urlencode({'lat': la, 'lon': lo, 'lang': 'en', 'limit': 1}), timeout=10.0).json() or {}
        p = ((d.get('features') or [{}])[0] or {}).get('properties') or {}
        city = p.get('city') or (p.get('name') if p.get('type') in ('city', 'town', 'village', 'locality') else None) or p.get('county')
        return _place(city, p.get('countrycode'), p.get('state'), self.kind)


class GoogleGeocoding(_Geo):
    """Google's Geocoding API. Its key goes in the query (the API's own rule); the HTTP log keeps only the path."""
    kind = 'google-geocoding'

    def _get(self, lat, lon):
        q = urllib.parse.urlencode({'latlng': f'{lat},{lon}', 'result_type': 'locality|administrative_area_level_1', 'language': 'en',
                                    'key': self.key.get('api_key', '')})
        d = self.call('GET', '/maps/api/geocode/json?' + q, timeout=10.0).json() or {}
        if d.get('status') not in ('OK', 'ZERO_RESULTS'):
            raise http.HttpError(f"Google Geocoding: {str(d.get('status'))[:40]}")
        return d

    def health(self):
        try:
            self._get(0, 0)
        except http.HttpError as e:
            return {'ok': False, 'status': e.status, 'error': str(e)[:200]}
        return {'ok': True, 'status': 200, 'detail': 'the key works'}

    def reverse(self, lat, lon):
        d = self._get(*self.point(lat, lon))
        comps = ((d.get('results') or [{}])[0] or {}).get('address_components') or []
        pick = lambda t, f='long_name': next((c.get(f) for c in comps if t in (c.get('types') or [])), None)  # noqa: E731
        # Google's terms: geocoding results are not stored, so the name is used for this run and asked again next time.
        return {**_place(pick('locality'), pick('country', 'short_name'), pick('administrative_area_level_1'), self.kind), 'keep': False}


class Mapbox(_Geo):
    """Mapbox Geocoding v6 reverse, with permanent=true (the app keeps place names with your photos, which Mapbox allows
    only for permanent geocoding). The access token goes in the query (Mapbox's own rule); the log keeps only the path."""
    kind = 'mapbox'

    def _get(self, lat, lon):
        q = urllib.parse.urlencode({'longitude': lon, 'latitude': lat, 'types': 'place', 'language': 'en', 'permanent': 'true',
                                    'access_token': self.key.get('api_key', '')})
        return self.call('GET', '/search/geocode/v6/reverse?' + q, timeout=10.0).json() or {}

    def health(self):
        try:
            self._get(0, 0)
        except http.HttpError as e:
            return {'ok': False, 'status': e.status, 'error': str(e)[:200]}
        return {'ok': True, 'status': 200, 'detail': 'the key works'}

    def reverse(self, lat, lon):
        d = self._get(*self.point(lat, lon))
        p = ((d.get('features') or [{}])[0] or {}).get('properties') or {}
        ctx = p.get('context') or {}
        return _place(p.get('name'), (ctx.get('country') or {}).get('country_code'), (ctx.get('region') or {}).get('name'), self.kind)
