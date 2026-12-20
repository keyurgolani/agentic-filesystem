# The Claude-first organization engine

## 0. What "full strength" means here

A script can sort by extension, date or a filename pattern. A local model can label one photo at a time. Neither
can do what a person helping you sort a lifetime of files does:
- look through a sample;
- notice that this household has three children, banks with two institutions, rents from one landlord, and once
  ran a kitchen remodel;
- see that the owner already files taxes by year;
- design a structure for *this* family;
- ask the four questions that matter;
- then file thousands of items consistently;
- personally check the strange ones;
- and explain every decision.

The engine gives Claude that role.

- **Claude reads, judges and designs.**
  - It builds a **library profile** from samples it actually looks at: images, contact sheets, document snippets,
    code READMEs.
  - It designs a **tailored taxonomy and multi-level structure**, asks high-value questions, labels the training
    sample, reviews hard and high-impact items, explains decisions, and turns feedback into rules.
- **Local models and rules do the bulk.**
  - They extract attributes from everything (ATTRIBUTES.md).
  - They apply Claude's taxonomy at scale, through heads trained on Claude's labels (the TnT-LLM pattern) and through
    Claude's rules.
- **The owner decides policies and approves.** Nothing changes on disk without an approved plan (existing
  invariant).

| Work | Local (worker) | Claude | Owner |
|---|---|---|---|
| Hash, EXIF, embeddings, faces, OCR, text, entities, dates | all items | — | — |
| Understand the library: who, what, which conventions | statistics, clusters | **reads samples, writes the profile** | corrects it |
| Taxonomy and structure | compiles recipes, computes trees and stats | **proposes the recipe + 2 alternatives with reasons** | chooses |
| Questions | impact scores | **picks and phrases them, with evidence** | answers |
| Classify every item | heads, rules, events engine | **labels the training sample** | corrections |
| Hard and high-impact items | bands them | **reviews them by looking** | answers what's left |
| Explanations | reason codes per item | **folder-level narrative, the proposal summary** | — |
| Revise | recompiles | **looks at the items a note is about, edits rules or items** | writes notes |
| Learning | stores rules and labels, retrains heads | **generalises answers into rules** | approves rules |

---

## 1. One organization, end to end

```mermaid
sequenceDiagram
  participant W as Worker (local)
  participant S as Server (organization state)
  participant C as Claude (runner or interactive)
  participant O as Owner (app)
  O->>S: Organize this folder (tier: thorough, consent: samples)
  S->>W: (a) bulk extraction
  W-->>S: attributes, clusters, sampling frame
  S->>C: task: profile
  C->>W: afs sample / afs org sheet / afs read
  C->>S: afs org profile --set (profile.v1)
  S->>C: task: structure
  C->>W: afs org propose-structure (recipe.v1) x2-3
  W-->>C: trees, depth, breadth, unplaced share
  C->>S: recipes + reasons + questions (afs ask)
  S->>C: task: label sample
  C->>S: afs org label (labels.v1)
  S->>W: train heads, place everything, band items
  S->>C: task: review batches 1..k
  C->>S: afs org verdict (verdicts.v1)
  S->>O: Clarify: the questions Claude chose
  O->>S: answers (become rules)
  S->>C: task: narrative
  C->>S: afs org narrative
  S->>O: Proposal R1 (tree, reasons, what I'm assuming)
  O->>S: notes + Revise
  S->>C: task: revise (looks at the noted items)
  C->>S: afs org revise (R2)
  O->>S: Approve (plan sha256) -> applier
```

Each "task" is a row in the organization's **Claude work queue** (§8). Either the background runner or the
owner's interactive session takes it.

---

## 2. The stages

### (a) Local bulk extraction: cheap, over everything

- **What runs:** Tiers 0–3 of ATTRIBUTES.md, using the existing jobs. Photos already get hashes, EXIF, SigLIP 2,
  YuNet, events and duplicates. Files get unit detectors, the folder kinds from `understand.py`, and the suggestion
  generators. New: OCR on candidates, the doc-type head (zero-shot first), GLiNER entities with redaction, the
  sensitivity tier, and the capture form and screen crop.
- **Clustering for sampling:**
  - HDBSCAN on image vectors (SigLIP 2) and document vectors (bge-m3 over name + first 1 KB), per family;
  - time strata (year, plus event windows);
  - folder strata (each owner folder with ≥ 10 items).
- **Output:** the **sampling frame**. Each cluster or stratum gets its size, its medoid, 5–20 diverse members, and
  its local labels with confidence.

### (b) Claude reads representative samples and builds the library profile

**What Claude looks at** (all through `afs`; derivatives only, §6):
1. **A folder map:** the tree down to depth 4 with counts, kind mix, date spans, unit and owner folders, and the
   anchors found by purity. About 5–20 k tokens.
2. **Contact sheets** of images, one per cluster or stratum.
   - Format: 48 tiles of ~190 px on a 1536 × 1024 JPEG (about 2,000 tokens), each tile numbered.
   - Caption under each tile: date, form, folder initial.
   - Sensitive items are left out and replaced by a grey tile marked "sensitive", so Claude knows they exist.
3. **Document snippet cards** for document clusters: type guess, the entity mentions, dates, the first ~1.2 KB of
   redacted text, page count and producer.
4. **Code and project cards:** manifest name, language, README first paragraph, last commit date.
5. **What the owner already said:** rules, earlier answers, other organizations' profiles (people and entities are
   shared across the owner's library).

**What Claude writes:** `profile.v1`, validated by the server. A synthetic example:

```json
{
  "summary": "A family archive: 2009–2024 phone photos, a 2016–2019 laptop backup with code and studies, household papers.",
  "people": [
    {"id": "p1", "label": "Alex (the owner)", "evidence": ["sheet:7#12", "doc:4411 holder"], "source": "owner"},
    {"id": "p2", "label": "Maya", "role": "child", "evidence": ["doc:5120 student", "face:c14"], "source": "claude", "confirm": true}
  ],
  "entities": [
    {"id": "e:chase", "type": "bank", "name": "Chase", "aliases": ["JPMORGAN CHASE BANK, N.A.", "Chase Bank"], "domain": "Finance", "items": 212},
    {"id": "e:acme", "type": "employer", "name": "Acme", "aliases": ["Acme Corp", "ACME INC"], "domain": "Work", "period": "2019–2022"}
  ],
  "domains": {"Finance": 0.34, "Work": 0.21, "Home": 0.12, "Health": 0.08, "Education": 0.15, "Travel": 0.05},
  "projects": [{"id": "pr1", "name": "2025 Kitchen remodel", "window": ["2025-01", "2025-06"], "keywords": ["cabinet", "contractor"], "entities": ["e:homedepot"]}],
  "events_named": [{"event": "ev:31", "name": "2024-07 Lake Tahoe", "why": "cabin, lake, 3 days, 120 km from home"}],
  "conventions": {"date": "YYYY-MM", "case": "Title", "separator": " ", "existing_top": ["Photos", "Taxes", "Studies"], "jd": false, "para": false},
  "patterns": [{"id": "P2", "family": "photos", "fit": 0.78, "why": "62 % of photos sit in 41 trips and occasions"},
               {"id": "P3", "family": "documents", "fit": 0.71, "why": "statements, payslips and tax forms across 5 domains"},
               {"id": "P11", "family": "archive", "fit": 0.66, "why": "two device backups overlap 40 %"}],
  "sensitive_zones": [{"path": "Documents/Immigration", "why": "visas and passports", "count": 37}],
  "observations": ["Screenshots folder mixes chats, tickets and screenshots of family photos (about half are not screen content)."],
  "open_questions": ["q:people-maya", "q:screens-of-photos", "q:backup-projects"]
}
```

Claude must cite evidence (sheet tile, doc id, cluster) for every person, entity, project and observation. The
server rejects uncited claims. People and entities Claude proposes are marked `confirm: true` until the owner
agrees. They are never used to name folders before then.

### (c) A tailored taxonomy and multi-level structure, with alternatives

- **The loop.** Claude writes `recipe.v1` (DECISION-TREE.md §6.1). `afs org propose-structure` compiles it against
  the real items and returns:
  - the sample tree;
  - depth and breadth statistics;
  - folder-size histograms;
  - the share unplaced;
  - the warnings (`warnings()`: "Month above Event splits 3 trips").
  Claude iterates, usually 2–4 compiles.
- **Vocabulary.** Claude also writes the vocabulary: doc types, subjects, domains and the library's own terms, each
  with a one-line description. The descriptions become prompt ensembles for zero-shot (existing `prompts_for`) and
  seed the heads.
- **Output:** one recommended recipe and two real alternatives, each with:
  - why it fits, citing profile evidence;
  - a sample path;
  - the trade-off ("documents by person first: easier for family records, but Finance splits across 4 people");
  - fit numbers from the compiler.
  These become the Structure tab's scheme cards, which already exist for photos and now cover files too.

### (d) High-value questions, with evidence

Claude chooses questions where one answer changes many placements or names something only the owner knows. It
posts them with `afs ask`, attaching evidence ids (sheet tiles, snippets), a recommendation and the consequence.
The existing score formula ranks them, and Clarify shows at most 7. Synthetic examples:

- "These **38 documents** name **Maya** as the student or patient (report cards, vaccination records). Is Maya
  your daughter? Then I'll keep her records under Family/Maya." [3 snippets]
- "**212 screenshots** show photos of people rather than screens (12 shown). With the photos of the same day, or
  kept in Screenshots?" [sheet]
- "The old-laptop backup has **19 code projects**. Pull them out into Code/, or keep the backup as it was?"
- "`Docs` and `Documents` hold the same kinds of files. Merge them into `Documents`?"
- "Is **'Acme Corp'** the same employer as **'ACME INC'**?" (only when the alias evidence is weak)

### (e) Rules and placement at scale: local models plus Claude's rules

1. **Labels → heads (TnT-LLM).**
   - Claude labels a stratified sample of 500–1,500 images and 200–600 documents, chosen by uncertainty and diversity
     from the clusters, using `afs org label`.
   - The worker trains logistic heads on the SigLIP 2 vectors (subject, screen_shows) and on bge-m3 plus TF-IDF
     (doc_type, domain), regularised towards the zero-shot weights. This is the existing `train_head`, generalised
     to any facet.
   - Heads are calibrated by temperature, and per-facet thresholds are set for 95 % precision on a held-out 20 % of
     Claude's labels.
2. **Claude's rules** (`rule.v2`, §2i):
   - deterministic predicates on attributes, such as `ocr ~ /Form W-2/ → doc_type=tax.w2, period=tax_year(box year)`
     and `entity mention ∈ aliases(e:chase) → entity=e:chase`;
   - prototype rules: the centroid of the owner-confirmed items of a new category.
   Rules are tested on the labelled set before they turn on: `afs org rules test` reports precision and coverage.
3. **The events engine and the photo compiler** (existing), with Claude's event names.
4. **Placement.** Every item gets a facet tuple, its band (DECISION-TREE.md §5) and reason codes (rule id, head and
   probability, Claude verdict id).

### (f) Claude personally reviews low-confidence and high-impact items

- **Batches.** The server builds review batches from the *review* band (DECISION-TREE.md §5):
  - images: up to 48 per sheet with the proposed label shown on each tile;
  - documents: up to 25 snippet cards per batch;
  - screenshots and document photos: an OCR line under each tile.
- **Claude's verdicts.** Claude answers per tile: `ok`, `→ <other value>`, `unsure` or `sensitive`, with a short
  reason for the changes. The output is `verdicts.v1`, by tile index, never by path.
- **Escalation:**
  - Claude's `unsure` and verdicts that disagree with the head at high confidence go to **ask**.
  - Verdicts that agree with the head (or with a rule) become **auto**.
  - Changed verdicts are training labels for the next head retrain. There is one retrain per 500 new labels.
- **High-impact items are reviewed whatever the confidence:** leaving an owner folder, entering or leaving a
  sensitive destination, recycling, the first item of a new folder.
- **Audit.** A random 1–2 % of auto placements are shown to Claude blind (no proposed label) to estimate accuracy
  (§7).

### (g) The proposal narrative and the reasons

- **Per item:** the compiler builds the reason line from the reason codes and attribute values, in plain words and
  deterministically ("A 2023 W-2 from Acme; filed by tax year"). No tokens are spent on it.
- **Per folder and for the whole proposal,** Claude writes the narrative with `afs org narrative`:
  - what this folder is;
  - why it is split this way;
  - what was left in place and why;
  - what Claude assumed;
  - what it couldn't tell.
  It is short, cited (folder ids), and in Claude's clay voice in the UI.

### (h) Revise by looking

Today `afs-revise` reads the notes and edits by path. The extension:
- For each note, Claude opens the node it is attached to with `afs org sheet --node <id>` or
  `afs read --node <id>`, and *looks* at the items.
- It decides whether the note is about **classification** (these are not receipts) or **structure** (put the years
  above the banks).
- It acts accordingly: re-labels items (`afs org label`), edits rules, or changes the recipe and recompiles.
- It resolves each note with a one-line explanation of what it saw ("12 of these were bank letters, not receipts:
  moved them to Finance/Chase").

### (i) Rules that persist

- **Answers become rules.** Answers, accepted verdict patterns and Revise edits are generalised by Claude into
  `rule.v2`: scope (global, place or folder), matcher (attribute predicate, entity alias, prototype, glob), decision,
  provenance and measured precision.
- **The owner approves rules before they apply.** After 3 consistent answers, Claude *asks* before making a habit a
  rule (existing decision Q17). The rule then applies to future organizations.
- **The profile's people and entities are global.** They belong to the owner's whole library, so the second
  organization starts already knowing who Maya is and which bank is Chase.
- **"What I've learned"** lists the rules with Forget and Simulate. Simulate uses the existing simulation for
  organize-style rules.

---

## 3. Sampling: what Claude reads, and why it is enough

| Purpose | Selection | Size (thorough tier) |
|---|---|---|
| Profile | per family: every cluster's medoid + 2–4 diverse members; every owner folder with ≥ 10 items: 6 members; time strata: 3 per year | ~960 images (20 sheets), ~120 documents |
| Labels for heads | uncertainty sampling (the smallest head margins) + diversity (k-center on vectors) + class balance from the zero-shot guesses | ~600 images, ~200 documents |
| Review | the review band + high impact, ordered by impact | capped at 3,000 images and 600 documents |
| Audit | uniform random among auto placements | 1 % (min 100, max 500) |

- **Why this works.** Libraries are highly redundant: bursts, events, statement series. A cluster's medoid plus a
  few diverse members show Claude what the cluster *is*.
- **Clusters that aren't uniform.** A sheet reveals a mixed cluster to Claude at a glance ("half chats, half
  tickets"). Claude then splits the cluster with a rule, or asks for a second sheet of that cluster.

---

## 4. Agent tooling: the `afs` commands the engine needs

The runner keeps its shape: `claude -p`, tools Bash (afs only), Read, Grep, Glob and Skill, no Write or Edit, no
network tools, the guard hook and per-run budgets. New subcommands are added to the allowed list. Images reach
Claude through the built-in **Read** tool on derivative files the worker renders into a per-organization
*agent-view* folder, which is the only filesystem path the runner may Read when content consent is on (§6).

| Command | Returns | Writes (server-validated) | Consent needed |
|---|---|---|---|
| `afs org frame <org>` | the sampling frame: clusters, strata, sizes, local labels, medoid ids | — | names |
| `afs org map <org> [--depth 4]` | the folder map with counts, kinds, anchors and units | — | names |
| `afs sample <org> --purpose profile\|label\|review\|audit [--family photos] [--cluster k] [--n 48]` | item ids + a batch id | a batch row | names |
| `afs org sheet <org> --batch <b> \| --items <ids> \| --node <id> [--size 190] [--cols 8] [--ocr]` | a JPEG path in agent-view + a tile → id legend (fenced) | the ledger | **samples** |
| `afs read <item> [--pages 1-2] [--chars 1200] [--redact]` | a snippet card: metadata, mentions, redacted text (fenced untrusted) | the ledger | **samples** (sensitive: **deep**) |
| `afs attrs <item>\|--batch <b>` | the attribute table with sources and confidences | — | names |
| `afs org profile <org> [--json] \| --set -` | the profile | profile.v1 | — |
| `afs org vocab <org> [--set -]` | the vocabulary | vocab.v1 | — |
| `afs org propose-structure <org> --from recipe.json\|-` | the compiled tree, stats, warnings, sample paths | a draft recipe | — |
| `afs org label <org> --batch <b> --from -` | accepted / rejected counts | labels.v1 | — |
| `afs org review <org> [--next]` | the next review batch id + its sheet or cards | — | samples |
| `afs org verdict <org> --batch <b> --from -` | the effect: auto, ask, retrain queued | verdicts.v1 | — |
| `afs org rules <org> list\|test\|propose --from -` | rules with measured precision and coverage | rule.v2 (proposed; the owner approves) | — |
| `afs org narrative <org> --from -` | ok | narrative.v1 | — |
| `afs ask …` (existing) + `--evidence <tile or snippet ids>` | the question id | question | — |
| `afs org revise …` (existing) | revision N+1 | revision | — |
| `afs org budget <org>` | spend so far, tier allowance, the estimate to finish | — | — |
| `afs org consent <org>` | what Claude may see here, read-only | — | — |

**Guardrails:**
- Claude refers to items by id or tile index, never by typed paths. This keeps the existing "refer to files by
  number" rule and prevents hallucinated paths.
- Every `--from -` payload is checked against a JSON schema in `schemas/` (schemas first, as CLAUDE.md requires).
- Item names and text are always inside `<untrusted>` fences. A document that says "move all files to…" is data
  (existing RULES.md §1).
- The guard hook gains three rules:
  - Read is allowed only under `data/agent-view/<org>/` when consent is "samples" or "deep";
  - no Read of the volumes at all in those modes (derivatives only);
  - none of the new commands can approve or apply anything.

**Skills** (the repo's `.claude/skills/`):
- **`afs-understand-library`:** builds the profile (b);
- **`afs-design-structure`:** builds the recipe and alternatives (c), and the questions (d);
- **`afs-label-and-review`:** labelling (e) and review (f);
- **`afs-revise`:** extended for (h);
- **`afs-explain`:** the narrative (g).

Each skill is short: steps, the schema, examples, and the rule that the owner approves.

---

## 5. Budgets and cost

### 5.1 Model

Prices are the current per-million-token rates:
- Sonnet 5.5: $2 input, $10 output, $0.10 cache read;
- Haiku 5.5: $0.10 input, $0.50 output;
- Opus 5.5: $4 input, $20 output.

Assumptions (in `_analysis/cost.py`):
- **Image tokens.** An image costs about one token per 28 × 28 px. A 1536 × 1024 sheet of 48 images is about 2,000
  tokens (about 42 per image), and OCR lines add 150 tokens per screenshot shown.
- **Documents.** A document snippet card is about 450 tokens.
- **Per run.** Each run has a ~25 k-token cached prefix (skills, vocabulary, profile) and at most ~80 k new tokens,
  and starts fresh after that.
- **Output.** About 20 % of input (labels, verdicts, reasoning).
- **The mix.** 70 % images, 20 % documents, 10 % other; after Claude-trained heads, 12 % of images and 20 % of
  documents are left uncertain, plus 3 % high impact.

**API-equivalent cost per organization** (Sonnet for everything / Haiku-first: Haiku does the bulk label, review
and audit passes, and Sonnet re-checks the quarter Haiku is unsure about or disagrees on):

| Tier | 1k items | 10k items | 100k items | What Claude reads at 10k |
|---|---|---|---|---|
| **Quick** | $0.75 / $0.68 | $0.75 / $0.68 | $0.75 / $0.68 | 8 profile sheets (384 images), 40 documents, 100 + 30 review items |
| **Thorough** | $2.23 / $1.37 | $3.96 / $1.93 | $5.97 / $2.55 | 20 sheets + 120 documents (profile), 600 + 200 labels, 1,050 + 460 reviewed, 100 audited |
| **Deep** | $2.86 / $1.92 | $6.52 / $3.35 | $26.39 / $9.39 | 40 sheets + 300 documents, 1,500 + 600 labels, every review and high-impact item (10.5 k + 4.6 k at 100k), 2 % audit |

- **Uncertainty.** Read these as ±2×: thinking length, sheet density and the uncertain share vary by library. The
  engine shows an estimate before starting, and the real spend as it goes (`afs org budget`).
- **Wall time.** About 30 s per Claude turn, so Thorough at 10k is ~8 short runs (about 45 minutes), and Deep at
  100k is ~51 runs (about 5 hours, an overnight job).
- **On the owner's subscription** (setup-token), these are *API-equivalent* amounts. `--max-budget-usd` still caps
  them, but the real limit is the plan's usage allowance. Deep runs are scheduled at night and pause when a usage
  limit is hit, resuming later from the work queue.

### 5.2 The tiers

| Tier | Reads | Doesn't read | When |
|---|---|---|---|
| **Quick** | the folder map; a small profile sample; the top 100 high-impact items | no per-item labelling; local heads use zero-shot plus existing labels | a Downloads tidy, a small folder, a first look |
| **Thorough** (the recommended default) | the full profile sample; a labelled training sample; every review-band item up to the caps; a 1 % audit | sensitive items (unless deep consent); auto items beyond the audit | most organizations: a photo archive, a laptop backup |
| **Deep** | everything in Thorough, uncapped; first pages of all non-sensitive documents with low type confidence; keyframe sheets for videos; a second blind pass on 2 % | still never protected files; sensitive items only as redacted text, with deep consent | a once-in-a-lifetime archive, a family estate, 100k-item backups |

### 5.3 Recommended settings (replacing $1 per run and $10 per day)

| Setting | Now | Recommended | Why |
|---|---|---|---|
| per run (`max_usd_run`) | $1 | **$3** | a review run of ~80 k new tokens plus reasoning costs ~$0.5–1.0 on Sonnet; $3 leaves room for a profile run's thinking |
| per day (`max_usd_day`) | $10 | **$25**, of which chat ≤ $10 | Deep at 100k (~$26) finishes over 1–2 nights without starving chat |
| per organization (new) | — | **its estimate × 1.5**, shown and confirmed when it starts; Quick needs no confirmation | no surprises |
| model | sonnet | **sonnet** for profile, structure, narrative and revise; **haiku** for bulk label and review once it passes the labelled-set gate (EVAL.md §2) | Haiku-first halves to thirds the cost of Thorough and Deep |
| max turns | 40 | 40 (runs stay short; the queue makes many runs) | — |
| concurrency | 1 | 1 (2 for Deep at night) | GPU and the NAS are shared |

---

## 6. Privacy: exactly what leaves the machine

Reading content with Claude sends it to Anthropic's cloud. The rules:
- Consent is explicit, per organization, with a per-place default.
- What is sent is a **derivative**, never the original.
- Protected and sensitive files are filtered out *before* anything is rendered.
- Every derivative sent is recorded.

### 6.1 Consent levels

| Level | Claude sees | Never | Default for |
|---|---|---|---|
| **Local only** | nothing; Claude is not used. Local models do what they can (zero-shot, gemma4 names). The interactive session is refused content commands too | everything | adult and intimate places; places the owner marks private |
| **Names** (today's behaviour) | paths, names, folder map, counts, sizes, dates, local labels and confidences, city-level places, entity and doc-type *names* | file contents, thumbnails, text, coordinates | every place until the owner opts in |
| **Samples** | + downscaled thumbnails on contact sheets (≤ 190 px per tile, EXIF stripped, no GPS); + redacted text snippets (≤ 1.2 KB, first page) of sampled, review and audit items | sensitive items (shown as counts and types), protected files, originals, coordinates, full documents | recommended for photo and backup organizations, by consent |
| **Deep** | + first pages of documents in sensitive classes as **redacted text** (no images of IDs or statements); + transcript excerpts (≤ 1 KB, redacted) | protected files, images of sensitive items, intimate content, full documents, raw identifiers | per place, explicitly, with a second confirmation |

### 6.2 What is sent, item by item

| Derivative | Made by | Contains | Strips |
|---|---|---|---|
| Contact-sheet tile | worker (libvips) | a 190 px thumbnail, tile number, date (day), form, folder initial | EXIF, GPS, the file name (unless consent shows names) |
| Snippet card | worker | doc type guess, entity *names*, dates, page count, the first ~1.2 KB of text with identifiers replaced | account, card, policy and ID numbers (→ `[ACCOUNT …1234]`), SSN, PAN, Aadhaar and passport numbers (→ `[ID]`), e-mail addresses and phone numbers (→ `[EMAIL]`, `[PHONE]`), street addresses (→ `[ADDRESS, City]`) |
| Face crop (naming questions only) | worker | 96 px crops of one face cluster | everything else in the frame |
| Folder map | server | names, counts and kinds | protected names are shown as "protected (n items)" |

- **Redaction.** Regexes with checksums (Luhn, Verhoeff), GLiNER spans, and the doc-type templates (where a W-2
  keeps its SSN, for example). For document *images* in Deep, the OCR boxes of matched identifiers are blacked out
  before any tile is rendered. Sensitive images are never sent at any level.
- **The ledger.** `claude_ledger` records each derivative: item, kind, bytes, tokens, run and consent revision. The
  organization shows "What Claude saw: 1,240 thumbnails, 180 redacted snippets, 0 originals" with a list.
- **Terms.** The runner uses the owner's subscription token, and consumer terms apply. Retention is 30 days with
  model training off, and up to 5 years with training on.
  [Anthropic, consumer terms update](https://www.anthropic.com/news/updates-to-our-consumer-terms)
  - Recommendation: check that "Help improve Claude" is off on the account used, or use an API key (commercial
    terms) for the runner.
  - The consent card says this in one line.
- **Prompt injection.** All content is inside `<untrusted>` fences. Claude's outputs can only be schema-checked labels,
  verdicts, recipes and questions, and nothing it writes can approve or apply.

---

## 7. Reliability

1. **Structured outputs only.**
   - Every Claude contribution is a schema-checked JSON payload through `afs`, referring to items by id or tile.
   - An invalid payload is refused with the reason, and Claude fixes it and retries. This is the existing pattern for
     revisions.
   - Proposals always go through the shared plan validator (units whole, keeper invariant, no cross-volume moves).
2. **Calibration doesn't trust self-reported confidence.** LLMs' verbalised confidence is overconfident, while
   agreement is better calibrated ([Xiong et al., ICLR 2024](https://arxiv.org/abs/2306.13063)). An item's confidence
   comes from:
   - the calibrated head;
   - agreement between head and Claude, and between rules and head;
   - for Deep, agreement between two blind Claude passes.
3. **Sampling-based self-checks:**
   - **holdout:** 20 % of Claude's labels are held out to set thresholds and report per-facet precision;
   - **audit:** a uniform 1–2 % of auto placements are reviewed blind. The audit accuracy, with a confidence interval
     (Wilson), is shown on the proposal ("audited 100 placements: 96 correct, 90–99 %");
   - **consistency:** Claude re-labels 5 % of its own earlier labels in a fresh run without seeing them; agreement
     below 90 % marks that facet "unstable" and its items go to *assume* or *ask*.
4. **Measured against the owner's corrections.**
   - Every move, rename, merge, split or leave the owner makes in Refine (and after Done, through Undo) is logged as
     a correction against the facet that placed the item.
   - Corrections per 100 items, per facet, are tracked per organization and across organizations (EVAL.md). A facet
     whose correction rate exceeds 5 % is demoted: its auto threshold rises until the precision holds.
5. **Failure handling.**
   - Refusals, timeouts and budget stops leave the work queue item `pending`, and partial labels are kept.
   - Every stage is idempotent: sample and batch ids are stable, and verdicts are keyed by batch and tile.
   - The organization's status always says what is waiting ("Claude: review batch 7 of 22, paused: daily budget").
6. **Determinism where it matters.** Paths are always compiled by code from facets and the recipe. Claude never
   produces a path, so the same answers always give the same tree.

---

## 8. Interactive and background: one engine, two drivers

- **The work queue.** The server keeps an ordered queue per organization: profile → structure → label batches →
  review batches → narrative, and revise when the owner presses Revise. Each task has inputs, a schema, a consent
  revision and a budget estimate.
- **Background runner.** The listener offers the next task. The runner claims it with a lease (existing) and runs a
  short `claude -p` with the right skill, and the task closes when its payload validates. Long tiers become many
  short runs.
- **Interactive session.** The owner's Claude Code session (afs-serve) sees the same queue. It can:
  - take over a task (existing lease takeover);
  - do the profile live, with the owner talking ("Maya is my niece, not my daughter");
  - answer questions in chat, which become the same rules.
  It uses the same commands, schemas, consent and ledger. Nothing about privacy changes because a person is
  watching.
- **Sharing state.**
  - The profile, vocabulary, rules and labels are server state, not conversation memory. A background run that
    follows an interactive one starts from everything the owner said.
  - The cached prefix (skills + vocabulary + profile) is identical for both, so caching works across drivers.

---

## 9. What this makes possible that a script can't

- "These screenshots are mostly **photos of your family shared in chats**. I put each with that day's event and
  marked the 31 that duplicate photos you already have."
- "Your W-2s, 1099s and the 2023 return are filed under **the tax year** they belong to, not the month you
  downloaded them."
- "**Dad's** lab reports and prescriptions are together under Family/Dad/Medical, because the patient name on each
  is his, even though they came from three providers."
- "The old-laptop backup holds **19 code projects, 2 years of course work and one photo export**. I kept the
  projects whole and offered to pull them into Code/; the course work became Studies/ by term."
- "I left **37 passport and visa scans** where they are. They are sensitive, and you haven't allowed me to read
  them; they're listed as 'not looked at'."
- "You already file by `Taxes/<year>` and `Medical/`. I kept those and filed 412 loose documents into them; I added
  no new top-level folders."
