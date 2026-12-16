import { button, disclosure } from '../../../site/brand/kit.mjs';
import { cleanLabel, defaultLabel } from './labels.ts';
import { HEADER, STYLE } from './page-kit.ts';

const PAGE_STYLE = `${STYLE}
#greet{margin-bottom:var(--space-2);color:var(--ink-2)}
.sentence{margin:var(--space-1) 0;font-size:var(--size-lede);line-height:var(--lead-lede);letter-spacing:var(--track-lede);font-weight:var(--weight-strong)}
#handshake,.count{padding:var(--space-3) var(--space-4);border:2px solid var(--ink);border-radius:var(--radius-field);corner-shape:squircle}#handshake{margin-bottom:var(--space-4);font-size:var(--size-small);line-height:var(--lead-small)}#hs-agent{color:var(--ink-2)}
.name{display:grid;gap:var(--space-2);margin-top:var(--space-4)}
#codein{margin-top:var(--space-3)}
#more{margin-top:var(--space-5)}#intro{margin:var(--space-4) 0 var(--space-2)}
.done{line-height:var(--lead-body)}.count{margin-top:var(--space-3);display:flex;align-items:center;justify-content:space-between;gap:var(--space-4)}.count .ck-btn{flex:none}
.done{font-weight:var(--weight-strong)}.paid{background:var(--paid-wash);color:var(--paid)}
.steps{margin:var(--space-2) 0}.step{display:flex;gap:var(--space-2);margin:var(--space-1) 0;color:var(--ink-3)}.step.on{color:var(--ink)}.step span:first-child{flex:none;width:16px}.step.did span:first-child{color:var(--paid)}
#status .ck-fact{padding:0}#incoming,#budgetrow{margin-top:var(--space-5)}
.track{height:var(--space-2);margin-top:var(--space-3);overflow:hidden;border-radius:var(--radius-pill);background:var(--groove)}.track span{display:block;height:100%;border-radius:inherit;background:var(--bar);transition:width var(--time-sheet) var(--ease-out)}
.rej{margin:0}.rej dt{margin-top:var(--space-4);font-size:var(--size-small);line-height:var(--lead-small);color:var(--ink-2)}.rej dd{margin:var(--space-1) 0 0}.rej dd ul{padding-left:20px}
.share{display:flex;justify-content:space-between;gap:var(--space-4);padding:var(--space-2) 0;border-bottom:var(--hairline) solid var(--hair)}.share span:last-child{font-weight:var(--weight-strong);font-variant-numeric:tabular-nums}
#judged{margin-bottom:var(--space-4)}
.asks{display:grid;gap:var(--space-2)}
.ask{min-height:44px;padding:var(--space-3) var(--space-4);border:var(--hairline) solid var(--line);border-radius:var(--radius-field);corner-shape:squircle;background:transparent;color:var(--ink);font:inherit;letter-spacing:inherit;text-align:left;cursor:pointer;touch-action:manipulation;transition:background-color var(--time-hover) ease,transform var(--time-press) var(--ease-out)}
@media (hover:hover) and (pointer:fine){.ask:hover{background:var(--band)}}.ask:active{background:var(--hair);transform:scale(.99)}.ask:focus-visible{outline:2px solid var(--ink);outline-offset:2px}
@media (prefers-reduced-motion:reduce){.ask,.track span{transition-property:background-color}.ask:active{transform:none}}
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
function countdown(out,secs){return new Promise(res=>{const row=document.createElement('div');row.className='count';const t=document.createElement('span');const u=document.createElement('button');u.className='ck-btn ck-btn-out';u.textContent='Undo';row.append(t,u);out.appendChild(row);let n=secs;const tick=()=>{t.textContent='Approved. Going ahead in '+n+'…'};tick();const iv=setInterval(()=>{n--;if(n<=0){clearInterval(iv);row.remove();res(true)}else tick()},1000);u.onclick=()=>{clearInterval(iv);row.remove();res(false)}})}
function busy(b,on){b.disabled=on;if(on)b.setAttribute('aria-busy','true');else b.removeAttribute('aria-busy')}
function dollars(n){return '$'+String(n).replace(/\\B(?=(\\d{3})+(?!\\d))/g,',')}
function headline(c){const amt=c.usd?dollars(c.usd):'';const n=(c.request&&c.request.agentName)||c.agentName||'';const who=n||'Your agent';const whom=n||'your agent';return {setup:who+' is asking for a budget',status:'Your vault',fund:'Add '+amt+' to your vault',withdraw:'Send '+amt+' back to your bank',limits:who+' is asking to change its budget',pause:'Pause '+whom+(n?'’s':"'s")+' spending',resume:'Let '+whom+' spend again',claim:'Confirm this vault is yours',budget:who+' is asking for a new budget',sellers:who+' is asking to change its approved sellers','pay-rejected':'Pay for work the judges rejected?','split-rejected':'Split the money for rejected work?'}[c.action]}
function doing(c){const amt=c.usd?dollars(c.usd):'';return {setup:'Setting up your vault and budget…',limits:'Updating the budget…',pause:'Pausing spending…',resume:'Turning spending back on…',claim:'Confirming your vault…',budget:'Setting up the new budget…',sellers:'Updating the approved sellers…',withdraw:'Sending '+amt+' back to your bank…','pay-rejected':'Paying the seller…','split-rejected':'Splitting the money…'}[c.action]||'Saving…'}
function label(state){$('eyebrow').textContent='Crow Vault · '+state}
const BUTTONS={setup:'Create passkey and approve',fund:'Continue to Stripe',withdraw:'Approve withdrawal with your passkey',limits:'Approve with your passkey',pause:'Pause now with your passkey',resume:'Resume with your passkey',claim:'Confirm with your passkey','pay-rejected':'Pay for the rejected work','split-rejected':'Agree to this split',budget:'Approve with your passkey',sellers:'Approve with your passkey'};
let C=null;
let ARRIVING=false;
const PATH=location.pathname;
const CODE=(PATH.match(/^\\/a\\/([a-z-]{7,60})$/)||[])[1]||null;
const ENTRY=PATH==='/a'||PATH==='/a/';
const SRC=CODE?{code:CODE}:{query:location.search.slice(1)};
const REJ=()=>C&&C.rejected;
const when=t=>new Date(t*1000).toLocaleString(undefined,{weekday:'long',day:'numeric',month:'long',hour:'2-digit',minute:'2-digit'});
function rejected(r){
  const s=$('summary');s.textContent='';
  const j=document.createElement('div');j.id='judged';j.className='ck-notice ck-notice-warn';j.setAttribute('role','alert');
  if(r.opens==='yes'){line(j,'The judges rejected this work','ck-notice-title');line(j,'You do not have to pay for it.','ck-notice-text')}
  else{line(j,'This work may not open','ck-notice-title');line(j,r.opens==='key-failed'?'The judges rejected it because the seller’s key did not pass its check. If you pay, you may get a file that you cannot open.':'The judges rejected it, and Crow cannot read why. If you pay, you may get a file that is wrong or that you cannot open.','ck-notice-text')}
  s.appendChild(j);
  const dl=document.createElement('dl');dl.className='rej';
  const row=(t,f)=>{const a=document.createElement('dt');a.textContent=t;const b=document.createElement('dd');f(b);dl.append(a,b)};
  row('What was ordered, in the seller’s words',b=>{b.textContent='“'+(r.ordered||'No description')+'”'});
  row('Why the judges rejected it',b=>{if(r.reasons.length===1)b.textContent=r.reasons[0];else if(r.reasons.length)list(b,r.reasons);else b.textContent='Crow cannot read the reason.'});
  const share=(b,t,v)=>{const d=document.createElement('div');d.className='share';const x=document.createElement('span');x.textContent=t;const y=document.createElement('span');y.textContent=v;d.append(x,y);b.appendChild(d)};
  row(r.kind==='pay'?'If you pay':'If you agree to the split',b=>{share(b,'To the seller',r.toSeller);share(b,'Back to your vault',r.toVault)});
  row('If you do nothing',b=>{b.textContent=r.price+' comes back to your vault by itself after '+when(r.returnsAt)+'.'});
  s.appendChild(dl);
  line(s,'You can decide until '+when(r.decideBy)+'. The '+r.fee+' checking fee is already paid and does not come back.','note');
  const go=$('go'),no=$('notme');go.className='ck-btn ck-btn-out';go.textContent=(r.opens==='yes'?'':'Pay anyway: ')+(r.kind==='pay'?(r.opens==='yes'?'Pay ':'')+r.toSeller+' for rejected work':(r.opens==='yes'?'Agree: ':'')+r.toSeller+' to the seller');go.disabled=false;
  no.textContent='Don’t pay: get '+r.price+' back';go.before(no);
  $('safe').textContent='Nothing is paid without your Face ID or Touch ID.';
  $('detailsbody').textContent='';line($('detailsbody'),'This page can pay only this seller, for this one purchase, once, and never more than the '+r.price+' already set aside for it.');
  const h=C.handshake;if(h){$('hs-agent').textContent='Requested by your agent';line($('detailsbody'),'Your agent’s key starts '+h.agent.slice(0,6)+' and ends '+h.agent.slice(-4)+'.')}
}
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
  $('summary').textContent='';line($('summary'),'Type the sentence your agent gave you, for example "brave otter paints golden lanterns".','note');const i=document.createElement('input');i.id='codein';i.placeholder='five words';i.autocomplete='off';i.spellcheck=false;i.className='ck-field';i.setAttribute('aria-labelledby','title');$('summary').appendChild(i);
  $('go').textContent='Continue';$('go').disabled=false;$('notme').style.display='none';
  $('go').onclick=()=>{const w=i.value.toLowerCase().split(/[^a-z]+/).filter(Boolean);if(w.length!==5){i.setAttribute('aria-invalid','true');line($('out'),'Enter all five words.','ck-error');return}location.href='/a/'+w.join('-')};
  i.addEventListener('keydown',e=>{if(e.key==='Enter')$('go').click()});
}

const REGISTER=new URLSearchParams(location.search).get('action')==='register';
const cleanLabel=${cleanLabel.toString()};
const defaultLabel=${defaultLabel.toString()};
function nameField(el,def){const l=document.createElement('label');l.textContent='Name for a new passkey (you can change it)';l.className='ck-label name';const i=document.createElement('input');i.id='pkname';i.value=def;i.maxLength=64;i.autocomplete='off';i.spellcheck=false;i.className='ck-field';l.appendChild(i);el.appendChild(l);return ()=>cleanLabel(i.value,def)}
function named(el,label){if(!label)return;const d=line(el,'Passkey name: “'+label+'”. Pick this one when your device asks next time.');d.className='note'}
const NEW_PASSKEY=(label)=>navigator.credentials.create({publicKey:{rp:{name:'Crow (test network)'},user:{id:crypto.getRandomValues(new Uint8Array(16)),name:label,displayName:label},challenge:crypto.getRandomValues(new Uint8Array(32)),pubKeyCredParams:[{type:'public-key',alg:-7}],authenticatorSelection:{residentKey:'required',userVerification:'preferred'},timeout:60000}});
const OLD_PASSKEY=()=>navigator.credentials.get({publicKey:{challenge:crypto.getRandomValues(new Uint8Array(32)),userVerification:'preferred',timeout:60000}});
function register(){
  label('Register as the owner');['safe','notme','more','foot'].forEach(id=>$(id).style.display='none');
  $('title').textContent='Register as the owner';$('summary').textContent='';
  const TOKEN=new URLSearchParams(location.search).get('t')||'';
  if(!/^[A-Za-z0-9_-]{43}$/.test(TOKEN)){line($('summary'),'This page works only from the register link Crow posts. Ask Crow for a new one: “@Crow register owner”. Nothing changed.','ck-error');$('go').style.display='none';return}
  list($('summary'),['Crow takes a new vault only from an owner who registered a passkey.','Registering moves no money and approves nothing.','Create a passkey, or use the one you registered before. Your device asks you to confirm.']);
  const pkName=nameField($('summary'),defaultLabel('Crow owner',new Date()));
  const go=$('go'),again=document.createElement('button');go.textContent='Create a passkey';go.disabled=false;again.textContent='Use a passkey I already have';again.className='ck-btn ck-btn-out';go.after(again);
  const finish=r=>{go.style.display='none';again.remove();label('Registered');$('title').textContent='Your owner code';$('summary').textContent='';
    const c=line($('summary'),'“'+r.code+'”');c.className='sentence';
    named($('summary'),r.label);
    list($('summary'),['The deploy reads this code within '+minutesLeft(r.expiresAt)+' minutes, once. At the deploy it is typed with hyphens: '+r.code.split(' ').join('-'),'Your passkey’s name for this code: “'+r.passkeyName+'”. The deploy shows a name, and the answer is yes only if it is this one.','If you run the deploy yourself, the normal case, compare the name with this page. If someone else deploys, give them the code one way and say the name another way, for example aloud. Never send both in the same message.'])};
  const signed=async(id,extra)=>{const ch=(await post('/owner/challenge',{token:TOKEN})).challenge;const a=await navigator.credentials.get({publicKey:{challenge:fromB64u(ch),...(id?{allowCredentials:[{type:'public-key',id:fromB64u(id)}]}:{}),userVerification:'preferred',timeout:60000}});S={credentialId:b64u(a.rawId)};save(S);return post('/owner/register',{token:TOKEN,challenge:ch,credentialId:S.credentialId,authenticatorData:b64u(a.response.authenticatorData),clientDataJSON:b64u(a.response.clientDataJSON),signature:b64u(a.response.signature),...extra})};
  const run=async f=>{$('out').textContent='';busy(go,true);again.disabled=true;try{finish(await f())}catch(e){line($('out'),e.message||'That did not work. Nothing changed.','ck-error');busy(go,false);again.disabled=false}};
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
    if(C.look&&C.look.accent)Object.entries({'--accent':'#'+C.look.accent,'--bar':'#'+C.look.accent,'--accent-hover':'color-mix(in srgb,var(--accent) 85%,var(--ink))','--accent-press':'color-mix(in srgb,var(--accent) 65%,var(--ink))'}).forEach(([k,v])=>document.documentElement.style.setProperty(k,v));
    $('title').textContent=headline(C);
    label(C.action==='status'?'Status':C.action==='fund'?'Ready to pay':'Approval needed');
    if(C.action==='status'||C.action==='fund')$('safe').style.display='none';
    const FULL=/0x[0-9a-fA-F]{40}/;let shown=C.summary.filter(t=>!FULL.test(t)).map(t=>t.startsWith('• ')?t.slice(2):t);if(C.ownerPasskey)shown=['Add '+dollars(C.usd)+' to the vault you own','Approve with the passkey you registered as the owner','Then pay by bank transfer or card on Stripe’s test page'];let hidden=C.summary.length-shown.length;
    if(C.action==='setup'){const r=C.request,who=r.agentName||'Your agent',ends=new Date(Date.now()+Number(r.days)*864e5).toUTCString().slice(5,16);const sellers=C.summary.filter(t=>t.startsWith('• ')).map(t=>t.slice(2)).map(t=>{const k=t.indexOf(' (checked against ');return (k<0?t:t.slice(0,k)+' (checked)'+t.slice(t.indexOf(')',k)+1)).split(', with ')[0]});
      shown=[...(r.registered?['Approve with the passkey you registered as the owner']:[]),who+' may spend '+dollars(r.total)+' in total: up to '+dollars(r.perPurchase)+' per purchase and '+dollars(r.perDay)+' per day, until '+ends,...(sellers.length?['Only to: '+sellers.join('; ')]:[]),'You add '+dollars(r.fund)+' by bank or card next','Vault name: “'+r.vaultName+'”'];hidden=0}
    $('summary').textContent='';list($('summary'),shown);line($('summary'),hidden?(hidden===1?'One line names full addresses':hidden+' lines name full addresses')+': open Details below to check them.':'Every address and limit: Details, below.','note');
    $('detailsbody').textContent='';line($('detailsbody'),'Everything this approves, in full:');list($('detailsbody'),C.summary.map(t=>t.startsWith('• ')?t.slice(2):t));
    if(C.warnings.length){const w=document.createElement('div');w.className='ck-notice ck-notice-warn';w.setAttribute('role','alert');line(w,'Check before you approve:','ck-notice-title');list(w,C.warnings);$('summary').appendChild(w)}
    if(C.action==='setup'&&!C.request.registered)SETUP_NAME=nameField($('summary'),defaultLabel(C.request.vaultName||'Crow Vault',new Date()));
    if(C.action==='status'){$('go').style.display='none';$('intro').textContent='What your vault holds and what your agent may spend.'}
    else{$('go').textContent=C.action==='setup'&&C.request.registered?'Continue with your registered passkey':C.ownerPasskey?'Add funds with passkey':BUTTONS[C.action];$('go').disabled=false}
    if(REJ()){rejected(C.rejected);return}
    if(C.action!=='setup')status();
  }catch(e){$('summary').textContent='';label(/expired/i.test(e.message)?'Expired':/cancelled/i.test(e.message)?'Cancelled':'Link problem');$('title').textContent=/expired/i.test(e.message)?'This request expired':/cancelled/i.test(e.message)?'This request was cancelled':'This link does not work';line($('summary'),e.message+' Nothing has changed.','ck-error');$('go').style.display='none';$('notme').style.display='none';$('safe').style.display='none'}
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
  fold(true);window.scrollTo(0,0);btn.removeAttribute('aria-busy');
  if(!(await countdown(out,secs))){fold(false);return null}
  busy(btn,true);btn.textContent=doing(C);
  return post('/demo/submit',{hash:prepared.hash,vault:prepared.vault,code:CODE||undefined,credentialId:b64u(a.rawId),authenticatorData:b64u(a.response.authenticatorData),clientDataJSON:b64u(a.response.clientDataJSON),signature:b64u(a.response.signature)});
}

$('go').onclick=async()=>{
  const btn=$('go'),out=$('out');if(!SETUP)out.textContent='';busy(btn,true);const idle=REJ()?btn.textContent:SETUP?'Looks right, approve with Face ID or Touch ID':C.ownerPasskey?'Add funds with passkey':BUTTONS[C.action];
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
      btn.textContent='Looks right, approve with Face ID or Touch ID';busy(btn,false);
      return;
    }
    if(C.action==='setup'){
      const p=SETUP;out.textContent='';
      const r=await signAndSend(p,3,out,btn,true);
      if(!r){line(out,'Cancelled. Nothing was sent.');busy(btn,false);btn.textContent='Looks right, approve with Face ID or Touch ID';return}
      S.vault=r.vault;S.grant=r.grantId;save(S);C.vault=r.vault;C.grant=r.grantId;
      done();btn.textContent='Approved';label('Approved');$('title').textContent='Your agent has its budget';const d=line(out,'Your vault is ready. ','ck-notice done');link(d,r.receipt,'Receipt on the network');
      const f=document.createElement('button');f.className='ck-btn';f.textContent='Add '+dollars(C.request.fund)+' by bank or card';f.onclick=async()=>{busy(f,true);f.textContent='Opening the payment page…';try{const x=await post('/checkout',{vault:S.vault,usd:C.request.fund,back:'r',ticket:r.fundTicket});location.href=x.url}catch(e){line(out,e.message,'ck-error');busy(f,false)}};out.appendChild(f);
      status();return;
    }
    btn.textContent='Getting this ready…';
    const p=await post('/r/prepare-action',SRC);
    const r=await signAndSend(p,C.action==='withdraw'||REJ()?5:3,out,btn);
    if(!r){line(out,'Cancelled. Nothing was sent.');busy(btn,false);btn.textContent=idle;return}
    if(REJ()){const x=C.rejected;done();label(r.payment==='sent'?'Paid':'Approved');$('title').textContent=r.payment==='sent'?(x.kind==='pay'?'You paid '+x.toSeller:'You split the money'):'Approved, not paid yet';line(out,r.payment==='sent'?(x.kind==='pay'?x.toSeller+' went to the seller. Your agent can now open the work.':x.toSeller+' went to the seller and '+x.toVault+' came back to your vault.'):'Your approval is saved, and nobody can change it. The payment has not gone out yet. Your agent can send it until '+when(x.decideBy)+'. If nobody does, the money comes back to your vault.','ck-notice done'+(r.payment==='sent'?' paid':''));status();return}
    done();btn.textContent='Done';label('Approved');$('title').textContent={limits:'Budget updated',pause:'Spending paused',resume:'Spending is back on',claim:'Vault confirmed',budget:'New budget set',sellers:'Approved sellers updated',withdraw:'Withdrawal sent'}[C.action]||'Approved';const d=line(out,'Approved and sent. ','ck-notice done'+(C.action==='withdraw'?' paid':''));link(d,r.receipt,'Receipt on the network');if(r.payout)line(out,r.payout);
    if(C.action==='limits'&&C.usd){const f=document.createElement('button');f.className='ck-btn';f.textContent='Add '+dollars(C.usd)+' by bank or card';f.onclick=async()=>{busy(f,true);f.textContent='Opening the payment page…';try{const x=await post('/checkout',{vault:C.vault,usd:C.usd,back:'r',ticket:r.fundTicket});location.href=x.url}catch(e){line(out,e.message,'ck-error');busy(f,false)}};out.appendChild(f);f.scrollIntoView({block:'nearest'})}
    status();
  }catch(e){line(out,e.message,'ck-error');busy(btn,false);btn.textContent=idle}
};

function arriving(stage,usd,note){
  $('status').classList.remove('off');const box=$('incoming');box.style.display='';
  const amt=usd||'Your payment';
  $('inc-amt').textContent=stage>=3?amt+' added to your vault':(usd?'+'+usd+' arriving':'Your payment is being confirmed');
  if(stage<3)$('bal').textContent='Arriving…';
  const steps=[stage===1?'Your bank payment is on its way':'Payment received','Adding '+(usd||'the money')+' to your vault','Ready for your agent to spend'];
  const el=$('inc-steps');el.textContent='';
  steps.forEach((t,i)=>{const done=stage>=3||i<(stage===1?0:stage-1)||(stage===2&&i===0);const now=!done&&((stage===0&&i===0)||(stage===1&&i===0)||(stage===2&&i===1));const d=document.createElement('div');d.className='step'+(done||now?' on':'')+(done?' did':'');const m=document.createElement('span');m.textContent=done?'✓':now?'◌':'○';const tx=document.createElement('span');tx.textContent=t+(now?'…':'');d.append(m,tx);el.appendChild(d)});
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
  if(CODE){try{await post('/a/'+CODE+'/cancel',{})}catch{}$('notmestate').textContent='This request is cancelled. Nothing changed.';if(REJ()){const x=C.rejected;fold(true);$('go').style.display='none';label('Not paid');$('title').textContent='You did not pay';$('notmestate').textContent=x.price+' comes back to your vault by itself after '+when(x.returnsAt)+'.';p.querySelector('.ck-notice-text').textContent='You have nothing else to do. If you change your mind before then, ask your agent for a new request.'}}else{$('notmestate').textContent='Nothing changed. Close this page.'}
};
start();
`;

const DETAILS = `<div id="detailsbody"></div>
<p id="intro">Crow Vault holds money for your AI agents. They can spend only within limits you approve, and only you can change them.</p><ul>
<li>Your money stays in your vault, an account only your passkey controls.</li>
<li>Your agent gets its own key, with spending limits it can't change.</li>
<li>Every change needs your Face ID or Touch ID, and you can pause your agent at any time.</li>
<li>Test network only: Stripe test mode and test dollars, worth nothing.</li></ul>`;

const ASKS = ['How much of my Crow budget is left?', 'Add $500 to my Crow Vault.', 'Raise your Crow budget to $5,000 in total.', 'Pause your Crow spending.', 'Withdraw $300 from my Crow Vault to my bank.', 'What else can you do with my Crow Vault?'];

export const REQUEST_PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Crow Vault setup</title><style>${PAGE_STYLE}</style></head><body>${HEADER}<main>

<section id="req"><div id="greet" style="display:none"></div><p class="ck-eyebrow" id="eyebrow">Crow Vault</p><h1 id="title">Your vault</h1>
<div id="handshake" style="display:none"><div>Does this match the sentence your agent showed you?</div><div class="sentence" id="hs-sentence"></div><div id="hs-agent"></div></div>
<div id="summary">Reading the request…</div>
${button({ label: 'Approve', attrs: 'id="go" disabled' })}
<div id="out"></div><div id="fundout"></div>
<p class="note mid" id="safe">Nothing happens without your Face ID or Touch ID.</p>
${button({ label: "This isn't what I asked for", variant: 'outlined', attrs: 'id="notme"' })}
<div class="ck-notice" id="notmepanel" style="display:none"><div class="ck-notice-title" id="notmestate"></div><p class="ck-notice-text">Don't approve anything you didn't ask for. If you did ask your agent, tell it: "That link didn't match what I wanted; send a new one." If you didn't ask for anything, close this page. Without your passkey nothing can change.</p></div>
<div id="more">${disclosure({ summary: 'Details', bodyHtml: DETAILS })}</div></section>

<section id="status" class="off"><h2>Your vault</h2>
<div class="ck-fact"><span class="ck-fact-value" id="bal">…</span><span class="ck-fact-label">In your vault</span></div>
<div id="incoming" style="display:none"><div class="sentence" id="inc-amt"></div><div class="steps" id="inc-steps"></div><div class="note" id="inc-note"></div></div>
<div id="budgetrow" style="display:none"><div class="ck-fact"><span class="ck-fact-value" id="left">…</span><span class="ck-fact-label">Agent budget left</span></div>
<div class="track"><span id="barfill" style="width:0%"></span></div><div class="note" id="budgetnote"></div></div></section>

<section id="ask" class="off"><h2>Ask your agent</h2><p>Your agent does everything else. It prepares a page like this one, and nothing changes until you approve it. Try asking:</p>
<div class="asks">
${ASKS.map((a) => `<button class="ask" type="button" data-copy="${a}">“${a}”</button>`).join('\n')}
</div></section>

<p class="note" id="foot">Test money only: Stripe test mode and Crow's test dollars, worth nothing.</p>
</main><script>${SCRIPT}</script></body></html>`;
