const STYLE = `
:root{--page:#fdfcf9;--band:#f6f3ec;--ink:#2a2a2c;--ink2:#5d5d60;--ink3:#85837e;--line:#d6d0c4;--hair:#e6e0d5;--paid:#1d6b45;--paidwash:#e2eee4;--warn:#b0233c;--warnwash:#f7e1e4;--accent:#d63d00}
*{box-sizing:border-box}body{margin:0;background:var(--page);color:var(--ink);font:16px/1.5 -apple-system,BlinkMacSystemFont,"SF Pro Text","Helvetica Neue",Arial,sans-serif}
main{max-width:600px;margin:32px auto 64px;padding:0 16px}header{display:flex;justify-content:space-between;align-items:baseline;gap:12px;flex-wrap:wrap;margin-bottom:24px}
.brand{font-size:22px;font-weight:600}.pill{font-size:13px;color:var(--ink2);border:1px solid var(--line);border-radius:999px;padding:4px 12px}
section{background:#fff;border:1px solid var(--hair);border-radius:18px;padding:24px;margin-bottom:16px}section.off{opacity:.45;pointer-events:none}
h1{margin:0 0 8px;font-size:28px}h2{margin:0 0 8px;font-size:20px}p{margin:0 0 16px;color:var(--ink2)}ul{margin:0;padding-left:20px}li{margin:6px 0}
button{font:inherit;cursor:pointer;border-radius:12px;padding:13px 16px;border:1px solid var(--line);background:#fff;color:var(--ink)}
button.go{width:100%;margin-top:20px;border:0;background:var(--accent);color:var(--page);font-weight:600}button:disabled{opacity:.5;cursor:default}
.warn{background:var(--warnwash);color:var(--warn);border-radius:12px;padding:12px 14px;margin-top:16px;font-size:15px}.warn li{margin:4px 0}
.done{color:var(--paid);font-weight:600;margin-top:12px}.err{color:var(--warn);font-size:14px;margin-top:8px}
.sheet{border:1px solid var(--line);border-radius:12px;padding:16px;margin-top:16px;background:var(--band)}
.key{font-family:ui-monospace,Menlo,monospace;font-size:13px;word-break:break-all;background:var(--band);border-radius:10px;padding:12px;margin:8px 0}
.bar{height:14px;border-radius:999px;background:var(--hair);overflow:hidden;margin:10px 0 6px}.bar span{display:block;height:100%;background:var(--paid);border-radius:999px;transition:width .6s}
.stats{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px;margin-top:12px}.stat{background:var(--band);border-radius:12px;padding:12px 14px;font-size:13px;color:var(--ink2)}.stat b{display:block;font-size:22px;color:var(--ink)}
a{color:var(--ink)}
.asks{display:flex;flex-direction:column;gap:8px}.asks button{text-align:left;padding:11px 14px;font-size:15px}
`;

const SCRIPT = `
const $=id=>document.getElementById(id);
const b64u=buf=>btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\\+/g,'-').replace(/\\//g,'_').replace(/=+$/,'');
const fromB64u=s=>Uint8Array.from(atob(s.replace(/-/g,'+').replace(/_/g,'/')),c=>c.charCodeAt(0));
const hexBytes=h=>Uint8Array.from(h.slice(2).match(/../g),x=>parseInt(x,16));
const load=()=>{try{return JSON.parse(localStorage.getItem('crow-request')||'{}')}catch{return{}}};
const save=s=>{try{localStorage.setItem('crow-request',JSON.stringify(s))}catch{}};
let S=load();
async function post(path,body){const r=await fetch(path,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});const j=await r.json();if(!r.ok)throw new Error(j.detail||'Request failed');return j}
function line(el,text,cls){const d=document.createElement('div');d.textContent=text;if(cls)d.className=cls;el.appendChild(d);return d}
function link(el,href,text){const a=document.createElement('a');a.href=href;a.target='_blank';a.rel='noopener';a.textContent=text;el.appendChild(a)}
function list(el,items){const ul=document.createElement('ul');items.forEach(t=>{const li=document.createElement('li');li.textContent=t;ul.appendChild(li)});el.appendChild(ul)}
function countdown(out,secs){return new Promise(res=>{const row=document.createElement('div');row.className='sheet';row.style.display='flex';row.style.justifyContent='space-between';row.style.alignItems='center';const t=document.createElement('span');const u=document.createElement('button');u.textContent='Undo';u.style.padding='8px 14px';row.append(t,u);out.appendChild(row);let n=secs;const tick=()=>{t.textContent='Approved. Sending in '+n+'…'};tick();const iv=setInterval(()=>{n--;if(n<=0){clearInterval(iv);row.remove();res(true)}else tick()},1000);u.onclick=()=>{clearInterval(iv);row.remove();res(false)}})}
function dollars(n){return '$'+String(n).replace(/\\B(?=(\\d{3})+(?!\\d))/g,',')}
const TITLES={setup:'Set up your Crow Vault',status:'Your Crow Vault',fund:'Add money to your vault',withdraw:'Withdraw to your bank',limits:"Change your agent's budget",pause:'Pause your agent',resume:'Resume your agent'};
const BUTTONS={setup:'Create passkey and approve',fund:'Continue to Stripe',withdraw:'Approve withdrawal with your passkey',limits:'Approve with your passkey',pause:'Pause now with your passkey',resume:'Resume with your passkey'};
let C=null;
const PATH=location.pathname;
const CODE=(PATH.match(/^\\/a\\/([a-z-]{7,60})$/)||[])[1]||null;
const ENTRY=PATH==='/a'||PATH==='/a/';
const SRC=CODE?{code:CODE}:{query:location.search.slice(1)};
function minutesLeft(t){return Math.max(0,Math.round((t*1000-Date.now())/60000))}

async function status(){
  const vault=(C&&C.vault)||S.vault;const grant=(C&&C.grant)||S.grant;if(!vault)return;
  $('status').classList.remove('off');$('ask').classList.remove('off');
  try{
    if(grant){const r=await fetch('/r/status/'+vault+'/'+grant);const j=await r.json();if(!r.ok)return;
      $('bal').textContent=j.balance;$('left').textContent=j.left+' of '+j.total;$('barfill').style.width=Math.max(0,Math.min(100,j.percentLeft))+'%';$('budgetrow').style.display='';
      $('budgetnote').textContent=j.closed?'This budget is closed.':j.paused?'Paused: your agent cannot buy until you resume it.':'Your agent can spend '+j.left+' more, within the limits you approved.'}
    else{$('budgetrow').style.display='none';const r=await fetch('/demo/balance/'+vault);const j=await r.json();$('bal').textContent=j.usd}
  }catch{}
}

function entry(){
  $('title').textContent='Enter your code';$('intro').textContent='Type the sentence your agent gave you, for example "brave otter paints lanterns". Typing it here yourself is the safest way to know you are on the real Crow page.';
  $('summary').textContent='';const i=document.createElement('input');i.id='codein';i.placeholder='four words';i.autocomplete='off';i.spellcheck=false;i.style.cssText='width:100%;padding:14px;border:1px solid var(--line);border-radius:12px;font:inherit;font-size:20px';$('summary').appendChild(i);
  $('go').textContent='Continue';$('go').disabled=false;$('notme').style.display='none';
  $('go').onclick=()=>{const w=i.value.toLowerCase().split(/[^a-z]+/).filter(Boolean);if(w.length!==4){line($('out'),'Enter all four words.','err');return}location.href='/a/'+w.join('-')};
  i.addEventListener('keydown',e=>{if(e.key==='Enter')$('go').click()});
}

async function start(){
  if(ENTRY){entry();return}
  const q=new URLSearchParams(location.search);
  if(q.get('session')||q.get('resume')){status();poll(q.get('session'));$('req').classList.add('off');$('title').textContent='Adding money to your vault';return}
  try{
    C=await post('/r/check',SRC);
    if(C.handshake){const h=$('handshake');h.style.display='';$('hs-sentence').textContent='“'+C.handshake.sentence+'”';$('hs-agent').textContent='Requested and signed by agent '+C.handshake.agent.slice(0,6)+'…'+C.handshake.agent.slice(-4)+' · expires in '+minutesLeft(C.handshake.expiresAt)+' min'}
    if(C.look&&C.look.greet){$('greet').textContent=C.look.greet;$('greet').style.display=''}
    if(C.look&&C.look.accent)document.documentElement.style.setProperty('--accent','#'+C.look.accent),document.documentElement.style.setProperty('--paid','#'+C.look.accent);
    $('title').textContent=C.action==='setup'?'Approve a budget for '+(C.request.agentName&&C.request.agentName!=='Procurement agent'?C.request.agentName:'your agent'):TITLES[C.action];
    if(C.action==='setup')$('intro').textContent='Your agent asked for this. Check it, then approve once with Face ID or Touch ID. Nothing happens without you.';
    $('summary').textContent='';list($('summary'),C.summary);
    if(C.warnings.length){const w=document.createElement('div');w.className='warn';line(w,'Check before you approve:');list(w,C.warnings);$('summary').appendChild(w)}
    if(C.action==='status'){$('go').style.display='none';$('intro').textContent='What your vault holds and what your agent may spend.'}
    else{$('go').textContent=BUTTONS[C.action];$('go').disabled=false}
    if(C.action!=='setup')status();
  }catch(e){$('summary').textContent='';line($('summary'),'This link is not valid: '+e.message+' Ask your agent for a new one.','err')}
}

async function signAndSend(prepared,secs,out,btn){
  const sheet=document.createElement('div');sheet.className='sheet';line(sheet,'Confirm with your passkey');list(sheet,prepared.display);out.appendChild(sheet);
  btn.textContent='Waiting for your passkey…';
  const allow=S.credentialId?[{type:'public-key',id:fromB64u(S.credentialId)}]:[];
  const a=await navigator.credentials.get({publicKey:{challenge:hexBytes(prepared.hash),allowCredentials:allow,userVerification:'preferred',timeout:60000}});
  if(!(await countdown(out,secs)))return null;
  btn.textContent='Sending to the network…';
  return post('/demo/submit',{hash:prepared.hash,vault:prepared.vault,code:CODE||undefined,authenticatorData:b64u(a.response.authenticatorData),clientDataJSON:b64u(a.response.clientDataJSON),signature:b64u(a.response.signature)});
}

$('go').onclick=async()=>{
  const btn=$('go'),out=$('out');out.textContent='';btn.disabled=true;const idle=BUTTONS[C.action];
  try{
    if(C.action==='fund'){btn.textContent='Opening Stripe…';const r=await post('/checkout',{vault:C.vault,usd:C.usd,back:'r',code:CODE||undefined});S.vault=C.vault;if(C.grant)S.grant=C.grant;save(S);location.href=r.url;return}
    if(C.action==='setup'){
      btn.textContent='Create your passkey…';
      const cred=await navigator.credentials.create({publicKey:{rp:{name:'Crow (test network)'},user:{id:crypto.getRandomValues(new Uint8Array(16)),name:C.request.org||'Crow Vault',displayName:C.request.org||'Crow Vault'},challenge:crypto.getRandomValues(new Uint8Array(32)),pubKeyCredParams:[{type:'public-key',alg:-7}],authenticatorSelection:{residentKey:'required',userVerification:'preferred'},timeout:60000}});
      const spki=cred.response.getPublicKey&&cred.response.getPublicKey();
      if(!spki)throw new Error('This browser did not return the passkey. Try Chrome or Safari.');
      S={credentialId:b64u(cred.rawId)};save(S);
      btn.textContent='Preparing…';
      const p=await post('/r/prepare',{publicKey:b64u(spki),...SRC});
      const r=await signAndSend(p,3,out,btn);
      if(!r){line(out,'Cancelled. Nothing was sent.');btn.disabled=false;btn.textContent=idle;return}
      S.vault=r.vault;S.grant=r.grantId;save(S);C.vault=r.vault;C.grant=r.grantId;
      btn.textContent='Approved';const d=line(out,'Vault ready. ','done');link(d,r.receipt,'Receipt on the network');
      const f=document.createElement('button');f.className='go';f.textContent='Add '+dollars(C.request.fund)+' by bank or card';f.onclick=async()=>{f.disabled=true;f.textContent='Opening Stripe…';try{const x=await post('/checkout',{vault:S.vault,usd:C.request.fund,back:'r'});location.href=x.url}catch(e){line(out,e.message,'err');f.disabled=false}};out.appendChild(f);
      status();return;
    }
    btn.textContent='Preparing…';
    const p=await post('/r/prepare-action',SRC);
    const r=await signAndSend(p,C.action==='withdraw'?5:3,out,btn);
    if(!r){line(out,'Cancelled. Nothing was sent.');btn.disabled=false;btn.textContent=idle;return}
    btn.textContent='Done';const d=line(out,'Approved and sent. ','done');link(d,r.receipt,'Receipt on the network');if(r.payout)line(out,r.payout);
    status();
  }catch(e){line(out,e.message,'err');btn.disabled=false;btn.textContent=idle}
};

async function poll(session){if(!session||!/^cs_test_[A-Za-z0-9]+$/.test(session))return;const out=$('fundout');try{const r=await fetch('/checkout/'+session);if(r.ok){const j=await r.json();out.textContent='';
  if(j.state==='minted'){$('title').textContent='Money added';const d=line(out,j.usd+' added to your vault. ','done');link(d,j.receipt,'Receipt on the network');status();return}
  if(j.state==='pending')line(out,'Payment on its way from your bank. In test mode this takes a few seconds to a few minutes.');
  if(j.state==='minting')line(out,'Adding '+j.usd+' to your vault…');
  if(j.state==='failed'){line(out,j.error||'The deposit failed.','err');return}}else{out.textContent='Waiting for Stripe to confirm the payment…'}}catch{}setTimeout(poll,3000,session)}
document.querySelectorAll('[data-copy]').forEach(b=>b.onclick=async()=>{try{await navigator.clipboard.writeText(b.dataset.copy);const t=b.textContent;b.textContent='Copied';setTimeout(()=>b.textContent=t,1200)}catch{}});
$('notme').onclick=async()=>{
  $('go').disabled=true;$('notme').style.display='none';const p=$('notmepanel');p.style.display='';
  if(CODE){try{await post('/a/'+CODE+'/cancel',{})}catch{}$('notmestate').textContent='This request is cancelled. Nothing changed.'}else{$('notmestate').textContent='Nothing changed. Close this page.'}
};
start();
`;

export const REQUEST_PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Crow Vault setup</title><style>${STYLE}</style></head><body><main>
<header><div class="brand">Crow</div><div class="pill">Test network only</div></header>

<section id="req"><div id="greet" style="display:none;font-size:15px;color:var(--ink2);margin-bottom:6px"></div><h1 id="title">Your Crow Vault</h1><p id="intro">Your agent prepared this request. Check it, then approve with Face ID, Touch ID or a security key. Nothing happens without your passkey.</p>
<div id="handshake" style="display:none;border:2px solid var(--ink);border-radius:14px;padding:16px;margin:0 0 16px"><div style="font-size:13px;color:var(--ink2)">Does this match the sentence your agent showed you?</div><div id="hs-sentence" style="font-size:26px;font-weight:600;margin:6px 0"></div><div id="hs-agent" style="font-size:13px;color:var(--ink2)"></div></div>
<div id="summary">Reading the request…</div>
<button class="go" id="go" disabled>Approve</button>
<button id="notme" style="width:100%;margin-top:10px;border:0;background:none;color:var(--ink2);text-decoration:underline;font-size:15px">This isn't what I asked for</button>
<div id="notmepanel" style="display:none" class="sheet"><div id="notmestate" style="font-weight:600;margin-bottom:6px"></div><div style="color:var(--ink2);font-size:15px">Don't approve anything you didn't ask for. If you did ask your agent, tell it: "That link didn't match what I wanted; send a new one." If you didn't ask for anything, close this page. Without your passkey nothing can change.</div></div>
<div id="out"></div><div id="fundout"></div></section>

<section id="status" class="off"><h2>Your vault</h2>
<div class="stats" style="margin-top:0"><div class="stat">In your vault<b id="bal">…</b></div></div>
<div id="budgetrow" style="margin-top:16px"><div style="font-size:13px;color:var(--ink2)">Agent budget left</div><div style="font-size:22px;font-weight:600" id="left">…</div>
<div class="bar"><span id="barfill" style="width:0%"></span></div><div style="font-size:13px;color:var(--ink2)" id="budgetnote"></div></div></section>

<section id="ask" class="off"><h2>Ask your agent</h2><p>Your agent does everything else. It prepares a page like this one, and nothing changes until you approve it. Try asking:</p>
<div class="asks">
<button data-copy="How much of my Crow budget is left?">“How much of my Crow budget is left?”</button>
<button data-copy="Add $500 to my Crow Vault.">“Add $500 to my Crow Vault.”</button>
<button data-copy="Raise your Crow budget to $5,000 in total.">“Raise your Crow budget to $5,000 in total.”</button>
<button data-copy="Pause your Crow spending.">“Pause your Crow spending.”</button>
<button data-copy="Withdraw $300 from my Crow Vault to my bank.">“Withdraw $300 from my Crow Vault to my bank.”</button>
<button data-copy="What else can you do with my Crow Vault?">“What else can you do with my Crow Vault?”</button>
</div></section>

<p style="font-size:13px;color:var(--ink3)">Test money only: Stripe test mode and Crow's test dollars on Sepolia, worth nothing.</p>
</main><script>${SCRIPT}</script></body></html>`;
