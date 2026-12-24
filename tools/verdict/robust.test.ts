import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { hashedVerdictTerms } from '../../packages/core/dist/index.js';
import type { SimChain } from '../../packages/settlement/dist/sim/simchain.js';
import { checkFile } from './check.ts';
import { ioFrom, main as cli } from './cli.ts';
import { checked, FAILING, judgeOf, Person, request, scratch, Service, WORK } from './rehearse.ts';
import { SCENARIOS, type Ctx } from './scenarios.ts';


const { root, drop } = scratch();
let service: Service;
let ctx: Ctx;
const ALONE = ['alone', 'request.json', 'work.md', '--yes'];
let k = 0;
const person = (files: Record<string, string> = {}) => new Person(root, `t${++k}`, { 'request.json': request(), 'work.md': WORK, ...files });

beforeAll(async () => {
  service = await new Service().start();
  const probe = person();
  const before = service.judges.calls;
  const r = await probe.run(ALONE, service.url);
  if (r.code !== 0) throw new Error(r.out);
  ctx = { service, root, perVerdict: service.judges.calls - before };
}, 60_000);
afterAll(async () => {
  await service?.close();
  drop();
});

const WRITES = ['submit', 'validate', 'trigger', 'faucet', 'admit', 'pruneSettled'] as const;
function watch(chain: SimChain) {
  const calls: Record<string, number> = {};
  const c = chain as unknown as Record<string, (...a: unknown[]) => unknown>;
  for (const name of WRITES) {
    const was = c[name]!;
    calls[name] = 0;
    c[name] = (...a: unknown[]) => (calls[name]!++, was.apply(chain, a));
  }
  const state = () => ({
    ledger: Object.entries(chain.ledger()).map(([a, v]) => `${a}=${v}`).sort(),
    minted: chain.minted().toString(),
    events: chain.log().length,
    head: chain.log().at(-1)?.hash ?? null,
    journal: chain.journal().filter((e) => e.op !== 'advance').length,
  });
  return { calls, state };
}

describe('1. a verdict never touches the escrow', () => {
  it('on SimChain: no call that writes, and the same ledger, events and journal, over five verdicts, a rejection, a lost reply and a 429', async () => {
    const chain = service.world.chain as SimChain;
    const { calls, state } = watch(chain);
    const before = state();
    for (let i = 0; i < 5; i++) expect((await person().run(ALONE, service.url)).code).toBe(0);
    expect((await person({ 'work.md': FAILING }).run(ALONE, service.url)).code).toBe(0);
    const lost = person();
    service.arm({ kind: 'work', do: 'lose-reply' });
    await lost.run(ALONE, service.url);
    service.arm({ kind: 'work', do: '429', retryAfterSec: 1 });
    await lost.run(ALONE, service.url);
    service.arm();
    await lost.run(ALONE, service.url);
    expect(calls).toEqual(Object.fromEntries(WRITES.map((w) => [w, 0])));
    expect(state()).toEqual(before);
  }, 120_000);
});

describe('2, 3 and 5. the scenarios the rehearsal runs: ten clean verdicts for one person and for two, then every fault', () => {
  it.each(SCENARIOS.map(([name, run]) => [name, run] as const))('%s', async (_name, run) => {
    const f = await run(ctx);
    expect(f.notes.filter((n) => n.startsWith('FAIL')), f.notes.join('\n')).toEqual([]);
  }, 180_000);
});

describe('4. check reports the signature, the judge, the terms, the file, the decision, the judges and the people apart', () => {
  let file: Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
  let work: Uint8Array;
  let judge: string;
  let dir: Person;
  beforeAll(async () => {
    dir = person();
    expect((await dir.run(ALONE, service.url)).code).toBe(0);
    file = JSON.parse(dir.read(dir.verdicts()[0]!));
    work = new Uint8Array(readFileSync(join(dir.dir, 'work.md')));
    judge = judgeOf(dir);
  }, 60_000);
  const LABELS = { signature: 'Signature', judge: 'Judge', terms: 'Terms', file: 'File', decision: 'Decision', panel: 'Judges', people: 'People' } as const;
  const text = (lines: string[]) => Object.fromEntries(Object.entries(LABELS).map(([k, l]) => [k, { ok: 'ok', FAILS: 'fails', 'not checked': 'not_checked' }[new RegExp(`^ {3}${l} +(ok|FAILS|not checked):`, 'm').exec(lines.join('\n'))?.[1] ?? ''] ?? 'missing']));
  const ok = { signature: 'ok', judge: 'ok', terms: 'ok', file: 'ok', decision: 'ok', panel: 'ok', people: 'ok' };

  it.each<[string, (f: Record<string, any>) => void, { judge?: string; work?: 'right' | 'other'; noLists?: boolean }, Record<string, string>, number]>([ // eslint-disable-line @typescript-eslint/no-explicit-any
    ['nothing changed', () => undefined, { work: 'right' }, ok, 0],
    ["the buyer's signature, and another file", (f) => (f.signatures.buyer = f.signatures.seller), { work: 'other' }, { ...ok, terms: 'fails', file: 'fails' }, 1],
    ['the outcome', (f) => (f.verdict.outcome = f.verdict.outcome === 'accept' ? 'reject' : 'accept'), { work: 'right' }, { ...ok, signature: 'fails', decision: 'fails' }, 1],
    ["a judge's score in the record", (f) => (f.record.panel.members[0].verdict.criteria[0].score = 0), { work: 'right' }, { ...ok, decision: 'fails' }, 1],
    ["the seller's signature on the work message (outside the work's ID, so the same judges are drawn)", (f) => (f.work.signature = f.signatures.buyer), { work: 'right' }, { ...ok, file: 'fails' }, 1],
    ['the format the signed record names', (f) => (f.record.intake.mime = 'text/plain'), { work: 'right' }, { ...ok, decision: 'fails' }, 1],
    ['another judge expected, and another file', () => undefined, { judge: `0x${'12'.repeat(20)}`, work: 'other' }, { ...ok, judge: 'fails', file: 'fails' }, 1],
    ['the judge given, the file not: unresolved, never 0', () => undefined, {}, { ...ok, file: 'not_checked' }, 2],
    ['a copy of the tool without the judge list the terms name: unresolved, never 0', () => undefined, { work: 'right', noLists: true }, { ...ok, panel: 'not_checked' }, 2],
    ['only a hash of the terms, so one person or two is unknown: unresolved, never 0', (f) => (f.terms = hashedVerdictTerms(f.terms)), { work: 'right' }, { ...ok, people: 'not_checked' }, 2],
    ['judges that are not the ones the seed gives', (f) => (f.record.panel.members.reverse()), { work: 'right' }, { ...ok, decision: 'fails', panel: 'fails' }, 1],
  ])('%s', async (_what, change, given, want, code) => {
    const f = structuredClone(file);
    change(f);
    const r = await checkFile(f, { judge: given.judge ?? judge, ...(given.noLists ? { lists: [] } : {}), ...(given.work ? { work: given.work === 'right' ? work : new TextEncoder().encode('another file') } : {}) });
    expect({ text: text(r.lines), json: Object.fromEntries(Object.entries(r.json['checks'] as Record<string, { state: string }>).map(([k, v]) => [k, v.state])), code: r.code }, r.lines.join('\n')).toEqual({ text: want, json: want, code });
  });

  it('--json keeps "verified" apart from "accepted": a verified rejection says accepted false', async () => {
    const p = person({ 'work.md': FAILING });
    expect((await p.run(ALONE, service.url)).code).toBe(0);
    const r = await p.run(['check', p.verdicts()[0]!, '--json', '--work', 'work.md', '--judge', judgeOf(p)], service.url);
    expect(r.code, r.out).toBe(0);
    expect(JSON.parse(r.out)).toMatchObject({ format: 'verdict-check-1', result: 'verified', exit: 0, verdict: { outcome: 'reject', accepted: false, settled: true }, checks: { signature: { state: 'ok' }, judge: { state: 'ok' }, terms: { state: 'ok' }, file: { state: 'ok' }, decision: { state: 'ok' } } });
  }, 60_000);
});

describe('5. exit codes: 0 verified, 1 could not verify, 2 not finished, 3 stopped for a yes, 4 refused', () => {
  it.each<[string, (p: Person) => Promise<{ code: number | null; out: string }>, number]>([
    ['a file over the limit, refused by the tool', async (p) => (writeFileSync(join(p.dir, 'big.md'), 'x'.repeat(524_289)), p.run(['alone', 'request.json', 'big.md', '--yes'], service.url)), 4],
    ['a request the tool cannot use', async (p) => (writeFileSync(join(p.dir, 'request.json'), request({ price: 5 })), p.run(ALONE, service.url)), 4],
    ['a command it does not know', (p) => p.run(['sned'], service.url), 4],
    ['a verdict file check cannot read', (p) => p.run(['check', 'nothing.json'], service.url), 4],
    ['a service that does not answer', (p) => p.run(ALONE, 'http://127.0.0.1:9'), 2],
    ['check without --judge', async (p) => (await p.run(ALONE, service.url), p.run(['check', p.verdicts()[0]!, '--work', 'work.md'], service.url)), 2],
    ['without --yes', (p) => p.run(['alone', 'request.json', 'work.md'], service.url), 3],
    ['a file sent after every attempt is used', async (p) => {
      writeFileSync(join(p.dir, 'request.json'), request({ attempts: 1 }));
      writeFileSync(join(p.dir, 'work.md'), FAILING);
      expect((await p.run(ALONE, service.url)).code).toBe(0);
      writeFileSync(join(p.dir, 'fixed.md'), WORK);
      return p.run(['send', 'terms.json', 'fixed.md', '--yes'], service.url);
    }, 4],
  ])('%s', async (_what, act, code) => {
    const r = await act(person());
    expect(r.code, r.out).toBe(code);
  }, 60_000);

  it('a verified rejection exits 0, and its first and last lines say it is verified and REJECTED', async () => {
    const p = person({ 'work.md': FAILING });
    expect((await p.run(ALONE, service.url)).code).toBe(0);
    const c = await checked(p, 'http://127.0.0.1:9');
    expect(c.code, c.out).toBe(0);
    expect(c.out.split('\n')[0]).toBe('THIS VERDICT CHECKS OUT');
    expect(c.out.trim().split('\n').at(-1)).toMatch(/^Verified\. The verdict is REJECTED: .* it does not mean the work was accepted\.$/);
  }, 60_000);
});

describe('3. a verdict not back in time: the stop gives the read command with the real file names', () => {
  it.each([
    ['alone', (dir: string) => (void dir, ['alone', 'request.json', 'work.md', '--yes']), 'node verdict.mjs read terms.json work.md'],
    ['send, with the terms file in another folder', (dir: string) => (mkdirSync(join(dir, 'deal')), renameSync(join(dir, 'terms.json'), join(dir, 'deal', 'terms.json')), ['send', 'deal/terms.json', 'work.md', '--yes']), 'node verdict.mjs read deal/terms.json work.md'],
  ] as const)('%s', async (how, args, wanted) => {
    const p = person();
    if (how !== 'alone') {
      service.arm({ kind: 'work', do: 'lose-request' });
      await p.run(ALONE, service.url);
      service.arm();
    }
    const said: string[] = [];
    for (const how of ['log', 'error'] as const) vi.spyOn(console, how).mockImplementation((x: unknown = '') => void said.push(String(x)));
    const was = process.cwd();
    service.hang();
    try {
      process.chdir(p.dir);
      const code = await cli(args(p.dir), { ...ioFrom({ HOLDBACK_OPERATORS: service.url }), forMs: 1500, everyMs: 200 });
      expect(code, said.join('\n')).toBe(2);
      expect(said.join('\n')).toMatch(/no verdict yet: the judges are still reading/);
      expect(said.at(-1)!.trim()).toBe(wanted);
      expect(said.join('\n')).not.toMatch(/<terms file>|'terms file'/);
    } finally {
      process.chdir(was);
      vi.restoreAllMocks();
      await service.restart();
    }
  }, 60_000);
});
