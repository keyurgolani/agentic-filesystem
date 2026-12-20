"""The applier's own settings: the process environment, else the deployment's .env (only keys that
are settings in schemas/config.v1.json, never secrets), resolved by afs_apply.settings.

The policy (writable volumes, recycle strategy, home folders) always comes from here, never from a
plan. AFS_HOME is the deployment folder: set explicitly, or the folder above the bin/ link the
command was started from (when it holds a .env or data/), or the current folder.
"""
import os
import sys

from . import settings
from .volumes import VolumePolicy

# Wiring that is not a typed setting: where plans and tokens live, and the server's URL.
WIRING = ('AFS_HOME', 'AFS_DATA', 'AFS_URL', 'AFS_PORT', 'APP_PORT', 'AFS_HOST_ROOT', 'AFS_APPLIER_TOKEN_FILE')


def afs_home(env=None):
    env = os.environ if env is None else env
    if env.get('AFS_HOME'):
        return os.path.abspath(os.path.expanduser(env['AFS_HOME']))
    cand = os.path.dirname(os.path.dirname(os.path.abspath(sys.argv[0] or '.')))
    if any(os.path.exists(os.path.join(cand, x)) for x in ('.env', 'data')):
        return cand
    return os.getcwd()


def _allowed_names():
    names = set(WIRING) | {'AFS_LOCKED', 'NAS_ROOTS', 'AFS_WRITE_ROOTS', 'AFS_VOLUMES_LOCK', 'AFS_VOLUME_MODE'}
    for d in settings.keys().values():
        if not d.get('x-secret'):
            names.add(d['x-env'])
            names.update(d.get('x-aliases') or [])
    return names


def env_file(home):
    """The settings keys of <home>/.env (values stay in this process; nothing is printed)."""
    out, allowed = {}, _allowed_names()
    try:
        with open(os.path.join(home, '.env'), encoding='utf-8') as f:
            for line in f:
                line = line.strip()
                if not line or line.startswith('#') or '=' not in line:
                    continue
                k, v = line.split('=', 1)
                k, v = k.strip(), v.strip()
                if k.startswith('export '):
                    k = k[7:].strip()
                if k not in allowed:
                    continue
                if len(v) >= 2 and v[0] == v[-1] and v[0] in '\'"':
                    v = v[1:-1]
                out[k] = v
    except OSError:
        pass
    return out


class Config:
    def __init__(self, env=None, log_deprecated=False):
        env = dict(os.environ if env is None else env)
        self.home = afs_home(env)
        merged = {**env_file(self.home), **env}
        self.env = merged
        self.values = settings.values(merged, log=log_deprecated)
        data = merged.get('AFS_DATA') or 'data'
        self.data = os.path.normpath(data if os.path.isabs(data) else os.path.join(self.home, data))
        state = os.path.expanduser(self.values['applier.state_dir'])
        self.state_dir = os.path.normpath(state if os.path.isabs(state) else os.path.join(self.home, state))
        # Inside the applier container the host's paths live under a prefix (e.g. /host); on the host it is empty.
        self.host_root = (merged.get('AFS_HOST_ROOT') or '').rstrip('/')
        self.policy = VolumePolicy.from_values(self.values, to_fs=lambda p: self.host_root + p)
        port = merged.get('AFS_PORT') or merged.get('APP_PORT') or '10109'
        self.url = (merged.get('AFS_URL') or f'http://127.0.0.1:{port}').rstrip('/')
        self.mode = self.values['applier.mode']

    @property
    def api_mode(self):
        """Plans and approvals come from the web API once the data folder is split (an applier token
        exists); a phase 1/2 deployment keeps reading plan files from data/plans."""
        import os as _os
        return _os.path.exists(self.token_file('applier')) or _os.path.isdir(_os.path.join(self.data, 'server'))

    def plans_dirs(self):
        """Folders that may hold plan files (since the data split: data/server/plans)."""
        return [os.path.join(self.data, 'server', 'plans'), os.path.join(self.data, 'plans')]

    def token_file(self, name='applier'):
        explicit = self.env.get('AFS_APPLIER_TOKEN_FILE')
        if explicit and name == 'applier':
            return explicit
        return os.path.join(self.data, 'server', 'secrets', f'{name}.token')
