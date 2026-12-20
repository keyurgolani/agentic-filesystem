"""Installs from the app (afs-apply serve on the host): when the admin says yes to a download in the app, the
server hands the request to this service, which runs the installer container in the deployment folder:

    docker compose --project-directory <AFS_HOME> run --rm -T --no-deps installer run <entry>

The service never downloads anything itself and never decides: the server sends only requests an admin
session approved (a consent row), this module checks the request again (state approved, consented) before it
starts, and the installer checks the consent and every sha256 once more. The installer reports progress and
the result to the server; this module reports only a run that ended before the installer could (Docker
missing, the image not built). Removals run `installer remove-pending` the same way.

It is on only where it can work: Docker on PATH, a compose file in AFS_HOME, and not inside the applier
container (AFS_HOST_ROOT). AFS_APPLIER_INSTALLS=0 turns it off.
"""
import os
import re
import shutil
import subprocess
import threading

ENTRY = re.compile(r'^[a-z0-9][a-z0-9._-]{0,80}$')
COMPOSE_FILES = ('compose.yaml', 'compose.yml', 'docker-compose.yml', 'docker-compose.yaml')
TIMEOUT_S = 3 * 3600


def available(cfg, env=None):
    """True when this applier can run the installer container on the host."""
    env = os.environ if env is None else env
    if env.get('AFS_APPLIER_INSTALLS', '1') == '0' or cfg.host_root:
        return False
    if not shutil.which('docker', path=env.get('PATH')):
        return False
    return any(os.path.isfile(os.path.join(cfg.home, f)) for f in COMPOSE_FILES)


def command(home, entry, remove=False):
    """The argument list (never a shell string): the entry id is checked against the manifest id pattern."""
    if remove:
        return ['docker', 'compose', '--project-directory', home, 'run', '--rm', '-T', '--no-deps', 'installer', 'remove-pending']
    if not ENTRY.match(entry or ''):
        raise ValueError(f'not a manifest entry id: {entry!r}')
    return ['docker', 'compose', '--project-directory', home, 'run', '--rm', '-T', '--no-deps', 'installer', 'run', entry]


class Runner:
    """One install at a time, in a background thread (an install can take minutes)."""

    def __init__(self, cfg, api, log, popen=subprocess.Popen):
        self.cfg, self.api, self.log, self.popen = cfg, api, log, popen
        self.lock = threading.Lock()
        self.busy = set()

    def submit(self, install_id, remove=False):
        with self.lock:
            if install_id in self.busy:
                return False
            self.busy.add(install_id)
        threading.Thread(target=self._run, args=(install_id, remove), daemon=True, name=f'install-{install_id}').start()
        return True

    def _run(self, install_id, remove):
        try:
            self.run_one(install_id, remove)
        finally:
            with self.lock:
                self.busy.discard(install_id)

    def run_one(self, install_id, remove=False):
        try:
            r = self.api.install(install_id)
        except Exception as e:
            self.log(f'install #{install_id}: not started: the server did not answer ({e})')
            return 'error'
        want = 'remove' if remove else 'approved'
        if r.get('state') != want or (not remove and not r.get('consented')):
            self.log(f'install #{install_id}: not started: the request is {r.get("state")}' + ('' if remove or r.get('consented') else ' without a consent'))
            return 'skipped'
        entry = r.get('entry_id') or ''
        try:
            argv = command(self.cfg.home, entry, remove=remove)
        except ValueError as e:
            self.log(f'install #{install_id}: refused: {e}')
            self._report(install_id, False, str(e), None)
            return 'refused'
        self.log(f'install #{install_id}: {"removing" if remove else "installing"} {entry} (docker compose run --rm installer in {self.cfg.home})')
        tail = []
        code = None
        try:
            p = self.popen(argv, cwd=self.cfg.home, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, stdin=subprocess.DEVNULL, text=True, errors='replace')
            for line in p.stdout:
                line = line.rstrip()
                if line:
                    tail = (tail + [line])[-12:]
            code = p.wait(timeout=TIMEOUT_S)
        except FileNotFoundError:
            self._report(install_id, False, 'docker is not installed on the host', None)
            return 'failed'
        except subprocess.TimeoutExpired:
            p.kill()
            self._report(install_id, False, f'the installer ran longer than {TIMEOUT_S // 3600} h and was stopped', None)
            return 'failed'
        except OSError as e:
            self._report(install_id, False, f'could not start docker compose: {e}', None)
            return 'failed'
        if code == 0:
            self.log(f'install #{install_id}: the installer finished ({entry})')
            self._report(install_id, True, None, 0)
            return 'done'
        last = next((x for x in reversed(tail) if not x.startswith(' ')), tail[-1] if tail else '')
        self.log(f'install #{install_id}: the installer exited with code {code}: {last[:300]}')
        self._report(install_id, False, f'the installer exited with code {code}: {last[:600]}' if last else f'the installer exited with code {code}', code)
        return 'failed'

    def _report(self, install_id, ok, error, code):
        try:
            self.api.install_result(install_id, ok, error=error, exit_code=code)
        except Exception as e:
            self.log(f'install #{install_id}: the result was not reported ({e})')
