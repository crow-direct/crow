import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { appendFileSync, copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { jcs } from '../../examples/verify.ts';
import { checkRules, rulesHash, type Rules, type Task, type Vendor } from './rules.ts';

type J = any; // eslint-disable-line @typescript-eslint/no-explicit-any

export interface Caps { perSpend: string; perPeriod: string; lifetime: string; maxOpen: number; period: number; expiresAt: number; mayDelegate: boolean; list: string }
export interface GrantState { id: string; parent: string; caps: Caps; open: number; closed: boolean }

export interface OwnerChain {
  chainId(): Promise<number>;
  grantOf(agent: string): Promise<GrantState | null>;
  counterpartyOf(payout: string, a: { primary: string; fallback: string; appeal: string }): Promise<string>;
  send(step: Step, key: `0x${string}`): Promise<string>;
  principal(): Promise<string>;
  isContract(address: string): Promise<boolean>;
}

export type Step =
  | { call: 'setCaps'; grant: string; caps: Caps }
  | { call: 'grant'; agent: string; caps: Caps; salt: string }
  | { call: 'list'; grant: string; counterparty: string }
  | { call: 'close'; grant: string };

export interface OwnerConfig {
  vault: string;
  agentLink: string;
  key: { op?: string; file?: string };
  decimals: number;
  closeOldGrant: boolean;
  approve: { base: string; signed: boolean };
  passkeyOnly: boolean;
  wallets: string[];
}

export type ApprovalKind = 'limits' | 'pause' | 'resume' | 'budget' | 'setup' | 'fund';

export interface Approval {
  action: ApprovalKind;
  says: string;
  lines: string[];
  query: string;
  url: string;
  expiresAt: number;
  sentence?: string;
  details?: string[];
  adopt?:{ newAgent: string; newFolder: string };
  setup?: { newAgent: string; newFolder: string; rulesSha256: string };
}

export interface Plan {
  kind: 'limits' | 'rules';
  chainId: number;
  vault: string;
  agent: string;
  grant: string;
  before?: Caps;
  after?: Caps;
  staged?: string;
  rulesSha256?: string;
  newAgent?: string;
  newFolder?: string;
  sellers?: Array<{ vendor: string; name?: string; seller: string; pays?: string; primary?: string; fallback?: string; appeal?: string; counterparty: string; added?: boolean; firstPaid?: boolean; payoutChanged?: boolean; changedRoles?: Array<'primary' | 'fallback' | 'appeal'> }>;
  changes?: RulesChange;
  allows?: string[];
  closeOld?: boolean;
  steps: Step[];
}

export type Adds = 'seller' | 'task';

export interface RulesChange {
  sellersAdded: string[];
  sellersRemoved: string[];
  sellersChanged: string[];
  tasksAdded: string[];
  tasksRemoved: string[];
  tasksChanged: string[];
  settings: string[];
}

const HERE = dirname(fileURLToPath(import.meta.url));
export const APPROVE_BASE = 'https://approve.crow.direct';
export const LINK_LIFETIME_S = 24 * 3600;
export const MAX_LINK_SELLERS = 20;
export const PLANNED = '.planned';
export const PASSKEY_ONLY = 'owner.json allows only a vault owned by a passkey, and the chain shows this vault owned by a key. Make key-owned changes on the signing machine. Nothing changed.';
export const NO_KEY_PAUSE = 'Pause and resume from chat work only for a vault set up at approve.crow.direct, owned by a passkey. This vault is owned by a key, and owner.ts has no pause step for it. Nothing changed.';
const lc = (x: unknown) => String(x ?? '').toLowerCase();
const HASH = /^0x[0-9a-f]{64}$/;
export const planHash = (p: Plan) => `0x${createHash('sha256').update(jcs(p)).digest('hex')}`;
const readJson = (f: string) => JSON.parse(readFileSync(f, 'utf8'));
const write600 = (f: string, v: unknown) => { writeFileSync(`${f}.tmp`, `${JSON.stringify(v, null, 2)}\n`, { mode: 0o600 }); renameSync(`${f}.tmp`, f); };

function walletsOf(w: unknown): string[] {
  if (w === undefined) return [];
  if (!Array.isArray(w) || w.some((x) => !/^0x[0-9a-fA-F]{40}$/.test(String(x)))) throw new Error("owner.json wallets lists the owners' passkey wallet addresses");
  return [...new Set(w.map(lc))];
}

export function readOwnerConfig(dir: string): OwnerConfig {
  const c = readJson(join(dir, 'owner.json'));
  if (!/^0x[0-9a-f]{40}$/.test(lc(c.vault))) throw new Error('owner.json names no vault');
  if (typeof c.agentLink !== 'string' || !c.agentLink.startsWith('/')) throw new Error('owner.json agentLink is an absolute path');
  if (c.key !== undefined && (typeof c.key !== 'object' || c.key === null || (typeof c.key.op !== 'string' && typeof c.key.file !== 'string'))) throw new Error('owner.json key names an op:// reference or a file');
  if (c.key?.op !== undefined && !/^op:\/\/[^\s]+$/.test(c.key.op)) throw new Error('owner.json key.op is an op:// reference');
  const base = String(c.approve?.base ?? APPROVE_BASE).replace(/\/+$/, '');
  if (!/^https:\/\/[a-z0-9.-]+(:\d+)?$/.test(base) && !/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(base)) throw new Error('owner.json approve.base is an https origin, such as https://approve.crow.direct');
  return { vault: lc(c.vault), agentLink: c.agentLink, key: c.key ?? {}, decimals: Number.isInteger(c.decimals) ? c.decimals : 6, closeOldGrant: c.closeOldGrant === true, approve: { base, signed: c.approve?.signed === true }, passkeyOnly: c.passkeyOnly === true, wallets: walletsOf(c.wallets) };
}

export function units(text: string, decimals: number): string {
  const m = /^(\d{1,24})(?:\.(\d+))?$/.exec(text.trim());
  if (!m || (m[2] ?? '').length > decimals) throw new Error(`${text} is not an amount with at most ${decimals} decimals`);
  return (BigInt(m[1]!) * 10n ** BigInt(decimals) + BigInt((m[2] ?? '').padEnd(decimals, '0') || '0')).toString();
}

export function shown(base: string, decimals: number): string {
  const n = BigInt(base), d = 10n ** BigInt(decimals);
  const f = String(n % d).padStart(decimals, '0').replace(/0+$/, '');
  return `${n / d}${f ? `.${f}` : ''}`;
}

const agentOf = (folder: string) => {
  const a = readJson(join(folder, 'agent.json'));
  return { agent: lc(a.agent), vault: lc(a.vault), module: lc(a.module), vaultClient: a.vaultClient as { dir: string; commit: string } };
};

export async function planLimits(dir: string, chain: OwnerChain, want: { perPayment: string; perDay: string; lifetime: string }): Promise<Plan> {
  const c = readOwnerConfig(dir);
  const a = agentOf(c.agentLink);
  if (a.vault !== c.vault) throw new Error('the current agent belongs to another vault');
  const g = await chain.grantOf(a.agent);
  if (!g || g.closed) throw new Error('the current agent has no open grant');
  const after: Caps = { ...g.caps, perSpend: units(want.perPayment, c.decimals), perPeriod: units(want.perDay, c.decimals), lifetime: units(want.lifetime, c.decimals) };
  if (BigInt(after.perSpend) > BigInt(after.perPeriod) || BigInt(after.perPeriod) > BigInt(after.lifetime)) throw new Error('per payment must be at most per day, and per day at most the lifetime');
  return { kind: 'limits', chainId: await chain.chainId(), vault: c.vault, agent: a.agent, grant: g.id, before: g.caps, after, steps: [{ call: 'setCaps', grant: g.id, caps: after }] };
}

const SETTINGS = ['version', 'mostPerJob', 'maxDeliverSec', 'maxQuotesPerJob', 'maxModelTokensPerJob', 'minOfferWindowSec', 'requireChecks', 'acceptAdjudicators'] as const;
const SETTING_NAMES: Record<string, string> = { requireChecks: 'the checks every purchase must carry', acceptAdjudicators: 'the judges who decide disputes', mostPerJob: 'the most for one purchase', maxDeliverSec: 'the longest delivery time', minOfferWindowSec: 'the shortest offer window' };
const same = (a: unknown, b: unknown) => jcs(a ?? null) === jcs(b ?? null);
const plain = (x: unknown, n = 120) => String(x ?? '').replace(/[^\x20-\x7e]/g, '?').replace(/["[\]]/g, "'").slice(0, n);
const ROLES = ['primary', 'fallback', 'appeal'] as const;
const ROLE_WORDS: Record<(typeof ROLES)[number], string> = { primary: 'a new judge who decides disputes', fallback: 'a new backup judge who decides disputes', appeal: 'a new judge who hears appeals' };
const TOKEN = 'tUSDC';
const hostOf = (u: unknown) => { try { return plain(new URL(String(u)).host, 80); } catch { return plain(u, 80); } };

export function rulesChange(current: Rules, next: Rules): RulesChange {
  const sellerOf = (r: Rules, v: Vendor) => r.vendors.find((x) => x.seller === v.seller);
  const taskOf = (r: Rules, t: Task) => r.tasks.find((x) => x.id === t.id);
  return {
    sellersAdded: next.vendors.filter((v) => !sellerOf(current, v)).map((v) => v.id),
    sellersRemoved: current.vendors.filter((v) => !sellerOf(next, v)).map((v) => v.id),
    sellersChanged: next.vendors.filter((v) => sellerOf(current, v) && !same(sellerOf(current, v), v)).map((v) => v.id),
    tasksAdded: next.tasks.filter((t) => !taskOf(current, t)).map((t) => t.id),
    tasksRemoved: current.tasks.filter((t) => !taskOf(next, t)).map((t) => t.id),
    tasksChanged: next.tasks.filter((t) => taskOf(current, t) && !same(taskOf(current, t), t)).map((t) => t.id),
    settings: SETTINGS.filter((k) => !same(current[k], next[k])),
  };
}

export const changesNothing = (c: RulesChange) => Object.values(c).every((x) => x.length === 0);

function policyWords(policy: string, autoLimit: string, most: string, decimals: number): string {
  if (policy === 'refuse') return 'refuses every purchase';
  if (policy === 'ask') return `asks an approver before every purchase, and never pays more than ${shown(most, decimals)} ${TOKEN}`;
  return `buys on its own up to ${shown(autoLimit, decimals)} ${TOKEN}, asks an approver above that, and never pays more than ${shown(most, decimals)} ${TOKEN}`;
}

const checkName = (c: J) => `${plain(c?.id ?? c?.type, 40)}${c?.type && c?.id ? ` (${plain(c.type, 30)})` : ''}${c?.required === false ? ' (not required)' : ''}`;
const approversWords = (t: Task) => (t.approvers?.length ? `approvers ${t.approvers.map((a) => plain(a, 60)).join(', ')}` : 'any approver the rules list');
const quoteWords = (t: Task) => [t.quote ? `quotes from ${hostOf(t.quote.url)}${t.quote.credentialEnv ? ` with the credential ${plain(t.quote.credentialEnv, 60)}` : ''}` : '', t.inbox ? `offers through ${hostOf(t.inbox.card)}` : ''].filter(Boolean).join(', ') || 'no quote source';
const vendorWords = (v: Vendor | undefined, id: string) => `${plain(v?.name ?? id, 60)} (${plain(id, 40)}${v ? `, ${v.seller}${v.payout ? `, paid at ${v.payout}` : ''}` : ', not in the rules'})`;

function taskWords(t: Task, r: Rules, decimals: number): string {
  const checks = t.expect.checks.map(checkName).filter(Boolean);
  return `${plain(t.id, 40)} from ${vendorWords(r.vendors.find((x) => x.id === t.vendor), t.vendor)}: it ${policyWords(t.policy, t.autoLimit, t.most, decimals)}; it checks each delivery for ${checks.length ? checks.join(', ') : 'nothing'}${t.expect.exact ? `, and refuses any offer whose checks${t.expect.deliverable !== undefined ? ', deliverable' : ''} or judged criteria differ from these` : ''}; ${approversWords(t)} ${t.approvers?.length ? 'decide' : 'decides'}; ${quoteWords(t)}. Described as: [${plain(t.description)}]`;
}

function taskBefore(old: Task, t: Task, r: Rules, decimals: number): string {
  const out: string[] = [];
  if (old.policy !== t.policy || old.autoLimit !== t.autoLimit || old.most !== t.most) out.push(`it ${policyWords(old.policy, old.autoLimit, old.most, decimals)}`);
  if (old.vendor !== t.vendor) out.push(`it bought from ${vendorWords(r.vendors.find((x) => x.id === old.vendor), old.vendor)}`);
  if (!same(old.quote, t.quote)) out.push(`the quote was ${old.quote ? plain(jcs(old.quote), 240) : 'none'}, now ${t.quote ? plain(jcs(t.quote), 240) : 'none'}`);
  if (!same(old.inbox, t.inbox)) out.push(`the inbox was ${old.inbox ? plain(jcs(old.inbox), 240) : 'none'}, now ${t.inbox ? plain(jcs(t.inbox), 240) : 'none'}`);
  if (!same(old.approvers, t.approvers)) out.push(`${approversWords(old)} decided`);
  const byId = (cs: J[]) => {
    const seen = new Map<string, number>();
    return new Map(cs.map((c, i) => { const id = String(c?.id ?? c?.type ?? i); const n = (seen.get(id) ?? 0) + 1; seen.set(id, n); return [n === 1 ? id : `${id} (copy ${n})`, c]; }));
  };
  const was = byId(old.expect.checks), now = byId(t.expect.checks);
  const label = (k: string, c: J) => `${checkName(c)}${k.includes(' (copy ') ? k.slice(k.indexOf(' (copy ')) : ''}`;
  const checks = [...new Set([...was.keys(), ...now.keys()])].flatMap((k) => (!now.has(k) ? [`check ${label(k, was.get(k))} removed`] : !was.has(k) ? [`check ${label(k, now.get(k))} added`] : same(was.get(k), now.get(k)) ? [] : [`check ${label(k, now.get(k))} changed, was ${checkName(was.get(k))}`]));
  out.push(...checks);
  const covered = new Set(['policy', 'autoLimit', 'most', 'vendor', 'quote', 'inbox', 'approvers', 'id']);
  if (Boolean(old.expect.exact) !== Boolean(t.expect.exact)) out.push(old.expect.exact ? 'it refused any offer whose checks differ from its own; now an approver may fund one' : 'an approver could fund an offer whose checks differ from its own');
  const rest0 = (e: Task['expect']) => Object.fromEntries(Object.entries(e).filter(([k]) => k !== 'checks' && k !== 'exact'));
  const exp = !same(rest0(old.expect), rest0(t.expect));
  const rest = [...new Set([...Object.keys(old), ...Object.keys(t)])].filter((k) => !covered.has(k) && k !== 'expect' && !same((old as J)[k], (t as J)[k])).sort();
  if (exp) rest.push('expect (deliverable, rubric or submissions)');
  if (rest.length) out.push(`also changed: ${rest.map((k) => plain(k, 60)).join(', ')}`);
  return out.join('; ');
}

const adjWords = (r: Rules) => r.acceptAdjudicators.map((a) => `primary ${a.primary}, fallback ${a.fallback}, appeal ${a.appeal}`).join(' | ') || 'none';

function settingWords(k: (typeof SETTINGS)[number], before: Rules, after: Rules, decimals: number): string {
  const ids = (r: Rules) => r.requireChecks.map(checkName).join(', ') || 'none';
  if (k === 'requireChecks') return `Checks every purchase must carry: before ${ids(before)}; after ${ids(after)}.`;
  if (k === 'mostPerJob') return `Most for one purchase: before ${shown(before.mostPerJob, decimals)} ${TOKEN}; after ${shown(after.mostPerJob, decimals)} ${TOKEN}.`;
  if (k === 'maxDeliverSec' || k === 'minOfferWindowSec') return `${k === 'maxDeliverSec' ? 'Longest delivery time' : 'Shortest offer window'}: before ${before[k] ?? 'none'} s; after ${after[k] ?? 'none'} s.`;
  if (k === 'acceptAdjudicators') return `Accepted adjudicators, who decide acceptance and release: before ${adjWords(before)}; after ${adjWords(after)}.`;
  return `${k}: before ${plain(jcs(before[k] ?? null), 60)}; after ${plain(jcs(after[k] ?? null), 60)}.`;
}

const vendorPolicy = (v: Vendor) => (v.policy === 'refuse' ? 'every purchase refused' : v.policy === 'ask' ? 'an approver decides each purchase' : "purchases within each task's limits");

export function allowsWords(current: Rules, next: Rules, c: RulesChange, decimals: number): string[] {
  const out: string[] = [];
  for (const id of c.tasksAdded) out.push(`New purchase ${taskWords(next.tasks.find((t) => t.id === id)!, next, decimals)}`);
  for (const id of c.tasksChanged) {
    const t = next.tasks.find((x) => x.id === id)!;
    out.push(`Changed purchase ${taskWords(t, next, decimals)}. Before: ${taskBefore(current.tasks.find((x) => x.id === id)!, t, current, decimals)}.`);
  }
  for (const id of c.tasksRemoved) out.push(`Removed purchase ${plain(id, 40)}: the new agent key can no longer buy it.`);
  for (const id of c.sellersAdded) {
    const v = next.vendors.find((x) => x.id === id)!;
    out.push(`New seller ${vendorWords(v, v.id)}: ${vendorPolicy(v)}.`);
  }
  for (const id of c.sellersChanged) {
    const v = next.vendors.find((x) => x.id === id)!;
    const was = current.vendors.find((x) => x.seller === v.seller)!;
    out.push(`Changed seller ${vendorWords(v, v.id)}: ${vendorPolicy(v)}. Before: ${vendorWords(was, was.id)}: ${vendorPolicy(was)}.`);
  }
  for (const id of c.sellersRemoved) {
    const v = current.vendors.find((x) => x.id === id);
    out.push(`Removed seller ${vendorWords(v, id)}: the new budget cannot pay it.`);
  }
  for (const k of c.settings) out.push(settingWords(k as (typeof SETTINGS)[number], current, next, decimals));
  return out;
}

export function alsoChanges(c: RulesChange): string[] {
  return [
    ...c.tasksChanged.map((t) => `the purchase ${t}`),
    ...c.tasksRemoved.map((t) => `removes the purchase ${t}`),
    ...c.sellersChanged.map((v) => `the seller ${v}`),
    ...c.sellersRemoved.map((v) => `removes the seller ${v}`),
    ...c.settings.map((k) => SETTING_NAMES[k] ?? k),
  ];
}

export function stagedFor(dir: string, current: Rules, query: string, adds: Adds = 'seller'): { name: string; bytes: Buffer; rules: Rules; added: Rules['vendors'] } {
  const q = lc(query).trim().replace(/^the\s+/, '');
  const folder = join(dir, 'staged');
  const found: Array<{ name: string; bytes: Buffer; rules: Rules; added: Rules['vendors'] }> = [];
  const unchanged: string[] = [];
  for (const name of existsSync(folder) ? readdirSync(folder).filter((n) => /^[A-Za-z0-9._-]{1,80}\.json$/.test(n)).sort() : []) {
    const bytes = readFileSync(join(folder, name));
    let rules: Rules;
    try { rules = checkRules(JSON.parse(bytes.toString('utf8'))); } catch { continue; }
    if (changesNothing(rulesChange(current, rules))) { unchanged.push(name); continue; }
    const added = rules.vendors.filter((v) => !current.vendors.some((x) => x.seller === v.seller));
    const match = adds === 'task'
      ? rules.tasks.some((t) => !current.tasks.some((x) => x.id === t.id) && lc(t.id) === q)
      : added.some((v) => [v.id, v.seller, v.name ?? '', ...(v.aliases ?? [])].map((x) => lc(x).replace(/^the\s+/, '')).includes(q));
    if (match) found.push({ name, bytes, rules, added });
  }
  const shownQuery = query.replace(/[^\x20-\x7e]/g, '?').slice(0, 60);
  if (found.length === 0) throw new Error(`no staged rules file adds a ${adds} named ${shownQuery}${unchanged.length ? `; ${unchanged.join(', ')} changes nothing in the current rules` : ''}`);
  if (found.length > 1) throw new Error(`${found.length} staged rules files add that ${adds}: keep one`);
  return found[0]!;
}

export async function planRules(dir: string, chain: OwnerChain, query: string, newFolder: (bytes: Buffer, name: string) => string, adds: Adds = 'seller'): Promise<Plan> {
  const c = readOwnerConfig(dir);
  const a = agentOf(c.agentLink);
  const currentBytes = readFileSync(join(c.agentLink, 'rules.json'));
  const current = checkRules(JSON.parse(currentBytes.toString('utf8')));
  const s = stagedFor(dir, current, query, adds);
  const changes = rulesChange(current, s.rules);
  if (changesNothing(changes) || rulesHash(s.bytes) === rulesHash(currentBytes)) throw new Error(`the staged rules file ${s.name} changes nothing in the current rules. Nothing changed.`);
  const g = await chain.grantOf(a.agent);
  if (!g || g.closed) throw new Error('the current agent has no open grant');
  const folder = newFolder(s.bytes, s.name);
  const n = agentOf(folder);
  if (n.vault !== c.vault) throw new Error('the new agent folder names another vault');
  if (await chain.grantOf(n.agent)) throw new Error('the new agent already holds a grant');
  const salt = rulesHash(s.bytes);
  const grantId = `0x${BigInt(grantIdOf(1n, n.agent, salt)).toString(16).padStart(64, '0')}`;
  const listed = new Set<string>();
  for (const v of current.vendors.filter((x) => x.policy !== 'refuse')) for (const adj of current.acceptAdjudicators) listed.add(lc(await chain.counterpartyOf(v.payout ?? v.seller, adj)));
  const usual = new Set(current.acceptAdjudicators.map((a) => ROLES.map((r) => lc(a[r])).join(',')));
  const sellers: NonNullable<Plan['sellers']> = [];
  for (const v of s.rules.vendors.filter((x) => x.policy !== 'refuse')) for (const adj of s.rules.acceptAdjudicators) {
    const counterparty = lc(await chain.counterpartyOf(v.payout ?? v.seller, adj));
    const was = current.vendors.find((x) => x.seller === v.seller);
    const roles = usual.has(ROLES.map((r) => lc(adj[r])).join(',')) ? [] : ROLES.filter((r) => !current.acceptAdjudicators.some((a) => lc(a[r]) === lc(adj[r])));
    sellers.push({
      vendor: v.id, ...(v.name ? { name: v.name } : {}), seller: v.seller, pays: v.payout ?? v.seller, primary: adj.primary, fallback: adj.fallback, appeal: adj.appeal, counterparty,
      ...(listed.has(counterparty) ? {} : { added: true }),
      ...(was?.policy === 'refuse' ? { firstPaid: true } : {}),
      ...(was && lc(was.payout ?? was.seller) !== lc(v.payout ?? v.seller) ? { payoutChanged: true } : {}),
      ...(usual.has(ROLES.map((r) => lc(adj[r])).join(',')) ? {} : { changedRoles: roles.length ? roles : [...ROLES] }),
    });
  }
  const closeOld = c.closeOldGrant && g.open === 0;
  const steps: Step[] = [{ call: 'grant', agent: n.agent, caps: g.caps, salt }, ...sellers.map((x) => ({ call: 'list' as const, grant: grantId, counterparty: x.counterparty })), ...(closeOld ? [{ call: 'close' as const, grant: g.id }] : [])];
  return { kind: 'rules', chainId: await chain.chainId(), vault: c.vault, agent: a.agent, grant: g.id, staged: s.name, rulesSha256: salt, newAgent: n.agent, newFolder: folder, sellers, changes, allows: allowsWords(current, s.rules, changes, c.decimals), closeOld, steps };
}

let grantIdOf: (parent: bigint, agent: string, salt: string) => string = () => { throw new Error('no grant id function'); };
export const setGrantIdOf = (f: typeof grantIdOf) => { grantIdOf = f; };

export function describePlan(p: Plan, decimals: number): string[] {
  const t = (c: Caps) => `${shown(c.perSpend, decimals)} per payment, ${shown(c.perPeriod, decimals)} per ${c.period} s, ${shown(c.lifetime, decimals)} lifetime, ${c.maxOpen} open deals`;
  if (p.kind === 'limits') return [`Change the limits of grant ${p.grant.slice(0, 10)}… for agent ${p.agent}:`, `  before: ${t(p.before!)}`, `  after:  ${t(p.after!)}`];
  return [
    `Adopt the staged rules ${p.staged} (SHA-256 ${p.rulesSha256}) with a new agent key ${p.newAgent}:`,
    `  a new grant with the current limits, salted with that SHA-256;`,
    ...(p.allows?.length ? ['What the new rules change, against the rules the agent runs now:', ...p.allows.map((l) => `  ${l}`)] : []),
    'Seller entries the new grant lists, one per seller and adjudicator set. Entries belong to one grant, so each is listed again; "kept" means the rules the agent runs now list the same entry:',
    ...p.sellers!.map((x) => `  ${x.added ? 'new' : 'kept'} entry for ${x.vendor}: pays ${x.pays ?? x.seller}${x.primary ? ` with primary adjudicator ${x.primary}` : ''}`),
    p.closeOld ? `  then close the old grant ${p.grant.slice(0, 10)}…, which retires agent ${p.agent}` : `  the old grant ${p.grant.slice(0, 10)}… stays open, as it is`,
  ];
}

export async function ownedByPasskey(chain: OwnerChain): Promise<boolean> {
  return chain.isContract(await chain.principal());
}

const dollars = (n: string) => `$${n.replace(/\B(?=(\d{3})+(?!\d))/g, ',')}`;

export function wholeDollars(base: string, decimals: number, what: string): string {
  const d = 10n ** BigInt(decimals);
  if (BigInt(base) % d !== 0n) throw new Error(`approve.crow.direct takes whole dollars, and ${what} ${shown(base, decimals)} is not a whole number. Nothing changed.`);
  return (BigInt(base) / d).toString();
}

export async function planApproval(dir: string, chain: OwnerChain, args: J, nowS = Math.floor(Date.now() / 1000), newFolder: (bytes: Buffer, name: string) => string = (b, n) => newAgentFolder(dir, b, n)): Promise<Approval> {
  const c = readOwnerConfig(dir);
  if (args?.kind === 'rules') return budgetApproval(c, await planRules(dir, chain, String(args.query), newFolder, addsOf(args)), nowS);
  if (c.decimals !== 6) throw new Error(`approve.crow.direct counts the token with 6 decimals, and owner.json says ${c.decimals}. Nothing changed.`);
  const a = agentOf(c.agentLink);
  if (a.vault !== c.vault) throw new Error('the current agent belongs to another vault');
  const g = await chain.grantOf(a.agent);
  if (!g || g.closed) throw new Error('the current agent has no open grant');
  const q: Array<[string, string]> = [['action', String(args?.kind)], ['vault', c.vault], ['grant', BigInt(g.id).toString()]];
  let says: string;
  let lines: string[];
  if (args?.kind === 'limits') {
    const p = await planLimits(dir, chain, { perPayment: String(args.perPayment), perDay: String(args.perDay), lifetime: String(args.lifetime) });
    if (p.after!.period !== 86400) throw new Error(`approve.crow.direct sets a per-day limit, and this grant counts its period in ${p.after!.period} s. Nothing changed.`);
    const per = wholeDollars(p.after!.perSpend, c.decimals, 'per payment');
    const day = wholeDollars(p.after!.perPeriod, c.decimals, 'per day');
    const total = wholeDollars(p.after!.lifetime, c.decimals, 'lifetime');
    q.push(['perPurchase', per], ['perDay', day], ['total', total]);
    says = `Change the agent's budget to ${dollars(per)} per purchase, ${dollars(day)} per day and ${dollars(total)} in total.`;
    lines = describePlan(p, c.decimals);
  } else if (args?.kind === 'pause' || args?.kind === 'resume') {
    says = args.kind === 'pause' ? "Pause the agent's spending until you resume it; money already in purchases is unaffected." : "Resume the agent's spending within its current limits.";
    lines = [`${args.kind === 'pause' ? 'Pause' : 'Resume'} grant ${g.id.slice(0, 10)}… for agent ${a.agent}`];
  } else {
    throw new Error('unknown change');
  }
  const expiresAt = nowS + LINK_LIFETIME_S;
  if (!c.approve.signed) q.push(['expires', String(expiresAt)]);
  const query = new URLSearchParams(q).toString();
  return { action: args.kind, says, lines, query, url: `${c.approve.base}/r?${query}`, expiresAt };
}

export function fundApproval(dir: string, usd: string, untilS: number, nowS = Math.floor(Date.now() / 1000)): Approval {
  const c = readOwnerConfig(dir);
  if (c.decimals !== 6) throw new Error(`approve.crow.direct counts the token with 6 decimals, and owner.json says ${c.decimals}. Nothing changed.`);
  if (!WHOLE_DOLLARS.test(usd)) throw new Error('fund takes whole dollars, such as 1044. Nothing changed.');
  if (!Number.isSafeInteger(untilS) || untilS <= nowS) throw new Error('the offer stops waiting for funds before the link could be used: no link was made. Nothing changed.');
  const a = agentOf(c.agentLink);
  if (a.vault !== c.vault) throw new Error('the current agent belongs to another vault');
  const expiresAt = Math.min(nowS + LINK_LIFETIME_S, untilS);
  const query = new URLSearchParams([['action', 'fund'], ['vault', c.vault], ['usd', usd]]).toString();
  const says = `Add ${dollars(usd)} to the vault, by bank transfer or card on Stripe's test page.`;
  return { action: 'fund', says, lines: [says], query, url: `${c.approve.base}/r?${query}`, expiresAt };
}

export async function fundCommand(dir: string, usd: string, untilS: number, o: { nowS?: number; signer?: () => Promise<SignMessage>; post?: Post } = {}): Promise<Approval> {
  const cfg = readOwnerConfig(dir);
  const ap = fundApproval(dir, usd, untilS, o.nowS);
  return openSignedRequest(cfg.approve.base, ap, await (o.signer ?? (() => agentSigner(cfg.agentLink)))(), o.post ?? httpPost);
}

function budgetApproval(c: OwnerConfig, p: Plan, nowS: number): Approval {
  const entries = [...new Set(p.sellers!.map((x) => [x.pays ?? x.seller, x.primary, x.fallback, x.appeal].map(lc).join(',')))];
  if (entries.some((e) => !e.split(',').every((a) => ADDRESS.test(a)))) throw new Error('a seller or its adjudicators are not four addresses. Nothing changed.');
  if (entries.length > MAX_LINK_SELLERS) throw new Error(`approve.crow.direct takes at most ${MAX_LINK_SELLERS} approved sellers in one budget, and the staged rules file ${p.staged} names ${entries.length} (one per seller and adjudicator set). Nothing changed.`);
  const q: Array<[string, string]> = [['action', 'budget'], ['vault', c.vault], ['agent', p.newAgent!], ['from', BigInt(p.grant).toString()], ['rules', p.rulesSha256!], ...entries.map((e): [string, string] => ['seller', e]), ...(p.closeOld ? [['close', '1'] as [string, string]] : [])];
  const expiresAt = nowS + LINK_LIFETIME_S;
  if (!c.approve.signed) q.push(['expires', String(expiresAt)]);
  const query = new URLSearchParams(q).toString();
  const details: string[] = [];
  const names = [...new Set(p.sellers!.map((x) => x.vendor))].map((v) => {
    const es = p.sellers!.filter((x) => x.vendor === v);
    const name = plain(es[0]!.name ?? v, 60);
    const tags = [
      ...(p.changes?.sellersAdded.includes(v) ? ['new'] : es.some((x) => x.firstPaid) ? ['paid for the first time'] : []),
      ...(es.some((x) => x.payoutChanged) ? ['paid at a new address'] : []),
      ...ROLES.filter((r) => es.some((x) => x.changedRoles?.includes(r))).map((r) => ROLE_WORDS[r]),
    ];
    if (tags.length) for (const x of es) details.push(`${name}: paid at ${lc(x.pays ?? x.seller)}; disputes decided by ${lc(x.primary)}, backup ${lc(x.fallback)}, appeals heard by ${lc(x.appeal)}`);
    return `${name}${tags.length ? ` (${tags.join(', ')})` : ''}`;
  });
  const t = p.changes;
  const tasks = t?.tasksAdded.length ? `, adding the purchase${t.tasksAdded.length > 1 ? 's' : ''} ${t.tasksAdded.join(', ')}` : '';
  const also = t ? alsoChanges(t) : [];
  const says = `Give a new agent key the current budget under the staged rules ${p.staged}${tasks}, paying only ${names.length === 1 ? 'one approved seller' : `${names.length} approved sellers`} (${names.join(', ')})${p.closeOld ? ', and close the old budget' : ''}.${also.length ? ` It also changes: ${also.join('; ')}.` : ''}`;
  return { action: 'budget', says, ...(details.length ? { details } : {}), lines: describePlan(p, c.decimals), query, url: `${c.approve.base}/r?${query}`, expiresAt, adopt: { newAgent: p.newAgent!, newFolder: p.newFolder! } };
}

export async function adoptIfLive(dir: string, chain: OwnerChain, folder: string): Promise<J> {
  const cfg = readOwnerConfig(dir);
  const at = resolve(folder);
  if (dirname(at) !== dirname(resolve(dir)) || !/^agent-[0-9a-f]{8}$/.test(basename(at))) throw new Error('the new agent folder is not one owner.ts made next to the owner folder');
  const n = agentOf(at);
  if (n.vault !== cfg.vault) throw new Error('the new agent folder names another vault');
  if (realpathSync(at) === realpathSync(cfg.agentLink)) return { status: 'done', newAgent: n.agent };
  if (!existsSync(join(at, PLANNED))) return { status: 'refused', why: 'owner.ts plan did not make this agent folder for a change waiting for approval, or the runner used it before' };
  const g = await chain.grantOf(n.agent);
  if (!g || g.closed) return { status: 'waiting' };
  const want = `0x${BigInt(grantIdOf(BigInt(g.parent), n.agent, rulesHash(readFileSync(join(at, 'rules.json'))))).toString(16).padStart(64, '0')}`;
  if (g.id !== want) return { status: 'refused', why: "the new agent's budget is not tied to its rules file" };
  const tmp = `${cfg.agentLink}.next`;
  if (existsSync(tmp)) unlinkSync(tmp);
  symlinkSync(at, tmp);
  renameSync(tmp, cfg.agentLink);
  unlinkSync(join(at, PLANNED));
  return { status: 'done', newAgent: n.agent, grant: g.id };
}

export const requestMessage = (query: string, expiresAt: number) => `Crow request\n${query}\nexpires ${expiresAt}`;

export type Post = (url: string, body: unknown) => Promise<{ status: number; json: J }>;
export type SignMessage = (message: string) => Promise<{ agent: string; signature: string }>;

export async function openSignedRequest(base: string, ap: Approval, sign: SignMessage, post: Post): Promise<Approval> {
  const s = await sign(requestMessage(ap.query, ap.expiresAt));
  const r = await post(`${base}/requests`, { query: ap.query, agent: s.agent, expiresAt: ap.expiresAt, signature: s.signature });
  const sentence = String(r.json?.sentence ?? '');
  const url = String(r.json?.url ?? '');
  if (r.status !== 201 || !/^[a-z]+( [a-z]+){2,7}$/.test(sentence) || !url.startsWith(`${base}/a/`)) throw new Error(`approve.crow.direct did not open the request (HTTP ${r.status}): ${String(r.json?.detail ?? r.json?.title ?? r.json?.error ?? '').replace(/[^\x20-\x7e]/g, '?').slice(0, 200)}`);
  return { ...ap, url, sentence };
}

export async function agentSigner(folder: string): Promise<SignMessage> {
  const { messageSigner } = await import('../../examples/procure-owner.ts');
  const s = messageSigner(String(readJson(join(folder, 'agent-key.json')).privateKey));
  if (s.address !== agentOf(folder).agent) throw new Error('agent-key.json does not hold the key agent.json names');
  return async (message) => ({ agent: s.address, signature: await s.sign(message) });
}

export const httpPost: Post = async (url, body) => {
  const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return { status: r.status, json: await r.json().catch(() => ({})) };
};

export function writePending(dir: string, p: Plan, args: J): string {
  const h = planHash(p);
  mkdirSync(join(dir, 'pending'), { recursive: true, mode: 0o700 });
  write600(join(dir, 'pending', `${h}.json`), { planHash: h, args, plan: p });
  return h;
}

export function recordApproval(dir: string, h: string, by: string, at: string): void {
  if (!HASH.test(h)) throw new Error('the plan hash is not 32 bytes of hex');
  if (!/^slack:T[A-Z0-9]+:[UW][A-Z0-9]+$/.test(by)) throw new Error('the approver is not a Slack user identity');
  const pending = join(dir, 'pending', `${h}.json`);
  if (!existsSync(pending)) throw new Error(`no pending plan ${h.slice(0, 10)}…`);
  if (existsSync(join(dir, 'results', `${h}.json`))) throw new Error(`plan ${h.slice(0, 10)}… was already decided`);
  mkdirSync(join(dir, 'requests'), { recursive: true, mode: 0o700 });
  const p = readJson(pending);
  write600(join(dir, 'requests', `${h}.json`), { planHash: h, args: p.args, approvedBy: by, at });
}

export type Confirm = (lines: string[], cfg: OwnerConfig) => Promise<`0x${string}` | null>;

export const localConfirm: Confirm = async (lines, cfg) => {
  for (const l of lines) process.stderr.write(`${l}\n`);
  if (cfg.key.op) {
    process.stderr.write('Confirm with 1Password (Touch ID) to sign, or cancel to refuse.\n');
    const r = spawnSync('op', ['read', '--no-newline', cfg.key.op], { encoding: 'utf8', stdio: ['inherit', 'pipe', 'pipe'], timeout: 120_000 });
    const k = String(r.stdout ?? '').trim();
    if (r.status === 0 && /^0x[0-9a-fA-F]{64}$/.test(k)) return k as `0x${string}`;
    if (!cfg.key.file) return null;
    process.stderr.write('1Password gave no key. The key file is the fallback.\n');
  }
  if (!cfg.key.file || !process.stdin.isTTY) return null;
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  const answer = await new Promise<string>((ok) => rl.question('Type yes to sign with the owner key file, anything else refuses: ', ok));
  rl.close();
  if (answer.trim() !== 'yes') return null;
  const k = String(readJson(resolve(cfg.key.file!)).privateKey ?? '');
  return /^0x[0-9a-fA-F]{64}$/.test(k) ? (k as `0x${string}`) : null;
};

export async function signRequest(dir: string, h: string, chain: OwnerChain, confirm: Confirm, replan: (args: J) => Promise<Plan>): Promise<J> {
  const done = (r: J) => { mkdirSync(join(dir, 'results'), { recursive: true, mode: 0o700 }); write600(join(dir, 'results', `${h}.json`), { planHash: h, at: new Date().toISOString(), ...r }); return r; };
  if (!HASH.test(h)) throw new Error('the plan hash is not 32 bytes of hex');
  if (existsSync(join(dir, 'results', `${h}.json`))) return { status: 'refused', why: 'this plan was already decided' };
  const reqFile = join(dir, 'requests', `${h}.json`);
  if (!existsSync(reqFile)) return { status: 'refused', why: 'no approved request for this plan' };
  const req = readJson(reqFile);
  const cfg = readOwnerConfig(dir);
  let p: Plan;
  try {
    p = await replan(req.args);
  } catch (e) {
    return done({ status: 'refused', why: `the plan cannot be made again: ${String((e as Error).message).slice(0, 200)}` });
  }
  if (planHash(p) !== h) return done({ status: 'refused', why: 'the change differs from the one shown and approved: the chain or the staged files changed since' });
  const key = await confirm([`Approved in Slack by ${req.approvedBy} at ${req.at}.`, ...describePlan(p, cfg.decimals), `Plan ${h}`], cfg);
  if (!key) return done({ status: 'refused', why: 'the owner did not confirm on the signing machine' });
  const txs: Array<{ call: string; tx: string }> = [];
  try {
    for (const step of p.steps) txs.push({ call: step.call, tx: await chain.send(step, key) });
  } catch (e) {
    return done({ status: 'failed', why: String((e as Error).message).replace(/[^\x20-\x7e]/g, '?').slice(0, 300), txs });
  }
  if (p.kind === 'rules' && p.newFolder) {
    const tmp = `${cfg.agentLink}.next`;
    if (existsSync(tmp)) unlinkSync(tmp);
    symlinkSync(p.newFolder, tmp);
    renameSync(tmp, cfg.agentLink);
  }
  return done({ status: 'done', txs, ...(p.newAgent ? { newAgent: p.newAgent } : {}) });
}

export function newAgentFolder(dir: string, bytes: Buffer, name: string): string {
  const cfg = readOwnerConfig(dir);
  const cur = agentOf(cfg.agentLink);
  const folder = join(dirname(resolve(dir)), `agent-${rulesHash(bytes).slice(2, 10)}`);
  if (!existsSync(join(folder, 'agent.json'))) {
    const staged = join(dir, 'staged', name);
    const r = spawnSync(process.execPath, ['--no-warnings', join(HERE, 'procure.ts'), 'setup', folder, '--vault', cur.vault, '--module', cur.module, '--rules', staged, '--vault-client', `${cur.vaultClient.dir}@${cur.vaultClient.commit}`], { encoding: 'utf8' });
    if (!existsSync(join(folder, 'agent.json'))) throw new Error(`setup failed (exit ${r.status}): ${String(r.stderr).trim().split('\n').at(-1) ?? ''}`);
  }
  if (realpathSync(folder) !== realpathSync(cfg.agentLink)) {
    const gas = join(cfg.agentLink, 'gas-key.json');
    const into = join(folder, 'gas-key.json');
    if (lstatSync(gas).isSymbolicLink()) {
      if (lstatSync(into, { throwIfNoEntry: false })) unlinkSync(into);
      symlinkSync(resolve(dirname(gas), readlinkSync(gas)), into);
    } else {
      copyFileSync(gas, into);
    }
  }
  return folder;
}

export const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';
const WHOLE_DOLLARS = /^[1-9][0-9]{0,9}$/;
const SETUP_DAYS = /^[1-9][0-9]{0,4}$/;
const ADDRESS = /^0x[0-9a-f]{40}$/;
const SETUP_FOLDER = /^agent-[0-9a-f]{8}$/;
export const SETUP_VAULT_NAME = 'Procurement';

export interface SetupWant { perPayment: string; perDay: string; lifetime: string; fund: string; days: string; by?: 'owner' | 'bot' }

export interface SetupChain {
  chainId(): Promise<number>;
  isVault(vault: string): Promise<boolean>;
  principalOf(vault: string): Promise<string>;
  isContract(address: string): Promise<boolean>;
  grantIn(vault: string, agent: string): Promise<(GrantState & { paused?: boolean }) | null>;
  allowList(): Promise<string>;
  ownerVaultOf(wallet: string): Promise<string>;
  allowed(vault: string, grant: string, sellerEntry: string): Promise<boolean>;
}

export function setupStaged(dir: string): { name: string; bytes: Buffer; rules: Rules } {
  const folder = join(dir, 'staged');
  const found: Array<{ name: string; bytes: Buffer; rules: Rules }> = [];
  for (const name of existsSync(folder) ? readdirSync(folder).filter((n) => /^[A-Za-z0-9._-]{1,80}\.json$/.test(n)).sort() : []) {
    const bytes = readFileSync(join(folder, name));
    try { found.push({ name, bytes, rules: checkRules(JSON.parse(bytes.toString('utf8'))) }); } catch { continue; }
  }
  if (found.length === 0) throw new Error('the staged rules folder holds no rules file, and the new vault takes its sellers from one: deploy with --staged and one rules file. Nothing changed.');
  if (found.length > 1) throw new Error(`the staged rules folder holds ${found.length} rules files (${found.map((f) => f.name).join(', ')}), and the new vault takes its sellers from one: keep one. Nothing changed.`);
  return found[0]!;
}

export function setupSellers(r: Rules): Array<{ vendor: string; entry: string }> {
  const out = new Map<string, string>();
  for (const v of r.vendors.filter((x) => x.policy !== 'refuse')) for (const a of r.acceptAdjudicators) {
    const four = [v.payout ?? v.seller, a.primary, a.fallback, a.appeal].map(lc);
    if (!four.every((x) => ADDRESS.test(x))) throw new Error(`the seller ${plain(v.id, 40)} or its adjudicators are not four addresses. Nothing changed.`);
    if (!out.has(four.join(','))) out.set(four.join(','), v.id);
  }
  return [...out].map(([entry, vendor]) => ({ vendor, entry }));
}

export function shareGasKey(from: string, folder: string): void {
  const gas = join(from, 'gas-key.json');
  const into = join(folder, 'gas-key.json');
  if (lstatSync(gas).isSymbolicLink()) {
    if (lstatSync(into, { throwIfNoEntry: false })) unlinkSync(into);
    symlinkSync(resolve(dirname(gas), readlinkSync(gas)), into);
  } else {
    copyFileSync(gas, into);
  }
}

export function setupAgentFolder(dir: string, staged: { name: string }): string {
  const cfg = readOwnerConfig(dir);
  const cur = readJson(join(cfg.agentLink, 'agent.json'));
  const folder = join(dirname(resolve(dir)), `agent-${randomBytes(4).toString('hex')}`);
  if (existsSync(folder)) throw new Error(`${basename(folder)} already exists. Nothing changed.`);
  const r = spawnSync(process.execPath, ['--no-warnings', join(HERE, 'procure.ts'), 'setup', folder, '--vault', ZERO_ADDRESS, '--module', lc(cur.module), '--rules', join(dir, 'staged', staged.name), '--vault-client', `${cur.vaultClient?.dir}@${cur.vaultClient?.commit}`], { encoding: 'utf8' });
  if (!existsSync(join(folder, 'agent.json'))) throw new Error(`setup failed (exit ${r.status}): ${String(r.stderr).trim().split('\n').at(-1) ?? ''}`);
  const made = readJson(join(folder, 'agent.json'));
  write600(join(folder, 'agent.json'), { ...cur, agent: lc(made.agent), vault: ZERO_ADDRESS });
  shareGasKey(cfg.agentLink, folder);
  return folder;
}

export async function planSetup(dir: string, want: SetupWant, o: { nowS?: number; signed?: boolean; makeFolder?: (staged: { name: string; bytes: Buffer }) => string } = {}): Promise<Approval> {
  const c = readOwnerConfig(dir);
  if (c.decimals !== 6) throw new Error(`approve.crow.direct counts the token with 6 decimals, and owner.json says ${c.decimals}. Nothing changed.`);
  for (const [k, label] of [['perPayment', 'per payment'], ['perDay', 'per day'], ['lifetime', 'lifetime'], ['fund', 'fund']] as const) {
    if (!WHOLE_DOLLARS.test(String(want[k]))) throw new Error(`${label} takes whole dollars from 1, such as 250. Nothing changed.`);
  }
  if (!SETUP_DAYS.test(String(want.days))) throw new Error('days takes a whole number from 1 to 99999. Nothing changed.');
  if (BigInt(want.perPayment) > BigInt(want.perDay) || BigInt(want.perDay) > BigInt(want.lifetime)) throw new Error('per payment must be at most per day, and per day at most the lifetime. Nothing changed.');
  if (c.wallets.length === 0) throw new Error(NO_OWNER);
  const nowS = o.nowS ?? Math.floor(Date.now() / 1000);
  const open = openSetup(dir, nowS, want.by === 'owner');
  if (open) throw new Error(`a vault setup is already waiting for approval (${basename(open)}): approve it, let its link expire, or have an owner cancel it with "cancel vault setup". Nothing changed.`);
  const s = setupStaged(dir);
  const sellers = setupSellers(s.rules);
  if (sellers.length === 0) throw new Error(`the staged rules file ${s.name} names no seller the vault could pay. Nothing changed.`);
  if (sellers.length > MAX_LINK_SELLERS) throw new Error(`approve.crow.direct takes at most ${MAX_LINK_SELLERS} approved sellers in one setup, and the staged rules file ${s.name} names ${sellers.length} (one per seller and adjudicator set). Nothing changed.`);
  const salt = rulesHash(s.bytes);
  const folder = (o.makeFolder ?? ((st) => setupAgentFolder(dir, st)))(s);
  const n = agentOf(folder);
  if (!ADDRESS.test(n.agent) || n.vault !== ZERO_ADDRESS) throw new Error('the new agent folder is not a fresh one with no vault. Nothing changed.');
  if (rulesHash(readFileSync(join(folder, 'rules.json'))) !== salt) throw new Error("the new agent folder's rules file is not the staged one. Nothing changed.");
  const q: Array<[string, string]> = [['action', 'setup'], ['agent', n.agent], ['vaultName', SETUP_VAULT_NAME], ['perPurchase', want.perPayment], ['perDay', want.perDay], ['total', want.lifetime], ['days', want.days], ['fund', want.fund], ['rules', salt], ['owner', 'registered'], ...sellers.map((x): [string, string] => ['seller', x.entry])];
  const expiresAt = nowS + LINK_LIFETIME_S;
  if (!(o.signed ?? c.approve.signed)) q.push(['expires', String(expiresAt)]);
  const query = new URLSearchParams(q).toString();
  const names = [...new Set(sellers.map((x) => x.vendor))];
  const says = `Create a new vault owned by your registered passkey, with a budget for Crow's new buying key: ${dollars(want.perPayment)} per purchase, ${dollars(want.perDay)} per day and ${dollars(want.lifetime)} in total for ${want.days} days, paying only ${names.length === 1 ? 'one approved seller' : `${names.length} approved sellers`} (${names.map((x) => plain(x, 40)).join(', ')}) from the staged rules ${s.name}, then add ${dollars(want.fund)} in test dollars.`;
  const lines = [
    `Set up a vault owned by a passkey for agent ${n.agent}:`,
    `  ${want.perPayment} per payment, ${want.perDay} per day, ${want.lifetime} lifetime, for ${want.days} days; fund ${want.fund}`,
    `  the budget is salted with the SHA-256 of the staged rules ${s.name}: ${salt}`,
    ...sellers.map((x) => `  approved seller ${plain(x.vendor, 40)}: ${x.entry}`),
  ];
  writeFileSync(join(folder, PLANNED), `${JSON.stringify({ kind: 'setup', newAgent: n.agent, rules: salt, staged: s.name, expiresAt, by: want.by === 'owner' ? 'owner' : 'bot', limits: { perPayment: want.perPayment, perDay: want.perDay, lifetime: want.lifetime, days: want.days }, sellers: sellers.map((x) => x.entry) })}\n`, { mode: 0o600, flag: 'wx' });
  return { action: 'setup', says, lines, query, url: `${c.approve.base}/r?${query}`, expiresAt, setup: { newAgent: n.agent, newFolder: folder, rulesSha256: salt } };
}

export async function setupCommand(dir: string, want: SetupWant, o: { nowS?: number; makeFolder?: (staged: { name: string; bytes: Buffer }) => string; signer?: (folder: string) => Promise<SignMessage>; post?: Post } = {}): Promise<Approval> {
  const cfg = readOwnerConfig(dir);
  const ap = await planSetup(dir, want, { ...o, signed: true });
  return openSignedRequest(cfg.approve.base, ap, await (o.signer ?? agentSigner)(ap.setup!.newFolder), o.post ?? httpPost);
}

function switchAgent(dir: string, cfg: OwnerConfig, at: string, vault: string): void {
  write600(join(at, 'agent.json'), { ...readJson(join(at, 'agent.json')), vault });
  const tmp = `${cfg.agentLink}.next`;
  if (existsSync(tmp)) unlinkSync(tmp);
  symlinkSync(at, tmp);
  renameSync(tmp, cfg.agentLink);
  unlinkSync(join(at, PLANNED));
}

export const SETUP_GRACE_S = 24 * 3600;

export function setupFolders(dir: string): Array<{ folder: string; rec: J }> {
  const parent = dirname(resolve(dir));
  return readdirSync(parent).filter((n) => SETUP_FOLDER.test(n)).flatMap((n) => {
    const mark = join(parent, n, PLANNED);
    if (!existsSync(mark)) return [];
    try { const rec = readJson(mark); return rec?.kind === 'setup' ? [{ folder: join(parent, n), rec }] : []; } catch { return []; }
  });
}

export function openSetup(dir: string, nowS: number, replaceBot = false): string | null {
  const cfg = readOwnerConfig(dir);
  let open: string | null = null;
  for (const { folder, rec } of setupFolders(dir)) {
    const current = realpathSync(folder) === realpathSync(cfg.agentLink);
    if (Number(rec.expiresAt) > nowS) {
      if (replaceBot && rec.by === 'bot' && !current) rmSync(folder, { recursive: true, force: true });
      else open = folder;
      continue;
    }
    if (Number(rec.expiresAt) + SETUP_GRACE_S < nowS && !current) rmSync(folder, { recursive: true, force: true });
  }
  return open;
}

export function cancelSetups(dir: string): string[] {
  const cfg = readOwnerConfig(dir);
  const gone: string[] = [];
  for (const { folder } of setupFolders(dir)) {
    if (realpathSync(folder) === realpathSync(cfg.agentLink)) continue;
    rmSync(folder, { recursive: true, force: true });
    gone.push(folder);
  }
  return gone;
}

export function setupAgentOf(dir: string, folder: string): { at: string; agent: string; rec: J } | { refused: string } {
  const at = resolve(folder);
  if (dirname(at) !== dirname(resolve(dir)) || !SETUP_FOLDER.test(basename(at))) throw new Error('the agent folder is not one owner.ts made next to the owner folder');
  const mark = join(at, PLANNED);
  const n = existsSync(join(at, 'agent.json')) ? agentOf(at) : null;
  const rec = n && existsSync(mark) ? readJson(mark) : null;
  if (!n || rec?.kind !== 'setup') return { refused: 'owner.ts setup did not make this agent folder for a vault waiting for approval, or the runner used it before' };
  if (n.agent !== lc(rec.newAgent)) return { refused: 'the agent folder holds another agent than the one the setup named' };
  return { at, agent: n.agent, rec };
}

type Candidate = { vault: string; principal: string; grant: GrantState };

async function checkCandidate(chain: SetupChain, v: string, agent: string, salt: string, list: string, nowS: number, rec: J): Promise<Candidate | string | null> {
  if (!(await chain.isVault(v))) return `${v} was not made by the Crow Vault factory`;
  const g = await chain.grantIn(v, agent);
  if (!g) return null;
  const principal = lc(await chain.principalOf(v));
  if (!(await chain.isContract(principal))) return `the vault ${v} is owned by a key (${principal}), not a contract wallet`;
  if (g.parent !== '1') return `the budget in ${v} sits under grant ${g.parent}, not directly under the vault's top level`;
  const want = `0x${BigInt(grantIdOf(BigInt(g.parent), agent, salt)).toString(16).padStart(64, '0')}`;
  if (g.id !== want) return `the budget in ${v} is not tied to the agent's rules file`;
  if (g.closed) return `the budget in ${v} is closed`;
  if (g.paused) return `the budget in ${v} is paused`;
  if (g.caps.expiresAt !== 0 && g.caps.expiresAt <= nowS) return `the budget in ${v} expired`;
  if (lc(g.caps.list) !== list) return `the budget in ${v} does not use the deployment's seller list ${list}`;
  const asked = rec.limits ?? {};
  const k = g.caps;
  if (k.perSpend !== units(String(asked.perPayment), 6) || k.perPeriod !== units(String(asked.perDay), 6) || k.lifetime !== units(String(asked.lifetime), 6) || k.period !== 86400 || k.mayDelegate) return `the budget in ${v} has other limits than the setup asked for`;
  const days = Number(asked.days) * 86400;
  const opened = Number(rec.expiresAt) - LINK_LIFETIME_S;
  if (k.expiresAt < opened + days || k.expiresAt > Number(rec.expiresAt) + days + 3600) return `the budget in ${v} ends at another time than the ${asked.days} days the setup asked for`;
  for (const entry of Array.isArray(rec.sellers) ? rec.sellers : []) {
    if (!(await chain.allowed(v, g.id, String(entry)))) return `the seller list of the budget in ${v} lacks the staged seller entry ${entry}`;
  }
  return { vault: v, principal, grant: g };
}

export const NO_OWNER = 'Register as the owner first: Crow takes a new vault only from an owner registered with their passkey, and no owner is registered yet. Ask "@Crow register owner", open the page, then deploy with the owner code it shows. Nothing changed.';

export const REGISTER_PATH = '/r?action=register';
export const REGISTER_LINK_LIFE_S = 3600;
export const REGISTER_SAYS = 'To register as the owner, open the page within an hour and create a passkey, or use the one you registered before. The page shows an owner code and a passkey name. If you deploy Crow yourself, the normal case, check at the deploy that it shows the same name. If someone else deploys, give them the code one way and say the name another way, for example aloud. Registering moves no money and approves nothing.';
const TOKEN_MESSAGE = (token: string, asked: 'owner' | 'bot', expiresAt: number) => `Crow owner registration\n${token}\nasked by ${asked}\nexpires ${expiresAt}`;
const PRUNE_MESSAGE = (vault: string, keep: string[], nonce: string, expiresAt: number) => `Crow owner passkeys to keep\n${vault.toLowerCase()}\n${[...keep].map((w) => w.toLowerCase()).sort().join(',')}\nnonce ${nonce}\nexpires ${expiresAt}`;
const CODE_WORDS = /^[a-z]+([ -][a-z]+){4}$/;
const BASE = /^(https:\/\/[a-z0-9.-]+(:\d+)?|http:\/\/(localhost|127\.0\.0\.1)(:\d+)?)$/;

export async function registerLink(dir: string, o: { nowS?: number; signer?: SignMessage; post?: Post; asked?: 'owner' | 'bot' } = {}): Promise<{ url: string; says: string; expiresAt: number }> {
  const cfg = readOwnerConfig(dir);
  const a = agentOf(cfg.agentLink);
  const token = randomBytes(32).toString('base64url');
  const expiresAt = (o.nowS ?? Math.floor(Date.now() / 1000)) + REGISTER_LINK_LIFE_S;
  const asked = o.asked ?? 'owner';
  const s = await (o.signer ?? (await agentSigner(cfg.agentLink)))(TOKEN_MESSAGE(token, asked, expiresAt));
  const r = await (o.post ?? httpPost)(`${cfg.approve.base}/owner/tokens`, { token, asked, agent: s.agent, vault: a.vault, expiresAt, signature: s.signature });
  if (r.status !== 201) throw new Error(`approve.crow.direct did not take the register link (HTTP ${r.status}): ${String(r.json?.detail ?? '').replace(/0x[0-9a-fA-F]+/g, '[hidden]').replace(/[^\x20-\x7e]/g, '?').slice(0, 200)}`);
  return { url: `${cfg.approve.base}${REGISTER_PATH}&t=${token}`, says: REGISTER_SAYS, expiresAt };
}

export async function prunePasskeys(dir: string, o: { nowS?: number; signer?: SignMessage; post?: Post } = {}): Promise<{ removed: number; kept: number }> {
  const cfg = readOwnerConfig(dir);
  const a = agentOf(cfg.agentLink);
  const expiresAt = (o.nowS ?? Math.floor(Date.now() / 1000)) + 300;
  const nonce = randomBytes(32).toString('base64url');
  const s = await (o.signer ?? (await agentSigner(cfg.agentLink)))(PRUNE_MESSAGE(a.vault, cfg.wallets, nonce, expiresAt));
  const r = await (o.post ?? httpPost)(`${cfg.approve.base}/owner/passkeys/prune`, { agent: s.agent, vault: a.vault, keep: cfg.wallets, nonce, expiresAt, signature: s.signature });
  if (r.status !== 200 || !Number.isInteger(r.json?.removed)) throw new Error(`approve.crow.direct did not clear the passkeys (HTTP ${r.status}): ${String(r.json?.detail ?? '').replace(/0x[0-9a-fA-F]+/g, '[hidden]').replace(/[^\x20-\x7e]/g, '?').slice(0, 200)}`);
  return { removed: r.json.removed, kept: cfg.wallets.length };
}

export type Ask = (question: string) => Promise<string>;

export async function registerOwner(config: string, code: string, o: { issuer: string; base?: string; post?: Post; ask: Ask; say: (line: string) => void; log: (line: string) => void }): Promise<{ added: boolean; passkeyName: string }> {
  const words = code.trim().toLowerCase().split(/[\s-]+/).filter(Boolean).join(' ');
  if (!CODE_WORDS.test(words)) throw new Error('the owner code is the five words the register page showed, such as brave-otter-paints-golden-lanterns. Nothing was written.');
  if (!ADDRESS.test(lc(o.issuer))) throw new Error("the server's current agent could not be read, so the code's issuer cannot be checked. Nothing was written.");
  const base = (o.base ?? APPROVE_BASE).replace(/\/+$/, '');
  if (!BASE.test(base)) throw new Error('the register page address is not an https origin, such as https://approve.crow.direct. Nothing was written.');
  const raw = readJson(config);
  if (raw?.owner?.server !== 'passkey' || !Array.isArray(raw.owner.owners) || raw.owner.owners.length === 0) throw new Error('the Slack config has no owner section for a vault owned by a passkey: add "owner" with the owners\' Slack IDs and "server": "passkey" first. Nothing was written.');
  const r = await (o.post ?? httpPost)(`${base}/owner/claim`, { code: words.split(' ').join('-') });
  if (r.status === 404) throw new Error('this owner code is not known, has expired or was already used. Register again on the page, then deploy with the new code. Nothing was written.');
  if (r.status === 503 && r.json?.type === 'full') throw new Error('Crow cannot take new owners right now, so nothing was written. The code still works for 30 minutes. To make room, clear the passkeys that are no longer owners: ssh crow@$CROW_RUNNER sudo -u crow-runner /usr/local/lib/crow/owner.sh prune-passkeys /srv/crow/agents/owner, then deploy again.');
  if (r.status !== 200) throw new Error(`the register page did not answer (HTTP ${r.status}): ${String(r.json?.detail ?? '').replace(/[^\x20-\x7e]/g, '?').slice(0, 200)} Nothing was written.`);
  const wallet = lc(r.json?.wallet);
  if (!ADDRESS.test(wallet)) throw new Error('the register page answered without a passkey. Nothing was written.');
  if (lc(r.json?.issuer) !== lc(o.issuer)) throw new Error("this owner code came from a register link Crow's agent on the server did not make. Ask @Crow for a new register link. Nothing was written.");
  const { passkeyName } = await import('../../apps/test-ramp/src/codes.ts');
  const name = passkeyName(wallet, words);
  if (r.json?.passkeyName !== name) throw new Error('the register page and this machine name the passkey differently, so the answer cannot be trusted. Nothing was written.');
  o.say('Owner registration');
  o.say(`  Owner code:    ${words}`);
  o.say(`  Passkey name:  ${name}`);
  o.say('The register page showed a passkey name with the code. If you registered yourself, the normal case, compare it with your page. If the owner is someone else, the name must reach you another way than the code, for example aloud. If it is not the name above, answer no.');
  const answer = await o.ask("Type yes to make this passkey an owner of Crow's vaults: ");
  if (answer.trim() !== 'yes') throw new Error('stopped: the answer was not yes. Nothing was written.');
  const wallets: string[] = Array.isArray(raw.owner.wallets) ? raw.owner.wallets.map(lc) : [];
  const had = wallets.includes(wallet);
  o.log(`${new Date().toISOString()} owner passkey "${name}" is wallet ${wallet}${had ? ', already listed' : ', added to owner.wallets'} in ${config}`);
  if (had) {
    o.say(`The passkey "${name}" was already an owner. Nothing changed.`);
    return { added: false, passkeyName: name };
  }
  const tmp = `${config}.tmp`;
  rmSync(tmp, { force: true });
  writeFileSync(tmp, `${JSON.stringify({ ...raw, owner: { ...raw.owner, wallets: [...wallets, wallet] } }, null, 2)}\n`, { mode: statSync(config).mode & 0o777 });
  renameSync(tmp, config);
  o.say(`Registered: the passkey "${name}" is an owner in the Slack config, and reaches the server with this deploy.`);
  return { added: true, passkeyName: name };
}

export async function adoptVault(dir: string, folder: string, chain: SetupChain, o: { nowS?: number; log?: (line: string) => void } = {}): Promise<J> {
  const cfg = readOwnerConfig(dir);
  const nowS = o.nowS ?? Math.floor(Date.now() / 1000);
  const at = resolve(folder);
  const cur = existsSync(join(at, 'agent.json')) ? agentOf(at) : null;
  if (cur && cur.vault !== ZERO_ADDRESS && !existsSync(join(at, PLANNED)) && dirname(at) === dirname(resolve(dir)) && realpathSync(at) === realpathSync(cfg.agentLink)) return { status: 'done', vault: cur.vault, newAgent: cur.agent };
  const s = setupAgentOf(dir, folder);
  if ('refused' in s) return { status: 'refused', why: s.refused };
  if (cfg.wallets.length === 0) return { status: 'refused', why: NO_OWNER };
  const salt = rulesHash(readFileSync(join(s.at, 'rules.json')));
  if (salt !== s.rec.rules) return { status: 'refused', why: "the new agent folder's rules file changed since the setup" };
  if (cur!.vault !== ZERO_ADDRESS) return { status: 'refused', why: 'the new agent folder already names a vault' };
  const id = await chain.chainId();
  if (id !== 84532 && id !== 31337) throw new Error(`the RPC answers chain ${id}: only Base Sepolia or a local chain`);
  const list = lc(await chain.allowList());
  if (!ADDRESS.test(list) || list === ZERO_ADDRESS) throw new Error("the deployment names no seller list, so a budget's list cannot be checked");
  const ok: Candidate[] = [];
  for (const w of cfg.wallets) {
    try {
      const v = lc(await chain.ownerVaultOf(w));
      if (!ADDRESS.test(v)) { o.log?.(`the vault of wallet ${w} is not an address`); continue; }
      const r = await checkCandidate(chain, v, s.agent, salt, list, nowS, s.rec);
      if (typeof r === 'string') o.log?.(r);
      else if (r && cfg.wallets.includes(r.principal)) ok.push(r);
      else if (r) o.log?.(`the vault ${v} is owned by ${r.principal}, not by wallet ${w}`);
    } catch (e) {
      o.log?.(`the vault of wallet ${w} could not be read: ${String((e as Error).message).replace(/[^\x20-\x7e]/g, '?').slice(0, 120)}`);
    }
  }
  if (ok.length > 1) return { status: 'refused', why: 'more than one registered owner approved a vault for this setup: ask a session which one Crow should use. Nothing changed.' };
  if (ok.length === 0) return { status: 'waiting' };
  const c = ok[0]!;
  switchAgent(dir, cfg, s.at, c.vault);
  const k = c.grant.caps;
  return { status: 'done', vault: c.vault, newAgent: s.agent, principal: c.principal, grant: c.grant.id, caps: { perPayment: shown(k.perSpend, cfg.decimals), perPeriod: shown(k.perPeriod, cfg.decimals), periodSec: k.period, lifetime: shown(k.lifetime, cfg.decimals), expiresAt: k.expiresAt } };
}

async function setupChainFor(dir: string): Promise<SetupChain> {
  const m = await import('../../examples/procure-owner.ts');
  setGrantIdOf(m.grantIdHex);
  const { createPublicClient, http, parseAbi, keccak256, encodeAbiParameters } = m;
  const { VAULT_ABI } = await import('../../examples/procure-chain.ts');
  const deployment = (chainId: number): J => {
    const dep = join(HERE, '..', '..', 'vault', 'deployments', `${chainId}.json`);
    if (!existsSync(dep)) throw new Error(`no Crow Vault deployment file ${basename(dep)}, so the factory and its seller list are unknown`);
    return readJson(dep);
  };
  const cfg = readOwnerConfig(dir);
  const a = readJson(join(cfg.agentLink, 'agent.json'));
  const pub = createPublicClient({ transport: http(process.env['CREST_RPC'] || a.rpc, { retryCount: 5, retryDelay: 1500 }) });
  const on = (vault: string) => m.ownerChain({ vault, folder: cfg.agentLink });
  return {
    chainId: () => on(cfg.vault).chainId(),
    isVault: async (vault) => {
      const factory = String(deployment(await pub.getChainId()).factory) as `0x${string}`;
      return Boolean(await pub.readContract({ address: factory, abi: parseAbi(['function isVault(address) view returns (bool)']), functionName: 'isVault', args: [vault as `0x${string}`] }));
    },
    principalOf: (vault) => on(vault).principal(),
    isContract: (x) => on(cfg.vault).isContract(x),
    grantIn: async (vault, agent) => {
      const id = (await pub.readContract({ address: vault as `0x${string}`, abi: VAULT_ABI, functionName: 'grantOf', args: [agent as `0x${string}`] })) as bigint;
      if (id === 0n) return null;
      const g = (await pub.readContract({ address: vault as `0x${string}`, abi: VAULT_ABI, functionName: 'getGrant', args: [id] })) as J;
      const c = g.caps;
      return { id: `0x${id.toString(16).padStart(64, '0')}`, parent: String(g.parent), closed: g.closed, paused: g.paused, open: Number(g.open), caps: { perSpend: String(c.perSpend), perPeriod: String(c.perPeriod), lifetime: String(c.lifetime), maxOpen: Number(c.maxOpen), period: Number(c.period), expiresAt: Number(c.expiresAt), mayDelegate: c.mayDelegate, list: String(c.list).toLowerCase() } };
    },
    allowList: async () => String(deployment(await pub.getChainId()).allowList ?? ''),
    allowed: async (vault, grant, entry) => {
      const four = entry.split(',') as [`0x${string}`, `0x${string}`, `0x${string}`, `0x${string}`];
      const counterparty = keccak256(encodeAbiParameters([{ type: 'address' }, { type: 'address' }, { type: 'address' }, { type: 'address' }], four));
      const list = String(deployment(await pub.getChainId()).allowList) as `0x${string}`;
      return Boolean(await pub.readContract({ address: list, abi: parseAbi(['function allowed(address vault, uint256 grant, bytes32 counterparty) view returns (bool)']), functionName: 'allowed', args: [vault as `0x${string}`, BigInt(grant), counterparty] }));
    },
    ownerVaultOf: async (wallet) => {
      const token = (await pub.readContract({ address: cfg.vault as `0x${string}`, abi: parseAbi(['function token() view returns (address)']), functionName: 'token' })) as `0x${string}`;
      const factory = String(deployment(await pub.getChainId()).factory) as `0x${string}`;
      return String(await pub.readContract({ address: factory, abi: parseAbi(['function addressOf(address principal, address token, bytes32 salt) view returns (address)']), functionName: 'addressOf', args: [wallet as `0x${string}`, token, keccak256(wallet as `0x${string}`)] }));
    },
  };
}

async function chainFor(dir: string): Promise<OwnerChain> {
  const m = await import('../../examples/procure-owner.ts');
  setGrantIdOf(m.grantIdHex);
  const cfg = readOwnerConfig(dir);
  return m.ownerChain({ vault: cfg.vault, folder: cfg.agentLink });
}

const addsOf = (args: J): Adds => (args?.adds === 'task' ? 'task' : 'seller');

export function replanner(dir: string, chain: OwnerChain) {
  return async (args: J): Promise<Plan> => {
    if (args?.kind === 'limits') return planLimits(dir, chain, { perPayment: String(args.perPayment), perDay: String(args.perDay), lifetime: String(args.lifetime) });
    if (args?.kind === 'rules') return planRules(dir, chain, String(args.query), (b, n) => newAgentFolder(dir, b, n), addsOf(args));
    throw new Error('unknown change');
  };
}

export async function planCommand(dir: string, chain: OwnerChain, args: J, o: { signer?: () => Promise<SignMessage>; post?: Post; nowS?: number; newFolder?: (bytes: Buffer, name: string) => string } = {}): Promise<J> {
  const cfg = readOwnerConfig(dir);
  const passkey = await ownedByPasskey(chain);
  if (cfg.passkeyOnly && !passkey) throw new Error(PASSKEY_ONLY);
  if (passkey) {
    let ap = await planApproval(dir, chain, args, o.nowS, o.newFolder);
    if (ap.adopt?.newFolder) writeFileSync(join(ap.adopt.newFolder, PLANNED), `${JSON.stringify({ newAgent: ap.adopt.newAgent, expiresAt: ap.expiresAt })}\n`, { mode: 0o600 });
    if (cfg.approve.signed) ap = await openSignedRequest(cfg.approve.base, ap, await (o.signer ?? (() => agentSigner(cfg.agentLink)))(), o.post ?? httpPost);
    return { approve: ap, lines: ap.lines };
  }
  if (args?.kind === 'pause' || args?.kind === 'resume') throw new Error(NO_KEY_PAUSE);
  const plan = await replanner(dir, chain)(args);
  return { planHash: writePending(dir, plan, args), lines: describePlan(plan, cfg.decimals), plan };
}

export async function main(argv: string[], o: { chain?: (dir: string) => Promise<OwnerChain> } = {}): Promise<number> {
  const [cmd, dirRaw, ...rest] = argv;
  if (!dirRaw) { console.error('owner.ts show|plan|request|status|sign|watch|adopt|setup|adopt-vault|register|prune-passkeys|fund <owner folder> …, or register-owner <Slack config> <owner code> --issuer <server agent>'); return 2; }
  const dir = resolve(dirRaw);
  if (cmd === 'register') {
    if (rest.length !== 1 || (rest[0] !== 'owner' && rest[0] !== 'bot')) throw new Error('register <owner folder> owner|bot');
    console.log(JSON.stringify({ register: await registerLink(dir, { asked: rest[0] }) }));
    return 0;
  }
  if (cmd === 'prune-passkeys') {
    if (rest.length) throw new Error('prune-passkeys <owner folder>');
    console.log(JSON.stringify(await prunePasskeys(dir)));
    return 0;
  }
  if (cmd === 'register-owner') {
    if (!process.stdin.isTTY) throw new Error('standard input is not a terminal: registering an owner needs a typed yes. Nothing was written.');
    const at = rest.indexOf('--issuer');
    const issuer = at >= 0 ? String(rest[at + 1] ?? '') : '';
    const code = rest.filter((_, i) => at < 0 || (i !== at && i !== at + 1)).join(' ');
    const rl = createInterface({ input: process.stdin, output: process.stderr });
    try {
      await registerOwner(dir, code, {
        issuer,
        ...(process.env['CROW_APPROVE_BASE'] ? { base: process.env['CROW_APPROVE_BASE'] } : {}),
        ask: (q) => new Promise((ok) => rl.question(q, ok)),
        say: (l) => process.stderr.write(`${l}\n`),
        log: (l) => appendFileSync(join(dirname(dir), 'owner-registrations.log'), `${l}\n`, { mode: 0o600 }),
      });
    } finally {
      rl.close();
    }
    return 0;
  }
  if (cmd === 'request') {
    const [h, by] = rest;
    recordApproval(dir, String(h), String(by), new Date().toISOString());
    console.log(JSON.stringify({ requested: h }));
    return 0;
  }
  if (cmd === 'status') {
    const f = join(dir, 'results', `${rest[0]}.json`);
    console.log(JSON.stringify(HASH.test(String(rest[0])) && existsSync(f) ? readJson(f) : { status: 'waiting' }));
    return 0;
  }
  if (cmd === 'setup') {
    const [perPayment, perDay, lifetime, fund, days, by, ...extra] = rest;
    if (extra.length || days === undefined || (by !== 'owner' && by !== 'bot')) throw new Error('setup <owner folder> <per payment> <per day> <lifetime> <fund> <days> owner|bot: whole dollars and whole days, then who asked');
    const ap = await setupCommand(dir, { perPayment: perPayment!, perDay: perDay!, lifetime: lifetime!, fund: fund!, days, by });
    console.log(JSON.stringify({ approve: ap, lines: ap.lines }));
    return 0;
  }
  if (cmd === 'fund') {
    const [usd, until, ...extra] = rest;
    if (extra.length || !usd || !/^[1-9][0-9]{9}$/.test(String(until))) throw new Error('fund <owner folder> <whole dollars> <until, unix seconds>');
    const ap = await fundCommand(dir, usd, Number(until));
    console.log(JSON.stringify({ fund: ap }));
    return 0;
  }
  if (cmd === 'cancel-setup') {
    console.log(JSON.stringify({ cancelled: cancelSetups(dir) }));
    return 0;
  }
  if (cmd === 'adopt-vault') {
    if (rest.length !== 1) throw new Error('adopt-vault <owner folder> <new agent folder>');
    const r = await adoptVault(dir, String(rest[0]), await setupChainFor(dir), { log: (l) => console.error(l) });
    console.log(JSON.stringify(r));
    return r.status === 'refused' ? 4 : 0;
  }
  const chain = await (o.chain ?? chainFor)(dir);
  const cfg = readOwnerConfig(dir);
  if (cfg.passkeyOnly && !(await ownedByPasskey(chain))) throw new Error(PASSKEY_ONLY);
  if (cmd === 'show') {
    const a = agentOf(cfg.agentLink);
    const g = await chain.grantOf(a.agent);
    const rules = checkRules(readJson(join(cfg.agentLink, 'rules.json')));
    console.log(JSON.stringify({ vault: cfg.vault, owner: (await ownedByPasskey(chain)) ? 'passkey' : 'key', agent: a.agent, grant: g?.id ?? null, caps: g ? { perPayment: shown(g.caps.perSpend, cfg.decimals), perPeriod: shown(g.caps.perPeriod, cfg.decimals), periodSec: g.caps.period, lifetime: shown(g.caps.lifetime, cfg.decimals), maxOpen: g.caps.maxOpen } : null, openDeals: g?.open ?? null, sellers: rules.vendors.map((v) => ({ id: v.id, name: v.name ?? null, seller: v.seller })) }));
    return 0;
  }
  if (cmd === 'plan') {
    const [kind, ...p] = rest;
    const args = kind === 'limits' ? { kind, perPayment: p[0], perDay: p[1], lifetime: p[2] } : kind === 'seller' ? { kind: 'rules', query: p.join(' ') } : kind === 'task' ? { kind: 'rules', query: p.join(' '), adds: 'task' } : kind === 'pause' || kind === 'resume' ? { kind } : null;
    if (!args) throw new Error('plan limits <per payment> <per day> <lifetime> | plan seller <name or address> | plan task <task id> | plan pause | plan resume');
    console.log(JSON.stringify(await planCommand(dir, chain, args)));
    return 0;
  }
  if (cmd === 'adopt') {
    const r = await adoptIfLive(dir, chain, String(rest[0]));
    console.log(JSON.stringify(r));
    return r.status === 'refused' ? 4 : 0;
  }
  if (cmd === 'sign') {
    const r = await signRequest(dir, String(rest[0]), chain, localConfirm, replanner(dir, chain));
    console.log(JSON.stringify(r));
    return r.status === 'done' ? 0 : 4;
  }
  if (cmd === 'watch') {
    console.error(`Watching ${join(dir, 'requests')} for changes approved in Slack. Each one asks for your confirmation here.`);
    for (;;) {
      for (const f of existsSync(join(dir, 'requests')) ? readdirSync(join(dir, 'requests')).filter((n) => /^0x[0-9a-f]{64}\.json$/.test(n)) : []) {
        const h = basename(f, '.json');
        if (existsSync(join(dir, 'results', f))) continue;
        const r = await signRequest(dir, h, chain, localConfirm, replanner(dir, chain));
        console.error(`${h.slice(0, 10)}…: ${r.status}${r.why ? ` (${r.why})` : ''}${r.txs ? ` ${r.txs.map((t: J) => `${t.call} ${t.tx}`).join(', ')}` : ''}`);
      }
      await new Promise((ok) => setTimeout(ok, 2000));
    }
  }
  console.error('owner.ts show|plan|request|status|sign|watch|adopt|setup|adopt-vault|register|prune-passkeys|fund <owner folder> …, or register-owner <Slack config> <owner code> --issuer <server agent>');
  return 2;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).then((c) => process.exit(c), (e) => { console.error(String((e as Error)?.message ?? e).replace(/[^\x20-\x7e\n]/g, '?').slice(0, 1000)); process.exit(1); });
}

