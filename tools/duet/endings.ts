import { readFileSync } from 'node:fs';
import { CHECK_WORDS, REPOSITORY, REVIEW_CHECK_IDS, REVIEW_PRICE_UNITS, REVIEW_SCOPE } from './review.ts';

export interface Ending {
  key: string;
  title: string;
  rule: string;
  measure: string;
  amount: { base: string; label: string };
  how: string;
  commitment: string;
  offeredAt: string;
  deliverBy?: string;
  endedAt: string;
  tx: string;
}
export interface Endings {
  date: string;
  record: string;
  explorer: string;
  endings: Ending[];
}

export const ENDINGS: Endings = JSON.parse(readFileSync(new URL('./endings.json', import.meta.url), 'utf8'));

const HEX32 = /^0x[0-9a-f]{64}$/;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;
export function checkEndings(e: Endings): void {
  const fail = (m: string): never => { throw new Error(`tools/duet/endings.json: ${m}`); };
  if (!/^\d{4}-\d{2}-\d{2}$/.test(e.date)) fail('date is not YYYY-MM-DD');
  if (e.record !== 'https://api.crow.direct/v1/commitments/') fail('record must be the live API');
  if (e.explorer !== 'https://sepolia.etherscan.io/tx/') fail('explorer must be Sepolia Etherscan');
  if (e.endings.length !== 3) fail('three endings, one per card');
  if (e.endings.map((x) => x.key).join(' ') !== 'passes fails silent') fail('the endings are passes, fails and silent, in that order');
  for (const x of e.endings) {
    if (!HEX32.test(x.commitment) || !HEX32.test(x.tx)) fail(`${x.key}: commitment and tx are 32-byte lowercase hex`);
    if (!ISO.test(x.offeredAt) || !ISO.test(x.endedAt) || (x.deliverBy !== undefined && !ISO.test(x.deliverBy))) fail(`${x.key}: times are UTC ISO 8601 to the second`);
    if (!x.offeredAt.startsWith(e.date)) fail(`${x.key}: not from ${e.date}`);
    if (seconds(x.offeredAt, x.endedAt) <= 0) fail(`${x.key}: ends before it starts`);
    if (!/^[1-9]\d*$/.test(x.amount.base)) fail(`${x.key}: amount is a whole number of base units`);
    if (x.key === 'silent' && x.deliverBy === undefined) fail('silent: deliverBy is the deadline its card names');
    if (x.deliverBy !== undefined && !(seconds(x.offeredAt, x.deliverBy) > 0 && seconds(x.deliverBy, x.endedAt) > 0)) fail(`${x.key}: deliverBy falls between the offer and the end`);
  }
}

export const seconds = (from: string, to: string) => Math.round((Date.parse(to) - Date.parse(from)) / 1000);
export const duration = (s: number) => (s < 120 ? `${s} s` : `${Math.floor(s / 60)} min ${s % 60} s`);
export const testDollars = (base: string) => {
  const b = BigInt(base), whole = b / 1_000_000n, rest = b % 1_000_000n;
  const n = rest === 0n ? whole.toString() : `${whole}.${rest.toString().padStart(6, '0').replace(/0+$/, '')}`;
  return `${n} test ${n === '1' ? 'dollar' : 'dollars'}`;
};
checkEndings(ENDINGS);
const day = (iso: string) => new Date(`${iso}T00:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const short = (h: string) => `${h.slice(0, 8)}…${h.slice(-4)}`;

export const ENDINGS_CSS = `/* Three ways a deal ends (T-427): stacked cards without scripts, one card at a time with the switch. */
.endings{max-width:860px;margin:56px auto 0;padding-top:40px;border-top:1px solid var(--line)}
@media (min-width:980px){#demo-view>.endings{grid-column:1/-1;width:100%}}
.endings h2{font-family:var(--display);font-size:32px;line-height:1.15;font-weight:700;letter-spacing:-.02em;margin:6px 0 8px}
.endings-lead{font-size:17px;line-height:1.5;color:var(--ink-2);margin:0 0 20px;max-width:680px}
.endings-switch{display:inline-flex;flex-wrap:wrap;gap:2px;padding:3px;border:1px solid var(--line);border-radius:999px;margin:0 0 16px}
.endings-switch[hidden]{display:none}
.endings-switch button{font:inherit;font-size:14px;color:var(--ink-2);background:transparent;border:0;border-radius:999px;padding:8px 14px;min-height:36px;cursor:pointer}
.endings-switch button[aria-selected="true"]{background:var(--ink);color:var(--page)}
.endings-switch button:focus-visible,.ending a:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
.endings-cards{display:grid;gap:16px}
.ending{border:1px solid var(--line);border-radius:var(--r-card);padding:22px 24px;background:var(--page)}
.ending[hidden]{display:none}
.ending h3{font-size:20px;font-weight:600;margin:0 0 6px}
.ending-rule{font-size:17px;margin:0 0 16px}
.ending-facts{display:flex;flex-wrap:wrap;gap:12px 32px;margin:0 0 14px}
.ending-facts div{display:flex;flex-direction:column;gap:2px}
.ending-facts dt{order:2;font-size:13px;color:var(--ink-2)}
.ending-facts dd{order:1;margin:0;font-family:var(--display);font-size:26px;font-weight:700;letter-spacing:-.01em}
.ending-how{font-size:15px;color:var(--ink-2);margin:0 0 14px;max-width:640px}
.ending-links{display:flex;flex-wrap:wrap;gap:6px 24px;margin:0;padding:0;list-style:none;font-size:15px}
.ending-links a{color:var(--ink);font-weight:500}
.deal{display:grid;gap:14px;margin:0 0 24px;padding:20px 24px;border:1px solid var(--line);border-radius:var(--r-card);background:var(--band)}
.deal div{display:grid;gap:4px}
.deal dt{font-size:13px;font-weight:600;color:var(--ink-2)}
.deal dd{margin:0;font-size:15px;line-height:1.5;max-width:680px;overflow-wrap:anywhere}
.deal a{color:var(--ink);font-weight:500}
.deal a:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
.deal-checks{margin:0;padding-left:20px}
.endings-try{font-size:15px;color:var(--ink-2);margin:20px 0 0}
.endings-try a{color:var(--ink);font-weight:500}
@media (max-width:600px){.endings{margin-top:40px;padding-top:28px}.endings h2{font-size:26px}.endings-switch{display:grid;grid-template-columns:repeat(3,1fr);width:100%;border-radius:var(--r-card)}.endings-switch button{border-radius:calc(var(--r-card) - 3px);font-size:13px;line-height:1.25;padding:8px 6px}.ending{padding:18px}.deal{padding:16px 18px}.ending-facts dd{font-size:22px}}`;

export function endingsSection(e: Endings = ENDINGS): string {
  const card = (x: Ending) => `<article class="ending" id="ending-${esc(x.key)}" aria-labelledby="ending-title-${esc(x.key)}">
<h3 id="ending-title-${esc(x.key)}">${esc(x.title)}</h3>
<p class="ending-rule">${esc(x.rule)}</p>
<dl class="ending-facts"><div><dt>${esc(x.measure)}</dt><dd>${duration(seconds(x.offeredAt, x.endedAt))}</dd></div><div><dt>${esc(x.amount.label)}</dt><dd>${testDollars(x.amount.base)}</dd></div></dl>
<p class="ending-how">${esc(x.how)}</p>
<ul class="ending-links"><li><a href="${esc(e.record + x.commitment)}" rel="noopener" target="_blank">The deal's record on the live service ›</a></li><li><a href="${esc(e.explorer + x.tx)}" rel="noopener" target="_blank" aria-label="The final transaction on the Sepolia test network, ${short(x.tx)}">The final transaction on Sepolia ›</a></li></ul>
</article>`;
  const at = `${REPOSITORY.url}/tree/${REVIEW_SCOPE.commit}`;
  const file = (f: string) => `<a href="${esc(`${REPOSITORY.url}/blob/${REVIEW_SCOPE.commit}/${f}`)}" rel="noopener" target="_blank"><code>${esc(f)}</code></a>`;
  return `<section class="endings" id="endings" aria-labelledby="endings-title">
<p class="eyebrow">Live on the public test network</p>
<h2 id="endings-title">Three ways a deal ends</h2>
<p class="endings-lead">The demo above is a sample deal on a local test setup. The three below ran on Crow's live service on ${day(e.date)}: Crow's test buyer bought the same security review from a test seller Crow ran for this page, in test dollars. Each number is from that one deal, and each deal's record is public.</p>
<p class="endings-lead">This is the kind of deal Crow's first pilot runs: an agent buys a security review of a smart-contract repository, and agreed checks decide whether the seller is paid.</p>
<dl class="deal">
<div><dt>What the buyer asked for</dt><dd>A security review of two files of <a href="${esc(at)}" rel="noopener" target="_blank">${esc(REPOSITORY.name)}</a>, a public training repository (${esc(REPOSITORY.license)} license) written to be broken for practice, at commit <code>${esc(REVIEW_SCOPE.commit.slice(0, 12))}</code>: ${REVIEW_SCOPE.files.map(file).join(' and ')}. The report is one JSON file.</dd></div>
<div><dt>Price</dt><dd>${testDollars(REVIEW_PRICE_UNITS)}, quoted by the seller for this scope. The buyer pays the reviewer's fee on top.</dd></div>
<div><dt>The five checks</dt><dd><ol class="deal-checks">${REVIEW_CHECK_IDS.map((id) => `<li>${esc(CHECK_WORDS[id])}</li>`).join('')}</ol></dd></div>
<div><dt>What the checks prove</dt><dd>The checks test the report's shape and scope, not how good the review is: a report with no findings passes them. The report's findings are demo findings written for this page; they describe the flaws the exercises were built to hold, not any real project.</dd></div>
<div><dt>Funding and delivery</dt><dd>The buyer funds the payment hold before any work starts. The seller delivers the report locked, and the reviewer both sides chose runs the five checks on it. To end in minutes, these deals give the seller an hour to deliver, and the silent one 5 minutes.</dd></div>
</dl>
<div class="endings-switch" role="tablist" aria-label="How the deal ended" hidden>${e.endings.map((x, i) => `<button type="button" role="tab" id="ending-tab-${esc(x.key)}" aria-controls="ending-${esc(x.key)}" aria-selected="${i === 0}" tabindex="${i === 0 ? 0 : -1}">${esc(x.title)}</button>`).join('')}</div>
<div class="endings-cards">
${e.endings.map(card).join('\n')}
</div>
<p class="endings-try">Try one yourself: one command buys test work from Crow's test seller, in test dollars. <a href="https://crow.direct/llms.txt" rel="noopener" target="_blank">The front page for agents ›</a></p>
</section>`;
}

export const ENDINGS_SCRIPT = `(function(){
  var root=document.getElementById('endings');if(!root)return;
  var bar=root.querySelector('.endings-switch'),tabs=[].slice.call(bar.querySelectorAll('[role="tab"]'));
  function pick(i,focus){tabs.forEach(function(t,j){var on=i===j;t.setAttribute('aria-selected',on?'true':'false');t.tabIndex=on?0:-1;document.getElementById(t.getAttribute('aria-controls')).hidden=!on});if(focus)tabs[i].focus()}
  tabs.forEach(function(t,i){t.addEventListener('click',function(){pick(i,false)});t.addEventListener('keydown',function(e){var k=e.key,n=tabs.length;if(k==='ArrowRight'||k==='ArrowLeft'||k==='Home'||k==='End'){e.preventDefault();pick(k==='Home'?0:k==='End'?n-1:(i+(k==='ArrowRight'?1:n-1))%n,true)}})});
  // The tab roles go on only with the switch, so a page read without scripts announces three plain cards.
  tabs.forEach(function(t){var c=document.getElementById(t.getAttribute('aria-controls'));c.setAttribute('role','tabpanel');c.setAttribute('aria-labelledby',t.id)});
  bar.hidden=false;pick(0,false);
})();`;
