"""What a screen shows (ATTRIBUTES.md §3.3): the inner content crop of a screenshot, and copy_of.

- inner_crop: the largest photographic rectangle of a capture, without the status bar, navigation bar, chat header and
  input bar. A screenshot of a family photo shown in a chat or a photo viewer then scores as a family photo when the
  crop is embedded alongside the whole image (Model.classify reads both). Pixels only; nothing leaves the machine.
- copy_of: the crop's embedding against the library's camera photos (cosine >= COPY_COS): the screen shows a photo we
  already have, so it joins that photo's duplicates as "a screenshot of a photo you have" (never recycled automatically).
"""
import numpy as np

BLOCK = 6
PHOTO_STD = 12.0        # a block of a photograph or a picture varies...
TEXT_FLAT = 0.6         # ...and, unlike text on a plain background, few of its pixels sit at the block's median
ROW_SHARE = 0.3
COL_SHARE = 0.3
MIN_AREA, FULL_AREA = 0.12, 0.9
BARS = (0.05, 0.04)     # status bar and home indicator, as shares of the height, when the content fills the screen
COPY_COS = 0.92


def _blocks(g):
    b = BLOCK
    h, w = (g.shape[0] // b) * b, (g.shape[1] // b) * b
    blk = g[:h, :w].reshape(h // b, b, w // b, b).transpose(0, 2, 1, 3).reshape(h // b, w // b, b * b)
    std = blk.std(axis=2)
    med = np.median(blk, axis=2)
    flat = (np.abs(blk - med[..., None]) < 8).mean(axis=2)
    return (std > PHOTO_STD) & (flat < TEXT_FLAT)


def _run(profile, share, gap=1):
    """(start, end) of the longest run of entries >= share, bridging gaps of `gap` entries."""
    best, cur, miss = (0, 0), None, 0
    for i, v in enumerate(list(profile) + [0.0] * (gap + 1)):
        if v >= share:
            cur = (cur[0] if cur else i, i + 1)
            miss = 0
        elif cur:
            miss += 1
            if miss > gap:
                if cur[1] - cur[0] > best[1] - best[0]:
                    best = cur
                cur, miss = None, 0
    return best


def inner_crop(rgb):
    """(x0, y0, x1, y1) as shares of the frame, or None when no photographic region stands out (a UI-only screen)."""
    a = np.asarray(rgb, dtype=np.float32)
    if a.ndim == 3:
        a = a.mean(axis=2)
    h, w = a.shape
    if h < 60 or w < 30:
        return None
    step = max(1, int(round(w / 180)))
    g = a[::step, ::step]
    P = _blocks(g)
    if P.size == 0:
        return None
    r0, r1 = _run(P.mean(axis=1), ROW_SHARE)
    if r1 - r0 < 2:
        return None
    c0, c1 = _run(P[r0:r1].mean(axis=0), COL_SHARE)
    if c1 - c0 < 2:
        return None
    rows, cols = P.shape
    box = (c0 / cols, r0 / rows, c1 / cols, r1 / rows)
    area = (box[2] - box[0]) * (box[3] - box[1])
    if area < MIN_AREA:
        return None
    if area >= FULL_AREA:
        return (0.0, BARS[0], 1.0, 1.0 - BARS[1])
    return tuple(round(float(x), 4) for x in box)


def crop_jpeg(jpeg_bytes, box, size=512):
    """The crop of a JPEG as a JPEG (for the image embedding), or None."""
    import io
    from PIL import Image
    if not box:
        return None
    with Image.open(io.BytesIO(jpeg_bytes)) as im:
        im = im.convert('RGB')
        W, H = im.size
        c = im.crop((int(box[0] * W), int(box[1] * H), int(box[2] * W), int(box[3] * H)))
        if min(c.size) < 24:
            return None
        c.thumbnail((size, size))
        buf = io.BytesIO()
        c.save(buf, 'JPEG', quality=88)
        return buf.getvalue()


def copy_of(crop_vec, library, min_cos=COPY_COS):
    """(sha1, cosine) of the camera photo a screen shows, or None. `library`: (sha1s, [N, D] unit vectors)."""
    shas, M = library
    if crop_vec is None or M is None or len(shas) == 0:
        return None
    s = M @ np.asarray(crop_vec, dtype=np.float32)
    i = int(np.argmax(s))
    return (shas[i], float(s[i])) if float(s[i]) >= min_cos else None
