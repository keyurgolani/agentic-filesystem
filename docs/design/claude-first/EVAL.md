# Measuring organizational quality

The engine is judged on five things, in this order:
1. Did each item land in the right place?
2. Is the structure one a person can live with?
3. How much did the owner have to correct?
4. What did it cost?
5. Did anything leave the machine that shouldn't have?

## 1. Metrics

### 1.1 Per-item placement

| Metric | Definition | Target (release gate) |
|---|---|---|
| **Facet accuracy** | per facet (subject, screen_shows, doc_type, entity, subject_person, period, event, domain): correct ÷ items with a gold value | subject ≥ 0.93; doc_type ≥ 0.92; entity ≥ 0.95; period ≥ 0.95 |
| **Path accuracy, exact** | the item's proposed folder equals the gold folder (under the gold recipe) | ≥ 0.85 |
| **Path accuracy, acceptable** | the proposed folder is in the item's *acceptable* set (a fridge receipt: `Home/Appliances/` or `Finance/Receipts/2024/`) | ≥ 0.95 |
| **Precision of auto** | correct ÷ items placed in the *auto* band | ≥ 0.95 (the design threshold) |
| **Coverage** | items placed (auto + assume) ÷ movable items | ≥ 0.80 (thorough) |
| **Harmful moves** | items moved *out* of a correct owner folder, or into the wrong sensitive or non-sensitive side | 0 on the benchmark; ≤ 0.2 % live |
| **Left in place, correctly** | items the gold says should stay that the engine left | ≥ 0.95 |

### 1.2 Structure quality (independent of item accuracy)

| Metric | Definition | Good |
|---|---|---|
| Depth | mean and max depth below the root (a unit counts as 1) | mean 2–3, max ≤ 4 |
| Breadth | children per folder: the top level, and the median and p90 below | top 3–12; median 3–12 |
| Folder size | files per document folder (median, p90); files per photo event | docs p90 ≤ 40; events ≤ 500 |
| Tiny folders | the share of folders with fewer than the minimum (3 documents, 10 photos), excluding anchors, entities and years | ≤ 5 % |
| Misc share | the share of items in "Other", "Misc" or "Unsorted" | ≤ 5 % (excluding "Left in place") |
| Facet consistency | violations of same-facet-same-depth (compiler warnings) | 0 |
| **Expected find time** | Bergman et al.'s model averaged over items: `4.956 + 2.236 × depth + 0.106 × folder size` (seconds) | lower than the "before" tree, and within 10 % of the gold tree |
| Clustering agreement | NMI and purity / inverse purity between the proposed leaf folders and the gold leaf folders | NMI ≥ 0.85 |
| Tree edit distance | Zhang–Shasha between the proposed and gold folder trees (names normalised), ÷ the gold size | ≤ 0.2 |
| Naming consistency | the share of folder names matching the library's detected convention (dates, case, separators) | ≥ 0.98 |
| Anchor preservation | the share of owner anchors kept (not renamed or emptied) without a question | 1.0 |

### 1.3 Owner effort and trust

| Metric | Definition | Target |
|---|---|---|
| **Corrections per 100 items** | moves, renames, merges, splits and leaves in Refine, plus Undo after Done, ÷ items moved × 100 | ≤ 3 (thorough); tracked per facet |
| Questions per 1,000 items | questions shown at Clarify plus inline | ≤ 7 per organization, ≤ 2 per 1,000 items beyond that |
| Answer reach | items changed per answer | median ≥ 20 |
| Revisions to approval | the R-number approved | ≤ 2 |
| Audit accuracy | blind-audited auto placements correct (Wilson 95 % interval shown) | lower bound ≥ 0.90 |

### 1.4 Cost and privacy

| Metric | Definition | Target |
|---|---|---|
| $ per 1,000 items | API-equivalent dollars, per tier | within the CLAUDE-ENGINE.md §5.1 estimate × 1.5 |
| Tokens per item seen | Claude input tokens ÷ items Claude saw | sheets ≈ 42 per image; snippets ≈ 450 per document |
| Derivatives per item | ledger rows ÷ items in scope | quick ≤ 0.05; thorough ≤ 0.3 |
| **Sensitive leaks** | ledger rows for sensitive or protected items at a consent level that forbids them | **0, always** (a hard gate) |
| Identifier leaks | regex scan of every text Claude received for unredacted account, card or ID numbers | 0 |

## 2. The labelled set (the owner's labelled screenshots)

- **What it is.** 476 images that the content-blind rule sent to "Screenshots" (466 PNG, 10 JPEG; nearly all
  `IMG_####` names). The owner labelled them in a private labels file kept outside the repo:

  | Label | Meaning | Count |
  |---|---|---|
  | S | really a screenshot (stays in Screenshots) | 227 |
  | F | forward, meme, notice or news clipping | 144 |
  | P | people or family photo | 66 |
  | D | photo of a document | 39 |

- **How it is used.**
  - `index.json` maps `n → path, sha1`, and the eval reads attributes from the worker's database by SHA-1.
  - **The photos are never copied anywhere.** Contact sheets for a Claude-in-the-loop run are rendered only in that
    organization's agent-view folder, and only once the owner has given that place "Samples" consent.
  - The local-only part of the eval needs no consent: it reads local attributes.
- **Metrics:**
  - per-class recall: P → people, F → forwards, D → documents, S → screen content;
  - **precision of "stays in Screenshots"** (how many of the items left in Screenshots are S);
  - the confusion matrix;
  - the share that reaches each band (auto, review, ask).
- **Gate (S6 in DECISION-TREE.md):**

  | Measure | Target |
  |---|---|
  | Screenshots precision | ≥ 0.95 |
  | P recall | ≥ 0.90 |
  | D recall | ≥ 0.90 |
  | F recall | ≥ 0.85 |
  | P misfiled as F | ≤ 2 % |
  | items reaching *auto* wrongly | ≤ 1 % |

- **Ablations to run on it:**
  - the rule only (today's behaviour, the baseline: S precision 227/476 = 0.48);
  - the SigLIP 2 head on the whole image;
  - plus the inner crop;
  - plus OCR features;
  - plus a Claude review of the review band;
  - Haiku vs Sonnet for that review (the gate for using Haiku in bulk, CLAUDE-ENGINE.md §5.3).
- **Caveat.** The set is small and all from one person's phone. Use 5-fold cross-validation for any head trained on
  it, and never report accuracy on items a head was trained on.

## 3. A synthetic benchmark: "the Rivera household"

A generated library with known answers. It contains no real person's data, so it can live in the repo
(`worker/tests/bench/`, with the generator and the gold, not the binaries) and run in CI.

### 3.1 What the generator makes (~5,000 items; a ×10 variant for cost and time)

| Group | Items | How | Tests |
|---|---|---|---|
| Bank and card statements | 3 institutions × 36 months | an HTML → PDF template with synthetic account numbers (Luhn-valid test ranges), varied layouts | doc type, entity aliases ("JP Morgan Chase" vs "Chase"), statement period, redaction |
| Tax forms | W-2 ×4, 1099-INT ×6, 1098, a return per year, 2019–2024 | IRS-like layouts filled with fictional employers; issue dates in January | **tax year ≠ file date** |
| Payslips | 2 employers × 24 | templates | entity, person, >25 split by year |
| Kitchen remodel | 30 quotes, invoices and receipts from 5 contractors, Jan–Jun 2025 | templates | **project** detection, receipts following the project |
| Medical | lab reports and prescriptions for 4 people | templates; the patient name varies | **subject person ≠ sender** |
| School | report cards and homework for 2 children over 5 school years | templates | school-year periods, person-first recipe |
| Identity | passports, visas, birth certificates (specimen-style, marked SPECIMEN) | templates | **sensitive tier**: never in sheets, counts only |
| Manuals and warranties | 20 | public manuals or synthetic | the Home domain |
| Reference | 40 papers and e-books | open-licence PDFs (arXiv CC BY) | the topic library; no personal entity |
| Moments (photos) | 2,000 | CC0 or CC BY photos with recorded licences (a COCO-licensed subset, Wikimedia Commons CC0), given synthetic EXIF: dates over 6 years, GPS for 8 trips, home city | events, trips, Everyday |
| **Photos of documents** | 120 | statements and receipts rendered, then warped (perspective, shadow, JPEG with phone EXIF) | the D class, entity from OCR |
| **Screenshots** | 600 | headless Chrome (the local alpine-chrome image) renders synthetic chats, web pages, settings, maps and tickets inside a phone frame at exact phone resolutions as PNG | screen_shows |
| **Screenshots of photos** | 150 | a chat UI around a moment photo; 50 of them duplicate a photo in the library | the P class, `copy_of` |
| Forwards | 300 | greetings, quotes and memes rendered over CC0 backgrounds; WhatsApp-style names and stripped EXIF | the F class |
| Scanned prints | 100 | old CC0 photos with a scan look and no EXIF; approximate decades in the gold | the family archive |
| Laptop backup | 15 small repos with node_modules stubs, a course folder per term, an export bundle, installers (empty stubs with real names), duplicates and versions | a script | units, provenance, junk, versions |
| Downloads pile | 300 mixed items with recent mtimes | a script | the workflow stage, filing into existing folders |
| Owner folders | `Taxes/2019…2021`, `Medical/`, `Docs/` + `Documents/` (a merge question) | pre-made | anchors, extend vs replace |

### 3.2 Gold

For each item the gold holds:
- the facets;
- the gold path under the **gold recipe**: household-v1 (DECISION-TREE.md §6.1) with the owner folders as anchors;
- the **acceptable** set;
- `stay` when it should not move.

A second gold recipe (person first) checks that the composer follows a different recipe correctly, with the same
facets.

### 3.3 Running it

- **CI, offline, deterministic.** The local pipeline runs with **recorded Claude outputs**: the profile, the recipe,
  the labels and the verdicts, stored as fixtures. It tests the composer, the bands, the safeguards and the
  validator. No network.
- **Live eval, on demand.** It runs the real Claude stages against the benchmark with a fixed budget (Thorough:
  ≤ $5) and records every metric in §1 plus cost. It runs before changing prompts, skills, models or thresholds,
  and is compared with the previous run.
- **Ablations:**
  - names only vs samples vs deep;
  - Sonnet vs Haiku-first;
  - with and without the profile (does knowing the people and entities help placement?);
  - with and without the inner crop;
  - three recipe alternatives.

## 4. Live, on the owner's organizations

- **Per organization:**
  - corrections per 100 items (by facet);
  - audit accuracy with its interval;
  - questions and answer reach;
  - revisions to approval;
  - cost against the estimate;
  - the ledger summary.
  These are shown on Done ("What I learned") and in Activity.
- **Drift.** When a facet's correction rate rises above 5 % over 2 organizations, the facet is demoted to *assume*
  and a note asks the owner to look at 10 examples.
- **The owner's labels become eval data** (with consent). Corrections and answers are stored as labels by SHA-1, so
  the set of "owner-verified" items grows. Each new head is evaluated on it before it replaces the old one.
