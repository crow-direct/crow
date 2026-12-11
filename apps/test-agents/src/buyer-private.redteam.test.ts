import { MemoryStorage } from '@holdback/demo-cloud';
import nacl from 'tweetnacl';
import { generatePrivateKey } from 'viem/accounts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Agent } from '../../../examples/agent.ts';
import { leaks } from '../../../examples/private-kit.ts';
import { knownPins } from '../../../examples/verify.ts';
import { TestBuyer } from './buyer.ts';
import { DELIVERABLE } from './catalog.ts';
import { serveWorld, type TestWorld } from './test-world.ts';

type J = any; // eslint-disable-line @typescript-eslint/no-explicit-any
const BASE = 'https://crow.direct/agents/test-buyer';
const pin = knownPins()[0]!;

let demo: TestWorld;
beforeAll(async () => {
  demo = await serveWorld();
});
afterAll(() => demo.close());

describe('attack.test-buyer-counts-sealed-checks: a stranger posts the public ID of a private offer to the hosted test buyer', () => {
  it('is told which rule the offer breaks, and nothing from inside the sealed terms', async () => {
    const buyer = new TestBuyer({ storage: new MemoryStorage(), operators: demo.urls, seed: generatePrivateKey(), pin, base: BASE, log: () => {} });
    const seller = new Agent(demo.urls, generatePrivateKey(), nacl.randomBytes(32), pin.domain);
    await seller.call('POST', '/v1/faucet', { address: seller.address });
    const card: J = await buyer.agentCard();
    const found: J = await seller.trusted('/.well-known/holdback.json', (x) => ({ clubId: x.demo.clubId, adjudicators: x.demo.adjudicators }));
    const role = (r: string) => found.adjudicators.find((a: J) => a.role === r).address;
    const { id } = await seller.offer({
      disclosure: 'private', template: 'checks-only', clubId: found.clubId, buyer: { address: card.buyer, encryptionPublicKey: card.buyerEncryptionPublicKey },
      adjudicators: { primary: role('primary'), fallback: role('fallback'), appeal: role('appeal') }, price: { token: pin.token.id, amount: '25000000' }, deliverable: DELIVERABLE,
      checks: Array.from({ length: 11 }, (_, i) => ({ id: `rows-${i}`, type: 'row_count_range', required: true, min: 1, max: 9 })),
      timing: { offerExpiresInSec: 600, fundWithinSec: 900, deliverWithinSec: 1200, judgeWithinSec: 60, fallbackWithinSec: 60, appealWindowSec: 0, appealDecideSec: 60 },
    });
    const stranger = await buyer.fetch(new Request(`${BASE}/offers`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ commitmentId: id }) }), '203.0.113.9');
    const said = await stranger.text();
    expect([stranger.status, JSON.parse(said).rule]).toEqual([422, 'accepts.checks.max']);
    expect(leaks(said, ['11 checks'])).toEqual([]);
  }, 60_000);
});
