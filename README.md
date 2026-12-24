# Agentic Filesystem

A file browser for your own computer or home server, with Claude built in. Ask it to sort a photo library or a messy downloads folder and it shows you a plan first. Nothing changes until you approve, and every change can be undone.

**Status:** first public release (v0.0.1). Runs on Linux with Docker. It should also run on macOS and Windows through Docker Desktop, but that is not tested yet.

![Organizing a Downloads folder: Claude asks one question, proposes a plan, and applies it after approval](docs/screenshots/files.gif)

## How it keeps files safe

- The app sees your disks as read-only.
- Only one small component can make changes, only in folders you name, and only from a plan you approved.
- It moves and renames. It never overwrites or deletes; trash is a move to a recycle folder.
- Local by default. A cloud service is used only for a feature you chose it for.

## Quick start

You need Docker Engine 25 or later and Docker Compose 2.24 or later.

```sh
git clone https://github.com/keyurgolani/agentic-filesystem.git
cd agentic-filesystem
cp .env.example .env
# In .env, set AFS_WRITABLE_VOLUMES to the folders plans may change
cp compose.override.example.yaml compose.override.yaml   # list the same folders here
cli/bin/afs set-password
docker compose up -d --build
```

Open http://127.0.0.1:10109. [Full install guide](docs/install.md) · [Security model](SECURITY.md) · [Try the demo library](docs/demo.md)

I designed and built this project, directing AI agents to deliver my design.

## Features

- **Files:** list, icon and column views, search over an index, Quick Look, drag and drop (or **Move to…**), a menu
  on everything (right-click, or long-press on a phone), favorites, notes and local-model summaries, and an inspector
  that says what Claude understands about a folder.
- **One Organize flow for photos and files:** *Understand → Clarify → Propose → Refine → Apply → Done*. It is saved
  as you go, resumes from any browser, and shows its real status in the sidebar, on Home and in Activity.
- **Photos, events first:** trips and occasions found from time, place, people and what's in the photos, named
  offline ("Lake Tahoe · Jul 2024"); you choose the folder structure (or take one of Claude's suggestions); duplicates
  in one click; search by meaning ("dog at the beach").
- **Files, understood first:** each part of a folder gets a kind and a one-line why (a code project is kept whole, a
  photo dump is organized as photos, a backup copy is asked about in plain words), then one proposal: structure,
  duplicates, junk, wrappers and versions (the newest keeps the original name).
- **Organize inside the folder:** Claude reads the folder you're looking at and asks in a small tray at its foot, one
  question at a time, with the files each question decides lit up in the list. Then the plan opens side by side
  (before and after), with a floating bar to suggest changes or approve.
- **Claude, calm:** it never pops up. Questions are asked once, together, at Clarify, and your answers become rules;
  leave notes for Claude on a proposal and press Revise to get revision 2 with its differences marked; ask about
  anything with the spark button (⌘J).
- **Undo everywhere:** every change shows a note with Undo, Activity lists every change with Undo, and Done has
  *Undo all of it*.
- **Integrations:** it notices the services already on your machine (torrent clients, media servers, Syncthing,
  snapshots, Ollama, Immich, Paperless) and uses them to be more careful: a file a torrent is seeding stays where it
  is, and a library another app manages is left alone.
- **Your choice for every capability:** photos, faces, text in images, descriptions, names and summaries,
  transcription, documents and place names each list their choices: built in, an open-source server on your
  network (Ollama, LM Studio, llama.cpp, vLLM, Immich ML, Tika, Nominatim, Whisper servers and more), or a cloud
  service you add with your own key (Claude, OpenAI, Gemini, Mistral, Google Cloud Vision, Deepgram and more).
- **Phone:** bottom tabs, sheets, a swipe deck for questions, touch targets of at least 44 px.

## See it work

Everything below was recorded on the demo library: about a thousand generated files with made-up people, places
and companies (`scripts/demo/make-library.py`). [docs/demo.md](docs/demo.md) shows how to run the same demo on your machine.

**Photos.** 712 camera-roll photos become six named events and an everyday section, after one question about
screenshots; 141 copies and burst frames go to the Recycle Bin, keeping the best of each group.

![Organizing a camera roll: reading every photo, one question, events with their photos, and the duplicates with the best copy of each group kept](docs/screenshots/photos.gif)

**Browsing.** The inspector, Quick Look, the command palette, and a rename with Undo.

![Browsing the Downloads folder: the inspector, Quick Look, the command palette and a rename that is undone](docs/screenshots/browse.gif)

| | |
|---|---|
| ![Home: what's in progress, what needs you, and recent changes](docs/screenshots/home.png) | ![Home in the dark theme](docs/screenshots/home-dark.png) |
| ![Browse: a Downloads folder in list view, with the inspector](docs/screenshots/browse.png) | ![Understand, over the real folder: every photo read on this machine, and what Claude may see, in the tray](docs/screenshots/understand.png) |
| ![Clarify in the tray: one question at a time over the folder, with example photos and the plan so far](docs/screenshots/clarify.png) | ![Propose: six events, then everyday photos by what's in them](docs/screenshots/organize-photos.png) |
| ![Duplicates: copies and bursts, the best of each group kept](docs/screenshots/duplicates.png) | ![A Downloads folder before and after, with the reason for every change and the floating bar to approve](docs/screenshots/organize-files.png) |
| ![Refine: Claude's revision 2 after a note, with the differences marked](docs/screenshots/refine.png) | ![Done: what changed, what was learned, and Undo](docs/screenshots/done.png) |
| ![Clarify for documents: one question in the tray, with the documents it renames lit up in the folder](docs/screenshots/clarify-files.png) | ![Documents sorted by what they are: finance, health, taxes by year](docs/screenshots/organize-documents.png) |
| ![Settings: every capability with its choices, built in, on your network or in the cloud; models install only when you press Install](docs/screenshots/settings.png) | ![On a phone: Home, photo events as cards, and a documents proposal](docs/screenshots/phone.png) |

## Safety in detail

- **Everything is read-only in the app's containers.** The host's `/` (or each chosen folder) is mounted
  read-only, recursively; each container checks its mounts at start, in its health check and every 30 seconds.
- **Every change is a plan you approve.** Drag and drop, rename, new folder, trash and organizer plans all
  become a plan file; your approval is bound to its SHA-256. Only the applier (`afs-apply`, Python standard
  library only) carries plans out, only on the volumes in `AFS_WRITABLE_VOLUMES`, and only by renaming:
  never a copy, an overwrite or a delete. Trash is a move into the volume's recycle folder. Every plan has an
  undo log (`afs-apply undo <plan>`).
- **Secrets stay unread.** Names may be listed, but the content of keys, password stores, `.env` files,
  databases, SSH and cloud credentials, home dot-folders, `/etc`, `/root` and the app's own data is never
  served, thumbnailed, summarized or sent to a model (`manifests/protected-paths.json`).
- **Other apps' folders stay theirs.** Integrations only restrict: nothing moves inside a folder another app
  owns, seeding files stay, a change in a synced folder asks first, and plan previews say what a snapshot
  could restore. You enable each one; keys go into a write-only key store, never through Claude.
- **Local by default.** No telemetry, no CDN. Models and tools download only after you press Install in
  Settings -> AI & Tools, from sources pinned by SHA-256 in `manifests/`. A cloud service is used only for a
  capability you chose it for, never picked over a local one, and sensitive, protected and Local only items,
  faces and photos near home never go to it.
- **Sign-in and LAN only.** scrypt password, `HttpOnly; SameSite=Strict` sessions, same-origin JSON writes,
  a CSRF token for approvals, DNS-rebinding protection. See SECURITY.md for the threat model and its limits.

## How Claude works with it

Requests you type in the app go to a queue; plans you approve go to the applier, not to Claude.

- **Interactive:** start Claude Code in this repository with `AFS_HOME=<deployment folder>` and ask it to serve
  the app. The `afs-serve` skill watches the queue (`cli/bin/afs-listen`), takes each request, and answers
  with the `afs` CLI: it can read, reply, annotate, ask you a question, summarize with a local model, and
  propose plans (`afs propose`) or action plans (`afs send-to`) that you approve in the app. It never
  approves, applies, installs or sets keys; a guard hook enforces that.
- **Background agent (optional):** a container runs `claude -p` for requests no interactive session takes
  within a minute, with read-only volumes, no web tools and spending limits. It needs your own Anthropic API
  key (or a `claude setup-token` token) in `.env`. One agent holds a conversation at a time (leases), and an
  interactive session can take one over.

docs/agent.md explains serving, leases and the background agent.

## Documentation

- docs/install.md: install on Linux, macOS, Windows; upgrade; troubleshooting
- docs/operations.md: every feature, the plan format, the applier, the data folder, tests
- docs/configuration.md: settings and their precedence (`schemas/config.v1.json`)
- docs/providers.md: models, tools and the installer
- docs/integrations.md: what the app detects and protects
- docs/agent.md: serving the queue, leases, the background agent
- docs/shell-v2.md: the new design (the default), organizations, Activity, the phone, the checks, and where to build on them
- docs/benchmarks.md: measured speeds
- docs/demo.md: the demo library, a demo instance, and how the screenshots are made
- API: `openapi/afs.v1.yaml`; contracts: `schemas/`
- SECURITY.md, CONTRIBUTING.md, CHANGELOG.md, NOTICE

## Layout

- Containers: `init` (one-shot), `web` (Node: UI, API, index, queue), `worker` (Python: photo analysis,
  organizers, models, integrations), `applier` (profile `applier`), `installer-service` (profile `installer`:
  installs what you approve, with progress), `installer` (profile `tools`, one-shot), `agent` (profile `agent`,
  off by default).
- Images are built locally: `agentic-filesystem-{web,worker,applier,runner}:<AFS_TAG>`.
- State: `./data` (see docs/operations.md, "Data folder") and `./state` (the applier's undo logs).

## Licence

Apache-2.0 (LICENSE). Third-party licences: NOTICE.
