import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { viem, type J } from './holdback.ts';

const USAGE = `vault-buy setup: make your key, sign a vault setup request, and print the approval link. Run it in ~/.crow.
  vault-buy setup --total <dollars> [--per-purchase <dollars>] [--per-day <dollars>] [--days <days>] [--fund <dollars>]
                  [--vault-name <name>] [--agent-name <name>] [--org <name>] [--seller <payout>,<adjudicator>,<fallback>,<appeal>]...
vault-buy ready [--vault <address>]: after your principal approves, write buy.env for the vault you requested and get test gas.
vault-buy wait: after you send the link, wait until your principal has approved and funded the vault (at most until the link expires, plus 15 minutes), then run ready.
vault-buy request '<request text>': sign any request (a link's query, such as action=limits&vault=0x…&grant=…&total=20&fund=10) and print its approval link.`;

const APPROVE = (process.env['CROW_APPROVE'] || 'https://approve.crow.direct').replace(/\/+$/, '');
const OPERATORS = process.env['HOLDBACK_OPERATORS'] || 'https://api.crow.direct,https://api2.crow.direct';
const RPC = process.env['CREST_RPC'] || 'https://ethereum-sepolia-rpc.publicnode.com';
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const WHOLE = /^[1-9][0-9]{0,9}$/;
const FLAGS: Record<string, string> = { '--total': 'total', '--per-purchase': 'perPurchase', '--per-day': 'perDay', '--days': 'days', '--fund': 'fund', '--vault-name': 'vaultName', '--agent-name': 'agentName', '--org': 'org' };
const AMOUNTS = new Set(['total', 'perPurchase', 'perDay', 'days', 'fund']);

const clean = (x: unknown, max = 400): string => String(x ?? '').replace(/[^\x20-\x7e]/g, '?').slice(0, max);
const say = (x: unknown) => console.log(JSON.stringify(x));
const fail = (why: string, code = 2): never => { console.error(why); process.exit(code); };
const URLISH = /^https:\/\/[A-Za-z0-9.-]+(:[0-9]{1,5})?(\/[A-Za-z0-9._~\/-]*)?$/;
const LOCAL = /^http:\/\/(127\.0\.0\.1|localhost)(:[0-9]{1,5})?$/;
if (!URLISH.test(APPROVE) && !LOCAL.test(APPROVE)) fail('CROW_APPROVE must be an https origin');
if (!URLISH.test(RPC) && !LOCAL.test(RPC)) fail('CREST_RPC must be an https address');
if (!OPERATORS.split(',').every((o) => URLISH.test(o.trim()) || LOCAL.test(o.trim()))) fail('HOLDBACK_OPERATORS must be https origins, comma-separated');
const VAULT_ABI = [{ type: 'function', name: 'grantOf', stateMutability: 'view', inputs: [{ type: 'address' }], outputs: [{ type: 'uint256' }] }, { type: 'function', name: 'payeeOf', stateMutability: 'view', inputs: [{ type: 'address' }], outputs: [{ type: 'address' }] }];

function secretWrite(file: string, text: string): void {
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    writeFileSync(tmp, text, { mode: 0o600, flag: 'wx' });
    chmodSync(tmp, 0o600);
    renameSync(tmp, file);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
}

const v = await viem();
const keyFile = join(process.cwd(), 'agent-key');

function loadKey(make: boolean): { key: string; address: string } {
  if (!existsSync(keyFile)) {
    if (!make) fail(`no agent-key in ${process.cwd()}: run vault-buy setup here first`);
    writeFileSync(keyFile, `${v.accounts.generatePrivateKey()}\n`, { mode: 0o600, flag: 'wx' });
  }
  chmodSync(keyFile, 0o600);
  const key = readFileSync(keyFile, 'utf8').trim();
  if (!/^0x[0-9a-fA-F]{64}$/.test(key)) fail(`${keyFile} does not hold a private key`);
  return { key, address: v.accounts.privateKeyToAccount(key).address };
}

async function call(method: string, path: string, body?: unknown): Promise<J> {
  const res = await fetch(`${APPROVE}${path}`, { method, signal: AbortSignal.timeout(30_000), headers: body === undefined ? {} : { 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }).catch((e: Error) => fail(`${APPROVE} did not answer (${e.message}). Behind a proxy, run Node with NODE_USE_ENV_PROXY=1.`, 1));
  const json = (await res.json().catch(() => ({}))) as J;
  if (!res.ok) fail(`${APPROVE}${path} answered ${res.status}: ${String(json?.detail ?? json?.error ?? '').replace(/[^\x20-\x7e]/g, '?').slice(0, 300)}`, 1);
  return json;
}

async function setup(args: string[]): Promise<void> {
  const given: Record<string, string> = {};
  const sellers: string[] = [];
  for (let i = 0; i < args.length; i += 2) {
    const flag = args[i]!, value = args[i + 1];
    if (value === undefined || value.startsWith('--')) fail(`${flag} needs a value\n${USAGE}`);
    if (flag === '--seller') {
      const parts = value!.split(',').map((x) => x.trim());
      if (parts.length !== 4 || !parts.every((x) => ADDRESS.test(x))) fail('--seller is four addresses, comma-separated: payout, adjudicator, fallback, appeal');
      sellers.push(parts.join(','));
      continue;
    }
    const name = FLAGS[flag];
    if (!name) fail(`unknown flag ${flag}\n${USAGE}`);
    if (AMOUNTS.has(name!) && !WHOLE.test(value!)) fail(`${flag} takes a whole number, such as 10`);
    given[name!] = value!;
  }
  if (!given['total']) fail(`--total is required\n${USAGE}`);
  const { key, address } = loadKey(true);
  const q = new URLSearchParams({ agent: address });
  for (const name of ['org', 'agentName', 'vaultName', 'total', 'perPurchase', 'perDay', 'days', 'fund']) if (given[name]) q.append(name, given[name]!);
  for (const s of sellers) q.append('seller', s);
  const opened = await open(key, address, q.toString(), 'Send your principal the link with the hand-off block, then run node vault-buy.mjs wait at once, in the same turn: it returns when the vault is approved and funded.');
  secretWrite(join(process.cwd(), 'setup-request.json'), JSON.stringify(opened));
}

async function open(key: string, address: string, query: string, next: string): Promise<{ code: string; expiresAt: number; agent: string }> {
  const expiresAt = Math.floor(Date.now() / 1000) + 1800;
  const signature = await v.accounts.privateKeyToAccount(key).signMessage({ message: `Crow request\n${query}\nexpires ${expiresAt}` });
  const opened = await call('POST', '/requests', { query, agent: address, expiresAt, signature });
  const url = String(opened.url ?? '');
  if (!url.startsWith(`${APPROVE}/a/`) || !/^[a-z]+( [a-z]+){4}$/.test(String(opened.sentence ?? ''))) fail(`${APPROVE} answered no sentence code and link on its own origin: nothing to send`, 1);
  say({
    approve: APPROVE, sentence: opened.sentence, url: clean(url, 200), typeAt: `${APPROVE}/a`, expiresAt: Number(opened.expiresAt),
    ...(opened.vaultName ? { vaultName: clean(opened.vaultName, 40) } : {}), ...(Array.isArray(opened.warnings) ? { warnings: opened.warnings.slice(0, 10).map((w: unknown) => clean(w)) } : {}),
    agent: address, keyStart: address.slice(0, 6), keyEnd: address.slice(-4), next,
  });
  return { code: url.slice(`${APPROVE}/a/`.length), expiresAt: Number(opened.expiresAt), agent: address };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const dollarsOf = (x: unknown): number => Number(String(x ?? '').replace(/[^0-9.]/g, '')) || 0;

async function wait(args: string[]): Promise<void> {
  if (args.length) fail(`wait takes no arguments\n${USAGE}`);
  const file = join(process.cwd(), 'setup-request.json');
  if (!existsSync(file)) fail('no setup-request.json here: run node vault-buy.mjs setup first');
  const r = JSON.parse(readFileSync(file, 'utf8')) as { code: string; expiresAt: number; agent: string };
  if (!/^[a-z]+(-[a-z]+){4}$/.test(r.code) || !ADDRESS.test(r.agent)) fail('setup-request.json is not a setup request');
  const deadline = (Number(r.expiresAt) + 900) * 1000;
  console.error(`Waiting until ${new Date(deadline).toISOString()} for your principal to approve and fund the vault (request ${r.code})…`);
  let approved = false;
  for (; Date.now() < deadline; await sleep(5000)) {
    if (!approved) {
      const s = (await fetch(`${APPROVE}/requests/${r.code}`, { signal: AbortSignal.timeout(20_000) }).then((x) => x.json()).catch(() => null)) as J;
      if (s?.state === 'cancelled' || s?.state === 'expired') fail(`the request is ${s.state}: nothing was set up. Ask your principal whether to send a new link.`, 3);
      approved = s?.state === 'approved';
      if (!approved) continue;
      console.error('Approved. Waiting for the deposit to reach the vault…');
    }
    const look = (await fetch(`${APPROVE}/agent/${r.agent}`, { signal: AbortSignal.timeout(20_000) }).then((x) => x.json()).catch(() => null)) as J;
    if ((look?.vaults ?? []).some((x: J) => x?.requestedByYou === true && dollarsOf(x.balance) > 0)) { await ready([]); return; }
  }
  fail(approved ? 'the vault is approved but holds no money yet: ask your principal to finish the deposit, then run node vault-buy.mjs ready' : 'your principal has not approved the link yet. Tell them: "Tell me when you are done and I will finish the purchase."', 3);
}

async function request(args: string[]): Promise<void> {
  const query = args[0];
  if (!query || args.length > 1 || /^\?|^https?:/.test(query)) fail(`request takes one argument: the request text after the "?"\n${USAGE}`);
  const { key, address } = loadKey(false);
  await open(key, address, query!, 'Send your principal the link with the hand-off block. Check it with GET /requests/<sentence with hyphens>.');
}

async function ready(args: string[]): Promise<void> {
  const want = args[0] === '--vault' ? args[1]?.toLowerCase() : undefined;
  if (args.length && (!want || !ADDRESS.test(want))) fail(`ready takes no arguments, or --vault <address>\n${USAGE}`);
  const { key, address } = loadKey(false);
  const look = await call('GET', `/agent/${address}`);
  const mine = (look.vaults ?? []).filter((x: J) => x.requestedByYou === true && (!want || String(x.vault).toLowerCase() === want));
  if (mine.length === 0) fail(want ? `you hold no budget you requested in ${want}` : 'you hold no budget in a vault you requested: has your principal approved the setup link?', 3);
  if (mine.length > 1) {
    say({ choose: mine.map((x: J) => ({ vault: x.vault, name: x.name, balance: x.balance, left: x.budget?.left })), next: 'Ask your principal which vault, then run: node vault-buy.mjs ready --vault <address>' });
    process.exit(3);
  }
  const vault = mine[0];
  if (typeof vault.vault !== 'string' || !ADDRESS.test(vault.vault) || typeof vault.module !== 'string' || !ADDRESS.test(vault.module)) fail('the lookup did not answer a vault and a payment module as addresses: nothing written', 1);
  const client = v.createPublicClient({ transport: v.http(RPC, { retryCount: 4, retryDelay: 1000 }) });
  const chainId = await client.getChainId();
  if (chainId !== 11155111 && chainId !== 31337) fail(`CREST_RPC answers chain ${chainId}: only Sepolia or a local chain`, 1);
  const grant = (await client.readContract({ address: vault.vault, abi: VAULT_ABI, functionName: 'grantOf', args: [address] }).catch(() => 0n)) as bigint;
  const payee = (await client.readContract({ address: vault.vault, abi: VAULT_ABI, functionName: 'payeeOf', args: [vault.module] }).catch(() => '0x0000000000000000000000000000000000000000')) as string;
  if (grant === 0n) fail(`the chain shows no budget for ${address} in ${vault.vault}: nothing written`, 1);
  if (/^0x0{40}$/i.test(payee)) fail(`the chain shows payments through ${vault.module} not turned on in ${vault.vault}: ask your principal to approve the resume link once`, 3);
  const adjudicators = await expectedAdjudicators();
  const dir = process.cwd();
  const rand = () => randomBytes(32).toString('base64url');
  const agentFile = join(dir, 'agent.json'), dealFile = join(dir, 'deal-key.json'), envFile = join(dir, 'buy.env');
  const previous = existsSync(agentFile) ? (JSON.parse(readFileSync(agentFile, 'utf8')) as J) : {};
  secretWrite(agentFile, JSON.stringify({ privateKey: key, encryptionSecretKey: previous.encryptionSecretKey || rand() }));
  if (!existsSync(dealFile)) secretWrite(dealFile, JSON.stringify({ encryptionSecretKey: rand() }));
  const lines = [`HOLDBACK_OPERATORS=${OPERATORS}`, `CREST_RPC=${RPC}`, `CREST_VAULT=${vault.vault}`, `CREST_MODULE=${vault.module}`, 'CREST_BUYER=vault', `CREST_STORE=${join(dir, 'deals')}`, `CREST_KEY_FILE=${agentFile}`, `CREST_DEAL_KEY_FILE=${dealFile}`, `CREST_GAS_KEY=${key}`, `CROW_EXPECT=${JSON.stringify({ adjudicators })}`];
  if (lines.some((l) => /[\r\n]/.test(l))) fail('a setting holds a line break: nothing written', 1);
  secretWrite(envFile, `${lines.join('\n')}\n`);
  const gas = (await fetch(`${APPROVE}/agent/${address}/gas`, { method: 'POST', signal: AbortSignal.timeout(60_000) }).then((r) => r.json()).catch(() => null)) as J;
  say({ approve: APPROVE, vault: vault.vault, name: clean(vault.name, 40) || null, balance: clean(vault.balance, 20), budget: vault.budget && typeof vault.budget === 'object' ? Object.fromEntries(Object.entries(vault.budget).slice(0, 8).map(([k, x]) => [clean(k, 20), clean(x, 30)])) : null, canBuy: vault.canBuy === true, adjudicators, gas: clean(gas?.note ?? gas?.detail ?? '', 200) || null, files: { env: envFile, deal: dealFile }, next: 'Get the quote: node --env-file=buy.env vault-buy.mjs <quote URL> <scope> <the most you pay> <defaults URL>. It stops before paying; ask your principal with the purchase text, then run the approve command it prints.' });
}

async function expectedAdjudicators(): Promise<{ primary: string; fallback: string; appeal: string }> {
  const sets = await Promise.all(OPERATORS.split(',').map(async (op) => {
    const r = await fetch(`${op.trim().replace(/\/+$/, '')}/.well-known/holdback.json`, { signal: AbortSignal.timeout(20_000) }).catch(() => null);
    const found = r?.ok ? ((await r.json().catch(() => null)) as J)?.demo?.adjudicators : null;
    const role = (x: string): string => String(Array.isArray(found) ? found.find((a: J) => a?.role === x)?.address ?? '' : '').toLowerCase();
    return { primary: role('primary'), fallback: role('fallback'), appeal: role('appeal') };
  }));
  const first = sets[0]!;
  if (!Object.values(first).every((a) => ADDRESS.test(a)) || sets.some((x) => JSON.stringify(x) !== JSON.stringify(first))) fail('the operators do not all name the same three adjudicators: nothing written', 1);
  return first;
}

const [sub, ...rest] = process.argv.slice(2);
if (rest.includes('--help') || rest.includes('-h')) { console.log(USAGE); process.exit(0); }
if (sub === 'setup') await setup(rest);
else if (sub === 'ready') await ready(rest);
else if (sub === 'request') await request(rest);
else if (sub === 'wait') await wait(rest);
else fail(USAGE);
process.exit(0);
