"""The host scan (INTEGRATIONS §2): what runs on this machine that the app could use or must protect.

Runs on the host with the admin's own rights (`afs integrations scan`, or daily from `afs-apply serve`),
read-only:
- Docker: `docker ps` and `docker inspect` (image, name, ports, networks, bind mounts with rw);
- native services: `snap list`, `systemctl [--user] list-units --type=service`, `command -v` for a few
  binaries, `launchctl list` on macOS;
- known config paths: existence only (never read: they can hold keys);
- localhost ports: one GET each, 1 s timeout, no auth headers, no redirects;
- agent tools (manifests/agents.json): the binary's path, `--version`, its config folders by existence only, and
  whether it is signed in, from the tool's own status command where it has one that prints no secret
  (`claude auth status`, `codex login status`, `opencode auth list`); only a yes/no, the sign-in method and
  provider names are kept, never the output.
It never reads a file's content, never sends a credential, and never changes anything. The report goes to
the server, which records every finding as `found`; only the admin enables one in the app.

Stdlib only (shared with the applier service and the worker's probes).
"""
import json
import os
import platform
import re
import shutil
import socket
import subprocess
import sys
import time
import urllib.error
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
REPORT_VERSION = 1
BINARIES = ('syncthing', 'restic', 'borg', 'kopia', 'plocate', 'beet', 'calibredb', 'mdfind', 'recollq', 'zfs', 'btrfs', 'snapper',
            'ollama', 'avahi-browse', 'dns-sd')
# Existence only: these hold keys or private settings, so their content is never read.
CONFIG_PATHS = {
    'syncthing': ['~/.local/state/syncthing/config.xml', '~/.config/syncthing/config.xml', '~/Library/Application Support/Syncthing/config.xml'],
    'plex': ['/var/snap/plexmediaserver/common/Library/Application Support/Plex Media Server/Preferences.xml',
             '/var/lib/plexmediaserver/Library/Application Support/Plex Media Server/Preferences.xml'],
    'rclone': ['~/.config/rclone/rclone.conf'],
    'nextcloud-client': ['~/.config/Nextcloud/nextcloud.cfg'],
    'beets': ['~/.config/beets/config.yaml'],
    'dropbox': ['~/.dropbox/info.json'],
}
MAX_CONTAINERS = 500
MAX_BODY = 64 * 1024


def _manifest(name):
    for d in (os.environ.get('AFS_MANIFESTS_DIR') or '', os.path.join(HERE, '..', '..', 'manifests'), '/app/manifests'):
        fp = os.path.join(d, name) if d else ''
        if fp and os.path.exists(fp):
            with open(fp, encoding='utf-8') as f:
                return json.load(f)
    return None


def catalog():
    for d in (os.environ.get('AFS_MANIFESTS_DIR') or '', os.path.join(HERE, '..', '..', 'manifests'), '/app/manifests'):
        fp = os.path.join(d, 'integrations.json') if d else ''
        if fp and os.path.exists(fp):
            with open(fp, encoding='utf-8') as f:
                return json.load(f)['kinds']
    return {}


def _run(args, timeout=20):
    try:
        r = subprocess.run(args, capture_output=True, text=True, timeout=timeout)
    except (OSError, subprocess.TimeoutExpired):
        return None
    return r.stdout if r.returncode == 0 else None


# ------------------------------------------------------------------ signatures (shared with the worker's probes)

def signature(kind, status, body, headers=None):
    """True when a GET answer really is this kind of service (a bare 200 or 401 is not enough)."""
    b = body if isinstance(body, str) else (body or b'').decode('utf-8', 'replace')
    low = b[:4096].lower()
    h = {k.lower(): v for k, v in (headers or {}).items()}

    def js():
        try:
            return json.loads(b)
        except ValueError:
            return None
    j = js()
    if kind == 'plex':
        return status in (200, 401) and ('mediacontainer' in low or 'x-plex-protocol' in h)
    if kind == 'ollama':
        return status == 200 and isinstance(j, dict) and 'version' in j and len(j) <= 3
    if kind == 'syncthing':
        return status == 200 and isinstance(j, dict) and j.get('status') == 'OK'
    if kind == 'tika':
        return status == 200 and low.startswith('apache tika')
    if kind == 'gotenberg':
        return status == 200 and isinstance(j, dict) and j.get('status') == 'up'
    if kind == 'audiobookshelf':
        return status == 200 and isinstance(j, dict) and j.get('app') == 'audiobookshelf'
    if kind == 'immich':
        return status == 200 and isinstance(j, dict) and j.get('res') == 'pong'
    if kind == 'immich-ml':
        return status == 200 and low.strip().strip('"') == 'pong'
    if kind in ('jellyfin', 'emby'):
        return status == 200 and isinstance(j, dict) and ('jellyfin' in str(j.get('ProductName', '')).lower()) == (kind == 'jellyfin') and 'Id' in j
    if kind in ('radarr', 'sonarr', 'lidarr', 'whisparr'):
        return status == 200 and isinstance(j, dict) and j.get('status') == 'OK'
    if kind == 'qbittorrent':
        return status in (200, 401, 403) and (bool(re.match(r'^v?\d+\.\d+', b.strip())) or 'qbittorrent' in low or status == 403)
    if kind == 'transmission':
        return status == 409 and 'x-transmission-session-id' in h
    if kind == 'paperless':
        return status in (200, 401, 403) and 'paperless' in low
    if kind == 'stirling':
        return status == 200 and isinstance(j, dict) and 'status' in j
    if kind == 'karakeep':
        return status == 200 and isinstance(j, dict) and j.get('status') == 'ok'
    if kind == 'openai-compat':
        return status in (200, 401) and (isinstance(j, dict) and isinstance(j.get('data'), list) or status == 401)
    if kind == 'openai-audio':
        return status == 200 and isinstance(j, dict) and j.get('ok') is True
    if kind == 'nextcloud':
        return status == 200 and isinstance(j, dict) and j.get('productname') == 'Nextcloud'
    return False


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *a, **k):
        return None


def http_get(url, timeout=1.0):
    """One GET: (status, body text (capped), headers) or (None, '', {}). No auth, no redirects."""
    op = urllib.request.build_opener(_NoRedirect)
    req = urllib.request.Request(url, method='GET', headers={'user-agent': 'agentic-filesystem-scan/1', 'accept': '*/*'})
    try:
        with op.open(req, timeout=timeout) as r:
            return r.status, r.read(MAX_BODY).decode('utf-8', 'replace'), dict(r.headers)
    except urllib.error.HTTPError as e:
        try:
            body = e.read(MAX_BODY).decode('utf-8', 'replace')
        except Exception:
            body = ''
        return e.code, body, dict(e.headers or {})
    except (urllib.error.URLError, OSError, ValueError):
        return None, '', {}


# ------------------------------------------------------------------ docker

def docker():
    """[{name, id, image, state, ports, networks, network_mode, parent, mounts, project}] or None (no Docker)."""
    if not shutil.which('docker'):
        return None
    out = _run(['docker', 'ps', '--format', '{{.ID}}'])
    if out is None:
        return None
    ids = [x.strip() for x in out.split() if x.strip()][:MAX_CONTAINERS]
    if not ids:
        return []
    raw = _run(['docker', 'inspect', *ids], timeout=60)
    try:
        info = json.loads(raw or '[]')
    except ValueError:
        return []
    by_id = {c.get('Id', ''): (c.get('Name') or '').lstrip('/') for c in info}
    out = []
    for c in info:
        cfg, hc, ns = c.get('Config') or {}, c.get('HostConfig') or {}, c.get('NetworkSettings') or {}
        mode = hc.get('NetworkMode') or ''
        parent = None
        if mode.startswith('container:'):
            pid = mode.split(':', 1)[1]
            parent = next((n for i, n in by_id.items() if i.startswith(pid) or n == pid), pid[:12])
        ports = []
        for k, binds in (ns.get('Ports') or {}).items():
            p, _, proto = k.partition('/')
            for b in binds or [{}]:
                ports.append({'container_port': int(p), 'proto': proto, 'host_ip': (b or {}).get('HostIp'),
                              'host_port': int((b or {}).get('HostPort')) if (b or {}).get('HostPort') else None})
        exposed = sorted({int(k.split('/')[0]) for k in (cfg.get('ExposedPorts') or {}) if k.split('/')[0].isdigit()})
        mounts = [{'type': m.get('Type'), 'source': m.get('Source'), 'destination': m.get('Destination'), 'rw': bool(m.get('RW'))}
                  for m in c.get('Mounts') or [] if m.get('Type') in ('bind', 'volume')]
        labels = cfg.get('Labels') or {}
        out.append({
            'name': (c.get('Name') or '').lstrip('/'), 'id': (c.get('Id') or '')[:12], 'image': cfg.get('Image') or '',
            'state': (c.get('State') or {}).get('Status'), 'ports': ports, 'exposed': exposed,
            'networks': sorted((ns.get('Networks') or {}).keys()), 'network_mode': mode, 'parent': parent, 'mounts': mounts,
            'project': labels.get('com.docker.compose.project'), 'service': labels.get('com.docker.compose.service'),
        })
    return out


# ------------------------------------------------------------------ native

def native():
    out = {'os': platform.system().lower(), 'binaries': {}, 'snaps': [], 'units': [], 'config_paths': []}
    for b in BINARIES:
        p = shutil.which(b)
        if p:
            out['binaries'][b] = p
    if shutil.which('snap'):
        s = _run(['snap', 'list']) or ''
        for line in s.splitlines()[1:]:
            parts = line.split()
            if len(parts) >= 2:
                out['snaps'].append({'name': parts[0], 'version': parts[1]})
    if shutil.which('systemctl'):
        for scope in (['--user'], []):
            s = _run(['systemctl', *scope, 'list-units', '--type=service', '--state=running', '--no-legend', '--plain'], timeout=10) or ''
            for line in s.splitlines():
                name = line.split()[0] if line.split() else ''
                if name and re.search(r'syncthing|plex|jellyfin|emby|ollama|tika|navidrome|transmission|deluge|qbittorrent|kopia|restic|borg', name, re.I):
                    out['units'].append({'name': name, 'scope': 'user' if scope else 'system'})
    if out['os'] == 'darwin' and shutil.which('launchctl'):
        s = _run(['launchctl', 'list']) or ''
        out['units'] += [{'name': ln.split()[-1], 'scope': 'launchd'} for ln in s.splitlines()[1:]
                         if re.search(r'syncthing|plex|ollama|jellyfin', ln, re.I)]
    for kind, paths in CONFIG_PATHS.items():
        for p in paths:
            fp = os.path.expanduser(p)
            try:
                exists = os.path.exists(fp)    # existence only; never opened
            except OSError:
                exists = False
            if exists:
                out['config_paths'].append({'kind': kind, 'path': fp})
    return out


# ------------------------------------------------------------------ localhost ports

def probes(kinds, containers):
    """GET-only probes of 127.0.0.1: every catalog kind's default ports, plus the host ports Docker publishes
    for containers of a known kind. At most 64, 1 s each."""
    todo = []
    for kind, k in kinds.items():
        h = k.get('health')
        if not h or k.get('detect_only') and kind not in ('stirling', 'karakeep', 'nextcloud'):
            continue
        for port in k.get('ports') or []:
            if port not in (80, 443):
                todo.append((kind, port, h['path']))
    for c in containers or []:
        kind = classify(c, kinds)
        if not kind or not kinds[kind].get('health'):
            continue
        for p in c['ports']:
            if p.get('host_port') and p.get('proto') == 'tcp':
                todo.append((kind, p['host_port'], kinds[kind]['health']['path']))
    seen, out = set(), []
    for kind, port, path in todo:
        if (kind, port) in seen or len(out) >= 64:
            continue
        seen.add((kind, port))
        st, body, hdrs = http_get(f'http://127.0.0.1:{port}{path}')
        if st is None:
            continue
        out.append({'kind': kind, 'port': port, 'path': path, 'status': st, 'match': signature(kind, st, body, hdrs)})
    return out


def image_repo(image):
    """`ghcr.io/org/name:tag@sha256:…` -> `ghcr.io/org/name` (lower case)."""
    r = (image or '').lower().split('@')[0]
    if ':' in r.rsplit('/', 1)[-1]:
        r = r.rsplit(':', 1)[0]
    return r


def classify(c, kinds):
    """The catalog kind of a container, from its image and name, or None. A pattern with a slash must end the
    image's repository (`apache/tika`); one without must be part of the image's own name (`qbittorrent`)."""
    repo, name = image_repo(c.get('image')), (c.get('name') or '').lower()
    own = repo.rsplit('/', 1)[-1]
    best = None
    for kind, k in kinds.items():
        if kind == 'docker-mounts':
            continue
        for pat in k.get('images') or []:
            p = pat.lower()
            hit = repo.endswith(p) if '/' in p else p in own
            if hit and (best is None or len(p) > best[1]):
                best = (kind, len(p))
        for n in k.get('names') or []:
            if n.lower() == name and best is None:
                best = (kind, 0)
    return best[0] if best else None



# ------------------------------------------------------------------ agent tools (docs/agent.md)

AGENT_TIMEOUT = 15
SECRETISH = re.compile(r'(sk-[A-Za-z0-9_*-]+|eyJ[A-Za-z0-9_.-]+|[A-Za-z0-9_-]{32,})')


def _search_dirs(cat):
    import glob
    out = []
    for d in cat.get('search_dirs') or []:
        hits = glob.glob(os.path.expanduser(d))
        # nvm: the newest Node first (v22.22.0 > v22.9.1)
        hits.sort(key=lambda h: [int(x) if x.isdigit() else 0 for x in re.findall(r'\d+', h)], reverse=True)
        out += [h for h in hits if os.path.isdir(h)]
    return out


def _find_bin(names, dirs):
    for n in names:
        p = shutil.which(n)
        if p:
            return p
        for d in dirs:
            fp = os.path.join(d, n)
            if os.path.isfile(fp) and os.access(fp, os.X_OK):
                return fp
    return None


def _run_tool(path, args):
    """(exit code, output) of one of the agent tool's own commands, or (None, ''): a minimal environment, a neutral
    working folder (no project's settings apply), a timeout. The output is classified by the caller and dropped."""
    import tempfile
    env = {'PATH': os.path.dirname(path) + os.pathsep + os.environ.get('PATH', '/usr/bin:/bin'), 'HOME': os.path.expanduser('~'),
           'NO_COLOR': '1', 'TERM': 'dumb', 'CI': '1'}
    for k in ('XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME', 'CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'GEMINI_CLI_HOME'):
        if os.environ.get(k):
            env[k] = os.environ[k]
    try:
        r = subprocess.run([path, *args], capture_output=True, text=True, timeout=AGENT_TIMEOUT, env=env, cwd=tempfile.gettempdir(),
                           stdin=subprocess.DEVNULL)
    except (OSError, subprocess.TimeoutExpired):
        return None, ''
    return r.returncode, re.sub(r'\x1b\[[0-9;]*[A-Za-z]', '', (r.stdout or '') + '\n' + (r.stderr or ''))


def _signed_in(parse, code, out):
    """{logged_in: True | False | None, method, providers}: never a token, an e-mail address or a key fragment."""
    low = out.lower()
    if parse == 'claude-json':
        try:
            d = json.loads(out[out.index('{'):out.rindex('}') + 1])
        except ValueError:
            return {'logged_in': None}
        m = str(d.get('authMethod') or '')
        return {'logged_in': bool(d.get('loggedIn')), 'method': m if re.fullmatch(r'[A-Za-z0-9_.-]{1,40}', m) and m != 'none' else None}
    if parse == 'codex-login':
        if code is None:
            return {'logged_in': None}
        on = code == 0 and 'logged in' in low and 'not logged in' not in low
        method = 'chatgpt' if 'chatgpt' in low else 'api_key' if 'api key' in low else 'access_token' if 'access token' in low else None
        return {'logged_in': on, 'method': method if on else None}
    if parse == 'opencode-auth':
        if code is None:
            return {'logged_in': None}
        provs = []
        for line in out.splitlines():
            m = re.match(r'^\s*[\u25cf\u2022*]\s+(.+?)\s+(api|oauth|wellknown)\s*$', line)
            if m and not SECRETISH.search(m.group(1)):
                provs.append({'name': m.group(1)[:60], 'type': m.group(2)})
        return {'logged_in': bool(provs), 'method': 'providers' if provs else None, 'providers': provs[:20]}
    return {'logged_in': None}


def agents():
    """The agent tools on this host: [{id, title, found, path, version, config_paths, login_marker, logged_in, method,
    providers, headless, adapter, reason}]. Config folders and sign-in files by existence only."""
    cat = _manifest('agents.json') or {}
    dirs = _search_dirs(cat)
    out = []
    for aid, a in (cat.get('agents') or {}).items():
        path = _find_bin(a.get('binaries') or [], dirs)
        row = {'id': aid, 'title': a.get('title', aid), 'found': bool(path), 'path': path, 'version': None,
               'config_paths': [], 'login_marker': False, 'logged_in': None, 'method': None,
               'headless': bool(a.get('headless')), 'adapter': bool(a.get('adapter')), 'reason': a.get('reason')}
        for p in a.get('config_paths') or []:
            fp = os.path.expanduser(p)
            try:
                if os.path.exists(fp):   # existence only; never opened
                    row['config_paths'].append(fp)
            except OSError:
                pass
        for p in a.get('login_markers') or []:
            try:
                row['login_marker'] = row['login_marker'] or os.path.exists(os.path.expanduser(p))   # existence only
            except OSError:
                pass
        if path:
            code, txt = _run_tool(path, a.get('version_args') or ['--version'])
            m = re.search(r'\b(\d+\.\d+\.\d+(?:[-.][0-9A-Za-z.]+)?)\b', txt or '')
            row['version'] = m.group(1) if code == 0 and m else None
            st = a.get('status')
            if st:
                code, txt = _run_tool(path, st.get('args') or [])
                row.update(_signed_in(st.get('parse'), code, txt or ''))
            elif row['login_marker']:
                row.update({'logged_in': True, 'method': 'cached sign-in'})
        out.append(row)
    return out


def scan(with_probes=True, with_agents=True):
    kinds = catalog()
    t0 = time.time()
    cs = docker()
    nat = native()
    rep = {'version': REPORT_VERSION, 'source': 'host-scan', 'at': int(time.time() * 1000), 'host': socket.gethostname()[:64],
           'docker': cs is not None, 'containers': cs or [], **nat}
    for c in rep['containers']:
        c['kind'] = classify(c, kinds)
    rep['http'] = probes(kinds, rep['containers']) if with_probes else []
    if with_agents:
        rep['agents'] = agents()
    rep['seconds'] = round(time.time() - t0, 2)
    return rep


def summary(rep):
    """A few lines for a person: what was found (names only, no secrets)."""
    lines = [f"host scan: {len(rep['containers'])} containers{'' if rep['docker'] else ' (no Docker access)'}, "
             f"{len(rep['snaps'])} snaps, {len(rep['binaries'])} tools, {len(rep['http'])} answering ports, {rep['seconds']} s"]
    known = [f"{c['name']} ({c['kind']})" for c in rep['containers'] if c.get('kind')]
    if known:
        lines.append('known services: ' + ', '.join(sorted(known)))
    rw = sorted({m['source'] for c in rep['containers'] for m in c['mounts'] if m['rw'] and m['type'] == 'bind'})
    lines.append(f'{len(rw)} folders written by containers (bind mounts)')
    hits = [f"{h['kind']}:{h['port']}" for h in rep['http'] if h['match']]
    if hits:
        lines.append('localhost: ' + ', '.join(hits))
    ags = [f"{a['title']} {a['version'] or ''}".strip() for a in rep.get('agents') or [] if a['found']]
    if ags:
        lines.append('agent tools: ' + ', '.join(ags))
    return '\n'.join(lines)


def agents_summary(rows):
    """One line per agent tool for a person (no paths beyond the binary, no secrets)."""
    lines = []
    for a in rows:
        if not a['found']:
            lines.append(f"{a['id']:16} not installed{' (config folder present)' if a['config_paths'] else ''}")
            continue
        signed = {True: 'signed in' + (f" ({a['method']})" if a.get('method') else ''), False: 'not signed in', None: 'sign-in unknown'}[a['logged_in']]
        serve = 'can serve in the background' if a['adapter'] else 'detected; cannot serve in the background'
        lines.append(f"{a['id']:16} {a['version'] or '?':10} {signed:28} {serve}  {a['path']}")
    return '\n'.join(lines)


def main(argv=None):
    import argparse
    ap = argparse.ArgumentParser(prog='afs-hostscan', description='Read-only scan of this host for services the app can use or must protect.')
    ap.add_argument('--json', action='store_true', help='print the full report as JSON')
    ap.add_argument('--no-probes', action='store_true', help='skip the localhost GET probes')
    ap.add_argument('--agents-only', action='store_true', help='only the agent tools (manifests/agents.json)')
    a = ap.parse_args(argv)
    if a.agents_only:
        rows = agents()
        rep = {'version': REPORT_VERSION, 'source': 'agent-scan', 'at': int(time.time() * 1000), 'agents': rows}
        print(json.dumps(rep) if a.json else agents_summary(rows))
        return 0
    rep = scan(with_probes=not a.no_probes)
    print(json.dumps(rep) if a.json else summary(rep))
    return 0


if __name__ == '__main__':
    sys.exit(main())
