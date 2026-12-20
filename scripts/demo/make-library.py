#!/usr/bin/env python3
"""Make a demo library: a few thousand synthetic files that look like someone's real folders, for trying Agentic
Filesystem, for the UI checks (scripts/ui/*.mjs) and for the screenshots. Nothing in it is anyone's data: the people,
banks, employers, clinics and places are made up, the photos are drawn, and every number is random.

    python3 scripts/demo/make-library.py <folder> [--seed 7] [--small]

It makes, inside <folder>:
    Camera Uploads/   a phone's camera roll: trips, a birthday, everyday photos, bursts, a camera shoot,
                      screenshots (some of them of photos), forwards, receipts photographed, copies, Live Photos
    Phone/            a smaller roll of camera photos and screenshots (scripts/e2e-photos-revise.mjs)
    Downloads/        notes, versions of a report, a code project, installers, half downloads, zips (one already
                      extracted), statements, tax forms, scans and other documents with names that say nothing
    Documents/        an owner's own folders (Taxes/<year>, Medical) next to a pile of loose scans and downloads
    Old laptop (2019)/  a backup copy: code projects with their caches, course work, a photo export

Needs Pillow (pip install pillow) and, for the Live Photos' videos, ffmpeg (skipped without it). The same seed always
gives the same files, dates included.
"""
import argparse
import datetime as dt
import io
import json
import math
import os
import random
import shutil
import subprocess
import zipfile

from PIL import Image, ImageDraw, ImageFilter, ImageFont

# ---------------------------------------------------------------------------------------------------------- helpers

R = random.Random(7)
SMALL = False


def font(size, bold=False):
    for name in (['DejaVuSans-Bold.ttf', 'LiberationSans-Bold.ttf'] if bold else ['DejaVuSans.ttf', 'LiberationSans-Regular.ttf']):
        for d in ('/usr/share/fonts/truetype/dejavu', '/usr/share/fonts/truetype/liberation', '/usr/share/fonts/TTF', '/Library/Fonts', 'C:/Windows/Fonts'):
            p = os.path.join(d, name)
            if os.path.exists(p):
                return ImageFont.truetype(p, size)
    return ImageFont.load_default(size)


def mix(a, b, t):
    return tuple(int(a[i] + (b[i] - a[i]) * t) for i in range(3))


def jitter(c, n=18):
    return tuple(max(0, min(255, v + R.randint(-n, n))) for v in c)


def gradient(w, h, top, bottom):
    im = Image.new('RGB', (w, h))
    d = ImageDraw.Draw(im)
    for y in range(h):
        d.line([(0, y), (w, y)], fill=mix(top, bottom, y / max(1, h - 1)))
    return im


def grain(im, amount=10):
    """A little sensor noise and softness, so a drawing reads as a photo to the hashes and the image model."""
    w, h = im.size
    noise = Image.effect_noise((w // 4, h // 4), amount).resize((w, h)).convert('RGB')
    im = Image.blend(im, noise, 0.06)
    return im.filter(ImageFilter.GaussianBlur(0.8))


def set_time(path, when):
    t = when.timestamp()
    os.utime(path, (t, t))


def exif_bytes(when, gps=None, make='Google', model='Pixel 8', ox='-07:00'):
    ex = Image.Exif()
    ex[0x010F] = make
    ex[0x0110] = model
    ex[0x0132] = when.strftime('%Y:%m:%d %H:%M:%S')
    ifd = ex.get_ifd(0x8769)
    ifd[0x9003] = when.strftime('%Y:%m:%d %H:%M:%S')
    ifd[0x9004] = when.strftime('%Y:%m:%d %H:%M:%S')
    ifd[0x9011] = ox
    if gps:
        lat, lon = gps

        def dms(v):
            v = abs(v)
            d = int(v)
            m = int((v - d) * 60)
            s = round(((v - d) * 60 - m) * 60, 2)
            return (float(d), float(m), s)

        g = ex.get_ifd(0x8825)
        g[1] = 'N' if lat >= 0 else 'S'
        g[2] = dms(lat)
        g[3] = 'E' if lon >= 0 else 'W'
        g[4] = dms(lon)
    return ex.tobytes()


def save_jpeg(im, path, when, gps=None, make='Google', model='Pixel 8', quality=88, exif=True, ox='-07:00'):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    kw = {'quality': quality}
    if exif:
        kw['exif'] = exif_bytes(when, gps, make, model, ox)
    im.save(path, 'JPEG', **kw)
    set_time(path, when)


def near(p, km=3.0):
    return (p[0] + R.uniform(-km, km) / 111.0, p[1] + R.uniform(-km, km) / 85.0)


# -------------------------------------------------------------------------------------------------------- the scenes

W, H = 1600, 1200


def scene_landscape(water=False, snow=False, sunset=False):
    top, bottom = ((250, 140, 90), (255, 210, 160)) if sunset else ((120, 170, 230), (205, 225, 245))
    im = gradient(W, H, jitter(top), jitter(bottom))
    d = ImageDraw.Draw(im)
    if sunset:
        r = R.randint(70, 110)
        cx = R.randint(300, 1300)
        d.ellipse([cx - r, 560 - r, cx + r, 560 + r], fill=(255, 235, 180))
    for layer in range(3):
        base = 560 + layer * 90
        col = jitter([(90, 110, 150), (70, 100, 90), (50, 80, 60)][layer] if not sunset else [(120, 80, 110), (90, 60, 90), (60, 40, 70)][layer])
        pts = [(0, H)]
        x = 0
        while x < W + 200:
            pts.append((x, base - R.randint(40, 260 - layer * 60)))
            x += R.randint(140, 320)
        pts.append((W, H))
        d.polygon(pts, fill=col)
        if snow and layer == 0:
            for (px, py) in pts[1:-1]:
                d.polygon([(px - 50, py + 60), (px, py), (px + 50, py + 60)], fill=(245, 248, 252))
    if water:
        d.rectangle([0, 860, W, H], fill=jitter((60, 120, 170)))
        for _ in range(60):
            y = R.randint(870, H)
            x = R.randint(0, W)
            d.line([(x, y), (x + R.randint(30, 120), y)], fill=(150, 195, 225), width=2)
    else:
        for _ in range(R.randint(8, 22)):
            x = R.randint(0, W)
            y = R.randint(820, H)
            s = R.randint(40, 110)
            d.polygon([(x, y - s * 2), (x - s // 2, y), (x + s // 2, y)], fill=jitter((40, 90, 55)))
    return grain(im)


def scene_beach():
    im = gradient(W, H, jitter((110, 180, 235)), (210, 235, 250))
    d = ImageDraw.Draw(im)
    d.rectangle([0, 600, W, 820], fill=jitter((40, 130, 180)))
    d.polygon([(0, 820), (W, 760), (W, H), (0, H)], fill=jitter((235, 215, 170)))
    x = R.randint(300, 1200)
    d.line([(x, 1100), (x + 20, 760)], fill=(90, 70, 50), width=8)
    d.pieslice([x - 180, 700, x + 220, 900], 180, 360, fill=jitter((220, 70, 60)))
    return grain(im)


def scene_city():
    im = gradient(W, H, jitter((150, 180, 220)), (230, 225, 220))
    d = ImageDraw.Draw(im)
    x = -20
    while x < W:
        bw = R.randint(90, 220)
        bh = R.randint(300, 850)
        col = jitter(R.choice([(180, 170, 160), (140, 150, 165), (200, 190, 175), (120, 120, 130)]))
        d.rectangle([x, H - bh, x + bw, H], fill=col)
        for wy in range(H - bh + 30, H - 40, 50):
            for wx in range(x + 15, x + bw - 20, 35):
                if R.random() < 0.8:
                    d.rectangle([wx, wy, wx + 18, wy + 26], fill=(230, 225, 190) if R.random() < 0.3 else (90, 110, 140))
        x += bw + R.randint(0, 20)
    if R.random() < 0.5:
        tx = R.randint(400, 1200)
        d.polygon([(tx, 150), (tx - 70, H), (tx + 70, H)], fill=(110, 100, 95))
    return grain(im)


def scene_temple():
    im = gradient(W, H, jitter((170, 200, 235)), (240, 230, 215))
    d = ImageDraw.Draw(im)
    d.rectangle([0, 950, W, H], fill=jitter((150, 140, 120)))
    cx = R.randint(600, 1000)
    for i, (w, y) in enumerate([(700, 760), (560, 600), (420, 450), (280, 320)]):
        d.polygon([(cx - w // 2 - 60, y), (cx + w // 2 + 60, y), (cx + w // 2, y - 60), (cx - w // 2, y - 60)], fill=(60, 50, 50))
        d.rectangle([cx - w // 2 + 40, y, cx + w // 2 - 40, y + 140 if i == 0 else y + 150], fill=jitter((190, 60, 45)))
    for _ in range(6):
        tx = R.choice([R.randint(0, 350), R.randint(1250, W)])
        d.ellipse([tx - 120, 600, tx + 120, 900], fill=jitter((230, 150, 170)))
    return grain(im)


SKIN = [(241, 194, 160), (224, 172, 135), (198, 140, 100), (160, 110, 75), (110, 75, 50)]
SHIRTS = [(70, 110, 200), (220, 90, 90), (90, 160, 110), (240, 190, 70), (150, 90, 170), (60, 60, 70), (240, 240, 235)]


def person(d, cx, base, scale=1.0):
    s = scale
    skin = R.choice(SKIN)
    d.rounded_rectangle([cx - 150 * s, base - 260 * s, cx + 150 * s, base + 60 * s], radius=int(90 * s), fill=jitter(R.choice(SHIRTS)))
    d.ellipse([cx - 95 * s, base - 470 * s, cx + 95 * s, base - 260 * s], fill=skin)
    hair = R.choice([(40, 30, 25), (90, 60, 35), (20, 20, 20), (150, 110, 60), (200, 200, 200)])
    d.chord([cx - 100 * s, base - 485 * s, cx + 100 * s, base - 330 * s], 180, 360, fill=hair)
    for ex in (-35, 35):
        d.ellipse([cx + (ex - 9) * s, base - 385 * s, cx + (ex + 9) * s, base - 367 * s], fill=(40, 30, 30))
    d.arc([cx - 40 * s, base - 350 * s, cx + 40 * s, base - 300 * s], 20, 160, fill=(120, 50, 50), width=max(2, int(5 * s)))


def scene_people(n=None, party=False, outdoor=False):
    bg = scene_landscape() if outdoor else gradient(W, H, jitter((235, 225, 210)), jitter((200, 185, 170)))
    d = ImageDraw.Draw(bg)
    if party:
        for _ in range(9):
            x, y = R.randint(50, W - 50), R.randint(40, 380)
            c = jitter(R.choice([(230, 70, 80), (250, 200, 60), (80, 150, 230), (140, 200, 90)]))
            d.ellipse([x - 45, y - 60, x + 45, y + 60], fill=c)
            d.line([(x, y + 60), (x + R.randint(-20, 20), y + 220)], fill=(120, 120, 120), width=2)
    n = n or R.randint(2, 5)
    gap = W / (n + 1)
    for i in range(n):
        person(d, int(gap * (i + 1) + R.randint(-30, 30)), H - 60 + R.randint(-20, 30), scale=R.uniform(0.9, 1.15))
    if party:
        cx = W // 2
        d.rectangle([cx - 170, H - 260, cx + 170, H - 120], fill=(250, 235, 240))
        d.rectangle([cx - 170, H - 300, cx + 170, H - 260], fill=(240, 150, 180))
        for k in range(5):
            x = cx - 120 + k * 60
            d.rectangle([x - 6, H - 360, x + 6, H - 300], fill=(250, 250, 200))
            d.ellipse([x - 10, H - 390, x + 10, H - 360], fill=(255, 180, 60))
    return grain(bg)


def scene_selfie():
    bg = R.choice([lambda: gradient(W, H, jitter((200, 215, 230)), jitter((240, 240, 235))), lambda: scene_landscape(), lambda: scene_city()])()
    d = ImageDraw.Draw(bg)
    person(d, W // 2 + R.randint(-120, 120), H + 120, scale=1.9)
    return grain(bg)


def scene_food():
    table = jitter(R.choice([(120, 85, 60), (230, 225, 215), (60, 60, 65), (180, 140, 100)]))
    im = Image.new('RGB', (W, H), table)
    d = ImageDraw.Draw(im)
    for _ in range(40):
        y = R.randint(0, H)
        d.line([(0, y), (W, y + R.randint(-30, 30))], fill=jitter(table, 10), width=3)
    cx, cy, r = W // 2 + R.randint(-120, 120), H // 2 + R.randint(-60, 60), R.randint(380, 470)
    d.ellipse([cx - r, cy - r, cx + r, cy + r], fill=(248, 248, 246))
    d.ellipse([cx - r + 50, cy - r + 50, cx + r - 50, cy + r - 50], fill=(240, 240, 238))
    for _ in range(R.randint(3, 7)):
        a = R.uniform(0, 2 * math.pi)
        rr = R.uniform(0, r * 0.45)
        x, y = cx + rr * math.cos(a), cy + rr * math.sin(a)
        s = R.randint(60, 150)
        d.ellipse([x - s, y - s * 0.8, x + s, y + s * 0.8], fill=jitter(R.choice([(220, 120, 40), (200, 60, 40), (120, 170, 70), (240, 200, 110), (140, 80, 50)])))
    d.rounded_rectangle([cx + r + 60, cy - 300, cx + r + 100, cy + 300], radius=20, fill=(190, 190, 195))
    return grain(im)


def scene_pet():
    im = gradient(W, H, jitter((225, 215, 195)), jitter((180, 160, 130)))
    d = ImageDraw.Draw(im)
    fur = jitter(R.choice([(200, 150, 90), (60, 50, 45), (230, 225, 215), (150, 110, 70)]))
    cx, cy = W // 2 + R.randint(-150, 150), H // 2 + 120
    d.ellipse([cx - 380, cy - 120, cx + 380, cy + 330], fill=fur)
    d.ellipse([cx - 230, cy - 460, cx + 230, cy], fill=fur)
    cat = R.random() < 0.5
    if cat:
        d.polygon([(cx - 200, cy - 330), (cx - 170, cy - 560), (cx - 60, cy - 420)], fill=fur)
        d.polygon([(cx + 200, cy - 330), (cx + 170, cy - 560), (cx + 60, cy - 420)], fill=fur)
    else:
        d.ellipse([cx - 300, cy - 420, cx - 160, cy - 120], fill=mix(fur, (40, 30, 20), 0.4))
        d.ellipse([cx + 160, cy - 420, cx + 300, cy - 120], fill=mix(fur, (40, 30, 20), 0.4))
    for ex in (-90, 90):
        d.ellipse([cx + ex - 28, cy - 300, cx + ex + 28, cy - 244], fill=(30, 30, 30))
    d.ellipse([cx - 35, cy - 190, cx + 35, cy - 140], fill=(40, 30, 30))
    return grain(im)


def scene_receipt(shop, total, when):
    im = Image.new('RGB', (W, H), jitter((110, 90, 70)))
    paper = Image.new('RGB', (560, 1080), (250, 249, 244))
    d = ImageDraw.Draw(paper)
    f, fb = font(26), font(34, True)
    d.text((280, 50), shop.upper(), font=fb, fill=(30, 30, 30), anchor='mm')
    d.text((280, 95), when.strftime('%m/%d/%Y %H:%M'), font=f, fill=(60, 60, 60), anchor='mm')
    y = 160
    tot = 0
    for _ in range(R.randint(5, 10)):
        item = R.choice(['Paint 1 gal', 'Brush set', 'Tape', 'Screws 50pk', 'Lightbulb', 'Filter', 'Gloves', 'Hinge', 'Coffee', 'Bagel', 'Milk', 'Batteries'])
        price = R.randint(199, 3999) / 100
        tot += price
        d.text((40, y), item, font=f, fill=(40, 40, 40))
        d.text((520, y), f'{price:.2f}', font=f, fill=(40, 40, 40), anchor='ra')
        y += 46
    d.line([(40, y + 10), (520, y + 10)], fill=(60, 60, 60), width=2)
    d.text((40, y + 30), 'TOTAL', font=fb, fill=(20, 20, 20))
    d.text((520, y + 30), f'{total or tot:.2f}', font=fb, fill=(20, 20, 20), anchor='ra')
    d.text((280, y + 120), 'THANK YOU', font=f, fill=(60, 60, 60), anchor='mm')
    paper = paper.convert('RGBA').rotate(R.uniform(-8, 8), expand=True, fillcolor=(0, 0, 0, 0), resample=Image.BICUBIC)
    im.paste(paper, ((W - paper.width) // 2, (H - paper.height) // 2 + 40), paper)
    return grain(im, 6)


def phone_canvas():
    return Image.new('RGB', (1080, 2340), (255, 255, 255))


def status_bar(d, when, dark=False):
    f = font(40, True)
    c = (240, 240, 240) if dark else (20, 20, 20)
    d.text((60, 40), when.strftime('%-H:%M') if os.name != 'nt' else when.strftime('%H:%M'), font=f, fill=c)
    d.rectangle([900, 50, 1000, 85], outline=c, width=4)
    d.rectangle([906, 56, 980, 79], fill=c)


def shot_chat(when, names):
    im = phone_canvas()
    d = ImageDraw.Draw(im)
    status_bar(d, when)
    d.rectangle([0, 120, 1080, 280], fill=(245, 245, 247))
    d.ellipse([60, 150, 160, 250], fill=jitter((120, 160, 210)))
    d.text((190, 175), R.choice(names), font=font(48, True), fill=(20, 20, 20))
    y = 340
    lines = ['Are you coming on Saturday?', 'Running 10 minutes late', 'Sent the photos!', 'Can you pick up milk?', 'Happy birthday!!',
             'Here is the address', 'Call me when you land', 'See you at 7', 'That was so much fun', 'Did you book the tickets?']
    while y < 2050:
        me = R.random() < 0.5
        t = R.choice(lines)
        tw = min(760, 60 + len(t) * 24)
        x0 = 1020 - tw if me else 60
        d.rounded_rectangle([x0, y, x0 + tw, y + 110], radius=40, fill=(60, 140, 250) if me else (233, 233, 235))
        d.text((x0 + 36, y + 32), t, font=font(38), fill=(255, 255, 255) if me else (20, 20, 20))
        y += 150
    d.rounded_rectangle([40, 2180, 1040, 2290], radius=55, outline=(200, 200, 205), width=4)
    return im


def shot_map(when):
    im = phone_canvas()
    d = ImageDraw.Draw(im)
    d.rectangle([0, 0, 1080, 2340], fill=(236, 233, 226))
    for _ in range(14):
        x = R.randint(0, 1080)
        d.line([(x, 0), (x + R.randint(-300, 300), 2340)], fill=(255, 255, 255), width=R.randint(14, 30))
        y = R.randint(0, 2340)
        d.line([(0, y), (1080, y + R.randint(-200, 200))], fill=(255, 255, 255), width=R.randint(14, 30))
    d.polygon([(200, 600), (500, 700), (450, 1100), (150, 1000)], fill=(200, 225, 190))
    d.line([(300, 1900), (500, 1500), (700, 1200), (760, 800)], fill=(50, 120, 240), width=22)
    d.ellipse([730, 760, 790, 820], fill=(230, 60, 50))
    status_bar(d, when)
    d.rounded_rectangle([40, 1950, 1040, 2290], radius=50, fill=(255, 255, 255))
    d.text((90, 2000), f'{R.randint(8, 45)} min ({R.randint(2, 30)}.{R.randint(0, 9)} mi)', font=font(54, True), fill=(30, 120, 60))
    d.text((90, 2090), 'Fastest route now', font=font(40), fill=(90, 90, 90))
    return im


def shot_app(when):
    im = phone_canvas()
    d = ImageDraw.Draw(im)
    status_bar(d, when)
    title = R.choice(['Settings', 'Order confirmed', 'Boarding pass', 'Weather', 'Steps'])
    d.text((60, 160), title, font=font(72, True), fill=(20, 20, 20))
    y = 320
    for _ in range(R.randint(6, 11)):
        d.rounded_rectangle([40, y, 1040, y + 140], radius=30, fill=(244, 244, 246))
        d.ellipse([80, y + 35, 150, y + 105], fill=jitter((90, 130, 220)))
        d.text((190, y + 45), R.choice(['Notifications', 'Wi-Fi', 'Battery', 'Order #4821', 'Gate B12', 'Seat 23C', 'Sunny, 72°', '8,214 steps', 'Privacy', 'Display']), font=font(42), fill=(30, 30, 30))
        y += 170
    return im


def shot_of_photo(when, photo):
    im = phone_canvas()
    d = ImageDraw.Draw(im)
    d.rectangle([0, 0, 1080, 2340], fill=(0, 0, 0))
    ph = photo.resize((1080, 810))
    im.paste(ph, (0, 760))
    status_bar(d, when, dark=True)
    d.text((60, 160), R.choice(['Family group', 'Photos', 'Shared album']), font=font(46, True), fill=(240, 240, 240))
    return im


def forward_card(text):
    im = gradient(1080, 1080, jitter((250, 220, 160)), jitter((240, 150, 170)))
    d = ImageDraw.Draw(im)
    for _ in range(14):
        x, y = R.randint(0, 1080), R.randint(0, 1080)
        s = R.randint(30, 80)
        for k in range(5):
            a = k * 2 * math.pi / 5
            d.ellipse([x + s * math.cos(a) - s / 2, y + s * math.sin(a) - s / 2, x + s * math.cos(a) + s / 2, y + s * math.sin(a) + s / 2], fill=jitter((255, 255, 255), 20))
        d.ellipse([x - s / 2, y - s / 2, x + s / 2, y + s / 2], fill=(250, 210, 60))
    d.text((540, 540), text, font=font(96, True), fill=(120, 30, 60), anchor='mm', align='center')
    return grain(im, 4)


# ------------------------------------------------------------------------------------------------------- documents

def pdf(path, lines, when, title=None):
    """A small text PDF (one page; Helvetica), readable by pdftotext."""
    os.makedirs(os.path.dirname(path), exist_ok=True)

    def esc(s):
        return s.replace('\\', '\\\\').replace('(', '\\(').replace(')', '\\)')

    content = ['BT', '/F1 11 Tf', '14 TL', '56 780 Td']
    if title:
        content += ['/F2 16 Tf', f'({esc(title)}) Tj', 'T*', 'T*', '/F1 11 Tf']
    for ln in lines:
        content.append(f'({esc(ln)}) Tj T*')
    content.append('ET')
    stream = '\n'.join(content).encode('latin-1', 'replace')
    objs = [b'<< /Type /Catalog /Pages 2 0 R >>',
            b'<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
            b'<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R /F2 5 0 R >> >> /Contents 6 0 R >>',
            b'<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
            b'<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>',
            b'<< /Length %d >>\nstream\n' % len(stream) + stream + b'\nendstream',
            b'<< /Producer (Demo library) /CreationDate (D:%s) >>' % when.strftime('%Y%m%d%H%M%S').encode()]
    out = io.BytesIO()
    out.write(b'%PDF-1.4\n')
    offs = []
    for i, o in enumerate(objs, 1):
        offs.append(out.tell())
        out.write(b'%d 0 obj\n' % i + o + b'\nendobj\n')
    x = out.tell()
    out.write(b'xref\n0 %d\n0000000000 65535 f \n' % (len(objs) + 1))
    for o in offs:
        out.write(b'%010d 00000 n \n' % o)
    out.write(b'trailer\n<< /Size %d /Root 1 0 R /Info 7 0 R >>\nstartxref\n%d\n%%%%EOF\n' % (len(objs) + 1, x))
    with open(path, 'wb') as fh:
        fh.write(out.getvalue())
    set_time(path, when)


def docx(path, paragraphs, when):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    body = ''.join(f'<w:p><w:r><w:t xml:space="preserve">{p.replace("&", "&amp;").replace("<", "&lt;")}</w:t></w:r></w:p>' for p in paragraphs)
    with zipfile.ZipFile(path, 'w', zipfile.ZIP_DEFLATED) as z:
        z.writestr('[Content_Types].xml', '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
                   '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>'
                   '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>')
        z.writestr('_rels/.rels', '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
                   '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>')
        z.writestr('word/document.xml', '<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">'
                   f'<w:body>{body}</w:body></w:document>')
    set_time(path, when)


def text(path, s, when):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, 'w', encoding='utf-8') as fh:
        fh.write(s)
    set_time(path, when)


def blob(path, n, when, seed=None):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    rr = random.Random(seed if seed is not None else path)
    with open(path, 'wb') as fh:
        fh.write(bytes(rr.getrandbits(8) for _ in range(n)))
    set_time(path, when)


def scan(path, lines, when, title):
    """A scanned page as a JPEG or PDF image: grey paper, a little skew, the text drawn."""
    im = Image.new('RGB', (1275, 1650), (246, 245, 240))
    d = ImageDraw.Draw(im)
    d.text((90, 90), title, font=font(44, True), fill=(30, 30, 30))
    y = 190
    for ln in lines:
        d.text((90, y), ln, font=font(28), fill=(40, 40, 40))
        y += 44
    im = im.rotate(R.uniform(-1.2, 1.2), fillcolor=(230, 230, 228)).filter(ImageFilter.GaussianBlur(0.6))
    os.makedirs(os.path.dirname(path), exist_ok=True)
    if path.lower().endswith('.pdf'):
        im.save(path, 'PDF', resolution=150)
    else:
        im.save(path, 'JPEG', quality=80)
    set_time(path, when)


# --------------------------------------------------------------------------------------------------- the made-up world

HOME = (37.3349, -121.8881)          # the household's home city
TAHOE = (39.0968, -120.0324)
KYOTO = (35.0116, 135.7681)
SF = (37.7749, -122.4194)
MONTEREY = (36.6002, -121.8947)
PEOPLE = ['Maya', 'Sam', 'Priya', 'Leo', 'Grandma', 'Alex']
BANK = 'Harbor Bank'
SAVINGS = 'Northwind Savings'
EMPLOYER = 'Acme Robotics'
CLINIC = 'Riverside Clinic'
SCHOOL = 'Springfield Elementary School'
INSURER = 'Bluebird Insurance'
SHOP = 'Home Builders Supply'
ADDRESS = '418 Elm Street'


def money():
    return f'${R.randint(120, 9800):,}.{R.randint(0, 99):02d}'


def acct():
    return f'****{R.randint(1000, 9999)}'


# --------------------------------------------------------------------------------------------------------- the camera roll

class Roll:
    def __init__(self, root):
        self.root = root
        self.n = 1000 + R.randint(0, 2000)
        self.made = []

    def name(self, when, kind='IMG', ext='jpg'):
        self.n += R.randint(1, 3)
        if kind == 'PXL':
            return f'PXL_{when.strftime("%Y%m%d_%H%M%S")}{R.randint(100, 999)}.{ext}'
        return f'{kind}_{self.n:04d}.{ext}'

    def photo(self, im, when, gps=None, kind='IMG', make='Google', model='Pixel 8', ext='jpg'):
        p = os.path.join(self.root, self.name(when, kind, ext))
        save_jpeg(im, p, when, gps, make, model)
        self.made.append(p)
        return p


def make_event(roll, start, days, gps, scenes, per_day, people=0, burst=0):
    for day in range(days):
        n = per_day + R.randint(-3, 3)
        t = start + dt.timedelta(days=day, hours=9 + R.random())
        for _ in range(n):
            t += dt.timedelta(minutes=R.randint(3, 40))
            if t.hour >= 22:
                break
            im = R.choice(scenes)()
            roll.photo(im, t, near(gps), kind='PXL')
            if burst and R.random() < burst:
                for k in range(R.randint(2, 4)):
                    im2 = im.rotate(R.uniform(-1.5, 1.5)).crop((8, 8, W - 8, H - 8)).resize((W, H))
                    roll.photo(im2, t + dt.timedelta(seconds=k + 1), near(gps, 0.05), kind='PXL')


def camera_roll(root, scale=1.0):
    roll = Roll(root)
    k = (lambda n: max(3, int(n * scale)))
    # Trips and occasions (events)
    make_event(roll, dt.datetime(2024, 7, 18), 5, TAHOE, [lambda: scene_landscape(water=True), lambda: scene_landscape(), scene_beach,
                                                          lambda: scene_people(outdoor=True), scene_selfie, scene_food], k(22), burst=0.12)
    make_event(roll, dt.datetime(2024, 4, 2), 6, KYOTO, [scene_temple, scene_city, scene_food, scene_selfie, lambda: scene_people(2, outdoor=True)], k(14), burst=0.08)
    make_event(roll, dt.datetime(2024, 3, 9), 2, SF, [scene_city, scene_food, scene_selfie], k(26))
    make_event(roll, dt.datetime(2024, 1, 20), 1, MONTEREY, [scene_beach, lambda: scene_landscape(water=True), lambda: scene_people(3, outdoor=True)], k(27))
    make_event(roll, dt.datetime(2023, 10, 14), 1, HOME, [lambda: scene_people(R.randint(4, 6), party=True), scene_food, lambda: scene_people(3, party=True)], k(34))
    make_event(roll, dt.datetime(2023, 12, 23), 3, TAHOE, [lambda: scene_landscape(snow=True), lambda: scene_people(3, outdoor=True), scene_selfie], k(12))
    # A camera shoot on the lake trip: another camera, its own names
    t = dt.datetime(2024, 7, 20, 17, 40)
    for i in range(k(28)):
        t += dt.timedelta(seconds=R.randint(20, 160))
        p = os.path.join(root, f'DSC0{4100 + i}.JPG')
        save_jpeg(scene_landscape(water=True, sunset=True), p, t, near(TAHOE, 0.2), 'SONY', 'ILCE-7M4')
    # Everyday at home: food, pets, selfies, the kids, over two years
    start = dt.datetime(2023, 1, 5)
    for i in range(k(150)):
        t = start + dt.timedelta(days=R.uniform(0, 700), hours=R.uniform(8, 20))
        f = R.choice([scene_food, scene_food, scene_pet, scene_pet, scene_selfie, lambda: scene_people(2), lambda: scene_landscape()])
        roll.photo(f(), t, near(HOME, 4), kind=R.choice(['IMG', 'PXL']))
    # Receipts photographed
    for i in range(k(12)):
        t = start + dt.timedelta(days=R.uniform(0, 700), hours=R.uniform(9, 19))
        roll.photo(scene_receipt(R.choice([SHOP, 'Corner Cafe', 'Green Grocer', 'City Pharmacy']), None, t), t, near(HOME, 3))
    # Screenshots: chats, maps, apps, and screenshots of family photos shared in a chat
    pool = [p for p in roll.made if 'PXL_' in p]
    for i in range(k(55)):
        t = start + dt.timedelta(days=R.uniform(0, 700), hours=R.uniform(8, 23))
        r = R.random()
        if r < 0.3 and pool:
            src = Image.open(R.choice(pool)).convert('RGB')
            im = shot_of_photo(t, src)
        elif r < 0.55:
            im = shot_chat(t, PEOPLE)
        elif r < 0.75:
            im = shot_map(t)
        else:
            im = shot_app(t)
        p = os.path.join(root, f'Screenshot_{t.strftime("%Y%m%d-%H%M%S")}.png')
        im.save(p, 'PNG')
        set_time(p, t)
    # Forwards: greetings and memes from chats, re-compressed, no camera metadata
    for i in range(k(16)):
        t = start + dt.timedelta(days=R.uniform(0, 700), hours=R.uniform(6, 9))
        p = os.path.join(root, f'IMG-{t.strftime("%Y%m%d")}-WA{R.randint(0, 99):04d}.jpg')
        forward_card(R.choice(['Good morning!', 'Happy Diwali', 'Have a\nblessed day', 'Happy\nWeekend', 'Monday\nmood'])).save(p, 'JPEG', quality=60)
        set_time(p, t)
    # Copies: an exact duplicate set from a second import, and messenger re-compressions of trip photos
    for src in R.sample(pool, min(len(pool), k(24))):
        b, e = os.path.splitext(src)
        shutil.copy2(src, f'{b} (1){e}')
    for src in R.sample(pool, min(len(pool), k(10))):
        t = dt.datetime.fromtimestamp(os.path.getmtime(src)) + dt.timedelta(hours=2)
        p = os.path.join(root, f'IMG-{t.strftime("%Y%m%d")}-WA{R.randint(100, 999):04d}.jpg')
        Image.open(src).convert('RGB').resize((1024, 768)).save(p, 'JPEG', quality=55)
        set_time(p, t)
    # Live Photos: an image and its short video, one name
    if shutil.which('ffmpeg'):
        for src in R.sample([p for p in roll.made if os.path.basename(p).startswith('IMG_')], min(4, len(roll.made))):
            mov = os.path.splitext(src)[0] + '.MOV'
            subprocess.run(['ffmpeg', '-loglevel', 'error', '-y', '-loop', '1', '-i', src, '-t', '1.5', '-vf', 'scale=640:-2', '-pix_fmt', 'yuv420p', mov], check=False)
            if os.path.exists(mov):
                shutil.copystat(src, mov)
    return roll


# ------------------------------------------------------------------------------------------------------------ Downloads

def downloads(root):
    base = dt.datetime(2024, 5, 1, 10)
    for i in range(1, 6):
        text(os.path.join(root, f'meeting-notes-{i}.md'), f'# Weekly sync {i}\n\n- Status of the launch\n- Hiring\n- {R.choice(["Budget", "Roadmap", "Offsite"])}\n', base + dt.timedelta(days=7 * i))
    docx(os.path.join(root, 'Report.docx'), ['Quarterly report', 'Draft one.'], dt.datetime(2024, 2, 1, 9))
    docx(os.path.join(root, 'Report final.docx'), ['Quarterly report', 'Draft two, with the numbers.'], dt.datetime(2024, 2, 11, 16))
    docx(os.path.join(root, 'Report final (2).docx'), ['Quarterly report', 'The final version, with the charts.'], dt.datetime(2024, 2, 14, 18))
    proj = os.path.join(root, 'CloudProject')
    w = dt.datetime(2024, 3, 3, 21)
    text(os.path.join(proj, 'package.json'), json.dumps({'name': 'cloud-project', 'version': '0.3.0', 'private': True, 'scripts': {'start': 'node src/index.js'}}, indent=2), w)
    text(os.path.join(proj, 'README.md'), '# Cloud project\n\nA small web service.\n', w)
    text(os.path.join(proj, 'src', 'index.js'), "const http = require('http');\nhttp.createServer((q, s) => s.end('ok')).listen(3000);\n", w)
    text(os.path.join(proj, 'src', 'util.js'), 'module.exports = { add: (a, b) => a + b };\n', w)
    text(os.path.join(proj, '.gitignore'), 'node_modules/\n', w)
    for n in ('Pixelpad-2.4.1.dmg', 'Pixelpad-2.4.1 (1).dmg'):
        blob(os.path.join(root, n), 300_000, dt.datetime(2024, 4, 3, 12), seed='pixelpad')
    blob(os.path.join(root, 'notes-app-setup-1.2.exe'), 250_000, dt.datetime(2023, 11, 9, 8))
    blob(os.path.join(root, 'dataset.zip.crdownload'), 90_000, dt.datetime(2024, 6, 1, 23))
    blob(os.path.join(root, 'video.mp4.part'), 120_000, dt.datetime(2024, 6, 2, 1))
    pack = os.path.join(root, 'brochure-pack')
    for i in range(1, 4):
        pdf(os.path.join(pack, f'brochure-{i}.pdf'), ['Spring catalogue', f'Page {i}'], dt.datetime(2024, 3, 20, 10), 'Brochure')
    with zipfile.ZipFile(os.path.join(root, 'brochure-pack.zip'), 'w') as z:
        for i in range(1, 4):
            z.write(os.path.join(pack, f'brochure-{i}.pdf'), f'brochure-pack/brochure-{i}.pdf')
    set_time(os.path.join(root, 'brochure-pack.zip'), dt.datetime(2024, 3, 20, 10))
    with zipfile.ZipFile(os.path.join(root, 'photos-from-sam.zip'), 'w') as z:
        for i in range(3):
            b = io.BytesIO()
            scene_beach().resize((800, 600)).save(b, 'JPEG', quality=70)
            z.writestr(f'beach-{i + 1}.jpg', b.getvalue())
    set_time(os.path.join(root, 'photos-from-sam.zip'), dt.datetime(2024, 7, 25, 19))
    text(os.path.join(root, 'budget-2024.csv'), 'month,spent\n' + ''.join(f'2024-{m:02d},{R.randint(2000, 4000)}\n' for m in range(1, 13)), dt.datetime(2024, 1, 2, 9))
    # Documents with names that say nothing
    pdf(os.path.join(root, '537638125_Mar2024.pdf'), [BANK, f'Account {acct()}', 'Statement period: March 1 - March 31, 2024', f'Opening balance {money()}', f'Closing balance {money()}'],
        dt.datetime(2024, 4, 2, 7), 'Monthly statement')
    pdf(os.path.join(root, 'attachment 4.pdf'), ['Form W-2 Wage and Tax Statement 2023', f'Employer: {EMPLOYER}', 'Employee: Sam Rivera', f'Wages, tips: {money()}'],
        dt.datetime(2024, 1, 29, 12), 'W-2 2023')
    pdf(os.path.join(root, 'document (1).pdf'), [SCHOOL, 'Report card, school year 2024-25', 'Student: Sam Rivera, Grade 5', 'Reading: Meets', 'Math: Exceeds'],
        dt.datetime(2025, 1, 24, 15), 'Report card')
    pdf(os.path.join(root, 'OfferLetter_Acme.pdf'), [EMPLOYER, 'November 13, 2017', 'Dear Sam Rivera,', 'We are pleased to offer you the position of Engineer.'],
        dt.datetime(2017, 11, 13, 10), 'Offer letter')
    pdf(os.path.join(root, 'Receipt-0610.pdf'), [SHOP, 'June 10, 2026', f'Total {money()}', 'Thank you for shopping'], dt.datetime(2026, 6, 10, 14), 'Receipt')
    pdf(os.path.join(root, '1099-INT.pdf'), ['Form 1099-INT Interest Income 2024', f'Payer: {SAVINGS}', 'Recipient: Maya Rivera', f'Interest income {money()}'],
        dt.datetime(2025, 2, 1, 8), '1099-INT 2024')
    blob(os.path.join(root, 'download.pdf'), 4000, dt.datetime(2024, 5, 5, 5))
    shutil.copy2(os.path.join(root, '537638125_Mar2024.pdf'), os.path.join(root, '537638125_Mar2024 (1).pdf'))


# ------------------------------------------------------------------------------------------------------------ Documents

def documents(root):
    # The owner's own folders, kept and extended
    for y in (2021, 2022):
        pdf(os.path.join(root, 'Taxes', str(y), f'{y} Tax return.pdf'), [f'Individual income tax return {y}', 'Maya and Sam Rivera'], dt.datetime(y + 1, 4, 10), f'Tax return {y}')
    pdf(os.path.join(root, 'Medical', 'Maya vaccination record.pdf'), [CLINIC, 'Immunization record', 'Patient: Maya Rivera'], dt.datetime(2022, 6, 1), 'Vaccinations')
    # The loose pile: scans and downloads
    for m in (1, 2, 3, 4, 5, 6):
        end = dt.date(2024, m + 1, 1) - dt.timedelta(days=1)
        pdf(os.path.join(root, f'{R.randint(10**8, 10**9)}_{end.strftime("%b%Y")}.pdf'),
            [BANK, f'Account {acct()}', f'Statement period: {end.strftime("%B")} 1 - {end.strftime("%B %d, %Y")}', f'Closing balance {money()}'],
            dt.datetime(end.year, end.month, end.day) + dt.timedelta(days=2), 'Monthly statement')
    for y in (2023, 2024):
        pdf(os.path.join(root, f'tax-{y}-w2.pdf'), [f'Form W-2 Wage and Tax Statement {y}', f'Employer: {EMPLOYER}', 'Employee: Sam Rivera', f'Wages {money()}'], dt.datetime(y + 1, 1, 30), f'W-2 {y}')
        pdf(os.path.join(root, f'Scan {y}-02-03.pdf'), [f'Form 1099-INT {y}', f'Payer: {SAVINGS}', 'Recipient: Maya Rivera'], dt.datetime(y + 1, 2, 3), f'1099-INT {y}')
    for who, d in (('Maya Rivera', dt.datetime(2024, 2, 11)), ('Maya Rivera', dt.datetime(2024, 8, 19)), ('Sam Rivera', dt.datetime(2024, 3, 2)), ('Sam Rivera', dt.datetime(2023, 9, 14))):
        scan(os.path.join(root, f'Scan_{R.randint(1, 999):04d}.pdf'), [CLINIC, 'Laboratory report', f'Patient: {who}', f'Collected: {d.strftime("%B %d, %Y")}', 'Results: within range'], d, 'Lab report')
    for i in range(2):
        scan(os.path.join(root, f'Epson_0518202418181{i}.jpg'), ['IDENTITY CARD - SPECIMEN', 'Name: Maya Rivera', 'Republic of Examplia', f'Page {i + 1} of 2'], dt.datetime(2024, 5, 18, 18, 18, 10 + i), 'Identity card')
    pdf(os.path.join(root, 'policy_renewal.pdf'), [INSURER, 'Homeowners policy renewal', f'Property: {ADDRESS}', 'Policy period: 2024-06-01 to 2025-05-31'], dt.datetime(2024, 5, 2), 'Policy renewal')
    pdf(os.path.join(root, 'lease-addendum-signed.pdf'), ['Lease addendum', f'Property: {ADDRESS}', 'Signed June 3, 2024'], dt.datetime(2024, 6, 3), 'Lease addendum')
    pdf(os.path.join(root, 'car-insurance-card.pdf'), [INSURER, 'Auto insurance card', 'Vehicle: 2019 Subaru Outback', 'Valid 2024-2025'], dt.datetime(2024, 9, 1), 'Insurance card')
    for i, d in enumerate((dt.datetime(2024, 1, 15), dt.datetime(2024, 6, 2), dt.datetime(2024, 10, 20))):
        pdf(os.path.join(root, f'document ({i + 2}).pdf'), [SHOP, d.strftime('%B %d, %Y'), f'Total {money()}'], d, 'Receipt')
    pdf(os.path.join(root, 'Grade5_Reportcard.pdf'), [SCHOOL, 'Report card, school year 2024-25', 'Student: Sam Rivera, Grade 5'], dt.datetime(2025, 1, 24), 'Report card')
    pdf(os.path.join(root, 'paystub_dec.pdf'), [EMPLOYER, 'Pay statement December 2024', 'Employee: Sam Rivera', f'Net pay {money()}'], dt.datetime(2024, 12, 31), 'Pay statement')
    blob(os.path.join(root, 'IMG_20240311.pdf'), 2600, dt.datetime(2024, 3, 11))


# ---------------------------------------------------------------------------------------------------------- the backup

def backup(root):
    w = dt.datetime(2019, 6, 1, 12)
    for proj in ('weather-app', 'thesis-code', 'portfolio-site'):
        p = os.path.join(root, 'Projects', proj)
        text(os.path.join(p, 'package.json' if proj != 'thesis-code' else 'pyproject.toml'),
             json.dumps({'name': proj, 'version': '1.0.0'}) if proj != 'thesis-code' else '[project]\nname = "thesis-code"\nversion = "1.0"\n', w)
        text(os.path.join(p, 'README.md'), f'# {proj}\n', w)
        text(os.path.join(p, 'src', 'main.' + ('py' if proj == 'thesis-code' else 'js')), '# main\n', w)
        if proj != 'thesis-code':
            for i in range(30):
                text(os.path.join(p, 'node_modules', f'pkg{i}', 'index.js'), 'module.exports = {};\n', w)
        else:
            for i in range(10):
                blob(os.path.join(p, '__pycache__', f'mod{i}.cpython-37.pyc'), 800, w)
    for term in ('2014 Fall - Algorithms', '2015 Spring - Networks'):
        for i in range(1, 4):
            pdf(os.path.join(root, 'School', term, f'homework{i}.pdf'), [term, f'Homework {i}'], w, f'Homework {i}')
    for i in range(12):
        t = dt.datetime(2018, 8, 1) + dt.timedelta(days=R.uniform(0, 300))
        save_jpeg(R.choice([scene_landscape, scene_food, scene_pet])(), os.path.join(root, 'Photos export', f'IMG_{100 + i:04d}.jpg'), t, near(HOME))
    text(os.path.join(root, 'Desktop', 'todo.txt'), 'renew passport\n', w)
    blob(os.path.join(root, 'Desktop', '.DS_Store'), 600, w)
    blob(os.path.join(root, 'Desktop', 'Thumbs.db'), 900, w)


def main():
    global R
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('folder')
    ap.add_argument('--seed', type=int, default=7)
    ap.add_argument('--small', action='store_true', help='about a third of the photos (a quicker run)')
    a = ap.parse_args()
    R = random.Random(a.seed)
    root = os.path.abspath(a.folder)
    os.makedirs(root, exist_ok=True)
    scale = 0.35 if a.small else 1.0
    roll = camera_roll(os.path.join(root, 'Camera Uploads'), scale)
    print(f'Camera Uploads: {len(os.listdir(os.path.join(root, "Camera Uploads")))} files')
    camera_roll(os.path.join(root, 'Phone'), 0.25)
    print(f'Phone: {len(os.listdir(os.path.join(root, "Phone")))} files')
    downloads(os.path.join(root, 'Downloads'))
    documents(os.path.join(root, 'Documents'))
    backup(os.path.join(root, 'Old laptop (2019)'))
    total = sum(len(f) for _, _, f in os.walk(root))
    print(f'{root}: {total} files')


if __name__ == '__main__':
    main()
