"""File operations: rename without replacing, the case-folded free-name check, and folders (stdlib)."""
import ctypes
import errno
import os
import time
import unicodedata

LISTING_TTL = 20.0  # seconds a cached folder listing is trusted for the case-folded check
_libc = None
RENAME_NOREPLACE = 1
AT_FDCWD = -100


def fold(name):
    return unicodedata.normalize('NFC', name).casefold()


def rename_noreplace(src, dst):
    """renameat2(RENAME_NOREPLACE) when the filesystem supports it; otherwise a plain rename after the
    caller's free-name check (CIFS has no atomic no-replace rename). Never copies: a rename across
    filesystems fails with EXDEV."""
    global _libc
    if _libc is None:
        try:
            _libc = ctypes.CDLL(None, use_errno=True)
            _libc.renameat2.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p, ctypes.c_uint]
        except (OSError, AttributeError):
            _libc = False
    if _libc:
        r = _libc.renameat2(AT_FDCWD, os.fsencode(src), AT_FDCWD, os.fsencode(dst), RENAME_NOREPLACE)
        if r == 0:
            return
        e = ctypes.get_errno()
        if e == errno.EEXIST:
            raise FileExistsError(errno.EEXIST, 'target exists', dst)
        if e not in (errno.EINVAL, errno.ENOSYS, errno.EOPNOTSUPP):
            raise OSError(e, os.strerror(e), src)
    if os.path.lexists(dst):
        raise FileExistsError(errno.EEXIST, 'target exists', dst)
    os.rename(src, dst)


class Listings:
    """Case-folded names per folder, re-read when older than LISTING_TTL."""

    def __init__(self, to_fs=lambda p: p):
        self.cache = {}
        self.to_fs = to_fs

    def names(self, d):
        hit = self.cache.get(d)
        if hit and time.monotonic() - hit[0] < LISTING_TTL:
            return hit[1]
        try:
            names = {fold(n) for n in os.listdir(self.to_fs(d))}
        except (FileNotFoundError, NotADirectoryError):
            names = set()
        self.cache[d] = (time.monotonic(), names)
        return names

    def add(self, d, name):
        self.names(d).add(fold(name))

    def drop(self, d, name):
        if d in self.cache:
            self.cache[d][1].discard(fold(name))


def make_dirs(p, to_fs=lambda x: x):
    """Create p and its missing parents; returns the folders created, outermost first."""
    missing = []
    q = p
    while not os.path.isdir(to_fs(q)):
        missing.append(q)
        q = os.path.dirname(q)
    os.makedirs(to_fs(p), exist_ok=True)
    return list(reversed(missing))
