import { systemRandom, type RandomSource } from '@holdback/core/crypto';
import type { JudgeProvider } from '@holdback/judgment';
import { describe, expect, it } from 'vitest';
import { accepted, counted, deskOf, NOW, SELLER, tokenOf, withWork } from './_verdicts.js';
import { memoryVerdictStore, type Admit } from './verdict-desk.js';

const GOOD = '# Review\n\nFinding one, with steps.\n';
const BAD = '# Review\n\nFAIL-ME thin report.\n';
const pause = (ms = 0) => new Promise<void>((r) => setTimeout(r, ms));
const tally = () => {
  const settled: boolean[] = [];
  let taken = 0;
  const admit: Admit = async () => (taken++, { ok: true, value: async (counts) => void settled.push(counts) });
  return { admit, settled, taken: () => taken };
};
const viewOf = async (desk: ReturnType<typeof deskOf>, id: `0x${string}`, at = NOW) => {
  const v = await desk.read(await tokenOf(SELLER, id, new Date(at + 600_000).toISOString().replace('.000Z', 'Z') as never), id);
  if (!v.ok) throw new Error(`${v.error.type}: ${v.error.detail}`);
  return v.value;
};

describe('a judging that stops after the judges answered', () => {
  it('signs from the answers it holds when the same work comes back, and asks no judge again', async () => {
    let broken = false;
    const random: RandomSource = (n) => {
      if (broken) throw new Error('entropy');
      return systemRandom(n);
    };
    const c = counted();
    const t = tally();
    let reserved = 0;
    const desk = deskOf({ provider: c.provider, random, reserve: async () => (reserved++, { ok: true, value: { provider: c.provider, done: async () => undefined } }) });
    const a = await accepted(desk);
    const work = await withWork(a.post, a.terms, a.acceptance, GOOD);
    broken = true;
    expect((await desk.post(work, t.admit)).ok).toBe(true);
    await desk.idle();
    const stopped = await viewOf(desk, a.id);
    expect([stopped.state, stopped.attemptsUsed, stopped.problem, c.calls()]).toEqual(['waiting_for_work', 0, 'the judging stopped (Error). It used no attempt; send the same work again', 3]);
    broken = false;
    expect((await desk.post(work, t.admit)).ok).toBe(true);
    await desk.idle();
    const after = await viewOf(desk, a.id);
    expect({ attempt: after.verdicts[0]?.verdict.attempt, outcome: after.verdicts[0]?.verdict.outcome, problem: after.problem, settled: t.settled, judgeCalls: c.calls(), reserved }).toEqual({ attempt: 1, outcome: 'accept', problem: undefined, settled: [false, true], judgeCalls: 3, reserved: 1 });
  });

  it('asks the judges again for other work, and for the same work under a later attempt', async () => {
    let broken = false;
    const random: RandomSource = (n) => {
      if (broken) throw new Error('entropy');
      return systemRandom(n);
    };
    const c = counted();
    const desk = deskOf({ provider: c.provider, random });
    const a = await accepted(desk);
    const good = await withWork(a.post, a.terms, a.acceptance, GOOD);
    broken = true;
    await desk.post(good);
    await desk.idle();
    broken = false;
    await desk.post(await withWork(a.post, a.terms, a.acceptance, BAD));
    await desk.idle();
    expect(c.calls()).toBe(6);
    await desk.post(good);
    await desk.idle();
    const v = await viewOf(desk, a.id);
    expect([v.verdicts.map((d) => [d.verdict.attempt, d.verdict.outcome]), c.calls()]).toEqual([[[1, 'reject'], [2, 'accept']], 9]);
  });
});

describe('answers held for more than one piece of work', () => {
  it('asks no judge again for the first work after a second one stopped too', async () => {
    let broken = false;
    const random: RandomSource = (n) => {
      if (broken) throw new Error('entropy');
      return systemRandom(n);
    };
    const c = counted();
    const desk = deskOf({ provider: c.provider, random });
    const a = await accepted(desk);
    const good = await withWork(a.post, a.terms, a.acceptance, GOOD);
    const bad = await withWork(a.post, a.terms, a.acceptance, BAD);
    broken = true;
    await desk.post(good);
    await desk.idle();
    await desk.post(bad);
    await desk.idle();
    expect(c.calls()).toBe(6);
    broken = false;
    await desk.post(good);
    await desk.idle();
    const v = await viewOf(desk, a.id);
    expect([v.verdicts.map((d) => [d.verdict.attempt, d.verdict.outcome]), c.calls()]).toEqual([[[1, 'accept']], 6]);
  });
});

describe('a desk whose world was dropped while it judged', () => {
  const twoDesks = async (staleRead: boolean) => {
    const store = memoryVerdictStore();
    let answer = (): void => undefined;
    const answered = new Promise<void>((r) => (answer = r));
    let release = (): void => undefined;
    const released = new Promise<void>((r) => (release = r));
    let holdReads = false;
    let alive = true;
    const inner = counted();
    const slow: JudgeProvider = { complete: async (r) => (await answered, inner.provider.complete(r)) };
    const held = { ...store, get: async (id: `0x${string}`) => {
      const row = await store.get(id);
      if (holdReads) await released;
      return row;
    } };
    const old = deskOf({ store: held, provider: slow, alive: () => alive });
    const a = await accepted(old);
    const work = await withWork(a.post, a.terms, a.acceptance, GOOD);
    expect((await old.post(work)).ok).toBe(true);
    const fresh = deskOf({ store });
    if (staleRead) holdReads = true;
    else alive = false;
    answer();
    await pause(40);
    alive = false;
    expect((await fresh.post(work)).ok).toBe(true);
    await fresh.idle();
    const first = (await viewOf(fresh, a.id)).verdicts;
    release();
    await old.idle();
    const second = (await viewOf(fresh, a.id)).verdicts;
    return { first, second };
  };

  it.each([
    ['dropped before its judges answered', false],
    ['dropped while it read the row again, with a newer verdict already shown', true],
  ])('%s: it writes nothing, and the verdict a reader saw stays', async (_name, staleRead) => {
    const { first, second } = await twoDesks(staleRead);
    expect(first).toHaveLength(1);
    expect(second.map((d) => [d.verdict.attempt, d.verdict.signature, d.verdict.recordHash])).toEqual(first.map((d) => [d.verdict.attempt, d.verdict.signature, d.verdict.recordHash]));
  });
});

describe('a limit check that throws', () => {
  it('refuses the work, gives the count back and uses no attempt', async () => {
    const t = tally();
    const desk = deskOf({ reserve: async () => Promise.reject(new Error('storage')) });
    const a = await accepted(desk);
    const r = await desk.post(await withWork(a.post, a.terms, a.acceptance, GOOD), t.admit);
    expect(r).toMatchObject({ ok: false, error: { type: 'adjudicator_unavailable', detail: expect.stringContaining('No attempt was used') } });
    expect({ taken: t.taken(), settled: t.settled }).toEqual({ taken: 1, settled: [false] });
    expect((await viewOf(desk, a.id)).state).toBe('waiting_for_work');
  });
});

describe('a restart while the judges read (crow#1365)', () => {
  const lost = async (o: { now?: () => number } = {}) => {
    const store = memoryVerdictStore();
    const c = counted();
    const never: JudgeProvider = { complete: (r) => (void c.provider.complete(r), new Promise(() => undefined)) };
    const old = deskOf({ store, provider: never, ...o });
    const a = await accepted(old);
    const work = await withWork(a.post, a.terms, a.acceptance, GOOD);
    expect((await old.post(work)).ok).toBe(true);
    await pause(30);
    return { c, a, work, fresh: deskOf({ store, provider: c.provider, ...o }) };
  };

  it('says the judging did not finish, and judges the same work as the same attempt', async () => {
    const { a, work, fresh } = await lost();
    const before = await viewOf(fresh, a.id);
    expect([before.state, before.attemptsUsed, before.problem]).toEqual(['waiting_for_work', 0, 'the last piece of work was not judged to the end: the service stopped while it judged. It used no attempt; send the same work again']);
    expect(await fresh.post(work)).toMatchObject({ ok: true, value: { state: 'judging' } });
    await fresh.idle();
    const after = await viewOf(fresh, a.id);
    expect([after.state, after.attemptsUsed, after.problem, after.verdicts[0]?.verdict.attempt]).toEqual(['ended', 1, undefined, 1]);
  });

  it('says so after workBy too, when no more work is taken', async () => {
    let now = NOW;
    const { a, work, fresh } = await lost({ now: () => now });
    now += 3_600_000;
    expect(await fresh.post(work)).toMatchObject({ ok: false, error: { type: 'invalid_state' } });
    const v = await viewOf(fresh, a.id, now);
    expect([v.state, v.attemptsUsed, v.problem]).toEqual(['ended', 0, 'the last piece of work was not judged to the end: the service stopped while it judged. It used no attempt; these terms take no more work']);
  });

  it('keeps the notice when the mark could not be written, as before the mark existed', async () => {
    const inner = memoryVerdictStore();
    let down = false;
    const c = counted();
    const desk = deskOf({ provider: c.provider, store: { ...inner, put: async (id, row) => (down ? Promise.reject(new Error('disk')) : inner.put(id, row)) } });
    const a = await accepted(desk);
    down = true;
    expect((await desk.post(await withWork(a.post, a.terms, a.acceptance, GOOD))).ok).toBe(true);
    await desk.idle();
    down = false;
    const v = await viewOf(desk, a.id);
    expect([v.attemptsUsed, v.problem, c.calls()]).toEqual([1, undefined, 3]);
  });
});
