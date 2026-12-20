# The organization model

How Agentic Filesystem decides **where a file goes and what it is called** when it suggests an organization. The model
was learned from one household organizing its shared drive with Claude in December 2026: about 9,000 documents for five
people, 891 renames, about 2,500 email attachments filed, and the corrections the owner made along the way. Everything
here is written for any user; the household's names, addresses and paths are not in this repo (only counts are).

The short version:

1. **Kind of content first, then whose it is.** Documents, photos, media, projects and learning material live apart.
   Inside documents, a person's own records go under that person; what the household shares goes by area and asset.
2. **One name pattern:** `<date> <What> - <issuer or detail> - <Person>.<ext>`, the date as precise as the document
   says and no more, nothing the folders already say, no ID numbers.
3. **Never guess silently.** What can't be placed with confidence waits in an `Inbox`; guesses are listed; the owner
   is asked with evidence.
4. **An existing folder before a new one,** and never a synonym beside it.
5. **Every change is a plan the owner approves, logged with its undo.** Nothing is deleted; spare copies are set aside
   and the owner decides.

## 1. The taxonomy

```
Documents/
├── <Person>/                one folder per person, each with the same kind of subfolders
│   ├── Identity & legal/    <kind>/  (Passport, ID card, Visa, Certificates …)
│   ├── Health/              the person's medical records (receipts for care are shared, below)
│   ├── Education/
│   ├── Work/
│   └── Travel/              trips by the traveller: YYYY-MM <Place>
├── Finance/                 shared: Statements, Taxes/<tax year>, Receipts/<kind of spending>, <organisation>/
├── Home/                    shared: by asset (a property by its full address, a rented home by its name)
├── Vehicles/                shared: <Make Model>/ (Insurance, YYYY-MM-DD <event>)
├── Other/                   odds and ends that fit nowhere and aren't worth a folder (templates, brochures)
└── Inbox/                   to review: not placed with confidence, or whose owner isn't known
```

- **Personal areas** are about one person: who they are (identity, legal), their health, schooling and work. **Shared
  areas** are about something the household has or does together: money, the home, vehicles. A person's health record
  goes under the person; the receipt for that care goes to `Receipts/Medical`, because spending is shared.
- **Owned versus lived in:** a property the household owns is an asset (purchase, title, insurance, tax, and the
  tenants' papers when it is let out); a home it rents is where it lives, kept apart from assets.
- **Entity folders use the full, stable name** a person would recognise: a property by its full street address, a car
  by make and model, a trip by `YYYY-MM Place`, an event by `YYYY-MM-DD Event`.
- **Stable folders may be small, emergent ones may not.** A person or an area is a folder even with one file (every
  person gets the same layout); an organisation or a kind of document becomes a folder only when 3 or more share it.
- **Every top folder has its own `Inbox`,** spelled the same everywhere. The owner renamed `Unsorted` to `Inbox` and
  asked for the pattern everywhere.
- **Credentials** found among documents (recovery codes, account notes) go in one clearly named folder, with a warning
  that a folder name is not encryption.
- **Personal photos belong in the photo library,** under the right person; only photos that document something
  (receipts, inspections, screenshots of records) stay with the documents.

## 2. Names

`<date> <What> - <issuer or detail> - <Person>.<ext>`

| Part | Rule | Example |
|---|---|---|
| date | the document's own date (a statement's period end, an issue date, a tax year), **never** the scan or file date; as precise as the document: `YYYY-MM-DD`, `YYYY-MM`, `YYYY`, a tax year, a school year; left out when the document has none | `2024-03-31`, `2023` (a W-2), `2023–24` |
| What | the kind of document in plain words | `Statement`, `W-2`, `Lab report`, `Lease addendum` |
| issuer or detail | who it is from, or what it is about (an address, a car, a course), when the folder doesn't say it | `- Chase`, `- Elm Street` |
| Person | whose record it is, only when the folder doesn't say it and only for a person the owner confirmed | `- Maya` |
| ext | always kept, lower case | `.pdf` |

- **Identity documents get no date** (their first date is usually a birth date) and **no number:** no ID, account or
  card number goes in a name. (Order, booking and claim numbers may go in the owner's notes, in full; they are what the
  owner looks up.)
- **The pages of one scan** are numbered in scan order: `Passport - Page 01.pdf`, `- Page 02` (scan order may not be the
  booklet's page order: say so). **Other copies** that would share a name keep the first and number the rest ` (2)`.
- **Clean names:** NFC, `\ / : * ? " < > |` and control characters replaced by `-`, single spaces, ` - ` between parts,
  CamelCase and underscores split into words, no trailing dot or space.
- **Rename the names that say nothing first:** scanner and camera names (`Epson_0518…`, `Scan_0001`, `IMG_1234`),
  downloads (`attachment 3`, `document (1)`), UUIDs, hashes and bare numbers. In the household's rename, 204 of 891 were
  scanner timestamps, 70 bare numbers, 49 `Scan…`/`Document…`, 43 camera names and 15 UUIDs; 505 were descriptive but
  untidy (underscores, CamelCase). Names that already say what the file is can stay.
- **Never a made-up precision:** a tax year is `2024`, not `2024-01-01`; "March 2024" is `2024-03`. Fifteen files got a
  placeholder `-01-01` from tax-year metadata and had to be called out.
- Of the 891 new names: 299 `date What - Issuer`, 97 `date What`, 25 with a partial date, 175 undated `What`, 168 undated
  `What - Page NN`, 127 undated `What - Detail`; no extension changed and no file changed folder.

## 3. Confidence and ambiguity

- **Three levels:** high (placed and named), medium (placed, listed as a best guess for the owner to glance at), unsure
  (left with its name, in the Inbox). Of 187 names read from contents: 143 high, 45 medium, 1 unsure.
- **Owner unknown is uncertain.** A personal record whose person can't be told goes to the Inbox, not under a guessed
  person and not into the shared folders.
- **Investigate before asking.** The owner answered "I don't know. You tell me" to a question the files could answer:
  look at dates, senders, export names and neighbours first; then ask with that evidence and a default.
- **Ask in batches, with evidence,** and one folder at a time: a proposal table before any move.
- **A broad instruction that could destroy something is a question.** "Clean up all of it" next to a notes vault: kept
  and asked. A bulk action bigger than the owner expects (3,964 items in a bin, not the 128 just added): say the
  number first.

## 4. Duplicates and spare copies

- **Never deleted without asking.** Spare copies are set aside (a `duplicates-to-delete` area, or the Recycle Bin) and
  the owner decides, with the evidence: same bytes (SHA-256), or same name and size, or same time, camera and size for
  photos.
- **Re-saved files are not copies.** A photo re-encoded by an app has other bytes: say so and ask.
- **Copies with meaning stay.** One form in each person's folder (prepared for each of them) is deliberate.
- **Keep what makes things different.** De-duplicating bookmarks by dropping URL fragments merged different pages.

## 5. Changes, logs and undo

- Every move and rename is planned first (`[src, dst]`), carried out by one tool that never overwrites, refuses two
  sources for one target and stops at the first existing target, and logged line by line with an undo that replays the
  log backwards and removes the folders it made. Renames keep an `old → new` table with the evidence per file (hash,
  the date and the issuer it used).
- **A destination is a full file path.** Parallel readers once returned a folder as the destination and the filer
  saved 89 files named like the folder, without an extension (`Receipts (2)`). Every destination now names the file.
- **Case-insensitive shares:** two names that differ only in case are one name. Check before copying.
- **Second copies follow the first.** When documents are mirrored to a second app, every addition and rename there is
  verified by path and hash, and never replaces or deletes what is there.

## 6. Lessons, and the rule each became

| What went wrong | Rule |
|---|---|
| A folder given as the destination made files named like the folder | A destination is always the full new path, extension included |
| Parallel filers created synonyms (`Identification` beside `Identity`, `Employment` beside `Work`, a misspelt `Recipts`) | An existing folder first; a synonym takes the owner's spelling; check new folders at the end |
| Placeholder `YYYY-01-01` dates from tax-year metadata | A date only as precise as the document |
| The name convention arrived mid-way; earlier names kept the date at the end | Settle the pattern before the first rename, and offer to bring older names into it |
| Masking IDs to the last four made the records useless when needed | Keep reference numbers in full where the owner reads them; never in file names |
| Inputs processed before the owner asked | Save inputs untouched in a dated folder; process when asked |
| Leftover backups after "clean up" | When cleaning up, remove every trace, then show what's left |

## 7. How Agentic Filesystem applies it

| Rule | Where |
|---|---|
| Personal areas under the confirmed person, shared ones by area → kind → organisation | `composer.OWNER_FIRST` (`owner-first-v1`), the level key `domains` in `schemas/recipe.v1.json`; ranked first by `composer.propose` once two confirmed people have their own records |
| The Inbox (below 0.7, nothing known, owner unknown); never pulls from the owner's folders; never renamed | `uncertain` in every built-in recipe; `composer._uncertain` |
| Stable folders may be small | `min_group: 1` on the person and area levels of `owner-first-v1` |
| An existing folder first, no synonym beside it | anchors (existing), `composer.SYNONYMS` / `_owner_spelling` |
| The name pattern, dates, person and issuer only when the folders don't say them, no identifiers, pages and copies | `naming.py`, `composer.name_for` / `names_for`, `attributes/docs.suggested_name` (extractor version 2) |
| Renaming is asked every run (decision 8) | unchanged: `questions.py` F10; the proposal uses the composer's names when the answer is yes |
| A destination is a full file name | the shared validator refuses `lost_extension` (`applier/afs_apply/validate.py`) |
| Copies with meaning stay unless the owner says | `files_proposal._deliberate_copies`: such a duplicate change is offered off |
| Never delete, plans approved by the owner, logged with undo | unchanged: plans, the applier's journal, `afs-apply undo` |
| The agent's instructions | `.claude/skills/_shared/RULES.md` rule 12, `afs-organize-files`, `afs-design-structure` |

## 8. Not built yet

- An **asset facet** (a property's address, a car's make and model) so `Home/<address>/` and `Vehicles/<car>/` come from
  the document rather than from the owner's existing folders.
- **Trips by traveller** (`<Person>/Travel/YYYY-MM Place`) from bookings.
- **Renaming in place** without a move, and offering to bring the owner's older names into the pattern.
- **Title Case** for `What` when the library's names use it (the doc-type titles are sentence case today).
