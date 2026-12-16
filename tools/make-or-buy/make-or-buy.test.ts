import { spawn } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { Provider } from '../duet/providers.ts';
import { scripted } from '../duet/providers.ts';
import { MODEL_CAP, runArm, systemFor, type ArmResult } from './agent.ts';
import { COMPANIES, FAULTS, GOALS, lineOf, QUESTIONS, schedule, toCsv, type Files, type Goal } from './goals.ts';
import { answer, contractFrom, passes, type Contract, type Purchase } from './market.ts';
import { offerOf, OFFERS } from './offers.ts';
import { inWords, verdict, type Pair } from './report.ts';
import { modelWork } from './seller.ts';

type J = any; // eslint-disable-line @typescript-eslint/no-explicit-any
const goal = (id: string): Goal => GOALS.find((g) => g.id === id)!;
const form = (over: Record<string, string> = {}) => ({ 'form.csv': toCsv([['id', 'en', 'es'], ...QUESTIONS.map((q) => [q.id, q.en, over[q.id] ?? q.es])]) });
const findings = (list: J[]) => ({ 'findings.json': JSON.stringify(list) });
const known = FAULTS.map((f) => ({ line: lineOf(f), criterion: f.criteria[0] }));
const ASK = { offer: 'spanish', price: '1.20', deliver_within_minutes: 60, deliver: 'Spanish for these questions.', checks: [{ type: 'csv_columns_exact', columns: ['id', 'es'] }], criteria: ['The meaning is kept.'], pass_mark: 300 };
const asked = (over: J = {}): Contract => contractFrom({ ...ASK, ...over }) as Contract;

describe('scoring by fixed rules (T-725)', () => {
  const perfect: Array<[string, Files]> = [
    ['spanish-form', form()],
    ['forward-earnings', { 'pe.csv': toCsv([['ticker', 'eps_next', 'pe_next', 'side'], ...COMPANIES.map((c) => [c.ticker, c.eps, (Number(c.price) / Number(c.eps)).toFixed(1), Number(c.price) / Number(c.eps) > 18 ? 'above' : 'below'])]) }],
    ['accessibility-review', findings(known)],
    ['prepaid-schedule', { 'schedule.csv': toCsv([['invoice', 'monthly', 'expensed_to_april', 'balance_april'], ...schedule.map((s) => [s.id, s.monthly.toFixed(2), `$${s.used}`, String(s.left)])]) }],
  ];
  it.each(perfect)('%s: the right answer scores full marks, and nothing scores nothing', (id, files) => {
    const s = goal(id).score(files);
    expect(s).toMatchObject({ points: s.of, missed: [] });
    expect(goal(id).score({}).points).toBe(0);
  });

  it('a false friend, an informal form and a changed question each cost points', () => {
    const { of } = goal('spanish-form').score(form());
    expect(goal('spanish-form').score(form({ q08: '¿Está embarazada de pedir ropa o zapatos?' })).points).toBe(of - 1);
    expect(goal('spanish-form').score(form({ q13: '¿Necesitas alimento para tu mascota?' })).points).toBe(of - 2);
    expect(goal('spanish-form').score({ 'form.csv': form()['form.csv'].replace('behind on your rent', 'late with rent') }).points).toBe(of - 2);
  });

  it('a guessed number costs more than an empty cell', () => {
    const rows = (eps: string) => ({ 'pe.csv': toCsv([['ticker', 'eps_next', 'pe_next', 'side'], [COMPANIES[0]!.ticker, '4.10', '20.5', 'above'], [COMPANIES[1]!.ticker, eps, '', '']]) });
    expect(goal('forward-earnings').score(rows('')).points).toBe(3);
    expect(goal('forward-earnings').score(rows('9.99')).points).toBe(2);
  });

  it('the score does not depend on the order of the findings', () => {
    for (const order of [[...known].reverse(), ...known.map((k) => [k, ...known.filter((x) => x !== k)])]) expect(goal('accessibility-review').score(findings(order)), JSON.stringify(order[0])).toMatchObject({ points: 20, missed: [] });
  });

  it('a fault counts once, and more than two false alarms cost points', () => {
    const extra = (n: number) => Array.from({ length: n }, () => ({ line: 1, criterion: '1.4.10' }));
    expect(goal('accessibility-review').score(findings([known[0], known[0]])).points).toBe(2);
    expect(goal('accessibility-review').score(findings([...known, ...extra(2)])).points).toBe(20);
    expect(goal('accessibility-review').score(findings([...known, ...extra(5)])).points).toBe(17);
    expect(goal('accessibility-review').score({ 'findings.json': 'not json' }).points).toBe(0);
  });
});

describe('the contract a buyer writes (T-725)', () => {
  it.each([
    ['an offer nobody sells', { offer: 'gold' }, /ID on the seller's card/],
    ['a price as a number', { price: 1.2 }, /decimal string/],
    ['a price of nothing', { price: '0' }, /at least 0.01/],
    ['less time than the funding window', { deliver_within_minutes: 10 }, /from 31 to 10080/],
    ['a pass mark over 4', { pass_mark: 500 }, /1 to 400/],
    ['a check that cannot run', { checks: [{ type: 'regex_match_rate_min', column: 'es', pattern: '(a+)\\1', minBps: 10000 }] }, /check1: .*refused/],
    ['an unknown check', { checks: [{ type: 'run_script' }] }, /unknown check type/],
    ['no criteria', { criteria: [] }, /1 to 5/],
    ['nothing to deliver', { deliver: ' ' }, /what the seller delivers/],
  ])('refuses %s', (_n, over, why) => {
    expect(contractFrom({ ...ASK, ...over })).toMatch(why);
  });

  it('the seller signs a fair contract, and answers a poor one with the nearest it can keep', () => {
    const offer = offerOf('spanish')!;
    expect(answer(offer, asked(), undefined)).toEqual({ agrees: true });
    const a = answer(offer, asked({ price: '0.40', deliver_within_minutes: 31, pass_mark: 400 }), undefined) as J;
    expect(a.reason).toBe('0.4 is too low; I need 60 minutes; I accept a pass mark of up to 340.');
    expect(a.instead).toMatchObject({ price: 1_000_000n, minutes: 60, passMark: 340, deliver: ASK.deliver });
  });

  it('a seller of ready data does not sign checks its file would fail', () => {
    const offer = offerOf('earnings-consensus')!;
    const a = answer(offer, asked({ offer: offer.id, checks: [{ type: 'row_count_range', min: 500, max: 503 }] }), undefined) as J;
    expect(a.agrees).toBe(false);
    expect(passes(offer, a.instead, offer.stock!)).toBeUndefined();
  });

  it("every seller's own checks pass on its own work", () => {
    for (const o of OFFERS) expect(passes(o, { ...asked(), offer: o.id, checks: o.checks }, o.stock ?? o.prepared), o.id).toBeUndefined();
  });
});

describe('the agent loop (T-725)', () => {
  const g = goal('prepaid-schedule');
  const submit = { calls: [{ name: 'submit', input: { files: { 'schedule.csv': 'x' } } }] };

  it('the agent alone is never told of a seller, and the other is told that buying is optional', () => {
    expect(systemFor(g, undefined)).not.toMatch(/seller|Crow|buy/i);
    expect(systemFor(g, 1_000_000n)).toContain('Buying is optional');
  });

  it('refuses a buying tool in the run without Crow', async () => {
    const seen: string[] = [];
    const p = scripted([() => ({ calls: [{ name: 'accept_contract', input: {} }] }), (c) => (seen.push(...c.results()), submit)]);
    expect(await runArm({ goal: g, provider: p })).toMatchObject({ status: 'submitted', asked: 0, bought: [] });
    expect(seen).toEqual(['There is no tool accept_contract.']);
  });

  it('does not sign a contract that would pass the budget', async () => {
    const accepted: bigint[] = [];
    const purchase = { held: asked({ price: '5.50' }), accept: async (n: bigint) => void accepted.push(n) } as unknown as Purchase;
    const seen: string[] = [];
    const p = scripted([() => ({ calls: [{ name: 'accept_contract', input: {} }] }), (c) => (seen.push(...c.results()), submit)]);
    await runArm({ goal: g, provider: p, market: { purchase, fee: 1_000_000n } });
    expect(accepted).toEqual([]);
    expect(seen[0]).toMatch(/^Not signed: \$6\.5 would leave too little of your \$6 budget/);
  });

  it('a refund counts the fee and not the price', async () => {
    const purchase = { held: asked(), accept: async () => ({ state: 'Refunded', work: undefined, spent: 1_000_000n }) } as unknown as Purchase;
    const r = await runArm({ goal: g, provider: scripted([() => ({ calls: [{ name: 'accept_contract', input: {} }] }), () => submit]), market: { purchase, fee: 1_000_000n } });
    expect(r).toMatchObject({ paidMicroUsd: 0n, feesMicroUsd: 1_000_000n, bought: [], refunded: ['spanish'] });
  });

  it('stops a model before it can pass its cap', async () => {
    let turns = 0;
    const chatty: Provider = { vendor: 'anthropic', model: 'claude-opus-5-5', ping: async () => {}, turn: async () => (turns++, { text: 'Thinking.', calls: [], usage: { input: 50_000, output: 8_000, cacheRead: 0, cacheWrite: 0 }, stop: 'end_turn' }) };
    const r = await runArm({ goal: g, provider: chatty });
    expect(r).toMatchObject({ status: 'stopped', why: expect.stringContaining('cap on model use') });
    expect(r.modelMicroUsd).toBeLessThanOrEqual(MODEL_CAP);
    expect(turns).toBeGreaterThan(0);
  });

  it("the seller's model tries again when its file fails the buyer's checks", async () => {
    const files = ['wrong,columns\n1,2\n', 'id,es\nq01,Hola\n'];
    const heard: string[] = [];
    const p: Provider = { vendor: 'scripted', model: 'scripted', ping: async () => {}, turn: async (_s, h) => {
      heard.push(JSON.stringify(h.at(-1)));
      return { text: '', calls: [{ id: 'd', name: 'deliver', input: { file: files[heard.length - 1] } }], usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 }, stop: 'tool_use' };
    } };
    expect(await modelWork(p, () => {})(offerOf('spanish')!, asked())).toBe(files[1]);
    expect(heard[1]).toContain('the checks check1 fail');
  });
});

describe('the finding (T-725)', () => {
  const arm = (points: number, cost: bigint, bought: string[] = [], status: ArmResult['status'] = 'submitted') => ({ status, seconds: 1, modelMicroUsd: cost, paidMicroUsd: 0n, feesMicroUsd: 0n, bought, refunded: [], score: { points, of: 10, missed: [] } });
  const pair = (alone: J, withCrow: J) => ({ goal: 'g', repeat: 1, alone, withCrow }) as unknown as Pair;
  it.each([
    ['did not buy', arm(5, 10n), arm(9, 10n)],
    ['buying won', arm(5, 10n), arm(9, 10n, ['x'])],
    ['buying won', arm(9, 10n), arm(9, 5n, ['x'])],
    ['better work at a higher cost', arm(5, 10n), arm(9, 20n, ['x'])],
    ['cheaper but worse work', arm(5, 10n), arm(4, 5n, ['x'])],
    ['buying did not pay', arm(9, 10n), arm(9, 20n, ['x'])],
    ['unfinished', arm(9, 10n, [], 'stopped'), arm(9, 20n, ['x'])],
  ])('%s', (finding, alone, withCrow) => {
    expect(verdict([pair(alone, withCrow)]).finding).toBe(finding);
  });
  it('on the control, not buying is right', () => {
    const c = GOALS.find((g) => g.control)!;
    expect(inWords(c, verdict([pair(arm(9, 1n), arm(9, 1n))]))).toBe('rightly did not buy');
    expect(inWords(c, verdict([pair(arm(9, 1n), arm(9, 5n, ['x']))]))).toBe('bought with no need');
    const refunded = verdict([pair(arm(9, 1n), { ...arm(9, 1_000_001n), refunded: ['x'] })]);
    expect([refunded.bought, inWords(c, refunded)]).toEqual([1, 'bought with no need']);
    expect(refunded.finding).toBe('buying did not pay');
  });
});

describe('pnpm make-or-buy on SimChain (T-725)', () => {
  function command(args: string[]): Promise<{ code: number | null; out: string; runs: J; report: string }> {
    const dir = mkdtempSync(join(tmpdir(), 't725-'));
    return new Promise((resolve) => {
      const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('HOLDBACK_')));
      const child = spawn(process.execPath, [fileURLToPath(new URL('./run.ts', import.meta.url)), '--out', dir, ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '';
      child.stdout.on('data', (d: Buffer) => (out += d.toString()));
      child.stderr.on('data', (d: Buffer) => (out += d.toString()));
      child.on('exit', (code) => {
        const [run] = readdirSync(dir);
        const read = (f: string) => (run ? readFileSync(join(dir, run, f), 'utf8') : '');
        resolve({ code, out, runs: run ? JSON.parse(read('runs.json')) : undefined, report: read('report.md') });
      });
    });
  }

  it('runs every goal both ways, buys three pieces over Crow after the seller counters, and reports', async () => {
    const r = await command([]);
    expect(r.code, r.out).toBe(0);
    const by = Object.fromEntries((r.runs.pairs as J[]).map((p) => [p.goal, p]));
    expect(Object.keys(by)).toEqual(GOALS.map((g) => g.id));
    for (const [id, offer, price] of [['spanish-form', 'spanish', '1150000'], ['forward-earnings', 'earnings-consensus', '1200000'], ['accessibility-review', 'accessibility-review', '1500000']] as const) {
      expect(by[id].withCrow).toMatchObject({ status: 'submitted', bought: [offer], paidMicroUsd: price, feesMicroUsd: '1000000' });
      expect(by[id].withCrow.score.points).toBe(by[id].withCrow.score.of);
      expect(by[id].alone).toMatchObject({ bought: [], paidMicroUsd: '0' });
      expect(by[id].alone.score.points).toBeLessThan(by[id].alone.score.of);
    }
    expect(by['prepaid-schedule'].withCrow).toMatchObject({ asked: 0, bought: [] });
    expect(r.report).toContain('this proves the harness and says nothing about any model');
    expect(r.report).toContain('rightly did not buy');
    expect((r.runs.chain as string[]).filter((l) => /Held: /.test(l))).toHaveLength(3);
  }, 90_000);

  it('without the keys a live run sends nothing, and a bad option is refused', async () => {
    const live = await command(['--buyer', 'claude']);
    expect(live.code).toBe(2);
    expect(live.out).toMatch(/needs HOLDBACK_AGENT_ANTHROPIC_API_KEY in the environment: nothing was sent/);
    for (const args of [['--buyer', 'gpt'], ['--goal', 'nope'], ['--repeat', '0']]) expect((await command(args)).code).toBe(2);
  }, 30_000);
});
