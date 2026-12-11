import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { liveProvider, type Provider } from '../duet/providers.ts';
import { Secrets } from '../duet/record.ts';
import { addressOfKey, bindingOf, vaultBalance, grantId, grantPath, headroomProblems, newAgentKeys, rpcChainId, testChainProblem, viemReads, type GrantReads } from '../../examples/procure-chain.ts';
import { refusedTexts } from '../../examples/refused-checks.ts';
import { family } from './gate.ts';
import { checkRules, limitsFor, rulesHash, type Rules } from './rules.ts';
import { parseRequest } from './request.ts';
import { approveJob, jobOfRequest, REFUNDED, rehearsalKey, rehearsedToday, reporterTo, resumeJobs, runJob, showJob, stageRefund, takeNotices, takeRelay, type ApproveEnd, type RefundStaged, type Approver, type Env, type JobEnd, type Prices, type Reporter, type State } from './runner.ts';
import { pinProblem, vaultBuyClient } from './vaultbuy.ts';

type J = any; // eslint-disable-line @typescript-eslint/no-explicit-any
type Vendor = 'anthropic' | 'deepseek';

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const ADDRESS = /^0x[0-9a-f]{40}$/;

export interface AgentFile {
  version: 1;
  agent: string;
  vault: string;
  module: string;
  chainId: number;
  rpc: string;
  operators: string[];
  buyer: { vendor: Vendor; model: string };
  classifier: { vendor: Vendor; model: string };
  vaultClient: { dir: string; commit: string };
  deployment?: string;
  prices?: Prices;
}

export function modelProblem(spec: { vendor: string; model: string }, what: string): string | null {
  if (spec.vendor !== 'anthropic' && spec.vendor !== 'deepseek') return `${what}: the vendor is anthropic or deepseek (any OpenAI-compatible API), not ${spec.vendor}`;
  const m = spec.model;
  if (!/^[A-Za-z0-9][A-Za-z0-9._:@/-]{1,120}$/.test(m)) return `${what}: ${m} is not a model ID`;
  if (/(^|[-_:@/.])latest$/i.test(m) || !/[0-9]/.test(m)) return `${what}: ${m} names no version; name an exact model ID, never latest or an alias`;
  return null;
}

export function parseModel(s: string | undefined, what: string): { vendor: Vendor; model: string } {
  const m = /^(anthropic|deepseek):(.+)$/.exec(s ?? '');
  if (!m) throw new Error(`${what} is vendor:model, such as anthropic:claude-opus-5-5 or deepseek:deepseek-v4-pro`);
  const spec = { vendor: m[1] as Vendor, model: m[2]! };
  const p = modelProblem(spec, what);
  if (p) throw new Error(p);
  return spec;
}

export function checkAgentFile(a: J): AgentFile {
  const bad = (why: string) => { throw new Error(`agent.json: ${why}`); };
  if (a?.version !== 1) bad('version is 1');
  for (const k of ['agent', 'vault', 'module']) if (!ADDRESS.test(String(a[k]))) bad(`${k} is an address`);
  if (a.chainId !== 31337 && a.chainId !== 11155111) bad('chainId is 31337 (a local chain) or 11155111 (Sepolia): test chains only');
  if (!Array.isArray(a.operators) || a.operators.length === 0) bad('operators lists the operator nodes');
  for (const w of ['buyer', 'classifier'] as const) { const p = modelProblem(a[w] ?? {}, w); if (p) bad(p); }
  if (family(a.buyer.vendor, a.buyer.model) === family(a.classifier.vendor, a.classifier.model)) bad('the classifier is from the same model family as the buyer; pick another family');
  if (typeof a.vaultClient?.dir !== 'string' || !/^[0-9a-f]{40}$/.test(String(a.vaultClient?.commit))) bad('vaultClient names a checkout and a full commit');
  return a as AgentFile;
}

const readJson = (f: string) => JSON.parse(readFileSync(f, 'utf8'));
const write600 = (f: string, v: unknown) => { writeFileSync(f, `${JSON.stringify(v, null, 2)}\n`, { mode: 0o600 }); chmodSync(f, 0o600); };

export function loadFolder(folder: string): { agent: AgentFile; rules: Rules; rulesBytes: Buffer } {
  const agent = checkAgentFile(readJson(join(folder, 'agent.json')));
  const rulesBytes = readFileSync(join(folder, 'rules.json'));
  return { agent, rules: checkRules(JSON.parse(rulesBytes.toString('utf8'))), rulesBytes };
}

export function setupLines(agent: AgentFile, rules: Rules, rulesBytes: Buffer, gas: string): string[] {
  const salt = rulesHash(rulesBytes);
  const lines = [
    `Setup wrote the agent's keys in mode 0600. Nothing was sent. The owner signs these from its own wallet (site/vault.txt, steps 3 to 6):`,
    `  VAULT=${agent.vault} MODULE=${agent.module} AGENT=${agent.agent} GRANT_SALT=${salt}`,
    `  the grant, with the rules file's SHA-256 as its salt and a seller list (LIST) that is not 0:`,
    `  cast send $VAULT "grant(uint256,address,(uint128,uint128,uint128,uint32,uint32,uint40,bool,address),bytes32,bytes)" 1 $AGENT "($PER_DEAL,$PER_DAY,$TOTAL,$OPEN,86400,0,false,$LIST)" $GRANT_SALT 0x`,
    `  GRANT=$(cast keccak $(cast abi-encode "f(uint256,address,bytes32)" 1 $AGENT $GRANT_SALT))`,
    `  one seller-list entry per approved vendor and accepted adjudicator set:`,
  ];
  for (const v of rules.vendors.filter((x) => x.policy !== 'refuse')) for (const a of rules.acceptAdjudicators) {
    lines.push(`  cast send $LIST "set(address,uint256,bytes32,bool,bytes)" $VAULT $GRANT $(cast call $MODULE "counterpartyOf(address,address,address,address)(bytes32)" ${v.seller} ${a.primary} ${a.fallback} ${a.appeal}) true 0x   # ${v.id}`);
  }
  lines.push(`  a little Sepolia ETH for the gas helper ${gas}, which pays each funding and gains nothing.`);
  lines.push(`Then: node tools/procure/procure.ts check <folder>`);
  return lines;
}

function setup(argv: string[]): number {
  const [folderRaw, ...rest] = argv;
  const flag = (name: string) => { const i = rest.indexOf(`--${name}`); return i < 0 ? undefined : rest[i + 1]; };
  if (!folderRaw) throw new Error('setup <folder> --vault 0x… --module 0x… --rules <file> --vault-client <dir>@<commit> [--model anthropic:claude-opus-5-5] [--classifier deepseek:deepseek-v4-pro] [--chain-id 11155111] [--rpc <url>] [--operators <url,url>]');
  const folder = resolve(folderRaw);
  if (existsSync(join(folder, 'agent-key.json'))) throw new Error(`${folder} already holds an agent key: setup never replaces one`);
  const [dir, commit] = (flag('vault-client') ?? '').split('@');
  const rulesFile = flag('rules');
  if (!rulesFile) throw new Error('--rules names the rules file');
  const rulesBytes = readFileSync(rulesFile);
  const rules = checkRules(JSON.parse(rulesBytes.toString('utf8')));
  const keys = newAgentKeys();
  const agent = checkAgentFile({
    version: 1, agent: keys.agent.address, vault: String(flag('vault') ?? '').toLowerCase(), module: String(flag('module') ?? '').toLowerCase(),
    chainId: Number(flag('chain-id') ?? 11155111), rpc: flag('rpc') ?? 'https://ethereum-sepolia-rpc.publicnode.com',
    operators: (flag('operators') ?? 'https://api.crow.direct,https://api2.crow.direct').split(',').map((s) => s.trim()),
    buyer: parseModel(flag('model') ?? 'anthropic:claude-opus-5-5', '--model'), classifier: parseModel(flag('classifier') ?? 'deepseek:deepseek-v4-pro', '--classifier'),
    vaultClient: { dir: resolve(dir ?? ''), commit: commit ?? '' },
  });
  const pin = pinProblem(agent.vaultClient.dir, agent.vaultClient.commit);
  if (pin) throw new Error(pin);
  mkdirSync(dirname(folder), { recursive: true });
  const build = mkdtempSync(join(dirname(folder), `.${basename(folder)}.setup-`));
  try {
    chmodSync(build, 0o700);
    write600(join(build, 'agent-key.json'), { privateKey: keys.agent.privateKey, encryptionSecretKey: keys.agent.encryptionSecretKey });
    write600(join(build, 'deal-key.json'), { encryptionSecretKey: keys.deal.encryptionSecretKey });
    write600(join(build, 'gas-key.json'), { privateKey: keys.gas.privateKey });
    write600(join(build, 'agent.json'), agent);
    copyFileSync(rulesFile, join(build, 'rules.json'));
    chmodSync(join(build, 'rules.json'), 0o600);
    renameSync(build, folder);
  } catch (e) {
    rmSync(build, { recursive: true, force: true });
    if (existsSync(join(folder, 'agent-key.json'))) throw new Error(`${folder} already holds an agent key: setup never replaces one`);
    throw e;
  }
  for (const l of setupLines(agent, rules, rulesBytes, keys.gas.address)) console.log(l);
  console.log('The owner keeps a copy of deal-key.json: it opens the delivered work if the owner steps in on a deal.');
  return 3;
}

export function childEnv(folder: string, agent: AgentFile, env: NodeJS.ProcessEnv): Record<string, string> {
  const gas = readJson(join(folder, 'gas-key.json')).privateKey as string;
  return {
    PATH: env['PATH'] ?? '/usr/bin:/bin', HOME: env['HOME'] ?? folder,
    HOLDBACK_ROOT: ROOT, HOLDBACK_OPERATORS: agent.operators.join(','),
    CREST_RPC: env['CREST_RPC'] || agent.rpc, CREST_VAULT: agent.vault, CREST_MODULE: agent.module, CREST_AGENT: agent.agent,
    CREST_KEY_FILE: join(folder, 'agent-key.json'), CREST_STORE: join(folder, 'store'), CREST_GAS_KEY: gas,
    CREST_BUYER: 'vault', CREST_DEAL_KEY_FILE: join(folder, 'deal-key.json'),
    ...(agent.deployment ? { HOLDBACK_DEPLOYMENT: readFileSync(agent.deployment, 'utf8') } : {}),
  };
}

export function secretsOf(folder: string, env: NodeJS.ProcessEnv): Secrets {
  const s = new Secrets();
  for (const f of ['agent-key.json', 'deal-key.json', 'gas-key.json']) for (const v of Object.values(readJson(join(folder, f)))) s.add(String(v));
  for (const [k, v] of Object.entries(env)) if (/KEY|TOKEN|SECRET|CREDENTIAL/.test(k)) s.add(v);
  if (env['CREST_RPC']) s.add(env['CREST_RPC']);
  return s;
}

export function providers(agent: AgentFile, env: NodeJS.ProcessEnv): { buyer: Provider; classifier: Provider } {
  const buyer = liveProvider(agent.buyer.vendor, agent.buyer.model, env);
  const classifier = liveProvider(agent.classifier.vendor, agent.classifier.model, env);
  if (typeof buyer === 'string') throw new Error(`the buyer model: ${buyer}`);
  if (typeof classifier === 'string') throw new Error(`the classifier: ${classifier}`);
  return { buyer, classifier };
}

export async function onTestChain(agent: AgentFile, env: NodeJS.ProcessEnv): Promise<void> {
  const problem = testChainProblem(await rpcChainId(env['CREST_RPC'] || agent.rpc), agent.chainId);
  if (problem) throw new Error(`${problem}: nothing is sent`);
}

export async function check(folder: string, env = process.env): Promise<J> {
  const { agent, rules, rulesBytes } = loadFolder(folder);
  await onTestChain(agent, env);
  const key = readJson(join(folder, 'agent-key.json')).privateKey as string;
  if (addressOfKey(key) !== agent.agent) throw new Error('agent-key.json does not hold the key agent.json names');
  const binding = await bindingOf(viemReads(env['CREST_RPC'] || agent.rpc, agent.vault), agent.agent, rulesHash(rulesBytes), Math.floor(Date.now() / 1000));
  const pin = pinProblem(agent.vaultClient.dir, agent.vaultClient.commit);
  const limits = pin ? null : await vaultBuyClient({ checkout: agent.vaultClient.dir, commit: agent.vaultClient.commit, env: childEnv(folder, agent, env) }).limits?.();
  return { agent: agent.agent, limits, vault: agent.vault, rulesSha256: rulesHash(rulesBytes), binding, vaultClient: pin ?? `pinned at ${agent.vaultClient.commit.slice(0, 12)}`, buyer: agent.buyer, classifier: agent.classifier, vendors: rules.vendors.map((v) => `${v.id} (${v.policy})`), tasks: rules.tasks.map((t) => `${t.id}: ${t.policy}, auto up to ${t.autoLimit}, most ${t.most} base units`) };
}

export async function rulesCovered(reads: GrantReads, agent: string, rulesBytes: Buffer): Promise<{ covered: boolean; rulesSha256: string; grant?: string; why?: string }> {
  const rulesSha256 = rulesHash(rulesBytes);
  const id = await reads.grantOf(agent);
  if (id === 0n) return { covered: false, rulesSha256, why: `the agent ${agent} holds no grant in the vault` };
  const g = await reads.getGrant(id);
  if (grantId(BigInt(g.parent), agent, rulesSha256) !== id) return { covered: false, rulesSha256, why: "these rules are not the ones the owner approved: their SHA-256 is not the salt in the agent's grant" };
  return { covered: true, rulesSha256, grant: `0x${id.toString(16).padStart(64, '0')}` };
}

export async function covered(folder: string, env = process.env): Promise<{ covered: boolean; rulesSha256: string; grant?: string; why?: string }> {
  const agent = checkAgentFile(readJson(join(folder, 'agent.json')));
  const rulesBytes = readFileSync(join(folder, 'rules.json'));
  checkRules(JSON.parse(rulesBytes.toString('utf8')));
  await onTestChain(agent, env);
  return rulesCovered(viemReads(env['CREST_RPC'] || agent.rpc, agent.vault), agent.agent, rulesBytes);
}

export function keyProblem(folder: string, agent: AgentFile): string | null {
  const raw = readJson(join(folder, 'agent-key.json'))?.privateKey;
  const key = typeof raw === 'string' ? raw : '';
  if (!/^0x[0-9a-fA-F]{64}$/.test(key) || addressOfKey(key) !== agent.agent) return `agent-key.json does not hold the key of the agent agent.json names (${agent.agent}), so the vault would charge a grant that is not the one tied to these rules. Nothing is sent: put this folder's own agent-key.json in place`;
  return null;
}

function envFor(folder: string, env: NodeJS.ProcessEnv, also?: Reporter, jobId?: string): Env & { agent: AgentFile } {
  const { agent, rules, rulesBytes } = loadFolder(folder);
  const wrongKey = keyProblem(folder, agent);
  if (wrongKey) throw new Error(wrongKey);
  const secrets = secretsOf(folder, env);
  const report: Reporter = jobId ? reporterTo(folder, jobId, (l) => { console.log(JSON.stringify(l)); also?.(l); }) : (l) => { console.log(JSON.stringify(l)); also?.(l); };
  const vault = vaultBuyClient({ checkout: agent.vaultClient.dir, commit: agent.vaultClient.commit, env: childEnv(folder, agent, env), credential: (n) => env[n], log: (l) => console.error(secrets.scrub(l)) });
  const reads = viemReads(env['CREST_RPC'] || agent.rpc, agent.vault);
  return { agent, folder, rules, rulesBytes, secrets, report, vault, refusedTexts, chain: (salt) => bindingOf(reads, agent.agent, salt, Math.floor(Date.now() / 1000)), headroom: async (amount) => headroomProblems(await grantPath(reads, agent.agent), amount, Math.floor(Date.now() / 1000)), balance: vaultBalance(env['CREST_RPC'] || agent.rpc, agent.vault) };
}

export function tasksOf(rules: Rules): J[] {
  return rules.tasks.filter((t) => t.policy !== 'refuse' && rules.vendors.find((v) => v.id === t.vendor)?.policy !== 'refuse').map((t) => {
    const v = rules.vendors.find((x) => x.id === t.vendor)!;
    return { task: t.id, seller: v.name ?? v.id, fields: t.scope, mostBaseUnits: limitsFor(rules, t, []).budget.toString() };
  });
}

export function rehearsedBefore(folder: string, job: string, nowMs = Date.now()): J | undefined {
  const { rules } = loadFolder(folder);
  const p = parseRequest(job, rules, Math.floor(nowMs / 1000));
  return p.ok ? rehearsedToday(folder, rehearsalKey(p.task.id, p.scope, p.budget), nowMs) : undefined;
}

export async function runFolder(folder: string, job: string, o: { jobId: string; requester?: string; ask?: boolean; approve?: Approver; also?: Reporter; env?: NodeJS.ProcessEnv; signal?: AbortSignal; sellerConsent?: string; rehearse?: boolean }): Promise<JobEnd> {
  const env = o.env ?? process.env;
  const e = envFor(folder, env, o.also, o.jobId);
  await onTestChain(e.agent, env);
  return runJob({
    ...e, job, jobId: o.jobId, ...(o.requester ? { requester: o.requester } : {}),
    models: () => providers(e.agent, env),
    fetchCard: async (url) => { const r = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(15_000) }); return (await r.text()).slice(0, 200_000); },
    ...(e.agent.prices ? { prices: e.agent.prices } : {}), ...(o.ask ? { ask: true } : {}), ...(o.approve ? { approve: o.approve } : {}), ...(o.signal ? { signal: o.signal } : {}), ...(o.sellerConsent ? { sellerConsent: o.sellerConsent } : {}), ...(o.rehearse ? { rehearse: true } : {}),
  });
}

export async function approveFolder(folder: string, requestId: string, answer: 'fund' | 'skip', by: string, env = process.env): Promise<ApproveEnd> {
  const base = envFor(folder, env);
  await onTestChain(base.agent, env);
  const jobId = jobOfRequest(folder, requestId)?.jobId;
  const e = jobId ? envFor(folder, env, undefined, jobId) : base;
  return approveJob({ ...e, requestId, answer, by });
}

export const REFUND_ANSWER_MAX = 65_536;

export async function refundFolder(folder: string, jobId: string, answer: J, env = process.env): Promise<RefundStaged> {
  const e = envFor(folder, env, undefined, jobId);
  await onTestChain(e.agent, env);
  return stageRefund({ ...e, relay: true, jobId, answer });
}

const EXIT: Record<State, number> = { released: 0, refunded: 4, settled: 0, needs_approval: 3, needs_funds: 3, declined: 4, refused: 4, not_bought: 4, vault_refused: 5, rehearsed: 0, unknown: 1 };

export const terminalApprover: Approver = async (req) => {
  if (!process.stdin.isTTY) return 'skip';
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  const answer = await new Promise<string>((ok) => rl.question(`Fund ${req.total} base units for ${req.task} from ${req.vendor} (${req.why.join('; ')})? Type fund to pay, anything else skips: `, ok));
  rl.close();
  return answer.trim() === 'fund' ? 'fund' : 'skip';
};

function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(`--${name}`);
  if (i < 0) return undefined;
  const v = args[i + 1];
  args.splice(i, 2);
  return v;
}

async function readStdin(): Promise<string> {
  let s = '';
  for await (const c of process.stdin) s += c;
  return s;
}

export async function main(argv: string[]): Promise<number> {
  const [cmd, folder, ...rest] = argv;
  if (cmd === 'setup') return setup(argv.slice(1));
  if (!folder || !['check', 'covered', 'run', 'rehearse', 'tasks', 'resume', 'approve', 'show', 'notices', 'refund'].includes(cmd ?? '')) {
    console.error('node tools/procure/procure.ts setup|check|covered|run|rehearse|tasks|approve|show|refund|resume <folder> …\n  run <folder> --job-id <id> [--requester <id>] [--seller-consent <task>] [--ask] "<job>" | -\n  rehearse <folder> --job-id <id> [--requester <id>] [--reuse-today] "<buy lines>" | -\n  tasks <folder>\n  approve <folder> <request> fund|skip --by <identity>\n  show <folder> <job> status|details|why|work|chart\n  refund <folder> <job> - (the seller\'s signed full refund, as its POST /deals/<id>/refund answered, on stdin)');
    return 2;
  }
  const dir = resolve(folder);
  if (cmd === 'check') {
    const c = await check(dir);
    console.log(JSON.stringify(c, null, 2));
    return c.binding.ok && !String(c.vaultClient).includes('not') ? 0 : 1;
  }
  if (cmd === 'covered') {
    const c = await covered(dir);
    console.log(JSON.stringify(c));
    return c.covered ? 0 : 4;
  }
  if (cmd === 'run') {
    const args = [...rest];
    const jobId = flag(args, 'job-id') ?? `j-${new Date().toISOString().replace(/[-:]/g, '').slice(0, 15)}-${Math.random().toString(16).slice(2, 8)}`;
    const requester = flag(args, 'requester');
    const sellerConsent = flag(args, 'seller-consent');
    const ask = args.includes('--ask');
    const words = args.filter((a) => a !== '--ask');
    const job = words.length === 1 && words[0] === '-' ? await readStdin() : words.join(' ');
    if (!job.trim()) throw new Error('run takes the job: plain words, or "buy" lines, or - to read them from stdin');
    const end = await runFolder(dir, job, { jobId, ...(requester ? { requester } : {}), ...(sellerConsent ? { sellerConsent } : {}), ask, ...(ask ? { approve: terminalApprover } : {}) });
    return EXIT[end.state];
  }
  if (cmd === 'tasks') {
    for (const t of tasksOf(loadFolder(dir).rules)) console.log(JSON.stringify(t));
    return 0;
  }
  if (cmd === 'rehearse') {
    const args = [...rest];
    const jobId = flag(args, 'job-id') ?? `r-${new Date().toISOString().replace(/[-:]/g, '').slice(0, 15)}-${Math.random().toString(16).slice(2, 8)}`;
    const requester = flag(args, 'requester');
    const reuse = args.includes('--reuse-today');
    const words = args.filter((a) => a !== '--reuse-today');
    const job = words.length === 1 && words[0] === '-' ? await readStdin() : words.join(' ');
    if (!job.trim()) throw new Error('rehearse takes the request as "buy" lines, or - to read them from stdin');
    const before = reuse ? rehearsedBefore(dir, job) : undefined;
    if (before) {
      console.log(JSON.stringify({ kind: 'rehearsal', job: jobId, pass: true, reused: { job: before.job, at: before.at, decision: before.decision, totalBaseUnits: before.totalBaseUnits }, findings: [] }));
      return 0;
    }
    const end = await runFolder(dir, job, { jobId, ...(requester ? { requester } : {}), rehearse: true });
    return end.state === 'rehearsed' ? 0 : end.state === 'unknown' ? 1 : 4;
  }
  if (cmd === 'approve') {
    const args = [...rest];
    const by = flag(args, 'by');
    const [requestId, answer] = args;
    if (!by || !requestId || (answer !== 'fund' && answer !== 'skip')) throw new Error('approve <folder> <request> fund|skip --by <identity>');
    const end = await approveFolder(dir, requestId, answer, by);
    if ('refused' in end) {
      console.error(end.refused);
      return 4;
    }
    return end.state === 'refunded' && end.outcome === REFUNDED ? 0 : EXIT[end.state];
  }
  if (cmd === 'refund') {
    const [jobId, dash] = rest;
    if (!jobId || dash !== '-' || rest.length !== 2) throw new Error("refund <folder> <job> - takes the seller's signed refund on stdin");
    const raw = await readStdin();
    if (Buffer.byteLength(raw) > REFUND_ANSWER_MAX) throw new Error(`the seller's refund is over ${REFUND_ANSWER_MAX / 1024} KiB`);
    let answer: J;
    try {
      answer = JSON.parse(raw);
    } catch {
      throw new Error("the seller's refund on stdin is not JSON");
    }
    const end = await refundFolder(dir, jobId, answer);
    if ('refused' in end) {
      console.error(end.refused);
      return 4;
    }
    return 3;
  }
  if (cmd === 'show') {
    const [jobId, what] = rest;
    if (!jobId || !['status', 'details', 'why', 'work', 'chart'].includes(what ?? '')) throw new Error('show <folder> <job> status|details|why|work|chart');
    const r = showJob(dir, jobId, what as 'status');
    if ((what === 'work' || what === 'chart') && r.file && existsSync(r.file)) {
      process.stdout.write(readFileSync(r.file));
      return 0;
    }
    console.log(JSON.stringify(r));
    return r.error ? 4 : 0;
  }
  if (cmd === 'notices') {
    const e = envFor(dir, process.env);
    const quiet: Reporter = (l) => { writeFileSync(join(dir, 'report.jsonl'), `${JSON.stringify(l)}\n`, { flag: 'a' }); writeFileSync(join(dir, 'jobs', l.job, 'report.jsonl'), `${JSON.stringify(l)}\n`, { flag: 'a' }); };
    for (const n of takeNotices({ ...e, report: quiet })) console.log(JSON.stringify({ kind: 'notice', ...n }));
    for (const r of takeRelay(e)) console.log(JSON.stringify({ kind: 'relay', ...r }));
    return 0;
  }
  const e = envFor(dir, process.env);
  await onTestChain(e.agent, process.env);
  const done = await resumeJobs({ ...e, relay: true, report: (l) => { console.log(JSON.stringify(l)); writeFileSync(join(dir, 'report.jsonl'), `${JSON.stringify(l)}\n`, { flag: 'a' }); writeFileSync(join(dir, 'jobs', l.job, 'report.jsonl'), `${JSON.stringify(l)}\n`, { flag: 'a' }); } });
  if (done.length === 0) console.error('No funded deal to follow.');
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then((c) => process.exit(c), (e) => { console.error(`Stopped: ${String((e as Error)?.message ?? e).replace(/[^\x20-\x7e]/g, '?').slice(0, 600)}`); process.exit(1); });
}
