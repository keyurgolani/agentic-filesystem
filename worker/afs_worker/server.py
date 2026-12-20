"""Internal HTTP API for the web server (which proxies /api/photos/* here).

Not published on any host port. Every request must carry the shared token from
DATA_DIR/worker.token (written by whichever container starts first, mode 0600).
"""
import hmac
import json
import os
import re
import secrets
import sys
import threading
import time
import traceback
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

from . import board, config, db, embed_jobs, extractors, integrations, jobq, jobs, paths, plan, providers, questions, read, web
from .tools import install as tools_install
from .tools import scan as tools_scan
from .model import MODEL
from .summarize import RUNNER as SUMMARIES
from .files_org import ORGANIZER


def _token():
    try:
        fd = os.open(config.TOKEN_FILE, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(fd, 'w') as f:
            f.write(secrets.token_urlsafe(32) + '\n')
    except FileExistsError:
        pass
    with open(config.TOKEN_FILE) as f:
        return f.read().strip()


TOKEN = None


def nas_read_only():
    """Every mount under the host mount (/host, or the configured folders without it) is read-only, recursively."""
    try:
        with open('/proc/self/mountinfo') as f:
            rows = [l.split(' ') for l in f.read().splitlines()]
    except OSError:
        return False
    data_fs = {'ext2', 'ext3', 'ext4', 'xfs', 'btrfs', 'zfs', 'f2fs', 'vfat', 'exfat', 'ntfs', 'ntfs3', 'fuseblk', 'hfsplus', 'apfs',
               'cifs', 'smb3', 'smbfs', 'nfs', 'nfs4', 'fuse.sshfs', 'sshfs', '9p', 'fuse.rclone', 'autofs',
               'virtiofs', 'fakeowner', 'grpcfuse', 'fuse.grpcfuse', 'osxfs'}  # Docker Desktop shares carry files too
    skip = ('/proc', '/sys', '/dev', '/run', '/boot', '/snap', '/var/lib/docker', '/var/lib/containerd', '/var/snap', '/var/lib/snapd')

    def keep(r):
        fstype = r[r.index('-') + 1] if '-' in r else ''
        host = r[4][len(paths.HOST_ROOT):] or '/' if paths.HOST_ROOT else r[4]
        return fstype in data_fs and (host == '/' or not any(host == s or host.startswith(s + '/') for s in skip))
    def under(mp):
        mp = mp.replace('\\040', ' ')
        if paths.HOST_ROOT:
            return paths.is_within(mp, paths.HOST_ROOT)
        return any(paths.is_within(mp, r) for r in config.SHARES)
    nas = [r for r in rows if len(r) > 5 and under(r[4]) and keep(r)]
    return bool(nas) and all('ro' in r[5].split(',') for r in nas)


def _follow_settings():
    """UI values from the web app (Settings): defaults < environment < UI."""
    try:
        changed = config.apply_ui(web.get('/api/internal/settings').get('values') or {})
    except Exception:
        return   # the web app is starting or older; keep what we have
    if changed:
        print('settings changed in the app:', ', '.join(changed), flush=True)
        if any(k.startswith('providers.') for k in changed):
            providers.REGISTRY.invalidate()


def _follow_volumes():
    ro_at_start = nas_read_only()
    while True:
        try:
            _follow_settings()
            if config.reload_roots(web.get):
                print('places now:', ', '.join(config.NAS_ROOTS), flush=True)
            if ro_at_start and not nas_read_only():
                # A share mounted after start arrives (rslave) with its own writable flags: fail closed.
                print('a writable mount appeared under the host mount; restarting to mount it read-only', flush=True)
                os._exit(3)
        except Exception:
            traceback.print_exc()
        time.sleep(15)


class HttpError(Exception):
    def __init__(self, status, msg):
        super().__init__(msg)
        self.status = status


ROUTES = []


def route(method, pattern):
    rx = re.compile('^' + pattern + '$')

    def deco(fn):
        ROUTES.append((method, rx, fn))
        return fn
    return deco


def _job(m):
    j = jobs.get_job(int(m.group(1)))
    if not j:
        raise HttpError(404, 'job not found')
    return j['id']


# ------------------------------------------------------------------ routes

@route('GET', '/health')
def health(req, m, q, body):
    ro = nas_read_only()
    return (200 if ro else 503), {'ok': ro, 'nasReadOnly': ro, 'model': MODEL.ready, 'modelError': MODEL.error,
                                  'modelDegraded': MODEL.degraded, 'space': MODEL.space,
                                  'ml': providers.ping(), 'providers': providers.available(),
                                  'extractors': extractors.status()}


# ------------------------------------------------------------------ providers, tools, unified jobs

TOOLS_FILE = os.path.join(config.DATA_DIR, 'tools.json')


@route('GET', '/capabilities')
def capabilities(req, m, q, body):
    return 200, providers.capabilities()


@route('GET', '/tools')
def tools_report(req, m, q, body):
    try:
        with open(TOOLS_FILE) as f:
            return 200, json.load(f)
    except (OSError, ValueError):
        return 200, tools_scan.scan(write_to=TOOLS_FILE)


@route('POST', '/tools/scan')
def tools_rescan(req, m, q, body):
    return 200, tools_scan.scan(write_to=TOOLS_FILE)


@route('GET', '/tools/recommend')
def tools_recommend(req, m, q, body):
    cap = (q.get('cap') or [''])[0]
    return 200, {'cap': cap, 'recommendations': tools_scan.recommend(cap)}


@route('POST', '/tools/installed')
def tools_installed(req, m, q, body):
    """The server tells the worker an install finished: rescan, and re-resolve the providers."""
    providers.REGISTRY.invalidate()
    rep = tools_scan.scan(write_to=TOOLS_FILE)
    sp = providers.space()   # moves to a new model at once when nothing is analysed yet
    pending = providers.pending_space()
    job = None
    if pending:
        # A new model with photos already analysed in the old space: re-embed them, then switch.
        job = jobq.enqueue('embeddings.reembed', {'from': sp, 'to': pending}, dedupe=f'reembed:{pending}', created_by='system')
    if MODEL.ready and MODEL.stale():
        MODEL.load()
    return 200, {'ok': True, 'space': sp, 'pending': pending, 'reembed_job': job, 'warnings': rep.get('warnings')}


@route('GET', '/embeddings')
def embeddings_status(req, m, q, body):
    c = db.conn()
    counts = {r[0]: r[1] for r in c.execute('SELECT model, count(*) FROM analyses WHERE prep = ? GROUP BY model', (config.PREP_VERSION,))}
    return 200, {'space': db.get_meta('photos.space'), 'resolved': providers.resolved_space(), 'pending': providers.pending_space(),
                 'counts': counts, 'shadow': db.get_meta('shadow:last'),
                 'jobs': jobq.list_jobs(10, types=['embeddings.shadow', 'embeddings.reembed'])}


@route('POST', '/embeddings/shadow')
def embeddings_shadow(req, m, q, body):
    spec = {k: body[k] for k in ('paths', 'sample_file', 'a', 'b', 'limit', 'cpu_sample', 'batch') if k in body}
    if not spec.get('paths') and not spec.get('sample_file'):
        raise HttpError(400, 'give paths (or sample_file)')
    if spec.get('paths'):
        spec['paths'] = [paths.normalize(p) for p in spec['paths']][:5000]
    jid = jobq.enqueue('embeddings.shadow', spec, created_by='user')
    return 202, {'job': jobq.get(jid)}


@route('POST', '/embeddings/reembed')
def embeddings_reembed(req, m, q, body):
    to = body.get('to') or providers.resolved_space()
    if not to:
        raise HttpError(409, 'no image-embedding provider to re-embed into')
    jid = jobq.enqueue('embeddings.reembed', {'from': db.get_meta('photos.space'), 'to': to}, dedupe=f'reembed:{to}', created_by='user')
    return 202, {'job': jobq.get(jid)}


@route('POST', '/plans/validate')
def plans_validate(req, m, q, body):
    """The shared validator (afs_apply.validate) on a draft, with this worker's view of the volumes."""
    from afs_apply.validate import validate
    p = body.get('plan')
    if not isinstance(p, dict):
        raise HttpError(400, 'plan is required')
    try:
        rs = validate(p, paths.policy())
    except Exception as e:
        return 200, {'refusals': [{'code': 'invalid', 'message': f'{type(e).__name__}: {e}'}]}
    return 200, {'refusals': [r.as_dict() for r in rs]}


@route('POST', '/events')
def bus_event(req, m, q, body):
    """The server tells the worker about an event it follows (plan.applied, plan.undone): follow the moves now,
    and ask opted-in libraries to rescan (integrations)."""
    if body.get('type') in ('plan.applied', 'plan.undone'):
        threading.Thread(target=_ingest_now, daemon=True).start()
        if body.get('id'):
            threading.Thread(target=_notify_applied, args=(str(body['id']),), daemon=True).start()
    return 202, {'ok': True}


def _notify_applied(plan_id):
    try:
        integrations.notify_applied(plan_id)
    except Exception:
        traceback.print_exc()


# ------------------------------------------------------------------ integrations (the server holds the rows and keys)

@route('GET', '/integrations')
def integ_state(req, m, q, body):
    st = integrations.state() or {}
    from .integrations import http as ih
    return 200, {'rows': len(st.get('integrations') or []), 'error': integrations._state.get('error'), 'calls': ih.LOG[-50:],
                 'primary': jobq.holder('primary'), 'me': jobq.OWNER}


@route('POST', '/integrations/refresh')
def integ_refresh(req, m, q, body):
    integrations.refresh()
    _follow_settings()   # a choice made in Settings -> AI & Tools takes effect now, not at the next 15 s poll
    providers.gate.clear()
    if body.get('id'):
        threading.Thread(target=integrations.check, args=(body['id'],), daemon=True).start()
    return 200, {'ok': True}


@route('POST', '/integrations/test')
def integ_test(req, m, q, body):
    integrations.refresh()
    return 200, {'health': integrations.check(str(body.get('id') or ''))}


@route('POST', '/integrations/probe')
def integ_probe(req, m, q, body):
    if not config.INTEGRATIONS_NET_PROBES:
        return 200, {'probed': 0, 'found': [], 'markers': len(integrations.find_markers()), 'note': 'network probes are off (integrations.net_probes)'}
    r = integrations.probe()
    r['markers'] = len(integrations.find_markers())
    integrations.refresh()
    return 200, r


@route('POST', '/integrations/in-use')
def integ_in_use(req, m, q, body):
    integrations.refresh()
    return 200, integrations.in_use(body.get('checks') or [])


@route('POST', '/integrations/plan-facts')
def integ_plan_facts(req, m, q, body):
    return 200, integrations.plan_facts(body.get('ops') or [])


@route('POST', '/integrations/already-in')
def integ_already_in(req, m, q, body):
    try:
        return 200, {'already_in': integrations.already_in(body.get('sha1s') or [], body.get('paths') or [])}
    except integrations.http.HttpError as e:
        return 200, {'already_in': {}, 'error': str(e)}


@route('GET', r'/jobs/(\d+)/already-in')
def job_already_in(req, m, q, body):
    """How many of a photo job's photos are already in Immich (by SHA-1): a badge, never a kept copy (Q27)."""
    if not integrations.rows('immich', states=('enabled',)):
        return 200, {'enabled': False, 'count': 0}
    d = board.data(int(m.group(1)))
    sha1s = [p['sha1'] for p in d.photos if p.get('sha1')][:2000]
    try:
        hits = integrations.already_in(sha1s)
    except integrations.http.HttpError as e:
        return 200, {'enabled': True, 'count': 0, 'error': str(e)[:200]}
    ids = [p['id'] for p in d.photos if p.get('sha1') in hits]
    return 200, {'enabled': True, 'count': len(ids), 'checked': len(sha1s), 'ids': ids[:5000]}


@route('POST', '/integrations/action-plans/run')
def integ_run_action(req, m, q, body):
    ap = str(body.get('id') or '')
    if not re.match(r'^a[0-9a-f]{12}$', ap):
        raise HttpError(400, 'bad action plan id')
    threading.Thread(target=integrations.run_action_plan, args=(ap,), daemon=True).start()
    return 202, {'ok': True}


def _ingest_now():
    try:
        jobs.ingest_applied()
    except Exception:
        traceback.print_exc()


@route('GET', '/unified-jobs')
def unified_jobs(req, m, q, body):
    return 200, {'jobs': jobq.list_jobs(int((q.get('limit') or ['50'])[0]))}


@route('GET', r'/unified-jobs/(\d+)')
def unified_job(req, m, q, body):
    j = jobq.get(int(m.group(1)))
    if not j:
        raise HttpError(404, 'job not found')
    return 200, {'job': j}


@route('POST', r'/unified-jobs/(\d+)/(pause|cancel|resume)')
def unified_job_control(req, m, q, body):
    jid, act = int(m.group(1)), m.group(2)
    j = jobq.get(jid)
    if not j:
        raise HttpError(404, 'job not found')
    if act == 'resume':
        if j['status'] in ('paused', 'cancelled', 'error'):
            jobq.set_status(jid, 'queued')
    elif j['status'] in ('queued', 'running'):
        jobq.set_status(jid, 'paused' if act == 'pause' else 'cancelled')
    return 200, {'job': jobq.get(jid)}


@route('GET', '/categories')
def categories(req, m, q, body):
    _ready()
    return 200, {'categories': MODEL.public_categories(), 'head': MODEL.head_status()}


@route('POST', '/categories')
def add_category(req, m, q, body):
    _ready()
    try:
        key = MODEL.add_category(body.get('name'), body.get('description'))
    except ValueError as e:
        raise HttpError(400, str(e))
    board.invalidate()
    return 201, {'key': key, 'categories': MODEL.public_categories()}


@route('PATCH', r'/categories/([a-z0-9-]+)')
def edit_category(req, m, q, body):
    _ready()
    try:
        MODEL.update_category(m.group(1), body.get('name'), body.get('description'))
    except KeyError:
        raise HttpError(404, 'no such folder')
    except ValueError as e:
        raise HttpError(400, str(e))
    board.invalidate()
    return 200, {'categories': MODEL.public_categories()}


@route('DELETE', r'/categories/([a-z0-9-]+)')
def delete_category(req, m, q, body):
    _ready()
    try:
        MODEL.delete_category(m.group(1))
    except KeyError:
        raise HttpError(404, 'no such folder')
    except ValueError as e:
        raise HttpError(400, str(e))
    board.invalidate()
    return 200, {'categories': MODEL.public_categories()}


@route('GET', '/jobs')
def list_jobs(req, m, q, body):
    return 200, {'jobs': jobs.list_jobs()}


@route('GET', '/organizers')
def list_organizers(req, m, q, body):
    """The sidebar's Organizers list (afs_worker.sidebar); the web server adds each plan's state."""
    from . import sidebar
    return 200, {'organizers': sidebar.organizers(all_runs=q.get('all', ['0'])[0] == '1')}


@route('POST', '/jobs')
def create_job(req, m, q, body):
    try:
        j = jobs.create_job(body.get('folder'), body.get('selection'))
    except paths.PathError as e:
        raise HttpError(400, str(e))
    if not os.path.isdir(paths.to_fs(j['folder'])):
        raise HttpError(400, 'not a folder')
    return 201, {'job': jobs.public(j)}


@route('GET', r'/jobs/(\d+)')
def get_job(req, m, q, body):
    jid = _job(m)
    return 200, {'job': jobs.public(jobs.get_job(jid)), 'vision': board.VISION.status(jid)}


@route('DELETE', r'/jobs/(\d+)')
def delete_job(req, m, q, body):
    jid = _job(m)
    jobs.control(jid, 'cancel')
    jobs.delete_job(jid)
    board.invalidate(jid)
    return 200, {'ok': True}


@route('POST', r'/jobs/(\d+)/(pause|resume|cancel)')
def control(req, m, q, body):
    jid = _job(m)
    return 200, {'job': jobs.control(jid, m.group(2))}


@route('GET', r'/jobs/(\d+)/progress')
def progress(req, m, q, body):
    jid = _job(m)
    since = int(q.get('since', ['0'])[0] or 0)
    live = jobs.LIVE.since(since) if jobs.LIVE.job_id == jid else []
    return 200, {'job': jobs.public(jobs.get_job(jid)), 'recent': live, 'seq': jobs.LIVE.seq if jobs.LIVE.job_id == jid else 0,
                 'vision': board.VISION.status(jid)}


@route('GET', r'/jobs/(\d+)/board')
def get_board(req, m, q, body):
    jid = _job(m)
    _ready()
    return 200, board.data(jid).summary()


@route('GET', r'/jobs/(\d+)/photos')
def photos(req, m, q, body):
    jid = _job(m)
    _ready()
    cat = q.get('category', [None])[0]
    off = int(q.get('offset', ['0'])[0])
    lim = min(int(q.get('limit', ['120'])[0]), 500)
    order = q.get('order', ['confidence'])[0]
    return 200, board.data(jid).list(cat, off, lim, order)


@route('GET', r'/jobs/(\d+)/search')
def search(req, m, q, body):
    jid = _job(m)
    _ready()
    return 200, board.data(jid).search(q.get('q', [''])[0][:200], q.get('mode', ['auto'])[0])


@route('GET', r'/jobs/(\d+)/duplicates')
def duplicates(req, m, q, body):
    jid = _job(m)
    _ready()
    return 200, board.data(jid).duplicates()


@route('POST', r'/jobs/(\d+)/duplicates/keep')
def dup_keep(req, m, q, body):
    jid = _job(m)
    try:
        board.keep(jid, int(body.get('id')))
    except (ValueError, TypeError) as e:
        raise HttpError(400, str(e))
    return 200, {'ok': True}


@route('POST', r'/jobs/(\d+)/assign')
def assign(req, m, q, body):
    jid = _job(m)
    ids = [int(i) for i in body.get('ids') or []][:5000]
    try:
        n = board.assign(jid, ids, body.get('category'), source=body.get('source') if body.get('source') in ('review', 'move') else 'review')
    except ValueError as e:
        raise HttpError(400, str(e))
    return 200, {'labelled': n, 'head': MODEL.head_status()}


@route('POST', r'/jobs/(\d+)/accept')
def accept(req, m, q, body):
    jid = _job(m)
    ids = [int(i) for i in body.get('ids') or []][:5000]
    return 200, {'labelled': board.accept(jid, ids), 'head': MODEL.head_status()}


@route('POST', r'/jobs/(\d+)/vision')
def vision(req, m, q, body):
    jid = _job(m)
    if body.get('stop'):
        return 200, {'vision': board.VISION.stop(jid)}
    return 200, {'vision': board.VISION.start(jid)}


@route('POST', r'/jobs/(\d+)/plan')
def make_plan(req, m, q, body):
    jid = _job(m)
    _ready()
    try:
        p = board.data(jid).plan(body.get('options') or {}, commit=bool(body.get('commit')), proposal=bool(body.get('proposal')))
    except (plan.PlanError, paths.PathError) as e:
        raise HttpError(400, str(e))
    draft = p.pop('_draft', None)
    return (201 if p.get('saved') else 200), {'plan': p, **({'draft': draft} if draft else {})}


# ------------------------------------------------------------------ the organize workspace (redesign wave 2)

def _org_call(fn, *a, **kw):
    _ready()
    try:
        return fn(*a, **kw)
    except KeyError as e:
        raise HttpError(404, f'not found: {e}')
    except (ValueError, plan.PlanError, paths.PathError) as e:
        raise HttpError(400, str(e))


@route('GET', r'/jobs/(\d+)/proposal')
def org_proposal(req, m, q, body):
    from . import photo_org
    return 200, _org_call(photo_org.proposal, _job(m))


@route('GET', r'/jobs/(\d+)/understanding')
def org_understanding(req, m, q, body):
    from . import photo_org
    jid = _job(m)
    try:
        return 200, photo_org.understanding(jid, int(q.get('since', ['0'])[0] or 0))
    except KeyError:
        raise HttpError(404, 'job not found')


@route('POST', r'/jobs/(\d+)/offers')
def org_offers(req, m, q, body):
    from . import photo_org
    try:
        return 200, {'offers': photo_org.set_offer(_job(m), body.get('key'), bool(body.get('on')))}
    except ValueError as e:
        raise HttpError(400, str(e))


@route('GET', r'/jobs/(\d+)/events/(e[0-9a-f]{12})')
def org_event(req, m, q, body):
    from . import photo_org
    return 200, _org_call(photo_org.event_detail, _job(m), m.group(2))


@route('POST', r'/jobs/(\d+)/events/(e[0-9a-f]{12})')
def org_event_edit(req, m, q, body):
    from . import photo_org
    return 200, {'proposal': _org_call(photo_org.edit_event, _job(m), m.group(2), body.get('action'), body)}


@route('POST', r'/jobs/(\d+)/photos/move')
def org_move(req, m, q, body):
    from . import photo_org
    ids = [int(i) for i in body.get('ids') or []][:5000]
    return 200, {'proposal': _org_call(photo_org.move_photos, _job(m), ids, body.get('target') or {})}


@route('GET', r'/jobs/(\d+)/node')
def org_node(req, m, q, body):
    from . import photo_org
    off = int(q.get('offset', ['0'])[0])
    lim = min(int(q.get('limit', ['120'])[0]), 500)
    return 200, _org_call(photo_org.node_photos, _job(m), q.get('id', ['#root'])[0], off, lim)


@route('GET', r'/jobs/(\d+)/listing')
def org_listing(req, m, q, body):
    """Every folder of the proposal with its photos (afs org show --tree)."""
    from . import photo_revise
    per = q.get('per', [''])[0]
    return 200, _org_call(photo_revise.listing, _job(m), q.get('folder', [''])[0] or None, int(per) if per.isdigit() else None)


@route('GET', r'/jobs/(\d+)/sheets')
def org_sheets(req, m, q, body):
    """Numbered contact sheets of the proposal's photos (afs org sheet): JPEGs (base64) and the n -> photo map."""
    from . import photo_revise

    def num(k, default):
        v = q.get(k, [''])[0]
        return int(v) if v.isdigit() else default
    try:
        local_only = [x for x in json.loads(q.get('local_only', ['[]'])[0] or '[]') if isinstance(x, str) and x.startswith('/')]
    except ValueError:
        raise HttpError(400, 'local_only is a JSON list of paths')
    return 200, _org_call(photo_revise.sheets, _job(m), q.get('folder', [''])[0] or None, num('per', 60), num('start', 0), num('cols', 10), num('limit', 600),
                          local_only=local_only)


@route('POST', r'/jobs/(\d+)/revise')
def org_revise(req, m, q, body):
    """Claude's revision of the photos proposal as edits ({edits, by}): checked, kept as labels and destinations, compiled
    and validated by the shared validator. Nothing is kept when it is refused (400 with every reason)."""
    from . import photo_revise
    jid = _job(m)
    _ready()
    try:
        r = photo_revise.revise(jid, body.get('edits') or [], by=str(body.get('by') or 'claude')[:20])
    except KeyError as e:
        raise HttpError(404, f'not found: {e}')
    except ValueError as e:
        raise HttpError(400, str(e))
    p = r['proposal']
    return 200, {'applied': r['applied'], 'changes': r['changes'], 'totals': p.get('totals'), 'photos': p.get('photos')}


@route('GET', r'/jobs/(\d+)/facets')
def org_facets(req, m, q, body):
    from . import photo_org
    return 200, _org_call(photo_org.facets, _job(m))


@route('GET', r'/jobs/(\d+)/schemes')
def org_schemes(req, m, q, body):
    from . import photo_org
    return 200, _org_call(photo_org.schemes, _job(m))


@route('POST', r'/jobs/(\d+)/structure/preview')
def org_structure_preview(req, m, q, body):
    from . import photo_org
    return 200, _org_call(photo_org.node_tree_only, _job(m), body.get('levels'), body.get('options') or {})


@route('POST', r'/jobs/(\d+)/structure')
def org_structure(req, m, q, body):
    from . import photo_org
    jid = _job(m)
    j = jobs.get_job(jid)
    if body.get('reset'):
        questions.forget_key('photos', j['folder'], 'structure')
    else:
        _org_call(photo_org.set_structure, j['folder'], body.get('levels'), body.get('options') or {}, body.get('scheme'), body.get('save_as'))
    photo_org.invalidate(jid)
    return 200, {'proposal': _org_call(photo_org.proposal, jid)}


@route('POST', r'/jobs/(\d+)/assume')
def org_assume(req, m, q, body):
    from . import photo_org
    jid = _job(m)
    _org_call(photo_org.set_assumption, jobs.get_job(jid)['folder'], body.get('key'), body.get('value'))
    photo_org.invalidate(jid)
    return 200, {'proposal': _org_call(photo_org.proposal, jid)}


@route('GET', r'/jobs/(\d+)/dupes')
def org_dupes(req, m, q, body):
    from . import photo_org
    return 200, _org_call(photo_org.dupes_view, _job(m))


@route('POST', r'/jobs/(\d+)/dupes')
def org_dupes_change(req, m, q, body):
    from . import photo_org
    jid = _job(m)
    out = _org_call(photo_org.dupes_change, jid, body)
    return 200, out


@route('POST', '/categories/preview')
def category_preview(req, m, q, body):
    from . import photo_org
    return 200, _org_call(photo_org.category_preview, int(body.get('job') or 0), body.get('name'), body.get('description'))


@route('GET', r'/jobs/(\d+)/plans')
def job_plans(req, m, q, body):
    jid = _job(m)
    rows = db.conn().execute('SELECT * FROM plans WHERE job_id = ? ORDER BY created_at DESC', (jid,)).fetchall()
    return 200, {'plans': [{'id': r['id'], 'created_at': r['created_at'], 'thread_id': r['thread_id'],
                            'summary': json.loads(r['summary']), 'applied_at': r['applied_at']} for r in rows]}


@route('POST', r'/plans/(p[0-9a-f]{6}(?:[0-9a-f]{6})?)/thread')
def plan_thread(req, m, q, body):
    tid = body.get('thread_id')
    if not isinstance(tid, int):
        raise HttpError(400, 'thread_id is required')
    cur = db.conn().execute('UPDATE plans SET thread_id = ? WHERE id = ?', (tid, m.group(1)))
    if not cur.rowcount:
        raise HttpError(404, 'no such plan')
    return 200, {'ok': True}


@route('GET', '/head')
def head(req, m, q, body):
    _ready()
    return 200, MODEL.head_status()


@route('POST', '/head/train')
def train(req, m, q, body):
    _ready()
    try:
        st = MODEL.train()
    except ValueError as e:
        raise HttpError(400, str(e))
    jobs.reclassify()
    board.invalidate()
    return 200, st


@route('GET', r'/thumb/([0-9a-f]{40})')
def thumb(req, m, q, body):
    fp = read.thumb_path(m.group(1))
    if not os.path.exists(fp):
        raise HttpError(404, 'no thumbnail')
    with open(fp, 'rb') as f:
        return 200, ('image/webp', f.read(), 'private, max-age=31536000, immutable')


@route('GET', r'/preview/(\d+)')
def preview(req, m, q, body):
    r = db.conn().execute('SELECT path, kind, sha1, name FROM files WHERE id = ?', (int(m.group(1)),)).fetchone()
    if not r or not r['sha1']:
        raise HttpError(404, 'not found')
    if paths.sensitive_name(r['name']):
        raise HttpError(403, 'preview refused: sensitive file name')
    fp = os.path.join(config.PREVIEWS_DIR, r['sha1'][:2], r['sha1'] + '.jpg')
    if not os.path.exists(fp):
        try:
            jpeg = read.preview_jpeg(r['path'], r['kind'])
        except (read.Junk, OSError) as e:
            raise HttpError(415, f'no preview ({e})')
        os.makedirs(os.path.dirname(fp), exist_ok=True)
        with open(fp + '.tmp', 'wb') as f:
            f.write(jpeg)
        os.replace(fp + '.tmp', fp)
    with open(fp, 'rb') as f:
        return 200, ('image/jpeg', f.read(), 'private, max-age=86400')


# ------------------------------------------------------------------ attributes (Claude-first wave 1, WP-C1)

def _item_from_query(q):
    from . import attributes
    sha = q.get('sha1', [''])[0]
    fid = q.get('id', [''])[0].lstrip('#')
    pth = q.get('path', [''])[0]
    try:
        if sha:
            if not re.match(r'^[0-9a-f]{40}$', sha):
                raise HttpError(400, 'sha1 must be 40 hex digits')
            it = attributes.Item.lookup(sha1=sha)
        elif fid:
            if not fid.isdigit():
                raise HttpError(400, 'id must be a number')
            it = attributes.Item.lookup(file_id=int(fid))
        elif pth:
            it = attributes.Item.for_path(paths.normalize(pth))
        else:
            raise HttpError(400, 'path, sha1 or id is required')
    except paths.PathError as e:
        raise HttpError(400, str(e))
    if it is None:
        raise HttpError(404, 'the worker has not seen this item')
    return it


@route('GET', '/attrs')
def attrs_get(req, m, q, body):
    """Every attribute of an item with its source and confidence (afs attrs): by path, SHA-1 or file id. The cheap missing
    ones are computed first (C0-C1; ?cost=C2 for more)."""
    from . import attributes
    it = _item_from_query(q)
    cost = q.get('cost', ['C1'])[0]
    if cost not in attributes.COSTS[:3]:
        raise HttpError(400, 'cost is C0, C1 or C2')
    return 200, attributes.for_item(it, compute=q.get('compute', ['1'])[0] != '0', max_cost=cost)


# ------------------------------------------------------------------ the sampling frame and read-only agent tools (wave 2, WP-C5)

def _scope(body):
    """The organization's folders and Local only paths from the server's request (it checked the consent)."""
    org = str(body.get('org') or '')
    if not re.match(r'^o[0-9a-f]{12}$', org):
        raise HttpError(400, 'org is an organization id')
    try:
        folders = [paths.normalize(f) for f in (body.get('folders') or []) if isinstance(f, str)]
        local_only = [paths.normalize(f) for f in (body.get('local_only') or []) if isinstance(f, str)]
    except paths.PathError as e:
        raise HttpError(400, str(e))
    return org, folders, local_only


def _agent_call(fn, *a, **kw):
    from . import agent_frame
    try:
        return fn(*a, **kw)
    except agent_frame.Refused as e:
        raise HttpError(e.status, str(e))
    except (ValueError, paths.PathError) as e:
        raise HttpError(400, str(e))


@route('POST', '/agent/frame')
def agent_frame_get(req, m, q, body):
    """The sampling frame of an organization (afs org frame): families, strata, clusters, what was left out."""
    from . import agent_frame
    org, folders, lo = _scope(body)
    return 200, _agent_call(agent_frame.frame, org, folders, lo, refresh=bool(body.get('refresh')))


@route('POST', '/agent/map')
def agent_map(req, m, q, body):
    """The folder map with node ids (afs org map)."""
    from . import agent_frame
    org, folders, lo = _scope(body)
    depth = body.get('depth') if isinstance(body.get('depth'), int) else 4
    return 200, _agent_call(agent_frame.folder_map, org, folders, lo, depth=max(1, min(6, depth)))


@route('POST', '/agent/samples')
def agent_sample(req, m, q, body):
    """A stratified sample batch (afs sample; schemas/sample.v1.json)."""
    from . import agent_frame
    org, folders, lo = _scope(body)
    n = body.get('n') if isinstance(body.get('n'), int) else None
    seed = body.get('seed') if isinstance(body.get('seed'), int) else 0
    return 201, _agent_call(agent_frame.sample, org, folders, str(body.get('purpose') or ''), lo, family=body.get('family') or None,
                            cluster=body.get('cluster') or None, n=n, seed=seed, task=body.get('task') or None)


@route('GET', r'/agent/samples/(b[0-9a-f]{10})')
def agent_sample_get(req, m, q, body):
    from . import agent_frame
    b = agent_frame.batch(m.group(1))
    if not b:
        raise HttpError(404, 'no such batch')
    # what the worker keeps for scoring (the proposed labels of a blind audit) never goes back to the agent
    return 200, {k: v for k, v in b.items() if k not in ('proposed', 'tiles')}


@route('POST', r'/agent/samples/(b[0-9a-f]{10})/sheets')
def agent_sample_sheets(req, m, q, body):
    """Contact sheets of a batch's images at the organization's level (the server records the ledger rows)."""
    from . import agent_frame
    org, _, lo = _scope(body)
    return 200, _agent_call(agent_frame.batch_sheets, m.group(1), str(body.get('level') or 'names'), lo, org=org)


def _range(v):
    if v is None:
        return None
    if not (isinstance(v, list) and len(v) == 2 and all(isinstance(x, int) and x >= 1 for x in v) and v[0] <= v[1] and v[1] - v[0] <= 50):
        raise HttpError(400, 'a range is [first, last], 1-based, at most 50 long')
    return v


@route('POST', '/agent/read')
def agent_read(req, m, q, body):
    """A snippet card of one item (afs read) at the organization's level; refused below Samples and for sensitive items below Deep."""
    from . import agent_frame
    org, folders, lo = _scope(body)
    level = str(body.get('level') or 'names')
    pages = _range(body.get('pages'))
    if pages and pages[1] > 20:
        raise HttpError(400, 'pages up to 20')
    return 200, _agent_call(agent_frame.read_item, str(body.get('ref') or ''), level, folders, lo, org=org, pages=pages, lines=_range(body.get('lines')) if body.get('lines') else None,
                            chars=body.get('chars') if isinstance(body.get('chars'), int) else 1200)


def _lo(body):
    try:
        return [paths.normalize(f) for f in (body.get('local_only') or []) if isinstance(f, str)]
    except paths.PathError as e:
        raise HttpError(400, str(e))


@route('POST', '/agent/items/describe')
def agent_items_describe(req, m, q, body):
    """What a consent card lists for each item of a conversation (wave 4): path, id, family, tier, what could be sent."""
    from . import agent_frame
    refs = body.get('refs')
    if not isinstance(refs, list) or not refs or len(refs) > 96 or not all(isinstance(r, str) and r for r in refs):
        raise HttpError(400, 'refs is a list of 1 to 96 items')
    return 200, _agent_call(agent_frame.describe, refs, _lo(body))


@route('POST', '/agent/items/sheets')
def agent_items_sheets(req, m, q, body):
    """Contact sheets of a conversation's granted images (the server checked every item against its grants)."""
    from . import agent_frame
    items = body.get('items')
    if not isinstance(items, list) or not items or len(items) > 96:
        raise HttpError(400, 'items is a list of 1 to 96 {path, id}')
    try:
        items = [{'path': paths.normalize(x['path']), 'id': x.get('id')} for x in items if isinstance(x, dict) and isinstance(x.get('path'), str)]
    except paths.PathError as e:
        raise HttpError(400, str(e))
    level = str(body.get('level') or 'names')
    if level not in ('samples', 'deep'):
        raise HttpError(403, 'names: no content for an agent')
    return 200, _agent_call(agent_frame.items_sheets, items, level, _lo(body), prefix=str(body.get('prefix') or 'sheet'))


@route('POST', '/agent/items/sample')
def agent_items_sample(req, m, q, body):
    """A spread of a conversation's items, names only (afs sample --thread)."""
    from . import agent_frame
    try:
        folders = [paths.normalize(f) for f in (body.get('folders') or []) if isinstance(f, str)][:20]
    except paths.PathError as e:
        raise HttpError(400, str(e))
    if not folders:
        raise HttpError(400, 'folders is required')
    n = body.get('n') if isinstance(body.get('n'), int) and 1 <= body['n'] <= 200 else 24
    fam = body.get('family') if body.get('family') in agent_frame.FAMILIES else None
    return 200, _agent_call(agent_frame.items_sample, folders, fam, n, _lo(body))


@route('POST', '/agent/evidence')
def agent_evidence(req, m, q, body):
    """Which cited items, folder nodes, batches and clusters belong to the organization (the profile's evidence check)."""
    from . import agent_frame
    org = str(body.get('org') or '')
    ids = [int(x) for x in body.get('ids') or [] if isinstance(x, int)][:2000]
    nodes = [str(x) for x in body.get('nodes') or [] if isinstance(x, str)][:500]
    batches = [str(x) for x in body.get('batches') or [] if isinstance(x, str)][:200]
    clusters = [str(x) for x in body.get('clusters') or [] if isinstance(x, str)][:500]
    known_b = {}
    for b in batches:
        got = agent_frame.batch(b)
        if got and got['org'] == org:
            known_b[b] = len(got['items'])
    fr = db.conn().execute('SELECT summary FROM agent_frames WHERE org = ?', (org,)).fetchone()
    known_c = set()
    if fr:
        s = json.loads(fr['summary'])
        known_c = {c['id'] for c in s.get('clusters', [])} | {x['id'] for x in s.get('strata', [])}
    return 200, {'members': agent_frame.members(org, ids), 'nodes': agent_frame.nodes_exist(org, nodes) if nodes else [], 'batches': known_b,
                 'clusters': sorted(c for c in clusters if c in known_c)}


@route('POST', '/agent/preview')
def agent_preview(req, m, q, body):
    """What an agent would receive at Samples (the consent card's preview): one sheet, one snippet. Never sent, never in the ledger."""
    from . import agent_frame
    org, folders, lo = _scope(body)
    return 200, _agent_call(agent_frame.preview, org, folders, lo)


# ------------------------------------------------------------------ placing at scale (Claude-first wave 3, WP-C7 to WP-C9)

@route('POST', '/agent/structure')
def agent_structure(req, m, q, body):
    """afs org propose-structure: the organization's items compiled with a recipe.v1 (or the three built-in ones ranked)."""
    from . import agent_work
    org, folders, lo = _scope(body)
    recipe = body.get('recipe') if isinstance(body.get('recipe'), dict) else None
    return 200, _agent_call(agent_work.structure, org, folders, lo, recipe)


@route('POST', '/agent/structure/set')
def agent_structure_set(req, m, q, body):
    """The recipe the organization's proposals use (and the alternatives for the owner's scheme cards)."""
    from . import agent_work
    org, folders, lo = _scope(body)
    if not isinstance(body.get('recipe'), dict):
        raise HttpError(400, 'recipe is a recipe.v1 object')
    alts = [a for a in body.get('alternatives') or [] if isinstance(a, dict)][:4]
    return 200, _agent_call(agent_work.set_structure, org, folders, body['recipe'], alts, by=str(body.get('by') or 'agent')[:20])


@route('POST', '/agent/labels')
def agent_labels(req, m, q, body):
    """labels.v1 for a batch of this organization (the server validated the schema): training labels, source agent."""
    from . import agent_work
    org, _, _ = _scope(body)
    return 200, _agent_call(agent_work.labels, org, body.get('labels') or {}, run=body.get('run'))


@route('POST', '/agent/review')
def agent_review(req, m, q, body):
    """The next review batch (afs org review): the review band, hardest first, the proposed label on each tile."""
    from . import agent_work
    org, folders, lo = _scope(body)
    fam = body.get('family') if body.get('family') in ('image', 'document') else None
    n = body.get('n') if isinstance(body.get('n'), int) and 1 <= body['n'] <= 200 else None
    return 201, _agent_call(agent_work.review_batch, org, folders, lo, fam, n, task=body.get('task') or None, recheck=body.get('recheck') is True)


@route('POST', '/agent/audit')
def agent_audit(req, m, q, body):
    """A blind audit batch (afs org audit): a uniform share of the auto placements, no label shown."""
    from . import agent_work
    org, folders, lo = _scope(body)
    n = body.get('n') if isinstance(body.get('n'), int) and 1 <= body['n'] <= 500 else None
    return 201, _agent_call(agent_work.audit_batch, org, folders, lo, n, task=body.get('task') or None)


@route('POST', '/agent/verdicts')
def agent_verdicts(req, m, q, body):
    """verdicts.v1 for a review or audit batch of this organization."""
    from . import agent_work
    org, folders, _ = _scope(body)
    return 200, _agent_call(agent_work.verdicts, org, {**(body.get('verdicts') or {}), 'folders': folders}, run=body.get('run'))


@route('POST', '/agent/difficulty')
def agent_org_difficulty(req, m, q, body):
    from . import agent_work
    org, folders, lo = _scope(body)
    return 200, _agent_call(agent_work.org_difficulty, org, folders, lo)


@route('POST', '/agent/structure/get')
def agent_structure_get(req, m, q, body):
    from . import agent_work
    org, folders, lo = _scope(body)
    return 200, agent_work.get_structure(folders)


@route('POST', '/agent/results')
def agent_results(req, m, q, body):
    from . import agent_work
    org, _, _ = _scope(body)
    return 200, agent_work.results(org)


@route('GET', r'/agent/batches/(b[0-9a-f]{10})/difficulty')
def agent_difficulty(req, m, q, body):
    from . import agent_work
    return 200, agent_work.difficulty(m.group(1))


@route('POST', '/agent/library')
def agent_library(req, m, q, body):
    """The library's people and entities from the server (the composer's names; only confirmed people name folders)."""
    from . import profiles_local
    return 200, profiles_local.put(body if isinstance(body, dict) else {})


@route('GET', '/extractors')
def extractors_list(req, m, q, body):
    from . import attributes
    return 200, {'extractors': [x.public() for x in attributes.registry().values()]}


@route('GET', '/page-thumb')
def page_thumb_get(req, m, q, body):
    """A document's first page as WebP (?path=&size=256|600), cached by content. 403 for protected or sensitive files."""
    from .attributes import page_thumb
    try:
        pth = paths.normalize(q.get('path', [''])[0])
        size = os.stat(paths.to_fs(pth)).st_size
    except paths.PathError as e:
        raise HttpError(400, str(e))
    except OSError:
        raise HttpError(404, 'not found')
    if size > page_thumb.MAX_BYTES:
        raise HttpError(415, 'too large for a page preview')
    it = _item_from_query({'path': [pth]})
    try:
        fp, _ = page_thumb.render(it)
    except page_thumb.Refused as e:
        raise HttpError(e.status, str(e))
    size = q.get('size', ['256'])[0]
    if size == '600':
        with open(fp, 'rb') as f:
            return 200, ('image/webp', f.read(), 'private, max-age=604800')
    small = fp[:-5] + '.256.webp'
    if not os.path.exists(small):
        from PIL import Image
        with Image.open(fp) as im:
            im = im.convert('RGB')
            im.thumbnail((256, 256))
            im.save(small + '.tmp', 'WEBP', quality=74, method=4)
        os.replace(small + '.tmp', small)
    with open(small, 'rb') as f:
        return 200, ('image/webp', f.read(), 'private, max-age=604800')


@route('POST', '/summaries/jobs')
def summary_submit(req, m, q, body):
    spec = {'paths': body.get('paths') or [], 'mode': body.get('mode', 'selected'), 'recursive': bool(body.get('recursive')),
            'thread_id': body.get('thread_id') if isinstance(body.get('thread_id'), int) else None, 'model': body.get('model')}
    if not spec['paths']:
        raise HttpError(400, 'paths are required')
    try:
        job = SUMMARIES.submit(spec)
    except (ValueError, paths.PathError) as e:
        raise HttpError(400, str(e))
    return 201, {'job': job}


@route('GET', '/summaries/jobs')
def summary_list(req, m, q, body):
    return 200, {'jobs': SUMMARIES.list()}


@route('GET', r'/summaries/jobs/(\d+)')
def summary_get(req, m, q, body):
    j = SUMMARIES.get(int(m.group(1)))
    if not j:
        raise HttpError(404, 'no such job')
    return 200, {'job': j}


@route('POST', r'/summaries/jobs/(\d+)/cancel')
def summary_cancel(req, m, q, body):
    SUMMARIES.cancel(int(m.group(1)))
    return 200, {'job': SUMMARIES.get(int(m.group(1)))}


# --- Organize files here

def _run(m):
    r = ORGANIZER.get(int(m.group(1)))
    if not r:
        raise HttpError(404, 'no such run')
    return r


@route('POST', '/organize/analyze')
def org_analyze(req, m, q, body):
    try:
        return 201, {'run': ORGANIZER.analyze(body.get('folder'), dev=bool(body.get('dev')), structure=bool(body.get('structure')))}
    except (ValueError, paths.PathError) as e:
        raise HttpError(400, str(e))


@route('GET', '/organize/latest')
def org_latest(req, m, q, body):
    folder = q.get('folder', [''])[0]
    try:
        folder = paths.normalize(folder)
    except paths.PathError as e:
        raise HttpError(400, str(e))
    return 200, {'run': ORGANIZER.latest(folder)}


@route('GET', r'/organize/runs/(\d+)')
def org_run(req, m, q, body):
    return 200, {'run': _run(m)}


@route('GET', r'/organize/runs/(\d+)/cards/([a-z]+-[0-9a-f]{10})')
def org_card(req, m, q, body):
    r = ORGANIZER.get(int(m.group(1)), with_ops=True)
    c = next((c for c in (r or {}).get('result', {}).get('cards', []) if c['id'] == m.group(2)), None) if r and r['result'] else None
    if not c:
        raise HttpError(404, 'no such card')
    c['ops'] = c['ops'][:2000]
    return 200, {'card': c}


@route('POST', r'/organize/runs/(\d+)/cards/([a-z]+-[0-9a-f]{10})')
def org_card_set(req, m, q, body):
    _run(m)
    try:
        return 200, {'run': ORGANIZER.set_card(int(m.group(1)), m.group(2), body.get('state'), body.get('choice'))}
    except ValueError as e:
        raise HttpError(400, str(e))


@route('POST', r'/organize/runs/(\d+)/plan')
def org_plan(req, m, q, body):
    _run(m)
    try:
        if body.get('proposal'):
            from . import files_proposal
            p = files_proposal.plan_for(int(m.group(1)), bool(body.get('commit')))
        else:
            p = ORGANIZER.build_plan(int(m.group(1)), bool(body.get('commit')))
        draft = p.pop('_draft', None)
        return (201 if body.get('commit') else 200), {'plan': p, **({'draft': draft} if draft else {})}
    except (ValueError, plan.PlanError) as e:
        raise HttpError(400, str(e))


@route('GET', '/organize/understanding')
def files_understanding(req, m, q, body):
    """What each part of a folder is (WP-F1): ?run=<id> (its rows, mix and how it decided), or ?path=<folder> (the
    inspector's row for one folder, from the latest run that covers it)."""
    from . import understand
    if q.get('run'):
        r = ORGANIZER.get(int(q['run'][0]))
        if not r:
            raise HttpError(404, 'no such run')
        return 200, {'run': {**{k: r[k] for k in ('id', 'folder', 'status', 'progress')}, 'seconds': (r['result'] or {}).get('seconds')},
                     'understanding': (r['result'] or {}).get('understanding')}
    try:
        p = paths.normalize(q.get('path', [''])[0])
    except paths.PathError as e:
        raise HttpError(400, str(e))
    return 200, {'row': understand.row_for(p)}


@route('POST', r'/organize/runs/(\d+)/understanding')
def org_understanding_fix(req, m, q, body):
    """The owner corrects how a part is treated: {path, treatment?, kind?, forget?}. A rule for that path."""
    _run(m)
    try:
        return 200, ORGANIZER.correct(int(m.group(1)), body.get('path') or '', body.get('treatment'), body.get('kind'), bool(body.get('forget')))
    except ValueError as e:
        raise HttpError(400, str(e))


def _prop_out(prop):
    return {k: v for k, v in prop.items() if not k.startswith('_')}


@route('GET', r'/organize/runs/(\d+)/proposal')
def files_proposal_get(req, m, q, body):
    """The one proposal of a files run (WP-F2): the After and Before trees, the changes by reason, the totals."""
    from . import files_proposal
    _run(m)
    try:
        prop, _ = files_proposal.for_run(int(m.group(1)))
    except ValueError as e:
        raise HttpError(409, str(e))
    return 200, {'proposal': _prop_out(prop)}


@route('GET', r'/organize/runs/(\d+)/node')
def files_proposal_node(req, m, q, body):
    from . import files_proposal
    _run(m)
    try:
        return 200, {'node': files_proposal.node(int(m.group(1)), q.get('side', ['after'])[0], q.get('id', [''])[0])}
    except ValueError as e:
        raise HttpError(404, str(e))


@route('POST', r'/organize/runs/(\d+)/decide')
def files_proposal_decide(req, m, q, body):
    """A direct edit of the proposal, kept for the folder across runs: {key, value} (value null clears it) or
    {edits: [...]} (files_proposal.apply_edits). Returns the new proposal."""
    from . import files_proposal
    r = _run(m)
    try:
        if body.get('edits') is not None:
            prop, n = files_proposal.revise(int(m.group(1)), body['edits'], by='you')
        else:
            key = str(body.get('key') or '')
            if not re.match(r'^(off|on|ver|leave|dest|recycle|rename):.+|^offer:caches$|^off:reason:[a-z]+$', key):
                raise ValueError('unknown decision')
            files_proposal.decide(r['folder'], key, body.get('value'))
            prop, _ = files_proposal.for_run(int(m.group(1)))
    except ValueError as e:
        raise HttpError(400, str(e))
    return 200, {'proposal': _prop_out(prop)}


@route('POST', r'/organize/runs/(\d+)/revise')
def files_proposal_revise(req, m, q, body):
    """Claude's revision as edits ({edits, by}): checked against what the run saw and by the shared validator, then kept as
    decisions. Nothing is kept when it is refused."""
    from . import files_proposal
    _run(m)
    try:
        prop, n = files_proposal.revise(int(m.group(1)), body.get('edits') or [], by=str(body.get('by') or 'claude')[:20])
    except ValueError as e:
        raise HttpError(400, str(e))
    return 200, {'proposal': _prop_out(prop), 'applied': n}


@route('GET', r'/organize/runs/(\d+)/decisions')
def files_decisions_get(req, m, q, body):
    from . import files_proposal
    r = _run(m)
    return 200, {'decisions': files_proposal.decisions(r['folder'])}


@route('POST', r'/organize/runs/(\d+)/decisions')
def files_decisions_restore(req, m, q, body):
    """Put the folder's decisions back to a saved set (going back to an earlier revision)."""
    from . import files_proposal
    r = _run(m)
    if not isinstance(body.get('decisions'), dict):
        raise HttpError(400, 'decisions must be an object')
    files_proposal.restore(r['folder'], body['decisions'])
    if r['status'] != 'done':
        return 200, {'ok': True}   # a new organization starts clean before its first analysis is done
    prop, _ = files_proposal.for_run(int(m.group(1)))
    return 200, {'proposal': _prop_out(prop)}


@route('POST', '/organize/sweep')
def org_sweep(req, m, q, body):
    return 202, {'folders': ORGANIZER.sweep()}


# ------------------------------------------------------------------ questions and rules

def _qid(m):
    q = questions.get(int(m.group(1)))
    if not q:
        raise HttpError(404, 'question not found')
    return q


@route('GET', '/questions')
def q_stack(req, m, q, body):
    org = q.get('organizer', [None])[0]
    job = q.get('job', [None])[0]
    folder = q.get('folder', [None])[0]
    if job:
        try:
            jid = int(job)
            if jobs.get_job(jid) and MODEL.ready:
                questions.photo_questions(jid)
        except Exception:
            traceback.print_exc()
    limit = max(1, min(int(q.get('limit', [str(questions.cap())])[0]), 50))
    tpl = [t for t in (q.get('templates', [''])[0] or '').split(',') if t] or None
    clarify = q.get('clarify', ['0'])[0] == '1' and org in questions.CLARIFY
    if clarify:
        tpl = list(questions.CLARIFY[org])
    # Clarify asks Claude's questions about this organizer's work, never one asked in a conversation.
    return 200, questions.stack(org, paths.normalize(folder) if folder else None, int(job) if job else None, limit, templates=tpl,
                                include_agent=not clarify)


@route('GET', '/questions/count')
def q_count(req, m, q, body):
    return 200, questions.counts()


@route('GET', r'/questions/(\d+)')
def q_get(req, m, q, body):
    return 200, {'question': _qid(m)}


@route('GET', r'/questions/(\d+)/evidence')
def q_evidence(req, m, q, body):
    """What a question shows as its evidence, for the owner's card (WP-C10): images by SHA-1 (their thumbnails), documents as
    a redacted snippet (identifiers blanked out, as Claude saw them; a sensitive one by name only), folders and projects
    by name. Read on this machine for the owner; nothing is sent and nothing goes to the ledger."""
    from . import agent_frame
    qq = _qid(m)
    out = []
    for e in (qq.get('meta') or {}).get('evidence') or []:
        x = {k: e.get(k) for k in ('ref', 'id', 'sha1', 'path', 'family', 'name') if e.get(k) is not None}
        if not x.get('path') and x.get('id'):
            r = db.conn().execute('SELECT path FROM files WHERE id = ?', (int(x['id']),)).fetchone()
            x['path'] = r['path'] if r else None
        if x.get('path'):
            x.setdefault('name', os.path.basename(x['path']))
        if x.get('family') == 'document' and x.get('path'):
            try:
                card = agent_frame.read_item(x['path'], 'samples', chars=600)['card']
                x['snippet'] = card.split('---\n', 1)[-1][:600]
            except (agent_frame.Refused, OSError, paths.PathError, ValueError) as err:
                x['why'] = str(err)[:120]
        out.append(x)
    return 200, {'question': qq['id'], 'evidence': out}


# ------------------------------------------------------------------ rules that persist (wave 4, WP-C11; rule.v2)

def _rule_items(body):
    from . import rules2
    try:
        folders = [paths.normalize(f) for f in (body.get('folders') or []) if isinstance(f, str)][:20]
    except paths.PathError as e:
        raise HttpError(400, str(e))
    return rules2.items_for(folders) if folders else []


def _aliases():
    from . import profiles_local
    try:
        prof = profiles_local.get() or {}
        return {e['id']: [e['name'], *(e.get('aliases') or [])] for e in prof.get('entities') or [] if e.get('id')}
    except Exception:
        return {}


@route('POST', '/agent/rules/test')
def rules_test(req, m, q, body):
    """Simulate a rule.v2 on the organization's items: what it would match and change, and its precision on labelled items."""
    from . import rules2
    try:
        return 200, {'simulation': rules2.simulate(body.get('rule') or {}, _rule_items(body), _aliases())}
    except ValueError as e:
        raise HttpError(400, str(e))


@route('POST', '/agent/rules/propose')
def rules_propose(req, m, q, body):
    """A rule.v2 an agent proposes: simulated, kept as proposed (it changes nothing), and asked at Clarify (R2)."""
    from . import rules2
    try:
        rule = rules2.check(body.get('rule') or {})
        sim = rules2.simulate(rule, _rule_items(body), _aliases())
        r = rules2.propose(rule, org=body.get('org'), by=str(body.get('by') or 'agent')[:40], measured={k: sim[k] for k in ('precision', 'coverage', 'matched', 'changes', 'n_labelled', 'at')})
    except ValueError as e:
        raise HttpError(400, str(e))
    qq = None
    if body.get('ask', True) and body.get('where'):
        qq = questions.ask_rule(r, sim, body['where'], body.get('folders') or [])
    return 201, {'rule': r, 'simulation': sim, 'question': qq}


@route('GET', '/rules2')
def rules2_list(req, m, q, body):
    from . import rules2
    states = tuple(x for x in (q.get('state', ['proposed,on,off'])[0] or '').split(',') if x in ('proposed', 'on', 'off', 'forgotten')) or ('proposed', 'on', 'off')
    return 200, {'rules': rules2.list_rules(states)}


@route('POST', r'/rules2/(r[0-9a-f]{10})/(approve|off|forget|simulate)')
def rules2_act(req, m, q, body):
    """The owner's: turn a rule on (its values written for the items given), off, forget it (every value it wrote goes), or
    simulate it again."""
    from . import rules2
    rid, act = m.group(1), m.group(2)
    if not rules2.get(rid):
        raise HttpError(404, f'no rule {rid}')
    try:
        if act == 'approve':
            out = rules2.approve(rid, _rule_items(body), _aliases())
        elif act == 'off':
            out = rules2.turn_off(rid)
        elif act == 'forget':
            out = rules2.forget(rid)
        else:
            out = {'rule': rules2.get(rid), 'simulation': rules2.simulate(rules2.get(rid), _rule_items(body), _aliases())}
    except ValueError as e:
        raise HttpError(409, str(e))
    if act in ('approve', 'off', 'forget'):
        questions._notify({'organizer': 'files', 'folder': None, 'template': 'rule2', 'source': 'rules'}, {'replan': True})
    return 200, out


@route('POST', '/agent/left')
def agent_left(req, m, q, body):
    """What stays where it is and why, and what was never looked at because it is sensitive (names, for the owner)."""
    from . import agent_frame
    org, folders, lo = _scope(body)
    return 200, _agent_call(agent_frame.left, org, folders, lo)


@route('POST', '/agent/corrections')
def agent_corrections(req, m, q, body):
    """An organization's corrections per 100 items, by facet (WP-C13b metrics)."""
    from . import drift
    try:
        folders = [paths.normalize(f) for f in (body.get('folders') or []) if isinstance(f, str)][:20]
    except paths.PathError as e:
        raise HttpError(400, str(e))
    return 200, drift.org_stats(folders, body.get('org'))


@route('POST', '/agent/drift')
def agent_drift(req, m, q, body):
    """Drift over the most recent organizations (newest first): a facet corrected in more than 5 % of their items is demoted."""
    from . import drift
    orgs = [o for o in (body.get('orgs') or []) if isinstance(o, dict)][:10]
    for o in orgs:
        try:
            o['folders'] = [paths.normalize(f) for f in o.get('folders') or [] if isinstance(f, str)][:20]
        except paths.PathError:
            o['folders'] = []
    return 200, {'drift': drift.update(orgs) if orgs else drift.state()}


@route('POST', '/questions/profile')
def q_profile(req, m, q, body):
    """A question from the library profile (the server's; WP-C10)."""
    try:
        return 201, {'question': questions.ask_profile(body)}
    except (ValueError, paths.PathError) as e:
        raise HttpError(400, str(e))


@route('POST', '/questions/ask')
def q_ask(req, m, q, body):
    try:
        return 201, {'question': questions.ask(body)}
    except (ValueError, paths.PathError) as e:
        raise HttpError(400, str(e))


@route('POST', r'/questions/(\d+)/(answer|skip|unsure|undo)')
def q_answer(req, m, q, body):
    qq = _qid(m)
    try:
        if m.group(2) == 'undo':
            return 200, questions.undo(qq['id'])
        return 200, questions.answer(qq['id'], body.get('value'), similar=bool(body.get('similar')),
                                     unsure=m.group(2) == 'unsure', skip=m.group(2) == 'skip')
    except ValueError as e:
        raise HttpError(400, str(e))


@route('GET', '/rules')
def r_list(req, m, q, body):
    return 200, {'rules': questions.list_rules(q.get('organizer', [None])[0])}


@route('DELETE', r'/rules/(\d+)')
def r_forget(req, m, q, body):
    r = questions.forget(int(m.group(1)))
    if not r:
        raise HttpError(404, 'rule not found')
    return 200, {'rule': r}


@route('POST', '/rules/reset')
def r_reset(req, m, q, body):
    org = body.get('organizer')
    if org not in (None, 'files', 'photos'):
        raise HttpError(400, 'organizer must be files or photos')
    return 200, {'forgotten': questions.reset(org)}


@route('POST', r'/jobs/(\d+)/set-aside')
def set_aside(req, m, q, body):
    """Bring set-aside burst shots back (the tile menu's "Not a duplicate")."""
    jid = _job(m)
    d = board.data(jid)
    shas = [d.by_id[i]['sha1'] for i in (int(x) for x in body.get('ids') or []) if i in d.by_id]
    with db.tx() as w:
        for s in shas:
            w.execute('DELETE FROM set_aside WHERE sha1 = ?', (s,))
    board.invalidate(jid)
    return 200, {'restored': len(shas)}


@questions.on_answer
def _refresh_photos(q, effects):
    if effects.get('job_id') is not None:
        board.invalidate(effects['job_id'])


def _ready():
    if MODEL.ready and MODEL.stale():
        MODEL.ready = False
    if not MODEL.ready:
        try:
            MODEL.load()
        except Exception as e:
            MODEL.error = f'{type(e).__name__}: {e}'
            raise HttpError(503, f'the classifier is not ready: {MODEL.error}')


# ------------------------------------------------------------------ server

class Handler(BaseHTTPRequestHandler):
    protocol_version = 'HTTP/1.1'
    server_version = 'afs-worker'

    def log_message(self, fmt, *args):
        pass

    def _send(self, status, payload):
        if isinstance(payload, tuple):
            ctype, data, cache = payload
        else:
            ctype, data, cache = 'application/json; charset=utf-8', json.dumps(payload, default=str).encode(), 'no-store'
        self.send_response(status)
        self.send_header('Content-Type', ctype)
        self.send_header('Content-Length', str(len(data)))
        self.send_header('Cache-Control', cache)
        self.end_headers()
        self.wfile.write(data)

    def _handle(self, method):
        u = urlparse(self.path)
        try:
            if u.path != '/health':
                got = self.headers.get('X-AFS-Token', '')
                if not TOKEN or not hmac.compare_digest(got.encode(), TOKEN.encode()):
                    raise HttpError(401, 'token required')
            length = int(self.headers.get('Content-Length') or 0)
            if length > 4 * 1024 * 1024:
                raise HttpError(413, 'body too large')
            raw = self.rfile.read(length) if length else b''
            try:
                body = json.loads(raw) if raw else {}
            except ValueError:
                raise HttpError(400, 'invalid JSON')
            if not isinstance(body, dict):
                raise HttpError(400, 'JSON object expected')
            q = parse_qs(u.query)
            for meth, rx, fn in ROUTES:
                if meth != method:
                    continue
                mm = rx.match(u.path)
                if mm:
                    status, payload = fn(self, mm, q, body)
                    return self._send(status, payload)
            raise HttpError(404, 'no such endpoint')
        except HttpError as e:
            self._send(e.status, {'error': str(e)})
        except (BrokenPipeError, ConnectionResetError):
            pass
        except Exception as e:
            traceback.print_exc()
            try:
                self._send(500, {'error': f'{type(e).__name__}: {e}'})
            except Exception:
                pass

    def do_GET(self):
        self._handle('GET')

    def do_POST(self):
        self._handle('POST')

    def do_PATCH(self):
        self._handle('PATCH')

    def do_DELETE(self):
        self._handle('DELETE')


def _warm():
    for attempt in range(60):
        try:
            MODEL.load()
            print(f'model ready: {len(MODEL.keys)} folders, {len(MODEL.terms)} tag terms, head={MODEL.head_active()}', flush=True)
            # The photo categories changed (decision 3): a trained head is retrained once from the same labels.
            rep = MODEL.retrain_if_flagged()
            if rep:
                jobs.reclassify()
                board.invalidate()
                print(f"head retrained for the new categories: accuracy {(rep.get('report') or {}).get('accuracy')}", flush=True)
            return
        except Exception as e:
            MODEL.error = f'{type(e).__name__}: {e}'
            print('model not ready yet:', MODEL.error, flush=True)
            time.sleep(min(30, 5 + attempt * 5))


def _scan_tools():
    """At start, then every 24 h (TOOLS.md §1)."""
    while True:
        try:
            tools_scan.scan(write_to=TOOLS_FILE)
        except Exception:
            traceback.print_exc()
        time.sleep(86_400)


def _primary():
    """Hold the primary lease: announce this worker's address to web (the UI's calls come here), check the
    integrations' health and look for new ones once a day (network probes, snapshot markers)."""
    import socket
    url = f'http://{socket.gethostname()}:{config.PORT}'
    started, last_probe = False, 0.0
    stop = threading.Event()
    while True:
        try:
            if jobq.hold('primary'):
                try:
                    web.post('/api/v1/internal/worker/announce', {'url': url, 'owner': jobq.OWNER})
                except Exception:
                    pass
                if not started:
                    threading.Thread(target=integrations.health_loop, args=(stop,), daemon=True, name='integrations-health').start()
                    started = True
                if time.time() - last_probe > 86_400:
                    last_probe = time.time()
                    try:
                        if config.INTEGRATIONS_NET_PROBES:
                            integrations.probe()
                        integrations.find_markers()
                    except Exception:
                        traceback.print_exc()
            elif started:
                stop.set()
                stop = threading.Event()
                started = False
        except Exception:
            traceback.print_exc()
        time.sleep(15)


def main():
    global TOKEN
    db.init()
    questions.init()
    TOKEN = _token()
    ro = nas_read_only()
    print(f'afs-worker on :{config.PORT}; roots {",".join(config.NAS_ROOTS)}; NAS read-only: {ro}; '
          f'photo space {providers.space() or "none (rules only)"}; resources {",".join(config.WORKER_RESOURCES)}', flush=True)
    if not ro:
        print('WARNING: a mount under the host mount is not read-only in this container', file=sys.stderr, flush=True)
    config.reload_roots(web.get)
    threading.Thread(target=_follow_volumes, daemon=True).start()
    threading.Thread(target=_warm, daemon=True).start()
    threading.Thread(target=_scan_tools, daemon=True, name='tools-scan').start()
    embed_jobs.init()
    jobq.init()
    first = jobq.hold('primary')
    jobq.start()
    if first:   # only one worker re-queues work interrupted by a restart (another may be running it)
        jobs.start()
        SUMMARIES.start()
    ORGANIZER.start(recover=first)
    threading.Thread(target=_primary, daemon=True, name='primary').start()
    srv = ThreadingHTTPServer(('0.0.0.0', config.PORT), Handler)
    srv.daemon_threads = True
    srv.serve_forever()


if __name__ == '__main__':
    main()
