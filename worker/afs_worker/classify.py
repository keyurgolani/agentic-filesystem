"""Folder classifier: rules, then zero-shot with prompt ensembles, then (once trained) a head.

- Zero-shot: each folder's prompts are embedded, averaged and normalised; a photo's score is
  LOGIT_SCALE * cosine, softened by face and camera cues, then softmax.
- Head: multinomial logistic regression on the image vectors, started from (and regularised
  towards) the zero-shot weights, calibrated with temperature scaling. Per-folder thresholds
  are chosen for >= 95 % precision on out-of-fold (held-out) predictions.
- A photo is Unsure when its best folder is below that folder's threshold, or the gap to the
  second best is under UNSURE_MARGIN.
"""
import json
import re

import numpy as np

from . import config, paths

UNSURE = 'unsure'
DUPLICATES = 'duplicates'
OTHER = 'other'

DEFAULT_CATEGORIES = [
    ('selfies', 'Selfies', "People photographing themselves: a phone held at arm's length or a mirror.", [
        'a selfie',
        'a close-up selfie of a person looking into the front camera of a phone',
        "a person taking a selfie with a smartphone held at arm's length",
        'a mirror selfie in a bathroom or a bedroom',
        'a group selfie of friends squeezed into the frame',
        'a selfie taken outdoors with the sky behind the face',
        'a smiling face filling the frame, photographed by the person themselves',
    ]),
    ('family', 'Family & friends', 'Everyday photos of family, children and friends at home or out together.', [
        'a family photo',
        'a candid photo of family members at home',
        'a group of friends posing together',
        'parents with their children',
        'a baby or a toddler playing',
        'grandparents with their grandchildren',
        'friends laughing together around a table',
        'a portrait of a child',
    ]),
    ('food', 'Food', 'Meals, dishes, desserts and drinks.', [
        'a plate of food',
        'a delicious meal on a restaurant table',
        'a close-up photo of a dish',
        'Indian food in bowls with rice, curry and roti',
        'a cup of coffee or tea',
        'desserts, sweets and cakes',
        'a home-cooked meal',
        'street food',
    ]),
    ('nature', 'Nature & views', 'Landscapes, sky, mountains, beaches, lakes and plants.', [
        'a landscape photo of mountains',
        'a sunset over the ocean',
        'a beach with waves',
        'a forest with tall trees',
        'flowers in a garden',
        'a scenic view from a hilltop',
        'a lake surrounded by hills',
        'the night sky full of stars',
    ]),
    ('places', 'Places & sights', 'Landmarks, cities, buildings, museums and sights seen while out and about.', [
        'a photo of a famous landmark',
        'a tourist posing in front of a monument',
        'a city street with old buildings',
        'a historic building, a church or a temple',
        'the inside of a museum or a gallery',
        'a busy market square in a city',
        'a view of a city skyline',
        'a bridge, a tower or a statue',
    ]),
    ('pets', 'Pets & animals', 'Dogs, cats and other pets, and animals at a farm, a zoo or in the wild.', [
        'a photo of a dog',
        'a photo of a cat',
        'a pet sleeping on a sofa',
        'a puppy or a kitten',
        'a dog playing in a park',
        'a bird or a wild animal',
        'animals at a farm or a zoo',
        'a horse in a field',
    ]),
    ('screenshots', 'Screenshots', 'Captures of a phone or computer screen: apps, chats, web pages.', [
        'a screenshot of a phone screen',
        'a screenshot of a chat conversation',
        'a screenshot of a web page',
        'a screenshot of a mobile app interface',
        'a screenshot of a computer desktop',
        'a screenshot of a social media post',
        'a screenshot of a map app',
        'a screenshot of a settings screen',
    ]),
    ('memes', 'Forwards & memes', 'Memes, greetings, quotes and pictures forwarded in group chats.', [
        'a meme with text over a picture',
        'a funny meme',
        'a good morning greeting image with flowers and text',
        'an inspirational quote on a colorful background',
        'a festival greeting card image forwarded on WhatsApp',
        'a cartoon or a comic strip',
        'a poster with large text',
        'a religious picture with a blessing message',
    ]),
    ('docs', 'Receipts & docs', 'Receipts, bills, tickets, IDs, forms, notes and whiteboards.', [
        'a photo of a paper receipt',
        'a photo of a printed document',
        'a bill or an invoice',
        'a boarding pass or a ticket',
        'a handwritten note on paper',
        'a whiteboard with writing on it',
        'an identity card or a passport page',
        'a page of a book or a form',
    ]),
    ('things', 'Things & shopping', 'Products, purchases, furniture, gadgets, cars and things to remember.', [
        'a product photo of an item for sale',
        'clothes or shoes in a store',
        'a gadget or an electronic device',
        'furniture in a room',
        'a car parked on the street',
        'items on a shelf in a shop',
        'a price tag on a product',
        'a broken appliance photographed for a repair',
    ]),
    # Other is always there (decision 3): photos that fit no category, by decision. It is not Unsure (the model isn't
    # confident). Zero-shot never predicts it (no prompts of its own); a trained head learns it from labels.
    (OTHER, 'Other', 'Photos that fit none of the other categories.', []),
]

PALETTE = {
    'selfies': '#e4683f', 'family': '#d24a78', 'food': '#dd8420', 'nature': '#2c9a58', 'places': '#2b7bd6',
    'pets': '#0d93ae', 'screenshots': '#62727a', 'memes': '#7c9e1f', 'docs': '#4b57d1', 'things': '#a5683a', 'other': '#8c979c',
}
EXTRA_COLORS = ['#0f9aa8', '#c2410c', '#6d28d9', '#be185d', '#15803d', '#1d4ed8', '#b45309', '#475569']

# Folders counted as photos in the summary; the rest are "screenshots & more".
PHOTO_KEYS = {'selfies', 'family', 'food', 'nature', 'places', 'pets', 'things', OTHER}
# Not photos of a moment: they never make or join an event (events.py) and get their own top-level folders.
NOT_MOMENTS = {'screenshots', 'memes', 'docs'}
# Decision 3 (2026-11-22): "Events & weddings" and "Travel" are replaced by the events engine; Pets & animals and
# Places & sights are new; Other always exists. db.MIGRATIONS[1] moves an existing library over.
RETIRED = {'events': None, 'travel': 'places'}


def prompts_for(name, description):
    """Prompt ensemble for a folder the owner added, from its name and description."""
    d = description.strip().rstrip('.')
    n = name.strip()
    low = d[:1].lower() + d[1:] if d else n.lower()
    out = [d or n, f'a photo of {low}', f'This is a photo of {n.lower()}.', f'a picture showing {low}', f'an image of {n.lower()}']
    for part in re.split(r'[,;:]| and | or ', d):
        part = part.strip().rstrip('.')
        if 3 <= len(part) <= 80 and part.lower() != low:
            out.append(f'a photo of {part[:1].lower() + part[1:]}')
    return list(dict.fromkeys(out))[:10]


# ------------------------------------------------------------------ rules (the screenshot evidence)

PHONE_SCREENS = {
    (640, 1136), (750, 1334), (828, 1792), (1080, 1920), (1125, 2436), (1170, 2532), (1179, 2556), (1206, 2622),
    (1242, 2208), (1242, 2688), (1284, 2778), (1290, 2796), (1320, 2868), (1080, 2340), (1080, 2400), (1080, 2408),
    (1080, 2280), (1080, 2160), (1440, 2560), (1440, 2960), (1440, 3040), (1440, 3088), (1440, 3120), (1440, 3200),
    (720, 1280), (720, 1600), (1644, 3840), (1600, 2560), (2048, 2732), (1668, 2388), (1640, 2360), (1536, 2048),
}


def rule_for(name, meta, width, height):
    """(folder, confidence, reason) when the file says it is a device screenshot, else None.

    This is evidence of how the image was made, not of what it shows (attributes/form.py: capture_form, a hint): Model.classify
    uses it as the screen check's prior (below), which moves any probability by at most SCREEN['prior'] / 4 <= 0.15 (S3).
    It never decides a folder on its own (S1): without an image model it is only the suggestion of an Unsure photo."""
    if meta.get('uc') == 'screenshot':
        return 'screenshots', 0.99, 'marked as a screenshot by the phone'
    if paths.looks_like_screenshot_name(name):
        return 'screenshots', 0.98, 'screenshot file name'
    ext = paths.ext_of(name)
    if ext == 'png' and not meta.get('make') and width and height:
        if (min(width, height), max(width, height)) in PHONE_SCREENS:
            return 'screenshots', 0.95, 'phone-screen-sized PNG without a camera'
    return None


# ------------------------------------------------------------------ the screen check
#
# A device screenshot (the phone's own mark, a screenshot file name, a phone-screen-sized PNG without a camera) used to
# go to Screenshots whatever it showed. Many are not app screens: a family photo opened full screen, a forwarded poster
# or greeting, a newspaper page in an e-paper app, a photo of a paper document. The screenshot evidence is a prior now:
# the screen check asks what the capture shows and only a screen dominated by app, chat or web UI stays a screenshot.
#
#   logits   LOGIT_SCALE * cosine with the check's own prompt groups (app UI, forwards, documents on paper, people)
#            and the folder vectors of every other folder (custom ones too); no Selfies (a capture of someone's photo
#            has no front camera) and no Other (learnt from labels only)
#   + prior  SCREEN['prior'] on the UI reading when the file is a device screenshot
#   + pixels the thumbnail: a light, flat background (app and web pages) for UI; dense texture (print, photos) against
#   + faces  a face of at least 1 % of the frame: against UI, for Family & friends
#   decide   content must clearly win (min_prob, and margin ahead of the UI reading); otherwise it stays a screenshot
#
# Measured on 475 real device screenshots reviewed by eye (2026-11-22; the eval data is not in this repository):
# accuracy 47.6 % -> 90.7 %, screenshot recall 100 % -> 96.5 %. Prompts and the few numbers here are all it
# ships; a library's own labels still train the head.

SCREEN_PROMPTS = {
    'screenshots': [
        'a screenshot of a chat conversation in a messaging app',
        'a screenshot of text messages on a phone',
        'a screenshot of an email inbox',
        'a screenshot of an email message',
        'a screenshot of a mobile banking app',
        'a screenshot of a bank statement or a list of transactions',
        'a screenshot of a website in a web browser',
        'a screenshot of a mobile app with buttons and menus',
        'a screenshot of a settings screen',
        'a screenshot of an online form with input fields',
        'a screenshot of a spreadsheet or a table of numbers',
        'a screenshot of a phone home screen with app icons',
        'a screenshot of a map app',
        'a screenshot of a video call',
        'a screenshot of a social media feed',
        'a screenshot of a login page',
        'a screenshot of search results',
        'a screenshot of an order confirmation in a shopping app',
    ],
    'memes': [
        'a newspaper page',
        'a page of a newspaper in Gujarati or Hindi',
        'a newspaper clipping with columns of text',
        'a scanned newspaper article with headlines and photos',
        'a printed notice or a circular',
        'a poster with large text',
        'a good morning greeting image with flowers and text',
        'a festival greeting card image',
        'a religious picture of a god or a saint',
        'a stock market tip with a target price',
        'an advertisement',
        'a meme with text over a picture',
        'an inspirational quote on a colorful background',
        'a forwarded image with text in an Indian language',
        'a screenshot of a newspaper e-paper app showing a newspaper page',
        'a digital edition of a printed newspaper',
        'a news article with a headline and a photo',
        'an image listing helpline phone numbers',
        'a stock recommendation card with a buy rating and a target price',
        'an article written in an Indian language',
    ],
    'docs': [
        'a photo of a paper document taken with a phone camera',
        'a photo of a printed letter lying on a table',
        'a photo of a paper receipt or a bill',
        'a photo of a handwritten note',
        'a photo of an identity card',
        'a photo of a page of a book',
        'a photo of a paper form',
    ],
    'family': [
        'a photo of a family',
        'a photo of people posing together',
        'a portrait photo of a person',
        'a photo of a child',
        'a group photo of friends',
        'a photo of people at a wedding or a party',
        'an old photograph of people',
    ],
}
SCREEN_SKIP = {'selfies', OTHER}
# The inner crop (attributes/screen.py: the photographic rectangle of a capture, without the app's bars): when the whole
# capture still reads as a screen, the crop's own reading may name what it shows, if it clearly does. Measured on the
# 475 reviewed captures, crops made by this pipeline (jobs._crop), thresholds chosen on half of them (even numbers) and
# checked on the other half: accuracy 90.7 % -> 91.6 % (the checked half 88.7 % -> 90.8 %, the tuning half 92.8 % ->
# 92.4 %); precision of what stays in Screenshots 0.869 -> 0.899; recall of photos of people 0.924 -> 0.955, of forwards
# 0.840 -> 0.868, of documents 0.795 -> 0.846; screenshot recall 0.965 -> 0.947.
CROP = {'min_prob': 0.5, 'margin': 0.1}
SCREEN = {
    'prior': 0.5,          # added to the UI reading when the file is a device screenshot
    'light_ui': 6.0,       # x (share of bright 6x6 blocks - light_from), only above it: dark mode is never held against UI
    'light_from': 0.3,
    'texture': 2.0,        # x (share of busy blocks - texture_mid): dense print and photographs
    'texture_mid': 0.5,
    'face': 2.0,           # a face of at least face_area of the frame: off the UI reading, onto Family & friends
    'face_area': 0.01,
    'min_prob': 0.45,      # content must reach this and lead the UI reading by margin, or the capture stays a screenshot
    'margin': 0.1,
}


# What the capture says (Claude-first wave 3, WP-C4; attributes/ocr.py): the OCR reading's numbers nudge the screen check.
# Text the Latin reader is unsure of is mostly a forwarded poster, a greeting or a newspaper page in an Indian language
# (on the owner's 475 reviewed captures: a median of 78 % of a forward's lines are unsure, 6 % of a screen's); dense text
# over much of the frame and many prices (stock tips, offers) point the same way; document words with few app words
# (Total, Invoice, Account) point to a photo of a paper document. Each cue is (start, end, weight): a logit of 0 at its
# start and its full weight at its end, linear in between. Weights chosen on half of those captures (even numbers) and
# checked on the other half; see docs/operations.md, "Text in images".
OCR_CUES = {
    'forward_unsure': (0.35, 0.65, 1.0),    # share of lines the reader is unsure of (5 lines or more) -> Forwards & memes
    'forward_dense': (0.40, 0.60, 1.0),     # share of the frame that is text -> Forwards & memes
    'forward_money': (10, 30, 1.0),         # prices and amounts -> Forwards & memes
    'doc_words': (2, 8, 0.5),               # document words, with at most 2 app words -> Receipts & docs
}
# What the text alone says (S4: when it disagrees with the image reading, the capture goes to review, never to auto):
# another script over 5 lines or more (a forward), almost no text (a photo), many clean lines of Latin text (a screen).
OCR_VOTE = {'unsure_share': 0.4, 'photo_lines': 5, 'photo_ratio': 0.06, 'screen_lines': 15, 'screen_conf': 0.9, 'screen_unsure': 0.15}


def ocr_vote(feats):
    """The folder the OCR reading alone points to (memes, family, screenshots), or None when it has no clear opinion."""
    if not feats:
        return None
    v = OCR_VOTE
    n = feats.get('lines', 0)
    if n >= 5 and feats.get('low_conf_share', 0) >= v['unsure_share']:
        return 'memes'
    if n <= v['photo_lines'] and feats.get('ratio', 0) < v['photo_ratio']:
        return 'family'
    if n >= v['screen_lines'] and feats.get('conf', 0) >= v['screen_conf'] and feats.get('low_conf_share', 0) < v['screen_unsure']:
        return 'screenshots'
    return None


def _ramp(x, a, b):
    if a == b:
        return float(x >= a)
    t = (x - a) / (b - a)
    return float(min(1.0, max(0.0, t)))


def ocr_adjust(keys, feats, cues=None):
    """Logit nudges for the screen check's keys from an OCR reading's numbers (attributes/ocr.features), or None."""
    if not feats:
        return None
    c = cues or OCR_CUES
    z = np.zeros(len(keys), dtype=np.float64)
    ix = {k: i for i, k in enumerate(keys)}
    cues_ = feats.get('cues') or {}

    def add(k, v):
        if k in ix:
            z[ix[k]] += v
    a, b, w = c['forward_unsure']
    add('memes', w * _ramp(feats.get('low_conf_share', 0), a, b) * (1.0 if feats.get('lines', 0) >= 5 else 0.0))
    a, b, w = c['forward_dense']
    add('memes', w * _ramp(feats.get('ratio', 0), a, b))
    a, b, w = c['forward_money']
    add('memes', w * _ramp(cues_.get('money', 0), a, b))
    a, b, w = c['doc_words']
    if cues_.get('ui', 0) <= 2:
        add('docs', w * _ramp(cues_.get('doc', 0), a, b))
    return z


def screen_texts():
    return [p for ps in SCREEN_PROMPTS.values() for p in ps]


def screen_matrix(categories, text_vecs, C):
    """(keys, [K, D] unit vectors) for the screen check, or (None, None) without a Screenshots folder. Its own prompt
    groups stand for Screenshots, Forwards & memes, Receipts & docs and Family & friends; every other folder (a custom
    one too) brings its folder vector `C[i]`."""
    have = [c['key'] for c in categories]
    if 'screenshots' not in have:
        return None, None
    keys, rows = [], []
    for k, ps in SCREEN_PROMPTS.items():
        vs = [text_vecs[p] for p in ps if p in text_vecs]
        if k not in have or not vs:
            continue
        m = np.mean(np.stack(vs), axis=0)
        keys.append(k)
        rows.append(m / max(float(np.linalg.norm(m)), 1e-12))
    for i, c in enumerate(categories):
        if c['key'] in keys or c['key'] in SCREEN_SKIP or not c.get('prompts'):
            continue
        keys.append(c['key'])
        rows.append(C[i])
    return keys, np.stack(rows).astype(np.float32)


def pixel_cues(path):
    """{'light', 'texture'} from a thumbnail (grey 6x6 blocks): the share of bright blocks (mean > 240: a light app or web
    background) and of busy ones (std > 10: dense print, photographs). None when it can't be read."""
    try:
        from PIL import Image
        with Image.open(path) as im:
            g = np.asarray(im.convert('RGB'), dtype=np.float32).mean(axis=2)
    except Exception:
        return None
    b = 6
    h, w = (g.shape[0] // b) * b, (g.shape[1] // b) * b
    if h < b or w < b:
        return None
    blk = g[:h, :w].reshape(h // b, b, w // b, b).transpose(0, 2, 1, 3).reshape(-1, b * b)
    return {'light': float((blk.mean(axis=1) > 240).mean()), 'texture': float((blk.std(axis=1) > 10).mean())}


def big_face(faces):
    return any(f[4] >= config.FACE_MIN_SCORE and (f[2] - f[0]) * (f[3] - f[1]) >= SCREEN['face_area'] for f in faces or [])


def screen_check(vec, keys, M, prior, cues, faces, scale=None, crop=None, ocr=None, out=None):
    """(folder, confidence, margin, {folder: p}) for a capture of a screen: Screenshots only when app or web UI is what it
    shows (see the notes above). `crop`: the inner crop's vector, when the capture has a photographic region (CROP).
    `ocr`: the numbers of its OCR reading (OCR_CUES), when the text reader is installed. `out` (a dict) receives the
    readings of the whole capture and of the crop ('full', 'crop': {folder: p}), the screen head's inputs."""
    scale = config.LOGIT_SCALE if scale is None else scale
    z = scale * (M @ np.asarray(vec, dtype=np.float32)).astype(np.float64)
    iu = keys.index('screenshots')
    oz = ocr_adjust(keys, ocr)
    if oz is not None:
        z += oz
    if prior:
        z[iu] += SCREEN['prior']
    if cues:
        z[iu] += SCREEN['light_ui'] * max(0.0, cues['light'] - SCREEN['light_from'])
        z[iu] -= SCREEN['texture'] * (cues['texture'] - SCREEN['texture_mid'])
    if big_face(faces):
        z[iu] -= SCREEN['face']
        if 'family' in keys:
            z[keys.index('family')] += SCREEN['face']
    p = softmax(z)
    probs = {k: float(v) for k, v in zip(keys, p)}
    pc = None
    if crop is not None:
        zc = scale * (M @ np.asarray(crop, dtype=np.float32)).astype(np.float64)
        pc = softmax(zc + oz if oz is not None else zc)
    if out is not None:
        out['full'] = probs
        out['crop'] = {k: float(v) for k, v in zip(keys, pc)} if pc is not None else None
    order = np.argsort(-p)
    top = int(order[0])
    if top != iu and p[top] >= SCREEN['min_prob'] and p[top] - p[iu] >= SCREEN['margin']:
        return keys[top], float(p[top]), float(p[top] - p[order[1]]), probs
    if pc is not None:
        oc = np.argsort(-pc)
        tc = int(oc[0])
        if tc != iu and pc[tc] >= CROP['min_prob'] and pc[tc] - pc[iu] >= CROP['margin']:
            return keys[tc], float(pc[tc]), float(pc[tc] - pc[oc[1]]), {k: float(v) for k, v in zip(keys, pc)}
    rest = max((float(v) for i, v in enumerate(p) if i != iu), default=0.0)
    return 'screenshots', float(p[iu]), max(0.0, float(p[iu]) - rest), probs


def cue_adjustments(keys, meta, name, faces):
    """Logit nudges from faces and metadata (zero-shot only)."""
    adj = np.zeros(len(keys), dtype=np.float32)
    ix = {k: i for i, k in enumerate(keys)}

    def add(k, v):
        if k in ix:
            adj[ix[k]] += v

    big = [f for f in faces or [] if f[4] >= config.FACE_MIN_SCORE and (f[2] - f[0]) * (f[3] - f[1]) >= 0.004]
    lens = (meta.get('lens') or '').lower()
    if 'front' in lens and big:
        add('selfies', 2.0)
    if len(big) == 1 and (big[0][2] - big[0][0]) * (big[0][3] - big[0][1]) > 0.15:
        add('selfies', 1.0)
    if len(big) >= 2:
        add('family', 0.8)
    if not big:
        add('selfies', -1.5)
        add('family', -0.6)
    if meta.get('make') or meta.get('model'):
        add('screenshots', -3.0)
        add('memes', -1.0)
    ext = paths.ext_of(name)
    if paths.is_whatsapp_name(name) or (ext in ('jpg', 'jpeg') and not meta.get('dto') and not meta.get('make')):
        add('memes', 0.5)
    return adj


# ------------------------------------------------------------------ zero-shot

def class_matrix(categories, text_vecs):
    """[K, D] unit folder vectors: the mean of each folder's prompt embeddings."""
    rows = []
    for c in categories:
        vs = [text_vecs[p] for p in c['prompts'] if p in text_vecs]
        m = np.mean(np.stack(vs), axis=0) if vs else np.zeros_like(next(iter(text_vecs.values())))
        n = np.linalg.norm(m)
        rows.append(m / n if n > 0 else m)
    return np.stack(rows).astype(np.float32)


def softmax(z):
    z = np.asarray(z, dtype=np.float64)
    z = z - z.max(axis=-1, keepdims=True)
    e = np.exp(z)
    return e / e.sum(axis=-1, keepdims=True)


def decide(probs, keys, thresholds=None, default_min=None, margin=None):
    """(folder or 'unsure', best folder, confidence, margin) for one probability vector."""
    default_min = config.ZS_MIN_PROB if default_min is None else default_min
    margin = config.UNSURE_MARGIN if margin is None else margin
    p = np.asarray(probs, dtype=np.float64)
    order = np.argsort(-p)
    top = int(order[0])
    p1 = float(p[top])
    p2 = float(p[order[1]]) if len(p) > 1 else 0.0
    key = keys[top]
    thr = default_min
    if thresholds and thresholds.get(key) is not None:
        thr = thresholds[key]
    gap = p1 - p2
    if p1 < thr or gap < margin:
        return UNSURE, key, p1, gap
    return key, key, p1, gap


# ------------------------------------------------------------------ head

def _fit(X, Y, W0, lam, iters=300):
    """Multinomial logistic regression with an L2 pull towards W0 (L-BFGS)."""
    from scipy.optimize import minimize

    n, d = X.shape
    k = W0.shape[0]

    def f(theta):
        W = theta[: k * d].reshape(k, d)
        b = theta[k * d:]
        z = X @ W.T + b
        z -= z.max(axis=1, keepdims=True)
        lse = np.log(np.exp(z).sum(axis=1))
        nll = -(Y * (z - lse[:, None])).sum() / n
        P = np.exp(z - lse[:, None])
        G = (P - Y) / n
        dW = G.T @ X + 2 * lam * (W - W0)
        db = G.sum(axis=0) + 2e-4 * b
        loss = nll + lam * ((W - W0) ** 2).sum() + 1e-4 * (b ** 2).sum()
        return loss, np.concatenate([dW.ravel(), db])

    theta0 = np.concatenate([W0.ravel(), np.zeros(k)])
    r = minimize(f, theta0, jac=True, method='L-BFGS-B', options={'maxiter': iters})
    W = r.x[: k * d].reshape(k, d)
    b = r.x[k * d:]
    return W, b


def _folds(y, n_folds, seed=0):
    rng = np.random.default_rng(seed)
    fold = np.zeros(len(y), dtype=int)
    for cls in np.unique(y):
        idx = np.flatnonzero(y == cls)
        rng.shuffle(idx)
        fold[idx] = np.arange(len(idx)) % n_folds
    return fold


def fit_temperature(logits, y):
    """T > 0 minimising the NLL of softmax(logits / T) (golden-section search on log T)."""
    def nll(t):
        p = softmax(logits / t)
        return -np.log(np.clip(p[np.arange(len(y)), y], 1e-12, 1)).mean()

    lo, hi = np.log(0.05), np.log(20.0)
    g = (np.sqrt(5) - 1) / 2
    a, b = lo, hi
    c, d = b - g * (b - a), a + g * (b - a)
    for _ in range(60):
        if nll(np.exp(c)) < nll(np.exp(d)):
            b = d
        else:
            a = c
        c, d = b - g * (b - a), a + g * (b - a)
    return float(np.exp((a + b) / 2))


def pick_thresholds(probs, y, keys, target=None, margin=None, min_support=10):
    """Per-folder thresholds for >= target precision on held-out predictions, plus a report.

    A folder with fewer than `min_support` labels keeps the zero-shot threshold (None). A
    folder that never reaches the target gets 1.0, so its photos all go to Unsure.
    """
    target = config.HEAD_TARGET_PRECISION if target is None else target
    margin = config.UNSURE_MARGIN if margin is None else margin
    probs = np.asarray(probs)
    srt = np.sort(probs, axis=1)
    gap = srt[:, -1] - srt[:, -2] if probs.shape[1] > 1 else srt[:, -1]
    pred = probs.argmax(axis=1)
    top = probs.max(axis=1)
    thresholds, report = {}, {}
    for k, key in enumerate(keys):
        support = int((y == k).sum())
        mask = (pred == k) & (gap >= margin)
        cand = top[mask]
        correct = (y[mask] == k)
        entry = {'support': support, 'threshold': None, 'precision': None, 'coverage': None, 'predicted': int(mask.sum())}
        if support < min_support:
            thresholds[key] = None
            entry['note'] = 'too few labels; zero-shot threshold'
            report[key] = entry
            continue
        best = None
        order = np.argsort(-cand)
        hits = 0
        for i, j in enumerate(order, start=1):
            hits += int(correct[j])
            if i >= 3 and hits / i >= target:
                best = (float(cand[j]), hits / i, hits)
        if best is None:
            thresholds[key] = 1.0
            prec = float(correct.mean()) if len(correct) else None
            entry.update(threshold=1.0, precision=prec, coverage=0.0, note=f'never reached {int(target * 100)} %; all go to Unsure')
        else:
            t, prec, hits = best
            thresholds[key] = round(t, 4)
            entry.update(threshold=round(t, 4), precision=round(prec, 4), coverage=round(hits / support, 4))
        report[key] = entry
    return thresholds, report


def train_head(X, y, W0, keys, lams=(0.001, 0.003, 0.01, 0.03), n_folds=5, target=None):
    """Fit, cross-validate, calibrate. Returns a dict with W, b, T, thresholds, report (and oof: the held-out
    probabilities, for comparing a head with what it would replace). target: the precision of auto (default 95 %)."""
    X = np.asarray(X, dtype=np.float64)
    y = np.asarray(y)
    k = len(keys)
    Y = np.eye(k)[y]
    W0 = np.asarray(W0, dtype=np.float64)
    folds = _folds(y, min(n_folds, max(2, int(np.bincount(y).max()))))
    best = None
    for lam in lams:
        oof = np.zeros((len(y), k))
        for f in np.unique(folds):
            tr, te = folds != f, folds == f
            if tr.sum() == 0 or te.sum() == 0:
                continue
            W, b = _fit(X[tr], Y[tr], W0, lam)
            oof[te] = X[te] @ W.T + b
        p = softmax(oof)
        nll = -np.log(np.clip(p[np.arange(len(y)), y], 1e-12, 1)).mean()
        if best is None or nll < best[0]:
            best = (nll, lam, oof)
    _, lam, oof = best
    T = fit_temperature(oof, y)
    probs = softmax(oof / T)
    thresholds, report = pick_thresholds(probs, y, keys, target=target)
    W, b = _fit(X, Y, W0, lam)
    acc = float((probs.argmax(axis=1) == y).mean())
    return {
        'W': W.astype(np.float32), 'b': b.astype(np.float32), 'T': T, 'lam': lam,
        'thresholds': thresholds, 'report': report, 'accuracy': round(acc, 4), 'n': int(len(y)), 'oof': probs,
    }


# ------------------------------------------------------------------ tags

def load_vocab():
    import os

    with open(os.path.join(os.path.dirname(__file__), 'vocab.txt'), encoding='utf-8') as f:
        terms = []
        for line in f:
            if line.startswith('#'):
                continue
            terms += [t.strip() for t in line.split(',') if t.strip()]
    return list(dict.fromkeys(terms))


def tag_prompt(term):
    return f'a photo of {term}'


def pick_tags(scores, terms, term_vecs, k=5, min_rel=0.82):
    """Top tags by cosine, skipping near-synonyms of tags already picked."""
    order = np.argsort(-scores)[:40]
    top = float(scores[order[0]])
    out, picked = [], []
    for i in order:
        s = float(scores[i])
        if s < top * min_rel and len(out) >= 2:
            break
        v = term_vecs[i]
        if any(float(v @ term_vecs[j]) > 0.9 for j in picked):
            continue
        picked.append(i)
        out.append([terms[i], round(s, 4)])
        if len(out) >= k:
            break
    return out


def as_json(o):
    return json.dumps(o, separators=(',', ':'))
