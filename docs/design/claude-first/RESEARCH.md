# How people organize, and what a Claude-first organizer should learn from it

Research lane, 2026-11-22. Design only: nothing in the repo, the live app, the NAS or other stacks was changed.
Numbers about the owner's folders come from a read-only, aggregate-only pass over the app's own index files
(counts and name-pattern classes; no file was opened). All examples below are generic or synthetic.

The companion files: ATTRIBUTES.md (what we extract), DECISION-TREE.md (how an item gets its place),
CLAUDE-ENGINE.md (how Claude is used), EVAL.md, BUILD-PLAN.md, REVIEW.md.

---

## 1. Findings that shape the design

### 1.1 Personal information management (PIM) research

- **Files and piles (Malone, 1983).** People keep "files" (titled, ordered) and "piles" (untitled, unordered, kept
  in view as reminders). Neat and messy styles both exist, and the style often follows the person's job.
  *For us:* a Downloads or Desktop pile is a legitimate working state, not a failure. Keep a small "recent"
  area out of the structure instead of filing everything at once.
  [researchr](https://researchr.org/publication/Malone83)
- **People name folders after projects, people and places (Boardman and Sasse, CHI 2004).** In a cross-tool study
  of files, email and bookmarks (31 people), folder names fell into a few concepts, mainly *project*, *person*
  and *place*. Folders overlapped across tools. *For us:* the facets people reach for first are entities
  (who or what it is about) and activities, not file types.
  [UCL Discovery](https://discovery.ucl.ac.uk/id/eprint/13438/)
- **Folders are plans as well as storage (Jones et al., CHI 2005).** All 14 participants said their first reason
  for a folder is getting back to their files, but they also refused to give folders up for search. Folders make
  a collection *understandable*, and hierarchies show a tension between current use and later reuse.
  [UW ResearchWorks](https://digital.lib.washington.edu/researchworks/handle/1773/2031)
- **People navigate rather than search for their own files (Bergman, Whittaker and colleagues).** People prefer
  folder navigation for files they know. Searching took nearly three times as long and failed more often.
  [The Science of Managing Our Digital Stuff](https://academic.oup.com/mit-press-scholarship-online/book/22884)
- **Filing effort doesn't always pay (Whittaker et al., CHI 2011).** In 345 email users and 85,000 re-finding
  actions, elaborate folder filing didn't improve retrieval success over search and threading.
  [IBM Research](https://research.ibm.com/publications/am-i-wasting-my-time-organizing-email-a-study-of-email-refinding)
  *For us:* a structure must pay for itself through browsing, recognition and trust, not only retrieval.
  This is the argument for Claude doing the filing, so the owner's filing effort is near zero.
- **Keeping Found Things Found (Jones, Dumais and Bruce).** The real test of keeping is whether the item is found
  again later. People keep with a later use in mind.
  [Microsoft Research](https://www.microsoft.com/en-us/research/publication/keeping-found-things-found-web/)
- **Real collections are big and unbalanced (Dinneen, Frissen and Julien, CHI 2019).** Across 348 collections,
  a typical one held 30,000–190,000 files. Trees were about twice as tall and many times wider than older
  estimates had said, and many measures were log-normally distributed.
  [DOI](https://doi.org/10.1145/3290605.3300557)
  - The follow-up on contents found that every collection has many images. Personal collections hold more audio.
    Knowledge workers keep more text documents in fewer folders, and duplication tracks the structure, not the
    collection's age. [arXiv](https://arxiv.org/abs/2402.06421)
  - The operating system matters more than personality. [arXiv](https://arxiv.org/abs/2109.15272)

### 1.2 Depth and breadth

- **Shallow, small folders work best (Bergman et al., JASIST 2010).** In 289 people retrieving 1,109 of their own
  files:
  - Files were retrieved from a mean depth of **2.86**, the median was 3, and **82 % sat at depth 4 or less**.
  - Folders were small: a mean of 22 items and a median of 15.
  - Their regression gives `retrieval time = 4.956 + 2.236 × depth + 0.106 × folder size`, so one extra level
    costs as much as about **21 extra items**. This is their "up to 21" heuristic: past about 21 items, add a
    level of subfolders.
  - Huge folders were mostly made by software (cameras, music players), not by people.
  [PDF](https://www.tau.ac.il/education/muse/publications/101.pdf)
- **Moderate breadth beats both extremes in menus and websites.** Miller (1981), cited by Bergman: with 64 targets,
  a 2-level 8 × 8 menu was fastest and had the fewest errors. Six levels of 2 and one flat list of 64 were both
  worse. Flamenco's design notes for faceted navigation say the same: balance depth and breadth and avoid long,
  skinny hierarchies. [Hearst, Flamenco](https://flamenco.berkeley.edu/pubs.html)
- **Other measured depths.** Henderson and Srinivasan (73 knowledge workers, 2009) report shallow structures;
  about 8 % of folders were empty. [Springer](https://link.springer.com/chapter/10.1007/978-3-642-02556-3_45)
- **What the owner's folders look like (aggregate pass, 2026-11-22):**
  - The old-laptop backup has 1.31 M files. 89 % are inside code and cache folders (node_modules, .git, .venv,
    build). The rest is 74 k images, 39 k loose code files and 3.3 k documents. The median file sits 8 levels
    deep, and 228 folders are named after a year.
  - An earlier consolidation organized by source device holds 106 k files in 47 k folders. Its median is **one
    file per folder**, at a median depth of 10. It is the clearest local example of over-deep structure.
  - One wedding folder holds 3,475 photos, and one photo folder holds 6,969 JPEGs: camera dumps, as in Bergman's
    finding.

### 1.3 Methods people adopt

| Method | Core idea | What we take from it |
|---|---|---|
| **PARA** (Forte) | Four top folders by *actionability*: Projects (with an end), Areas (ongoing responsibilities: Health, Finances), Resources (topics of interest), Archives (inactive). [fortelabs.com](https://fortelabs.com/blog/para/) | Project vs area vs reference is a real facet ("active?"). Completed projects go to Archive, not deleted. |
| **Johnny.Decimal** | Fixed three levels: up to 10 areas (10–19), up to 10 categories each (11, 12), up to 100 IDs (11.01). The number is the address. [johnnydecimal.com](https://johnnydecimal.com/10-19-concepts/11-core/11.01-introduction/) | Hard breadth caps (10/10/100) and a fixed depth of 3. Detect it from `NN-NN` and `NN.NN` names and keep it exactly. |
| **GTD reference filing** (Allen) | One A–Z general-reference system, labelled by topic, person, company or project. Separate areas only for groups that warrant them (finance, current projects). [FacileThings](https://facilethings.com/blog/en/organize-reference-material), [GTD forum](https://forum.gettingthingsdone.com/threads/a-z-filing-system.3091/latest) | A flat, alphabetical "entity" level is a valid shape for reference material. |
| **By client and matter** (legal, accounting, agencies) | Client, then matter (one container per engagement), then document-type subfolders (pleadings, correspondence). Every client gets a matter folder, even with only one matter. Sort by document date, not scan date. [Clio](https://www.clio.com/blog/matter-numbering-system-law-firm/), [NC Bar](https://www.ncbar.org/2022/04/05/diy-file-naming-conventions-and-folder-structure/) | Entity → engagement → type. Use a consistent template per entity. The document's own date beats the file date. |
| **By year / month** | Calendar folders. They are what cameras and Lightroom imports produce, and they never need restructuring. | Time is a safe facet at the bottom, or at the top for archives with no other signal. |
| **By life domain** | Household "areas": Finance, Health, Home, Vehicles, Education, Work, Travel, Family members. Extension-service household-records guides group papers this way. | The top level for household documents. |

### 1.4 Records management and retention (families and small offices)

- **Tax records.** The IRS default is to keep records 3 years after filing. It is 6 years if income was
  underreported by more than 25 %, and 7 years for a bad-debt or worthless-securities claim. Employment-tax
  records are kept 4 years, and property records for as long as you own it plus the limitation period.
  [IRS](https://www.irs.gov/businesses/small-businesses-self-employed/how-long-should-i-keep-records)
- **Household papers.** University extension guides group them into three retention classes:
  - *keep permanently:* birth, marriage and death certificates, wills, deeds, titles and tax returns;
  - *keep while active:* insurance policies, warranties and manuals, loan papers;
  - *keep briefly:* statements and receipts until reconciled, unless they support a tax return.
  [Colorado State](https://extension.colostate.edu/resource/your-important-papers-what-why-and-how-long-to-keep/),
  [NDSU (rev. 2024)](https://www.ndsu.edu/agriculture/sites/default/files/2024-04/Family%20Records-%20What%20to%20Keep%20Where%20and%20For%20How%20Long.pdf),
  [NMSU G-228](https://pubs.nmsu.edu/_g/G228/index.html)
- *For us:* retention is an **attribute** (`retention_class`), not a folder. It drives later suggestions such as
  "these 2016 statements are past 7 years" (offered, never applied by default). Records managers group by
  *function* (what the record is for) first, then *date*. That matches Domain → Entity → Year for documents.

### 1.5 Library science: facets, vocabularies, folksonomies

- **Faceted classification (Ranganathan's PMEST).** A subject is described along five facets: Personality (the
  main thing), Matter (material or kind), Energy (process or activity), Space and Time. They are cited in
  decreasing concreteness, with **time last**. [INFLIBNET](https://ebooks.inflibnet.ac.in/lisp2/chapter/fundamental-categories-facets-and-facet-analysis-principles-of-facet-sequence-or-citation-order/),
  [Wikipedia](https://en.wikipedia.org/wiki/Faceted_classification)
  - *For us:* the default facet order for documents is **entity (P) → document type (M) → activity (E) → place (S)
    → year (T)**, collapsed to the 2–4 levels the library needs.
  - For photos, people recall by time and occasion first (§2), so time moves up. That is the one standard
    exception.
- **Controlled vocabulary vs folksonomy.** A controlled vocabulary (Lightroom keyword hierarchies, Paperless
  document types) stays consistent. Free tagging is cheap and personal. In shared tagging, the proportions of
  tags on an item stabilise over time (Golder and Huberman, 2006), so a vocabulary can be *learned* from use.
  [DOI](https://doi.org/10.1177/0165551506062337)
  - *For us:* Claude proposes a small controlled vocabulary per library, built from the owner's own words. Local
    models apply it, and new terms enter only through Claude or the owner.
- **Several facets beat one hierarchy.** Flamenco's studies found people preferred and did better with several
  hierarchical facets than with one, and preferred faceted browsing over plain keyword search. A folder tree can
  hold only one facet order, so we also keep the other facets as search filters and notes.
  [CACM 2006](https://flamenco.ischool.berkeley.edu/papers/cacm06.pdf)

### 1.6 Digital asset management (DAM)

- **The DAM Book (Krogh).** It advises *against* building the folder tree around content, because content belongs
  in metadata. Its "bucket" system stores files in stable containers and uses keywords and collections for
  meaning. [O'Reilly, ch. 4](https://www.oreilly.com/library/view/the-dam-book/9780596803353/ch04.html)
- **Folder trees are coarse.** Adobe's AEM guidance relies on metadata and tags for finding assets, with folders
  kept coarse. [Adobe](https://experienceleague.adobe.com/en/perspectives/folder-structure-best-practices-for-aem-assets)
- *For us:* folder structure is the main product here because the owner asked for it. Even so, every attribute
  Claude finds is also kept as searchable metadata, and later as optional XMP sidecars. The tree can then stay
  shallow, because "find by person" doesn't need a person folder.

---

## 2. Photos

- **Apple Photos.**
  - Memories, People & Pets, Trips and Recent Days are built on-device from scene classification, people and pet
    identification, quality analysis and location. Trips are found by "when you went out of town" and browsed by
    year. [Apple privacy](https://www.apple.com/legal/privacy/data/en/photos/),
    [MacStories iOS 18](https://www.macstories.net/stories/ios-and-ipados-18-the-macstories-review/9)
  - Photos hides near-duplicates and clutter (screenshots, receipts). iOS 18 even has "Utilities" collections for
    receipts, QR codes and handwriting. [Photos tech brief](https://apple.com/ph/ios/photos/pdf/Photos_Tech_Brief_Sept_2019.pdf)
- **Google Photos.** Suggested albums after a trip or event. Trip length is estimated from how long you were away
  from home. Albums are editable and can be shared.
  [Google blog](https://blog.google/products/photos/smarter-photo-albums-without-work/),
  [CSM](https://csmonitor.com/Technology/2016/0324/How-Google-Photos-uses-machine-learning-to-create-customized-albums)
- **Lightroom.**
  - Keyword hierarchies: a child keyword implies its parents ("lion" → cats → animals). Controlled vocabularies are
    "overkill for most amateurs", and a flat list is the safe default.
    [PetaPixel](https://petapixel.com/2025/04/03/how-to-craft-a-lightroom-keyword-hierarchy/),
    [Tuts+](https://photography.tutsplus.com/tutorials/implementing-a-controlled-vocabulary-in-adobe-lightroom--cms-23751)
  - Folders are usually date-based imports. Collections carry the meaning.
- **Mylio.** A calendar (year → month → day), People (a smart collection per tagged person), Places (a map) and
  Events (date ranges that don't move files), alongside the owner's own folders.
  [Mylio manual](https://manual.mylio.com/24.3/en/topic/browse-your-mylio-photos-library)
- **Immich.** Its storage template expresses "album, otherwise date":
  `{{y}}/{{#if album}}{{album}}{{else}}Other{{/if}}/{{MM}}/…`.
  [Immich docs](https://docs.immich.app/administration/storage-template/)
- **Professional photographers.**
  - Typical layouts are Year → Genre → `YYYY-MM-DD Client`, with `RAW / Selects / Exports` inside. Active jobs and
    archived ones are kept apart, and client work apart from personal work.
    [Imagen](https://imagen-ai.com/posts/getting-ultra-organized/), [VSCO](https://www.vsco.co/learn/how-to-share-photos-with-clients)
  - *For us:* a shoot is a **unit**: never split RAW from its exports.
- **Family archivists.**
  - Camera-era photos are kept by date. Scanned prints often go by **surname or family branch**, then person or
    decade, and approximate dates ("abt 1921", "1950s") are normal.
  - Scans wait in a staging folder until they are dated and named. A print's stamp may be the developing date,
    not the capture date.
  - ISO dates (`YYYY-MM-DD`) and zero-padded counters are used in names.
  [Family Tree Magazine](https://familytreemagazine.com/organization/simple-file-naming-system/),
  [National Archives of Australia](https://www.naa.gov.au/explore-collection/search-people/researching-your-family/caring-your-personal-digital-collection/describing-your-digital-records),
  [decade structure](https://shop.zimaspace.com/blogs/nas-server-setup/organize-decade-photos-stable-folder-structure)
- **Screenshots aren't one thing.** Screenshot studies describe social, on-the-go capture of very diverse content:
  chats, posts, receipts, tickets, maps, things to remember.
  [Cramer, Sang & Park](https://researchprofiles.canberra.edu.au/en/publications/uses-and-gratifications-of-the-screenshot-in-human-communication-),
  Mottelson, DIS 2023 (doi 10.1145/3563657.3596067)
  - The owner's labelled set confirms it: of 476 images a filename and size rule sent to "Screenshots", only **227
    (48 %)** were ordinary screenshots. 144 were forwards, memes, notices or news clippings, 66 were people and family
    photos, and 39 were photos of documents. The *form* (a screen capture) says little about *what it shows*, and
    what it shows is what decides where it belongs. This is the central lesson for the decision tree.

## 3. Documents and other file types: how people expect them grouped

From the household guides, Paperless-ngx practice and the methods above:

| Content | Expected grouping (synthetic examples) |
|---|---|
| Tax forms and returns | `Finance/Taxes/2023/` (tax year, not file date); W-2 and 1099 forms by tax year |
| Bank, card and brokerage statements | `Finance/Banking/<Bank>/2024/`, or `Finance/<Bank>/` with year names `2024-03 Statement.pdf` |
| Payslips, offer letters, employment | `Work/<Employer>/Payslips/2022/` or `Finance/Income/<Employer>/` |
| Receipts and invoices | Big purchases go with the thing (`Home/Appliances/Fridge/`); everyday receipts by year; business invoices by client |
| Insurance | `Home/Insurance/<Insurer>/`, `Vehicles/<Car>/Insurance/`, `Health/Insurance/` |
| Medical records | `Family/<Person>/Medical/` or `Health/<Person>/<Provider>/` |
| IDs, certificates, immigration | `Family/<Person>/Identity/` (passport, visa, birth certificate), kept permanently |
| Contracts and leases | `Home/<Address>/Lease 2023–2024/`; legal by matter |
| Manuals and warranties | `Home/Manuals/<Brand> <Model>.pdf`, kept while owned |
| School work | `Family/<Child>/School/2024–25 Grade 5/`, or `Education/<Course>/<Term>/` for the owner's own studies |
| Code | one project per folder, kept whole; `Projects/<name>` or `Code/<name>` |
| E-books, papers | `Library/Books/<Author>/<Title>`, `Library/Papers/<Topic>/` |
| Music | `Music/<Artist>/<Album>/` (beets, Plex) |
| Movies and TV | `Movies/<Title> (<Year>)/`, `TV/<Show>/Season NN/` (Plex naming) |
| Installers | `Software/<Platform>/<App> <version>` |
| Archives (zip, rar) | by what is inside: a zip of photos is photos; an extracted twin is a duplicate |
| Exports and backups | by source and date: `Archive/Google Takeout 2023-05/`, `Archive/Old laptop (2019)/` |
| Scans | by what was scanned (a receipt is a receipt); otherwise staged in `Scans/To sort` |

## 4. Extracting meaning from content: what works, locally and at scale

- **Text.** Use pdftotext and Office XML (already built in), with Tika, Docling or Gotenberg as optional
  integrations.
  - Docling runs a layout model and TableFormer per page: a median of ~0.32 s per page on an M3 Max and ~0.11 s on
    an L4 GPU. Skipping OCR and tables saves ~75 %. [arXiv 2408.09869](https://arxiv.org/abs/2408.09869),
    [arXiv 2501.17887](https://arxiv.org/abs/2501.17887)
- **OCR.** PP-OCRv5 mobile takes ~1.4 s per image on CPU (vendor figures), and the GPU is much faster. Immich here
  already runs PP-OCRv5 server. [PaddleOCR](https://paddlepaddle.github.io/PaddleOCR/main/en/version3.x/algorithm/PP-OCRv5/PP-OCRv5.html)
  - Run OCR only on candidates: screenshots, document photos, scans and memes.
- **Document type.**
  - Vision-only document classifiers reach ~92 % and layout-plus-text models ~95–96 % on RVL-CDIP's 16 office
    classes, but that benchmark is close to its own label-error rate.
    [arXiv 2306.12550](https://arxiv.org/html/2306.12550v1)
  - Paperless-ngx's **Auto** matching learns correspondents, types, tags and storage paths from the owner's own
    earlier assignments. It needs a correlation between text and label and enough examples, and it retrains after
    changes. [Paperless docs](https://paperless-ngx.readthedocs.io/en/beta/advanced_usage.html)
  - *For us:* a TF-IDF or embedding head trained on **Claude's labels** for this library is the scalable classifier.
- **Named entities.** GLiNER extracts arbitrary entity types zero-shot (person, organisation, bank, school,
  employer) with a 50 M-parameter model that runs on CPU, with ONNX export.
  [arXiv 2311.08526](https://arxiv.org/abs/2311.08526), [GitHub](https://github.com/urchade/GLiNER)
  - Regexes with checksums catch amounts, dates, IBANs, card numbers (Luhn) and national ID formats. This is also
    the redaction step.
- **Images.**
  - SigLIP 2 zero-shot with prompt ensembles works (84 % on ImageNet for So400m/16-384), and a linear head trained
    on a few hundred labels is a strong baseline. [arXiv 2502.14786](https://arxiv.org/html/2502.14786v1),
    [CLIP prompt ensembles](https://arxiv.org/pdf/2103.00020)
  - Local VLM captions:
    - qwen3.5:4b takes ~2.5 s per photo with "exactly 3 tags" prompting (88 % coverage in PhotoPrism's test);
    - qwen3-vl:8b-instruct takes ~11 s per photo.
    - Thinking builds ignore `think:false`.
    [PhotoPrism](https://docs.photoprism.app/developer-guide/vision/model-comparison/)
  - **What a screen shows** needs OCR text plus a content model looking at the image *inside* the screen. Telling
    "screenshot" from "photo" alone is the easy, low-value part.
- **Audio and video.** Container metadata (ffprobe), keyframes for the image models, and transcripts (the local
  transcription stack exists on this host as an optional integration) for topic and people.
- **Code.** Manifest files name the language and project. README, git remotes and package names give a project
  its name. Units are kept whole (already built).

## 5. LLM and agent organizers: prior art and pitfalls

| Tool | What it does | Lesson |
|---|---|---|
| **LlamaFS** | Batch mode proposes a structure. Watch mode learns from the user's recent renames. Llama 3 on Groq or local. [GitHub](https://github.com/iyaja/llama-fs) | Learning from edits is good. Learning *silently* is not: we ask before a habit becomes a rule (existing decision Q17). |
| **Local-File-Organizer** | Llama 3.2 3B and LLaVA, fully local, dry run. Johnny.Decimal and duplicates are still on its to-do list. [GitHub](https://github.com/QiuYannnn/Local-File-Organizer) | Per-file labels from small local models give one flat level and no library-wide view. |
| **AI File Sorter** | Categories plus optional subcategories, reviewed before applying. Whitelists keep the model to the user's existing categories. Local or remote models. [SourceForge](https://sourceforge.net/projects/ai-file-sorter/) | Constrain outputs to a vocabulary, and always preview. |
| **Sparkle** (Every) | Splits Desktop, Downloads and Documents into Recents, AI Library and Manual Library. At launch it said it reads **file names only**. [Every](https://every.to/p/introducing-sparkle) | A recent pile is right. Name-only sorting is the screenshots failure at scale. |
| **Dropbox** | Automated folders, naming conventions, ML "suggested moves", and a cleanup plan shown before acting. [Dropbox tech blog](https://dropbox.tech/machine-learning/smart-move-ml-ai-file-organization-automation) | Templates per folder, plus plan-then-apply. |
| **Windows 11** | AI actions in File Explorer (summarize, visual search) and semantic indexing on Copilot+ PCs. Testers found indexing incomplete. [Windows Central](https://www.windowscentral.com/software-apps/windows-11/how-to-get-started-with-semantic-indexing-on-windows-11) | Search, not structure: nobody ships "understand my library and propose a structure". |
| **TnT-LLM** (Microsoft, 2024) | Phase 1: an LLM drafts and iteratively revises a taxonomy from samples. Phase 2: the LLM labels a sample, which trains small classifiers that label everything. [arXiv 2403.12173](https://arxiv.org/abs/2403.12173) | Our engine's core pattern: Claude designs and labels, local heads apply. |
| **TopicGPT** (NAACL 2024) | Generate topics from batches, refine (merge, prune rare ones), then assign with a supporting quote. Open models could *assign*, but only the strongest model could *generate* well. [arXiv 2311.01449](https://arxiv.org/abs/2311.01449) | Spend the strong model on the taxonomy and on hard cases, and every assignment carries evidence. |
| **Clio** (Anthropic) | Claude extracts facets per item, embeds and clusters them, then names and groups clusters into a hierarchy, with privacy filters and size floors. [Anthropic](https://www.anthropic.com/research/clio), [arXiv 2412.13678](https://arxiv.org/abs/2412.13678) | Facets per item, then clusters, then names, then hierarchy. That is the profile step at family scale, and its privacy layering fits too. |

**Pitfalls to design against:**
1. **Name-only judgement.** It produces the screenshots mistake.
2. **Per-file labelling without a library-wide view.** Labels drift, synonyms multiply ("Docs", "Documents",
   "Papers"), and the tree ends up flat.
3. **Hallucinated or echoed paths.** Fix: refer to items by id, never let the model type paths, and validate
   (already the rule).
4. **Over-trusting the model's own confidence.** Stated confidence is overconfident. Agreement between samples or
   models is better calibrated. [Xiong et al., ICLR 2024](https://arxiv.org/abs/2306.13063)
5. **Too deep, too many tiny folders.** See §1.2 and the 1-file-per-folder consolidation above.
6. **Cost and privacy blow-ups from reading everything with a cloud model.** Fix: sample, use local heads, and have
   Claude review only the hard cases (CLAUDE-ENGINE.md).
7. **Prompt injection from file contents.** Content is always fenced as untrusted data (existing rule).
8. **Silent rules.** Ask before making a habit a rule, and show every rule with Forget (existing decision).

---

## 6. Catalogue: 15 human organizational patterns

Each entry gives: **When** people use it, its **facets**, its **depth** (below the organized folder),
an **example tree** (synthetic) and the **signals** that a library fits it. DECISION-TREE.md §5 turns the
signals into scores.

### P1. Chronological (calendar)
- **When:** camera dumps, scans, statements, journals, any stream where *when* is the main memory cue and nothing
  else is known.
- **Facets:** Time (year → month or date).
- **Depth:** 1–2.
- **Signals:**
  - ≥ 90 % of items have a trustworthy date (EXIF or an embedded date, not copy mtimes);
  - few events or entities;
  - existing folders named `2019`, `2019-07` or `July 2019`;
  - camera-style names (`IMG_1234`).
```
Photos/2019/2019-07/  ·  Photos/2019/2019-08/  ·  Photos/2020/2020-01/
```

### P2. Event and trip first
- **When:** family photo libraries, where people remember "the Goa trip" or "Maya's 5th birthday" (Apple, Google
  and Mylio all lead with it).
- **Facets:** Time (year) → Event (trip, occasion, outing) → content (only for big events); "Everyday" for the rest.
- **Depth:** 2–3.
- **Signals:**
  - ≥ 40 % of photos fall in detected events;
  - GPS clusters away from home;
  - several people together;
  - existing folders like `2019-12 Goa` or `Wedding`.
```
Photos/Events/2024/2024-07 Lake Tahoe/  ·  Photos/Events/2024/2024-10 Maya’s birthday/  ·  Photos/Everyday/2024/
```

### P3. Life domains (areas of responsibility)
- **When:** household and personal documents; the shape most extension guides and PARA "Areas" describe.
- **Facets:** Domain (Finance, Health, Home, Vehicles, Work, Education, Travel, Family, Identity & Legal) → Entity →
  Year.
- **Depth:** 2–4.
- **Signals:**
  - mostly PDFs, Office files and scans;
  - OCR or text mentions banks, insurers, employers and schools;
  - document types spread across ≥ 3 domains;
  - existing folders named `Taxes`, `Medical`, `Car`, `House`.
```
Documents/Finance/Taxes/2023/  ·  Documents/Home/Insurance/<Insurer>/  ·  Documents/Vehicles/2018 Honda Civic/
```

### P4. Entity or correspondent first (client, matter, institution)
- **When:** freelancers, legal and accounting work, anyone with many documents from a few counterparties.
  Paperless's "correspondent" is this facet.
- **Facets:** Entity → (Engagement or matter) → Document type → Year.
- **Depth:** 2–3.
- **Signals:**
  - ≥ 60 % of documents attributable to ≤ 30 entities;
  - entity names in filenames;
  - invoices addressed to several clients;
  - existing folders named after companies or clients.
```
Clients/Acme Corp/2024-03 Website redesign/Invoices/  ·  Clients/Globex/Contracts/
```

### P5. Person first (family members)
- **When:** a family's shared archive, where each person has IDs, medical records and school work; "Family → Dad →
  Medical".
- **Facets:** Person → Domain or type → Year.
- **Depth:** 2–3.
- **Signals:**
  - ≥ 3 distinct people named as the *subject* of documents (patient, student, passport holder);
  - existing folders named after people;
  - face clusters that dominate subsets of photos.
```
Family/Dad/Medical/2022/  ·  Family/Maya/School/2024–25 Grade 5/  ·  Family/Maya/Identity/
```

### P6. PARA (actionability)
- **When:** knowledge workers and note-takers who separate active work from reference.
- **Facets:** Status (project / area / resource / archive) → name.
- **Depth:** 2.
- **Signals:**
  - existing top folders Projects, Areas, Resources, Archive(s);
  - many project-like folders with an end date;
  - recent mtimes in a few folders and old ones elsewhere.
```
Projects/2025 Kitchen remodel/  ·  Areas/Health/  ·  Resources/Photography/  ·  Archive/2023 House move/
```

### P7. Johnny.Decimal (numbered, fixed depth)
- **When:** people who want a stable address for everything and hard limits.
- **Facets:** Area (10–19) → Category (11) → ID (11.01).
- **Depth:** exactly 3.
- **Signals:** folder names matching `^\d\d-\d\d `, `^\d\d `, `^\d\d\.\d\d `; ≤ 10 per level.
```
10-19 Life admin/12 House/12.04 Insurance/  ·  20-29 Work/21 Clients/21.03 Acme/
```

### P8. GTD general reference (one A–Z)
- **When:** reference material with many small topics, where browsing alphabetically is enough.
- **Facets:** Topic, person or company (alphabetical).
- **Depth:** 1, sometimes 2.
- **Signals:** many shallow topic folders with few files each; names that are nouns (companies, topics); alphabetical
  prefixes.
```
Reference/Appliances/  ·  Reference/Bank – Chase/  ·  Reference/Recipes/  ·  Reference/Travel – Japan/
```

### P9. Project or work unit
- **When:** developers, students, makers: each project or course is one folder that lives and is archived whole.
- **Facets:** Kind (code, course, writing) → Project → (Active or archived).
- **Depth:** 1–2 above the unit; the unit's inside is never touched.
- **Signals:** manifests or .git; course codes (`CS 101`, `Semester 2`); one folder per thing.
```
Code/<project>/  ·  Studies/2014 Fall/Algorithms/  ·  Writing/2024 Novel draft/
```

### P10. Media type and format (library conventions)
- **When:** music, films, TV, books, audiobooks; usually managed by another app (Plex, the *arr apps, beets,
  Calibre).
- **Facets:** Media type → Artist, Show or Author → Album, Season or Title.
- **Depth:** 2–3.
- **Signals:** ID3 or Vorbis tags, `Title (Year)`, `Season NN`, `SxxEyy`, Calibre `metadata.db`, track numbers.
```
Music/<Artist>/<Album>/  ·  Movies/<Title> (2019)/  ·  TV/<Show>/Season 02/  ·  Books/<Author>/<Title>/
```

### P11. Source or provenance (where it came from)
- **When:** backups, imports, exports and migrations: "Old laptop 2019", "Google Takeout", "USB stick 4", "Dad's
  phone". It keeps the original structure inside each source. An earlier consolidation on this machine used it.
- **Facets:** Source or device → Date of capture or export → original structure.
- **Depth:** 1–2 above the preserved tree.
- **Signals:**
  - top folders named after devices or services, or with hostnames;
  - high overlap between siblings (backup of a backup);
  - `Takeout`, `WhatsApp`, `DCIM` and `Users/<name>` subtrees.
```
Archive/Old laptop (2019)/…  ·  Archive/Google Takeout 2023-05/…  ·  Archive/Phone backup 2021-11/…
```

### P12. Client and shoot (professional photography)
- **When:** photographers' paid and personal shoots.
- **Facets:** Year → Genre (optional) → `YYYY-MM-DD Client or Shoot` → Stage (RAW, Selects, Exports).
- **Depth:** 3–4.
- **Signals:**
  - RAW files with JPEG exports of the same frames;
  - dedicated cameras (not phones);
  - Lightroom catalogs;
  - folders named `Selects`, `Exports`, `Edited`.
```
Shoots/2026/2026-05-01 Rivera wedding/RAW/  ·  …/Selects/  ·  …/Exports/
```

### P13. Workflow stage (piles before files)
- **When:** active intake: Downloads, Desktop, scans to process. People keep a pile of recent things (Malone) and
  file later. Sparkle's Recents and photographers' Active/Archive are this pattern.
- **Facets:** Stage (Inbox or Recent, To do, Done or Archive) → whatever the archive uses.
- **Depth:** 1 for the stage, then the destination's own structure.
- **Signals:** high churn; most files younger than 30 days; names with `draft`, `final` or `todo`; installers and
  half-downloads.
```
Downloads/Recent (last 14 days)/  ·  Downloads → filed into Documents/, Photos/, Software/
```

### P14. Topic library (reference by subject)
- **When:** e-books, papers, articles, course material, manuals, recipes: things kept to learn from, not records.
- **Facets:** Subject (a small controlled vocabulary) → Subtopic or Author.
- **Depth:** 2.
- **Signals:** PDFs and EPUBs with title and author metadata, academic layouts, no personal entity, repeated subject
  words across files.
```
Library/Machine learning/Papers/  ·  Library/Cooking/  ·  Library/Manuals/<Brand>/
```

### P15. Family archive by generation or branch
- **When:** scanned prints and inherited photos and documents, often undated or approximately dated.
- **Facets:** Family branch or surname → Person or Household → Decade → Event (if known).
- **Depth:** 3–4.
- **Signals:**
  - scans (flatbed DPI, no camera EXIF);
  - black-and-white or sepia content;
  - photos of photos;
  - approximate dates;
  - existing surname folders.
```
Family archive/Rivera side/Grandparents/1960s/  ·  Family archive/Okafor side/1980s/1984 Wedding/
```

**Patterns combine.** A real library is usually a **composition**: top-level domains (P3) with P2 inside Photos, P10
inside Media, P9 inside Code and P11 inside Archive. DECISION-TREE.md §5 chooses the top level per library and the
pattern per content family.
