# Crow's design guidelines and brand kit

**This is Crow's one current design guide (Rafa, 2026-12-12).** It holds for every page and interface Crow builds. Older looks, mocks and palettes are archived in the private repository (`brand/archive/`) and are not a source for new work: do not take a colour, a font, a drawing or a layout from them. Read the principles before you draw anything, then build from the kit. See them applied, with every token and every control in each of its states, at https://crow.direct/design (`site/design.mjs`).

This folder is the only place a colour, a font stack or a component's shape is written. Every page Crow builds reads it: the home page, the 404 and problem pages, the demo page, and later Crow Control and the report pages. Change a value in `tokens.css` and it changes everywhere; `site/check.mjs` (group 15) fails the build when a page writes a colour or a font stack of its own.

The kit is light only. It has no dark theme and no component framework.

| File | Holds |
| --- | --- |
| `tokens.css` | One `:root` block: colour, type, space, radius and width, named by role. The values are there and nowhere else. |
| `components.css` | The fourteen components below, each in a section marked `/* part: name */`. Every class starts with `ck-`. |
| `kit.mjs` | The CSS for a page (`kitCss`), each token's value (`TOKENS`), and one function per component that returns its HTML. |
| `kit.d.mts` | The functions' types, for the TypeScript pages. |
| `icons/` | The favicon set: the crow's head in ink on a white square (SVG, `.ico`, 16, 32, 180, 192 and 512 px PNGs, a web manifest). `iconLinks()` in `kit.mjs` writes the head's links. Regenerate with `node site/brand/icons.mjs` after the head changes; `--check` fails when a file is stale. |

## The principles

1. **Set type on a scale.** Use one of the seven sizes and never one in between. Each has its own line height and letter spacing.
2. **Keep lines short.** Stop a paragraph at 65 characters, and a column at 50.
3. **Use two weights.** Regular and medium. A selected or hovered item changes colour, never weight, so nothing jumps.
4. **Name colours by their job.** Every background comes with the text that sits on it, at a contrast of 4.5 to 1 or more.
5. **Separate with space, then a hairline.** A shadow means something floats above the page: the dialog has one, and so do two cards on the home page, the demo's front card and the white card in Crow Solutions. A card with a shadow has no line around it.
6. **Match the corners.** An inner corner is the outer one less the padding between them. Corners are squircles where the browser draws them.
7. **Give every state its own look.** A control ships with rest, hover, pressed, focus, and, where they apply, selected, disabled, loading and invalid. Each must be recognisable in a still picture.
8. **Move for a reason, and quickly.** Motion explains, confirms or guides. Controls answer in 160 ms, start fast and settle; nothing eases in. Hover effects show only where there is a mouse.
9. **Follow the hand.** A gesture tracks the finger, keeps its speed and can be reversed half way.
10. **Let nothing compete with the words.** Decoration stays at the edges, takes no click, and stops when it is off screen or when someone asks for less motion.

They draw on Robert Bringhurst (through Richard Rutter's web edition), Rasmus Andersson, Rauno Freiberg, Emil Kowalski, shadcn/ui, Base UI and Vercel's interface guidelines. The design page links each source.

## The mark and the typefaces

- **The mark** is the crow in flight, `site/crow-mark.svg` (Rafa, 2026-12-12), in ink. It is drawn in a box of 40 by 24, so it is wider than tall: set both sides, 50 by 30 px in the header. The header, the footer and the share image use it.
- **The icon** is the crow's head, `site/crow-head.svg` (Rafa, 2026-12-12), in a square box. It is for places too small for the wings: the favicons and the app icons. Do not set it beside the name. No other crow drawing is in use.
- **The name** is D-DIN Bold, written "Crow" (Rafa, 2026-12-11). It is drawn as outlines in `site/crow-word.svg`, so no page loads a font for it. D-DIN is under the SIL Open Font License. Set the name beside the mark; never retype it in another face.
- **Everything else** is ABC Areal (Dinamo), regular and medium (Rafa, 2026-12-11). Dinamo gives it to everybody for free; its licensing terms (section 8.12) include a web licence for one domain, and crow.direct is ours. The terms forbid a public repository, so never commit the font files here, convert them or embed them in an artifact. The private repository keeps them, and the site deploy adds them (`site/fonts.mjs`). A build without them shows Arial.
- **Code** is the system's monospace face.

## Photographs

The home page shows work being done (Rafa, 2026-12-11): a machined part, a truck, a laboratory plate, a turbine and a sky with crows. They are in `site/img/`, made for Crow, with the originals kept outside the repository.

- **Normal photography, in colour** (Rafa, 2026-12-15). Never black and white, monochrome or tinted, and the page shows each photo as it is, with no filter. Soft light, a plain background and no faces, text or logos. The photos in `site/img/` today are black and white and wait to be replaced.
- **The subject leaves room.** The panel that floats over a photo takes the side the subject does not. The demo's code in `site/home-client.js` names the points it draws on (`PHOTOS`), so a new photo needs new points.
- **Marks over a photo** are white with a soft shadow (`--on-photo`, `--photo-ink-shadow`); a panel over a photo lifts with `--photo-lift`.
- **Size.** WebP, about 100 kB at 1,536 px wide.

## Image files

These folders keep brand source images (Rafa, 2026-12-14). No page loads them; a page that uses one gets its own sized copy.

- **`crow-mark-set/`**: the mark and the logo as SVG, with reversed, state, palette and favicon versions.
- **`crow-fly-logo-12122026.png`**: the flying crow logo, 12 December 2026.
- **`crow-patterns/`**: 24 pattern tiles, 12 very rough and 12 somewhat rough.
- **`deck-images/`**: the seed deck's cover, in black and white and in the warm tone, and the sealed-data crow forming out of noise, in three slide crops and three stages of resolution.

## The corner, the scale and depth

These rules give the parts one shape (Rafa, 2026-12-15). The curve and the ratio are visual choices, not security requirements.

- **The corner** follows secp256k1's curve, y² = x³ + 7 ([SEC 2](https://www.secg.org/sec2-v2.pdf)). Take real coordinates, divide x by the cube root of 7 and y by the square root of 7, and draw v = √(1 + u³) from u = −1 to 0. The tangent turns from vertical to horizontal. The arc is mirrored at each corner. One cubic per corner draws it to within 1% of the corner's size (`components.css`, "part: curve"). Buttons, icon buttons and pills take a 12 px corner, notices 16 px and cards 24 px (`--corner-control`, `--corner-box`, `--corner-card`).
- **Where it shows.** A browser that draws `clip-path: shape()` fills each part from its `::before`, clipped to the curve. Other browsers keep the round corners. A part sets its fill in `--ck-fill`, never in `background`, so the fill follows the curve in every state. A field keeps its round corner, its line and its focus ring: an input holds no `::before`, and a clipped field would clip its own focus ring.
- **The scale.** Double a 4 px base, then add a 3:2 step between successive doubles: 8, 12, 16, 24, 32, 48, 64 and 96 px. The 3 and 2 echo the curve's exponents. Touch controls are 48 px.
- **Depth.** The shadow follows the curve, with a blur deviation of twice its downward offset. A card rests at 8 px (`--depth-rest`) and lifts to 12 px under the pointer (`--depth-lift`), a 3:2 step. A button sits one level lower, at 4 px (`--depth-low`). Pills, notices and fields stay flat.

## The tokens

Read the names and values in `tokens.css`. In short:

- **Colour.** Backgrounds: `--page`, `--card`, `--band`. Text: `--ink`, `--ink-2`, `--ink-3`. Lines: `--hair`, `--line`, and `--edge` for a field under the pointer. `--paid` and `--paid-wash` mark money that moved, and nothing else. `--warn` and `--warn-wash` mark a problem. `--scrim`, `--lift` and `--lift-sheet` are the dialog's backdrop and shadows. `--float` is the shadow of a card that floats over the page.
- **Type.** `--font`, `--display` and `--mono` are the stacks. Seven sizes, `--size-note` to `--size-hero`, each with a `--lead-` line height and a `--track-` letter spacing. One weight above regular, `--weight-strong`.
- **Corner and depth.** `--corner-control`, `--corner-box` and `--corner-card` size the curved corner; `--depth-low`, `--depth-rest` and `--depth-lift` are the three drop shadows.
- **Space, radius, width.** A 4 px scale, `--space-1` to `--space-10`. Four radii, `--radius-small`, `--radius-field`, `--radius-box` and `--radius-card`, and `--radius-pill`. `--hairline` is the thinnest line the screen draws. The page is `--width` wide with a `--gutter` each side.
- **Motion.** Three curves, `--ease-out` to appear, `--ease-move` to travel, `--ease-sheet` for the phone sheet, and four durations, `--time-hover` to `--time-sheet`.
- **The accent.** `--accent` is ink, with `--accent-hover`, `--accent-press` and `--accent-ink`, the text on it. The four seasonal tokens, `--accent-spring` to `--accent-winter`, stay for small seasonal touches (a thin rule, a chart series, a drawing).

## The accent

The accent marks the one thing a view asks the reader to do, and nothing else (Rafa, 2026-11-13: not on everything). It is the ink, #121A26 (Rafa, 2026-12-11; the ink moved from #2a2a2c on 2026-12-15).

- **The filled button,** at most one per view beside the header's own.
- **The keyboard focus ring,** where it shows only when someone tabs.
- **Never** a state: paid and warn say states, with a word.

## The components

Each component has a fixed anatomy. A page places a part where it wants it; it never changes the part's size, padding, border or colour from outside, and the kit uses no `!important`. Icons are one family: line drawings stroked at 1.6 in the text's colour, round caps (`.ck-icon`).

**1. Header bar** (`headerBar`)
- For: the top of every page; Crow's mark and name lead home.
- Anatomy: mark, name, links, one compact filled button. The name is the drawn wordmark; a page whose name is not "Crow" sets it as text.
- Variants: with or without the button.
- States: links darken and underline on hover, fade when pressed; mark, links and button show a 2 px ink ring on keyboard focus. Each is 44 px tall to tap. Links hide on a phone.
- Do not: put a second button or a search box in it.

**2. Footer** (`footer`)
- For: the foot of every page, short and quiet; it sits at the window's foot when the page is short.
- Anatomy: one row (mark and name, then a few links and at most one control), then a slim bar (legal line, tagline, and an optional pill; the site shows none).
- Variants: none. A link may be marked current.
- States: links darken and underline on hover, fade when pressed and show the focus ring; the current link is ink and strong. On a phone the links wrap and each is 44 px tall.
- Do not: link to a page that does not exist, repeat the page's own call to action, or grow it into columns of links.

**3. Button** (`button`)
- For: the one action a view asks for.
- Anatomy: label.
- Variants: filled or outlined; tall (48 px) or compact (36 px, 44 px to tap).
- States: lighter on hover, darker and 3% smaller when pressed, focus ring, disabled on the band, loading (`aria-busy`).
- Do not: put two filled buttons side by side.

**4. Pill** (`pill`)
- For: a short state beside a title, such as "Testing Now Live" or "Refused", or money that moved.
- Anatomy: label.
- Variants: neutral, paid, warn.
- States: none; a pill is not a control.
- Do not: use paid for anything but money that moved, or colour without a word.

**5. Section head** (`sectionHead`)
- For: the top of a page or a section: what it is, then the one statement, then why it matters.
- Anatomy: eyebrow, statement heading, lede.
- Variants: with or without the eyebrow; the lede is optional.
- States: none.
- Do not: put a link or a button inside the heading.

**6. Fact** (`facts`)
- For: a few headline numbers read at a glance.
- Anatomy: value, label; facts sit in a row of four, two on a phone.
- Variants: none.
- States: none.
- Do not: put a sentence in the value; units go with the number.

**7. Table** (`table`)
- For: rows of like records with the same fields.
- Anatomy: uppercase head, hairline rows.
- Variants: none.
- States: none.
- Do not: colour a whole row; say the state in a cell, with a pill if it helps.

**8. List row** (`listRows`)
- For: a list of things to open or read, one per line.
- Anatomy: title, one line, trailing date or state.
- Variants: linked (the title is a link) or plain.
- States: a linked title underlines on hover and shows the focus ring.
- Do not: wrap the one line onto a second line on purpose; write less.

**9. Card** (`card`)
- For: a few destinations, side by side.
- Anatomy: title, one line, chevron.
- Variants: none.
- States: the border darkens on hover; 1% smaller when pressed; focus ring.
- Do not: nest a button or a second link inside a card.

**10. Notice** (`notice`)
- For: one thing the reader must know before going on.
- Anatomy: band, title, text.
- Variants: neutral, warn.
- States: none.
- Do not: stack two notices; merge them or drop one.

**11. Disclosure** (`disclosure`)
- For: detail most readers skip: questions and answers, the full record.
- Anatomy: summary, body; a plus that turns to a dash when open.
- Variants: none.
- States: open or closed; focus ring on the summary.
- Do not: hide something the reader needs to act.

**12. Dialog** (`dialog`)
- For: one short form over the page.
- Anatomy: title, close, form.
- Variants: centred on desktop; a sheet from the bottom on a phone (640 px wide or less).
- States: opens with focus in the form; Escape, the close button or a click outside closes it; focus returns to the control that opened it.
- Do not: put a second dialog on top of it.

**13. Icon button** (`iconbutton`)
- For: one familiar action with no room for a word: close, pause.
- Anatomy: icon, with a name for screen readers (`aria-label`).
- Variants: none.
- States: band on hover, darker and 6% smaller when pressed, focus ring.
- Do not: use it for an action people would have to guess.

**14. Field** (`field`)
- For: one line or one short paragraph someone types.
- Anatomy: label above, field, error below it.
- Variants: a line or a text area. A field someone may skip says "(optional)" in its label.
- States: the edge darkens on hover; ink edge and a soft glow while typing; a red edge with the reason in words when invalid.
- Do not: use a placeholder as the label, or set the text under 16 px, which makes a phone zoom.

## How a page reads the kit

- **The home page** (`site/home.mjs`) writes `kitCss({ parts })` at the top of `home.css`, then its own layout (`site/home-layout.css`). The site's build (`site/build.mjs`) makes the header, the section head, the list rows and the footer from `kit.mjs`. The trust, status, legal and problem pages share `pages.css` (`PAGES_CSS` in `site/trust.mjs`).
- **The demo page's builder** (`tools/duet/replay.ts`) inlines `kitCss({ parts })` into the page's one `<style>`, so the page stays one self-contained file.
- **Another repository** (Crow Control, the report pages) imports `kit.mjs` from a checkout of this repository at build time and inlines `kitCss()` into its own page. A page that must stay one file passes `mark: markDataUri()` so the header's mark needs no second file. A page with CSS variables of its own passes `scope` to put the tokens on one element instead of `:root`.
- **Every page** should set `box-sizing: border-box` on all elements, and draws its own layout around the parts. Pages that write a colour or a font stack fail `site/check.mjs`.
