# The attribute model

Everything the organizer may know about an item, where each fact comes from, what it costs, how far to trust
it, and who may see it. The decision tree (DECISION-TREE.md) only reads attributes; it never looks at a
file itself. This keeps decisions explainable: each placement can say which attributes decided it.

## 1. Principles

1. **Attributes belong to content, not to paths.** Intrinsic attributes are keyed by the content hash
   (SHA-1, as today), so every copy shares one analysis and a move keeps everything. Contextual attributes
   (parent folder words, siblings, placement) are keyed by path and organization.
2. **Every value carries its provenance:** `value`, `confidence` (calibrated where possible), `source`
   (fs, meta, parser, local model, Claude, owner, rule), `extractor@version`, `privacy` level and `evidence`
   (an OCR span, a face box, sample ids, a rule id).
3. **Form is not subject.** For images, *how it was made* (`capture_form`: a screenshot, a camera photo, a scan)
   and *what it shows* (`subject`) are separate attributes. They are filled by separate extractors, and no
   rule on form may set the subject. This is the structural fix for the screenshots mistake
   (DECISION-TREE.md §3).
4. **Cheap first, then only where needed.** Tier 0–1 run on everything. Tier 2–3 run on candidates. Tier 4
   (Claude) runs on samples and hard cases (CLAUDE-ENGINE.md).
5. **Raw mention plus normalisation.** What a file *says* ("JPMORGAN CHASE BANK, N.A.") is stored on the content.
   What it *means* in this library (entity `bank:chase`) lives in the library profile's alias table, so
   improving the profile never needs a re-read.

**Legend:**
- **Cost per item** (estimates unless marked measured): C0 free (from the index), C1 < 10 ms CPU,
  C2 10–500 ms CPU or GPU, C3 0.5–15 s local model, C4 Claude tokens (at Sonnet prices: an image on a 48-up
  contact sheet costs about 42 input tokens, roughly $0.0001; a document snippet about 450 tokens, roughly $0.001).
- **Reliability:** H (rarely wrong), M (often right, known failure modes), L (a hint only).
- **Privacy:**
  - P0 metadata that stays local;
  - P1 content read by local code or models only;
  - P2 a derivative that may go to Claude when the organization's consent allows it (CLAUDE-ENGINE.md §6);
  - P3 never leaves the machine and is never read by Claude: protected files and sensitive classes in "local
    only" places.

---

## 2. Attributes every item has

| Attribute | Source | Cost | Rel. | Privacy | Notes |
|---|---|---|---|---|---|
| path, name, ext, size, mtime, depth, parent chain | fs (index) | C0 | H | P0 | mtime of copies is the copy time (backups) |
| name tokens and template (`IMG_####`, UUID, `Screenshot … at …`, `IMG-YYYYMMDD-WA####`) | fs + regex | C1 | H | P0 | Sets form hints only (§3.1) |
| date in name (ISO, compact, `Mar 2019`) | regex | C1 | M | P0 | Ambiguous `01-02-2019` stays ambiguous unless siblings disambiguate |
| MIME by magic bytes | parser (libmagic) | C1 | H | P0 | Catches wrong extensions and disguised executables |
| SHA-1, size group, head and tail hash | fs read | C2 (I/O bound; ~12 ms for a 0.76 MB photo at the NAS's ~61 MB/s, measured earlier) | H | P0 | Existing staged hashing |
| pHash, dHash (images) | local | C2 | H | P0 | Near-identical copies |
| unit membership: `is_unit`, `unit_kind`, `unit_root` | unit detectors (existing 28) | C1 per folder | H | P0 | git, projects, Lightroom, Calibre, albums, seasons, app libraries, backup repositories, databases |
| owned by another app / integration fact | integrations (existing) | C1 | H | P0 | Seeding, Plex library, Immich, Paperless, Syncthing |
| protected (content never read) | protect.py rules | C1 | H | P3 | Shared manifest; see §8 for the new *sensitive* tier |
| duplicate group, keeper rank | dupes (existing) | C2 | H | P0 | |
| version family (`x (1)`, `final`, sync-conflict) | files_org family key | C1 | M | P0 | Confirmed by content similarity |
| folder stats (kind mix, date spread, file count, depth) | index | C0 | H | P0 | Per folder: feeds Understand and pattern detection |
| language | local (fastText-class model on extracted text) | C1 | H | P1 | For OCR and NER model choice |
| text embedding (name + first 1 KB) | local bge-m3 (`embed.text.doc`) | C2 (GPU) | M | P1 | Clustering loose files, prototypes |

## 3. Images (photos, screenshots, scans, graphics)

### 3.1 Capture form: how it was made

| Value | Signals (any one is a *hint*; the extractor combines them) |
|---|---|
| `camera` | camera Make or Model, DateTimeOriginal, lens, exposure fields, sensor-sized dimensions |
| `screenshot` | EXIF UserComment "Screenshot"; `Screenshot…` names; a PNG at an exact phone or monitor resolution with no camera fields; a status bar or notch band in the top 4 % (local detector) |
| `screen_recording` | video at a screen resolution with no camera fields |
| `scan` | flatbed DPI tags (300/600), a scanner make, `scan_` names, paper-white borders, no camera fields |
| `chat_received` | `IMG-YYYYMMDD-WA`, Signal and Telegram names; JPEG with EXIF stripped and recompressed at ~1600 px |
| `web_saved` | odd sizes, webp or avif, names with hashes, no EXIF |
| `edited_export` | Software field (Lightroom, Snapseed), sidecars |
| `graphic` | flat colours, alpha channel, vector-like edges (icons, wallpapers, renders) |
| `unknown` | none of the above |

- **Cost:** C1 (metadata) plus C2 (the band detector).
- **Reliability:** M.
- **Privacy:** P0/P1.
- **Measured on this host:** only 31 Screenshot-style and 4 WhatsApp names in the photo backups, while 9,172
  screenshot-named images and 5,838 UUID-named iOS exports sit in the old-laptop backup. Names vary by source, so
  form must not rest on names alone.

### 3.2 Subject: what it shows

| Value (parent → child) | Main extractors |
|---|---|
| `moment` → people (selfie, family and friends, group, portrait), scene (nature, places and sights), food, pets and animals, things | SigLIP 2 (zero-shot, then a trained head), YuNet faces, tags vocabulary |
| `document` → receipt, invoice, ID card, certificate, form, letter, handwritten note, whiteboard, boarding pass or ticket, page of a book | SigLIP 2 + OCR text density + doc-type classifier on the OCR text |
| `screen` → chat, social post, web page, app UI, map or directions, ticket or QR, shopping or product page, code or error, video frame, **photo** (the screen shows a photo) | OCR + layout features + SigLIP 2 on the **inner content crop** (§3.3) |
| `forward` → meme, greeting, quote, notice or announcement, news clipping, religious or festival image, poster | SigLIP 2 + OCR (lots of decorative text, few UI elements) |
| `art` → wallpaper, artwork, design asset, logo, render | SigLIP 2 + form `graphic` |
| `print` → photo of a printed photo or album page | SigLIP 2 (border, paper texture), scan form |

- **Cost:** C2 (head), C3 (OCR or VLM on candidates), C4 (Claude on hard cases).
- **Reliability:** M overall. It must reach H for each subject value before that value can place an item on its
  own (thresholds in DECISION-TREE.md §4).

### 3.3 What a screen shows (screenshots and screen recordings only)

- **Inner content crop.**
  - Remove the status bar, navigation bar and keyboard bands (fixed heights per device resolution, from
    `PHONE_SCREENS`).
  - Find the largest non-UI rectangle: low text density and photographic texture.
  - Embed that crop with SigLIP 2, alongside the whole image.
  - A screenshot of a family photo then scores as a family photo.
- **OCR:** text, text-area ratio, line count, words like `Reply`, `Message`, `Like`, `Boarding`, `Order #`, `Total`.
  It tells a chat from a receipt from a meme.
- **Copy-of link.** Compare the crop's embedding (cosine ≥ ~0.92, calibrated) with the library's camera photos: the
  screen may show a photo we already have. That gives `copy_of = <sha1>` and puts it in the duplicates view as "a
  screenshot of a photo you have".
- **Outputs:** `screen_shows`, `copy_of`, `ocr_text` (P1), `ocr_ratio`, `ui_band`.

### 3.4 Other image attributes

| Attribute | Source | Cost | Rel. | Privacy |
|---|---|---|---|---|
| capture time, plus which source won (EXIF, QuickTime, Takeout, name, mtime) | exiftool + rules (existing) | C1 | H when EXIF, L for mtime | P0 |
| GPS → place (city, region, country), home or away | EXIF + GeoNames offline (existing) | C1 | H | P0 (coordinates never sent to Claude; city names may be) |
| camera, lens, phone vs dedicated camera, RAW | EXIF (existing) | C1 | H | P0 |
| faces: count, sizes, boxes | YuNet (existing) | C2 | H | P1 |
| face clusters → person id | SFace (planned), Immich carry-over (integration) | C2 | M | P1 (face crops are P2 only for naming questions) |
| sharpness, exposure, eyes open | existing | C2 | M | P0 |
| image embedding (SigLIP 2, 1152-d) | ONNX (existing) | C2 (GPU ~8–20/s, estimate) | — | P1 |
| zero-shot category, tags, trained-head category | classify.py (existing) | C1 after embedding | M | P1 |
| local caption ("two children cutting a cake…") | VLM, qwen3.5:4b via Ollama, think off | C3 (~2.5 s) | M | P1 |
| OCR text, text ratio | PP-OCRv5 (Immich ML or built-in) | C3 (~0.2 s GPU, ~1.4 s CPU, vendor figures) | M–H on printed text | P1 |
| Live Photo pair, sidecars (AAE, XMP, Takeout JSON) | existing | C1 | H | P0 |
| event id, trip, occasion type | events.py (existing) | C1 after time and place | M | P0 |
| burst, similar-shot stack, best of stack | existing | C2 | M | P0 |

## 4. Documents (PDF, Office, text, e-mail, scans that are documents)

| Attribute | Source | Cost | Rel. | Privacy |
|---|---|---|---|---|
| text (first 3 pages, capped at 6 KB) | pdftotext, Office XML (built-in); Tika, Docling, Gotenberg (integrations) | C2 | H for born-digital, M for scans | P1 |
| OCR for image-only PDFs and scans | PP-OCRv5 or Docling | C3 | M | P1 |
| PDF info (Producer, Creator, Title, Author, CreationDate, pages) | parser | C1 | M (producers lie less than titles) | P0 |
| Office core properties (author, company, created, last saved by) | parser | C1 | M | P0 |
| e-mail headers (From, To, Date, Subject) for .eml and .msg | parser | C1 | H | P1 |
| layout features (has a table, line items, a logo region, form fields) | Docling (integration) or heuristics | C2–C3 | M | P1 |
| **doc type** (§4.1) | rules on text (`Form W-2`, `Statement period`) → head on text embedding plus TF-IDF, trained on Claude's labels → Claude on low confidence | C1–C2, C4 on hard ones | M→H with the head | P1 |
| **entities**: organisations (bank, insurer, employer, school, hospital, landlord, utility, government), people, vehicles (VIN, make and model), properties (address) | GLiNER (local, CPU) + regex + the profile's alias table | C2 | M | P1 |
| **amounts, totals, currency** | regex near `Total`, `Amount due` | C1 | M | P1 |
| **document dates:** issue date, statement period, due date, tax year, school year, policy period | regex + rules (a tax form's year is the tax year) + Claude on conflicts | C1 | M | P1 |
| **identifiers:** account, card, policy, member, invoice, SSN, PAN, Aadhaar, passport | regex with checksums (Luhn, Verhoeff) + GLiNER | C1–C2 | H for checksummed ones | **P3 raw; P2 only redacted** (`…1234`) |
| subject person (whose record it is: patient, student, holder, employee) | entity role from text + the profile's people | C2, C4 when ambiguous | M | P1 |
| title for people ("2023 W-2, Acme Corp") | template from type + entity + period; Claude polishes | C1 | M | P1 |
| sensitivity class (§8) | doc type + identifiers + rules | C1 | H for the listed types | P0 |
| retention class (permanent, while active, 7 years, 3 years, until reconciled) | doc type → a table from the household guides (RESEARCH §1.4) | C1 | M | P0 |
| already archived in Paperless (content match) | integration (existing) | C1 | H | P0 |

### 4.1 Document type vocabulary (seed; Claude extends it per library)

- **Finance:** bank statement, card statement, brokerage statement, loan statement, tax return, tax form (W-2,
  1099-*, 1098, Form 16, ITR), payslip, invoice, receipt, bill (utility, phone), quote or estimate, budget or
  spreadsheet.
- **Identity and legal:** passport, visa or immigration document (I-797, I-20, EAD), ID card, driver's licence,
  birth, marriage or death certificate, will, power of attorney, contract, lease, deed or title, court document.
- **Health:** lab report, prescription, discharge summary, medical bill or EOB, insurance card, vaccination record.
- **Home and vehicles:** insurance policy, warranty, manual, registration, service record, purchase agreement, HOA
  notice.
- **Work and education:** offer letter, employment verification, resume, performance review, transcript or
  marksheet, certificate, degree, assignment or homework, lecture notes, syllabus, report card.
- **Reference:** article, paper, e-book, guide, recipe, map, brochure.
- **Personal:** letter, card, notes, journal.

## 5. Audio and video

| Attribute | Source | Cost | Rel. | Privacy |
|---|---|---|---|---|
| duration, codec, resolution, fps, creation time, GPS (phones) | ffprobe (existing `video.probe`) | C1 | H | P0 |
| tags: artist, album, track, year, genre; MusicBrainz ids | parser | C1 | H | P0 |
| media-library naming (`Title (Year)`, `SxxEyy`) | regex (existing) | C1 | H | P0 |
| keyframes → image attributes (subject, faces, event) | `video.keyframes` + the image pipeline | C2–C3 | M | P1 |
| personal video vs film or TV vs screen recording vs clip from chat | form rules + duration + keyframes | C2 | M | P1 |
| transcript, language, speakers | ASR (integration; the transcription stack exists on this host) | C3 (minutes per hour of audio) | M | P1 (only short redacted excerpts are ever P2) |
| recording kind (meeting, voice memo, lecture, call, music) | transcript + duration + source app | C3 | M | P1 |

## 6. Code, archives, installers, e-books, data

| Item | Attributes | Source | Cost | Privacy |
|---|---|---|---|---|
| code project (unit) | language, framework, project name (manifest `name`, README title, git remote basename), last commit date, active or dormant, size without caches | unit detectors + manifests + git metadata (read-only) | C1 | P0; README first 1 KB is P1 → P2 |
| loose code file | language, imports, nearest project by import names and path | parser | C1 | P1 |
| archive (zip, 7z, tar, rar) | entry list from the central directory (no extraction), content mix, extracted twin present, password-protected | parser (existing) | C1 | P0 |
| installer | platform (dmg/pkg = macOS, exe/msi = Windows, apk, deb, AppImage), app name and version from the name or metadata, age | parser + regex | C1 | P0 |
| e-book | title, author, ISBN, series (EPUB OPF, PDF info), Calibre membership | parser | C1 | P0 |
| export or backup bundle | service (Google Takeout, WhatsApp, Facebook, Apple), export date, source device | structure signatures | C1 | P0 |
| data file (csv, json, sqlite) | schema hints, row count; databases are protected | parser | C1 | P1; P3 for databases |

## 7. Derived semantic attributes (the ones placement uses)

| Attribute | Meaning | Derived from | Who decides when unsure |
|---|---|---|---|
| `family` | photo-like, document, media, software, code, archive, data, other | MIME + form + subject | rules |
| `capture_form`, `subject`, `screen_shows`, `copy_of` | §3 | §3 extractors | trained head → Claude review |
| `doc_type` | §4.1 vocabulary (+ the library's own types) | rules → head → Claude | Claude, then the owner |
| `life_domain` | Finance, Health, Home, Vehicles, Work, Education, Travel, Family, Identity & legal, Hobbies, Reference | doc type + entities + the profile's domain map | Claude |
| `entity` | canonical organisation, person, vehicle or property in the library profile | raw mentions + alias table | Claude (merges aliases), the owner (confirms) |
| `subject_person` | whose item it is (Dad, Maya, the owner) | entity roles, faces, folder names | owner answer → rule |
| `project` | an effort with a goal ("2025 Kitchen remodel"), or the unit it belongs to | units, time window + entity + keywords, the owner's folders | Claude proposes, the owner confirms |
| `event` | trip, occasion or outing for photos and the documents of a trip (tickets, bookings) | events engine + time-window match for documents | Claude names it |
| `period` | the date that matters for filing + its granularity + its kind (capture, statement period, tax year, school year, policy period) | §3.4, §4 | rules; Claude on conflicts |
| `place` | city, region, country; home or away | GPS + GeoNames, addresses in documents | rules |
| `is_unit` / `unit_root` | moves only whole | detectors | rules (never Claude) |
| `status` | active, reference, archive (PARA); recent pile vs filed (Malone) | mtimes, project end, the owner's folders | rules + owner |
| `provenance` | the device, backup set or service it came from | path signatures, EXIF camera, export bundles | rules |
| `sensitivity` | §8 | doc type, identifiers, adult or intimate classifier, place policy | rules (conservative) |
| `retention_class` | §4 | doc type table | rules |
| `quality` | blurry, dark, burst extra, near-duplicate, screenshot copy of an existing photo | existing + `copy_of` | rules + owner |
| `suggested_name` | a name in the library's convention (`2023-04 Statement – Chase.pdf`) | type + entity + period + the profile's naming style | rules; Claude for titles |

## 8. Sensitivity: a tier between "protected" and "normal"

- **Protected (existing):** keys, credentials, `.env`, password stores, databases. Content is never read by
  anything.
- **Sensitive (new):** read locally like any file, but **never sent to Claude unless the place's consent is
  "Deep reading"**, and then only redacted text, never images. Shown to Claude as a count and a type ("3 passport
  scans").
  - identity documents;
  - financial account documents with full account numbers;
  - medical records;
  - legal and court documents;
  - children's school records;
  - images classified intimate or nude (a local NSFW detector) or in an "adult" place;
  - any file under a folder the owner marks sensitive.
- **Personal (default for everything else):** may go to Claude as a derivative under consent level "Samples".
- Precision is not the goal here; recall is. When the classifier can't tell, an item is sensitive.

## 9. Storage, refresh and caching

### 9.1 Tables (worker SQLite; additive migrations)

```
files(...)                       existing: path → sha1 while size and mtime match
analyses(sha1, model, prep, …)   existing: embeddings, faces, hashes per content
attrs(
  sha1 TEXT, key TEXT, value TEXT /*JSON*/, conf REAL, source TEXT,   -- fs|meta|parser|local|claude|owner|rule
  extractor TEXT, ver TEXT, privacy INT, evidence TEXT /*JSON*/, created_at INT,
  PRIMARY KEY (sha1, key, extractor))
attr_best(sha1, key) VIEW        -- the winning value by precedence: owner > rule > claude_review > head > zero_shot > heuristic
mentions(sha1, kind, text_norm, role, span TEXT)        -- raw entity, date and amount mentions (P1; identifiers stored hashed)
ctx(org, path, key, value, …)    -- contextual: parent words, sibling stats, placement, reason codes
profiles(org, rev, json, author, created_at)            -- the library profile (CLAUDE-ENGINE.md §2b), versioned
vocab(org|global, facet, term, description, aliases JSON, prototypes BLOB, rev)   -- doc types, subjects, domains, entities
labels(sha1, facet, value, source, run, created_at)     -- existing labels table generalised to any facet: owner, Claude
claude_ledger(org, run, sha1, derivative, bytes, tokens, consent_rev, at)          -- every derivative Claude saw
```

### 9.2 Keys and invalidation

- **Content key.** `(sha1, extractor@version)`. A moved or copied file re-uses everything. A new extractor version
  recomputes lazily, the next time the item is in scope, so nothing is invalidated in bulk.
- **Path key.** `files` already trusts a SHA-1 only while size and mtime match (CIFS is re-statted before
  applying).
- **Profile-dependent meaning.** Entities, domains and people are stored as raw mentions per content plus the
  profile's mapping. A profile revision re-maps in milliseconds, without re-reading.
- **Claude-derived values.** These are labels and verdicts, keyed by `(sha1, facet, prompt@ver, vocab@rev)`. They
  are re-used across organizations and revisions while the vocabulary term still exists. When the owner renames a
  term, the label follows it. When a term is split, only items with that label are re-reviewed.
- **Owner values.** Owner corrections are labels with source `owner`. They always win, and they train the heads.

### 9.3 Refresh

- **On index change** (the crawl sees new or changed files): hash, then Tier 0–2 under the existing job queue,
  resumable and paused while autoupdate runs at 02:00 and the crawl runs at 03:30.
- **Nightly enrichment** under a time and GPU budget: OCR and VLM for new candidates. Ollama's `/api/ps` is checked
  first (existing rule).
- **Claude passes** run only inside an organization (or on the owner's request), never as a background crawl over
  all disks.
- **Sizes.**
  - About 2.3 KB per photo for the vector (existing) plus ~0.5 KB of attributes.
  - Up to ~6 KB per document for P1 text.
  - Extracted text is stored compressed, and can be dropped and recomputed. Setting `attrs.text_retention` to
    `off` keeps only mentions and features.
