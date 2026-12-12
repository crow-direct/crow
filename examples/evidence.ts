import { readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { concat, decodeEventLog, decodeFunctionData, encodeAbiParameters, keccak256, parseAbiParameters, parseTransaction, recoverAddress, recoverTypedDataAddress, stringToBytes, type Abi, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { dealRecord, tokenFor, type Check } from './deal-record.ts';
import { SEPOLIA } from './deployments.ts';
import { plain } from './plain.ts';
import { ERC3009_TYPES, fundingNonceOf, isProjection, jcsHash, knownPins, LEVELS, openPrivateTerms, sealedKeyHashOf, type Pin } from './verify.ts';

type J = any; // eslint-disable-line @typescript-eslint/no-explicit-any
export const FORMAT = 'holdback-evidence/1';
export type Bundle = {
  bundle: typeof FORMAT;
  commitmentId: Hex;
  operator: { receiptSigner: string; domain: J };
  terms: J;
  events: J[];
  receipts: J[];
  judgment: J;
  ciphertext: Hex;
  transactions: Record<string, Hex>;
};

const abiAt = (file: string) => (JSON.parse(readFileSync(new URL(`../packages/settlement/evm/${file}`, import.meta.url), 'utf8')) as { rules: Abi }).rules;
export type SignedVersion = '0.8' | '0.9';
const RULES_ABIS: Record<SignedVersion, Abi> = { '0.8': abiAt('abis-0.8.json'), '0.9': abiAt('abis.json') };
const isSignedVersion = (v: unknown): v is SignedVersion => v === '0.8' || v === '0.9';
const ID = /^0x[0-9a-f]{64}$/;
const HEX = /^0x(?:[0-9a-f]{2})*$/;
const CIPHERTEXT_ID = /^sha256:[0-9a-f]{64}$/;
const lc = (s: unknown) => String(s).toLowerCase();
const k = (s: string): Hex => keccak256(stringToBytes(s));
const H = (types: string, values: readonly unknown[]): Hex => keccak256(encodeAbiParameters(parseAbiParameters(types), values as never));
const secs = (iso: string) => BigInt(Date.parse(iso) / 1000);

const TOKEN_AMOUNT_T = 'TokenAmount(string token,uint256 amount)';
const KEY_UNLOCK_T = 'KeyUnlock(string kind,uint64 round)';
const ENCRYPTED_KEY_T = 'EncryptedKey(address recipient,string scheme,string ciphertext,KeyUnlock unlock)';
const ADJUDICATION_T = 'Adjudication(address adjudicator,address fallbackAdjudicator,address appealAdjudicator,string policyId,TokenAmount fee,bytes32 registryHash,bytes32 policyHash)';
const TIMING_TS: Record<SignedVersion, string> = {
  '0.8': 'Timing(uint64 offerExpiresAt,uint64 fundBy,uint64 deliverBy,uint64 judgeBy,uint64 fallbackBy,uint64 appealWindowSec,uint64 appealDecideSec,uint8 maxSubmissions,uint64 disputeBy,uint64 disputeJudgeSec,uint64 disputeFallbackSec)',
  '0.9': 'Timing(uint64 offerExpiresAt,uint64 fundBy,uint64 deliverBy,uint64 judgeBy,uint64 fallbackBy,uint64 appealWindowSec,uint64 appealDecideSec,uint64 rejectGraceSec,uint8 maxSubmissions,uint64 disputeBy,uint64 disputeJudgeSec,uint64 disputeFallbackSec)',
};
const SETTLEMENT_TS: Record<SignedVersion, string> = { '0.8': 'Settlement(string mode,string token)', '0.9': 'Settlement(string mode,string token,string release)' };
const CIPHERTEXT_T = 'Ciphertext(string uri,string sha256,uint64 bytes,string cipher)';
const TH = {
  tokenAmount: k(TOKEN_AMOUNT_T),
  adjudication: k(ADJUDICATION_T + TOKEN_AMOUNT_T),
  acceptance: k(`AdjudicatorAcceptance(bytes32 commitmentId,address adjudicator,bytes32 seedCommitment,bytes32 policyHash,bytes32 registryHash,TokenAmount fee,TokenAmount bondReserved,bytes32 nonce,uint64 expiresAt)${TOKEN_AMOUNT_T}`),
  agree: k('Agree(bytes32 commitmentId,address buyer,bytes32 nonce,uint64 expiresAt)'),
  ciphertext: k(CIPHERTEXT_T),
  delivery: k(`Delivery(bytes32 commitmentId,uint8 attempt,Ciphertext ciphertext,string plaintextSha256,string plaintextMime,EncryptedKey[] encryptedKeys,bytes32 buyerSealedKeyHash,bytes[] proofs,uint64 submittedAt)${CIPHERTEXT_T}${ENCRYPTED_KEY_T}${KEY_UNLOCK_T}`),
  pastDelivery: k(`Delivery(bytes32 commitmentId,uint8 attempt,Ciphertext ciphertext,string plaintextSha256,string plaintextMime,EncryptedKey[] encryptedKeys,uint64 submittedAt)${CIPHERTEXT_T}${ENCRYPTED_KEY_T}${KEY_UNLOCK_T}`),
  sealedKey: k('SealedKey(string scheme,string ciphertext)'),
  beacon: k('Beacon(string source,uint64 round,bytes32 value,bytes signature)'),
  decision: k(`Decision(bytes32 commitmentId,uint8 attempt,bytes32 deliveryHash,address adjudicator,string role,string outcome,bytes32 seed,bytes32 policyHash,bytes32 registryHash,bytes32 judgmentRecordHash,SealedKey keyForBuyer,string appealGround,Beacon beacon,EncryptedKey[] encryptedKeys,bytes32 nonce,uint64 expiresAt)Beacon(string source,uint64 round,bytes32 value,bytes signature)${ENCRYPTED_KEY_T}${KEY_UNLOCK_T}SealedKey(string scheme,string ciphertext)`),
  domain: k('EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)'),
};
const termsType = (v: SignedVersion) => k(`CommitmentTerms(string schemaVersion,string clubId,bytes32 rulebookHash,address buyer,address seller,address buyerPaymentAddress,address sellerPayoutAddress,bytes32 deliverableHash,bytes32 acceptanceHash,TokenAmount price,Adjudication adjudication,Timing timing,Settlement settlement,Remedy remedy,Disclosure disclosure,string buyerEncryptionPublicKey,bytes32 nonce,uint64 createdAt)${ADJUDICATION_T}Disclosure(string level)Remedy(string onReject)${SETTLEMENT_TS[v]}${TIMING_TS[v]}${TOKEN_AMOUNT_T}`);
const ROLES = ['primary', 'fallback', 'appeal'] as const;
const OUTCOMES = ['accept', 'reject', 'escalate', 'cure'] as const;

export function commitmentIdOfView(t: J, v: SignedVersion = '0.9'): Hex {
  const token = k(lc(t.token));
  const amount = (a: bigint) => H('bytes32, bytes32, uint256', [TH.tokenAmount, token, a]);
  const m = t.timing;
  const grace = v === '0.8' ? [] : [m.rejectGraceSec];
  const timing = H(`bytes32, uint64, uint64, uint64, uint64, uint64, uint64, uint64, ${v === '0.8' ? '' : 'uint64, '}uint8, uint64, uint64, uint64`, [k(TIMING_TS[v]), m.offerExpiresAt, m.fundBy, m.deliverBy, m.judgeBy, m.fallbackBy, m.appealWindowSec, m.appealDecideSec, ...grace, m.maxSubmissions, m.disputeBy, m.disputeJudgeSec, m.disputeFallbackSec]);
  const adjudication = H('bytes32, address, address, address, bytes32, bytes32, bytes32, bytes32', [TH.adjudication, t.adjudicator, t.fallbackAdjudicator, t.appealAdjudicator, t.policyIdHash, amount(t.fee), t.registryHash, t.policyHash]);
  const settlement = v === '0.8' ? H('bytes32, bytes32, bytes32', [k(SETTLEMENT_TS[v]), k('guaranteed_on_decision'), token]) : H('bytes32, bytes32, bytes32, bytes32', [k(SETTLEMENT_TS[v]), k('guaranteed_on_decision'), token, t.releaseHash]);
  return H('bytes32, bytes32, bytes32, bytes32, address, address, address, address, bytes32, bytes32, bytes32, bytes32, bytes32, bytes32, bytes32, bytes32, bytes32, bytes32, uint64', [
    termsType(v), t.schemaVersionHash, t.clubIdHash, t.rulebookHash, t.buyer, t.seller, t.buyerPaymentAddress, t.sellerPayoutAddress, t.deliverableHash, t.acceptanceHash, amount(t.price),
    adjudication, timing, settlement, t.remedyHash, t.disclosureHash, t.buyerKeyHash, t.nonce, t.createdAt,
  ]);
}
const acceptanceHashOf = (id: Hex, t: J, a: J): Hex => {
  const token = k(lc(t.token));
  const amount = (x: bigint) => H('bytes32, bytes32, uint256', [TH.tokenAmount, token, x]);
  return H('bytes32, bytes32, address, bytes32, bytes32, bytes32, bytes32, bytes32, bytes32, uint64', [TH.acceptance, id, t.adjudicator, a.seedCommitment, t.policyHash, t.registryHash, amount(t.fee), amount(a.bondReserved), a.nonce, a.expiresAt]);
};
const agreeHashOf = (id: Hex, buyer: string, a: J): Hex => H('bytes32, bytes32, address, bytes32, uint64', [TH.agree, id, buyer, a.nonce, a.expiresAt]);
export const deliveryHashOfView = (id: Hex, d: J): Hex =>
  d.buyerSealedKeyHash === undefined
    ? H('bytes32, bytes32, uint8, bytes32, bytes32, bytes32, bytes32, uint64', [TH.pastDelivery, id, d.attempt, d.ciphertextHash, d.plaintextSha256Hash, d.plaintextMimeHash, d.encryptedKeysHash, d.submittedAt])
    : H('bytes32, bytes32, uint8, bytes32, bytes32, bytes32, bytes32, bytes32, bytes32, uint64', [TH.delivery, id, d.attempt, d.ciphertextHash, d.plaintextSha256Hash, d.plaintextMimeHash, d.encryptedKeysHash, d.buyerSealedKeyHash, d.proofsHash, d.submittedAt]);
const decisionHashOf = (id: Hex, adjudicator: string, t: J, m: J): Hex => {
  const sealed = H('bytes32, bytes32, bytes32', [TH.sealedKey, k(m.keyScheme), k(m.keyCiphertext)]);
  const beacon = H('bytes32, bytes32, uint64, bytes32, bytes32', [TH.beacon, m.beaconSourceHash, m.beaconRound, m.beaconValue, keccak256(m.beaconSignature)]);
  return H('bytes32, bytes32, uint8, bytes32, address, bytes32, bytes32, bytes32, bytes32, bytes32, bytes32, bytes32, bytes32, bytes32, bytes32, bytes32, uint64', [
    TH.decision, id, m.attempt, m.deliveryHash, adjudicator, k(ROLES[m.role]!), k(OUTCOMES[m.outcome]!), m.seed, t.policyHash, t.registryHash,
    m.judgmentRecordHash, sealed, m.appealGroundHash, beacon, m.encryptedKeysHash, m.nonce, m.expiresAt,
  ]);
};
const digestOf = (pin: Pin, structHash: Hex): Hex =>
  keccak256(concat(['0x1901', H('bytes32, bytes32, bytes32, uint256, address', [TH.domain, k(pin.domain.name), k(pin.domain.version), BigInt(pin.domain.chainId), pin.domain.verifyingContract]), structHash]));

export class Failed extends Error {
  readonly check: string;
  constructor(check: string, why: string) {
    super(`${check}: ${why}`);
    this.check = check;
  }
}
const RECORD_MUST_PASS = ['domain is pinned', 'commitment ID', "seller's terms signature", 'termsHash in events', 'event hashes', 'operator receipts', 'ciphertext sha256', 'judgment recordHash', "adjudicator's record signature", 'judgment names the delivery', 'hold is price plus fee'];
const RECORD_MAY_FAIL = new Set(['operator fee']);
const REPLAY = 'https://evidence.invalid';

async function recordOffline(b: J, workOmitted: boolean): Promise<Check[]> {
  const id = b.commitmentId as Hex;
  const sha = String(b.events.find((e: J) => e.type === 'delivery.submitted')?.payload?.ciphertext?.sha256);
  const closing = b.events.filter((e: J) => e.type === 'settlement.released' || e.type === 'settlement.refunded').at(-1);
  const state = { commitmentId: id, escrowState: closing?.type === 'settlement.released' ? 'Released' : closing ? 'Refunded' : null, appealState: 'none', settledAt: closing?.at ?? null, finalAt: closing?.at ?? null };
  const json = (x: J) => () => new Response(JSON.stringify(x), { status: 200, headers: { 'content-type': 'application/json' } });
  const routes = new Map<string, () => Response>([
    ['/.well-known/holdback.json', json({ domain: b.operator.domain, receiptSigner: b.operator.receiptSigner })],
    [`/v1/commitments/${id}`, json(state)],
    [`/v1/commitments/${id}/terms`, json(b.terms)],
    [`/v1/commitments/${id}/events`, json({ items: b.events })],
    [`/v1/commitments/${id}/receipts`, json({ items: b.receipts })],
    [`/v1/commitments/${id}/judgment`, json(b.judgment)],
    ...(workOmitted ? [] : [[`/v1/ciphertext/${sha}`, () => new Response(Buffer.from(String(b.ciphertext).slice(2), 'hex'), { status: 200 })] as [string, () => Response]]),
  ]);
  const network = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request) => {
    const u = new URL(input instanceof Request ? input.url : String(input));
    const answer = u.origin === REPLAY ? routes.get(u.pathname) : undefined;
    return answer ? answer() : new Response(null, { status: 404 });
  }) as typeof fetch;
  try {
    return (await dealRecord(id, { operators: [REPLAY], party: 'seller' })).checks;
  } finally {
    globalThis.fetch = network;
  }
}

export type Result ={ ok: true; passed: string[]; lines: string[]; decideTx: Hex; decisionSignature: Hex; rpcCommand: string; pin: Pin; pinned: boolean } | { ok: false; passed: string[]; failed: string; why: string; lines: string[] };

const recover = async (hash: Hex, signature: unknown) => {
  try {
    return lc(await recoverAddress({ hash, signature: signature as Hex }));
  } catch {
    return '';
  }
};
export const decimalOf = (amount: bigint, decimals: number): string => {
  const s = amount.toString().padStart(decimals + 1, '0');
  const frac = s.slice(s.length - decimals).replace(/0+$/, '').padEnd(2, '0');
  return `${s.slice(0, s.length - decimals)}.${frac}`;
};
const money = (amount: bigint, token: string, pin: Pin) =>
  lc(token) !== lc(pin.token.id) ? `${amount} base units of token ${lc(token)}` : `${decimalOf(amount, pin.token.decimals)} ${pin.token.symbol}`;
type Shape = 1 | 'hashed' | { [key: string]: Shape };
const AMOUNT: Shape = { token: 1, amount: 1 };
const termsShape = (v: SignedVersion): Shape => ({
  schemaVersion: 1, clubId: 1, rulebookHash: 1, buyer: 1, seller: 1, buyerPaymentAddress: 1, sellerPayoutAddress: 1, deliverable: 'hashed', acceptance: 'hashed', price: AMOUNT,
  adjudication: { adjudicator: 1, fallbackAdjudicator: 1, appealAdjudicator: 1, policyId: 1, fee: AMOUNT, registryHash: 1, policyHash: 1 },
  timing: { offerExpiresAt: 1, fundBy: 1, deliverBy: 1, judgeBy: 1, fallbackBy: 1, appealWindowSec: 1, appealDecideSec: 1, ...(v === '0.8' ? {} : { rejectGraceSec: 1 as const }), maxSubmissions: 1 },
  settlement: { mode: 1, token: 1, ...(v === '0.8' ? {} : { release: 1 as const }) }, remedy: { onReject: 1 }, disclosure: { level: 1 }, buyerEncryptionPublicKey: 1, nonce: 1, createdAt: 1, id: 1, signatures: { seller: 1 },
});
const prunedShape = (v: SignedVersion): Shape => ({ ...Object.fromEntries(Object.entries(termsShape(v) as { [key: string]: Shape }).filter(([k]) => k !== 'deliverable' && k !== 'acceptance')), prunedTerms: { deliverableHash: 1, acceptanceHash: 1 } });
const exact = (v: J, s: Shape): boolean =>
  s === 1 ? typeof v === 'string' || typeof v === 'number'
  : s === 'hashed' ? v !== null && typeof v === 'object'
  : v !== null && typeof v === 'object' && !Array.isArray(v) && keysOf(v) === Object.keys(s).sort().join(',') && Object.entries(s).every(([key, x]) => exact(v[key], x));
const keysOf = (o: J) => (o && typeof o === 'object' && !Array.isArray(o) ? Object.keys(o).sort().join(',') : '');

export type CheckOptions = { receipt?: J; workOmitted?: boolean };
export async function checkBundle(b: J, o: CheckOptions = {}): Promise<Result> {
  const passed: string[] = [];
  const must = (check: string, ok: unknown, why: string) => {
    if (!ok) throw new Failed(check, why);
    if (!passed.includes(check)) passed.push(check);
  };
  try {
    return { ok: true, passed, ...(await run(b, o, must, passed)) };
  } catch (e) {
    const f = e instanceof Failed ? e : new Failed('well-formed bundle', `a value could not be read (${e instanceof Error ? e.name : 'error'})`);
    return { ok: false, passed, failed: f.check, why: f.message.slice(f.check.length + 2), lines: [`FAILED  ${plain(f.message)}`, `This bundle is not a true record of the deal it names: do not rely on it. ${passed.length} checks passed before this one.`] };
  }
}

type Must = (check: string, ok: unknown, why: string) => void;
async function run(b: J, o: CheckOptions, must: Must, passed: string[]): Promise<{ lines: string[]; decideTx: Hex; decisionSignature: Hex; rpcCommand: string; pin: Pin; pinned: boolean }> {
  must('bundle shape', keysOf(b) === 'bundle,ciphertext,commitmentId,events,judgment,operator,receipts,terms,transactions' && b.bundle === FORMAT, `not a ${FORMAT} file with exactly its fields`);
  const id = b.commitmentId as Hex;
  must('bundle shape', ID.test(String(id)) && keysOf(b.operator) === 'domain,receiptSigner' && Array.isArray(b.events) && Array.isArray(b.receipts) && HEX.test(String(b.ciphertext)), 'a field is malformed');
  const omitted = o.workOmitted === true;
  if (omitted) must('the work is left out', b.ciphertext === '0x', 'a bundle checked without the work carries ciphertext "0x"');

  const d = b.operator.domain;
  const known = knownPins({ readOnly: true }).find((p) => p.chain && keysOf(d) === 'chainId,name,verifyingContract,version' && d.name === p.domain.name && d.version === p.domain.version && isSignedVersion(d.version) && String(d.chainId) === String(p.domain.chainId) && d.verifyingContract === lc(p.domain.verifyingContract));
  must('pinned settlement layer', known, `the bundle's EIP-712 domain ${plain(JSON.stringify(d)).slice(0, 200)} is not a chain deployment this command pins (examples/deployments.ts); for an earlier deployment, pass its file from contracts/deployments/ as HOLDBACK_DEPLOYMENT`);
  const version = d.version as SignedVersion;
  const pin: Pin = known!;
  const c = pin.chain!;
  const own = !SEPOLIA || lc(c.rules) !== lc(SEPOLIA.rules);

  must('terms bodies are in the bundle', !exact(b.terms, prunedShape(version)), 'the operator deleted the terms bodies when the deal reached its final state (ADR-0058): fetch again with --terms <your signed terms file>, which adds them after checking their hashes');
  must('terms carry only signed fields', exact(b.terms, termsShape(version)), 'the terms carry a field the commitment ID does not cover');
  const { id: _servedId, signatures: _signatures, ...terms } = b.terms; // eslint-disable-line @typescript-eslint/no-unused-vars
  must('terms name a disclosure level', LEVELS.includes(terms.disclosure?.level), `the terms name the level ${plain(String(terms.disclosure?.level))}`);
  const hidden = terms.disclosure.level !== 'public';

  const events: J[] = b.events;
  must('events', events.length > 0 && events.every((e, i) => Number.isSafeInteger(e?.seq) && (i === 0 || e.seq > events[i - 1].seq)), 'the events are not in increasing sequence order');
  for (const [i, e] of events.entries()) {
    must('events name this commitment', e.commitmentId === id, `event ${e.seq} names ${plain(String(e.commitmentId))}`);
    if (i > 0 && e.seq === events[i - 1].seq + 1) must('event chain', e.prevHash === events[i - 1].hash, `event ${e.seq}'s prevHash is not event ${e.seq - 1}'s hash`);
  }
  const signer = String(b.operator.receiptSigner);
  must('operator receipts', /^0x[0-9a-fA-F]{40}$/.test(signer) && b.receipts.length === events.length, `${b.receipts.length} receipts for ${events.length} events`);
  for (const e of events) {
    const mine = b.receipts.filter((r: J) => r?.eventSeq === e.seq);
    const r = mine[0];
    must('operator receipts', mine.length === 1 && keysOf(r) === 'commitmentId,eventHash,eventSeq,operator,signature', `event ${e.seq} has ${mine.length} receipts, or a receipt with other fields`);
    must('receipts name this commitment', r.commitmentId === id && r.eventHash === e.hash && r.operator === signer, `the receipt for event ${e.seq} names another commitment, event or operator`);
  }

  const record = await recordOffline(b, omitted);
  for (const name of RECORD_MUST_PASS.filter((x) => !omitted || x !== 'ciphertext sha256')) {
    const got = record.filter((x) => x.check === name);
    must(`deal record: ${name}`, got.length > 0 && got.every((x) => x.ok === true), plain(got.map((x) => x.why ?? x.how ?? 'failed').join('; ') || 'the record did not run this check').slice(0, 300));
  }
  for (const x of record) if (x.ok === false && !RECORD_MAY_FAIL.has(x.check)) must(`deal record: ${x.check}`, false, plain(String(x.how ?? x.why ?? 'failed')).slice(0, 300));

  const named = [...new Set(events.filter((e) => e.payload?.tx !== undefined).map((e) => e.payload.tx))];
  must('transactions', keysOf(b.transactions) === [...named].sort().join(','), 'the bundle does not carry exactly the transactions the events name');
  const calls = new Map<string, { functionName: string; args: J }>();
  for (const hash of named) {
    const raw = b.transactions[hash];
    must('transactions hash to their names', ID.test(String(hash)) && HEX.test(String(raw)) && keccak256(raw) === hash, `the bytes given for transaction ${plain(String(hash))} do not hash to it`);
    let tx: J;
    try {
      tx = parseTransaction(raw);
    } catch {
      tx = null;
    }
    must('transactions call the rules contract', tx && tx.chainId === c.tokenDomain.chainId && lc(tx.to) === lc(c.rules), `transaction ${hash} is not a call to the pinned rules contract ${c.rules} on chain ${c.tokenDomain.chainId}`);
    let call: J;
    try {
      call = decodeFunctionData({ abi: RULES_ABIS[version], data: tx.data });
    } catch {
      call = null;
    }
    must('transactions call the rules contract', call, `transaction ${hash}'s calldata is not a rules-contract call`);
    calls.set(hash, call);
  }
  const one = (type: string) => {
    const xs = events.filter((e) => e.type === type);
    must(`one ${type} event`, xs.length === 1, `the log has ${xs.length} ${type} events; this command checks deals closed by one decision (accept or reject) only`);
    return xs[0];
  };
  const callOf = (e: J, fn: string[]) => {
    const call = calls.get(e.payload?.tx);
    must(`${e.type} transaction`, call && fn.includes(call.functionName), `${e.type} names a transaction that is not ${fn.join(' or ')}`);
    must(`${e.type} transaction is for these terms`, commitmentIdOfView(call!.args[0], version) === id, `the terms in transaction ${e.payload.tx} hash to another commitment ID`);
    return call!.args;
  };
  const funded = one('hold.funded');
  const [t, sellerSig, acc, agree, funding] = callOf(funded, ['agreeAndFund']);
  must("seller's signature in the funding call", (await recover(digestOf(pin, id), sellerSig)) === lc(t.seller) && lc(t.seller) === lc(terms.seller), 'it does not recover to the seller');
  must("primary adjudicator's acceptance", (await recover(digestOf(pin, acceptanceHashOf(id, t, acc)), acc.signature)) === lc(terms.adjudication.adjudicator) && acc.bondReserved === 0n, 'it does not recover to the primary adjudicator the terms name');
  const accepted = one('adjudicator.accepted').payload?.acceptance;
  must("primary adjudicator's acceptance", accepted && accepted.seedCommitment === acc.seedCommitment && accepted.nonce === acc.nonce && lc(accepted.signature) === lc(acc.signature) && secs(accepted.expiresAt) === acc.expiresAt, 'the acceptance the event records is not the one the funding call carried');
  must("buyer's agreement", (await recover(digestOf(pin, agreeHashOf(id, t.buyer, agree)), agree.signature)) === lc(terms.buyer), 'it does not recover to the buyer the terms name');
  const total = BigInt(terms.price.amount) + BigInt(terms.adjudication.fee.amount);
  const fundingSigner = await recoverTypedDataAddress({
    domain: c.tokenDomain, types: { ReceiveWithAuthorization: ERC3009_TYPES.ReceiveWithAuthorization }, primaryType: 'ReceiveWithAuthorization',
    message: { from: terms.buyerPaymentAddress, to: c.collector, value: total, validAfter: 0n, validBefore: secs(terms.timing.fundBy), nonce: fundingNonceOf(terms, id, c) },
    signature: funding.signature,
  }).catch(() => '');
  must("payment address's funding authorization", lc(fundingSigner) === lc(terms.buyerPaymentAddress), `it does not recover to the payment address ${terms.buyerPaymentAddress} for ${total} base units`);

  const delivered = one('delivery.submitted');
  const da = callOf(delivered, ['deliver', 'decide']);
  const [dv, dvSig] = da.length === 3 ? [da[1], da[2]] : [da[2], da[3]];
  const p = delivered.payload;
  const deliveryHash = deliveryHashOfView(id, dv);
  must('delivery hash', deliveryHash === p.deliveryHash && dv.attempt === p.attempt && dv.attempt === 1, 'the delivery in the calldata is not the one the event records');
  must("seller's signature on the delivery", (await recover(digestOf(pin, deliveryHash), dvSig)) === lc(terms.seller), 'it does not recover to the seller the terms name');
  const ct = p.ciphertext ?? {};
  const ctHash = H('bytes32, bytes32, bytes32, uint64, bytes32', [TH.ciphertext, k(String(ct.uri)), k(String(ct.sha256)), BigInt(Number.isSafeInteger(ct.bytes) ? ct.bytes : 0), k(String(ct.cipher))]);
  must('delivery names the ciphertext', ctHash === dv.ciphertextHash && k(String(p.plaintextSha256)) === dv.plaintextSha256Hash, 'the ciphertext or plaintext hash the event records is not the one the seller signed');
  const bytes = Buffer.from(b.ciphertext.slice(2), 'hex');
  const sha = String(ct.sha256);

  const decidedEvent = one('judgment.decided');
  const decideTx = decidedEvent.payload.tx as Hex;
  const [, m] = callOf(decidedEvent, ['decide']);
  must('decision role and outcome', m.role <= 2 && m.outcome <= 1, `the decision is ${OUTCOMES[m.outcome] ?? 'unknown'} by role ${ROLES[m.role] ?? 'unknown'}; this command checks a final accept or reject only`);
  const role = ROLES[m.role]!;
  const outcome = OUTCOMES[m.outcome]!;
  const decider = lc(role === 'primary' ? terms.adjudication.adjudicator : role === 'fallback' ? terms.adjudication.fallbackAdjudicator : terms.adjudication.appealAdjudicator);
  must('decision names the delivery', m.attempt === dv.attempt && m.deliveryHash === deliveryHash, 'the decision judged another delivery');
  must("adjudicator's signature on the decision", (await recover(digestOf(pin, decisionHashOf(id, decider, t, m)), m.signature)) === decider, `it does not recover to the ${role} adjudicator ${decider} the terms name`);
  if (role === 'primary') must('decision reveals the seed', keccak256(m.seed) === acc.seedCommitment, "the decision's seed does not hash to the seed commitment the primary signed at acceptance");
  must('decision carries the key on an accept only', (outcome === 'accept') === (m.keyCiphertext !== ''), 'an accept carries no key for the buyer, or a reject carries one');
  if (version !== '0.8' && outcome === 'accept') {
    const released = sealedKeyHashOf(terms.buyer, { scheme: m.keyScheme, ciphertext: m.keyCiphertext });
    const none = /^0x0{64}$/.test(dv.buyerSealedKeyHash);
    must('the accept pays with the key the delivery commits', none ? terms.settlement.release === 'on_decision' : released === lc(dv.buyerSealedKeyHash), none ? 'the delivery commits no key for the buyer, and the terms need one' : "the decision's key is not the one the seller committed to the buyer");
  }
  const dp = decidedEvent.payload;
  must('the log records the decision', dp.role === role && dp.outcome === outcome && dp.recordHash === m.judgmentRecordHash, "the judgment.decided event is not the signed decision's");

  const r = b.judgment ?? {};
  const { recordHash } = r;
  must('judgment record is the decision\'s', r.recordUri === undefined && recordHash === m.judgmentRecordHash, `the record's hash is ${plain(String(recordHash))}; the signed decision names ${m.judgmentRecordHash}`);
  must('judgment record names this deal', r.commitmentId === id && r.attempt === m.attempt && r.deliveryHash === deliveryHash && lc(r.adjudicator) === decider && r.role === role, 'the record is for another commitment, attempt, delivery, adjudicator or role');
  must('judgment record names the policy and seed', r.panel?.policyHash === terms.adjudication.policyHash && r.panel?.policyId === terms.adjudication.policyId && r.panel?.seed === m.seed && (role !== 'primary' || r.panel?.seedCommitment === acc.seedCommitment), "the record's policy or seed is not the terms' and the decision's");
  const want = (terms.acceptance?.deterministicChecks ?? []).map((x: J, i: number) => `${hidden ? `check-${i + 1}` : x.id}:${x.required}`).sort().join(',');
  const det: J[] = Array.isArray(r.deterministic) ? r.deterministic : [];
  must("judgment record ran the terms' checks", det.map((x) => `${x.checkId}:${x.required}`).sort().join(',') === want && det.every((x) => typeof x.passed === 'boolean'), "the record's checks are not exactly the terms' deterministic checks");
  must('judgment record decides as the decision', r.aggregate?.decision === outcome, `the record decides ${plain(String(r.aggregate?.decision))}; the signed decision is ${outcome}`);
  const criteria = terms.acceptance?.rubric?.criteria?.length ?? 0;
  if (outcome === 'accept') must('an accept follows the terms', det.every((x) => !x.required || x.passed) && (criteria === 0 || r.panel?.ran === true) && terms.acceptance?.sealedChecks === undefined, 'the record accepts with a required check failed, or with rubric criteria and no panel run, or with sealed checks this command cannot check');

  const closing = events.filter((e) => e.type === 'settlement.released' || e.type === 'settlement.refunded');
  must('the decision settled at once', !events.some((e) => e.type === 'settlement.reject_held'), 'the reject held the price for the grace period the terms set (ADR-0048), so a later transaction closed the deal; this command checks a decision that settled in its own transaction');
  must('the log records the settlement', closing.length === 1 && closing[0].type === (outcome === 'accept' ? 'settlement.released' : 'settlement.refunded') && closing[0].payload.tx === decideTx, `the log does not close the deal with the decision's ${outcome}`);
  for (const e of events) if (e.payload?.tx !== undefined) must('every transaction is checked', [funded.payload.tx, delivered.payload.tx, decideTx].includes(e.payload.tx), `${plain(String(e.type))} names transaction ${e.payload.tx}, which none of the checked calls is`);

  const short = (h: string) => `${h.slice(0, 10)}…${h.slice(-4)}`;
  const rpcCommand = `curl -s -X POST -H 'content-type: application/json' --data '{"jsonrpc":"2.0","id":1,"method":"eth_getTransactionReceipt","params":["${decideTx}"]}' ${c.tokenDomain.chainId === 11155111 ? 'https://ethereum-sepolia-rpc.publicnode.com' : `<a node for chain ${c.tokenDomain.chainId}>`}`;
  const required = det.filter((x) => x.required);
  const lines = [
    `PASSED  ${passed.length} offline checks on commitment ${id}, chain ${c.tokenDomain.chainId}, rules contract ${lc(c.rules)}.`,
    ...(own ? ['Settlement layer: the deployment you passed in HOLDBACK_DEPLOYMENT. This command does not pin it, so these results hold only if you trust that file.'] : []),
    ...(hidden ? ['This is a private deal, and this file holds its contract in the clear. Whoever you give the file to can read it.'] : []),
    '',
    'What this file proves, with no network:',
    `- The seller ${lc(terms.seller)} signed these terms. They hash to the commitment ID, so no term can differ from what was signed.`,
    `- The buyer ${lc(terms.buyer)} signed its agreement to them, and its payment address ${lc(terms.buyerPaymentAddress)} signed the transfer of ${money(total, terms.price.token, pin)} into the escrow: the price ${money(BigInt(terms.price.amount), terms.price.token, pin)} and the adjudicator's fee.`,
    `- The primary adjudicator ${lc(terms.adjudication.adjudicator)} signed its acceptance of the case.`,
    omitted ? `- The seller signed delivery ${short(deliveryHash)}, naming encrypted work ${short(sha)}; the work is left out of this file.` : `- The seller signed delivery ${short(deliveryHash)}; its encrypted work (${bytes.length} bytes, ${short(sha)}) is in this file.`,
    `- The ${role} adjudicator ${decider} signed the decision "${outcome}" on that delivery, citing judgment record ${short(recordHash)}, which it also signed.`,
    `- That record ran exactly the terms' ${det.length} deterministic checks: ${det.map((x) => `${plain(String(x.checkId))} ${x.passed ? 'passed' : 'FAILED'}`).join(', ')}${required.length === det.length ? ', all required' : ''}. ${r.panel?.ran ? 'A judge panel ran.' : criteria === 0 ? 'No judge panel ran: the terms have no rubric criteria.' : 'No judge panel ran.'} Its reasons: ${plain((r.aggregate?.reasons ?? []).join('; ')).slice(0, 300)}.`,
    `- These signed messages are in transactions ${named.map(short).join(', ')}, whose bytes are in this file and hash to those transaction hashes.`,
    `- Operator ${signer} signed a receipt for each of the ${events.length} events it recorded. That is this operator's own account: compare the address with GET /v1/status of an operator you trust.`,
    '',
    'What it does not prove:',
    `- That the transactions were mined and succeeded, so that the money moved and the contract found it was that adjudicator's turn. One chain read proves it: the receipt of the decide transaction ${decideTx}. From a node you trust:`,
    `    ${rpcCommand} > receipt.json`,
    `  then run this check again with --receipt receipt.json.`,
    "- That the work itself passes the checks. The work is encrypted to the buyer and the adjudicators; a key holder can open it and rerun the checks with examples/check-delivery.ts.",
  ];

  if (o.receipt !== undefined) {
    const x = o.receipt?.result !== undefined ? o.receipt.result : o.receipt;
    must('chain receipt', x && x.transactionHash === decideTx && x.status === '0x1' && lc(x.to) === lc(c.rules) && /^0x[0-9a-f]+$/.test(String(x.blockNumber)), `the receipt is not a successful receipt of transaction ${decideTx} to the rules contract`);
    const logs = (Array.isArray(x.logs) ? x.logs : []).filter((l: J) => l && typeof l === 'object' && lc(l.address) === lc(c.rules)).map((l: J) => {
      try {
        return decodeEventLog({ abi: RULES_ABIS[version], data: l.data, topics: l.topics }) as J;
      } catch {
        return null;
      }
    }).filter(Boolean);
    const decided = logs.find((l: J) => l.eventName === 'Decided' && l.args.id === id);
    must('chain receipt records the decision', decided && lc(decided.args.adjudicator) === decider && decided.args.role === m.role && decided.args.outcome === m.outcome && decided.args.judgmentRecordHash === recordHash && decided.args.seed === m.seed, 'the receipt has no Decided event for this commitment with the signed decision');
    const paid = logs.find((l: J) => l.eventName === (outcome === 'accept' ? 'PaymentReleased' : 'Refunded') && l.args.jobId === id && l.args.amount === BigInt(terms.price.amount) && lc(outcome === 'accept' ? l.args.provider : l.args.client) === lc(outcome === 'accept' ? terms.seller : terms.buyer));
    must('chain receipt records the payment', paid, `the receipt has no ${outcome === 'accept' ? 'PaymentReleased' : 'Refunded'} event paying the price ${terms.price.amount} on this commitment for the ${outcome === 'accept' ? 'seller' : 'buyer'} the terms name`);
    lines.splice(lines.indexOf('What it does not prove:'), 4,
      'What the chain read adds:',
      `- Transaction ${decideTx} succeeded in block ${BigInt(x.blockNumber)} on the chain the node serves: the rules contract recorded the decision "${outcome}" and ${outcome === 'accept' ? `paid the price ${money(BigInt(terms.price.amount), terms.price.token, pin)} to the seller's payout address ${lc(terms.sellerPayoutAddress)}` : `returned the price ${money(BigInt(terms.price.amount), terms.price.token, pin)} to the buyer's payment address ${lc(terms.buyerPaymentAddress)}`}. The contract checked the same signatures when it ran.`,
      '',
      'What it does not prove:');
    lines[0] = `PASSED  ${passed.length} checks on commitment ${id}, chain ${c.tokenDomain.chainId}, rules contract ${lc(c.rules)}: offline, and the chain read you gave.`;
  }
  return { lines, decideTx, decisionSignature: m.signature as Hex, rpcCommand, pin: pin, pinned: !own };
}

export function withBodies(served: J, own: J): J {
  const { prunedTerms, ...rest } = served;
  if (jcsHash(own?.deliverable) !== lc(prunedTerms.deliverableHash) || jcsHash(own?.acceptance) !== lc(prunedTerms.acceptanceHash)) throw new Error("the --terms file's deliverable and acceptance do not hash to the deliverableHash and acceptanceHash the operator serves for this deal");
  return { ...rest, deliverable: own.deliverable, acceptance: own.acceptance };
}

export async function fetchBundle(id: string, o: { operator: string; rpc: string; terms?: J; signingKey?: Hex; encryptionSecretKey?: string }): Promise<Bundle> {
  if (!ID.test(id)) throw new Error('give the commitment ID as 0x and 64 lowercase hex characters');
  const base = new URL(o.operator).origin;
  let authorization: string | undefined;
  const get = async (path: string) => {
    const res = await fetch(`${base}${path}`, { signal: AbortSignal.timeout(20_000), ...(authorization ? { headers: { authorization } } : {}) });
    if (!res.ok) throw new Error(`${base}${path} answered ${res.status}${res.status === 401 ? ' (a private deal: set HOLDBACK_KEY to the signing key you dealt with)' : ''}`);
    return res;
  };
  const json = async (path: string) => (await get(path)).json() as Promise<J>;
  const page = async (path: string) => {
    const items: J[] = [];
    let cursor: string | null = null;
    for (let i = 0; i < 50; i++) {
      const body: J = await json(`${path}?limit=200${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
      items.push(...(Array.isArray(body.items) ? body.items : []));
      cursor = typeof body.nextCursor === 'string' && body.nextCursor ? body.nextCursor : null;
      if (!cursor) break;
    }
    return items;
  };
  const discovery = await json('/.well-known/holdback.json');
  let served = await json(`/v1/commitments/${id}/terms`);
  if (isProjection(served)) {
    if (!o.signingKey || !o.encryptionSecretKey) throw new Error('this is a private deal, so only its buyer and its seller can fetch its evidence: set HOLDBACK_KEY and HOLDBACK_ENCRYPTION_KEY to the two keys you dealt with');
    authorization = await tokenFor(o.signingKey, id as Hex)(base);
    served = await json(`/v1/commitments/${id}/terms`);
    if (served?.privateTerms) {
      const opened = await openPrivateTerms(served, id as Hex, privateKeyToAccount(o.signingKey).address, new Uint8Array(Buffer.from(o.encryptionSecretKey, 'base64url')));
      served = { ...opened, id: served.id, signatures: served.signatures };
    }
  }
  const terms = served?.prunedTerms && o.terms ? withBodies(served, o.terms) : served;
  const events = (await page(`/v1/commitments/${id}/events`)).sort((a, b) => a.seq - b.seq);
  const receipts = (await page(`/v1/commitments/${id}/receipts`)).sort((a, b) => a.eventSeq - b.eventSeq);
  const judgment = await json(`/v1/commitments/${id}/judgment`);
  delete judgment.recordUri;
  const sha = String(events.find((e) => e.type === 'delivery.submitted')?.payload?.ciphertext?.sha256);
  if (!CIPHERTEXT_ID.test(sha)) throw new Error('the deal has no delivery with a ciphertext');
  const ciphertext = `0x${Buffer.from(await (await get(`/v1/ciphertext/${sha}`)).arrayBuffer()).toString('hex')}` as Hex;
  const transactions: Record<string, Hex> = {};
  for (const tx of [...new Set(events.filter((e) => e.payload?.tx !== undefined).map((e) => String(e.payload.tx)))]) {
    if (!ID.test(tx)) throw new Error(`an event names a malformed transaction hash ${plain(tx).slice(0, 80)}`);
    const res = await fetch(o.rpc, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_getRawTransactionByHash', params: [tx] }), signal: AbortSignal.timeout(20_000) });
    const raw = ((await res.json()) as J)?.result;
    if (typeof raw !== 'string' || !HEX.test(raw)) throw new Error(`the node at ${new URL(o.rpc).origin} did not serve transaction ${tx}; set SEPOLIA_RPC_URL to a node that answers eth_getRawTransactionByHash`);
    transactions[tx] = raw as Hex;
  }
  return { bundle: FORMAT, commitmentId: id as Hex, operator: { receiptSigner: discovery.receiptSigner, domain: discovery.domain }, terms, events, receipts, judgment, ciphertext, transactions };
}

const USAGE = [
  'evidence: one finished deal in one file, checked offline.',
  'Usage:',
  '  node examples/evidence.ts fetch <commitment ID> [--out <file>] [--terms <your signed terms>]   (env HOLDBACK_OPERATOR, SEPOLIA_RPC_URL)',
  '  A final deal\'s terms come without their bodies (ADR-0058); --terms adds yours after checking their hashes.',
  '  A private deal: set HOLDBACK_KEY and HOLDBACK_ENCRYPTION_KEY to the two keys you dealt with. The file then holds the contract in the clear.',
  '  node examples/evidence.ts check <bundle file> [--receipt <file>]',
  'Example:',
  '  node examples/evidence.ts fetch 0x341562ccb28591a4df09a0cfbabfeffec1fff011631585e0a020a177ec192e9b --out deal.json',
  '  node examples/evidence.ts check deal.json',
  'check makes no network call. It exits 0 when every check passed, 1 when one failed, 2 when it could not run.',
].join('\n');

class UsageError extends Error {}
function evidenceKeys(): { signingKey?: Hex; encryptionSecretKey?: string } {
  const signingKey = process.env['HOLDBACK_KEY'], encryptionSecretKey = process.env['HOLDBACK_ENCRYPTION_KEY'];
  if (signingKey && !/^0x[0-9a-fA-F]{64}$/.test(signingKey)) throw new UsageError('HOLDBACK_KEY is your signing key for this deal: 0x and 64 hex characters');
  return { ...(signingKey ? { signingKey: signingKey as Hex } : {}), ...(encryptionSecretKey ? { encryptionSecretKey } : {}) };
}
export async function main(argv: readonly string[], io = { out: (s: string) => console.log(s), err: (s: string) => console.error(s) }): Promise<number> {
  const help = (a: string | undefined) => a === '--help' || a === '-h';
  if (argv.some(help)) {
    (help(argv[0]) ? io.out : io.err)(USAGE);
    return help(argv[0]) ? 0 : 2;
  }
  try {
    const [cmd, target, ...rest] = argv;
    const flag = (name: string) => {
      const i = rest.indexOf(name);
      if (i < 0) return undefined;
      if (rest[i + 1] === undefined) throw new UsageError(`${name} needs a file`);
      return rest[i + 1];
    };
    const known = new Set(['--out', '--receipt', '--terms']);
    for (let i = 0; i < rest.length; i += 2) if (!known.has(rest[i]!)) throw new UsageError(`unknown option ${plain(rest[i]!)}`);
    if (!target) throw new UsageError('give a commitment ID or a bundle file');
    if (cmd === 'fetch') {
      const termsFile = flag('--terms');
      const bundle = await fetchBundle(target, { operator: process.env['HOLDBACK_OPERATOR'] || 'https://api.crow.direct', rpc: process.env['SEPOLIA_RPC_URL'] || 'https://ethereum-sepolia-rpc.publicnode.com', ...evidenceKeys(), ...(termsFile ? { terms: JSON.parse(readFileSync(termsFile, 'utf8')) } : {}) });
      const out = flag('--out') ?? `evidence-${target.slice(0, 10)}.json`;
      writeFileSync(out, `${JSON.stringify(bundle, null, 2)}\n`);
      io.out(`Wrote ${out}: ${bundle.events.length} events, ${Object.keys(bundle.transactions).length} transactions. Check it with: node examples/evidence.ts check ${out}`);
      return 0;
    }
    if (cmd !== 'check') throw new UsageError('the first word is fetch or check');
    const read = (f: string) => JSON.parse(readFileSync(f, 'utf8')) as J;
    const receiptFile = flag('--receipt');
    const r = await checkBundle(read(target), receiptFile ? { receipt: read(receiptFile) } : {});
    (r.ok ? io.out : io.err)(r.lines.join('\n'));
    return r.ok ? 0 : 1;
  } catch (e) {
    io.err(e instanceof UsageError ? `evidence: ${e.message}\n${USAGE}` : `evidence: could not run: ${plain(e instanceof Error ? e.message : String(e)).slice(0, 300)}. This says nothing about the deal.`);
    return 2;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main(process.argv.slice(2)).then((code) => (process.exitCode = code));
