# Serving the queue: interactive sessions and the background agent

## Interactive (a Claude Code session on the host)

Start Claude Code in this repo with `AFS_HOME=<deployment folder>` so the skills (`.claude/skills`), the guard
hook and `CLAUDE.md` load, then ask it to serve the app (the `afs-serve` skill). It arms a Monitor on
`afs-listen` (or `bin/agent-listen` for the old `NASB` prefix):

```
AFS thread=12 msg=31 kind=chat items=1 text="What is in the inbox?"
AFS-WARN server unreachable
AFS-OK connected
```

Since wave 3 a line can also be `kind=revise` with `org=<organization> rev=<n>`: the owner pressed **Revise** in an
organization's workspace. Read the request with `afs org show <org>` (its notes for Claude, each part of the folder
and how it is treated, the changes by reason with their ids) and post revision `n` with
`afs org revise <org> --move <path>... --to <folder> --note "…" --resolves <note ids>` (also `--leave`, `--recycle`,
`--rename <folder>=<name>`, `--off|--on <change id>`, `--caches on|off`, `--keep-version <set>=<path>`, or
`--from rev.json | --from - | --edits '<json>'`). The app validates it; the owner compares and approves it. The
afs-revise skill has the steps.

A **photos** organization is revised with the same command and simple edits, after looking at the photos:
`afs org show <org> --tree` lists every folder of the proposal with its photos (`#id`, name, category, confidence,
source), and `afs org sheet <org> [--folder X] [--per 60]` writes numbered contact sheets (JPEG grids of the
worker's thumbnails) to the organization's agent-view folder, `data/agent-view/<org>/` (or the temp folder), and
prints the `n -> #id` map. Sheets send thumbnails to the agent's provider, so they need the organization at
**Samples**: every organization starts at Names, and the owner turns on "Let Claude see thumbnails for this
organization" in its Notes for Claude (`afs org consent <org>` says the level; below Samples `afs org sheet` exits 3
with where to turn it on: ask the owner, never read the photos another way). Sensitive photos are grey tiles; photos
in Local only folders are left out; every sheet and tile is written to the organization's ledger. Then:

```
afs org revise <org> --new-folder "Family & friends" --move @3 @17 @21 --to "Family & friends"   --move @40 @41 --to "Forwards & memes" --category docs=@52,@53 --rename e1a2b3c4d5e6f="Diwali at home"   --merge e1a2b3c4d5e6f+e0f1e2d3c4b5a --split e9a8b7c6d5e4f --leave @60 --recycle @61 --note "…" --resolves c1,c2
```

Photos are `@n` (the last sheets), `#id` or a path; `--to` takes a folder of the proposal, a `--new-folder`, or a
category (a folder named like a category also gives its photos that category). The worker keeps the edits as labels
(source `claude`) and destinations for this library, re-plans, runs the shared validator and refuses the whole
revision with every reason when one edit is wrong (nothing is kept). `--recycle` takes duplicates only and never the
last copy of a group. Approving the revision compiles the proposal then, as for files.

The line format is otherwise unchanged from phase 1. The listener now connects to `/api/v1/agent/stream?mode=interactive`,
claims each offered thread's **lease** before printing its line (a thread another agent holds is skipped), and
caches the lease token so `afs reply`, `afs status`, `afs propose` and `afs ask` carry it (`X-AFS-Lease`).
On a phase 1/2 server it falls back to the old stream.

**Leases** (one agent per thread): a new message goes to the thread's holder, else to interactive sessions
first and to the background agent when none claims it within `agent.interactive_grace_s` (60 s), or at once
when no interactive session is connected. A call with an old token gets 409 `lease_lost`. `done`/`failed`
free a lease; `needs_input` keeps it soft for 24 h; a disconnect softens it. `afs lease takeover <t>` takes
a thread from the background agent (interactive sessions only).

## The background agent (headless runner; off by default)

A container (`runner/Dockerfile`, compose profile `agent`) runs `afs-runner`, which runs the chosen agent tool
headless once per message no interactive session took (Claude Code's `claude -p` by default; Codex, OpenCode or
Gemini CLI by choice, below). For Claude Code: read-only mounts, Bash limited to `afs`, no web tools, no MCP, project
skills and hook, `--permission-mode dontAsk --permission-prompts none`, and safety limits (`max_turns` 40,
`timeout_s` 900, one run at a time, Pause). Money limits (`agent.runner.max_usd_run`, `max_usd_day`, `max_usd_org`)
are off unless the owner sets one in Settings → Assistant → Spending; the estimate and the spend are always shown. It
can read, reply, annotate, ask and propose plans; it can never approve, apply, install or write. Its
transcripts, sessions and spend ledger stay in `data/runner`.

To turn it on (the owner's steps; the app never offers a Claude login):
1. Make a credential: `claude setup-token` (your own subscription, at your own discretion) or a Console API key
   (recommended for anything published). Put **one** of them in the deployment's `.env`:
   `AFS_RUNNER_CLAUDE_OAUTH_TOKEN=…` or `AFS_RUNNER_ANTHROPIC_API_KEY=…` (an API key wins if both are set).
2. In `.env`: `AFS_RUNNER_ENABLED=true` and add `agent` to `COMPOSE_PROFILES`.
3. `docker compose build agent && docker compose up -d` (the init service writes `data/runner/runner.token`).
4. Watch Settings -> Assistant (pause, spending, optional limits) and `docker compose logs -f agent`. A refused credential pauses
   it (`paused: auth`) until you resume it in the app. Hard stop: `docker compose stop agent`, or delete
   `data/server/secrets/runner.token` and restart web.

The image installs Claude Code from Anthropic's signed apt repository at `AFS_RUNNER_CLAUDE_VERSION` (2.1.323),
checking the key fingerprint. Egress is the Anthropic API and the web service; a proxy can be given with
`HTTPS_PROXY` (an allowlist proxy is not part of the app).

## Choosing the background agent (Claude Code, Codex, OpenCode, Gemini CLI)

The background agent can run one of four agent tools headless. **Claude Code stays the default.** The owner picks
one in **Settings → Claude → Background agent** (`agent.runner.backend`); the runner reads the choice before every
run. Whichever tool runs, the rules are the same: read-only volumes, only the `afs` commands of
`manifests/runner-commands.json` (one plain command at a time) and read-only tools, no web, no MCP, and plans
instead of changes. Each tool's own permission system is set to that, and the guard hook
(`.claude/hooks/afs-guard.py`, role runner) checks every call again for every tool; a guard that breaks denies.
The guard reads a command as a shell quotes it: `; & | < >` and a new line chain or redirect only outside quotes, so
`--to "Family & friends"` and a multi-line reply in quotes pass, while `$(…)`, backticks, `${…}` and `<(…)` are
refused everywhere, quoted or not, and so is an unterminated quote.

### What each tool is and how it runs here

| | Claude Code | Codex CLI | OpenCode | Gemini CLI | Antigravity |
|---|---|---|---|---|---|
| Headless mode | `claude -p --output-format stream-json` | `codex exec --json` | `opencode run --format json` | `gemini -p --output-format stream-json` | none: the IDE's `antigravity chat` opens an editor window |
| Next message of a thread | `--resume <uuid>` (the runner picks it) | `codex exec resume <id>` (Codex reports it) | `--session <id>` (reported) | `--session-id`, then `--resume <uuid>` | — |
| Permissions it gets | `--tools`, `--allowedTools`, `--disallowedTools`, `dontAsk`, PreToolUse hook | approval `never`; the guard as a **managed** PreToolUse hook and the admin's commands forbidden in the image's `/etc/codex/requirements.toml`; `.rules` allow the afs commands; web search, MCP, apps, plugins, browser, sub-agents off | `permission` map (bash only the afs commands, `edit`, `webfetch`, `websearch`, `task` denied, reads outside the repo only in the volumes), a `tool.execute.before` plugin = the guard | policy file (every tool denied but the read tools and the afs commands; `ask_user` = deny headless), a `BeforeTool` hook = the guard, system settings | — |
| Project instructions | `CLAUDE.md`, skills, hooks (native) | `AGENTS.md` (native); the afs skills inlined into a session's first prompt | `AGENTS.md` and `.claude/skills` (native) | `AGENTS.md` as its context file; skills inlined | — |
| Id (`agent.runner.backend`) | `claude-code` | `codex` | `opencode` | `gemini-cli` | `antigravity` (and `antigravity-cli`) |
| Credentials | `claude setup-token` or a Console key (.env), or a key in Settings | an OpenAI API key (Settings or .env), or a ChatGPT sign-in | a provider key in Settings (with the provider id), or its sign-ins | a Gemini API key (Settings or .env), or a Google sign-in | — |
| Models by tier (easy / normal / hard) | haiku / sonnet / opus | gpt-5.4-mini / gpt-5.5 / gpt-5.5 at `xhigh` effort | set them (`opencode:normal=provider/model`); empty = its default | flash / auto / pro | — |
| Images | yes (Read) | yes (`view_image`; see the gap below) | yes (read, attachments) | yes (read_file) | — |
| Cost | USD per run (`total_cost_usd`) | tokens only | USD per step, summed | tokens only | — |
| Per-run limits | `--max-budget-usd`, `--max-turns` | the runner counts tool calls; no USD | the runner stops it at the USD cap or the turn cap | `model.maxSessionTurns`; no USD | — |

**Antigravity** is detected (its binary, version and folders) and shown as *detected; can't serve in the
background*: it is an Electron editor, and `antigravity chat` hands the prompt to an editor window and prints
nothing. Google's separate **Antigravity CLI** (`agy`) has a documented headless mode (`agy -p --output-format
stream-json`), but it signs in only with credentials cached by an interactive session (no API key), installs with a
script rather than a pinned package, and its piped output has known problems; it has no adapter in this release and
is listed as detected-only when it is installed.

**Model tiers.** `agent.runner.model` takes a tier (`easy`, `normal`, `hard`), a Claude alias (`haiku`, `sonnet`,
`opus`, the same tiers on the other tools) or a model id. `agent.runner.models` replaces a tool's tier
(`codex:hard=gpt-5.5@xhigh`, `opencode:normal=anthropic/claude-sonnet-5-5`; `@` adds a reasoning effort). The chosen
tool, its tiers and its capability flags (`vision`, `structured_output`, `model_tiers`, `cost`, `resume`) are in
`GET /api/v1/agent/runner` for the Claude-first engine, with `provider`: the tool as `schemas/agent-provider.v1.json`
describes it (capabilities, the model per tier; `default` = the tool's own). Settings' rows carry the same.

**Steps.** The runner normalizes each tool's stream into `schemas/agent-step.v1.json` steps (a kind, a title in plain
words, the afs subcommand; never a tool's arguments, which hold file names) and posts them to the thread (`POST
/api/v1/agent/runner/steps`; the server numbers them, adds the provider, model and tier, and broadcasts `agent.step`;
the last 50 per thread at `GET /api/v1/threads/:id/steps`). A thread's run has no `task` id; a run that serves an
agent task (wave 2) adds it. Each run ends with a `done` or `failed` step. **Spend:** `data/runner/spend.jsonl` gets one line per run with the tool, the USD where
the tool reports it (`usd_reported`) and the tokens.

**Codex specifics.** Codex runs only hooks a person reviewed, or managed ones. The runner image writes the guard as
a managed hook into `/etc/codex/requirements.toml` (with `allow_managed_hooks_only`, the forbidden commands, web
search off and no MCP server); the runner refuses Codex where that file is missing (outside the image). Its sandbox
mode is `danger-full-access` because the container is the sandbox: Codex's Linux sandbox needs user namespaces that
a hardened container (no capabilities, `no-new-privileges`) doesn't grant, and its read-only mode would cut `afs`
off from the app. **Known gap (Codex 0.130):** its hooks don't fire for `view_image`, and the tool can't be turned
off, so the protected-path rule doesn't apply to an image Codex opens (it still can't list folders or read text
outside `afs`). Prefer another tool if that matters.

**OpenCode specifics.** OpenCode asks its small model for a session title on the first message (one extra short
call per thread). It reads no project config from the repo (`OPENCODE_DISABLE_PROJECT_CONFIG`), never shares or
auto-updates, and its search uses Debian's ripgrep from the image, so it downloads nothing at run time.

**Gemini CLI specifics.** Since 18 June 2026 Google serves free-tier and Google One accounts through the Antigravity
CLI instead of Gemini CLI, so a personal Google sign-in may stop working there; an API key is the dependable choice.

### The runner image

`AFS_RUNNER_AGENT_CLIS` (default `claude-code`) lists the tools the image installs, space- or comma-separated:
`claude-code codex opencode gemini-cli`. Claude Code comes from Anthropic's signed apt repository; the others from npm at
exact versions (`AFS_RUNNER_CODEX_VERSION` 0.130.0, `AFS_RUNNER_OPENCODE_VERSION` 1.18.3,
`AFS_RUNNER_GEMINI_CLI_VERSION` 0.42.0), with npm's integrity check and without install scripts. Each adds 150-350
MB (the image is about 640 MB with Claude Code alone and 1.4 GB with all four), so only list what you'll use. One
image holds every listed tool, which keeps one compose service; a variant per tool would be smaller but would make
switching in Settings a rebuild. Settings shows what the running image has (the runner reports it).

### Setting one up (the owner's steps)

Pick a credential the way that suits you; the app never offers a sign-in flow and never shows a key back.

1. Add the tool to the image: `AFS_RUNNER_AGENT_CLIS=claude-code codex` (for example) in the deployment's `.env`, then
   `docker compose build agent && docker compose up -d agent`.
2. Give it a credential, one of:
   - **An API key in Settings** (Settings → Claude → Background agent → the tool → Set up): stored write-only in
     `data/server/secrets/agents/<tool>.json` (0600); only the runner's token reads the chosen tool's key, for one run.
     OpenCode also needs the provider id (`anthropic`, `openai`, `openrouter`, `google`, …).
   - **An API key in `.env`:** `AFS_RUNNER_CODEX_API_KEY` or `AFS_RUNNER_GEMINI_API_KEY` (Claude Code: as above).
   - **A sign-in made for the runner** (its own, nothing shared with your host login):
     - Codex: `docker compose run --rm -e CODEX_HOME=/data/runner/codex agent codex login --device-auth`
     - OpenCode: `docker compose run --rm -e XDG_DATA_HOME=/data/runner/opencode/data agent opencode auth login`
     - Gemini CLI: `docker compose run --rm -it -e GEMINI_CLI_HOME=/data/runner/gemini -e NO_BROWSER=true agent gemini`
       (sign in, then `/quit`)
   - **Your host login, mounted read-only** (compose.override.example.yaml): `~/.codex`, `~/.local/share/opencode` or
     `~/.gemini` at `/run/agent-logins/<tool>` (`codex`, `opencode`, `gemini-cli`). The runner copies the sign-in files into `data/runner/<tool>` (Codex,
     Gemini CLI) or passes them to the tool in memory (OpenCode) and never writes the mount. **This gives the container
     that login.** A ChatGPT sign-in shares one refresh token with your own Codex, so after one side refreshes the other
     may have to sign in again; the dedicated sign-in above avoids that.
3. Choose it in Settings → Claude → Background agent (it can be chosen once the runner reports it installed with a
   credential). `afs agents list` shows the same; `afs agents scan` on the host refreshes what the server shows.
4. A refused credential pauses the background agent (`auth: the <tool> credential was refused`) until you resume it.

Checked without any model or credential: each adapter against a fake tool that prints that tool's stream
(`runner/test/backends.test.mjs`), and each real CLI (Claude Code 2.1.323, Codex 0.130.0, OpenCode 1.18.3, Gemini
CLI 0.42.0) in the hardened runner container against a local fake model API, which asked for forbidden commands,
file writes, web fetches and protected reads: every one was refused, and `afs` commands ran. A run with a real
model and a real credential is the owner's to make.

## Detecting the agent tools on the host

`afs agents scan` (or the applier service's daily host scan) looks for Claude Code, Codex, OpenCode, Gemini CLI,
Antigravity and the Antigravity CLI: the binary (on `PATH` and in the usual folders, nvm's included), `--version`,
the config folders **by existence only**, and whether it is signed in, from the tool's own status command where it
has one that prints no secret (`claude auth status`, `codex login status`, `opencode auth list`); Gemini CLI has none,
so its cached sign-in file counts by existence. Only a yes/no, the method (ChatGPT, API key) and provider names are
kept, never the output. `afs agents list` shows the result with what the background agent's image has.

## Integrations (the afs-integrations skill)

`afs integrations scan` runs the read-only host scan and reports what it finds as `found`; `afs integrations
list` and `show <id>` say what each one protects or unlocks (service text fenced as untrusted). An agent can
never enable an integration, grant trust or set a key: it asks with `afs integrations ask-key <id>`, which puts
a key card in a thread that posts straight to the app's key store. `afs integrations import-key` is the
admin's own command; the guard hook denies it to every agent. Plans an agent proposes go through the same
protections: a folder another app owns is refused when the plan is stored, and the applier's pre-flight
keeps seeding files where they are (docs/integrations.md).
Sending files to another service (Paperless `send_to`, once the admin opted in on its card) is an action plan:
`afs send-to <integration> <path>... --thread N` puts it in the thread with an **Approve** button for the admin.


## What an agent may see (Claude-first wave 1)

Each place and organization has a level (schemas/content-consent.v1.json): **Local only** (nothing; adult and private
folders always), **Names** (every place's default: names, counts, dates, local labels; never content), **Samples**
(turned on per organization: small thumbnails on contact sheets and redacted snippets of sampled items; never sensitive
items) and **Deep** (per place, with a second confirmation: also the redacted first page of sensitive documents, never
their images). Protected files are never read by anything. The server refuses derivatives below the level and records
each one it hands out in the ledger (`GET /api/v1/organizations/<org>/ledger`, "What Claude saw").

A run started for an organization's work sets `AFS_CONSENT` (the level) and `AFS_AGENT_VIEW` (its
`data/agent-view/<org>/`): the guard hook then lets Samples and Deep runs Read only that folder (and the skills) and
nothing on a volume, and refuses the content commands at Local only. Unset is Names, today's behaviour. The work queue
that starts those runs, with one task per row (schemas/agent-task.v1.json), is wave 2's.

`afs attrs <path | #id | sha1>` lists everything the worker knows about an item (capture form, subject, screen_shows,
copy_of, sensitivity, page_thumb, …) with its source, confidence, extractor@version, privacy and whether it is a hint
or a meaning facet.

## The agent work queue (Claude-first wave 2)

An organization's agent work starts only from its **Claude card** (Organize → the organization → Understand, or the
Notes rail): the owner chooses what Claude may see there (Local only, Names, Samples; Deep is per place in Settings),
sees exactly what is sent and the account-terms line, can preview one contact sheet and one redacted snippet as an
agent would get them (rendered for the owner, never sent), picks how thorough (Quick, Thorough, Deep) with the
estimate, and may set a limit for the organization (none by default). **Starting confirms the card; nothing is sent
before.** `POST /api/v1/organizations/<org>/tasks` (session + CSRF, `confirm: true`).

- **Tasks** are `schemas/agent-task.v1.json` rows in order (profile → structure → label → review → audit →
  narrative); this release queues the profile (the other kinds arrive with WP-C7 to WP-C11). Each task is offered as a
  message with action `agent_task` in the organization's conversation; its lease is that thread's.
- **Who takes them:** the background agent, at once. An interactive listener **does not receive or claim agent tasks
  by default**; `afs-listen --agent-tasks` (stream `?agent_tasks=1`) opts in, and then they come first with the usual
  grace, as `AFS thread=<t> msg=<m> kind=agent_task items=<n> org=<o> task=<t…> task_kind=profile level=<names|samples|deep> text="…"`.
  Chat, revise, answers and every other request are unchanged.
- **The runner** claims the task, runs it with `AFS_CONSENT` (the organization's level), `AFS_AGENT_VIEW` (its
  agent-view folder: at Samples or Deep the guard lets it Read only there), `AFS_ORG`, `AFS_TASK` and `AFS_RUN`, on the
  model of the task's tier, in a session per attempt; a result that validates closes the task; an attempt without one
  goes back to the queue after a pause, three make it failed (Retry in the card). An interactive session that claims a
  task (`afs task claim`) follows the same level in the guard until `afs task done|fail` (two hours at most).
- **Routing** (`manifests/model-routing.json`, `schemas/model-routing.v1.json`): a tier per kind (profile, structure,
  narrative: normal; label, review, audit: easy), moved up by measured difficulty (agreement, confidence margin, impact,
  sensitive borderline cases, the size of the library for the final structure). The easy tier stays off until it passes
  the owner's labelled-image test as well as the normal tier; until then its work runs on normal. Claude Code's tiers
  are haiku / sonnet / opus; the other tools map theirs. Every result records the provider, model and tier.
- **Spend** (`schemas/spend.v1.json`): one row per run (thread, organization, task, day; USD where the tool reports it,
  tokens otherwise; on a subscription the amounts are API-equivalent). `GET /api/v1/organizations/<org>/spend`,
  `/api/v1/threads/<id>/spend`, `/api/v1/spend?day=`, `afs org budget <org>`. The estimate (CLAUDE-ENGINE §5.1's model
  on the index's counts and `manifests/agents.json` prices) is always shown; a limit pauses the queue with what it
  waits for, and lifting it resumes.
- **Steps**: one event, `agent.step` (`schemas/agent-step.v1.json`, a thread or a task), for a thread's run, a task's
  run and an interactive session's afs calls; the Claude panel's step list shows them, and the composer shows the
  conversation's cost so far.

### The read-only tools

| Command | What it gives | Consent |
|---|---|---|
| `afs org frame <org> [--refresh]` | the sampling frame: families, strata (owner folder × year), image clusters (HDBSCAN on the image vectors), what was left out | Names |
| `afs org map <org> [--depth 4]` | the folder map with node ids to cite as `folder:<id>` | Names |
| `afs sample <org> --purpose profile\|label\|review\|audit [--family F] [--cluster k] [--n N]` | a batch `b…` (`schemas/sample.v1.json`); sensitive, protected and Local only items are never members | Names |
| `afs org sheet <org> --batch <b…\|@>` | numbered contact sheets of the batch's images (48 tiles of 176 px ≈ 2,140 image tokens), grey tiles for sensitive photos | Samples |
| `afs read <id\|b…#n\|@n\|sha1\|path> [--org O] [--pages a-b] [--lines a-b]` | a redacted snippet card (≤ 1.2 KB) | Samples (sensitive: Deep, as text) |
| `afs org profile <org> [--set '<json>']` | the library profile (`schemas/profile.v1.json`): every claim cites evidence this organization gave the agent | — |
| `afs org budget <org>`, `afs org tasks <org>`, `afs task list\|show\|claim\|done\|fail` | spend and the estimate; the queue | — |

Every sheet, tile and snippet is a ledger row with the task and run ("What Claude saw" in the card). `#17` is a shell
comment: write the id as `17` or quote it. **Local-model summaries** are derived from content: an agent sees them only
where the organization (`?org=`) or the place is at Samples; below, it sees that one exists.

### The library profile

`afs org profile <org> --set` validates `profile.v1`, then every citation: `doc:<id>`/`img:<id>` (an item of the
organization's batches or ledger), `img:<b…>#<n>`, `sheet:<b…>#<tile>`, `batch:<b…>`, `folder:<node id>`,
`cluster:<id>`, `answer:<question id>`, `note:<note id>`. An uncited claim or unknown evidence refuses the whole profile
with every reason. People and entities an agent proposes stay "to confirm" until the owner agrees in the card (Confirm,
Rename, Remove), and are never used to name a folder before then; confirmed and removed ones are kept for the whole
library (`/api/v1/library`), so the next organization starts knowing them. The recorded model is the task's route.


## Placing at scale (Claude-first wave 3)

A thorough start queues, after the profile: **structure** (`afs-design-structure`: `afs org propose-structure <org>`
ranks the patterns and compiles the built-in recipes; `--from '<recipe.v1>'` compiles one; `--set '{"recipe": …,
"alternatives": […]}'` posts the recommendation and two alternatives, which the owner chooses between on the files
proposal's Structure tab), **label**, **review** and **audit** (`afs-label-and-review`: `afs sample … --purpose label`
and `afs org label`; `afs org review` and `afs org audit`, then `afs org verdict`). Label, review and audit need
Samples; at Names they wait ("needs Samples") and the next task goes ahead. A review that leaves part of the band queues
another. Labels and verdicts refer to tiles or ids of the organization's own batches; an audit batch never carries its
labels. The model of each task follows its measured difficulty (the review band's agreement and margin).

| Command | What it does | Consent |
|---|---|---|
| `afs org propose-structure <org> [--from <recipe> \| --set <json>]` | rank, compile or post a structure | Names |
| `afs org label <org> --batch <b…> --from <labels.v1>` | training labels (the owner's always win) | Samples |
| `afs org review <org> [--family image\|document] [--n N]` | the next review batch, hardest first | Samples |
| `afs org audit <org> [--n N]` | a blind audit batch | Samples |
| `afs org verdict <org> --batch <b…> --from <verdicts.v1>` | ok / change / unsure / sensitive per tile | Samples |
| `afs org review <org> --results` | what the reviews changed and the audit score (counts) | Names |
| `afs org narrative <org> [--set <narrative.v1>]` | read or post the proposal's narrative, every claim cited (wave 4) | Names |
| `afs org rules <org> list \| test \| propose --from <rule.v2>` | rules that decide facets; a proposal is asked, never applied (wave 4) | Names |

### The easy tier's gate

The easy tier (Haiku-class, `easy` in `manifests/model-routing.json`) serves label, review and audit only once it scores
on the owner's labelled images within `max_drop` (2 points) of the normal tier. That run sends contact sheets of those
images, so it needs the owner's consent on that place: an organization of the labelled folder at **Samples**. None has
it, so the gate has not run and the tier stays off (its work runs on normal). To run it, the owner sets that
organization to Samples on its Claude card, then from an interactive session: `afs org review <org> --n 48` once per
tier (`AFS_AGENT_MODEL=haiku` and `=sonnet`), the same batches, and score both against the labels with
`python -m tests.bench.labelled_set` (the review band's verdicts as the readings). Record the result in the server's
meta key `routing:easy_gate` with `afs routing easy-gate --from report.json`, where the report is
`{"easy": {"accuracy", "screenshots_precision", "recall": {"P", "D", "F"}, "wrong_at_auto"}, "normal": {"accuracy", …}, "n"}`: the
server decides whether it passed from the numbers (the labelled-set gate, and within `max_drop` of normal), never from a
boolean in the report. Settings → Assistant shows the result, why the tier is off and how to run it, and routing follows it;
`afs routing` prints the same. With the easy tier on, its review changes and unsure verdicts are re-checked on normal.


## Chat follows the consent levels (Claude-first wave 4, DECISIONS 9)

The owner's rule, "Gate chat too": a conversation about files gets exactly what an organization would.

- **The level.** A conversation starts at its place's level: the lowest level of the places of the items it is about
  (what the owner selected or attached), Names by default; an organization's conversation has the organization's level;
  a Local only place (an adult or private folder) means an agent sees nothing of it and is never asked about.
- **At Names** an agent gets names and metadata only: name, size, dates, type, and duration or resolution from headers.
  It gets no text, pages, thumbnails, frames, OCR text or local-model summaries. Summaries are derived from content and
  are gated like content (this settles wave 1's open question), `afs attrs` withholds the OCR text at every level (a
  redacted snippet is the only way an agent gets a file's words) and, below Samples, the people a document is about and
  its amounts.
- **Asking.** When an answer needs content, the agent posts a consent card in the thread. The card lists every item it
  would read and what would be sent (the first page as redacted text, at most 1.2 KB; or a 190 px thumbnail on a contact
  sheet), marks sensitive items (nothing of them is sent at Samples) and leaves out protected and Local only ones. The
  owner chooses **Allow once** (these items and kinds, in this conversation), **Allow for this folder** (the items'
  common folder goes to Samples, a place row the owner can change in Settings → Assistant → What Claude may see) or
  **Don't**. An agent can never answer a card (the answer is a signed-in, CSRF-checked call in the app).
- **Recording.** Every request and answer is kept (`chat_consent`, migration 012). Every grant is a ledger row
  (derivative `grant`), and every snippet, sheet and tile handed out in the conversation is a ledger row with its thread;
  the composer's "Claude sees" chip opens the level, the grants (Withdraw for a once grant) and What Claude saw here.
- **Enforcement.** The server checks every content route for agent and runner tokens in a conversation exactly as it
  does for organizations: `GET /api/v1/agent/read?thread=<t>`, `POST /api/v1/agent/threads/<t>/sheets` and
  `GET /api/v1/agent/annotations?thread=<t>` hand out an item only when its place (or the conversation's organization)
  is at Samples or Deep, or a once grant of that thread names it for that kind; otherwise 403 `consent_needed` with the
  command to ask. The worker's gates still refuse sensitive items at Samples and protected ones always.
- **The background runner** runs every conversation with `AFS_CONSENT` (its level), `AFS_AGENT_VIEW` (a folder of its own,
  `afs-agent-view/t<thread>`) and `AFS_THREAD`; the guard refuses it every Read of a volume and every Grep inside one at
  Names (Glob and listings are names), and Claude Code gets no Read rule for the volumes. Its prompt says the level and
  how to ask.
- **The interactive host session** (the main session serving the queue) can read any file on the host: the server can't
  stop it. It follows the same rule by policy (`.claude/skills/_shared/RULES.md` rule 11, the afs-serve skill): at Names
  it reads no file content in any way (no `cat`, `less`, `pdftotext`, Read, image viewing, local-model summary) until the
  owner allowed it in that conversation, and then only through the commands below, so every item is in the ledger.

### The commands (exact)

```
afs chat consent status <thread> [--json]
    thread 12: Names (from built-in)
      you may see: Folder and file names, counts, sizes, dates, city-level places; What local models guessed, and how sure they were
      never: File contents; Thumbnails; Text from documents; Locations (coordinates)
      grants: none
      seen in this conversation: Nothing yet
    To read content: afs chat consent request 12 --items <item>... --reason "…"

afs chat consent request <thread> --items <item>... --reason "<why the answer needs it>" [--what text|image|text,image]
                         [--wait [--timeout S]] [--json]
    consent request c1a2b3c4d5 in thread 12: 2 items (redacted text); the owner answers on the card in the app.
      #17  lease-2024.pdf  document
      #18  insurance.pdf  document  [sensitive: nothing of it is sent at Samples]
    The answer arrives as a message of kind consent (request=c1a2b3c4d5 choice=once|folder|deny); or afs chat consent show c1a2b3c4d5.
    (--wait polls every 3 s and prints "answer: once", "answer: folder (<folder> is at Samples now)" or "answer: deny")

afs chat consent show <c…> [--json]          one request: pending | once | folder | denied | withdrawn, its items and reason
afs read <item> --thread <thread>            a redacted snippet card of an allowed item (exit 3 when not allowed)
afs chat sheet <thread> --items <item>... [--out DIR]   numbered contact sheets of allowed images, written to
                                             data/agent-view/t<thread>/ (the runner: AFS_AGENT_VIEW)
afs sample --thread <thread> [--in <folder>] [--family image|document] [--n 24]   a spread of its items, names only
```

Items are `#id` (or the bare number: `#` starts a shell comment), a SHA-1, `b…#n` of a batch, or a path. A request is
fenced by the thread's lease (409 `lease_lost` when another agent holds it) and softens the lease, so the owner's answer
comes back to the session that asked. Exit codes: 3 for a consent refusal (don't work around it), 4 for `lease_lost`.

### The listener line for the owner's answer

The answer is a user message of kind `consent`, offered like any other (the lease holder first). `afs-listen` prints:

```
AFS thread=<t> msg=<m> kind=consent items=<n> request=<c + 10 hex> choice=<once|folder|deny> text="<the answer, first 160 chars>"
AFS thread=12 msg=41 kind=consent items=0 request=c1a2b3c4d5 choice=once text="Allowed once: Claude may read 2 items (redacted text) in this conversation."
AFS thread=12 msg=44 kind=consent items=1 request=c9f8e7d6c5 choice=folder text="Allowed for this folder: Claude may see samples (thumbnails) of `/srv/media/Phone` from now on."
AFS thread=12 msg=47 kind=consent items=0 request=c0a1b2c3d4 choice=deny text="Not allowed: Claude won't read these 3 items."
```

`items` is 1 for a folder answer (the folder is the message's selection) and 0 otherwise. Started as `agent-listen` (or
with `--legacy-prefix`) the same line starts with `NASB`; the keys and their order are the same, and a line without
`request=` and `choice=` is never a consent answer. Older lines are unchanged.
