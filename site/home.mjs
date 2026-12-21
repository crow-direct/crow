import { readFileSync } from 'node:fs';
import { drawerScript } from './drawer.ts';
import { kitCss } from './brand/kit.mjs';

const read = (f) => readFileSync(new URL(f, import.meta.url), 'utf8');
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

export const EYEBROW = 'Verifiable infrastructure for the machine economy';
export const HEADLINE = 'Contracts for machines.';
export const LEDE = 'One API for agents to agree terms, check delivery, and pay on proof.';

export const CLOSE = 'Let the machines finish the deal.';

export const ASK = 'Tell me how crow.direct can help our business.';
export const ASK_WHOM = 'Ask Claude, Codex, or your preferred AI assistant about Crow today.';

const COPY = '<svg class="ck-icon" viewBox="0 0 20 20" aria-hidden="true"><g class="sheets"><rect x="7" y="7" width="9.5" height="9.5" rx="2"/><path d="M13 4.5v-.2A1.8 1.8 0 0 0 11.2 2.5H4.8A1.8 1.8 0 0 0 3 4.3v6.4a1.8 1.8 0 0 0 1.8 1.8H5"/></g><path class="tick" d="M4 10.5l4 4 8-9"/></svg>';

export const liveLabel = ({ base, live }) => `<a class="ck-pill live ck-fold" href="${base}legal"><i class="light" aria-hidden="true"></i><span class="ck-fold-text">${esc(live)}</span></a>`;

export const homeMain = () => `<main class="page" id="main">
<section class="hero">
<p class="ck-eyebrow hero-line">${esc(EYEBROW)}</p>
<h1><span>${esc(HEADLINE)}</span></h1>
<p class="lede">${esc(LEDE)}</p>
<div class="ask">
<button class="ask-line" id="ask-copy" type="button" aria-label="Copy the question: ${esc(ASK)}"><span class="ask-mark" aria-hidden="true">›</span><span class="ask-text" id="ask-text">${esc(ASK)}</span>${COPY}</button>
<p class="ask-with" id="ask-with" role="status">${esc(ASK_WHOM)}</p>
</div>
</section>
<section class="sky" aria-labelledby="close"><h2 class="close-title" id="close">${esc(CLOSE)}</h2></section>
</main>`;

export const homeClose = ({ base }) => `<div class="ghost" aria-hidden="true"><i></i><img class="digits" src="${base}img/crow-digits.webp" srcset="${base}img/crow-digits-small.webp 1200w, ${base}img/crow-digits.webp 2400w" sizes="(max-width: 700px) 60vw, 104vw" width="2800" height="2028" alt="" loading="lazy" decoding="async"><b class="ember"></b></div>`;

export const HOME_LAYOUT = read('./home-layout.css');
export const HOME_SKY = read('./home-sky.css');
export const HOME_SCENE = read('./home-scene.js') + read('./home-crow.js');
export const HOME_CSS = kitCss({ parts: ['bar', 'button', 'iconbutton', 'field', 'pill', 'head', 'row', 'footer', 'dialog'] }) + HOME_LAYOUT + HOME_SKY;
export const HOME_JS = HOME_SCENE + drawerScript();
