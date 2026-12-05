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

async function status(){
  if(!S.vault||!S.grantId)return;
  try{const r=await fetch('/r/status/'+S.vault+'/'+S.grantId);const j=await r.json();if(!r.ok)return;
    $('bal').textContent=j.balance;$('left').textContent=j.left+' of '+j.total;$('barfill').style.width=Math.max(0,Math.min(100,j.percentLeft))+'%';
    $('budgetnote').textContent=j.closed?'This budget is closed.':j.paused?'This budget is paused.':(S.agentName||'Your agent')+' can spend '+j.left+' more, within the limits you approved.';
  }catch{}
}
function showDone(){
  $('s1').classList.add('off');$('s2').classList.remove('off');$('s3').classList.remove('off');
  $('fund').textContent='Add '+dollars(S.fund)+' by bank or card';
  $('manage').href='/demo';
  try{localStorage.setItem('crow-demo',JSON.stringify({org:S.org,email:'',credentialId:S.credentialId,account:S.account,vault:S.vault,budget:S.budget}))}catch{}
  status();
}

async function start(){
  const q=new URLSearchParams(location.search);
  if(q.get('session')||q.get('resume')){if(S.vault){showDone();poll(q.get('session'))}else{$('summary').textContent='This page has no setup in progress. Ask your agent for a new link.'}return}
  S={};save(S);
  const query=location.search.slice(1);
  try{
    const c=await post('/r/check',{query});
    S.query=query;S.org=c.request.org;S.agentName=c.request.agentName;S.fund=c.request.fund;S.req=c.request;save(S);
    $('title').textContent='Set up '+c.request.org+"'s Crow Vault";
    $('summary').textContent='';list($('summary'),c.summary);
    if(c.warnings.length){const w=document.createElement('div');w.className='warn';line(w,'Check before you approve:');list(w,c.warnings);$('summary').appendChild(w)}
    $('go').disabled=false;
  }catch(e){$('summary').textContent='';line($('summary'),'This link is not valid: '+e.message+' Ask your agent for a new one.','err')}
}

$('go').onclick=async()=>{
  const btn=$('go'),out=$('out');out.textContent='';btn.disabled=true;
  try{
    btn.textContent='Create your passkey…';
    const cred=await navigator.credentials.create({publicKey:{rp:{name:'Crow (test network)'},user:{id:crypto.getRandomValues(new Uint8Array(16)),name:S.org||'owner',displayName:S.org||'Owner'},challenge:crypto.getRandomValues(new Uint8Array(32)),pubKeyCredParams:[{type:'public-key',alg:-7}],authenticatorSelection:{residentKey:'preferred',userVerification:'preferred'},timeout:60000}});
    const spki=cred.response.getPublicKey&&cred.response.getPublicKey();
    if(!spki)throw new Error('This browser did not return the passkey. Try Chrome or Safari.');
    S.credentialId=b64u(cred.rawId);save(S);
    btn.textContent='Preparing…';
    const p=await post('/r/prepare',{publicKey:b64u(spki),query:S.query});
    S.account=p.account;S.vault=p.vault;save(S);
    const sheet=document.createElement('div');sheet.className='sheet';line(sheet,'Confirm with your passkey');list(sheet,p.display);out.appendChild(sheet);
    btn.textContent='Approve with your passkey…';
    const a=await navigator.credentials.get({publicKey:{challenge:hexBytes(p.hash),allowCredentials:[{type:'public-key',id:fromB64u(S.credentialId)}],userVerification:'preferred',timeout:60000}});
    if(!(await countdown(out,3))){line(out,'Cancelled. Nothing was sent.');btn.disabled=false;btn.textContent='Create passkey and approve';return}
    btn.textContent='Creating your vault on the test network…';
    const r=await post('/demo/submit',{hash:p.hash,vault:S.vault,authenticatorData:b64u(a.response.authenticatorData),clientDataJSON:b64u(a.response.clientDataJSON),signature:b64u(a.response.signature)});
    S.grantId=r.grantId;S.budget={pp:S.req.perPurchase,pd:S.req.perDay,tb:S.req.total,days:S.req.days,agent:r.agent,receipt:r.receipt};save(S);
    btn.textContent='Approved';
    const d=line(out,'Vault ready. ','done');link(d,r.receipt,'Receipt on the network');
    if(r.agentKey){const k=$('agentkey');k.classList.remove('off');$('keyval').textContent=r.agentKey;$('copy').onclick=async()=>{try{await navigator.clipboard.writeText(r.agentKey);$('copy').textContent='Copied'}catch{}}}
    showDone();
  }catch(e){line(out,e.message,'err');btn.disabled=false;btn.textContent='Create passkey and approve'}
};

$('fund').onclick=async()=>{const btn=$('fund');$('funderr').textContent='';btn.disabled=true;btn.textContent='Opening Stripe…';try{const r=await post('/checkout',{vault:S.vault,usd:String(S.fund),back:'r'});location.href=r.url}catch(e){$('funderr').textContent=e.message;btn.disabled=false;btn.textContent='Add '+dollars(S.fund)+' by bank or card'}};

async function poll(session){if(!session||!/^cs_test_[A-Za-z0-9]+$/.test(session))return;const out=$('fundout');try{const r=await fetch('/checkout/'+session);if(r.ok){const j=await r.json();out.textContent='';
  if(j.state==='minted'){const d=line(out,j.usd+' added to your vault. ','done');link(d,j.receipt,'Receipt on the network');$('fund').textContent='Add more';status();return}
  if(j.state==='pending')line(out,'Payment on its way from your bank. In test mode this takes a few seconds to a few minutes.');
  if(j.state==='minting')line(out,'Adding '+j.usd+' to your vault…');
  if(j.state==='failed'){line(out,j.error||'The deposit failed.','err');return}}else{out.textContent='Waiting for Stripe to confirm the payment…'}}catch{}setTimeout(poll,3000,session)}

start();
`;

export const REQUEST_PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Crow Vault setup</title><style>${STYLE}</style></head><body><main>
<header><div class="brand">Crow</div><div class="pill">Test network only</div></header>

<section id="s1"><h1 id="title">Set up your Crow Vault</h1><p>Your agent prepared this request. Check it, then approve once with Face ID, Touch ID or a security key. Nothing happens without your passkey.</p>
<div id="summary">Reading the request…</div>
<button class="go" id="go" disabled>Create passkey and approve</button><div id="out"></div></section>

<section id="agentkey" class="off"><h2>Your agent's key</h2><p>Give this to the agent that will buy. It is shown once. It can spend only within the budget you approved; you can pause or close it at any time.</p>
<div class="key" id="keyval"></div><button id="copy">Copy key</button></section>

<section id="s2" class="off"><h2>Add money</h2><p>Pay from your company's bank account or by card, on Stripe's test page. The money goes straight into your vault.</p>
<button class="go" id="fund">Add money</button><div class="err" id="funderr"></div><div id="fundout"></div></section>

<section id="s3" class="off"><h2>Budget</h2><div style="font-size:13px;color:var(--ink2)">Budget left</div><div style="font-size:22px;font-weight:600" id="left">…</div>
<div class="bar"><span id="barfill" style="width:0%"></span></div><div style="font-size:13px;color:var(--ink2)" id="budgetnote"></div>
<div class="stats"><div class="stat">In your vault<b id="bal">…</b></div><div class="stat">Withdraw or change limits<b style="font-size:15px;padding-top:6px"><a id="manage" href="/demo">Manage your vault</a></b></div></div></section>

<p style="font-size:13px;color:var(--ink3)">Test money only: Stripe test mode and Crow's test dollars on Sepolia, worth nothing.</p>
</main><script>${SCRIPT}</script></body></html>`;
