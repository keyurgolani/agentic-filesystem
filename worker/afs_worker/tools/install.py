"""The installer: downloads one pinned manifest entry into data/models or data/tools, only for an
install request the admin approved in the app (stdlib only).

    python -m afs_worker.tools.install run [ENTRY]     install every approved request (or one entry's)
    python -m afs_worker.tools.install serve           the always-on installer service (decision 6)
    python -m afs_worker.tools.install remove-pending  remove what the admin asked to remove
    python -m afs_worker.tools.install verify ENTRY    re-hash an installed entry

It runs as the always-on `installer-service` (compose profile `installer`, on by default): it picks up
the installs an admin's click handed to it in the app (a new Install, or Install now on a request approved
earlier; an older approval is never started on its own), claims each one (so the host applier's runner, the other way
to run it, never runs the same one), reports bytes, percent, speed and time left, and retries a failed
download three times. It reaches only the pinned download hosts (manifests: allowed hosts; every redirect
is checked too). The one-shot `installer` service (profile `tools`) runs the same code once. It is the
only service that writes data/models and data/tools, and the only one meant to reach the internet. Rules:
- the consent comes from the server (GET /api/v1/internal/installs?state=approved) and must name
  the hash of this exact manifest entry; a changed manifest needs a new consent;
- every file is fetched from its pinned URL over HTTPS, following redirects only to the allowed
  hosts, refused when it grows past size x 1.01 or its sha256 differs;
- a verified copy in AFS_DOWNLOAD_CACHE (by-sha256/<hash>) is used instead of the network, and a
  new download is added to that cache when it is writable;
- everything lands in a .partial folder first and moves into place only when every file is
  verified, so a failure leaves nothing behind; a `current` link then points at the new version;
- the receipt (receipt.json) records the URLs, hashes, sizes, the consent id and the source.
"""
import datetime as dt
import hashlib
import json
import os
import secrets
import shutil
import sys
import tarfile
import time
import urllib.error
import urllib.parse
import urllib.request

from . import manifests as M

CHUNK = 1 << 20


class InstallError(RuntimeError):
    pass


class ChecksumChanged(InstallError):
    """A republished data file (GeoNames republishes its city list every day) no longer matches the pinned copy. The
    download is kept (by its sha256) and the admin is asked to approve that exact file; nothing is installed until then."""

    def __init__(self, sha256, size, last_modified=None, url=None):
        super().__init__(f'the source published a new file (sha256 {sha256[:16]}…, {size} bytes): approve this exact file in the app')
        self.observed = {'sha256': sha256, 'size': size, 'last_modified': last_modified, 'url': url}


def models_dir():
    return os.environ.get('AFS_MODELS_DIR', '/data/models')


def tools_dir():
    return os.environ.get('AFS_TOOLS_DIR', '/data/tools')


def cache_dir():
    return os.environ.get('AFS_DOWNLOAD_CACHE') or None


# ------------------------------------------------------------------ fetching

class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def _open(url, allowed, allow_http_loopback=False, timeout=60, max_hops=8):
    """Open a URL, following redirects by hand: every hop must be https on an allowed host."""
    opener = urllib.request.build_opener(_NoRedirect)
    for _ in range(max_hops):
        u = urllib.parse.urlparse(url)
        host = (u.hostname or '').lower()
        loop = host in ('127.0.0.1', 'localhost', '::1')
        if u.scheme != 'https' and not (allow_http_loopback and loop and u.scheme == 'http'):
            raise InstallError(f'refused: {u.scheme}:// is not allowed ({host})')
        if not any(host == h or host.endswith('.' + h) for h in allowed):
            raise InstallError(f'refused: {host} is not an allowed download host')
        req = urllib.request.Request(url, headers={'User-Agent': 'agentic-filesystem-installer'})
        try:
            return opener.open(req, timeout=timeout)
        except urllib.error.HTTPError as e:
            loc = e.headers.get('Location')
            e.close()
            if e.code in (301, 302, 303, 307, 308) and loc:
                url = urllib.parse.urljoin(url, loc)
                continue
            raise InstallError(f'download failed: HTTP {e.code} from {host}')
        except urllib.error.URLError as e:
            raise InstallError(f'download failed: {e.reason}')
    raise InstallError('too many redirects')


def _hash_file(fp):
    h = hashlib.sha256()
    with open(fp, 'rb') as f:
        while True:
            b = f.read(CHUNK)
            if not b:
                break
            h.update(b)
    return h.hexdigest()


def _observed_dir():
    """Where a republished file waits for the admin's approval when the cache is read-only (by its sha256)."""
    return os.path.join(tools_dir(), '.observed')


def _keep_dirs():
    return ([os.path.join(cache_dir(), 'by-sha256')] if cache_dir() else []) + [_observed_dir()]


def _kept(sha256, size):
    """A verified copy of sha256: the download cache, or a republished file kept for approval. Or None."""
    for d in _keep_dirs():
        fp = os.path.join(d, sha256)
        if os.path.isfile(fp) and (not size or os.path.getsize(fp) == size) and _hash_file(fp) == sha256:
            return fp
    return None


def _keep(path, sha256):
    """Keep a verified download by its sha256 (the cache when writable, else the approval folder)."""
    for d in _keep_dirs():
        try:
            os.makedirs(d, exist_ok=True)
            tmp = os.path.join(d, f'.{sha256}.{secrets.token_hex(4)}')
            shutil.copyfile(path, tmp)
            os.replace(tmp, os.path.join(d, sha256))
            return True
        except OSError:
            continue
    return False


def fetch(url, dest, size, sha256, allowed, progress=None, allow_http_loopback=False, republished=False):
    """Download url into dest, verified. Returns 'cache' or 'network'. Leaves no file on failure.
    republished: the source replaces this file regularly (GeoNames, daily). A download that differs from the pin is not
    an attack signal on its own there, but it is not trusted either: it is kept by its sha256 and ChecksumChanged asks the
    admin to approve that exact file (the install request then carries the approved sha256 and size)."""
    cached = _kept(sha256, size)
    if cached:
        shutil.copyfile(cached, dest)
        if _hash_file(dest) != sha256:
            os.unlink(dest)
            raise InstallError('the cached copy changed while copying')
        return 'cache'
    cap = (int(size * 1.5) + 1 if republished else int(size * 1.01) + 1) if size else None
    last_modified = None
    h = hashlib.sha256()
    n = 0
    try:
        r = _open(url, allowed, allow_http_loopback=allow_http_loopback)
        last_modified = r.headers.get('Last-Modified') if hasattr(r, 'headers') else None
        with r, open(dest, 'wb') as f:
            while True:
                b = r.read(CHUNK)
                if not b:
                    break
                n += len(b)
                if cap and n > cap:
                    raise InstallError(f'refused: larger than the pinned size ({size} bytes)')
                h.update(b)
                f.write(b)
                if progress:
                    progress(n)
        got = h.hexdigest()
        if republished and got != sha256:
            _keep(dest, got)
            raise ChecksumChanged(got, n, last_modified, url)
        if size and n != size:
            raise InstallError(f'refused: got {n} bytes, the manifest pins {size}')
        if got != sha256:
            raise InstallError(f'refused: sha256 mismatch (got {got[:16]}…, pinned {sha256[:16]}…)')
    except BaseException:
        try:
            os.unlink(dest)
        except OSError:
            pass
        raise
    if cache_dir():
        try:
            d = os.path.join(cache_dir(), 'by-sha256')
            os.makedirs(d, exist_ok=True)
            tmp = os.path.join(d, f'.{sha256}.{secrets.token_hex(4)}')
            shutil.copyfile(dest, tmp)
            os.replace(tmp, os.path.join(d, sha256))
        except OSError:
            pass   # a read-only cache: fine
    return 'network'


# ------------------------------------------------------------------ installing

def _partial(base):
    p = os.path.join(base, f'.partial-{secrets.token_hex(6)}')
    os.makedirs(p, mode=0o755)
    return p


def _flip_current(entry_dir, version):
    link = os.path.join(entry_dir, 'current')
    tmp = os.path.join(entry_dir, f'.current-{secrets.token_hex(4)}')
    os.symlink(version, tmp)
    os.replace(tmp, link)


def _receipt(kind, entry, files, consent_id, sources):
    return {'kind': kind, 'id': entry['id'], 'version': entry.get('revision') or entry.get('version'),
            'entry_sha256': M.entry_sha256(entry), 'consent_id': consent_id, 'files': files,
            'source': 'cache' if sources and all(s == 'cache' for s in sources) else 'network',
            'installed_at': dt.datetime.now(dt.timezone.utc).isoformat(timespec='seconds'),
            'licence': entry.get('licence')}


def install_model(entry, consent_id, allowed=None, progress=None, allow_http_loopback=False, url_for=None):
    base = models_dir()
    os.makedirs(base, exist_ok=True)
    allowed = allowed or M.allowed_hosts()
    rev = entry['revision']
    final = os.path.join(base, entry['id'], rev)
    if os.path.isfile(os.path.join(final, 'receipt.json')):
        return json.load(open(os.path.join(final, 'receipt.json')))
    part = _partial(base)
    try:
        files, sources, done = [], [], 0
        total = sum(f['size'] for f in entry['files'])
        for f in entry['files']:
            rel = os.path.normpath(f['path'])
            if rel.startswith('..') or os.path.isabs(rel):
                raise InstallError(f'refused: bad path in the manifest: {f["path"]}')
            dest = os.path.join(part, rel)
            os.makedirs(os.path.dirname(dest), exist_ok=True)
            url = (url_for or M.hf_url)(entry, f)
            src = fetch(url, dest, f['size'], f['sha256'], allowed, allow_http_loopback=allow_http_loopback,
                        progress=(lambda n, d=done: progress(d + n, total)) if progress else None)
            sources.append(src)
            done += f['size']
            files.append({'path': f['path'], 'url': url, 'size': f['size'], 'sha256': f['sha256'], 'source': src})
        rec = _receipt('model', entry, files, consent_id, sources)
        with open(os.path.join(part, 'receipt.json'), 'w') as fh:
            json.dump(rec, fh, indent=1)
        os.makedirs(os.path.dirname(final), exist_ok=True)
        os.replace(part, final)
        _flip_current(os.path.dirname(final), rev)
        return rec
    except BaseException:
        shutil.rmtree(part, ignore_errors=True)
        raise


def _safe_extract(archive, dest, strip):
    with tarfile.open(archive, 'r:*') as t:
        members = []
        for m in t.getmembers():
            parts = m.name.split('/')[strip:]
            if not parts or not parts[0]:
                continue
            m.name = '/'.join(parts)
            if m.islnk() or m.issym():
                # links only inside the tree (the data filter checks this too)
                target = os.path.normpath(os.path.join(os.path.dirname(m.name), m.linkname))
                if target.startswith('..') or os.path.isabs(m.linkname):
                    raise InstallError(f'refused: a link leaves the archive: {m.name}')
            members.append(m)
        t.extractall(dest, members=members, filter='data')


def _safe_unzip(archive, dest, names):
    """Extract only the named members of a zip (a data download, e.g. the GeoNames list), flat into dest."""
    import zipfile
    with zipfile.ZipFile(archive) as z:
        have = {i.filename: i for i in z.infolist()}
        for n in names:
            if '/' in n or '\\' in n or n.startswith('.'):
                raise InstallError(f'refused: bad file name in the manifest: {n}')
            info = have.get(n)
            if info is None or info.is_dir():
                raise InstallError(f'refused: the archive has no {n}')
            with z.open(info) as src, open(os.path.join(dest, n), 'wb') as out:
                shutil.copyfileobj(src, out, CHUNK)


def install_tool(entry, consent_id, allowed=None, plat=None, progress=None, allow_http_loopback=False, accept=None):
    """accept: {sha256, size} the admin approved for a republished entry (the file changed since the pin)."""
    base = tools_dir()
    os.makedirs(base, exist_ok=True)
    allowed = allowed or M.allowed_hosts()
    plat = plat or M.this_platform()
    p = (entry.get('platforms') or {}).get(plat)
    if not p:
        raise InstallError(f'{entry["id"]} has no build for {plat}')
    pinned = p['sha256']
    if accept and entry.get('republished') and accept.get('sha256'):
        p = dict(p, sha256=accept['sha256'], size=accept.get('size') or 0)
    ver = entry['version'] if p['sha256'] == pinned else f"{entry['version']}+{p['sha256'][:8]}"
    final = os.path.join(base, entry['id'], ver)
    if os.path.isfile(os.path.join(final, 'receipt.json')):
        return json.load(open(os.path.join(final, 'receipt.json')))
    part = _partial(base)
    try:
        archive = os.path.join(part, '.archive')
        src = fetch(p['url'], archive, p['size'], p['sha256'], allowed, allow_http_loopback=allow_http_loopback,
                    progress=(lambda n: progress(n, p['size'])) if progress else None, republished=bool(entry.get('republished')))
        spec = entry.get('install') or {}
        root = os.path.join(part, 'tree')
        os.makedirs(root)
        if spec.get('type') == 'zip':
            _safe_unzip(archive, root, spec.get('files') or [])
        else:
            _safe_extract(archive, root, int(spec.get('strip', 0)))
        os.unlink(archive)
        for b in spec.get('bins') or []:
            fp = os.path.join(root, b)
            if not os.path.isfile(fp):
                raise InstallError(f'refused: the archive has no {b}')
            os.chmod(fp, 0o755)
        rec = _receipt('tool', entry, [{'path': os.path.basename(p['url']), 'url': p['url'], 'size': p['size'],
                                         'sha256': p['sha256'], 'source': src}], consent_id, [src])
        rec['platform'] = plat
        if p['sha256'] != pinned:
            # A republished file the admin approved by its exact checksum (trust on first use, by the admin).
            rec['pinned_sha256'] = pinned
            rec['approved_sha256'] = p['sha256']
        rec['bins'] = spec.get('bins') or []
        with open(os.path.join(root, 'receipt.json'), 'w') as fh:
            json.dump(rec, fh, indent=1)
        os.makedirs(os.path.dirname(final), exist_ok=True)
        os.replace(root, final)
        shutil.rmtree(part, ignore_errors=True)
        _flip_current(os.path.dirname(final), ver)
        bindir = os.path.join(base, 'bin')
        os.makedirs(bindir, exist_ok=True)
        for b in rec['bins']:
            link = os.path.join(bindir, os.path.basename(b))
            tmp = link + f'.{secrets.token_hex(3)}'
            os.symlink(os.path.join('..', entry['id'], 'current', b), tmp)
            os.replace(tmp, link)
        return rec
    except BaseException:
        shutil.rmtree(part, ignore_errors=True)
        raise


def remove(kind, entry_id):
    """Delete an installed entry (every version) and its bin links. Returns what was removed."""
    base = models_dir() if kind == 'model' else tools_dir()
    d = os.path.join(base, entry_id)
    removed = []
    if kind == 'tool':
        bindir = os.path.join(base, 'bin')
        try:
            for n in os.listdir(bindir):
                lp = os.path.join(bindir, n)
                if os.path.islink(lp) and os.readlink(lp).startswith(os.path.join('..', entry_id) + '/'):
                    os.unlink(lp)
                    removed.append(lp)
        except OSError:
            pass
    if os.path.isdir(d):
        shutil.rmtree(d)
        removed.append(d)
    return removed


def installed(kind=None):
    """Receipts of what is installed: {id: receipt} (the `current` version)."""
    out = {}
    for k, base in (('model', models_dir()), ('tool', tools_dir())):
        if kind and k != kind:
            continue
        try:
            names = os.listdir(base)
        except OSError:
            continue
        for n in names:
            fp = os.path.join(base, n, 'current', 'receipt.json')
            try:
                with open(fp) as f:
                    out[n] = json.load(f)
            except (OSError, ValueError):
                continue
    return out


def verify(entry_id):
    kind, entry = M.find(entry_id)
    if not entry:
        raise InstallError(f'unknown entry {entry_id}')
    rec = installed(kind).get(entry_id)
    if not rec:
        raise InstallError(f'{entry_id} is not installed')
    base = os.path.join(models_dir() if kind == 'model' else tools_dir(), entry_id, 'current')
    bad = []
    if kind == 'model':
        for f in entry['files']:
            if _hash_file(os.path.join(base, f['path'])) != f['sha256']:
                bad.append(f['path'])
    return {'id': entry_id, 'ok': not bad, 'bad': bad, 'entry_matches': rec.get('entry_sha256') == M.entry_sha256(entry)}


# ------------------------------------------------------------------ the one-shot service

def _client():
    from .. import web
    return web


def _install_one(web, r, log, retries=0, sleep=time.sleep, find=None):
    """Install one approved request and report it. Returns True when it installed. A failed download is tried
    again `retries` times (2 s, 5 s, 15 s apart); a refusal (a checksum, a size, a host) is never retried."""
    kind, entry = (find or M.find)(r['entry_id'])
    rid = r['id']
    if not entry or kind != r['kind']:
        web.post(f'/api/v1/internal/installs/{rid}/state', {'state': 'failed', 'error': 'not in this manifest'})
        return False
    if M.entry_sha256(entry) != r['entry_sha256']:
        web.post(f'/api/v1/internal/installs/{rid}/state',
                 {'state': 'failed', 'error': 'the manifest entry changed since the consent; ask again'})
        return False
    web.post(f'/api/v1/internal/installs/{rid}/state', {'state': 'installing', 'progress': 0})
    t0 = [time.time()]
    last = [0.0, -1]

    def progress(n, total):
        now = time.time()
        pct = int(100 * n / total) if total else 0
        if pct == last[1] and now - last[0] < 1.0:
            return
        last[0], last[1] = now, pct
        el = max(0.001, now - t0[0])
        rate = n / el
        body = {'state': 'installing', 'progress': min(99, pct), 'bytes': n, 'total': total, 'rate': round(rate),
                'eta_s': round((total - n) / rate) if rate > 0 and total else None}
        try:
            web.post(f'/api/v1/internal/installs/{rid}/state', body)
        except Exception:
            pass
    delays = [2, 5, 15][:retries]
    for attempt in range(len(delays) + 1):
        try:
            log(f"installing {entry['id']} ({kind}, {M.download_size(kind, entry) / 1e6:.0f} MB)" + (f', try {attempt + 1}' if attempt else ''))
            t0[0] = time.time()
            if kind == 'model':
                rec = install_model(entry, r['consent_id'], progress=progress)
            else:
                rec = install_tool(entry, r['consent_id'], progress=progress, **({'accept': r['accept']} if r.get('accept') else {}))
            web.post(f'/api/v1/internal/installs/{rid}/state', {'state': 'done', 'receipt': rec})
            log(f"installed {entry['id']} from {rec['source']}")
            return True
        except ChecksumChanged as e:
            # Not a failure and not a retry: the admin decides on this exact file (the app shows its checksum and date).
            web.post(f'/api/v1/internal/installs/{rid}/state', {'state': 'needs_checksum', 'observed': e.observed})
            log(f"{entry['id']}: {e}")
            return False
        except Exception as e:
            transient = isinstance(e, InstallError) and str(e).startswith('download failed') or isinstance(e, (OSError, urllib.error.URLError)) and not isinstance(e, InstallError)
            if transient and attempt < len(delays):
                log(f"failed {entry['id']}: {e}; trying again in {delays[attempt]} s")
                try:
                    web.post(f'/api/v1/internal/installs/{rid}/state', {'state': 'installing', 'progress': max(0, last[1]), 'note': f'retrying: {str(e)[:200]}'})
                except Exception:
                    pass
                sleep(delays[attempt])
                continue
            web.post(f'/api/v1/internal/installs/{rid}/state', {'state': 'failed', 'error': str(e)[:500]})
            log(f"failed {entry['id']}: {e}")
            return False
    return False


def run(only=None, client=None, log=print):
    """Install every approved request (or only `only`). Returns the number that failed."""
    web = client or _client()
    reqs = web.get('/api/v1/internal/installs?state=approved').get('installs') or []
    if only:
        reqs = [r for r in reqs if r['entry_id'] == only]
        if not reqs:
            log(f'no approved install request for {only}: approve it in the app (Settings -> Tools) first')
            return 1
    failed = 0
    for r in reqs:
        # Claim it, so the installer service never runs the same request (an older server has no claim: go on).
        try:
            web.post(f"/api/v1/internal/installs/{r['id']}/claim", {'runner': 'applier'})
        except urllib.error.HTTPError as e:
            if e.code != 404:
                log(f"{r['entry_id']}: another installer has it ({e.code})")
                continue
        except Exception:
            pass
        failed += 0 if _install_one(web, r, log) else 1
    return failed


def serve(client=None, log=print, poll=3.0, once=False, sleep=time.sleep, find=None):
    """The always-on installer: say it is alive, claim each approved request (another runner may have taken it),
    install it with progress and retries, run the removals the admin asked for; again every `poll` seconds."""
    web = client or _client()
    log('installer service: started; downloads only from ' + ', '.join(sorted(M.allowed_hosts())) +
        (f'; cache {cache_dir()}' if cache_dir() else ''))
    while True:
        try:
            web.post('/api/v1/internal/installer/heartbeat', {'pid': os.getpid(), 'cache': bool(cache_dir())})
            # Only requests an admin's click handed to the service (a new Install, or Install now): an approval made
            # before is never started on its own.
            for r in web.get('/api/v1/internal/installs?state=approved&handoff=1').get('installs') or []:
                try:
                    web.post(f"/api/v1/internal/installs/{r['id']}/claim", {'runner': 'service'})
                except Exception:
                    continue   # the host applier's runner (or another installer) has it
                _install_one(web, r, log, retries=3, sleep=sleep, find=find)
            if web.get('/api/v1/internal/installs?state=remove').get('installs'):
                remove_pending(client=web, log=log)
        except Exception as e:
            log(f'installer service: {e}')
        if once:
            return
        sleep(poll)


def remove_pending(client=None, log=print):
    web = client or _client()
    reqs = web.get('/api/v1/internal/installs?state=remove').get('installs') or []
    for r in reqs:
        gone = remove(r['kind'], r['entry_id'])
        web.post(f"/api/v1/internal/installs/{r['id']}/state", {'state': 'removed', 'removed': gone})
        log(f"removed {r['entry_id']}: {len(gone)} paths")
    return 0


def main(argv):
    cmd = argv[0] if argv else 'run'
    if cmd == 'run':
        failed = run(argv[1] if len(argv) > 1 else None)
        remove_pending()
        return 1 if failed else 0
    if cmd == 'serve':
        serve()
        return 0
    if cmd == 'remove-pending':
        return remove_pending()
    if cmd == 'verify' and len(argv) > 1:
        r = verify(argv[1])
        print(json.dumps(r))
        return 0 if r['ok'] else 1
    if cmd == 'list':
        print(json.dumps(installed(), indent=1))
        return 0
    print(__doc__, file=sys.stderr)
    return 2


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
