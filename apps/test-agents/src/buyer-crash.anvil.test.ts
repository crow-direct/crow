import { readFileSync, rmSync } from 'node:fs';
import { basename } from 'node:path';
import { createPublicClient, http, parseAbiItem, type Hex } from 'viem';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ANVIL_SKIP, anvilReady, anvilWorld, type AnvilWorld } from '../../../examples/e2e-world.ts';
import { BUDGET, crowBuy, keyFileIn, rig, type Rig } from './test-buyer-crash.ts';

const TRANSFER = parseAbiItem('event Transfer(address indexed from, address indexed to, uint256 value)');

describe.skipIf(!anvilReady)(`the built buy.mjs on anvil, killed after its agreement was accepted${ANVIL_SKIP}`, () => {
  let chain: AnvilWorld;
  let r: Rig;
  beforeAll(async () => {
    chain = await anvilWorld();
    r = await rig(chain);
  }, 180_000);
  afterAll(async () => {
    await r?.close();
  });

  it('resume by its key store, then by its deal, returns the delivered file and a verified receipt; the token moves from the buyer once, the hold, and the seller is paid the price once, from the Transfer logs of the token contract', async () => {
    const dir = crowBuy();
    try {
      const id = await r.offer(dir);
      const killed = await r.buy(dir, ['approve', 'deal-1', id, BUDGET], { at: '^POST /v1/commitments/0x[0-9a-f]{64}/agree$' });
      expect(killed.signal).toBe('SIGKILL');
      const byStore = await r.buy(dir, ['resume', 'deal-1']);
      expect(byStore.code, byStore.stderr).toBe(0);
      expect(await r.settled(dir, id)).toBeNull();
      const byDeal = await r.buy(dir, ['resume', 'deal-1', id]);
      expect(byDeal.code, byDeal.stderr).toBe(0);
      expect(byDeal.log.filter((l) => /^POST .*\/agree /.test(l))).toEqual([]);
      expect(await r.settled(dir, id)).toBeNull();
      const buyer = basename(keyFileIn(dir), '.json') as Hex;
      const terms = JSON.parse(readFileSync(keyFileIn(dir), 'utf8'));
      const rpc = createPublicClient({ transport: http(chain.rpcUrl) });
      const token = chain.deployment.token.address as Hex;
      const debits = await rpc.getLogs({ address: token, event: TRANSFER, args: { from: buyer }, fromBlock: 0n });
      expect(debits.map((l) => String(l.args.value)), 'transfers of the test token out of the buyer').toEqual([String(BigInt(terms.paid.hold.amount))]);
      const offer = terms.shown.offer;
      const payouts = await rpc.getLogs({ address: token, event: TRANSFER, args: { to: offer.sellerPayoutAddress }, fromBlock: 0n });
      expect(payouts.filter((l) => BigInt(l.args.from!) !== 0n).map((l) => String(l.args.value)), 'transfers of the test token to the seller, faucet grants aside').toEqual([String(offer.price.amount)]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 300_000);
});
