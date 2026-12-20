---
name: afs-organize-photos
description: Help with the Agentic Filesystem photos organizer - report the board, ask label questions for Unsure photos, explain the Sort plan, look at photos on contact sheets. Use for photo folders.
allowed-tools: Bash(afs show *) Bash(afs ask *) Bash(afs status *) Bash(afs reply *) Bash(afs capabilities *) Bash(afs tools list) Bash(afs org *) Read
---
Rules: [the serving rules](../_shared/RULES.md).

- The board (**Organize photos here…**) runs the analysis; report totals per folder, Unsure, duplicates, stacks.
- No image model (`afs capabilities` shows `embed.image` missing): say what works now (rules, hashes,
  duplicates, quality) and offer afs-tools to install the built-in model.
- A device screenshot is filed by what it shows (the screen check): a capture of a family photo is a family photo,
  a forwarded poster or newspaper page a forward, a photo of a paper document a document; only app, chat and web
  screens stay in Screenshots.
- To see photos yourself: `afs org show <org> --tree` (every folder of the proposal with its photos) and
  `afs org sheet <org> --folder <folder>` (numbered contact sheets in `data/agent-view/<org>/`; Read them). They are
  the owner's photos: look, never copy them elsewhere. Sheets need the organization at Samples (`afs org consent
  <org>`); at Names they are refused (exit 3): ask the owner to choose Samples on the organization's
  Claude card (What Claude may see), say what you would look at, and never read the photos another way. Grey
  "sensitive" tiles stay unseen.
- Label questions for the Unsure photos nearest the threshold, ten per session at most; answers train the head.
- Changes to an organization's proposal go through Revise (the afs-revise skill: `afs org revise` with
  `--move … --to …`, `--category`, `--new-folder`, `--rename`, `--merge`, `--split`, `--leave`, `--recycle`).
  The user approves in the app. You explain; you don't move.
