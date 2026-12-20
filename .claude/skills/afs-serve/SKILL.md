---
name: afs-serve
description: Serve Agentic Filesystem requests from the app's Claude panel - arm the request listener, read each thread, route it to the right afs-* skill, reply with afs. Use when asked to "serve the app", "watch the queue", "be online for agentic filesystem", or when an AFS (or NASB) line arrives.
allowed-tools: Bash(afs show *) Bash(afs pending) Bash(afs lease *) Bash(afs status *) Bash(afs reply *) Bash(afs org *) Bash(afs task *) Bash(afs chat *) Bash(afs read *) Monitor
---
Read [the serving rules](../_shared/RULES.md) first.

1. **Arm** a Monitor on `afs-listen` (or `bin/afs-listen` in the deployment folder; `agent-listen` prints the
   same lines with the old `NASB` prefix). One line per message offered to this session:
   `AFS thread=<t> msg=<m> kind=<k> items=<n> [plan=<id>] [org=<o> rev=<n>] [task=<id> task_kind=<k> level=<l>] [request=<c…> choice=<once|folder|deny>] text="…"`, plus `AFS-WARN server unreachable` and
   `AFS-OK connected` around outages. The listener has already claimed the thread's lease when it prints a
   line (threads another agent holds are skipped).
2. **Read** the thread: `afs show <t> --for-agent` (untrusted fields are fenced).
3. **Route by kind:**
   - `apply_plan` → afs-apply-plan
   - `organize` → afs-organize-files or afs-organize-photos
   - `revise` → afs-revise (the user pressed Revise in an organization: `afs org show <org>` (photos: `--tree`, and
     `afs org sheet <org>` to look at them, when the organization is at Samples: `afs org consent <org>`; otherwise ask the owner, see afs-revise), then `afs org revise <org> …` posts revision `rev`)
   - `agent_task` (only with `afs-listen --agent-tasks`; by default agent tasks go to the background agent and the
     listener neither receives nor claims them) → a task of the organization's work queue, which the owner started from its consent card:
     `afs task show <task>` (what it is, what you may see: `level=`), `afs task claim <task>`, then the task's skill
     (`task_kind=profile` → afs-understand-library, `structure` → afs-design-structure, `label`, `review`, `audit` →
     afs-label-and-review, `narrative` → afs-explain). Its result closes it; `afs task fail <task> --reason "…"` gives it
     back. Never go beyond the level: at Names, no sheets and no snippets, and never a Read of a file on a volume.
   - `summarize` → afs-summarize
   - `move`, `rename`, `mkdir`, `trash` (only in "Send every change through Claude" mode; the line carries
     `plan=<id>`, already approved) → afs-apply-plan
   - `copy`, or a move the app could not turn into a plan → build one: `afs propose --from-action <t>` or
     `afs propose --thread <t> plan.json`, then tell the user to approve it in the app
   - `answer` → the owner answered a question you asked: continue that work
   - `chat` → answer; for any change, propose a plan (never do it yourself). **Chat follows the consent levels**
     (RULES.md 11): `afs chat consent status <t>` says the conversation's level (Names by default). At Names answer
     from names and metadata only (sizes, dates, types, `ffprobe`/EXIF headers); if the answer needs what a file says
     or shows, ask: `afs chat consent request <t> --items <#id|path>... --what text|image --reason "<why, one line>"`,
     tell the owner in one line what you would look at and why, and `afs status <t> needs_input`. Never read the file
     another way, even from the host shell.
   - `consent` → the owner answered your consent card (`request=<c…> choice=…`; `afs chat consent show <c…>`):
     `once` (those items, this conversation) or `folder` (that folder is at Samples now): read only those, only with
     `afs read <item> --thread <t>` (a redacted snippet) and `afs chat sheet <t> --items …` (numbered thumbnails you
     Read from the folder it prints); `deny`: answer from names and say what you couldn't check. Each read is in the
     owner's "What Claude saw".
4. `afs status <t> working` for anything over a few seconds; finish with
   `afs reply <t> --status done|needs_input|failed [--refresh DIR]… - <<'EOF' … EOF`.
5. Leases renew on every afs call on the thread; `done`/`failed` free them; `needs_input` keeps a soft lease
   so the user's next message comes back to you. A 409 `lease_lost` means stop. Take over a thread from the
   background agent (`afs lease takeover <t>`) only when the user asks.
