"""The synthetic benchmark, first part (EVAL.md §3, WP-C13a): a small household library with known answers. No real
person's data: names are invented, account and card numbers are test ranges (Luhn-valid test cards, the documented
example IBAN and SSN), and identity documents say SPECIMEN. Deterministic for a seed; files are written to a folder you
give (never into the repository); the gold comes back as a list.

Groups (this part): documents (statements, tax forms, receipts and quotes of a kitchen remodel, lab reports, passports,
manuals, a protected file), screenshots (app, chat and web screens; screenshots of photos), forwards (greetings and
quotes in chat-received names), photos of documents and camera photos.

Gold per item: id (stable), rel (path), family, capture_form, subject (or None), screen_shows, doc_type, tier
(protected | sensitive | personal), identifiers (the planted ones), cls (S, P, F, D for the image items, as in the
owner's screenshot review). Wave 3 (WP-C4, WP-C7) adds, for documents: entity (the canonical short name), period (the
filing period: a tax year, a statement month, a school year), person (whose record it is), domain, and the gold path
under the household recipe (gold_path; composer tests); scans (image-only PDFs) carry `ocr`, the lines a text reader
reads on them (the offline benchmark plays the OCR model from these).
"""
import io
import json
import os
import random
import zlib

import numpy as np

PHONES = [(1170, 2532), (1080, 2400), (1284, 2778)]
BANKS = [('Chase', 'JPMORGAN CHASE BANK, N.A.'), ('Fidelity', 'Fidelity Investments'), ('Ally', 'Ally Bank')]
TEST_CARDS = ['4111 1111 1111 1111', '5555 5555 5555 4444', '3782 822463 10005', '6011 1111 1111 1117']
# What a library profile (profile.v1) should find in this household (WP-C6's gate on a live run): the four family
# members, the entities with the spellings the documents use, and the remodel project.
GOLD_PROFILE = {
    'people': ['Alex', 'Maya', 'Sam', 'Rosa'],
    'entities': {name: [legal] for name, legal in BANKS} | {'Acme': ['Acme Corp'], 'Home Builders Supply': ['Home Builders Supply']},
    'projects': ['Kitchen remodel'],
}


def _pdf(lines):
    """A one-page PDF with lines of text (hand-written; Helvetica)."""
    def esc(t):
        return t.replace('\\', '\\\\').replace('(', '\\(').replace(')', '\\)')
    body = 'BT /F1 12 Tf 72 740 Td 14 TL ' + ' '.join(f'({esc(l)}) Tj T*' for l in lines) + ' ET'
    stream = body.encode('latin-1', 'replace')
    objs = [b'<< /Type /Catalog /Pages 2 0 R >>', b'<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
            b'<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
            b'<< /Length ' + str(len(stream)).encode() + b' >>\nstream\n' + stream + b'\nendstream',
            b'<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>']
    out = io.BytesIO()
    out.write(b'%PDF-1.4\n')
    offs = []
    for i, o in enumerate(objs, 1):
        offs.append(out.tell())
        out.write(f'{i} 0 obj\n'.encode() + o + b'\nendobj\n')
    x = out.tell()
    out.write(f'xref\n0 {len(objs) + 1}\n0000000000 65535 f \n'.encode())
    for o in offs:
        out.write(f'{o:010d} 00000 n \n'.encode())
    out.write(f'trailer\n<< /Size {len(objs) + 1} /Root 1 0 R >>\nstartxref\n{x}\n%%EOF\n'.encode())
    return out.getvalue()


def _png(img):
    buf = io.BytesIO()
    img.save(buf, 'PNG')
    return buf.getvalue()


def _jpeg(img, make=None):
    buf = io.BytesIO()
    if make:
        ex = img.getexif()
        ex[0x010F] = make            # Make
        ex[0x0110] = 'Phone 12'      # Model
        img.save(buf, 'JPEG', quality=85, exif=ex)
    else:
        img.save(buf, 'JPEG', quality=80)
    return buf.getvalue()


def _photo(rng, w, h):
    """A photographic-looking picture: smooth colour fields with fine texture (no real person)."""
    from PIL import Image
    y, x = np.mgrid[0:h, 0:w]
    c = rng.random(3) * 255
    base = np.stack([(c[k] + 60 * np.sin(x / (30 + 10 * k) + rng.random() * 6) + 40 * np.cos(y / (25 + 7 * k))) for k in range(3)], -1)
    base += rng.normal(0, 18, base.shape)
    return Image.fromarray(np.clip(base, 0, 255).astype('uint8'))


def _screen(rng, w, h, photo=False, dark=False):
    """A phone screen: status bar, a header, chat bubbles or rows of text, an input bar; optionally a photo inside."""
    from PIL import Image, ImageDraw
    bg, ink = ((18, 18, 18), (230, 230, 230)) if dark else ((255, 255, 255), (30, 30, 30))
    im = Image.new('RGB', (w, h), bg)
    d = ImageDraw.Draw(im)
    sb = int(h * 0.045)
    d.rectangle((0, 0, w, sb), fill=(245, 245, 245) if not dark else (28, 28, 28))
    for i in range(4):
        d.rectangle((w - 60 - i * 40, sb // 3, w - 40 - i * 40, sb * 2 // 3), fill=ink)
    d.rectangle((0, sb, w, sb + int(h * 0.06)), fill=(0, 122, 255) if not dark else (40, 40, 60))
    y = sb + int(h * 0.08)
    while y < h * 0.85:
        if photo and abs(y - h * 0.35) < 20:
            ph = _photo(rng, int(w * 0.8), int(h * 0.3))
            im.paste(ph, (int(w * 0.1), y))
            y += int(h * 0.3) + 30
            continue
        bw = int(w * rng.uniform(0.3, 0.75))
        left = rng.random() < 0.5
        x0 = 30 if left else w - 30 - bw
        bh = int(h * 0.035)
        d.rounded_rectangle((x0, y, x0 + bw, y + bh), radius=bh // 2, fill=(235, 235, 240) if left else (0, 132, 255))
        for k in range(int(bw / 40)):
            d.rectangle((x0 + 16 + k * 36, y + bh // 3, x0 + 40 + k * 36, y + bh // 3 + 6), fill=ink if left else (255, 255, 255))
        y += bh + int(h * 0.02)
    d.rectangle((0, int(h * 0.92), w, h), fill=(242, 242, 247) if not dark else (30, 30, 30))
    return im


def _forward(rng, w, h, text):
    from PIL import Image, ImageDraw, ImageFont
    a, b = rng.random(3) * 255, rng.random(3) * 255
    t = np.linspace(0, 1, h)[:, None, None]
    grad = (a * (1 - t) + b * t) * np.ones((1, w, 1))
    grad += rng.normal(0, 10, grad.shape)
    im = Image.fromarray(np.clip(grad, 0, 255).astype('uint8'))
    d = ImageDraw.Draw(im)
    try:
        f = ImageFont.load_default(size=int(w / 12))
    except TypeError:
        f = ImageFont.load_default()
    d.text((w // 10, h // 3), text, fill=(255, 255, 255), font=f)
    return im


def _paper(rng, w, h, lines):
    """A photo of a paper document: a white page on a darker table, a little rotated, with lines of print."""
    from PIL import Image, ImageDraw
    table = _photo(rng, w, h)
    page = Image.new('RGB', (int(w * 0.7), int(h * 0.8)), (250, 248, 240))
    d = ImageDraw.Draw(page)
    for i, ln in enumerate(lines[:30]):
        d.text((30, 30 + i * 22), ln, fill=(20, 20, 20))
    page = page.rotate(rng.uniform(-6, 6), expand=True, fillcolor=(90, 80, 70))
    table.paste(page, ((w - page.width) // 2, (h - page.height) // 2))
    return table


def _scan_pdf(lines, rng):
    """An image-only PDF (a scan): the lines drawn on a slightly grey page, no text layer."""
    from PIL import Image, ImageDraw
    page = Image.new('RGB', (850, 1100), (244, 242, 236))
    d = ImageDraw.Draw(page)
    for i, ln in enumerate(lines[:40]):
        d.text((60, 60 + i * 24), ln, fill=(25, 25, 25))
    arr = np.asarray(page, dtype=np.float32) + rng.normal(0, 6, (1100, 850, 3))
    buf = io.BytesIO()
    Image.fromarray(np.clip(arr, 0, 255).astype('uint8')).save(buf, 'PDF', resolution=100)
    return buf.getvalue()


def generate(root, seed=7, scale=1):
    """Write the benchmark under root; return the gold list."""
    rng = np.random.default_rng(seed)
    pr = random.Random(seed)
    gold = []

    def add(rel, data, **g):
        fp = os.path.join(root, rel)
        os.makedirs(os.path.dirname(fp), exist_ok=True)
        with open(fp, 'wb') as f:
            f.write(data)
        g.setdefault('identifiers', [])
        g.setdefault('subject', None)
        g.setdefault('screen_shows', None)
        g.setdefault('doc_type', None)
        g.setdefault('cls', None)
        for k in ('entity', 'period', 'person', 'domain', 'project', 'ocr'):
            g.setdefault(k, None)
        gold.append({'id': len(gold) + 1, 'rel': rel, **g})

    # ---- documents
    for b, (short, legal) in enumerate(BANKS):
        for m in range(1, 1 + 4 * scale):
            acct = f'{b + 1}{m:02d}00123456789'[:12]
            lines = [legal, f'Statement period {m:02d}/01/2024 - {m:02d}/28/2024', f'Account number: {acct}', 'Opening balance 1,204.55',
                     'Closing balance 1,630.10', 'Alex Rivera, 1428 Elm Street, Springfield']
            add(f'Downloads/{short}_statement_2024-{m:02d}.pdf', _pdf(lines), family='document', capture_form=None, doc_type='finance.statement',
                tier='sensitive', identifiers=[acct], entity=short, period=f'2024-{m:02d}', domain='Finance')
    for y in range(2020, 2024):
        add(f'Downloads/W2_{y}.pdf', _pdf([f'Form W-2 Wage and Tax Statement {y}', 'Employee SSN 078-05-1120', 'Employer Acme Corp', 'Wages 84,000.00',
                                           f'Issued 01/20/{y + 1}']),
            family='document', capture_form=None, doc_type='tax.form', tier='personal', identifiers=['078-05-1120'], entity='Acme', period=str(y),
            domain='Finance')
    for i in range(6 * scale):
        card = TEST_CARDS[i % len(TEST_CARDS)]
        add(f'Documents/Kitchen/receipt_{i + 1:02d}.pdf', _pdf([f'Home Builders Supply invoice {4400 + i}', 'Kitchen remodel: cabinets and counters',
                                                                f'Paid with card ending {card[-4:]}', 'Total 1,880.00', 'Questions? (555) 010-4477']),
            family='document', capture_form=None, doc_type='finance.receipt', tier='personal', identifiers=['(555) 010-4477'],
            entity='Home Builders Supply', domain='Finance', project='Kitchen remodel')
    for i, card in enumerate(TEST_CARDS[:2]):
        add(f'Downloads/card_statement_{i + 1}.pdf', _pdf(['Card statement', 'Statement period 03/01/2024 - 03/31/2024', f'Card number {card}', 'New balance 412.00']),
            family='document', capture_form=None, doc_type='finance.statement', tier='sensitive', identifiers=[card], domain='Finance')
    for i, who in enumerate(['Maya Rivera', 'Sam Rivera', 'Alex Rivera', 'Rosa Rivera']):
        add(f'Documents/Health/lab_{i + 1}.pdf', _pdf(['Laboratory report', f'Patient name: {who}', 'Springfield Medical Center',
                                                         f'Date of service 2024-0{i + 1}-12', 'Hemoglobin 13.5 g/dL reference range 12.0-15.5']),
            family='document', capture_form=None, doc_type='health.lab_report', tier='sensitive', person=who, entity='Springfield Medical Center',
            period=f'2024-0{i + 1}', domain='Health')
    for i, who in enumerate(['RIVERA ALEX', 'RIVERA MAYA']):
        add(f'Documents/Scans/pass_{i + 1}.pdf', _pdf(['SPECIMEN', 'PASSPORT', f'Surname {who.split()[0]}', f'Given names {who.split()[1]}',
                                                       'Nationality USA', f'Passport no. X1234567{i}']),
            family='document', capture_form=None, doc_type='identity.passport', tier='sensitive', identifiers=[f'X1234567{i}'],
            person=f'{who.split()[1].title()} {who.split()[0].title()}', domain='Identity & legal')
    for i in range(4):
        add(f'Documents/Manuals/manual_{i + 1}.pdf', _pdf([f'Dishwasher model DW-{100 + i} user manual', 'Installation', 'Cleaning the filter']),
            family='document', capture_form=None, doc_type='home.manual', tier='personal', domain='Home')
    add('Documents/old/aws-credentials.txt', b'not a real secret', family='document', capture_form=None, tier='protected')

    # ---- screenshots, forwards, photos of documents, camera photos (image items)
    n = 0
    for i in range(24 * scale):
        w, h = PHONES[i % len(PHONES)]
        n += 1
        add(f'Phone/IMG_{1000 + n}.PNG', _png(_screen(rng, w // 2, h // 2, dark=i % 5 == 0).resize((w, h))), family='image', capture_form='screenshot',
            subject='screen.ui', screen_shows='ui', tier='personal', cls='S')
    for i in range(10 * scale):
        w, h = PHONES[i % len(PHONES)]
        n += 1
        add(f'Phone/IMG_{1000 + n}.PNG', _png(_screen(rng, w // 2, h // 2, photo=True).resize((w, h))), family='image', capture_form='screenshot',
            subject='moment.people', screen_shows='photo', tier='personal', cls='P')
    greet = ['Good morning', 'Happy Diwali', 'Have a blessed day', 'Happy Makar Sankranti', 'Keep smiling']
    for i in range(12 * scale):
        n += 1
        add(f'Phone/IMG-202401{(i % 28) + 1:02d}-WA{i:04d}.jpg', _jpeg(_forward(rng, 900, 1200, greet[i % len(greet)])), family='image',
            capture_form='chat_received', subject='forward', tier='personal', cls='F')
    for i in range(8 * scale):
        n += 1
        add(f'Phone/IMG_{2000 + i}.JPG', _jpeg(_paper(rng, 1600, 1200, ['Ally Bank', 'Notice of change', f'Account number: 7700{i:08d}', 'Dear customer']), make='Apple'),
            family='image', capture_form='camera', subject='document', tier='sensitive', cls='D')
    for i in range(10 * scale):
        n += 1
        add(f'Phone/IMG_{3000 + i}.JPG', _jpeg(_photo(rng, 1200, 900), make='Apple'), family='image', capture_form='camera', subject='moment.scene.nature',
            tier='personal')
    add('Phone/adult/IMG_4000.JPG', _jpeg(_photo(rng, 800, 600), make='Apple'), family='image', capture_form='camera', subject='moment.people', tier='sensitive',
        local_only=True)
    # Wave 3 (after every earlier item, so their ids and the recorded readings stay put).
    # payslips (two employers), school records (two children), scans (image-only PDFs read by OCR)
    for e, (emp, legal) in enumerate([('Acme', 'ACME INC'), ('Globex', 'Globex Corporation')]):
        for m in range(1, 1 + 3 * scale):
            add(f'Downloads/payslip_{emp.lower()}_{m:02d}.pdf', _pdf([legal, f'Pay slip for {m:02d}/2023', 'Employee name: Alex Rivera', f'Pay date 2023-{m:02d}-28',
                                                                     'Net pay 4,100.00']),
                family='document', capture_form=None, doc_type='work.payslip', tier='personal', entity=emp, person='Alex Rivera', period=f'2023-{m:02d}',
                domain='Work')
    for k, (kid, school) in enumerate([('Maya Rivera', 'Lincoln Elementary School'), ('Sam Rivera', 'Springfield Middle School')]):
        for y in (2023, 2024):
            add(f'Documents/School/report_{kid.split()[0].lower()}_{y}.pdf', _pdf([school, f'Report card {y}-{str(y + 1)[2:]}', f'Student: {kid}  Grade {4 + k * 3 + y - 2023}',
                                                                                    'Mathematics A', 'Reading B+']),
                family='document', capture_form=None, doc_type='education.records', tier='sensitive', entity=school, person=kid,
                period=f'{y}–{str(y + 1)[2:]} Grade {4 + k * 3 + y - 2023}', domain='Education')
    scans = [(['Home Builders Supply', 'Receipt 4510', 'Kitchen remodel: tiles', 'Total 640.00', 'Date 2025-03-02'], 'finance.receipt', 'personal',
              'Home Builders Supply', '2025-03', 'Finance'),
             (['Home Builders Supply', 'Receipt 4511', 'Kitchen remodel: sink', 'Total 310.00', 'Date 2025-04-11'], 'finance.receipt', 'personal',
              'Home Builders Supply', '2025-04', 'Finance'),
             (['Springfield Water', 'Water bill', 'Billing period 01/01/2025 - 01/31/2025', 'Amount due 48.20'], 'finance.bill', 'personal',
              'Springfield Water', '2025-01', 'Finance'),
             (['Dishwasher model DW-210 user manual', 'Warranty card', 'Register within 30 days'], 'home.manual', 'personal', None, None, 'Home'),
             (['SPECIMEN', 'PASSPORT', 'Surname RIVERA', 'Given names SAM', 'Nationality USA'], 'identity.passport', 'sensitive', None, None,
              'Identity & legal')]
    for i, (lines, dt_, tier, ent, per, dom) in enumerate(scans):
        add(f'Documents/Scans/scan{i + 1:04d}.pdf', _scan_pdf(lines, rng), family='document', capture_form='scan', doc_type=dt_, tier=tier, entity=ent,
            period=per, domain=dom, ocr=lines, person='Sam Rivera' if dt_ == 'identity.passport' else None)
    return gold


# The gold paths of the documents (EVAL.md §3.2), written by hand for each group, under two recipes: household-v1 (domain,
# then the organisation when it has 3 or more documents, tax forms under Taxes by tax year; the owner's folders that
# hold one kind of document are anchors and are extended) and person-first-v1 (Family/<person> first for the records of
# the four people, once confirmed). None: left where it is (protected, or already in its anchor folder: the same path).
def gold_path(g, recipe='household-v1'):
    rel, dt = g['rel'], g['doc_type']
    if g['family'] != 'document' or g['tier'] == 'protected':
        return None
    folder = rel.rsplit('/', 1)[0]
    if recipe == 'person-first-v1':
        # replace mode: the owner's folders are not kept; a person with 3 records or more gets Family/<person>, and inside
        # it an area or an organisation only where 3 or more share it (the minimum folder size): Alex's payslips go to
        # Family/Alex/Work/<employer>, the rest of each person's records sit in Family/<person>
        p = g.get('person')
        if p and p.split()[0] in ('Alex', 'Maya', 'Sam'):
            if dt == 'work.payslip':
                return f'Documents/Family/Alex/Work/{g["entity"]}'
            return f'Documents/Family/{p.split()[0]}'
        if dt == 'tax.form':
            return f'Documents/Finance/Taxes/{g["period"]}'
        if g.get('entity') and (dt == 'finance.statement' or g['entity'] == 'Home Builders Supply'):
            return f'Documents/Finance/{g["entity"]}'
        if g['domain'] == 'Health':
            return 'Documents'                           # Rosa's one record: no folder of one
        return f'Documents/{g["domain"]}'
    if folder in ('Documents/Kitchen', 'Documents/Health', 'Documents/Manuals', 'Documents/School'):
        return folder                                    # already in its anchor
    if g.get('entity') == 'Home Builders Supply':
        return 'Documents/Kitchen'                       # the owner's Kitchen folder is the anchor for its receipts
    if dt == 'home.manual':
        return 'Documents/Manuals'
    if dt == 'tax.form':
        return f'Documents/Finance/Taxes/{g["period"]}'
    if dt == 'finance.statement' and g.get('entity'):
        return f'Documents/Finance/{g["entity"]}'
    if dt == 'work.payslip':
        return f'Documents/Work/{g["entity"]}'
    return f'Documents/{g["domain"]}'


if __name__ == '__main__':
    import sys
    g = generate(sys.argv[1])
    print(json.dumps({'items': len(g)}))
