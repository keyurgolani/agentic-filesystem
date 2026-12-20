# Claude-first organizing: one page for you

## What changes for you

- **Claude looks before it decides.** When you organize a folder, Claude reads a sample, the way a helper would:
  - contact sheets of photos;
  - the first lines of documents, with account and ID numbers blanked out;
  - the README of a code project.

  From that it learns who the people are, which banks, employers, schools and doctors appear, which projects and
  trips there were, and how you already like to file things.
- **A structure made for this library.** Claude proposes a folder structure with two or three levels where they
  help, plus two alternatives, each with why it fits. For example: photos by year and trip, documents by area
  then bank or person, code projects kept whole.
- **Your folders are kept and extended.** If you already file by `Taxes/<year>`, that stays, and the loose
  documents go into it. Claude never renames or merges your folders without asking.
- **Fewer, better questions.** Claude asks only what it can't know, such as who someone is or whether screenshots
  of photos go with the photos. Each question shows the evidence, and your answer becomes a rule.
- **Claude checks the hard cases itself.** Local models file the thousands of easy items. Claude personally
  re-checks the unsure and risky ones in batches, and spot-checks a random 1 % so the proposal can say "96 of 100
  checked placements were right".
- **The screenshots mistake can't recur.** *How* an image was made (a screenshot, a scan) no longer decides *where*
  it goes. *What it shows* decides:
  - a screenshot of a family photo goes with that day's photos;
  - a photo of a bank letter goes with that bank's documents;
  - a WhatsApp greeting goes to Forwards.

  Your labelled set of 476 images is the test every change must pass. Today's rule put only 48 % of them right.
- **Everything else stays as it is.** Nothing moves until you approve a plan, everything can be undone, and other
  apps' folders and secret files are never touched or read.

## What your kinds of content would look like (synthetic names)

**A family photo archive:**
```
Photos/
  Events/2019/2019-12 Goa trip/  ·  2019-10 Diwali at home/
  Events/2024/2024-07 Lake Tahoe/  ·  2024-11 Wedding – Priya & Sam/  (3,400 photos → split by day)
  Everyday/2024/People/  ·  Food/  ·  Places/
  Screenshots/2023/        (chats, apps, maps only)
  Forwards & memes/
Family archive/Rivera side/1980s/   (scanned prints)
```

**A backup of an old laptop** (most of its 1.3 M files are inside code projects and caches):
```
Archive/Old laptop (2019)/          kept as it was, cleaned of exact copies and junk
Code/<project>/  ×19                optional: projects pulled out whole (a question)
Studies/2014 Fall – Algorithms/  ·  2015 Spring – Networks/
Photos/…                            the photo exports, organized like the archive above
Documents/…                         the few documents, filed like the financial example
```

**A Downloads folder:**
```
Downloads/Recent (last 14 days)/    left as a pile on purpose
→ Documents/Finance/Taxes/2023/W-2 – Acme.pdf
→ Software/macOS/  ·  Software/Windows/
→ Photos/Events/2024/2024-07 Lake Tahoe/   (photos someone sent you)
→ Recycle Bin: half-downloads, duplicate installers
```

**Financial documents:**
```
Documents/Finance/
  Taxes/2022/  ·  2023/                      (by tax year, not download date)
  Chase/2023/  ·  2024/                      (statements, by period)
  Fidelity/
  Receipts/2024/
Documents/Work/Acme/Payslips/2021/  ·  2022/
Documents/Home/Insurance/<Insurer>/  ·  Home/2025 Kitchen remodel/
Documents/Family/Dad/Medical/  ·  Family/Maya/School/2024–25 Grade 5/
```

## Decisions for you

| # | Decision | Recommendation |
|---|---|---|
| 1 | **Privacy default.** What may Claude see? The options are *Local only* (nothing leaves), *Names* (what it sees today), *Samples* (small thumbnails and redacted snippets) and *Deep* (also redacted text of sensitive documents). | Keep **Names** as every place's default. Turn on **Samples** per organization when you start one; the card shows exactly what would be sent. **Local only** for the adult folder and anything you mark private. |
| 2 | **Sensitive documents.** Should Claude ever read IDs, passports, medical records or full statements? | **No** by default. They are still filed by type, using local rules and models. Allow **Deep** only for a specific place if you want Claude's help there; even then it gets redacted text, never images. |
| 3 | **Account terms.** The background agent uses your subscription token, so consumer terms apply: kept 30 days with training off, up to 5 years with it on. | Check that "Help improve Claude" is **off** on that account, or move the agent to an API key (commercial terms). |
| 4 | **Budgets.** Today it is $1 per run and $10 per day, which is enough for a quick look only. | **$3 per run** and **$25 per day** (chat at most $10 of it). Each organization shows its estimate and asks once. The default tier is **Thorough**: about $4 for 10k items ($2 with option 5) and about $6 for 100k ($2.60). **Deep** is about $26 for 100k items ($9 with option 5), run overnight. |
| 5 | **Cheaper model for bulk checking.** Haiku does the many small "is this tile right?" checks, and Sonnet does the thinking and re-checks Haiku's doubts. | **Yes**, but only once Haiku passes your 476-image test as well as Sonnet does. |
| 6 | **Screenshots of photos.** With that day's photos, or kept in Screenshots? | **With the photos**, marked as screenshots. The ones that copy a photo you already have are offered for the Recycle Bin. |
| 7 | **Code projects inside old backups.** Pull them out into `Code/`, or keep each backup as it was? | **Ask per backup.** Keep the backup as it was by default, and offer to pull the projects out whole. |
| 8 | **Renaming files** (for example `2024-03 Statement – Chase.pdf`). | **Off** by default, offered per kind of document. Photos and projects are never renamed. |

The details are in RESEARCH.md, ATTRIBUTES.md, DECISION-TREE.md, CLAUDE-ENGINE.md, EVAL.md and BUILD-PLAN.md, in this
folder.
