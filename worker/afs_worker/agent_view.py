"""What an agent is given, rendered into the organization's agent-view folder (Claude-first wave 1, WP-C3; CLAUDE-ENGINE.md
§6.2). Derivatives only, never originals:

- contact sheets: numbered tiles of at most 190 px, pixels only (no EXIF, no location, no file name on the tile); a
  sensitive image is a grey tile marked "sensitive" (the agent knows it exists, never sees it); protected and Local only
  items are left out and only counted;
- snippet cards: a document's type guess and the first ~1.2 KB of its text with every identifier replaced (redact.py);
  sensitive documents only at Deep, and then as redacted text, never as an image; protected files never.

Every derivative written is a ledger row ({sha1, item, derivative, file, bytes, tokens}); the server stores them
(agent_ledger). The gates are the same functions the HTTP path uses (gate()); nothing here sends anything.
"""
import io
import os

from .attributes import redact, sensitivity

LEVELS = ('local_only', 'names', 'samples', 'deep')
TILE = 190
SNIPPET_CHARS = 1200


def gate(tier, level, derivative):
    """(allowed, why) for one item's derivative at a consent level. tier: protected | sensitive | personal (+ local_only)."""
    if level not in LEVELS:
        return False, 'unknown consent level'
    if LEVELS.index(level) < LEVELS.index('samples'):
        return False, f'{level}: no content for an agent'
    if tier.get('local_only'):
        return False, 'Local only'
    t = tier.get('tier')
    if t == 'protected':
        return False, 'protected'
    if t == 'sensitive':
        if derivative == 'snippet' and level == 'deep':
            return True, 'deep: redacted text only'
        return False, 'sensitive'
    return True, ''


def snippet_card(item, text, tier=None, meta=None, chars=SNIPPET_CHARS):
    """A snippet card's text: the type guess, the page count and producer when known, the part read, and the first
    lines (at most `chars`) with identifiers replaced. meta: {page_count, producer, pages, lines, line_count}."""
    red, spans = redact.redact((text or '')[:chars * 2])
    red = red[:chars]
    dt = (tier or {}).get('doc_type') or sensitivity.doc_type_guess(text)
    head = [f'type guess: {dt or "unknown"}', f'identifiers replaced: {len(spans)}']
    m = meta or {}
    if m.get('page_count'):
        head.append(f"pages: {m['page_count']}")
    if m.get('producer'):
        head.append(f"producer: {redact.redact(str(m['producer']))[0][:80]}")
    if isinstance(m.get('pages'), list):
        head.append(f"read: pages {m['pages'][0]}-{m['pages'][1]}")
    elif isinstance(m.get('lines'), list):
        head.append(f"read: lines {m['lines'][0]}-{m['lines'][1]} of {m.get('line_count', '?')}")
    if len(text or '') > chars:
        head.append(f'cut at {chars} characters')
    return '\n'.join(head) + '\n---\n' + red


def contact_sheet(tiles, cols=8, tile=TILE, lab=18):
    """A JPEG of numbered tiles. tiles: [(n, pil_image or None for a grey "sensitive" tile[, caption])]; the caption (a
    date, the form) is printed after the number. A 48-tile sheet at tile=176, lab=14 is 1408 x 1140 px (about 2,140
    image tokens at w*h/750)."""
    from PIL import Image, ImageDraw, ImageFont
    rows = (len(tiles) + cols - 1) // cols
    sheet = Image.new('RGB', (cols * tile, max(1, rows) * (tile + lab)), 'white')
    d = ImageDraw.Draw(sheet)
    try:
        font = ImageFont.load_default(size=lab - 4)
    except TypeError:
        font = ImageFont.load_default()
    for j, t0 in enumerate(tiles):
        n, im = t0[0], t0[1]
        cap = t0[2] if len(t0) > 2 and t0[2] else ''
        x, y = (j % cols) * tile, (j // cols) * (tile + lab)
        if im is None:
            d.rectangle((x + 3, y + 3, x + tile - 3, y + tile - 3), fill='#9a9a9a')
            d.text((x + tile // 2 - 30, y + tile // 2 - 8), 'sensitive', fill='#ffffff', font=font)
        else:
            t = im.convert('RGB')
            t.thumbnail((tile - 6, tile - 6))
            sheet.paste(t, (x + (tile - t.width) // 2, y + (tile - t.height) // 2))
        d.rectangle((x, y + tile, x + tile - 1, y + tile + lab - 1), fill='#111111')
        d.text((x + 4, y + tile + 1), f'{n}  {cap}'.strip() if cap else str(n), fill='#ffffff', font=font)
    buf = io.BytesIO()
    sheet.save(buf, 'JPEG', quality=82)
    return buf.getvalue(), sheet.size


def render(out_dir, level, images=(), documents=(), per_sheet=48, prefix='sheet', cols=8, tile=TILE, lab=18):
    """Write what an agent may see of these items into out_dir (the organization's agent-view folder).

    images: [{'sha1', 'item', 'tier', 'image': PIL image}]; documents: [{'sha1', 'item', 'tier', 'text'}].
    Returns {'files': [...], 'ledger': [...], 'left_out': n, 'grey': n, 'refused': {why: n}}."""
    os.makedirs(out_dir, exist_ok=True)
    files, ledger, refused = [], [], {}
    left_out = grey = 0
    if LEVELS.index(level) < LEVELS.index('samples'):
        return {'files': [], 'ledger': [], 'left_out': len(images) + len(documents), 'grey': 0, 'refused': {f'{level}: no content for an agent': len(images) + len(documents)}}
    shown = []
    for it in images:
        ok, why = gate(it['tier'], level, 'sheet_tile')
        if ok:
            shown.append((it, it['image']))
        elif why in ('protected', 'Local only'):
            left_out += 1
            refused[why] = refused.get(why, 0) + 1
        else:
            shown.append((it, None))   # a grey tile: it exists, its picture is never shown
            grey += 1
            refused[why] = refused.get(why, 0) + 1
    for s0 in range(0, len(shown), per_sheet):
        chunk = shown[s0:s0 + per_sheet]
        name = f'{prefix}-{s0 // per_sheet + 1:02d}.jpg'
        jpeg, (w, h) = contact_sheet([(s0 + j + 1, im, it.get('caption')) for j, (it, im) in enumerate(chunk)], cols=cols, tile=tile, lab=lab)
        with open(os.path.join(out_dir, name), 'wb') as f:
            f.write(jpeg)
        files.append(name)
        ledger.append({'derivative': 'sheet', 'file': name, 'bytes': len(jpeg), 'tokens': round(w * h / 750)})
        for it, im in chunk:
            if im is not None:
                ledger.append({'derivative': 'sheet_tile', 'sha1': it.get('sha1'), 'item': it.get('item'), 'file': name, 'bytes': 0, 'tokens': 0})
    for k, it in enumerate(documents):
        ok, why = gate(it['tier'], level, 'snippet')
        if not ok:
            left_out += 1
            refused[why] = refused.get(why, 0) + 1
            continue
        card = snippet_card(it, it.get('text'), it['tier'], it.get('meta'), it.get('chars') or SNIPPET_CHARS)
        name = it.get('file') or f'snippet-{k + 1:03d}.txt'
        with open(os.path.join(out_dir, name), 'w', encoding='utf-8') as f:
            f.write(card)
        files.append(name)
        ledger.append({'derivative': 'snippet', 'sha1': it.get('sha1'), 'item': it.get('item'), 'file': name, 'bytes': len(card.encode()),
                       'tokens': max(1, len(card) // 4)})
    return {'files': files, 'ledger': ledger, 'left_out': left_out, 'grey': grey, 'refused': refused}
