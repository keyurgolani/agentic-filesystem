# Motion system

Motion here has one job: **show where things went and what is happening**, quickly, and never in the way.
Five recorded clips show it (`motion/motion-NN-*.mp4` and `.gif`); their HTML sources run live in any browser
and use the same spring engine described below (`motion/spring.js`).

## 1. Principles
1. **Purposeful.** Things move to where they went: a photo flies into its event, a moved file flies to the
   folder in the sidebar, the active stage pill slides to the next stage. Nothing moves just to decorate.
2. **Physical and interruptible.** Springs, not fixed timelines: a new target mid-animation retargets from the
   current position and velocity, so a quick second click never waits for the first animation.
3. **Fast on the user's path.** Responses to input start in the same frame and mostly settle within 250 ms.
   Only "show-the-result" motion (the Propose flight, Apply filling folders) runs longer, and any input skips
   it.
4. **Truthful progress.** Bars and rings move continuously but never ahead of the data (§3.7).
5. **Restraint.** One small celebration at Done, no confetti, no idle loops; a shimmer only while data flows.
6. **Reduced motion is a first-class mode** (§6), not an afterthought.

## 2. Physics presets
A damped spring: `a = (−k·(x − target) − c·v) / m`. Damping ratio `ζ = c / (2·√(k·m))`. Presets (mass 1):

| Preset | Stiffness | Damping | ζ | Settles in | Overshoot | Use |
|---|---|---|---|---|---|---|
| **snappy** | 520 | 40 | 0.88 | ~220 ms | < 1 % | Buttons, menus, toasts, hover lifts, counts |
| **gentle** | 170 | 26 | 1.00 | ~450 ms | none | Panels, sheets, drawers, stage changes, layout (FLIP) |
| **bouncy** | 380 | 18 | 0.46 | ~450 ms | ~19 % | Check pops, a drop target receiving, a badge appearing |
| **flight** | 210 | 22 | 0.76 | ~360 ms | ~3 % | Items travelling across the screen (photos into events, files to a folder) |
| **rubber** | 600 | 30 | 0.61 | ~300 ms | ~9 % | Rubber-banding back after an incomplete swipe or an invalid drop |

**Fallbacks** (CSS transitions where a spring isn't available, and for reduced-motion fades):

| Preset | Duration | Easing |
|---|---|---|
| snappy | 200 ms | `cubic-bezier(0.2, 0.8, 0.2, 1)` |
| gentle | 380 ms | `cubic-bezier(0.25, 1, 0.5, 1)` |
| bouncy | 450 ms | `cubic-bezier(0.34, 1.56, 0.64, 1)` |
| flight | 360 ms | `cubic-bezier(0.2, 0.7, 0.2, 1)` |
| fade (reduced motion) | 120 ms | `linear` |

**CSS springs** (0.0.1, Material 3 Expressive's motion scheme): for CSS transitions on controls, tokens.css samples
damped springs into `linear()` easings, each with its duration: `--spring-fast` (stiffness 800, ζ 0.6, ~410 ms, ~9 %
overshoot: a press, a thumb, a pill indicator), `--spring-default` (380, 0.8, ~480 ms: lifts, chips, cards),
`--spring-slow` (200, 0.8, ~630 ms: large surfaces) and `--spring-effects` (1600, 1.0, ~270 ms, no overshoot: colour,
opacity, shadows). Shape and position use a spatial spring; colour and opacity use the effects spring. Under
reduced motion they all become a 120 ms linear change.

## 3. Transitions

| What | Motion | Preset |
|---|---|---|
| **Panels, sheets, drawers** (chat drawer, inspector, settings sheets, phone bottom sheets) | Slide 24–32 px from their edge plus fade; the scrim fades in 150 ms; exit is 30 % faster | gentle |
| **Popovers and menus** (Activity, palette, context menu) | Scale 0.96 → 1 and fade from the anchor; the **context menu grows from the cursor** (transform-origin at the pointer); items stagger 10 ms (max 6) | snappy |
| **Lists: reorder, insert, remove** | FLIP: measure before and after, animate followers by transform; an inserted row fades in with y 6 px and scale 0.98; a removed row fades, then followers close the gap; stagger 20 ms, at most 8 rows | gentle |
| **Shared element: thumbnail → Quick Look** | The thumbnail's rect morphs into the viewer (FLIP on a shared `layoutId`), the backdrop fades; closing returns it to the tile | gentle |
| **Shared element: photos into groups** (Propose; clip 01) | Each photo flies from the heap to its slot in its event, rotation to 0, scale to the slot; 60–75 ms stagger round-robin across groups; the group's count counts up and the card gives a 2 % pulse when a photo lands; auto-names cross-fade in ("Event 1" → "Lake Tahoe · Jul 2024") | flight, bouncy pulse |
| **Apply: folders filling up** | Destination bars fill with the applier's counts; each completed folder gets a check pop | progress + bouncy |
| **Stepper stage change** (clip 02) | The ring completes, the check pops, the connector fills, the active pill slides to the next stage (shared `layoutId`), the old stage's content exits 32 px left and fades, the new content enters from the right with 70 ms stagger per card, and the question count pops | bouncy, gentle |
| **Toasts** (clip 04) | Enter from 24 px below; the stack pushes older toasts back (scale 0.95, y −8, opacity 0.6); dismiss slides down 12 px and fades; pressing Undo scales the toast 0.96 and its content cross-fades to the result, its width springing to fit | snappy, gentle |
| **Drag and drop** (clip 05) | Lift: scale 1.06, rotate −2.5°, shadow e1 → e4 in 120 ms; the item follows the pointer 1:1 (never laggy); **magnetic targets**: within 110 px a folder lights proportionally (ring, scale up to 1.05, "Move to Car" label) and pulls the item up to 35 % toward its centre; drop: the item flies into the folder, shrinking to 25 % and fading; the folder bounces and its count increments; the hole in the list closes (FLIP); a toast confirms. An invalid drop rubber-bands back with two small shakes | snappy, flight, bouncy, rubber |
| **Progress** | Continuous fill interpolated between server updates over the update interval, never ahead of the last reported value; the shimmer runs only while items or bytes are flowing; an unlabelled indeterminate state is allowed for at most 2 s, then it must say what it's waiting for | linear |
| **Skeleton** | A 1.2 s linear sweep at 8 % contrast, only for loads over 300 ms (no flash on fast loads); stops on data | linear |
| **Done** | The badge scales 0.6 → 1 with two soft rings expanding once (600 ms); numbers count up; nothing loops | bouncy |

## 4. Micro-interactions

| Interaction | Behaviour |
|---|---|
| **Button press** | Scale 0.97 on pointer down, back on release (snappy). Hover (pointer devices only): elevation e1 → e2 and y −1 px. Focus ring appears instantly (focus is never animated). |
| **Checkbox and selection** | The check draws (stroke-dashoffset, 120 ms) while the box pops 0.9 → 1 (bouncy); a row's selection wash fades in over 100 ms; multi-select rows ripple at 15 ms stagger. |
| **Context menu** | Opens from the cursor point (see §3); closes in 100 ms. |
| **Chip remove** | The chip scales to 0.9 and fades (120 ms); siblings close the gap (FLIP, snappy). |
| **Count-up** | Numbers follow a snappy spring on their value (rounded, tabular figures); jumps over 1,000 use a 400 ms ease-out instead. |
| **Undo countdown** | A conic ring empties linearly over the toast's visible time and pauses on hover or focus. |
| **Question swipe** (clip 03) | The card tracks the finger 1:1; rotation = x × 0.06°; the answer stamp fades in with \|x\| / 110 px. Release beyond 110 px or faster than 800 px/s throws the card with its release velocity (flight) and the next card rises from scale 0.94, y 14 px (gentle); the proposal summary flashes "+1 event". Release short of the threshold rubber-bands back (rubber, visible small overshoot). Up skips. |
| **Rows on insert or rename** | A renamed row cross-fades its text and gets an accent wash that fades over 1.2 s; if its sort position changes it FLIPs to the new place. |
| **Test buttons** | "Testing…" with a spinner and the word; success morphs the button to a green "✓ Tested" (width spring) and slides the result line down; failure shakes twice (±4 px, rubber) and shows the red reason line. |
| **New question** | The clay count on the Clarify step pops once (bouncy). |
| **Tabs and segmented controls** | The active indicator slides between tabs (shared `layoutId`, snappy). |

## 5. Rules
- **Only transform and opacity** animate (plus `clip-path` and the conic progress in rare cases). Never
  width, height, top or left in a loop; FLIP converts layout changes into transforms.
- **60 fps budget:** ≤ 4 ms of script per frame for animation; measure once per transition (FLIP), never per
  frame; `will-change` only while animating.
- **Motion never blocks input.** Every animation can be interrupted: springs retarget from their current
  velocity; a click during a transition acts on the destination state; long "result" animations (Propose
  flight, Apply fill) skip to the end on any input; nothing disables a control while it animates.
- **Scale with care:** in the Propose flight, only the first 40 photos fly; the rest appear in place with the
  count-up. Virtualized lists animate only visible rows and pause layout animation while scrolling.
- **Same in both themes;** shadows differ, motion doesn't.

## 6. Reduced motion (`prefers-reduced-motion: reduce`, or Settings → General → Motion)

| Normally | Reduced |
|---|---|
| Slides, scales, flights, FLIP | 120 ms opacity fade, or an instant change |
| Photo flight into events | Photos appear in their groups; counts update over 300 ms |
| Swipe throw and rubber band | The card fades out; the next fades in |
| Shimmer, skeleton sweep | Static placeholder |
| Done rings and pops | A static check |
| Progress bars and rings | **Still update** (they are information), without shimmer |

## 7. Implementation
**Recommendation: Motion for React (`motion/react`, formerly Framer Motion) with `LazyMotion` and the `m`
component, plus a tiny in-house spring helper for scenes with many items.**

- **Why Motion:** the hard parts are layout animations (FLIP), exit animations (`AnimatePresence` for toasts,
  sheets, removed rows), shared elements (`layoutId` for thumbnail → Quick Look, the stepper pill, tab
  indicators), drag gestures with elastic edges (the question deck, drag and drop), spring transitions with
  our presets, and `useReducedMotion`. Writing these well in-house is weeks of work and a long tail of edge
  cases (interrupted layout animations, scroll containers, portals).
- **Bundle:** with `LazyMotion` and `m`, the initial cost is about 5 KB, and features load separately
  ([motion.dev](https://motion.dev/docs/react-reduce-bundle-size)); published sizes for the `domAnimation`
  feature set vary between sources (about 15–30 KB gzipped), so **measure the build** (WP-D0 acceptance has a
  budget). Load `domAnimation` app-wide and `domMax` (layout and drag) lazily on the organize workspace and
  in Browse after first paint.
- **The in-house helper** (`motion/spring.js`, about 60 lines) drives transforms directly in a
  `requestAnimationFrame` loop for the Propose photo flight and Apply's "folders filling up", where hundreds of
  React-managed animated elements would be too heavy. It uses the same presets.
- **Where they live:** `web/src/motion.ts` exports the presets (`snappy`, `gentle`, `bouncy`, `flight`,
  `rubber`) as Motion transitions and as helper parameters; components import presets, never raw numbers.
- **CSS** keeps trivial hover and focus transitions (no JS).

## 8. The clips

| Clip | Shows | Files |
|---|---|---|
| 01 · Photos fly into events | Propose: 24 photos leave the heap, fly into three events and Everyday with staggered flight springs; counts count up; groups pulse; auto-names cross-fade in | `motion/motion-01-heap-to-events.{mp4,gif,html}` |
| 02 · The stepper advances | Understand finishes with truthful counters; the ring completes, the check pops, the connector fills, the active pill slides to Clarify, the content cross-slides with staggered cards, the question count pops | `motion/motion-02-stepper.{mp4,gif,html}` |
| 03 · Question swipe | Phone Clarify: a card dragged left with rotation and the "Two events" stamp, thrown with velocity, the next card rises; the second card is dragged right but not far enough and rubber-bands back | `motion/motion-03-question-swipe.{mp4,gif,html}` |
| 04 · Move, toast, undo | Three selected files fly to Movies in the sidebar, the list closes the gap, the toast springs up with an undo countdown; Undo is pressed, the toast morphs to "Undone" and the rows slide back in | `motion/motion-04-toast-undo.{mp4,gif,html}` |
| 05 · Drag with magnetic targets | A file lifts, follows the pointer, lights a nearby folder, is pulled into "Car", drops with a bounce and a count increment, the files close the gap, a toast confirms | `motion/motion-05-drag-drop.{mp4,gif,html}` |

All clips are rendered frame by frame (30 fps) by stepping the spring engine (`#rec` mode) in headless
Chromium and encoding with ffmpeg (`tools/record.sh`), so they are exact and repeatable. Opened normally, the
HTML files play live and loop.
