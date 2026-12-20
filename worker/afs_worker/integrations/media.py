"""Library owners (WP22) and sync (WP23): root folders become protected units with "Managed by …" notes;
an optional rescan after a move (opted in per integration, run only after an applied plan); Syncthing's
folders are "synced to N devices"."""
import urllib.parse

from . import http
from .base import Client, to_host, to_service, within


class Arr(Client):
    """Radarr, Sonarr, Lidarr, Whisparr: /api/v3/rootfolder (Lidarr /api/v1); rescan via /command."""
    api = '/api/v3'
    titles = {'radarr': 'Radarr', 'sonarr': 'Sonarr', 'lidarr': 'Lidarr', 'whisparr': 'Whisparr'}
    rescan_cmd = {'radarr': 'RescanMovie', 'sonarr': 'RescanSeries', 'lidarr': 'RescanFolders', 'whisparr': 'RescanMovie'}

    def __init__(self, inst, key=None):
        super().__init__(inst, key)
        self.kind = inst['kind']
        if self.kind == 'lidarr':
            self.api = '/api/v1'

    def version_of(self, r):
        return {}

    def owned_roots(self):
        if not self.key:
            return []
        rows = self.get_json(f'{self.api}/rootfolder', rate=1.0)
        out = []
        for r in rows if isinstance(rows, list) else []:
            hp = to_host(str(r.get('path') or ''), self.path_map)
            if hp:
                out.append({'host_path': hp.rstrip('/'), 'label': f"Managed by {self.titles.get(self.kind, self.kind)}", 'accept_new': True})
        return out

    def act(self, action, args):
        if action != 'rescan':
            return super().act(action, args)
        # One command per affected root; the service rescans what it manages there.
        cmd = {'name': self.rescan_cmd.get(self.kind, 'RescanMovie')}
        r = self.call('POST', f'{self.api}/command', body=cmd, ok=(200, 201))
        return {'ok': True, 'status': r.status}


class Plex(Client):
    kind = 'plex'

    def headers(self):
        h = {'Accept': 'application/json'}
        if self.key.get('token'):
            h['X-Plex-Token'] = self.key['token']
        return h

    def sections(self):
        d = self.get_json('/library/sections', rate=1.0)
        return ((d or {}).get('MediaContainer') or {}).get('Directory') or []

    def owned_roots(self):
        if not self.key:
            return []
        out = []
        for s in self.sections():
            for loc in s.get('Location') or []:
                hp = to_host(str(loc.get('path') or ''), self.path_map) if self.path_map else str(loc.get('path') or '')
                if hp and hp.startswith('/'):
                    out.append({'host_path': hp.rstrip('/'), 'label': f"In Plex library “{str(s.get('title', ''))[:60]}”", 'accept_new': True, 'section': s.get('key')})
        return out

    def act(self, action, args):
        if action != 'rescan':
            return super().act(action, args)
        done = 0
        for s in self.sections():
            for loc in s.get('Location') or []:
                lp = str(loc.get('path') or '')
                hp = to_host(lp, self.path_map) if self.path_map else lp
                if hp and any(within(p, hp) for p in args.get('paths', [])):
                    q = urllib.parse.quote(lp, safe='/')
                    self.call('GET', f"/library/sections/{s.get('key')}/refresh?path={q}", ok=(200,))
                    done += 1
                    break
        return {'ok': True, 'calls': done}


class Jellyfin(Client):
    kind = 'jellyfin'

    def owned_roots(self):
        if not self.key:
            return []
        prefix = '/emby' if self.inst['kind'] == 'emby' else ''
        rows = self.get_json(f'{prefix}/Library/VirtualFolders', rate=1.0)
        out = []
        for r in rows if isinstance(rows, list) else []:
            for loc in r.get('Locations') or []:
                hp = to_host(str(loc), self.path_map) if self.path_map else str(loc)
                if hp and hp.startswith('/'):
                    out.append({'host_path': hp.rstrip('/'), 'label': f"In {self.spec.get('title', 'Jellyfin')} library “{str(r.get('Name', ''))[:60]}”", 'accept_new': True})
        return out

    def act(self, action, args):
        if action != 'rescan':
            return super().act(action, args)
        prefix = '/emby' if self.inst['kind'] == 'emby' else ''
        upd = [{'Path': to_service(p, self.path_map) or p, 'UpdateType': 'Modified'} for p in args.get('paths', [])[:100]]
        self.call('POST', f'{prefix}/Library/Media/Updated', body={'Updates': upd}, ok=(200, 204))
        return {'ok': True, 'calls': 1}


class Audiobookshelf(Client):
    kind = 'audiobookshelf'

    def version_of(self, r):
        try:
            return {'version': str(r.json().get('serverVersion', ''))[:40]}
        except http.HttpError:
            return {}

    def libraries(self):
        d = self.get_json('/api/libraries', rate=1.0)
        return (d or {}).get('libraries') or []

    def owned_roots(self):
        if not self.key:
            return []
        out = []
        for lib in self.libraries():
            for f in lib.get('folders') or []:
                hp = to_host(str(f.get('fullPath') or ''), self.path_map)
                if hp:
                    out.append({'host_path': hp.rstrip('/'), 'label': f"In Audiobookshelf library “{str(lib.get('name', ''))[:60]}”", 'accept_new': True, 'library': lib.get('id')})
        return out

    def act(self, action, args):
        if action != 'rescan':
            return super().act(action, args)
        done = 0
        for lib in self.libraries():
            roots = [to_host(str(f.get('fullPath') or ''), self.path_map) for f in lib.get('folders') or []]
            if any(r and any(within(p, r) for p in args.get('paths', [])) for r in roots):
                self.call('POST', f"/api/libraries/{urllib.parse.quote(str(lib.get('id')))}/scan", ok=(200,))
                done += 1
        return {'ok': True, 'calls': done}


class Syncthing(Client):
    kind = 'syncthing'

    def folders(self):
        rows = self.get_json('/rest/config/folders')
        return [r for r in rows if isinstance(r, dict)] if isinstance(rows, list) else []

    def synced(self, paths):
        """{path: {folder, devices, label}} for paths inside a Syncthing folder."""
        out = {}
        for f in self.folders():
            fp = to_host(str(f.get('path') or ''), self.path_map) if self.path_map else str(f.get('path') or '')
            if not fp or not fp.startswith('/'):
                continue
            n = max(0, len(f.get('devices') or []) - 1)   # the list includes this device
            for p in paths:
                if within(p, fp):
                    out[p] = {'folder': fp, 'devices': n, 'type': str(f.get('type', ''))[:20],
                              'label': f"Synced to {n} device{'s' if n != 1 else ''} by Syncthing: a recycle here deletes it on all of them"}
        return out

    def in_use(self, paths):
        """A folder Syncthing is scanning or syncing right now is in use."""
        out = {}
        for f in self.folders():
            fp = to_host(str(f.get('path') or ''), self.path_map) if self.path_map else str(f.get('path') or '')
            hits = [p for p in paths if fp and within(p, fp)]
            if not hits:
                continue
            st = self.get_json('/rest/db/status?folder=' + urllib.parse.quote(str(f.get('id', ''))))
            if str((st or {}).get('state', '')) in ('scanning', 'syncing', 'sync-preparing'):
                for p in hits:
                    out[p] = f"Syncthing is {st['state']} “{str(f.get('label') or f.get('id'))[:60]}”"
        return out
