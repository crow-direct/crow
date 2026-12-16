import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { commitmentId } from '@holdback/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { newSettlement } from './gas.js';
import { EvmDeal } from './testing.js';
import { anvilAvailable, EvmWorld } from './world.js';

const TIMES = { offerExpiresAt: '2026-11-28T00:00:00Z', fundBy: '2026-11-29T00:00:00Z', deliverBy: '2026-12-01T00:00:00Z', judgeBy: '2026-12-02T00:00:00Z', fallbackBy: '2026-12-03T00:00:00Z', appealWindowSec: 0, appealDecideSec: 300, rejectGraceSec: 0, maxSubmissions: 1 };
const root = join(import.meta.dirname, '..', '..', '..');
const ready = anvilAvailable() && existsSync(join(root, 'contracts', 'out', 'HoldbackRules.sol', 'HoldbackRules.json'));
let world: EvmWorld;
beforeAll(async () => {
  if (ready) world = await EvmWorld.start(root);
}, 60_000);
afterAll(async () => {
  await world?.stop();
});

describe.skipIf(!ready)(`attack.impossible-date-stored-deal (crow#1255): a deal stored as 31 November, before the parser refused it${ready ? '' : ' (SKIPPED: needs anvil on PATH and forge build output in contracts/out)'}`, () => {
  it.each(['Refunded', 'Released'])('still ends %s', async (end) => {
    const { chain, cast, club } = await newSettlement(world);
    const d = new EvmDeal(chain, cast, club, `stored-date/${end}`, undefined, undefined, undefined, { timing: TIMES } as never);
    for (const s of [await d.offer(), await d.accept(), await d.agreeAndFund()]) expect((await chain.submit(s)).ok).toBe(true);
    const { terms } = (chain as unknown as { books: Map<string, { state: { terms: { timing: { deliverBy: string } } } }> }).books.get(d.id)!.state;
    terms.timing.deliverBy = '2026-11-31T00:00:00Z';
    expect(commitmentId(terms as never)).toBe(d.id);
    if (end === 'Released') {
      for (const s of [await d.deliver(), await d.decide('primary', 'accept')]) expect((await chain.submit(s)).ok).toBe(true);
    } else {
      chain.advanceTo('2026-12-01T00:00:05Z');
      expect((await chain.trigger(d.id, 'reclaim')).ok).toBe(true);
    }
    expect((await chain.stage(d.id)).stage).toBe(end);
  }, 90_000);
});
