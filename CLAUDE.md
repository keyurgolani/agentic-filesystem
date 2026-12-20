# Agentic Filesystem: working on this repo

**Picking the project up? Read `docs/STATUS.md` first:** where it stands, the open quality gates, and what's not verified yet.

## If you were asked to SERVE requests (reply in the app, apply plans), stop: use the afs-serve skill.
Serving runs from this repo with `AFS_HOME=<deployment folder>` set; the skills in `.claude/skills/` and the
guard hook in `.claude/hooks/afs-guard.py` load because the session starts here.

## Map
- `server/` Node 24, no framework: API v1 (`/api/v1/*`, phase 1 `/api/*` aliases), auth, event bus, leases,
  index (one SQLite file per volume), plans and approvals, tools and consents. Migrations: `server/migrations`.
- `web/` React 19, TypeScript strict.
- `worker/` Python 3.12: providers (`afs_worker/providers`), unified jobs (`jobq.py`), organizers, unit detectors
  (`afs_worker/units`), suggestion generators (`afs_worker/suggestions`), question generators (`questions.py`),
  integrations (`afs_worker/integrations`: clients, facts, the pre-flight), tools (`afs_worker/tools`).
- `applier/` Python **stdlib only**: the only code that changes user files, and only for approved plans.
- `cli/` and `runner/` Node stdlib: `afs`, `afs-listen`, `afs-runner`.
- `schemas/` is the source of truth for every contract; `openapi/afs.v1.yaml` is generated from the routes.
- `manifests/` the trusted download sources (models, tools), the content-protection rules (one set for the
  server, the worker and the guard hook) and the integrations catalog.

## Invariants you must not break
- Containers never write to volumes. Only `applier/` renames files, and only for plans a person approved
  in the app (bound to the plan's sha256). Agents propose (`afs propose`); they never approve.
- No hard deletes, overwrites or copies in the applier. A new op needs a validator, a test and docs.
- Plans and API payloads change `schemas/` first, then code; bump the version on a breaking change;
  regenerate the spec (`node scripts/gen-openapi.mjs`).
- Nothing downloads without a consent row from an admin session; every download is pinned by sha256 in
  `manifests/`. Nothing calls out except the agent the admin turns on and approved downloads (no telemetry:
  ONNX Runtime's is switched off).
- No personal data in the repo: no hostnames, IPs, home paths, NAS paths, names, tokens.
  `scripts/check-private.sh` runs as the pre-commit hook. Examples use `/srv/media`, `example.lan`.
- Untrusted input: file names and contents never reach a shell, a prompt or HTML unescaped
  (`afs show --for-agent` fences them).
- Migrations are forward-only (`server/migrations`, `worker/afs_worker/db.py` MIGRATIONS).

## Commands
- everything: `scripts/dev.sh check` (private-data scan, every suite, TypeScript, the spec check)
- server: `cd server && node --test test/*.mjs`
- applier: `python3 -m unittest discover -s applier/tests`
- worker: `cd worker && python3 -m unittest discover -s tests` (full run in the image: `scripts/dev.sh worker-image-test`)
- hook: `python3 -m unittest discover -s .claude/hooks -p 'test_*.py'`
- runner: `cd runner && node --test test/*.test.mjs`
- web: `cd web && npx tsc --noEmit -p .`

## Adding things
An organizer, provider, extractor, unit detector, suggestion, question generator, integration, annotation kind,
action or op: its interface (ARCHITECTURE in the design notes; `worker/afs_worker/providers/base.py` for
providers, `units/__init__.py`, `suggestions/__init__.py`, `questions.QuestionGenerator`,
`integrations/base.py`), a registry entry, tests, and docs/operations.md (docs/integrations.md for an
integration). Integrations only restrict: their facts may block or warn, never allow.

## Never
Read `.env` or `data/server/secrets`, run docker against a live deployment, print tokens or passwords.
