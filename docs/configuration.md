# Configuration

Every setting is a key in `schemas/config.v1.json` with its type, default, environment variable
(`x-env`), deprecated names (`x-aliases`), whether the app's Settings may change it
(`x-ui-editable`), whether it is a secret (`x-secret`) and which components read it (`x-scope`).

`.env.example` lists every key once with its default and a short explanation (a server test checks it
against the schema), plus the keys only compose reads: `AFS_NAME`, `AFS_TAG`, `AFS_DATA`, `AFS_WORKER_TARGET`,
`COMPOSE_PROFILES`, `AFS_RUNNER_CLAUDE_VERSION` and the background agent's credential.

**Precedence:** the key's default < the environment (`.env`, passed through compose) < a value set in
the app (stored in `app.db`). Keys marked env only (volumes, writability, addresses, secrets, outbound
network permissions) are never taken from the app. `AFS_LOCKED` (comma-separated globs such as
`applier.*,volumes.*`) makes `.env` win for those keys too; the page shows them read-only.

**Reading them:** `GET /api/v1/settings` (signed in) and `afs settings` (agent token) list every key
with its value, where it came from (`default`, `env` and the variable, or `ui`), and whether it is
locked or env only. Secrets show only whether they are set. `PUT /api/v1/settings/<key> {"value": …}`
changes a UI-editable key (`null` removes the app's value); env-only and locked keys answer 403.

**Deprecated names** from phase 1 and 2 are still read, and the server and worker log one line
listing the ones in use, for example `NAS_ROOTS -> AFS_VOLUMES`, `CRAWL_TIME -> AFS_INDEX_SCHEDULE`.
The old volume model maps onto the new keys: `NAS_ROOTS` becomes the configured volumes and, unless
`AFS_WRITABLE_VOLUMES` is set, also the writable ones (plus `AFS_WRITE_ROOTS`) with Synology `#recycle`;
`AFS_VOLUMES=all|folders` sets `volumes.mode`; `AFS_VOLUMES_LOCK=1` locks `volumes.*`.

The server (`server/src/settings.js`) and the worker and applier (`applier/afs_apply/settings.py`)
implement the same rules; `server/test/settings.test.mjs` checks that they agree.

## Keys added in phase 3 wave B

| Key | Env | Default | Notes |
|---|---|---|---|
| `providers.embed.image` | `AFS_PROVIDERS_EMBED_IMAGE` | `auto` | the photo model: `auto` (built-in SigLIP 2 when installed, else an optional service), `onnx-siglip2`, `immich-ml`, a model id, `none`; UI |
| `providers.face.detect` | `AFS_PROVIDERS_FACE_DETECT` | `auto` | `auto` (built-in YuNet, else Immich ML), `yunet`, `immich-ml`, `none`; UI |
| `providers.llm.chat`, `providers.vlm.chat`, `providers.embed.text.doc`, `providers.ocr.recognize`, `providers.asr.transcribe`, `providers.geo.reverse` | `AFS_PROVIDERS_LLM_CHAT`, `_VLM_CHAT`, `_EMBED_TEXT_DOC`, `_OCR_RECOGNIZE`, `_ASR_TRANSCRIBE`, `_GEO_REVERSE` | `auto` | what serves each use: `auto`, a built-in provider, a connection's id, or `id/model`; set by Use this in Settings -> AI & Tools -> Choices; UI (a signed-in session only) |
| `providers.cloud_allowed` | `AFS_PROVIDERS_CLOUD_ALLOWED` | empty | the capabilities a cloud connection may serve; choosing a cloud service for a use adds its capability, choosing anything else removes it; sensitive items never go; UI (a signed-in session only) |
| `providers.allow_remote` | `AFS_PROVIDERS_ALLOW_REMOTE` | `false` | every use may go to an enabled cloud service (and Ollama's cloud models) without choosing each; sensitive items still never go; env only |
| `photos.yunet_min_score` | `AFS_YUNET_MIN_SCORE` | `0.8` | YuNet's detection threshold |
| `tools.download_cache` | `AFS_DOWNLOAD_CACHE` | empty | a folder of verified downloads (`by-sha256/<hash>`) the installer reuses; env only |
| `worker.resources` | `AFS_WORKER_RESOURCES` | `io,cpu,gpu` | the job classes a worker runs; env only |
| `index.layout` | `AFS_INDEX_LAYOUT` | `per-volume` | `per-volume` (`index/<volume>.db`) or `single` (the phase 1 `index.db`); env only |
| `agent.runner.paused` | `AFS_RUNNER_PAUSED` | `false` | Settings -> Agent; `afs runner pause` pauses, only the app resumes |
| `agent.runner.model`, `.max_turns`, `.timeout_s` | `AFS_RUNNER_*` | `sonnet`, 40, 900 | the background agent's model and safety limits (Q19); UI |
| `agent.runner.max_usd_run`, `.max_usd_day`, `.max_usd_org` | `AFS_RUNNER_MAX_USD_RUN`, `_DAY`, `_ORG` | none (null) | optional money limits per run, per day and per organization (DECISIONS 4: no limit unless you set one; the estimate is always shown); Settings → Assistant → Spending |
| `agent.terms_notice_ack` | `AFS_TERMS_NOTICE_ACK` | `false` | the one-time account-terms notice in Settings → Assistant was seen |
| `agent.runner.concurrency` | `AFS_RUNNER_CONCURRENCY` | 1 | env only |

Compose also reads `AFS_WORKER_TARGET` (`cpu`, `gpu` or `slim`), `AFS_RUNNER_CLAUDE_VERSION` (the runner
image's Claude Code version), and, for the runner only, `AFS_RUNNER_CLAUDE_OAUTH_TOKEN` or
`AFS_RUNNER_ANTHROPIC_API_KEY` (never shown, never stored outside `.env`).

## Keys added in phase 3 wave C

| Key | Env | Default | Notes |
|---|---|---|---|
| `integrations.protect_found` | `AFS_INTEGRATIONS_PROTECT_FOUND` | `true` | protections from no-key integrations (Docker bind mounts, snapshot and sync markers) apply as soon as they are found; UI |
| `integrations.net_probes` | `AFS_INTEGRATIONS_NET_PROBES` | `true` | the worker's GET-only probes of known service names; UI |
| `integrations.scan.daily` | `AFS_INTEGRATIONS_SCAN_DAILY` | `true` | the host applier service runs the read-only host scan once a day; env only |
| `integrations.scan.time` | `AFS_INTEGRATIONS_SCAN_TIME` | `04:10` | when; env only |
| `integrations.mdns` | `AFS_INTEGRATIONS_MDNS` | `false` | reserved (mDNS browsing is not built); env only |
| `integrations.allow_remote` | `AFS_INTEGRATIONS_ALLOW_REMOTE` | `false` | integrations on non-LAN addresses; env only (now read by the worker too) |

The worker no longer has a fixed container name (`<project>-worker-1`, …), so `docker compose up -d --scale
worker=2` works; web reaches the workers by the network alias `${AFS_NAME}-worker`, and the worker holding
the primary lease announces its own address to web.


## Keys added in the redesign, wave 1

| Key | Env | Default | Notes |
|---|---|---|---|
| `ui.shell` | `AFS_UI_SHELL` | `v2` | which design the app shows: `v2` (the new design, the default) or `v1` (the previous design, kept for one release as a fallback: Settings → General → Design, or the palette's "Switch back to the previous design"); UI. See docs/shell-v2.md |

`COMPOSE_PROFILES` in `.env.example` now includes `installer` (the always-on installer service, docs/providers.md).


## Keys added with the background agent's tools (docs/agent.md, "Choosing the background agent")

| Key | Env | Default | Notes |
|---|---|---|---|
| `agent.runner.backend` | `AFS_RUNNER_BACKEND` | `claude-code` | which agent tool the background agent runs: `claude-code`, `codex`, `opencode`, `gemini-cli`; Settings → Claude → Background agent |
| `agent.runner.models` | `AFS_RUNNER_MODELS` | empty | per tool and tier, `tool:tier=model[@effort]` (e.g. `codex:hard=gpt-5.5@xhigh`); replaces the tier in `manifests/agents.json`; UI |
| `agent.runner.model` | `AFS_RUNNER_MODEL` | `sonnet` | now also a tier (`easy`, `normal`, `hard`); a Claude alias means the same tier on the other tools |

Compose also reads, for the runner image and the runner only: `AFS_RUNNER_AGENT_CLIS` (the tools the image
installs, default `claude-code`), `AFS_RUNNER_CODEX_VERSION`, `AFS_RUNNER_OPENCODE_VERSION`,
`AFS_RUNNER_GEMINI_CLI_VERSION`, and the keys `AFS_RUNNER_CODEX_API_KEY` and `AFS_RUNNER_GEMINI_API_KEY` (never
shown). A key typed into Settings is kept in `data/server/secrets/agents/<tool>.json` (0600). Login folders mounted
read-only at `/run/agent-logins/<tool>` (`AFS_RUNNER_LOGINS`) are the third option.

