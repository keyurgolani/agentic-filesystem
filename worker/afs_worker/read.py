"""Read each photo once: SHA-1, a 1024 px JPEG (libvips with HEIC support), hashes, quality.

Metadata comes from one long-running exiftool process. RAW files use the JPEG preview the
camera embedded. Nothing here writes outside DATA_DIR.
"""
import datetime as dt
import hashlib
import json
import os
import re
import subprocess
import threading

import numpy as np

from . import config, paths

try:  # the container has these; unit tests of other modules run without them
    import pyvips
    from PIL import Image
    import imagehash
except ImportError:  # pragma: no cover
    pyvips = None


# ------------------------------------------------------------------ exiftool

EXIF_TAGS = [
    '-DateTimeOriginal', '-OffsetTimeOriginal', '-CreateDate', '-Make', '-Model', '-LensModel',
    '-UserComment', '-Composite:GPSLatitude', '-Composite:GPSLongitude', '-ContentIdentifier',
    '-ImageWidth', '-ImageHeight', '-Software', '-FileType',
]


class ExifTool:
    """`exiftool -stay_open` driven over pipes; one request at a time."""

    def __init__(self):
        self.lock = threading.Lock()
        self.proc = None
        self.seq = 0

    def _start(self):
        self.proc = subprocess.Popen(
            ['exiftool', '-stay_open', 'True', '-@', '-'],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
        )

    def meta(self, file_paths, tags=None, numeric=True):
        """{path: {tag: value}} for the given files (missing files are simply absent)."""
        ok = [paths.to_fs(p) for p in file_paths if '\n' not in p and '\r' not in p]
        if not ok:
            return {}
        with self.lock:
            if self.proc is None or self.proc.poll() is not None:
                self._start()
            self.seq += 1
            n = self.seq
            args = ['-json', *(['-n'] if numeric else []), '-fast', '-charset', 'filename=utf8', '-api', 'QuickTimeUTC',
                    *(tags or EXIF_TAGS), *ok, f'-execute{n}']
            try:
                self.proc.stdin.write(('\n'.join(args) + '\n').encode('utf-8'))
                self.proc.stdin.flush()
                marker = f'{{ready{n}}}'.encode()
                buf = bytearray()
                while True:
                    line = self.proc.stdout.readline()
                    if not line:
                        raise RuntimeError('exiftool exited')
                    if line.strip() == marker:
                        break
                    buf += line
            except Exception:
                try:
                    self.proc.kill()
                except Exception:
                    pass
                self.proc = None
                raise
        text = bytes(buf).decode('utf-8', 'replace').strip()
        if not text:
            return {}
        try:
            items = json.loads(text)
        except json.JSONDecodeError:
            return {}
        return {paths.from_fs(it['SourceFile']): it for it in items if it.get('SourceFile')}

    def close(self):
        if self.proc and self.proc.poll() is None:
            try:
                self.proc.stdin.write(b'-stay_open\nFalse\n')
                self.proc.stdin.flush()
                self.proc.wait(5)
            except Exception:
                self.proc.kill()


def raw_preview(p):
    """The largest JPEG embedded in a RAW file, or None."""
    for tag in ('-JpgFromRaw', '-PreviewImage', '-ThumbnailImage'):
        try:
            out = subprocess.run(['exiftool', '-b', tag, paths.to_fs(p)], capture_output=True, timeout=60).stdout
        except Exception:
            out = b''
        if len(out) > 1000 and out[:2] == b'\xff\xd8':
            return out
    return None


def compact_meta(m):
    """The fields the classifier, pairing and dates use, from exiftool's JSON."""
    if not m:
        return {}
    out = {}
    for src, dst in (('DateTimeOriginal', 'dto'), ('OffsetTimeOriginal', 'off'), ('CreateDate', 'cd'),
                     ('Make', 'make'), ('Model', 'model'), ('LensModel', 'lens'), ('Software', 'sw'),
                     ('FileType', 'ft'), ('ContentIdentifier', 'cid')):
        v = m.get(src)
        if v not in (None, '', '0000:00:00 00:00:00'):
            out[dst] = str(v)[:120]
    uc = m.get('UserComment')
    if isinstance(uc, str) and uc.strip().lower() == 'screenshot':
        out['uc'] = 'screenshot'
    lat, lon = m.get('GPSLatitude'), m.get('GPSLongitude')
    if isinstance(lat, (int, float)) and isinstance(lon, (int, float)) and (lat or lon):
        out['gps'] = [round(float(lat), 6), round(float(lon), 6)]
    for k in ('ImageWidth', 'ImageHeight'):
        if isinstance(m.get(k), int):
            out[k[5].lower()] = m[k]
    return out


# ------------------------------------------------------------------ capture date

_DT = re.compile(r'(\d{4})[:\-](\d{2})[:\-](\d{2})[ T](\d{2}):(\d{2}):(\d{2})')
_NAME_DATES = [
    re.compile(r'(?<!\d)((?:19|20)\d{2})(\d{2})(\d{2})[_\-](\d{2})(\d{2})(\d{2})'),       # 20190521_123456
    re.compile(r'(?<!\d)((?:19|20)\d{2})-(\d{2})-(\d{2})[ _\-]at[ _](\d{1,2})\.(\d{2})\.(\d{2})', re.I),  # macOS
    re.compile(r'(?<!\d)((?:19|20)\d{2})-(\d{2})-(\d{2})[_\-](\d{2})-(\d{2})-(\d{2})'),    # Screenshot_2019-05-21-12-34-56
    re.compile(r'(?<!\d)((?:19|20)\d{2})(\d{2})(\d{2})(?!\d)'),                             # IMG-20190521-WA0001
]


def _valid(y, mo, d, h=0, mi=0, s=0):
    try:
        t = dt.datetime(int(y), int(mo), int(d), int(h), int(mi), int(s))
    except ValueError:
        return None
    if not (1990 <= t.year <= 2100):
        return None
    return t


def capture_time(meta, name, mtime_ms, takeout_ts=None):
    """(naive local datetime, source). Order: EXIF original, QuickTime, Takeout, filename, mtime."""
    for key, src in (('dto', 'exif'), ('cd', 'quicktime')):
        v = meta.get(key)
        if v:
            m = _DT.search(v)
            if m:
                t = _valid(*m.groups())
                if t:
                    return t, src
    if takeout_ts:
        try:
            return dt.datetime.utcfromtimestamp(int(takeout_ts)), 'takeout'
        except (ValueError, OverflowError, OSError):
            pass
    m13 = re.search(r'(?<!\d)(1[3-7]\d{11})(?!\d)', name)  # epoch milliseconds (1555737443725.jpg)
    if m13:
        try:
            t = dt.datetime.utcfromtimestamp(int(m13.group(1)) / 1000)
            if 2000 <= t.year <= 2100:
                return t, 'filename'
        except (ValueError, OverflowError, OSError):
            pass
    for rx in _NAME_DATES:
        m = rx.search(name)
        if m:
            t = _valid(*m.groups())
            if t:
                return t, 'filename'
    return dt.datetime.utcfromtimestamp(mtime_ms / 1000), 'mtime'


# ------------------------------------------------------------------ one photo

class Junk(Exception):
    """Not a photo (too small, unreadable, ...); the message is the reason."""


def thumb_path(sha1):
    return os.path.join(config.THUMBS_DIR, sha1[:2], sha1 + '.webp')


def _to_rgb8(im):
    """8-bit, 3-band sRGB with any alpha flattened onto white."""
    if im.hasalpha():
        im = im.flatten(background=[255] * (im.bands - 1))
    if im.interpretation != 'srgb' or im.format != 'uchar' or im.bands != 3:
        try:
            im = im.colourspace('srgb')
        except pyvips.Error:
            pass
    if im.format != 'uchar':
        im = im.cast('uchar')
    if im.bands == 1:
        im = im.bandjoin([im, im])
    elif im.bands == 2:
        im = im[0].bandjoin([im[0], im[0]])
    elif im.bands > 3:
        im = im.extract_band(0, n=3)
    return im


def _quality(gray):
    """(sharpness, fraction of crushed blacks, fraction of blown highlights) of a grey image."""
    h, w = gray.shape
    cy, cx = h // 5, w // 5
    c = gray[cy:h - cy, cx:w - cx].astype(np.float32)
    if c.shape[0] < 3 or c.shape[1] < 3:
        c = gray.astype(np.float32)
    lap = 4 * c[1:-1, 1:-1] - c[:-2, 1:-1] - c[2:, 1:-1] - c[1:-1, :-2] - c[1:-1, 2:]
    sharp = float(lap.var()) if lap.size else 0.0
    return sharp, float((gray <= 4).mean()), float((gray >= 251).mean())


def decode(data, raw_path=None):
    """(1024 px sRGB vips image, original width, height) or raises Junk."""
    src = data
    if raw_path is not None:
        src = raw_preview(raw_path)
        if not src:
            raise Junk('RAW without an embedded preview')
    try:
        head = pyvips.Image.new_from_buffer(src, '', access='sequential')
        thumb = pyvips.Image.thumbnail_buffer(src, 1024, height=1024, size='down')
        thumb = _to_rgb8(thumb).copy_memory()
    except pyvips.Error as e:
        raise Junk('unreadable: ' + str(e).splitlines()[0][:120])
    w, h = head.width, head.height
    # Match the orientation of the auto-rotated thumbnail.
    if (thumb.width > thumb.height) != (w > h) and thumb.width != thumb.height:
        w, h = h, w
    return thumb, w, h


def analyze(p, data, kind):
    """Everything the classifier needs from one photo's bytes, except the ML call."""
    thumb, w, h = decode(data, p if kind == 'raw' else None)
    if min(w, h) < config.MIN_SHORT_SIDE:
        raise Junk(f'small ({w}x{h})')
    jpeg = thumb.jpegsave_buffer(Q=85, strip=True)
    arr = np.ndarray(buffer=thumb.write_to_memory(), dtype=np.uint8, shape=[thumb.height, thumb.width, 3])
    pil = Image.fromarray(arr)
    ph = imagehash.phash(pil, hash_size=16)
    dh = imagehash.dhash(pil, hash_size=8)
    gray = (0.299 * arr[..., 0] + 0.587 * arr[..., 1] + 0.114 * arr[..., 2]).astype(np.uint8)
    sharp, lo, hi = _quality(gray)
    small = thumb.thumbnail_image(360, height=360)
    return {
        'jpeg': jpeg,
        'thumb_webp': small.webpsave_buffer(Q=76, strip=True),
        'width': w,
        'height': h,
        'aspect': round(thumb.width / thumb.height, 4),
        'phash': np.packbits(ph.hash.flatten()).tobytes(),
        'dhash': np.packbits(dh.hash.flatten()).tobytes(),
        'sharp': round(sharp, 2),
        'clip_lo': round(lo, 4),
        'clip_hi': round(hi, 4),
    }


def read_file(p, max_bytes):
    """(bytes, sha1) of a NAS file; one read."""
    with open(paths.to_fs(p), 'rb') as f:
        data = f.read(max_bytes + 1)
    if len(data) > max_bytes:
        raise Junk('larger than MAX_INPUT_BYTES')
    return data, hashlib.sha1(data).hexdigest()


def write_thumb(sha1, webp):
    fp = thumb_path(sha1)
    os.makedirs(os.path.dirname(fp), exist_ok=True)
    tmp = fp + f'.{os.getpid()}.{threading.get_ident()}.tmp'
    with open(tmp, 'wb') as f:
        f.write(webp)
    os.replace(tmp, fp)


def preview_jpeg(p, kind, size=1600):
    """A larger JPEG for the photo viewer, made on demand from the original."""
    data, _ = read_file(p, config.MAX_INPUT_BYTES)
    src = raw_preview(p) if kind == 'raw' else data
    if not src:
        raise Junk('no preview')
    im = _to_rgb8(pyvips.Image.thumbnail_buffer(src, size, height=size, size='down'))
    return im.jpegsave_buffer(Q=84, strip=True)
