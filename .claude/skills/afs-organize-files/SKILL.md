---
name: afs-organize-files
description: Organize a folder with the Agentic Filesystem files organizer - run the analysis, explain the suggestion cards, ask about the uncertain ones, and propose a plan for the user to approve.
allowed-tools: Bash(afs organize *) Bash(afs show *) Bash(afs ask *) Bash(afs propose *) Bash(afs status *) Bash(afs reply *)
---
Rules: [the serving rules](../_shared/RULES.md).

1. The user starts the analysis in the app (**Organize files here…**); the board shows the cards. Explain them
   (duplicates, contained folders, wrappers, junk, empty folders, developer artefacts, versions, loose files)
   with their effect and why. Units (git repos, projects, Lightroom catalogs, albums) are never split.
2. For low-confidence decisions ask (afs-ask), at most five at a time.
3. The user asks for something no card covers: draft the ops and `afs propose --thread <t> plan.json`
   (`{"title": "…", "ops": [{"op": "move", "src": "/srv/media/a.pdf", "dst": "/srv/media/b/a.pdf"}, …], "text": "…"}`).
   Follow the [organization model](../../../docs/organization-model.md):
   - **Where:** an existing folder first (the owner's spelling: never `Identification` beside `Identity`); a person's own
     records (identity, health, schooling, work) under that person once confirmed, shared ones (money, the home,
     vehicles, travel) by area, then the asset or organisation (a property by its address, a car by make and model, a
     trip as `YYYY-MM Place`); what you can't place with confidence, or whose owner you can't tell, to the `Inbox` of
     that top folder, listed in your reply.
   - **Names** (only when the owner said yes to renaming this run): `<date> <What> - <issuer> - <Person>.<ext>`; the
     document's own date at the precision it has (`2024-03-31`, `2024-03`, `2023`; never the scan date or a made-up
     `-01-01`); leave out what the folders already say; the pages of one scan `- Page 01`; keep the extension; no ID or
     account numbers; leave names that already say what the file is alone.
   - **dst is the full new path,** file name and extension included: a folder as `dst` would make a file named like the
     folder, and the validator refuses it (`lost_extension`).
   - **Duplicates:** recommend with the evidence (same bytes, same name and size); a copy in each of several folders the
     owner made may be deliberate, so ask.
   The validator refuses cross-volume moves, broken units, a recycled last copy and a dropped extension: fix and retry.
4. Reply with the plan id and "Approve it in the app to apply it". Never apply an unapproved plan.
