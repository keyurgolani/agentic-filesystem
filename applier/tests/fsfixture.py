"""Two real filesystems ("volumes") and a bind-mounted folder for tests.

With unprivileged user namespaces (Linux), a test re-runs a script under `unshare -rm` that mounts
two tmpfs at <tmp>/A and <tmp>/B and binds <tmp>/A/sub at <tmp>/C. Elsewhere it falls back to two
existing filesystems (a temp dir and /dev/shm) and no bind mount.
"""
import json
import os
import shutil
import subprocess
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
APPLIER = os.path.dirname(HERE)


def unshare_ok():
    if not shutil.which('unshare') or sys.platform != 'linux':
        return False
    try:
        r = subprocess.run(['unshare', '-rm', 'true'], capture_output=True, timeout=10)
        return r.returncode == 0
    except (OSError, subprocess.TimeoutExpired):
        return False


PRELUDE = r'''
import json, os, subprocess, sys
sys.path.insert(0, {applier!r})
tmp = {tmp!r}
A, B, C = (os.path.join(tmp, x) for x in 'ABC')
for d in (A, B, C):
    os.makedirs(d, exist_ok=True)
subprocess.run(['mount', '-t', 'tmpfs', 'afs-a', A], check=True)
subprocess.run(['mount', '-t', 'tmpfs', 'afs-b', B], check=True)
os.makedirs(os.path.join(A, 'sub'))
subprocess.run(['mount', '--bind', os.path.join(A, 'sub'), C], check=True)
'''


def run_in_volumes(body, timeout=60):
    """Run `body` (Python, with A, B, C defined, the applier importable) on two tmpfs volumes and a
    bind mount; returns what it printed last as JSON. Raises unittest.SkipTest without unshare."""
    import unittest
    if not unshare_ok():
        raise unittest.SkipTest('needs unprivileged user namespaces (unshare -rm)')
    tmp = tempfile.mkdtemp(prefix='afs-vols-')
    try:
        code = PRELUDE.format(applier=APPLIER, tmp=tmp) + '\n' + body
        r = subprocess.run(['unshare', '-rm', sys.executable, '-c', code], capture_output=True, text=True, timeout=timeout)
        if r.returncode != 0:
            raise AssertionError(f'volume script failed ({r.returncode}):\n{r.stderr[-3000:]}')
        return json.loads(r.stdout.strip().splitlines()[-1])
    finally:
        shutil.rmtree(tmp, ignore_errors=True)
