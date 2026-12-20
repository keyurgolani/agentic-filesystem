"""Calls from the worker to the web server's internal API (authenticated with the worker token)."""
import json
import urllib.request

from . import config

WEB_URL = config.WEB_URL


def _token():
    with open(config.TOKEN_FILE) as f:
        return f.read().strip()


def post(path, body, ctype='application/json'):
    data = body if isinstance(body, bytes) else json.dumps(body).encode()
    req = urllib.request.Request(WEB_URL + path, data=data, method='POST', headers={'content-type': ctype, 'x-afs-token': _token()})
    with urllib.request.urlopen(req, timeout=60) as r:
        return json.loads(r.read() or b'{}')


def get(path, timeout=15):
    req = urllib.request.Request(WEB_URL + path, method='GET', headers={'x-afs-token': _token()})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.loads(r.read() or b'{}')
