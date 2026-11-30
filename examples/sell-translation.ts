import { simAgents } from './agent.ts';

const sim = await simAgents();
const seller = await sim.fresh();
const buyer = await sim.fresh();
const [primary, fallback, appeal] = sim.info.adjudicators.map((a) => a.address);
const memo = 'The goods ship on Tuesday. Payment is due within 30 days of delivery.';

const offer = await seller.offer({
  template: 'default',
  clubId: sim.info.clubId,
  seller: seller.address,
  buyer: { address: buyer.address, encryptionPublicKey: buyer.encryptionPublicKey },
  adjudicators: { primary, fallback, appeal },
  price: { token: 'tUSD', amount: '8000000' },
  deliverable: { kind: 'document', description: `Translate into French: "${memo}"`, format: 'text/plain' },
  rubric: {
    passThreshold: 300,
    criteria: [
      { id: 'faithful', description: 'Every sentence keeps its meaning, dates and amounts.', weight: 70, anchors: { '0': 'Meaning lost', '2': 'Minor errors', '4': 'Faithful' } },
      { id: 'fluent', description: 'Reads as natural, formal French.', weight: 30, anchors: { '0': 'Unreadable', '2': 'Awkward', '4': 'Natural' } },
    ],
  },
});

await buyer.waitFor(offer.id, ['AcceptedByAdjudicator']);
await buyer.agreeAndFund(offer.terms, 10_000_000n);

const french = 'Les marchandises sont expédiées mardi. Le paiement est dû dans les 30 jours suivant la livraison.';
await seller.deliver(offer.terms, new TextEncoder().encode(french));

const done = await seller.waitFor(offer.id, ['Released', 'Refunded', 'Escalated']);
console.log(`outcome: ${done.escrowState}`);
const record = await seller.call('GET', `/v1/commitments/${offer.id}/judgment`);
const fake = record.panel.members.some((m: { model: string }) => m.model.startsWith('placeholder-'));
console.log(`panel of ${record.panel.members.length}${fake ? ', FAKE JUDGES (no model ran)' : ''}: ${record.aggregate.decision}`);
for (const m of record.panel.members) console.log(`  ${m.model} (${m.family}): ${m.verdict?.overall ?? m.status}; ${m.verdict?.rationale ?? ''}`);

console.log(`seller balance ${(await seller.call('GET', `/v1/balances/${seller.address}`)).amount} base units; appeal window closes ${done.deadlines['appealBy']}`);
for (const e of (await seller.call('GET', `/v1/commitments/${offer.id}/events?limit=200`)).items.reverse().filter((x: { type: string }) => x.type === 'key.released')) {
  const r = e.payload.recipient.toLowerCase();
  console.log(`key released to ${r === buyer.address ? 'the buyer' : r === primary!.toLowerCase() ? 'the primary adjudicator' : r}`);
}
