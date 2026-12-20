"""The journal: one folder per plan in AFS_STATE_DIR (host-only; no container mounts it), with
log.jsonl (every op, its status and the facts needed to undo it). Runs are idempotent: a re-run
reads the log and skips what is done. undo.sh is still written for version 2 plans (one release);
`afs-apply undo <plan>` replays the log instead.
"""
import datetime as dt
import json
import os
import shlex


def log_dir(state_dir, plan):
    return os.path.join(state_dir, f"{plan.get('stamp') or dt.date.today().isoformat()}-agentic-filesystem-{plan['organizer']}-{plan['id']}")


def find_log_dir(state_dir, plan_id):
    """The journal folder of a plan id (any stamp and organizer), or None."""
    try:
        hits = [n for n in os.listdir(state_dir) if n.endswith('-' + plan_id) and '-agentic-filesystem-' in n]
    except OSError:
        return None
    return os.path.join(state_dir, sorted(hits)[-1]) if hits else None


def read(fp):
    """(done moves {(src, dst): entry}, created folders [path], header or None, undone: bool)."""
    done, dirs, header, undone = {}, [], None, False
    if os.path.exists(fp):
        with open(fp, encoding='utf-8') as f:
            for line in f:
                try:
                    e = json.loads(line)
                except ValueError:
                    continue
                op = e.get('op')
                if op == 'move' and e.get('status') in ('done', 'already'):
                    done[(e['src'], e['dst'])] = e
                elif op == 'mkdir' and e.get('status') == 'done':
                    dirs.append(e['path'])
                elif op == 'undo-rmdir' and e.get('status') == 'done' and e.get('path') in dirs:
                    dirs.remove(e['path'])
                elif op == 'plan':
                    header = e
                elif op == 'undo' and e.get('status') == 'done':
                    done.pop((e['src'], e['dst']), None)
                elif op == 'undo-run':
                    undone = e.get('status') == 'done'
                elif op == 'run' and e.get('status') == 'started':
                    undone = False
    return done, dirs, header, undone


class Journal:
    def __init__(self, path, dry_run=False):
        self.dir = path
        self.fp = os.path.join(path, 'log.jsonl')
        self.f = None
        if not dry_run:
            os.makedirs(path, mode=0o700, exist_ok=True)
            self.f = open(self.fp, 'a', encoding='utf-8')

    def write(self, entry):
        entry['t'] = dt.datetime.now().isoformat(timespec='seconds')
        if self.f:
            self.f.write(json.dumps(entry, ensure_ascii=False) + '\n')
            self.f.flush()
            os.fsync(self.f.fileno())

    def close(self):
        if self.f:
            self.f.close()
            self.f = None


def trash_info(plan, done, to_fs=lambda p: p):
    """Desktop Trash entries for xdg recycling: one .trashinfo per plan folder, so the desktop's
    Trash lists it. Restore with `afs-apply undo`: the desktop would put the whole folder back in one place."""
    from urllib.parse import quote
    tag = f"agentic-filesystem-{plan.get('stamp') or ''}-{plan['id']}"
    out = []
    for (_, d), e in done.items():
        if e.get('kind') != 'recycle' or '#recycle' in d.split('/') or '.afs-recycle' in d.split('/'):
            continue
        i = d.find('/files/' + tag)
        if i < 0:
            continue
        trash = d[:i]
        info = os.path.join(trash, 'info', tag + '.trashinfo')
        if info in out:
            continue
        top = trash[:-len('/.local/share/Trash')] if trash.endswith('/.local/share/Trash') else os.path.dirname(trash)
        try:
            os.makedirs(to_fs(os.path.dirname(info)), exist_ok=True)
            if not os.path.exists(to_fs(info)):
                with open(to_fs(info), 'w', encoding='utf-8') as f:
                    f.write('[Trash Info]\nPath=' + quote(os.path.join(top or '/', tag)) + '\nDeletionDate=' +
                            dt.datetime.now().strftime('%Y-%m-%dT%H:%M:%S') + '\n')
            out.append(info)
        except OSError:
            pass
    return out


def write_undo_sh(fp, done, dirs, plan_id, infos=()):
    """A shell undo for version 2 plans (kept for one release; `afs-apply undo` is the new way)."""
    lines = [
        '#!/bin/sh',
        f'# Undo plan {plan_id}: moves every file back, newest first, then removes the folders the',
        '# plan created if they are empty. Never overwrites: a move whose old place is taken again is',
        '# reported and left alone. The same as `afs-apply undo ' + plan_id + '`.',
        'set -u',
        'n=0; kept=0',
    ]
    for (src, dst), _ in reversed(list(done.items())):
        q_src, q_dst = shlex.quote(src), shlex.quote(dst)
        lines.append(
            f'if [ -e {q_dst} ] && [ ! -e {q_src} ]; then mkdir -p "$(dirname {q_src})" && mv -n -- {q_dst} {q_src} && n=$((n+1)); '
            f'elif [ -e {q_dst} ]; then echo "kept (old place taken): "{q_dst} >&2; kept=$((kept+1)); fi')
    for d in reversed(dirs):
        lines.append(f'rmdir -- {shlex.quote(d)} 2>/dev/null || true')
    for i in infos:
        lines.append(f'rm -f -- {shlex.quote(i)}')
    lines.append('echo "moved back: $n; left alone: $kept"')
    tmp = fp + '.tmp'
    with open(tmp, 'w', encoding='utf-8') as f:
        f.write('\n'.join(lines) + '\n')
    os.chmod(tmp, 0o700)
    os.replace(tmp, fp)
