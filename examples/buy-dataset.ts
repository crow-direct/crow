import { simAgents } from './agent.ts';

const sim = await simAgents();
const buyer = await sim.fresh();
const seller = await sim.fresh();
const [primary, fallback, appeal] = sim.info.adjudicators.map((a) => a.address);

const offer = await seller.offer({
  template: 'checks-only',
  clubId: sim.info.clubId,
  seller: seller.address,
  buyer: { address: buyer.address, encryptionPublicKey: buyer.encryptionPublicKey },
  adjudicators: { primary, fallback, appeal },
  price: { token: 'tUSD', amount: '25000000' },
  deliverable: { kind: 'dataset', description: 'customers.csv, one row per customer', format: 'text/csv' },
  checks: [
    { id: 'cols', type: 'csv_columns_exact', required: true, columns: ['customer_id', 'email'] },
    { id: 'rows', type: 'row_count_range', required: true, min: 3, max: 3 },
    { id: 'uniq', type: 'unique_key', required: true, columns: ['customer_id'] },
  ],
});
console.log(`offer ${offer.id}: ${offer.state.escrowState}`);

await buyer.waitFor(offer.id, ['AcceptedByAdjudicator']);
const held = await buyer.agreeAndFund(offer.terms, 30_000_000n);
console.log(`held: ${held.escrowState}, ${held.hold.amount.amount} base units`);

const csv = 'customer_id,email\n1,ada@example.com\n2,alan@example.com\n3,grace@example.com\n';
await seller.deliver(offer.terms, new TextEncoder().encode(csv));

const done = await buyer.waitFor(offer.id, ['Released', 'Refunded']);
console.log(`outcome: ${done.escrowState}`);
if (done.escrowState === 'Released') console.log(`buyer opened:\n${(await buyer.openDelivery(offer.id)).trimEnd()}`);
const balance = async (a: typeof buyer) => (await a.call('GET', `/v1/balances/${a.address}`)).amount;
console.log(`balances (base units): buyer ${await balance(buyer)}, seller ${await balance(seller)}`);
