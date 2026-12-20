# Operations

How each feature works, how to run and serve it, and how to test it.

## Photos organizer

Right-click a folder → **Organize photos here…** (or the photo button in the toolbar, or select
items → **Organize photos in these…**). The board opens for that folder.

1. **Analysis job** (persistent, resumable, pause/cancel, incremental). Each photo is read once:
   SHA-1, a 1024 px JPEG through libvips **with HEIC** (libheif + libde265), the camera's
   embedded preview for RAW, 256-bit pHash and dHash, sharpness and clipping. Metadata comes from
   one long-running exiftool. The image goes to Immich ML for a SigLIP2 vector
   (`ViT-SO400M-16-SigLIP2-384__webli`, 1152 values, stored fp16) and faces (`antelopev2`).
   Cache keys: (SHA-1, model, preprocessing version) for analyses, and path + size + mtime → SHA-1,
   so a re-run reads only changed files. Moves made by `apply-plan` are followed without
   re-reading (`data/plans/<id>.applied.jsonl`).
   Junk never enters a plan: `._*`, `.DS_Store`, photos under 200 px on the short side,
   `@eaDir`, `#snapshot`, `#recycle`, hidden, cache and code folders, and app packages such as
   `*.photoslibrary`.
   **Which model** (docs/providers.md): the built-in SigLIP 2 through ONNX Runtime (So400m/16-384 on a GPU,
   Base/16-256 on the CPU) once its download is approved in Settings -> Tools, with YuNet for faces;
   Immich's ML service only when `AFS_IMMICH_ML_URL` is set and no built-in model is installed (or pinned).
   With neither, photos run on rules, hashes and quality only. Each model is its own embedding space;
   switching re-embeds the analysed photos first (`embeddings.reembed`). The analysis runs as a unified
   job (`jobs.db`): one gpu job at a time, resumed after a restart or by another worker.
2. **Classifier.** Zero-shot against ten folders with 7–9 prompts each, nudged by face and camera
   cues. A device screenshot (Apple's screenshot tag, a screenshot file name, a phone-screen-sized PNG
   without a camera) is evidence of how the image was made, not of what it shows: it is the prior of the
   **screen check** (`classify.screen_check`, source `screen`), which runs for those and for any photo
   the folders read as a screenshot. Its own prompt groups (app, chat and web UI; forwards such as
   newspaper pages, notices, posters, greetings and tips; documents photographed on paper; people) and
   every other folder's vector, plus the thumbnail (a light flat background for UI, dense texture
   against) and faces of 1 % of the frame or more (people), decide; content has to win clearly
   (0.45 and 0.10 ahead of the UI reading) or the capture stays in Screenshots. A screenshot of a family
   photo is a family photo; only screens dominated by app or web UI stay Screenshots. Without an image
   model the screenshot rules decide on their own. Once there are 30+ labels, **Train** fits a logistic-regression head on
   the vectors, started from and pulled towards the zero-shot weights, calibrated with temperature
   scaling; each folder files photos on its own only above the threshold that keeps 5-fold
   held-out precision at 95 % (folders with fewer than 10 labels keep the zero-shot threshold).
   Below the threshold, or within 0.10 of the runner-up, a photo is **Unsure**.
3. **Tags**: three of ~1,000 terms (dishes, events, documents, places, ...) matched by text
   embedding. Optional **vision tags** for Unsure photos and one photo per stack come from Ollama
   `qwen3.5:4b` with `think:false` and a JSON-schema format; it checks `/api/ps` first and waits
   while another model of 9 GB or more is loaded.
4. **Board**: totals, the **Sort** button, folder cards (rename or add folders with a
   description; the description becomes the prompts), a heap that streams real thumbnails into
   the cards while the job runs (off with reduced motion), a search dock (tags, or by meaning:
   "dog at the beach"), Review (keys 1–0, A, Shift+Enter accepts the page, labels train the head)
   and Duplicates (exact SHA-1 and strict pHash copies count as space to free, keep-best =
   largest, has EXIF/GPS, not a WhatsApp re-compress; similar shots within 5 minutes on the same
   camera become stacks with a top pick and never count).
5. **Sort**: the plan preview (destination, group by year, duplicates → folder / Recycle Bin /
   leave, unsure → leave / folder) then **Send to Claude**. When the thread turns done, the
   board plays the finish moment.

Plan rules (tested in `worker/tests/test_plan.py`): bundles move together (Live Photos by Apple
ContentIdentifier, else HEIC/JPG + MOV by base name; `.AAE` incl. `IMG_O`/`IMG_E`; XMP as
`IMG.xmp` and `IMG.jpg.xmp`; Takeout JSON incl. truncated and misplaced-`(1)` names); clashes are
found case-folded and NFC-normalised and resolved with " (2)", " (3)" for the whole bundle; nothing
moves into its own subtree or across shares; every path is under a NAS root; `media/adult` is left
out of suggestions and warns when chosen.

**Events** (the old design): the old board still groups events with the 12-hour rule for its Sort; the
organize workspace below uses the events engine.

**Categories** (decision 3, since redesign wave 2): Selfies, Family & friends, Food, Nature & views, Places &
sights, Pets & animals, Things & shopping, Screenshots, Forwards & memes, Receipts & docs, and **Other**, which is
always there (photos that fit nothing, by decision; *Unsure* is the model not being sure). "Events & weddings"
and "Travel" are replaced by events: photos.db migration 2 renames Travel to Places & sights (with its labels),
keeps the Events labels aside (`labels_retired`) and retrains a trained head once from the same labels. Custom
categories stay. Zero-shot never predicts Other; a trained head learns it from ten or more labels.

**With integrations** (docs/integrations.md): the plan preview says how many photos are already in Immich
(by SHA-1; a badge only, Immich's copy never counts as the kept one), folders another app owns (Immich's
library, a Plex or *arr library) are never scanned, and every plan declares its duplicate groups' keepers.
People names from Immich (P3) only when the Immich integration has names turned on, with the face-model
licence notice.

**Next** (not in v1):
- People by face vector (YuNet, then SFace) without Immich (events use the mix of faces until then).
- Desktop Trash: off the NAS, recycled items sit in one plan folder with one `.trashinfo`, not one entry per
  item. The XDG Trash spec ties each `.trashinfo` to a top-level entry of `Trash/files`, so per-item entries
  would put every item at the top level (losing the per-plan folder that undo and inspection use) and need
  the same naming rule in the server, the worker and the applier's validator. Restore with `afs-apply undo`.


## Photos in the organize workspace (redesign wave 2)

In the new design a photos organization goes Understand → Clarify → Propose → Apply → Done
(docs/shell-v2.md has the code's side). The worker's photos analysis (SigLIP 2, YuNet, pHash, the classifier,
bundles) is unchanged; on top of it:

- **Understand** shows every step with its own numbers (files found, dates and places read, photos understood with
  the rate, faces found), then events and similar shots (timed, in the job's finishing phase), what was left out
  (tiny images, folders another app manages, hidden folders) and findings as they come. **Describe the hard ones
  too?** (on by default when the vision model is in Ollama) runs the vision model on the photos the classifier
  can't place once reading is done; it waits while another large model is loaded and says so; what it describes
  leaves Unsure.
- **Events** (`worker/afs_worker/events.py`): photos split on locally adaptive time gaps (night hours count 0.3),
  home is where the photos are on the most days, days away from home in a row are one trip (going home ends it; a
  stray photo from home doesn't), neighbouring runs with the same people and alike scenes merge, a sharp change of
  scene at a pause splits; an event has 15 photos, or 8 with several people. Screenshots, documents, forwards and
  photos dated only by their file time never make events. Types: trip, outing, occasion, day. Names: the place
  and month ("Lake Tahoe · Jul 2024") from the offline city list or Immich's city, an occasion from the photos'
  tags, else the dates ("Sat 9 Mar · 88 photos"); the local model may polish a name from the same facts only (a
  title naming anything not in them is refused). A name that is a guess becomes a Clarify question. Rename, merge,
  split (by day or at a photo), not an event, and photos dragged in or out are rules for the library that match
  events by their photos, so Look again keeps them.
- **Place names** (decision 7): the GeoNames list of towns over 1,000 people is a pinned download
  (`manifests/tools.json`, `geonames-cities1000`, from download.geonames.org). Install in the workspace or in
  Settings → AI & Tools is the consent; the installer service fetches and verifies it. GeoNames republishes the
  file daily and publishes no checksum or signature, so the pin is one day's copy (a verified copy of it in
  `AFS_DOWNLOAD_CACHE` installs without the network). Since wave 3 the entry is marked `republished: daily`: a fresh
  download that no longer matches the pin is never installed on its own and never refused for good. The installer
  keeps it by its sha256 (the cache, else `data/tools/.observed/`) and reports `needs_checksum` with the file's
  checksum, size and Last-Modified date; the card asks **Approve this exact file** (session + CSRF,
  `POST /api/v1/tools/installs/:id/checksum`); the approval is bound to that sha256, the installer installs the kept
  copy (no second download) and the receipt records `pinned_sha256` and `approved_sha256`. A different file than the
  one approved is never installed (trust on first use, decided by the admin). Until it is installed, events are
  named from the dates and Immich's city (when the Immich integration is on and has the photo).
- **Schemes in Claude's words** (wave 3): after the analysis, when the GPU is free, the local model words why each
  suggested scheme fits, from the same numbers the rules used; a line with a number not in them is refused and the
  rules' line stays. Cached per scheme and numbers; marked "by Claude, locally".
- **Clarify:** at most seven questions on one page, best first, with photos: what to call an event (P2), one event
  or two when it was close (P6), where screenshots go (P7), camera shoots apart from phone photos (P8), names from
  Immich (P3, gated). The rest, and every default (content groups inside events over 60 photos, copies to the
  Recycle Bin, unsure photos to Other, the folder-name format), are shown as assumptions with Change. Each answer
  updates "The proposal so far" at once; **Show me the proposal** uses the defaults for the rest.
- **Propose:** the folders you will end up with (default structure: Events/<year>/<event>/<content> and
  Everyday/<content>, decision 4: when 40 % or more of the photos are in events, else the best scheme), with
  Screenshots, Forwards & memes, Receipts & documents and camera shoots as their own folders and copies in the
  Recycle Bin. **Structure:** facets with counts and samples, a stack of levels (year, month, event, content,
  place, camera, source, people) with a live preview, options (name format, small groups to Other, big folders by
  date) and 2-4 suggested schemes with why they fit; "Use this structure" is a rule for the folder, "Save as a
  scheme" a global one. **Duplicates:** Keep the best of all N; per group Keep best or Keep all (Keep top pick,
  Keep 2, Keep all for similar shots); per photo Keep this, Recycle, Not a duplicate (a rule; never grouped
  again). Every group keeps one copy whatever is chosen, and the plan declares the groups for the applier.
- **Approve** compiles the proposal into one plan (`/jobs/:id/plan` with `proposal: true`): the same bundles,
  clash handling and validator as before. The tree of each revision is stored next to it
  (`organization_trees`): Done shows before and after from it.

## Files in the organize workspace (redesign wave 3)

A files organization goes Understand → Clarify → Propose → Refine → Apply → Done like a photos one
(docs/shell-v2.md has the code's side). The analysis is the files organizer's (below); on top of it:

- **Understand** (`worker/afs_worker/understand.py`, WP-F1) says what each part of the folder is: one row per top
  folder, the zips already extracted next to their folder, and the loose files. Kinds: code project, git repository,
  document collection, photo dump, music albums, media library, videos, backup copy, backup repository or
  database, app library, another app's folder, already extracted, download wrapper, installers, mixed, loose files,
  empty. Signals, cheapest first: the unit detectors' markers, statistics (the kind mix, a sibling the part is
  mostly a copy of, measured from the exact duplicates, dates unless most files share one day, which is a copy
  date), a sample of at most 120 files (names and the first 1 KB or page with the built-in readers; JPEG camera
  fields for photo dumps; a protected file is never opened), and the local model (`summaries.model`, think off, a
  JSON schema, `/api/ps` checked first and skipped with the reason when another large model is loaded) only for
  rows the rules are unsure about and for the "why" of document collections, mixed folders and loose files; it
  never overrides a unit's markers or a measured overlap, and an answer over 15 words is refused. Answers are
  cached by the part's signature. Every row has a "why" of at most 15 words.
- **Treatments:** kept whole (units: nothing inside is ever suggested; the rebuildable-caches offer is the one
  exception, off by default, with its size), organize as photos (the files proposal leaves it alone; Start opens a
  photos organization for it), tidy (duplicates, versions, junk, empty folders, wrappers inside), a question for a
  backup copy ("a copy you keep as-is, or a folder you still use?": kept as-is loses only exact copies of files kept
  elsewhere, and junk; the copy kept is never the backup's), unwrap, recycle the zip, sort the loose files, left
  alone (another app's folders, backup repositories, databases: a correction can't change that). Clicking a row's
  label changes its treatment: a rule `kind` for that path, kept for the folder.
- **One proposal** (`worker/afs_worker/files_proposal.py`, WP-F2): every card's work compiled from one analysis,
  filtered by the parts' treatments, with structure always considered (loose files into existing folders first,
  then by type, a type folder split by the word the names start with when five or more share it; document
  collections and code projects grouped at the top when the folder is messy, each a whole-folder move). No toggle
  re-runs anything: the owner's decisions (a change off or on, the caches offer, another version kept, an item left
  where it is, dragged elsewhere, recycled, a proposed folder renamed) are kept per folder in `files_decisions` and
  survive Look again. **Versions** keep the newest (or the one you choose) under the original name and move the
  others to `_versions/` named with their dates ("Report (11 Feb 2024).docx"); the set follows the loose files'
  structure. The op that frees the original name runs first: `plan.order_ops` sorts them, and the validator (the
  worker's and the applier's shared one, code `freed_later`) refuses a plan that takes a name before it is freed.
  The applier also treats a name freed earlier in the same bundle as free, and on a resume the journal (not the
  source, which the rename may have re-used) decides what is done.
- **Trees and totals:** `GET /organize/runs/:id/proposal` (the After and Before trees with NEW / MOVED / RENAMED /
  KEPT WHOLE / KEPT AS-IS / AS PHOTOS / UNWRAPPED tags and a reason on every change, the changes by reason, the
  totals: changes, moves, renames, new folders, to the Recycle Bin, items at the top, loose files and duplicate
  groups before and after); unchanged folders are folded and open on demand (`/node`). Approve compiles this
  proposal (`/organize/runs/:id/plan` with `proposal: true`); the old design's cards and Accept are unchanged.
- **Refine with Claude** (WP-R1): a note on a node or on the whole proposal is saved at once and waits; **Revise**
  sends the pending ones as one message in the organization's thread (`action.type` `revise`), offered like any
  message (an interactive session first, the background agent after its grace period). The listener prints
  `kind=revise org=<id> rev=<n>`; `afs org show <org>` reads the request and `afs org revise <org> …` posts revision
  N+1 as edits (move, leave, recycle, rename, change, caches, keep a version) or a plan. The worker checks every
  path against what it read and the shared validator checks the compiled plan; a refused revision keeps nothing.
  Each revision's tree and decisions are stored (`organization_trees`, column `state`): the tree shows what changed
  since the revision before (added, changed, removed: a bar, a colour and the word), and **Go back** restores an
  earlier revision's decisions as the next revision. Direct edits never wait for Claude.
- **Apply and Done** (WP-A1): the applier reports progress from its journal as it applies (`POST
  /api/v1/applier/plans/:id/progress`, at most every 0.5 s): done of total, counts by op, done per destination
  folder, the latest changes and every skipped item with a reason code (changed, gone, taken, blocked, keeper,
  cross). **Stop after this file** (`POST /api/v1/organizations/:id/stop`, session + CSRF) is answered in the next
  progress reply and on the applier stream (`plan.stop`); the applier stops between two files, reports the plan
  `stopped` (what is done stays), and the organization waits at Apply ("Stopped at 52% · resume or undo"):
  **Resume** sets the plan approved again and the journal carries on; **Undo what's done** puts it back. Done shows
  the totals from the results and the approved revision's tree, before and after, the skipped items, About undo
  and What I learned.

## The new design, organizations and Activity (redesign waves 1-4)

The new design is the default since redesign wave 4 (`ui.shell` = `v2`); the previous design stays one release as a
fallback (Settings → General → Design, or the palette's **Switch back to the previous design**; the previous
design's Settings has **Use the new design**). docs/shell-v2.md describes it and its extension points. Both designs
use the same API.

- **Organizations** (`/api/v1/organizations`): every organize session, with the stages Understand → Clarify →
  Propose → Refine → Apply → Done and one server-side state machine. Starting on a folder that already has an
  open organization resumes it, from any browser. Each wraps the worker's photos job and files run for its folders
  (the existing photos jobs and files runs were imported once, in Propose or Ready, or done, failed or undone by
  their plan). The old design's Sort and Apply count as the organization's approval. **Look again** re-reads only
  what changed and keeps answers, edits and notes; an organization whose files changed after the proposal says
  *Files changed · look again*. Approve and Undo need the session and its CSRF token, as every approval does.
- **Truthful status:** the sidebar, Home and Activity show the organization's status line; the applier's result
  moves it at once (a conversation about it follows); running work that stops reporting for 60 s says
  *Not responding* (with Retry = Look again).
- **Activity** (`GET /api/v1/activity`): now (with done of total, speed and time left), needs you, and history with
  Undo while the applier service can.
- **Home** (`GET /api/v1/home`): on a fresh instance, the first-run checklist and "Where should we start?" from a
  quick scan of the index (in a worker thread; cached 15 minutes); afterwards Continue, Worth a look (the nightly
  sweep's notes), Recent changes with Undo, places with space by kind and what is protected.
- **Connections:** every Test keeps its result and time (`last_test` on each row).
- **Installs:** Install in the app hands the request to the always-on installer service (docs/providers.md); a
  request approved earlier is never started on its own and waits for **Install now**.

## The Claude-first engine, wave 1 (foundations: nothing leaves the machine)

Contracts first: `schemas/` gains attrs.v1, profile.v1, vocab.v1, recipe.v1, labels.v1, verdicts.v1, rule.v2 (every
rule.v1 loads unchanged), narrative.v1, content-consent.v1, ledger.v1 and, agent-neutral (Claude Code is the default
background agent, others may be chosen): agent-task.v1 (the design's claude-task.v1), agent-provider.v1 (capability
flags: vision, structured output, tools; easy/normal/hard tiers with their models; the easy tier's gate) and
model-routing.v1 (a starting tier per task kind, escalation by measured difficulty). For wave 2: spend.v1 (per
conversation, organization, task or day; no money limit unless the owner sets one) and agent-step.v1 (per-step events).
Each has valid and invalid fixtures in `server/test/fixtures/schemas/`.

- **Attributes** (worker photos.db, migration 3): `attrs` by SHA-1 with their provenance, `mentions` (identifiers as a
  hash and the last four), `ctx`, `facet_labels`, `crop_vecs`, and the `attr_best` view (owner > rule > agent_review >
  agent > head > zero_shot > local > heuristic > parser > meta > fs). Extractors (`afs_worker/attributes`) declare name,
  version, cost, privacy, families and whether they write a hint or a meaning facet; a new version recomputes lazily, the
  next time the item is in scope. `afs attrs <item>`; `GET /api/v1/attrs?path=|sha1=|id=`.
- **Images by what they show**: `capture_form` (camera, screenshot, scan, chat, web, export, graphic) is a hint only: it
  never files a photo (without an image model a screenshot rule only suggests) and moves a probability by at most 0.15.
  Screen captures get an inner crop (the photographic rectangle without the app's bars), embedded alongside the whole
  image; when the capture reads as a screen, a clear reading of the crop names what it shows. A capture whose crop
  matches a camera photo of the same job (cosine 0.92) shows in Duplicates as "A screenshot of a photo you have", kept
  by default. Analyses made before crops existed get them on the job's next run (read only).
- **Sensitive items**: identity, medical, legal, school records and full statements (by folder, name or first-page
  text), scans whose kind can't be read and photos that may be of a document are filed locally but never shown to an
  agent below Deep, and then only as redacted text; no first-page thumbnail either. Adult or private folders are Local
  only. The rules are the `sensitive` section of `manifests/protected-paths.json`.
- **Consent and the ledger** (server app.db, migration 010): `content_consent` per place and organization,
  `agent_ledger`, `agent_tasks`. Contact sheets and snippets need the organization at Samples: the organization's
  Claude card (Understand, and the Notes rail) sets it, shows what is sent and previews it; place defaults are in
  Settings → Assistant → What Claude may see, per place.
- **The agent work queue, spend and the profile** (migration 011: `agent_queue`, `agent_spend`, `agent_task_retry`,
  `library_profiles`, `library_people`, `library_entities`; worker migration 4: the sampling frame and sample batches).
  docs/agent.md, "The agent work queue". No money limit by default.
  `GET|PUT /api/v1/organizations/<org>/consent` (PUT: session + CSRF; Deep only per place, `PUT /api/v1/consent/places`
  with `confirm_deep`), `/ledger`, `/tasks`, `/spend`.
- **The new UI's backend**: first pages of PDF and Word (and other office) files from the worker (`/api/v1/thumb`;
  cached by content; never protected or sensitive files); `GET /api/v1/index/breakdown?path=` (a folder's files and
  bytes by kind, recursively, from the index; the inspector's What's inside and Home's place meters); `GET|PUT|DELETE
  /api/v1/notes?path=` (your own note: kind note, author user:<id>; agents can't write one).
- **Evaluation**: `python3 worker/tests/bench/run.py` (in `scripts/dev.sh check`) runs the synthetic benchmark offline
  and fails on the hard gates (no sensitive leak, no identifier leak, the ledger matching the files, no capture filed by
  its form). `python -m tests.bench.labelled_set --db <copy of photos.db> --index <index.json> --labels <labels>` scores
  an owner-labelled image set (inside the worker image when prompt texts need embedding); the labels stay outside the
  repository.

## The Claude-first engine, wave 3 (placing at scale)

### Text in images and scans, and the document branch (WP-C4)

- **The text reader** (`ocr.recognize`, provider `ppocr`; docs/providers.md): two pinned entries in
  `manifests/models.json`, one per device. Install in Settings → AI & Tools (**Read text in images**) or on the card in a
  photos organization's Understand rail (**Read the text in screenshots and scans?**) is the consent; the installer
  service fetches every file from the pinned Hugging Face revision and checks its sha256 (a verified copy in
  `AFS_DOWNLOAD_CACHE` installs without the network). Without it nothing changes.
- **What it reads** (`attributes/ocr.py`, extractor `ocr@1`, by content: a copy or a moved file reuses it, a new model
  reads again lazily): images that may be screens, documents or forwards (screen captures, scans, the classifier
  reading Receipts & docs, Forwards & memes or Screenshots, or a docs probability of 15 % or more) at 1600 px from the
  original (read only), and PDFs whose text layer is empty (their first two pages, drawn with pdftoppm). It stores
  `ocr_text` (P1: read locally; an agent only gets it redacted, in a snippet card, at the level that allows it) and `ocr`,
  numbers only: lines, characters, words, the share of the frame that is text, the mean confidence, the share of lines
  the Latin reader is unsure of (another script), the tallest line, and cue counts (chat and app words, document words,
  money, web addresses, news). A photos job reads its candidates after the inner crops ("reading the text in
  screenshots and scans") and classifies them again with it.
- **The read path:** `extractors.extract` and `extract_range` (`afs read`, summaries, Understand) return a scan's OCR text
  (`how = 'ocr'`) when its text layer is empty, and an image's when it is a candidate.
- **The screen check** (`classify.OCR_CUES`, `ocr_vote`): text the reader is unsure of, dense text, many prices push a
  capture towards Forwards & memes, document words with few app words towards Receipts & docs. What the text alone
  says (another script over 5 lines: a forward; almost no text: a photo; many clean Latin lines: a screen) is a second
  opinion: when it disagrees with the image reading the capture goes to review, never to auto (S4), and the screen
  check's auto confidence is 0.97.
- **Sensitive items** (sensitivity@2): a scan or a photo of a document read by OCR gets its tier from what it says, like a
  born-digital document (a scanned receipt is personal, a scanned passport sensitive); text in a script the reader can't
  read, and every scan while no model is installed, stay sensitive (recall over precision).
- **The document branch** (`attributes/docs.py`, extractor `docs@1`, on the text layer or the OCR text): `doc_type` (25
  rules, then the doc-type head trained on labels, then the file name), `domain`, `entity` (the issuer or employer:
  well-known institutions by their canonical short name, "JPMORGAN CHASE BANK, N.A." → Chase, else the mention without its
  legal suffix or the letterhead; the profile's alias table maps mentions when composing), `subject_person` (the
  patient, student, employee or holder, as written; the composer names a folder after a person only once the owner
  confirmed them), `period` (a tax form's tax year: a W-2 issued in January 2024 is 2023's, an Indian assessment year
  2024-25 is 2023-24; the end of a statement or billing period; a school year with its grade; else the first date, else
  the file's time at 0.4) and `doc` (amounts, the number of identifiers, the retention class, and the name a rename
  would give it, "2024-03-31 Statement - Chase.pdf"; `naming.py`, docs/organization-model.md). Mentions go to `mentions` (organisations and people as written,
  identifiers as a hash and the last four). `docs.entity_spans` is `redact.scan(ner=)`'s hook: member, patient, student
  and employee ids are redacted too.
- **Measured on the owner's 475 reviewed captures** (numbers only; the images were read on this machine and never
  viewed or sent): see "Gates on the labelled set" below.

### One composer for every family (WP-C7)

- **Facets plus a recipe** (`worker/afs_worker/composer.py`; `schemas/recipe.v1.json`): what an item is (its facets) and
  where it goes (the recipe) are kept apart, so changing the structure never re-reads a file. Built-in recipes:
  `household-v1` (documents: area → the organisation they come from, when 3 or more share it → the year once a folder
  holds more than 25; tax forms under Taxes by tax year; photos: Events → year → event → content past 60, else
  Everyday), `person-first-v1` (Family/<person> → area → organisation), `time-first-v1` (year → area) and
  `owner-first-v1` (the organization model, docs/organization-model.md: a confirmed person's own records, Identity &
  legal, Health, Education and Work, under `<person>/<area>/<kind>`; money, the home, vehicles and travel shared by area
  → kind → organisation). An agent writes its own (the structure task).
- **The Inbox** (every built-in recipe's `uncertain`): a document read below 0.7, one nothing is known about, or (with a
  person level and confirmed people) someone's own record whose owner isn't known goes to `<family>/Inbox` to review,
  never to a guessed folder, and isn't renamed. Items already in a folder the owner made are never pulled into it.
- **One folder per meaning:** a new folder that is a synonym of one the owner has at the same place (Medical for Health,
  Identification for Identity, Employment for Work, Academics for Education ...) takes the owner's spelling
  (`composer.SYNONYMS`).
- **The limits** (DECISION-TREE.md §6.4): at most 4 levels below the family folder, 3-12 folders at the top (a warning
  otherwise), no folder of fewer than 3 documents (they stay one level up; years, events and units are exempt), a
  period level only where a folder grew past `split_over`, a single-child year chain collapsed, the same facet at the
  same depth. Names: NFC, no reserved characters, at most 80 characters, case-insensitive collisions merged (SMB), the
  library's own case; a unit keeps its name.
- **The owner's folders are kept and extended:** a folder whose items share one value (purity 0.7: `Taxes` holds tax
  forms, `Kitchen` the receipts of one supplier) is an anchor; items with that value go there, by year when the anchor
  already files by year (`Taxes/2023`). Intake folders (Downloads, Desktop, Scans, Unsorted, Inbox …) are filed; other
  owner folders are left alone in `extend` mode (the default), and moving an item out of one is high impact (always
  reviewed). Units move only whole, and only when the owner says so (decision 7). A person names a folder only once the
  owner confirmed them (the server pushes the library's confirmed people and entities to the worker:
  `POST /agent/library`).
- **Patterns** (`composer.patterns`): the 15 patterns of RESEARCH.md §6 scored on the library's facets and folders;
  `propose()` compiles the four built-in recipes, best first (owner-first leads once two confirmed people have their
  own records and those are 30 % of the documents), each with why it fits, the trade-off, its tree, numbers
  (depth, breadth, folder sizes, Bergman's expected find time) and warnings.
- **In the proposals:** the files proposal files loose documents and the documents of intake folders by what they are,
  one change per destination with a reason line ("A 2023 W-2 from Acme; filed by tax year", "A statement from Chase
  (2024-03)"); the photos proposal splits Screenshots by year past 25 and Forwards & memes past 200, and files photos of
  documents by area and organisation from their OCR text (`Receipts & documents/Finance/Ally/`). The Structure tab of
  the files proposal shows the recipe in words, its numbers, the owner's folders it keeps, and the alternatives with
  Use this (`GET|PUT /api/v1/organizations/<org>/structure`).
- **Asked every run** (decisions 6 and 8): P9 "Screenshots of photos: with the photos, or kept in Screenshots?" in every
  photos organization with captures that show a photo, and F10 "Rename N documents to one pattern?" with an example per
  kind ("2024-03-31 Statement - Chase.pdf"). The last answer is the default; the question comes back on the next run.
  Photos, units and other apps' files are never renamed. The names (`composer.name_for`, `naming.py`): `<date> <What> -
  <issuer> - <Person>.<ext>`, the date as precise as the document (YYYY-MM-DD, YYYY-MM, a tax year; never the file's
  time, never a made-up day), the issuer and the person left out when the folders already say them, a person only once
  confirmed, no identifiers; identity documents get no date; the pages of one scan are numbered "- Page 01", other
  copies " (2)". The extractor's version went to 2 with these names, so documents are re-read lazily.
- **Copies with meaning:** a duplicate set with one copy in each of several top folders the owner made (a form prepared
  for each person) is offered off; copies in intake piles and stray copies stay on (`files_proposal._deliberate_copies`).

### Claude's labels train the heads (WP-C8)

- **The label task** (`labels.v1`, Samples): `afs sample <org> --purpose label`, the sheets and snippets, then
  `afs org label <org> --batch <b…> --from …`. Labels refer to tiles (the sheet's numbers, mapped to the batch) or ids
  of the organization's batches, never paths; images map subjects to the photo folders (`moment.people` → Family &
  friends). They are `facet_labels` with source `agent`; the owner's labels always win.
- **The heads** (`attributes/heads.py`, photos.db migration 5 `facet_heads`): the **screen head** reads the screen check's
  own readings (the whole capture and its inner crop) and the OCR numbers; the **doc-type head** reads hashed word and
  word-pair counts of a document's text. Both are `classify.train_head` (multinomial logistic regression, temperature
  scaling); the screen head's auto band is set for 99 % precision on held-out labels (the 1 % wrong-at-auto gate), the
  doc-type head's for 95 %. 20 % of the agent's labels are held out of training (a stable hash) and reported. A head
  retrains at 30 labels, then every 500 new ones, and is used only when its held-out accuracy beats the reading it would
  replace by a point.

### The review and audit loop (WP-C9)

- **Review** (`afs org review <org> [--family image|document]`, Samples): batches of the review band (the local models
  unsure, the image reading and the text's vote disagreeing, a document without a sure type), hardest first, never
  sensitive items, the proposed label on each tile; `afs org verdict … --from <verdicts.v1>`: `ok` (it becomes auto; an
  agreement label), `change` with a value and a reason (a training label, or a question when the local reading was
  confident: they disagree), `unsure` (a question), `sensitive` (kept away from every later sheet). A review that
  leaves part of the band queues another review task.
- **Audit** (`afs org audit <org>`): a blind batch of 1 % of the auto placements (at least 100 or all, at most 500), no
  label shown, not even in the batch; the agent says what each item is and the worker scores it: "96 of 100 checked
  placements were right" with the Wilson 95 % interval (`GET /api/v1/organizations/<org>/review`, the Claude card's
  "What Claude checked").
- **Difficulty routing** uses the review band's measured agreement (image reading vs the text's vote) and margin
  (`/agent/difficulty`) for the label and review tasks, and each review batch's own numbers; the queue offers the next
  task when one waits for Samples consent.
- **The easy tier** (Haiku-class) stays off: its gate needs a run on the owner's labelled place at Samples consent (none
  is set). How to run it: docs/agent.md, "The easy tier's gate".

### Gates on the labelled set (the owner's 475 reviewed captures)

Numbers only: the images were read on this machine for their OCR numbers and never viewed or sent.

| | accuracy | Screenshots precision | recall S / P / F / D | wrong at auto |
|---|---|---|---|---|
| wave 2 (no OCR, auto at 0.95) | 91.6 % | 0.899 | 0.947 / 0.955 / 0.868 / 0.846 | 1.3 % (249 auto) |
| with OCR (cues, vote, auto at 0.97) | 92.2 % | 0.914 | 0.938 / 0.955 / 0.903 / 0.846 | 0.8 % (229 auto) |
| with OCR, filed without review (389; 86 go to Claude's review) | 96.1 % | 0.960 | 0.979 / 0.960 / 0.944 / 0.895 | 0.8 % |
| wave 4: + the document vote, filed without review (384; 91 to review) | 96.4 % | 0.964 | 0.979 / 0.960 / 0.944 / **0.944** | 0.8 % |
| the screen head on the owner's labels (5-fold, 380 per fold) | 94.3 % | 0.938 | 0.956 / 0.990 / 0.926 / 0.846 | 0.8 % (99 % thresholds) |

The cues were chosen on the even-numbered half and checked on the odd half (filed without review: 96.0 % and 96.3 %).
The gates (Screenshots precision 0.95, documents recall 0.90, wrong at auto 1 %) hold for what the local pipeline files
on its own, except documents recall (0.895); the review band's outcome needs Claude's look at Samples consent.

## The Claude-first engine, wave 4 (dialogue, explanation, learning; chat follows the consent levels)

### Chat follows the consent levels (DECISIONS 9)

docs/agent.md, "Chat follows the consent levels", has the whole story and the exact commands. In short: a conversation
starts at its place's level (Names by default), an agent gets names and metadata only there, and when an answer needs
content it asks with a consent card (Allow once, Allow for this folder, Don't). Every grant and every derivative handed
out in a conversation is in the ledger with its thread ("Claude sees" in the composer). Migration 012 (`chat_consent`,
`agent_ledger.thread`).

### Questions with evidence (WP-C10)

- **Every question shows what it is about.** `afs ask … --evidence <b…#n | #id | SHA-1 | path>...` (up to 12) attaches what
  Claude looked at; `--org <o>` asks at that organization's Clarify (the photos part for images, else the files part) and
  `--reach N` says how many items the answer decides. Clarify (and the phone deck) shows images as thumbnails and
  documents as redacted snippets, read on this machine for the owner (`GET /api/questions/<id>/evidence`; nothing is sent).
- **Claude's review asks become questions.** A review verdict that was `unsure`, or a `change` against a confident local
  reading, is an "ask": photos become **RV** cards in their photos organization (grouped by what they were filed as and
  what Claude saw, the photos as evidence), documents **RD** cards in their folder's files organization (the redacted
  snippets as evidence). The answer is the owner's label (it always wins) and re-plans.
- **New generators:** **F11** a backup that holds code projects: pull them out whole into `Code/`, or keep the backup as it
  was (the default, decision 7; the answer moves each project as one folder); **F12** two owner folders whose names mean the
  same (`Docs` and `Documents`): merge them (the default keeps both; a merge moves what is inside, and a name already there
  stays put); **PF** from the library profile, at the organization's Clarify: a person Claude found (name folders after
  them, a different name, or never) and two names of one entity (merged in the profile and the library).
- **On the benchmark** (`worker/tests/bench/run.py`, one files organization of the 115-item library plus a laptop backup
  and a Docs folder): 6 questions shown (at most 7), every one with evidence; the median reach is 2.5 (the 20 of EVAL.md
  §1.3 is a target for the 5,000-item benchmark; this first part is too small to reach it).

### Narrative, Revise by looking, rules that persist (WP-C11)

- **The narrative** (`afs-explain`, the narrative task at the end of every depth's queue): `afs org narrative <o> --set
  '<narrative.v1>'` posts what each folder is and why it is split this way, what was left in place, what Claude assumed
  and what it couldn't tell, every claim cited (`folder:` map nodes, `doc:`/`img:`/`sheet:` items the organization gave
  the agent, `answer:`, `note:`, `change:`, `rule:`, `path:`). A claim citing what was never given refuses the whole
  narrative with every reason (migration 013, `agent_narratives`). Propose (the files rail) and Done show it in Claude's
  voice; the reason line of each move stays deterministic (the composer's, no tokens).
- **Revise by looking** (`afs-revise`): Claude looks at the items a note is on first (`afs org sheet --folder`, `afs read
  --org`, at Samples), decides whether the note is about what things are or where they go, and acts with `--label
  <path>=<doc type>` (files) or `--category` (photos), a proposed rule, or a recipe (`afs org propose-structure --set`).
  Each note is resolved with a line saying what Claude saw (`--resolution <note id>="…"`), shown under the note.
- **Rules that persist** (rule.v2, worker migration 6 `rules_v2`): a rule decides facets (`sets`), never paths, by attribute
  predicates, an entity alias, a name glob or a prototype, in a scope (global, a place, an organization). `afs org rules
  <o> test|propose --from rule.json` simulates (matched, changed, precision on labelled items) and proposes; a proposed
  rule changes nothing and is asked at Clarify (**R2**, "Make this a rule?", the default No). On, its values are written as
  source `rule` (they win over every reading but the owner's) for the organization's items and, lazily, for new items of
  any organization when they are composed. **Forget** removes every value it wrote, so the next revision is as if it never
  existed. Settings, Understand and Done list the rules with Simulate, Turn on, Turn off and Forget
  (`/api/v1/rules2`).
- **Across organizations:** people and entities the owner confirmed (and merged) are the library's, so the next
  organization starts knowing them (`afs org profile` shows the library); rules that are on apply wherever they fit.

### Cheaper bulk passes and night scheduling (WP-C12b)

- **Deep work runs at night** (`agent.night.start` 22:00, `agent.night.end` 07:00): a Deep organization's tasks wait
  ("Deep work runs at night (22:00–07:00, not 01:45–02:45 or 03:20–04:20): next at 22:00") and never start in the busy
  windows, `agent.night.avoid` (01:45–02:45 by default, for a 02:00 system update) and the index crawl's own window (from 10
  minutes before `index.schedule` to 50 minutes after). While Deep work runs at night the background agent takes
  `agent.night.concurrency` (2) runs at a time, and a Deep queue runs its label, review and audit tasks two at a time.
  Quick and Thorough run any time, one run at a time.
- **Haiku-first** (the easy tier): label, review and audit start at easy only once the easy tier passed the labelled-set
  gate within 2 points of the normal tier; until then they run on normal, and Settings → Assistant says why (the test sends
  small thumbnails of the labelled images, so it needs Samples on that folder's organization, which none has) and how to
  run it. `afs routing easy-gate --from report.json` records both tiers' scores; the server decides from the numbers.
  When the easy tier reviews, what it changed or was unsure of is re-checked on the normal tier (a re-check review task).

### Live evaluation and drift (WP-C13b)

- **How it went** (`GET /api/v1/organizations/<org>/metrics`, Done, and each organization's line in Activity → History):
  corrections per 100 items by facet, the audit badge ("Audited 100 placements: 96 right (90–98 %)"), questions and the
  median number of items an answer decided, the revision approved, cost against the estimate, and what Claude saw.
- **Corrections** (worker migration 6 `corrections`): the owner's label that differs from the reading, a photo moved to
  another category, a file sent elsewhere or kept in Refine. **Drift:** a facet corrected in more than 5 % of the items of
  the last two organizations is demoted (photos at auto are placed at assume and listed; documents go to review) until it
  holds again; Done says so.
- **The owner's labels are evaluation data:** a retrained head must be at least as right as the one in use on the held-out
  items the owner labelled, or the old one stays.
- **The live gate:** `node scripts/live-eval.mjs` (in `scripts/dev.sh check`) says when the runner's prompt, the skills, the
  serving rules or the routing changed since the last recorded live run on the synthetic benchmark; with `AFS_RELEASE=1` it
  fails until a run that is no worse on the §1 gates is recorded (`--record result.json`). docs/benchmarks.md has how.
- **Documents recall** on the owner's labelled captures (numbers only): the text's document vote (document words and an
  amount, few app words, an image reading of a screen or a forward under 0.9) sends such captures to Claude's review instead
  of a folder. Filed without review: documents recall **0.895 → 0.944** (gate 0.90), Screenshots precision 0.960 → 0.964,
  accuracy 96.1 → 96.4 %, wrong at auto 0.8 % (unchanged); 91 items go to Claude's review instead of 86. On the halves:
  even 0.80 → 0.889, odd 1.0 → 1.0.

## Plans, approvals and the applier

Every change is a plan, and only the applier (`afs-apply`, Python stdlib) carries plans out. The web
app and the worker only read your files.

- **Where plans come from.** Organizers (Photos, Files) return a draft from the worker; drag and drop,
  rename, new folder and trash in Files become a one-plan draft on the server. The server is the only
  writer of `data/server/plans/<id>.json` (canonical JSON, written once; ids are `p` + 12 hex digits,
  and phase 1's `p` + 6 still work).
- **Approval.** Sending a plan from its preview, or dropping, renaming or trashing something in the
  app, is the approval: the server records it bound to the plan file's sha256. Approvals need a
  signed-in session and the page's CSRF token; the agent, applier and worker tokens get 403 there.
- **Who applies it** (`applier.mode`, Settings -> Agent):
  - `auto` (default): the applier service (`afs-apply serve`, a host service or the `applier`
    container) applies it at once. A toast follows it ("Moving 3 items…", then "Moved 3 items · Undo ·
    Details"); the chat panel never opens by itself (Details opens the conversation). The conversation
    keeps one status line per plan that updates in place, and its status ends as done, failed or undone,
    whoever ran it (the service, or `afs-apply` on the host). No agent is offered it.
  - `agent`, shown as "Send every change through Claude": the request goes to Claude with its plan id
    (`afs-listen` prints `plan=<id>`), and Claude runs `afs-apply <id>`.
  - Copies, moves across volumes or filesystems, and free-form requests always go to Claude.
- **The applier** fetches the plan through the API with the applier token, hashes the bytes it got and
  refuses them unless that sha256 matches the approval. Its policy comes from its own settings, never
  from the plan: `AFS_WRITABLE_VOLUMES`, `AFS_RECYCLE`, `AFS_HOME_PREFIXES`. It:
  - renames only (renameat2 NOREPLACE where supported, otherwise a free-name check right before each
    rename); never copies, overwrites or deletes;
  - refuses the whole plan (exit 1) for: an unknown op, a path that isn't absolute and normalised, a
    path off the writable volumes, a volume root, a move into its own subtree, a rename that leaves
    its folder, a file move whose destination drops its extension (a folder given as the destination:
    `lost_extension`), a move across volumes or filesystems, a recycle outside the plan's own folder in the
    volume's bin, another op into a bin, two ops on one source or one target (case-folded, NFC), an op
    inside an earlier move or a recycled folder, a split bundle, an op inside a unit (it moves only
    whole), and a duplicate group that would have no copy left outside the bins;
  - checks each source again right before its rename: it must exist with the size and mtime it had
    when planned, the target must be free, the move must stay on one filesystem, and a recycle must
    still leave another copy of its group. A bundle with a problem is skipped whole (exit 2);
  - journals every step in `AFS_STATE_DIR` (host-only; no container mounts it):
    `<date>-agentic-filesystem-<organizer>-<plan>/log.jsonl`. Runs are idempotent: an interrupted run
    resumes, and a stopped service resumes plans left "applying";
  - reports the result to the server (state, counts, problems, moves), which the conversation shows and
    the worker follows without re-reading files.
- **Integrations** (docs/integrations.md) only make plans more careful: a draft that moves anything inside a
  folder another app owns is refused before it is stored; right before applying, the applier asks the
  server's pre-flight which sources must stay (a torrent seeding them, another app's folder, a protecting
  service that can't be asked) and skips those bundles (exit 2, the reason in the thread). An admin may
  choose *Apply anyway* on a plan while a protecting service is down (logged); a confirmed seeding file
  always stays. A change in a synced folder needs the admin's "go ahead" before it is approved.
- **Undo:** `afs-apply undo <plan>` replays the journal backwards (it never overwrites: a file whose old
  place is taken again stays where it is). Version 2 plans also get the old `undo.sh`, for one release.
  In the app, **Undo** (on the toast, or under the plan's status line in its conversation) does the same:
  the click is the admin's approval (session + CSRF), the server hands it to the applier service
  (`plan.undo` on its stream; a request is good for an hour), and the service undoes it from its journal
  and reports it like any result (the thread says undone). Without the service, the answer names the host
  command.
- Other commands: `afs-apply <plan> --dry-run` (every check, no change; works before approval),
  `afs-apply status <plan>`, `afs-apply validate <file>`.

Plan format, version 3:

```
{version: 3, id, organizer: photos | files | claude | action, created_by: {kind, id}, title, folder,
 stamp, ops, invariants, units, counts, summary, text}
op: {op: mkdir | move | rename | recycle, src?, dst?, path?, bundle?, unit?, card?, group?, reason?,
     pre?: {size, mtime_ms}}
invariants: [{type: "keeper", group, members}]      units: [{root, type, policy}]
```

Ops with the same `bundle` move together or not at all. A version 2 plan (phase 1 and 2) still applies:
its `keep_groups` become keeper invariants and its `roots` can only narrow the policy.

### The applier service

- **Host** (Linux): `scripts/install-applier-service.sh <deployment folder>` installs a systemd user
  service running `afs-apply serve`. It reads the deployment's `.env` (settings keys only). To keep it
  running while you are logged out, lingering must be on: `sudo loginctl enable-linger <user>`.
- **Container:** `COMPOSE_PROFILES=applier` (the `.env.example` default) starts the `applier` service.
  Mount each writable volume read-write at `/host<path>` in `compose.override.yaml`
  (`compose.override.example.yaml`); nothing else gets a writable mount. Its journal is `AFS_STATE_DIR`
  on the host.
- Without a running applier, approved changes wait (the thread says so) and apply when it starts.
- **Installs from the app:** on a host with Docker and a compose file in the deployment folder, the service
  also runs the installer container when the admin says yes to a download in the app
  (`docker compose --project-directory <AFS_HOME> run --rm -T --no-deps installer run <entry>`, an argument
  list, never a shell). The server hands it only requests with a consent from an admin session; the service
  checks that again before it starts, and the installer checks the consent and every sha256 once more.
  `AFS_APPLIER_INSTALLS=0` turns it off; the applier container never does it.

## Data folder

`data/` is split by owner; the `init` service prepares it before web and worker start:

```
data/server/            web: app.db, index/<volume>.db (index.db before wave B), thumbs/, plans/, volumes.json
data/server/secrets/    agent.token, runner.token, applier.token, worker.token, csrf.key (0700; files 0600)
data/worker/            worker: photos/ (photos.db, thumbnails, previews), jobs.db, tools.json, its copy of worker.token
data/models/, data/tools/   written only by the installer, after the admin's consent; read-only in the worker
data/runner/            the background agent: its token copy, Claude config and transcripts, sessions, spend ledger
data/MIGRATED           when and how the folder was prepared
```

The worker never mounts `data/server`, so it can't forge approvals or change plans. A phase 1 or 2
data folder (everything at the top) is migrated once by renames, and `data/MIGRATED` lists each one.
Stop the stack and back up `data/` before the first start of this version. Rotate a token by deleting
it and running `docker compose up -d` (the init service writes a new one).


## Set a password

```sh
afs set-password          # asks twice, no echo; writes AFS_PASSWORD_HASH (scrypt) to .env, mode 0600
docker compose up -d          # the web container picks it up; everyone is signed out
```

It never prints the password or the hash. `AFS_PASSWORD` (plaintext, in `.env`) also works; the hash
wins when both are set. With neither, the app is open to the LAN and shows a banner. Sessions are
`HttpOnly; SameSite=Strict` cookies (no `Secure`: the app is plain HTTP on the LAN), stored as a
SHA-256 of the id; Settings has *Sign out* and *Sign out everywhere*; changing the password signs
everyone out. Failed attempts back off per IP. The agent API keeps its Bearer token and the worker
its own token; health is the only open endpoint.


## Volumes

**Settings -> Volumes** picks what the app shows (`volumes.mode`, `AFS_VOLUME_MODE`):

- **All volumes** (`host`, the Linux default): compose mounts the host's `/` read-only at `/host`, and
  the app lists every real filesystem from mountinfo: the root filesystem opens at **Home** (`/home`),
  plus each other disk and network share (automounted shares appear through `rslave`).
- **Only these folders** (`folders`): `AFS_VOLUME_FOLDERS`, or the folders saved in Settings, or
  `AFS_VOLUMES`. Where whole-host mounting isn't possible (no `/host` mount, or a Docker Desktop file
  share on macOS or Windows), the app uses this mode by itself and the page says why. On Docker
  Desktop, mount each folder read-only at `/host<path>` in `compose.override.yaml`.

`AFS_VOLUMES` names volumes explicitly (always shown; their dot-folders are shown and indexed).
Always excluded (never listed, indexed or served): `/proc`, `/sys`, `/dev`, `/run`, `/boot`, `/snap`,
`/var/lib/docker`, `/var/lib/containerd`, snap and swap paths, plus `AFS_EXCLUDE`. System folders of
the root filesystem (`/etc`, `/usr`, `/var`, `/opt`, ...) are not offered as places. Content
protection applies everywhere.

Each place is a volume (`GET /api/v1/volumes`, `afs` agents: `/api/agent/volumes`): `id`, `host_path`,
`container_path` (`/host` + the host path), `writable`, its recycle bin, `move_domain` (`st_dev`: a
move never leaves it, because a rename never copies) and `read_only` (one check per volume: the mount
it sits on and every mount below it must be read-only, or the health check fails).

**Writability and recycling** come from `.env` only:
- `AFS_WRITABLE_VOLUMES`: the only volumes plans may change. Empty = none. (When it is unset and the
  deprecated `NAS_ROOTS` is set, the old rule applies: `NAS_ROOTS` plus `AFS_WRITE_ROOTS`.)
- `AFS_RECYCLE`: `volume` (default) moves recycled items to `<volume>/.afs-recycle/<date>-<plan>/`;
  `synology` to the share's `#recycle/agentic-filesystem-<date>-<plan>/`; `xdg` to the desktop Trash.
  `path=strategy` items override it per volume, for example `volume,/srv/nas/media=synology`. Every
  recycle is a rename on the same filesystem, and nothing ever empties a bin: open it in Files to
  empty it yourself. The paths below a bin's plan folder mirror the paths below the volume.

**Exposure.** With *All volumes*, anyone who can sign in can browse the names of every file in the
places above, search them, and preview the content of every file the content-protection rules do
not cover. The containers read the host as uid 1000, so they see what that user can read. Keep a
strong password and keep the app off the public internet.

## Files organizer

**Organize files here…** on a folder: a read-only analysis into **suggestion cards** (mini-plans
with an effect line, Preview, Accept, Dismiss, and a context menu). Accepted cards combine into one
plan, previewed in one dialog and approved there (`apply_plan`, organizer `files`): the applier
applies it, or Claude in agent mode.

- **Progress** as it runs, stage by stage: checking which folders other apps manage, scanning (files,
  folders and units found so far), comparing same-size files (N of M), building suggestions. The scan is one
  `scandir` per folder (types from the directory entries, one `lstat` per file; a folder listed to detect a
  unit is not listed again), and the head and tail blocks and full SHA-1s are cached on path + size +
  mtime, so a re-run after an answer reads no file it compared before.
- **The sidebar's Organizers** lists recent Files runs next to the Photos jobs, each with its status:
  running, needs you (questions, suggestions or photos to sort, a paused job), done (its plan was applied,
  or nothing to do) or failed (`GET /api/v1/organizers`; it follows plan and question events, every 2 s
  while one runs).

- **Units first** (`worker/afs_worker/units`, one detector each, by child names only): git repos (a `.git`
  folder or file, bare repos), projects (nearest marker), macOS packages, Lightroom catalogs, Calibre
  libraries, albums, `Season NN` folders, Obsidian, Logseq, Joplin and Zotero data (atomic: they move only
  whole); restic, borg, Kopia, Duplicati, Time Machine and Hyper Backup repositories, Postgres, MySQL,
  MongoDB and Redis data, SQLite files with a live `-wal`, and Compose stacks with their data (protected:
  never moved, never looked inside, so their chunk files are never "duplicates" or "junk"); Nextcloud data
  (`.ocdata`), Frigate recordings, Immich and Paperless libraries, macOS Photos libraries and every root an
  integration owns (app-owned: left out entirely). A run on a folder another app owns says so and suggests
  nothing. Plans carry the protected and app-owned units, and the applier refuses ops inside them.
- **Duplicates:** size groups, a 4 KiB head hash, the tail, then a full SHA-1 (cached; never acts
  on a partial hash; `ORGANIZE_HASH_GB` budget). Keeper: reference folders, your preferences, not in
  a temp/download/copy folder, a clean name, the oldest. **Duplicate folders** (content Merkle hash,
  highest only) and **numbered copies** `X (n)` mostly inside `X` (containment).
- **Archives** already extracted alongside (the zip's central directory: name, size, CRC-32).
- **Wrappers** (Drive downloads, `Archive2`, X/X chains, `__MACOSX`), **junk** (keep-list:
  `.stfolder`, `.gitkeep`, `.nomedia`, `__init__.py`), **empty folders** (after junk),
  **developer artefacts** (only when asked, only with a lockfile), **versions** (newest stays,
  older to `_versions/`, nothing deleted), **loose files** (existing folders first; by year only
  when the dates are not copy dates).
- **Same project** (F7): two folders whose names match once copy and version words are left out
  (`ThrottlingLibrary/`, `code/throttling-old/`) are asked about; "Same" adds a card that moves the older one
  next to the newer one into `_versions/`.
- **Suggested structure** (off by default: *Suggest a structure* on the board; needs `embed.text.doc`):
  loose files that read alike (a local embedding of the name and first 1 KB, never of a protected file) are
  clustered, and each cluster is a question (F9: "These 14 files look related (tax, 1099, w2). Folder
  name:"). Named clusters become folders in a `structure` card.
- Cards come from registered generators (`worker/afs_worker/suggestions`), in order over one shared context.
- Combining keeps one member of every duplicate group outside the Recycle Bin (also enforced by
  `afs-apply`, before and while it runs), drops overlapping ops and never moves anything into a folder being recycled.
  A dismissal is a negative rule (listed in *What I've learned*, with Forget): a changed card that overlaps
  it by Jaccard ≥ 0.8 stays dismissed. A synced folder (Syncthing, Resilio, Dropbox, Synology Drive, the
  Nextcloud client) gets a warning on the board, and approving a change there asks first.
- **Nightly sweep** at `SWEEP_TIME` over `SUGGEST_ROOTS` (minus `SWEEP_EXCLUDE`), within
  `SWEEP_HASH_GB`, writes a `suggestion` annotation on each folder with something to tidy.


## Questions

A **question stack** asks one decision at a time, only when the answer is worth the interruption:
`score = log2(1 + files) × uncertainty × risk (×2 when it unlocks recycling) × novelty ÷ effort`,
policy questions first, at most 12 per session (then "Keep going"). Reach it from the ? button in
the toolbar (all questions, with a badge), on each organizer board, or on a phone as a bottom sheet.
Swipe right for the proposed answer, left for no, up to skip; keys **Y / N / S**, **U** for not
sure, **1–9** to pick, **Z** to undo. Reduced motion turns the animations off.

- Files: scope (a backup that stays as it is, or a folder still in use), loose-file grouping, wrapper folders, naming
  patterns, which copy to keep, unclear versions, same project (F7), archive vs folder, a name for a
  cluster of related files (F9). Photos: labels for Unsure photos (they train the classifier; "apply to
  similar" labels look-alikes), an album name for an event (P2), people names from Immich (P3, gated),
  bursts (keep the top pick; the rest go to the Duplicates folder), which near-identical copy stays.
  Naming questions take a suggested name, a typed one, or "not a group".
- Each template is a generator (`questions.GENERATORS`: candidates and on_answer); a question is never
  asked when a rule already decides it.
- **Answers become rules** (scope, matcher, decision, provenance, date): folder rules beat rules for
  everywhere; your answers beat habits. After three consistent accepts it *asks* before making a
  habit a rule. Rules shape suggestion cards and re-plan them at once; nothing is applied without an
  accepted card and a plan you send. Each card cites the rule it follows, with **Forget**;
  Settings → *What I've learned* lists them all, with **Reset learned behaviour**.
- **Claude can ask too:** `afs ask <files|photos|thread> --about <path>... --type single|multi|yesno|text
  --option A --option B [--apply-to-similar] [--why W] [--wait] <question | ->`. The answer (or a
  skip) comes back to the thread as a message of kind `answer`.


## Integrations

Services already on this machine or the LAN that the app can use or must protect: Docker bind mounts,
torrent clients, the *arr apps, Plex and friends, Syncthing and sync markers, snapshots, local AI servers,
Tika/Docling/Gotenberg, Immich and Paperless. A host scan (`afs integrations scan`, and daily from the host
applier service) and the worker's GET-only probes find them as `found`; the admin enables them in
Settings -> Integrations, where keys go straight to a write-only key store. They only restrict. See
docs/integrations.md.

**Choices for every capability.** Settings -> AI & Tools lists, for each capability, every way to do it: built
in, a service on your network (LM Studio, vLLM, llama.cpp, TEI, Speaches, Nominatim, ...) or a cloud service
(Anthropic, OpenAI, Gemini, Google Cloud Vision, Deepgram, Mapbox, ...), each with what it needs and what
leaves the machine. To use a cloud service for one capability:

1. Open the capability's **Choices**, pick the service under **Cloud** and press **Set up**: paste its API key
   (Azure: also your resource's address), check the model, confirm what is sent, then **Connect and test**.
2. Press **Use it for ...** and confirm. Only that capability may use it (`providers.cloud_allowed`); its
   sensitive, protected and Local only items, faces, scanned PDFs and photos near home stay on this machine.
3. To stop, choose **Automatic** or another choice: the cloud allowance goes with it. Turning the connection off
   in Settings -> Connections, or removing its key, stops every call to it.

Keys stay in `data/server/secrets/integrations/<id>.json` (0600), never in the API, the events, the logs or the
repo. The worker records each call as method, host, path template, status and time, never a key or a query;
each connection's own log (`GET /api/v1/integrations/:id/log`) says when it was added, enabled and chosen.
There is no telemetry: a cloud service is called only for the work it was chosen for.

## Annotations and summaries

Claude (and the nightly sweep) can attach notes to any path: `afs annotate <path> --kind
summary|info|stats|warning|suggestion|question [--key K] [--title T] -`, `afs annotate --bulk
file.jsonl`, `afs annotations <path> [--recursive]`, `afs unannotate <path> | --id N`. The browser
shows them as chips, a second line, a folder banner and a card (toolbar toggle; "annotated only"
filter); notes go stale when the file changes.

**Summaries** with a local model: the folder menu's *Summarize…* items, or `afs summarize --local
<path>... [--files|--folders] [--recursive] [--thread N] [--model M]`. The worker extracts text per
type (a registry that names the tool it needs, e.g. "needs pdftotext"), never reads protected files
(it writes "not summarized: looks like a secret"), caches by SHA-1, resumes, summarizes folders
bottom-up, backs off while Ollama is busy, and reports progress in the thread. Measured warm:
gemma4:12b **2.1 s per file**, **1.6 s per folder**; qwen3.5:4b 2.9 s including its cold load.
New AI calls go through `worker/afs_worker/providers.py` (embed_image, embed_text, caption,
complete); extractors are in `extractors.py`.


## Serving the queue from a Claude session

docs/agent.md has the whole story: the skills, leases (one agent per thread; the listener claims a thread
before printing its line and `afs` carries the lease) and the optional background agent.

1. Arm a Monitor on the listener. It prints one line per new user message and nothing else:

   ```
   cli/bin/afs-listen               (AFS_HOME=<deployment folder>)
   AFS thread=12 msg=31 kind=move items=3 plan=p0123456789ab text="Move 3 items to /srv/nas/media/movies …"
   AFS thread=13 msg=32 kind=apply_plan items=1 plan=p1a2b3c4d5e6f text="Sort photos in `/srv/nas/media/…`: 94 files …"
   AFS thread=14 msg=40 kind=answer items=1 text="Answer to “Keep the inbox folder?”: Recycle"
   AFS thread=15 msg=44 kind=revise items=1 org=o1a2b3c4d5e6f rev=2 text="Revise “Downloads”: 3 notes for Claude (on Documents/Invoices, …). Write revision 2: afs org show o1a2b3c4d5e6f"
   AFS-WARN server unreachable      # once per outage
   AFS-OK connected                 # when it comes back
   ```

   Started as `agent-listen` (the phase 1 name) or with `--legacy-prefix`, the lines start with `NASB`
   instead, for one release.

   While it is connected, the UI shows "Claude is online". On connect it replays every message
   not yet delivered; a delivered message moves its thread from `queued` to `seen`.

2. For each line:

   ```sh
   afs show 12                  # title, status, messages, selection, action JSON (+ the plan)
   afs status 12 working        # optional, shows progress in the UI
   # ... do the work on the host ...
   afs reply 12 --status done --refresh /srv/nas/media/downloads --refresh /srv/nas/media/movies - <<'EOF'
   Moved **3 items** to `/srv/nas/media/movies`.
   EOF
   ```

   In `applier.mode=auto` (the default) the applier service applies approved plans and direct
   changes itself, and the listener never prints them. The lines below are for
   `applier.mode=agent` ("Send every change through Claude"); there, `kind=move|rename|mkdir|trash`
   lines carry `plan=<id>`: that plan is already approved, so apply it with `afs-apply <id>`.

   **An `apply_plan` request** (`kind=apply_plan`): read the plan with `afs show <thread>`
   (or `afs plan <id>`), then

   ```sh
   afs status <thread> working
   afs-apply <id> --dry-run    # every check, no changes
   afs-apply <id>              # prints moved/already/skipped, the log, undo.sh, --refresh args
   afs reply <thread> --status done --refresh <folder> - <<'EOF'
   Applied plan `<id>`: … Undo: `$AFS_STATE_DIR/<date>-agentic-filesystem-photos-<id>/undo.sh`.
   EOF
   ```

   If it exits 2, say what was skipped (`needs_input` when the owner must choose). The board
   shows the finish moment when the thread turns `done`.

   `--refresh DIR` (repeatable) makes open browsers re-list those folders and re-indexes them;
   a refresh re-reads the whole subtree when it holds under 200k indexed entries, and every
   refresh recomputes the folder's recursive size and file count and those of all its ancestors.
   The reply is Markdown; `/srv/nas/...` paths in inline code become links in the UI. Use
   `--status needs_input` to ask a question and `failed` when it can't be done.

   **An `answer`** is the owner's reply to a question you asked with `afs ask`: the action carries
   `question`, `value`, `state` (`answered`, `skipped`, `unsure`) and `similar`.

3. Plans you build yourself: `afs propose --thread <t> plan.json` (`{"title", "ops", "text"}`; the shared
   validator runs first) or `afs propose --from-action <t>`. The thread shows the plan with an **Approve**
   button; only the person in the app approves it, then the applier applies it. `afs show <t> --for-agent`
   fences every file name, content and card text as `<untrusted …>`.

4. Other commands: `afs pending` (open threads, undelivered count), `afs status <id> <S>`,
   `afs reindex [--quick] <dir>...` (re-crawls every sub-folder unless `--quick`),
   `afs plan <id>`, `annotate`, `annotations`, `unannotate`, `summarize --local`, `ask`,
   `set-password` (see above). `bin/nasb` is a symlink to `afs`.

Statuses: `queued` (no Claude has seen it), `seen`, `working`, `needs_input`, `done`, `failed`.
The CLI reads the token from `data/agent.token` (or `$AFS_DATA/agent.token`) and the URL from
`AFS_URL` (or `NASB_URL`; default `http://127.0.0.1:10109`). Node 22+, no dependencies.

### Action shapes

Every path is absolute and under a share; the server validates them.

| `action` | Meaning |
|---|---|
| `{type:"chat"}` | A question or instruction about the selection |
| `{type:"move", sources:[...], dest}` | Move into `dest` (a drop; the default) |
| `{type:"copy", sources:[...], dest}` | Copy into `dest` (Option/Alt-drop, or the popover toggle) |
| `{type:"rename", source, newName}` | Rename in place |
| `{type:"mkdir", parent, name}` | Create a folder |
| `{type:"trash", sources:[...]}` | Move into that share's `#recycle` folder. **Never a hard delete** |
| `{type:"organize", folder}` | Tidy a folder; the user's note says how |
| `{type:"apply_plan", plan, organizer, folder, counts}` | Apply organizer plan `plan` with `afs-apply` |
| `{type:"summarize", mode, paths, recursive}` | Summarize (`selected` / every `files` / every `folders`); `afs summarize --local` runs it on the GPU |
| `{type:"answer", question, value, state, similar, about}` | The owner answered (or skipped) a question from `afs ask` |

Changes are refused on read-only places (anything outside `AFS_WRITABLE_VOLUMES`).

Moves into a folder's own subtree, actions on a share root and trash of `#recycle` items are
rejected before they reach the queue. For hand-made moves, check for name collisions on the host
and ask (`needs_input`) rather than overwrite.


## Index

One SQLite file per volume (`data/server/index/<volume>.db`, `index.layout=per-volume`) with its own
crawler; search runs over every file that overlaps the folder and merges the results. Removing a volume
deletes only its file. A phase 1/2 `index.db` keeps serving while the per-volume files are built by a full
crawl, then reads switch to them and the old file is no longer used (delete it, or set
`AFS_INDEX_LAYOUT=single` to go back). Each file (SQLite, FTS5) holds path, parent, name, type, size, mtime and kind for every entry,
plus recursive totals. A full crawl runs at startup when the index is missing, older than 24 h or
was interrupted, and nightly at `CRAWL_TIME` (03:30). It walks
breadth-first at `CRAWL_CONCURRENCY` (4) and skips `#snapshot`, `@eaDir`, the always-excluded
paths, places nested in another place (crawled on their own) and, outside the configured volumes,
dot-folders. A change of places (Settings → Volumes) starts a full crawl at once.

Refreshes walk small subtrees fully and recompute totals for the folder and every ancestor; orphaned rows
(left by an older version) are removed once at startup. Tests: `server/test/index-totals.test.mjs`.


## Tests

```sh
scripts/dev.sh setup                                    # once: the private-data scan as git hooks
scripts/dev.sh check                                    # the scan, then everything below
(cd server && npm ci && node --test test/*.mjs)         # 106: organizations (Clarify: questions, undo, Show me the proposal, revision trees, approving the proposal) (every transition, the migration, following runs and plans; over HTTP with the applier service: approve, done within a second, Undo, Look again, a Claude revision), Activity and Not responding, the installer's claim, integrations (scans, keys, protections, the pre-flight, synced acks), settings (and .env.example), volumes and recycle, sign-in, content protection,
                                                        #     index totals and one index per volume, afs ask, plans and approvals,
                                                        #     the applier service, API v1 and aliases, schemas, the event bus
                                                        #     (Last-Event-ID), leases, consents, afs propose, OpenAPI coverage,
                                                        #     the users migration and query scoping, undo from the app, installs
                                                        #     started on the host (a fake docker), the sidebar's organizer status
python3 -m unittest discover -s applier/tests           # 46: fixed units, the pre-flight skip, the daily scan, the host scan, phase 1 apply/undo/resume/refusals, every validator refusal,
                                                        #     pre-conditions, keepers, units, tmpfs volumes, 400 random plans,
                                                        #     per-op counts and the logged undo of a new folder, the host install runner
(cd worker && python3 -m unittest discover -s tests)    # 166: the events engine on a synthetic labelled library (boundary F1), the photos proposal end to end (tree, preview speed, answers, duplicates, the plan), the installer service (claims, progress, retries), integrations against stub services, units, generators, F7/F9/P2, plans, classifier, Files organizer, questions, protection, config,
                                                        #     providers (no provider, the Immich adapter, spaces, cloud models),
                                                        #     the installer (local HTTP fixture), jobq (two processes, leases,
                                                        #     resume), the switch thresholds, the scandir scan, cached block hashes,
                                                        #     the Files organizer's stages, re-queued runs, address-less checks
python3 -m unittest discover -s .claude/hooks -p 'test_*.py'   # 6: the agent guard hook
(cd runner && node --test test/*.test.mjs)              # 5: the background runner with a fake claude
node scripts/gen-openapi.mjs --check                    # the spec matches the routes
scripts/dev.sh worker-image-test                        # the worker suite inside its image
(cd web && npx tsc --noEmit -p .)                       # TypeScript strict
(cd web && node --experimental-strip-types --test test/*.test.mts)   # the spring presets
node scripts/contrast.mjs                               # the design tokens' WCAG contrast, both themes
node scripts/ui/check.mjs                               # the new design in a headless Chrome (docs/shell-v2.md, "Checks")
```

The tmpfs-volume tests need unprivileged user namespaces (`unshare -rm`) and are skipped without them.

## Files

```
compose.yaml           init (one-shot), web, worker; profile applier; the host's / read-only at /host
compose.override.example.yaml   the applier's writable mounts; Docker Desktop folder mounts
.env.example           every setting with generic values (schemas/config.v1.json describes them)
schemas/config.v1.json the settings: type, default, env name, old names, UI-editable, secret, scope
server/                Dockerfile (Vite build -> node:24-alpine, uid 1000); src/: index.js (HTTP, SSE, queue,
                       worker proxy, plans and the applier API), settings.js, plans.js, tokens.js, init.js
                       (data split), volumes.js, paths.js, auth.js, appdb.js, indexer.js + index-worker.js,
                       thumbs.js; test/
web/src/               React + TypeScript (strict); photos/, organize/, questions/, components/Settings.tsx
worker/                Dockerfile (build context: the repo root); afs_worker/ (server, jobs, read, model,
                       classify, dupes, plan, board, files_org, questions, summarize, providers, extractors,
                       web, config, protect; units/ (unit detectors), suggestions/ (card generators), structure
                       (F7, the suggested structure), integrations/ (clients, facts, the pre-flight)); tests/
applier/               afs_apply/ (stdlib: plan, validate, volumes, engine, journal, ops, config, client,
                       serve, settings, cli, hostscan), bin/afs-apply, Dockerfile, tests/
cli/bin/, cli/lib/     afs (show [--for-agent], reply, status, pending, reindex, plan, annotate, summarize, ask,
                       propose, lease, tools, doctor, capabilities, runner, events, settings, volumes, set-password),
                       afs-listen (the Monitor stream); afs-common.js (deployment, tokens, API v1, lease cache)
runner/                afs-runner, Dockerfile (Claude Code from the signed apt repo), prompt/, settings/, test/
manifests/             models.json, tools.json (pinned downloads), protected-paths.json (content protection for the
                       server, the worker and the guard hook), integrations.json (the integrations catalog)
schemas/, openapi/     JSON Schema contracts; afs.v1.yaml generated by scripts/gen-openapi.mjs
.claude/               settings.json, hooks/afs-guard.py, skills/ (afs-*), with CLAUDE.md and AGENTS.md
scripts/               check-private.sh, dev.sh, install-cli.sh, install-applier-service.sh, systemd/, git-hooks/
docs/                  install.md, operations.md, configuration.md, providers.md, integrations.md, agent.md,
                       benchmarks.md, screenshots/ (from a test instance with generated files)
.github/workflows/     ci.yml: the checks of scripts/dev.sh, the image builds, the worker suite in its image
SECURITY.md, CONTRIBUTING.md, CHANGELOG.md, NOTICE   threat model, how to contribute, changes, third-party licences
```

## Deployment folder

A deployment keeps only its own wiring next to the data, and builds the app from this repo:

```
<deployment>/docker-compose.yml   extends this repo's services; adds the site's network, data paths
<deployment>/.env                  every site value (mode 0600)
<deployment>/data/                 runtime state (see "Data folder")
```

```yaml
services:
  init:   { extends: { file: /path/to/agentic-filesystem/compose.yaml, service: init },   volumes: [./data:/data] }
  web:    { extends: { file: /path/to/agentic-filesystem/compose.yaml, service: web },    volumes: [./data/server:/data/server] }
  worker: { extends: { file: /path/to/agentic-filesystem/compose.yaml, service: worker }, volumes: [./data/worker:/data/worker] }
```

`extends` keeps the build contexts in the repo, and a local `volumes` entry replaces the one with the
same target. Check with `docker compose config` that web and worker still depend on `init`
(`service_completed_successfully`); recent Compose versions carry `depends_on` through `extends`.
`scripts/install-cli.sh <deployment>` puts `afs`, `afs-listen` and `afs-apply` on your PATH with
`AFS_HOME` set; a `bin/` folder of symlinks into the repo works too (the tools find the deployment
folder from the link's location).

## Operations

```sh
docker compose up -d --build          # rebuild after code changes
docker compose logs -f web worker     # server log (crawl summaries, errors), worker log
afs reindex /srv/nas/media/tv     # re-crawl one folder
```

Rotate a token: delete `data/server/secrets/<name>.token`, then `docker compose up -d` (the init
service writes a new one, mode 0600). Web thumbnails older than 60 days are pruned daily; `data/thumbs` can be
deleted at any time. `data/photos/thumbs` holds one 360 px WebP per analysed photo (~20 KB).
