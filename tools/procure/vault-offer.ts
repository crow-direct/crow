import { createHash, randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import { readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { InboxPages } from '../../examples/inbox-pages.ts';
import { quotedWords } from '../../examples/plain.ts';
import { typedOf } from '../../examples/verify.ts';
import { causeOf, clearsByAsking, type SellerCause } from './cause.ts';
import { planSummary, refundPlan, type RefundSeen } from './refund.ts';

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
  scope?: Record<string, unknown>;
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
    ...(i.scope ? { scope: i.scope } : {}),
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
  const seller = lc(process.env['CROW_SELLER'] ?? '');
  const operators = env('HOLDBACK_OPERATORS').split(',').map((s) => s.trim()).filter(Boolean);
  const me = lc(v.accounts.privateKeyToAccount(keyFile.privateKey).address);
  if (me !== lc(env('CREST_AGENT'))) throw new Error('CREST_KEY_FILE does not hold the key of CREST_AGENT, the agent whose grant the runner checked against its rules: nothing is sent');
  const vb = new VaultBuyer({ v, operators, vault, module, chainId, agentKey: keyFile.privateKey, dealSecret, store: env('CREST_STORE'), expect: JSON.parse(process.env['CROW_EXPECT'] || '{}'), ...(seller ? { seller } : {}), moduleAbi: hb.crestAbi('HoldbackModule'), log: (l: string) => console.error(l) });
  return { hb, v, vb, core, crypto, pub, keyFile, vault, module, seller, operators, me, dealSecret };
}

async function readStdin(): Promise<string> {
  let s = '';
  for await (const c of process.stdin) s += c;
  return s;
}

async function propose(): Promise<number> {
  if (!process.env['CROW_SELLER']) throw new Error('CROW_SELLER is not set: the runner sets it');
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

export function quoteRetry(status: number, body: J): boolean {
  return status === 202 || status === 429 || status === 502 || status === 503 || (status >= 200 && status < 300 && String(body?.status ?? '').toLowerCase() === 'pending');
}

export function sellerCause(status: number, body: J, maxRetrySec?: number): SellerCause | undefined {
  return status === 502 && body?.type === 'seller_api_failed' ? causeOf(body?.cause, maxRetrySec) : undefined;
}

export function sellerRefusal(status: number, body: J): string | undefined {
  return status === 502 && body?.type === 'seller_api_failed' ? quotedWords(body?.sellerReason) : undefined;
}

export const backoffMs = (attempt: number) => Math.min(120_000, 10_000 * 2 ** Math.min(attempt, 4));

export interface QuoteInput {
  url: string;
  scope: J;
  options?: J;
  defaults?: string;
  waitSec: number;
}

async function adoptAndShow(s: J, p: J, id: string, extra: J, served: { terms: J; offer: J }): Promise<number> {
  const total = BigInt(served.offer.fees.total.amount);
  p.commitmentId = id;
  p.shown = { termsHash: await s.vb.termsHash(served.terms), total: total.toString() };
  s.vb.save(p);
  const t = served.terms;
  const counterparty = (await s.pub.readContract({ address: s.module, abi: s.hb.crestAbi('HoldbackModule'), functionName: 'counterpartyOf', args: [t.sellerPayoutAddress, t.adjudication.adjudicator, t.adjudication.fallbackAdjudicator, t.adjudication.appealAdjudicator] })) as string;
  const own = (await s.pub.readContract({ address: s.vault, abi: s.hb.crestAbi('CrestVault'), functionName: 'grantOf', args: [s.me] })) as bigint;
  let check: J;
  try {
    await s.pub.readContract({ address: s.vault, abi: s.hb.crestAbi('CrestVault'), functionName: 'checkPath', args: [own, total, counterparty] });
    check = { allows: true };
  } catch (e) {
    check = { allows: false, said: printable((e as Error).message, 200) };
  }
  out({ approval: 'needed', ...extra, ...served.offer, vault: { address: s.vault, hold: total.toString(), check } });
  return 3;
}

async function quoteHttp(): Promise<number> {
  const input = JSON.parse(await readStdin()) as QuoteInput;
  const s = await setup();
  if (!s.seller) throw new Error('CROW_SELLER is not set: the runner sets it');
  const u = new URL(input.url);
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname))) throw new Error(`the quote URL must be https, not ${u.protocol}//${u.hostname}`);
  await s.vb.mandate();
  const p = s.vb.newPurchase();
  const sentAt = new Date().toISOString();
  const key = randomBytes(16).toString('hex');
  const credential = process.env['CROW_QUOTE_CREDENTIAL'];
  const body = JSON.stringify({ buyer: s.vault, buyerEncryptionPublicKey: await s.vb.publicKey(), buyerPaymentAddress: s.vault, scope: input.scope, ...(input.options !== undefined ? { options: input.options } : {}) });
  const deadline = Date.now() + input.waitSec * 1000;
  let said = false;
  let lastCause: SellerCause | undefined;
  for (let attempt = 0; ; attempt++) {
    let status = 0;
    let q: J = null;
    try {
      const res = await fetch(input.url, { method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/json', 'idempotency-key': key, ...(credential ? { authorization: `Bearer ${credential}` } : {}) }, body, signal: AbortSignal.timeout(120_000) });
      status = res.status;
      q = await res.json().catch(() => null);
    } catch {
      status = 503;
    }
    if (status >= 300 && status < 400) throw new Error(`the seller's quote route answered ${status}, a redirect: nothing is followed`);
    const id = lc(q?.commitmentId);
    if (status >= 200 && status < 300 && /^0x[0-9a-f]{64}$/.test(id)) {
      p.quote = { commitmentId: id, price: q.price ?? null, sentAt };
      p.scope = input.scope;
      s.vb.save(p);
      let defaults: J;
      if (input.defaults) {
        const r = await fetch(input.defaults, { signal: AbortSignal.timeout(15_000) });
        if (r.ok) defaults = await r.json().catch(() => undefined);
      }
      return adoptAndShow(s, p, id, { waitedSec: Math.round((Date.now() - Date.parse(sentAt)) / 1000) }, await s.vb.served(id as `0x${string}`, { sentAt, scope: input.scope, ...(defaults !== undefined ? { defaults } : {}) }));
    }
    const cause = sellerCause(status, q, Math.max(0, Math.round((deadline - Date.now()) / 1000)));
    const sellerReason = sellerRefusal(status, q);
    if (sellerReason !== undefined) {
      out({ noOffer: true, refused: true, waitedSec: Math.round((Date.now() - Date.parse(sentAt)) / 1000), lastStatus: status, sellerReason, ...(cause ? { sellerCause: cause } : {}) });
      return 4;
    }
    if (cause && !clearsByAsking(cause)) {
      out({ noOffer: true, stopped: true, waitedSec: Math.round((Date.now() - Date.parse(sentAt)) / 1000), lastStatus: status, sellerCause: cause });
      return 4;
    }
    lastCause = cause;
    if (!quoteRetry(status, q)) throw new Error(`the seller's quote route answered ${status}${typeof q?.detail === 'string' ? `: ${printable(q.detail, 200)}` : ''}`);
    const wait = backoffMs(attempt);
    if (Date.now() + wait > deadline) {
      out({ noOffer: true, waitedSec: input.waitSec, lastStatus: status, ...(lastCause ? { sellerCause: lastCause } : {}) });
      return 4;
    }
    if (!said) {
      console.error(`PROGRESS ${JSON.stringify({ kind: 'quote.waiting', status, detail: printable(q?.detail ?? q?.status ?? '', 120) })}`);
      said = true;
    }
    await pause(wait);
  }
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

export function declineText(bytes: Uint8Array, requestId: string): string | undefined {
  if (bytes.length > 1024) return undefined;
  let v: J;
  try {
    v = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    return undefined;
  }
  if (!v || typeof v !== 'object' || Array.isArray(v) || v.type !== 'crow-decline' || typeof v.requestId !== 'string' || lc(v.requestId) !== lc(requestId)) return undefined;
  return quotedWords(v.sellerReason);
}

export async function declined(s: Pick<Awaited<ReturnType<typeof setup>>, 'core' | 'crypto' | 'dealSecret' | 'keyFile' | 'me' | 'operators'>, domain: J, requestId: string, seller: string, tokens: Map<string, { header: string; until: number }>, pages: InboxPages): Promise<string | undefined> {
  const secret = Buffer.from(s.dealSecret, 'base64url');
  for (const api of s.operators) {
    try {
      let held = tokens.get(api);
      if (!held || held.until - Date.now() < 60_000) {
        const d = (await (await fetch(`${api}/.well-known/holdback.json`, { signal: AbortSignal.timeout(20_000) })).json()) as J;
        const audience = lc(d?.receiptSigner);
        if (!/^0x[0-9a-f]{40}$/.test(audience)) continue;
        const until = Math.floor(Date.now() / 1000) * 1000 + 600_000;
        const unsigned = { type: 'ReadToken', viewer: s.me, commitmentId: `0x${'00'.repeat(32)}`, audience, nonce: `0x${randomBytes(32).toString('hex')}`, expiresAt: new Date(until).toISOString().replace('.000Z', 'Z') };
        held = { header: s.core.readTokenHeader({ ...unsigned, signature: await s.core.signMessage(s.keyFile.privateKey, domain, unsigned) }), until };
        tokens.set(api, held);
      }
      const { header } = held;
      const read = await pages.read(api, async (url) => (await fetch(url, { headers: { authorization: header }, signal: AbortSignal.timeout(20_000) })).json());
      for (const row of read.items) {
        const r = row?.request;
        if (!r || r.type !== 'Request' || lc(r.from) !== seller || lc(r.to) !== s.me || !r.sealed) continue;
        if (lc(s.core.requestId(domain, r)) !== lc(row.id)) continue;
        if (!(await s.core.verifyMessage(domain, r, r.from).catch(() => false))) continue;
        const bytes = await s.crypto.openProposal(r.sealed, secret).catch(() => undefined);
        const said = bytes ? declineText(bytes, requestId) : undefined;
        if (said !== undefined) return said;
      }
    } catch {}
  }
  return undefined;
}

async function awaitOffer(purchase: string, timeoutSec: number): Promise<number> {
  const s = await setup();
  if (!s.seller) throw new Error('CROW_SELLER is not set: the runner sets it');
  const p = s.vb.purchases().find((x: J) => basename(x.dir) === purchase);
  if (!p?.inbox?.requestId) throw new Error(`no proposal was sent from purchase ${printable(purchase, 60)}`);
  const requestId = p.inbox.requestId as string;
  const deadline = Date.now() + timeoutSec * 1000;
  const skipped = new Set<string>();
  let domain: J;
  const tokens = new Map<string, { header: string; until: number }>();
  const pages = new InboxPages();
  while (Date.now() < deadline) {
    for (const id of await listOffered(s.operators, s.vault)) {
      if (skipped.has(id)) continue;
      const res = await fetch(`${s.operators[0]}/v1/commitments/${id}/terms`, { signal: AbortSignal.timeout(20_000) }).catch(() => null);
      const terms = (await res?.json().catch(() => null)) as J;
      if (!matchesRequest(terms, requestId, s.seller, s.vault)) {
        skipped.add(id);
        continue;
      }
      return adoptAndShow(s, p, id, { requestId, proposedPrice: p.inbox.price }, await s.vb.served(id as `0x${string}`, { sentAt: p.inbox.sentAt }));
    }
    if (domain === undefined && p.inbox.to) domain = await s.vb.connect().then((c: J) => c.pin.domain, () => undefined);
    const sellerReason = p.inbox.to && domain !== undefined ? await declined(s, domain, requestId, lc(p.inbox.to), tokens, pages) : undefined;
    if (sellerReason !== undefined) {
      out({ noOffer: true, refused: true, requestId, waitedSec: Math.round((Date.now() - Date.parse(p.inbox.sentAt)) / 1000), sellerReason });
      return 4;
    }
    await pause(5000);
  }
  out({ noOffer: true, requestId, waitedSec: timeoutSec });
  return 4;
}

export const sha256hex = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');

export function agreedDelivery(lists: J[][]): { sha256: string; plaintextSha256: string } | string {
  const seen = lists.map((items) => {
    const p = items.filter((e: J) => e?.type === 'delivery.submitted').at(-1)?.payload;
    return p ? { sha256: String(p.ciphertext?.sha256 ?? ''), plaintextSha256: String(p.plaintextSha256 ?? '') } : null;
  });
  if (seen.length === 0) return 'no operator answered';
  if (new Set(seen.map((d) => (d ? `${d.sha256} ${d.plaintextSha256}` : 'none'))).size !== 1) return 'the operators do not record the same delivery';
  const d = seen[0];
  if (!d) return 'no delivery is recorded';
  if (!/^sha256:[0-9a-f]{64}$/.test(d.sha256) || !/^sha256:[0-9a-f]{64}$/.test(d.plaintextSha256)) return 'the recorded hashes are not sha256 and 64 hex characters';
  return d;
}

async function openDelivery(id: string, file: string): Promise<number> {
  if (!/^0x[0-9a-f]{64}$/.test(id)) throw new Error('open takes a commitment ID');
  const s = await setup();
  const get = async (api: string, path: string) => {
    const res = await fetch(`${api}${path}`, { signal: AbortSignal.timeout(30_000) });
    if (!res.ok) throw new Error(`${new URL(api).host} answered ${res.status}`);
    return (await res.json()) as J;
  };
  const lists: J[][] = [];
  const envelopes = new Set<string>();
  for (const api of s.operators) {
    try {
      const ev = await get(api, `/v1/commitments/${id}/events?limit=200`);
      lists.push(Array.isArray(ev?.items) ? ev.items : []);
      const keys = await get(api, `/v1/commitments/${id}/key?recipient=${s.vault}`);
      for (const k of Array.isArray(keys?.items) ? keys.items : []) if (typeof k?.ciphertext === 'string') envelopes.add(k.ciphertext);
    } catch {}
  }
  const d = agreedDelivery(lists);
  if (typeof d === 'string') { out({ opened: false, why: d }); return 1; }
  if (envelopes.size === 0) { out({ opened: false, why: 'no operator released a key to the vault' }); return 1; }
  let ciphertext: Buffer | null = null;
  for (const api of s.operators) {
    try {
      const res = await fetch(`${api}/v1/ciphertext/${encodeURIComponent(d.sha256)}`, { signal: AbortSignal.timeout(120_000) });
      const bytes = Buffer.from(await res.arrayBuffer());
      if (res.ok && `sha256:${sha256hex(bytes)}` === d.sha256) { ciphertext = bytes; break; }
    } catch {}
  }
  if (!ciphertext) { out({ opened: false, why: "no operator served the ciphertext with the recorded hash" }); return 1; }
  const nacl = createRequire(join(ROOT, 'examples', 'package.json'))('tweetnacl');
  const secret = new Uint8Array(Buffer.from(s.dealSecret, 'base64url'));
  for (const envelope of envelopes) {
    try {
      const env = new Uint8Array(Buffer.from(envelope, 'base64url'));
      if (env.length !== 104) continue;
      const key = nacl.box.open(env.subarray(56), env.subarray(32, 56), env.subarray(0, 32), secret);
      if (!key || key.length !== 32) continue;
      const aes = await globalThis.crypto.subtle.importKey('raw', new Uint8Array(key), 'AES-GCM', false, ['decrypt']);
      const bytes = Buffer.from(await globalThis.crypto.subtle.decrypt({ name: 'AES-GCM', iv: new Uint8Array(ciphertext.subarray(0, 12)) }, aes, new Uint8Array(ciphertext.subarray(12))));
      if (`sha256:${sha256hex(bytes)}` !== d.plaintextSha256) continue;
      writeFileSync(file, bytes, { mode: 0o600 });
      out({ opened: true, file, bytes: bytes.length, plaintextSha256: d.plaintextSha256 });
      return 0;
    } catch {}
  }
  out({ opened: false, why: `none of the ${envelopes.size} released envelope(s) opens the delivery to its signed hash` });
  return 1;
}

const ERC1271_MAGIC = '0x1626ba7e';
const SETTLE_WAIT_MS = 180_000;

export async function refundSeen(operators: string[], id: string, vault: string, pin: J, get: typeof fetch = fetch): Promise<RefundSeen> {
  const terms: J[] = [];
  const states: string[] = [];
  for (const api of operators) {
    try {
      const res = await get(`${api}/v1/commitments/${id}/terms`, { redirect: 'error', signal: AbortSignal.timeout(20_000) });
      const t = res.ok ? ((await res.json()) as J) : null;
      if (t && typeof t === 'object' && !Array.isArray(t)) terms.push(Object.fromEntries(Object.entries(t).filter(([k]) => k !== 'id' && k !== 'signatures')));
    } catch {}
    try {
      const res = await get(`${api}/v1/commitments/${id}`, { redirect: 'error', signal: AbortSignal.timeout(20_000) });
      const j = (await res.json().catch(() => null)) as J;
      states.push(res.ok ? String(j?.escrowState ?? 'unknown') : `unreadable (${res.status})`);
    } catch {
      states.push('unreachable');
    }
  }
  return { commitmentId: id, vault, domain: pin.domain, token: lc(pin.token.id), operators: operators.length, terms, states, nowMs: Date.now() };
}

async function refund(mode: string, id: string): Promise<number> {
  if ((mode !== 'check' && mode !== 'submit') || !/^0x[0-9a-f]{64}$/.test(id)) throw new Error('refund takes check or submit and a commitment ID');
  const raw = await readStdin();
  if (raw.length > 65_536) throw new Error("the seller's refund is over 64 KiB");
  const answer = JSON.parse(raw);
  const s = await setup();
  const { pin } = await s.vb.connect();
  const checked = await refundPlan(answer, await refundSeen(s.operators, id, s.vault, pin), (typed, signature) => s.v.recoverTypedDataAddress({ ...typed, signature }));
  if (!checked.ok) {
    out({ ok: false, problems: checked.problems });
    return 5;
  }
  const plan = checked.plan;
  if (mode === 'check') {
    out({ ok: true, plan: planSummary(plan) });
    return 0;
  }
  const typed = typedOf('MutualSettlement', plan.message, pin.domain);
  const digest = s.v.hashTypedData(typed);
  const ecdsa = await s.vb.agentAccount.signTypedData(typed);
  const enc = await s.hb.encode();
  const inner = s.v.encodeFunctionData({ abi: s.hb.crestAbi('HoldbackModule'), functionName: 'mutualMessage', args: [id, s.v.getAddress(s.vault), enc.mutualView({ ...plan.message, buyerSignature: '0x', sellerSignature: '0x' })] });
  const buyerSignature = lc(s.v.encodeAbiParameters([{ type: 'address' }, { type: 'bytes' }, { type: 'bytes' }], [s.v.getAddress(s.module), inner, ecdsa]));
  const magic = await s.pub.readContract({ address: s.vault, abi: s.hb.crestAbi('CrestVault'), functionName: 'isValidSignature', args: [digest, buyerSignature] }).catch((e: J) => `an error: ${printable(e?.shortMessage ?? e?.message, 160)}`);
  if (lc(magic) !== ERC1271_MAGIC) {
    out({ ok: false, problems: [`vault: the vault does not accept the agent's signature for this refund (it answered ${printable(magic, 200)}); nothing was submitted`] });
    return 5;
  }
  const body = { ...plan.message, buyerSignature, sellerSignature: lc(plan.sellerSignature) };
  const tried: J[] = [];
  let taken = false;
  for (const api of s.operators) {
    try {
      const res = await fetch(`${api}/v1/commitments/${id}/settlements`, { method: 'POST', redirect: 'error', headers: { 'content-type': 'application/json', 'idempotency-key': `refund-${plan.nonce.slice(2)}` }, body: JSON.stringify(body), signal: AbortSignal.timeout(120_000) });
      const j = (await res.json().catch(() => null)) as J;
      tried.push({ operator: new URL(api).host, status: res.status, ...(res.ok ? { escrowState: printable(j?.escrowState, 40) } : { detail: printable(j?.detail ?? j?.title, 200) }) });
      if (res.ok) {
        taken = true;
        break;
      }
    } catch (e) {
      tried.push({ operator: new URL(api).host, status: 0, detail: printable((e as Error).message, 200) });
    }
  }
  if (!taken) {
    out({ ok: false, sent: tried.length > 0, problems: [`no operator took the settlement: ${tried.map((t) => `${t.operator} ${t.status} ${t.detail ?? ''}`.trim()).join('; ')}`], tried });
    return 5;
  }
  const seen = await s.vb.untilAll(id as `0x${string}`, ['Settled'], SETTLE_WAIT_MS).catch((e: Error) => e.message);
  if (typeof seen === 'string') {
    out({ ok: false, sent: true, problems: [`an operator took the settlement, but ${printable(seen, 300)}`], tried });
    return 6;
  }
  const done = await s.vb.outcome(id as `0x${string}`).catch(() => null);
  const tx = Array.isArray(done?.transactions) ? done.transactions.filter((t: J) => /settle/i.test(String(t?.step))).at(-1)?.tx : undefined;
  out({ refunded: true, commitmentId: id, state: 'Settled', to: plan.to, backBaseUnits: plan.total, ...(typeof tx === 'string' ? { tx } : {}), tried });
  return 0;
}

async function main(argv: string[]): Promise<number> {
  const [cmd, a, b] = argv;
  if (cmd === 'refund' && a && b) return refund(a, lc(b));
  if (cmd === 'propose') return propose();
  if (cmd === 'quote') return quoteHttp();
  if (cmd === 'await' && a && /^[0-9]{1,6}$/.test(b ?? '')) return awaitOffer(a, Number(b));
  if (cmd === 'open' && a && b) return openDelivery(lc(a), b);
  console.error('vault-offer.ts propose < input.json | quote < input.json | await <purchase> <timeout seconds> | open <commitment ID> <file> | refund check|submit <commitment ID> < answer.json');
  return 2;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).then((code) => process.exit(code), (e) => {
    console.error(printable((e as Error)?.message ?? e, 2000));
    process.exit(e?.constructor?.name === 'Refusal' ? 5 : 1);
  });
}
