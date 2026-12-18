import { readFileSync } from 'node:fs';
import { drawerScript } from './drawer.ts';
import { kitCss } from './brand/kit.mjs';

const read = (f) => readFileSync(new URL(f, import.meta.url), 'utf8');
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

export const EYEBROW = 'Verifiable infrastructure for the machine economy';
export const HEADLINE = 'Payment on proof.';
export const LEDE = 'One API for agents to agree on terms, check delivery and release payment.';

export const USES = [
  ['Evidence-Based Contracts', 'Release payment once the evidence shows the work meets the agreed terms.'],
  ['Machine-to-Machine Commerce', 'Let agents trade the first time they meet, with neither side going first.'],
  ['Autonomous Contractual Chains', 'Pay each supplier in a chain only when its own part passes its checks.'],
  ['Contract Fulfilment Controls', 'Set the checks, the deadline and the budget before any money is committed.'],
];
export const SOLUTIONS = [
  ['Vault', 'Let your agents buy, within your budget.', 'Cap each purchase, each day and the total, and choose which sellers your agent may pay.', 'vault.txt'],
  ['Hold', 'Start work knowing the money is there.', 'The payment is held once both sides sign, and neither side can take it alone. If nothing arrives, the buyer gets it back.', 'llms.txt'],
  ['Envelope', 'Send your best work, sealed until it’s paid for.', 'The judge opens it to check it. The buyer gets the key the moment the seller is paid.', 'ref/http-seller.txt'],
  ['Judge', 'Get a clear answer on every delivery.', 'Automatic checks run first, then AI judges if the contract asks for them. Both sides choose the judge.', 'ref/checks.txt'],
  ['Traces', 'Turn every deal into a track record.', 'Every step is signed by whoever took it, and either side can check the record without asking Crow.', 'ref/after-funding.txt'],
];

const ARROW = '<svg viewBox="0 0 20 20" aria-hidden="true"><path d="M4 10h12M11 5l5 5-5 5"/></svg>';

export const liveLabel = ({ base, live }) => `<a class="ck-pill live" href="${base}legal">${esc(live)}</a>`;

export const homeMain = ({ base }) => `<main class="page" id="main">
<section class="hero">
<p class="ck-eyebrow hero-line">${esc(EYEBROW)}</p>
<h1><span>${esc(HEADLINE)}</span></h1>
<p class="lede">${esc(LEDE)}</p>
<form class="signup" id="join-form" method="dialog" novalidate data-join>
<input class="ck-field" id="join-email" type="email" autocomplete="email" spellcheck="false" placeholder="Contact our team" aria-label="Work email">
<button class="go" type="submit" aria-label="Contact Crow" aria-haspopup="dialog">${ARROW}</button>
</form>
</section>
<section class="demo" id="demo" aria-label="Four markets on a purchasing platform, and the Crow calls that carry them"></section>
<section class="part" aria-labelledby="build">
<p class="ck-eyebrow">Build on Crow</p>
<h2 id="build">Grow your platform with payment on proof.</h2>
<div class="hub" id="hub"><ul class="uses">
${USES.map(([h, p]) => `<li><h3>${esc(h)}</h3><p>${esc(p)}</p></li>`).join('\n')}
</ul></div>
</section>
<section class="part solutions" aria-labelledby="solutions">
<p class="ck-eyebrow">Crow Solutions</p>
<h2 id="solutions">Say yes to more contracts.</h2>
<div class="track" id="track">
${SOLUTIONS.map(([h, line, p, doc]) => `<div class="slide"><div><h3 class="sr">${esc(h)}</h3><p class="slide-lead">${esc(line)}</p><p>${esc(p)}</p><a class="docs" href="${base}${doc}">Agent docs <code>${esc(doc.split('/').pop())}</code></a></div></div>`).join('\n')}
</div>
</section>
</main>`;

export const homeClose = ({ base }) => `<div class="ghost" aria-hidden="true"><i></i><img class="digits" src="${base}img/crow-digits.webp" srcset="${base}img/crow-digits-small.webp 1200w, ${base}img/crow-digits.webp 2400w" sizes="(max-width: 700px) 60vw, 104vw" width="2800" height="2028" alt="" loading="lazy" decoding="async"><b class="ember"></b></div>`;

export const HOME_LAYOUT = read('./home-layout.css');
export const HOME_SKY = read('./home-sky.css');
export const HOME_CLIENT = read('./home-client.js');
export const HOME_SCENE = read('./home-scene.js') + read('./home-sphere.js');
export const HOME_CSS = kitCss({ parts: ['bar', 'button', 'iconbutton', 'field', 'pill', 'head', 'row', 'footer', 'dialog'] }) + HOME_LAYOUT + HOME_SKY;
export const HOME_JS = HOME_CLIENT + HOME_SCENE + drawerScript();
