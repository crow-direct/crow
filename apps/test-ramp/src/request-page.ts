import { cleanLabel, defaultLabel } from './labels.ts';

export const STYLE = `
:root{--page:#fdfcf9;--band:#f6f3ec;--ink:#2a2a2c;--ink2:#5d5d60;--ink3:#85837e;--line:#d6d0c4;--hair:#e6e0d5;--paid:#1d6b45;--paidwash:#e2eee4;--warn:#b0233c;--warnwash:#f7e1e4;--accent:#d63d00}
*{box-sizing:border-box}body{overflow-wrap:anywhere;word-break:break-word;margin:0;background:var(--page);color:var(--ink);font:16px/1.5 -apple-system,BlinkMacSystemFont,"SF Pro Text","Helvetica Neue",Arial,sans-serif}
main{max-width:600px;margin:12px auto 40px;padding:0 12px}header{display:flex;justify-content:space-between;align-items:baseline;gap:12px;flex-wrap:wrap;margin-bottom:12px}
.brand{font-size:22px;font-weight:600}.pill{font-size:13px;color:var(--ink2);border:1px solid var(--line);border-radius:999px;padding:4px 12px}
section{background:#fff;border:1px solid var(--hair);border-radius:18px;padding:18px;margin-bottom:12px;min-width:0}section.off{display:none}
h1{margin:0 0 10px;font-size:22px;line-height:1.25}h2{margin:0 0 8px;font-size:20px}p{margin:0 0 16px;color:var(--ink2)}ul{margin:0;padding-left:20px}li{margin:3px 0}#summary li{font-size:15px}
button{font:inherit;cursor:pointer;border-radius:12px;padding:13px 16px;border:1px solid var(--line);background:#fff;color:var(--ink)}
button.go{width:100%;margin-top:14px;border:0;background:var(--accent);color:var(--page);font-weight:600}button:disabled{opacity:.5;cursor:default}
.warn{background:var(--warnwash);color:var(--warn);border-radius:12px;padding:10px 12px;margin-top:10px;font-size:14px}.warn li{margin:3px 0}#summary li{font-size:15px}
.done{color:var(--paid);font-weight:600;margin-top:12px}.err{color:var(--warn);font-size:14px;margin-top:8px}
.sheet{border:1px solid var(--line);border-radius:12px;padding:16px;margin-top:16px;background:var(--band)}
.key{font-family:ui-monospace,Menlo,monospace;font-size:13px;word-break:break-all;background:var(--band);border-radius:10px;padding:12px;margin:8px 0}
.bar{height:14px;border-radius:999px;background:var(--hair);overflow:hidden;margin:10px 0 6px}.bar span{display:block;height:100%;background:var(--paid);border-radius:999px;transition:width .6s}
.stats{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px;margin-top:12px}.stat{background:var(--band);border-radius:12px;padding:12px 14px;font-size:13px;color:var(--ink2)}.stat b{display:block;font-size:22px;color:var(--ink)}
a{color:var(--ink)}
.note{font-size:14px;color:var(--ink2);margin-top:6px}details.more{margin-top:14px;font-size:15px;color:var(--ink2)}details.more summary{cursor:pointer;color:var(--ink);font-weight:600;padding:6px 0}details.more ul{margin-top:6px}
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
function countdown(out,secs){return new Promise(res=>{const row=document.createElement('div');row.className='sheet';row.style.display='flex';row.style.justifyContent='space-between';row.style.alignItems='center';const t=document.createElement('span');const u=document.createElement('button');u.textContent='Undo';u.style.padding='8px 14px';u.style.whiteSpace='nowrap';u.style.flex='none';row.append(t,u);out.appendChild(row);let n=secs;const tick=()=>{t.textContent='Approved. Going ahead in '+n+'…'};tick();const iv=setInterval(()=>{n--;if(n<=0){clearInterval(iv);row.remove();res(true)}else tick()},1000);u.onclick=()=>{clearInterval(iv);row.remove();res(false)}})}
function dollars(n){return '$'+String(n).replace(/\\B(?=(\\d{3})+(?!\\d))/g,',')}
function headline(c){const amt=c.usd?dollars(c.usd):'';const n=(c.request&&c.request.agentName)||c.agentName||'';const who=n||'Your agent';const whom=n||'your agent';return {setup:who+' is asking for a budget',status:'Your vault',fund:'Add '+amt+' to your vault',withdraw:'Send '+amt+' back to your bank',limits:who+' is asking to change its budget',pause:'Pause '+whom+(n?'’s':"'s")+' spending',resume:'Let '+whom+' spend again',claim:'Confirm this vault is yours',budget:who+' is asking for a new budget',sellers:who+' is asking to change its approved sellers'}[c.action]}
function doing(c){const amt=c.usd?dollars(c.usd):'';return {setup:'Setting up your vault and budget…',limits:'Updating the budget…',pause:'Pausing spending…',resume:'Turning spending back on…',claim:'Confirming your vault…',budget:'Setting up the new budget…',sellers:'Updating the approved sellers…',withdraw:'Sending '+amt+' back to your bank…'}[c.action]||'Saving…'}
function label(state){$('eyebrow').textContent='Crow Vault · '+state}
const BUTTONS={setup:'Create passkey and approve',fund:'Continue to Stripe',withdraw:'Approve withdrawal with your passkey',limits:'Approve with your passkey',pause:'Pause now with your passkey',resume:'Resume with your passkey',claim:'Confirm with your passkey',budget:'Approve with your passkey',sellers:'Approve with your passkey'};
let C=null;
let ARRIVING=false;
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
      if(!ARRIVING)$('bal').textContent=j.balance;$('left').textContent=j.left+' of '+j.total;$('barfill').style.width=Math.max(0,Math.min(100,j.percentLeft))+'%';$('budgetrow').style.display='';
      $('budgetnote').textContent=j.closed?'This budget is closed.':j.paused?'Paused: your agent cannot buy until you resume it.':'Your agent can spend '+j.left+' more, within the limits you approved.'}
    else{$('budgetrow').style.display='none';const r=await fetch('/demo/balance/'+vault);const j=await r.json();if(!ARRIVING)$('bal').textContent=j.usd}
  }catch{}
}

function entry(){
  label('Enter your code');$('safe').style.display='none';
  $('title').textContent='Enter your code';$('intro').textContent='Type the sentence your agent gave you, for example "brave otter paints golden lanterns". Typing it here yourself is the safest way to know you are on the real Crow page.';
  $('summary').textContent='';line($('summary'),'Type the sentence your agent gave you, for example "brave otter paints golden lanterns".','note');const i=document.createElement('input');i.id='codein';i.placeholder='five words';i.autocomplete='off';i.spellcheck=false;i.style.cssText='width:100%;padding:14px;border:1px solid var(--line);border-radius:12px;font:inherit;font-size:20px';$('summary').appendChild(i);
  $('go').textContent='Continue';$('go').disabled=false;$('notme').style.display='none';
  $('go').onclick=()=>{const w=i.value.toLowerCase().split(/[^a-z]+/).filter(Boolean);if(w.length!==5){line($('out'),'Enter all five words.','err');return}location.href='/a/'+w.join('-')};
  i.addEventListener('keydown',e=>{if(e.key==='Enter')$('go').click()});
}

const REGISTER=new URLSearchParams(location.search).get('action')==='register';
const cleanLabel=${cleanLabel.toString()};
const defaultLabel=${defaultLabel.toString()};
function nameField(el,def){const l=document.createElement('label');l.textContent='Name for a new passkey (you can change it)';l.style.cssText='display:block;font-size:14px;color:var(--ink2);margin-top:12px';const i=document.createElement('input');i.id='pkname';i.value=def;i.maxLength=64;i.autocomplete='off';i.spellcheck=false;i.style.cssText='display:block;width:100%;padding:12px;border:1px solid var(--line);border-radius:12px;font:inherit;margin-top:4px';l.appendChild(i);el.appendChild(l);return ()=>cleanLabel(i.value,def)}
function named(el,label){if(!label)return;const d=line(el,'Passkey name: “'+label+'”. Pick this one when your device asks next time.');d.className='note'}
const NEW_PASSKEY=(label)=>navigator.credentials.create({publicKey:{rp:{name:'Crow (test network)'},user:{id:crypto.getRandomValues(new Uint8Array(16)),name:label,displayName:label},challenge:crypto.getRandomValues(new Uint8Array(32)),pubKeyCredParams:[{type:'public-key',alg:-7}],authenticatorSelection:{residentKey:'required',userVerification:'preferred'},timeout:60000}});
const OLD_PASSKEY=()=>navigator.credentials.get({publicKey:{challenge:crypto.getRandomValues(new Uint8Array(32)),userVerification:'preferred',timeout:60000}});
function register(){
  label('Register as the owner');['safe','notme','more','foot'].forEach(id=>$(id).style.display='none');
  $('title').textContent='Register as the owner';$('summary').textContent='';
  const TOKEN=new URLSearchParams(location.search).get('t')||'';
  if(!/^[A-Za-z0-9_-]{43}$/.test(TOKEN)){line($('summary'),'This page works only from the register link Crow posts. Ask Crow for a new one: “@Crow register owner”. Nothing changed.','err');$('go').style.display='none';return}
  list($('summary'),['Crow takes a new vault only from an owner who registered a passkey.','Registering moves no money and approves nothing.','Create a passkey, or use the one you registered before. Your device asks you to confirm.']);
  const pkName=nameField($('summary'),defaultLabel('Crow owner',new Date()));
  const go=$('go'),again=document.createElement('button');go.textContent='Create a passkey';go.disabled=false;again.textContent='Use a passkey I already have';again.style.cssText='width:100%;margin-top:8px';go.after(again);
  const finish=r=>{go.style.display='none';again.remove();label('Registered');$('title').textContent='Your owner code';$('summary').textContent='';
    const c=line($('summary'),'“'+r.code+'”');c.style.cssText='font-size:22px;font-weight:600;margin:4px 0 12px';
    named($('summary'),r.label);
    list($('summary'),['The deploy reads this code within '+minutesLeft(r.expiresAt)+' minutes, once. At the deploy it is typed with hyphens: '+r.code.split(' ').join('-'),'Your passkey’s name for this code: “'+r.passkeyName+'”. The deploy shows a name, and the answer is yes only if it is this one.','If you run the deploy yourself, the normal case, compare the name with this page. If someone else deploys, give them the code one way and say the name another way, for example aloud. Never send both in the same message.'])};
  const signed=async(id,extra)=>{const ch=(await post('/owner/challenge',{token:TOKEN})).challenge;const a=await navigator.credentials.get({publicKey:{challenge:fromB64u(ch),...(id?{allowCredentials:[{type:'public-key',id:fromB64u(id)}]}:{}),userVerification:'preferred',timeout:60000}});S={credentialId:b64u(a.rawId)};save(S);return post('/owner/register',{token:TOKEN,challenge:ch,credentialId:S.credentialId,authenticatorData:b64u(a.response.authenticatorData),clientDataJSON:b64u(a.response.clientDataJSON),signature:b64u(a.response.signature),...extra})};
  const run=async f=>{$('out').textContent='';go.disabled=true;again.disabled=true;try{finish(await f())}catch(e){line($('out'),e.message||'That did not work. Nothing changed.','err');go.disabled=false;again.disabled=false}};
  go.onclick=()=>run(async()=>{go.textContent='Creating your passkey…';const name=pkName();const cred=await NEW_PASSKEY(name);const spki=cred.response.getPublicKey&&cred.response.getPublicKey();if(!spki)throw new Error('This browser did not return the passkey. Try Chrome or Safari.');go.textContent='Confirm once more to register it…';try{return await signed(b64u(cred.rawId),{publicKey:b64u(spki),label:name})}finally{go.textContent='Create a passkey'}});
  again.onclick=()=>run(()=>signed(null,{}));
}
async function start(){
  if(ENTRY){entry();return}
  if(REGISTER){register();return}
  const q=new URLSearchParams(location.search);
  if(q.get('session')||q.get('resume')){$('req').classList.add('off');if(q.get('session')){ARRIVING=true;arriving(0)}status();poll(q.get('session'));return}
  try{
    C=await post('/r/check',SRC);
    if(C.handshake){const h=$('handshake');h.style.display='';$('hs-sentence').textContent='“'+C.handshake.sentence+'”';$('hs-agent').textContent='Requested and signed by agent '+C.handshake.agent.slice(0,6)+'…'+C.handshake.agent.slice(-4)+' · expires in '+minutesLeft(C.handshake.expiresAt)+' min'}
    if(C.look&&C.look.greet){$('greet').textContent=C.look.greet;$('greet').style.display=''}
    if(C.look&&C.look.accent)document.documentElement.style.setProperty('--accent','#'+C.look.accent),document.documentElement.style.setProperty('--paid','#'+C.look.accent);
    $('title').textContent=headline(C);
    label(C.action==='status'?'Status':C.action==='fund'?'Ready to pay':'Approval needed');
    if(C.action==='status'||C.action==='fund')$('safe').style.display='none';
    const FULL=/0x[0-9a-fA-F]{40}/;let shown=C.summary.filter(t=>!FULL.test(t)).map(t=>t.startsWith('• ')?t.slice(2):t);if(C.ownerPasskey)shown=['Add '+dollars(C.usd)+' to the vault you own','Approve with the passkey you registered as the owner','Then pay by bank transfer or card on Stripe’s test page'];let hidden=C.summary.length-shown.length;
    if(C.action==='setup'){const r=C.request,who=r.agentName||'Your agent',ends=new Date(Date.now()+Number(r.days)*864e5).toUTCString().slice(5,16);const sellers=C.summary.filter(t=>t.startsWith('• ')).map(t=>t.slice(2)).map(t=>{const k=t.indexOf(' (checked against ');return (k<0?t:t.slice(0,k)+' (checked)'+t.slice(t.indexOf(')',k)+1)).split(', with ')[0]});
      shown=[...(r.registered?['Approve with the passkey you registered as the owner']:[]),who+' may spend '+dollars(r.total)+' in total: up to '+dollars(r.perPurchase)+' per purchase and '+dollars(r.perDay)+' per day, until '+ends,...(sellers.length?['Only to: '+sellers.join('; ')]:[]),'You add '+dollars(r.fund)+' by bank or card next','Vault name: “'+r.vaultName+'”'];hidden=0}
    $('summary').textContent='';list($('summary'),shown);line($('summary'),hidden?(hidden===1?'One line names full addresses':hidden+' lines name full addresses')+': open Details below to check them.':'Every address and limit: Details, below.','note');
    $('detailsbody').textContent='';line($('detailsbody'),'Everything this approves, in full:');list($('detailsbody'),C.summary.map(t=>t.startsWith('• ')?t.slice(2):t));
    if(C.warnings.length){const w=document.createElement('div');w.className='warn';line(w,'Check before you approve:');list(w,C.warnings);$('summary').appendChild(w)}
    if(C.action==='setup'&&!C.request.registered)SETUP_NAME=nameField($('summary'),defaultLabel(C.request.vaultName||'Crow Vault',new Date()));
    if(C.action==='status'){$('go').style.display='none';$('intro').textContent='What your vault holds and what your agent may spend.'}
    else{$('go').textContent=C.action==='setup'&&C.request.registered?'Continue with your registered passkey':C.ownerPasskey?'Add funds with passkey':BUTTONS[C.action];$('go').disabled=false}
    if(C.action!=='setup')status();
  }catch(e){$('summary').textContent='';label(/expired/i.test(e.message)?'Expired':/cancelled/i.test(e.message)?'Cancelled':'Link problem');$('title').textContent=/expired/i.test(e.message)?'This request expired':/cancelled/i.test(e.message)?'This request was cancelled':'This link does not work';line($('summary'),e.message+' Nothing has changed.','err');$('go').style.display='none';$('notme').style.display='none';$('safe').style.display='none'}
}

let SETUP=null,SETUP_NAME=null;
const FOLD=['handshake','summary','safe','notme'];
function fold(on){FOLD.forEach(id=>{const e=$(id);if(on){e.dataset.was=e.style.display;e.style.display='none'}else e.style.display=e.dataset.was||''})}
function done(){fold(true);$('go').style.display='none'}
async function signAndSend(prepared,secs,out,btn,reviewed){
  if(!reviewed){$('detailsbody').textContent='';line($('detailsbody'),'What your passkey signs, in full:');list($('detailsbody'),prepared.display)}
  btn.textContent='Waiting for your Face ID or Touch ID…';
  const allow=S.credentialId?[{type:'public-key',id:fromB64u(S.credentialId)}]:[];
  const a=await navigator.credentials.get({publicKey:{challenge:hexBytes(prepared.hash),allowCredentials:allow,userVerification:'preferred',timeout:60000}});
  fold(true);window.scrollTo(0,0);
  if(!(await countdown(out,secs))){fold(false);return null}
  btn.textContent=doing(C);
  return post('/demo/submit',{hash:prepared.hash,vault:prepared.vault,code:CODE||undefined,credentialId:b64u(a.rawId),authenticatorData:b64u(a.response.authenticatorData),clientDataJSON:b64u(a.response.clientDataJSON),signature:b64u(a.response.signature)});
}

$('go').onclick=async()=>{
  const btn=$('go'),out=$('out');if(!SETUP)out.textContent='';btn.disabled=true;const idle=SETUP?'Looks right, approve with Face ID or Touch ID':C.ownerPasskey?'Add funds with passkey':BUTTONS[C.action];
  try{
    if(C.action==='fund'){let pk={};if(C.ownerPasskey){btn.textContent='Waiting for your Face ID or Touch ID…';const ch=(await post('/fund/challenge',{code:CODE})).challenge;const a=await navigator.credentials.get({publicKey:{challenge:fromB64u(ch),userVerification:'preferred',timeout:60000}});pk={challenge:ch,credentialId:b64u(a.rawId),authenticatorData:b64u(a.response.authenticatorData),clientDataJSON:b64u(a.response.clientDataJSON),signature:b64u(a.response.signature)}}btn.textContent='Opening the payment page…';const r=await post('/checkout',{vault:C.vault,usd:C.usd,back:'r',code:CODE||undefined,...pk});S.vault=C.vault;if(C.grant)S.grant=C.grant;save(S);location.href=r.url;return}
    if(C.action==='setup'&&!SETUP){
      if(C.request.registered){
        btn.textContent='Waiting for your Face ID or Touch ID…';
        const a=await OLD_PASSKEY();S={credentialId:b64u(a.rawId)};save(S);
        btn.textContent='Getting this ready…';
        SETUP=await post('/r/prepare',{credentialId:S.credentialId,...SRC});
      }else{
      btn.textContent='Creating your passkey…';
      const name=SETUP_NAME?SETUP_NAME():defaultLabel(C.request.vaultName||'Crow Vault',new Date());
      const cred=await NEW_PASSKEY(name);
      const spki=cred.response.getPublicKey&&cred.response.getPublicKey();
      if(!spki)throw new Error('This browser did not return the passkey. Try Chrome or Safari.');
      S={credentialId:b64u(cred.rawId)};save(S);
      btn.textContent='Getting this ready…';
      SETUP=await post('/r/prepare',{publicKey:b64u(spki),label:name,...SRC});
      SETUP.label=name;
      }
      label('Check once more');$('title').textContent='Your passkey is ready';
      $('detailsbody').textContent='';line($('detailsbody'),'What your passkey signs, in full:');list($('detailsbody'),SETUP.display);named(out,SETUP.label);line(out,'Since this is your first setup, check the summary above once more. Every line in full: Details, below.','note');
      btn.textContent='Looks right, approve with Face ID or Touch ID';btn.disabled=false;
      return;
    }
    if(C.action==='setup'){
      const p=SETUP;out.textContent='';
      const r=await signAndSend(p,3,out,btn,true);
      if(!r){line(out,'Cancelled. Nothing was sent.');btn.disabled=false;btn.textContent='Looks right, approve with Face ID or Touch ID';return}
      S.vault=r.vault;S.grant=r.grantId;save(S);C.vault=r.vault;C.grant=r.grantId;
      done();btn.textContent='Approved';label('Approved');$('title').textContent='Your agent has its budget';const d=line(out,'Your vault is ready. ','done');link(d,r.receipt,'Receipt on the network');
      const f=document.createElement('button');f.className='go';f.textContent='Add '+dollars(C.request.fund)+' by bank or card';f.onclick=async()=>{f.disabled=true;f.textContent='Opening the payment page…';try{const x=await post('/checkout',{vault:S.vault,usd:C.request.fund,back:'r',ticket:r.fundTicket});location.href=x.url}catch(e){line(out,e.message,'err');f.disabled=false}};out.appendChild(f);
      status();return;
    }
    btn.textContent='Getting this ready…';
    const p=await post('/r/prepare-action',SRC);
    const r=await signAndSend(p,C.action==='withdraw'?5:3,out,btn);
    if(!r){line(out,'Cancelled. Nothing was sent.');btn.disabled=false;btn.textContent=idle;return}
    done();btn.textContent='Done';label('Approved');$('title').textContent={limits:'Budget updated',pause:'Spending paused',resume:'Spending is back on',claim:'Vault confirmed',budget:'New budget set',sellers:'Approved sellers updated',withdraw:'Withdrawal sent'}[C.action]||'Approved';const d=line(out,'Approved and sent. ','done');link(d,r.receipt,'Receipt on the network');if(r.payout)line(out,r.payout);
    if(C.action==='limits'&&C.usd){const f=document.createElement('button');f.className='go';f.textContent='Add '+dollars(C.usd)+' by bank or card';f.onclick=async()=>{f.disabled=true;f.textContent='Opening the payment page…';try{const x=await post('/checkout',{vault:C.vault,usd:C.usd,back:'r',ticket:r.fundTicket});location.href=x.url}catch(e){line(out,e.message,'err');f.disabled=false}};out.appendChild(f);f.scrollIntoView({block:'nearest'})}
    status();
  }catch(e){line(out,e.message,'err');btn.disabled=false;btn.textContent=idle}
};

function arriving(stage,usd,note){
  $('status').classList.remove('off');const box=$('incoming');box.style.display='';
  const amt=usd||'Your payment';
  $('inc-amt').textContent=stage>=3?amt+' added to your vault':(usd?'+'+usd+' arriving':'Your payment is being confirmed');
  if(stage<3)$('bal').textContent='Arriving…';
  const steps=[stage===1?'Your bank payment is on its way':'Payment received','Adding '+(usd||'the money')+' to your vault','Ready for your agent to spend'];
  const el=$('inc-steps');el.textContent='';
  steps.forEach((t,i)=>{const done=stage>=3||i<(stage===1?0:stage-1)||(stage===2&&i===0);const now=!done&&((stage===0&&i===0)||(stage===1&&i===0)||(stage===2&&i===1));const d=document.createElement('div');d.style.cssText='display:flex;gap:10px;align-items:baseline;margin:4px 0;color:'+(done||now?'var(--ink)':'var(--ink3)');const m=document.createElement('span');m.textContent=done?'✓':now?'◌':'○';m.style.cssText='width:16px;color:'+(done?'var(--paid)':'inherit');const tx=document.createElement('span');tx.textContent=t+(now?'…':'');d.append(m,tx);el.appendChild(d)});
  $('inc-note').textContent=note||(stage>=3?'':'This usually takes under a minute. You can leave this page; the money will still arrive.');
}

async function poll(session){if(!session||!/^cs_test_[A-Za-z0-9]+$/.test(session))return;try{const r=await fetch('/checkout/'+session);if(r.ok){const j=await r.json();
  if(j.state==='minted'){ARRIVING=false;arriving(3,j.usd);label('Money added');status();return}
  if(j.state==='pending')arriving(1,j.usd,'Bank payments take a few seconds to a few minutes in test mode. You can leave this page; the money will still arrive.');
  if(j.state==='minting')arriving(2,j.usd);
  if(j.state==='failed'){ARRIVING=false;arriving(0,j.usd,'');$('inc-amt').textContent='The payment did not go through';$('inc-steps').textContent='';$('inc-note').textContent=(j.error||'')+' Nothing was taken from your vault. Ask your agent for a new link to try again.';status();return}}else{arriving(0)}}catch{}setTimeout(poll,3000,session)}
document.querySelectorAll('[data-copy]').forEach(b=>b.onclick=async()=>{try{await navigator.clipboard.writeText(b.dataset.copy);const t=b.textContent;b.textContent='Copied';setTimeout(()=>b.textContent=t,1200)}catch{}});
$('notme').onclick=async()=>{
  $('go').disabled=true;$('notme').style.display='none';const p=$('notmepanel');p.style.display='';
  label('Cancelled');
  if(CODE){try{await post('/a/'+CODE+'/cancel',{})}catch{}$('notmestate').textContent='This request is cancelled. Nothing changed.'}else{$('notmestate').textContent='Nothing changed. Close this page.'}
};
start();
`;

export const REQUEST_PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Crow Vault setup</title><style>${STYLE}</style></head><body><main>
<header><div class="brand">Crow</div><div class="pill">Test network only</div></header>

<section id="req"><div id="greet" style="display:none;font-size:15px;color:var(--ink2);margin-bottom:6px"></div><div id="eyebrow" style="font-size:13px;font-weight:600;letter-spacing:.02em;color:var(--ink2);margin-bottom:4px">Crow Vault</div><h1 id="title">Your vault</h1>
<div id="handshake" style="display:none;border:2px solid var(--ink);border-radius:14px;padding:10px 12px;margin:0 0 12px"><div style="font-size:12px;color:var(--ink2)">Does this match the sentence your agent showed you?</div><div id="hs-sentence" style="font-size:18px;font-weight:600;margin:2px 0"></div><div id="hs-agent" style="font-size:13px;color:var(--ink2)"></div></div>
<div id="summary">Reading the request…</div>
<button class="go" id="go" disabled>Approve</button>
<div id="out"></div><div id="fundout"></div>
<p id="safe" style="font-size:13px;color:var(--ink2);margin:8px 0 0;text-align:center">Nothing happens without your Face ID or Touch ID.</p>
<button id="notme" style="width:100%;margin-top:4px;border:0;background:none;color:var(--ink2);text-decoration:underline;font-size:15px;padding:8px">This isn't what I asked for</button>
<div id="notmepanel" style="display:none" class="sheet"><div id="notmestate" style="font-weight:600;margin-bottom:6px"></div><div style="color:var(--ink2);font-size:15px">Don't approve anything you didn't ask for. If you did ask your agent, tell it: "That link didn't match what I wanted; send a new one." If you didn't ask for anything, close this page. Without your passkey nothing can change.</div></div>
<details class="more" id="more"><summary>Details</summary><div id="detailsbody"></div>
<p id="intro" style="margin:12px 0 6px">Crow Vault holds money for your AI agents. They can spend only within limits you approve, and only you can change them.</p><ul>
<li>Your money stays in your vault, an account only your passkey controls.</li>
<li>Your agent gets its own key, with spending limits it can't change.</li>
<li>Every change needs your Face ID or Touch ID, and you can pause your agent at any time.</li>
<li>Test network only: Stripe test mode and test dollars, worth nothing.</li></ul></details></section>

<section id="status" class="off"><h2>Your vault</h2>
<div class="stats" style="margin-top:0"><div class="stat">In your vault<b id="bal">…</b></div></div>
<div id="incoming" style="display:none;margin-top:14px"><div id="inc-amt" style="font-size:18px;font-weight:600"></div><div id="inc-steps" style="margin-top:8px;font-size:15px"></div><div id="inc-note" style="font-size:13px;color:var(--ink2);margin-top:6px"></div></div>
<div id="budgetrow" style="margin-top:16px;display:none"><div style="font-size:13px;color:var(--ink2)">Agent budget left</div><div style="font-size:22px;font-weight:600" id="left">…</div>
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

<p id="foot" style="font-size:13px;color:var(--ink3)">Test money only: Stripe test mode and Crow's test dollars on Sepolia, worth nothing.</p>
</main><script>${SCRIPT}</script></body></html>`;
