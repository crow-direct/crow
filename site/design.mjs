import { readFileSync } from 'node:fs';
import { drawerScript } from './brand/drawer.ts';
import { CARDS, cardTags, footerHtml } from './brand/footer.ts';
import { button, card, COMPONENTS_CSS, disclosure, headerBar, icon, iconLinks, kitCss, listRows, notice, pill, sectionHead, TOKENS } from './brand/kit.mjs';

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const SOURCES = {
  bringhurst: ['Bringhurst, adapted by Richard Rutter', 'http://webtypography.net/toc/'],
  measure: ['Bringhurst on line length', 'http://webtypography.net/2.1.2'],
  inter: ['Rasmus Andersson, Inter', 'https://d.rsms.me/inter-website/v3/dynmetrics'],
  rauno: ['Rauno Freiberg', 'https://interfaces.rauno.me/'],
  details: ['Freiberg, Invisible Details', 'https://rauno.me/craft/interaction-design'],
  emil: ['Emil Kowalski', 'https://emilkowal.ski/ui/great-animations'],
  skills: ['Kowalski’s standards', 'https://github.com/emilkowalski/skills'],
  shadcn: ['shadcn/ui theming', 'https://ui.shadcn.com/docs/theming'],
  base: ['Base UI styling', 'https://base-ui.com/react/handbook/styling'],
  vercel: ['Vercel guidelines', 'https://github.com/vercel-labs/web-interface-guidelines'],
};

const PRINCIPLE_SOURCES = [['bringhurst', 'inter'], ['measure'], ['rauno'], ['shadcn'], ['vercel'], ['vercel'], ['skills', 'base'], ['emil', 'skills'], ['details', 'skills'], ['rauno', 'vercel']];
const GUIDE = readFileSync(new URL('./brand/README.md', import.meta.url), 'utf8');
export const PRINCIPLES = [...GUIDE.matchAll(/^\d+\. \*\*(.+?)\.\*\* (.+)$/gm)].map(([, title, text], i) => [title, text, PRINCIPLE_SOURCES[i]]);

const SIZES = [
  ['hero', 'Headline', 'Machine Economy'],
  ['display', 'Section', 'Expand your platform'],
  ['title', 'Title', 'Vault, Hold, Envelope'],
  ['lede', 'Lead', 'An agent-first API and protocol framework.'],
  ['body', 'Body', 'The payment is held, and the work is checked against the contract before it moves.'],
  ['small', 'Control and detail', 'From Halden Security, due Friday 17:00'],
  ['note', 'Label and code', 'Payment secured'],
];
const PAIRS = [
  ['page', 'ink', 'The page'],
  ['card', 'ink', 'Cards and fields'],
  ['band', 'ink-2', 'Quiet panels, second-level text'],
  ['band', 'ink-3', 'Labels and details'],
  ['ink', 'page', 'The one action'],
  ['paid-wash', 'paid', 'A good result'],
  ['warn-wash', 'warn', 'A problem'],
];
const PHOTOS = [
  ['machined-aluminium-gearbox-housing', 'A machined metal part on a plain background'],
  ['refrigerated-truck-alpine-motorway', 'A truck on a mountain road'],
  ['pipetting-robot-microplate-lab', 'A laboratory machine filling a sample plate'],
  ['wind-turbine-inspection-drone', 'A drone beside a wind turbine'],
];
const SUBJECT_ROWS = /## Where the look comes from[\s\S]*?\| --- \| --- \| --- \|\n([\s\S]*?)\n\n/.exec(GUIDE)?.[1].split('\n') ?? [];
export const SUBJECTS = SUBJECT_ROWS.map((row) => row.split('|').slice(1, 4).map((cell) => cell.trim()));
const LOCK = '<svg viewBox="0 0 120 120" aria-hidden="true"><circle class="lock-disc" cx="60" cy="60" r="30"/><circle class="lock-band" cx="60" cy="60" r="41" pathLength="100"/><circle class="lock-rim" cx="60" cy="60" r="54" pathLength="120"/></svg>';
const subjectPictures = (base) => ['<b>Held</b>', `<img src="${base}img/crow-from-noise-stage-2.webp" alt="" loading="lazy">`, '<i></i>', `<img src="${base}img/winter-sun-through-fog.webp" alt="" loading="lazy">`, '', '<span class="ck-mark"></span>', `<img src="${base}img/wind-turbine-inspection-drone.webp" alt="" loading="lazy">`, LOCK];
const NOISE = [['stage-1', 'Noise, with a crow barely visible in it'], ['stage-2', 'The crow half formed'], ['stage-3', 'The crow, clear']];
const STEPS = [['hood', 'Hood'], ['ink', 'Ink'], ['indigo', 'Indigo'], ['slate', 'Slate'], ['haze', 'Haze'], ['groove', 'Groove'], ['frost', 'Frost']];
const FEATHERS = [['wing', 'Wing'], ['tail', 'Tail'], ['primaries', 'Primaries'], ['flight-grey', 'Flight grey'], ['rump', 'Rump'], ['mantle', 'Mantle'], ['pale-back', 'Pale back']];
const SUN = [['first-light', 'First light', 'On a dark ground'], ['afterglow', 'Afterglow', 'A dot on white'], ['afterglow-line', 'Afterglow line', 'A line on white']];
const tones = (list) => `<ul class="tones">${list.map(([n, label]) => `<li><i class="tone-${n}"></i><b>${esc(label)}</b><code>${TOKENS[n]}</code></li>`).join('')}</ul>`;
const LINES = [['hair', 'Dividers and card edges'], ['line', 'Fields and outlined buttons'], ['edge', 'A field’s edge on hover'], ['ink', 'The focus ring']];
const CORNERS = ['control', 'box', 'card'];
const RADII = ['small', 'field', 'box', 'card'];
const SPACES = Array.from({ length: 10 }, (_, i) => `space-${i + 1}`);
const MOTION = [['ease-out', 'time-enter', 'Appear'], ['ease-sheet', 'time-sheet', 'Phone sheet'], ['ease-move', 'time-sheet', 'Move across']];

const channel = (v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
const luminance = (hex) => [0.2126, 0.7152, 0.0722].reduce((sum, w, i) => sum + w * channel(parseInt(hex.slice(1 + i * 2, 3 + i * 2), 16) / 255), 0);
export function contrast(a, b) {
  const [hi, lo] = [luminance(TOKENS[a]), luminance(TOKENS[b])].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}
export const PAIRS_CHECKED = [...PAIRS.map(([a, b]) => [a, b]), ['band', 'ink'], ['page', 'ink-2'], ['page', 'ink-3'], ['night', 'on-photo'], ['card', 'ink-2'], ['card', 'ink-3'], ['page', 'paid'], ['page', 'warn'], ['ink', 'first-light'], ['ink', 'groove'], ['page', 'afterglow-line']];

const CURVE = /clip-path: (shape\(from 0 var\(--r\)[^;]*);/.exec(COMPONENTS_CSS)[1];

const STATES = { hover: ':hover', pressed: ':active', focus: ':focus-visible', typing: ':focus' };
export function stillCss(css = COMPONENTS_CSS) {
  const flat = css.replace(/\/\*[\s\S]*?\*\//g, '').replace(/@media \(hover: hover\) and \(pointer: fine\) \{ ([^{}]*\{[^{}]*\}) \}/g, '$1');
  const rules = [...flat.matchAll(/(^|\n)([^@{}\n][^{}\n]*)\{([^{}]*)\}/g)].flatMap(([, , selectors, body]) =>
    Object.entries(STATES).flatMap(([name, pseudo]) => {
      const hit = selectors.split(',').map((s) => s.trim()).filter((s) => new RegExp(`${pseudo}(?![\\w-])`).test(s));
      return hit.length ? [`${hit.map((s) => s.replace(new RegExp(`${pseudo}(?![\\w-])`), `[data-state=${name}]`)).join(', ')} {${body}}`] : [];
    }));
  return rules.join('\n');
}

const still = (html, state) => html.replace(/^<(\w+)/, `<$1${state === 'rest' ? '' : ` data-state="${state}"`}${/^<(?:button|input|a)/.test(html) ? ' tabindex="-1"' : ''}`);
const FIELD = '<input class="ck-field" type="email" aria-label="Example" placeholder="you@company.com">';
const ICON_BUTTON = `<button class="ck-icon-btn" type="button" aria-label="Example">${icon('close')}</button>`;
const CONTROLS = [
  ['Button', (s) => still(button({ label: s === 'loading' ? 'Sending…' : 'Send', attrs: s === 'disabled' ? 'disabled' : s === 'loading' ? 'aria-busy="true"' : '' }), s), ['rest', 'hover', 'pressed', 'focus', 'disabled', 'loading']],
  ['Outlined button', (s) => still(button({ label: 'Read more', variant: 'outlined' }), s), ['rest', 'hover', 'pressed', 'focus']],
  ['Icon button', (s) => still(ICON_BUTTON, s), ['rest', 'hover', 'pressed', 'focus']],
  ['Header sign', (s) => still(`<a class="ck-nav ck-fold">${icon('robot')}<span class="ck-fold-text">Agent docs</span></a>`, s), ['rest', 'hover', 'pressed', 'focus']],
  ['Link', (s) => still('<a class="ck-nav">Agent docs</a>', s), ['rest', 'hover', 'pressed', 'focus']],
  ['Field', (s) => still(s === 'invalid' ? FIELD.replace('type=', 'aria-invalid="true" type=') : FIELD, s), ['rest', 'hover', 'typing', 'invalid']],
];

export const DESIGN_CSS = kitCss() + `/* the design page (site/design.mjs): the kit, drawn with itself */
* { box-sizing: border-box; }
html { -webkit-text-size-adjust: 100%; text-size-adjust: 100%; }
body { margin: 0; background: var(--page); color: var(--ink); font: var(--size-body)/1.5 var(--font); letter-spacing: var(--track-body); -webkit-font-smoothing: antialiased; }
a { color: inherit; }
a:focus-visible, button:focus-visible { outline: 2px solid var(--ink); outline-offset: 2px; }
code { font: var(--size-note)/var(--lead-note) var(--mono); letter-spacing: 0; color: var(--ink-2); }
main { max-width: var(--width); margin: 0 auto; padding: var(--space-8) var(--gutter) var(--space-10); }
main section { margin-top: var(--space-9); }
h2 { margin: 0; font-size: var(--size-title); line-height: var(--lead-title); letter-spacing: var(--track-title); font-weight: var(--weight-strong); }
h2 + p { margin: var(--space-2) 0 var(--space-6); max-width: 38em; color: var(--ink-2); }
main ul, main ol { margin: 0; padding: 0; list-style: none; }
.principles { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); column-gap: var(--space-7); counter-reset: n; }
.principles li { counter-increment: n; position: relative; padding: var(--space-5) 0 var(--space-6) var(--space-7); border-top: var(--hairline) solid var(--hair); }
.principles li::before { content: counter(n); position: absolute; left: 0; font-size: var(--size-lede); line-height: var(--lead-lede); color: var(--ink-3); font-variant-numeric: tabular-nums; }
.principles h3 { margin: 0; font-size: var(--size-lede); line-height: var(--lead-lede); letter-spacing: var(--track-lede); font-weight: var(--weight-strong); }
.principles p { margin: var(--space-2) 0 0; color: var(--ink-2); text-wrap: pretty; }
.principles .from { font-size: var(--size-note); line-height: var(--lead-note); color: var(--ink-3); }
.name { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-5); padding: var(--space-8) var(--space-6); border: var(--hairline) solid var(--hair); border-radius: var(--radius-card); corner-shape: squircle; background: var(--card); }
.name .ck-mark { width: 140px; height: 84px; }
.name img { display: block; height: 56px; width: auto; }
.photos { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: var(--space-4); }
.photos img { display: block; width: 100%; aspect-ratio: 4 / 3; object-fit: cover; border-radius: var(--radius-box); corner-shape: squircle; }
.subjects { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: var(--space-7) var(--space-4); }
.subject { display: grid; place-items: center; overflow: hidden; aspect-ratio: 4 / 3; margin-bottom: var(--space-3); border-radius: var(--radius-box); corner-shape: squircle; background: var(--band); }
.s-4 img { object-position: 78% 50%; }
.subject img { display: block; width: 100%; height: 100%; object-fit: cover; }
.subject .ck-mark { width: 52%; height: auto; aspect-ratio: 5 / 3; }
.s-1 { place-items: end start; background: var(--ink); color: var(--page); }
.s-1 b { margin: 0 0 -8px 12px; font-size: var(--size-hero); line-height: .9; letter-spacing: var(--track-hero); font-weight: var(--weight-strong); }
.s-3 i { --r: 48px; width: 96px; height: 96px; border-radius: 48px; background: var(--ink); }
@supports (clip-path: shape(from 0 0, line to 0 0)) { .s-3 i { border-radius: 0; clip-path: ${CURVE}; } }
.s-5 { background: linear-gradient(to top, var(--page), transparent 85%), url(/img/hooded-crows-flying-blue-sky.webp) 60% 40% / cover; border: var(--hairline) solid var(--hair); }
.s-8 svg { height: 70%; fill: none; }
.lock-disc { fill: var(--page); } .lock-band { stroke: var(--groove); stroke-width: 12; stroke-dasharray: 88 12; } .lock-rim { stroke: var(--edge); stroke-width: 5; stroke-dasharray: .5 1.5; }
.subjects h3 { margin: 0; font-size: var(--size-body); line-height: var(--lead-body); font-weight: var(--weight-strong); }
.subjects p { margin: 2px 0 0; font-size: var(--size-small); line-height: var(--lead-small); color: var(--ink-2); text-wrap: pretty; }
.subjects .from { margin-top: var(--space-1); color: var(--ink-3); }
.tones { display: grid; grid-template-columns: repeat(7, minmax(0, 1fr)); gap: var(--space-3); }
.tones i { display: block; height: 96px; margin-bottom: var(--space-3); border-radius: var(--radius-box); corner-shape: squircle; }
.tones b, .tones code, .sun b, .sun span, .sun code { display: block; }
.tones b, .sun b { font-size: var(--size-small); line-height: var(--lead-small); font-weight: var(--weight-strong); }
${[...STEPS, ...FEATHERS].map(([n]) => `.tone-${n} { background: var(--${n}); }`).join('\n')}
.group { margin: var(--space-6) 0 var(--space-4); font-size: var(--size-body); line-height: var(--lead-body); font-weight: var(--weight-strong); }
.sun img { display: block; width: 100%; aspect-ratio: 3 / 1; object-fit: cover; border-radius: var(--radius-card); corner-shape: squircle; }
.sun ul { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: var(--space-4); margin-top: var(--space-4); }
.sun li { display: flex; align-items: center; gap: var(--space-4); min-height: 112px; padding: var(--space-4) var(--space-5); border: var(--hairline) solid var(--hair); border-radius: var(--radius-box); corner-shape: squircle; }
.sun span { font-size: var(--size-small); line-height: var(--lead-small); color: var(--ink-2); }
.sun i { flex: none; width: 12px; height: 12px; border-radius: 50%; background: var(--afterglow); }
.sun .sun-first-light { border-color: transparent; background: var(--ink); color: var(--page); } .sun .sun-first-light i { background: var(--first-light); } .sun .sun-first-light span, .sun .sun-first-light code { color: var(--groove); }
.sun .sun-afterglow-line i { width: 32px; height: 3px; border-radius: 0; background: var(--afterglow-line); }
.noise { grid-template-columns: repeat(3, minmax(0, 1fr)); }
.noise img { aspect-ratio: 16 / 9; }
.type li { display: grid; grid-template-columns: 200px minmax(0, 1fr); gap: var(--space-5); align-items: baseline; padding: var(--space-5) 0; border-top: var(--hairline) solid var(--hair); }
.type div { display: grid; font-size: var(--size-small); line-height: var(--lead-small); }
.type b { font-weight: var(--weight-strong); }
.type p { margin: 0; overflow-wrap: anywhere; }
${SIZES.map(([n]) => `.t-${n} { font-size: min(var(--size-${n}), 11vw); line-height: ${(parseInt(TOKENS[`lead-${n}`], 10) / parseInt(TOKENS[`size-${n}`], 10)).toFixed(3)}; letter-spacing: ${TOKENS[`track-${n}`] ? `var(--track-${n})` : '0'}; font-weight: ${['hero', 'display', 'title'].includes(n) ? 'var(--weight-strong)' : '400'}; }`).join('\n')}
.pairs { display: grid; grid-template-columns: repeat(7, minmax(0, 1fr)); gap: var(--space-4); }
.pairs b, .pairs code, .lines code, .lines span { display: block; }
.pairs b { min-height: 40px; margin: var(--space-3) 0 var(--space-1); font-size: var(--size-small); line-height: var(--lead-small); font-weight: var(--weight-strong); }
.swatch { display: flex; flex-direction: column; justify-content: space-between; height: 148px; padding: var(--space-4); border: var(--hairline) solid var(--hair); border-radius: var(--radius-box); corner-shape: squircle; font-size: var(--size-title); line-height: var(--lead-title); }
.swatch span:last-child { font-size: var(--size-note); line-height: var(--lead-note); }
${PAIRS.map(([a, b]) => `.on-${a} { background: var(--${a}); color: var(--${b}); }`).join('\n')}
.lines { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: var(--space-4); margin-top: var(--space-6); }
.lines li { padding-top: var(--space-3); font-size: var(--size-small); line-height: var(--lead-small); }
${LINES.map(([n]) => `.line-${n} { border-top: ${n === 'ink' ? '2px' : 'var(--hairline)'} solid var(--${n}); }`).join('\n')}
.two { display: grid; grid-template-columns: minmax(0, 7fr) minmax(0, 5fr); gap: var(--space-8); }
.radii { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: var(--space-4); }
.radii + .radii { margin-top: var(--space-5); }
.radii i[class^=c-] { border: 0; background: var(--ink); corner-shape: round; }
${CORNERS.map((n) => `.c-${n} { --r: var(--corner-${n}); border-radius: var(--r); }`).join('\n')}
@supports (clip-path: shape(from 0 0, line to 0 0)) { .radii i[class^=c-] { border-radius: 0; clip-path: ${CURVE}; } }
.radii i { display: block; aspect-ratio: 1; margin-bottom: var(--space-3); border: var(--hairline) solid var(--ink); background: var(--card); corner-shape: squircle; }
${RADII.map((n) => `.r-${n} { border-radius: var(--radius-${n}); }`).join('\n')}
.spaces li { display: flex; align-items: center; gap: var(--space-3); margin-bottom: var(--space-2); }
.spaces i { height: 12px; background: var(--ink); }
${SPACES.map((n) => `.w-${n} { width: var(--${n}); }`).join('\n')}
.motion { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: var(--space-4); }
.motion button { display: block; width: 100%; height: 96px; padding: 0 20px; border: 0; border-radius: var(--radius-box); corner-shape: squircle; background: var(--band); cursor: pointer; }
.motion i { display: block; width: 28px; height: 28px; border-radius: 50%; background: var(--ink); }
.motion b, .motion code { display: block; }
.motion b { margin: var(--space-3) 0 var(--space-1); font-size: var(--size-small); font-weight: var(--weight-strong); }
${MOTION.map(([e, t]) => `.m-${e} { transition: transform var(--${t}) var(--${e}); }`).join('\n')}
.states { width: 100%; border-collapse: collapse; table-layout: fixed; }
.states tr { border-top: var(--hairline) solid var(--hair); }
.states th { width: 14%; text-align: left; font-size: var(--size-small); font-weight: 400; color: var(--ink-2); }
.states td { height: 116px; padding: 0 6px; text-align: center; }
.states td > * { pointer-events: none; }
.states small { display: block; margin-top: 10px; font-size: var(--size-note); line-height: var(--lead-note); color: var(--ink-3); }
.states .ck-field { max-width: 170px; min-height: 48px; padding: 0 12px; font-size: var(--size-small); }
.states .ck-btn { padding: 0 var(--space-4); }
.parts { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: var(--space-6) var(--space-7); align-items: start; }
.pills { display: flex; gap: var(--space-2); }
${stillCss()}
@media (max-width: 820px) {
  main section { margin-top: var(--space-8); }
  .principles, .two, .parts, .motion { grid-template-columns: minmax(0, 1fr); }
  .type li { grid-template-columns: minmax(0, 1fr); gap: var(--space-2); }
  .pairs, .lines, .photos { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .subjects { grid-template-columns: repeat(2, minmax(0, 1fr)); gap: var(--space-6) var(--space-4); } .s-1 b { margin-bottom: -4px; font-size: var(--size-display); }
  .noise, .sun ul { grid-template-columns: minmax(0, 1fr); }
  .tones { grid-template-columns: repeat(4, minmax(0, 1fr)); } .tones i { height: 64px; }
  .sun img { aspect-ratio: 4 / 3; object-position: 78% 50%; }
  .states, .states tbody { display: block; } .states tr { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); padding: var(--space-4) 0; } .states th { grid-column: 1 / -1; width: auto; } .states td { display: grid; place-items: center; align-content: center; height: 104px; padding: 0 4px; } .states td:empty { display: none; }
}
@media (prefers-reduced-motion: reduce) { .motion i { transition: none; } }
`;

const row = ([name, draw, states]) => `<tr><th scope="row">${esc(name)}</th>${states.map((s) => `<td>${draw(s)}<small>${s[0].toUpperCase()}${s.slice(1)}</small></td>`).join('')}${'<td></td>'.repeat(6 - states.length)}</tr>`;

export function designPage({ site = 'https://crow.direct/', base = '/' } = {}) {
  return `<!doctype html>
<!-- For AI agents: Crow's guide for agents is ${site}llms.txt. This page documents the look of Crow's pages. -->
<html lang="en">
<head>
<meta charset="utf-8">
<link rel="alternate" type="text/plain" title="Agent docs (llms.txt)" href="${base}llms.txt">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(CARDS.design.title)}</title>
${cardTags({ site, ...CARDS.design })}
<link rel="canonical" href="${site}${CARDS.design.path}">
${iconLinks({ base })}
<link rel="stylesheet" href="${base}design.css">
</head>
<body>
${headerBar({ home: base, links: [[`${base}llms.txt`, 'Agent docs', 'robot']] })}
<main>
${sectionHead({ title: 'Crow design', lede: 'The current look of everything Crow makes. Ten principles, and the name, type, colours, photographs and controls that follow from them.' })}
<section><h2>Name</h2><p>The crow in flight, then “Crow” in D-DIN Bold. Both are drawings, so no page retypes the name in another face. The crow’s head is the icon: it goes in browser tabs and app icons, where the wings would blur.</p>
<div class="name" role="img" aria-label="Crow’s mark, a crow in flight, beside the name Crow"><span class="ck-mark"></span><img src="${base}crow-word.svg" alt=""></div></section>
<section><h2>Principles</h2><p>What we took from the people who do this best, with a link to each source.</p>
<ol class="principles">${PRINCIPLES.map(([title, text, from]) => `<li><h3>${esc(title)}</h3><p>${esc(text)}</p><p class="from">${from.map((k) => `<a href="${SOURCES[k][1]}">${esc(SOURCES[k][0])}</a>`).join(', ')}</p></li>`).join('\n')}</ol></section>
<section><h2>Where the look comes from</h2><p>Eight subjects. A new picture or layout starts from one of them.</p>
<ul class="subjects">${SUBJECTS.map(([name, brings, today], i) => `<li><div class="subject s-${i + 1}">${subjectPictures(base)[i]}</div><h3>${esc(name)}</h3><p>${esc(brings)}.</p><p class="from">${esc(today)}</p></li>`).join('\n')}</ul></section>
<section><h2>Type</h2><p>ABC Areal in two weights and seven sizes. The two numbers are the size and the line height in pixels.</p>
<ul class="type">${SIZES.map(([n, label, sample]) => `<li><div><b>${esc(label)}</b><span>${parseInt(TOKENS[`size-${n}`], 10)} / ${parseInt(TOKENS[`lead-${n}`], 10)}</span><code>--size-${n}</code></div><p class="t-${n}">${esc(sample)}</p></li>`).join('\n')}</ul></section>
<section><h2>Colour</h2><p>Each background with the text that sits on it, and the contrast between them.</p>
<ul class="pairs">${PAIRS.map(([a, b, label]) => `<li><div class="swatch on-${a}"><span>Aa</span><span>${contrast(a, b).toFixed(1)} : 1</span></div><b>${esc(label)}</b><code>--${a}</code><code>--${b}</code></li>`).join('\n')}</ul>
<ul class="lines">${LINES.map(([n, label]) => `<li class="line-${n}"><code>--${n}</code><span>${esc(label)}</span></li>`).join('\n')}</ul></section>
<section><h2>More colours</h2><p>For pictures, drawings and charts. They never colour a page’s text, a control or a state.</p>
<h3 class="group">Blue-grey steps</h3>${tones(STEPS)}
<h3 class="group">The crow’s feathers</h3>${tones(FEATHERS)}</section>
<section><h2>The winter sun</h2><p>One small warm point in a cool view: a dot, a short rule, or the one line that matters. Never text, a button or a payment state.</p>
<div class="sun"><img src="${base}img/winter-sun-through-fog.webp" alt="A low winter sun behind bare trees in fog" loading="lazy">
<ul>${SUN.map(([n, label, use]) => `<li class="sun-${n}"><i></i><div><b>${esc(label)}</b><span>${esc(use)}</span><code>${TOKENS[n]}</code></div></li>`).join('')}</ul></div></section>
<section><h2>Photographs</h2><p>A machine at work in its place, in natural colour and daylight, with one side left quiet. Never a person, readable text or a logo.</p>
<ul class="photos">${PHOTOS.map(([n, alt]) => `<li><img src="${base}img/${n}.webp" alt="${esc(alt)}" loading="lazy"></li>`).join('')}</ul></section>
<section><h2>The crow from noise</h2><p>Our crow, drawn through real diffusion noise. It shows sealed work becoming readable: sealed, opening, open.</p>
<ul class="photos noise">${NOISE.map(([n, alt]) => `<li><img src="${base}img/crow-from-noise-${n}.webp" alt="${esc(alt)}" loading="lazy"></li>`).join('')}</ul></section>
<section class="two"><div><h2>Corners</h2><p>Buttons, notices and cards take one drawn curve. Fields, photographs and panels take a squircle. A browser that cannot draw them shows round corners.</p><ul class="radii">${CORNERS.map((n) => `<li><i class="c-${n}"></i><code>--corner-${n}</code></li>`).join('')}</ul><ul class="radii">${RADII.map((n) => `<li><i class="r-${n}"></i><code>--radius-${n}</code></li>`).join('')}</ul></div>
<div><h2>Space</h2><p>Ten steps on a 4 px grid.</p><ul class="spaces">${SPACES.map((n) => `<li><i class="w-${n}"></i><code>--${n} ${TOKENS[n]}</code></li>`).join('')}</ul></div></section>
<section><h2>Motion</h2><p>Press one to play it.</p><ul class="motion">${MOTION.map(([e, t, label]) => `<li><button type="button" aria-label="Play: ${esc(label)}"><i class="m-${e}"></i></button><b>${esc(label)}, ${esc(TOKENS[t])}</b><code>--${e}</code><code>--${t}</code></li>`).join('')}</ul></section>
<section><h2>States</h2><p>Each control, held still in every state it can be in.</p><table class="states"><tbody>${CONTROLS.map(row).join('\n')}</tbody></table></section>
<section><h2>Parts</h2><p>The pieces every page is built from.</p><div class="parts">
<div class="pills">${pill({ label: 'Test network only' })}${pill({ label: 'Released', tone: 'paid' })}${pill({ label: 'Refused', tone: 'warn' })}</div>
${notice({ title: 'One thing to know', text: 'A notice says the one thing a reader needs before going on.' })}
${card({ title: 'Agent docs', line: 'One short guide, one API.', href: `${base}llms.txt` })}
${disclosure({ summary: 'A question most readers skip', bodyHtml: '<p>Its answer, kept out of the way until someone asks.</p>' })}
${listRows([{ title: 'Trust', href: `${base}trust`, line: 'Money, keys and data' }, { title: 'Status', href: `${base}status`, line: 'What answers right now' }])}
</div></section>
</main>
${footerHtml({ base })}
<script>
document.querySelectorAll('.motion button').forEach(function (b) {
  var on = false;
  b.addEventListener('click', function () { on = !on; b.firstElementChild.style.transform = on ? 'translateX(' + (b.clientWidth - 68) + 'px)' : ''; });
});
${drawerScript()}
</script>
</body>
</html>
`;
}
