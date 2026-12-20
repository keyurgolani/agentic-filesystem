# Project status and what's next

**Start here** if you're picking this project up. Last updated 2026-12-19, for the first public release.

## Where the code stands

Everything is on `main`: the redesign (the Lagoon 2 UI), phases 1–3 and the Claude-first organizing engine, waves 1–4.
The last wave (4) was finished and checked end to end on a generated demo library before the release:
`scripts/dev.sh check`, `node scripts/ui/check.mjs`, `node scripts/ui/e2e.mjs` (every journey, desktop and phone),
axe (0 serious or critical, desktop, phone and compact), `scripts/e2e-photos-revise.mjs` and
`scripts/dev.sh worker-image-test`. docs/demo.md says how to make that library and run a demo instance; give
headless Chrome **1 GB of shared memory** (with 64 MB the page crashes).

The design documents behind all of this are in [`docs/design/`](design/). The `DECISIONS.md` files there are
**authoritative**: they record what the owner decided, and they win over everything else.
- [`design/claude-first/`](design/claude-first/): the Claude-first organizing engine. It covers research, the
  attribute store, the decision tree, the Claude engine, evaluation, the build plan in waves 1–4, and the owner's
  decisions 1–9.
- [`design/redesign/`](design/redesign/): the product and visual redesign. It covers the product, visual design,
  motion, the build plan and the decisions.
- [`design/files-organizer-research.md`](design/files-organizer-research.md): units, duplicate folders, versions
  and junk.
- [`organization-model.md`](organization-model.md): how a library's organization is modelled.

## What the product is

Agentic Filesystem is a web file browser with Claude built in.
- You select files, drag and drop them, or chat, and each of those becomes a request that Claude answers.
- Changes are always **plans** that a person approves in the app. Only the applier carries them out, and
  everything can be undone.
- Organizing is **Claude-first**. Local models file the easy items. Claude reads samples (with consent), builds a
  profile of the library, proposes a multi-level structure, and re-checks the hard cases.
- Consent levels decide what Claude may see. They are Local only, Names (the default), Samples and Deep, plus a
  sensitive tier that is never sent. The server enforces them for agent and runner tokens.

Read `CLAUDE.md` (the map, invariants and commands) and `AGENTS.md` before changing anything.

## Open quality gates

Measured at wave 3 on a private labelled set of 475 images, kept outside the repo and never committed.

| Gate | Wave 3, filed without review | Target | Met |
|---|---|---|---|
| Screenshots precision | 0.960 | 0.95 | yes |
| Wrong placements at auto | 0.8 % | 1 % | yes |
| Documents recall | 0.895 | 0.90 | **no** |

- **Claude's review band**, the 86 items it routes to review, is **unmeasured**. Measuring it needs the owner to
  set Samples consent on an organization over the labelled place.
- **The Haiku-versus-Sonnet gate (WP-C12b)** hasn't run, for the same reason. The easy tier stays off until it
  passes.
- **No live benchmark** has run against a real model. Any live run uses synthetic content only.

## Not verified yet
- Real phones and screen readers. All the checks so far ran in headless Chrome.
- A real Revise written by Claude, either the background runner or an interactive session.
- Approving with both lenses isn't atomic.
- Dragging favorites to reorder isn't built.

## Rules for whoever picks this up
- **Synthetic content only** in the repo, docs and screenshots. `scripts/check-private.sh` runs as the pre-commit
  hook. Never bypass it.
- **Never read token files or `.env`.** Use the `afs` CLI, which handles credentials.
- **Contracts:** schemas come first and the OpenAPI spec is regenerated. Migrations are forward-only. The applier
  stays stdlib-only, and only it changes user files.
- **Real user data:** analyse it read-only and record numbers only. Never send owner content to a model without
  that owner's consent for the place or thread.
- Back up and tag rollback images before any cutover of a live deployment.
