import { readFileSync } from 'node:fs';
import { drawerScript } from './drawer.ts';
import { kitCss } from './brand/kit.mjs';

const read = (f) => readFileSync(new URL(f, import.meta.url), 'utf8');
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

export const EYEBROW = 'Verifiable infrastructure for the machine economy';
export const HEADLINE = 'Payment on proof.';
export const LEDE = 'One API for agents to agree on terms, check delivery and release payment.';

export const CLOSE = 'Let the machines finish the deal.';

const ARROW = '<svg viewBox="0 0 20 20" aria-hidden="true"><path d="M4 10h12M11 5l5 5-5 5"/></svg>';

export const liveLabel = ({ base, live }) => `<a class="ck-pill live" href="${base}legal">${esc(live)}</a>`;

export const homeMain = () => `<main class="page" id="main">
<section class="hero">
<p class="ck-eyebrow hero-line">${esc(EYEBROW)}</p>
<h1><span>${esc(HEADLINE)}</span></h1>
<p class="lede">${esc(LEDE)}</p>
<form class="signup" id="join-form" method="dialog" novalidate data-join>
<input class="ck-field" id="join-email" type="email" autocomplete="email" spellcheck="false" placeholder="Contact our team" aria-label="Email">
<button class="go" type="submit" aria-label="Contact Crow" aria-haspopup="dialog">${ARROW}</button>
</form>
</section>
<section class="sky" aria-labelledby="close"><h2 class="close-title" id="close">${esc(CLOSE)}</h2></section>
</main>`;

export const homeClose = ({ base }) => `<div class="ghost" aria-hidden="true"><i></i><img class="digits" src="${base}img/crow-digits.webp" srcset="${base}img/crow-digits-small.webp 1200w, ${base}img/crow-digits.webp 2400w" sizes="(max-width: 700px) 60vw, 104vw" width="2800" height="2028" alt="" loading="lazy" decoding="async"><b class="ember"></b></div>`;

export const HOME_LAYOUT = read('./home-layout.css');
export const HOME_SKY = read('./home-sky.css');
export const HOME_SCENE = read('./home-scene.js');
export const HOME_CSS = kitCss({ parts: ['bar', 'button', 'iconbutton', 'field', 'pill', 'head', 'row', 'footer', 'dialog'] }) + HOME_LAYOUT + HOME_SKY;
export const HOME_JS = HOME_SCENE + drawerScript();
