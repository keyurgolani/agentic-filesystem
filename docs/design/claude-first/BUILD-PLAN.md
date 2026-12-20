# Build plan: the Claude-first organization engine

The work packages are ordered so that:
- every wave leaves the live app working;
- privacy controls exist *before* any content reaches Claude;
- the screenshots class of mistake is closed first.

The plan reuses the existing engine everywhere it can: the jobs, the photo compiler, the files proposal, the
questions, the events, the classifier head, the validator, the runner and the leases. The repo's invariants hold
throughout:
- schemas come first, and the OpenAPI spec is regenerated;
- the applier is unchanged;
- migrations are forward-only;
- no personal data goes in the repo;
- `scripts/dev.sh check` passes before every commit.

Coordination: a fix lane is changing the photo classifier for the screenshots mistake now. WP-C2 builds on its
result rather than replacing it, and adopts its tests.

## Wave 1: foundations, nothing leaves the machine

### WP-C0 Contracts
- **Work:**
  - add `schemas/`: `attrs.v1`, `profile.v1`, `vocab.v1`, `recipe.v1`, `labels.v1`, `verdicts.v1`, `rule.v2`,
    `narrative.v1`, `consent.v1`, `ledger.v1`, `claude-task.v1`;
  - routes under `/api/v1/organizations/{id}/…`;
  - regenerate `openapi/afs.v1.yaml`.
- **Reuses:** the `rule.v1` shape (rule.v2 adds attribute predicates, prototypes, scope and measured precision).
- **Accept when:**
  - every schema has valid and invalid fixtures under test;
  - the spec check passes;
  - `rule.v1` rules load unchanged as `rule.v2`.

### WP-C1 Attribute store and extractor registry
- **Work:**
  - add the worker tables `attrs`, `mentions` and `ctx`, the `attr_best` view, and labels generalised to
    `(sha1, facet)` (ATTRIBUTES.md §9);
  - an extractor registry with name, version, cost class, privacy level and the families it handles;
  - lazy recompute on a version bump.
- **Reuses:** `files`, `analyses`, `labels`, `jobq`, the provider registry pattern.
- **Accept when:**
  - a moved file keeps all its attributes;
  - bumping one extractor's version recomputes only that key, lazily;
  - `afs attrs <item>` lists every value with its source.

### WP-C2 Images: form, then what it shows (S1–S6)
- **Work:**
  - the `capture_form` extractor, which only *hints* (UserComment, names, phone-size PNG, UI band detector);
  - the subject head on SigLIP 2, with the existing categories reframed as subject values, and Screenshots meaning
    screen content;
  - the inner-crop embedding for screenshots;
  - OCR on candidates (screenshots, document photos, scans, memes) through `ocr.recognize`, built in or via
    Immich ML;
  - `screen_shows` and `copy_of`;
  - the composer reads only meaning facets.
- **Reuses:** `classify.py` (`rule_for` becomes a form hint with a ±0.15 cap; the heads, calibration and thresholds
  stay), `PHONE_SCREENS`, photo_dupes.
- **Accept when:**
  - **labelled-set gate** (EVAL.md §2): Screenshots precision ≥ 0.95, recall ≥ 0.90 for P and D and ≥ 0.85 for F, with
    5-fold CV for any trained part;
  - no code path chooses a destination from `capture_form` alone (a unit test with a phone-size PNG of a family
    photo);
  - a screenshot that duplicates a library photo appears in the duplicates view as "a screenshot of a photo you
    have".

### WP-C3 Sensitivity, redaction, consent, ledger
- **Work:**
  - the sensitive tier, as rules over doc type, identifiers, adult or intimate classification and place policy
    (ATTRIBUTES.md §8);
  - a redaction library: regex with Luhn and Verhoeff checks, GLiNER spans, typed placeholders;
  - consent levels per place and per organization (local only, names, samples, deep) in server state, with the
    current behaviour as "names";
  - the `claude_ledger`;
  - `data/agent-view/<org>/` for derivatives;
  - guard-hook rules: with samples or deep consent, Read only under agent-view, and no volume Read;
  - the runner settings follow the consent.
- **Reuses:** protect.py and the shared manifest (a new `sensitive` section), `afs-guard.py`, `runner.json`.
- **Accept when:**
  - on the synthetic benchmark, **zero** sensitive or protected items are rendered into agent-view at any level
    below deep;
  - redaction tests catch every planted identifier (test ranges);
  - the hook tests prove a volume Read is denied under samples consent;
  - the ledger counts match the rendered files.

### WP-C13a Evaluation harness, first part
- **Work:**
  - the synthetic benchmark generator (EVAL.md §3, starting with documents, screenshots, forwards and document
    photos) and the gold format;
  - an offline CI runner with recorded Claude fixtures;
  - the labelled-set evaluator, which reads attributes by SHA-1 and copies nothing.
- **Accept when:** `scripts/dev.sh check` runs the offline benchmark in under 5 minutes and prints the §1 metrics.

## Wave 2: Claude reads (profile, budgets, consent UI)

### WP-C5 Sampling frame and read-only agent tools
- **Work:**
  - clustering per family (HDBSCAN on SigLIP 2 and bge-m3) and strata (time, owner folders);
  - the contact-sheet renderer (libvips, 1536 × 1024, 48 numbered tiles, captions, grey "sensitive" tiles);
  - snippet cards;
  - the commands `afs org frame`, `afs org map`, `afs sample`, `afs org sheet`, `afs read`, `afs attrs`.
- **Reuses:** thumbnails, the `--for-agent` fencing, the volume and protect checks.
- **Accept when:**
  - a sheet for 48 images stays under 2,200 tokens (measured with `count_tokens` on a sample);
  - every command refuses protected items and respects consent;
  - outputs are fenced as untrusted.

### WP-C12a Claude work queue, tiers and budgets
- **Work:**
  - a per-organization queue of `claude-task.v1` rows (profile, structure, label, review, audit, narrative, revise);
  - the listener offers tasks, and runs claim them with leases;
  - tiers (quick, thorough, deep), with an estimate (the CLAUDE-ENGINE.md §5 model, fed by real counts) shown and
    confirmed when the organization starts;
  - budgets per run, per organization and per day (chat and organizations apart);
  - pause on a limit, resume from the queue;
  - `afs org budget`.
- **Reuses:** `afs-runner`'s gate and the spend ledger, leases, the organization state machine (a "waiting for
  Claude" sub-state with its reason).
- **Accept when:**
  - a Deep task list survives a runner restart and a budget stop, and finishes;
  - the sidebar says exactly what is waiting;
  - real spend stays within the estimate × 1.5 on the benchmark.

### WP-C6 The library profile
- **Work:**
  - the `afs-understand-library` skill;
  - `afs org profile --set` (validated; every claim cites evidence);
  - the global people and entity store across organizations;
  - pattern scores (DECISION-TREE.md §6.2) computed by the worker and checked by Claude;
  - Understand shows "What Claude learned about this library" (people, entities, domains, projects, conventions,
    patterns), each with Correct.
- **Reuses:** `understand.py` (folder kinds; the gemma4 pass stays as the *local-only* fallback).
- **Accept when:**
  - on the benchmark, the profile finds the 4 family members, ≥ 90 % of the entities with correct aliases, the
    remodel project, the anchors and the person-vs-domain trade-off;
  - an uncited claim is refused;
  - in local-only mode the page shows the local-model version and says so.

### WP-C14a Consent and visibility in the app
- **Work:**
  - a consent card when an organization starts (the level, what is sent, the account terms line, a preview of one
    sheet and one redacted snippet);
  - place defaults in Settings;
  - "What Claude saw" (ledger summary and list) on the organization;
  - tier choice with the estimate.
- **Accept when:**
  - the axe checks pass;
  - nothing is sent before the card is confirmed;
  - the preview shows what Claude would actually receive.

## Wave 3: placing at scale

### WP-C4 Document understanding
- **Work:**
  - OCR for image-only PDFs and scans;
  - doc-type rules (tax forms, statements) and a head on bge-m3 plus TF-IDF;
  - GLiNER entities with roles;
  - date kinds (tax year, statement period, school year);
  - the subject person;
  - retention class;
  - the alias table in the profile;
  - Docling, Tika and Gotenberg used when enabled.
- **Reuses:** `extractors.py`, `integrations/extract.py`, the Paperless "already archived" fact.
- **Accept when:** on the benchmark, doc_type ≥ 0.92, entity ≥ 0.95, period ≥ 0.95, and every tax form files by tax
  year.

### WP-C7 One composer for every family
- **Work:**
  - generalise `photo_structure.compile` and `files_proposal` into a recipe compiler: families, levels, adaptive
    `only_if_over` and `split_over`, the limits, the naming rules, same-facet-same-depth, collapsing;
  - anchors by purity and extend mode;
  - `afs org propose-structure`;
  - scheme cards for files as well as photos, with Claude's alternatives.
- **Reuses:** `tree()`, `warnings()`, `schemes()`, the files proposal's render and tags, `plan.order_ops`, the
  validator.
- **Accept when:**
  - the benchmark gold tree is reproduced from the gold recipe (path accuracy 1.0 given gold facets);
  - the person-first recipe also matches its gold;
  - every limit in DECISION-TREE.md §6.4 is enforced, with tests;
  - owner anchors are never renamed without a question.

### WP-C8 Claude's labels train the heads
- **Work:**
  - the `afs-label-and-review` skill;
  - `afs org label`;
  - generalise `train_head` to any facet and vector space;
  - a holdout of 20 % of Claude's labels for thresholds;
  - bands per DECISION-TREE.md §5;
  - retrain per 500 new labels.
- **Reuses:** `classify.train_head`, `pick_thresholds`, `fit_temperature`.
- **Accept when:**
  - on the benchmark, auto precision ≥ 0.95 per facet on held-out items;
  - coverage ≥ 0.80 at the thorough tier;
  - owner labels always override Claude's.

### WP-C9 The review and audit loop
- **Work:**
  - review batches from the review band plus high impact;
  - `afs org review` and `afs org verdict`;
  - escalation (agree → auto; Claude unsure or disagreeing with the head at high confidence → ask);
  - the audit sample with a Wilson interval on the proposal;
  - the consistency re-label (5 %).
- **Accept when:**
  - on the benchmark, the review step raises path accuracy by ≥ 5 points over heads alone;
  - the audit interval covers the true accuracy in ≥ 9 of 10 seeded runs;
  - harmful moves = 0.

## Wave 4: dialogue, explanation, learning

### WP-C10 Questions with evidence
- **Work:**
  - `afs ask --evidence` (tiles, snippets);
  - generators for people, entity merges, policies (screenshots of photos, projects inside backups, merging owner
    folders) and the first item of a new folder;
  - Clarify cards show the tiles and snippets.
- **Reuses:** `questions.py` and its scoring, the Clarify UI, the phone deck.
- **Accept when:**
  - ≤ 7 questions per organization on the benchmark;
  - median answer reach ≥ 20 items;
  - every question shows its evidence.

### WP-C11 Narrative, Revise by looking, rules that persist
- **Work:**
  - reason codes → plain reason lines (deterministic);
  - the `afs-explain` skill and `afs org narrative`;
  - `afs-revise` extended to look at noted nodes and to edit labels, rules or the recipe;
  - rule.v2 generalisation with an ask-before-rule step and Simulate;
  - people, entities and rules reused across organizations.
- **Reuses:** `afs org revise`, revisions R1, R2…, "What I've learned".
- **Accept when:**
  - each Revise note resolves with a line saying what Claude saw;
  - a second benchmark organization starts with the first one's people and entities;
  - Forget removes a rule's effect on the next revision.

### WP-C12b Cheaper bulk passes and night scheduling
- **Work:**
  - a Haiku-first option for label, review and audit tasks, with Sonnet re-checks of disagreements;
  - Deep tasks run at night and avoid the 02:00 autoupdate and 03:30 crawl windows;
  - concurrency 2 at night.
- **Accept when:**
  - Haiku-first passes the labelled-set gate and keeps benchmark path accuracy within 2 points of Sonnet. Otherwise it stays
    off, and the setting says why.

### WP-C13b Live evaluation and drift
- **Work:**
  - live benchmark runs on demand with a budget;
  - per-organization metrics on Done and in Activity;
  - drift demotion (> 5 % corrections over 2 organizations);
  - owner labels feeding the eval.
- **Accept when:** a prompt or skill change can't ship without a live run that is no worse on the §1 gates.

### WP-C14b UI completion
- **Work:**
  - the profile corrections flow;
  - structure alternatives for every family;
  - the audit badge;
  - "Left in place" and "Not looked at (sensitive)" lists;
  - the phone layouts.
- **Accept when:**
  - the axe and keyboard checks pass;
  - an organization can be started, consented, clarified, revised and approved from a phone.

## Dependencies at a glance

```mermaid
flowchart LR
  C0 --> C1 --> C2
  C1 --> C3
  C0 --> C13a
  C2 --> C13a
  C3 --> C5 --> C6
  C0 --> C12a --> C6
  C3 --> C14a
  C6 --> C7
  C1 --> C4 --> C7
  C7 --> C8 --> C9 --> C10 --> C11
  C9 --> C12b
  C13a --> C13b
  C11 --> C14b
```

## Open items for the owner (REVIEW.md)
Consent defaults, account terms, budgets and tiers, Haiku for bulk passes, screenshots of photos, projects inside
backups, file renames.
