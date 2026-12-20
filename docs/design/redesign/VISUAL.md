# Visual direction

> Since 0.0.1 the app uses **Hearth**, a warm evolution of Lagoon: linen and espresso instead of teal, the same
> roles and layout. This document records the original directions; docs/shell-v2.md describes Hearth.

Picture: `mockups/00-visual-directions.png` (source `mockups/00-visual-directions.html`). Every other mockup
uses the recommended direction, A "Lagoon". Its tokens are in `mockups/assets/kit.css`, which is written to
be lifted into `web/src/styles.css` almost as is.

## 1. The three directions

| | A · Lagoon (recommended) | B · Graphite | C · Paper |
|---|---|---|---|
| Character | Calm and bright. Two voices: teal is you and your files, clay is Claude | Dense, precise, a pro tool. Neutral greys with an iris accent | Warm and editorial, photo-first. Paper and ink, saffron for Claude |
| Accent | Jade teal `#0b7a6e` / `#2bbfab` dark | Iris `#5b5bd6` / `#7c7cf2` | Ink blue `#2d4c9c` / `#8fa8f0` |
| Claude's colour | Clay `#c45f3c` / `#e48a66` | Violet `#8e3fd1` / `#c58af5` | Saffron `#d48a1f` / `#f0b15a` |
| Type | Inter with optical sizes; JetBrains Mono for paths and numbers | Inter tight, mono micro-labels | Noto Serif Display titles, Inter text |
| Shape | 8 controls, 14 cards, 20 sheets; soft layered shadows | 6 controls, 8 cards; hairlines, no shadows | 12 controls, 18 cards; warm diffuse shadows |
| Surfaces | Inset main surface on a tinted canvas; glass for sidebar, inspector, sheets, toasts | Opaque and flat; dark first | Opaque paper; photos on mats |
| Icons | Line, 1.75 px, round | Line, 1.5 px, square-ish | Rounded 2 px, duotone |
| Best at | Both halves: a file browser and a family photo library | Huge folders, power users | The photo side |
| Weak at | Needs care so clay never reads as a warning | Photos feel cold; less friendly first impression | Dense file lists; serif titles feel heavy in tables |

### Why A
- **Continuity:** it keeps the app's teal and Inter/JetBrains Mono, so the live app can move over in steps
  without a jarring switch.
- **Claude is legible:** a dedicated warm colour (always with the spark mark) marks what Claude wrote,
  suggested or is asking: the Understand feed, recommendations, "why" lines, notes for Claude. Users can tell
  at a glance what's theirs and what's a proposal.
- **Depth without noise:** an inset main surface on a softly tinted canvas, glass only on floating things, and
  gradients only behind Claude moments. It reads as modern without looking like a template.
- **Range:** the same tokens carry a dense file list and a photo-forward event page.

## 2. Tokens (A · Lagoon)

### 2.1 Colour

| Token | Light | Dark | Use |
|---|---|---|---|
| `--canvas` | `#eef3f2` | `#090f11` | App background behind the inset main surface |
| `--surface` | `#ffffff` | `#10181b` | Main view, cards |
| `--surface-2` | `#f7faf9` | `#141e21` | Rails, wells, quiet cards |
| `--surface-3` | `#eef3f1` | `#1a2629` | Chips, segmented controls, tracks |
| `--glass` / `--glass-strong` | 74 % / 86 % white | 72 % / 88 % ink | Floating panels with `backdrop-filter: blur(24px) saturate(1.4)` |
| `--text` | `#0e1a1f` | `#e5eef0` | Body text |
| `--text-2` | `#46565c` | `#a7b6ba` | Secondary text |
| `--text-3` | `#5f6f75` | `#8b9ca1` | Meta lines, section labels |
| `--text-4` | `#7a8a90` | `#63757b` | Disabled and decorative only |
| `--line` / `--line-2` / `--line-strong` | `#e1e8e6` / `#edf2f0` / `#cbd6d3` | `#1f2c30` / `#182327` / `#2c3c41` | Dividers (never a field edge) |
| `--field` | `#7c8b91` | `#6b7d83` | Edges of inputs, checkboxes, switches (3:1) |
| `--accent` | `#0b7a6e` | `#2bbfab` | Primary buttons, selection, progress, focus |
| `--accent-text` | `#08685e` | `#52d3c1` | Links and accent text |
| `--accent-soft` / `-2` | `#dcf1ec` / `#ebf7f4` | `#0f3330` / `#0d2624` | Active stage, selected tree rows |
| `--accent-bright` | `#14b8a6` | `#2dd4bf` | Progress gradient end, highlights |
| `--claude` | `#c45f3c` | `#e48a66` | Claude's avatar, question counts, notes |
| `--claude-text` | `#a64a2b` | `#ef9f80` | Claude's words |
| `--claude-soft` / `-2` | `#fbeae2` / `#fdf4ef` | `#36201a` / `#271814` | Claude cards and offers |
| `--ok` / `--ok-soft` | `#187a44` / `#dff3e6` | `#55cf8f` / `#12301f` | Success |
| `--warn` / `--warn-soft` | `#8f5a00` / `#fcf0d4` | `#f2b84d` / `#36290e` | Warning (amber, distinct from clay) |
| `--danger` / `--danger-soft` | `#c22f3f` / `#fbe4e6` | `#f37a84` / `#3a1a1e` | Errors, destructive |
| `--info` / `--info-soft` | `#2459c2` / `#e2ebfb` | `#79aaff` / `#14253f` | Information |

**Category colours** (photos; file kinds reuse the hues). Light / dark:

| People | Food | Nature | Travel/Places | Events | Pets | Screens | Docs | Memes | Things | Other |
|---|---|---|---|---|---|---|---|---|---|---|
| `#d24a78` / `#ec6c97` | `#dd8420` / `#f1a13f` | `#2c9a58` / `#4cc07a` | `#2b7bd6` / `#5aa1f0` | `#8a55e0` / `#a985f2` | `#0d93ae` / `#2fb5cf` | `#62727a` / `#8a9aa1` | `#4b57d1` / `#8590f0` | `#7c9e1f` / `#a3c443` | `#a5683a` / `#c98d5d` | `#8c979c` / `#8e9aa0` |

Category colours are always paired with the name (dots, tags, legends) and never carry meaning alone, so
they need no text contrast, and a colour-vision difference that merges two hues (for example green and
saffron) never hides which category a photo is in.

### 2.2 Type
- **Inter** (variable, optical sizing on), features `cv11` and `ss03`. Scale: 11 · 12 · 13 (base) · 14 · 16 ·
  20 · 24 · 28/32 (display). Weights 450 text, 550–600 labels, 650 headings. Headings track −1.2 % (h3) to
  −2.8 % (display).
- **JetBrains Mono** for paths, file names in logs, sizes in tables; tabular numbers (`tnum`) for every count.
- Line length capped at about 75 characters for prose (Claude's notes, explanations).

### 2.3 Shape, depth and surfaces
- **Radius:** 6 (xs), 8 (controls), 10 (wells), 14 (cards, main surface), 20 (sheets, popovers), pill.
- **Elevation:** `--e1` resting cards (hairline plus a 1 px shadow), `--e2` raised panels, `--e3` popovers and
  dragged items, `--e4` sheets and toasts. In dark, shadows deepen and a 1 px light hairline replaces the
  light theme's shadow edge.
- **Surfaces:** the main view is an inset surface (8 px from the window edge) on the canvas; floating things
  are glass; the canvas has a faint two-tone aurora (teal top left, clay top right, ≤ 13 % alpha). Gradients
  appear only in progress fills, the Claude avatar and Claude-moment backgrounds.
- **Primary buttons** have an inner top highlight and a soft coloured shadow; secondary buttons are white with
  `--e1`; Claude buttons are clay-tinted with a clay hairline.

### 2.4 Iconography
- One line family on a 24 grid, 1.75 px stroke, round caps and joins, drawn for 16, 20 and 24 px. Active nav
  items tint the icon with the accent. File kinds sit in a 28 px tinted square of their hue.
- The **Claude spark** (eight rays) is reserved for Claude: the avatar, "by Claude" labels, Ask Claude.
- The **app mark** keeps today's idea (two cards dropping into a tray, a spark) on a teal gradient tile.

### 2.5 Components (see the mockups)
Buttons (primary, secondary, ghost, Claude, danger; 24/28/32/40 px), icon buttons, segmented controls, chips
(neutral, outline, accent, Claude, removable), status pills (ok, warn, danger, info, running, Claude, neutral;
always icon + word), cards, wells, progress bar (gradient fill, shimmer only while data flows), progress
ring, stepper, tree rows with change tags (NEW, MOVED, RENAMED, KEPT WHOLE), file rows with a note line,
photo tiles (keeper, recycle, top pick, hover actions), toasts with an undo countdown ring, inputs with the
`--field` edge and an accent focus ring, switches, radios and checkboxes.

## 3. Mapping from today's tokens
`--bg` → `--canvas`; `--panel`, `--sidebar` → glass on the canvas; `--st-*` status pairs → `--ok`, `--warn`,
`--danger`, `--info`, `--accent` (running) and `--claude` (needs you); `--k-*` kept (hues refreshed); `--sel`
kept; new: `--field`, `--claude*`, `--accent-bright`, `--e1…e4`, `--glass*`, `--aurora`, radius scale.

## 4. Accessibility: contrast (WCAG 2.2 AA)
Computed with `tools/contrast.py` (WCAG relative luminance). Text needs 4.5:1; UI component edges and focus
indicators need 3:1 (1.4.11). **Every pair passes in both themes.** Two fixes came out of the check and are
already in the tokens: success text darkened to `#187a44` (it was 4.27:1 on its pill), and a new `--field`
token for form edges (the old `--line-strong` edge was 1.49:1). `--text-4` is used only for disabled and
decorative text; section labels and counts moved to `--text-3`.

**A "Lagoon", light**

| Pair | Use | Ratio | Needs | Result |
|---|---|---|---|---|
| `#0e1a1f` on `#ffffff` | body text on a surface | 17.70:1 | 4.5:1 | pass |
| `#0e1a1f` on `#eef3f2` | text on the canvas (sidebar) | 15.80:1 | 4.5:1 | pass |
| `#46565c` on `#ffffff` | secondary text | 7.65:1 | 4.5:1 | pass |
| `#46565c` on `#eef3f2` | secondary text on the canvas | 6.82:1 | 4.5:1 | pass |
| `#5f6f75` on `#ffffff` | tertiary text, meta lines | 5.23:1 | 4.5:1 | pass |
| `#5f6f75` on `#f7faf9` | tertiary text on surface-2 | 4.98:1 | 4.5:1 | pass |
| `#5f6f75` on `#eef3f2` | tertiary text on the canvas | 4.66:1 | 4.5:1 | pass |
| `#7a8a90` on `#ffffff` | text-4: disabled and decorative only (exempt; 3:1 kept anyway) | 3.58:1 | 3.0:1 | pass |
| `#ffffff` on `#0b7a6e` | primary button label | 5.22:1 | 4.5:1 | pass |
| `#08685e` on `#ffffff` | accent text, links | 6.66:1 | 4.5:1 | pass |
| `#08685e` on `#dcf1ec` | accent text on accent-soft (pills) | 5.66:1 | 4.5:1 | pass |
| `#a64a2b` on `#ffffff` | Claude's text | 5.78:1 | 4.5:1 | pass |
| `#a64a2b` on `#fbeae2` | Claude's text on clay-soft | 4.94:1 | 4.5:1 | pass |
| `#a64a2b` on `#fdf4ef` | Claude's text on clay-soft-2 | 5.33:1 | 4.5:1 | pass |
| `#187a44` on `#dff3e6` | success pill | 4.63:1 | 4.5:1 | pass |
| `#187a44` on `#ffffff` | success text | 5.38:1 | 4.5:1 | pass |
| `#8f5a00` on `#fcf0d4` | warning pill | 5.11:1 | 4.5:1 | pass |
| `#c22f3f` on `#fbe4e6` | danger pill | 4.60:1 | 4.5:1 | pass |
| `#2459c2` on `#e2ebfb` | info pill | 5.33:1 | 4.5:1 | pass |
| `#eef5f4` on `#242f33` | toast text (92% glass over the canvas) | 12.42:1 | 4.5:1 | pass |
| `#0b7a6e` on `#ffffff` | focus ring, selected outline (UI, 1.4.11) | 5.22:1 | 3.0:1 | pass |
| `#7c8b91` on `#ffffff` | --field: input, checkbox, switch-off edge | 3.52:1 | 3.0:1 | pass |
| `#cbd6d3` on `#ffffff` | line-strong: dividers only, never a field edge | 1.49:1 | 1.0:1 | pass |

**A "Lagoon", dark**

| Pair | Use | Ratio | Needs | Result |
|---|---|---|---|---|
| `#e5eef0` on `#10181b` | body text on a surface | 15.25:1 | 4.5:1 | pass |
| `#e5eef0` on `#090f11` | text on the canvas | 16.38:1 | 4.5:1 | pass |
| `#a7b6ba` on `#10181b` | secondary text | 8.59:1 | 4.5:1 | pass |
| `#8b9ca1` on `#10181b` | tertiary text | 6.31:1 | 4.5:1 | pass |
| `#8b9ca1` on `#141e21` | tertiary text on surface-2 | 5.95:1 | 4.5:1 | pass |
| `#63757b` on `#10181b` | text-4: disabled and decorative only | 3.73:1 | 3.0:1 | pass |
| `#032622` on `#2bbfab` | primary button label | 7.01:1 | 4.5:1 | pass |
| `#52d3c1` on `#10181b` | accent text, links | 9.80:1 | 4.5:1 | pass |
| `#52d3c1` on `#0f3330` | accent text on accent-soft | 7.45:1 | 4.5:1 | pass |
| `#ef9f80` on `#10181b` | Claude's text | 8.51:1 | 4.5:1 | pass |
| `#ef9f80` on `#36201a` | Claude's text on clay-soft | 7.21:1 | 4.5:1 | pass |
| `#55cf8f` on `#12301f` | success pill | 7.29:1 | 4.5:1 | pass |
| `#f2b84d` on `#36290e` | warning pill | 7.93:1 | 4.5:1 | pass |
| `#f37a84` on `#3a1a1e` | danger pill | 5.89:1 | 4.5:1 | pass |
| `#79aaff` on `#14253f` | info pill | 6.59:1 | 4.5:1 | pass |
| `#eef5f4` on `#202e32` | toast text | 12.68:1 | 4.5:1 | pass |
| `#2bbfab` on `#10181b` | focus ring (UI) | 7.82:1 | 3.0:1 | pass |
| `#6b7d83` on `#10181b` | --field: input, checkbox, switch-off edge | 4.18:1 | 3.0:1 | pass |

**B "Graphite" (spot check)**

| Pair | Use | Ratio | Needs | Result |
|---|---|---|---|---|
| `#111113` on `#ffffff` | B light: text | 18.86:1 | 4.5:1 | pass |
| `#63636c` on `#ffffff` | B light: tertiary | 5.95:1 | 4.5:1 | pass |
| `#ffffff` on `#5b5bd6` | B light: button | 5.37:1 | 4.5:1 | pass |
| `#ededef` on `#141416` | B dark: text | 15.74:1 | 4.5:1 | pass |
| `#8a8a93` on `#141416` | B dark: tertiary | 5.38:1 | 4.5:1 | pass |
| `#0b0b1a` on `#7c7cf2` | B dark: button | 5.59:1 | 4.5:1 | pass |

**C "Paper" (spot check)**

| Pair | Use | Ratio | Needs | Result |
|---|---|---|---|---|
| `#1e1b16` on `#fffdf8` | C light: text | 16.88:1 | 4.5:1 | pass |
| `#6e665b` on `#fffdf8` | C light: tertiary | 5.56:1 | 4.5:1 | pass |
| `#ffffff` on `#2d4c9c` | C light: button | 8.00:1 | 4.5:1 | pass |
| `#9a5c06` on `#fdf3e2` | C light: Claude's text | 4.89:1 | 4.5:1 | pass |
| `#f2ebdf` on `#1f1b16` | C dark: text | 14.45:1 | 4.5:1 | pass |
| `#a2988a` on `#1f1b16` | C dark: tertiary | 6.03:1 | 4.5:1 | pass |
| `#121a33` on `#8fa8f0` | C dark: button | 7.39:1 | 4.5:1 | pass |
