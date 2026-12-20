---
name: afs-ask
description: Ask the Agentic Filesystem user a question on the question stack when a decision is theirs - which copy to keep, same or different, a folder name, a scope policy. Use instead of guessing.
allowed-tools: Bash(afs ask *) Bash(afs questions *) Bash(afs status *)
---
Rules: [the serving rules](../_shared/RULES.md).

- One decision per card; say what it changes ("moves 37 files, recycles none") and why you ask.
- `afs ask <t> --about <path>… --type single|multi|yesno|text --option A --option B [--why W] <question>`, then
  `afs status <t> needs_input`. Not sure and Skip are always offered.
- **Show your evidence** (every question does): `--evidence <b…#n | #id | path>…` names what you looked at (tiles of your
  sheets, documents you read); the owner sees the photos and redacted snippets on the card. `--org <o>` asks at that
  organization's Clarify instead of a conversation; `--reach N` says how many items the answer decides. Ask what only the
  owner knows or what changes many placements (DECISION-TREE.md §5): one answer that files 40 items beats 40 questions.
- The answer comes back to the thread as a message of kind `answer` (or `afs ask … --wait`). An answer may
  become a rule: say so.
- Never answer questions yourself. Download questions go through afs-tools (`afs ask --install`).
