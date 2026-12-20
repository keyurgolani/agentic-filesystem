# Changelog

All notable changes. Entries before 0.0.1 follow the project's phases.

## 0.0.1: the first public release (2026-12-20)

### More choices for every capability

- **Every capability lists its choices** in Settings -> AI & Tools, grouped On this machine, On your network and
  Cloud, each with what it needs, what leaves the machine and its licence or pricing. Set up (address, key, model,
  Test) and Use this happen in place; Settings -> Connections lists cloud services on their own.
- **Open-source servers**: LM Studio, llama.cpp, vLLM, LocalAI, Jan, KoboldCpp, Docker Model Runner, TEI, Infinity,
  Speaches and whisper.cpp through one OpenAI-compatible client; Nominatim and Photon for place names.
- **Cloud services**, used only for a capability an admin chose them for: Anthropic, OpenAI, Gemini, Mistral, Groq,
  OpenRouter, Together, Fireworks, DeepSeek, xAI and Azure OpenAI (chat, vision, embeddings, transcription),
  Google Cloud Vision and Azure AI Vision (text in images), Deepgram and AssemblyAI (transcription), and the public
  Nominatim, Google Geocoding and Mapbox (place names). Bedrock, Vertex, Textract and others are listed as planned.
- **Safe by default**: nothing calls out until an admin enables a service and chooses it for a capability; a cloud
  service is never picked over a local one; sensitive, protected and Local only items, faces, scans and photos near
  home never go to the cloud; calls reach only the vendor's own hosts over HTTPS; keys stay in the write-only key
  store and never reach a log. `manifests/integrations.json` is version 2 (`schemas/integrations-catalog.v2.json`).

### The tidy inside Files, and the warm "Hearth" design

- **Organize in the folder itself**: on a desktop, Understand and Clarify happen over the real folder. Claude asks in a
  tray at the foot of the list, one question at a time ("Question 2 of 4", Back, "That's all, show me the plan"), and
  the files a question decides light up in the list above it. The plan so far stays one line under the question. The
  last answer ends on "All N questions answered. Here's your plan" and "Review it side by side", which folds the tray
  into a floating bar and opens the before-and-after split.
- **The floating bar** carries the status, the totals, Suggest changes and Approve. It pulses once when something
  new needs you and never opens by itself; its chevron opens the tray (shrunk or full width, with the questions and
  Notes for Claude as tabs) and Esc folds it back. In Files, a folder that is being organized shows the same bar
  ("Organizing Downloads · 1 question", Answer 1 question).
- **Hearth**: warm linen and espresso replace the teal (`scripts/palette.mjs`, all 47 contrast pairs at AA or
  better), manila folders, a warm dark theme, and a spatial layer model: the canvas, the lifted main surface, and
  floating material (the tray, the bar, menus) with a soft warm shadow and a lit top edge. The app mark and favicon
  follow.
- **Expressive components** (after Material 3 Expressive and Neural Expressive): spring motion tokens, buttons and
  controls whose shape follows their state, a morphing loading indicator, a progress line that waves while work
  flows, Claude's working light on the tray and the bar, totals that count to their new value, and a bigger key
  action. Reduced motion keeps every change to a short fade.
- **The navigation rail**: hiding the sidebar leaves a rail of icons with labels instead of a lone button over the
  page.

### Claude-first wave 4: Claude asks with evidence, revises by looking, and works at night

- **Chat follows the consent levels**: consent cards in chat threads, grants recorded in the ledger, and a server gate
  for chat.
- **Questions with evidence**: Claude's review "ask" outcomes, backups that hold projects, folder merges and the
  library profile are asked at Clarify, each with what it is about (photos, file names, what a document says).
- **The narrative, Revise by looking, rules that persist**: how each organization went, in words; Claude revises a
  proposal after looking at contact sheets; answers become rules that later organizations keep.
- **Deep work at night**, two runs at a time; the easy tier's gate says why it is off and how to run it.
- **How each organization went**: corrections and drift, owner labels as evaluation data, the live gate and
  documents recall.
- **UI completion**: profile corrections ("Same as…"), structure alternatives for every family (photos included),
  the audit badge on Done, "Left in place" and "Not looked at (sensitive)", and the phone flow from start to
  approval (consent, the question deck, notes and Revise from a sheet).
- **Fixed**: a burst whose frames were also exact copies could send every copy of a duplicate group to the Recycle Bin
  after "Keep the best of all" (the applier refused the plan); the stack now ranks only the copies a group keeps.
  Clarify stays on screen after its last answer, so Undo the last answer still works. A question's file list keeps
  each icon on its row, and a long reason from Claude wraps instead of overflowing.
- **The demo library** (`scripts/demo/make-library.py`, docs/demo.md): a generated camera roll, phone, downloads and
  documents with made-up people and companies, for the checks and the screenshots (`scripts/demo/capture.mjs`).

### Phase 3: publish readiness

### Claude-first wave 3: placing at scale (OCR, one composer, labels train the heads, review and audit)

- **Read text in images**: a local text reader (PaddleOCR's PP-OCR through ONNX Runtime, Apache-2.0; two pinned entries,
  one per device; Install is the consent). Screenshots, scans, photos of documents and image-only PDFs are read on this
  machine (cached by content); the screen check uses what they say, and a capture whose text points elsewhere goes to
  review instead of auto. Scans are no longer all "sensitive": their tier comes from what they say.
- **Documents by what they are**: type, the organisation behind them (with canonical names), whose record, the date that
  files them (a tax form's tax year, a statement's period, a school year), amounts; identifiers stay hashed.
- **One composer**: multi-level structures from facets and a recipe (area → organisation → year; Family → person;
  Events → year → event), the owner's folders kept and extended, units whole, the limits of depth, breadth and folder
  size; Downloads and other piles filed by what's in them; the photos proposal's Screenshots and Forwards by year and
  photos of documents by area. The files proposal has a Structure tab with the alternatives.
- **Asked every run**: whether screenshots of photos go with the photos, and whether documents get one naming pattern.
- **Claude's labels train the heads** (the label task), and **Claude reviews the hard items and audits the rest blind**
  (the review and audit tasks): "96 of 100 checked placements were right" on the Claude card.

### Claude-first wave 2: Claude reads (the consent card, the work queue, the library profile)

- **The organization's Claude card** replaces "Let Claude see thumbnails": what Claude may see (Local only, Names,
  Samples), exactly what is sent, the account-terms line, a preview of one sheet and one redacted snippet, how thorough
  with the estimate, an optional limit, Start (which confirms the card), the tasks, the spend, "What Claude saw" from
  the ledger and "What Claude learned" (people, banks, employers, projects, domains, conventions) with Confirm, Rename
  and Remove. Settings → Assistant: optional money limits (none by default), today's spend, the models by difficulty,
  each place's default level (Deep only there), and a one-time account-terms notice.
- **The agent work queue**: tasks offered in the organization's conversation, taken by the background agent (an
  interactive listener only with `--agent-tasks`), run with the organization's consent (`AFS_CONSENT`,
  `AFS_AGENT_VIEW`) on the model of their difficulty tier; spend per conversation, organization, task and day.
  **The $1-per-run and $10-per-day defaults are gone**: no money limit unless you set one; the turn cap, the timeout
  and Pause stay.
- **Read-only agent tools**: `afs org frame|map`, `afs sample`, `afs org sheet --batch`, `afs read` (redacted, in the
  ledger), `afs org profile` (every claim cites evidence), `afs task`. Local-model summaries need Samples for agents.
- **One step event** (`agent.step`) feeds the Claude panel's step list; the composer shows the conversation's cost.

### The background agent's tools: Claude Code, Codex, OpenCode or Gemini CLI
- **Choose the agent tool** that serves the queue in Settings → Claude → Background agent (`agent.runner.backend`);
  Claude Code stays the default. Each runs headless with its own permission system set to read-only tools and the
  `afs` commands of `manifests/runner-commands.json`, plus the guard hook, which now understands every tool's names
  and enforces that list for the background agent. Codex gets the guard as a managed hook from the runner image.
- **Detection:** `afs agents scan` and the daily host scan list the agent tools on the host (version, config folders
  by existence, signed in or not from the tool's own status command). Antigravity is shown as detected but unable to
  serve in the background (it is an editor); the Antigravity CLI has no adapter yet.
- **Credentials** per tool: a key typed into Settings (write-only), a key in `.env`, a sign-in made for the runner,
  or a read-only mount of the tool's own login folder (with the notice of what that exposes).
- **The image** installs only the tools in `AFS_RUNNER_AGENT_CLIS`, at pinned versions.
- **Engine-facing:** model tiers (easy, normal, hard) per tool, capability flags in `GET /api/v1/agent/runner`,
  per-step events (`agent.step`), and a spend ledger with USD where the tool reports it and tokens otherwise.

### Redesign, wave 4: the new design is the default
- **The new design is the default** (`ui.shell` = `v2`). The previous design stays one release as a fallback:
  Settings → General → Design, the palette's "Switch back to the previous design", or the one-time welcome note.
- **Phone:** bottom tabs (Home, Browse, Organize, Activity with its progress ring); the phone header (Claude's spark,
  Settings); bottom sheets for Activity, the inspector (Info), notes for Claude, changes by reason, Move to… and the
  chat (full height); touch targets of at least 44 px; rows open their menu with the app's own long press (iOS Safari
  too); trees are drill-down lists with a ⋯ menu on every row; the photos proposal has After, Before, Duplicates,
  Categories and Structure; Suggest changes and Approve in the totals bar; a finished stage reopens from the stepper.
- **Every drag has a button twin:** Move to… on a file or folder of the files proposal and on a photo (desktop and
  phone), next to the existing ones (Browse's Move to…, Structure's +).
- **Both lenses:** an organization of a folder as files and as photos shows the files part and the photos part with
  the new frames (a Files · Photos switch); the old files organizer is no longer in the new design.
- **Parity with the previous design:** each place's Recycle Bin opens from the place's menu, Settings → Places and the
  status line; the notes view (show, second line, only items with notes) is in Browse's top bar; photos by meaning in
  the palette; Organizing lists every organization.
- **Accessibility:** axe-core checks every page in both themes on a desktop and a phone (`scripts/ui/axe.mjs`); diff
  rows say "added / changed / removed in this revision" to screen readers; a tree row's menu opens with Shift+F10 or
  the Menu key; menus announce the active item and give focus back.
- **End-to-end tests** for the main journeys (`scripts/ui/e2e.mjs`): first run, browse and rename with Undo, photos
  and files organize through every stage, Revise with a fake agent, Apply → Stop → Resume → Undo, Settings, and the
  phone versions.
- **Fixes:** a run of an archived organization was merged into a newer organization of the same folder as a second
  lens; approving a both-lenses organization whose photos part changed nothing approved the files part and still
  answered with an error (now the empty part is skipped); menus never took the keyboard focus (they were focused while
  still hidden), so their keys didn't work; a finished install showed Install again until the page was reloaded; a
  direct edit of a file the proposal both moves and renames (the newest version) named the wrong path.

### Redesign, wave 3: the files lens, Refine, Apply and Done
- **Files, understood first:** what each part of a folder is (a code project kept whole, a photo dump organized as
  photos, a backup copy asked about in plain words), each with a why of at most 15 words; one proposal from one
  analysis, before and after, the changes by reason; versions keep the newest under the original name and move older
  ones to `_versions/` with their dates.
- **Refine with Claude:** notes on any folder or the whole proposal, Revise, and Claude's next revision with its
  differences marked in words; `afs org show|revise` for the agent.
- **Apply and Done:** progress from the applier's journal, folders filling up, Stop after this file, Resume, and Undo
  all of it.

### Redesign, wave 2: the organize workspace (in the new design)
- **One workspace for every organization:** the stepper, each stage sliding in, Saved as you go, a totals bar on
  Propose, ⌘↵ to continue; any finished stage reopens without losing anything.
- **Understand, truthfully:** every step with its numbers or what it waits for, the latest photos with their labels,
  findings as they arrive, what was left out on purpose, and the offers decided up front (describe the hard ones
  with the vision model; place names offline).
- **Clarify:** the questions saved while reading, asked together on one page with photos, at most seven; the rest
  are visible assumptions with Change; each answer changes "The proposal so far" at once (keys 1-9, S, Z). On a
  phone, a swipe deck. No global question badge or stack in the new design: Claude's questions about a conversation
  show inside it in the chat drawer, and its questions about photos are asked first at Clarify.
- **Photos, events first:** trips and occasions from time gaps, distance from home, people and scenes, named from
  the place and month (offline GeoNames list, a pinned download you install once; Immich's city; else the dates);
  rename, merge, split, not an event, drag photos in or out. Categories: Pets & animals and Places & sights are
  new, Other is always there, "Events & weddings" and "Travel" became events (labels kept).
- **Structure:** what the photos have in common (date, events, places, people, camera, lens, content, source,
  quality), a drag-to-build stack of folder levels with a live preview, and 2-4 suggested schemes with why.
- **Duplicates:** keep the best of all in one click; per group and per photo Keep, Recycle, Not a duplicate.
- **Apply and Done** in the workspace; each revision's tree is stored with it.

### Redesign, wave 1 (then opt-in: Settings, "Try the new design")
- **Design system:** the Lagoon tokens (light, dark, system; WCAG-checked by `scripts/contrast.mjs`), the
  component library and gallery (`#/dev/ui`), the 1.75 px icon family, Motion for React (lazy) with spring presets
  and a reduced-motion mode (Settings → General → Motion). The current design gets the refreshed colours.
- **The new shell:** sidebar with Places, Favorites, Organizing and the Activity button; inspector; command palette
  (⌘K); chat drawer that opens only when you ask (⌘J); toasts with an Undo countdown (⌘Z).
- **Organizations:** every organize session is saved with its stage and one server-side state machine; the existing
  photos jobs and files runs were imported. Truthful status everywhere, *Not responding* after 60 s of silence.
- **Activity:** running, needs you and history with Undo, from the server.
- **Settings v2:** seven plain sections; Connections split into protecting other apps' libraries and AI
  capabilities, with Test results that stay; AI & Tools with Install as the consent and live progress.
- **Installs from the app with no terminal:** an always-on installer service (pinned hosts only, claims, retries);
  it runs only what a click hands to it (an older approval waits for Install now); the host applier's runner stays
  as the alternative.
- **Home and first run:** a checklist and suggested first organizations from a quick scan; then Continue, Worth a
  look, Recent changes and places by kind.

### Quick fixes (from using it)
- **The chat never opens by itself.** A drop, rename, new folder, recycle, summary request or an organizer's
  plan shows a toast instead ("Moved 3 items · Undo · Details"); Details opens the conversation.
- **Undo in the app:** on the toast and under a plan's status line; the applier service undoes it from its
  journal (`POST /api/v1/plans/:id/undo`, `plan.undo` on the applier stream).
- **Thread status follows the plan:** the status line updates in place in an open conversation (the UI
  dropped message updates), an older thread summary never replaces a newer one, a plan applied with
  `afs-apply` on the host finishes its thread too, and an undone plan's thread says *Undone*.
- **Sidebar organizers** list Files runs next to Photos jobs, with a truthful status (running, needs you,
  done, failed) that keeps updating whichever page is open (it used to spin until a reload).
- **Files organizer:** stages with counts while it runs; an answer's re-run really runs (it stayed queued
  until the worker restarted, then showed results all at once); one `scandir` per folder; head and tail
  blocks cached; one fsync less per cache row (`synchronous=NORMAL` on every worker connection). The backup
  question and its banner use plain words.
- **Integrations:** Docker mounts and snapshots enable and test without a network probe (they showed
  "Last check failed: no address"); Docker mounts are called *Folders other apps manage (detected
  automatically)*; Test shows a tick with the time, or the failure, next to the button.
- **Installs from the app:** Download starts the installer on the host through the applier service, with
  live progress; the host commands show only as a fallback (`POST /api/v1/tools/installs/:id/run` for
  Install now).
- **Photos review** recommends vision tags at the top from the start.

### Added
- **Publish readiness:** SECURITY.md (threat model, reporting, known limits), CONTRIBUTING.md, this changelog,
  NOTICE (third-party licences: npm and PyPI dependencies, OS packages, models, FFmpeg), docs/install.md
  (Linux, macOS and Windows with Docker Desktop), screenshots from a synthetic test library, and a GitHub
  Actions workflow (every test suite, the OpenAPI check, TypeScript strict, the private-data scan, the image
  builds and the worker suite in its image).
- `afs send-to <integration> <path>... --thread N`: Claude proposes an action plan (for example sending
  documents to Paperless), and the conversation shows it with an **Approve** button.
- A test that `.env.example` lists every setting once.

### Changed
- `.env.example` lists every setting once, grouped and documented (77 keys), including the background
  agent, the worker target, the download cache and compose profiles.
- Plans, dialogs and errors no longer assume a NAS or that Claude applies every change: they name the
  writable volumes, the Recycle Bin and the applier, and the undo hint fits where the applier runs
  (`docker compose exec applier afs-apply undo <plan>` for the container).
- The Tools page recommends the photo model that fits the worker (SigLIP 2 Base/16-256 without a GPU,
  So400m/16-384 with one).
- The sidebar names each recycle folder as it is (`.afs-recycle` or `#recycle`).

### Fixed
- A fresh install's applier container could not write its journal: Docker created `./state` as root. The
  init service now gives it to uid 1000.
- An empty `New Folder` was offered both as an empty folder and as a wrapper to flatten.
- Docker Desktop folder shares (`fakeowner`, `virtiofs`, `grpcfuse`, `osxfs`) are checked for read-only like
  any disk, so the health checks pass there.
- `afs set-password` no longer reports a plaintext password when `AFS_PASSWORD` is present but empty.
- The Docker Desktop example in `compose.override.example.yaml` keeps the worker's model and tool mounts.
- In the photo grid, the tick on a photo and the day's select circle are pointer shortcuts, not controls nested
  inside the list (keyboard and screen readers select with Space, Shift with the arrows, or Ctrl+A).

## Phase 3 waves A to C (2026-11-21)

### Added
- **Configuration (WP1):** one settings module for the server, the worker and the applier, with typed
  defaults, `.env`, values set in the app, locks (`AFS_LOCKED`) and the phase 1/2 names still read for one
  release (`schemas/config.v1.json`, docs/configuration.md).
- **Volumes (WP3):** *All volumes* (the host's `/` read-only, recursively, with automounted shares) or *Only
  these folders*; per-volume writability, recycle strategy (`volume`, `synology`, `xdg`) and move domain.
- **Plans and the applier (WP4, WP5, WP16):** one shared plan validator; plans written only by the server and
  approved in the app bound to their SHA-256; scoped tokens for the agent, the applier, the worker and the
  runner; the data folder split by owner; the applier service (`afs-apply serve`, host or container) and
  `applier.mode` (`auto` applies approvals at once; `agent` sends every change through Claude).
- **Models and tools (WP6, WP8, WP10):** a provider registry; the built-in SigLIP 2 photo model on ONNX
  Runtime (GPU or CPU) and YuNet faces; a tools scan, download consent cards and a one-shot installer that
  verifies every file against `manifests/`; unified, resumable jobs.
- **API v1 and the agent (WP9, WP13, WP14, WP15, WP17, WP18):** `/api/v1` with an OpenAPI spec generated from
  the routes, JSON Schema contracts, an event bus, leases (one agent per thread, interactive sessions first),
  CLI v1 (`afs`), repo-baked skills and a guard hook, the optional headless background agent with budgets, an
  index file per volume, and a users schema for later.
- **Organizers (WP11, WP12):** unit detectors (repositories, projects, backup repositories, databases,
  Compose stacks, notes vaults, app libraries), suggestion and question generators, rules as `rule.v1`, and
  the same-project, cluster-naming, event-naming and people-name questions.
- **Integrations (WP20 to WP28):** detection by a read-only host scan and GET-only probes; Docker bind mounts
  as owned and in-use folders; torrent clients (seeding files stay), the *arr apps, Plex, Jellyfin, Emby and
  Audiobookshelf (library folders), Syncthing and sync markers (changes there ask first), snapshots (the plan
  preview's safety net), local AI servers, Tika, Docling and Gotenberg, Immich (already-in badge, optional
  people names) and Paperless (already-archived badge, `send_to` through approved action plans); a write-only
  key store; the applier's pre-flight and "apply anyway" when a protecting service is down.
- **Content protection:** one manifest (`manifests/protected-paths.json`) for the server, the worker and the
  guard hook.

### Changed
- The worker has no fixed container name, so `docker compose up --scale worker=2` works.
- The init service runs with only `CHOWN`, `SETUID` and `SETGID`, gives uid 1000 what Docker created as
  root, then drops to uid 1000.

## Phase 2: organizers

### Added
- **Organize photos here:** an analysis job (SHA-1, previews with HEIC and RAW, perceptual hashes, metadata),
  a classifier (rules, zero-shot, then a trained head with calibrated thresholds), tags, a board with folder
  cards, review, duplicates and search by meaning, and a plan preview.
- **Organize files here:** suggestion cards for duplicates, extracted archives, wrapper folders, junk, empty
  folders, versions and loose files; accepted cards combine into one plan; the keeper invariant (one copy of
  every duplicate group always stays outside the Recycle Bin).
- A question stack that asks one decision at a time and learns rules from the answers ("What I've learned",
  with Forget); dismissed cards stay dismissed.
- Annotations on any file or folder, local-model summaries, sign-in with sessions and *Sign out everywhere*,
  Volumes (all of the machine's volumes), and a context menu on everything (right-click or long press).

## Phase 1: the browser

### Added
- A Finder-style web browser (list, icons and columns views, search over an index, Quick Look, drag and
  drop) with a Claude panel: requests go to a queue that a Claude Code session serves (`agent-listen`), and
  plans are applied with an undo script after you approve them.
- Read-only mounts with a health check, content protection for secrets, and LAN-only defaults.
