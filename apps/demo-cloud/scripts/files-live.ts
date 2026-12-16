import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import nacl from 'tweetnacl';
import { generatePrivateKey } from 'viem/accounts';
import { Agent } from '../../../examples/agent.ts';
import { SEPOLIA } from '../../../examples/deployments.ts';
import { linksFor } from '../../../examples/upload-links.ts';
import { pinOf } from '../../../examples/verify.ts';
import { asExpected, bytesOf, expected, fileOffer, flight, KINDS, runDeal, SIZES, view, type Desk, type Kind } from './files-deals.ts';

type J = any; // eslint-disable-line @typescript-eslint/no-explicit-any

const NODES = ['https://api.crow.direct', 'https://api2.crow.direct'];
const STORES = 'https://files.crow.direct/';
const usage = [
  'usage: node files-live.ts check',
  '       node --env-file=<seller key> --env-file=<store keys> files-live.ts <small|real> <complete|missing|late> <the bucket\'s S3 address, ending in />',
  '  Live, on the Sepolia test network, with test tokens. One deal a run.',
].join('\n');

const started = Date.now();
const say = (line: string) => console.log(`[${String(Math.round((Date.now() - started) / 1000)).padStart(4)} s] ${line}`);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const finish = (good: boolean, line: string): never => {
  console.log(`\n${good ? 'GOOD' : 'STOP'}: ${line}`);
  process.exit(good ? 0 : 1);
};

const [size, kind, bucket] = process.argv.slice(2);
const checking = size === 'check' && kind === undefined;
if (!checking && !(size! in SIZES && KINDS.includes(kind as Kind) && /^https:\/\/[a-z0-9.-]+\/([A-Za-z0-9._-]+\/)+$/.test(bucket ?? ''))) {
  console.error(usage);
  process.exit(2);
}
const { HOLDBACK_FILES_SELLER_KEY: sellerKey, HOLDBACK_STORE_KEY_ID: keyId, HOLDBACK_STORE_SECRET: secret } = process.env;
if (!checking && !/^0x[0-9a-f]{64}$/.test(sellerKey ?? '')) finish(false, 'HOLDBACK_FILES_SELLER_KEY is not in the environment. Nothing was sent.');
if (!checking && !(keyId && secret)) finish(false, 'HOLDBACK_STORE_KEY_ID and HOLDBACK_STORE_SECRET are not in the environment. Nothing was sent.');
if (!SEPOLIA) throw new Error('this checkout names no Sepolia deployment');

const pin = pinOf(SEPOLIA);
const agent = (key = generatePrivateKey()) => new Agent(NODES, key, nacl.randomBytes(32), pin.domain, pin.chain);
const member = async (a: Agent) => {
  await a.call('POST', '/v1/faucet', { address: a.address }).catch((e: Error) => {
    if (!e.message.includes('rate_limited')) throw e;
  });
  return a;
};

const reader = agent();
let runs = 0;
let all = 0;
for (const node of NODES) {
  const { items } = await reader.call<J>('GET', '/v1/adjudicators', undefined, node);
  const ours = (await reader.call<J>('GET', '/.well-known/holdback.json', undefined, node)).demo.adjudicators.map((a: J) => a.address.toLowerCase());
  for (const a of items.filter((x: J) => ours.includes(x.address.toLowerCase()))) {
    const has = a.checkKinds.includes('files_present');
    all++;
    if (has) runs++;
    say(`${new URL(node).host}  ${a.name.split(' (')[0]}: ${has ? 'runs the file check' : 'does NOT run the file check'}`);
  }
}
if (runs !== 6 || all !== 6) finish(false, `${runs} of 6 answers say that the judge runs the file check.`);

const index = (await reader.call<J>('GET', '/.well-known/holdback.json')).demo;
const role = (r: string) => index.adjudicators.find((a: J) => a.role === r).address as string;
const desk: Omit<Desk, 'seller'> = {
  buyer: () => member(agent()),
  clubId: index.clubId,
  judges: [role('primary'), role('fallback'), role('appeal')],
  token: index.token.id,
  stores: STORES,
  send: fetch,
  links: (names, folder) => linksFor(names, `${bucket}${folder}`, { keyId: keyId!, secret: secret!, region: 'auto', at: new Date(), expiresSec: 3600 }),
  say,
};

if (checking) {
  const o = await fileOffer(desk, await member(agent()), 600, 120);
  let said = '';
  for (const end = Date.now() + 60_000; !said && Date.now() < end; await sleep(2_000)) said = ((await view(o)).notices ?? []).find((n: string) => n.includes('only from sellers it names')) ?? '';
  const { escrowState } = await view(o);
  say(`an offer from an unknown seller is ${escrowState}: ${said ? 'declined by the judge, nothing paid' : 'no refusal seen'}`);
  finish(said !== '' && escrowState === 'Offered', said ? 'all three judges run the check on both nodes, and an unknown seller is declined.' : 'the judge did not decline an unknown seller.');
}

const work = mkdtempSync(join(tmpdir(), 'files-live-'));
try {
  const of = size as keyof typeof SIZES;
  say(`${kind} deal, ${bytesOf(SIZES[of]).toLocaleString('en')} bytes of made-up files`);
  const r = await runDeal({ ...desk, seller: await member(agent(sellerKey as `0x${string}`)) }, kind as Kind, { flight: flight(join(work, 'flight'), of), work, deliverWithinSec: of === 'small' ? 480 : 900, fundWithinSec: 300, lateSec: 120 });
  console.log(JSON.stringify(r, null, 2));
  rmSync(work, { recursive: true, force: true });
  const want = expected(kind as Kind);
  finish(asExpected(kind as Kind, r as { state: string; decision: string }), `the deal ended ${r.state} (decision: ${r.decision}). Expected: ${want.state} (decision: ${want.decision}).`);
} catch (e) {
  rmSync(work, { recursive: true, force: true });
  finish(false, `the run broke off: ${(e as Error).message}. An open deal ends by itself at its deadlines and returns the buyer's test tokens.`);
}
