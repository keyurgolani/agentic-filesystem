# Redesign: one page for review

Everything is design only; nothing in the repo or the live app changed. Start with the pictures:
`mockups/contact-sheet.png` (all screens), `mockups/00-visual-directions.png` (the look), and the clips in
`motion/`. Details: PRODUCT.md (the product), VISUAL.md (the look and contrast), MOTION.md (motion),
BUILD-PLAN.md (the order of work).

## The biggest changes
1. **One organize flow for everything.** Photos, files, a backup, a request typed to Claude: each is an
   *Organization* with six steps: **Understand → Clarify → Propose → Refine → Apply → Done**. It's saved as
   you go and shows in the sidebar with its real status.
2. **Claude never pops up.** The chat is closed until you open it. Sort, Apply, move and recycle show a small
   note at the bottom with **Undo**. Statuses come from the server, so "applying" ends when the applier
   finishes and the sidebar stops spinning when the work stops.
3. **Questions come once, at the right time.** They're collected while Claude reads and asked together on
   one page, with photos or snippets. Each answer changes the proposal on the spot; skipped ones use a default
   you can see.
4. **You see the end result, not a list of operations.** The proposal is the folder tree you'll get, before
   and after, with the reason for every change and the totals always visible. You can edit it directly, or
   leave notes for Claude and get revision 2, 3… with the differences marked.
5. **Photos: events first.** Trips and occasions are found from time, place, people and what's in the
   photos, and named automatically ("Lake Tahoe · Jul 2024"); you can rename, merge or split. Inside events,
   and for photos in no event, photos are grouped by content, and there's always an **Other**.
6. **Photos: you choose the structure.** The *Structure* tab shows what your photos have in common (dates,
   events, places, people, cameras, lenses, sources) and lets you stack them into folder levels (Year → Event
   → Content) with a live preview. Claude suggests 2–4 ready schemes for your library and says why.
7. **Duplicates in one click.** "Keep the best of all 353" frees the space; every group and every photo
   still has Keep, Recycle and *Not a duplicate*.
8. **Files: Claude first works out what each folder is.** A code project is kept whole and never "cleaned"
   inside; a folder of photos is organized as photos; a backup copy is asked about in plain words ("a copy you
   keep as-is, or a folder you still use?") instead of "working folder". Each with a one-line why.
9. **Files: one proposal, no toggles.** Structure, duplicates, junk, wrappers and versions come from one
   analysis. Versions keep the newest **under the original name**; older ones go to `_versions/`.
10. **Settings in plain words.** Seven short sections. Connections are split into **Protect other apps'
    libraries** and **AI capabilities**. Test always shows a pass or fail line with the reason and the fix.
    "Docker bind mounts" becomes "Folders other apps manage" and can't fail on "no address".
11. **Installs from the app.** Install is one click with a progress bar; a host command appears only if the
    download keeps failing.
12. **A new look and motion.** A refreshed teal with a warm colour for Claude, glass panels and spring
    motion: photos fly into their events, files fly to the folder they moved to, the stepper slides on.
    Reduced motion is respected.

## Visual directions (`mockups/00-visual-directions.png`)
**A · Lagoon** (recommended: keeps the brand teal, gives Claude its own colour, suits both files and photos),
**B · Graphite** (dense and precise, cooler), **C · Paper** (warm and editorial, best for photos). All
mockups use A. Contrast passes WCAG AA in both themes (VISUAL.md §4).

## Motion clips (`motion/`, MP4 and GIF, plus a live HTML version of each)
01 photos fly into events · 02 the stepper advances · 03 question card swipe with rubber-band · 04 move,
toast with undo countdown, undo · 05 drag with magnetic folder targets.

## Mockups (`mockups/NN-name.png`, HTML next to each)
01 first run · 02 home · 03 browse with inspector and an undo toast · 04 Activity (dark) · 05 Understand,
photos · 06 Clarify · 07 Propose, photos, events first · 08 Structure: metadata, hierarchy builder, Claude's
schemes (dark) · 09 duplicates and similar shots · 10 Understand, files (folder kinds) · 11 Propose, files,
before and after with versions renamed · 12 Refine with notes for Claude and revision 2 · 13 Apply · 14 Done
with undo · 15 Settings → Connections · 16 Settings → AI & Tools, install in progress (dark) · 17–19 phone:
home, clarify swipe, propose (dark).

## Decisions for you (my recommendation first)
1. **Visual direction:** **A · Lagoon**. (B for a power-tool feel, C for a photo-album feel.)
2. **Claude's own colour (clay):** **yes**, always with the spark mark so it never reads as a warning.
3. **Photo categories:** **replace** "Events & weddings" and "Travel" (events cover them), **add** Pets and
   Places & sights, and **always** Other. Custom categories stay.
4. **Photo default scheme:** **"By trip and occasion"** when at least 40 % of photos are in events; otherwise
   Claude's top suggestion.
5. **Places that plans may change:** **keep this a server-side setting** (a deliberate safety boundary); the
   app explains it and shows the steps, instead of a switch.
6. **Installer:** **an always-on installer service** (only reaches the pinned download hosts) so Install works
   from the app on every setup; the host applier's install runner stays as an option.
7. **Place names for events:** **add the offline GeoNames city list** (a pinned download you approve once);
   until then, names fall back to dates and Immich's city.
8. **Motion library:** **Motion for React with lazy loading**, plus the tiny spring helper for the photo
   flight. (All in-house is smaller but weeks more work.)
9. **Rebuildable caches in code projects** (node_modules and friends): **off by default**, offered with the size.
10. **Rollout:** **new design opt-in first** (Settings switch), then the default once every current feature
    works in it, with the old one kept one release as a fallback.

## Caveats
Mockups and clips are static prototypes with synthetic content, not the app. The current-UX review used the
code and about 80 existing screenshots of the test and live instances; no new test instance was started.
