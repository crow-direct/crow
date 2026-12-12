import { button, sectionHead } from '../../../site/brand/kit.mjs';
import { HEADER, STYLE } from './page-kit.ts';
import { ORIGIN_SLOT } from './pages.ts';

export const HOME_PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Crow Vault</title><style>${STYLE}
.ck-head{margin:var(--space-4) 0 var(--space-6)}
.prompt{padding:var(--space-4);border-radius:var(--radius-field);corner-shape:squircle;background:var(--band);font:var(--size-small)/var(--lead-small) var(--mono);letter-spacing:0;white-space:pre-wrap}
ol{color:var(--ink-2)}ol li{margin:var(--space-2) 0}
</style></head><body>${HEADER}<main>
${sectionHead({ eyebrow: 'Crow Vault', title: 'Start with your AI agent', lede: 'Crow Vault holds money for your AI agents, and they spend only within the limits you approve. Your agent sets it up and you approve. Use an agent that can run code, such as Claude Code or Codex.' })}
<section>
<h2>Paste this into your agent</h2>
<div class="prompt" id="prompt">Read ${ORIGIN_SLOT}/agents.txt and set up a Crow Vault budget for yourself. Ask me what you need first.</div>
${button({ label: 'Copy', attrs: 'id="copy"' })}
</section>
<section>
<h2>What happens next</h2>
<ol>
<li>Your agent asks you a few questions: its budget, its limits and how long it lasts.</li>
<li>It sends you a link and a five-word code, such as "brave otter paints golden lanterns".</li>
<li>You open the link, check the code and approve with Face ID or Touch ID.</li>
</ol>
<p style="margin:var(--space-4) 0 0">Already have a code? <a href="/a">Enter it here</a>.</p>
</section>
<p class="note mid">Test dollars on a test network. No real money moves.</p>
</main><script>
document.getElementById('copy').onclick=async()=>{const b=document.getElementById('copy');try{await navigator.clipboard.writeText(document.getElementById('prompt').textContent);b.textContent='Copied'}catch{b.textContent='Select the text above and copy it'}setTimeout(()=>{b.textContent='Copy'},2500)};
</script></body></html>`;
