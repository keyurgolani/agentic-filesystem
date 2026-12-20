"""The sidebar's Organizers list: the recent Photos jobs and Files organizer runs, each with where it stands.

The worker knows its own side (running, paused, failed, finished; open questions; what is left to decide; the
latest plan it sent). The web server adds the plan's state from app.db (approved, applying, applied, refused,
undone), so the status the sidebar shows is the real one: running, needs you, done or failed.
"""
import json

from . import db, jobs

LIMIT = 8
CLARIFY_PHOTOS = ('P2', 'P3', 'P6', 'P7', 'P8', 'P9', 'agent')
CLARIFY_MAX = 7


def _latest_plans():
    """{job_id: {id, created_at}}: the newest plan per photos job (job_id > 0) and files run (job_id = -run)."""
    out = {}
    for r in db.conn().execute('SELECT id, job_id, created_at FROM plans ORDER BY created_at'):
        out[r['job_id']] = {'id': r['id'], 'created_at': r['created_at']}
    return out


def _open_questions():
    by_job, by_run, by_folder = {}, {}, {}
    try:
        rows = db.conn().execute("SELECT organizer, job_id, run_id, folder, template FROM questions WHERE state = 'open'").fetchall()
    except Exception:
        return by_job, by_run, by_folder
    for r in rows:
        if r['organizer'] == 'photos' and r['job_id']:
            # Only the questions Clarify asks (at most a page of them); the rest live on a duplicate group or in Review.
            if r['template'] in CLARIFY_PHOTOS:
                by_job[r['job_id']] = min(by_job.get(r['job_id'], 0) + 1, CLARIFY_MAX)
        elif r['organizer'] == 'files':
            # Clarify asks at most a page of them; the rest are assumptions with their defaults.
            if r['run_id']:
                by_run[r['run_id']] = min(by_run.get(r['run_id'], 0) + 1, CLARIFY_MAX)
            if r['folder']:
                by_folder[r['folder']] = min(by_folder.get(r['folder'], 0) + 1, CLARIFY_MAX)
    return by_job, by_run, by_folder


def _photos(plans, qjob, limit):
    out = []
    for j in jobs.list_jobs(max(limit, 50))[:limit]:
        c = j.get('counts') or {}
        st = j['status']
        state = ('running' if st in jobs.ACTIVE else 'paused' if st == 'paused' else 'stopped' if st == 'cancelled'
                 else 'failed' if st == 'error' else 'finished')
        total = max(0, (c.get('photos') or 0) - (c.get('small') or 0))
        if st in jobs.ACTIVE:
            detail = f"Analysing {c.get('done') or 0:,} of {total:,}" if st == 'analyzing' else 'Scanning the folder' if st == 'scanning' else 'Queued'
        elif st == 'error':
            detail = (j.get('error') or 'the analysis failed')[:160]
        else:
            detail = f"{c.get('photos') or 0:,} photos"
        # Truthful progress for the organization's status line: done of total, the rate and time left while it
        # runs, and a heartbeat (the job's row moves on every saved count).
        prog = {'done': c.get('done') or 0, 'total': total, 'rate': j.get('rate'), 'eta_s': j.get('eta_s'), 'phase': j.get('phase')} if st in jobs.ACTIVE else None
        out.append({'kind': 'photos', 'id': j['id'], 'folder': j['folder'], 'state': state, 'detail': detail,
                    'created_at': j['created_at'], 'updated_at': j['updated_at'], 'finished_at': j.get('finished_at') or j['updated_at'],
                    'heartbeat': j['updated_at'], 'progress': prog,
                    'plan': plans.get(j['id']), 'questions': qjob.get(j['id'], 0), 'pending': c.get('photos') or 0})
    return out


def _files(plans, qrun, qfolder, limit):
    out = []
    rows = db.conn().execute('SELECT id FROM org_runs WHERE sweep = 0 AND id IN (SELECT MAX(id) FROM org_runs WHERE sweep = 0 GROUP BY folder) '
                             'ORDER BY updated_at DESC LIMIT ?', (limit,)).fetchall()
    for (rid,) in rows:
        r = db.conn().execute('SELECT id, folder, status, created_at, updated_at, progress, result, error FROM org_runs WHERE id = ?', (rid,)).fetchone()
        prog = json.loads(r['progress'] or 'null') or {}
        res = json.loads(r['result']) if r['result'] else None
        dismissed = {x['card'] for x in db.conn().execute("SELECT card FROM org_cards WHERE run_id = ? AND state = 'dismissed'", (rid,))}
        cards = [c for c in (res or {}).get('cards', []) if c['id'] not in dismissed]
        st = r['status']
        state = 'running' if st in ('queued', 'running') else 'failed' if st == 'error' else 'finished'
        if st == 'queued':
            detail = 'Queued'
        elif st == 'running':
            ph = prog.get('phase')
            detail = {'protections': 'Checking folders other apps manage', 'hashing': f"Comparing {prog.get('done', 0):,} of {prog.get('total', 0):,} files",
                      'suggestions': 'Building suggestions', 'understanding': 'Working out what each part is',
                      'measuring': 'Measuring projects and caches'}.get(ph, f"Scanning · {prog.get('files', 0):,} files")
        elif st == 'error':
            detail = (r['error'] or 'the analysis failed')[:160]
        else:
            intake = int((res.get('intake_docs') if isinstance(res, dict) else 0) or 0)
            chosen = _answered_changes(r['folder'])
            detail = f'{len(cards)} suggestion{"" if len(cards) == 1 else "s"}' if cards else f'{intake:,} document{"" if intake == 1 else "s"} to file' if intake else \
                'Changes you chose' if chosen else 'Nothing to tidy'
        progress = None
        if st == 'running' and prog.get('phase') == 'hashing' and prog.get('total'):
            progress = {'done': prog.get('done', 0), 'total': prog.get('total'), 'phase': 'hashing'}
        elif st == 'running':
            progress = {'done': None, 'total': None, 'phase': prog.get('phase'), 'files': prog.get('files')}
        out.append({'kind': 'files', 'id': rid, 'folder': r['folder'], 'state': state, 'detail': detail, 'created_at': r['created_at'],
                    'updated_at': r['updated_at'], 'finished_at': r['updated_at'],
                    'heartbeat': max(r['updated_at'] or 0, prog.get('at') or 0), 'progress': progress,
                    'plan': plans.get(-rid), 'questions': qrun.get(rid, 0) or qfolder.get(r['folder'], 0),
                    'pending': len(cards) + (1 if (res.get('intake_docs') if isinstance(res, dict) else 0) else 0) + (1 if st == 'done' and _answered_changes(r['folder']) else 0)})
    return out


def _answered_changes(folder):
    """Whether the owner chose a change at Clarify that the proposal carries out (wave 4: pull a backup's projects out, merge
    two folders): the run has work even with no suggestion card."""
    from . import paths, questions
    try:
        for r in questions.list_rules('files'):
            if not r['folder'] or not paths.is_within(r['folder'], folder):
                continue
            if r['key'] == 'choice:pull_projects' and r['value'] == 'pull' or r['key'] == 'choice:merge_into' and isinstance(r['value'], dict) and r['value'].get('merge'):
                return True
    except Exception:
        return False
    return False


def organizers(all_runs=False):
    """The sidebar's list (LIMIT of each), or every photos job and the latest files run of every folder (all_runs:
    the web server's organizations follow these, and import the ones they don't know yet)."""
    plans = _latest_plans()
    qjob, qrun, qfolder = _open_questions()
    limit = 500 if all_runs else LIMIT
    items = _photos(plans, qjob, limit) + _files(plans, qrun, qfolder, limit)
    items.sort(key=lambda o: -(o['updated_at'] or 0))
    return items if all_runs else items[:LIMIT * 2]
