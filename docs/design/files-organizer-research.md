# Files organizer: BackupOrganizer review, prior art, question stack

Research lane, 2026-11-21. Read-only: nothing was run or changed, and `frontend/.env` was not opened. Line references are relative to the BackupOrganizer project folder.

## A. BackupOrganizer ("OrganizeOS")

**What it set out to do.** It was planned from a Kiro spec as an LLM-assisted consolidator for backups spread over NAS, cloud and local drives. The plan covered:
- scheduled scans;
- "atomic" and "protected" directories;
- duplicate and relationship detection;
- local LLMs with a rule-based fallback;
- plan, preview, approve and rollback;
- a CLI and a web UI;
- scale to 1M files (`.kiro/specs/organize-os/requirements.md`, R1–R11).

**How far it got.** It has about 21k lines of Python, 7k of tests and 5k of TSX, but it is a scaffold that never ran end to end.
- **The LLM never shaped a plan.** `core/system_integration.py:314-316` calls `is_available`, `analyze_async` and `build_categorization_prompt`, none of which exist, and the merge step is a stub (`:382`).
- **The CLI and UI are unfinished.** The CLI commands are TODOs (`cli/commands/organize.py:64,112,163,216`), and the UI runs on mock data (`frontend/src/pages/OrganizationPreview.tsx:7`).
- **The last pytest run failed** the CLI, API, e2e and system-integration suites.

**Worth reusing (ideas, not code):**

| Idea | Where | How it maps |
|---|---|---|
| Atomic vs protected units; strategies ATOMIC_UNIT / FULL_STRUCTURE / FLATTEN | `requirements.md:12-13`; `services/structure_preservor.py:24-29` | A unit detector, where one unit is one plan `bundle` |
| Project-marker table | `services/analyzer.py:112-141` | Seed list for project roots |
| "A unit gets one op, on its root" check | `structure_preservor.py:475-504` | A plan check that runs before Accept |
| Per-op `reason`; Conflict with `suggested_resolution` | `models/organization_plan.py:13-20,48` | The card's "why" line and a conflict list shown before Accept |
| Choosing the copy to keep by location | `services/duplicate_detector.py:414-446` | Keeper choice for exact copies: penalise temp, download and trash paths; prefer shallow paths |
| Sequence patterns (`part N`, `_123`, dates); time-gap window | `services/relationship_mapper.py:82-87,222-251` | Series detection, which keeps series out of the duplicate cards; grouping by time |
| Group summary (extension, size range, date span) | `relationship_mapper.py:439-472` | The card's context line |
| Before/after tree | `services/preview_generator.py:406-442` | Card preview |
| Case-insensitive globs with `!` negation | `services/pattern_matcher.py:225-313` | Preference rules |
| JSON output with a `reasoning` field per group | `llm/prompt_manager.py:182-219` | Shape of the cluster-naming prompt |

**Don't reuse:**
- **Type-bucket flattening.** Everything goes into `organized/{photos,videos,…}/<name>` (`services/organization_planner.py:211-223,257-293`). This loses context, causes name collisions and ignores existing folders.
- **Unit handling that breaks projects.** `.git` and `node_modules` are moved on their own to `organized/.git` (`structure_preservor.py:235-238,297-311`), while the planner also moves their files one by one (`organization_planner.py:91-97`). A `.git` *directory* never protects its project, because markers are matched against file names only (`analyzer.py:289-307`).
- **"Near-duplicates" judged from name, size and date** (`duplicate_detector.py:212-346`). The comparison is O(n²) and uses character-set Jaccard on names. `IMG_0001`/`IMG_0002` taken a minute apart score about 0.88, above the 0.85 threshold, so bursts and `S01E01`/`S01E02` come out as duplicates.
- **Hashing.** Every file is hashed in full at scan time, with no size grouping first (`services/file_scanner.py:228-233`). `st_ctime` is treated as the creation time (`:219`). For exact copies, the newest mtime is kept (`duplicate_detector.py:361-379`).
- **The executor.** It makes a backup copy of every file, `shutil.move` overwrites destinations, deletes are `rmtree`, and rollback `rmtree`s originals (`services/file_executor.py:194-283,359-408,512-580`). Plans are auto-approved when no approval callback is set (`services/organization_engine.py:284-288`).
- **The LLM layer.**
  - "Confidence" is computed from response length (`llm/providers/ollama_provider.py:212-242`).
  - There is no JSON schema and no `think:false`.
  - The model has to echo absolute paths back.
  - Truncation silently drops files (`prompt_manager.py:145-180`).
  - The LLM picks which duplicates to delete (`:302-341`).

**Verdict.** Mine the spec and the ideas in the table, and reuse no code. `bin/apply-plan` and `index.db` are already better than its executor and checkpoints.

## B. Recommended improvements, ranked

1. **Detect units first.** This is a new pass, and every other suggestion type builds on it. Ops target units, never what's inside them.
   - **git:** a `.git` directory, a `.git` file containing `gitdir:` (worktrees and submodules), or a bare repo (`HEAD` with `objects/` and `refs/`).
   - **Projects:** the nearest marker wins, and a nested project inside a git repo stays part of that repo.
   - **macOS packages:** detected by extension (`.app .framework .photoslibrary .fcpbundle .logicx .rtfd .xcodeproj .sparsebundle`…). The package bit probably isn't visible over SMB (unverified).
   - **Lightroom:** the folder holding `*.lrcat`, `*.lrcat-data`, `* Previews.lrdata` and the `-wal`/`-shm` files. Catalogs also reference their photo folders, so ask before moving those.
   - **Calibre:** `metadata.db` plus `Author/Title (id)/` folders form one unit.
   - **Music:** a leaf folder of tracks is an album (beets' rule), and `CD1`/`Disc 1` folders join their parent.
   - **TV:** `Season NN` folders are never flattened, and roots owned by the *arr apps, Plex, Immich and Paperless are left out.
   - **Archive plus its extracted folder (new card):** compare the zip's central directory (name, size and CRC-32 for each entry, with no extraction) against a sibling folder with the same name.
2. **Exact duplicates from the index.**
   - **Pipeline:** size groups come from `index.db` with no crawl (WizTree's lesson). Then hash the first 4 KiB (jdupes) and the last block (fclones), then compute a full SHA-1, cached by path, size and mtime. Never act on a partial hash; jdupes calls doing so "EXTREMELY DANGEROUS".
   - **Keeper order:** reference folders first (rmlint's `//` paths, dupeGuru's reference folders), then the location score, then a clean name, then the oldest mtime.
   - **CIFS:** there are no reflinks, and a shared inode means only "maybe hard-linked" (unreliable under `noserverino`), so those files don't count as space to free.
   - **Freed space:** the space comes back only when `#recycle` is emptied.
3. **Duplicate and contained folders (new).**
   - Merkle-hash folders bottom-up in two flavours: content-only (the multiset of file SHA-1s, like rmlint `-D`) and with names (like `-j`).
   - Report only the highest matching ancestor (dupeGuru).
   - Add **containment**, |A∩B| / |A| (Broder), which gives cards like "`Backup (1)` is 99.7 % inside `Backup`; 3 extra files". Jaccard misses these backup-of-backup subsets.
4. **Wrapper folders.**
   - Find them by name regex (`Backup (n)`, `Archive\d*`, `Drive Download …`, `Shared File …`, `New Folder`), single-child chains, and `__MACOSX` (junk). Never flatten a unit.
   - `Drive Download Oct 27 2025 (1)…(5)` are probably the parts of one split Drive download (unverified), so merge them rather than deduplicate.
5. **Junk.**
   - Covers `.DS_Store`, `._*`, `Thumbs.db`, `desktop.ini`, `~$*` and `.crdownload`/`.part` files (Hazel's incomplete downloads).
   - Look for empty folders only after the junk is gone.
   - Keep `.stfolder` (removing it stops Syncthing), `.gitkeep`, `.nomedia`, `__init__.py`, and anything inside units.
6. **Developer artefacts.**
   - Covers `node_modules`, `.venv` (detected by `pyvenv.cfg`), `__pycache__`, `.tox`, `.gradle` and `DerivedData`.
   - `build`, `dist` and `target` count only next to a matching marker.
   - Call something "rebuildable" only when a lockfile exists. Off by default.
7. **Version clutter.**
   - **Family key:** NFC, casefold, then strip ` (n)`, ` - Copy`, `Copy of `, ` copy n`, macOS's ` 2`, `_v2`, `final`/`old`, date stamps, Syncthing's `.sync-conflict-…` and Dropbox's "conflicted copy". Members need the same parent and a sibling without the suffix, such as `Statement7312024.pdf` and `-1.pdf` (both 10,071 B).
   - **Same SHA-1:** the pair goes to the duplicates card. Hazel likewise removes `filename(1)` only if it is identical.
   - **Different content:** a versions card that keeps everything and moves older versions to `_versions/`. It never recycles by default.
   - **Newest:** an embedded date (EXIF, PDF or Office metadata) beats mtime. Ask when the mtimes are seconds apart or the "newer" file is much smaller.
8. **Loose files go to existing folders first.**
   - Example: 3 loose `Screenshot 2025-08-…png` files go to the existing `Screenshots/`. messy-folder-reorganizer and AI File Sorter both work this way.
   - Group by year only on trustworthy dates. When most mtimes in a folder fall on one day, they are the copy date.
   - New type: installers (`.dmg .apk .pkg .iso`) go to `Installers/`.
9. **Suggested structure (off by default).**
   - **Embedding:** embed "This is a file name: {name}" plus kind, year and about 1 KB of text with bge-m3. Strip `IMG_`/`scan_0001` templates and the shared parent folder from the text.
   - **Clustering:** HDBSCAN (noise points are left alone) or cosine agglomerative clustering.
   - **Naming:** gemma4:12b with `think:false` and a JSON schema. Give it c-TF-IDF keywords and 4–8 varied examples (BERTopic), list existing folder names as the allowed choices (AI File Sorter), refer to files by number, and reject generic names.
10. **Merging cards, and the nightly sweep.**
    - **On Accept:** re-check every accepted card for the same source in two cards and for destinations inside folders being recycled.
    - **Keeper invariant:** every duplicate group keeps one member outside `#recycle`. `apply-plan` checks this too.
    - **Nightly:** take counts from the index and compute head hashes for new size collisions. Full hashes run under a byte budget, since the NAS reads at about 61 MB/s (roughly 4.5 h per TB).
    - **Stable keys:** key cards by a stable signature of their members so dismissals stick.

## C. Question stack

**Types, highest reach first:**
1. **Scope and policy:** one answer shapes a whole tree.
2. **Pattern rules:** one answer covers a whole naming pattern.
3. **Same-or-different, and which copy to keep:** each answer unblocks one card.
4. **Names:** confirm or type a name for a cluster or event.

**Prioritisation:** `score = log2(1 + files affected) × uncertainty × risk × novelty ÷ effort`.
- **uncertainty:** near 0 once a rule or strong evidence decides.
- **risk:** ×2 when the answer unlocks recycle ops.
- **novelty:** halved when a similar question was just shown. Settles favours items that are both uncertain and representative.
- **effort:** a tap = 1, typing = 3.

Start with 3–5 policy questions, show at most about 10 per session, and stop below a floor score. Horvitz's rule: ask only when the answer is worth more than the interruption.

**Phrasing.**
- One decision per card, shown on the real files (thumbnail, a 3-line snippet, sizes and dates).
- State the consequence ("moves 37 files, deletes nothing") and why it's asking ("both were modified in the same minute").
- Always offer **Not sure** (as Google Photos does) and **Skip**.
- Swipe right for the proposed answer, left for no, up to skip. Keys: Y/N/S and 1–4, with auto-advance and undo (Lightroom's Shift+P, Slidebox).

**File templates:**
- **F1 Scope:** "Is `{media/backup/Backup}` a frozen archive (only exact copies and junk get cleaned) or a working folder?"
- **F2 Grouping:** "Loose files in `{folder}`: [By year] [By topic] [By type] [Leave]", shown with 6 samples.
- **F3 Wrapper:** "`{Drive Download Oct 27 2025 (5)}` only wraps {n} items. [Flatten] [Rename to `2025-10-27 Drive download`] [Leave]"
- **F4 Pattern:** "{37} files are named like `{Screenshot … .png}`. Always file them into `{Screenshots/}`? [Always] [Just these] [No]"
- **F5 Keeper:** "The same {n} files are in `{A}` and `{B}`. Keep the copies in [A] [B] [Ask each time]"
- **F6 Versions:** "Keep [`{newest}`, {date}] [`{other}`] [All, older → `_versions/`] [Different documents]"
- **F7 Same project:** "`{ThrottlingLibrary/}` and `{code/throttling-old/}`: [Same] [Different] [Not sure]"
- **F8 Archive:** "`{Archive2.zip}` and `{Archive2/}` hold the same {812} files. Keep [the folder] [the zip] [both]"
- **F9 Cluster:** "These {14} files look related ({tax, 1099, w2}). Folder name: [`{Taxes}`] [Type a name] [Not a group]"

**Photo templates:**
- **P1 Label:** for the classifier's Unsure photos nearest its threshold, "[thumbnail] is… [Receipts & docs] [Photos] [Screenshots]"
- **P2 Event:** "{124} photos, {12–15 Mar 2019}, near {place}. Album name: [`{Yosemite, Mar 2019}`] [Type a name] [Not one event]"
- **P3 Person:** from Immich faces, "[face A] [face B]: [Same person] [Different] [Not sure]"
- **P4 Burst:** "Keep only the top pick of these {6} shots?" (like Lightroom's Pick/Reject)
- **P5 Copy:** "Keep [the original, 4032×3024 with GPS] or [the WhatsApp copy, 1600×1200]?"

**How answers become rules.**
- **Storage:** save `{scope: global | path prefix, matcher: glob | regex | kind | cluster signature, decision, source question and date, explicit | inferred}`. Use the shape of tfeldmann/organize rules, so a "What I've learned" page can list, edit and simulate them.
- **Precedence:** explicit folder rules beat explicit global rules, which beat inferred ones.
- **Provenance:** every card cites its rule and offers **Forget**.
- **Dismissals:** a dismissal is a negative rule keyed by member signature. A new card that overlaps a dismissed one by 0.8 or more (Jaccard) stays dismissed.
- **Inferring rules:** after 3 consistent accepts of one pattern, *ask* before making it a rule. LlamaFS learns from edits silently; don't.
- **Limits:** rules shape cards and never apply ops without an accepted card.
- **Photo answers** also become classifier labels.
- **Reset:** offer "Reset learned behaviour" (AI File Sorter has one).

## D. Pitfalls
- **Losing the last copy.** Two accepted cards can each recycle the other card's keeper. B10's invariant guards against this.
- **Syncthing.** `media/backup/Backup` contains a `.stfolder`, so every move or deletion there spreads to all of its devices.
- **Sensitive files.** The same folder holds a browser password export and recovery codes. The preview deny list doesn't cover "recovery". Question snippets, text extraction and embeddings need the extended list.
- **Unreliable dates.** Backup mtimes are copy times, `ctime` isn't creation time, and CIFS caches attributes for 1 s, so re-stat before applying.
- **Series, versions and duplicates are different things.** BackupOrganizer mixed them up; confirm by hash.
- **App-owned trees** (Lightroom, Calibre, Plex, the *arr apps, Immich, Paperless) break when they are moved.
- **Tiny-file noise.** Copies of LICENSE files and icons inside projects pile up; skip anything inside units.
- **Embedding drift.** Clusters can form around name templates or path tokens and change night to night, and VRAM is capped at 16 GB.
- **Name handling.** SMB is case-insensitive, macOS writes NFD names, and SMB has quirks with trailing dots and spaces.
- **`*.trimmed.zip`** at the Backup root looks like an earlier process's output. Treat these files as unique and ask about them.

**Unverified.** The Drive download shards, the package bit over SMB, how Lightroom stores photo paths, and the sizes of fclones' blocks. The DaisyDisk, WizTree, Plex and Lightroom pages came from search summaries because direct fetches were refused.

## E. Sources
- https://github.com/pkolaczk/fclones — staged hashing; `group` separate from `remove`/`link`; `--dry-run`
- https://codeberg.org/jbruchon/jdupes — 4 KiB partial hash, full hash, byte compare; `-Q`/`-T` warnings
- https://rmlint.readthedocs.io/en/latest/rmlint.1.html — lint types; `-D`/`-j`; `//` originals; script-only deletion; `-p` re-check
- https://github.com/qarmin/czkawka — cleanup tool categories
- https://dupeguru.voltaicideas.net/help/en/scan.html — fuzzy name matching; folder mode
- https://organize.readthedocs.io/en/latest/filters/ — `duplicate`/`detect_original_by`, `empty`; `organize sim`
- https://www.noodlesoft.com/manual/hazel/work-with-folders-rules/manage-folders — removes duplicates only if identical; incomplete downloads
- https://www.filejuggler.com/ and https://www.dropitproject.com/ — content- and pattern-based rules, monitored folders
- https://daisydiskapp.com/guide/deleting-files — collector staging area (via search)
- https://diskanalyzer.com/about — WizTree reads the MFT (via search)
- https://github.com/iyaja/llama-fs — watch mode learns from edits
- https://github.com/QiuYannnn/Local-File-Organizer — local models, dry run
- https://github.com/hyperfield/ai-file-sorter — whitelists, consistency mode, learned-hint reset, preview, undo, skips project roots
- https://dev.to/evgeniiperminov/making-embeddings-understand-files-and-folders-with-simple-sentences-messy-folder-reorganizer-ai-mjg — sentence wrapper
- https://dev.to/evgeniiperminov/embeddings-clustering-with-agglomerative-hierarchical-clustering-messy-folder-reorganizer-ai-520k — match existing folders, then cluster
- https://maartengr.github.io/BERTopic/getting_started/representation/llm.html — LLM topic labels
- https://hdbscan.readthedocs.io/en/latest/parameter_selection.html — parameters, noise
- https://www.cs.princeton.edu/courses/archive/spring13/cos598C/broder97resemblance.pdf — containment
- https://man7.org/linux/man-pages/man8/mount.cifs.8.html — `serverino`, `actimeo`
- https://docs.syncthing.net/users/faq.html and https://docs.syncthing.net/users/syncing.html — `.stfolder`, propagation, conflict names
- https://help.dropbox.com/organize/conflicted-copy — conflicted-copy names
- https://git-scm.com/docs/gitrepository-layout — gitfiles, bare repos
- https://developer.apple.com/library/archive/documentation/CoreFoundation/Conceptual/CFBundles/AboutBundles/AboutBundles.html — packages
- https://beets.readthedocs.io/en/stable/reference/cli.html — a folder is an album
- https://manual.calibre-ebook.com/faq.html — library layout
- https://support.plex.tv/articles/naming-and-organizing-your-tv-show-files/ — season folders (via search)
- https://community.adobe.com/t5/lightroom-classic-discussions/move-lighroom-catalog-previews-lrdata-file-to-eternal-hard-drive-mac/td-p/15078127 — catalog files stay together (forum)
- https://flutter.googlesource.com/third_party/libzip/+/59fc32fadd4e90a277b951be1b1e7fbec1d3db8e/docs/appnote.txt — zip central directory
- https://support.google.com/photos/answer/6128838 — Same / Different / Not sure
- https://helpx.adobe.com/id_en/lightroom-classic/help/keyboard-shortcuts.html — pick and advance
- https://iphonelife.com/content/how-to-organize-manage-delete-photos-you’re-swiping-tinder — Slidebox swipe triage
- https://research.cs.wisc.edu/techreports/2009/TR1648.pdf — active learning
- https://erichorvitz.com/chi99horvitz.pdf — mixed-initiative principles
