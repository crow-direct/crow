import { readdirSync, readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import nacl from 'tweetnacl';
import { encodeFunctionData, keccak256, type Abi, type Hex } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { describe, expect, it } from 'vitest';
import { checkBundle } from './evidence.ts';
import { commitmentIdOf, deliveryHashOf, fundingNonceOf, jcsHash, knownPins, sealForBuyer, sealedKeyHashOf, typedOf } from './verify.ts';
const { acceptanceView, agreeView, decisionView, deliveryView, termsView } = await import(new URL('../packages/settlement/evm/encode.ts', import.meta.url).href);
type J = any; // eslint-disable-line @typescript-eslint/no-explicit-any
const R = new URL('..', import.meta.url);
const src: J = JSON.parse(gunzipSync(readFileSync(new URL('fixtures/evidence/released-0x341562cc.json.gz', R))).toString());
const ABI = (JSON.parse(readFileSync(new URL('packages/settlement/evm/abis.json', R), 'utf8')) as { rules: Abi }).rules;
const file = readdirSync(new URL('contracts/deployments/', R)).filter((f) => f.endsWith('.json')).find((f) => JSON.parse(readFileSync(new URL(`contracts/deployments/${f}`, R), 'utf8')).rules.toLowerCase() === src.operator.domain.verifyingContract)!;
process.env['HOLDBACK_DEPLOYMENT'] = readFileSync(new URL(`contracts/deployments/${file}`, R), 'utf8');
const pin = knownPins({ readOnly: true }).find((p) => p.chain && p.domain.version === '0.9' && p.domain.verifyingContract === src.operator.domain.verifyingContract)!;
const lc = (s: string) => s.toLowerCase();

async function signedBundle(o: { decidedKey?: 'committed' | 'other' | 'none'; commits?: boolean; cured?: boolean }) {
  const keys = Object.fromEntries(['buyer', 'seller', 'primary', 'fallback', 'appeal', 'op', 'relay'].map((n) => [n, privateKeyToAccount(generatePrivateKey())])) as J;
  const enc = nacl.box.keyPair();
  const { id: oldId, signatures: _s, ...old } = src.terms; void _s;
  const a = (n: string) => lc(keys[n].address);
  const terms: J = { ...old, schemaVersion: '0.9', buyer: a('buyer'), buyerPaymentAddress: a('buyer'), seller: a('seller'), sellerPayoutAddress: a('seller'),
    adjudication: { ...old.adjudication, adjudicator: a('primary'), fallbackAdjudicator: a('fallback'), appealAdjudicator: a('appeal') },
    timing: { ...old.timing, rejectGraceSec: 0 }, settlement: { ...old.settlement, release: 'on_decision_and_key' }, buyerEncryptionPublicKey: Buffer.from(enc.publicKey).toString('base64url') };
  const id = commitmentIdOf(terms), d9 = pin.domain;
  const sign = async (who: string, type: string, m: J) => keys[who].signTypedData(typedOf(type, m, d9)) as Promise<Hex>;
  const sellerSig = await sign('seller', 'CommitmentTerms', terms);
  const core = await import('@holdback/core');
  const coreSign = async (who: string, m: J) => ({ ...m, signature: (await keys[who].sign({ hash: core.messageDigest(core.holdbackDomain(d9.chainId, d9.verifyingContract), m) })) as Hex });
  const seed = keccak256('0x77');
  const zero = { token: terms.price.token, amount: '0' };
  const acc = await coreSign('primary', { type: 'AdjudicatorAcceptance', commitmentId: id, adjudicator: a('primary'), seedCommitment: keccak256(seed), policyHash: terms.adjudication.policyHash, registryHash: terms.adjudication.registryHash, fee: terms.adjudication.fee, bondReserved: zero, nonce: keccak256('0x01'), expiresAt: terms.timing.offerExpiresAt });
  const agree = await coreSign('buyer', { type: 'Agree', commitmentId: id, buyer: terms.buyer, nonce: keccak256('0x02'), expiresAt: terms.timing.offerExpiresAt });
  const c = pin.chain!, total = BigInt(terms.price.amount) + BigInt(terms.adjudication.fee.amount);
  const fundSig = await keys.buyer.signTypedData({ domain: c.tokenDomain, primaryType: 'ReceiveWithAuthorization', types: { ReceiveWithAuthorization: [['from', 'address'], ['to', 'address'], ['value', 'uint256'], ['validAfter', 'uint256'], ['validBefore', 'uint256'], ['nonce', 'bytes32']].map(([name, type]) => ({ name, type })) }, message: { from: terms.buyer, to: c.collector, value: total, validAfter: 0n, validBefore: BigInt(Date.parse(terms.timing.fundBy) / 1000), nonce: fundingNonceOf(terms, id, c) } });
  const oldDelivered = src.events.find((e: J) => e.type === 'delivery.submitted').payload;
  const good = await sealForBuyer(new Uint8Array(32).fill(5), terms), bad = await sealForBuyer(new Uint8Array(32).fill(6), terms);
  const mk = async (at: string) => {
    const body: J = { commitmentId: id, attempt: 1, ciphertext: oldDelivered.ciphertext, plaintextSha256: oldDelivered.plaintextSha256, plaintextMime: terms.deliverable.format, encryptedKeys: [...['primary', 'fallback', 'appeal'].map((n) => ({ ...good, recipient: a(n) })), good], buyerSealedKeyHash: o.commits === false ? `0x${'0'.repeat(64)}` : sealedKeyHashOf(terms.buyer, good), proofs: [], submittedAt: at };
    return { ...body, signature: await sign('seller', 'Delivery', body) };
  };
  const dv = await mk('2026-11-17T08:44:47Z');
  const dh = deliveryHashOf(dv);
  const rec: J = { ...src.judgment, commitmentId: id, deliveryHash: dh, adjudicator: a('primary'), panel: { ...src.judgment.panel, seed, seedCommitment: keccak256(seed) } };
  delete rec.recordHash; delete rec.signature;
  const recordHash = jcsHash(rec); rec.recordHash = recordHash; rec.signature = await keys.primary.signMessage({ message: { raw: recordHash } });
  const k = o.decidedKey === 'other' ? bad : good;
  const decision = await coreSign('primary', { type: 'Decision', commitmentId: id, attempt: 1, deliveryHash: dh, adjudicator: a('primary'), role: 'primary', outcome: 'accept', seed, policyHash: terms.adjudication.policyHash, registryHash: terms.adjudication.registryHash, judgmentRecordHash: recordHash, keyForBuyer: { scheme: k.scheme, ciphertext: k.ciphertext }, nonce: keccak256('0x03'), expiresAt: terms.timing.judgeBy });
  const tx = async (fn: string, args: unknown[], nonce: number) => keys.relay.signTransaction({ chainId: d9.chainId, type: 'eip1559', to: d9.verifyingContract, nonce, gas: 1_000_000n, maxFeePerGas: 10n, maxPriorityFeePerGas: 1n, data: encodeFunctionData({ abi: ABI, functionName: fn, args } as never) }) as Promise<Hex>;
  const view = termsView(terms);
  const T: Record<string, Hex> = {}; const put = (raw: Hex) => { const h = keccak256(raw); T[h] = raw; return h; };
  const t1 = put(await tx('agreeAndFund', [view, sellerSig, acceptanceView(acc as never), agreeView(agree as never), { signature: fundSig }], 1));
  const t2 = put(await tx('deliver', [view, deliveryView(dv as never), dv.signature], 2));
  const t3 = put(await tx('decide', [view, decisionView(decision as never), deliveryView(dv as never), dv.signature], 3));
  const oldTx = Object.fromEntries(src.events.filter((e: J) => e.payload?.tx).map((e: J) => [e.type, e.payload.tx]));
  let text = JSON.stringify(src.events).replaceAll(oldId, id);
  for (const [was, now] of [[old.buyer, a('buyer')], [old.seller, a('seller')], [old.adjudication.adjudicator, a('primary')], [old.adjudication.fallbackAdjudicator, a('fallback')], [old.adjudication.appealAdjudicator, a('appeal')]] as const) text = text.replace(new RegExp(was, 'gi'), now);
  text = text.replaceAll(oldTx['hold.funded'], t1).replaceAll(oldTx['delivery.submitted'], t2).replaceAll(oldTx['judgment.decided'], t3).replaceAll(oldDelivered.deliveryHash, dh).replaceAll(src.judgment.recordHash, recordHash);
  const events: J[] = JSON.parse(text);
  for (const e of events) {
    if (e.type === 'commitment.offered') { e.payload.terms = e.payload.terms.deliverable ? terms : { ...e.payload.terms, ...terms }; e.payload.sellerSignature = sellerSig; e.payload.termsHash = id; }
    if (e.type === 'adjudicator.accepted') { e.payload.acceptance = acc; e.payload.seedCommitment = acc.seedCommitment; }
    if (e.type === 'key.released') e.payload.envelope = { ...(e.payload.path === 'decision' ? k : good), recipient: e.payload.recipient };
  }
  const b: J = { ...src, commitmentId: id, operator: { receiptSigner: keys.op.address, domain: d9 }, terms: { ...terms, id, signatures: { seller: sellerSig } }, events, judgment: rec, transactions: T };
  for (const [i, e] of events.entries()) { if (i) e.prevHash = events[i - 1].hash; delete e.hash; e.hash = jcsHash(e); }
  b.receipts = await Promise.all(events.map(async (e) => ({ operator: keys.op.address, eventSeq: e.seq, eventHash: e.hash, commitmentId: id, signature: await keys.op.signTypedData({ domain: d9, primaryType: 'Receipt', types: { Receipt: [{ name: 'operator', type: 'address' }, { name: 'eventSeq', type: 'uint64' }, { name: 'eventHash', type: 'bytes32' }, { name: 'hasCommitment', type: 'bool' }, { name: 'commitmentId', type: 'bytes32' }] }, message: { operator: keys.op.address, eventSeq: BigInt(e.seq), eventHash: e.hash, hasCommitment: true, commitmentId: id } }) })));
  return b;
}
describe('the offline check on a deal signed under 0.9 (ADR-0046)', () => {
  it('passes a true one', async () => {
    const r = await checkBundle(await signedBundle({}));
    expect(r.ok, r.lines.join('\n')).toBe(true);
  }, 60_000);

  it.each([
    ['an accept that pays with a key the delivery does not commit', { decidedKey: 'other' as const }, /not the one the seller committed/],
    ['an accept on a delivery that commits no key, under on_decision_and_key', { commits: false }, /commits no key for the buyer/],
  ])('attack.false-bundle: fails %s, though every signature in it is real', async (_name, o, why) => {
    const r: J = await checkBundle(await signedBundle(o));
    expect(r.ok).toBe(false);
    expect(r.lines.join('\n')).toMatch(why);
  }, 60_000);
});
