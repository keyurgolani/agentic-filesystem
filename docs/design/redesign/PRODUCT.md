# Agentic Filesystem: product design (redesign, 2026-11-21)

The product as if an AI-integrated filesystem were thought up from scratch, built on the backend that already
exists (index, plans, applier with undo, providers, integrations). This document is the *what* and *why*.
VISUAL.md has the look, MOTION.md the motion, BUILD-PLAN.md the order of work, REVIEW.md the one-page summary.
Mockups: `mockups/NN-name.png` (HTML sources next to them). All content in them is synthetic.

---

## 1. Vision and principles

**One sentence.** A calm file browser for every disk on the machine, with Claude as a careful collaborator:
it reads, understands, asks a few good questions, proposes a final state you can see and edit, and only then,
with your approval, makes the change, which you can always undo.

**What the first five minutes should feel like.** "It already understands my machine" (places, other apps,
what's in my folders), "it won't do anything behind my back" (read-only until I approve, everything undoable),
and "it's easy to start" (three suggested first organizations, each one click).

Principles, each with what it rules out:

1. **Claude is a calm collaborator, never noisy.** Claude never opens a panel, pops a modal or steals focus.
   It speaks when asked, or in one small toast when something you started has finished. *Rules out:* the chat
   panel opening on Sort, Apply, move or recycle; badges that pile up; spinners that demand attention.
2. **One organize flow everywhere.** Photos, files, a Downloads folder, a backup drive, a request typed to
   Claude: all of them are an **Organization** that goes Understand → Clarify → Propose → Refine → Apply →
   Done. Photos and files are *lenses* inside the flow, not separate apps. *Rules out:* a photo board, a card
   board and a question stack that each work differently.
3. **Understand before acting.** The first stage classifies what's there (a code project, a photo dump, a
   backup copy) and says why in one line. Everything later depends on getting this right, and the user can
   correct it. *Rules out:* duplicate and junk suggestions inside a code project.
4. **Ask once, at the right time.** Questions are generated during Understand and asked together at Clarify,
   with thumbnails or snippets, each one changing the proposal live. Unanswered ones fall back to a visible
   default. *Rules out:* a question stack that fills up unnoticed while the work goes on.
5. **Show the final state, not a list of operations.** The proposal is the tree you'll end up with, with
   before/after, counts and the reason for every change. *Rules out:* "Preview 5 ops".
6. **Nothing changes without a preview; everything is undoable.** Renames only, journaled, a Recycle Bin you
   empty yourself, Undo in the toast, in Activity and on the Done page. *(Existing invariants, kept.)*
7. **Progress is always visible and truthful.** Every running thing shows *done of total*, a rate, a time left,
   or the exact reason it's waiting ("waiting for the GPU: Ollama is answering a chat"). A spinner without a
   label is a bug. Status comes from the server's state machine, never from a local "busy" flag.
8. **Plain language.** No "working folder", "bind mounts", "units", "ops", "SHA-1" in the main UI. Technical
   detail lives one click away ("Why?", "Details").
9. **Other apps' folders stay theirs.** Plex, the *arr apps, Immich, qBittorrent, Syncthing, backups and
   databases are understood and protected by default. *(Existing invariant, now visible on Home.)*
10. **Local by default.** Models run on the machine; downloads come only from pinned sources; nothing leaves
    without a visible notice. *(Existing invariant.)*
11. **Polished and alive, never busy.** Spring motion with purpose (things move to where they went),
    restraint on celebration, reduced-motion respected (MOTION.md).

---

## 2. Information architecture and the shell

### 2.1 Map

```
Home ─┬─ Continue (organizations in progress)
      ├─ Worth a look (nightly suggestions)
      ├─ Recent changes (with Undo)
      └─ Places, protection summary
Places (each volume) ─ Browse: list · grid · columns ─ Quick Look ─ Inspector
Favorites
Organizing ─ one entry per Organization ─ Organization workspace (the 6-stage flow)
Activity (popover) ─ Now · Needs you · History
Ask Claude (drawer, closed by default) ─ conversations
Settings ─ General · Places · Connections · AI & Tools · Assistant · Security · About
Command palette (⌘K) ─ go to · search · do
```

### 2.2 Shell layout (desktop, 1440 × 900; mockups 02, 03)

- **Canvas and surfaces.** A tinted canvas with a faint aurora; the main view is an inset rounded surface; the
  sidebar, inspector, chat drawer, sheets, toasts and palette are glass panels (VISUAL.md).
- **Sidebar (252 px, collapsible with ⌘\\).**
  - Brand row with the collapse button.
  - **Search or command** field (opens the palette, ⌘K).
  - **Home.**
  - **Places:** every volume with a thin capacity bar, a lock and "read-only" for places plans can't change.
    The Recycle Bin of each place opens from the place's context menu and from Settings → Places.
  - **Favorites** (pinned folders, drag to reorder).
  - **Organizing:** one row per open Organization with an honest status line (§4.7). "+" starts one.
  - **Footer:** the **Activity** button (a progress ring for running work and a one-line summary such as
    "1 running", "Applying 52%" or "Nothing running"), Settings, and the theme switch.
  - *Removed from the sidebar:* conversations (they live in the chat drawer and in Activity) and the global
    question badge.
- **Top bar (in the main surface):** back/forward, breadcrumbs, view switch (list, grid, columns), a scoped
  search, **Organize…** (the one entry to the flow for the current folder or selection), the inspector toggle
  (⌘I), and **Ask Claude** (⌘J). The Ask Claude button shows a small clay dot when a conversation has an
  unread reply. It never opens by itself.
- **Main view:** the current place: Home, a folder, search results, an Organization workspace, or Settings.
- **Inspector (320 px, ⌘I, remembered per user):** for the selection: preview, kind, size and dates; **What
  Claude understands** (folder kind, why, "That's not right"); notes and summaries (the existing
  annotations); protections ("Managed by Radarr", "Seeding in qBittorrent"); actions (Open, Organize…, Ask
  about this). Mockup 03.
- **Chat drawer (384 px):** closed by default, opens only from Ask Claude, ⌘J, "Ask about this", or a
  conversation link in Activity. It overlays the main view below 1600 px and pushes it above. Threads list at
  the top, the open thread below, the composer at the bottom with the attached selection as chips.
- **Activity centre:** a popover from the sidebar footer (mockup 04). Tabs **Now** (running jobs with
  truthful progress, pause, stop), **Needs you** (organizations waiting for answers or review, connections
  needing a key) and **History** (every applied change, newest first, with Undo, Details, and failures with
  their reason). Details opens an inline detail view, not the chat.
- **Toasts:** bottom centre of the main view, at most 3 stacked (the older ones shrink behind), 6 s by default
  and paused on hover or focus. A toast for a change carries **Undo** with a countdown ring and **Details**.
  Toasts never carry questions.
- **Command palette (⌘K):** go to (places, favorites, organizations, settings sections), search files (the
  index) and photos by meaning, and do things ("Organize Downloads", "Find duplicates in Photos", "Undo last
  change", "Ask Claude…"). Recent and suggested commands appear first.
- **Keyboard:** the existing file-browser keys stay (arrows, Space for Quick Look, Enter/F2 rename, ⌘⌫ to the
  Recycle Bin, ⌘[ ⌘]). New: ⌘K palette, ⌘J Claude, ⌘I inspector, ⌘Z undo the last change (while its toast
  or Activity entry is reachable), G then H/A/S for Home, Activity, Settings, and in the flow ⌘↵ to continue
  to the next stage.

### 2.3 Views

| View | What it's for | Mockup |
|---|---|---|
| First run | Set up and pick a first organization | 01 |
| Home | Resume, notice, undo | 02 |
| Browse | Files with notes, inspector, toasts | 03 |
| Activity | Everything running, waiting and done | 04 |
| Organization workspace | The 6-stage flow | 05–14 |
| Settings | Plain-language configuration | 15, 16 |
| Phone | Same objects, bottom tabs | 17–19 |

---

## 3. Core objects

| Object | What it is | Where it lives (backend) | Status |
|---|---|---|---|
| **Item** | A file or folder on a place. Has a kind, size, dates, protections and notes. | index per volume (existing) | reuse |
| **Selection** | Items the user picked; can be attached to an Organization or a question to Claude. | client state | reuse |
| **Note** | A summary, info, warning or suggestion attached to a path; goes stale when the file changes. | annotations (existing) | reuse, renamed "Notes" in the UI |
| **Understanding** | What Claude and the local models concluded about a folder: kind, confidence, one-line why, treatment (kept whole, tidy, as photos, kept as-is). User-correctable; a correction is a rule. | **new** table, fed by unit detectors + sampling + local LLM | new |
| **Organization** | A saved organize session on a scope (folder, several folders, or a selection). Has a lens (files, photos, or both as sections), a stage, questions, a current proposal and its revisions, notes for Claude, and a link to the applied plan. Persists until archived. | **new** `organizations` table; wraps today's photo jobs and files runs | new |
| **Question** | One decision with options, a default, an impact (how many items it decides), evidence (thumbnails, snippets) and the proposal change each answer makes. | question generators (existing) + **new** per-organization store | reuse + new |
| **Assumption** | A low-impact decision Claude made without asking, shown with "Change". Turns into a question when touched. | new, alongside questions | new |
| **Proposal (revision)** | The final state as a tree plus the change list grouped by reason; versioned R1, R2… Each revision compiles to a plan. | worker draft → server plan (existing), revisions **new** | reuse + new |
| **Comment** | A note to Claude on a proposal node or on the whole proposal; resolved when a revision addresses it. | **new**, stored with the organization | new |
| **Plan** | The approved, hash-bound, applier-ready list of renames (existing format v3). | plans + approvals + applier (existing) | reuse |
| **Activity entry** | One thing that ran or changed: job, stage change, applied plan, undo, direct action, install, failure. Has state, progress, timestamps and actions (Undo, Details, Retry, Pause). | event bus + jobs + plans (existing), **new** activity feed endpoint | reuse + new |
| **Connection** | Another app or service: kind (protects a library / adds a capability), status, what it unlocks, key status, last test. | integrations (existing) | reuse, regrouped |
| **Capability** | A skill and what powers it (photo understanding: SigLIP 2; names: gemma4 via Ollama), with install state. | providers + tools + installer (existing) | reuse |
| **Rule** | Something learned from an answer, an edit or a dismissal ("Invoices go in Documents/Invoices/<year>"). | rules `rule.v1` (existing) | reuse |

### 3.1 Organization state machine (the single source of status)

```
created → understanding ─┬→ clarifying (needs you: N questions) ─→ proposing → ready (R1)
                         └→ ready (no questions)                            │
ready (Rn) ⇄ refining (Claude writing Rn+1)                                 │
ready (Rn) → approved → applying (k of n) → done | done_with_skips | failed │
done* → undoing → undone            any → paused | stale (files changed)    │
any → archived
```

- **stale:** files in scope changed after the proposal was made (the applier's pre-conditions would skip
  them). The workspace offers "Look again" which re-reads only what changed and keeps every answer, edit and
  comment (they're rules and revisions, not run options).
- The sidebar, Home, Activity and chat threads all render *this* state. A thread about an organization shows
  the organization's state; the server updates it on the applier's result (fixing "applying the plan" staying
  forever), and the sidebar's ring is driven by the job's progress events, which stop with the job (fixing the
  endless spinner). A running state without a heartbeat for 60 s becomes "Not responding since 9:41" with
  Retry.

---

## 4. The universal Organize flow

### 4.1 Entry points
Right-click a folder → **Organize…**; the top bar's **Organize…**; select items → Organize these; a Home
suggestion; the palette; or a request typed to Claude ("tidy my Downloads"), which creates an organization and
replies with a link to it instead of doing the work inside the chat. One organization per scope at a time:
starting again on the same folder resumes it.

**Lens choice is automatic:** Understand decides per subfolder (a photo dump inside Downloads becomes a
*Photos section* of the Downloads organization, mockups 10 and 11). The user can switch a folder's treatment.

### 4.2 The stepper
A horizontal stepper in the workspace header (mockups 05–14): **Understand · Clarify · Propose · Refine ·
Apply · Done**, with checks on finished stages, the current stage as a pill, a clay count on Clarify while
questions wait, and the scope line ("4,120 photos · read-only until you approve"). Users may go back to any
finished stage; going back never loses answers or edits. "Saved" is always visible: every change persists
immediately.

### 4.3 Stage by stage

#### Understand (mockups 05, 10)
- **Claude and the local models:** read only. Index walk, fingerprints (size, head and tail hashes, full hash
  only when needed), metadata (exiftool), unit detection, folder-kind classification (§6.1), photo embeddings,
  faces, places, events (§5.1), duplicates and similar shots. Questions and assumptions are generated as the
  evidence arrives and saved for Clarify.
- **What the user sees:** a big progress ring with % and time left; a pipeline list with each step's *done of
  total* and rate; a live strip of the latest items with their labels; a feed of findings ("14 likely events;
  the biggest: 212 photos by a lake, 18–22 July"); what was **left out on purpose** (tiny icons, folders
  another app manages, hidden files) with Show; and **offers** that change the work, decided up front:
  - Photos: **Describe the hard ones too** (vision model for photos the classifier can't place; on by default
    when the model is available; shows the count and the time it adds). *This replaces the recommendation that
    used to appear only after clearing the Unsure board.*
  - Files: **Rebuildable caches** in code projects (off by default; shows the size). *This replaces the
    "Look for developer artefacts" toggle.*
- **Truth rules:** no step shows a spinner without numbers; a waiting step names what it's waiting for; the
  time left comes from a moving average and is hidden until it's stable; pause and resume keep everything.
- **Exit:** when done, files show "What's in Downloads" (each part, its kind and why, its treatment) with
  **Continue to N questions**; photos go straight to Clarify (or Propose when nothing needs asking).

#### Clarify (mockups 06, 18)
- **Claude:** picks the 3–7 questions with the most impact (`score = log2(1+items) × uncertainty × risk ×
  novelty ÷ effort`, the existing formula), each with evidence and a recommendation; everything below the cut
  becomes an **assumption**.
- **The user sees:** a single page of question cards, the active one highlighted, answered ones collapsed
  with their answer chip and Change; keys 1–9, S skip, Z undo; on the phone a swipeable card deck. On the
  right, **The proposal so far** updates as each answer lands (green flash: "Your last answer moved 212
  photos into 'Lake Tahoe · Jul 2024'"), and **What I'm assuming** lists the defaults with Change.
- **Kinds of question:** name this event; one event or two; is this one trip; screenshots: own folder or with
  their event; keep camera shoots apart; is `Backup` a copy you keep as-is or a folder you still use (*this
  replaces "frozen archive or working folder"*); this looks like a project, is it one; which copy to keep when
  the rule can't tell; what to call this group of related files.
- **Exit:** **Show me the proposal** at any time. Unanswered questions use their defaults, shown as
  assumptions in the proposal.

#### Propose (mockups 07, 08, 09, 11, 19)
- **Claude:** compiles the answers, assumptions and rules into a proposal: the final tree, the change list by
  reason, the counts, and the safety facts (what goes to the Recycle Bin, what stays because another app owns
  it, what a snapshot could restore; existing plan facts).
- **The user sees:** the **After** tree (or Before and after, or Changes only), a detail pane for the selected
  node (photos: the event with its content groups and "why one event"; files: what moved there and why), and
  tabs for **Folders · Structure · Duplicates · Categories** (photos). A bottom bar always shows the totals:
  "2,986 moves · 46 new folders · 312 to the Recycle Bin · nothing deleted, undo anytime", with **Suggest
  changes** and **Approve and apply**.
- **Direct edits** (rename a folder, drag a photo or a file to another group, merge, split, leave out) apply
  to the proposal instantly without Claude; they become rules for this organization.

#### Refine (mockup 12)
- **Comments to Claude:** "Comment" on any node (or the whole proposal) adds a note; notes collect in the
  **Notes for Claude** rail and go together when the user presses **Revise**. Claude replies in the rail with
  a short summary and produces the next revision.
- **Revisions:** R1, R2… are kept. The tree shows the diff to the previous revision (added, changed, removed;
  green, amber, red bars plus a legend; never colour alone) and each note's state (resolved ✓, pending). A
  revision switcher and **Compare** are in the header. The user can approve any revision.
- **Who does what:** direct edits are instant and local; notes need Claude. Claude only proposes; the server
  validates every revision with the shared plan validator before showing it.
- **Inline questions:** when an edit raises a question (splitting an event needs a second name), it appears on
  that node, not in a global place.

#### Apply (mockup 13)
- **Approval** binds the chosen revision's plan by sha256 (existing). The applier applies it (existing; auto
  mode) and reports per-operation progress (**new**: progress events from the applier's journal).
- **The user sees:** *k of n changes*, a bar, time left, counts by kind (folders created, moved, renamed, to
  the Recycle Bin), a short live log, **folders filling up** in the rail, and skipped items with the reason
  ("changed after the plan was made", "seeding in qBittorrent"). **Stop after this file** keeps what's done
  (undoable). The user can leave; a toast arrives when it finishes. No chat opens.

#### Done (mockup 14)
- A restrained finish: a check badge, "Downloads is tidy", before/after numbers, the before and after top
  level side by side, **Open the folder**, **Undo all of it…**, and the skipped items with Review.
- **About undo** in plain words: it puts every file back and restores from the Recycle Bin, as long as the
  bin wasn't emptied and the files weren't moved again; anything changed since is listed, never overwritten.
- **What I learned** with switches (rules), and the reminder that the Recycle Bin is never emptied for you.

### 4.4 Saving, resuming and leaving
Every answer, edit, comment and stage change is stored server-side as it happens. Closing the browser, going
to another folder, or opening the organization on the phone resumes exactly there. Long work (Understand on
100k photos, Apply on 50k moves) continues server-side; the sidebar row and Activity show its progress.
Organizations finished more than 30 days ago move to History (Activity) and leave the sidebar.

### 4.5 How organizations show their status (sidebar, Home, Activity)

| State | Sidebar line | Home card button | Activity |
|---|---|---|---|
| understanding | ring · "Understanding · 62%" | Open · Pause | Now |
| clarifying | clay pill · "4 questions" | Answer | Needs you |
| proposing / refining | ring · "Writing revision 2" | Open | Now |
| ready | green ring · "Ready to review" | Review | Needs you |
| applying | ring · "Applying · 52%" | Open | Now |
| done / done_with_skips | ✓ "Done · undo available" / "Done · 3 skipped" | Open · Undo | History |
| failed | red · "Couldn't apply: why" | Details | Needs you |
| stale | amber · "Files changed · look again" | Look again | Needs you |
| paused | "Paused at 48%" | Resume | Now |

---

## 5. Photos organize

### 5.1 Events first
**Inputs per photo:** capture time (and which source won: DateTimeOriginal+offset, QuickTime, Takeout,
filename, mtime; existing), GPS, face clusters, the SigLIP 2 vector, camera, and source (camera, screenshot,
WhatsApp…).

**Detection (new engine, replacing the 12-hour-gap rule P2):**
1. Sort by time and split on gaps with a **locally adaptive** threshold (larger of 3 h or k × the local
   median gap). Night gaps (local 22:00–08:00) count as 0.3 of their length so a multi-day trip stays whole.
2. Find **home** as the densest location cluster (HDBSCAN, haversine) or the most common city. Consecutive
   days away from home (over 50 km) merge into one **trip**; a jump over 100 km without travel splits.
3. Merge neighbouring segments within 24 h when the **people** overlap (Jaccard ≥ 0.5) and the **scenes** are
   alike (centroid cosine ≥ 0.8); split a segment whose scenes change sharply (indoor party to beach).
4. Keep a group as an event if it has ≥ 15 photos, or ≥ 8 with ≥ 3 people (a party). Smaller groups stay in
   **Everyday**. Screenshots, documents and memes never make or join events.
5. **Type:** Trip (away ≥ 1 night), Outing (away, same day), Occasion (several people, decoration, cake,
   evening, at home or a venue), Everyday.

**Naming:** facts (place from offline reverse geocoding or Immich's city, month and year, occasion tags,
known people) go to the local LLM with a JSON schema and three patterns: "{Place} · {Mon YYYY}", "{Occasion}
· {Mon YYYY}" ("Maya's birthday weekend"), and a fallback "{Weekday} {D Mon} · {N} photos". Low naming
confidence becomes a Clarify question with the suggestion prefilled; users can rename anywhere (one click on
the title). Format choice in Structure: "Lake Tahoe · Jul 2024" or "2024-07 Lake Tahoe".

**Event editing:** rename, merge with…, split by day or at a photo, mark "not an event", drag photos in or
out. Each is a rule for this library.

### 5.2 Content inside events and for loose photos
- Inside an event: grouped by content when the event has more than 60 photos (an assumption the user can
  change); otherwise flat.
- Photos in no event go to **Everyday**, grouped by content.
- **Categories:** the defaults are People (selfies, family and friends), Food, Nature & views, Places &
  sights, Pets & animals, Things, Documents & receipts, Screenshots, Memes & forwards, and **Other**.
  (Today's "Events & weddings" and "Travel" become events.) Users add **custom categories** with a name and a
  one-line description; the description becomes the prompts (existing), and a live preview shows "this would
  take 46 photos" with samples before saving. Users can rename, merge, hide or reorder.
- **Other is always there:** it holds photos that fit no category, by decision. It's different from **Unsure**
  (the model isn't confident). Unsure photos are resolved by the vision model (offer in Understand), by the
  user (Categories → Review: the existing keys 1–0, accept page, train), or at Propose they go to Other by
  default (assumption) or stay in place (option).

### 5.3 Metadata clusters and the hierarchy builder (mockup 08)
**Facets** (each a card with counts and samples; drag a card into the structure):
Date (histogram by year, month, season, weekday, time of day) · Events · Places (city, region, country; home
vs away) · People (named and unnamed face groups) · Camera (make and model; phone vs camera) · Lens · Content
(categories and tags) · Kind and source (camera photo, screenshot, WhatsApp/Signal/Telegram, Instagram or
downloaded, scan, edited export; Live Photo, video, RAW, panorama, portrait, burst) · Quality (blurry, dark,
duplicate) · Orientation and size · Existing folder (the folder names already there).

**The builder:** a column of **levels** (L1 to L4). Each level is a facet with options:
- granularity (year, year-month, month name, season);
- an **otherwise** (Event, otherwise "Everyday");
- a threshold ("only for groups over 60 photos");
- the missing bucket ("Undated", "No place").

Global options are the folder-name format, "groups under 10 photos go to Other" and the maximum folder size
("split by month over 500"). The **live preview** tree under it shows the result with counts. Drop targets are
magnetic (MOTION.md).

The builder warns about bad mixes ("Month above Event splits 3 trips across months"). **Use this structure**
updates the proposal. A structure can be **saved as a scheme** and reused for other folders (a rule).

### 5.4 Claude-suggested schemes
On the left of the Structure tab Claude lists 2–4 ready schemes for *this* library. Each card says why it fits
and shows a sample path and a "fits" bar. Candidates, scored from the facet statistics (rules), then
explained by the local LLM (one or two sentences):

| Scheme | Suggested when | Shape |
|---|---|---|
| By trip and occasion | ≥ 40 % of photos in events | Events/YYYY/Event/Content · Everyday/Content |
| By year, then month | ≥ 90 % dated, few events | YYYY/MM Month |
| By year, then event | balanced libraries | YYYY/Event or Everyday |
| Camera shoots apart | ≥ 10 % from dedicated cameras or RAW | Shoots/YYYY-MM-DD Name · Phone/… |
| By people | ≥ 3 named people covering ≥ 30 % | People/Name/YYYY |
| By place | ≥ 40 % located, ≥ 5 places | Places/Country/City |
| By source | many screenshots and chat images | Camera/… · Screenshots · Chats |
| Keep my folders | the existing structure already scores well | clean-up only |

These mirror how photo apps and people organize (Apple and Google lead with trips and memories; Lightroom
and Mylio import into date folders; Immich's storage template uses "album, otherwise date"). Sources in §15.

### 5.5 Duplicates and similar shots (mockup 09)
- **Groups:** exact copies (same content hash) and near-identical re-saves (strict pHash) count as space to
  free; **similar shots** (bursts and near-identical frames within minutes on one camera) are shown separately
  and never counted unless the user keeps fewer.
- **One click:** **Keep the best of all N** at the top, with the space it frees and the rule in plain words:
  the largest original, keeps its date and location, not a WhatsApp or screenshot copy; in bursts, the
  sharpest with eyes open and the best exposure; already in an event folder wins a tie.
- **Per group:** Keep best · Keep all · a segmented "Keep top pick / Keep 2 / Keep all" for similar shots.
- **Per item** (hover, focus or long-press): **Keep this**, **Recycle**, **Not a duplicate** (a rule: never
  group these again), Open. Keys: K, R, N, ←/→ between groups.
- **Rail:** "After the cleanup" (photos left, space freed, decided by the rules vs by you), the rules, and the
  Not-duplicates list. Nothing is deleted; recycled photos keep their path inside the Recycle Bin.

### 5.6 What stays the same
The analysis job (hashing, previews with HEIC and RAW, exiftool, SigLIP 2 on ONNX, YuNet), bundles moving
together (Live Photos, AAE, XMP, Takeout JSON), the classifier with its trained head and thresholds, search by
meaning, the "already in Immich" badge, and every plan rule in docs/operations.md.

---

## 6. Files organize

### 6.1 Semantic understanding: what each folder is
A folder's **kind** decides its treatment. Signals, cheapest first:
1. **Structural markers** (the existing unit detectors: package.json, .git, Cargo.toml, album and season
   folders, app libraries, backup repositories, databases, Compose stacks, vaults).
2. **Statistics:** kind histogram, depth, name patterns, date spread, EXIF presence, overlap with other folders
   (content Merkle hash, existing).
3. **Content sampling:** names and the first 1 KB or first page of up to 120 files per organization, with the
   built-in extractors. Protected files are never opened.
4. **A local LLM pass** (gemma4 via Ollama, JSON schema: kind, confidence, why in ≤ 15 words, treatment),
   only for folders where 1–3 disagree or are unsure.
5. **The user's correction**, saved as a rule for that path ("this is not a project").

| Kind | Typical signals | Treatment | The "why" line, for example |
|---|---|---|---|
| Code project | manifest or lockfile, src, .git | **Kept whole**: no clean-up inside; optional rebuildable caches | "package.json, src/ and a git history" |
| Git repository | .git | Kept whole | "Its own git history" |
| Document collection | mostly PDF/Office/text on one theme | Tidy lightly: versions, duplicates, loose files by topic or year | "Returns, W-2s and 1099s, 2019–2024" |
| Photo dump | mostly camera images, flat | **Organize as photos** (a Photos section) | "Photos from two phones, June 2019" |
| Media library | "Title (Year)", Season NN, albums | Kept whole; other apps' libraries protected | "Album folders with track numbers" |
| Backup copy | backup/copy/old names, high overlap with another folder | **Question:** kept as-is (only exact copies and junk) or still used | "94 % identical to Documents today" |
| Backup repository, database, app library | restic/borg, Postgres, Lightroom, Calibre, Obsidian | Protected: never moved, never looked inside | "A restic repository" |
| Archive already extracted | zip next to an identical folder | Recycle the archive (or keep it) | "Every file in the zip is in the folder" |
| Download wrapper | drive-download-…, nested single child, __MACOSX | Unwrap | "A Drive export holding one folder" |
| Installers | dmg, exe, msi, pkg, deb | Group; optional "older than N years" to the bin | "12 installers; the newest is from 2023" |
| Synced folder | .stfolder, Dropbox markers | Allowed, but approving asks first | "Syncs to 3 devices" |
| Mixed and loose files | none of the above | Structure (§6.4) | "Invoices, receipts, notes" |

### 6.2 Units are atomic
Code projects, repositories, vaults, libraries, albums, seasons and app data move only whole, and the
analysis never looks for duplicates, junk, empty folders or versions inside them (existing unit policy,
now always on and explained). The only thing offered inside a code project is **rebuildable caches**
(node_modules, .venv, target, build, dist, __pycache__, .gradle), only when a manifest or lockfile shows they
can be rebuilt, offered as one line in Understand and included only when switched on.

### 6.3 Versions, duplicates, junk, wrappers, empty folders
- **Versions:** "x (1)", "x copy", "x v2", "x final", "x final (2)", dates in names and sync-conflict names
  are grouped when their contents are related (text similarity), not just their names. The **newest is kept
  and renamed to the original name** ("Report final (2).docx" → "Report.docx"); older ones move to
  `_versions/` named with their dates ("Report (11 Feb 2024).docx"). Identical versions are duplicates.
  Options: keep a different one, or don't touch versions.
- **Duplicates:** exact copies (staged hashing, existing); the keeper rule (reference folders, not temp or
  download or copy folders, a clean name, the oldest) explained in plain words; the keeper invariant is kept.
- **Junk** (system files), **wrappers** (unwrap), **empty folders** (after junk), **archives already
  extracted** (existing generators).

### 6.4 The proposed structure is part of the proposal
Loose files are always considered: existing folders first (name and topic match), then clusters of files that
read alike (embedding of name and first 1 KB; existing F9), named by the local LLM from their contents, at
least 3 files each. Naming questions go to Clarify only when confidence is low. Files that fit nothing stay
where they are (no "Misc" dumping unless asked). *This replaces the "Suggest a structure" toggle; the analysis
runs once, and re-running never wipes accepted decisions.*

### 6.5 Looks and feels like Photos
The same stepper, the same Understand page shape (rows with kinds instead of a photo strip), the same
Clarify cards (with snippets instead of thumbnails), the same Propose layout (Before and after trees with
NEW / MOVED / RENAMED / KEPT WHOLE tags and "changes, by reason" in the rail), the same bottom bar and Apply
and Done pages (mockups 10–14).

---

## 7. Questions model
- **Generated during Understand** by the existing generators (and Claude via `afs ask`), each with impact,
  evidence, options, a default and its effect on the proposal.
- **Asked in Clarify**, at most 7 on the page, ranked by impact. The rest become assumptions with Change.
- **Answers change the proposal immediately** (the server re-plans in place) and become rules, as today
  ("What I've learned"; after three consistent answers Claude asks before making a habit a rule).
- **Later questions appear inline** where they matter: on a proposal node after an edit, on a duplicate group
  the rule can't decide, on a connection card that needs a key.
- **No global question badge or stack.** Questions from a chat with Claude appear in that conversation. The
  existing stack UI (keys, swipe, undo) becomes the Clarify card component and the phone deck.

---

## 8. Claude and chat
- **Never auto-opens.** Sort, Apply, move, rename, recycle, approve and install show a toast with **Undo**
  (where possible) and **Details** (opens the Activity entry). The chat opens only when the user asks.
- **Where Claude talks instead:** in an organization, Claude's voice is the Understand feed, the
  recommendation on each question, the "why" lines, and the replies in **Notes for Claude**, all in Claude's
  clay colour with the spark mark.
- **Chat threads** are for free-form requests and questions about a selection. A request that changes files
  becomes an organization (link in the reply) or, for small things, a proposal card in the thread with
  Approve, the same as today's action plans.
- **Thread status reflects reality:** derived from the plan or organization it's about: working → Done,
  Done with skips, Failed (with why), Undone. A thread can't stay "applying" once the applier reported.
- **Ask about this** (inspector, context menu) opens the drawer with the selection attached.
- **When no Claude is serving:** the Ask button says "Claude is offline: requests wait"; local-model features
  (summaries, names, classification) keep working; Activity shows queued requests.

---

## 9. Activity, toasts, notifications
- **Activity entries** (mockup 04) for jobs, stage changes, applied plans, undos, direct actions, installs
  and failures; each with state, numbers, timestamps and actions. History is server-side and searchable.
- **Toasts:** for changes the user made (with Undo) and for long work finishing while the user is elsewhere
  ("Downloads is tidy · Open"). Errors that need action go to Needs you and show a red dot on Activity.
- **Undo windows:** Undo is available in History as long as the applier can undo (the journal is complete and
  files are where the plan put them); the toast's countdown only hides the toast.
- **Optional browser notifications** for long jobs finishing, off by default (Settings → General).

---

## 10. Settings redesign (mockups 15, 16)
A full page with a short left nav. Every section starts with one sentence of what it is for; details sit
behind "Why?" and "Details".

| Section | Contents |
|---|---|
| **General** | Theme (System, Light, Dark), density (Comfortable, Compact), motion (System, Reduced, Full), start page, date format, hidden files, browser notifications |
| **Places** | Each place with Can change / Read-only, its Recycle Bin and space, Add a folder, All volumes vs Only these folders (plain words). Writability stays a server-side setting (a safety boundary; §Decisions in REVIEW.md); the page explains it and offers the steps |
| **Connections** | Two groups: **Protect other apps' libraries** (keys let me ask them what they own; read-only) and **AI capabilities** (keys or addresses let me use a service). Each card: status pill, what it gives, address and key state, **Test** with a visible result |
| **AI & Tools** | Capabilities (Understand photos, Faces, Describe photos, Names and summaries, Video dates and thumbnails, Read documents, Transcribe), what powers each, size and licence, **Install** with progress; hardware (GPU memory in use, CPU), download cache |
| **Assistant** | How Claude is connected (a session serving, or the background agent with its budget), "Send every change through Claude", how often to ask (big decisions only … ask more), What I've learned (rules, Forget, Reset) |
| **Security** | Password and sessions (Sign out, Sign out everywhere), LAN-only notice, what is never read (protected paths) |
| **About** | Version and what's new, licences, health checks, export diagnostics |

**Connections details:**
- **Folders other apps manage** replaces "Docker bind mounts". It's detected from the host scan, needs no key
  and no address, and its health is "checked today at 4:00 AM, 67 folders for 14 apps". It can't fail with
  "no address" because it has no network check.
- **Test gives visible feedback:** the button shows Testing… (a spinner and the word), then either a green
  result line ("Passed just now · v5.2.0 · 84 ms · 14 seeding") that stays with its time, or a red line with
  the reason and the fix ("Paperless refused my address (HTTP 400). Fix: add `paperless` to its allowed
  hosts, or change the address"). The button itself turns into "✓ Tested" for 3 s.
- **Statuses:** Connected · Needs a key · Can't connect · Off · Found, not set up · Not needed.

**Installs from the UI:** Install is the consent. The **installer runs as a small always-on service**
(new: an `installer serve` mode of the existing installer) that picks up approved installs, downloads from
pinned sources, verifies every file and reports bytes and percent. The page shows a progress bar, speed and
time left, then Ready. Host commands appear **only** after a failure, as "Only if retrying keeps failing" with
the one command (mockup 16).

---

## 11. First run, empty states and onboarding (mockup 01)
- **First run:** Claude introduces itself in two sentences ("I only read until you approve a plan, and every
  change can be undone"). A checklist: **Places** (found automatically), **Other apps' folders stay theirs**
  (the apps found, as chips), **Understand photos** (Install, size, GPU found), **Naming and summaries** (Ollama
  found: Use it / Not now). On the right, **Where should we start?**: two suggested organizations from a quick
  scan (Tidy Downloads, Organize Camera Uploads, each with what was noticed) and "Just look around". Three
  promises at the bottom.
- **Empty states:**
  - **Home** with nothing in progress shows the suggestions.
  - **Organizing** in the sidebar says "Nothing yet. Right-click a folder → Organize…".
  - **Activity** says "Nothing running. Changes you make show up here, with Undo."
  - **A folder Claude can't change** (read-only) offers Organize as "look only".
  - **A folder another app owns** says "Managed by Radarr: I leave it alone" and offers nothing.
  - **Search with no results** offers "search by meaning".
  - **No photo model** shows Install in place of the photo steps, and the files lens still works.
- **Claude's first answer in chat**, when opened the first time, lists three things it can do with the
  current folder.

---

## 12. Phone layout (mockups 17–19)
- **Bottom tabs:** Home · Browse · Organize (badge for organizations needing you) · Activity (progress ring).
  Claude is the spark button in the header and opens a full-height sheet; Settings sits behind the header
  sliders.
- **Browse:** list rows with a second note line; long-press for the menu; the inspector is a bottom sheet.
- **Organize:** the stepper becomes "Step 2 of 6 · Clarify" with six segments; questions are a swipeable
  deck (left and right are the two most likely answers, up skips, tap for all options) with buttons for the
  same choices; Propose is a list of event cards with cover mosaics and a sticky bottom sheet with the totals,
  Suggest changes and Approve; trees become drill-down lists.
- Toasts sit above the tab bar; touch targets are at least 44 px; swipe gestures always have a button twin.

---

## 13. Accessibility (WCAG 2.2 AA)
- **Contrast:** every text and UI pair checked in both themes (VISUAL.md §4). A new `--field` token gives
  input, checkbox and switch edges 3:1. text-4 is only for disabled and decorative text.
- **Never colour alone:** statuses carry an icon and a word; category dots sit next to their names; diff
  markers have a legend and words in the change list; Claude's colour always comes with the spark mark.
- **Keyboard:** everything reachable; the visible focus ring is 2 px accent with a 2 px offset; skip links;
  arrow keys in trees (`role="tree"`), grids and the stepper; shortcuts listed in the palette.
- **Screen readers:** landmarks (navigation, main, complementary for the inspector and the chat); the stepper
  is a `nav` with `aria-current="step"`; progress uses `role="progressbar"` with values and a text
  equivalent; live regions announce progress politely at most every 5 s, and failures assertively; toasts are
  `role="status"` with Undo reachable by Tab and ⌘Z; photos get alt text from facts ("Photo, 18 Jul 2024,
  South Lake Tahoe: people by a lake").
- **Alternatives to gestures:** drag and drop has Move to… and cut and paste; swipe has buttons; long-press
  has the ⋯ button.
- **Motion:** reduced motion turns movement into fades or instant changes (MOTION.md §6); nothing flashes more
  than 3 times a second.
- **Time:** nothing important expires with a toast; Undo stays in Activity.

---

## 14. What to keep, change or remove

| Current feature (code) | New design | Verdict |
|---|---|---|
| Finder-style list, icons, columns; Quick Look; search; drag and drop; context menu (`components/*View.tsx`, `menu.tsx`, `dnd.ts`) | Same, restyled; DnD with lift and magnetic targets; one **Organize…** entry | Keep |
| Annotations and summaries (`Annotations.tsx`, worker `summarize.py`) | **Notes** in the inspector and a second line on rows | Keep, rename |
| Folder banners (Summary, Warning) at the top of a listing (`AnnBanner`) | Into the inspector and Home "Worth a look"; a slim banner only for protected or synced folders | Change |
| Claude panel always open, conversation list, composer (`ClaudePanel.tsx`; auto-open in `store.ts` openThread, send, approve) | **Chat drawer**, closed by default, never opens by itself | Change |
| Conversations list in the sidebar (`Chrome.tsx`) | Inside the chat drawer and Activity | Remove from sidebar |
| Status bar "2 items waiting for Claude" | Activity button and the Ask Claude dot | Replace |
| Organizers list in the sidebar (photos jobs; spinner from `pstore` polling) | **Organizing** section: every organization (files and photos), status from the server state machine | Change |
| Photos board: folder cards, heap, Sort button (`photos/Board.tsx`) | The Organize flow with the Photos lens; cards → Propose tree and Categories; the heap animation → Propose flight; Sort → Approve and apply | Replace |
| Photos Review (`Review.tsx`: keys 1–0, train) | **Categories → Review** tab in Propose | Keep, move |
| Vision tags button inside Review | **Offer in Understand** ("Describe the hard ones too") | Move |
| Photos Duplicates (copies and similar tabs, click to choose keeper) | One-click keep best, per-item Keep / Recycle / Not a duplicate, per-group options | Change |
| Photo plan dialog (destination, group by year, duplicates, unsure) (`Plan.tsx`) | Structure tab (hierarchy builder, schemes) and assumptions | Replace |
| Events as a P2 question (12 h gaps) | Event engine (§5.1); naming in Clarify | Replace engine, keep question |
| Search by meaning (photo board dock) | Global search ("describe a photo") and the palette | Keep, move |
| Files organizer suggestion cards with Accept, Dismiss, Preview (`FilesOrganizer.tsx`) | Understand (folder kinds) and Propose (before/after, changes by reason); "Don't do this" on a change = dismiss | Replace UI, keep generators |
| "Look for developer artefacts" and "Suggest a structure" toggles | Folded into the analysis: rebuildable-caches offer; structure always proposed | Remove |
| "Frozen archive / Working folder" scope and banner | "A copy you keep as-is / a folder you still use" question; "Kept as-is" tag | Replace wording |
| "Left alone: 1 project, 1 git repo" link | Understand rows with "Kept whole" and the why | Change |
| Re-analyse button | "Look again" in the organization menu; keeps answers and edits | Change |
| Question stack with the global ? badge (`QuestionStack.tsx`, `qstore.ts`) | Clarify page cards, phone deck, inline questions; no global badge | Change |
| What I've learned (Settings) | Settings → Assistant; also on the Done page | Keep, move |
| Settings modal (one long sheet) | Settings page, 7 sections | Replace |
| Integrations settings | **Connections**, two groups, plain statuses, visible Test result | Change |
| Docker bind mounts integration | **Folders other apps manage**; no address, no network health check | Rename, fix |
| Tools settings and download cards (consent, then a host command) | **AI & Tools**: Install = consent; installer service with progress; command only on failure | Change |
| Volumes settings | Places | Rename |
| Agent and background-agent settings | Assistant | Move |
| Sign-in settings | Security | Move |
| Plans, approvals, the applier, journal, undo (`applier/`, server plans) | Unchanged core; progress events and UI Undo everywhere | Keep |
| Action plans (send to Paperless) | Proposal cards in chat, entries in Activity | Keep |
| Nightly sweep suggestions | Home → Worth a look | Keep, surface |
| Phone: sidebar drawer | Bottom tabs, sheets, swipe deck | Change |

---

## 15. Prior art and sources
- **Trips, events and memories:** Apple Photos groups travel into Trips from location data and time away from
  home ([Apple Photos guide](https://support.apple.com/gu-in/guide/photos/phtacde28864/mac),
  [MacStories iOS 18 review](https://www.macstories.net/stories/ios-and-ipados-18-the-macstories-review/9),
  [Apple Community on how trips are decided](https://discussions.apple.com/thread/255713589)). Google Photos
  builds albums from trips using when and where photos were taken
  ([Google blog](https://blog.google/products/photos/smarter-photo-albums-without-work/),
  [Google Photos help](https://support.google.com/photos/answer/6128849?hl=en)). PhotoPrism builds Moments from
  location and time or from labels ([PhotoPrism docs](https://docs.photoprism.app/user-guide/organize/moments)).
- **Date folders and templates:** Mylio's Calendar and Auto Organize ([Mylio
  manual](https://manual.mylio.com/24.3/en/topic/auto-organize-folders),
  [calendar](https://manual.mylio.com/topic/browse-the-calendar-view)); Lightroom Classic's import "By date"
  folders ([Adobe community](https://community.adobe.com/questions-675/photo-import-into-defined-folder-structure-year-2024-folder-name-month-04-day-26-976195));
  Immich's storage template with "album, otherwise date" conditions
  ([Immich docs](https://docs.immich.app/administration/storage-template/)).
- **Duplicates:** Apple Photos' Duplicates album merges into the best copy and keeps metadata
  ([MacRumors](https://www.macrumors.com/how-to/remove-duplicates-photo-library-ios/),
  [Trusted Reviews](https://www.trustedreviews.com/how-to/how-to-merge-duplicate-photos-on-ios-16-4279369));
  Google Photos stacks with a top pick and Lightroom's assisted culling (in `agentic-organizer/photo-research.md`).
- **File organizers:** Hazel's user-written rules ([Noodlesoft](https://noodlesoft.com)); Sparkle's AI-designed
  folder system ([Product Hunt](https://www.producthunt.com/products/sparkle-5/alternatives)); the earlier
  research's review of fclones, rmlint, organize, ai-file-sorter and others (`files-organizer-research.md`).
- **Agentic plan, approve and refine patterns:** intent preview, editable plans and approval gates for
  irreversible actions ([Smashing Magazine, Feb 2026](https://smashingmagazine.com/2026/02/designing-agentic-ai-practical-ux-patterns/));
  interrupt, correct and undo controls ([UXmatters, Mar 2026](https://www.uxmatters.com/mt/archives/2026/03/next-gen-agentic-ai-in-ux-design-evolving-the-double-diamond-process.php));
  ask for approval only once the agent has gathered what the reviewer needs
  ([DZone](https://dzone.com/articles/human-in-the-loop-approval-enterprise-ai-agents)); mixed-initiative
  principles (Horvitz 1999, in the earlier research).
- **Motion:** spring physics tokens (stiffness, damping ratio) as in Material's motion system
  ([Material Components: Motion](https://raw.githubusercontent.com/material-components/material-components-android/master/docs/theming/Motion.md));
  Motion for React and its LazyMotion bundle ([motion.dev](https://motion.dev/docs/react-reduce-bundle-size)).
