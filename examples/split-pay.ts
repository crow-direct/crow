import { recoverTypedDataAddress, type Hex } from 'viem';
import type { Agent } from './agent.ts';
import { at, chainLines, connect, faucet, flags, fund, plain, refuse, run, say, sha256hex, short, until, type J, type World } from './goal-kit.ts';
import { commitmentIdOf, freshNonce, typedOf, type Intent } from './verify.ts';

const option = flags([
  'split-pay: one price paid in two parts through two linked deals, with fresh keys for both parties and test tokens only. The buyer funds a production deal (400 tUSDC) and a booking deal (100 tUSDC) that names it; once the production hold is funded, both sign a settlement that pays the booking to the seller at once. The production deal then pays on a checked delivery; --outcome missed skips the delivery, and the 400 come back to the buyer at the deadline.',
  'usage: node examples/split-pay.ts [--outcome delivered|missed]',
  'example: node examples/split-pay.ts',
], ['--outcome']);
const OUTCOME = option('--outcome') ?? 'delivered';

const BOOKING = '100000000';
const PRODUCTION = '400000000';
const SHA = '^[0-9a-f]{64}$';
const FILE = { type: 'object', required: ['uri', 'sha256', 'bytes'], properties: { uri: { type: 'string', minLength: 1 }, sha256: { type: 'string', pattern: SHA }, bytes: { type: 'integer', minimum: 1 } } };
const TIMING = OUTCOME === 'missed'
  ? { offerExpiresInSec: 180, fundWithinSec: 240, deliverWithinSec: 300, judgeWithinSec: 60, fallbackWithinSec: 60, appealWindowSec: 0, appealDecideSec: 60 }
  : { offerExpiresInSec: 600, fundWithinSec: 900, deliverWithinSec: 1800, judgeWithinSec: 120, fallbackWithinSec: 120, appealWindowSec: 0, appealDecideSec: 60 };

const productionTerms = (w: World, seller: Agent, buyer: Agent) => ({
  template: 'checks-only', clubId: w.clubId, seller: seller.address,
  buyer: { address: buyer.address, encryptionPublicKey: buyer.encryptionPublicKey },
  adjudicators: w.adjudicators, price: { token: w.pin.token.id, amount: PRODUCTION }, timing: TIMING,
  deliverable: { kind: 'document', format: 'application/json', description: 'Production of the book: a manifest naming the print-ready PDF and the EPUB, each by URI, SHA-256 and size in bytes.' },
  checks: [{ id: 'manifest', type: 'json_schema', required: true, schema: { type: 'object', required: ['pdf', 'epub'], additionalProperties: false, properties: { pdf: FILE, epub: FILE } } }],
});

const bookingTerms = (w: World, seller: Agent, buyer: Agent, production: Hex) => ({
  template: 'checks-only', clubId: w.clubId, seller: seller.address,
  buyer: { address: buyer.address, encryptionPublicKey: buyer.encryptionPublicKey },
  adjudicators: w.adjudicators, price: { token: w.pin.token.id, amount: BOOKING }, timing: TIMING,
  deliverable: { kind: 'document', format: 'application/json', description: 'Booking of the book production. Paid by a settlement both parties sign once the linked production deal is Held.', notes: `linked production commitment ${production}` },
  checks: [{ id: 'receipt', type: 'json_schema', required: true, schema: { type: 'object', required: ['production'], properties: { production: { const: production } } } }],
});

async function servedTerms(a: Agent, id: Hex, seller: string): Promise<J> {
  const { id: servedId, signatures, ...terms } = await a.trusted(`/v1/commitments/${id}/terms`);
  if (commitmentIdOf(terms) !== id || String(servedId).toLowerCase() !== id) refuse(`the terms served for ${id} hash to ${commitmentIdOf(terms)}`);
  const signer = await recoverTypedDataAddress({ ...typedOf('CommitmentTerms', terms, a.domain), signature: signatures?.seller });
  if (signer.toLowerCase() !== seller) refuse(`the seller's signature on ${short(id)} recovers to ${signer}, not ${seller}`);
  return terms;
}

async function heldAtEveryOperator(a: Agent, id: Hex, terms: J): Promise<J> {
  const states: J[] = await Promise.all(a.sources().map((api) => a.call('GET', `/v1/commitments/${id}`, undefined, api)));
  const hold = (BigInt(terms.price.amount) + BigInt(terms.adjudication.fee.amount)).toString();
  for (const s of states) if (s.escrowState !== 'Held' || s.hold?.amount?.amount !== hold) refuse(`${short(id)} reads ${plain(s.escrowState, 40)} holding ${plain(s.hold?.amount?.amount, 40)}, not Held with ${hold}`);
  return states[0];
}

await run(async () => {
  if (!['delivered', 'missed'].includes(OUTCOME)) refuse(`--outcome takes delivered or missed, not ${plain(OUTCOME, 40)}`);
  const started = Date.now();
  console.log('Crow split payment: two linked deals, test tokens only, nothing here is real money');
  at('keys');
  const w = await connect();
  const buyer = w.fresh();
  const seller = w.fresh();
  say(`buyer ${short(buyer.address)} and seller ${short(seller.address)}: fresh keys, held in memory only`);
  at('faucet');
  await faucet(w, buyer);
  await faucet(w, seller);
  const before = BigInt(await buyer.trusted(`/v1/balances/${buyer.address}`, (x) => x.amount));

  at('offer');
  const production = await seller.offer(productionTerms(w, seller, buyer));
  say(`production ${short(production.id)} offered: ${w.tusd(PRODUCTION)} against a PDF and EPUB manifest, deliverBy ${production.terms.timing.deliverBy}`);
  const booking = await seller.offer(bookingTerms(w, seller, buyer, production.id));
  say(`booking ${short(booking.id)} offered: ${w.tusd(BOOKING)}, its terms name production ${short(production.id)}`);

  at('check');
  await until(buyer, production.id, ['AcceptedByAdjudicator'], 120_000);
  await until(buyer, booking.id, ['AcceptedByAdjudicator'], 120_000);
  const p = await servedTerms(buyer, production.id, seller.address);
  const b = await servedTerms(buyer, booking.id, seller.address);
  if (b.deliverable.notes !== `linked production commitment ${production.id}`) refuse(`the booking names ${plain(b.deliverable.notes)}, not production ${production.id}`);
  for (const [field, x, y] of [['buyer', p.buyer, b.buyer], ['seller', p.seller, b.seller], ['token', p.price.token, b.price.token]] as const) if (String(x).toLowerCase() !== String(y).toLowerCase()) refuse(`the two deals name different ${field}s`);
  say(`buyer: both deals AcceptedByAdjudicator, same terms on every operator, IDs recompute, seller signatures recover, the booking names production ${short(production.id)}`);

  const cap = BigInt(PRODUCTION) + BigInt(BOOKING) + BigInt(p.adjudication.fee.amount) + BigInt(b.adjudication.fee.amount);
  say('buyer funds production first, then the booking');
  await fund(w, buyer, p, cap);
  await fund(w, buyer, b, cap);
  await until(buyer, booking.id, ['Held'], 180_000, 2000);

  at('verify');
  const held = await heldAtEveryOperator(seller, production.id, await servedTerms(seller, production.id, seller.address));
  say(`seller: production ${short(production.id)} Held at every operator with ${w.tusd(held.hold.amount.amount)}, deliverBy ${p.timing.deliverBy}`);

  at('settle');
  const nonce = freshNonce();
  const prepared = await buyer.call('POST', '/v1/prepare/settlement', { commitmentId: booking.id, nonce, toSellerBps: 10000, releaseKey: false });
  const intent: Intent = { kind: 'settlement', terms: b, payouts: prepared.submit.body.payouts, releaseKey: false, deliveryHash: null, nonce };
  const mine = await buyer.sign(prepared, intent);
  const theirs = await seller.sign(prepared, intent);
  await buyer.call('POST', mine.path, { ...mine.body, sellerSignature: theirs.body.sellerSignature });
  const settled = await until(buyer, booking.id, ['Settled'], 180_000, 2000);
  say(`booking ${settled.escrowState}: ${w.tusd(BOOKING)} paid to the seller now; its adjudication fee went back to the buyer`);

  if (OUTCOME === 'delivered') {
    at('deliver');
    const pdf = new TextEncoder().encode('%PDF-1.7 sample print-ready interior');
    const epub = new TextEncoder().encode('PK sample EPUB 3 package');
    const manifest = {
      pdf: { uri: 'https://example.com/book/print.pdf', sha256: await sha256hex(pdf), bytes: pdf.length },
      epub: { uri: 'https://example.com/book/book.epub', sha256: await sha256hex(epub), bytes: epub.length },
    };
    await seller.deliver(p, new TextEncoder().encode(JSON.stringify(manifest)));
    say('seller delivered the manifest, encrypted to the buyer and the three adjudicators');
  } else {
    at('wait');
    say(`no delivery: at deliverBy (${p.timing.deliverBy}) the operators send the timeout and the production hold returns to the buyer`);
  }
  at('outcome');
  const want = OUTCOME === 'delivered' ? 'Released' : 'Refunded';
  const done = await until(buyer, production.id, ['Released', 'Refunded'], OUTCOME === 'delivered' ? 300_000 : 900_000, 5000);
  if (done.escrowState !== want) throw new Error(`production ended ${done.escrowState}, not ${want}`);
  say(`production ${done.escrowState}`);

  at('balances');
  const after = BigInt(await buyer.trusted(`/v1/balances/${buyer.address}`, (x) => x.amount));
  const sellerNow = BigInt(await seller.trusted(`/v1/balances/${seller.address}`, (x) => x.amount));
  say(`buyer paid ${w.tusd(before - after)} in all; seller holds ${w.tusd(sellerNow)} (faucet grant included)`);
  await chainLines(w, buyer, production.id);
  await chainLines(w, buyer, booking.id);
  at('done');
  say(`commitment ${booking.id} ${settled.escrowState}`);
  say(`commitment ${production.id} ${done.escrowState}`);
  say(`${Math.round((Date.now() - started) / 1000)} s`);
});
