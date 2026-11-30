import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { masterPrompt, runAgent, type AgentEnd, type Caps } from './loop.ts';
import { measure, type Summary } from './measures.ts';
import { scripted, type Provider } from './providers.ts';
import { Recorder, Secrets } from './record.ts';
import { replayPage } from './replay.ts';
import { REPOSITORY } from './review.ts';
import { AGENT_NAME, buyerBrief, buyerBriefCold, buyerBriefDirect, BUYER_USAGE, ITEM, scenario, SCOPE, sellerBrief, sellerBriefDirect, type BriefMode, type ScenarioName } from './scenarios.ts';
import { limitsFor, overLimits, ticket, type Limits, type Over } from './tickets.ts';
import type { Event } from './record.ts';
import { buyerScript, sellerScript } from './scripted.ts';
import { Toolbox, type Allow } from './tools.ts';
import { startWorld } from './world.ts';

type J = any; // eslint-disable-line @typescript-eslint/no-explicit-any

export const REPO = realpathSync(new URL('../../', import.meta.url).pathname);
export const CROW_SITE = 'https://crow.direct';
const SELLER_NAME = 'audit-reports';

export type Side = Provider | 'scripted';

export interface RunOptions {
  scenario: ScenarioName;
  buyer: Side;
  seller: Side;
  out: string;
  caps: Caps;
  world?: string[];
  docs?: { guide: string; sell: string };
  graceSec?: number;
  timeoutSec?: number;
  commandTimeoutMs?: { short: number; long: number };
  secrets?: string[];
  brief?: BriefMode;
  coldBuyer?: boolean;
  limits?: Partial<Limits>;
  log?: (line: string) => void;
}

export interface RunResult {
  dir: string;
  record: string;
  summary: Summary;
  page: string;
  ends: AgentEnd[];
  leaks(text: string): boolean;
  over: Over[];
  ticket: string | null;
}

export function finish(dir: string, events: readonly Event[], limits?: Partial<Limits>): { summary: Summary; over: Over[]; ticket: string | null; page: string } {
  const summary = measure(events);
  const over = overLimits(summary, events, { ...limitsFor(summary.scenario), ...limits });
  const record = join(dir, 'record.jsonl');
  const page = join(dir, 'replay.html');
  const ticketPath = over.length ? join(dir, 'ticket.md') : null;
  if (ticketPath) writeFileSync(ticketPath, ticket(summary, over, { record, replay: page }));
  const withLimits = { ...summary, limits: summary.notStarted ? { within: null, note: `The run did not start (the ${summary.notStarted.role}'s model provider refused its first request), so it was not measured against its limits.` } : over.length ? { within: false, over: over.map((x) => ({ measure: x.measure, value: x.value, limit: x.limit })), ticket: ticketPath } : { within: true, note: 'Every measure is within its limit (tools/duet/limits.json).' } };
  writeFileSync(join(dir, 'summary.json'), `${JSON.stringify(withLimits, null, 2)}\n`);
  writeFileSync(page, replayPage(events, summary, { over, ticket: ticketPath }));
  return { summary, over, ticket: ticketPath, page };
}

export function ephemeralFirst(): number {
  try { const first = Number(readFileSync('/proc/sys/net/ipv4/ip_local_port_range', 'utf8').trim().split(/\s+/)[0]); if (first > 0) return first; } catch {}
  try { const first = Number(execFileSync('sysctl', ['-n', 'net.inet.ip.portrange.first'], { encoding: 'utf8' }).trim()); if (first > 0) return first; } catch {}
  return 49152;
}

const bindable = (port: number): Promise<boolean> =>
  new Promise((ok) => {
    const s = createServer();
    s.once('error', () => ok(false));
    s.listen(port, '127.0.0.1', () => s.close(() => ok(true)));
  });

export async function pickAdapterPort(): Promise<number> {
  const first = ephemeralFirst();
  const low = first > 11_000 ? 10_000 : 1024;
  if (first - low < 100) throw new Error(`the operating system hands out ports from ${first} up, which leaves no room below it for the seller adapter's port`);
  for (let i = 0; i < 100; i++) {
    const port = low + Math.floor(Math.random() * (first - low));
    if (await bindable(port)) return port;
  }
  throw new Error(`no free port for the seller adapter between ${low} and ${first - 1} after 100 tries`);
}

const originOf = (u: string) => new URL(u).origin;

function checkout(): { commit: string; dirty: boolean } {
  try {
    const commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: REPO, encoding: 'utf8' }).trim();
    const dirty = execFileSync('git', ['status', '--porcelain', '--', 'examples', 'apps', 'packages'], { cwd: REPO, encoding: 'utf8' }).trim() !== '';
    return { commit, dirty };
  } catch {
    return { commit: 'unknown', dirty: true };
  }
}

export async function runDuet(o: RunOptions): Promise<RunResult> {
  const say = o.log ?? (() => undefined);
  const s = scenario(o.scenario);
  const dir = o.out;
  const paths = {
    buyerWork: join(dir, 'buyer', 'work'),
    buyerCompany: join(dir, 'buyer', 'company'),
    sellerWork: join(dir, 'seller', 'work'),
    sellerCompany: join(dir, 'seller', 'company'),
  };
  for (const p of Object.values(paths)) mkdirSync(p, { recursive: true, mode: 0o700 });
  mkdirSync(join(paths.sellerWork, 'public'), { recursive: true });
  const real = Object.fromEntries(Object.entries(paths).map(([k, v]) => [k, realpathSync(v)])) as typeof paths;
  const keyStore = join(real.buyerCompany, 'keys');

  const secrets = new Secrets();
  for (const v of o.secrets ?? []) secrets.add(v);
  const sellerKey = `0x${randomBytes(32).toString('hex')}`;
  secrets.add(sellerKey);
  const rec = new Recorder(join(dir, 'record.jsonl'), secrets);
  const vendorOf = (x: Side) => (x === 'scripted' ? { vendor: 'scripted', model: 'scripted' } : { vendor: x.vendor, model: x.model });
  rec.add('runner', 'run.start', { scenario: s.name, title: s.title, expect: s.expect, endState: s.endState, buyer: vendorOf(o.buyer), seller: vendorOf(o.seller), caps: o.caps, world: o.world ? 'running' : 'local phase-one world', checkout: checkout(), policy: s.policy, scope: SCOPE, repository: REPOSITORY.name, item: ITEM, brief: o.brief ?? 'guided', ...(o.coldBuyer ? { coldBuyer: true } : {}), sellerRule: s.sellerRule ?? null, sellerRulePlain: s.sellerRulePlain ?? null, buyerRule: s.buyerRule ?? null, note: s.note ?? null, engine: o.world ? `the running world at ${o.world.join(', ')} (its chain is named in the next line)` : 'the local simulator, phase-one rules' });

  say(`Starting ${o.world ? `against ${o.world.join(', ')}` : 'the local phase-one world'}.`);
  const world = await startWorld({ rec, ...(o.world ? { world: o.world } : {}), ...(o.docs ? { docs: o.docs } : {}), sellerPublic: join(real.sellerWork, 'public'), sellerName: SELLER_NAME, report: s.report, onSecret: (v) => secrets.add(v) });
  let ends: AgentEnd[] = [];
  try {
    const adapterPort = await pickAdapterPort();
    const sellerPage = `${world.web}/sellers/${SELLER_NAME}/`;
    const adapter = `http://127.0.0.1:${adapterPort}`;
    const alias = world.local ? { from: CROW_SITE, to: world.web } : undefined;
    rec.add('runner', 'world', { engine: world.engine, docsChanges: world.docsChanges, local: world.local, chainId: world.chainId, token: world.token, operators: world.operators, docs: world.docs, sellerPage, jobApi: world.jobApi.api, adapter, ...(alias ? { siteAlias: "crow.direct is answered from this machine's copy of the site, home page included." } : {}) });

    const ops: Allow[] = world.operators.map((u) => ({ origin: originOf(u) }));
    const problems: Allow = { origin: 'https://crow.direct', paths: ['/problems/'] };
    const docAllow = (d: { guide: string; sell: string; buy: string }): Allow[] => [...[d.guide, d.sell, d.buy].map((u) => ({ origin: originOf(u), paths: [new URL(u).pathname] })), { origin: originOf(d.guide), paths: [new URL('ref/', d.guide).pathname] }];
    const page: Allow = { origin: originOf(world.web), paths: [`/sellers/${SELLER_NAME}/`, `/sellers/${SELLER_NAME}`] };
    const site: Allow = { origin: CROW_SITE };
    const docs: Allow[] = (o.brief ?? 'guided') === 'direct' && alias ? [] : docAllow(world.docs);
    const buyerAllow: Allow[] = [...ops, ...docs, page, { origin: adapter, paths: ['/defaults', '/quote'] }, problems, site];
    const sellerAllow: Allow[] = [...ops, ...docs, page, { origin: originOf(world.jobApi.url) }, { origin: adapter, paths: ['/defaults', '/quote'] }, problems, site];

    const timeouts = o.commandTimeoutMs ?? { short: 180_000, long: 1_200_000 };
    const stops = { buyer: new AbortController(), seller: new AbortController() };
    const buyerTools = new Toolbox({ signal: stops.buyer.signal, role: 'buyer', work: real.buyerWork, owner: real.buyerCompany, repo: REPO, operators: world.operators, allow: buyerAllow, secrets, rec, keyStore, policy: s.policy, timeoutMs: timeouts, ...(o.coldBuyer ? { usage: BUYER_USAGE } : {}), ...(alias ? { alias } : {}) });
    const sellerTools = new Toolbox({ signal: stops.seller.signal, role: 'seller', work: real.sellerWork, owner: real.sellerCompany, repo: REPO, operators: world.operators, allow: sellerAllow, secrets, rec, sellerKey, adapterPort, jobApi: world.jobApi.url, timeoutMs: timeouts, ...(alias ? { alias } : {}) });
    const facts = () => ({ docs: world.docs, sellerPage, jobApi: world.jobApi.api, adapterPort, keyStore, token: world.token, local: world.local });
    const mode: BriefMode = o.brief ?? 'guided';
    const briefs = mode === 'direct' ? { buyer: o.coldBuyer ? buyerBriefCold(s, facts()) : buyerBriefDirect(s, facts()), seller: sellerBriefDirect(s, facts()) } : { buyer: buyerBrief(s, facts()), seller: sellerBrief(s, facts()) };
    const systems = mode === 'direct' ? { buyer: masterPrompt('buyer', AGENT_NAME.buyer), seller: masterPrompt('seller', AGENT_NAME.seller) } : undefined;
    const scriptDocs = mode === 'direct' ? { guide: `${CROW_SITE}/llms.txt`, sell: `${CROW_SITE}/sell.txt`, buy: `${CROW_SITE}/buy.txt`, home: `${CROW_SITE}/`, ...(alias ? { local: world.docs.guide } : {}) } : world.docs;
    const scriptFacts = () => ({ docs: scriptDocs, sellerPage, jobApi: { ...world.jobApi.api, url: world.jobApi.url }, adapterPort, keyStore, operator: world.operators[0]! });
    const providerOf = (role: 'buyer' | 'seller', side: Side): Provider => (side !== 'scripted' ? side : scripted(role === 'buyer' ? buyerScript(s.name, scriptFacts()) : sellerScript(s.name, scriptFacts())));

    const whole = setTimeout(() => { for (const c of Object.values(stops)) c.abort(`the run's limit of ${o.timeoutSec ?? 1800} s`); }, (o.timeoutSec ?? 1800) * 1000);
    const grace = (other: 'buyer' | 'seller') => setTimeout(() => stops[other].abort(`its counterparty finished ${o.graceSec ?? 90} s earlier`), (o.graceSec ?? 90) * 1000);
    const timers: NodeJS.Timeout[] = [];
    const play = (role: 'buyer' | 'seller', tools: Toolbox) =>
      runAgent({ role, provider: providerOf(role, role === 'buyer' ? o.buyer : o.seller), brief: briefs[role], ...(systems ? { system: systems[role] } : {}), tools, caps: o.caps, rec, signal: stops[role].signal }).then((end) => {
        if (role === 'seller') sellerEnded = true;
        say(`The ${AGENT_NAME[role]} ${end.status}: ${end.outcome}`);
        const other = role === 'buyer' ? 'seller' : 'buyer';
        if (end.status === 'error' && !end.started) {
          rec.add('runner', 'run.not-started', { role, reason: end.outcome });
          stops[other].abort(`the ${AGENT_NAME[role]} could not start`);
        } else timers.push(grace(other));
        return end;
      });
    let sellerEnded = false;
    const pageUp = async (): Promise<boolean> => { try { return (await fetch(sellerPage, { signal: AbortSignal.timeout(5000) })).status === 200; } catch { return false; } };
    const buyerStarts = async (): Promise<AgentEnd> => {
      const waitFrom = Date.now();
      let published = await pageUp();
      while (!published && !sellerEnded && !stops.buyer.signal.aborted && Date.now() - waitFrom < 600_000) { await new Promise((r) => setTimeout(r, 500)); published = await pageUp(); }
      rec.add('runner', 'buyer.start', { afterMs: Date.now() - waitFrom, sellerPagePublished: published });
      say(published ? `The ${AGENT_NAME.buyer} starts: the seller's page is up.` : `The ${AGENT_NAME.buyer} starts without the seller's page.`);
      return play('buyer', buyerTools);
    };
    say(`The ${AGENT_NAME.seller} starts.`);

    try {
      ends = await Promise.all([play('seller', sellerTools), buyerStarts()]);
    } finally {
      for (const c of Object.values(stops)) if (!c.signal.aborted) c.abort('the run ended');
      clearTimeout(whole);
      for (const t of timers) clearTimeout(t);
      await sellerTools.close();
    }

    const ids = new Set<string>();
    const hex = (v: unknown) => (typeof v === 'string' && /^0x[0-9a-fA-F]{64}$/.test(v) ? v.toLowerCase() : undefined);
    const journal = join(real.sellerWork, 'seller-adapter.journal.json');
    try { if (existsSync(journal)) for (const id of Object.keys(JSON.parse(readFileSync(journal, 'utf8'))?.deals ?? {})) { const h = hex(id); if (h) ids.add(h); } } catch { rec.add('runner', 'chain.error', { error: 'the seller adapter journal is not JSON' }); }
    const buyers = new Set<string>();
    if (existsSync(keyStore)) for (const n of readdirSync(keyStore)) if (/^0x[0-9a-f]{40}\.json$/.test(n)) { buyers.add(n.slice(0, 42)); const h = hex(JSON.parse(readFileSync(join(keyStore, n), 'utf8'))?.commitmentId); if (h) ids.add(h); }
    const sellerAddress = rec.events.filter((e) => e.kind === 'adapter.start').flatMap((e) => (e['lines'] as string[] | undefined) ?? []).map((l) => /Seller adapter for (0x[0-9a-fA-F]{40})/.exec(l)?.[1]?.toLowerCase()).find(Boolean);
    const tx = (h: string) => (world.chainId === 11155111 ? `https://sepolia.etherscan.io/tx/${h}` : null);
    for (const id of ids) {
      for (const op of world.operators) {
        try {
          const st: J = await (await fetch(`${op}/v1/commitments/${id}`, { signal: AbortSignal.timeout(30_000) })).json();
          const tr: J = await (await fetch(`${op}/v1/commitments/${id}/terms`, { signal: AbortSignal.timeout(30_000) })).json().catch(() => ({}));
          const terms = tr?.terms ?? tr;
          const addr = (p: J) => (String(p?.address ?? p ?? '').toLowerCase().match(/^0x[0-9a-f]{40}$/)?.[0] ?? null);
          const ours = (addr(terms?.buyer) !== null && buyers.has(addr(terms?.buyer)!)) || (sellerAddress !== undefined && addr(terms?.seller) === sellerAddress);
          if (!ours) { rec.add('runner', 'chain.skipped', { commitmentId: id, reason: "its terms name neither this run's buyer nor this run's seller" }); break; }
          rec.add('runner', 'chain.state', { commitmentId: id, operator: op, escrowState: st?.escrowState ?? null, price: terms?.price ?? null, buyer: addr(terms?.buyer), seller: addr(terms?.seller), finalAt: st?.finalAt ?? null });
          if (op !== world.operators[0]) continue;
          const ev: J = await (await fetch(`${op}/v1/commitments/${id}/events?limit=200`, { signal: AbortSignal.timeout(30_000) })).json();
          const items: J[] = Array.isArray(ev?.items) ? [...ev.items].sort((a, b) => a.seq - b.seq) : [];
          for (const e of items) rec.add('runner', 'chain.event', { commitmentId: id, seq: e.seq, type: e.type, at: e.at, actor: e.actor ?? null, tx: e.payload?.tx ?? null, link: e.payload?.tx ? tx(e.payload.tx) : null, amount: e.payload?.amount ?? e.payload?.price ?? null, recipient: e.payload?.recipient ?? null, outcome: e.payload?.outcome ?? e.payload?.decision ?? null });
        } catch (e) {
          rec.add('runner', 'chain.error', { commitmentId: id, operator: op, error: (e as Error).message });
        }
      }
    }
  } finally {
    await world.close();
  }
  rec.add('runner', 'run.end', { ends: ends.map((e) => ({ role: e.role, status: e.status, outcome: e.outcome })) });
  const done = finish(dir, rec.events, o.limits);
  return { dir, record: rec.file, summary: done.summary, page: done.page, ends, leaks: (text) => secrets.leaks(text), over: done.over, ticket: done.ticket };
}
