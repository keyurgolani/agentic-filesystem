"""Where a file already lives elsewhere (WP27 Immich, WP28 Paperless-ngx): "already in Immich" and "already
in Paperless" badges by checksum, Immich's people names (only with the face-licence notice acknowledged),
and Paperless send_to (an opt-in write, run only from an approved action plan).

An external copy is never the kept copy (Q27): these facts are badges and never satisfy a keeper invariant.
Immich: POST /api/search/metadata {checksum} needs only asset.read; bulk-upload-check (asset.upload) is never
called. Paperless: GET /api/documents/?checksum__iexact= with SHA-256 (current releases) or MD5 (older)."""
import base64
import hashlib
import os
import time
import urllib.parse

from .. import paths
from . import http
from .ai import multipart
from .base import Client

NEVER = ('/api/assets/bulk-upload-check', '/api/asset/bulk-upload-check')


def file_hashes(host_path, want=('sha1', 'sha256', 'md5')):
    hs = {k: hashlib.new(k) for k in want}
    with open(paths.to_fs(host_path), 'rb') as f:
        for chunk in iter(lambda: f.read(1 << 20), b''):
            for h in hs.values():
                h.update(chunk)
    return {k: h.hexdigest() for k, h in hs.items()}


class Immich(Client):
    kind = 'immich'

    def call(self, method, path, **kw):
        if any(path.startswith(n) for n in NEVER):
            raise http.HttpError('bulk-upload-check needs asset.upload; the app never calls it')
        return super().call(method, path, **kw)

    def find_sha1(self, sha1_hex):
        """The Immich asset with this SHA-1 ({id, name}) or None. Immich stores the checksum base64-encoded."""
        b64 = base64.b64encode(bytes.fromhex(sha1_hex)).decode()
        d = self.call('POST', '/api/search/metadata', body={'checksum': b64, 'size': 1}, ok=(200,)).json()
        items = ((d or {}).get('assets') or {}).get('items') or []
        if not items:
            return None
        a = items[0]
        return {'id': str(a.get('id', ''))[:64], 'name': str(a.get('originalFileName', ''))[:200]}

    def already_in(self, sha1s):
        out = {}
        for s in list(sha1s)[:100]:
            try:
                hit = self.find_sha1(s)
            except http.HttpError:
                raise
            if hit:
                out[s] = {'in': 'Immich', 'asset': hit['id'], 'label': f"Already in Immich ({hit['name']})" if hit['name'] else 'Already in Immich'}
        return out

    def people(self, asset_id):
        """Names Immich knows for an asset's faces (needs person.read; only when names are opted in)."""
        st = self.inst.get('settings') or {}
        if not (st.get('names') and st.get('faces_ack')):
            raise http.HttpError('Immich names are off: enable them on the card (with the face-licence notice)')
        d = self.get_json('/api/assets/' + urllib.parse.quote(asset_id))
        return [str(p.get('name'))[:80] for p in (d or {}).get('people') or [] if isinstance(p, dict) and p.get('name')][:20]


    def place(self, asset_id):
        """Immich's reverse-geocoded place for an asset ({city, state, country}), or None (needs asset.read)."""
        d = self.get_json('/api/assets/' + urllib.parse.quote(asset_id))
        ex = (d or {}).get('exifInfo') or {}
        if not ex.get('city'):
            return None
        return {'city': str(ex['city'])[:80], 'state': str(ex.get('state') or '')[:80] or None, 'country': str(ex.get('country') or '')[:80] or None}


class Paperless(Client):
    kind = 'paperless'

    def health(self):
        h = super().health()
        if not h.get('ok') and h.get('status') == 400:
            h['error'] = ('Paperless refused the host name in this address (its PAPERLESS_ALLOWED_HOSTS / PAPERLESS_URL): '
                          'add this address there, or edit the integration to an address Paperless accepts')
        return h

    def _lookup(self, hex_):
        d = self.get_json('/api/documents/?' + urllib.parse.urlencode({'checksum__iexact': hex_, 'page_size': 1}), ok=(200,))
        res = (d or {}).get('results') or []
        if res:
            r = res[0]
            return {'id': r.get('id'), 'title': str(r.get('title', ''))[:200]}
        return None

    def find(self, sha256_hex, md5_hex=None):
        """The document with this checksum, trying the hash the instance uses: SHA-256, then MD5 (older releases)."""
        order = [sha256_hex, md5_hex] if (self.inst.get('settings') or {}).get('hash') != 'md5' else [md5_hex, sha256_hex]
        for h in [x for x in order if x]:
            hit = self._lookup(h)
            if hit:
                hit['hash'] = 'sha256' if len(h) == 64 else 'md5'
                return hit
        return None

    def already_in_paths(self, host_paths):
        out = {}
        for p in list(host_paths)[:100]:
            if paths.content_protected(p):
                continue
            hs = file_hashes(p, ('sha256', 'md5'))
            hit = self.find(hs['sha256'], hs['md5'])
            if hit:
                out[p] = {'in': 'Paperless', 'document': hit['id'], 'hash': hit['hash'], 'label': f"Already in Paperless (“{hit['title']}”)"}
        return out

    def act(self, action, args):
        if action != 'send_to':
            return super().act(action, args)
        if 'send_to' not in (self.inst.get('write_actions') or []):
            raise http.HttpError('send_to is not opted in for this Paperless (Settings -> Integrations)')
        p = args['path']
        if paths.content_protected(p):
            raise http.HttpError('this file is protected: its content is never sent')
        with open(paths.to_fs(p), 'rb') as f:
            data = f.read(64 * 1024 * 1024 + 1)
        if len(data) > 64 * 1024 * 1024:
            raise http.HttpError('larger than 64 MB: not sent')
        if args.get('sha1') and hashlib.sha1(data).hexdigest() != args['sha1']:
            raise http.HttpError('the file changed since the plan was made')
        body, ctype = multipart({}, 'document', os.path.basename(p), data)
        r = self.call('POST', '/api/documents/post_document/', body=body, headers={'content-type': ctype}, timeout=30.0, ok=(200,))
        task = r.text.strip().strip('"')[:80]
        sha256 = hashlib.sha256(data).hexdigest()
        md5 = hashlib.md5(data).hexdigest()
        hit = None
        for _ in range(int(args.get('confirm_tries', 20))):
            hit = self.find(sha256, md5)
            if hit:
                break
            time.sleep(float(args.get('confirm_wait', 3)))
        return {'ok': True, 'task': task, 'archived': bool(hit), 'document': hit['id'] if hit else None}
