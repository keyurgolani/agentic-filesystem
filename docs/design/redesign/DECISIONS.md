# Owner decisions on the redesign (2026-11-22)

The owner said "Yes, build it". That approves the redesign with **visual direction A, Lagoon**, and **all 10 recommendations in REVIEW.md**:
1. Lagoon.
2. Claude has its own clay colour, always shown with the spark mark.
3. Photo categories: replace "Events & weddings" and "Travel"; add Pets and Places & sights; Other always exists; custom categories stay.
4. The default photo scheme is "By trip and occasion" when 40 % or more of photos are in events; otherwise Claude's top suggestion.
5. Which places plans may change stays a server-side setting. The app explains it.
6. The installer is an always-on service that only reaches the pinned hosts. The host applier's install runner stays as an option.
7. Event place names come from the offline GeoNames city list: a pinned download the owner approves once in the app. Until then, names fall back to dates and Immich's city.
8. Motion for React with lazy loading, plus a tiny spring helper.
9. Rebuildable caches in code projects are off by default and offered with their size.
10. Rollout: the new design is opt-in first (a Settings switch), then the default once every current feature works in it. The old design stays one release as a fallback.

## Later owner decisions (2026-12-19)
- The colours move to warm tones with a spatial layer model ("Hearth"); the roles of accent and clay stay.
- Organizing happens inside Files: a tray over the real folder for the questions, a floating bar over the split. "Move now" waits for applier support.
- Components follow Material 3 Expressive and Neural Expressive (springs, shape that follows state, Claude's working light), with micro-interactions throughout.
- A hidden sidebar becomes a navigation rail.

## Earlier answers that still hold
- The quick fixes are already live: no auto-opening chat, truthful statuses, installs from the UI, Undo in the app, the `/api/v1/organizers` endpoint.
- "Explain (ask Claude)" and an annotation's "redo" show a toast rather than opening the chat. The owner didn't object.
- From phase 3: the repo is local only; the applier is the only writer; auto mode; integrations protect only; no Immich dependency for core features.

## Owner to-dos collected during the build
- **Wave 2:** approve the place-names card (GeoNames `cities1000`) in the Organize workspace, or under Settings → AI & Tools → Install. It is already verified in the host download cache, so nothing is downloaded.
