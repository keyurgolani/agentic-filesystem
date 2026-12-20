# Bucketization: the decision tree and the multi-level composer

Placement happens in two steps, and they are kept apart on purpose:

1. **Classify each item into facets:** *what it is* (its family, form, subject, document type, entity, person,
   period, event, project) from its attributes (ATTRIBUTES.md). This step is per item. Local models and rules do
   it, and Claude reviews it.
2. **Compose a path from the facets:** *where it goes*, from a **structure recipe** chosen for this library: which
   facets become folder levels, in what order, with what limits and names. This step is per library. Claude
   proposes the recipe, the owner chooses, and a deterministic compiler applies it.

Changing the structure never needs a re-classification, and fixing a classification never changes the
structure. Revise notes are routed to whichever step they are about.

```mermaid
flowchart LR
  A[Attributes per item] --> B[Decision tree: facets per item]
  B --> C{Confidence band}
  C -->|auto or assume| D[Facet tuple]
  C -->|review| E[Claude reviews a batch] --> D
  C -->|ask| F[Clarify question] --> D
  C -->|leave| G[Stays where it is]
  P[Library profile + chosen recipe] --> H[Composer]
  D --> H --> I[Proposed path + reason]
  I --> J[Proposal tree, validator, plan]
```

---

## 1. The ordered questions

Every item passes these in order, and the first that applies decides the treatment. Q0–Q5 are about safety and
housekeeping. They come first, so meaning is only ever worked out for items that may move.

```mermaid
flowchart TD
  Q0{Q0 Protected or secret?} -->|yes| L0[Leave alone. Content never read]
  Q0 -->|no| Q1{Q1 Owned by another app or integration?}
  Q1 -->|yes| L1[Leave alone. Say which app]
  Q1 -->|no| Q2{Q2 Inside a unit?}
  Q2 -->|yes| U[Keep whole. The unit is placed as one item]
  Q2 -->|no| Q3{Q3 Junk, temp or incomplete?}
  Q3 -->|yes| R3[Offer the Recycle Bin]
  Q3 -->|no| Q4{Q4 Exact or near copy?}
  Q4 -->|yes| R4[Keeper rule. Others to the Recycle Bin]
  Q4 -->|no| Q5{Q5 Version or series member?}
  Q5 -->|yes| R5[Newest keeps the name. Older to _versions]
  Q5 -->|no| Q6{Q6 Which family?}
  Q6 -->|image| IMG[Image branch, section 2]
  Q6 -->|document| DOC[Document branch, section 3]
  Q6 -->|audio or video| MED[Media branch, section 4]
  Q6 -->|code, software, archive, e-book, data| OTH[Other branches, section 4]
  IMG --> Q7
  DOC --> Q7
  MED --> Q7
  OTH --> Q7
  Q7{Q7 Part of a project or event?} -->|yes| PJ[Attach project or event facet]
  Q7 -->|no| Q8
  PJ --> Q8{Q8 Is it active or reference?}
  Q8 --> FT[Facet tuple + confidence per facet]
```

| # | Question | Attributes read | Outcome | Unsure → |
|---|---|---|---|---|
| Q0 | Protected or secret? | `protected` | Leave alone; never read; listed by name only | always treated as yes when unsure |
| Q1 | Owned by another app (Plex, the *arr apps, Immich, Paperless, Syncthing caveat, a seeding torrent)? | integration facts | Leave alone (Syncthing: allowed, but asks) | ask the owner (Q28 rule: found → confirmed) |
| Q2 | Is it, or is it inside, a unit (git repo, project, Lightroom catalog, `.photoslibrary`, Calibre, an album, a season, a vault, a backup repository, a professional shoot)? | `is_unit`, `unit_root` | The unit is placed whole as one item (§4 *Units*); nothing inside is classified | a Clarify question ("Is this one project?") |
| Q3 | Junk (system files, `.part`, `__MACOSX`), an empty folder, or a rebuildable cache? | name rules (existing) | Recycle offer (caches off by default) | leave |
| Q4 | A copy (same SHA-1, strict pHash) or a screenshot copy of a photo the library has (`copy_of`)? | dupes, `copy_of` | Keeper rule; extras to the Recycle Bin; a screenshot copy is offered, never automatic | the keeper question (F5) |
| Q5 | A version (`x (1)`, `final`, sync-conflict) or a series member (`part 2`, `S01E02`)? | version family + content similarity | The versions card (existing); a series stays together | the F6 question |
| Q6 | Which family (image, document, media, software, code, archive, e-book, data, other)? | MIME, form, subject | Go to the branch | `other` → leave |
| Q7 | Part of a project (a time window plus entity and keyword match with a profile project) or an event (time inside an event window)? | `project`, `event` | Adds a facet; the recipe decides if it becomes a level | assume none |
| Q8 | Active or reference? (PARA, recent pile) | `status`, mtimes | Very recent items in an intake folder stay in its *Recent* area | assume filed |

---

## 2. The image branch: form, then what it shows, then where

### 2.1 The safeguards

The screenshots mistake happened because one weak signal, a phone-sized PNG with no camera fields, both
*identified the form* and *chose the destination*. These rules make that class of mistake structurally
impossible:

| # | Safeguard | Mechanism |
|---|---|---|
| S1 | **Form never places an item.** | `capture_form` extractors can't write `subject`. The composer reads only `subject`, `doc_type`, `event` and the other meaning facets, so a destination folder can't be chosen from form alone. |
| S2 | **"Screenshots" means screen content, not "captured from a screen".** | The Screenshots bucket accepts only `subject ∈ screen.{chat, social, web, app_ui, map, code, shopping, video_frame}`. A screenshot whose `screen_shows` is a photo, a document or a forward goes where that content goes. |
| S3 | **Content evidence is required to move a photo-like image.** | Every destination needs a subject value from a content extractor (embedding head, OCR text, VLM, Claude) above its precision threshold. Filename, size and metadata rules can only *raise or lower* that confidence, by at most ±0.15. |
| S4 | **Disagreement goes to review, never to the rule.** | When the form rule's implied subject (a screenshot suggests screen content) and the content model disagree with a margin under 0.3, the item goes to the **Claude review** band (§5). |
| S5 | **Moving out of an owner-made folder needs two independent signals.** | For example, the head plus OCR, or the head plus Claude, and +0.05 on the threshold. The owner's own folder is evidence too. |
| S6 | **Regression gate.** | The labelled set (EVAL.md §2) runs on every change to the image classifiers, and a drop in recall for people, forwards or documents blocks the release. |

### 2.2 The image sub-tree

```mermaid
flowchart TD
  I[Image] --> F{Capture form}
  F -->|screenshot or screen recording| S{What does the screen show?}
  F -->|camera photo| C{What does it show?}
  F -->|scan| SC{What was scanned?}
  F -->|chat received or web saved| W{What does it show?}
  F -->|graphic| G[Art and design: wallpapers, icons, renders]
  S -->|a photo| SP[Treat as that photo: event or Everyday, marked screenshot copy]
  S -->|document, receipt, ticket, boarding pass| SD[Document branch with OCR text]
  S -->|forward, meme, news clipping, notice| SF[Forwards]
  S -->|map or directions| SM[With the trip if inside an event window, else Screenshots]
  S -->|chat, social, web page, app UI, code| SS[Screenshots, by year]
  S -->|shopping or product| ST[Things, or with the project it belongs to]
  C -->|people, scene, food, pets, things| CM[Moments: event, otherwise Everyday]
  C -->|document or receipt photographed| CD[Document branch: photo of a document]
  C -->|a printed photo or album page| CP[Family archive scans, or with its event if dated]
  SC -->|photo print| CP
  SC -->|document| CD
  W -->|people or scene| CM
  W -->|forward or meme| SF
  W -->|document| CD
```

### 2.3 Form × subject: what happens

| Form ↓ / shows → | People, moments | Document or receipt | Forward, meme, notice | Screen content (chat, UI, web) | Map |
|---|---|---|---|---|---|
| **Camera photo** | Event or Everyday (photos recipe) | **Photo of a document** → documents recipe, tagged `document_photo`; optional "send to Paperless" | Forwards (rare: a photo of a poster) | n/a | n/a |
| **Screenshot** | **Screenshot of a photo** → goes with photos (the default the owner can change once); `copy_of` marks a copy of an existing photo for the duplicates view | Documents recipe (a ticket, a receipt, a statement page); the OCR text gives type and entity | Forwards | Screenshots/YYYY | With the trip if inside one, else Screenshots |
| **Chat received** | Event or Everyday (someone shared a family photo); keeps `provenance=chat` | Documents | **Forwards** (the most common case) | Screenshots | Trip |
| **Scan** | Family archive (prints) by decade or person | Documents (the scanner is just form) | n/a | n/a | n/a |
| **Web saved** | Inspiration or Things (wallpapers go to Art) | Documents (a downloaded form) | Forwards | Screenshots | n/a |

**Two explicit cases:**

- **A screenshot of a family photo** (66 of the 476 in the labelled set).
  1. Form is `screenshot` (PNG, phone size). Q4 may find `copy_of` = an original photo in the library.
  2. If there is a `copy_of`, the item joins that photo's duplicate group. The keeper rule prefers the original,
     and the screenshot is offered for the Recycle Bin with the label "a screenshot of a photo you have".
  3. If there is none, the inner crop's embedding is scored by the subject head. `moment.people` above its
     threshold places it like a photo: in its event when its time falls inside one, otherwise Everyday/YYYY/People.
  4. If the margin is low, Claude reviews the item on a contact sheet. The sheet shows the whole capture, and
     Claude answers "a photo of three people at a dinner table, shown in a chat app".
  5. One Clarify question sets the library's policy once, as a rule ("Screenshots of photos: with the photos, or
     keep in Screenshots?"), defaulting to "with the photos".
- **A photo of a document** (39 of the 476).
  1. Form is `camera`. The subject head says `document.*`, and OCR text density is high.
  2. It enters the document branch with `document_photo=true`. The doc type comes from the OCR text ("Statement
     period", "Total due"), and the entity and period come from mentions.
  3. It is filed by the documents recipe. A camera photo is never filed under Photos/Everyday just because a phone
     took it.
  4. The photo is **sensitive** when the type is an ID, an account or a medical record (ATTRIBUTES.md §8). Claude then
     sees only its type and a redacted text snippet, never the image.

---

## 3. The document branch

```mermaid
flowchart TD
  D[Document text + layout + metadata] --> T{Doc type?}
  T -->|rule hit: Form W-2, 1099, Statement period| T1[Type from rule, conf 0.97]
  T -->|no rule| T2[Head on text embedding + TF-IDF]
  T2 -->|below threshold| T3[Claude review: snippet + metadata]
  T1 --> E{Which entity?}
  T2 --> E
  T3 --> E
  E -->|alias table hit| E1[Canonical entity]
  E -->|new mention| E2[Candidate entity: Claude merges or names]
  E1 --> P{About whom?}
  E2 --> P
  P -->|holder, patient, student, employee| P1[Subject person from the profile]
  P -->|none| P2[The household or the owner]
  P1 --> DM{Domain}
  P2 --> DM
  DM --> PR{Period}
  PR -->|tax form| PR1[Tax year]
  PR -->|statement| PR2[Statement period end, month]
  PR -->|policy, lease| PR3[Policy or lease term]
  PR -->|school| PR4[School year]
  PR -->|other| PR5[Document date, else mtime as low confidence]
  PR1 --> J{Part of a project or trip?}
  PR2 --> J
  PR3 --> J
  PR4 --> J
  PR5 --> J
  J --> FT[Facets: domain, entity, person, type, period, project]
```

| Doc type (examples) | Default domain | Period kind | Typical recipe levels (§6) | Sensitivity |
|---|---|---|---|---|
| W-2, 1099, 1098, Form 16, tax return | Finance → Taxes | tax year | Finance/Taxes/<tax year> | personal (identifiers redacted) |
| Bank, card or brokerage statement | Finance → Banking or Investments | statement month | Finance/Banking/<Bank>/<year> | financial account |
| Payslip, offer letter, employment verification | Work (or Finance → Income) | pay date | Work/<Employer>/Payslips/<year> | personal |
| Invoice or receipt (personal) | the domain of the thing bought (Home, Vehicles) or Finance → Receipts | purchase date | Home/<Thing>/ or Finance/Receipts/<year> | personal |
| Invoice (business, many clients) | Work → Clients | issue date | Clients/<Client>/Invoices/<year> | personal |
| Insurance policy or card | Home, Vehicles or Health → Insurance | policy term | <Domain>/Insurance/<Insurer>/ | personal |
| Lab report, prescription, EOB | Health | visit date | Family/<Person>/Medical/<year> or Health/<Person>/ | medical |
| Passport, visa, ID, certificates | Identity & legal | issue date, kept permanently | Family/<Person>/Identity/ | identity |
| Lease, deed, contract | Home or Legal | term | Home/<Address>/ or Legal/<Matter>/ | legal |
| Manual, warranty | Home → Manuals (or with the thing) | purchase date | Home/Manuals/<Brand>/ | none |
| Report card, transcript, homework | Education | school year | Family/<Child>/School/<2024–25 Grade 5>/ | children's records |
| Course notes, slides, papers (the owner's studies) | Education → Studies | term | Studies/<Term or Course>/ (often a unit) | none |
| Article, e-book, paper | Reference | n/a | Library/<Subject>/ | none |

**Rules that need care:**
- **Tax forms file under the tax year.** A W-2 issued in January 2024 belongs to 2023.
- **Statements file by their period end,** not their PDF creation date.
- **Receipts for a big purchase follow the thing,** when the profile knows it (a car, an appliance, a house).
  Otherwise they go by year.
- **Entity names are canonical short names** from the alias table: "Chase", not "JPMORGAN CHASE BANK, N.A.". Two
  spellings are merged only by Claude or the owner, never by string similarity alone.
- **A document that names several family members** is filed under the *subject* (the patient, the student, the
  passport holder), not the sender or the payer.

---

## 4. Media, code, software, archives and other

| Family | Decision | Destination (default recipe) | Unsure → |
|---|---|---|---|
| **Units** (git, project, Lightroom, Calibre, `.photoslibrary`, album, season, shoot) | Kind + name + last activity | `Code/<project>`, `Projects/<name>`, `Music/<Artist>/<Album>`, `Shoots/<year>/<date client>`; a backup's units keep their relative path under the source (P11) | leave in place |
| Personal video | Keyframes through the image branch + duration + time | With its event or Everyday (photos recipe), or `Videos/<year>` if the owner keeps videos apart | Claude on a keyframe sheet |
| Screen recording | `screen_shows` from keyframes | Screenshots/<year> or with the project | leave |
| Film, TV, audiobook, music | Library naming rules | Another app's library: protected; otherwise the P10 naming conventions | ask before moving into an app's library |
| Recording (meeting, lecture, voice memo) | Transcript topic + duration + source | Work/<Project or employer>/Recordings/, Studies/<course>/, Notes/Voice memos/<year> | Claude on a redacted transcript excerpt (consent) |
| Installer | Platform + app + age | `Software/<Platform>/<App>`; older than N years → offer the Recycle Bin | leave |
| Archive | Entry list mix; an extracted twin is a duplicate | By its content (a zip of photos goes through the photo flow as a whole) or `Archive/Downloads/<year>` | leave |
| E-book or paper | Title, author, subject | `Library/Books/<Author>/` or `Library/<Subject>/` | Claude names the subject |
| Export bundle (Takeout, WhatsApp export) | Service + date | `Archive/<Service> <YYYY-MM>/` kept whole; optionally "organize what's inside" as a new organization | leave whole |
| Loose code file | Nearest project by imports and names | Next to its project, or `Code/Snippets/<language>/` | leave |
| Data (csv, json) | Schema hints, project match | With its project or `Data/<topic>/` | leave |

---

## 5. Confidence bands and when to ask

Every facet value comes with a calibrated confidence. Heads are calibrated by temperature scaling on held-out
labels (existing). Claude's labels count as agreement evidence, not as probabilities (CLAUDE-ENGINE.md §7). An
item's band is decided by its weakest *placing* facet (the facets the recipe uses as levels).

| Band | Condition (per facet, defaults) | What happens |
|---|---|---|
| **auto** | conf ≥ the facet's 95 %-precision threshold on held-out data, and ≥ 2 sources agree when moving out of an owner folder (S5) | Placed; the reason is shown on hover |
| **assume** | 80–95 % precision zone, low impact | Placed and listed under "What I'm assuming" with Change |
| **review** | below the zone, *or* the sources disagree (S4), *or* high impact (below) | Goes to Claude's review batch (§CLAUDE-ENGINE 2f); Claude's verdict plus the head → auto or ask |
| **ask** | Claude is unsure too, *or* the decision is a policy (one answer covers many items), *or* it names a person or entity for the first time | Clarify question with evidence; the answer becomes a rule |
| **leave** | nothing usable, or impact too small to ask about | Stays where it is; counted under "Left in place" |

**High impact** (always reviewed, whatever the confidence):
- moving an item out of a folder the owner made;
- anything that would put an item into a **sensitive** destination, or take one out of it;
- recycling;
- the first item of a new folder (it defines that folder);
- items whose move would change an event's or entity's folder for more than 20 other items.

**Question selection** keeps the existing formula, `score = log2(1 + items) × uncertainty × risk × novelty ÷
effort`, with at most 7 on the Clarify page. Questions Claude adds carry the evidence it looked at (sheet ids,
snippets).

**Thresholds per facet** (starting points; the eval re-fits them per library):

| Facet | auto | review below | Notes |
|---|---|---|---|
| subject (images) | p ≥ the 95 %-precision cut (head) | margin < 0.10 or p < cut | rules may shift p by at most ±0.15 (S3) |
| screen_shows | 0.90 | 0.75 | OCR words are strong evidence (`Boarding`, `Total`) |
| doc_type | 0.92, or a rule hit (0.97) | 0.80 | rule patterns are validated on the eval set |
| entity | an alias-table exact hit | any new mention | new entities are always confirmed once |
| subject_person | an owner rule, or an unambiguous role + name | always on first sight | people are never guessed silently |
| period | a rule (tax year, statement period) 0.95 | conflicting dates | mtime-only dates are low (0.4) |
| event | the events engine (existing thresholds) | naming confidence < 0.85 | naming questions exist (P2) |

---

## 6. Multi-level composition

### 6.1 The structure recipe

A recipe is data, shared by the photo compiler (`photo_structure.compile`, generalised) and the files compiler:

```json
{
  "recipe": "household-v1",
  "families": {
    "documents": {"levels": [
      {"facet": "domain"},
      {"facet": "entity", "min_group": 3, "otherwise": null},
      {"facet": "period", "granularity": "year", "only_if_over": 25}],
      "name_style": {"date": "YYYY", "case": "Title"}},
    "photos": {"levels": [
      {"facet": "fixed", "name": "Photos"},
      {"facet": "event", "group": "Events", "by_year": true, "otherwise": "Everyday"},
      {"facet": "content", "threshold": 60}],
      "options": {"name_format": "date_place", "max_folder": 500, "small_to_other": 10}},
    "code":     {"levels": [{"facet": "fixed", "name": "Code"}, {"facet": "unit"}]},
    "software": {"levels": [{"facet": "fixed", "name": "Software"}, {"facet": "platform"}]},
    "archive":  {"levels": [{"facet": "fixed", "name": "Archive"}, {"facet": "provenance"}]}
  },
  "top": "family",
  "limits": {"max_depth": 4, "top_breadth": [3, 12], "split_over": 25, "min_folder": 3},
  "existing": {"mode": "extend", "anchors": ["Taxes", "Medical"]}
}
```

- `top` chooses the first split: by **family** (Photos, Documents, Code…) for mixed scopes such as a laptop
  backup, or **none** for a single-family scope such as a photo folder.
- Each family has its own levels, so photos can be time-first while documents are entity-first. This is the
  combination that RESEARCH.md §6 says real libraries have.
- `only_if_over` and `split_over` make levels **adaptive**: a level appears only where a node is too big.

### 6.2 Choosing the top level for this library (pattern detection)

```mermaid
flowchart TD
  S[Scope statistics + profile] --> M{Mixed families?}
  M -->|one family over 85 percent| ONE[Top = that family's pattern]
  M -->|mixed| FAM[Top = families, then each family's pattern]
  ONE --> X{Existing structure scores well?}
  FAM --> X
  X -->|keep score over 0.6| K[Extend the owner's structure: anchors + loose files only]
  X -->|no| SC[Score the 15 patterns per family]
  SC --> CL[Claude reviews the top 3 with samples, writes why]
  CL --> ALT[Proposal: recipe + 2 alternatives with sample trees]
```

**Pattern scores** are computed by rules from the profile and attribute statistics. Claude then checks the top
three against the samples it has seen and explains them.

| Pattern | Score (0–1) from | Typical family |
|---|---|---|
| P1 Chronological | share with trustworthy dates × (1 − share in events) | photos, scans |
| P2 Event first | share in events (≥ 0.4 → the default, decision 4) | photos |
| P3 Life domains | document share × the number of domains with ≥ 5 items ÷ 6 | documents |
| P4 Entity first | the share of documents covered by the top 30 entities | documents |
| P5 Person first | the share of documents with a subject person, given ≥ 3 people | documents, family |
| P6 PARA | existing PARA names, + project folders with end dates | mixed |
| P7 Johnny.Decimal | the share of folders matching JD names (≥ 0.5 → keep exactly) | mixed |
| P8 A–Z reference | many shallow topic folders, few files each | documents |
| P9 Project or unit | the share of bytes inside units | code, studies |
| P10 Media type | the share with media tags or library names | media |
| P11 Provenance | sibling overlap, device or service names, `Users/<name>` subtrees | backups |
| P12 Client and shoot | RAW + exports + dedicated cameras | photos (pro) |
| P13 Workflow stage | the share younger than 30 days, intake folder names | Downloads, Desktop |
| P14 Topic library | e-books and papers with metadata, no personal entities | reference |
| P15 Family archive | scans of prints, approximate dates, surnames | old photos |

### 6.3 Ordering the facets

The rules below are applied in order. The compiler reports the result, and Claude explains it.

1. **The owner's existing order wins** when it is consistent: a folder level whose names map onto one facet with
   purity ≥ 0.7 (§6.6).
2. **Recall cue first.** Use the facet people remember first for that content:
   - photos: time and occasion;
   - documents: who or what it's about (entity, person or domain);
   - code: the project;
   - media: the artist or show;
   - backups: where it came from.
   (Boardman and Sasse: project, person, place. Bergman: navigation by recall.)
3. **Stable above growing.** Facets with a fixed set of values (domains, family members) go above facets that grow
   forever (years). A new year is then added deep, without restructuring, as the family-archive practice says.
4. **Concrete before abstract, time last, for documents.** Ranganathan's PMEST: entity, then type, then activity,
   then place, then time.
5. **A facet earns a level only if it splits well.** At each node choose the next facet by information gain,
   subject to producing 3–12 children (or ≤ 30 for year and entity levels, which people scan alphabetically or by
   time). A facet that yields one child, or more children than items, is skipped there.
6. **Same facet, same depth.** Within one family, a facet sits at the same level everywhere, so siblings look
   alike. Adaptive levels (`only_if_over`) may be *absent* in small nodes, but never move to another depth.

**Defaults per family** (when the owner has no structure):

| Family | Levels (top → bottom) | Example |
|---|---|---|
| Photos (family) | Events or Everyday → Year → Event → (content, if > 60) | `Photos/Events/2024/2024-07 Lake Tahoe/` |
| Photos (pro) | Shoots → Year → `YYYY-MM-DD Client` (unit) | `Shoots/2026/2026-05-01 Rivera wedding/` |
| Old prints | Family archive → Branch → Decade → (event) | `Family archive/Rivera side/1960s/` |
| Household documents | Domain → Entity or Person → (Year if > 25) | `Documents/Finance/Chase/2024/` |
| Family records | Family → Person → Domain | `Documents/Family/Maya/School/2024–25 Grade 5/` |
| Work documents | Work → Employer or Client → (Matter) → Type | `Work/Acme/Payslips/2022/` |
| Studies | Studies → Term or Course (unit) | `Studies/2014 Fall – Algorithms/` |
| Code | Code → Project (unit) | `Code/<project>/` |
| Software | Software → Platform | `Software/macOS/` |
| Media (not app-owned) | Media type → Artist, Show or Author → Album, Season or Title | `Music/<Artist>/<Album>/` |
| Reference | Library → Subject | `Library/Machine learning/` |
| Backups and exports | Archive → Source (date) → preserved tree | `Archive/Old laptop (2019)/…` |
| Screen content | Screenshots → Year | `Screenshots/2023/` |
| Forwards | Forwards & memes → Year (only if > 200) | `Forwards & memes/` |

### 6.4 Depth and breadth limits

| Limit | Default | Why |
|---|---|---|
| Depth below the organized root | ≤ 4, aim ≤ 3 (a unit counts as one level; its inside isn't counted) | Bergman: mean 2.86, 82 % ≤ 4; the 1-file-per-folder consolidation is what deep trees become |
| Top-level breadth | 3–12 folders | Miller's 8 × 8, Johnny.Decimal's 10; fewer than 3 means the level adds nothing |
| Breadth per folder (subfolders) | ≤ 12 by meaning, ≤ 30 for year and entity lists | scannable lists, alphabetical or chronological |
| Files per document folder | split by period when > 25 | Bergman's "up to 21", with slack so there is no one-year folder of 3 files |
| Files per photo folder | events up to 500; split by day or content above (existing `max_folder`) | thumbnails make big photo folders browsable |
| Minimum folder size | documents 3, photos 10 (existing `small_to_other`) | otherwise items stay at the parent level; no "Misc" unless the owner asks |
| Single-child chains | collapsed (`A/B/C/file` with one child each → `A/file` named by the deepest meaningful level) | wrappers (existing) |
| Loose items at a level | allowed, at most 25 | better than a "Misc" folder |

**Adaptive build** (the compiler, per family):

```
place each item's facet tuple into a trie by the recipe's levels
for each node, bottom-up:
    if node.files > split_over and the next adaptive facet splits it into 2..30 groups: add that level here
    if node has 1 child and no files: collapse it into the child
    if node.files < min_folder and node is not an anchor, an entity or a year: move its items up one level
enforce max_depth by dropping the lowest-information adaptive level where it is exceeded
check same-facet-same-depth; report violations as warnings (existing warnings())
```

### 6.5 Naming rules

| Thing | Rule | Example |
|---|---|---|
| Year | `YYYY` | `2024` |
| Month | `YYYY-MM` (sorts), with the month name when the owner uses names | `2024-07` or `2024-07 July` |
| Event | `YYYY-MM Place or occasion` (default, sortable) or `Place · Mon YYYY` (existing option) | `2024-07 Lake Tahoe` |
| Dated shoot or matter | `YYYY-MM-DD Client Subject` | `2026-05-01 Rivera wedding` |
| Tax year | `YYYY`, under Taxes; never the filing date | `Taxes/2023/` |
| School year | `YYYY–YY Grade or level` | `2024–25 Grade 5` |
| Entity | the canonical short name from the profile | `Chase`, `Kaiser`, `Acme` |
| Person | as the owner calls them (an answer, not a guess) | `Dad`, `Maya` |
| Domain | the owner's word if one exists (`Money` instead of `Finance`) | `Finance` |
| Characters | NFC; no `\ / : * ? " < > |`; no trailing dot or space; ≤ 80 per segment; case-insensitive collision check (SMB) | existing paths rules |
| Case and separators | follow the library's majority (detected): Title Case, spaces vs `_` vs `-` | |
| Johnny.Decimal | numbers kept and extended (`12.05`) when the library uses it | `12 House/12.05 Solar` |
| File renames | off by default; offered per type with a template (`2024-03 Statement – Chase.pdf`); never for photos, units or app-owned files | |

### 6.6 Respecting and extending what the owner already has

1. **Read the conventions** (the profile's `conventions`):
   - existing top-level names and their facets;
   - date formats;
   - case and separators;
   - number prefixes;
   - language;
   - how deep the owner's own folders go.
2. **Map existing folders to facets.** For each owner-made folder, compute the purity of its items on each facet. A
   folder becomes an **anchor** when it scores ≥ 0.7 on one value: `Taxes` holds 90 % `doc_type ∈ tax`, so
   `Taxes` is the folder for that value. Its name joins the vocabulary as an alias, which is how "Finance" becomes
   "Money" in this library.
3. **Extend, don't replace:**
   - Loose items go to anchors first (existing "loose files go to existing folders first").
   - New levels are added *below* anchors (`Taxes/2023/`), and new top-level folders only for facet values no
     anchor covers.
4. **"Keep my folders" scores the whole tree** as the mean anchor purity weighted by items. Above 0.6, the default
   proposal only files loose items, cleans duplicates, junk and versions, and adds missing year levels.
5. **No silent renames or merges of owner folders.**
   - Renaming, merging or splitting an owner folder is always a question, with the evidence ("`Docs` and
     `Documents` hold the same kinds of files: merge into `Documents`?").
   - Moving an item *out* of an owner folder is high impact (§5): it is reviewed and needs two signals.
6. **Johnny.Decimal, PARA and other systems are preserved exactly.** When the owner uses one, the recipe *is* that
   system, and new items get the next free number or the right PARA bucket.

```mermaid
flowchart LR
  O[Owner folders] --> AP{Purity on one facet value at least 0.7?}
  AP -->|yes| AN[Anchor: target for that value, name joins the vocabulary]
  AP -->|no, but has items| MX[Mixed owner folder: items may leave only with review]
  AN --> EX[Extend: add levels below, file loose items in]
  MX --> Q[Question when many items would leave]
  EX --> PR[Proposal]
  Q --> PR
```

---

## 7. Worked examples (synthetic)

| Item | Path through the tree | Result and reason line |
|---|---|---|
| `IMG_2418.PNG` in `Phone/Screenshots/`: a screenshot of a WhatsApp image showing grandparents at a table | Q0–Q5 no; image; form screenshot (phone-size PNG); screen_shows photo (inner crop → `moment.people` 0.91, OCR finds chat UI words); no `copy_of`; time 2023-12-25 falls inside the event "2023-12 Christmas at home" | `Photos/Events/2023/2023-12 Christmas at home/`, marked screenshot copy. Reason: "A screenshot, but it shows a family photo (people at a table); taken during this event." |
| `IMG_5530.JPG`: a camera photo of a bank letter | image; form camera; subject document (0.88) + OCR density 0.41; doc type letter → bank letter; entity `Chase` (alias); period 2024-03; sensitivity financial account | `Documents/Finance/Chase/2024/`. Claude saw only "bank letter, Chase, Mar 2024" with the account number redacted. Reason: "A photo of a letter from Chase (Mar 2024)." |
| `W2_2023.pdf` in Downloads | document; rule `Form W-2` → tax form 0.97; employer `Acme` from box c; tax year 2023 (issued Jan 2024) | `Documents/Finance/Taxes/2023/`. Reason: "A 2023 W-2 from Acme; filed by tax year." |
| `payslip-07.pdf`, with 23 siblings from the same employer | head → payslip 0.95; entity Acme; > 25 items under Acme | `Documents/Work/Acme/Payslips/2022/`. Reason: "24 payslips from Acme, 2021–2022." |
| `Users/<name>/PersonalProjects/tasks-app/` in an old-laptop backup | Q2 unit (package.json + .git); provenance `Old laptop (2019)` | `Archive/Old laptop (2019)/` keeps its relative path, or `Code/tasks-app/` when the owner chooses "Pull projects out of backups" (a policy question) |
| `IMG-20220114-WA0007.jpg`: a "Happy Makar Sankranti" greeting | image; form chat_received; subject forward.greeting 0.97 | `Forwards & memes/`. Offered for the Recycle Bin only if the owner enables the junk-forwards sweep. |
| `scan0003.jpg`: a sepia print of a wedding, with no EXIF | form scan; subject print + moment.people; period "1980s" (Claude estimate, low); branch from the folder the owner named | `Family archive/Okafor side/1980s/`, with a question naming the wedding (evidence: 14 scans in the same batch) |
