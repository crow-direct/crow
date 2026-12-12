import { readFileSync } from 'node:fs';
import { drawerScript } from './drawer.ts';
import { kitCss } from './brand/kit.mjs';

const read = (f) => readFileSync(new URL(f, import.meta.url), 'utf8');
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

export const HEADLINE = ['Verifiable Infrastructure', 'for the Machine Economy'];
export const LEDE = 'Crow is an agent-first API and protocol framework for autonomous commerce.';

export const USES = [
  ['Agentic Procurement', 'Your platform sources and awards the work. The payment is held until the delivery passes the contract’s checks, then moves at once. Nobody has to chase an approval.'],
  ['Autonomous Spend Management', 'Give each machine its own budget, with caps per purchase, per day and in total, and a list of approved sellers. The limits are enforced where the money is held, so a machine can’t spend past them or change them.'],
  ['Outcome-Based Billing', 'Charge for results without grading your own work. The contract defines the outcome, and a judge both sides chose decides whether it happened. Customers pay for what was delivered and can see why.'],
  ['Machine Marketplaces', 'Let companies trade the first time they meet. The buyer’s money is held before the seller starts, and the work stays sealed to the buyer until it’s paid for, so neither side has to go first.'],
  ['Autonomous Supply Chains', 'Connect sourcing, production, transformation and delivery across companies. Every handoff is its own contract: each part, batch or dataset is paid for only when it meets the agreed spec.'],
  ['Robotic Services', 'Pay for field work on the evidence. The robot’s recording is checked against the contract, such as whether it passed through every agreed point with no gaps, before its operator is paid.'],
];
export const SOLUTIONS = [
  ['Vault', 'Give every machine a budget it can’t exceed. Set caps per purchase, per day and in total, and choose which sellers it may pay. The limits are checked in the same transaction that commits the money.', 'vault.txt'],
  ['Hold', 'Lock the payment once both sides have signed. Neither side can take it alone, and nobody holds an admin key. A missed delivery deadline returns the money.', 'llms.txt'],
  ['Envelope', 'Deliver work that stays sealed until it’s paid for. It’s encrypted before it leaves the seller, opened by the judge to check it, and unlocked for the buyer in the same transaction that pays.', 'ref/http-seller.txt'],
  ['Judge', 'Check work against the signed terms and nothing else. Automatic checks run first, then a panel of AI models from different makers when the contract asks for one. Both sides choose the judge.', 'ref/checks.txt'],
  ['Traces', 'Keep a record that holds up later. Every step is signed by whoever took it, and either side can check the whole history offline, without asking Crow.', 'ref/after-funding.txt'],
];

const ARROW = '<svg viewBox="0 0 20 20" aria-hidden="true"><path d="M4 10h12M11 5l5 5-5 5"/></svg>';

export const homeMain = ({ base, live }) => `<main class="page" id="main">
<section class="hero">
<a class="ck-pill live" href="${base}legal">${esc(live)}</a>
<h1>${HEADLINE.map((l) => `<span>${esc(l)}</span>`).join(' ')}</h1>
<p class="lede">${esc(LEDE)}</p>
<form class="signup" id="join-form" method="dialog" novalidate data-join>
<input class="ck-field" id="join-email" type="email" autocomplete="email" spellcheck="false" placeholder="Contact our team" aria-label="Work email">
<button class="go" type="submit" aria-label="Contact Crow" aria-haspopup="dialog">${ARROW}</button>
</form>
</section>
<section class="demo" id="demo" aria-label="Four markets on a purchasing platform, and the Crow calls that carry them"></section>
<section class="part" aria-labelledby="build">
<p class="ck-eyebrow">Build on Crow</p>
<h2 id="build">Expand your platform’s services with Crow</h2>
<div class="hub" id="hub"><ul class="uses">
${USES.map(([h, p]) => `<li><h3>${esc(h)}</h3><p>${esc(p)}</p></li>`).join('\n')}
</ul></div>
</section>
<section class="part solutions" aria-labelledby="solutions">
<p class="ck-eyebrow">Crow Solutions</p>
<h2 id="solutions">Unlock agent markets with Crow’s commercial mechanics</h2>
<div class="track" id="track">
${SOLUTIONS.map(([h, p, doc]) => `<div class="slide"><div><h3 class="sr">${esc(h)}</h3><p>${esc(p)}</p><a class="docs" href="${base}${doc}">Agent docs <code>${esc(doc.split('/').pop())}</code></a></div></div>`).join('\n')}
</div>
</section>
</main>`;

export const HOME_LAYOUT = read('./home-layout.css');
export const HOME_CLIENT = read('./home-client.js');
export const HOME_CSS = kitCss({ parts: ['bar', 'button', 'iconbutton', 'field', 'pill', 'head', 'row', 'footer', 'dialog'] }) + HOME_LAYOUT;
export const HOME_JS = HOME_CLIENT + drawerScript();
