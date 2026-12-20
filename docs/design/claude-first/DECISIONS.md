# Owner decisions on the Claude-first design (2026-11-22)

The owner answered REVIEW.md items 4–8 explicitly and didn't object to items 1–3, so the recommendations stand for those.

1. **Privacy default (recommendation stands).**
   - Every place starts at **Names**. **Samples** is turned on per organization, and its card shows exactly what is sent.
   - **Local only** applies to the adult folder and to anything marked private.
   - **Deep** is per place, and only by explicit choice.
2. **Sensitive documents (recommendation stands).** Claude never sees IDs, passports, medical records or full statements by default. They are filed by local rules and models.
3. **Account terms (recommendation stands; the owner acts).** Surface a one-time notice in Settings → Assistant: check that "Help improve Claude" is off on the account the background agent uses, or use an API key. Put it on the owner's to-do list.
4. **Budgets: no default cap.**
   - Owner: "Don't worry about the budget and allow user to pick the budget if they want."
   - There is **no spend limit by default**. The owner *may* set one per run, per day or per organization in Settings → Assistant.
   - Still **show the cost estimate** per organization and per tier, and the spend so far, for transparency.
   - Keep the runner's technical safety limits (timeouts, turn caps and the kill switch) so it can't loop forever. They aren't money budgets.
5. **Models by difficulty.**
   - Owner: "Use different models for the level of difficulty for judging a content."
   - **Routing:**
     - Haiku: easy, bulk "is this tile right?" checks, gated on passing the 476-image test as well as Sonnet;
     - Sonnet: normal judgment, profiles, structures and questions;
     - Opus: the hardest and highest-impact calls: ambiguous items, disagreements between checks, sensitive borderline cases, and the final structure proposal for big libraries.
   - Routing is by measured difficulty (agreement, confidence margin, impact). Each verdict records which model made it.
6. **Screenshots of photos: ask every run.**
   - This is a Clarify question in every photos organization that has screenshots of photos.
   - Options: "with that day's photos (marked as screenshots)" or "keep in Screenshots".
   - Remember the answer as the default for next time, but still ask.
7. **Code projects are atomic, and they can move as a whole.**
   - Code project directories, and every other unit (repos, app libraries, vaults), are **never broken apart** unless the owner explicitly asks.
   - Whole units **may be moved or relocated**, e.g. pulling projects out of an old backup into `Code/<project>`, as whole-directory moves in the proposal.
8. **Renaming files: ask every run.**
   - Each organization's Clarify step asks whether to rename files to a consistent pattern, showing examples per document kind.
   - Photos and projects are never renamed.

## 9. Chat follows the consent levels too (owner, 2026-11-22: "Gate chat too")
- **The default:** a chat thread about files starts at the place's level, Names by default. At Names, Claude, whether the interactive session or the background agent, may use names and metadata only (size, dates, type, duration and resolution from headers). It **reads no content**: no text, pages, thumbnails or frames.
- **Asking:** when an answer needs content, Claude asks inline in the thread with a consent card that shows exactly what would be read and sent. The choices are Allow once (these items), Allow for this folder (Samples for this place), or Don't.
- **Recording:** each grant is recorded in the ledger and shown in "What Claude saw".
- **Enforcement:** the server gates hold for agent and runner tokens on chat threads exactly as they do for organizations.
- **The interactive session (host shell):** the server can't stop it reading the host's files, so it follows the same rule by policy. The skills say so, and `afs read` honours the thread's grant.
