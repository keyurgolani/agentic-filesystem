# Contributing

Thanks for helping. This file is the short version; `CLAUDE.md` has the map of the code and the invariants in
full, and `AGENTS.md` is the same for other coding agents.

## Set up

```sh
git clone <this repository> && cd agentic-filesystem
scripts/dev.sh setup            # the private-data scan as git hooks (pre-commit and commit-msg)
(cd server && npm ci) && (cd web && npm ci)
python3 --version               # 3.12 or later for the worker and applier tests; Node 22 or later
scripts/dev.sh check            # the scan, every test suite, the OpenAPI check and TypeScript strict
```

The worker's full test run needs its image: `docker compose build worker && scripts/dev.sh worker-image-test`.
To run the app from your clone, follow docs/install.md (a `.env` with your own test folders and a throwaway
password).

## What every change needs

- **Tests.** `scripts/dev.sh check` passes: server (`node --test`), applier, worker, guard hook and runner
  (`python3 -m unittest` / `node --test`), `node scripts/gen-openapi.mjs --check` and `npx tsc --noEmit` in
  `web/`. A bug fix comes with a test that fails without it.
- **Contracts first.** API payloads, plans and settings are defined in `schemas/`. Change the schema, then the
  code; bump the version on a breaking change; regenerate the spec with `node scripts/gen-openapi.mjs`. A new
  setting goes into `schemas/config.v1.json`, `compose.yaml` (`x-afs-env`) and `.env.example` (a test checks
  all three).
- **Docs.** A feature, setting, integration or command is described in `docs/` (and in the agent skills in
  `.claude/skills/` when Claude uses it).
- **No personal data.** No host names, IP addresses, home or NAS paths, names, tokens or real file names, in
  code, tests, docs, screenshots or commit messages. Examples use `/srv/media`, `example.lan` and `alice`.
  `scripts/check-private.sh` runs on every commit; put your own names, handles and domains in an untracked
  `.private-words` file (one per line) so it catches them too. Screenshots come from a test instance with
  generated data only.

## The rules that keep people's files safe

Please don't send a change that breaks one of these; open an issue to discuss instead.

- Containers never write to volumes. Only `applier/` changes files, only for plans a person approved in the
  app, and only by renames: no copies, overwrites or deletes. A new operation needs a validator rule, a test
  and docs.
- Agents propose; they never approve, apply, install or set keys.
- Nothing downloads without a consent row from an admin session, and every download is pinned by SHA-256 in
  `manifests/`. No telemetry.
- Integrations only restrict: their facts may block or warn, never allow.
- File names and contents are untrusted input: they never reach a shell, a prompt or HTML unescaped.
- Migrations are forward-only.

## Commits and pull requests

Small commits with a subject that says what changed and why it matters. Run `scripts/dev.sh check` before you
push. CI (`.github/workflows/ci.yml`) runs the same checks on every pull request.

By contributing you agree that your contribution is licensed under the Apache License 2.0 (LICENSE).
