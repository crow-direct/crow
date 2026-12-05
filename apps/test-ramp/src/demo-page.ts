const STYLE = `
:root{--page:#fdfcf9;--band:#f6f3ec;--ink:#2a2a2c;--ink2:#5d5d60;--ink3:#85837e;--line:#d6d0c4;--hair:#e6e0d5;--paid:#1d6b45;--paidwash:#e2eee4;--warn:#b0233c;--accent:#d63d00}
*{box-sizing:border-box}body{margin:0;background:var(--page);color:var(--ink);font:16px/1.5 -apple-system,BlinkMacSystemFont,"SF Pro Text","Helvetica Neue",Arial,sans-serif}
main{max-width:640px;margin:32px auto 64px;padding:0 16px}header{display:flex;justify-content:space-between;align-items:baseline;gap:12px;flex-wrap:wrap;margin-bottom:24px}
.brand{font-size:22px;font-weight:600}.pill{font-size:13px;color:var(--ink2);border:1px solid var(--line);border-radius:999px;padding:4px 12px}
section{background:#fff;border:1px solid var(--hair);border-radius:18px;padding:24px;margin-bottom:16px}section.off{opacity:.45;pointer-events:none}
h2{margin:0 0 4px;font-size:22px}.num{font-size:13px;color:var(--ink3)}p{margin:0 0 16px;color:var(--ink2)}
label{display:block;font-size:13px;color:var(--ink2);margin:12px 0 4px}input{width:100%;padding:12px;border:1px solid var(--line);border-radius:12px;font:inherit;background:#fff;color:var(--ink)}input:disabled{background:var(--band);color:var(--ink2)}
.grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:0 16px}
button{font:inherit;cursor:pointer;border-radius:12px;padding:13px 16px;border:1px solid var(--line);background:#fff;color:var(--ink)}
button.go{width:100%;margin-top:20px;border:0;background:var(--accent);color:var(--page);font-weight:600}button:disabled{opacity:.5;cursor:default}
.done{color:var(--paid);font-weight:600;margin-top:12px}.err{color:var(--warn);font-size:14px;margin-top:8px;min-height:20px}
.sheet{border:1px solid var(--line);border-radius:12px;padding:16px;margin-top:16px;background:var(--band)}.sheet ul{margin:8px 0 0;padding-left:18px}
.stats{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px}.stat{background:var(--band);border-radius:12px;padding:14px 16px}.stat b{display:block;font-size:24px}
.mono{font-family:ui-monospace,Menlo,monospace;font-size:13px;word-break:break-all;color:var(--ink2)}a{color:var(--ink)}
`;

const SCRIPT = `
const $=id=>document.getElementById(id);
const b64u=buf=>btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\\+/g,'-').replace(/\\//g,'_').replace(/=+$/,'');
const fromB64u=s=>Uint8Array.from(atob(s.replace(/-/g,'+').replace(/_/g,'/')),c=>c.charCodeAt(0));
const hexBytes=h=>Uint8Array.from(h.slice(2).match(/../g),x=>parseInt(x,16));
const load=()=>{try{return JSON.parse(localStorage.getItem('crow-demo')||'{}')}catch{return{}}};
const save=s=>{try{localStorage.setItem('crow-demo',JSON.stringify(s))}catch{}};
let S=load();
async function post(path,body){const r=await fetch(path,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});const j=await r.json();if(!r.ok)throw new Error(j.detail||'Request failed');return j}
function busy(btn,on,text){btn.disabled=on;if(text)btn.textContent=text}
function line(el,text,cls){const d=document.createElement('div');d.textContent=text;if(cls)d.className=cls;el.appendChild(d);return d}
function link(el,href,text){const a=document.createElement('a');a.href=href;a.target='_blank';a.rel='noopener';a.textContent=text;el.appendChild(a)}
function render(){
  $('s2').classList.toggle('off',!S.vault);$('s3').classList.toggle('off',!S.vault);$('s4').classList.toggle('off',!S.vault);$('s5').classList.toggle('off',!S.vault);
  if(S.vault){$('who').textContent=(S.org||'Your organization')+' · '+(S.email||'');$('vault').textContent=S.vault;$('account').textContent=S.account;$('regdone').textContent='Registered. Your passkey is the only way to approve changes.';$('reg').disabled=true;$('reg').textContent='Registered';['org','email'].forEach(id=>$(id).disabled=true);refresh()}
  if(S.budget){$('grant').disabled=true;$('grant').textContent='Budget set';['pp','pd','tb','days'].forEach(id=>{$(id).value=S.budget[id];$(id).disabled=true});if(!$('grantout').textContent){const d=line($('grantout'),'Budget set for agent '+S.budget.agent.slice(0,6)+'…'+S.budget.agent.slice(-4)+'. ','done');link(d,S.budget.receipt,'Receipt on the network')}}
}
async function refresh(){if(!S.vault)return;try{const r=await fetch('/demo/balance/'+S.vault);const j=await r.json();$('bal').textContent=j.usd;$('bal2').textContent=j.usd}catch{}}
$('reg').onclick=async()=>{
  const btn=$('reg');$('regerr').textContent='';busy(btn,true,'Waiting for your passkey…');
  try{
    const org=$('org').value.trim(),email=$('email').value.trim();
    const cred=await navigator.credentials.create({publicKey:{rp:{name:'Crow (test network)'},user:{id:crypto.getRandomValues(new Uint8Array(16)),name:email||'owner',displayName:org||'Owner'},challenge:crypto.getRandomValues(new Uint8Array(32)),pubKeyCredParams:[{type:'public-key',alg:-7}],authenticatorSelection:{residentKey:'preferred',userVerification:'preferred'},timeout:60000}});
    const spki=cred.response.getPublicKey&&cred.response.getPublicKey();
    if(!spki)throw new Error('This browser did not return the passkey public key. Try Chrome or Safari.');
    busy(btn,true,'Creating your account and vault on the test network…');
    const r=await post('/demo/register',{publicKey:b64u(spki)});
    S={org,email,credentialId:b64u(cred.rawId),account:r.account,vault:r.vault};save(S);render();busy(btn,false,'Registered');btn.disabled=true;
  }catch(e){$('regerr').textContent=e.message;busy(btn,false,'Register and create your vault')}
};
function countdown(out,secs){return new Promise(res=>{const row=document.createElement('div');row.className='sheet';row.style.display='flex';row.style.justifyContent='space-between';row.style.alignItems='center';const t=document.createElement('span');const u=document.createElement('button');u.textContent='Undo';u.style.padding='8px 14px';row.append(t,u);out.appendChild(row);let n=secs;const tick=()=>{t.textContent='Approved. Sending in '+n+'…'};tick();const iv=setInterval(()=>{n--;if(n<=0){clearInterval(iv);row.remove();res(true)}else tick()},1000);u.onclick=()=>{clearInterval(iv);row.remove();res(false)}})}
async function approve(body,btn,out,idle){
  out.textContent='';busy(btn,true,'Preparing…');
  try{
    const p=await post('/demo/prepare',{...body,account:S.account,vault:S.vault});
    const sheet=document.createElement('div');sheet.className='sheet';line(sheet,'Confirm with your passkey');const ul=document.createElement('ul');p.display.forEach(t=>{const li=document.createElement('li');li.textContent=t;ul.appendChild(li)});sheet.appendChild(ul);out.appendChild(sheet);
    busy(btn,true,'Waiting for your passkey…');
    const a=await navigator.credentials.get({publicKey:{challenge:hexBytes(p.hash),allowCredentials:[{type:'public-key',id:fromB64u(S.credentialId)}],userVerification:'preferred',timeout:60000}});
    const secs=body.kind==='withdraw'?5:3;
    if(!(await countdown(out,secs))){line(out,'Cancelled. Nothing was sent.');busy(btn,false,idle);return null}
    busy(btn,true,'Sending to the network…');
    const r=await post('/demo/submit',{hash:p.hash,vault:S.vault,authenticatorData:b64u(a.response.authenticatorData),clientDataJSON:b64u(a.response.clientDataJSON),signature:b64u(a.response.signature)});
    const d=line(out,'Approved. ','done');link(d,r.receipt,'Receipt on the network');if(r.payout)line(out,r.payout);
    busy(btn,false,idle);refresh();return r;
  }catch(e){line(out,e.message,'err');busy(btn,false,idle)}
}
$('grant').onclick=async()=>{const v={pp:$('pp').value.replace(/[$,]/g,''),pd:$('pd').value.replace(/[$,]/g,''),tb:$('tb').value.replace(/[$,]/g,''),days:$('days').value};const r=await approve({kind:'grant',perPurchase:v.pp,perDay:v.pd,total:v.tb,days:v.days},$('grant'),$('grantout'),'Approve budget with passkey');if(r&&r.agent){S.budget={...v,agent:r.agent,receipt:r.receipt};save(S);render()}};
$('fund').onclick=async()=>{const btn=$('fund');$('funderr').textContent='';busy(btn,true,'Opening Stripe…');try{const r=await post('/checkout',{vault:S.vault,usd:$('usd').value.replace(/[$,]/g,''),back:'demo'});location.href=r.url}catch(e){$('funderr').textContent=e.message;busy(btn,false,'Continue to Stripe')}};
$('wd').onclick=()=>approve({kind:'withdraw',usd:$('wusd').value.replace(/[$,]/g,'')},$('wd'),$('wdout'),'Approve withdrawal with passkey');
$('reset').onclick=()=>{if(!confirm('Start over with a new organization and vault? This browser forgets the current one.'))return;try{localStorage.removeItem('crow-demo')}catch{};location.href='/demo'};
const session=new URLSearchParams(location.search).get('session');
async function poll(){if(!session||!/^cs_test_[A-Za-z0-9]+$/.test(session))return;const out=$('fundout');try{const r=await fetch('/checkout/'+session);if(r.ok){const j=await r.json();out.textContent='';
  if(j.state==='minted'){const d=line(out,j.usd+' added to your vault. ','done');link(d,j.receipt,'Receipt on the network');refresh();return}
  if(j.state==='pending'){line(out,'Payment pending from your bank. In test mode this takes a few seconds to a few minutes.')}
  if(j.state==='failed'){line(out,j.error||'The deposit failed.','err');return}
  if(j.state==='minting'){line(out,'Adding '+j.usd+' to your vault…')}}else{out.textContent='Waiting for Stripe to confirm…'}}catch{}setTimeout(poll,3000)}
render();poll();
`;

export const DEMO_PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Crow Vault demo</title><style>${STYLE}</style></head><body><main>
<header><div class="brand">Crow Vault <span style="font-weight:400;color:var(--ink2)">· Set up</span></div><div style="display:flex;gap:8px;align-items:center"><button id="reset" style="padding:6px 12px;font-size:13px">Start over</button><div class="pill">Test network only</div></div></header>

<section id="s1"><div class="num">Step 1</div><h2>Register and create your vault</h2><p>No vault yet? This step makes one. You'll secure it with Face ID, Touch ID or a security key, and only that passkey can approve budgets and withdrawals; Crow can't approve them for you.</p>
<label for="org">Organization name</label><input id="org" value="Acme Robotics, Inc.">
<label for="email">Work email</label><input id="email" value="finance@acme.example">
<button class="go" id="reg">Register and create your vault</button><div class="err" id="regerr"></div><div class="done" id="regdone"></div></section>

<section id="s2" class="off"><div class="num">Step 2</div><h2>Your vault</h2><p id="who"></p>
<div class="stats"><div class="stat">Available<b id="bal">$0.00</b></div><div class="stat">Setup fee<b>$0.00</b></div></div>
<label>Vault</label><div class="mono" id="vault"></div><label>Owner account (your passkey)</label><div class="mono" id="account"></div></section>

<section id="s3" class="off"><div class="num">Step 3</div><h2>Set your agent's budget</h2><p>Set the limits before any money arrives, so your agent never has an open wallet.</p>
<div class="grid"><div><label for="pp">Most per purchase</label><input id="pp" value="500"></div><div><label for="pd">Most per day</label><input id="pd" value="1000"></div>
<div><label for="tb">Total budget</label><input id="tb" value="2000"></div><div><label for="days">Lasts (days)</label><input id="days" value="90"></div></div>
<button class="go" id="grant">Approve budget with passkey</button><div id="grantout"></div></section>

<section id="s4" class="off"><div class="num">Step 4</div><h2>Add money by bank transfer</h2><p>Pay from your company's bank account through Stripe (test mode). Choose "US bank account" and a Stripe test bank. Funds go straight to your vault.</p>
<label for="usd">Amount in USD</label><input id="usd" value="2500">
<button class="go" id="fund">Continue to Stripe</button><div class="err" id="funderr"></div><div id="fundout"></div></section>

<section id="s5" class="off"><div class="num">Step 5</div><h2>Withdraw to your bank</h2>
<div class="stats" style="margin-bottom:8px"><div class="stat">Vault balance<b id="bal2">$0.00</b></div><div class="stat">Goes to<b style="font-size:16px;padding-top:6px">The bank account you paid from</b></div></div>
<label for="wusd">Amount in USD</label><input id="wusd" value="300">
<button class="go" id="wd">Approve withdrawal with passkey</button><div id="wdout"></div></section>

<p style="font-size:13px;color:var(--ink3)">Test money only: Stripe test mode and Crow's test dollars on Sepolia, worth nothing. Start over forgets this browser's organization, passkey link and vault, so you can register a new one; the old vault stays on the network.</p>
</main><script>${SCRIPT}</script></body></html>`;
