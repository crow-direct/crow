import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

type J = any; // eslint-disable-line @typescript-eslint/no-explicit-any

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const load = (p: string): Promise<J> => import(pathToFileURL(p).href);
const env = (k: string): string => {
  const v = process.env[k];
  if (!v) throw new Error(`${k} is not set: the runner sets it`);
  return v;
};
const lc = (x: unknown) => String(x ?? '').toLowerCase();
const out = (x: unknown) => console.log(JSON.stringify(x, (_k, v) => (typeof v === 'bigint' ? v.toString() : v)));
const printable = (s: unknown, n = 300) => String(s ?? '').replace(/[^\x20-\x7e]/g, '?').slice(0, n);
const pause = (ms: number) => new Promise((ok) => setTimeout(ok, ms));
const OFFERED = ['Offered', 'AcceptedByAdjudicator'];

export interface ProposeInput {
  to: string;
  cardKey: string;
  offer?: string;
  want: string;
  budget: string;
  price?: string;
  deliverable: J;
  checks: J[];
  adjudicators: { primary: string; fallback: string; appeal: string };
  order?: { text: string; sha256: string; nonce: string };
  expiresInSec: number;
}

export function proposalOf(i: ProposeInput, o: { vault: string; encryptionPublicKey: string; token: string; price: bigint }): J {
  return {
    type: 'crow-proposal',
    ...(i.offer ? { offer: i.offer } : {}),
    buyer: o.vault,
    buyerEncryptionPublicKey: o.encryptionPublicKey,
    want: i.want,
    budget: { token: o.token, amount: i.budget, covers: 'total' },
    terms: { price: { token: o.token, amount: o.price.toString() }, deliverable: i.deliverable, template: 'checks-only', disclosure: 'public', checks: i.checks, adjudicators: i.adjudicators },
    ...(i.order ? { order: i.order } : {}),
  };
}

export function matchesRequest(terms: J, requestId: string, seller: string, vault: string): boolean {
  return lc(terms?.nonce) === lc(requestId) && lc(terms?.seller) === lc(seller) && lc(terms?.buyer) === lc(vault);
}

async function setup() {
  const client = env('CREST_CLIENT_DIR');
  const hb = await load(join(client, 'client', 'holdback.ts'));
  const { VaultBuyer } = await load(join(client, 'client', 'vault-buyer.ts'));
  const v = await hb.viem();
  const core = await load(join(ROOT, 'packages', 'core', 'dist', 'index.js'));
  const crypto = await load(join(ROOT, 'packages', 'core', 'dist', 'crypto', 'index.js'));
  const rpc = env('CREST_RPC');
  const pub = v.createPublicClient({ transport: v.http(rpc, { retryCount: 6, retryDelay: 1500 }) });
  const chainId = await pub.getChainId();
  if (![31337, 11155111].includes(chainId)) throw new Error(`the RPC answers chain ${chainId}: this runs only on a local chain (31337) or Sepolia (11155111)`);
  if (process.env['CREST_BUYER'] !== 'vault') throw new Error('CREST_BUYER must be vault: the vault is the deal\'s buyer');
  const keyFile = JSON.parse(readFileSync(env('CREST_KEY_FILE'), 'utf8')) as { privateKey: `0x${string}` };
  const dealSecret = String(JSON.parse(readFileSync(env('CREST_DEAL_KEY_FILE'), 'utf8')).encryptionSecretKey ?? '');
  if (!dealSecret) throw new Error('CREST_DEAL_KEY_FILE holds no encryptionSecretKey');
  const vault = lc(env('CREST_VAULT'));
  const module = lc(env('CREST_MODULE'));
  const seller = lc(env('CROW_SELLER'));
  const operators = env('HOLDBACK_OPERATORS').split(',').map((s) => s.trim()).filter(Boolean);
  const me = lc(v.accounts.privateKeyToAccount(keyFile.privateKey).address);
  const vb = new VaultBuyer({ v, operators, vault, module, chainId, agentKey: keyFile.privateKey, dealSecret, store: env('CREST_STORE'), expect: JSON.parse(process.env['CROW_EXPECT'] || '{}'), seller, moduleAbi: hb.crestAbi('HoldbackModule'), log: (l: string) => console.error(l) });
  return { hb, v, vb, core, crypto, pub, keyFile, vault, module, seller, operators, me };
}

async function readStdin(): Promise<string> {
  let s = '';
  for await (const c of process.stdin) s += c;
  return s;
}

async function propose(): Promise<number> {
  const input = JSON.parse(await readStdin()) as ProposeInput;
  const s = await setup();
  await s.vb.mandate();
  const { agent, pin } = await s.vb.connect();
  const token = lc(pin.token.id);
  const reg = await agent.registration(input.adjudicators.primary);
  if (lc(reg.fee?.min?.token) !== token || !/^[0-9]{1,30}$/.test(String(reg.fee?.min?.amount ?? ''))) throw new Error('the primary adjudicator publishes no fee in the test token');
  const fee = BigInt(reg.fee.min.amount);
  const budget = BigInt(input.budget);
  const price = input.price !== undefined ? BigInt(input.price) : budget - fee;
  if (price <= 0n) throw new Error(`the budget of ${budget} base units does not cover the adjudication fee of ${fee}`);
  if (price + fee > budget) throw new Error(`the proposed price ${price} plus the fee ${fee} is above the budget ${budget}`);
  const p = s.vb.newPurchase();
  const proposal = proposalOf(input, { vault: s.vault, encryptionPublicKey: await s.vb.publicKey(), token, price });
  const sealed = await s.crypto.sealProposal(new TextEncoder().encode(JSON.stringify(proposal)), input.cardKey);
  const expiresAt = new Date((Math.floor(Date.now() / 1000) + input.expiresInSec) * 1000).toISOString().replace('.000Z', 'Z');
  const message = { type: 'Request', from: s.me, to: lc(input.to), sealed, nonce: `0x${randomBytes(32).toString('hex')}`, expiresAt };
  const signature = await s.core.signMessage(s.keyFile.privateKey, pin.domain, message);
  const body = { ...message, signature };
  const requestId = lc(s.core.requestId(pin.domain, body));
  const posted: J[] = [];
  for (const api of s.operators) {
    try {
      const res = await fetch(`${api}/v1/requests`, { method: 'POST', headers: { 'content-type': 'application/json', 'idempotency-key': requestId }, body: JSON.stringify(body), signal: AbortSignal.timeout(20_000) });
      const j = (await res.json().catch(() => null)) as J;
      posted.push({ operator: new URL(api).host, status: res.status, ...(res.ok ? { id: lc(j?.id) } : { detail: printable(j?.detail ?? j?.title) }) });
    } catch (e) {
      posted.push({ operator: new URL(api).host, status: 0, detail: printable((e as Error).message) });
    }
  }
  const accepted = posted.filter((x) => x.status === 200 && x.id === requestId);
  if (accepted.length === 0) {
    out({ proposed: false, posted });
    return 1;
  }
  Object.assign(p, { inbox: { requestId, to: lc(input.to), seller: s.seller, sentAt: new Date().toISOString(), price: price.toString(), fee: fee.toString(), budget: budget.toString(), expiresAt } });
  s.vb.save(p);
  out({ proposed: true, purchase: basename(p.dir), requestId, price: price.toString(), fee: fee.toString(), budget: budget.toString(), to: lc(input.to), expiresAt, posted });
  return 0;
}

async function listOffered(operators: string[], vault: string): Promise<string[]> {
  const ids = new Set<string>();
  for (const api of operators) {
    try {
      const res = await fetch(`${api}/v1/commitments?party=${vault}&role=buyer`, { signal: AbortSignal.timeout(20_000) });
      const j = (await res.json().catch(() => null)) as J;
      for (const it of Array.isArray(j?.items) ? j.items : []) if (OFFERED.includes(String(it?.escrowState)) && /^0x[0-9a-f]{64}$/.test(lc(it?.commitmentId))) ids.add(lc(it.commitmentId));
    } catch {}
  }
  return [...ids];
}

async function awaitOffer(purchase: string, timeoutSec: number): Promise<number> {
  const s = await setup();
  const p = s.vb.purchases().find((x: J) => basename(x.dir) === purchase);
  if (!p?.inbox?.requestId) throw new Error(`no proposal was sent from purchase ${printable(purchase, 60)}`);
  const requestId = p.inbox.requestId as string;
  const deadline = Date.now() + timeoutSec * 1000;
  const skipped = new Set<string>();
  while (Date.now() < deadline) {
    for (const id of await listOffered(s.operators, s.vault)) {
      if (skipped.has(id)) continue;
      const res = await fetch(`${s.operators[0]}/v1/commitments/${id}/terms`, { signal: AbortSignal.timeout(20_000) }).catch(() => null);
      const terms = (await res?.json().catch(() => null)) as J;
      if (!matchesRequest(terms, requestId, s.seller, s.vault)) {
        skipped.add(id);
        continue;
      }
      const { terms: served, offer } = await s.vb.served(id as `0x${string}`, { sentAt: p.inbox.sentAt });
      const total = BigInt(offer.fees.total.amount);
      p.commitmentId = id;
      p.shown = { termsHash: await s.vb.termsHash(served), total: total.toString() };
      s.vb.save(p);
      const counterparty = (await s.pub.readContract({ address: s.module, abi: s.hb.crestAbi('HoldbackModule'), functionName: 'counterpartyOf', args: [served.sellerPayoutAddress, served.adjudication.adjudicator, served.adjudication.fallbackAdjudicator, served.adjudication.appealAdjudicator] })) as string;
      const own = (await s.pub.readContract({ address: s.vault, abi: s.hb.crestAbi('CrestVault'), functionName: 'grantOf', args: [s.me] })) as bigint;
      let check: J;
      try {
        await s.pub.readContract({ address: s.vault, abi: s.hb.crestAbi('CrestVault'), functionName: 'checkPath', args: [own, total, counterparty] });
        check = { allows: true };
      } catch (e) {
        check = { allows: false, said: printable((e as Error).message, 200) };
      }
      out({ approval: 'needed', requestId, proposedPrice: p.inbox.price, ...offer, vault: { address: s.vault, hold: total.toString(), check } });
      return 3;
    }
    await pause(5000);
  }
  out({ noOffer: true, requestId, waitedSec: timeoutSec });
  return 4;
}

async function main(argv: string[]): Promise<number> {
  const [cmd, a, b] = argv;
  if (cmd === 'propose') return propose();
  if (cmd === 'await' && a && /^[0-9]{1,6}$/.test(b ?? '')) return awaitOffer(a, Number(b));
  console.error('vault-inbox.ts propose < input.json | await <purchase> <timeout seconds>');
  return 2;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).then((code) => process.exit(code), (e) => {
    console.error(printable((e as Error)?.message ?? e, 2000));
    process.exit(e?.constructor?.name === 'Refusal' ? 5 : 1);
  });
}
