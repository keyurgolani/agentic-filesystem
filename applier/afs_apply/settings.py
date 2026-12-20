"""Settings from schemas/config.v1.json (stdlib only; shared by the applier and the worker).

Precedence: the key's default < the environment (its x-env name, then the deprecated x-aliases)
< UI values (passed in by the caller). Keys matching AFS_LOCKED (comma-separated globs) ignore UI
values, and so do keys with x-ui-editable false. server/src/settings.js implements the same rules;
server/test/settings.test.mjs checks that both give the same answers.
"""
import fnmatch
import json
import os
import sys

_SCHEMA = None
MODE_WORDS = {'all': 'host', 'host': 'host', 'folders': 'folders'}


def schema_path():
    if os.environ.get('AFS_SCHEMAS_DIR'):
        return os.path.join(os.environ['AFS_SCHEMAS_DIR'], 'config.v1.json')
    here = os.path.dirname(os.path.abspath(__file__))
    for up in (here, os.path.dirname(here), os.path.dirname(os.path.dirname(here))):
        p = os.path.join(up, 'schemas', 'config.v1.json')
        if os.path.exists(p):
            return p
    raise FileNotFoundError('schemas/config.v1.json not found (set AFS_SCHEMAS_DIR)')


def schema():
    global _SCHEMA
    if _SCHEMA is None:
        with open(schema_path(), encoding='utf-8') as f:
            _SCHEMA = json.load(f)
    return _SCHEMA


def keys():
    return schema()['properties']


class SettingError(ValueError):
    pass


def parse(defn, raw):
    """A typed value from an environment string or a JSON value (UI)."""
    if isinstance(defn['type'], list):
        # A nullable key (type [x, "null"], e.g. an optional money limit): None, '' or none/null/off is None.
        if raw is None or (isinstance(raw, str) and raw.strip().lower() in ('', 'null', 'none', 'off')):
            return None
        return parse({**defn, 'type': next(x for x in defn['type'] if x != 'null')}, raw)
    t = defn['type']
    if t == 'array':
        if isinstance(raw, list):
            vals = [str(x).strip() for x in raw]
        else:
            s = str(raw).strip()
            if s.startswith('['):
                try:
                    vals = [str(x).strip() for x in json.loads(s)]
                except ValueError:
                    raise SettingError('not a JSON list')
            else:
                vals = [x.strip() for x in s.split(',')]
        return [v for v in vals if v]
    if t == 'integer':
        if isinstance(raw, bool):
            raise SettingError('not an integer')
        if isinstance(raw, int):
            v = raw
        else:
            s = str(raw).strip()
            if not s.lstrip('-').isdigit():
                raise SettingError(f'not an integer: {s!r}')
            v = int(s)
    elif t == 'number':
        if isinstance(raw, bool):
            raise SettingError('not a number')
        try:
            v = float(raw)
        except (TypeError, ValueError):
            raise SettingError(f'not a number: {raw!r}')
        if v != v or v in (float('inf'), float('-inf')):
            raise SettingError('not a finite number')
    elif t == 'boolean':
        if isinstance(raw, bool):
            return raw
        s = str(raw).strip().lower()
        if s in ('1', 'true', 'yes', 'on'):
            return True
        if s in ('0', 'false', 'no', 'off'):
            return False
        raise SettingError(f'not a boolean: {raw!r}')
    else:
        v = str(raw).strip() if not isinstance(raw, str) else raw.strip()
        if 'enum' in defn and v not in defn['enum']:
            raise SettingError(f"must be one of {', '.join(defn['enum'])}")
        return v
    if 'minimum' in defn and v < defn['minimum']:
        raise SettingError(f"must be at least {defn['minimum']}")
    if 'maximum' in defn and v > defn['maximum']:
        raise SettingError(f"must be at most {defn['maximum']}")
    return v


def _set(env, name):
    v = env.get(name)
    return v is not None and str(v).strip() != ''


def locked_globs(env):
    globs = [g.strip() for g in str(env.get('AFS_LOCKED') or '').split(',') if g.strip()]
    if str(env.get('AFS_VOLUMES_LOCK') or '').strip().lower() in ('1', 'true', 'yes'):
        globs.append('volumes.*')
    return globs


def is_locked(key, env):
    return any(fnmatch.fnmatchcase(key, g) for g in locked_globs(env))


def from_env(key, defn, env, warn=None):
    """(value, env name) from the environment, or None. Empty values count as unset."""
    if key == 'volumes.mode':
        if _set(env, 'AFS_VOLUME_MODE'):
            return parse(defn, env['AFS_VOLUME_MODE']), 'AFS_VOLUME_MODE'
        legacy = str(env.get('AFS_VOLUMES') or '').strip().lower()
        if legacy in MODE_WORDS:
            if warn:
                warn('AFS_VOLUMES=' + legacy, 'AFS_VOLUME_MODE')
            return MODE_WORDS[legacy], 'AFS_VOLUMES'
        return None
    if key == 'volumes.folders':
        if _set(env, 'AFS_VOLUMES') and str(env['AFS_VOLUMES']).strip().lower() not in MODE_WORDS:
            return parse(defn, env['AFS_VOLUMES']), 'AFS_VOLUMES'
        if _set(env, 'NAS_ROOTS'):
            if warn:
                warn('NAS_ROOTS', 'AFS_VOLUMES')
            return parse(defn, env['NAS_ROOTS']), 'NAS_ROOTS'
        return None
    if key == 'volumes.writable':
        if _set(env, 'AFS_WRITABLE_VOLUMES'):
            return parse(defn, env['AFS_WRITABLE_VOLUMES']), 'AFS_WRITABLE_VOLUMES'
        legacy = (parse(defn, env['NAS_ROOTS']) if _set(env, 'NAS_ROOTS') else []) + \
                 (parse(defn, env['AFS_WRITE_ROOTS']) if _set(env, 'AFS_WRITE_ROOTS') else [])
        if legacy:
            if warn:
                warn('NAS_ROOTS/AFS_WRITE_ROOTS as writable places', 'AFS_WRITABLE_VOLUMES')
            return list(dict.fromkeys(legacy)), 'NAS_ROOTS+AFS_WRITE_ROOTS'
        return None
    if key == 'volumes.recycle':
        if _set(env, 'AFS_RECYCLE'):
            return parse(defn, env['AFS_RECYCLE']), 'AFS_RECYCLE'
        if _set(env, 'NAS_ROOTS') and not _set(env, 'AFS_WRITABLE_VOLUMES'):
            shares = parse({'type': 'array'}, env['NAS_ROOTS'])
            return ','.join(['xdg'] + [s.rstrip('/') + '=synology' for s in shares]), 'NAS_ROOTS'
        return None
    names = [defn['x-env']] + list(defn.get('x-aliases') or [])
    for i, name in enumerate(names):
        if _set(env, name):
            if i and warn:
                warn(name, defn['x-env'])
            return parse(defn, env[name]), name
    return None


def resolve(env=None, ui=None, warn=None):
    """{key: {'value', 'source': default|env|ui, 'env': name or None, 'locked'}} for every key."""
    env = os.environ if env is None else env
    ui = ui or {}
    out = {}
    for key, defn in keys().items():
        value, source, name = defn.get('default'), 'default', None
        try:
            hit = from_env(key, defn, env, warn)
        except SettingError as e:
            print(f'config: {key}: ignoring the environment value ({e})', file=sys.stderr)
            hit = None
        if hit is not None:
            value, name = hit
            source = 'env'
        locked = is_locked(key, env)
        if key in ui and defn.get('x-ui-editable') and not locked:
            try:
                value, source = parse(defn, ui[key]), 'ui'
            except SettingError:
                pass
        out[key] = {'value': value, 'source': source, 'env': name, 'locked': locked}
    return out


_WARNED = set()


def values(env=None, ui=None, log=True):
    """{key: value}; logs the deprecated names in use once per process, on one line (unless log=False)."""
    seen = []
    r = resolve(env, ui, warn=lambda old, new: seen.append(f'{old} -> {new}'))
    fresh = [x for x in dict.fromkeys(seen) if x not in _WARNED]
    if fresh and log:
        _WARNED.update(fresh)
        print('config: deprecated names in use (still read): ' + ', '.join(fresh), file=sys.stderr, flush=True)
    return {k: v['value'] for k, v in r.items()}


def recycle_rules(spec):
    """'volume,/srv/a=synology' -> ('volume', [('/srv/a', 'synology')]) (longest path first)."""
    default, per = 'volume', []
    for item in [x.strip() for x in str(spec or '').split(',') if x.strip()]:
        if '=' in item:
            p, s = item.rsplit('=', 1)
            per.append((p.strip().rstrip('/') or '/', s.strip()))
        else:
            default = item
    for _, s in per + [(None, default)]:
        if s not in ('volume', 'synology', 'xdg'):
            raise SettingError(f'unknown recycle strategy {s!r}')
    per.sort(key=lambda x: len(x[0]), reverse=True)
    return default, per
