# Beer Log Pub UI redesign spec

This design exploration records proposed controls for the 3D pub at `/beer-collection`. See the [pub architecture](beer-pub-3d-architecture.md) for the shipped behavior and [BeerPubShowcase.tsx](../src/components/collections/BeerPubShowcase.tsx) for the implementation.

## 1. What makes AAA UI expensive, and what makes it cosplay

**Expensive**

- **Type does the work, boxes don't.** Rockstar's GTA VI editorial and Forza Vista use huge, quiet titles, small tracked labels, and very little else. The hierarchy comes from scale contrast, roughly 6:1 between title and label. Borders and fills add nothing.
- **Scrims, not cards.** In an inspect screen the world is pushed back with a full-bleed directional gradient or a dim. Nobody floats a translucent box over a busy scene.
- **One surface, one grid.** Every element hangs off the same insets and baseline. Nothing sits in a corner just because the corner was empty.
- **Color comes from the content.** In GT7 and Forza the chrome is grey and the car supplies the color. Here the 3D liquids, labels and wood supply it.
- **Motion has a reason.** Short exponential ease-outs, tight staggers, and the camera and UI arriving together. Nothing bounces.
- **UI matches the verbs.** UI exists only for things the player can do. A radar exists because you drive somewhere.

**Cosplay** (the current HUD does every one of these)

- A radar or minimap in a space you can't move through.
- Diamond blips, zero-padded counters (`06 TAP`, `01 / 03`), and white keycaps everywhere. These are GTA V signifiers with no GTA V verbs behind them.
- A giant all-caps stamp that repeats the wordmark already carved into the 3D sign.
- Brass gradients, brass left bars and brass rules. That is decoration posing as a palette.
- Condensed all-caps for every string.
- A stat-bar meter for ABV. A drink is not a car with a top-speed bar.
- A small translucent panel mixing into the scene during inspect.

## 2. Subtraction list (remove permanently)

| Remove | Where it lives today |
| --- | --- |
| The whole radar: SVG floor plan, grid pattern, camera dot and cone, blips, tooltips, mobile "Stations" toggle | `.beer-pub__radar*`, `radarToggle`, `radarExpanded`, `radarCamera`, `radarCone`, `updateRadar()` |
| The camera-pose feed that exists only for the radar | `onCameraPose` call and the yaw math in `PubEngine.draw()`. `PubCallbacks` in `types.ts` already omits it, so deleting it removes a type drift. |
| The station count strip (`06 TAP / 04 COOLER / 02 BOARD`) | `.beer-pub__counts` |
| The bottom-right stamp (`JABRIEL'S / LONDON PUB · 12 LOGGED`) and its station variant | `.beer-pub__zone`, `.beer-pub__stamp`, `zone` computed, `totalDrinks` |
| The keyboard legend, including `1–3 Stations` | `.beer-pub__legend`. Keys 1–3 keep working without being shown. `aria-keyshortcuts` stays on the station buttons. |
| Zero-padding everywhere | `digits()` |
| The `--pub-brass` token and every use of it: focus outline, link color, diamond, leader, stat bar, header border, help bar, count meter, curtain wordmark, load bar, pagination hover, source links | `--pub-brass` |
| The brass header gradient `#51412a → #2c2419` | `.beer-pub__menu-header` |
| The 5-segment ABV stat bar | `.beer-pub__stat-bar`, `abvFill` |
| The right rail that stacks list and detail in one box | `.beer-pub__right-rail`, `.beer-pub__menu` |
| Visible pages: `‹ 01 / 03 ›` and wheel paging as a concept | `.beer-pub__pagination`. `page` stays an engine detail derived from the cursor. |
| Solid white keycaps | `.beer-pub kbd` |
| The boxed top-left help bar | `.beer-pub__help` |
| The Georgia brass `JABRIEL'S` wordmark on the loading curtain | `.beer-pub__curtain strong` |
| `Avenir Next Condensed` as the display face | `--pub-display` |

## 3. Constraints taken from the engine

These facts come from the code. Every concept must respect them.

- **The hero is already composed left of center on desktop.** For a fridge inspect the pack is held at `-0.36 × half-width`, so its center sits near **x ≈ 32 %**. A tap inspect shifts the target right by the same amount, so the tap also lands near 32 %. The board camera frames the board in the left **≈ 49 %** of the width. The right **≈ 36–38 %** of the viewport is free real estate already.
- **On mobile (≤ 740 px) the hero moves up.** The fridge pack sits at `+0.4 × half-height`, so its center is near **y ≈ 30 %**. The board's bottom limit is **53 %**. The lower half of the screen is free for a sheet.
- **The 3D shows one rack at a time.** `PUB_PAGE_SIZE` is tap 6, fridge 4, board 4, and the tap count is tied to the six physical lenses. With 30–100+ drinks the 3D can never show everything, so **the UI is the index and the 3D is the current rack.** Selecting drink *n* moves the rack to `floor(n / size)`.
- **Only fridge drinks rotate.** Dragging must hit the canvas over the hero and must never land under the dossier.

## 4. Three concepts

All three share the subtraction list, the neutral palette in §5, live EN/ZH switching, and keyboard parity: arrows browse, Enter inspects, Esc steps back, 1–3 jump to a station without a visible legend.

### Concept A: Editorial Split

The Rockstar editorial page meets Forza Vista. The screen splits into a stage on the left and a dossier on the right.

**Overview.** The scene is untouched apart from one line of text at bottom-left. Three station names sit there as plain links: `Tap Line   Bottle Cooler   House Board`, 13 px, weight 500, 32 px gaps, no counts. Hovering a link, or a station in 3D, adds one muted line under it in plain words: `18 on tap` / `生啤 18 款`. The 3D hover callout stays as a 1 px ink leader with a 4 px dot and a text-shadowed caption. HUD coverage is under 2 % of the viewport.

**Station browse.** A full-width **index strip** runs along the bottom.
- Height is 120 px. Insets match the page insets.
- It holds horizontal text cards, each 216 px wide with a 1 px gap. A card shows the title (15/1.2, weight 600, 2-line clamp) and below it the style and ABV (11 px, tertiary).
- Cards scroll with scroll-snap. The current card is inverted: ink fill, dark text.
- The drinks on the 3D rack right now get a 1 px ink rule along their top edge. That is the only "you are here" cue, and it needs no page numbers.
- A header row above the strip, 28 px tall, holds three things. On the left: `← Tap Line`, which steps back. In the middle: `14 / 64`, tabular, tertiary, not padded. On the right: two text toggles, `Name · ABV`, for sort order.
- **When a station holds 24 or more drinks**, typing any letter opens an inline filter field in the header row, 1 px bottom rule, with no box. Cards filter live. Esc clears the filter first and steps back on a second press.
- One strip design serves all three stations. The board camera must lower its framing floor to clear the strip: `bottom = 1 − (120 + 28 + insetBottom) / vh`.

**Single drink inspect.**
- A **full-height directional scrim** covers the right side. It is opaque from the right edge to 62 vw and fades to nothing by 44 vw.
- A **radial dim** darkens the corners of the stage and leaves an ellipse around the hero at 32 % / 50 % clear.
- The **dossier column** starts at 62 vw and runs top to bottom. It has no box, no border and no blur halo. The scrim is the surface.
- Dossier order:
  1. Station label (11 px tracked).
  2. Title (clamp 44–76 px, weight 600, −0.02 em).
  3. Maker (17 px, secondary).
  4. A three-column fact row: ABV, Style, Serve. Each has an 11 px label over an 18 px value. ABV is a plain number with no meter.
  5. A 1 px rule.
  6. The summary (16/1.6, max 44 ch).
  7. Tasting notes.
  8. Extra facts as a quiet two-column `dl`.
  9. Sources as underlined secondary links.
- The column scrolls on its own. The scrim mask keeps text crisp at the top and bottom.
- `‹ Prev  Next ›` sit at the bottom of the column. Arrow keys do the same.
- `Drag to rotate` appears once at 11 px tertiary under the hero, and only for fridge drinks. It fades after the first drag.
- The index strip collapses to its 28 px header row so the stage has full height.

**Mobile.**
- Overview: the station links become a 3-segment bottom bar, 48 px tall, with no counts.
- Browse: the strip sits in a bottom sheet with 164 px cards. The header row is unchanged.
- Inspect: a bottom sheet fills from 50 dvh, background `--ui-surface-solid`, with a 32 px top fade. It can be dragged to full height. A vertical scrim covers the upper stage. Rotation is limited to the top 45 %.

**Strength.** It uses the composition the engine already produces, so no camera work is needed for inspect. Maximum readability. **Risk.** On narrow desktops (1024 px) the hero area is tight.

### Concept B: Vista Stage

Gran Turismo 7 Showroom and Forza Vista. The world goes dark and the drink stands alone.

**Overview.** No persistent HUD at all. Station names appear only as in-world spatial labels anchored to each station: projected 3D positions, 12 px, ink, 1 px leader. They show on hover or focus, plus once for 3 s after load. Tab focuses the stations in order.

**Station browse.** A bottom-center **carousel**.
- The selected drink is a large card, 320 × 96 px. Two smaller cards peek on each side at 60 % opacity.
- Left and right arrows move the carousel, and the 3D rack follows.
- The scale cue is a thin 1 px progress track under the carousel, with a thumb width of `rack / total`. It has no numbers.
- For 30+ drinks a `See all` text button opens a full-screen grid: four columns of text tiles over a 92 % black scrim, with a sort row.

**Single drink inspect.**
- The engine dims the room. Room exposure tweens from 1.0 to 0.55 over 600 ms. A hero rim light, a cool neutral area light at 30 % intensity, keeps the bottle or tap reading.
- CSS adds a uniform `rgb(0 0 0 / 0.35)` dim with a 40 % radial hole at the hero.
- The hero is **re-centered** at 50 % / 46 %.
- Typography sits as a lower third across the full width. The title is bottom-left at clamp 48–88 px. A fact row runs to its right on the same baseline.
- Notes, summary and sources go into a `Details` drawer that slides up and covers the lower 55 %.
- Rotation is the main event. The whole stage is the drag area.

**Mobile.** The same lower third at reduced size. The drawer is a full-height sheet.

**Strength.** It looks the most cinematic and makes rotation feel best. **Risks.** It needs engine work: exposure tweening, a rim light, and new inspect framing. The tween could read as "light flashing", which the 3D spaces standard forbids. The written content, which is the real value, is hidden behind a second tap.

### Concept C: Ledger Index

Rockstar newswire grids and Apple TV. Browsing happens in an index that takes over the screen. The 3D pub is the lobby and the hero shot.

**Overview.** Bottom-left, a single text button: `Index`, with `所有酒品` in ZH. It sits beside the station links from Concept A.

**Station browse.**
- Entering a station shows the rack in 3D. Each object on the rack gets an **in-world leader label**: the projected name at 12 px. There is no panel.
- A bottom-left line reads `Tap Line · showing 1–6 of 64 · Index`, all text with no boxes.
- `Index`, or any typed letter, opens a **full-screen typographic ledger** over a 94 % black scrim. It has columns for Name, Maker, Style, ABV and Station. Rows are 44 px with 1 px rules. Headers sort the column. A search field is always focused. It virtualizes 100+ rows trivially.
- Choosing a row closes the ledger, moves the 3D to the right rack, and goes to inspect.

**Single drink inspect.**
- **Letterbox bars** slide in: 11 vh at the top and 22 vh at the bottom, solid `#08080A`. The stage between them gets a light vignette.
- The title and fact row sit in the bottom bar.
- Summary and notes open on `Read notes` in a right-side column using the scrim from Concept A.

**Mobile.** The ledger becomes a full-screen list with search pinned at the top. Inspect uses the letterbox bars, with the bottom bar growing into a sheet.

**Strength.** It scales best, to thousands of rows, and the ledger is pure editorial craft. **Risks.** The 3D stops being the way you browse. The letterbox crop fights the composition the engine already produces. The two-step notes repeat Concept B's hiding problem.

## 5. Recommendation: Concept A, plus the radial dim from B

Concept A is the only one that serves both the 3D and the writing without asking the engine to do anything new for inspect. The engine already parks the hero at 32 % and leaves the right 38 % empty. A gives that space a real surface and puts every word on it at full contrast. B's cinematic dim is worth taking, but as a CSS radial over the stage, not as an exposure tween. The ledger from C is worth keeping as a later feature if a station passes about 150 drinks. The strip's type-to-filter covers 30–100.

**Palette: zero chromatic accent.** The drinks are the color. Invert ink and surface for the active state. Use `--ui-ink` for the focus ring.

### Tokens

```css
.beer-pub {
  /* Color — neutral, slightly cool so the warm pub reads warmer */
  --ui-ink:            #f2f2f0;               /* titles, active fill */
  --ui-ink-2:          rgb(242 242 240 / 0.68); /* values, body */
  --ui-ink-3:          rgb(242 242 240 / 0.44); /* labels, meta, counters */
  --ui-rule:           rgb(242 242 240 / 0.14);
  --ui-surface:        rgb(9 9 10 / 0.72);    /* strip, sheets */
  --ui-surface-solid:  #0b0b0c;               /* mobile dossier */
  --ui-scrim-rgb:      8 8 9;
  --ui-on-ink:         #0b0b0c;               /* text on inverted active */

  /* Type */
  --ui-sans: "Inter Tight", "SF Pro Display", "Helvetica Neue", "PingFang SC",
             "Source Han Sans SC", "Noto Sans CJK SC", system-ui, sans-serif;
  --ui-title:    600 clamp(44px, 4.4vw, 76px) / 0.96 var(--ui-sans); /* tracking -0.02em */
  --ui-title-zh: 600 clamp(38px, 3.8vw, 64px) / 1.12 var(--ui-sans); /* tracking 0 */
  --ui-maker:    500 17px / 1.3 var(--ui-sans);
  --ui-value:    500 18px / 1.25 var(--ui-sans);  /* tabular-nums */
  --ui-body:     400 16px / 1.6 var(--ui-sans);   /* zh: 1.8 */
  --ui-card:     600 15px / 1.2 var(--ui-sans);
  --ui-label:    600 11px / 1.2 var(--ui-sans);   /* EN: uppercase, 0.14em; ZH: none, 0.04em, 12px */

  /* Space */
  --ui-inset:   clamp(20px, 3vw, 48px);
  --ui-split:   62vw;                 /* dossier left edge; hero clear zone is 0–60vw */
  --ui-col:     min(440px, calc(100vw - var(--ui-split) - var(--ui-inset)));
  --ui-gap-1: 4px; --ui-gap-2: 8px; --ui-gap-3: 16px; --ui-gap-4: 24px; --ui-gap-5: 40px;
  --ui-strip-h: 120px;
  --ui-strip-head: 28px;
  --ui-card-w: 216px;                 /* mobile 164px */
  --ui-hit: 44px;

  /* Motion */
  --ui-ease: cubic-bezier(0.16, 1, 0.3, 1);
  --ui-t-fast: 160ms;   /* hover, card inversion */
  --ui-t-base: 280ms;   /* strip in/out, header swap */
  --ui-t-stage: 420ms;  /* scrim + dossier enter; matches camera damping (~14.5 rate) */
  --ui-stagger: 40ms;   /* dossier blocks: label → title → facts → body */
}
```

### Scrims

```css
/* Inspect, desktop: directional editorial scrim (right side) */
.pub-scrim--inspect {
  background: linear-gradient(270deg,
    rgb(var(--ui-scrim-rgb) / 0.94) 0%,
    rgb(var(--ui-scrim-rgb) / 0.92) calc(100% - var(--ui-split)),
    rgb(var(--ui-scrim-rgb) / 0.55) calc(100% - var(--ui-split) + 8vw),
    rgb(var(--ui-scrim-rgb) / 0)    calc(100% - var(--ui-split) + 18vw));
}
/* Inspect, desktop: stage dim with a clear hole around the hero (x≈32%) */
.pub-scrim--stage {
  background: radial-gradient(ellipse 34vw 48vh at 32% 50%,
    rgb(0 0 0 / 0) 0%, rgb(0 0 0 / 0) 55%, rgb(0 0 0 / 0.42) 100%);
}
/* Optional, behind the dossier column only. Keep it subtle: blur is a crutch, the scrim does the work */
.pub-dossier { backdrop-filter: blur(20px) saturate(0.6);
  mask-image: linear-gradient(90deg, transparent, #000 10%); }

/* Browse: soft floor for the index strip */
.pub-scrim--strip {
  background: linear-gradient(0deg, rgb(var(--ui-scrim-rgb) / 0.82) 0%,
    rgb(var(--ui-scrim-rgb) / 0.5) 55%, rgb(var(--ui-scrim-rgb) / 0) 100%);
  height: calc(var(--ui-strip-h) + var(--ui-strip-head) + 72px);
}

/* Inspect, mobile: top stage stays clear, sheet below 50dvh */
@media (max-width: 740px) {
  .pub-scrim--inspect { background: linear-gradient(180deg,
    rgb(var(--ui-scrim-rgb) / 0) 0%, rgb(var(--ui-scrim-rgb) / 0) 38%,
    rgb(var(--ui-scrim-rgb) / 0.7) 50%, rgb(var(--ui-scrim-rgb) / 0.96) 58%); }
  .pub-dossier { inset: 50dvh 0 0; background: var(--ui-surface-solid);
    border-radius: 14px 14px 0 0; }
}
```

### States and motion

| Transition | UI | Timing |
| --- | --- | --- |
| Load done | The curtain fades. It has a 1 px `--ui-ink` progress line and an `Opening the pub` label, and no wordmark. | 420 ms fade |
| Overview → Station | Station links fade out. The strip rises 12 px and fades in. Cards stagger in, capped at the first 8. | `--ui-t-base`, stagger 24 ms |
| Station → Inspect | Scrims fade in. The strip collapses to its header. Dossier blocks rise 8 px with a 40 ms stagger. | `--ui-t-stage` |
| Inspect → Inspect (prev/next) | The title cross-fades over 160 ms. Facts swap without moving. The scrim holds. | `--ui-t-fast` |
| Any → back | Exact reverse. Focus returns to the card or station link that started it. | same |
| Reduced motion | Opacity only, 120 ms. No translate, no stagger. | — |

### Bilingual rules

- ZH never uses uppercase or wide tracking. Labels go to 12 px with 0.04 em tracking. Titles use `--ui-title-zh`. Body line-height is 1.8.
- Drink titles stay untranslated strings. Only the UI chrome and facts switch.
- Every count reads in plain words: `18 on tap` / `生啤 18 款`, `14 / 64` (same in both). Never pad with zeros.
- A language switch swaps text in place. Layout must not reflow the strip, so fix card widths and clamp to 2 lines.

### Mockup brief

1. Capture the real pub at 1440×900, 1024×768 and 390×844 (mobile). Get these states: overview, tap browse, fridge browse, board browse, fridge inspect, tap inspect, board inspect.
2. Build one static HTML file per concept that layers the HUD over each screenshot, with an EN/ZH toggle.
3. Feed the strip both the real 12 drinks and a synthetic list of 64 drinks with long titles, so the 30–100 case is visible.
4. Pass criteria for A:
   - Body text contrast is at least 7:1 against the scrimmed area, checked on the brightest screenshot.
   - The hero has no UI within 4 vw of its silhouette.
   - The 64-drink strip needs no page numbers to be understood.
   - The overview HUD covers 2 % of the viewport or less.
5. Port A to the pub island after the mockup passes. Remove `onCameraPose` and lower the board's browse framing floor to clear the strip. Keep the existing inspect framing.
