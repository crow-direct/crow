import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { hostname } from 'node:os';
import { join } from 'node:path';

const REMIND_MS = 60 * 60 * 1000;
const WEBHOOK = /^https:\/\/hooks\.slack\.com\/services\/[A-Za-z0-9/_-]+$/;
const WATCH = /^https:\/\/[a-z0-9.-]+\/[A-Za-z0-9/_-]*$/;
const TOKEN = /^[A-Za-z0-9._~+/=-]{32,200}$/;
const BEAT_TIMEOUT_MS = 10_000;
const UNIT = /^[a-z0-9][a-z0-9@._-]*\.service$/;
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const WEI = /^[0-9]{1,30}$/;
const RPC = /^https:\/\/[a-z0-9.-]+(?::[0-9]{1,5})?(?:\/[A-Za-z0-9/_.-]*)?$/;
const RPC_TIMEOUT_MS = 15_000;
const DISCOVERY = /^(?:https:\/\/[a-z0-9.-]+|http:\/\/127\.0\.0\.1:[0-9]{1,5})\/[A-Za-z0-9/_.-]*$/;
const DISCOVERY_TIMEOUT_MS = 10_000;
const POST_TIMEOUT_MS = 10_000;
const TIMER_SLACK_MS = 30_000;
const MAX_ANSWER_BYTES = 64 * 1024;
const LOST_SHOWN = 5;
const FAILING_READ = 20;
const lostKeyShape = (k) => /^0x[0-9a-fA-F]{64}$/.test(String(k?.commitmentId)) && ['primary', 'fallback', 'appeal'].includes(k?.role) && ['judgeBy', 'fallbackBy', 'appealDecideBy'].includes(k?.deadline) && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(String(k?.at));
const BEHIND_SEC = 20 * 60;
const BEHIND = 'its view of the chain is';

export function readConfig(raw) {
  const bad = (why) => { throw new Error(`heartbeat config: ${why}`); };
  if (typeof raw?.role !== 'string' || !/^[a-z][a-z0-9-]{0,30}$/.test(raw.role)) bad('role is a short lower-case name, such as runner');
  if (!Array.isArray(raw.units) || raw.units.length === 0) bad('units lists the units to watch');
  for (const u of raw.units) if (!UNIT.test(String(u?.unit)) || typeof u.name !== 'string' || typeof u.mustRun !== 'boolean') bad('each unit is {unit: "x.service", name, mustRun}');
  const sockets = raw.sockets ?? [];
  if (!Array.isArray(sockets)) bad('sockets is a list');
  for (const s of sockets) {
    if (!UNIT.test(String(s?.unit)) || typeof s.name !== 'string') bad('each socket is {unit, name, grep, up, down}');
    for (const k of ['grep', 'up', 'down']) { if (typeof s[k] !== 'string' || !s[k]) bad(`socket ${s.unit} needs ${k}`); new RegExp(s[k]); }
  }
  const gas = raw.gas === undefined ? undefined : readGas(raw.gas, bad);
  const service = raw.service === undefined ? undefined : readService(raw.service, bad);
  return { role: raw.role, units: raw.units, sockets, logs: typeof raw.logs === 'string' ? raw.logs : '', ...(gas ? { gas } : {}), ...(service ? { service } : {}) };
}

function readService(s, bad) {
  if (!Array.isArray(s?.nodes) || s.nodes.length === 0 || s.nodes.length > 10 || s.nodes.some((n) => typeof n !== 'string' || !DISCOVERY.test(n))) bad('service.nodes lists 1 to 10 https discovery addresses');
  if (new Set(s.nodes.map((n) => new URL(n).host)).size !== s.nodes.length) bad('service.nodes names each server once');
  const out = { nodes: [...s.nodes] };
  for (const k of ['everyMinutes', 'failChecks', 'backChecks', 'disagreeMinutes', 'calmMinutes']) {
    if (!Number.isInteger(s[k]) || s[k] < 1) bad(`service.${k} is a whole number, 1 or more`);
    out[k] = s[k];
  }
  return out;
}

function readGas(g, bad) {
  if (typeof g?.rpc !== 'string' || !RPC.test(g.rpc)) bad('gas.rpc is an https JSON-RPC address');
  if (!Number.isInteger(g.everyMinutes) || g.everyMinutes < 1) bad('gas.everyMinutes is a whole number of minutes, 1 or more');
  if (!Array.isArray(g.addresses) || g.addresses.length === 0 || g.addresses.length > 50) bad('gas.addresses lists 1 to 50 addresses');
  for (const a of g.addresses) if (!ADDRESS.test(String(a?.address)) || typeof a.name !== 'string' || !a.name || !WEI.test(String(a.floorWei))) bad('each gas address is {name, address: "0x…", floorWei: "<wei as a decimal string>"}');
  return { rpc: g.rpc, everyMinutes: g.everyMinutes, addresses: g.addresses.map((a) => ({ name: a.name, address: a.address.toLowerCase(), floorWei: a.floorWei })) };
}

class TooLong extends Error {}

export async function readJson(res, max = MAX_ANSWER_BYTES) {
  const chunks = [];
  let size = 0;
  for await (const chunk of res.body ?? []) {
    size += chunk.byteLength;
    if (size > max) throw new TooLong(`an answer over ${max / 1024} KB`);
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

export function eth(wei) {
  const v = BigInt(wei) / 10n ** 14n;
  return `${v / 10_000n}.${String(v % 10_000n).padStart(4, '0')} ETH`;
}

const shortAddress = (a) => `${a.slice(0, 6)}…${a.slice(-4)}`;

export function gasStep(state, balances, addresses) {
  const low = { ...(state?.low ?? {}) };
  const posts = [];
  const keys = [];
  for (const a of addresses) {
    const b = balances[a.address];
    if (b === undefined) continue;
    const below = BigInt(b) < BigInt(a.floorWei);
    const who = `${a.name} ${shortAddress(a.address)}`;
    if (below && !low[a.address]) posts.push(`low gas: ${who} holds ${eth(b)} on Sepolia, below its floor of ${eth(a.floorWei)}. Refill it.`);
    else if (!below && low[a.address]) posts.push(`gas back: ${who} holds ${eth(b)} on Sepolia, above its floor of ${eth(a.floorWei)}.`);
    if (below !== Boolean(low[a.address])) keys.push(a.address);
    if (below) low[a.address] = true;
    else delete low[a.address];
  }
  return { state: { ...state, low }, posts, keys };
}

export async function balancesOf(rpc, addresses, send = fetch) {
  const body = addresses.map((a, id) => ({ jsonrpc: '2.0', id, method: 'eth_getBalance', params: [a, 'latest'] }));
  const res = await send(rpc, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(RPC_TIMEOUT_MS), headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  if (!res.ok) {
    await res.body?.cancel();
    throw new Error(`the RPC answered ${res.status}`);
  }
  const out = await readJson(res);
  if (!Array.isArray(out)) throw new Error('the RPC did not answer the batch with a list');
  const balances = {};
  for (const r of out) {
    const a = addresses[r?.id];
    if (a && typeof r.result === 'string' && /^0x[0-9a-fA-F]{1,64}$/.test(r.result)) balances[a] = BigInt(r.result).toString();
  }
  return balances;
}

export async function checkGas(cfg, state, now, send = fetch) {
  const g = cfg.gas;
  if (!g || (state?.at !== undefined && now - state.at < g.everyMinutes * 60_000)) return { state, posts: [] };
  const balances = await balancesOf(g.rpc, g.addresses.map((a) => a.address), send).catch((e) => {
    console.log(`heartbeat: could not read the gas balances: ${String(e?.message ?? e).slice(0, 200)}`);
    return {};
  });
  const missing = g.addresses.filter((a) => balances[a.address] === undefined).length;
  if (missing && missing < g.addresses.length) console.log(`heartbeat: the RPC gave no balance for ${missing} of ${g.addresses.length} gas addresses`);
  const r = gasStep(state ?? {}, balances, g.addresses);
  return { state: { ...r.state, at: now }, posts: r.posts, keys: r.keys };
}

export async function readNode(url, send = fetch) {
  const host = new URL(url).host;
  try {
    const res = await send(url, { redirect: 'manual', signal: AbortSignal.timeout(DISCOVERY_TIMEOUT_MS), headers: { accept: 'application/json' } });
    if (res.status !== 200) {
      await res.body?.cancel();
      return { host, why: `HTTP ${res.status}` };
    }
    const d = await readJson(res);
    const { chainId, verifyingContract, version } = d?.domain ?? {};
    if (!ADDRESS.test(String(verifyingContract)) || !/^[0-9]{1,20}$/.test(String(chainId)) || !/^[0-9.]{1,10}$/.test(String(version))) return { host, why: "an answer without Crow's discovery" };
    const lag = d.head?.lagSec;
    if (Number.isSafeInteger(lag) && lag > BEHIND_SEC) return { host, why: `${BEHIND} ${Math.round(lag / 60)} min old (head.lagSec ${lag})` };
    const commit = d.demo?.build?.commit;
    const listed = Array.isArray(d.demo?.judges?.lostKeys) ? d.demo.judges.lostKeys : [];
    const alerts = Math.min(listed.length, 99);
    const lost = listed.filter(lostKeyShape).slice(0, LOST_SHOWN).map((k) => ({ deal: k.commitmentId.toLowerCase(), role: k.role, deadline: k.deadline, at: k.at }));
    const setAside = Array.isArray(d.demo?.judges?.setAside) ? d.demo.judges.setAside : [];
    const aside = Math.min(setAside.length, 99);
    const asideDeals = setAside.map((x) => x?.commitmentId).filter((id) => /^0x[0-9a-fA-F]{64}$/.test(String(id))).slice(0, LOST_SHOWN).map((id) => id.toLowerCase());
    const relayer = d.demo?.relayer;
    const lowLanes = (Array.isArray(relayer?.lowLanes) ? relayer.lowLanes : []).filter((a) => ADDRESS.test(String(a))).slice(0, FAILING_READ).map((a) => a.toLowerCase());
    const failing = (Array.isArray(relayer?.failing) ? relayer.failing : [])
      .filter((x) => /^0x[0-9a-fA-F]{64}$/.test(String(x?.commitmentId)) && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d{3})?Z$/.test(String(x.since)))
      .slice(0, FAILING_READ)
      .map((x) => ({ deal: x.commitmentId.toLowerCase(), since: x.since, error: /^[A-Za-z ,]{1,80}$/.test(String(x.error)) ? x.error : 'not named' }));
    return { host, ...(lowLanes.length ? { lowLanes } : {}), ...(failing.length ? { failing } : {}), build: /^[0-9a-f]{40}$/.test(String(commit)) ? commit : null, contract: `${verifyingContract.toLowerCase()} on chain ${chainId}, domain version ${version}`, alerts, lost, ...(aside ? { aside, asideDeals } : {}) };
  } catch (e) {
    if (e?.name === 'TimeoutError') return { host, why: `no answer in ${DISCOVERY_TIMEOUT_MS / 1000} s` };
    if (e instanceof TooLong) return { host, why: e.message };
    if (e instanceof SyntaxError) return { host, why: "an answer without Crow's discovery" };
    const code = String(e?.cause?.code ?? '');
    return { host, why: `no connection${/^[A-Z0-9_]{1,40}$/.test(code) ? ` (${code})` : ''}` };
  }
}

const utc = (ms) => `${new Date(ms).toISOString().slice(0, 16).replace('T', ' ')} UTC`;
const minutesBetween = (from, to) => `${Math.round((to - from) / 60_000)} min`;

export function serviceStep(state, reads, cfg, now) {
  const incidents = structuredClone(state?.incidents ?? {});
  const calmMs = cfg.calmMinutes * 60_000;
  const again = (key) => now - (state?.over?.[key] ?? -Infinity) < calmMs;
  const goodNeeded = (i) => (i.again ? Math.max(cfg.backChecks, Math.ceil(cfg.calmMinutes / cfg.everyMinutes)) : cfg.backChecks);
  const onAndOff = `It fails on and off. The next message comes after about ${cfg.calmMinutes} min of good checks.`;
  const see = (key, bad, facts) => {
    const i = incidents[key];
    if (bad) incidents[key] = { since: now, told: false, again: again(key), ...i, bad: (i?.bad ?? 0) + 1, good: 0, facts };
    else if (i?.told) Object.assign(i, { good: i.good + 1, goodSince: i.good ? i.goodSince : now });
    else delete incidents[key];
  };
  for (const r of reads) see(`answer:${r.host}`, Boolean(r.why), r.why);
  if (reads.length > 1 && reads.every((r) => !r.why)) {
    const builds = new Set(reads.map((r) => r.build).filter(Boolean));
    const contracts = new Set(reads.map((r) => r.contract));
    see('disagree', builds.size > 1 || contracts.size > 1, reads.map((r) => `• ${r.host}: build ${r.build?.slice(0, 7) ?? 'not named'}, contract ${r.contract}`).join('\n'));
  }

  const alerting = reads.filter((r) => !r.why && r.alerts > 0);
  if (reads.some((r) => !r.why)) see('judges', alerting.length > 0, alerting.map((r) => ({ host: r.host, alerts: r.alerts, lost: r.lost ?? [] })));

  const asideOn = reads.filter((r) => !r.why && r.aside > 0);
  if (reads.some((r) => !r.why)) see('aside', asideOn.length > 0, asideOn.map((r) => ({ host: r.host, aside: r.aside, deals: r.asideDeals ?? [] })));

  const answered = reads.filter((r) => !r.why);
  const failing = new Map(answered.flatMap((r) => (r.failing ?? []).map((x) => [`resend:${x.deal}`, x])));
  if (answered.length) {
    see('lanes', answered.some((r) => r.lowLanes?.length), [...new Set(answered.flatMap((r) => r.lowLanes ?? []))]);
    for (const key of new Set([...failing.keys(), ...Object.keys(incidents).filter((k) => k.startsWith('resend:'))])) see(key, failing.has(key), failing.get(key) ?? incidents[key]?.facts);
  }

  const posts = [];
  const ln = incidents.lanes;
  if (ln && !ln.told && ln.bad >= cfg.failChecks) posts.push({ keys: ['lanes'], over: false, text: `High · ${ln.facts.length} relayer lane${ln.facts.length === 1 ? '' : 's'} of the live service stay${ln.facts.length === 1 ? 's' : ''} below the gas floor since ${utc(ln.since)}.\n${ln.facts.map((a) => `• ${a}`).join('\n')}\nThe funding lane should have filled ${ln.facts.length === 1 ? 'it' : 'them'}: check that it holds enough ETH. Until then a deal's transaction can fail. Next: docs/operations.md, "A lane or a resend that keeps failing".` });
  if (ln?.told && ln.good >= cfg.backChecks) posts.push({ keys: ['lanes'], over: true, at: now, text: `Info · every relayer lane of the live service is above its gas floor again since ${utc(ln.goodSince)}.` });
  const resends = Object.entries(incidents).filter(([k]) => k.startsWith('resend:'));
  const newly = resends.filter(([, i]) => !i.told && i.bad >= 1);
  if (newly.length) posts.push({ keys: newly.map(([k]) => k), over: false, text: `High · the chain took back a step of ${newly.length === 1 ? 'a deal' : `${newly.length} deals`}, and sending it again keeps failing.\n${newly.map(([, i]) => `• deal ${i.facts.deal}, since ${utc(Date.parse(i.facts.since))}: ${i.facts.error}`).join('\n')}\nA delivery that is due can miss its deadline. Next: docs/operations.md, "A lane or a resend that keeps failing".` });
  const settled = resends.filter(([, i]) => i.told && i.good >= cfg.backChecks);
  if (settled.length) posts.push({ keys: settled.map(([k]) => k), over: true, at: now, text: `Info · no resend is failing any more for ${settled.map(([, i]) => `deal ${i.facts.deal}`).join(', ')}. The step is on the chain again, or its time has passed.` });
  const sa = incidents.aside;
  if (sa && !sa.told && sa.bad >= 1) {
    const worst = sa.facts.reduce((a, b) => (b.aside > a.aside ? b : a));
    const more = worst.aside > worst.deals.length ? `\n• and ${worst.aside - worst.deals.length} more, in demo.judges.setAside at https://${worst.host}/.well-known/holdback.json` : '';
    posts.push({ keys: ['aside'], over: false, text: `High · the live service set aside ${worst.aside} stored deal row${worst.aside === 1 ? '' : 's'} it cannot read, and acts on nothing for ${worst.aside === 1 ? 'that deal' : 'those deals'}; every other deal goes on.\n${worst.deals.map((id) => `• deal ${id}`).join('\n')}${more}\nRestore World to a moment before the damage through the recovery path (docs/world-recovery.md). Meanwhile the settlement contract holds the money and enforces every deadline, and either party can call it directly.` });
  }
  if (sa?.told && sa.good >= cfg.backChecks) posts.push({ keys: ['aside'], over: true, at: now, text: `Info · the live service holds no set-aside deal row since ${utc(sa.goodSince)}.` });
  const j = incidents.judges;
  if (j && !j.told && j.bad >= 1) {
    const worst = j.facts.reduce((a, b) => (b.alerts > a.alerts ? b : a));
    const lines = worst.lost.map((k) => `• deal ${k.deal}: the ${k.role} adjudicator's turn ends at ${k.deadline} ${k.at}`);
    const more = worst.alerts > worst.lost.length ? `\n• and ${worst.alerts - worst.lost.length} more, in demo.judges.lostKeys at https://${worst.host}/.well-known/holdback.json` : '';
    posts.push({ keys: ['judges'], over: false, text: `High · a judge of the live service cannot judge ${worst.alerts} deal${worst.alerts === 1 ? '' : 's'}: it lost its key, so it signs nothing, and no record blames the seller.\n${lines.join('\n')}${more}\nBefore each deadline, ask the buyer to accept the delivery, or both parties to settle; otherwise the deal ends by its terms (docs/world-recovery.md).` });
  }
  if (j?.told && j.good >= cfg.backChecks) posts.push({ keys: ['judges'], over: true, at: now, text: `Info · the live service's judges report no deal they cannot judge since ${utc(j.goodSince)}.` });
  const hosts = reads.map((r) => ({ host: r.host, key: `answer:${r.host}`, i: incidents[`answer:${r.host}`] })).filter((h) => h.i);
  const down = hosts.filter(({ i }) => !i.told && i.bad >= cfg.failChecks - 1);
  if (down.some(({ i }) => i.bad >= cfg.failChecks)) {
    const all = reads.every((r) => r.why);
    const behind = down.every(({ i }) => String(i.facts).startsWith(BEHIND));
    posts.push({
      keys: down.map((h) => h.key), over: false,
      text: `${behind ? 'High · the live service answers, but has fallen behind the chain' : all ? 'Critical · the live service is Down' : 'High · the live service is Degraded'}.\n${down.map(({ host, i }) => `• ${host}: ${i.facts}, ${i.bad} failed checks in a row since ${utc(i.since)}`).join('\n')}\n${down.some(({ i }) => i.again) ? `${onAndOff}\n` : ''}A delivery that is due can miss its deadline. Next: docs/operations.md, "When the live service does not answer".`,
    });
  }
  const back = hosts.filter(({ i }) => i.told && i.good >= Math.max(1, goodNeeded(i) - 1));
  if (back.some(({ i }) => i.good >= goodNeeded(i))) {
    const still = hosts.filter((h) => !back.includes(h) && h.i.told).map((h) => h.host);
    posts.push({
      keys: back.map((h) => h.key), over: true, at: now,
      text: `Info · the live service answers again${still.length ? `, but not yet at ${still.join(' and ')}` : ''}.\n${back.map(({ host, i }) => `• ${host}: back since ${utc(i.goodSince)}, after ${minutesBetween(i.since, i.goodSince)}`).join('\n')}`,
    });
  }
  const d = incidents.disagree;
  if (d && !d.told && now - d.since >= cfg.disagreeMinutes * 60_000) posts.push({ keys: ['disagree'], over: false, text: `High · the API servers have disagreed for ${minutesBetween(d.since, now)}, longer than a deploy takes.\n${d.facts}\n${d.again ? `${onAndOff}\n` : ''}One of them can refuse a message signed for the other. Next: docs/operations.md, "When the live service does not answer".` });
  if (d?.told && d.good >= goodNeeded(d)) posts.push({ keys: ['disagree'], over: true, at: now, text: `Info · the API servers agree again since ${utc(d.goodSince)}, after ${minutesBetween(d.since, d.goodSince)}.` });
  return { state: { ...state, incidents }, posts };
}

export function servicePosted(state, p) {
  const incidents = { ...state.incidents };
  const over = { ...state.over };
  for (const k of p.keys) {
    if (p.over) {
      delete incidents[k];
      over[k] = p.at;
    } else incidents[k] = { ...incidents[k], told: true };
  }
  return { ...state, incidents, over };
}

export async function checkService(cfg, state, now, send = fetch) {
  const s = cfg.service;
  if (!s || (state?.at !== undefined && now - state.at < s.everyMinutes * 60_000 - TIMER_SLACK_MS)) return { state, posts: [] };
  const reads = await Promise.all(s.nodes.map((n) => readNode(n, send)));
  for (const r of reads) if (r.why) console.log(`heartbeat: ${r.host} failed a check: ${r.why}`);
  const r = serviceStep(state ?? {}, reads, s, now);
  return { state: { ...r.state, at: now }, posts: r.posts };
}

export function unitProblem(u, show) {
  const state = show.ActiveState ?? 'unknown';
  const sub = show.SubState ?? '';
  if (u.mustRun) return state === 'active' ? null : `${u.name} is not running (${state}${sub && sub !== state ? `, ${sub}` : ''})`;
  if (state === 'failed' || sub === 'auto-restart') return `${u.name} keeps failing (${state}, ${sub})`;
  return null;
}

export function socketDown(s, messages) {
  const up = new RegExp(s.up);
  const down = new RegExp(s.down);
  let isDown = true;
  for (const m of messages) {
    if (up.test(m)) isDown = false;
    else if (down.test(m)) isDown = true;
  }
  return isDown;
}

export function step(state, problems, now, minutes) {
  const seen = {};
  for (const p of problems) seen[p.key] = state.problems?.[p.key] ?? now;
  const overdue = problems.filter((p) => now - seen[p.key] >= minutes * 60_000);
  const next = { problems: seen, alerting: Boolean(state.alerting), lastPost: state.lastPost ?? 0 };
  const posts = [];
  const lines = overdue.map((p) => `• ${p.text}, for ${Math.floor((now - seen[p.key]) / 60_000)} min`).join('\n');
  if (overdue.length && !next.alerting) {
    posts.push(`down: ${lines}`);
    Object.assign(next, { alerting: true, lastPost: now });
  } else if (overdue.length && (now - next.lastPost >= REMIND_MS || overdue.some((p) => seen[p.key] + minutes * 60_000 > next.lastPost))) {
    posts.push(`still down: ${lines}`);
    next.lastPost = now;
  } else if (!problems.length && next.alerting) {
    posts.push('back: every watched service runs and every socket is connected.');
    Object.assign(next, { alerting: false, lastPost: now });
  }
  return { state: next, posts };
}

function show(unit) {
  let out;
  try {
    out = execFileSync('systemctl', ['show', unit, '--timestamp=unix', '-p', 'ActiveState,SubState,ActiveEnterTimestamp'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (e) {
    throw new Error(`systemctl show ${unit} failed (status ${e.status}, signal ${e.signal}): ${String(e.stderr ?? '').trim().slice(0, 200) || 'no error output'}`);
  }
  return Object.fromEntries(out.trim().split('\n').map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
}

export function logLines(unit, grep, sinceUnix, run = execFileSync) {
  let out;
  try {
    out = run('journalctl', ['-u', unit, '--since', `@${sinceUnix}`, '-o', 'json', '--output-fields=MESSAGE', '--no-pager', '-q', '--reverse', '-n', '2000', '-g', grep], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (e) {
    if (e.status === 1 && !String(e.stderr ?? '').trim()) return [];
    throw new Error(`journalctl for ${unit} failed: ${String(e.stderr ?? e.message).trim().slice(0, 200)}`);
  }
  return out.split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l).MESSAGE; } catch { return null; } }).filter((m) => typeof m === 'string').reverse();
}

export async function beat(env, down, send = fetch) {
  const url = env.CROW_WATCH_URL ?? '';
  const token = env.CROW_WATCH_TOKEN ?? '';
  if (!url && !token) return;
  if (!WATCH.test(url) || !TOKEN.test(token)) {
    console.log('heartbeat: CROW_WATCH_URL needs an https address and CROW_WATCH_TOKEN a token of 32 to 200 characters, so no beat was sent to the outside watch');
    return;
  }
  const res = await send(url, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(BEAT_TIMEOUT_MS), headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ state: down ? 'down' : 'up' }) })
    .catch((e) => ({ ok: false, status: String(e?.name ?? 'error') }));
  if (!res.ok) console.log(`heartbeat: the outside watch did not take the beat (${res.status})`);
}

async function post(hook, text, summary, send) {
  if (!hook) { console.log(`heartbeat: no alerts webhook is set, so this alert stays here: ${text}`); return 'sent'; }
  if (!WEBHOOK.test(hook)) { console.log(`heartbeat: CROW_ALERTS_WEBHOOK is not a Slack incoming webhook address, so nothing was posted: ${text}`); return 'sent'; }
  const res = await send(hook, { method: 'POST', signal: AbortSignal.timeout(POST_TIMEOUT_MS), headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text }) }).catch((e) => ({ ok: false, unreachable: true, status: String(e.message).slice(0, 80) }));
  console.log(res.ok ? `heartbeat: posted to #alerts: ${summary}` : `heartbeat: could not post to #alerts (${res.status}), so the next run tries again: ${text}`);
  return res.ok ? 'sent' : res.unreachable ? 'unreachable' : 'refused';
}

export async function main(env = process.env, now = Date.now(), send = fetch) {
  const cfg = readConfig(JSON.parse(readFileSync(env.CROW_HEARTBEAT_CONFIG || '/etc/crow/heartbeat.json', 'utf8')));
  const dir = env.STATE_DIRECTORY || '/var/lib/crow-heartbeat';
  const file = join(dir, 'state.json');
  const minutes = Number(env.CROW_HEARTBEAT_MINUTES) > 0 ? Number(env.CROW_HEARTBEAT_MINUTES) : 5;
  let state = {};
  try { state = JSON.parse(readFileSync(file, 'utf8')); } catch {}
  const problems = [];
  const shown = new Map();
  const cannot = (key, name, e) => problems.push({ key: `check:${key}`, text: `the heartbeat could not check ${name}: ${String(e?.message ?? e).split('\n')[0].slice(0, 200)}` });
  for (const u of cfg.units) {
    try {
      const s = show(u.unit);
      shown.set(u.unit, s);
      const p = unitProblem(u, s);
      if (p) problems.push({ key: u.unit, text: p });
    } catch (e) { cannot(u.unit, u.name, e); }
  }
  for (const s of cfg.sockets) {
    try {
      const unit = shown.get(s.unit) ?? show(s.unit);
      if (unit.ActiveState !== 'active') continue;
      const since = Number(String(unit.ActiveEnterTimestamp ?? '').replace('@', '')) || Math.floor(now / 1000) - 3600;
      if (socketDown(s, logLines(s.unit, s.grep, since))) problems.push({ key: `socket:${s.unit}`, text: `${s.name} is not connected` });
    } catch (e) { cannot(`socket:${s.unit}`, s.name, e); }
  }
  const r = step(state, problems, now, minutes);
  const [gas, service] = await Promise.all([checkGas(cfg, state.gas, now, send), checkService(cfg, state.service, now, send)]);
  const alerting = r.state.alerting;
  const told = { alerting, lastPost: r.state.lastPost };
  if (r.posts.length) Object.assign(r.state, { alerting: Boolean(state.alerting), lastPost: state.lastPost ?? 0 });
  if (service.state) r.state.service = service.state;
  if (gas.state) r.state.gas = gas.state;
  const flip = (a) => {
    const low = { ...r.state.gas.low };
    if (low[a]) delete low[a];
    else low[a] = true;
    r.state.gas = { ...r.state.gas, low };
  };
  if (gas.posts.length) {
    gas.keys.forEach(flip);
    delete r.state.gas.at;
  }
  const save = () => {
    writeFileSync(`${file}.tmp`, JSON.stringify(r.state));
    renameSync(`${file}.tmp`, file);
  };
  mkdirSync(dir, { recursive: true });
  save();
  const beating = beat(env, alerting);
  const hook = env.CROW_ALERTS_WEBHOOK ?? '';
  const who = `Crow ${cfg.role} ${hostname()}`;
  let left = gas.posts.length;
  const queue = [
    ...r.posts.map((p) => ({ text: `${who}: ${p}${cfg.logs ? `\nLogs: ${cfg.logs}` : ''}`, summary: p.split('\n')[0], sent: () => Object.assign(r.state, told) })),
    ...service.posts.map((p) => ({ text: `${p.text}\nSeen from ${cfg.role} ${hostname()}.`, summary: p.text.split('\n')[0], sent: () => { r.state.service = servicePosted(r.state.service, p); } })),
    ...gas.posts.map((p, i) => ({ text: `${who}: ${p}`, summary: p, sent: () => { flip(gas.keys[i]); if (--left === 0) r.state.gas.at = gas.state.at; } })),
  ];
  for (const q of queue) {
    const outcome = await post(hook, q.text, q.summary, send);
    if (outcome === 'unreachable') break;
    if (outcome !== 'sent') continue;
    q.sent();
    save();
  }
  await beating;
  return { ...r, gasPosts: gas.posts, servicePosts: service.posts.map((p) => p.text) };
}

const runDirectly = () => { try { return realpathSync(process.argv[1] ?? '') === fileURLToPath(import.meta.url); } catch { return false; } };

if (runDirectly()) {
  main().catch((e) => { console.error(`heartbeat: ${String(e.message).slice(0, 300)}`); process.exit(1); });
}
