# Try it on a demo library

You can see what Agentic Filesystem does without pointing it at your own files. `scripts/demo/make-library.py`
makes a library of about a thousand synthetic files that look like a real household's folders:

| Folder | What's in it |
|---|---|
| `Camera Uploads/` | A phone's camera roll over two years: a lake trip, a city trip abroad, a weekend away, a day at the beach, a birthday party, a snowy holiday, everyday food, pets and selfies, bursts, a camera shoot from a second camera, screenshots (chats, maps, apps, and screenshots of family photos), forwarded greetings, photographed receipts, exact copies, messenger re-compressions and Live Photos |
| `Phone/` | A smaller roll of the same kinds |
| `Downloads/` | Meeting notes, three versions of a report, a code project, installers and their duplicates, half-finished downloads, zips (one already extracted), statements, tax forms, an offer letter, a report card and a file that can't be read |
| `Documents/` | The owner's own folders (`Taxes/<year>`, `Medical`) next to a pile of scans and downloads with names that say nothing |
| `Old laptop (2019)/` | A backup copy: code projects with their caches, course work, a photo export and junk |

Nothing in it belongs to anyone. The people, banks, employers, clinics, schools and addresses are made up, the
photos are drawn, and every number is random. The same seed always gives the same files.

```sh
pip install pillow                                  # ffmpeg is optional (the Live Photos' videos)
python3 scripts/demo/make-library.py ~/afs-demo/library
```

## A demo instance that sees only the demo library

Show the app nothing but the demo folder: folders mode, and the demo folder as the only mount.

In `.env`:

```sh
AFS_VOLUME_MODE=folders
AFS_VOLUMES=/home/alice/afs-demo/library
AFS_WRITABLE_VOLUMES=/home/alice/afs-demo/library
```

In `compose.override.yaml` (`!override` replaces the host's `/` mount):

```yaml
services:
  web:
    volumes: !override
      - { type: bind, source: /home/alice/afs-demo/library, target: /host/home/alice/afs-demo/library, read_only: true }
      - ${AFS_DATA:-./data}/server:/data/server
  worker:
    volumes: !override
      - { type: bind, source: /home/alice/afs-demo/library, target: /host/home/alice/afs-demo/library, read_only: true }
      - ${AFS_DATA:-./data}/worker:/data/worker
      - ${AFS_DATA:-./data}/models:/data/models:ro
      - ${AFS_DATA:-./data}/tools:/data/tools:ro
  applier:
    volumes:
      - { type: bind, source: /home/alice/afs-demo/library, target: /host/home/alice/afs-demo/library }
```

Then `docker compose up -d --build`, sign in, and install *Understand photos* (and, if you like, *Find faces*,
*Read text in images* and *Place names*) in Settings → AI & Tools. Right-click `Camera Uploads` → Organize → As
photos, or `Downloads` → Organize → As files.

Every change is a plan you approve, and *Undo all of it* on the Done page puts the library back as it was. To start
over, delete the library and make it again.

## The UI checks and the screenshots

The checks in `scripts/ui/` (`check.mjs`, `e2e.mjs`, `axe.mjs`) and `scripts/e2e-photos-revise.mjs` run against an
instance like this one: `AFS_TEST_LIBRARY` is the demo library and `AFS_TEST_FOLDER` its `Downloads`. The
screenshots and recordings in `docs/screenshots/` come from it too (`scripts/demo/capture.mjs`).
