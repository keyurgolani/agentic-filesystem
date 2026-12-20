---
name: afs-tools
description: Discover the tools, AI servers, GPUs and models available to Agentic Filesystem, recommend missing ones and install them only after the admin says yes in the app. Use for "what can it use", "set up AI", "install ffmpeg", missing-capability warnings.
allowed-tools: Bash(afs tools scan) Bash(afs tools list) Bash(afs tools recommend *) Bash(afs doctor *) Bash(afs capabilities *) Bash(afs ask *) Bash(afs reply *)
---
Rules: [the serving rules](../_shared/RULES.md).

1. `afs tools scan` (what the worker container can use) and `afs doctor --models` (the host, read-only).
2. Report what each feature can use now and the gaps (`afs capabilities`).
3. Recommend only manifest entries (`afs tools recommend <capability>`): name, size, source host, licence,
   what it unlocks. Never Immich's ML for installation. Never curl, pip, apt or brew yourself.
4. Ask: `afs ask --install <id> --thread <t> --reason "…"`. The admin answers on the card in the app. Then
   `afs tools install <id>` (it prompts; it stops with `consent_required` until the admin said yes).
5. Report the receipt (version, sha256, from the cache or the network) and the rescan.
