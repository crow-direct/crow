const STYLE = `
:root{--page:#fbfaf7;--ink:#26282b;--muted:#6b6e73;--line:#e4e1da;--flare:#c8553d}
*{box-sizing:border-box}body{margin:0;background:var(--page);color:var(--ink);font:16px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif}
main{max-width:420px;margin:48px auto;padding:0 16px}h1{font-size:24px;margin:0 0 4px}p{color:var(--muted);margin:0 0 24px}
.note{font-size:13px;border:1px solid var(--line);border-radius:8px;padding:8px 12px;margin-bottom:24px}
.amounts{display:grid;grid-template-columns:repeat(4,1fr);gap:8px;margin-bottom:12px}
.amounts button{padding:12px 0;border:1px solid var(--line);border-radius:10px;background:#fff;font:inherit;cursor:pointer}
.amounts button[aria-pressed=true]{border-color:var(--ink);font-weight:600}
label{display:block;font-size:13px;color:var(--muted);margin:12px 0 4px}
input{width:100%;padding:12px;border:1px solid var(--line);border-radius:10px;font:inherit;background:#fff}
.go{width:100%;margin-top:24px;padding:14px;border:0;border-radius:10px;background:var(--flare);color:#fff;font:inherit;font-weight:600;cursor:pointer}
.go:disabled{opacity:.5;cursor:default}.err{color:var(--flare);font-size:14px;min-height:20px;margin-top:8px}
.big{font-size:40px;font-weight:600;margin:8px 0}a{color:var(--ink)}
`;

const SHELL = (title: string, body: string, script: string): string =>
  `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title><style>${STYLE}</style></head><body><main>${body}</main><script>${script}</script></body></html>`;

export const ADD_FUNDS_PAGE = SHELL(
  'Add funds',
  `<h1>Add funds</h1><p>Top up your Crow Vault. Your agents spend from it within the limits you set. Don't have a vault yet? <a href="/demo">Create one</a>.</p>
<div class="note">Test network only. Pay with test card 4242 4242 4242 4242, any future date, any CVC.</div>
<div class="amounts" role="group" aria-label="Amount"><button data-usd="25">$25</button><button data-usd="100">$100</button><button data-usd="500">$500</button><button data-usd="2500">$2,500</button></div>
<label for="usd">Amount in USD</label><input id="usd" inputmode="numeric" placeholder="Other amount">
<label for="vault">Vault</label><input id="vault" placeholder="0x…" autocomplete="off" spellcheck="false">
<button class="go" id="go">Continue to payment</button><div class="err" id="err"></div>`,
  `const q=new URLSearchParams(location.search),usd=document.getElementById('usd'),vault=document.getElementById('vault'),go=document.getElementById('go'),err=document.getElementById('err');
if(/^0x[0-9a-fA-F]{40}$/.test(q.get('vault')||''))vault.value=q.get('vault');
document.querySelectorAll('.amounts button').forEach(b=>b.onclick=()=>{usd.value=b.dataset.usd;document.querySelectorAll('.amounts button').forEach(x=>x.setAttribute('aria-pressed',x===b))});
go.onclick=async()=>{err.textContent='';go.disabled=true;try{const r=await fetch('/checkout',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({vault:vault.value.trim(),usd:usd.value.trim().replace(/[$,]/g,'')})});const j=await r.json();if(!r.ok)throw new Error(j.detail);location.href=j.url}catch(e){err.textContent=e.message;go.disabled=false}};`,
);

export const FUNDED_PAGE = SHELL(
  'Funds added',
  `<h1 id="title">Payment received</h1><p id="sub">Adding the funds to your vault. This takes about a minute on the test network.</p>
<div class="big" id="amount"></div><p id="detail"></p><a href="/">Add more funds</a>`,
  `const id=new URLSearchParams(location.search).get('session')||'',$=x=>document.getElementById(x);
const poll=async()=>{if(!/^cs_test_[A-Za-z0-9]+$/.test(id)){$('sub').textContent='No payment to show.';return}
const r=await fetch('/checkout/'+id);if(r.ok){const j=await r.json();$('amount').textContent=j.usd;
if(j.state==='minted'){$('title').textContent='Funds added';$('sub').textContent='Available in your vault now.';const a=document.createElement('a');a.href=j.receipt;a.textContent='View the receipt on the network';$('detail').replaceChildren(a);return}
if(j.state==='failed'){$('title').textContent='Funds not added yet';$('sub').textContent='Your payment went through. The deposit will be retried; nothing is lost.';return}}
setTimeout(poll,3000)};poll();`,
);
