# Wave 1 result (live 2026-11-22, main 98bcf17) — notes for wave 2

## Results on the owner's 475 labelled images
- Accuracy: 91.6 %.
- Gate not met:
  - Screenshots precision: 0.899, target 0.95.
  - Documents recall: 0.846, target 0.90.
  - Wrong placements at auto: 1.3 %, target 1 %.
- OCR and Claude's review band are expected to close the gap.

## Not done in wave 1
- The runner doesn't set `AFS_CONSENT` or `AFS_AGENT_VIEW`, so its guard treats everything as Names. The server gate holds regardless.
- No OCR provider yet: `ocr.recognize` exists only as an interface. Entity spans for redaction are a hook only.
- Local-model summaries can be read by agents at Names. They are derived from file content, so decide whether to gate them.
- No budget settings in the UI. `spend.v1` has a null limit by default, per the owner's decision. The live runner still shows $1/run and $10/day: remove those defaults.
- `runner/prompt` still describes sheets without the consent rule.

## Wave 2 work packages
- **WP-C5:** reuse `agent_view.render` and `gate()`, plus `redact`, for `afs read` and the snippet cards.
- **WP-C12a:**
  - Fill `agent_tasks` and `/organizations/<id>/tasks` (`agent-task.v1`).
  - The runner sets `AFS_CONSENT` and `AFS_AGENT_VIEW` per task.
  - Route models by `model-routing.v1`; the easy tier stays off until it passes the gate in `labelled_set.py`.
  - Make this work across the agent-backends providers (`agent-provider.v1`, with capability flags).
- **WP-C6:** validate the profile against `profile.v1`. Use `bench agent/profile.v1.json` as the fixture.
- **WP-C14a:** a consent card replacing the switch, built on:
  - `GET/PUT /api/v1/organizations/<id>/consent`;
  - `/api/v1/consent/places`;
  - the ledger, for "What Claude saw".
- **Per-step events:** `agent.task.step` with `agent-step.v1`. Agent-backends already posts steps to `/api/v1/agent/runner/steps` as `agent.step`; unify the two.
- **Spend:** `spend.v1` per thread, organization, task and day. Always show the estimate; the limit stays null unless the owner sets one.
