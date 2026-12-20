"""Download clients (WP21): never move what a torrent is seeding. Read-only calls only; torrent control
(moving storage through the client) is never done in v1 (Q32)."""
import json

from . import http
from .base import Client, to_host, within

UP_STATES = {'uploading', 'stalledUP', 'forcedUP', 'queuedUP', 'checkingUP', 'pausedUP', 'stoppedUP'}


def _reason(client, name, state, ratio):
    seeding = state in UP_STATES or str(state).lower() in ('seeding', 'seed', '6')
    verb = 'Seeding in' if seeding else 'Downloading in' if str(state).lower() in ('downloading', 'stalleddl', 'forceddl', 'metadl', '4') else 'In'
    r = f', ratio {float(ratio):.1f}' if isinstance(ratio, (int, float)) else ''
    return f'{verb} {client}: {str(name)[:120]}{r}'


def match_paths(paths, torrents, path_map, client):
    """torrents: [(content service path, name, state, ratio)] -> {path: reason} for every path that is a
    torrent's content, inside it, or a folder holding it."""
    out = {}
    content = []
    for cp, name, state, ratio in torrents:
        hp = to_host(cp, path_map)
        if hp:
            content.append((hp, name, state, ratio))
    for p in paths:
        for hp, name, state, ratio in content:
            if within(p, hp) or within(hp, p):
                out[p] = _reason(client, name, state, ratio)
                break
    return out


class QBittorrent(Client):
    kind = 'qbittorrent'

    def __init__(self, inst, key=None):
        super().__init__(inst, key)
        self.cookie = None

    def headers(self):
        if self.key.get('api_key'):
            return {'Authorization': 'Bearer ' + self.key['api_key']}
        if self.cookie:
            return {'Cookie': self.cookie}
        return {}

    def _login(self):
        if self.key.get('api_key') or self.cookie or not self.key.get('username'):
            return
        import urllib.parse
        body = urllib.parse.urlencode({'username': self.key['username'], 'password': self.key.get('password', '')}).encode()
        r = http.request('POST', self.base + '/api/v2/auth/login', inst=self.id, body=body,
                         headers={'content-type': 'application/x-www-form-urlencoded', 'Referer': self.base}, ok=(200,))
        sc = r.headers.get('set-cookie', '')
        if 'SID=' not in sc:
            raise http.HttpError('qBittorrent refused the login')
        self.cookie = sc.split(';', 1)[0]

    def version_of(self, r):
        return {'version': r.text.strip()[:40]} if r.status == 200 else {}

    def torrents(self):
        self._login()
        rows = self.get_json('/api/v2/torrents/info', timeout=10.0)
        if not isinstance(rows, list):
            raise http.HttpError('qBittorrent answered with something unexpected')
        out = []
        for t in rows[:20000]:
            if not isinstance(t, dict):
                continue
            cp = t.get('content_path') or ((t.get('save_path') or '').rstrip('/') + '/' + str(t.get('name') or ''))
            out.append((cp, t.get('name'), t.get('state'), t.get('ratio')))
        return out

    def in_use(self, paths):
        return match_paths(paths, self.torrents(), self.path_map, 'qBittorrent')


class Transmission(Client):
    kind = 'transmission'

    def torrents(self):
        sid = None
        body = {'method': 'torrent-get', 'arguments': {'fields': ['name', 'downloadDir', 'status', 'uploadRatio']}}
        for _ in range(2):
            h = {'X-Transmission-Session-Id': sid} if sid else {}
            r = self.call('POST', '/transmission/rpc', body=body, headers=h, ok=(200, 409), timeout=10.0)
            if r.status == 409:
                sid = r.headers.get('x-transmission-session-id')
                continue
            data = r.json()
            ts = (data.get('arguments') or {}).get('torrents') or []
            names = {6: 'seeding', 4: 'downloading'}
            return [(str(t.get('downloadDir', '')).rstrip('/') + '/' + str(t.get('name', '')), t.get('name'),
                     names.get(t.get('status'), 'stopped'), t.get('uploadRatio')) for t in ts[:20000] if isinstance(t, dict)]
        raise http.HttpError('Transmission did not accept the session id')

    def in_use(self, paths):
        return match_paths(paths, self.torrents(), self.path_map, 'Transmission')


class Deluge(Client):
    kind = 'deluge'

    def __init__(self, inst, key=None):
        super().__init__(inst, key)
        self.cookie = None

    def headers(self):
        return {'Cookie': self.cookie} if self.cookie else {}

    def rpc(self, method, params, n=1):
        r = self.call('POST', '/json', body={'method': method, 'params': params, 'id': n}, timeout=10.0)
        if method == 'auth.login':
            sc = r.headers.get('set-cookie', '')
            if sc:
                self.cookie = sc.split(';', 1)[0]
        data = r.json()
        if data.get('error'):
            raise http.HttpError(f"Deluge: {str(data['error'].get('message', 'error'))[:120]}")
        return data.get('result')

    def torrents(self):
        if not self.cookie:
            if not self.rpc('auth.login', [self.key.get('password', '')]):
                raise http.HttpError('Deluge refused the web password')
        res = self.rpc('core.get_torrents_status', [{}, ['name', 'save_path', 'state', 'ratio']], 2) or {}
        return [(str(t.get('save_path', '')).rstrip('/') + '/' + str(t.get('name', '')), t.get('name'), str(t.get('state', '')).lower(), t.get('ratio'))
                for t in list(res.values())[:20000] if isinstance(t, dict)]

    def in_use(self, paths):
        return match_paths(paths, self.torrents(), self.path_map, 'Deluge')
