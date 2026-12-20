"""File names for documents (docs/organization-model.md, "Names"): one readable pattern, built from what the document is,
never from where it came from.

    <date> <What>[ - <detail>][ - <Person>].<ext>

- date     the date that files it, as precise as the document says and no more: YYYY-MM-DD, YYYY-MM, YYYY, a tax year
           ("2023", "2023–24") or a school year; left out when the date isn't on the document (a file's time is not
           a document date; conf < 0.7)
- What     the kind of document in plain words ("Statement", "W-2", "Lab report", "Passport")
- detail   who it is from (the issuer: "Chase", "Acme") or what it is about (an address, a vehicle, a course), when the
           folder it lands in doesn't already say it
- Person   whose record it is, only for a person the owner confirmed and only when the folder doesn't already say it
           (Documents/Alex/Health/... needs no " - Alex")
- ext      kept, lower case; a name never loses its extension (a destination is always a full file name)

Names keep to: NFC, no `\\ / : * ? " < > |` or control characters, single spaces, " - " between parts, no trailing dot or
space, at most 120 characters before the extension, no identifiers (an account, policy or passport number never goes in a
name). Siblings that would share one name are numbered: " - Page 01", " - Page 02" in scan order when they are the pages of
one scan, else as copies, " (2)" after the first.

Generic names are the ones that say nothing a person would search for: scanner and camera names (Scan_0001, Epson_0518...,
IMG_1234), downloads (attachment 3, document (1), download), hashes and UUIDs, bare numbers. They are the ones worth
renaming first.
"""
import os
import re
import unicodedata

BAD = re.compile(r'[\\/:*?"<>|\x00-\x1f]')
MAX_STEM = 120
SEP = ' - '

GENERIC = re.compile(r'''(?ix)^(
      (img|dsc|dscn|dscf|pxl|pict?|photo|image|mvimg|vid|screenshot)[\s_-]*[\d_ -]+(\s*\(\d+\))?
    | (scan(ned)?|scanner|epson|canon|hp|brother|xerox|doc|document|file|page|attachment|untitled|download|unnamed|new\s?document|image)
        ([\s_-]*[\d_ -]*)(\s*\(\d+\))?
    | [0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}
    | [0-9a-f]{16,}
    | [\d\s_.-]+
    | \d+_[a-z]{3}\d{4}
)$''')


def is_generic(name):
    """A name that says nothing about the document (scanner, camera, download, hash or number names)."""
    stem = os.path.splitext(os.path.basename(name or ''))[0].strip()
    return not stem or bool(GENERIC.match(stem))


def clean(part):
    """One safe name part: NFC, reserved characters as '-', single spaces, no trailing dot or space."""
    s = unicodedata.normalize('NFC', str(part or '')).strip()
    s = BAD.sub('-', s)
    s = re.sub(r'\s+', ' ', s).strip(' .-')
    return s


def date_label(per):
    """The date part from a period ({kind, value, date, conf}): the day when the document gives one, else its month or
    year; tax and school years as they are. None when the date is a guess (the file's time, conf < 0.7)."""
    if not per or not isinstance(per, dict) or per.get('conf', 0) < 0.7 or per.get('kind') == 'file_time':
        return None
    if per.get('kind') in ('tax_year', 'school_year'):
        return str(per.get('value') or '') or None
    d = per.get('date')
    if isinstance(d, str) and re.match(r'^\d{4}-\d{2}-\d{2}$', d):
        return d
    v = str(per.get('value') or '')
    m = re.match(r'^(\d{4}(-\d{2}(-\d{2})?)?)', v)
    return m.group(1) if m else None


def _said(text, path_says):
    t = (text or '').casefold()
    return bool(t) and any(t == p.casefold() or t in re.split(r'[\s_-]+', p.casefold()) for p in path_says if p)


def file_name(what, ext='', date=None, detail=None, person=None, path_says=()):
    """'<date> <What>[ - <detail>][ - <Person>].<ext>', or None without a What. path_says: the folder names the file will
    sit in; a detail or person they already name is left out of the file name."""
    what = clean(what)
    if not what:
        return None
    parts = [what]
    detail = clean(detail)
    if detail and detail.casefold() not in what.casefold() and not _said(detail, path_says):
        parts.append(detail)
    person = clean(person)
    if person and not _said(person, path_says) and not _said(person.split()[0], path_says):
        parts.append(person)
    stem = SEP.join(parts)
    date = clean(date)
    if date:
        stem = f'{date} {stem}'
    stem = stem[:MAX_STEM].rstrip(' .-')
    ext = (ext or '').lstrip('.').lower()
    return stem + (f'.{ext}' if ext else '')


SCANNER = re.compile(r'(?i)^(scan(ned)?|scanner|epson|canon|hp|brother|xerox|img|doc)[\s_-]*\d')


def is_scanner_name(name):
    """A scanner's (or a phone scan's) own name: Epson_0518..., Scan_0001, Scanned_2026..."""
    return bool(SCANNER.match(os.path.basename(name or '')))


def copy_numbered(name, n):
    """'Lease - Elm St.pdf', 2 -> 'Lease - Elm St (2).pdf' (at the last dot, so a dot in the name is safe)."""
    stem, ext = os.path.splitext(name)
    return f'{stem} ({n}){ext}'


def number_siblings(names, pages=()):
    """{key: name} -> {key: name} for names two or more keys would share (compared case-folded, as SMB does). When they are
    all scans (keys in pages) they are the pages of one document: " - Page 01", " - Page 02" in key order (scan order).
    Otherwise they are copies: the first keeps the name, the next get " (2)", " (3)". Unique names are untouched."""
    by = {}
    for k in sorted(names, key=str):
        by.setdefault(unicodedata.normalize('NFC', names[k]).casefold(), []).append(k)
    out = {}
    for ks in by.values():
        if len(ks) == 1:
            out[ks[0]] = names[ks[0]]
        elif all(k in pages for k in ks):
            w = max(2, len(str(len(ks))))
            for i, k in enumerate(ks, 1):
                stem, ext = os.path.splitext(names[k])
                out[k] = f'{stem}{SEP}Page {i:0{w}d}{ext}'
        else:
            for i, k in enumerate(ks, 1):
                out[k] = names[k] if i == 1 else copy_numbered(names[k], i)
    return out


def keeps_extension(src, dst):
    """A file's new name keeps its extension (case aside): False when a move would turn 'bill.pdf' into 'Receipts/Medical'
    (a folder given as the destination)."""
    a = os.path.splitext(os.path.basename(src))[1].lower()
    b = os.path.splitext(os.path.basename(dst))[1].lower()
    return not a or a == b
