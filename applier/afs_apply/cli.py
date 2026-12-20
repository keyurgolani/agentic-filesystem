"""afs-apply: the only command that changes files (Python 3 stdlib only).

    afs-apply <plan> [--dry-run] [--file PATH]   apply a plan (rename only; never copies, overwrites or deletes)
    afs-apply undo <plan>                        put everything back from the plan's journal
    afs-apply status <plan>                      what the journal says about a plan
    afs-apply validate <file>                    check a plan file against this applier's policy (JSON out)

Settings (policy, journal folder) come from the environment or the deployment's .env, never from the
plan. Exit status: 0 everything done, 2 some ops skipped (see the summary), 1 refused or usage error.
"""
import argparse
import io
import json
import os
import shlex
import sys

from . import journal as J
from .config import Config
from .engine import apply as _apply, undo as _undo
from .plan import Refused, load_file, parse, sha256
from .validate import validate

PROG = os.path.basename(sys.argv[0] or 'afs-apply')


def load_plan(plan_id, cfg=None):
    cfg = cfg or Config()
    return load_file(plan_id, cfg.plans_dirs())


def apply_plan(plan, dry_run=False, out=None, rename=None, cfg=None, blocked=None):
    cfg = cfg or Config()
    if '_invariants' not in plan:
        from .plan import derive
        derive(plan)
    applied = None
    if plan.get('_source') and not dry_run:
        applied = os.path.join(os.path.dirname(plan['_source']), f"{plan['id']}.applied.jsonl")
    return _apply(plan, cfg, dry_run=dry_run, out=out, rename=rename, applied_fp=applied, blocked=blocked)


def _refresh_args(plan, refresh):
    tops = sorted({d for d in refresh if not any(d != o and (d + '/').startswith(o + '/') for o in refresh)})
    if len(tops) > 6:
        # Many folders: refresh the plan's folder (a refresh re-reads small subtrees fully) plus anything outside it.
        inside = [d for d in tops if (d + '/').startswith(plan['folder'] + '/')]
        tops = sorted({plan['folder'], *[d for d in tops if d not in inside]})
    return ' '.join(f'--refresh {shlex.quote(d)}' for d in tops[:40])


def print_summary(plan, res, dry_run, stdout=sys.stdout):
    verb = 'would do' if dry_run else 'done'
    c = res.counts
    stdout.write(f"plan {plan['id']} ({plan['organizer']}): {plan.get('title') or ''}  [{plan.get('folder')}]\n")
    by = ', '.join(f'{k} {c[k]}' for k in ('created', 'moved', 'renamed', 'recycled') if c.get(k))
    stdout.write(f"  {verb} {c['done']}{f' ({by})' if by else ''}, already done {c['already']}, skipped {c['skipped']}, errors {c['errors']} (of {len(plan['ops'])} ops)\n")
    for p in res.problems[:15]:
        stdout.write(f'  ! {p}\n')
    if len(res.problems) > 15:
        stdout.write(f'  ! ... and {len(res.problems) - 15} more (see the log)\n')
    if not dry_run:
        stdout.write(f'  log:  {res.log_dir}/log.jsonl\n')
        stdout.write(f"  undo: afs-apply undo {plan['id']}" + (f'   (or {res.log_dir}/undo.sh)' if plan.get('version') == 2 else '') + '\n')
        if res.refresh:
            stdout.write('  refresh: ' + _refresh_args(plan, res.refresh) + '\n')


def main(argv=None, rename=None):
    argv = list(sys.argv[1:] if argv is None else argv)
    if argv[:1] == ['undo']:
        return cmd_undo(argv[1:], rename)
    if argv[:1] == ['status']:
        return cmd_status(argv[1:])
    if argv[:1] == ['validate']:
        return cmd_validate(argv[1:])
    if argv[:1] == ['serve']:
        from .serve import main as serve_main
        return serve_main(argv[1:])
    if argv[:1] == ['scan-host']:
        from .hostscan import main as scan_main
        return scan_main(argv[1:])
    ap = argparse.ArgumentParser(prog=PROG, description='Apply an Agentic Filesystem plan (rename only; never copies, overwrites or deletes).')
    ap.add_argument('plan')
    ap.add_argument('--dry-run', action='store_true', help='check everything and print the moves; change nothing')
    ap.add_argument('--file', help='read the plan from this file (with --dry-run; applying needs AFS_APPLIER_ALLOW_FILE=1)')
    args = ap.parse_args(argv)
    api = None
    try:
        cfg = Config()
        if args.file:
            if not args.dry_run and os.environ.get('AFS_APPLIER_ALLOW_FILE') != '1':
                raise Refused('--file only with --dry-run: approved plans come from the app', 'not_approved')
            with open(args.file, 'rb') as f:
                data = f.read()
            plan = parse(data, args.plan)
            plan['_sha256'] = sha256(data)
        elif cfg.api_mode:
            from .client import Api, check_approved
            api = Api(cfg)
            plan = api.plan(args.plan)
            if not args.dry_run:
                check_approved(plan)
            elif not plan.get('_approval'):
                print(f"{PROG}: note: plan {args.plan} is not approved yet (a dry run changes nothing)", file=sys.stderr)
        else:
            plan = load_plan(args.plan, cfg)
        out = sys.stdout if args.dry_run and len(plan['ops']) <= 400 else io.StringIO()
        blocked = None
        if api:
            # The server's pre-flight: sources a torrent is seeding or another app owns stay where they are.
            try:
                blocked = api.preflight(plan['id'])
            except Refused as e:
                if e.code != 'http_404' and not args.dry_run:
                    raise Refused(f'the pre-flight check failed ({e}); nothing was changed: try again', 'preflight')
                if e.code != 'http_404':
                    print(f'{PROG}: note: the pre-flight check failed ({e}); a real run would wait', file=sys.stderr)
            for src, why in list((blocked or {}).items())[:10]:
                print(f'{PROG}: stays: {why}: {src}', file=sys.stderr)
        if api and not args.dry_run:
            api.set_state(plan['id'], 'applying', 'cli')
        try:
            res = apply_plan(plan, dry_run=args.dry_run, out=out, rename=rename, cfg=cfg, blocked=blocked)
        except Refused as e:
            if api and not args.dry_run:
                api.result(plan['id'], {'status': 'refused', 'problems': [str(e)], 'counts': {}}, 'cli')
            raise
        if api and not args.dry_run:
            api.result(plan['id'], res.as_dict(), 'cli')
    except Refused as e:
        print(f'{PROG}: refused: {e}', file=sys.stderr)
        for r in getattr(e, 'all', [])[1:10]:
            print(f'{PROG}: also: {r.message}', file=sys.stderr)
        return 1
    except OSError as e:
        print(f'{PROG}: {e}', file=sys.stderr)
        return 1
    print_summary(plan, res, args.dry_run)
    return 0 if res.status == 'done' else 2


def cmd_undo(argv, rename=None):
    ap = argparse.ArgumentParser(prog=f'{PROG} undo', description='Move everything a plan moved back to where it was.')
    ap.add_argument('plan')
    args = ap.parse_args(argv)
    cfg = Config()
    try:
        r = _undo(args.plan, cfg, out=sys.stdout, rename=rename)
    except Refused as e:
        print(f'{PROG}: {e}', file=sys.stderr)
        return 1
    if cfg.api_mode:
        try:
            from .client import Api
            Api(cfg).result(args.plan, {'status': 'undone', 'counts': r['counts'], 'problems': r['problems'], 'refresh': r['refresh'],
                                        'moves': r['moves'], 'log_dir': r['log_dir']}, 'cli')
        except Refused as e:
            print(f'{PROG}: undone, but the app was not told: {e}', file=sys.stderr)
    c = r['counts']
    kept = f", kept {c['dirs_kept']} folder(s) that are no longer empty" if c.get('dirs_kept') else ''
    print(f"undo {args.plan}: moved back {c['moved_back']}, removed {c['removed_dirs']} empty folder(s){kept}, "
          f"left alone {c['left']}, gone {c['gone']}")
    print(f"  log:  {r['log_dir']}/log.jsonl")
    if r['refresh']:
        print('  refresh: ' + ' '.join(f'--refresh {shlex.quote(d)}' for d in r['refresh'][:40]))
    return 0 if not c['left'] and not c['gone'] else 2


def cmd_status(argv):
    ap = argparse.ArgumentParser(prog=f'{PROG} status')
    ap.add_argument('plan')
    args = ap.parse_args(argv)
    cfg = Config()
    ldir = J.find_log_dir(cfg.state_dir, args.plan)
    if not ldir:
        print(f'plan {args.plan}: not applied on this host (no journal in {cfg.state_dir})')
        return 0
    done, dirs, _, undone = J.read(os.path.join(ldir, 'log.jsonl'))
    skipped = 0
    with open(os.path.join(ldir, 'log.jsonl'), encoding='utf-8') as f:
        for line in f:
            try:
                e = json.loads(line)
            except ValueError:
                continue
            skipped += e.get('status') == 'skipped'
    print(f"plan {args.plan}: {'undone' if undone else 'applied'}; {len(done)} moves in the journal, {len(dirs)} folders created, {skipped} skips logged")
    print(f'  log:  {ldir}/log.jsonl')
    return 0


def cmd_validate(argv):
    ap = argparse.ArgumentParser(prog=f'{PROG} validate')
    ap.add_argument('file')
    args = ap.parse_args(argv)
    try:
        with open(args.file, 'rb') as f:
            plan = parse(f.read())
    except (OSError, Refused) as e:
        print(json.dumps({'ok': False, 'refusals': [{'code': 'bad_plan', 'message': str(e)}]}))
        return 1
    rs = validate(plan, Config().policy)
    print(json.dumps({'ok': not rs, 'refusals': [r.as_dict() for r in rs]}, ensure_ascii=False))
    return 0 if not rs else 1
