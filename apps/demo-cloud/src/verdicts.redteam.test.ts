import { markedFake, markerFake } from '@holdback/adjudicator';
import { signVerdictRead, verdictReadHeader, wholeSecond, type AcceptanceSpec, type Hex32 } from '@holdback/core';
import { sha256 } from '@holdback/core/crypto';
import { describe, expect, it } from 'vitest';
import { draftTerms, judgeOf, postTerms, postWork, Refused, Side, signTermsAs, waitForVerdict, type Send } from '../../../examples/signed-verdict.ts';
import { MemoryStorage, PublicWorld, type PublicWorldOptions } from './index.js';
import { JudgeBudget, type JudgeProvider } from './judges.js';

const bytes = (s: string) => new TextEncoder().encode(s);
const RUBRIC = { deterministicChecks: [], rubric: { criteria: [{ id: 'c1', description: 'CANARY-CRITERION is met', weight: 100, anchors: { '0': 'no', '2': 'partly', '4': 'yes' } }], passThreshold: 300 } } as AcceptanceSpec;
const fake: JudgeProvider = markedFake(markerFake());

async function open(o: Partial<PublicWorldOptions> = {}) {
  const storage = o.storage ?? new MemoryStorage();
  const world = await PublicWorld.open({ storage, env: {}, ...o });
  const from = (node: 0 | 1, client = '127.0.0.1'): Send => (path, init = {}) => world.fetch(new Request(`http://127.0.0.1${path}`, init), { node, origin: 'http://127.0.0.1', client });
  return { world, storage, from };
}

async function agreed(send: Send, o: { attempts?: number; minutes?: number; acceptance?: AcceptanceSpec } = {}) {
  const { judge, now } = (await judgeOf(send))!;
  const [buyer, seller] = [new Side(), new Side()];
  const terms = draftTerms({ buyer, seller, judge, now, attempts: o.attempts ?? 3, minutes: o.minutes ?? 60, deliverable: { kind: 'document', description: 'CANARY-WORK-ORDER', format: 'text/markdown' }, acceptance: o.acceptance ?? RUBRIC });
  return { buyer, seller, terms, judge, accepted: await postTerms(send, judge, terms, { buyer: await signTermsAs(buyer, terms), seller: await signTermsAs(seller, terms) }) };
}
async function judged(send: Send, a: Awaited<ReturnType<typeof agreed>>, work: string) {
  const receipt = await postWork(send, a.seller, a.terms, a.accepted, bytes(work));
  return waitForVerdict(send, a.buyer, receipt.termsId, sha256(bytes(work)), { clock: () => Date.now(), everyMs: 5, forMs: 20_000 });
}
const outcome = (p: Promise<unknown>) => p.then(() => 'taken', (e: unknown) => (e instanceof Refused ? `${e.status} ${e.type}` : String(e)));

describe('attack.signed-verdict.limits: on the demo world', () => {
  it('one client cannot use up the live calls every other client shares', async () => {
    const { from } = await open({ judgeProvider: fake });
    const mallory = await agreed(from(0, '10.0.0.1'), { attempts: 10 });
    let took = 0;
    for (let i = 0; i < 10; i++) if ((await outcome(judged(from(0, '10.0.0.1'), mallory, `FAIL-ME ${i}`))) === 'taken') took++;
    expect(took).toBeGreaterThan(0);
    const honest = await agreed(from(0, '10.0.0.2'));
    expect({ took, honest: await outcome(postWork(from(0, '10.0.0.2'), honest.seller, honest.terms, honest.accepted, bytes('fine'))) }).toMatchObject({ honest: 'taken' });
  });

  it('signed verdicts spend nothing of the limit funded deals use, however many run', async () => {
    const { world, from } = await open({ judgeProvider: fake, verdictCallsPerDay: 12, liveCallsPerDay: 9 });
    const deals = await Promise.all([0, 1, 2, 3].map((i) => agreed(from(0, `10.0.1.${i}`))));
    await Promise.all(deals.map((a, i) => outcome(postWork(from(0, `10.0.1.${i}`), a.seller, a.terms, a.accepted, bytes(`w${i}`)))));
    await world.verdicts!.idle();
    const d = (await (await from(0)('/.well-known/holdback.json')).json()) as { signedVerdicts: { liveCallsToday: number }; demo: { judges: { liveCallsToday: number } } };
    expect(d.demo.judges.liveCallsToday).toBe(0);
    expect(d.signedVerdicts.liveCallsToday).toBeLessThanOrEqual(12);
  });

  it('calls made together as the UTC day turns are all counted', async () => {
    let now = Date.parse('2026-12-11T23:59:59Z');
    const budget = new JudgeBudget(new MemoryStorage(), 30, () => now, 'lv');
    await budget.charge();
    now += 2000;
    await Promise.all([budget.charge(), budget.charge(), budget.charge()]);
    expect((await budget.used()).calls).toBe(3);
  });
});

describe('attack.signed-verdict.privacy: on the demo world', () => {
  it('the world wakes itself to erase the work key once workBy has passed, with no other traffic', async () => {
    let now = Date.parse('2026-12-11T12:00:00Z');
    const { world, storage, from } = await open({ now: () => now });
    for (let i = 0; i < 5; i++) await world.work();
    const a = await agreed(from(0), { minutes: 60 });
    const id = a.accepted.acceptance.termsId;
    for (let i = 0; i < 200 && world.nextPass() !== null && now < Date.parse(a.terms.workBy) + 86_400_000; i++) {
      now = Math.max(now + 1, world.nextPass()!);
      await world.work();
    }
    const row = async () => (await storage.get<{ secret?: unknown }>(`vd:${id}`))?.secret;
    expect({ nextPass: world.nextPass(), clockReached: now >= Date.parse(a.terms.workBy), secret: (await row()) !== undefined }).toMatchObject({ clockReached: true, secret: false });
  });

  it('a stranger, the buyer of other terms and an unsigned request get the same bytes for an ID that exists and one that does not', async () => {
    const { from } = await open({ judgeProvider: fake });
    const send = from(0);
    const a = await agreed(send);
    await judged(send, a, 'fine');
    const other = new Side();
    const ask = async (id: Hex32) => {
      const token = verdictReadHeader(await signVerdictRead(other.key, { viewer: other.address, termsId: id, expiresAt: wholeSecond(Date.now() + 60_000) }));
      const forged = verdictReadHeader({ ...(await signVerdictRead(other.key, { viewer: other.address, termsId: id, expiresAt: wholeSecond(Date.now() + 60_000) })), viewer: a.buyer.address });
      return Promise.all([{ authorization: token }, { authorization: forged }, {}].map(async (headers) => {
        const r = await send(`/v1/verdicts/${id}`, { headers: headers as Record<string, string> });
        const body = JSON.stringify(await r.json()).replaceAll(id, 'ID').replace(/"(requestId|instance|traceId)":"[^"]*"/g, '');
        return [r.status, body];
      }));
    };
    expect(await ask(a.accepted.acceptance.termsId)).toEqual(await ask(`0x${'01'.repeat(32)}`));
  });

  it('no public route or stored row shows the terms, the work or a seed still to come', async () => {
    const { storage, from } = await open({ judgeProvider: fake });
    const send = from(0);
    const a = await agreed(send);
    await judged(send, a, 'FAIL-ME CANARY-REPORT');
    const id = a.accepted.acceptance.termsId;
    const pages = await Promise.all(['/.well-known/holdback.json', '/v1/verdicts', '/v1/requests', '/v1/commitments', `/v1/commitments/${id}`, `/v1/ciphertext/${a.accepted.post.terms.privateTerms.deliverable.hash}`].map(async (p) => (await send(p)).text()));
    const kept = JSON.stringify([...(await storage.list({ prefix: '' }))], (_k, v: unknown) => (typeof v === 'bigint' ? String(v) : v));
    for (const text of [...pages, kept]) expect(text).not.toContain('CANARY');
    expect(pages.join('').replaceAll(`no commitment ${id}`, '')).not.toContain(id.slice(2));
  });
});
