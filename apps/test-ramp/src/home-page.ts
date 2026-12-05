import { STYLE } from './request-page.ts';

const esc = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

export function homePage(origin: string): string {
  const prompt = `Read ${origin}/agents.txt and set up a Crow Vault budget for yourself. Ask me what you need first.`;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Crow Vault</title><style>${STYLE}
.prompt{font-family:ui-monospace,Menlo,monospace;font-size:14px;line-height:1.5;background:var(--band);border:1px solid var(--line);border-radius:12px;padding:14px;margin:4px 0 0;white-space:pre-wrap;word-break:break-word}
ol{margin:0;padding-left:20px;color:var(--ink2)}ol li{margin:8px 0}
</style></head><body><main>
<header><div class="brand">Crow</div><div class="pill">Test network only</div></header>
<section>
<div style="font-size:13px;font-weight:600;letter-spacing:.02em;color:var(--ink2);margin-bottom:6px">Crow Vault</div>
<h1>Start with your AI agent</h1>
<p>Crow Vault holds money for your AI agents, and they spend only within the limits you approve. Your agent sets it up and you approve. Use an agent that can run code, such as Claude Code or Codex.</p>
<h2>Paste this into your agent</h2>
<div class="prompt" id="prompt">${esc(prompt)}</div>
<button class="go" id="copy">Copy</button>
</section>
<section>
<h2>What happens next</h2>
<ol>
<li>Your agent asks you a few questions: its budget, its limits and how long it lasts.</li>
<li>It sends you a link and a five-word code, such as "brave otter paints golden lanterns".</li>
<li>You open the link, check the code and approve with Face ID or Touch ID.</li>
</ol>
<p style="margin:16px 0 0">Already have a code? <a href="/a">Enter it here</a>.</p>
</section>
<p style="font-size:14px;text-align:center">Test dollars on a test network. No real money moves.</p>
</main><script>
document.getElementById('copy').onclick=async()=>{const b=document.getElementById('copy');try{await navigator.clipboard.writeText(document.getElementById('prompt').textContent);b.textContent='Copied'}catch{b.textContent='Select the text above and copy it'}setTimeout(()=>{b.textContent='Copy'},2500)};
</script></body></html>`;
}
