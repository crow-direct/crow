import { markedFake, markerFake, type VerdictRow } from '@holdback/adjudicator';
import { verifySignedVerdict, type AcceptanceSpec } from '@holdback/core';
import { sha256 } from '@holdback/core/crypto';
import { describe, expect, it } from 'vitest';
import { checkExchange } from '../../../tests/contract/openapi-check.ts';
import { draftTerms, fileFor, judgeOf, postTerms, postWork, readVerdicts, Refused, Side, signTermsAs, waitForVerdict, type Send } from '../../../examples/signed-verdict.ts';
import { MemoryStorage, PublicWorld, type PublicWorldOptions } from './index.js';
import { carriedRows, carryBack } from './recovery.js';
import type { JudgeProvider } from './judges.js';

const bytes = (s: string) => new TextEncoder().encode(s);
const CLOCK = { clock: () => Date.now(), everyMs: 5, forMs: 20_000 };
const CHECKS = { deterministicChecks: [{ id: 'hidden', type: 'hidden_characters_max', required: true, max: { total: 0 } }], rubric: { criteria: [], passThreshold: 0 } } as AcceptanceSpec;
const RUBRIC = { deterministicChecks: [], rubric: { criteria: [{ id: 'c1', description: 'CANARY-CRITERION is met', weight: 100, anchors: { '0': 'no', '2': 'partly', '4': 'yes' } }], passThreshold: 300 } } as AcceptanceSpec;

function live(): { provider: JudgeProvider; calls: string[] } {
  const calls: string[] = [];
  const inner = markedFake(markerFake());
  return { calls, provider: { complete: async (r) => (calls.push(r.user), inner.complete(r)) } };
}

async function open(o: Partial<PublicWorldOptions> = {}) {
  const storage = o.storage ?? new MemoryStorage();
  const world = await PublicWorld.open({ storage, env: {}, ...o });
  const from = (node: 0 | 1, client = '127.0.0.1'): Send => async (path, init = {}) => {
    const url = new URL(`http://127.0.0.1${path}`);
    const r = await world.fetch(new Request(url, init), { node, origin: 'http://127.0.0.1', client });
    const body = Buffer.from(await r.clone().arrayBuffer());
    expect(checkExchange({ method: init.method ?? 'GET', url, status: r.status, headers: r.headers, body }).errors).toEqual([]);
    return r;
  };
  return { world, storage, from };
}

async function agreed(send: Send, acceptance: AcceptanceSpec, attempts = 3) {
  const { judge, now } = (await judgeOf(send))!;
  const [buyer, seller] = [new Side(), new Side()];
  const terms = draftTerms({ buyer, seller, judge, now, attempts, minutes: 60, deliverable: { kind: 'document', description: 'CANARY-WORK-ORDER', format: 'text/markdown' }, acceptance });
  return { buyer, seller, terms, judge, accepted: await postTerms(send, judge, terms, { buyer: await signTermsAs(buyer, terms), seller: await signTermsAs(seller, terms) }) };
}

async function judge(send: Send, a: Awaited<ReturnType<typeof agreed>>, work: string) {
  const receipt = await postWork(send, a.seller, a.terms, a.accepted, bytes(work));
  const view = await waitForVerdict(send, a.buyer, receipt.termsId, sha256(bytes(work)), CLOCK);
  return { receipt, view, file: await fileFor(a.buyer, a.terms, a.accepted, view, sha256(bytes(work))) };
}
const refusal = (p: Promise<unknown>) => p.then(() => 'taken', (e: unknown) => (e instanceof Refused ? `${e.status} ${e.type}` : String(e)));

describe('signed verdicts on the demo world (ADR-0074)', () => {
  it('both nodes serve one verdict, it survives a restart, and storage holds nothing readable', async () => {
    const l = live();
    const first = await open({ judgeProvider: l.provider });
    const a = await agreed(first.from(0), RUBRIC);
    const { file, receipt } = await judge(first.from(0), a, 'CANARY-REPORT');
    expect(file.verdict.outcome).toBe('accept');
    expect((await verifySignedVerdict(file, { adjudicator: a.judge.adjudicator })).ok).toBe(true);
    expect((await readVerdicts(first.from(1), a.seller, receipt.termsId, Date.now())).verdicts).toHaveLength(1);
    const again = await open({ storage: first.storage, judgeProvider: l.provider });
    expect((await judge(again.from(1), a, 'CANARY-REPORT')).file).toEqual(file);
    expect(l.calls).toHaveLength(3);
    const kept = JSON.stringify([...(await first.storage.list({ prefix: '' }))], (_k, v: unknown) => (typeof v === 'bigint' ? String(v) : v));
    expect(kept).toContain(`vd:${receipt.termsId}`);
    expect(kept).not.toContain('CANARY');
    expect((await first.storage.get<VerdictRow>(`vd:${receipt.termsId}`))?.secret).toBeUndefined();
    expect([...(await first.storage.list({ prefix: 'vo:' }))]).toEqual([]);
  });

  it('crow#1374: World restored to before the terms were posted; a bare restore loses the verdict, and through the recovery path both parties read the one verdict with no judge called again', async () => {
    const copy = async (from: MemoryStorage) => {
      const to = new MemoryStorage();
      for (const [k, v] of await from.list({ prefix: '' })) await to.put({ [k]: structuredClone(v) });
      return to;
    };
    const l = live();
    const first = await open({ judgeProvider: l.provider });
    await judgeOf(first.from(0));
    const point = await copy(first.storage);
    const a = await agreed(first.from(0), RUBRIC);
    const { file, receipt } = await judge(first.from(0), a, 'CANARY-REPORT');
    const calls = l.calls.length;

    const bare = await open({ storage: await copy(point), judgeProvider: l.provider });
    expect(await refusal(readVerdicts(bare.from(1), a.buyer, receipt.termsId, Date.now()))).toMatch(/^404 /);

    const restored = await copy(point);
    expect(await carryBack(restored, await carriedRows(first.storage))).toBeGreaterThan(0);
    const after = await open({ storage: restored, judgeProvider: l.provider });
    for (const side of [a.buyer, a.seller]) expect((await readVerdicts(after.from(1), side, receipt.termsId, Date.now())).verdicts).toHaveLength(1);
    expect((await judge(after.from(0), a, 'CANARY-REPORT')).file).toEqual(file);
    expect(l.calls).toHaveLength(calls);
    expect((await restored.get<VerdictRow>(`vd:${receipt.termsId}`))?.secret).toBeUndefined();
    expect([...(await restored.list({ prefix: 'vo:' }))]).toEqual([]);
  });

  it('spends only its own daily limit, refuses a panel that may not fit, and gives the attempt back', async () => {
    const l = live();
    const { world, from } = await open({ judgeProvider: l.provider, verdictCallsPerDay: 8, liveCallsPerDay: 50 });
    const send = from(0);
    const a = await agreed(send, RUBRIC);
    await judge(send, a, 'FAIL-ME one');
    expect(await refusal(postWork(send, a.seller, a.terms, a.accepted, bytes('two')))).toBe('429 rate_limited');
    expect(await readVerdicts(send, a.buyer, a.accepted.acceptance.termsId, Date.now())).toMatchObject({ attemptsUsed: 1, state: 'waiting_for_work' });
    const d = (await (await send('/.well-known/holdback.json')).json()) as { signedVerdicts: unknown; demo: { judges: unknown } };
    expect(d.signedVerdicts).toMatchObject({ judges: 'live', liveCallsPerDay: 8, liveCallsToday: 3 });
    expect(d.demo.judges).toMatchObject({ liveCallsPerDay: 50, liveCallsToday: 0 });
    expect(world).toBeDefined();
  });

  it('sets aside each panel while others run, so many at once cannot pass the limit', async () => {
    let letGo = () => {};
    const gate = new Promise<void>((r) => (letGo = r));
    const l = live();
    const { from } = await open({ judgeProvider: { complete: async (r) => (await gate, l.provider.complete(r)) }, verdictCallsPerDay: 12 });
    const deals = await Promise.all([0, 1, 2].map(() => agreed(from(0), RUBRIC)));
    const sent = await Promise.all(deals.map((a, i) => refusal(postWork(from(0), a.seller, a.terms, a.accepted, bytes(`work ${i}`)))));
    expect(sent.sort()).toEqual(['429 rate_limited', 'taken', 'taken']);
    letGo();
  });

  it('limits new messages per client, and repeats stay free', async () => {
    const { from } = await open({ env: { VERDICTS_PER_CLIENT_PER_DAY: '2' } });
    const send = from(0);
    const a = await agreed(send, CHECKS);
    const { file } = await judge(send, a, 'fine');
    expect((await judge(send, a, 'fine')).file).toEqual(file);
    expect(await refusal(agreed(send, CHECKS))).toBe('429 rate_limited');
    expect(await refusal(agreed(from(0, '10.0.0.9'), CHECKS))).toBe('taken');
  });

  it('judges nothing that needs a panel when the live models are not configured', async () => {
    const { from } = await open({ env: {}, judgeProvider: undefined as never });
    expect((await judgeOf(from(0)))!.judge.judges).toBe('scripted');
  });
});
