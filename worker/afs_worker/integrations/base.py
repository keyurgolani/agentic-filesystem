"""The integration model (INTEGRATIONS §1): a kind from manifests/integrations.json, an instance row from the
server, and a Client that talks to the service. Every answer is untrusted data: it can only add facts that
make plans more conservative (block, warn), never allow something."""
import json
import os
import posixpath

from . import http

_HERE = os.path.dirname(os.path.abspath(__file__))


def catalog():
    for d in (os.environ.get('AFS_MANIFESTS_DIR') or '', os.path.join(_HERE, '..', '..', '..', 'manifests'), '/app/manifests'):
        fp = os.path.join(d, 'integrations.json') if d else ''
        if fp and os.path.exists(fp):
            with open(fp, encoding='utf-8') as f:
                return json.load(f)['kinds']
    return {}


KINDS = catalog()


def within(p, root):
    root = root.rstrip('/') or '/'
    return p == root or p.startswith(root + '/') or root == '/'


def to_host(service_path, path_map):
    """A path as the service sees it (/downloads/x) -> the host path (/srv/downloads/x), or None."""
    if not service_path:
        return None
    sp = posixpath.normpath(service_path)
    best = None
    for m in path_map or []:
        s = (m.get('service') or '').rstrip('/') or '/'
        if sp == s or sp.startswith(s + '/'):
            if best is None or len(s) > len(best[0]):
                best = (s, m.get('host', '').rstrip('/'))
    if not best:
        return None
    rest = sp[len(best[0]):] if best[0] != '/' else sp
    return best[1] + rest if rest else best[1]


def to_service(host_path, path_map):
    best = None
    for m in path_map or []:
        h = (m.get('host') or '').rstrip('/')
        if h and (host_path == h or host_path.startswith(h + '/')):
            if best is None or len(h) > len(best[0]):
                best = (h, (m.get('service') or '').rstrip('/'))
    if not best:
        return None
    return best[1] + host_path[len(best[0]):]


class Client:
    """One instance of a kind. `inst`: the server's row (no key); `key`: the admin's key fields or None."""
    kind = 'base'
    health_path = None

    def __init__(self, inst, key=None):
        self.inst = inst
        self.id = inst['id']
        self.base = (inst.get('base_url') or '').rstrip('/')
        self.key = key or {}
        self.path_map = inst.get('path_map') or []
        self.spec = KINDS.get(inst['kind'], {})

    # ---- plumbing
    def headers(self):
        a = self.spec.get('auth') or {}
        k = self.key
        if a.get('kind') == 'header' and k.get('api_key'):
            return {a.get('header', 'X-Api-Key'): k['api_key']}
        if a.get('kind') == 'header' and k.get('token'):
            return {a.get('header', 'X-Api-Key'): k['token']}
        if a.get('kind') == 'bearer' and k.get('api_key'):
            return {'Authorization': 'Bearer ' + k['api_key']}
        if a.get('kind') == 'token' and k.get('token'):
            return {'Authorization': a.get('prefix', 'Token ') + k['token']}
        if a.get('kind') == 'token' and k.get('api_key'):
            return {'Authorization': a.get('prefix', 'Token ') + k['api_key']}
        if a.get('kind') == 'basic' and k.get('username'):
            return {'Authorization': http.basic(k['username'], k.get('password', ''))}
        if a.get('alt') == 'bearer' and k.get('api_key'):
            return {'Authorization': 'Bearer ' + k['api_key']}
        return {}

    @property
    def cloud(self):
        """A cloud service: it may reach only its vendor's own hosts (the catalog's `hosts`), over HTTPS."""
        return self.spec.get('where') == 'cloud'

    def offers_cap(self, cap):
        return any(p.get('cap') == cap for p in self.spec.get('provides') or [])

    def model_for(self, cap):
        """The model the admin chose for a capability (settings.models: {model: [caps]}), else the catalog's suggestion."""
        for m, caps in ((self.inst.get('settings') or {}).get('models') or {}).items():
            if cap in (caps or []):
                return m
        return ((self.spec.get('defaults') or {}).get('models') or {}).get(cap)

    def call(self, method, path, **kw):
        if not self.base:
            raise http.HttpError('no address yet (the network probe or the admin sets one)')
        h = {**self.headers(), **kw.pop('headers', {})}
        if self.cloud:
            kw.setdefault('hosts', self.spec.get('hosts') or ['-'])
            kw.setdefault('rate', float(self.spec.get('rate') or 5.0))
        return http.request(method, self.base + path, inst=self.id, headers=h, **kw)

    def get_json(self, path, **kw):
        return self.call('GET', path, **kw).json()

    # ---- the protocol
    def health(self):
        """{ok, status, version?, error?}. GET only, no side effects."""
        hp = (self.spec.get('health') or {}).get('path') or self.health_path
        if not hp:
            return {'ok': True}
        expect = (self.spec.get('health') or {}).get('expect') or [200]
        try:
            r = self.call('GET', hp, ok=tuple(expect), timeout=3.0)
        except http.HttpError as e:
            return {'ok': False, 'status': e.status, 'error': str(e)[:200]}
        return {'ok': True, 'status': r.status, **self.version_of(r)}

    def version_of(self, r):
        return {}

    def owned_roots(self):
        """[{host_path, label, accept_new}] the service manages (already mapped to host paths)."""
        return []

    def in_use(self, paths):
        """{path: reason} for the paths the service is using right now. Raise when it can't be asked."""
        return {}

    def facts(self, cap, paths):
        return {}

    def offers(self):
        return []

    def act(self, action, args):
        raise http.HttpError(f'{self.kind} has no write action {action}')
