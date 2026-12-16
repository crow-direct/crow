import { describe, expect, it } from 'vitest';
import { Deal, simActor, simCast, simClub, simGenesis } from './actors.js';
import { SimChain } from './simchain.js';

const TIMES = { offerExpiresAt: '2026-11-28T00:00:00Z', fundBy: '2026-11-29T00:00:00Z', deliverBy: '2026-12-01T00:00:00Z', judgeBy: '2026-12-02T00:00:00Z', fallbackBy: '2026-12-03T00:00:00Z', appealWindowSec: 0, appealDecideSec: 300, rejectGraceSec: 0, maxSubmissions: 1 };

describe('attack.impossible-date-stored-journal (crow#1255)', () => {
  it('a journal with an offer stored as 31 November still opens', async () => {
    const cast = simCast();
    const club = simClub(simActor('club-operator').address);
    const genesis = await simGenesis({ cast, club, start: '2026-11-01T09:00:00Z', balances: { buyer: 10_000_000_000n } });
    const chain = new SimChain(genesis);
    const deal = new Deal(chain, cast, { club, over: { timing: TIMES } } as never);
    expect((await chain.submit(await deal.offer())).ok).toBe(true);
    const stored = JSON.parse(JSON.stringify(chain.journal()).replaceAll('2026-12-01T00:00:00Z', '2026-11-31T00:00:00Z'));
    expect((await SimChain.replay(genesis, stored)).escrowState(deal.id)?.kind).toBe('Offered');
  });
});
