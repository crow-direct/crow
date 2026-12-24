import type { VerdictPost } from '@holdback/core';
import { systemRandom, type RandomSource } from '@holdback/core/crypto';
import type { JudgeProvider, JudgeResponse } from '@holdback/judgment';
import { describe, expect, it } from 'vitest';
import { accepted, BUYER, counted, deskOf, NOW, SELLER, tokenOf, withWork } from './_verdicts.js';
import { markedFake, markerFake } from './test-adjudicator.js';
import { memoryVerdictStore, type Admit, type VerdictStore } from './verdict-desk.js';

const GOOD = '# Review\n\nFinding one, with steps.\n';
const BAD = '# Review\n\nFAIL-ME thin report.\n';
const pause = (ms = 0) => new Promise<void>((r) => setTimeout(r, ms));
const nonce = (n: number) => `0x${String(n).padStart(64, '0')}` as const;
const within = async <T>(ms: number, p: Promise<T>): Promise<T | 'no answer'> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([p, new Promise<'no answer'>((r) => (timer = setTimeout(() => r('no answer'), ms)))]);
  } finally {
    clearTimeout(timer);
  }
};
const until = async (met: () => boolean, ms: number): Promise<void> => {
  const end = Date.now() + ms;
  while (!met() && Date.now() < end) await pause(10);
};
const tally = () => {
  const settled: boolean[] = [];
  let taken = 0;
  const admit: Admit = async () => (taken++, { ok: true, value: async (counts) => void settled.push(counts) });
  return { admit, settled, taken: () => taken };
};
const viewOf = async (desk: ReturnType<typeof deskOf>, id: `0x${string}`, side = SELLER) => {
  const v = await desk.read(await tokenOf(side, id), id);
  if (!v.ok) throw new Error(`${v.error.type}: ${v.error.detail}`);
  return v.value;
};

describe('audit D: a fault between the judges answering and the verdict being kept', () => {
  it('holds: a stopped judging shows the seller no seed and no part of the verdict', async () => {
    let broken = true;
    const random: RandomSource = (n) => {
      if (broken) throw new Error('entropy');
      return systemRandom(n);
    };
    const store = memoryVerdictStore();
    const make = deskOf({ store });
    const a = await accepted(make);
    const desk = deskOf({ store, random });
    const work = await withWork(a.post, a.terms, a.acceptance, BAD);
    await desk.post(work);
    await desk.idle();
    const seen = await viewOf(desk, a.id);
    const stopped = JSON.stringify(seen);
    broken = false;
    await desk.post(work);
    await desk.idle();
    const v = (await viewOf(desk, a.id)).verdicts[0]!;
    expect(v.verdict.outcome).toBe('reject');
    expect(stopped).not.toContain(v.verdict.seed);
    expect(Object.keys(seen).sort()).toEqual(['acceptance', 'attempts', 'attemptsUsed', 'problem', 'state', 'termsId', 'verdicts']);
    expect([seen.verdicts, seen.problem]).toEqual([[], 'the judging stopped (Error). It used no attempt; send the same work again']);
  });

  it.fails('open VJ-7: a verdict write that never answers holds the terms and one of the desk\'s places for good', async () => {
    const inner = memoryVerdictStore();
    let hang = false;
    let hung = 0;
    const store: VerdictStore = { ...inner, put: (id, row) => (hang ? (hung++, new Promise<void>(() => undefined)) : inner.put(id, row)) };
    const desk = deskOf({ store, atOnce: 1 });
    const a = await accepted(desk);
    const b = await accepted(desk, { nonce: nonce(2) });
    const work = await withWork(a.post, a.terms, a.acceptance, GOOD);
    const otherWork = await withWork(b.post, b.terms, b.acceptance, GOOD);
    const token = await tokenOf(BUYER, a.id);
    hang = true;
    const sent = await within(2000, desk.post(work).then((r) => r.ok));
    await until(() => hung > 0, 10_000);
    hang = false;
    const read = await within(500, desk.read(token, a.id).then((r) => (r.ok ? r.value.state : r.error.type)));
    const other = await within(500, desk.post(otherWork).then((r) => (r.ok ? r.value.state : r.error.detail.slice(0, 60))));
    expect({ hung, sent, read: read !== 'no answer', other }).toEqual({ hung: 1, sent: true, read: true, other: 'judging' });
  });
});

describe('audit D: provider faults', () => {
  const fake = markedFake(markerFake());
  const faults: Array<[string, (r: Parameters<JudgeProvider['complete']>[0], n: number) => Promise<JudgeResponse>]> = [
    ['throws on every call', async () => Promise.reject(new Error('socket hang up'))],
    ['times out', async () => ({ kind: 'timeout' })],
    ['answers a transport error', async () => ({ kind: 'error', transport: true, detail: 'HTTP 503' })],
    ['answers a refusal', async () => ({ kind: 'error', transport: false, detail: 'HTTP 400' })],
    ['answers text that is no verdict', async () => ({ kind: 'ok', text: 'I think it is fine.' })],
    ['answers 5 MB of text', async () => ({ kind: 'ok', text: '{"overall":"pass",'.padEnd(5_000_000, ' ') })],
    ['answers nothing', async () => null as unknown as JudgeResponse],
    ['names another model than the pinned one', async (r) => ({ ...(await fake.complete(r)), served: 'some-other-model' }) as JudgeResponse],
    ['lets one seat pass and times out the others', async (r, n) => (n === 0 ? fake.complete(r) : { kind: 'timeout' })],
  ];
  it.each(faults)('holds: a panel whose provider %s signs NOT SETTLED, counts the attempt, and never accepts or rejects', async (_name, complete) => {
    for (const work of [GOOD, BAD]) {
      let n = 0;
      const desk = deskOf({ provider: { complete: (r) => complete(r, n++) } });
      const a = await accepted(desk);
      expect((await desk.post(await withWork(a.post, a.terms, a.acceptance, work))).ok).toBe(true);
      await desk.idle();
      const v = await viewOf(desk, a.id);
      expect([v.attemptsUsed, v.verdicts[0]!.verdict.outcome, v.verdicts[0]!.record.aggregate.decision]).toEqual([1, 'inconclusive', 'escalate']);
      expect(v.verdicts[0]!.record.panel.members.filter((m) => m.status === 'ok').length).toBeLessThanOrEqual(1);
    }
  });

  it('holds: a transport fault is asked once more, and only the second answer is read', async () => {
    const asked = new Map<string, number>();
    const c = counted();
    const provider: JudgeProvider = {
      complete: async (r) => {
        const n = (asked.get(r.judgeId) ?? 0) + 1;
        asked.set(r.judgeId, n);
        if (n === 1) throw new Error('socket hang up');
        return c.provider.complete(r);
      },
    };
    const desk = deskOf({ provider });
    const a = await accepted(desk);
    await desk.post(await withWork(a.post, a.terms, a.acceptance, BAD));
    await desk.idle();
    const v = await viewOf(desk, a.id);
    expect([...asked.values()]).toEqual([2, 2, 2]);
    expect([c.calls(), v.verdicts[0]!.verdict.outcome, v.verdicts[0]!.record.panel.members.map((m) => m.status)]).toEqual([3, 'reject', ['ok', 'ok', 'ok']]);
  });
});

describe('audit D: no answer a judge can give stops a judging', () => {
  const fake = markedFake(markerFake());
  type Coded = Record<string, unknown> & { criteria: Array<Record<string, unknown>> };
  const deep = (n: number) => `${'['.repeat(n)}${']'.repeat(n)}`;
  const shapes: Array<[string, (v: Coded, raw: string) => string]> = [
    ['an unknown key nested 3,000 deep', (_v, raw) => raw.replace(/}$/, `,"more":${deep(3000)}}`)],
    ['an unknown key nested 200,000 deep', (_v, raw) => raw.replace(/}$/, `,"more":${deep(200_000)}}`)],
    ['a score of 1e999', (_v, raw) => raw.replace('"score":1', '"score":1e999')],
    ['a score of -0', (_v, raw) => raw.replace('"score":1', '"score":-0')],
    ['a score of 1.5', (_v, raw) => raw.replace('"score":1', '"score":1.5')],
    ['a score that is text', (_v, raw) => raw.replace('"score":1', '"score":"1"')],
    ['a null score', (_v, raw) => raw.replace('"score":1', '"score":null')],
    ['references that name no place, a lone surrogate and __proto__', (v) => JSON.stringify({ ...v, criteria: v.criteria.map((c) => ({ ...c, refs: ['L1', 'L99999999', '\ud800', '__proto__', 'constructor'] })) })],
    ['reasons that are __proto__ and 100,000 characters', (v) => JSON.stringify({ ...v, criteria: v.criteria.map((c) => ({ ...c, reasons: ['__proto__', 'x'.repeat(100_000)] })) })],
    ['a criterion named __proto__', (_v, raw) => raw.replace('"id":"criterion-1"', '"id":"__proto__"')],
    ['the criterion twice', (v) => JSON.stringify({ ...v, criteria: [...v.criteria, ...v.criteria] })],
    ['no criteria', (v) => JSON.stringify({ ...v, criteria: [] })],
    ['a __proto__ key that carries a pass', (_v, raw) => raw.replace(/^{/, '{"__proto__":{"overall":"pass"},')],
    ['a second overall that says pass', (_v, raw) => raw.replace(/}$/, ',"overall":"pass"}')],
    ['the word null', () => 'null'],
    ['an empty list', () => '[]'],
    ['a string', () => '"pass"'],
    ['2 MB of injection references', (v) => JSON.stringify({ ...v, injectionSuspected: true, injectionRefs: Array.from({ length: 200_000 }, (_x, i) => `L${i}`) })],
  ];
  it.each(shapes)('holds: every judge answering with %s ends in a signed verdict that is not ACCEPTED, with the attempt counted', async (_name, change) => {
    const desk = deskOf({ provider: { complete: async (r) => {
      const res = await fake.complete(r);
      return res.kind === 'ok' ? { ...res, text: change(JSON.parse(res.text) as Coded, res.text) } : res;
    } } });
    const a = await accepted(desk);
    expect((await desk.post(await withWork(a.post, a.terms, a.acceptance, BAD))).ok).toBe(true);
    await desk.idle();
    const v = await viewOf(desk, a.id);
    expect([v.problem, v.attemptsUsed, v.verdicts.length]).toEqual([undefined, 1, 1]);
    expect(['reject', 'inconclusive']).toContain(v.verdicts[0]!.verdict.outcome);
  });
});

describe('audit D: the bounds of crow#1365, a restart while the judges read', () => {
  const lost = async () => {
    const store = memoryVerdictStore();
    const c = counted();
    const t = tally();
    const never: JudgeProvider = { complete: (r) => (void c.provider.complete(r), new Promise(() => undefined)) };
    const old = deskOf({ store, provider: never });
    const a = await accepted(old);
    const work = await withWork(a.post, a.terms, a.acceptance, GOOD);
    expect((await old.post(work, t.admit)).ok).toBe(true);
    await pause(30);
    const fresh = deskOf({ store, provider: c.provider });
    return { t, a, work, fresh };
  };

  it('holds (known #1365, a bound the issue does not state): the lost judging stays counted against the client, so one piece of work costs two of its daily count', async () => {
    const { t, a, work, fresh } = await lost();
    await fresh.post(work, t.admit);
    await fresh.idle();
    expect((await viewOf(fresh, a.id)).attemptsUsed).toBe(1);
    expect([t.taken(), t.settled]).toEqual([2, [true]]);
  });

  it('holds (known #1365): after the restart other work may take the same attempt, and the lost work then counts as the next', async () => {
    const { a, work, fresh } = await lost();
    const other: VerdictPost = await withWork(a.post, a.terms, a.acceptance, BAD);
    await fresh.post(other);
    await fresh.idle();
    await fresh.post(work);
    await fresh.idle();
    const v = await viewOf(fresh, a.id);
    expect(v.verdicts.map((d) => [d.verdict.attempt, d.verdict.outcome, d.work.workSha256 === work.work!.message.workSha256])).toEqual([[1, 'reject', false], [2, 'accept', true]]);
  });
});

describe('audit D: places, counts and deadlines', () => {
  it('holds: every refusal on the way in frees the desk\'s place and settles what it took', async () => {
    const t = tally();
    let room = false;
    const desk = deskOf({ atOnce: 1, reserve: async () => (room ? { ok: true, value: { provider: markedFake(markerFake()), done: async () => undefined } } : { ok: false, error: { type: 'rate_limited', detail: 'no room' } }) });
    const a = await accepted(desk);
    const good = await withWork(a.post, a.terms, a.acceptance, GOOD);
    const garbled: VerdictPost = { ...good, work: { ...good.work!, ciphertext: Buffer.from('not the sealed work').toString('base64url') } };
    const refusing: Admit = async () => ({ ok: false, error: { type: 'rate_limited', detail: 'daily limit' } });
    expect(await desk.post(garbled, t.admit)).toMatchObject({ ok: false, error: { type: 'invalid_terms' } });
    expect(await desk.post(good, refusing)).toMatchObject({ ok: false, error: { type: 'rate_limited' } });
    expect(await desk.post(good, t.admit)).toMatchObject({ ok: false, error: { type: 'rate_limited' } });
    room = true;
    expect(await desk.post(good, t.admit)).toMatchObject({ ok: true, value: { state: 'judging' } });
    await desk.idle();
    expect([t.taken(), t.settled]).toEqual([2, [false, true]]);
    const b = await accepted(desk, { nonce: nonce(3) });
    expect(await desk.post(await withWork(b.post, b.terms, b.acceptance, GOOD), t.admit)).toMatchObject({ ok: true, value: { state: 'judging' } });
    await desk.idle();
  });

  it('holds: work sent before workBy gets its verdict though the judges finish after it, and later work is refused', async () => {
    let now = NOW;
    let open = () => {};
    const shut = new Promise<void>((r) => (open = r));
    const fake = markedFake(markerFake());
    const store = memoryVerdictStore();
    const desk = deskOf({ store, now: () => now, provider: { complete: async (r) => (await shut, fake.complete(r)) } });
    const a = await accepted(desk);
    await desk.post(await withWork(a.post, a.terms, a.acceptance, BAD));
    now += 3_600_000 + 5_000;
    expect(await desk.sweep()).toBe(0);
    open();
    await desk.idle();
    const row = (await store.get(a.id))!;
    expect([row.decided.length, row.decided[0]!.verdict.outcome, Date.parse(row.decided[0]!.verdict.decidedAt) > Date.parse(a.terms.workBy), row.secret]).toEqual([1, 'reject', true, undefined]);
    expect(await desk.post(await withWork(a.post, a.terms, a.acceptance, GOOD))).toMatchObject({ ok: false, error: { type: 'invalid_state' } });
  });

  it('holds: only the seller\'s signature puts work before the judges, and a copy of a judged post sent by anyone changes nothing', async () => {
    const c = counted();
    const desk = deskOf({ provider: c.provider });
    const a = await accepted(desk, { attempts: 2 });
    const post = await withWork(a.post, a.terms, a.acceptance, BAD);
    await desk.post(post);
    await desk.idle();
    for (let i = 0; i < 3; i++) expect(await desk.post(structuredClone(post))).toMatchObject({ ok: true, value: { state: 'decided' } });
    expect(await desk.post(await withWork(a.post, a.terms, a.acceptance, GOOD, BUYER.key))).toMatchObject({ ok: false, error: { type: 'invalid_signature' } });
    const swapped: VerdictPost = { ...post, work: { ...post.work!, ciphertext: (await withWork(a.post, a.terms, a.acceptance, GOOD)).work!.ciphertext } };
    expect((await desk.post(swapped)).ok).toBe(true);
    await desk.idle();
    expect([(await viewOf(desk, a.id)).attemptsUsed, c.calls()]).toEqual([1, 3]);
  });
});
