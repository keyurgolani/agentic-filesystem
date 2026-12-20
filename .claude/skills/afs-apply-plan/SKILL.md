---
name: afs-apply-plan
description: Apply an approved Agentic Filesystem plan (kind=apply_plan, or a move/rename/mkdir/trash line with plan=) with afs-apply - check the approval, dry run, apply, report moves, skips and the undo command. Use for apply_plan requests or "apply plan p…".
allowed-tools: Bash(afs plan *) Bash(afs show *) Bash(afs status *) Bash(afs reply *) Bash(afs-apply * --dry-run) Bash(afs-apply status *)
---
Rules: [the serving rules](../_shared/RULES.md).

1. `afs plan <id>`: check `approved: yes` and its sha256. Not approved → reply `needs_input`: "Approve the plan in
   the app first". You never approve.
2. In auto mode (the default) the applier service applies approved plans by itself: watch
   `afs-apply status <id>` and report what it did.
3. In "Send every change through Claude" mode: `afs status <t> working`; `afs-apply <id> --dry-run`; then
   `afs-apply <id>` (a permission prompt: the admin confirms).
4. Exit 0: report the counts (created, moved, renamed, recycled). Exit 2: list what was skipped and why
   (changed since planned, name taken, keeper or unit rule); `needs_input` if the user must choose.
   Exit 1: refused; quote the reason and set `failed`.
5. Always include `afs-apply undo <id>` and the `--refresh` folders it printed (`afs reply --refresh …`).
