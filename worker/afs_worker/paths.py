"""Path rules shared by the scanner and the plan builder."""
import os
import re
import unicodedata

from . import config


# Host paths are what the API, photos.db and plans use; inside the container they live at
# HOST_ROOT + path. With the host's / mounted at /host, HOST_ROOT=/host; folders mounted at their
# own paths leave HOST_ROOT empty. Stored paths never change.
HOST_ROOT = os.environ.get('HOST_ROOT', '').rstrip('/')


def to_fs(p):
    return HOST_ROOT + p


def from_fs(p):
    if HOST_ROOT and (p == HOST_ROOT or p.startswith(HOST_ROOT + '/')):
        return p[len(HOST_ROOT):] or '/'
    return p


def under_roots(p, roots=None):
    roots = config.NAS_ROOTS if roots is None else roots
    return any(p == r or p.startswith(r + '/') for r in roots)


def root_of(p, roots=None):
    roots = config.NAS_ROOTS if roots is None else roots
    for r in sorted(roots, key=len, reverse=True):
        if p == r or p.startswith(r + '/'):
            return r
    return None


def share_of(p, roots=None):
    """The volume a path is on (its writable volume, else its configured volume, else its place):
    moves never leave it, and its recycle bin lives there."""
    return root_of(p, config.WRITE_ROOTS) or root_of(p, config.SHARES) or root_of(p, roots)


_UID = int(os.environ.get('AFS_UID', '1000'))
_mounts = {'at': 0, 'list': []}


def _mount_points():
    """Host paths of the mounts under HOST_ROOT (cached for a minute)."""
    import time
    if time.time() - _mounts['at'] < 60:
        return _mounts['list']
    out = []
    try:
        with open('/proc/self/mountinfo') as f:
            for line in f:
                mp = line.split(' ')[4].replace('\\040', ' ')
                if HOST_ROOT and (mp == HOST_ROOT or mp.startswith(HOST_ROOT + '/')):
                    out.append(mp[len(HOST_ROOT):] or '/')
    except OSError:
        pass
    _mounts.update(at=time.time(), list=out or ['/'])
    return _mounts['list']


def volume_of(p):
    best = '/'
    for m in _mount_points():
        if (p == m or p.startswith(m.rstrip('/') + '/')) and len(m) > len(best):
            best = m
    return best


def policy():
    """The volume policy (afs_apply.volumes, shared with the applier) from the worker's settings."""
    from afs_apply.volumes import VolumePolicy
    return VolumePolicy(writable=config.WRITE_ROOTS, recycle=config.RECYCLE, volumes=config.SHARES,
                        home_prefixes=config.HOME_ROOTS, uid=_UID, to_fs=to_fs, mount_top=volume_of)


def trash_of(p):
    """(recycle folder, the folder paths are kept relative to) for a path that gets recycled, by the
    volume's strategy: <volume>/.afs-recycle, the Synology share's #recycle, or the desktop Trash
    (the home's ~/.local/share/Trash/files or the filesystem's .Trash-<uid>/files)."""
    bin_, top, _ = policy().recycle_bin(p)
    return bin_, top


def recycle_path(p, prefix, stamp, plan_id):
    """Where p goes when a plan recycles it: <bin>/<folder for the plan>/<p relative to its volume>.
    The folder is <stamp>-<plan> in .afs-recycle and <prefix>-<stamp>-<plan> elsewhere."""
    return policy().recycle_path(p, stamp, plan_id)


def recycle_dir(p, stamp, plan_id):
    """The per-plan recycle folder that p's recycle target is inside."""
    return policy().recycle_dir(p, stamp, plan_id)


class PathError(ValueError):
    pass


def normalize(p, roots=None):
    """An absolute path under a NAS root with no . or .. segments (no trailing slash)."""
    if not isinstance(p, str) or not p:
        raise PathError('path is required')
    if '\0' in p or '\n' in p or len(p) > 4096:
        raise PathError('invalid path')
    if not p.startswith('/'):
        raise PathError('path must be absolute')
    if any(s in ('.', '..') for s in p.split('/')):
        raise PathError('relative segments are not allowed')
    norm = os.path.normpath(p)
    if not under_roots(norm, roots):
        raise PathError('path is outside the volumes')
    return norm


def fold(name):
    """Case-insensitive, NFC-normalised form of a name (the share is case-insensitive)."""
    return unicodedata.normalize('NFC', name).casefold()


def is_within(child, parent):
    return child == parent or child.startswith(parent.rstrip('/') + '/')


def skip_dir(name):
    """Folders the scanner never enters: system, cache, hidden and app packages."""
    low = name.lower()
    if low.startswith('.') or low in config.SKIP_DIRS:
        return True
    return low.endswith(config.SKIP_DIR_SUFFIXES)


def junk_file(name):
    """Files that are never photos: AppleDouble forks, hidden files, thumbnail databases."""
    low = name.lower()
    return name.startswith('._') or name.startswith('.') or low in ('thumbs.db', 'desktop.ini', '.ds_store')


def sensitive_warning(p):
    for pre in config.SENSITIVE_PREFIXES:
        if is_within(p, pre):
            return f'{pre} is private. Its photos stay out of suggestions; check this is the folder you meant.'
    return None


# File kinds -----------------------------------------------------------------

IMAGE_EXT = set('jpg jpeg jpe png heic heif hif avif webp gif tif tiff bmp jxl'.split())
RAW_EXT = set('dng cr2 cr3 nef nrw arw srf sr2 orf rw2 raf pef srw x3f 3fr iiq rwl erf mef mos kdc'.split())
VIDEO_EXT = set('mov mp4 m4v 3gp avi mkv mts m2ts webm'.split())
SIDECAR_EXT = {'aae', 'xmp', 'json'}

_SCREEN_RE = re.compile(r'^(screenshot|screen shot|simulator screen shot|bildschirmfoto|capture d.écran|schermafbeelding)', re.I)


def ext_of(name):
    i = name.rfind('.')
    return name[i + 1:].lower() if i > 0 else ''


def kind_of(name):
    e = ext_of(name)
    if e in IMAGE_EXT:
        return 'image'
    if e in RAW_EXT:
        return 'raw'
    if e in VIDEO_EXT:
        return 'video'
    if e in SIDECAR_EXT:
        return 'sidecar'
    return 'other'


def looks_like_screenshot_name(name):
    return bool(_SCREEN_RE.match(name)) or bool(re.match(r'^screenshot_\d{8}', name, re.I))


WHATSAPP_RE = re.compile(r'^(IMG|VID|PTT|STK)-\d{8}-WA\d{3,5}', re.I)


def is_whatsapp_name(name):
    return bool(WHATSAPP_RE.match(name))


def sensitive_name(name):
    """A name with a secret-sounding word (the manifest's name_words), whatever its type."""
    from . import protect
    w = protect.rules().name_words
    return bool(w and w.search(name))


# ------------------------------------------------------------------ content protection
# Names may be listed, but content matching manifests/protected-paths.json (shared with the server
# and the agent guard hook; see protect.py) is never served, thumbnailed, summarized, embedded or sent
# to a model or an integration.


def _data_host():
    """The host path of this app's data folder: AFS_DATA_HOST, else the source of the /data bind mount."""
    if os.environ.get('AFS_DATA_HOST'):
        return os.environ['AFS_DATA_HOST']
    try:
        with open('/proc/self/mountinfo') as f:
            for line in f:
                p = line.split(' ')
                want = os.environ.get('DATA_DIR', '/data')
                if len(p) > 4 and p[4] == want and p[3] != '/':
                    src = p[3].replace('\\040', ' ')
                    # data/server or data/worker: protect the whole data folder (both halves).
                    if re.search(r'/(server|worker)$', want) and re.search(r'/(server|worker)$', src):
                        return os.path.dirname(src)
                    return src
    except OSError:
        pass
    return ''


_DATA_HOST = _data_host()


def protected_prefixes():
    """Whole trees whose content is never read: the manifest's prefixes (/root, /etc), the app's own data
    folder and AFS_PROTECTED."""
    from . import protect
    extra = list(config.PROTECTED) + [os.environ.get('AFS_DATA_HOST') or _DATA_HOST]
    return list(protect.rules().prefixes) + [p.strip().rstrip('/') for p in extra if p.strip()]


PROTECTED_PREFIXES = protected_prefixes()


def content_protected(p):
    """True when the content of this host path must never be read for a preview, a model or an integration."""
    from . import protect
    return protect.rules().protected(p, homes=list(config.HOME_ROOTS), extra_prefixes=protected_prefixes())

