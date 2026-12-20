# Integrations

Services and tools already on the machine or the local network that the app can **use** or must **protect**,
and cloud services an admin chooses for a capability. None is required, and the app never asks you to install
one. Two kinds of value, in this order:

1. **Preventing damage.** Never move a file a torrent is seeding; never move part of a folder that Radarr,
   Plex, Immich, a backup repository or a database owns; ask before a change that a sync client repeats on
   every device; show which files a snapshot can restore.
2. **Unlocking features.** Local models (Ollama, any OpenAI-compatible server), transcription, document
   extraction (Tika, Docling, Gotenberg), place names, "already in Immich" or "already in Paperless" badges,
   and, only when an admin picks one for a capability, a cloud service (below).

**Integrations only restrict.** Their facts can block or warn; they never allow something the validator
refuses, and an external copy (Immich, Paperless) never counts as the kept copy of a duplicate group.

## States

| State | Meaning | What the admin can do (Settings -> Integrations) |
|---|---|---|
| **Found** | a scan saw it; nothing is enabled | Enable · Enable with key… · Use without key · Ignore |
| **Enabled** | the admin confirmed it | Test · Replace key… · opt into write actions · Disable · Forget |
| **Needs a key** | enabled, but its features need a key | Add key… · Disable |
| **Degraded** | enabled, and its last health check failed | Test · Disable |
| **Ignored** | the admin said no; its protections are dropped | Stop ignoring · Forget |

- **Only an admin session** (signed in, with the page's CSRF token) enables, grants trust, opts into a write
  action or sets a key. Agent, runner, applier and worker tokens get 403 there.
- **Protections that need no key** (Docker bind mounts, snapshot and sync markers) apply as soon as they are
  found: `integrations.protect_found` (default on, Settings). They only restrict; Ignore drops one.
- Every admin change, scan finding, rescan and "apply anyway" is logged (`GET /api/v1/integrations/:id/log`).
- **Test** shows its answer next to the button: a tick with the time and what it found, or what failed.
  Integrations with no address (Docker mounts, snapshot folders) are checked without a network probe: Docker
  mounts on the host scan's findings, a snapshot folder by listing it. Enabling one checks it at once.

## Detection (no container gets the Docker socket)

| Source | Runs | What it does |
|---|---|---|
| **Host scan** | `afs integrations scan` on the host (the admin's own rights), and **daily** from the host applier service (`integrations.scan.daily`, at `integrations.scan.time`) | `docker ps` and `docker inspect` (image, name, ports, networks, bind mounts with rw), `snap list`, running systemd units, `command -v` for a few tools, known config paths **by existence only** (never read: they hold keys), and one GET to each known localhost port (1 s, no credentials, no redirects). Code: `applier/afs_apply/hostscan.py` (stdlib) |
| **Network probes** | the primary worker, daily, and Settings -> "Probe the network" (at most hourly) | GET-only probes of known service names on the worker's networks; a service counts only when its answer has that service's signature (`hostscan.signature`). Off with `integrations.net_probes=false` |
| **Markers** | the worker | `#snapshot`, `.zfs/snapshot`, `.snapshots` on volume roots and one level below |
| **Admin** | Settings -> Add by address | a kind and a LAN address |

Every finding is a `found` row. A second scan refreshes rows; it never duplicates them, and a service you
configured by address (`.env` or the UI) is merged with the container that serves it.

**Docker bind mounts** (shown in the app as *Folders other apps manage (detected automatically)*) become
protections: every read-write bind mount of a container is an **owned root**
("Written by container radarr"), except:
- a download client's mounts (qBittorrent, Transmission, Deluge, slskd) are **in-use roots**: their files may
  be seeding, and only the client can say which (its `/config` mount stays an owned root);
- mounts of a whole volume, `/`, `/home/<user>`, `/mnt` and the like are too broad to protect: the card lists
  them as a warning only;
- sockets, `/proc`, `/sys`, `/dev`, `/run`, Docker's own folders and `/etc/localtime` are skipped.

A library's owned root (Radarr, Sonarr, Plex, Jellyfin, Audiobookshelf, …) **accepts new files**: moving a new
film into it is fine; moving or recycling what is already there is not.

## Catalog

`manifests/integrations.json` is the catalog the server, the worker and the host scan share: title, category,
how it is detected (image, container name, ports, a GET health check), its auth, what enabling unlocks, the
least-privilege advice, what it provides and the write actions an admin may opt into.

| Integration | Gives | Key | Write (opt-in) |
|---|---|---|---|
| Docker bind mounts | owned and in-use roots, path maps for every other integration | none (host scan) | none |
| qBittorrent, Transmission, Deluge | `in_use`: "Seeding in qBittorrent: x, ratio 1.3" (from the torrent list, mapped through the Docker path map) | API key (qBittorrent 5.2+: Bearer; older: user and password), optional RPC user, web password | none: torrent control is never done (Q32) |
| Radarr, Sonarr, Lidarr, Whisparr | root folders -> "Managed by Radarr" | `X-Api-Key` (full access; the app only reads) | rescan after a plan moves something into a root |
| Plex, Jellyfin, Emby, Audiobookshelf | library folders -> "In Plex library …" | token / API key | rescan (Plex: a partial refresh of that path) |
| Syncthing | "Synced to 3 devices"; a busy folder is in use | `X-API-Key` (`afs integrations import-key --from config.xml`, the admin's own command) | none |
| Synology `#snapshot`, ZFS, btrfs/snapper | "Restorable from the snapshot of 2026-11-16 04:00" (same size and modified time only) | none | none |
| Ollama, OpenAI-compatible servers, OpenAI-audio services | provider offers: `llm.chat`, `vlm.chat`, `embed.text.doc`, `asr.transcribe` (Ollama's cloud models only for a use the cloud is allowed for) | optional | none |
| Nominatim, Photon (self-hosted) | `geo.reverse`: place names for photos, from a point rounded to about 100 m | none | none |
| Cloud services (below) | `llm.chat`, `vlm.chat`, `embed.text.doc`, `asr.transcribe`, `ocr.recognize`, `geo.reverse` | API key | none |
| Apache Tika, Docling, Gotenberg | remote extractors after the built-ins | none / optional | none (sending file contents needs the card's notice) |
| Immich | "Already in Immich" by SHA-1 (`POST /api/search/metadata`, needs only `asset.read`); optional people names (P3) | `x-api-key` with `asset.read` (+ `person.read`) | none: `bulk-upload-check` (needs `asset.upload`) is refused by the client |
| Immich machine learning | photo embeddings and faces (optional; never the default) | none | none |
| Paperless-ngx | "Already in Paperless" by checksum (SHA-256, falling back to MD5 for older releases) | a view-only user's token | `send_to`, only through an approved action plan |
| Readarr, Stash, Navidrome, Frigate, Nextcloud, Stirling-PDF, Karakeep | detected only: their Docker mounts or markers protect them | | |

Marker-only "integrations" are unit detectors (below): backup repositories, databases, notes vaults,
Nextcloud data, Frigate recordings, macOS Photos libraries.

## Choices for every capability

Every capability lists all the ways to do it in Settings -> AI & Tools -> **Choices**, grouped **On this
machine** (built in), **On your network** (open-source servers you run) and **Cloud**. Each choice says what
it needs, what leaves the machine, its licence or pricing, and links to its own docs; **Set up** runs the
Connections steps in one sheet (address, key, model, the content notice, then Connect and test) and **Use
this** picks it. The choices are `uses` in `manifests/integrations.json` (version 2,
`schemas/integrations-catalog.v2.json`); every kind there says where it runs (`builtin`, `local`, `network`,
`cloud`), its protocol, what it offers, its auth, what leaves the machine, a docs URL and a licence or pricing
note. A choice that needs a dependency the app doesn't ship, or request signing (AWS SigV4), is listed as
**Planned** and can't be enabled.

Clients are written per protocol, not per vendor (`worker/afs_worker/integrations/`):

| Protocol | Client | Kinds |
|---|---|---|
| OpenAI-compatible (chat with JSON, vision, embeddings, audio transcriptions) | `ai.OpenAICompat`, `ai.OpenAIAudio` | LM Studio, llama.cpp, vLLM, LocalAI, Jan, KoboldCpp, Docker Model Runner, TEI, Infinity, Speaches, whisper.cpp; OpenAI, Google Gemini, Mistral, Groq, OpenRouter, Together, Fireworks, DeepSeek, xAI, Azure OpenAI |
| Ollama | `ai.Ollama` | more Ollama instances |
| Anthropic Messages | `ai.Anthropic` | Anthropic (`llm.chat`, `vlm.chat`; structured output, no sampling parameters; refusals are errors; the server-side fallback is on for the models that take it) |
| Simple REST | `vision.GoogleVision`, `vision.AzureVision`, `speech.Deepgram`, `speech.AssemblyAI`, `places.*` | Google Cloud Vision and Azure AI Vision text reading, Deepgram and AssemblyAI transcription, Nominatim, Photon, the public Nominatim, Google Geocoding, Mapbox |

| Use | On this machine | On your network | Cloud | Planned |
|---|---|---|---|---|
| Search photos (`embed.image`) | SigLIP 2 | Immich ML | | a CLIP server; cloud image embeddings |
| Faces (`face.detect`) | YuNet | Immich ML | never: faces are biometric data | |
| Read text in images (`ocr.recognize`) | PP-OCR | | Google Cloud Vision, Azure AI Vision | Paperless/Stirling OCR, a vision model, Mistral OCR, AWS Textract |
| Describe photos (`vlm.chat`) | | Ollama and the OpenAI-compatible servers | Anthropic, OpenAI, Gemini, Mistral, Groq, OpenRouter, Together, Fireworks, xAI, Azure OpenAI | Bedrock, Vertex |
| Names and summaries (`llm.chat`) | | the same | the same and DeepSeek | Bedrock, Vertex |
| Documents by meaning (`embed.text.doc`) | | Ollama, TEI, Infinity, LocalAI, LM Studio | OpenAI, Gemini, Mistral, Together, Fireworks, Azure OpenAI | |
| Transcribe audio (`asr.transcribe`) | | Speaches, whisper.cpp, LocalAI | OpenAI, Groq, Deepgram, AssemblyAI | Azure Speech, AWS Transcribe |
| Place names (`geo.reverse`) | GeoNames | Nominatim, Photon | the public Nominatim (1 a second), Google Geocoding, Mapbox | |
| Read documents (`extract.text`) | the built-in extractors | Tika, Docling, Gotenberg | | Stirling, Paperless; Azure Document Intelligence, Google Document AI, AWS Textract |
| Video dates and thumbnails | ffmpeg | | | |

### The cloud only where you chose it

- **Nothing calls out** until an admin adds a cloud service, gives it a key, confirms what is sent (the content
  notice) and turns it on. Adding one does not use it.
- **One use at a time.** Choosing a cloud connection for a use (with a confirmation: `cloud: true`) sets that
  use's pin (`providers.llm.chat`, ...) and adds its capability to `providers.cloud_allowed`; choosing anything
  else takes it out again. The registry never picks a cloud offer over a local one by itself, and a pinned
  cloud offer gives way to a local one whenever the cloud isn't allowed. `providers.allow_remote` (env only)
  allows every use at once.
- **Sensitive items never go.** Before anything is sent to a cloud service, the gate
  (`worker/afs_worker/providers/gate.py`) checks every item it is about: protected paths, the sensitive tier
  (names, folders, document kinds and text), Local only places (by name and the places an admin marked Local
  only) are refused, and one item that isn't cleared keeps the whole request on this machine (the local offer
  answers, or nothing does). Text in images goes only for an image the photo model says is not a document;
  scanned PDFs, faces and the home location never go. Place names get a point rounded to about 1 km, never
  one within 2 km of home; Google's answers are not stored (its terms).
- **Their own hosts only.** A cloud kind lists its vendor's hosts; the client calls only those, over HTTPS,
  and refuses a redirect anywhere else. Azure takes your resource's address (`*.openai.azure.com`,
  `*.cognitiveservices.azure.com`).
- **What serves each use is the admin's.** `PUT /api/v1/capabilities/choice` and `PUT /api/v1/settings/providers.*`
  need a signed-in session with its CSRF token; agents, the applier and the worker get 403.

## Keys

- The admin types a key into the card (Settings, or a key card in a conversation after Claude asks with
  `afs integrations ask-key <id>`). The browser posts it **straight** to `PUT /api/v1/integrations/:id/secret`;
  it never passes through an agent.
- Keys are files in `data/server/secrets/integrations/<id>.json` (0600). The API is write-only: cards show
  "key set · last used". The worker fetches a key with its own token (`GET /api/v1/internal/integrations/:id/secret`,
  enabled rows only) and keeps it in memory only while a client lives (10 minutes).
- Nothing logs, publishes or prints a key: the HTTP client logs method, host, path template, status and time
  (never a query string, which is where Google Geocoding and Mapbox take theirs), and error messages drop the
  query too. Cloud keys live in the same key store as every other key.
- `afs integrations import-key <id> --from <config file>` reads one key from a config file (Syncthing's
  `<apikey>`), asks for confirmation and writes it to the key store, printing nothing. It is the admin's own
  command: the agent guard hook denies it to every agent role.
- Least privilege: the card says which key to make (Immich `asset.read`, a view-only Paperless user) and when a
  service has no scoped keys ("this key has full access to Radarr; the app only reads").

## How the core uses them

- **Organizers.** Owned and in-use roots are app-owned units (`units.IntegrationUnitSource`): the Files
  organizer never enters them and the photo scanner skips them. An organizer run on such a folder says
  "Managed by Radarr: nothing is suggested here".
- **Plans.** The server refuses a draft that would move or recycle anything inside an owned root (or the root,
  or a folder holding it) before storing it, and adds the touched roots to `plan.units` with
  `source: integration:<id>`; the shared validator refuses ops inside protected and app-owned units again.
- **Applier pre-flight.** Before applying, the applier calls `POST /api/v1/applier/plans/:id/preflight`. The
  server asks the worker, which asks the enabled download clients (60 s cache), and answers which sources
  must stay: `owned`, `in_use` ("Seeding in qBittorrent …") or `unverified` (the client has no key, is
  disabled or is down: its whole folder stays, Q31). The applier skips those bundles (exit 2, the reason in
  the thread) and applies the rest. The admin may choose **Apply anyway** for `unverified` blocks on a plan
  (logged); a confirmed seeding file is never overridden. The applier never talks to an integration itself.
- **Synced folders.** A plan touching a folder that Syncthing (API or `.stfolder`), Resilio, Dropbox,
  Synology Drive or the Nextcloud client keeps in sync needs an explicit acknowledgement: the server answers
  409 `needs_ack`, and the app asks "Go ahead anyway?" before approving.
- **Plan previews** show what stays where it is, the synced folders and the snapshot safety net
  (`GET /api/v1/plans/:id/facts`, `POST /api/v1/plans/preview-facts`).
- **Rescan after a move** (opt-in per integration): a `plan.applied` event makes one call per service and
  affected root (Radarr `RescanMovie`, Plex partial refresh, Audiobookshelf library scan), retried 3 times and
  logged. Off: zero write calls.
- **Action plans** (`schemas/action-plan.v1.json`): writes to another service, such as sending documents to
  Paperless, are approved in the app like file plans (bound to their sha256) and run by the worker, which
  reads each file read-only and sends it; it then confirms the document by checksum. The local file stays
  until a separate recycle plan is approved. Claude proposes one with `afs send-to <integration> <path>...
  --thread N` (each file's SHA-1 is bound to the plan, so a file that changes is not sent); the thread shows it
  with an **Approve** button. Protected files are never sent. The admin opts into `send_to` on the card first.
- **Providers.** Enabled AI integrations add offers to the capability registry (`afs capabilities`). The
  Ollama and Immich ML instances the providers use follow the enabled rows: one configured in `.env`
  (`AFS_OLLAMA_URL`, `AFS_IMMICH_ML_URL`) is an enabled row, and disabling it in the app turns it off.
- **Extractors.** After the built-ins, an enabled Docling, Tika or Gotenberg reads what they can't (a legacy
  `.doc`, a scanned PDF), only when the admin acknowledged that file contents are sent to it. Protected files
  are never sent; an outage falls back to what the built-ins read.

## Security

- **LAN only by default.** Addresses must be loopback, RFC 1918, link-local, `*.local`/`*.lan`/`*.home.arpa`/
  `*.internal`, `host.docker.internal` or a single-label service name, unless `integrations.allow_remote`
  (env only). Redirects are followed only to such addresses, and only for GETs. A cloud kind's address is
  HTTPS on its vendor's own hosts, with no credentials, port, query or fragment in it.
- Answers are untrusted data: size-capped (1 MB), parsed only as JSON where expected, and fenced as
  `<untrusted source="integration:<id>">` for agents (`afs integrations show`).
- Per instance: 5 requests a second, 3 s timeout (longer for uploads and extraction), and a circuit breaker
  after 3 failures (a minute).
- Health checks (the primary worker): every 5 minutes for enabled rows, every 30 minutes after 3 failures.

## Commands and API

```
afs integrations scan [--no-probes] [--dry-run|--json]   the host scan (found rows only)
afs integrations list [--json] | show <id>                what was found and what it protects
afs integrations ask-key <id> [--thread N]                a key card for the admin
afs integrations import-key <id> --from <config file>     the admin's own command
afs send-to <integration> <path>... [--thread N]          an action plan for the admin to approve
afs-apply scan-host [--json]                              the same scan, printed (no report)
```

Routes (OpenAPI: `openapi/afs.v1.yaml`): `GET /api/v1/integrations`, `POST /api/v1/integrations/:id/{enable,
disable,ignore,unignore,forget,test}`, `PATCH /api/v1/integrations/:id`, `PUT|DELETE /api/v1/integrations/:id/secret`,
`POST /api/v1/integrations` (add by address), `POST /api/v1/integrations/probe`, `POST /api/v1/agent/integrations/scan`,
`POST /api/v1/applier/integrations/scan`, `POST /api/v1/applier/plans/:id/preflight`, `GET /api/v1/plans/:id/facts`,
`POST /api/v1/plans/:id/ack`, action plans under `/api/v1/action-plans` and `/api/v1/agent/action-plans`,
`GET /api/v1/capabilities/choices` (each use, its choices and connections, what serves it now) and
`PUT /api/v1/capabilities/choice` (`{use, choice: auto | a built-in provider | a connection's id, model?, cloud?}`).

## Adding an integration

A catalog entry in `manifests/integrations.json`, a client class in `worker/afs_worker/integrations/`
(`health`, `owned_roots`, `in_use`, `facts`, `offers`, `act`) registered in `CLIENTS` (or, for a service that
speaks a protocol the app already has, only the entry with its `protocol`; a cloud one also needs `hosts`,
`data_leaves`, `docs_url`, `pricing` and `content_notice`), a choice in the `uses` it serves, a signature in
`hostscan.signature` if it can be found by a GET, tests against a stub server (`worker/tests/test_integrations.py`),
and a row in the table above. Marker-only integrations are unit detectors (`worker/afs_worker/units/builtin.py`).

## Not yet

Synology DSM and TrueNAS APIs, restic/borg/Kopia "is this backed up?", Duplicati and Kopia servers, slskd,
SABnzbd/NZBGet, Navidrome and Stash APIs, PhotoPrism and LibrePhotos, Karakeep bookmarks, mDNS browsing
(`integrations.mdns` is reserved; off), and moving a seeding torrent's storage through its client (Q32).
