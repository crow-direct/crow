import { readFileSync, writeFileSync } from 'node:fs';
import nacl from 'tweetnacl';
import { recoverMessageAddress, recoverTypedDataAddress, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { readTokenHeader } from './agent.ts';
import { isMain } from './entry.ts';
import { help, helpAsked } from './help.ts';
import { commitmentIdOf, deliveryHashOf, isProjection, jcs, jcsHash, knownPins, openPrivateTerms, operatorFeeOf, typedOf, type Pin } from './verify.ts';

type J = any; // eslint-disable-line @typescript-eslint/no-explicit-any
export type Money = { token: string; amount: string };
export type Check = { check: string; ok: boolean | null; how?: string; why?: string; operator?: string };
export type Section<T> = T | { byOperator: Record<string, T> };
export type Row = {
  commitmentId: Hex; buyer: string | null; seller: string | null;
  buyerPaymentAddress: string | null; sellerPayoutAddress: string | null; paidTo: string | null; refundedTo: string | null;
  price: Money | null; adjudicationFee: Money | null; operatorFee: Money | null;
  outcome: string | null; reclaimed: boolean | null;
  lateWork: boolean | null;
  offeredAt: string | null; agreedAt: string | null; fundedAt: string | null; deliveredAt: string | null;
  decidedAt: string | null; settledAt: string | null; panelDecision: string | null; transactions: string[] | null;
};
export type DealRecord = {
  record: 'holdback-deal-record/1';
  commitmentId: Hex;
  party: 'buyer' | 'seller';
  writtenAt: string;
  operators: Array<{ api: string; answered: boolean; operatorId: string | null; receiptSigner: string | null; domain: J }>;
  terms: J;
  outcome: J;
  steps: J[];
  delivery: J;
  judgment: J;
  settlement: J;
  balances: J;
  checks: Check[];
  disagreements: Array<{ section: string; operators: string[] }>;
  row: Row;
};
export type Options = {
  operators: string[];
  party: 'buyer' | 'seller';
  encryptionSecretKey?: string;
  readToken?: (api: string) => Promise<string>;
  delivery?: J | null;
  settlement?: J | null;
};

const ID = /^0x[0-9a-f]{64}$/;
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const CIPHERTEXT_ID = /^sha256:[0-9a-f]{64}$/;
const CURSOR = /^[A-Za-z0-9_-]{1,512}$/;
const SECTIONS = ['terms', 'outcome', 'steps', 'delivery', 'judgment', 'settlement', 'balances'] as const;
const termsKey = (x: J): J => {
  if (!x?.signed) return x ?? null;
  const { deliverable: _d, acceptance: _a, prunedTerms: _p, privateTerms: _t, ...rest } = x.signed; // eslint-disable-line @typescript-eslint/no-unused-vars
  return { ...x, signed: rest };
};
const SETTLED = ['settlement.released', 'settlement.refunded', 'settlement.reclaimed', 'settlement.cancelled', 'commitment.settled'];
const RECEIPT_TYPES = { Receipt: ['operator:address', 'eventSeq:uint64', 'eventHash:bytes32', 'hasCommitment:bool', 'commitmentId:bytes32'].map((s) => ({ name: s.split(':')[0]!, type: s.split(':')[1]! })) };
const lc = (s: unknown) => String(s).toLowerCase();
const lowerAll = (v: J): J => JSON.parse(JSON.stringify(v ?? null), (_k, x) => (typeof x === 'string' && /^0x[0-9a-fA-F]+$/.test(x) ? x.toLowerCase() : x));
const sha256 = async (b: Uint8Array) => `sha256:${Buffer.from(await crypto.subtle.digest('SHA-256', new Uint8Array(b))).toString('hex')}`;
const sum = (xs: Money[]) => xs.reduce((a, x) => a + BigInt(x.amount), 0n);
const isMoney = (m: J): m is Money => typeof m?.token === 'string' && typeof m?.amount === 'string' && /^(0|[1-9][0-9]*)$/.test(m.amount);

export function lateWorkOf(events: J[], settlement?: J | null): { deliveryHash: string | null; keyReleasedTo: string | null } | null {
  if (events.some((e) => e.type === 'delivery.submitted')) return null;
  const settled = events.filter((e) => e.type === 'commitment.settled' && e.payload?.keyReleased === true).at(-1);
  if (!settled) return null;
  const key = events.find((e) => e.type === 'key.released' && e.payload?.path === 'mutual settlement' && Number(e.seq) > Number(settled.seq));
  if (!key) return null;
  const hash = String(settlement?.deliveryHash ?? '');
  return { deliveryHash: ID.test(lc(hash)) ? lc(hash) : null, keyReleasedTo: ADDRESS.test(String(key.payload?.recipient)) ? lc(key.payload.recipient) : null };
}
export const lateWorkLine = (w: NonNullable<ReturnType<typeof lateWorkOf>>): string =>
  `The work was delivered late and accepted by a mutual settlement, which released its key${w.keyReleasedTo ? ` to ${w.keyReleasedTo}` : ''}; delivery hash ${w.deliveryHash ?? 'not confirmed (pass your signed settlement and the delivery: --settlement <file> --delivery <file>)'}.`;

export const RETRY = { tries: 3, maxWaitSec: 30, pauseMs: 1_000 };
const refusedStatus = (s: number) => s === 429 || s >= 500;
async function waitOf(res: Response): Promise<number> {
  let sec = Number(res.headers.get('retry-after'));
  try {
    const p: J = await res.clone().json();
    if (Number.isFinite(p?.retryAfterSec)) sec = Number(p.retryAfterSec);
  } catch {
  }
  return Math.min(Math.max(Number.isFinite(sec) && sec > 0 ? sec : 1, 0), RETRY.maxWaitSec) * 1000;
}
const READ_PATH = /^\/(?:\.well-known\/holdback\.json|v1\/[A-Za-z0-9._:/-]+(?:\?[A-Za-z0-9._:=&-]+)?)$/;
function readUrl(api: string, path: string): URL {
  const base = new URL(api);
  if (!READ_PATH.test(path)) throw new Error(`the record reads the operators' public routes only, not ${JSON.stringify(path.slice(0, 120))}`);
  const url = new URL(`${base.origin}${base.pathname.replace(/\/+$/, '')}${path}`);
  if (url.origin !== base.origin) throw new Error(`the record reads the configured operator ${base.origin} only`);
  return url;
}
async function fetchRead(api: string, path: string, refused?: string[], authorization?: string): Promise<Response | null> {
  let url: URL;
  try {
    url = readUrl(api, path);
  } catch (e) {
    refused?.push(`${path.split('?')[0]!.slice(0, 120)} not read: ${(e as Error).message}`);
    return null;
  }
  let last: Response | null = null;
  for (let i = 0; i < RETRY.tries; i++) {
    let wait = RETRY.pauseMs;
    try {
      last = await fetch(url, { signal: AbortSignal.timeout(15_000), ...(authorization ? { headers: { authorization } } : {}) });
      if (!refusedStatus(last.status)) return last;
      if (last.status === 429) wait = await waitOf(last);
      if (i < RETRY.tries - 1) await last.body?.cancel();
    } catch {
      last = null;
    }
    if (i < RETRY.tries - 1) await new Promise((r) => setTimeout(r, wait));
  }
  refused?.push(`${path.split('?')[0]} ${last ? `answered ${last.status}` : 'did not answer'} after ${RETRY.tries} tries`);
  return last;
}
async function get(api: string, path: string, refused?: string[], authorization?: string): Promise<{ status: number; body: J } | null> {
  const res = await fetchRead(api, path, refused, authorization);
  if (!res) return null;
  try {
    return { status: res.status, body: res.ok ? await res.json() : null };
  } catch {
    refused?.push(`${path.split('?')[0]} answered ${res.status} with a body that is not JSON`);
    return { status: res.status, body: null };
  }
}
async function bytesFrom(api: string, path: string, refused?: string[]): Promise<Uint8Array | null> {
  const res = await fetchRead(api, path, refused);
  try {
    return res?.ok ? new Uint8Array(await res.arrayBuffer()) : null;
  } catch {
    return null;
  }
}

async function ownTerms(served: { status: number; body: J } | null, id: Hex, party: 'buyer' | 'seller', secretKey: string | undefined): Promise<{ status: number; body: J } | null> {
  if (!served?.body?.privateTerms || !secretKey) return served;
  const { id: servedId, signatures } = served.body;
  const opened = await openPrivateTerms(served.body, id, String(served.body[party]), new Uint8Array(Buffer.from(secretKey, 'base64url'))).catch(() => null);
  return opened ? { status: served.status, body: { ...opened, id: servedId, signatures } } : served;
}

type Answers = { api: string; discovery: J; state: J; terms: { status: number; body: J } | null; events: J[]; receipts: J[]; judgment: J | null; balances: Record<string, J>; key: J[] | null; refused: string[] };

async function read(api: string, id: Hex, o: Options): Promise<Answers | null> {
  const { party } = o;
  const refused: string[] = [];
  let token: string | undefined;
  const g = (path: string) => get(api, path, refused, token);
  const discovery = await g('/.well-known/holdback.json');
  const state = await g(`/v1/commitments/${id}`);
  if (!discovery?.body || !state?.body) return null;
  let terms = await g(`/v1/commitments/${id}/terms`);
  const hidden = isProjection(terms?.body);
  if (hidden && o.readToken) {
    token = await o.readToken(api).catch(() => undefined);
    if (token) terms = await ownTerms(await g(`/v1/commitments/${id}/terms`), id, party, o.encryptionSecretKey);
  }
  const page = async (path: string) => {
    const items: J[] = [];
    let cursor: string | null = null;
    for (let i = 0; i < 50; i++) {
      const r = await g(`${path}?limit=200${cursor ? `&cursor=${cursor}` : ''}`);
      if (!r?.body || !Array.isArray(r.body.items)) break;
      items.push(...r.body.items);
      cursor = typeof r.body.nextCursor === 'string' && CURSOR.test(r.body.nextCursor) ? r.body.nextCursor : null;
      if (!cursor) break;
    }
    return items;
  };
  const events = (await page(`/v1/commitments/${id}/events`)).sort((a, b) => a.seq - b.seq);
  const receipts = await page(`/v1/commitments/${id}/receipts`);
  const judgment = (await g(`/v1/commitments/${id}/judgment`))?.body ?? null;
  const t = terms?.body ?? {};
  const balances: Record<string, J> = {};
  for (const role of ['buyer', 'seller', 'buyerPaymentAddress', 'sellerPayoutAddress']) {
    const at = lc(t[role]);
    const signer = role === 'buyerPaymentAddress' ? lc(t.buyer) : role === 'sellerPayoutAddress' ? lc(t.seller) : null;
    if (ADDRESS.test(String(t[role])) && at !== signer) balances[role] = (await g(`/v1/balances/${at}`))?.body ?? null;
  }
  const key = o.encryptionSecretKey && party === 'buyer' && ADDRESS.test(String(t.buyer)) ? ((await g(`/v1/commitments/${id}/key?recipient=${lc(t.buyer)}`))?.body?.items ?? null) : null;
  return { api, discovery: discovery.body, state: state.body, terms, events, receipts, judgment, balances, key, refused };
}

async function ciphertextOf(sha: string, first: string, operators: string[], cache: Map<string, Uint8Array | null>, refused: string[]): Promise<Uint8Array | null> {
  if (cache.has(sha)) return cache.get(sha)!;
  let found: Uint8Array | null = null;
  const tried: string[] = [];
  for (const api of [first, ...operators.filter((o) => o !== first)]) {
    const local: string[] = [];
    const b = await bytesFrom(api, `/v1/ciphertext/${sha}`, local);
    tried.push(...local.map((r) => (api === first ? r : `${r} at ${api}`)));
    if (b && (await sha256(b)) === sha) {
      found = b;
      break;
    }
  }
  if (!found) refused.push(...tried);
  cache.set(sha, found);
  return found;
}

type View = { sections: Record<(typeof SECTIONS)[number], J>; checks: Check[]; pin: Pin | undefined };

async function openNotes(j: J, reader: string, secretKey: string): Promise<J | null> {
  const secret = new Uint8Array(Buffer.from(secretKey, 'base64url'));
  const envelope = (j.notes.envelopes ?? []).find((e: J) => lc(e.recipient) === lc(reader));
  const env = envelope ? Buffer.from(String(envelope.ciphertext), 'base64url') : null;
  const key = secret.length === 32 && env?.length === 104 ? nacl.box.open(env.subarray(56), env.subarray(32, 56), env.subarray(0, 32), secret) : null;
  if (key?.length !== 32 || !ID.test(String(j.commitmentId))) return null;
  try {
    const ct = new Uint8Array(Buffer.from(String(j.notes.ciphertext), 'base64url'));
    const aad = new Uint8Array([...Buffer.from(String(j.commitmentId).slice(2), 'hex'), ...Buffer.from(`holdback/judgment-notes/v1:${j.role}:${j.attempt}:${lc(j.adjudicator)}`, 'utf8')]);
    const aes = await crypto.subtle.importKey('raw', new Uint8Array(key), 'AES-GCM', false, ['decrypt']);
    const text = Buffer.from(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: ct.slice(0, 12), additionalData: aad }, aes, ct.slice(12))).toString('utf8');
    const body = JSON.parse(text);
    return jcs(body) === text && jcsHash(body) === lc(j.notes.hash) ? body : null;
  } catch {
    return null;
  }
}

async function view(a: Answers, id: Hex, o: Options, cache: Map<string, Uint8Array | null>): Promise<View> {
  const checks: Check[] = [];
  const add = (check: string, ok: boolean | null, note: string) => checks.push({ check, ok, ...(ok === null ? { why: note } : { how: note }) });
  const domain = a.discovery.domain;
  const pin = knownPins({ readOnly: true }).find((p) => jcs({ ...p.domain, verifyingContract: lc(p.domain.verifyingContract) }) === jcs({ ...domain, verifyingContract: lc(domain?.verifyingContract) }));
  if (pin?.unpinned) add('domain is pinned', true, `the operator serves EIP-712 domain ${jcs(domain)}, an earlier deployment HOLDBACK_DEPLOYMENT names, which verify.ts does not pin: these results hold only if you trust that file`);
  else add('domain is pinned', pin !== undefined, pin ? `the operator serves EIP-712 domain ${jcs(domain)}, one pinned in verify.ts` : `the operator serves EIP-712 domain ${jcs(domain)}, which verify.ts does not pin`);
  const events = a.events;
  const of = (type: string) => events.filter((e) => e.type === type);
  const first = (type: string) => of(type)[0] ?? null;

  let t: J = null;
  let terms: J = null;
  if (!a.terms?.body || isProjection(a.terms.body)) {
    add('commitment ID', null, a.terms?.body || a.terms?.status === 401 || a.terms?.status === 403 ? 'this is a private deal, and only its buyer, its seller and their adjudicators read its terms: set HOLDBACK_KEY to your signing key for this deal, and HOLDBACK_ENCRYPTION_KEY to your encryption secret key' : `the operator did not serve the terms (HTTP ${a.terms?.status ?? 'no answer'})`);
  } else {
    const { id: servedId, signatures, ...rest } = a.terms.body;
    t = rest;
    let recomputed: string | null = null;
    try {
      recomputed = commitmentIdOf(t);
    } catch {
      recomputed = null;
    }
    add('commitment ID', recomputed === id && lc(servedId) === id, recomputed === id ? 'the EIP-712 struct hash of the served terms is the commitment ID' : `the served terms hash to ${recomputed ?? 'nothing (malformed)'}, not ${id}`);
    let signer: string | null = null;
    if (pin && recomputed) signer = lc(await recoverTypedDataAddress({ ...typedOf('CommitmentTerms', t, pin.domain), signature: signatures?.seller }).catch(() => ''));
    if (!pin) add("seller's terms signature", null, 'no pinned domain to recover it under');
    else add("seller's terms signature", signer === lc(t.seller), signer === lc(t.seller) ? 'recovered to the seller the terms name' : `recovered to ${signer || 'nothing'}, not the seller ${lc(t.seller)}`);
    terms = { commitmentId: recomputed, signed: t, signatures: { seller: { signature: signatures?.seller ?? null, signer } } };
    const hashes = [...of('commitment.offered'), ...of('commitment.agreed')].map((e) => lc(e.payload?.termsHash));
    add('termsHash in events', hashes.length > 0 && hashes.every((h) => h === id), `the offered and agreed events (${hashes.length}) carry the commitment ID as termsHash`);
  }

  const projected = events.filter((e) => e.payload?.projection !== undefined).length;
  const badHash = events.filter((e) => {
    if (e.payload?.projection !== undefined) return false;
    const { hash, ...body } = e;
    return jcsHash(body) !== lc(hash);
  });
  add('event hashes', events.length > 0 && badHash.length === 0, badHash.length ? `events ${badHash.map((e) => e.seq).join(', ')} do not hash to the hash they carry` : projected ? `${events.length - projected} events hash to the hash they carry (keccak256 of RFC 8785 JSON); ${projected} of a private deal is served to you in part, so its hash cannot be checked` : `all ${events.length} events hash to the hash they carry (keccak256 of RFC 8785 JSON)`);
  const signerOf = lc(a.discovery.receiptSigner);
  if (!pin) add('operator receipts', null, 'no pinned domain to recover them under');
  else {
    let good = 0;
    for (const e of events) {
      const r = a.receipts.find((x) => x.eventSeq === e.seq && lc(x.eventHash) === lc(e.hash) && lc(x.operator) === signerOf);
      if (!r) continue;
      const message = { operator: r.operator, eventSeq: BigInt(r.eventSeq), eventHash: r.eventHash, hasCommitment: r.commitmentId !== undefined, commitmentId: r.commitmentId ?? `0x${'0'.repeat(64)}` };
      const got = await recoverTypedDataAddress({ domain: pin.domain, types: RECEIPT_TYPES, primaryType: 'Receipt', message, signature: r.signature }).catch(() => '');
      if (lc(got) === signerOf) good++;
    }
    add('operator receipts', events.length > 0 && good === events.length, `${good} of ${events.length} events carry a receipt that recovers to the operator's receipt signer ${signerOf}`);
  }

  const s = a.state;
  const late = lateWorkOf(events, null);
  let candidate: J | null = null;
  let bound: J | null = null;
  if (late) {
    const m = o.settlement;
    const name = 'late work: the settlement is the one that settled';
    const settled = of('commitment.settled').filter((e) => e.payload?.keyReleased === true).at(-1);
    if (!m) add(name, null, 'pass your signed MutualSettlement (--settlement <file>): no public read carries its deliveryHash');
    else if (!pin || !t) add(name, null, !pin ? 'no pinned domain to recover its signatures under' : 'the terms were not read');
    else {
      const typed = (() => {
        try {
          return typedOf('MutualSettlement', { ...m, type: 'MutualSettlement' }, pin.domain);
        } catch {
          return null;
        }
      })();
      const by = async (sig: J) => (typed ? lc(await recoverTypedDataAddress({ ...typed, signature: sig }).catch(() => '')) : '');
      const why =
        lc(m.commitmentId) !== id ? `it is for ${lc(m.commitmentId)}, not ${id}`
        : m.releaseKey !== true ? 'it does not release the key'
        : !typed ? 'it is not a MutualSettlement'
        : (await by(m.buyerSignature)) !== lc(t.buyer) ? "its buyerSignature does not recover to the buyer the terms name"
        : (await by(m.sellerSignature)) !== lc(t.seller) ? "its sellerSignature does not recover to the seller the terms name"
        : jcs(lowerAll(m.payouts ?? null)) !== jcs(lowerAll(settled?.payload?.payouts ?? null)) ? 'its payouts are not the ones the settled event records'
        : null;
      add(name, why === null, why ?? 'signed by the buyer and the seller the terms name, releasing the key, with the payouts the settled event records');
      if (why === null) candidate = m;
    }
    if (candidate && o.delivery) {
      let rebuilt = '';
      try {
        rebuilt = lc(deliveryHashOf(o.delivery));
      } catch {
        rebuilt = '';
      }
      const released = of('key.released').find((e) => e.payload?.path === 'mutual settlement')?.payload?.envelope;
      const inDelivery = Array.isArray(o.delivery.encryptedKeys) && o.delivery.encryptedKeys.some((k: J) => k?.ciphertext !== undefined && k.ciphertext === released?.ciphertext);
      const why = !rebuilt ? 'the delivery you passed is not a delivery body' : rebuilt !== lc(candidate.deliveryHash) ? `the delivery you passed hashes to ${rebuilt}; the settlement names ${lc(candidate.deliveryHash)}` : !inDelivery ? 'the envelope the settlement released is not among the delivery\'s envelopes' : null;
      add('late work: settlement names the delivery', why === null, why ?? `the delivery hashes to the settlement's ${rebuilt}, and the released envelope is one of its own`);
      if (why === null) bound = candidate;
    } else if (candidate) add('late work: settlement names the delivery', null, 'pass the signed delivery (--delivery <file>): the record names a delivery hash only once the released envelope is found in it');
  }
  const outcome = { escrowState: s.escrowState, appealState: s.appealState, reclaimed: of('settlement.reclaimed').length > 0, settledAt: s.settledAt ?? null, finalAt: s.finalAt ?? null, lateWork: late ? lateWorkOf(events, bound) : null };
  const steps = events.map((e) => ({ step: e.type, at: e.at, actor: e.actor ?? null }));

  const d = of('delivery.submitted').at(-1) ?? null;
  let delivery: J = null;
  if (d) {
    const p = d.payload ?? {};
    delivery = { attempt: p.attempt, deliveryHash: lc(p.deliveryHash), plaintextSha256: p.plaintextSha256, ciphertext: { uri: p.ciphertext?.uri, sha256: p.ciphertext?.sha256, bytes: p.ciphertext?.bytes }, submittedAt: d.at };
    const sha = String(p.ciphertext?.sha256);
    const ct = CIPHERTEXT_ID.test(sha) ? await ciphertextOf(sha, a.api, o.operators, cache, a.refused) : null;
    if (ct) add('ciphertext sha256', ct.length === Number(p.ciphertext?.bytes), `the ${ct.length} bytes a configured operator stores hash to the recorded ciphertext.sha256`);
    else add('ciphertext sha256', null, CIPHERTEXT_ID.test(sha) ? 'no configured operator serves bytes that hash to the recorded ciphertext.sha256' : 'the recorded ciphertext.sha256 is malformed');
    const released = (a.key ?? []).find((k: J) => lc(k.recipient) === lc(t?.buyer));
    if (o.party !== 'buyer') add('plaintext sha256', null, 'the envelopes are sealed to the buyer and the adjudicators; the buyer can check this with its own key');
    else if (!o.encryptionSecretKey) add('plaintext sha256', null, 'set HOLDBACK_ENCRYPTION_KEY to your encryption secret key to open your own envelope');
    else if (!released) add('plaintext sha256', null, 'the work was not released to you, so there is no envelope to open');
    else if (!ct) add('plaintext sha256', null, 'no ciphertext to decrypt');
    else {
      const secret = new Uint8Array(Buffer.from(o.encryptionSecretKey, 'base64url'));
      const mine = secret.length === 32 && Buffer.from(nacl.box.keyPair.fromSecretKey(secret).publicKey).toString('base64url') === t?.buyerEncryptionPublicKey;
      const env = Buffer.from(String(released.ciphertext), 'base64url');
      const key = mine && env.length === 104 ? nacl.box.open(env.subarray(56), env.subarray(32, 56), env.subarray(0, 32), secret) : null;
      let got: string | null = null;
      if (key?.length === 32) {
        try {
          const aes = await crypto.subtle.importKey('raw', new Uint8Array(key), 'AES-GCM', false, ['decrypt']);
          got = await sha256(new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: ct.slice(0, 12) }, aes, ct.slice(12))));
        } catch {
          got = null;
        }
      }
      if (!mine) add('plaintext sha256', null, "HOLDBACK_ENCRYPTION_KEY is not the key whose public half the terms name as buyerEncryptionPublicKey");
      else add('plaintext sha256', got === p.plaintextSha256, got === p.plaintextSha256 ? 'your released envelope opens, the ciphertext decrypts, and the work hashes to the recorded plaintextSha256' : 'your envelope or the ciphertext does not open to work with the recorded plaintextSha256');
    }
    const body = o.delivery;
    if (!body) {
      add('delivery hash', null, 'pass the signed delivery body (--delivery <file>) to recompute it');
      add("seller's delivery signature", null, 'pass the signed delivery body (--delivery <file>) to recover it');
    } else {
      let hash = '';
      try {
        hash = deliveryHashOf(body);
      } catch {
        hash = '';
      }
      add('delivery hash', lc(body.commitmentId) === id && hash === lc(p.deliveryHash), hash === lc(p.deliveryHash) ? 'the EIP-712 struct hash of your delivery body is the recorded deliveryHash' : `your delivery body hashes to ${hash || 'nothing (malformed)'}, not the recorded ${lc(p.deliveryHash)}`);
      const { signature, ...m } = body;
      const signer = pin ? lc(await recoverTypedDataAddress({ ...typedOf('Delivery', m, pin.domain), signature }).catch(() => '')) : '';
      if (!pin) add("seller's delivery signature", null, 'no pinned domain to recover it under');
      else add("seller's delivery signature", signer === lc(t?.seller), signer === lc(t?.seller) ? 'recovered to the seller the terms name' : `recovered to ${signer || 'nothing'}, not the seller`);
      if (signer) delivery.signer = signer;
    }
  }

  let judgment: J = null;
  const j = a.judgment;
  if (j && typeof j === 'object' && j.commitmentId) {
    const { recordHash, signature, recordUri: _u, ...body } = j; // eslint-disable-line @typescript-eslint/no-unused-vars
    const recomputed = jcsHash(body);
    add('judgment recordHash', recomputed === lc(recordHash), recomputed === lc(recordHash) ? 'keccak256 of the RFC 8785 JSON of the record is its recordHash' : `the record hashes to ${recomputed}, not ${lc(recordHash)}`);
    const signer = lc(await recoverMessageAddress({ message: { raw: recordHash }, signature }).catch(() => ''));
    const named = t ? [t.adjudication?.adjudicator, t.adjudication?.fallbackAdjudicator, t.adjudication?.appealAdjudicator].map(lc) : [];
    add("adjudicator's record signature", signer === lc(j.adjudicator) && named.includes(signer), `recovered to ${signer || 'nothing'}; the record names ${lc(j.adjudicator)}; the terms name ${named.join(', ') || 'no adjudicators (terms unread)'}`);
    // `appeal.decided`: SimChain only, where the full protocol's party appeal is decided (ADR-0031 section 8); no phase-one chain emits it.
    const decidedEvents = [...of('judgment.decided'), ...of('appeal.decided')];
    const decided = decidedEvents.map((e) => lc(e.payload?.recordHash));
    const names = lc(j.deliveryHash) === lc(d?.payload?.deliveryHash);
    const ownTurn = decidedEvents.filter((e) => e.payload?.role === undefined || e.payload?.role === j.role);
    const TURN: Record<string, number> = { primary: 0, fallback: 1, appeal: 2 };
    const later = decidedEvents.find((e) => TURN[String(e.payload?.role)] !== undefined && TURN[String(e.payload?.role)]! > (TURN[String(j.role)] ?? 3));
    if (!ownTurn.length && later) add('judgment names the delivery', false, `the record is the ${String(j.role).slice(0, 20)}'s and was never signed, and the ${String(later.payload.role).slice(0, 20)}'s decision decided the deal: read its record at /judgments`);
    else if (ownTurn.length) add('judgment names the delivery', decided.includes(lc(recordHash)) && names, 'a decided event carries this recordHash, and the record names the recorded deliveryHash');
    else add('judgment names the delivery', names, `the record names the recorded deliveryHash; no decided event of the ${String(j.role).slice(0, 20)} role exists, so the record was published and not signed into a decision (a held reject, ADR-0051, or one the parties closed during the hold)`);
    // SimChain only: as above.
    const ev = [...of('judgment.decided'), ...of('appeal.decided')].find((e) => lc(e.payload?.recordHash) === lc(recordHash));
    const reader = o.party === 'buyer' ? t?.buyer : t?.seller;
    const notes = j.notes && o.encryptionSecretKey && reader ? await openNotes(j, String(reader), o.encryptionSecretKey) : null;
    if (!j.notes) add('judgment notes', null, 'the record carries no sealed notes');
    else if (!o.encryptionSecretKey) add('judgment notes', null, 'set HOLDBACK_ENCRYPTION_KEY to your encryption secret key to open the notes sealed to you');
    else if (!(j.notes.envelopes ?? []).some((e: J) => lc(e.recipient) === lc(reader))) add('judgment notes', null, `the notes are not sealed to the ${o.party}`);
    else add('judgment notes', notes !== null, notes ? "the notes open with your key and hash to the record's notes.hash" : "the notes sealed to you do not open with HOLDBACK_ENCRYPTION_KEY, or do not hash to the record's notes.hash");
    const detailOf = (i: number, c: J) => notes?.deterministic?.find((n: J) => n.index === i && n.checkId === c.checkId)?.detail;
    const deterministic = (j.deterministic ?? []).map((c: J, i: number) => (detailOf(i, c) === undefined ? c : { ...c, detail: detailOf(i, c) }));
    judgment = {
      adjudicator: lc(j.adjudicator), role: j.role, attempt: j.attempt, deliveryHash: lc(j.deliveryHash), outcome: ev?.payload?.outcome ?? null, decision: j.aggregate?.decision ?? null,
      reasons: j.aggregate?.reasons ?? [], weightedScore: j.aggregate?.weightedScore ?? null, intake: j.intake ?? null, deterministic, screen: j.screen ?? null,
      ...(notes ? { notes } : {}),
      panel: { ran: j.panel?.ran ?? false, policyId: j.panel?.policyId ?? null, policyHash: j.panel?.policyHash ?? null, seedSource: j.panel?.seedSource ?? null, members: j.panel?.members ?? [] },
      decidedAt: j.decidedAt ?? null, recordHash: lc(recordHash), signer,
    };
  }

  const price: Money | null = isMoney(t?.price) ? t.price : null;
  const fee: Money | null = isMoney(t?.adjudication?.fee) ? t.adjudication.fee : null;
  const funded = first('hold.funded');
  const hold: Money | null = isMoney(funded?.payload?.amount) ? funded.payload.amount : null;
  if (price && fee && hold) add('hold is price plus fee', hold.token === price.token && BigInt(hold.amount) === BigInt(price.amount) + BigInt(fee.amount), `the funded hold ${hold.amount} ${hold.token} against price ${price.amount} plus adjudication fee ${fee.amount}`);
  else add('hold is price plus fee', null, hold ? 'the terms were not read' : 'no hold was funded');
  const paid = of('fee.operator').map((e) => e.payload?.amount).filter(isMoney);
  const operatorFee: Money | null = price ? { token: price.token, amount: sum(paid).toString() } : null;
  if (price && operatorFee) {
    let due = 0n;
    let schedule = 'no fee schedule';
    try {
      const sch = a.discovery.fees?.operator;
      if (sch) {
        due = operatorFeeOf(price, sch);
        schedule = 'the fee schedule the operator publishes now';
      }
    } catch {
      due = -1n;
    }
    add('operator fee', BigInt(operatorFee.amount) === due, `${operatorFee.amount} base units paid; ${due < 0n ? 'the published schedule is malformed' : `${due} due under ${schedule}`}`);
  }
  const out = events.filter((e) => SETTLED.includes(e.type));
  let postings = out.flatMap((e) => (Array.isArray(e.payload?.postings) ? e.payload.postings : [])).filter((x: J) => lc(x.from) === `escrow:${id}`).map((x: J) => ({ to: lc(x.to), amount: x.amount, why: x.why ?? null }));
  const settledEv = out.at(-1)?.type === 'commitment.settled' ? out.at(-1) : null;
  const fromPayouts = postings.length === 0 && settledEv !== null && Array.isArray(settledEv.payload?.payouts);
  if (fromPayouts) postings = settledEv!.payload.payouts.map((p: J) => ({ to: lc(p.to), amount: p.amount, why: 'agreed payout (from the settled event)' }));
  const heldReject = events.filter((e) => e.type === 'settlement.reject_held');
  if (!fromPayouts && postings.length > 0) postings = [...heldReject.flatMap((e) => (Array.isArray(e.payload?.postings) ? e.payload.postings : [])).map((x: J) => ({ to: lc(x.to), amount: x.amount, why: x.why ?? null })), ...postings];
  const noPostings = postings.length === 0 && pin?.chain !== undefined;
  if (hold && out.length && noPostings) {
    for (const name of ['postings conserve the hold', 'postings follow the outcome']) add(name, null, "the operators' events carry no postings for this outcome; read the token's Transfer logs of the transactions below to check it");
  } else if (hold && out.length && fromPayouts) {
    const ok = postings.every((x: J) => isMoney(x.amount) && x.amount.token === hold.token && BigInt(x.amount.amount) > 0n) && price !== null && fee !== null && sum(postings.map((x: J) => x.amount)) === BigInt(price.amount) && BigInt(price.amount) + BigInt(fee.amount) === BigInt(hold.amount);
    add('postings conserve the hold', ok, `the settlement's payouts sum to the price, ${price?.amount} ${hold.token}, and the adjudication fee, ${fee?.amount}, ${heldReject.length ? 'stays with the adjudicator that rejected the work' : "returns to the buyer's payment address less the sitting adjudicator's rulebook share, which the event does not carry"}: the hold, ${hold.amount} ${hold.token}`);
    const allowed = t ? [t.sellerPayoutAddress ?? t.seller, t.buyerPaymentAddress ?? t.buyer].map(lc) : [];
    add('postings follow the outcome', t ? postings.every((x: J) => allowed.includes(x.to)) : null, t ? "settled: every payout goes to the seller's payout address or the buyer's payment address (ADR-0033)" : 'the terms were not read');
    const apart = t ? [[t.buyer, t.buyerPaymentAddress ?? t.buyer], [t.seller, t.sellerPayoutAddress ?? t.seller]].filter(([s, m]) => lc(s) !== lc(m)).map(([s]) => lc(s)) : [];
    if (apart.length) add('signing addresses receive nothing', postings.every((x: J) => !apart.includes(x.to)), `no payout goes to ${apart.join(' or ')}, which sign and differ from their money address`);
  } else if (hold && out.length) {
    const ok = postings.every((x: J) => isMoney(x.amount) && x.amount.token === hold.token) && sum(postings.map((x: J) => x.amount)) === BigInt(hold.amount);
    add('postings conserve the hold', ok, `the postings out of escrow sum to the hold, ${hold.amount} ${hold.token}`);
    const to = (who: string, amount: bigint) => amount === 0n || postings.some((x: J) => x.to === lc(who) && BigInt(x.amount.amount) === amount);
    const adjudicators = t ? [t.adjudication.adjudicator, t.adjudication.fallbackAdjudicator, t.adjudication.appealAdjudicator].map(lc) : [];
    const rest = (who: string) => postings.filter((x: J) => x.to !== lc(who)).every((x: J) => adjudicators.includes(x.to));
    const last = out.at(-1), type = last.type;
    const early = type === 'settlement.released' && last.payload?.via === 'early_accept' && of('judgment.decided').length === 0;
    const defaulted = type === 'settlement.refunded' && last.payload?.via === 'default_outcome' && of('default.triggered').length > 0;
    const payout = t?.sellerPayoutAddress ?? t?.seller, payment = t?.buyerPaymentAddress ?? t?.buyer;
    if (!t || !price) add('postings follow the outcome', null, 'the terms were not read');
    else if (early) add('postings follow the outcome', to(payout, BigInt(price.amount)) && to(payment, BigInt(hold.amount) - BigInt(price.amount)) && postings.length === [BigInt(price.amount), BigInt(hold.amount) - BigInt(price.amount)].filter((x) => x > 0n).length, "released by the buyer's early accept: the price to the seller's payout address, the adjudication fee back to the buyer's payment address, since no adjudicator decided");
    else if (defaulted) add('postings follow the outcome', to(payment, BigInt(hold.amount)) && postings.length === 1, "refunded by the default outcome: the whole hold back to the buyer's payment address");
    else if (type === 'settlement.released') add('postings follow the outcome', to(payout, BigInt(price.amount)) && rest(payout), "released: the price to the seller's payout address, the rest to adjudicators the terms name");
    else if (type === 'settlement.refunded') add('postings follow the outcome', to(payment, BigInt(price.amount)) && rest(payment), "refunded: the price to the buyer's payment address, the rest to adjudicators the terms name");
    else if (type === 'settlement.reclaimed') add('postings follow the outcome', to(payment, BigInt(hold.amount)) && postings.length === 1, "reclaimed: the whole hold back to the buyer's payment address");
    else if (type === 'settlement.cancelled') add('postings follow the outcome', to(payment, BigInt(hold.amount)) && postings.length === 1, "cancelled by the seller before any delivery: the whole hold back to the buyer's payment address");
    else add('postings follow the outcome', null, `${type}: the parties' own split; compare it with the settlement they signed`);
    const apart = t ? [[t.buyer, payment], [t.seller, payout]].filter(([s, m]) => lc(s) !== lc(m)).map(([s]) => lc(s)) : [];
    if (apart.length) add('signing addresses receive nothing', postings.every((x: J) => !apart.includes(x.to)), `no posting out of escrow goes to ${apart.join(' or ')}, which sign and differ from their money address`);
  }
  const seen = new Set<string>();
  const transactions = events.filter((e) => typeof e.payload?.tx === 'string' && ID.test(e.payload.tx) && !seen.has(lc(e.payload.tx)) && seen.add(lc(e.payload.tx))).map((e) => ({ step: e.type, tx: e.payload.tx, url: pin?.chain?.explorer ? `${pin.chain.explorer}/tx/${e.payload.tx}` : null }));
  const settlement = { hold, operatorFee, postings, transactions };
  const balances = { note: 'as the operators report them when the record was written; read the token contract to check', ...a.balances };
  return { sections: { terms, outcome, steps, delivery, judgment, settlement, balances }, checks, pin };
}

export async function dealRecord(id: Hex, o: Options): Promise<DealRecord> {
  const cid = lc(id) as Hex;
  if (!ID.test(cid)) throw new Error('a commitment ID is 0x and 64 hex digits');
  if (o.party !== 'buyer' && o.party !== 'seller') throw new Error('party is buyer or seller');
  const operators = [...new Set(o.operators.map((s) => s.trim().replace(/\/+$/, '')).filter(Boolean))];
  if (operators.length === 0) throw new Error('configure at least one operator (HOLDBACK_OPERATORS)');
  const opts = { ...o, operators };
  const answers = await Promise.all(operators.map((api) => read(api, cid, o)));
  const answered = answers.filter((a): a is Answers => a !== null);
  if (answered.length === 0) throw new Error(`no operator answered for ${cid} (${operators.join(', ')})`);
  const cache = new Map<string, Uint8Array | null>();
  const views = new Map<string, View>();
  for (const a of answered) views.set(a.api, await view(a, cid, opts, cache));

  const missing = operators.filter((api) => !views.has(api));
  const checks: Check[] = [{ check: 'all operators answered', ok: missing.length === 0, ...(missing.length ? { why: `no answer from ${missing.join(', ')}` } : { how: `${operators.length} of ${operators.length} configured operators answered` }) }];
  const refused = answered.flatMap((a) => a.refused.map((r) => `${a.api}: ${r}`));
  checks.push({ check: 'every read answered', ok: refused.length === 0, ...(refused.length ? { why: `${refused.join('; ')}. What those reads hold is missing from this record, so fields such as refundedTo may read null: run it again later` } : { how: `every read was answered, after at most ${RETRY.tries} tries each` }) });
  const names = [...new Set([...views.values()].flatMap((v) => v.checks.map((c) => c.check)))];
  for (const name of names) {
    const per = [...views.entries()].map(([api, v]) => ({ api, c: v.checks.find((c) => c.check === name) }));
    if (per.every((p) => p.c) && new Set(per.map((p) => jcs(p.c))).size === 1) checks.push(per[0]!.c!);
    else for (const p of per) if (p.c) checks.push({ ...p.c, operator: p.api });
  }
  const disagreements: DealRecord['disagreements'] = [];
  const merged = {} as Record<(typeof SECTIONS)[number], J>;
  const agreed = {} as Record<(typeof SECTIONS)[number], boolean>;
  for (const s of SECTIONS) {
    const values = [...views.entries()].map(([api, v]) => [api, v.sections[s]] as const);
    agreed[s] = new Set(values.map(([, x]) => jcs(s === 'terms' ? termsKey(x) : (x ?? null)))).size === 1;
    const whole = s === 'terms' ? values.find(([, x]) => x?.signed && !x.signed.prunedTerms) : undefined;
    merged[s] = agreed[s] ? (whole ?? values[0]!)[1] : { byOperator: Object.fromEntries(values) };
    if (!agreed[s]) disagreements.push({ section: s, operators: values.map(([api]) => api) });
  }

  const at = (step: string) => (agreed.steps ? ((merged.steps as J[]).find((x) => x.step === step)?.at ?? null) : null);
  const t = agreed.terms ? merged.terms?.signed : null;
  const st = agreed.settlement ? merged.settlement : null;
  const settledAt = agreed.steps ? ((merged.steps as J[]).find((x) => SETTLED.includes(x.step))?.at ?? null) : null;
  const received = (who: string | undefined) => (st && who ? st.postings.filter((x: J) => x.to === lc(who)).reduce((n: bigint, x: J) => n + BigInt(x.amount?.amount ?? 0), 0n) : 0n);
  const priceDue = isMoney(t?.price) ? BigInt(t.price.amount) : 0n;
  const row: Row = {
    commitmentId: cid, buyer: t ? lc(t.buyer) : null, seller: t ? lc(t.seller) : null,
    buyerPaymentAddress: t ? lc(t.buyerPaymentAddress) : null, sellerPayoutAddress: t ? lc(t.sellerPayoutAddress) : null,
    paidTo: t && received(t.sellerPayoutAddress) > 0n ? lc(t.sellerPayoutAddress) : null,
    refundedTo: t && received(t.buyerPaymentAddress) > 0n && received(t.sellerPayoutAddress) < priceDue ? lc(t.buyerPaymentAddress) : null,
    price: t?.price ?? null, adjudicationFee: t?.adjudication?.fee ?? null, operatorFee: st?.operatorFee ?? null,
    outcome: agreed.outcome ? merged.outcome.escrowState : null, reclaimed: agreed.outcome ? merged.outcome.reclaimed : null, lateWork: agreed.outcome ? merged.outcome.lateWork !== null : null,
    offeredAt: at('commitment.offered'), agreedAt: at('commitment.agreed'), fundedAt: at('hold.funded'), deliveredAt: at('delivery.submitted'), decidedAt: at('judgment.decided'), settledAt,
    panelDecision: agreed.judgment ? (merged.judgment?.decision ?? null) : null, transactions: st ? st.transactions.map((x: J) => x.url ?? x.tx) : null,
  };
  return {
    record: 'holdback-deal-record/1', commitmentId: cid, party: o.party, writtenAt: new Date().toISOString(),
    operators: operators.map((api) => {
      const a = answered.find((x) => x.api === api);
      return { api, answered: Boolean(a), operatorId: a?.discovery.operatorId ?? null, receiptSigner: a ? lc(a.discovery.receiptSigner) : null, domain: a?.discovery.domain ?? null };
    }),
    ...merged, checks, disagreements, row,
  } as DealRecord;
}

export function tokenFor(signingKey: Hex, id: Hex): (api: string) => Promise<string> {
  return async (api) => {
    const found = (await get(api, '/.well-known/holdback.json'))?.body;
    const exact = (d: J) => jcs({ ...d, verifyingContract: lc(d?.verifyingContract) });
    const pin = knownPins().find((p) => exact(p.domain) === exact(found?.domain));
    if (!pin) throw new Error(`${api} serves no domain pinned in verify.ts, so nothing is signed for it`);
    return readTokenHeader(privateKeyToAccount(signingKey), pin.domain, { commitmentId: id, audience: String(found.receiptSigner), nowMs: Date.parse(found.settlementTime) });
  };
}

async function main(argv: string[]): Promise<number> {
  const asked = helpAsked(argv);
  if (asked !== null) {
    (asked === 0 ? process.stdout : process.stderr).write(`${help('deal-record', import.meta.url)}\n`);
    return asked;
  }
  const [id, ...rest] = argv;
  const flag = (name: string) => {
    const i = rest.indexOf(name);
    return i >= 0 ? rest[i + 1] : undefined;
  };
  const party = flag('--as');
  if (!id || (party !== 'buyer' && party !== 'seller')) {
    process.stderr.write(`${help('deal-record', import.meta.url)}\n`);
    return 2;
  }
  const operators = (process.env['HOLDBACK_OPERATORS'] || 'https://api.crow.direct,https://api2.crow.direct').split(',');
  const deliveryFile = flag('--delivery');
  const delivery = deliveryFile ? JSON.parse(readFileSync(deliveryFile, 'utf8')) : null;
  const key = process.env['HOLDBACK_ENCRYPTION_KEY'] || undefined;
  const signing = process.env['HOLDBACK_KEY'] || undefined;
  if (signing !== undefined && !/^0x[0-9a-fA-F]{64}$/.test(signing)) throw new Error('HOLDBACK_KEY is your signing key for this deal: 0x and 64 hex characters');
  const readToken = signing === undefined ? undefined : tokenFor(signing as Hex, lc(id) as Hex);
  const settlementFile = flag('--settlement');
  const settlement = settlementFile ? JSON.parse(readFileSync(settlementFile, 'utf8')) : null;
  const r = await dealRecord(id as Hex, { operators, party, delivery, settlement, ...(key ? { encryptionSecretKey: key } : {}), ...(readToken ? { readToken } : {}) });
  const text = `${JSON.stringify(r, null, 2)}\n`;
  const out = flag('--out');
  if (out) writeFileSync(out, text);
  else process.stdout.write(text);
  const count = (ok: boolean | null) => r.checks.filter((c) => c.ok === ok).length;
  const late = (r.outcome as J)?.lateWork;
  if (late) process.stderr.write(`${lateWorkLine(late)}\n`);
  process.stderr.write(
    `Record of ${r.commitmentId} written${out ? ` to ${out}` : ''}: ${count(true)} checks passed, ${count(null)} not run, ${count(false)} failed. ` +
      `${r.disagreements.length ? `Operators differ on ${r.disagreements.map((d) => d.section).join(', ')}.` : `The ${r.operators.filter((x) => x.answered).length} answering operators agree.`}\n`,
  );
  return count(false) || r.disagreements.length ? 1 : 0;
}

if (isMain(import.meta.url, 'deal-record')) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (e: unknown) => {
      process.stderr.write(`deal-record: ${e instanceof Error ? e.message : String(e)}\n`);
      process.exit(2);
    },
  );
}
