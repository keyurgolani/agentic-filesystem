"""Redaction (Claude-first wave 1, WP-C3; CLAUDE-ENGINE.md §6.2): find identifiers in text and replace them with typed
placeholders before any snippet could reach an agent. Regexes with checksums (Luhn for cards, Verhoeff for Aadhaar,
mod-97 for IBAN, the ABA check for US routing numbers), keyword context for account, policy and passport numbers, and
an optional entity-span provider (GLiNER-class, capability ner.spans) when one is installed.

    [CARD …1234]  [ACCOUNT …1234]  [ID]  [EMAIL]  [PHONE]  [ADDRESS]

Raw identifiers are never stored: a mention keeps a hash and the last four characters only. scan() finds, redact()
replaces, leaks() is the identifier-leak gate (EVAL.md §1.4): what an agent-bound text still holds.
"""
import hashlib
import re
from dataclasses import dataclass

_D = r'(?<![\w-])'
_E = r'(?![\w-])'


def luhn_ok(digits):
    s, alt = 0, False
    for ch in reversed(digits):
        d = ord(ch) - 48
        if alt:
            d *= 2
            if d > 9:
                d -= 9
        s += d
        alt = not alt
    return len(digits) >= 12 and s % 10 == 0


_VD = [[0, 1, 2, 3, 4, 5, 6, 7, 8, 9], [1, 2, 3, 4, 0, 6, 7, 8, 9, 5], [2, 3, 4, 0, 1, 7, 8, 9, 5, 6], [3, 4, 0, 1, 2, 8, 9, 5, 6, 7],
       [4, 0, 1, 2, 3, 9, 5, 6, 7, 8], [5, 9, 8, 7, 6, 0, 4, 3, 2, 1], [6, 5, 9, 8, 7, 1, 0, 4, 3, 2], [7, 6, 5, 9, 8, 2, 1, 0, 4, 3],
       [8, 7, 6, 5, 9, 3, 2, 1, 0, 4], [9, 8, 7, 6, 5, 4, 3, 2, 1, 0]]
_VP = [[0, 1, 2, 3, 4, 5, 6, 7, 8, 9], [1, 5, 7, 6, 2, 8, 3, 0, 9, 4], [5, 8, 0, 3, 7, 9, 6, 1, 4, 2], [8, 9, 1, 6, 0, 4, 3, 5, 2, 7],
       [9, 4, 5, 3, 1, 2, 6, 8, 7, 0], [4, 2, 8, 6, 5, 7, 3, 9, 0, 1], [2, 7, 9, 3, 8, 0, 6, 4, 1, 5], [7, 0, 4, 6, 9, 1, 3, 2, 5, 8]]


def verhoeff_ok(digits):
    c = 0
    for i, ch in enumerate(reversed(digits)):
        c = _VD[c][_VP[i % 8][ord(ch) - 48]]
    return c == 0


def verhoeff_digit(digits):
    """The check digit that makes digits + d Verhoeff-valid (tests generate synthetic numbers with it)."""
    inv = [0, 4, 3, 2, 1, 5, 6, 7, 8, 9]
    c = 0
    for i, ch in enumerate(reversed(digits)):
        c = _VD[c][_VP[(i + 1) % 8][ord(ch) - 48]]
    return str(inv[c])


def iban_ok(s):
    s = re.sub(r'\s', '', s).upper()
    if not re.match(r'^[A-Z]{2}\d{2}[A-Z0-9]{10,30}$', s):
        return False
    r = s[4:] + s[:4]
    n = ''.join(str(int(ch, 36)) for ch in r)
    return int(n) % 97 == 1


def aba_ok(d):
    if len(d) != 9:
        return False
    w = [3, 7, 1] * 3
    return sum(int(x) * y for x, y in zip(d, w)) % 10 == 0


@dataclass
class Span:
    kind: str          # card | account | iban | routing | ssn | aadhaar | pan | passport | id | email | phone | address
    start: int
    end: int
    last4: str
    digest: str        # sha256 of the normalised identifier, 16 hex (never the number)
    checked: bool      # a checksum confirmed it

    @property
    def placeholder(self):
        if self.kind == 'card':
            return f'[CARD …{self.last4}]'
        if self.kind in ('account', 'iban', 'routing'):
            return f'[ACCOUNT …{self.last4}]'
        if self.kind == 'email':
            return '[EMAIL]'
        if self.kind == 'phone':
            return '[PHONE]'
        if self.kind == 'address':
            return '[ADDRESS]'
        return '[ID]'


def _span(kind, m, raw, checked, start=None, end=None):
    norm = re.sub(r'[\s.-]', '', raw).upper()
    return Span(kind, m.start() if start is None else start, m.end() if end is None else end, norm[-4:],
                hashlib.sha256(norm.encode()).hexdigest()[:16], checked)


_CARD = re.compile(_D + r'(?:\d[ -]?){12,18}\d' + _E)
_IBAN = re.compile(r'(?<![A-Z0-9])[A-Z]{2}\d{2}(?: ?[A-Z0-9]{4}){2,7}(?: ?[A-Z0-9]{1,4})?(?![A-Z0-9])')
_SSN = re.compile(_D + r'(?!000|666|9\d\d)\d{3}[- ](?!00)\d{2}[- ](?!0000)\d{4}' + _E)
_SSN_BARE = re.compile(r'(?i)\b(ssn|social security(?: number| no\.?)?|ss#)\s*[:#]?\s*(\d{9})\b')
_AADHAAR = re.compile(_D + r'[2-9]\d{3}[ -]?\d{4}[ -]?\d{4}' + _E)
_PAN = re.compile(r'(?<![A-Z0-9])[A-Z]{3}[ABCFGHLJPTE][A-Z]\d{4}[A-Z](?![A-Z0-9])')
_KEYED = re.compile(r'(?i)\b(account|acct|a/c|policy|member|subscriber|customer|loan|invoice|reference|ref|claim|routing|aba|passport|licen[cs]e|dl|id)'
                    r'(?:\s*(?:no\.?|number|num|#|id))?\s*[:#.]?\s*'
                    r'([A-Z]{1,4}[- ]?\d[\d -]{2,20}\d[A-Z]?|\d[\d -]{2,20}\d[A-Z]?)(?![\w,.]\d)')
_EMAIL = re.compile(r'(?i)(?<![\w.+-])[\w.+-]{1,64}@[\w-]{1,63}(?:\.[\w-]{1,63})+')
_PHONE = re.compile(r'(?<![\w+])(?:\+\d{1,3}[ .-]?)?(?:\(\d{2,4}\)[ .-]?|\d{2,4}[ .-])\d{3,4}[ .-]?\d{3,4}(?![\w])')
_ADDRESS = re.compile(r'(?i)\b\d{1,6}\s+(?:[A-Z][a-z]+\s){1,4}(?:street|st|avenue|ave|road|rd|lane|ln|drive|dr|court|ct|boulevard|blvd|way|place|pl|terrace|circle|cir)\b\.?'
                      r'(?:,?\s*(?:apt|unit|suite|#)\s*\w+)?')


def scan(text, ner=None):
    """Every identifier in `text`, longest first, without overlaps."""
    if not text:
        return []
    found = []
    for m in _IBAN.finditer(text):
        if iban_ok(m.group(0)):
            found.append(_span('iban', m, m.group(0), True))
    for m in _CARD.finditer(text):
        d = re.sub(r'\D', '', m.group(0))
        if 13 <= len(d) <= 19 and luhn_ok(d):
            found.append(_span('card', m, d, True))
    for m in _SSN.finditer(text):
        found.append(_span('ssn', m, m.group(0), False))
    for m in _SSN_BARE.finditer(text):
        found.append(_span('ssn', m, m.group(2), False, m.start(2), m.end(2)))
    for m in _AADHAAR.finditer(text):
        d = re.sub(r'\D', '', m.group(0))
        if len(d) == 12 and verhoeff_ok(d):
            found.append(_span('aadhaar', m, d, True))
    for m in _PAN.finditer(text):
        found.append(_span('pan', m, m.group(0), False))
    for m in _KEYED.finditer(text):
        word, val = m.group(1).lower(), m.group(2).strip()
        digits = re.sub(r'\D', '', val)
        if len(digits) < 4 and not re.search(r'\d', val):
            continue
        kind = ('routing' if word in ('routing', 'aba') else 'passport' if word == 'passport' else 'id' if word in ('license', 'licence', 'dl', 'id')
                else 'account')
        checked = kind == 'routing' and aba_ok(digits)
        found.append(_span(kind, m, val, checked, m.start(2), m.start(2) + len(val)))
    for m in _EMAIL.finditer(text):
        found.append(_span('email', m, m.group(0), False))
    for m in _PHONE.finditer(text):
        d = re.sub(r'\D', '', m.group(0))
        if 10 <= len(d) <= 15:
            found.append(_span('phone', m, d, False))
    for m in _ADDRESS.finditer(text):
        found.append(_span('address', m, m.group(0), False))
    for s in (ner(text) if ner else []) or []:
        found.append(Span(s['kind'], s['start'], s['end'], '', hashlib.sha256(text[s['start']:s['end']].encode()).hexdigest()[:16], False))
    found.sort(key=lambda s: (s.start, -(s.end - s.start)))
    out, last = [], -1
    for s in found:
        if s.start >= last:
            out.append(s)
            last = s.end
    return out


def redact(text, ner=None):
    """(redacted text, spans)."""
    spans = scan(text, ner)
    parts, i = [], 0
    for s in spans:
        parts.append(text[i:s.start])
        parts.append(s.placeholder)
        i = s.end
    parts.append(text[i:])
    return ''.join(parts), spans


def leaks(text):
    """Identifiers left in a text that should have been redacted (the identifier-leak gate counts them)."""
    return [s for s in scan(text) if s.kind not in ('address',)]


def mentions(spans):
    """Rows for the mentions table: identifiers as a hash and the last four, never the number."""
    return [{'kind': 'identifier' if s.kind not in ('email', 'phone', 'address') else s.kind, 'text_norm': f'{s.kind}:{s.digest}:{s.last4}',
             'role': s.kind, 'span': f'{s.start}-{s.end}'} for s in spans]
