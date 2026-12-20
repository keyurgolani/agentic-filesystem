"""The one HTTP client integrations use (INTEGRATIONS §5).

- LAN only: the host must be loopback, RFC1918, link-local, .local/.lan/.home.arpa/.internal,
  host.docker.internal or a single-label Docker service name, unless integrations.allow_remote (env only).
  A cloud kind (manifests/integrations.json `where: cloud`) may reach only its own vendor's hosts (`hosts`), over
  HTTPS, and only once an admin enabled that connection in the app.
- Redirects are never followed to another address (each hop is checked again; at most 3).
- Responses are capped (1 MB by default) and parsed as JSON only when asked; callers treat every field
  as untrusted data.
- Per instance: a token bucket (5 req/s), a 3 s timeout (30 s for uploads), a circuit breaker after 3
  failures (open for 60 s).
- Logs say only method, host, path template, status and duration: never headers, keys or bodies.
"""
import base64
import ipaddress
import json
import re
import threading
import time
import urllib.error
import urllib.parse
import urllib.request

from .. import config

MAX_BYTES = 1 << 20
_lock = threading.Lock()
_buckets = {}    # instance id -> [tokens, last]
_breakers = {}   # instance id -> [failures, open_until]
LOG = []         # the last 200 calls (tests and `afs integrations log`): {method, host, path, status, ms}


class HttpError(Exception):
    def __init__(self, message, status=None):
        super().__init__(message)
        self.status = status


def allow_remote():
    return bool(getattr(config, 'INTEGRATIONS_ALLOW_REMOTE', False))


def lan_host(host):
    h = (host or '').strip('[]').lower()
    if not h:
        return False
    if h in ('localhost', 'host.docker.internal') or re.match(r'^[a-z0-9][a-z0-9_-]*$', h):
        return True
    if re.search(r'\.(local|lan|home\.arpa|internal)$', h):
        return True
    try:
        ip = ipaddress.ip_address(h)
    except ValueError:
        return False
    return ip.is_private or ip.is_loopback or ip.is_link_local


def host_in(host, hosts):
    """Whether a host is one of a cloud kind's own hosts ('api.openai.com', or '*.openai.azure.com' for a subdomain)."""
    h = (host or '').strip('[]').lower().rstrip('.')
    for pat in hosts or ():
        p = str(pat).lower()
        if p.startswith('*.') and h.endswith(p[1:]) and len(h) > len(p) - 1:
            return True
        if h == p:
            return True
    return False


def check_url(url, hosts=None):
    """The parsed URL when it may be called: on the LAN, or (a cloud kind) HTTPS to one of its own `hosts`."""
    u = urllib.parse.urlsplit(url)
    if u.scheme not in ('http', 'https') or u.username or u.password:
        raise HttpError('only plain http(s) addresses without credentials in them')
    if hosts:
        if u.scheme != 'https' or not host_in(u.hostname, hosts):
            raise HttpError(f'{u.hostname} is not one of this service\'s own addresses (HTTPS only)')
        return u
    if not allow_remote() and not lan_host(u.hostname):
        raise HttpError(f'{u.hostname} is not on this machine or the local network (integrations.allow_remote is off)')
    return u


def _template(path):
    """/api/v2/torrents/files?hash=abc -> /api/v2/torrents/files (numbers and hashes become {x})."""
    p = urllib.parse.urlsplit(path).path
    return re.sub(r'/([0-9a-f]{16,}|\d+)(?=/|$)', '/{x}', p)


def _record(method, host, path, status, t0):
    LOG.append({'method': method, 'host': host, 'path': _template(path), 'status': status, 'ms': int((time.time() - t0) * 1000), 'at': int(time.time())})
    del LOG[:-200]


def _take(inst, rate=5.0):
    with _lock:
        b = _buckets.setdefault(inst, [rate, time.time()])
        now = time.time()
        b[0] = min(rate, b[0] + (now - b[1]) * rate)
        b[1] = now
        if b[0] < 1:
            wait = (1 - b[0]) / rate
        else:
            wait = 0
            b[0] -= 1
    if wait:
        time.sleep(wait)
        with _lock:
            _buckets[inst][0] = max(0.0, _buckets[inst][0] - 1)


def breaker_open(inst):
    f = _breakers.get(inst)
    return bool(f and f[1] > time.time())


def _fail(inst):
    with _lock:
        f = _breakers.setdefault(inst, [0, 0])
        f[0] += 1
        if f[0] >= 3:
            f[1] = time.time() + 60


def _ok(inst):
    with _lock:
        _breakers.pop(inst, None)


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def _open(req, timeout, max_bytes):
    """One HTTP exchange: (status, body (at most max_bytes + 1), headers). Tests replace this; nothing else does."""
    op = urllib.request.build_opener(_NoRedirect)
    try:
        with op.open(req, timeout=timeout) as r:
            return r.status, r.read(max_bytes + 1), dict(r.headers)
    except urllib.error.HTTPError as e:
        try:
            raw = e.read(max_bytes + 1)
        except Exception:
            raw = b''
        return e.code, raw, dict(e.headers or {})


class Response:
    def __init__(self, status, body, headers):
        self.status, self.body, self.headers = status, body, {k.lower(): v for k, v in (headers or {}).items()}

    def json(self):
        try:
            return json.loads(self.body or b'null')
        except ValueError:
            raise HttpError('the service answered with something that is not JSON', self.status)

    @property
    def text(self):
        return (self.body or b'').decode('utf-8', 'replace')


def request(method, url, *, inst='probe', headers=None, body=None, timeout=3.0, max_bytes=MAX_BYTES, rate=5.0, ok=(200,), raise_status=True,
            hosts=None):
    """One call. Returns Response; raises HttpError (refused address, network error, a status not in `ok`).
    `hosts`: a cloud kind's own hosts; the address (and every redirect) must be HTTPS to one of them."""
    if breaker_open(inst):
        raise HttpError('the service failed 3 times in a row; waiting a minute before trying again')
    _take(inst, rate)
    hops = 0
    while True:
        u = check_url(url, hosts)
        data = body
        h = {'user-agent': 'agentic-filesystem/1', 'accept': 'application/json, */*;q=0.5', **(headers or {})}
        if isinstance(body, (dict, list)):
            data = json.dumps(body).encode()
            h.setdefault('content-type', 'application/json')
        req = urllib.request.Request(url, data=data, method=method, headers=h)
        t0 = time.time()
        try:
            status, raw, hdrs = _open(req, timeout, max_bytes)
        except (urllib.error.URLError, OSError, ValueError) as e:
            _record(method, u.hostname, u.path, None, t0)
            _fail(inst)
            raise HttpError(f'cannot reach {u.hostname}:{u.port or ""} ({_reason(e)})')
        _record(method, u.hostname, u.path, status, t0)
        hdrs = {k.title() if k.lower() == 'location' else k: v for k, v in (hdrs or {}).items()}
        if status in (301, 302, 303, 307, 308) and 'Location' in hdrs and hops < 3 and method == 'GET':
            nxt = urllib.parse.urljoin(url, hdrs['Location'])
            check_url(nxt, hosts)   # never off the LAN (or off the vendor's own hosts)
            url, hops = nxt, hops + 1
            continue
        if len(raw) > max_bytes:
            _fail(inst)
            raise HttpError(f'the answer is larger than {max_bytes // 1024} KB; refused', status)
        if raise_status and status not in ok:
            if status >= 500:
                _fail(inst)
            raise HttpError(f'HTTP {status}', status)
        _ok(inst)
        return Response(status, raw, hdrs)


def _reason(e):
    """A network error in words, without the address's query (a key may be there): never the full URL."""
    r = str(getattr(e, 'reason', e))
    return re.sub(r'\?\S*', '', r)[:160]


def basic(user, password):
    return 'Basic ' + base64.b64encode(f'{user}:{password}'.encode()).decode()


def get_json(url, **kw):
    return request('GET', url, **kw).json()
