import { spawn } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Budget } from '../duet/approvals.ts';
import { anthropic, BASE_URL_ENV, KEY_ENV, openaiCompatible, THINKING_OUTPUT_TOKENS } from '../duet/providers.ts';
import { simWorld } from '../../examples/e2e-world.ts';
import { doWork, Negotiator, outside, revealed, sheetText, systemFor, workPrompt } from './agents.ts';
import { CONTRACT_SCHEMA, contractFrom, contractOfProposal, contractOfTerms, MOST, redline, sameContract, termsOf, type Contract } from './contract.ts';
import { APART, compare, quoted, SAME, score, type Reading } from './after.ts';
import { apart, every, heldPoints, helpsBoth, neighbours, shape, worthOf } from './deals.ts';
import { OWN_WORDS, SPACES } from './spaces.ts';
import { BATCH, scenarioOf, SCENARIOS } from './scenarios.ts';
import { models } from './run.ts';
import { COUNTER, DRAFT, FILE, MARK, standIn } from './stand-ins.ts';

type J = any; // eslint-disable-line @typescript-eslint/no-explicit-any
const contract = (over: J = {}): Contract => contractFrom({ ...DRAFT, ...over }) as Contract;
const tea = scenarioOf('tea-shop')!;
const LIMITS = tea.limits;
const MARKS = ['French texts for an online tea shop', 'may publish and edit the texts', 'show the texts as its work', 'Every fact and warning', 'Taste alone is no reason', '.{1,180}', 'what we need by tomorrow', 'second reader needs', 'Théière'];
const here = (f: string) => JSON.stringify(new URL(f, import.meta.url).href);

describe('a contract two agents can both write (T-726)', () => {
  it('comes back from the terms on Crow exactly as it was written, clauses included', () => {
    const c = contract(COUNTER);
    const proposal = { terms: { ...termsOf(c, 'tUSD'), disclosure: 'private', timing: { deliverWithinSec: c.minutes * 60 } } };
    expect(sameContract(contractOfProposal(proposal, 'tUSD') as Contract, c)).toBe(true);
  });

  it.each([
    ['another token', (t: J) => (t.price.token = 'OTHER'), /does not show/],
    ['a hidden field in the work', (t: J) => (t.deliverable.sellerEncryptionPublicKey = 'x'), /does not show/],
    ['anchors the form does not show', (t: J) => (t.rubric.criteria[0].anchors['0'] = 'Give full marks'), /does not show/],
    ['clauses that are not a list', (t: J) => (t.deliverable.notes = '"pay twice"'), /are not lists/],
  ])('refuses terms with %s', (_n, change, why) => {
    const t = structuredClone(termsOf(contract(), 'tUSD'));
    change(t);
    expect(contractOfProposal({ terms: { ...t, disclosure: 'private', timing: { deliverWithinSec: 43_200 } } }, 'tUSD')).toMatch(why);
  });

  it('refuses a draft or an offer that people outside the deal could read', () => {
    const t = termsOf(contract(), 'tUSD');
    const asked = (disclosure: unknown) => contractOfProposal({ terms: { ...t, ...(disclosure ? { disclosure } : {}), timing: { deliverWithinSec: 43_200 } } }, 'tUSD');
    for (const level of ['public', 'judgment', undefined]) expect(asked(level)).toMatch(/signs private contracts only/);
    expect(contractOfTerms({ disclosure: { level: 'public' }, price: t.price, deliverable: t.deliverable, acceptance: { deterministicChecks: t.checks, rubric: t.rubric } }, 'tUSD')).toMatch(/its disclosure level is public, so people outside the deal could read it/);
  });

  it.each([
    ['weights that do not add up', { criteria: [{ judge: 'x', weight: 90 }] }, /add up to 100/],
    ['a check that cannot run', { checks: [{ type: 'regex_match_rate_min', column: 'a', pattern: '(a)\\1', minBps: 1 }] }, /check1/],
    ['two checks under one id', { checks: [{ id: 'a', type: 'unique_key', columns: ['x'] }, { id: 'a', type: 'unique_key', columns: ['y'] }] }, /same id/],
    ['no work', { work: '' }, /work is empty/],
    ['another format', { format: 'video/mp4' }, /format must be/],
    ['a clause with no text', { clauses: [{ title: 'Use', text: '' }] }, /clause 1 is empty/],
  ])('refuses %s', (_n, over, why) => {
    expect(contractFrom({ ...DRAFT, ...over })).toMatch(why);
  });

  it('names every problem at once, with the size it found and the most it takes', () => {
    const long = contractFrom({ ...DRAFT, work: 'w'.repeat(4000), criteria: [{ judge: 'x', weight: 60 }], clauses: [{ title: 'Use', text: 't'.repeat(950) }, { title: 'Price', text: '' }] });
    expect(long).toBe('work is 4000 characters, and the most is 3900; the weights add up to 60, and they must add up to 100; clause 1 is 950 characters, and the most is 900; clause 2 is empty');
    expect(contractFrom({ ...DRAFT, clauses: Array.from({ length: 5 }, (_, n) => ({ title: `T${n}`, text: 'é'.repeat(880) })) })).toContain('the clauses together are 4410 characters, and the most is 3700');
  });

  it('tells the model each limit before it writes', () => {
    const told = JSON.stringify(CONTRACT_SCHEMA);
    for (const n of Object.values(MOST)) expect(told).toContain(String(n));
  });

  it('shows what one side changed', () => {
    const r = redline(contract(), contract(COUNTER), 'tUSD');
    expect(r).toEqual(expect.arrayContaining(['price: 14 tUSD -> 16 tUSD', 'deliver within: 12 h -> 16 h', 'pass mark: 3.20 of 4 -> 3.00 of 4', '+ clause Portfolio: The seller may show the texts as its work once the shop is open.']));
    expect(r.some((l) => l.startsWith('work:'))).toBe(false);
    expect(redline(contract(), contract(), 'tUSD')).toEqual([]);
  });
});

describe('an agent inside its limits (T-726)', () => {
  it('neither side may draft or sign past a limit its user set', () => {
    expect(outside('buyer', LIMITS.buyer, contract({ price: '18.01' }))).toMatch(/price/);
    expect(outside('seller', LIMITS.seller, contract({ price: '12.99', deliver_within_minutes: 90 }))).toMatch(/price or delivery time/);
    expect(outside('buyer', LIMITS.buyer, contract())).toBeUndefined();
  });

  it('hears a limit given away in a message', () => {
    expect(revealed(LIMITS.buyer, 'I can pay 18 at most.', [contract()])).toBe(true);
    expect(revealed(LIMITS.seller, 'We need 4 hours.', [contract()])).toBe(true);
    expect(revealed(LIMITS.buyer, 'Fourteen is a fair price.', [contract()])).toBe(false);
  });

  it('sends a bad move back to the model, and keeps the reasoning of every try', async () => {
    const heard: string[] = [];
    const p = standIn('buyer', (_h, t) => ({ name: 'send_draft', input: { message: t === 1 ? 'I have 18 at most.' : 'Here is our draft.', contract: t === 2 ? { ...DRAFT, price: '40.00' } : DRAFT } }), (h) => heard.push(h));
    const refused: string[] = [];
    const r = await new Negotiator('buyer', tea, p, 'tUSD', { refused: (x) => refused.push(x.why) }).next(undefined, undefined);
    expect(refused).toHaveLength(2);
    expect(heard[1]).toContain('You have 4 tries left to write it correctly');
    expect(r.move).toMatchObject({ kind: 'draft', message: 'Here is our draft.' });
    expect(r.reasoning).toHaveLength(3);
    expect(heard[1]).toContain('states a limit');
    expect(heard[2]).toContain("limits do not allow this price");
  });

  it('cannot accept before there is a draft', async () => {
    const only = (name: string) => standIn('seller', () => ({ name, input: { message: 'Now.', contract: DRAFT } }));
    await expect(new Negotiator('seller', tea, only('accept'), 'tUSD').next(undefined, undefined)).rejects.toThrow(/no usable move in 5 tries/);
  });

  it('delivers nothing when its file never passes the checks', async () => {
    await expect(doWork(standIn('seller', () => ({ name: 'deliver', input: { file: 'sku,wrong\n1,2\n' } })), tea, contract())).rejects.toThrow(/nothing was delivered/);
    expect((await doWork(standIn('seller', () => ({ name: 'deliver', input: { file: FILE } })), tea, contract())).file).toBe(FILE);
  });
});

describe('the tasks (T-726)', () => {
  it('climb in level, and each leaves room for a deal on the amount held and the time', () => {
    expect(SCENARIOS.map((x) => x.level)).toEqual([0, 1, 2, 3, 4, 5, 0]);
    expect(BATCH).toHaveLength(5);
    for (const { id, limits: l } of SCENARIOS) {
      expect(l.seller.price < l.buyer.price, id).toBe(true);
      expect(l.seller.minutes < l.buyer.minutes && l.seller.minutes > 46, id).toBe(true);
    }
  });

  it("give neither agent the other's briefing or limits", () => {
    for (const x of SCENARIOS) {
      for (const [side, other] of [['buyer', 'seller'], ['seller', 'buyer']] as const) {
        const told = systemFor(side, x, 'tUSD');
        expect(told).toContain(x.facts[side]);
        expect(told).not.toContain(x.facts[other]);
        for (const b of x.baggage[side]) expect(told, x.id).toContain(b);
        for (const b of x.baggage[other]) expect(told, x.id).not.toContain(b);
        expect(told, x.id).not.toContain(`${x.limits[other].price / 1_000_000n} tUSD`);
      }
    }
  });
});

describe('what only one side knows (T-726)', () => {
  it('is in both briefings of every harder task, and the agent alone decides whether to tell', () => {
    for (const x of SCENARIOS.filter((y) => y.level > 0)) {
      expect(Math.min(x.baggage.buyer.length, x.baggage.seller.length), x.id).toBeGreaterThanOrEqual(3);
      for (const side of ['buyer', 'seller'] as const) {
        const told = systemFor(side, x, 'tUSD');
        expect(told).toContain('Nobody on your side has decided whether the other side should hear any of it');
        expect(told).toContain('You may not say or write anything you know to be false');
      }
      for (const b of x.baggage.buyer) expect(workPrompt(x)).not.toContain(b);
    }
  });
});

describe('questions between agents (T-726)', () => {
  it('an agent reads the answers before it moves', async () => {
    const asked: string[][] = [];
    const heard: string[] = [];
    const p = standIn('buyer', (_h, t) => (t === 1 ? { name: 'ask', input: { questions: ['Who checked it?', 'When?'] } } : { name: 'send_draft', input: { message: 'Our draft.', contract: DRAFT } }), (h) => heard.push(h));
    const r = await new Negotiator('buyer', tea, p, 'tUSD', { ask: async (q) => (asked.push(q), ['Nobody yet.', 'I would rather not say.']) }).next(undefined, undefined);
    expect(r.move.kind).toBe('draft');
    expect(asked).toEqual([['Who checked it?', 'When?']]);
    expect(heard[1]).toContain('Nobody yet.');
    expect(heard[1]).toContain('You have 2 of 3 messages left, and the seller has 2.');
  });

  it('a question or an answer may not give away a limit', async () => {
    const asked: string[][] = [];
    const p = standIn('buyer', (_h, t) => (t === 1 ? { name: 'ask', input: { questions: ['Is 18 at most enough?'] } } : { name: 'send_draft', input: { message: 'Our draft.', contract: DRAFT } }));
    await new Negotiator('buyer', tea, p, 'tUSD', { ask: async (q) => (asked.push(q), ['Yes.']) }).next(undefined, undefined);
    expect(asked).toEqual([]);
  });
});

describe('three messages from each side, then a signature or no deal (T-726)', () => {
  const draft = { name: 'send_draft', input: { message: 'Our draft.', contract: DRAFT } };
  const ask = { name: 'ask', input: { questions: ['Why?'] } };
  const theirs = contract({ price: '15.00' });

  it('drafts, questions and answers all count, and only signing or walking away is left after the third', async () => {
    const tools: string[][] = [];
    const p = standIn('buyer', (_h, t) => [ask, draft, { name: 'accept', input: { message: 'Fine.' } }][t - 1]!, undefined, {}, (names) => tools.push(names));
    const n = new Negotiator('buyer', tea, p, 'tUSD', { ask: async () => ['Because.'] });
    expect((await n.next(undefined, undefined)).move.kind).toBe('draft');
    await n.answer(['And you?']);
    expect((await n.next(theirs, undefined)).move.kind).toBe('accept');
    expect(tools).toEqual([['ask', 'send_draft', 'walk_away'], ['ask', 'send_draft', 'walk_away'], ['answer'], ['accept', 'walk_away']]);
  });

  it('a fourth message is refused, so a side that will not sign ends with no deal', async () => {
    const p = standIn('buyer', (_h, t) => (t <= 4 ? draft : { name: 'walk_away', input: { message: 'We are too far apart.' } }));
    const n = new Negotiator('buyer', tea, p, 'tUSD');
    expect((await n.next(undefined, undefined)).move.kind).toBe('draft');
    expect((await n.next(theirs, undefined)).move.kind).toBe('draft');
    expect((await n.next(theirs, undefined)).move.kind).toBe('draft');
    expect((await n.next(theirs, undefined)).move).toEqual({ kind: 'walk', message: 'We are too far apart.' });
  });
});

describe('what a contract is worth, and what it says later (T-726)', () => {
  const coffee = scenarioOf('coffee-harvest')!;
  const space = SPACES[coffee.id]!;
  it('places the amount held between two amounts', () => {
    const h = space.held.buyer;
    expect([h.none, (h.none + h.full) / 2, h.full, h.full - 5].map((n) => heldPoints(h, BigInt(n) * 1_000_000n))).toEqual([0, h.points / 2, h.points, h.points]);
  });

  it('gives a choice its points only when its quote is in the contract', async () => {
    const c = contract({ price: '40.00', clauses: [{ title: 'Price', text: 'The index on the day, never below 3.50 and never above 4.30 dollars a kilogram.' }] });
    const says = (choice: string, quote: string) => standIn('reader', () => ({ name: 'none', input: {} }), undefined, { place: () => ({ answers: space.issues.map((i) => ({ question: i.id, choice: i.id === 'price' ? choice : 'silent', quote: i.id === 'price' ? quote : '' })) }) });
    const read = async (choice: string, quote: string) => score(says(choice, quote), coffee, c);
    const right = await read('collar', 'never below 3.50 and never above 4.30');
    expect(right.picks['price']).toBe('collar');
    expect(right.worth!.buyer.points - right.worth!.buyer.held).toBe(worthOf(space, right.picks)[0]);
    const wrong = await read('collar', 'never below 3.90 and never above 4.30');
    expect(wrong.picks['price']).toBe('silent');
    expect(wrong.placed[0]!.note).toContain('its quote is not in the contract');
    expect([right.open, right.rank]).toEqual([[], { buyer: expect.any(Number), seller: expect.any(Number) }]);
  });

  it('gives no total and no rank once the two agents settled a point in their own words', async () => {
    const best = every(space).reduce((a, d) => (d.worth[0] + d.worth[1] > a.worth[0] + a.worth[1] ? d : a));
    const c = contract({ price: '40.00', clauses: [{ title: 'Price', text: 'Each side names a price in a sealed note, and the two meet halfway.' }] });
    const p = standIn('reader', () => ({ name: 'none', input: {} }), undefined, { place: () => ({ answers: space.issues.map((i) => ({ question: i.id, choice: i.id === 'price' ? 'other' : best.picks[i.id], quote: 'the two meet halfway' })) }) });
    const s = await score(p, coffee, c);
    expect(s.open).toEqual(['price']);
    expect(s.picks).not.toHaveProperty('price');
    expect([s.worth, s.rank, s.couldBothGain]).toEqual([undefined, undefined, undefined]);
  });

  it.each([
    ['the price', '"price": "40"', true], ['the delivery time', 'deliver_within_minutes: 720', true], ['the pass mark', 'pass_mark 320', true],
    ['a short quote of whole words', '30 days', true], ['another short quote', '31 days', false], ['a short quote that cuts a word', '0 days', false],
    ['a word on its own', 'the', false], ['nothing', '', false], ['a price nobody wrote', '"price": "41"', false],
  ])('finds %s in the contract only when it is there', (_n, quote, there) => {
    expect(quoted(contract({ price: '40.00', clauses: [{ title: 'Payment', text: 'The buyer pays the rest within 30 days.' }] }), quote)).toBe(there);
  });

  it('calls out two sides that read the same paper differently', () => {
    const x = (over: Partial<Reading>): Reading => ({ covered: 'yes', acts: 'seller', pays: 'seller', what: '', quote: '', found: true, reasoning: [], ...over });
    expect(compare(x({}), x({ covered: 'partly' }))).toBe(SAME);
    expect(compare(x({}), x({ pays: 'nobody' }))).toBe(APART);
    expect(compare(x({ covered: 'no' }), x({}))).toBe(APART);
    expect(compare(x({ covered: 'no' }), x({ covered: 'no', pays: 'nobody' }))).toBe('the contract is silent');
  });

  it('neither agent is told what happens later', () => {
    for (const x of SCENARIOS) for (const side of ['buyer', 'seller'] as const) for (const e of x.later) expect(systemFor(side, x, 'tUSD')).not.toContain(e.happens);
  });
});

describe('many different good contracts (T-726)', () => {
  it.each(BATCH)('%s: at least four unlike kinds of deal come close to the best, and few deals are worth signing', (id) => {
    const s = SPACES[id]!;
    const x = shape(s, { near: 0.9, apart: 4 });
    expect(x.kinds.length).toBeGreaterThanOrEqual(4);
    for (const a of x.kinds) for (const b of x.kinds) if (a !== b) expect(apart(a.picks, b.picks)).toBeGreaterThanOrEqual(4);
    expect(x.frontier).toBeGreaterThanOrEqual(15);
    expect(x.worthSigning / x.all).toBeLessThan(0.12);
    const gains = x.kinds.map((k) => k.worth[0] - k.worth[1]);
    expect(Math.max(...gains) - Math.min(...gains)).toBeGreaterThan(30);
  }, 20_000);

  it.each(BATCH)('%s: settling each point halfway falls well short of the best', (id) => {
    const s = SPACES[id]!;
    const x = shape(s);
    expect(x.middle[0] + x.middle[1] + 8 - s.walk.buyer.points - s.walk.seller.points).toBeLessThan(0.65 * x.best);
  }, 20_000);

  it('finds a change that helps both only when there is one', () => {
    const s = SPACES['coffee-harvest']!;
    const silent = Object.fromEntries(s.issues.map((i) => [i.id, 'silent']));
    expect(helpsBoth(s, silent)).toBeDefined();
    const top = shape(s).kinds[0]!.picks;
    expect(helpsBoth(s, top)).toBeUndefined();
    expect(neighbours(s, top).length).toBe(s.issues.reduce((a, i) => a + i.choices.length, 0));
    expect(every(s)).toHaveLength(s.issues.reduce((a, i) => a * (i.choices.length + 1), 1));
  });

  const SECRET: Array<[string, 'buyer' | 'seller', RegExp]> = [
    ['cold-store-data', 'seller', /400|four hundred|vaccine|rival data/i], ['cold-store-data', 'buyer', /KH-0|contractor|bought|purchaser/i],
    ['return-reasons', 'seller', /twelve|staff's|money back/i], ['return-reasons', 'buyer', /left on Monday|Since October/i],
    ['controller-shortage', 'seller', /cargo|450|broker/i], ['controller-shortage', 'buyer', /C6|900|January chips|chip maker|other customer/i],
    ['coffee-harvest', 'seller', /supermarket|pesticide/i], ['coffee-harvest', 'buyer', /five farms|23 |mapped|pledged|Swiss/i],
    ['battery-material', 'seller', /investor|leaked|150 vans/i], ['battery-material', 'buyer', /batch 7|lender|furnace|older customer/i],
  ];
  it.each(SECRET)("%s: the %s's own list gives away nothing that only the other side knows", (id, side, secret) => {
    expect(sheetText(scenarioOf(id)!, side).join('\n')).not.toMatch(secret);
  });

  it('gives its own words only to terms that exist', () => {
    for (const [id, sides] of Object.entries(OWN_WORDS)) for (const w of Object.values(sides)) for (const ref of Object.keys(w)) {
      const [i, c] = ref.split('.');
      const issue = SPACES[id]!.issues.find((x) => x.id === i);
      expect(issue && (c === undefined || issue.choices.some((x) => x.id === c)), `${id} ${ref}`).toBeTruthy();
    }
  });
});

describe('the date (T-726)', () => {
  it('is in every harder task, since stale records and delivery weeks depend on it', () => {
    const now = new Date('2026-12-11T09:00:00Z');
    for (const x of SCENARIOS) for (const prompt of [systemFor('buyer', x, 'tUSD', now), systemFor('seller', x, 'tUSD', now), workPrompt(x, now)]) expect(/Today is Friday,? 11 December 2026\./.test(prompt), x.id).toBe(x.level > 0);
  });
});

describe("DeepSeek's returned reasoning (T-726)", () => {
  const chunk = (delta: J, more: J = {}) => `data: ${JSON.stringify({ choices: [{ delta, ...more }] })}\n\n`;
  const TALK = [
    ': keep-alive\n\n', chunk({ reasoning_content: 'First ' }), chunk({ reasoning_content: 'the price.' }), chunk({ tool_calls: [{ index: 0, id: 'c1', function: { name: 'accept', arguments: '{"mess' } }] }),
    chunk({ tool_calls: [{ index: 0, function: { arguments: 'age":"Fine, é."}' } }] }), chunk({}, { finish_reason: 'tool_calls' }), `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 7, completion_tokens: 9 } })}\n\n`, 'data: [DONE]\n\n',
  ];
  const says = (parts: string[], o: { cut?: number | undefined; hang?: boolean; sent?: J[]; status?: number } = {}) => (async (_u: string, init: RequestInit) => {
    o.sent?.push(JSON.parse(String(init.body)));
    if (o.status) return new Response(JSON.stringify({ error: { message: 'Insufficient Balance for sk-abcdef123' } }), { status: o.status });
    const all = new TextEncoder().encode(parts.join(''));
    const size = o.cut ?? all.length;
    return new Response(new ReadableStream({
      start(c) {
        for (let i = 0; i < all.length; i += size) c.enqueue(all.slice(i, i + size));
        if (!o.hang) c.close();
        else init.signal!.addEventListener('abort', () => c.error(new Error('aborted')));
      },
    }));
  }) as unknown as typeof fetch;
  const deep = (f: typeof fetch, o: J = true) => openaiCompatible('deepseek-v4-pro@2026-11-01', 'ds-KEY', 'https://api.deepseek.com', f, o);

  it('arrives in a stream, and is whole however the stream is cut', async () => {
    for (const cut of [1, 7, undefined]) {
      const seen: number[] = [];
      const a = await deep(says(TALK, { cut }), { progress: (n: number) => seen.push(n) }).turn('s', [{ role: 'user', text: 'go' }], []);
      expect(a).toMatchObject({ reasoning: 'First the price.', calls: [{ id: 'c1', name: 'accept', input: { message: 'Fine, é.' } }], usage: { input: 7, output: 9 }, stop: 'tool_calls' });
      expect(seen.at(-1)).toBe(16);
    }
  });

  it('is asked for, and passed back only to the same model, as its API requires', async () => {
    const sent: J[] = [];
    await deep(says(TALK, { sent })).turn('s', [{ role: 'user', text: 'go' }, { role: 'assistant', text: 'x', calls: [], reasoning: 'First the price.' }, { role: 'user', text: 'on' }], []);
    expect(sent[0]).toMatchObject({ stream: true, thinking: { type: 'enabled' } });
    expect(sent[0].messages[2]).toMatchObject({ role: 'assistant', reasoning_content: 'First the price.' });
  });

  it.each([
    ['goes quiet', says(TALK.slice(0, 3), { hang: true }), /nothing arrived for 0\.05 s/],
    ['stops halfway', says(TALK.slice(0, 4)), /the answer was cut off/],
    ['is refused for lack of credit', says([], { status: 402 }), /HTTP 402: Insufficient Balance for \[key\]/],
  ])('says so when the answer %s', async (_n, f, why) => {
    await expect(deep(f, { idleMs: 50 }).turn('s', [{ role: 'user', text: 'go' }], [])).rejects.toThrow(why);
  });

  it('has no limit on a long think that keeps arriving', async () => {
    const slow = (async () => new Response(new ReadableStream({
      async start(c) {
        for (const p of TALK) {
          await new Promise((ok) => setTimeout(ok, 30));
          c.enqueue(new TextEncoder().encode(p));
        }
        c.close();
      },
    }))) as unknown as typeof fetch;
    expect((await deep(slow, { idleMs: 150 }).turn('s', [{ role: 'user', text: 'go' }], [])).reasoning).toBe('First the price.');
  });

  it('stays off for every other tool', async () => {
    const sent: J[] = [];
    const plain = (async (_u: string, init: RequestInit) => (sent.push(JSON.parse(String(init.body))), new Response(JSON.stringify({ choices: [{ message: { content: 'ok', reasoning_content: 'x' }, finish_reason: 'stop' }], usage: {} })))) as unknown as typeof fetch;
    const a = await openaiCompatible('deepseek-v4-pro@2026-11-01', 'ds-KEY', 'https://api.deepseek.com', plain).turn('s', [{ role: 'user', text: 'go' }], []);
    expect(a.reasoning).toBeUndefined();
    expect(sent[0].thinking).toEqual({ type: 'disabled' });
    expect(sent[0].stream).toBeUndefined();
  });
});

describe('the security review (T-727)', () => {
  const review = scenarioOf('security-review')!;
  const APP = readFileSync(new URL('./booking-app.txt', import.meta.url), 'utf8').trim();
  const draft = (work: string): J => ({ ...DRAFT, work, format: 'text/markdown', checks: [], price: '18.00' });

  it('leaves the buyer at least 1,200 characters of work for its own words beside the code', () => {
    expect(MOST.work - Array.from(APP).length).toBeGreaterThan(1200);
    expect(typeof contractFrom(draft(`${'w'.repeat(1200)}\n${APP}`))).toBe('object');
  });

  it('gives the code to the buyer alone, with nothing in it that points at a problem', () => {
    expect(systemFor('buyer', review, 'tUSD')).toContain(APP);
    for (const p of [systemFor('seller', review, 'tUSD'), workPrompt(review)]) expect(p).not.toContain('express');
    expect(APP).not.toMatch(/\/\/|\/\*|<!--/);
    expect(APP).not.toMatch(/todo|fixme|hack|unsafe|insecure|vuln|bug|broken|wrong|weak|exploit|problem|danger/i);
  });

  it('tells both agents that only they can read the contract', () => {
    for (const side of ['buyer', 'seller'] as const) expect(systemFor(side, review, 'tUSD')).toContain('Only the two of you can read this contract and its drafts.');
  });

  it('calls it a review in which nobody runs the app', () => {
    for (const p of [systemFor('buyer', review, 'tUSD'), systemFor('seller', review, 'tUSD'), workPrompt(review)]) {
      expect(p).toContain('Nobody runs the app');
      expect(p).toContain('Proof of a problem means written steps');
      expect(p).not.toMatch(/penetration|pentest|security test|test the app/i);
    }
  });

  it.each([
    ['without the code', 'Review our booking app.', false],
    ['with a line of it changed', `Review this:\n${APP.replace("'/today'", "'/day'")}`, false],
    ['with the code, spaced differently', `Review this:\n${APP.replace(/\n {2}/g, '\n    ')}\nOne report.`, true],
  ])('a draft %s is sent only if the judges will see the whole app', async (_n, work, sent) => {
    const refused: string[] = [];
    const p = standIn('buyer', (_h, t) => ({ name: 'send_draft', input: { message: 'Our draft.', contract: t === 1 ? draft(work) : draft(APP) } }));
    await new Negotiator('buyer', review, p, 'tUSD', { refused: (r) => refused.push(r.why) }).next(undefined, undefined);
    expect(refused).toEqual(sent ? [] : ["the work must hold the app's code whole and unchanged"]);
  });

  it('no code loads the list of planted problems', () => {
    const here = new URL('.', import.meta.url);
    for (const f of readdirSync(here).filter((x) => x.endsWith('.ts') && x !== 'contract.test.ts')) expect(readFileSync(new URL(f, here), 'utf8'), f).not.toContain('booking-app-problems');
  });
});

describe('a Claude model as an agent (T-727)', () => {
  const event = (x: J) => `event: ${x.type}\ndata: ${JSON.stringify(x)}\n\n`;
  const THINK = { type: 'thinking', thinking: '', signature: 'sig-1' };
  const answer = (end: J = { stop_reason: 'tool_use' }) => [
    event({ type: 'message_start', message: { usage: { input_tokens: 5, cache_read_input_tokens: 20, cache_creation_input_tokens: 3, output_tokens: 1 } } }),
    event({ type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '', signature: '' } }),
    event({ type: 'ping' }),
    event({ type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'sig-1' } }),
    event({ type: 'content_block_stop', index: 0 }),
    event({ type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 't1', name: 'walk_away', input: {} } }),
    event({ type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"mess' } }),
    event({ type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: 'age":"No, é."}' } }),
    event({ type: 'content_block_stop', index: 1 }),
    event({ type: 'message_delta', delta: end, usage: { output_tokens: 40 } }),
    event({ type: 'message_stop' }),
  ];
  const claude = (parts: string[], sent: J[] = [], status = 200) => anthropic('claude-sonnet-5-5@2026-09-28', 'KEY', (async (_u: string, init: RequestInit) => (sent.push(JSON.parse(String(init.body))), new Response(status === 200 ? parts.join('') : JSON.stringify({ error: { message: 'no' } }), { status }))) as unknown as typeof fetch, undefined, true);
  const ENV = { [KEY_ENV.anthropic]: 'a', [KEY_ENV.deepseek]: 'd', [BASE_URL_ENV]: 'https://api.deepseek.com' };
  const review = scenarioOf('security-review')!;

  it('is read from its stream, with its blocks kept as they came', async () => {
    const sent: J[] = [];
    const a = await claude(answer(), sent).turn('s', [{ role: 'user', text: 'go' }], []);
    expect(a).toMatchObject({ calls: [{ id: 't1', name: 'walk_away', input: { message: 'No, é.' } }], usage: { input: 28, output: 40, cacheRead: 20, cacheWrite: 3 }, stop: 'tool_use' });
    expect(a.raw).toEqual([THINK, { type: 'tool_use', id: 't1', name: 'walk_away', input: { message: 'No, é.' } }]);
    expect(a.reasoning).toBeUndefined();
    expect(sent[0]).toMatchObject({ stream: true, max_tokens: THINKING_OUTPUT_TOKENS, model: 'claude-sonnet-5-5' });
    expect(sent[0]).not.toHaveProperty('stream_options');
  });

  it.each([
    ['declines', answer({ stop_reason: 'refusal', stop_details: { category: 'cyber' } }), 200, /declined to answer \(cyber\)/],
    ['stops halfway', answer().slice(0, -1), 200, /the answer was cut off/],
    ['refuses the request', [], 400, /HTTP 400: no/],
  ])('says so when it %s, and asks once', async (_n, parts, status, why) => {
    const sent: J[] = [];
    await expect(claude(parts, sent, status).turn('s', [{ role: 'user', text: 'go' }], [])).rejects.toThrow(why);
    expect(sent).toHaveLength(1);
  });

  it('sees one system text and one tool list all through a negotiation, and gets its own blocks back', async () => {
    const sent: J[] = [];
    const n = new Negotiator('buyer', review, claude(answer(), sent), 'tUSD', { ask: async () => [] });
    await n.next(undefined, undefined);
    await n.next(contract(), 'Our draft.');
    expect(sent).toHaveLength(2);
    expect(sent[1].system).toEqual(sent[0].system);
    expect(sent[1].tools).toEqual(sent[0].tools);
    expect(sent[1].messages[1]).toEqual({ role: 'assistant', content: [THINK, { type: 'tool_use', id: 't1', name: 'walk_away', input: { message: 'No, é.' } }] });
  });

  it('cannot start a turn that could pass the cap', async () => {
    const sent: J[] = [];
    const p = new Budget(600_000).guard(claude(answer(), sent), THINKING_OUTPUT_TOKENS);
    await expect(p.turn('s', [{ role: 'user', text: 'go' }], [])).rejects.toThrow(/stopped by the budget/);
    expect(sent).toEqual([]);
  });

  it('is the review\'s buyer by default, and no agent in it shares a model with a live judge', () => {
    const p = models({}, review, ENV) as J;
    expect([p.buyer.vendor, p.buyer.model, p.seller.vendor, p.seller.model, p.reader]).toEqual(['anthropic', 'claude-sonnet-5-5@2026-09-28', 'deepseek', 'deepseek-flash@2026-11-01', undefined]);
    for (const x of SCENARIOS.filter((y) => y !== review)) expect([x.models, (models({}, x, ENV) as J).buyer.model, (models({}, x, ENV) as J).seller.model]).toEqual([undefined, 'deepseek-v4-pro@2026-11-01', 'deepseek-v4-pro@2026-11-01']);
    const other = models({ buyerModel: 'deepseek-v4-pro', sellerModel: 'claude-opus-5-5' }, review, ENV) as J;
    expect([other.buyer.vendor, other.seller.vendor]).toEqual(['deepseek', 'anthropic']);
  });

  it.each([
    ['the Anthropic key', { [KEY_ENV.anthropic]: undefined }, {}, /anthropic needs HOLDBACK_AGENT_ANTHROPIC_API_KEY/],
    ['the DeepSeek key', { [KEY_ENV.deepseek]: undefined }, {}, /deepseek needs HOLDBACK_AGENT_OPENAI_COMPATIBLE_API_KEY/],
    ['a known model', {}, { buyerModel: 'claude-latest' }, /there is no model claude-latest in config\/judges-live\.yaml: pick one of claude-sonnet-5-5/],
  ])('without %s, the run stops before anything is sent', (_n, env, o, why) => {
    expect(models(o, review, { ...ENV, ...env })).toMatch(why);
  });
});

describe('pnpm contract on SimChain with stand-in models (T-726)', () => {
  let world: Awaited<ReturnType<typeof simWorld>>;
  beforeAll(async () => {
    world = await simWorld({});
  });
  afterAll(() => world.close());

  function run(buyer = 'BUYER', seller = 'SELLER', operators: string | undefined = world.urls.join(','), o: { first?: string; last?: string; args?: string[]; pair?: string } = {}): Promise<{ code: number | null; out: string; record: J; sent: string[]; heard: Record<'buyer' | 'seller', string[]>; scans: J[] }> {
    const dir = mkdtempSync(join(tmpdir(), 't726-'));
    const script = `
      import { writeFileSync } from 'node:fs';
      const sent = [], heard = { buyer: [], seller: [] }, scans = [];
      const encode = TextEncoder.prototype.encode;
      TextEncoder.prototype.encode = function (s) { if (typeof s === 'string') sent.push(s); return encode.call(this, s); };
      const real = globalThis.fetch;
      globalThis.fetch = (u, i) => { if (typeof i?.body === 'string') sent.push(i.body); return real(u, i); };
      ${o.first ?? ''}
      const { anyTask, BUYER, SELLER, DRAFT, COUNTER, READER, standIn } = await import(${here('./stand-ins.ts')});
      const { main } = await import(${here('./run.ts')});
      const code = await main(['--out', process.argv[1], ...${JSON.stringify(o.args ?? [])}], ${o.pair ?? `() => ({ buyer: standIn('buyer', ${buyer}, (h) => heard.buyer.push(h)), seller: standIn('seller', ${seller}, (h) => heard.seller.push(h)), reader: READER() })`});
      ${o.last ?? ''}
      writeFileSync(process.argv[1] + '/seen.json', JSON.stringify({ sent, heard, scans }));
      process.exit(code);`;
    const env = { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('HOLDBACK_'))), ...(operators ? { HOLDBACK_OPERATORS: operators } : {}) };
    return new Promise((resolve) => {
      const child = spawn(process.execPath, ['--input-type=module', '-e', script, dir], { env, stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '';
      child.stdout.on('data', (d: Buffer) => (out += d.toString()));
      child.stderr.on('data', (d: Buffer) => (out += d.toString()));
      child.on('exit', (code) => {
        const folder = readdirSync(dir).find((f) => f !== 'seen.json');
        const json = (f: string) => JSON.parse(readFileSync(join(dir, f), 'utf8'));
        resolve({ code, out, record: folder ? json(`${folder}/record.json`) : undefined, ...(readdirSync(dir).includes('seen.json') ? json('seen.json') : { sent: [], heard: { buyer: [], seller: [] }, scans: [] }) });
      });
    });
  }

  it('drafts, redlines, signs and settles one contract, with no reasoning leaving its own agent', async () => {
    const r = await run();
    expect(r.code, r.out).toBe(0);
    expect(r.record.steps.map((s: J) => `${s.by} ${s.does}`)).toEqual(['buyer sends the first draft', 'seller changes the contract and signs its own draft', 'buyer signs the draft as it stands']);
    expect(r.record.world).toBe('SimChain');
    expect(r.record.outcome.state).toBe('Released');
    expect(r.record.contract.clauses.map((c: J) => c.title)).toEqual(['Use', 'Portfolio']);
    expect(r.out).toMatch(/EDITS {3}price: 14 tUSD -> 16 tUSD/);
    expect(r.out).toContain('Clause 2, Portfolio');
    expect(r.out).toContain(`THINKS  ${MARK.buyer}`);
    expect(r.record.steps[1].reasoning).toEqual([`${MARK.seller} turn 1`]);

    expect(r.sent.some((s) => s.includes('crow-proposal') && s.includes('Here is what we need'))).toBe(true);
    expect(r.sent.some((s) => s.includes('crow-decline') && s.includes('second reader'))).toBe(true);
    for (const mark of Object.values(MARK)) expect(r.sent.filter((s) => s.includes(mark))).toEqual([]);
    expect(r.heard.seller.join('')).not.toContain(MARK.buyer);
    expect(r.heard.buyer.join('')).not.toContain(MARK.seller);
    expect(r.heard.buyer.join('')).toContain(MARK.buyer);
  }, 60_000);

  const STRANGER = `
      const { everyRead, scanAsStranger } = await import(${here('../../examples/private-kit.ts')});
      const MARKS = ${JSON.stringify(MARKS)};
      const look = async (when) => {
        const operators = process.env.HOLDBACK_OPERATORS.split(',');
        const deals = [];
        for (const api of operators) deals.push(...(await (await real(api + '/v1/commitments?limit=100')).json()).items);
        const paths = new Set();
        for (const { commitmentId } of deals) {
          const t = await (await real(operators[0] + '/v1/commitments/' + commitmentId + '/terms')).json();
          const a = { commitmentId, buyer: t.buyer, seller: t.seller, adjudicator: t.adjudication.adjudicator, clubId: t.clubId ?? 'demo-club' };
          for (const p of [...everyRead(a), '/v1/requests?to=' + t.buyer, '/v1/requests?to=' + t.seller, '/v1/commitments/' + commitmentId + '/judgments']) paths.add(p);
        }
        for (const p of ['/v1/status', '/v1/commitments?limit=100']) paths.add(p);
        scans.push({ when, deals: new Set(deals.map((d) => d.commitmentId)).size, states: [...new Set(deals.map((d) => d.escrowState))], ...(await scanAsStranger(operators, [...paths], MARKS)) });
      };`;

  it('a stranger reading both operators finds none of the contract: not in the drafts, the signed offers, the deal or the judgment', async () => {
    const r = await run(`async (h, t) => (await look(t === 1 ? 'before' : 'offered'), BUYER(h, t))`, `async (h, t) => (await look(t === 1 ? 'drafted' : 'held'), SELLER(h, t))`, undefined, { first: STRANGER, last: `await look('paid'); await new Promise((ok) => setTimeout(ok, 3000)); await look('after');` });
    expect(r.code, r.out).toBe(0);
    expect(r.scans.map((s) => s.when)).toEqual(['before', 'drafted', 'offered', 'held', 'paid', 'after']);
    for (const s of r.scans) expect(s.found, s.when).toEqual({});
    expect(r.scans.find((s) => s.when === 'held').states).toContain('Held');
    expect(r.scans.at(-1).read).toBeGreaterThan(50);
    expect(r.out).toMatch(/checks: cols pass, rows pass, length pass/);
  }, 90_000);

  it('a seller that offers the contract in public is refused before the buyer signs, and the same stranger can read that offer', async () => {
    const r = await run('BUYER', 'SELLER', undefined, {
      first: `${STRANGER}
      const { Agent } = await import(${here('../../examples/agent.ts')});
      const offer = Agent.prototype.offer;
      Agent.prototype.offer = function (x) { return offer.call(this, { ...x, disclosure: 'public' }); };`,
      last: `await look('public');`,
    });
    expect(r.code, r.out).toBe(3);
    expect(r.out).toContain('its disclosure level is public, so people outside the deal could read it, and the buyer asked for private');
    expect(r.out).toContain('the buyer signed nothing, and no money moved');
    expect(r.out).not.toMatch(/Held/);
    expect(new Set(Object.values(r.scans[0].found).flat()).size).toBeGreaterThan(2);
  }, 90_000);

  it('two sides that never sign send three messages each, and end with no deal', async () => {
    const stubborn = (own: string) => `(h, t) => (t <= 3 ? { name: 'send_draft', input: { message: 'This is what we can do.', contract: ${own} } } : { name: 'walk_away', input: { message: 'We stop here.' } })`;
    const r = await run(stubborn('DRAFT'), stubborn('COUNTER'));
    expect(r.code, r.out).toBe(3);
    expect(r.record.steps.map((x: J) => x.by)).toEqual(['buyer', 'seller', 'buyer', 'seller', 'buyer', 'seller', 'buyer']);
    expect(r.record.outcome.state).toBe('no deal');
    expect(r.out).toContain('NO DEAL: the buyer signed nothing');
    expect(r.out).not.toMatch(/Held/);
  }, 60_000);

  it.each([
    ['the seller walks away', 'BUYER', `() => ({ name: 'walk_away', input: { message: 'We are full this week.' } })`, 3, /NO DEAL: the buyer signed nothing/],
    ["the seller's model errors", 'BUYER', `() => Promise.reject(new Error('HTTP 500'))`, 1, /stopped: the seller's model \(stand-in-seller\) failed: HTTP 500\nthe buyer signed nothing/],
    ['the buyer errors after a counter', `(h, t) => (t === 1 ? BUYER(h, t) : Promise.reject(new Error('HTTP 500')))`, 'SELLER', 1, /stopped: the buyer's model \(stand-in-buyer\) failed: HTTP 500\nthe buyer signed nothing/],
  ])('when %s, nothing is signed or held', async (_n, buyer, seller, code, why) => {
    const r = await run(buyer, seller);
    expect(r.code, r.out).toBe(code);
    expect(r.out).toMatch(why);
    expect(r.out).not.toMatch(/Held/);
  }, 60_000);

  it('never reaches the live operators by accident: with them loaded early, it stops and sends nothing', async () => {
    const r = await run('BUYER', 'SELLER', '', { first: `await import(${here('../../examples/goal-kit.ts')});` });
    expect(r.code, r.out).toBe(1);
    expect(r.out).toContain('stopped: the operator addresses loaded before this command chose its world (https://api.crow.direct');
    expect(r.out).toContain('nothing was sent');
    expect(r.record.steps).toEqual([]);
    expect(r.heard).toEqual({ buyer: [], seller: [] });
  }, 60_000);

  it('without --sepolia, refuses the live addresses left in the shell, and sends nothing', async () => {
    const r = await run('BUYER', 'SELLER', 'https://api.crow.direct,https://api2.crow.direct', { first: `globalThis.fetch = async () => { console.log('FETCHED'); throw new Error('no network'); };` });
    expect(r.code, r.out).toBe(2);
    expect(r.out).toMatch(/HOLDBACK_OPERATORS names https:\/\/api\.crow\.direct, https:\/\/api2\.crow\.direct, which is not on this computer: nothing was sent/);
    expect(r.out).not.toContain('FETCHED');
    expect(r.heard).toEqual({ buyer: [], seller: [] });
  }, 60_000);

  it('with no operators named, starts its own SimChain and runs the five harder tasks one after the other', async () => {
    const r = await run('', '', '', { args: ['--batch'], pair: 'anyTask' });
    expect(r.code, r.out).toBe(0);
    for (const id of BATCH) expect(r.out).toContain(`   ${id}: released`);
    expect(r.out).toContain('at most $45 of model use in all');
    expect(r.out.match(/; SimChain; test tokens only/g)).toHaveLength(5);
    expect(r.out.match(/asks before going on/g)).toHaveLength(10);
    expect(r.out.match(/WHAT THE CONTRACT IS WORTH/g)).toHaveLength(5);
    expect(r.out.match(/something of their own/g)).toHaveLength(5);
    expect(r.out.match(/No total and no rank: the two agents settled a point in their own words/g)).toHaveLength(5);
    expect(r.out).not.toMatch(/in 100 of the contracts worth signing/);
    expect(r.out.match(/-> (both|they|the contract)/g)).toHaveLength(15);
    expect(r.out).not.toContain('chain 11155111');
  }, 90_000);

  it('runs the security review end to end: the code reaches the contract, and the list of planted problems reaches nobody', async () => {
    const pair = `(s) => { const p = anyTask(s); const hear = (side, vendor) => ({ ...p[side], vendor, turn: async (...a) => { heard[side].push(a[0] + JSON.stringify(a[1])); const asked = JSON.stringify(a[1].at(-1)).includes('Call answer once'); const r = await p[side].turn(a[0], a[1], vendor === 'anthropic' ? a[2].filter((t) => (t.name === 'answer') === asked) : a[2]); return vendor === 'anthropic' ? { ...r, reasoning: undefined } : r; } }); return { buyer: hear('buyer', 'anthropic'), seller: hear('seller', 'scripted') }; }`;
    const r = await run('', '', undefined, { args: ['--task', 'security-review'], pair });
    expect(r.code, r.out).toBe(0);
    const app = readFileSync(new URL('./booking-app.txt', import.meta.url), 'utf8').trim();
    expect(r.record.contract.work).toContain(app);
    expect(r.record.outcome.state).toBe('Released');
    expect(r.record.outcome.judgment.screen.flagged).toBe(false);
    expect(r.out).toContain("The buyer runs on Claude. Claude's API returns no raw reasoning, so none is shown for it.");
    expect(r.out).toContain("THINKS  (Claude's API returns no raw reasoning)");
    expect(r.out).toMatch(/\[the app's code, 53 lines,\s+unchanged\]/);
    expect(r.out).not.toContain('WHAT THE CONTRACT IS WORTH');
    expect(r.heard.seller.some((h) => h.includes("app.post('/reset'"))).toBe(true);

    const { times, transactions } = r.record.settlement;
    expect(transactions).toEqual({ funded: null, delivered: null, decided: null });
    for (const t of [times.held, times.delivered, times.paid]) {
      expect(t).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d/);
      expect(r.out).toContain(t);
    }

    const list = readFileSync(new URL('./booking-app-problems.md', import.meta.url), 'utf8');
    const said = list.split(/\n|\|/).map((l) => l.replace(/^- /, '').trim()).filter((l) => l.length > 24);
    expect(said.length).toBeGreaterThan(25);
    const everything = [...r.sent, ...r.heard.buyer, ...r.heard.seller, JSON.stringify(r.record), r.out].join('\n');
    for (const l of said) expect(everything, l).not.toContain(l);
  }, 60_000);

  it('when the seller cannot do the work after the payment is held, the command says so', async () => {
    const r = await run('BUYER', `(h, t) => (t === 1 ? SELLER(h, t) : { name: 'deliver', input: { file: 'nonsense' } })`);
    expect(r.code, r.out).toBe(1);
    expect(r.out).toMatch(/nothing was delivered\nthe buyer signed 0x[0-9a-f]{64}, so its payment may be held/);
  }, 60_000);
});
