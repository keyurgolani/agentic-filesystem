"""Document understanding (Claude-first wave 3, WP-C4; ATTRIBUTES.md §4, §7; DECISION-TREE.md §3): what a document is, who
and what it is about, and the date that matters for filing it. Read locally from its text (the text layer, else OCR);
nothing leaves the machine.

- doc_type        the vocabulary below (rules first: "Form W-2", "Statement period"; then the doc-type head trained on
                  labels, heads.py; then the file name). A rule hit is 0.97, the name 0.6.
- domain          Finance, Health, Home, Vehicles, Work, Education, Travel, Identity & legal, Reference, Personal.
- entity          the organisation the document is from or about, as the raw mention and a canonical short name
                  ("JPMORGAN CHASE BANK, N.A." -> Chase): a small built-in list of well-known institutions, else the
                  mention without its legal suffix. The library profile's alias table maps mentions at compose time
                  (composer.py), so improving the profile never needs a re-read.
- subject_person  whose record it is (the patient, the student, the employee, the holder), as written in the document;
                  the profile names them (people are never guessed silently: the composer only uses confirmed people).
- period          the date that files it, with its kind: the tax year of a tax form (a W-2 issued in January 2024 is
                  2023's), the end of a statement period, a school year, a policy term, an issue date, else the file's
                  time at low confidence (0.4).
- doc             the rest: amounts (totals, amounts due), dates by kind, entities and people with roles, the number of
                  identifiers (their mentions are stored as a hash and the last four only), the retention class and the
                  name a rename would give it ("2024-03 Statement – Chase.pdf"; decision 8: asked every run).

Identifiers never leave as text: redact.scan finds them (with checksums), entity_spans adds the keyed ones the regexes
don't cover (member, patient, student and employee ids) for redact.scan(ner=...).
"""
import datetime as dt
import os
import re

from .. import db
from . import Extractor, register

VERSION = 2

# (doc type, domain, period kind, title for names, regex). First match wins: specific before general.
TYPES = [
    ('identity.passport', 'Identity & legal', 'issue', 'Passport', r'\bpassport\b.{0,200}\b(nationality|date of birth|place of birth|surname|given names?)\b|P<[A-Z]{3}[A-Z<]{5,}'),
    ('identity.visa', 'Identity & legal', 'issue', 'Visa', r'\b(visa|i-797|notice of action|employment authori[sz]ation|i-20|form i-94|green card|permanent resident card)\b'),
    ('identity.id_card', 'Identity & legal', 'issue', 'ID card', r"\b(driver'?s? licen[cs]e|driving licen[cs]e|licen[cs]e (no|number)|aadhaa?r|unique identification authority|permanent account number|income tax department|identity card|national id|voter id|election commission)\b"),
    ('identity.certificate', 'Identity & legal', 'issue', 'Certificate', r'\b(certificate of (birth|marriage|death)|birth certificate|marriage certificate|death certificate)\b'),
    ('health.lab_report', 'Health', 'visit', 'Lab report', r'\b(lab(oratory)? (report|results?)|specimen|reference (range|interval)|test results?|haemoglobin|hemoglobin|cholesterol)\b'),
    ('health.prescription', 'Health', 'visit', 'Prescription', r'\b(prescription|rx\b|refills?|dispense|sig:|tablets? \d|once daily|twice daily)\b'),
    ('health.record', 'Health', 'visit', 'Medical record', r'\b(patient (name|id)|diagnosis|discharge summary|medical record|mrn\b|date of service|explanation of benefits|vaccination|immuni[sz]ation)\b'),
    ('legal.court', 'Identity & legal', 'issue', 'Court document', r'\b(in the (superior |district |high )?court|case no\.?|plaintiff|defendant|petitioner|respondent)\b'),
    ('legal.will', 'Identity & legal', 'issue', 'Will', r'\blast will and testament\b'),
    ('legal.poa', 'Identity & legal', 'issue', 'Power of attorney', r'\bpower of attorney\b'),
    ('education.records', 'Education', 'school_year', 'Report card', r'\b(report card|progress report|transcript of records|official transcript|marksheet|mark sheet|grade point average|cumulative gpa|report of student)\b'),
    ('tax.form', 'Finance', 'tax_year', 'Tax form', r'\b(form w-2|wage and tax statement|form 1099|form 1098|form 16|form no\.? 16|income tax return|form 1040|itr-?\d|acknowledgement of income tax)\b'),
    ('work.payslip', 'Work', 'issue', 'Payslip', r'\b(pay ?slip|pay stub|salary slip|earnings statement|net pay|gross pay|pay period|basic salary)\b'),
    ('work.offer', 'Work', 'issue', 'Offer letter', r'\b(offer letter|offer of employment|we are pleased to offer|employment verification|experience certificate|relieving letter)\b'),
    ('finance.statement', 'Finance', 'statement', 'Statement', r'\b(statement period|account summary|opening balance|closing balance|beginning balance|ending balance|statement date|new balance)\b'),
    ('home.insurance', 'Home', 'policy', 'Insurance policy', r'\b(policy (number|period|schedule)|insured|premium|coverage|declarations page|sum assured)\b'),
    ('travel.ticket', 'Travel', 'issue', 'Ticket', r'\b(boarding pass|e-?ticket|itinerary|booking (reference|confirmation|id)|pnr|flight|departure|arrival|check-?in)\b'),
    ('finance.bill', 'Finance', 'issue', 'Bill', r'\b(electricity|water|gas|internet|broadband|mobile|phone) bill\b|\b(billing period|amount due|due date|meter reading|units consumed)\b'),
    ('finance.receipt', 'Finance', 'issue', 'Receipt', r'\b(receipt|thank you for (your )?(purchase|shopping)|order (no|number|#)|cash memo|paid with|paid by|payment received|amount paid)\b'),
    ('finance.invoice', 'Finance', 'issue', 'Invoice', r'\b(invoice|tax invoice|quotation|estimate|quote no)\b'),
    ('home.manual', 'Home', 'none', 'Manual', r'\b(user manual|owner\'?s manual|instruction manual|installation guide|warranty (card|terms)|quick start guide)\b'),
    ('home.lease', 'Home', 'policy', 'Lease', r'\b(lease agreement|rental agreement|tenancy|landlord|tenant)\b'),
    ('vehicle.record', 'Vehicles', 'issue', 'Vehicle record', r'\b(vehicle registration|registration certificate|vin\b|chassis no|odometer|service record|smog check)\b'),
    ('reference.paper', 'Reference', 'none', 'Paper', r'\b(abstract|introduction|references|arxiv|doi:|et al\.)\b'),
    ('personal.letter', 'Personal', 'issue', 'Letter', r'^\s*dear\b|\b(yours sincerely|yours faithfully|best regards|warm regards)\b'),
]
_TYPES = [(t, d, k, ttl, re.compile(p, re.I | re.S | re.M)) for t, d, k, ttl, p in TYPES]
DOMAIN_OF = {t: d for t, d, _, _, _ in TYPES}
PERIOD_OF = {t: k for t, _, k, _, _ in TYPES}
TITLE_OF = {t: ttl for t, _, _, ttl, _ in TYPES}
NAME_HINTS = [
    ('tax.form', r'(?i)\b(w-?2|1099|1098|form ?16|itr|tax ?return)\b'), ('finance.statement', r'(?i)statement'), ('work.payslip', r'(?i)pay ?slip|payslip|salary'),
    ('finance.invoice', r'(?i)invoice|quote'), ('finance.receipt', r'(?i)receipt'), ('finance.bill', r'(?i)\bbill\b'), ('home.manual', r'(?i)manual|warranty'),
    ('health.lab_report', r'(?i)\blab\b|blood ?test'), ('health.prescription', r'(?i)prescription|\brx\b'), ('education.records', r'(?i)report ?card|transcript|marksheet'),
    ('identity.passport', r'(?i)passport'), ('travel.ticket', r'(?i)ticket|boarding|itinerary'), ('home.insurance', r'(?i)insurance|policy'),
]
RETENTION = {'tax': '7 years', 'finance.statement': '7 years', 'finance.bill': 'until reconciled', 'finance.receipt': 'while you own it',
             'finance.invoice': '7 years', 'work.payslip': 'until the year\'s taxes are filed', 'identity': 'permanent', 'health': 'permanent',
             'legal': 'permanent', 'education': 'permanent', 'home.insurance': 'while active', 'home.lease': 'while active + 3 years',
             'home.manual': 'while you own it', 'vehicle': 'while you own it', 'travel': '1 year', 'reference': 'as you like', 'personal': 'as you like'}

# Well-known institutions: the canonical short name and what documents call them.
KNOWN = [
    ('Chase', 'bank', r'jp\s?morgan chase|chase bank|\bchase\b'), ('Bank of America', 'bank', r'bank of america|\bbofa\b'), ('Wells Fargo', 'bank', r'wells fargo'),
    ('Citi', 'bank', r'citibank|\bciti\b'), ('Capital One', 'bank', r'capital one'), ('American Express', 'bank', r'american express|\bamex\b'),
    ('Discover', 'bank', r'discover (bank|card)'), ('Ally', 'bank', r'ally bank|\bally\b'), ('Fidelity', 'bank', r'fidelity'), ('Vanguard', 'bank', r'vanguard'),
    ('Charles Schwab', 'bank', r'schwab'), ('PNC', 'bank', r'\bpnc\b'), ('US Bank', 'bank', r'u\.?s\.? bank'), ('TD Bank', 'bank', r'\btd bank\b'),
    ('HSBC', 'bank', r'\bhsbc\b'), ('Barclays', 'bank', r'barclays'), ('HDFC Bank', 'bank', r'\bhdfc\b'), ('ICICI Bank', 'bank', r'\bicici\b'),
    ('SBI', 'bank', r'state bank of india|\bsbi\b'), ('Axis Bank', 'bank', r'axis bank'), ('Kotak', 'bank', r'\bkotak\b'), ('PayPal', 'bank', r'paypal'),
    ('Robinhood', 'bank', r'robinhood'), ('Kaiser Permanente', 'insurer', r'kaiser'), ('Blue Cross', 'insurer', r'blue cross|blue shield'),
    ('Aetna', 'insurer', r'\baetna\b'), ('Cigna', 'insurer', r'\bcigna\b'), ('UnitedHealthcare', 'insurer', r'united ?health'), ('Geico', 'insurer', r'\bgeico\b'),
    ('State Farm', 'insurer', r'state farm'), ('Progressive', 'insurer', r'progressive (insurance|casualty)'), ('Allstate', 'insurer', r'allstate'),
    ('LIC', 'insurer', r'life insurance corporation|\blic of india\b'), ('IRS', 'government', r'internal revenue service|\birs\b'),
    ('Income Tax Department', 'government', r'income tax department'),
]
_KNOWN = [(n, k, re.compile(p, re.I)) for n, k, p in KNOWN]
_SUFFIX = r'(?i:Inc\.?|Incorporated|Corp\.?|Corporation|LLC|L\.L\.C\.|Ltd\.?|Limited|Pvt\.? Ltd\.?|Co\.|Company|N\.A\.|PLC|LLP|GmbH)'
_ORG = re.compile(r"\b((?:[A-Z][A-Za-z&'.-]*[ \t]){0,4}(?:[A-Z][A-Za-z&'.-]*))[ \t]*,?[ \t]*(" + _SUFFIX + r")(?![A-Za-z])")
_ORG_KIND = re.compile(r"\b((?:[A-Z][A-Za-z&'.-]+[ \t]){0,4}(Bank|Hospital|Clinic|Medical Center|Health|Labs?|Diagnostics|Pharmacy|School|Academy|"
                       r"University|College|Institute|Insurance|Supply|Supplies|Services|Builders|Motors|Electric|Energy|Telecom|Mobile|Water|Gas|Power|"
                       r"Utilities|Utility|Airlines?|Airways|Hotels?|Realty|Properties))\b")
_LETTERHEAD = re.compile(r"^\s*((?:[A-Z][A-Za-z&'.-]+[ \t]){1,4}[A-Z][A-Za-z&'.-]+)\s*$")
_NOT_A_NAME = {'grade', 'class', 'date', 'age', 'sex', 'male', 'female', 'dob', 'id', 'no', 'roll', 'section', 'std', 'standard', 'year', 'term',
               'account', 'number', 'policy', 'member', 'patient', 'student', 'employee', 'name', 'address', 'phone', 'email'}
KIND_OF_WORD = {'bank': 'bank', 'hospital': 'hospital', 'clinic': 'hospital', 'medical center': 'hospital', 'health': 'hospital', 'lab': 'hospital',
                'labs': 'hospital', 'diagnostics': 'hospital', 'pharmacy': 'hospital', 'school': 'school', 'academy': 'school', 'university': 'school',
                'college': 'school', 'institute': 'school', 'insurance': 'insurer'}
ROLE_FIELDS = [
    ('patient', r'patient(?:\'s)?\s*(?:name)?'), ('student', r'(?:student|pupil)(?:\'s)?\s*(?:name)?'), ('employee', r'employee(?:\'s)?\s*(?:name)?'),
    ('holder', r'(?:account holder|card ?holder|policy ?holder|insured|name of (?:the )?holder)'), ('addressee', r'dear'),
]
_PERSON = r"([A-Z][a-z]+(?:[ \t][A-Z]\.?(?=[ \t]))?(?:[ \t][A-Z][a-z]+){0,2}|[A-Z]{2,}(?:[ \t][A-Z]{2,}){1,2})"
_ROLES = [(r, re.compile(r'(?i:\b' + p + r')\s*[:,-]?\s*' + _PERSON)) for r, p in ROLE_FIELDS]
_EMPLOYER = re.compile(r"(?i:employer(?:'s)?[ \t]*(?:name)?(?:,?[ \t]*address[^\n]{0,20})?)[ \t]*[:-]?[ \t]*((?:[A-Z][A-Za-z&'.-]*[ \t]?){1,5})")
_LABEL_WORDS = re.compile(r"(?i)^(?:employer|company|from|to|bill to|ship to|sold by|name|payee|payer|issued by|provider|merchant|vendor)\b[ :.-]*")
_DOCTOR = re.compile(r'\bDr\.?\s+([A-Z][a-z]+(?:\s[A-Z][a-z]+)?)')
_ID_FIELD = re.compile(r'(?i)\b(member|patient|student|employee|roll|admission|enrol(?:l)?ment|uan|pf|mrn|customer|consumer|subscriber|folio)\s*'
                       r'(?:id|no\.?|number|#)\s*[:#.]?\s*([A-Z0-9][A-Z0-9/-]{3,20})')

MONTHS = {m: i + 1 for i, m in enumerate(['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'])}
_D_ISO = re.compile(r'\b((?:19|20)\d{2})[-/.](0?[1-9]|1[0-2])[-/.](0?[1-9]|[12]\d|3[01])\b')
_D_US = re.compile(r'\b(0?[1-9]|1[0-2])/(0?[1-9]|[12]\d|3[01])/((?:19|20)\d{2})\b')
_D_DMY = re.compile(r'\b(0?[1-9]|[12]\d|3[01])[-/.](0?[1-9]|1[0-2])[-/.]((?:19|20)\d{2})\b')
_D_TXT = re.compile(r'\b(?:(\d{1,2})\s+)?(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+(?:(\d{1,2}),?\s+)?((?:19|20)\d{2})\b', re.I)
_PERIOD = re.compile(r'(?i)(?:statement|billing|pay|policy|coverage)\s+period\s*:?\s*(.{6,40}?)\s*(?:-|–|to|through)\s*(.{6,30}?)(?:$|\n|\s{2,})', re.M)
_TAX_YEAR = re.compile(r'(?i)(?:tax year|for (?:the )?(?:calendar )?year|wage and tax statement|form w-2|form 1099[-\w]*|form 1098|form 1040)\D{0,30}((?:19|20)\d{2})\b')
_AY = re.compile(r'(?i)(?:assessment year|a\.?y\.?)\s*[:-]?\s*((?:19|20)\d{2})\s*[-–/]\s*(\d{2,4})')
_FY = re.compile(r'(?i)(?:financial year|f\.?y\.?)\s*[:-]?\s*((?:19|20)\d{2})\s*[-–/]\s*(\d{2,4})')
_SCHOOL_YEAR = re.compile(r'\b((?:19|20)\d{2})\s*[-–/]\s*((?:19|20)?\d{2})\b')
_GRADE = re.compile(r'(?i)\b(?:grade|class|std\.?|standard|year)\s+(\d{1,2}|[ivx]{1,4}|k|kg)\b')
_AMOUNT = re.compile(r'(?i)\b(total|amount due|balance due|grand total|net pay|gross pay|new balance|closing balance|ending balance|amount paid|premium)\b'
                     r'\D{0,15}(₹|rs\.?|\$|€|£|inr|usd)?\s*([0-9]{1,3}(?:[,][0-9]{2,3})*(?:\.[0-9]{2})?|[0-9]+(?:\.[0-9]{2})?)')


def doc_type_rule(text):
    """(type, title) from the rules, or (None, None)."""
    if not text:
        return None, None
    t = text[:6000]
    for name, _, _, ttl, rx in _TYPES:
        if rx.search(t):
            return name, ttl
    return None, None


def doc_type_name(name):
    for t, rx in NAME_HINTS:
        if re.search(rx, name or ''):
            return t
    return None


def canonical(raw):
    """The canonical short name for an organisation mention (well-known list first, else without its legal suffix)."""
    for n, _, rx in _KNOWN:
        if rx.search(raw):
            return n
    s = re.sub(r'\s*,?\s*' + _SUFFIX + r'\s*$', '', raw.strip(), flags=re.I).strip(' ,.')
    if s.isupper() and len(s) > 3:
        s = ' '.join(w if len(w) <= 3 else w.title() for w in s.split())
    return s[:60] or raw[:60]


def entities(text, doc_type=None):
    """Organisations named in a document: [{raw, name, kind, role, at}] (the first mention first; the header first)."""
    out, seen = [], set()
    head = text[:1500]

    def add(raw, kind, role=None, at=0):
        raw = _LABEL_WORDS.sub('', re.sub(r'\s+', ' ', raw).strip(' ,.:;-')).strip(' ,.:;-')
        if len(raw) < 2 or len(raw) > 80:
            return
        name = canonical(raw)
        if kind in ('bank', 'insurer', 'government') and name != raw:
            name = next((n for n, _, rx in _KNOWN if rx.search(raw)), name)
        k = name.lower()
        if k in seen:
            return
        seen.add(k)
        out.append({'raw': raw, 'name': name, 'kind': kind, 'role': role, 'at': at})
    for m in _EMPLOYER.finditer(text):
        add(m.group(1), 'employer', 'employer', m.start(1))
    for n, kind, rx in _KNOWN:
        m = rx.search(text)
        if m:
            # the raw mention is the phrase around it ("JPMORGAN CHASE BANK, N.A."), the name the canonical one
            ls = text.rfind('\n', 0, m.start()) + 1
            le = text.find('\n', m.end())
            line = text[ls:le if le >= 0 else len(text)].strip()
            o = next((x for x in _ORG.finditer(line) if x.start() <= m.start() - ls < x.end() + 1), None)
            add(o.group(0) if o else (line if len(line) <= 60 else m.group(0)), kind, 'issuer' if m.start() < 1500 else None, m.start())
    for m in _ORG.finditer(text):
        add(m.group(0), 'org', 'issuer' if m.start() < len(head) else None, m.start())
    for m in _ORG_KIND.finditer(text):
        add(m.group(1), KIND_OF_WORD.get(m.group(2).lower(), 'org'), 'issuer' if m.start() < len(head) else None, m.start())
    for m in _DOCTOR.finditer(text):
        add('Dr ' + m.group(1), 'doctor', 'doctor', m.start())
    # a letterhead: the first short Title Case line with no digits names who the document is from
    first = next((ln for ln in text[:400].split('\n') if ln.strip()), '')
    m = _LETTERHEAD.match(first)
    if m and not doc_type_rule(first)[0] and not any(w.lower() in _NOT_A_NAME for w in m.group(1).split()):
        add(m.group(1), 'org', 'issuer', 0)
    if doc_type and doc_type.startswith('work.') or doc_type == 'tax.form':
        for e in out:
            if e['kind'] in ('org',) and e['role'] == 'issuer':
                e['kind'] = 'employer'
    out.sort(key=lambda e: ({'employer': 0, 'issuer': 1}.get(e['role'], 2), e['at']))
    return out[:12]


def people(text):
    """People a document is about, with their role: [{name, role}] (patient, student, employee, holder, addressee)."""
    out, seen = [], set()
    for role, rx in _ROLES:
        for m in rx.finditer(text[:6000]):
            n = re.sub(r'\s+', ' ', m.group(1)).strip()
            ws = n.split()
            while ws and ws[-1].lower() in _NOT_A_NAME:
                ws.pop()
            n = ' '.join(ws)
            if n.isupper():
                n = n.title()
            if len(n) < 3 or n.lower() in ('name', 'the', 'customer', 'sir', 'madam') or (n.lower(), role) in seen:
                continue
            seen.add((n.lower(), role))
            out.append({'name': n, 'role': role})
    sur = re.search(r'(?i)surname\s*[:/]?\s*([A-Z][A-Za-z-]+)', text)
    giv = re.search(r'(?i)given names?\s*[:/]?\s*([A-Z][A-Za-z-]+)', text)
    if sur and giv:
        out.insert(0, {'name': f'{giv.group(1).title()} {sur.group(1).title()}', 'role': 'holder'})
    return out[:6]


def _date(y, m, d=1):
    try:
        return dt.date(int(y), int(m), int(d))
    except ValueError:
        return None


def dates(text):
    """Every date in the text: [(date, start)] (US month/day first when ambiguous, as the forms here are)."""
    out = []
    for m in _D_ISO.finditer(text):
        x = _date(m.group(1), m.group(2), m.group(3))
        if x:
            out.append((x, m.start()))
    for m in _D_US.finditer(text):
        x = _date(m.group(3), m.group(1), m.group(2))
        if x:
            out.append((x, m.start()))
    for m in _D_DMY.finditer(text):
        if int(m.group(1)) > 12:
            x = _date(m.group(3), m.group(2), m.group(1))
            if x:
                out.append((x, m.start()))
    for m in _D_TXT.finditer(text):
        x = _date(m.group(4), MONTHS[m.group(2).lower()[:3]], m.group(1) or m.group(3) or 1)
        if x:
            out.append((x, m.start()))
    return sorted(set(out), key=lambda d: d[1])


def _month_only(text, x):
    """True when date x was read from a month and a year alone ("March 2024"): its day is not known."""
    for m in _D_TXT.finditer(text):
        if not (m.group(1) or m.group(3)) and _date(m.group(4), MONTHS[m.group(2).lower()[:3]], 1) == x:
            return not any(d == x for d, _ in dates(_D_TXT.sub(' ', text)))
    return False


def _first_date(s):
    d = dates(s)
    return d[0][0] if d else None


def period(text, doc_type, mtime_ms=None):
    """{kind, value, granularity, conf, why} for filing: the tax year of a tax form, the end of a statement period, a school
    year, a policy term, an issue date, else the file's time (0.4)."""
    kind = PERIOD_OF.get(doc_type or '', 'issue')
    if doc_type == 'tax.form':
        m = _AY.search(text)
        if m:   # India: assessment year 2024-25 is the income of 2023-24
            y = int(m.group(1)) - 1
            return {'kind': 'tax_year', 'value': f'{y}–{str(y + 1)[2:]}', 'granularity': 'tax_year', 'conf': 0.95, 'why': 'the assessment year on the form, less one'}
        m = _FY.search(text)
        if m:
            y = int(m.group(1))
            return {'kind': 'tax_year', 'value': f'{y}–{str(y + 1)[2:]}', 'granularity': 'tax_year', 'conf': 0.95, 'why': 'the financial year on the form'}
        m = _TAX_YEAR.search(text)
        if m:
            return {'kind': 'tax_year', 'value': m.group(1), 'granularity': 'year', 'conf': 0.97, 'why': 'the tax year on the form'}
        d = dates(text)
        if d:   # issued early in a year: the year before
            x = d[0][0]
            y = x.year - 1 if x.month <= 4 else x.year
            return {'kind': 'tax_year', 'value': str(y), 'granularity': 'year', 'conf': 0.7, 'why': 'issued in the early months: the year before'}
    if kind in ('statement', 'policy'):
        m = _PERIOD.search(text)
        if m:
            end = _first_date(m.group(2)) or _first_date(m.group(1))
            if end:
                return {'kind': 'statement_period' if kind == 'statement' else 'policy_period', 'value': f'{end:%Y-%m}', **({} if _month_only(m.group(0), end) else {'date': f'{end:%Y-%m-%d}'}),
                        'granularity': 'month', 'conf': 0.95, 'why': 'the end of the period on the document'}
    if kind == 'school_year':
        m = _SCHOOL_YEAR.search(text)
        if m:
            a, b = int(m.group(1)), m.group(2)
            b = int(b) if len(b) == 4 else int(str(a)[:2] + b)
            if b == a + 1:
                g = _GRADE.search(text)
                label = f'{a}–{str(b)[2:]}' + (f' Grade {g.group(1).upper()}' if g else '')
                return {'kind': 'school_year', 'value': label, 'granularity': 'school_year', 'conf': 0.95, 'why': 'the school year on the document'}
    d = dates(text)
    if d:
        x = d[0][0]
        return {'kind': 'issue', 'value': f'{x:%Y-%m}', **({} if _month_only(text, x) else {'date': f'{x:%Y-%m-%d}'}), 'granularity': 'month', 'conf': 0.85 if kind != 'none' else 0.6,
                'why': 'the first date in the document'}
    if mtime_ms:
        t = dt.datetime.fromtimestamp(mtime_ms / 1000)
        return {'kind': 'file_time', 'value': f'{t:%Y-%m}', 'granularity': 'month', 'conf': 0.4, 'why': 'the file\'s time (no date in the document)'}
    return None


def amounts(text):
    out = []
    for m in _AMOUNT.finditer(text[:6000]):
        out.append({'kind': m.group(1).lower(), 'currency': (m.group(2) or '').strip('.').upper() or None, 'value': m.group(3)})
    return out[:6]


def entity_spans(text):
    """Keyed identifiers the redaction regexes don't cover (member, patient, student, employee ids), as redact.scan(ner=)
    spans."""
    return [{'kind': 'id', 'start': m.start(2), 'end': m.end(2)} for m in _ID_FIELD.finditer(text or '')]


def retention(doc_type):
    if not doc_type:
        return None
    return RETENTION.get(doc_type) or RETENTION.get(doc_type.split('.')[0])


_TAX_TITLE = [('W-2', r'(?i)form w-2|wage and tax statement'), ('1099', r'(?i)form 1099'), ('1098', r'(?i)form 1098'), ('Form 16', r'(?i)form (no\.? )?16\b'),
              ('Tax return', r'(?i)form 1040|income tax return|itr-?\d')]


def title_of(doc_type, text=''):
    if doc_type == 'tax.form':
        return next((t for t, rx in _TAX_TITLE if re.search(rx, text or '')), 'Tax form')
    return TITLE_OF.get(doc_type, doc_type.split('.')[-1].replace('_', ' ').title())


def suggested_name(doc_type, entity, per, ext, text=''):
    """The name a rename would give it (naming.py, docs/organization-model.md: '<date> <What> - <issuer>.<ext>'; the composer
    adds the person and drops what the folder already says). Decision 8: the owner is asked every run. Reference papers
    and letters keep their own titles; identity documents get no date (their first date is usually a birth date)."""
    from .. import naming
    if not doc_type or doc_type.startswith(('reference.', 'personal.')):
        return None
    title = title_of(doc_type, text)
    date = None if doc_type.startswith('identity.') else naming.date_label(per)
    return naming.file_name(title, ext, date=date, detail=entity)


def understand(text, name='', mtime_ms=None, head=None):
    """Everything above for one document's text: {doc_type, conf, source, domain, entity, entities, people, subject_person,
    period, amounts, identifiers, retention, suggested_name}."""
    from . import redact
    text = text or ''
    dtp, _ = doc_type_rule(text)
    conf, source = (0.97, 'rule') if dtp else (None, None)
    if not dtp and head:
        got = head(text)
        if got:
            dtp, conf, source = got[0], got[1], 'head'
    if not dtp:
        dtp = doc_type_name(name)
        conf, source = (0.6, 'heuristic') if dtp else (None, None)
    ents = entities(text, dtp)
    ppl = people(text)
    per = period(text, dtp, mtime_ms)
    ids = [s for s in redact.scan(text, ner=entity_spans) if s.kind not in ('email', 'phone', 'address')]
    issuer = next((e for e in ents if e['role'] in ('employer', 'issuer')), ents[0] if ents else None)
    subj = next((p for p in ppl if p['role'] in ('patient', 'student', 'holder', 'employee')), None)
    ext = os.path.splitext(name)[1].lstrip('.').lower() if name else ''
    domain = DOMAIN_OF.get(dtp) if dtp else None
    if domain in (None, 'Personal') and issuer:
        # a letter or a page from a bank is Finance, from a hospital Health, from a school Education, from an employer Work
        domain = {'bank': 'Finance', 'insurer': 'Finance', 'government': 'Identity & legal', 'hospital': 'Health', 'doctor': 'Health', 'school': 'Education',
                  'employer': 'Work'}.get(issuer['kind'], domain)
    return {
        'doc_type': dtp, 'conf': conf, 'source': source, 'domain': domain,
        'entity': issuer['name'] if issuer else None, 'entity_raw': issuer['raw'] if issuer else None, 'entity_kind': issuer['kind'] if issuer else None,
        'entities': ents, 'people': ppl, 'subject_person': subj, 'period': per, 'amounts': amounts(text), 'identifiers': len(ids),
        'title': title_of(dtp, text) if dtp else None,
        'retention': retention(dtp), 'suggested_name': suggested_name(dtp, issuer['name'] if issuer else None, per, ext, text),
    }


# ------------------------------------------------------------------ the extractor (by content)

def _text_for(item):
    from .. import extractors
    if item.family == 'document':
        try:
            how, text = extractors.extract(item.path)
        except extractors.NeedsTool:
            return None
        return None if how == 'protected' else text
    if item.family == 'image':
        from . import best
        s = best(item.sha1, 'subject') if item.sha1 else None
        if not (s and isinstance(s['value'], str) and s['value'].startswith('document')):
            return None
        # only what was read already (the photos job reads its candidates): a proposal never waits for OCR
        o = best(item.sha1, 'ocr_text') if item.sha1 else None
        return (o or {}).get('value') or None
    return None


def _mtime(item):
    try:
        return int(os.stat(item.fs_path()).st_mtime * 1000) if item.path else None
    except OSError:
        return None


def _run(item):
    if item.protected or not item.path:
        return None
    text = _text_for(item)
    if text is None:
        return None
    from . import heads
    u = understand(text, item.name, _mtime(item), head=heads.doc_type_head())
    with db.tx() as w:
        w.execute("DELETE FROM mentions WHERE sha1 = ? AND extractor = 'docs'", (item.sha1,))
        rows = [(item.sha1, 'org', e['raw'][:120], e['role'] or e['kind'], None) for e in u['entities']]
        rows += [(item.sha1, 'person', p['name'][:80], p['role'], None) for p in u['people']]
        from . import redact
        rows += [(item.sha1, m['kind'], m['text_norm'], m['role'], m['span']) for m in redact.mentions(redact.scan(text, ner=entity_spans))]
        w.executemany("INSERT INTO mentions (sha1, kind, text_norm, role, span, extractor, created_at) VALUES (?, ?, ?, ?, ?, 'docs', ?)",
                      [r + (db.now_ms(),) for r in rows])
    out = {'doc': ({k: v for k, v in u.items() if k not in ('doc_type',)}, u['conf'], {'source': 'rule'})}
    if u['doc_type']:
        out['doc_type'] = (u['doc_type'], u['conf'], {'source': {'rule': 'rule', 'head': 'head'}.get(u['source'], 'heuristic')})
        out['domain'] = (u['domain'], u['conf'], {'source': 'rule'})
    if u['entity']:
        out['entity'] = (u['entity'], 0.8 if u['source'] == 'rule' else 0.6, {'source': 'rule', 'raw': u['entity_raw'], 'kind': u['entity_kind']})
    if u['subject_person']:
        out['subject_person'] = (u['subject_person']['name'], 0.7, {'source': 'rule', 'role': u['subject_person']['role']})
    if u['period']:
        out['period'] = (u['period'], u['period']['conf'], {'source': 'rule'})
    return out


def _inputs(item):
    from . import best, heads
    o = best(item.sha1, 'ocr') if item.sha1 and item.family == 'image' else None
    s = best(item.sha1, 'subject') if item.sha1 and item.family == 'image' else None
    return f"{heads.doc_type_version()}|{bool(o)}|{(s or {}).get('value')}"


EXTRACTOR = register(Extractor('docs', VERSION, ('doc', 'doc_type', 'domain', 'entity', 'subject_person', 'period'), _run, cost='C2', privacy=1,
                               families=('document', 'image'), role='meaning', needs=('content',), source='rule', inputs=_inputs,
                               description='What a document is, who it is from and about, and the date that files it (the tax year of a tax form, the end of a statement period, a school year).'))
