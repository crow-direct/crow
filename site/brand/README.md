# How Crow looks

**This is the only source for Crow's look.** Every page, interface, deck and picture follows it. See it drawn, with every control in every state, at https://crow.direct/design.

Older looks are not a source. If a page disagrees with this guide, the page is wrong.

## Principles

1. **Set type on a scale.** Use the seven sizes and never one in between. Each has its own line height and letter spacing.
2. **Keep lines short.** Stop a paragraph at 65 characters, and a column at 50.
3. **Use two weights.** Regular and medium. A selected or hovered item changes colour, never weight, so nothing jumps.
4. **Name colours by their job.** Every background comes with the text that sits on it, at a contrast of 4.5 to 1 or more.
5. **Separate with space, then a hairline.** A shadow marks what floats or can be pressed. A part with a shadow has no line around it.
6. **Match the corners.** An inner corner is the outer one less the padding between them.
7. **Give every state its own look.** Rest, hover, pressed, focus, disabled, loading and invalid must each be recognisable in a still picture.
8. **Move for a reason, and quickly.** Motion explains, confirms or guides. Controls answer in 160 ms, start fast and settle.
9. **Follow the hand.** A gesture tracks the finger, keeps its speed and can be reversed half way.
10. **Let nothing compete with the words.** Decoration stays at the edges, takes no click, and stops off screen or when someone asks for less motion.

## Where the look comes from

Start every new picture, drawing or layout from one of these, and show one at a time. The design page shows a picture of each.

| Subject | What it brings | Today |
| --- | --- | --- |
| Brutalist civic engineering | Hardness: heavy plain blocks, large type, few parts | The headline type, the steel mount, and the slate under the demo |
| Diffusion and encryption | Something sealed that becomes readable | The crow from noise |
| The curves behind proofs | A measured line with a reason | The corner of a button, a notice and a card |
| A city park at sunrise | Low light, real trees, open air | The winter sun |
| Fog | Depth that fades, with no hard edge | The bank of light behind the home page's sections |
| Crows | The one living thing | The mark, the crow in the glass sphere, and the crow of digits |
| Inspection robots and their sensors | Work that leaves a measurement | The photographs, with readings drawn over them |
| Old escrow objects | Trust people could hold: seals, deeds, vaults | The turning lock and its glass sphere on the home page |

## Name and mark

| Piece | File | Use it for |
| --- | --- | --- |
| The crow in flight | `site/crow-mark.svg` | The mark, in ink. Its box is 40 by 24: set both sides, 50 by 30 px in the header |
| The name | `site/crow-word.svg` | "Crow" in D-DIN Bold, beside the mark. It is a drawing: never retype it in another face |
| The crow's head | `site/crow-head.svg` | Browser tabs and app icons only, never beside the name |

After the head changes, run `node site/brand/icons.mjs` to redraw `icons/`. After the mark, the name or the colours change, redraw the share image with the command in `site/og.html`.

## Type

ABC Areal, regular and medium. Code uses the system's monospace face. Without the font files, a page shows Arial.

**Never commit the ABC Areal files here, convert them or put them in an artifact.** Dinamo's licence covers one web domain and forbids a public repository. The site deploy adds them (`site/fonts.mjs`).

## Colour

Light only. The values are in `tokens.css` and nowhere else.

| Job | Token | Text on it |
| --- | --- | --- |
| The page, cards and fields | `--page`, `--card` | `--ink`, then `--ink-2`, then `--ink-3` |
| A quiet panel | `--band` | `--ink`, `--ink-2`, `--ink-3` |
| The one action in a view, and the focus ring | `--accent`, which is the ink | `--accent-ink` |
| A good result: money that moved, or a check that passed | `--paid-wash` | `--paid` |
| A problem: refused, failed or invalid | `--warn-wash` | `--warn` |
| Lines, from faint to strong | `--hair`, `--line`, `--edge` | none |
| The empty part of a track or a ring | `--groove` | none |

- Use at most one filled button in a view, beside the header's own.
- Green and red always come with a word. Money that is held is plain ink: nothing has happened to it yet.

### More colours, for pictures, drawings and charts

These never colour a page's text, a control or a state. The table above does that.

| Group | Tokens, from dark to light | Use |
| --- | --- | --- |
| Blue-grey steps | `--hood`, `--ink`, `--indigo`, `--slate`, `--haze`, `--groove`, `--frost` | Chart series, diagrams, and a picture set in one colour |
| The winter sun | `--afterglow-line`, `--afterglow`, `--first-light` | One small warm point in a cool picture |
| The crow's feathers | `--wing`, `--tail`, `--primaries`, `--flight-grey`, `--rump`, `--mantle`, `--pale-back` | Drawing a hooded crow |

**The winter sun is one warm touch in a view:** a dot, a short rule, or the single line that matters in a chart. On the home page it marks where things are now: the step under way, the deal on its way to the lock, the tab that plays.

- On a dark ground use `--first-light`. On white use `--afterglow` for a dot and `--afterglow-line` for a line.
- Never use it for text, a button, a large area, or money that is paid, held or refused. One exception: the result word in a code block on slate, such as `PASS` or `RELEASED`, in `--first-light`, as in the deck.

### The home page's sky

The home page stands on one sky, day at the top and night at the foot. No other page uses it.

- `--sky-high`, `--sky-mid`, `--sky-low` and `--night` are the plain colours under the picture, seen while it loads. Text on `--night` is `--on-photo`.
- **Text on the day sky is `--ink`,** inside the bank of light. `--ink-2` belongs on a card.
- **The header is clear glass** with a bright rim, turns nearly white over the slate so its words stay readable, and turns to dark glass over the night. In Chrome it bends the page under it; elsewhere it blurs.
- **Crow's own panel is slate:** small, dark, under the white card, with one short code line for each fact. It is the layer underneath, so it never grows larger than the card.
- **The code behind the clouds** is decoration. It clears a space around every word, and stands still when someone asks for less motion.

## Photographs

- **Show a machine at work in its place,** in natural colour and daylight, with no filter or tint.
- **Keep one side quiet.** A panel floats there and never covers the subject.
- **Never show** a person, a hand, readable text, a logo, or a maker's own photograph without its written permission.
- **The sky with crows is the cover picture.** The winter sun is for a pause or a closing page, with the words in the fog on its left.
- Marks over a photo are white with a soft shadow: `--on-photo`, `--photo-ink-shadow`. A panel over a photo lifts with `--photo-lift`.
- Save as WebP, 1,536 px wide, about 100 kB. A new photo in the home page's demo needs new points in `PHOTOS` (`site/home-client.js`).

**Every photo we use is in this table before it goes on a page.**

| File in `site/img/` | Source | Rights |
| --- | --- | --- |
| `machined-aluminium-gearbox-housing.webp` | Made for Crow with OpenAI's image tool | OpenAI's terms give the output to the person who made it |
| `refrigerated-truck-alpine-motorway.webp` | Made for Crow with OpenAI's image tool | OpenAI's terms give the output to the person who made it |
| `pipetting-robot-microplate-lab.webp` | Made for Crow with OpenAI's image tool | OpenAI's terms give the output to the person who made it |
| `wind-turbine-inspection-drone.webp` | Made for Crow with OpenAI's image tool | OpenAI's terms give the output to the person who made it |
| `hooded-crows-flying-blue-sky.webp` | Made for Crow with OpenAI's image tool | OpenAI's terms give the output to the person who made it |
| `winter-sun-through-fog.webp` | Made with AI for Crow's brand system | Made for Crow. The tool is not recorded |
| `sky-desk.webp` | Made for Crow with OpenAI's image tool, then stretched to a page's height | OpenAI's terms give the output to the person who made it |
| `sky-phone.webp` | The same picture, for phones | The same |
| `sphere-sky.webp` | The same picture, for the glass sphere's reflections | The same |
| `sky-light-desk.webp` | Light drawn by our own script along the same picture's streaks | The same |
| `sky-light-phone.webp` | The same, for phones | The same |
| `sky-gaps.webp` | The gaps between the same picture's clouds, where the code shows | The same |

The legal page says that the photographs are made with AI. Keep that true when a photo changes.

## The crow of digits, the slate and the lens

Drawn for the home page. They are not photographs, and belong nowhere else.

| File in `site/img/` | Shows | Source and rights |
| --- | --- | --- |
| `crow-digits.webp` | The crow made of hexadecimal digits, behind the name at the foot of the page | Drawn for Crow with Claude |
| `crow-digits-small.webp` | The same, for phones | The same |
| `slate.webp` | The face of the slate under the demo | Drawn by our own script |
| `slate-edge-b.svg` | The outline of the slate's bottom edge, used as a mask | The same |
| `slate-edge-l.svg` | Its left edge | The same |
| `slate-edge-r.svg` | Its right edge | The same |
| `slate-edge-b-light.svg` | The light on the worn bottom edge | The same |
| `slate-edge-l-light.svg` | The light on the left edge | The same |
| `slate-edge-r-light.svg` | The light on the right edge | The same |
| `lens-left.webp` | How far the header's glass bends the page at its left end, as red and green values | The same |
| `lens-middle.webp` | The same, between the ends | The same |
| `lens-right.webp` | The same, at its right end | The same |

## The crow from noise

Our crow, taken from the sky photograph and drawn through real diffusion noise. It shows sealed work becoming readable.

| File in `site/img/` | Shows | Source and rights |
| --- | --- | --- |
| `crow-from-noise-stage-1.webp` | Sealed: the crow is barely there | Drawn by our own script from the sky photograph |
| `crow-from-noise-stage-2.webp` | Opening | The same |
| `crow-from-noise-stage-3.webp` | Open: the crow is clear | The same |
| `crow-from-noise-across.webp` | All of it in one picture, from left to right | The same |

- **It belongs** on a cover, a closing page, a pause between sections, or beside words about sealed work. Show the stages in order.
- **It does not belong** behind text, next to a photograph, in a control or a loading state, or in place of the mark or the icon.
- Keep it in these colours, and keep words off the crow.

## Corners, space and depth

| What | Corner | Shadow |
| --- | --- | --- |
| Button, icon button | `--corner-control` | `--depth-low` on a button, none on an icon button |
| Pill | `--corner-control` | None |
| Notice | `--corner-box` | None |
| Card | `--corner-card` | `--depth-rest`, and `--depth-lift` under the pointer |
| Field | `--radius-field` | None |
| Photo, or a panel of a page's own | `--radius-small` to `--radius-card` | `--float` if it floats over the page |
| Dialog | `--radius-card` | `--lift`, or `--lift-sheet` on a phone |

- **The `--corner-` sizes draw one curve,** from the equation y² = x³ + 7 ([secp256k1](https://www.secg.org/sec2-v2.pdf)). `components.css` draws it. A browser that cannot shows round corners.
- **The `--radius-` sizes draw a squircle** where the browser can, and a round corner elsewhere. Fields need it, because the curve would clip their focus ring.
- **Space** comes from `--space-1` to `--space-10`. Touch controls are at least 44 px tall.

## Parts

Build a page from these. Place a part where you need it, and never change its size, padding or colour from outside. Icons are line drawings, 1.6 px, round caps, in the text's colour.

| Part | For | Never |
| --- | --- | --- |
| Header bar, `headerBar` | The top of every page | Add a second button or a search box |
| Footer, `footer` | The foot of every page | Grow it into columns of links |
| Button, `button` | The one action a view asks for | Put two filled ones side by side |
| Pill, `pill` | A short state beside a title | Use it as a control, or colour without a word |
| Section head, `sectionHead` | What this is, then why it matters | Put a link in the heading |
| Fact, `facts` | A few numbers read at a glance | Put a sentence in the value |
| Table, `table` | Records with the same fields | Colour a whole row |
| List row, `listRows` | Things to open, one per line | Write a line that needs two |
| Card, `card` | A few destinations side by side | Nest a button in it |
| Notice, `notice` | The one thing to know before going on | Stack two |
| Disclosure, `disclosure` | Detail most readers skip | Hide what a reader needs to act |
| Dialog, `dialog` | One short form over the page | Open a second on top |
| Icon button, `.ck-icon-btn` | One familiar action, such as close | Use it for an action people must guess |
| Field, `.ck-field` | One line or short paragraph of typing | Use the placeholder as the label, or type under 16 px |

## Use it in a page

| File | Holds |
| --- | --- |
| `tokens.css` | Every value, named by its job |
| `components.css` | The fourteen parts. Every class starts with `ck-` |
| `kit.mjs` | `kitCss()` for a page's styles, `TOKENS` for the values, and a function for each part |
| `icons/` | The browser and app icons |

- Put `kitCss({ parts })` in the page, then the page's own layout. Set `box-sizing: border-box` on every element.
- A page that must be one file passes `mark: markDataUri()`. A page with variables of its own passes `scope`.
- Another repository imports `kit.mjs` from a checkout of this one when it builds.
- **`site/check.mjs` fails the build** when any page writes its own colour or font, a text pair is under 4.5 to 1, a photo is missing from the table above, or a page names a file that does not exist.
- To add a value or a part, change this folder first and say so in the pull request. A new control ships with all of its states.
