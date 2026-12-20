# Build plan

Ordered work packages for build lanes. Each says what it **reuses** (existing backend: index, plans and
approvals, the applier and its undo, providers, integrations, question generators, unit detectors, jobs) and
what is **new**, with acceptance criteria. Sizes: S (days), M (a week or two), L (several weeks of one lane).

**Keep the live app working throughout.** The new shell ships behind a setting (`ui.shell`, default `v1`)
and shares the API with the old one. Every cutover (C0–C3 below) is announced to the main session first, after
a backup of `data/` and tagged images (`:pre-<wp>`), as in phase 3. Migrations stay forward-only. The repo's
invariants (CLAUDE.md) don't change: containers never write volumes, only the applier renames, approvals bind
to sha256, nothing downloads without consent.

## Order and lanes

```
WP-D0 design system & motion ──┬─ WP-S1 shell ──────────┐
                               ├─ WP-S2 truthful status ┤
                               ├─ WP-O1 organizations ──┼─ WP-O2 workspace ─┬─ WP-Q1 clarify ──────┐
                               ├─ WP-C1 settings        │                   ├─ WP-P1..P4 photos ───┤
                               └─ WP-C2 installs        │                   ├─ WP-F1..F2 files ────┼─ WP-R1 refine ─ WP-A1 apply/done
                                                        └─ WP-H1 home       │                      │
                                                                            └──────────────────────┴─ WP-M1 phone ─ WP-X1 a11y/QA ─ WP-Z cutover
```

---

## WP-D0 · Design system and motion (first; everything builds on it) · M
**Goal:** the "Lagoon" tokens, the icon set, the component library and the motion primitives, so every later
package composes from them.
- **New:**
  - `web/src/tokens.css`: the tokens from `mockups/assets/kit.css` (light, dark, system), with aliases from
    today's names (`--bg`, `--st-*`, …) so the v1 UI keeps rendering, as in VISUAL.md §3.
  - `web/src/ui/`: Button, IconButton, Segmented, Chip, Pill, Card, Well, Input, Switch, Checkbox, Radio,
    ProgressBar, ProgressRing, Stepper, Tree (role=tree), FileRow, PhotoTile, Toast and Toaster, Popover,
    Sheet, Drawer, Tabs, Tooltip, Kbd, ClaudeAvatar, AppMark.
  - `web/src/icons.tsx` redrawn in the 1.75 px family (keep the names used today).
  - Motion: add `motion` (Motion for React) with `LazyMotion` and `m`; add `web/src/motion.ts` for the
    presets (snappy, gentle, bouncy, flight, rubber), `useReducedMotion` wiring and the Settings override;
    port `motion/spring.js` as `web/src/springs.ts` for many-item scenes.
  - A dev-only gallery route (`#/dev/ui`) rendering every component in both themes and both motion modes.
  - `scripts/contrast.mjs`: the token contrast check (port of `tools/contrast.py`), run in
    `scripts/dev.sh check` and CI.
- **Reuse:** Inter and JetBrains Mono (already bundled), React 19, the existing theme switch.
- **Acceptance:**
  - every token pair in VISUAL.md §4 passes;
  - the gallery renders without console errors in light, dark, reduced motion;
  - the initial bundle grows by ≤ 30 KB gzipped (measured);
  - with `prefers-reduced-motion`, no transform animations run (a Playwright check);
  - the v1 UI looks unchanged apart from the colour refresh.

## WP-S1 · Shell v2 · M
**Goal:** sidebar, top bar, inspector, chat drawer, toasts, Activity popover, command palette, keyboard.
- **New:**
  - `web/src/shell/*`;
  - an inspector with "What Claude understands" (reads WP-F1's Understanding when present, otherwise the
    unit or kind and the notes);
  - the palette (go to, index search, commands);
  - toasts with an Undo countdown and Details.
- **Change:**
  - **remove every automatic opening of the chat**: `store.ts` sets `claudeOpen: true` in `openThread`, the
    composer focus, `sendMessage` and the approve path;
  - actions return a toast instead;
  - the sidebar loses conversations and gains Organizing.
- **Reuse:** the list, grid and column views, Quick Look, drag and drop, the context menu, annotations, search,
  and `ClaudePanel`'s thread rendering (inside the drawer).
- **Acceptance:**
  - an e2e test runs Sort, Apply, move, rename, recycle, approve and install, and asserts the drawer stays
    closed and a toast appears;
  - ⌘K, ⌘J, ⌘I and ⌘Z work;
  - the inspector state is remembered;
  - the v1 shell is still reachable with `ui.shell=v1`.
- **Cutover C0:** v2 shell opt-in from Settings (announce).

## WP-S2 · Truthful status and the Activity feed · M
**Goal:** one server-side source of truth for every status the UI shows.
- **New:**
  - `GET /api/v1/activity` (now, needs-you, history; paged), built from the event log, jobs, plans,
    installs and organizations;
  - status derivation: a thread's status follows its plan or organization;
  - heartbeats on running jobs, with "Not responding since …" after 60 s.
- **Change:**
  - the server sets a thread's status on `POST /applier/plans/:id/result` (fixes "applying the plan" staying
    on);
  - the sidebar ring and percentage come from job progress events, which stop when the job ends (fixes the
    endless organizer spinner).
- **Reuse:** the event bus (SSE, Last-Event-ID), `jobs.db`, plan states (proposed … undone), the
  `internal/threads/:id/progress` path.
- **Acceptance:**
  - applied → thread "Done" within 1 s of the applier's result;
  - photo job finished → sidebar shows done (no spinner) within 1 s;
  - worker stopped → "Not responding" within 60 s, recovering on restart;
  - tests in `server/test`.

## WP-O1 · The Organization object and API · M
**Goal:** organizations as saved sessions with the state machine of PRODUCT.md §3.1.
- **New:**
  - an `organizations` table and migration: scope, lenses and sections, stage, state, questions,
    assumptions, revisions, comments, plan id, `stale` detection from index mtimes;
  - routes `/api/v1/organizations[/:id[/answer|/revise|/approve|/undo|/look-again|/archive]]`;
  - a schema in `schemas/organization.v1.json`;
  - the OpenAPI spec regenerated.
- **Reuse:**
  - photo jobs (`jobs.db`), the board and plan builders, files runs and their generators: an organization
    *wraps* them;
  - plans and approvals for the result;
  - `/api/v1/organizers` kept as an alias for one release.
- **Migration:** existing photo jobs and files runs become organizations in stage Propose or Ready.
- **Acceptance:**
  - create, resume across browsers, archive;
  - every state transition validated by tests;
  - Look again re-reads only changed files and keeps answers, edits and comments.

## WP-O2 · Organize workspace (generic) · L
**Goal:** the stepper, the six stage frames, rails and the bottom bar, shared by both lenses (mockups 05–14).
- **New:** `web/src/organize/workspace/*` (stage routing, stepper with shared-element pill, bottom totals bar,
  Before/After/Changes switch, tree with change tags, detail pane, rails).
- **Reuse:** WP-D0 components; the plan facts endpoints (`/plans/preview-facts`) for the totals and safety
  facts.
- **Acceptance:**
  - the screens match mockups 05–14 (review screenshots side by side);
  - keyboard: ⌘↵ advances; tree arrow keys;
  - reduced motion respected;
  - any stage can be reopened without data loss.

## WP-Q1 · Questions at Clarify · M
- **New:**
  - per-organization question sets with impact, evidence (thumbnails or snippets), a recommendation and an
    effect preview;
  - the cut to ≤ 7 and the assumptions list;
  - inline questions on proposal nodes.
- **Change:**
  - the global question stack and badge are removed from the shell;
  - `QuestionStack` becomes the Clarify card and the phone deck;
  - the "frozen archive / working folder" template becomes "a copy you keep as-is / a folder you still use".
- **Reuse:** `questions.GENERATORS`, the scoring formula, rules (`rule.v1`), the re-plan on answer, `afs ask`.
- **Acceptance:**
  - answering updates "The proposal so far" within 500 ms (photos and files);
  - no question shows outside Clarify, inline or a chat thread;
  - rules learned exactly as today (tests kept).

## WP-P1 · Photos: events engine, naming and categories · L
- **New:**
  - `worker/afs_worker/events.py`: adaptive time gaps, home detection (HDBSCAN, haversine), trip merging,
    people and scene merge and split, event types;
  - offline reverse geocoding (GeoNames cities ≥ 1,000, pinned in `manifests/` and installed through the
    consent flow; Immich's city when the Immich integration is on);
  - naming through `llm.chat` with a JSON schema and rule-based fallbacks;
  - revised default categories plus **Other**;
  - a custom-category preview ("would take 46 photos").
- **Replace:** the P2 12-hour-gap rule; P2 stays as the naming question.
- **Reuse:** analysis metadata, capture-date precedence, faces (YuNet), embeddings, the classifier and
  trained head (categories are its classes), tags, bundles.
- **Acceptance:**
  - on a synthetic labelled set (trips, parties, everyday), event boundary F1 ≥ 0.85;
  - 100 % of events get a name or a naming question;
  - works with no GPS (time and people only) and with no LLM (rule names);
  - tests in `worker/tests`.

## WP-P2 · Photos: metadata facets, hierarchy builder, schemes · L
- **New:**
  - facet aggregation (date, events, places, people, camera, lens, content, kind and source, quality,
    orientation, existing folder);
  - a structure compiler from levels to folder paths (granularity, otherwise, thresholds, missing bucket, name
    format, small groups to Other);
  - scheme candidates scored from the facets and explained by the LLM;
  - "save as scheme" (a rule).
- **Reuse:** `plan.py` (bundles, clash handling, NFC and case folding, never into its own subtree), the shared
  validator.
- **Acceptance:**
  - the preview updates in ≤ 300 ms for 10k photos;
  - every compiled plan passes `afs-apply validate`;
  - 2–4 schemes with fit numbers on the test libraries;
  - a builder warning for event-splitting orders.

## WP-P3 · Photos: duplicates and similar shots · S
- **New:**
  - Keep the best of all N;
  - per-group options (keep best, keep all; keep top pick, keep 2, keep all);
  - per-item Keep this, Recycle, Not a duplicate (a rule);
  - keys K, R, N;
  - the "after the cleanup" rail.
- **Reuse:** `dupes.py` (exact, strict pHash, similar stacks), the keeper rules and the keeper invariant.
- **Acceptance:**
  - one click sets every group;
  - a per-item change shows in the totals immediately;
  - Not a duplicate survives a re-analysis.

## WP-P4 · Photos: offers in Understand · S
- **New:**
  - the "Describe the hard ones too" offer with count and time;
  - waiting reasons from Ollama's `/api/ps` ("Ollama is answering a chat with gemma4:12b").
- **Reuse:** `board.Vision`, the GPU tenancy check.
- **Acceptance:** the offer appears before analysis ends; the waiting state is named; the results reduce
  Unsure.

## WP-F1 · Files: semantic understanding · L
- **New:**
  - `worker/afs_worker/understand.py`: kind classification from unit detectors, statistics, content sampling
    (≤ 120 files, protected files never opened) and an LLM pass for disagreements;
  - an Understanding store with corrections as rules;
  - the "photo dump → Photos section" hand-off.
- **Reuse:** `units/` (every detector), the Merkle folder hash, extractors, content protection, `llm.chat`.
- **Acceptance:**
  - ≥ 90 % kind accuracy on a 40-folder fixture set (code projects in 6 languages, photo dumps, document
    sets, backup copies, wrappers, installers, media libraries, app data);
  - no suggestion is ever generated inside an atomic unit (existing test, kept);
  - every row has a ≤ 15-word why.

## WP-F2 · Files: one proposal · M
- **New:**
  - one compiled proposal: no toggles; structure always considered; rebuildable caches only when switched on;
  - before/after tree API;
  - changes grouped by reason;
  - **versions keep the newest under the original name** and move older ones to `_versions/` with dates.
- **Check in the applier:** a plan where the original name is freed by an earlier op (old `Report.docx` →
  `_versions/`) and then taken by a rename (`Report final (2).docx` → `Report.docx`). The validator refuses
  "two ops on one target"; this is one source and one target per op, but the free-name check runs right
  before each rename, so ordering matters. Add a validator test and, if needed, an explicit `after` ordering
  on the op.
- **Reuse:** the suggestion generators (duplicates, archives, wrappers, junk, empty, versions, loose,
  same-project, F9 structure), dismissal rules, the keeper invariant.
- **Acceptance:**
  - re-running Understand never wipes accepted edits;
  - the version case above applies and undoes cleanly (applier tests);
  - mockup 11's shape.

## WP-R1 · Refine with Claude · M
- **New:**
  - comments on nodes;
  - **Revise** sends the notes to the agent; `afs organize show|revise <org>` in the CLI and the afs-serve
    skill, so the agent proposes revision N+1 through the API;
  - the server validates each revision with the shared validator;
  - diffs between revisions; Compare.
- **Reuse:** the leases (one agent per organization thread), `afs propose` validation, the background
  runner.
- **When no agent is online:** notes are queued and the rail says "Claude is offline: your notes wait".
  Direct edits still work.
- **Acceptance:**
  - a revision round trip with the interactive session and with the background agent;
  - the diff legend uses words and colours.

## WP-A1 · Apply and Done · M
- **New:**
  - applier progress events from its journal (per op kind; done of total; skipped with reason);
  - "Stop after this file" (the applier checks a cancel flag between bundles);
  - the Done summary (before/after counts) and the What I learned switches.
- **Reuse:** the applier (renames only, pre-flight, journal, resume), UI undo (`/plans/:id/undo` with the
  applier's `undo` capability), plan facts.
- **Acceptance:**
  - the progress matches the journal;
  - stop and resume;
  - Undo from the toast, Activity and Done puts everything back (applier tests);
  - skipped reasons are shown.

## WP-C1 · Settings v2 and Connections · M
- **New:**
  - the Settings page (General, Places, Connections, AI & Tools, Assistant, Security, About);
  - Connections in two groups, using the catalog's category (protect vs capability);
  - the status vocabulary;
  - visible Test results that persist with their time;
  - "Folders other apps manage" (the docker-mounts row) with health = scan freshness and no network check.
- **Reuse:** integrations routes (enable, test, secret), the write-only key store, the catalog, volumes,
  rules, auth.
- **Acceptance:**
  - Test always ends in a visible pass or fail line;
  - the docker-mounts row can't show "no address";
  - every section fits on one screen at 1440 × 900 without jargon (review against PRODUCT.md §10).
- **Cutover C1:** the v1 Settings modal links to the new page (announce).

## WP-C2 · Installs from the UI · M
- **New:**
  - `installer serve` (the existing installer in a long-running mode, compose profile on by default,
    egress only to `allowed_hosts`): it picks up approved installs, reports bytes and percent, retries;
  - the AI & Tools page with Install = consent, a progress bar, speed and time left;
  - the host command shown only after a failure.
- **Reuse:** `tools/install.py` (fetch, verify, stage, receipts, cache), consent rows,
  `/internal/installs/:id/state`; the applier's install runner stays as an alternative.
- **Acceptance:** on a fresh install, Install → progress → Ready with no terminal; a forced network failure
  shows Retry and the fallback command; the checksums are verified as today.

## WP-H1 · Home and first run · M
- **New:**
  - the Home view (Continue, Worth a look from the nightly sweep's suggestion notes, Recent changes with
    Undo, Places with space by kind, the protection summary);
  - the first-run checklist and "Where should we start?" from a quick scan (mess score per folder: loose
    files, duplicates by size, photo density).
- **Reuse:** sweep annotations, volumes, integrations found, capabilities.
- **Acceptance:** a brand-new instance shows mockup 01's shape within 10 s of sign-in; every suggestion opens
  an organization.

## WP-M1 · Phone · M
- **New:**
  - bottom tabs;
  - sheets for the inspector, chat and Activity;
  - the Clarify swipe deck (Motion drag with elastic edges);
  - Propose as event cards and drill-down lists;
  - the sticky totals sheet.
- **Acceptance:**
  - mockups 17–19 at 390 × 844;
  - 44 px targets;
  - every gesture has a button;
  - Android Chrome and iOS Safari long-press both work (the iOS gap from phase 3 is closed with the app's own
    long-press on rows).

## WP-X1 · Accessibility and QA · M (runs alongside from WP-S1 on)
- axe checks in CI on the gallery and the main screens;
- keyboard e2e for the flow;
- screen-reader names (tree, progress, stepper, toasts);
- reduced-motion snapshots;
- Playwright screenshot tests for each mockup-equivalent screen with synthetic data (`waved/gen_library.py`
  style);
- `docs/screenshots` regenerated.

## WP-Z · Cutover and clean-up · S
- **C2:** organizations replace the photo board and the files cards in v2 (announce).
- **C3:** v2 becomes the default after the parity checklist (every feature in PRODUCT.md §14 mapped and
  working); `ui.shell=v1` kept one release as a fallback (announce).
- Then remove the v1 shell, the board, the card board, the global question stack and the Settings modal;
  update README, docs/operations.md and the screenshots.

## Risks
- **Versions rename ordering in the applier** (WP-F2): needs a validator test; small change if refused.
- **GPU contention** with Ollama and other stacks: every GPU step needs a named waiting state (WP-P4,
  WP-S2).
- **No LLM available:** naming, folder kinds and scheme explanations need rule-based fallbacks (WP-P1, F1, P2).
- **Scale:** facets and previews on 100k photos need indexed aggregates (WP-P2 budget of 300 ms on 10k;
  measure at 100k).
- **Motion's bundle cost:** measured in WP-D0, with lazy features.
- **Reverse geocoding data** is a new pinned download (through consent).
