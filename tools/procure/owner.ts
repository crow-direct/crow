import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { jcs } from '../../examples/verify.ts';
import { checkRules, rulesHash, type Rules } from './rules.ts';

type J = any; // eslint-disable-line @typescript-eslint/no-explicit-any

export interface Caps { perSpend: string; perPeriod: string; lifetime: string; maxOpen: number; period: number; expiresAt: number; mayDelegate: boolean; list: string }
export interface GrantState { id: string; caps: Caps; open: number; closed: boolean }

export interface OwnerChain {
  chainId(): Promise<number>;
  grantOf(agent: string): Promise<GrantState | null>;
  counterpartyOf(payout: string, a: { primary: string; fallback: string; appeal: string }): Promise<string>;
  send(step: Step, key: `0x${string}`): Promise<string>;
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
  sellers?: Array<{ vendor: string; seller: string; counterparty: string }>;
  closeOld?: boolean;
  steps: Step[];
}

const HERE = dirname(fileURLToPath(import.meta.url));
const lc = (x: unknown) => String(x ?? '').toLowerCase();
const HASH = /^0x[0-9a-f]{64}$/;
export const planHash = (p: Plan) => `0x${createHash('sha256').update(jcs(p)).digest('hex')}`;
const readJson = (f: string) => JSON.parse(readFileSync(f, 'utf8'));
const write600 = (f: string, v: unknown) => { writeFileSync(`${f}.tmp`, `${JSON.stringify(v, null, 2)}\n`, { mode: 0o600 }); renameSync(`${f}.tmp`, f); };

export function readOwnerConfig(dir: string): OwnerConfig {
  const c = readJson(join(dir, 'owner.json'));
  if (!/^0x[0-9a-f]{40}$/.test(lc(c.vault))) throw new Error('owner.json names no vault');
  if (typeof c.agentLink !== 'string' || !c.agentLink.startsWith('/')) throw new Error('owner.json agentLink is an absolute path');
  if (!c.key || (typeof c.key.op !== 'string' && typeof c.key.file !== 'string')) throw new Error('owner.json key names an op:// reference or a file');
  if (c.key.op !== undefined && !/^op:\/\/[^\s]+$/.test(c.key.op)) throw new Error('owner.json key.op is an op:// reference');
  return { vault: lc(c.vault), agentLink: c.agentLink, key: c.key, decimals: Number.isInteger(c.decimals) ? c.decimals : 6, closeOldGrant: c.closeOldGrant === true };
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

export function stagedFor(dir: string, current: Rules, query: string): { name: string; bytes: Buffer; rules: Rules; added: Rules['vendors'] } {
  const q = lc(query).trim().replace(/^the\s+/, '');
  const folder = join(dir, 'staged');
  const found: Array<{ name: string; bytes: Buffer; rules: Rules; added: Rules['vendors'] }> = [];
  for (const name of existsSync(folder) ? readdirSync(folder).filter((n) => /^[A-Za-z0-9._-]{1,80}\.json$/.test(n)).sort() : []) {
    const bytes = readFileSync(join(folder, name));
    let rules: Rules;
    try { rules = checkRules(JSON.parse(bytes.toString('utf8'))); } catch { continue; }
    const added = rules.vendors.filter((v) => !current.vendors.some((x) => x.seller === v.seller));
    if (added.some((v) => [v.id, v.seller, v.name ?? '', ...(v.aliases ?? [])].map((x) => lc(x).replace(/^the\s+/, '')).includes(q))) found.push({ name, bytes, rules, added });
  }
  if (found.length === 0) throw new Error(`no staged rules file adds a seller named ${query.replace(/[^\x20-\x7e]/g, '?').slice(0, 60)}`);
  if (found.length > 1) throw new Error(`${found.length} staged rules files add that seller: keep one`);
  return found[0]!;
}

export async function planRules(dir: string, chain: OwnerChain, query: string, newFolder: (bytes: Buffer, name: string) => string): Promise<Plan> {
  const c = readOwnerConfig(dir);
  const a = agentOf(c.agentLink);
  const current = checkRules(readJson(join(c.agentLink, 'rules.json')));
  const s = stagedFor(dir, current, query);
  const g = await chain.grantOf(a.agent);
  if (!g || g.closed) throw new Error('the current agent has no open grant');
  const folder = newFolder(s.bytes, s.name);
  const n = agentOf(folder);
  if (n.vault !== c.vault) throw new Error('the new agent folder names another vault');
  if (await chain.grantOf(n.agent)) throw new Error('the new agent already holds a grant');
  const salt = rulesHash(s.bytes);
  const grantId = `0x${BigInt(grantIdOf(1n, n.agent, salt)).toString(16).padStart(64, '0')}`;
  const sellers: NonNullable<Plan['sellers']> = [];
  for (const v of s.rules.vendors.filter((x) => x.policy !== 'refuse')) for (const adj of s.rules.acceptAdjudicators) sellers.push({ vendor: v.id, seller: v.seller, counterparty: lc(await chain.counterpartyOf(v.payout ?? v.seller, adj)) });
  const closeOld = c.closeOldGrant && g.open === 0;
  const steps: Step[] = [{ call: 'grant', agent: n.agent, caps: g.caps, salt }, ...sellers.map((x) => ({ call: 'list' as const, grant: grantId, counterparty: x.counterparty })), ...(closeOld ? [{ call: 'close' as const, grant: g.id }] : [])];
  return { kind: 'rules', chainId: await chain.chainId(), vault: c.vault, agent: a.agent, grant: g.id, staged: s.name, rulesSha256: salt, newAgent: n.agent, newFolder: folder, sellers, closeOld, steps };
}

let grantIdOf: (parent: bigint, agent: string, salt: string) => string = () => { throw new Error('no grant id function'); };
export const setGrantIdOf = (f: typeof grantIdOf) => { grantIdOf = f; };

export function describePlan(p: Plan, decimals: number): string[] {
  const t = (c: Caps) => `${shown(c.perSpend, decimals)} per payment, ${shown(c.perPeriod, decimals)} per ${c.period} s, ${shown(c.lifetime, decimals)} lifetime, ${c.maxOpen} open deals`;
  if (p.kind === 'limits') return [`Change the limits of grant ${p.grant.slice(0, 10)}… for agent ${p.agent}:`, `  before: ${t(p.before!)}`, `  after:  ${t(p.after!)}`];
  return [
    `Adopt the staged rules ${p.staged} (SHA-256 ${p.rulesSha256}) with a new agent key ${p.newAgent}:`,
    `  a new grant with the current limits, salted with that SHA-256;`,
    ...p.sellers!.map((x) => `  approved seller ${x.vendor}: ${x.seller}`),
    p.closeOld ? `  then close the old grant ${p.grant.slice(0, 10)}…, which retires agent ${p.agent}` : `  the old grant ${p.grant.slice(0, 10)}… stays open, as it is`,
  ];
}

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
  if (realpathSync(folder) !== realpathSync(cfg.agentLink)) copyFileSync(join(cfg.agentLink, 'gas-key.json'), join(folder, 'gas-key.json'));
  return folder;
}

async function chainFor(dir: string): Promise<OwnerChain> {
  const m = await import('../../examples/procure-owner.ts');
  setGrantIdOf(m.grantIdHex);
  const cfg = readOwnerConfig(dir);
  return m.ownerChain({ vault: cfg.vault, folder: cfg.agentLink });
}

export function replanner(dir: string, chain: OwnerChain) {
  return async (args: J): Promise<Plan> => {
    if (args?.kind === 'limits') return planLimits(dir, chain, { perPayment: String(args.perPayment), perDay: String(args.perDay), lifetime: String(args.lifetime) });
    if (args?.kind === 'rules') return planRules(dir, chain, String(args.query), (b, n) => newAgentFolder(dir, b, n));
    throw new Error('unknown change');
  };
}

export async function main(argv: string[]): Promise<number> {
  const [cmd, dirRaw, ...rest] = argv;
  if (!dirRaw) { console.error('owner.ts show|plan|request|status|sign|watch <owner folder> …'); return 2; }
  const dir = resolve(dirRaw);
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
  const chain = await chainFor(dir);
  const cfg = readOwnerConfig(dir);
  if (cmd === 'show') {
    const a = agentOf(cfg.agentLink);
    const g = await chain.grantOf(a.agent);
    const rules = checkRules(readJson(join(cfg.agentLink, 'rules.json')));
    console.log(JSON.stringify({ vault: cfg.vault, agent: a.agent, grant: g?.id ?? null, caps: g ? { perPayment: shown(g.caps.perSpend, cfg.decimals), perPeriod: shown(g.caps.perPeriod, cfg.decimals), periodSec: g.caps.period, lifetime: shown(g.caps.lifetime, cfg.decimals), maxOpen: g.caps.maxOpen } : null, openDeals: g?.open ?? null, sellers: rules.vendors.map((v) => ({ id: v.id, name: v.name ?? null, seller: v.seller })) }));
    return 0;
  }
  if (cmd === 'plan') {
    const [kind, ...p] = rest;
    const args = kind === 'limits' ? { kind, perPayment: p[0], perDay: p[1], lifetime: p[2] } : kind === 'seller' ? { kind: 'rules', query: p.join(' ') } : null;
    if (!args) throw new Error('plan limits <per payment> <per day> <lifetime> | plan seller <name or address>');
    const plan = await replanner(dir, chain)(args);
    const h = writePending(dir, plan, args);
    console.log(JSON.stringify({ planHash: h, lines: describePlan(plan, cfg.decimals), plan }));
    return 0;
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
  console.error('owner.ts show|plan|request|status|sign|watch <owner folder> …');
  return 2;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).then((c) => process.exit(c), (e) => { console.error(String((e as Error)?.message ?? e).replace(/[^\x20-\x7e\n]/g, '?').slice(0, 1000)); process.exit(1); });
}

