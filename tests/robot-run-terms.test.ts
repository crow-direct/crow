import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CHECK_TYPES, MAX_PRICE_UNITS } from '../apps/test-agents/src/buyer-rules.ts';
import { readWorkTemplate, type WorkTemplate } from '../examples/setup-work-api.ts';
import { runChecks, UntrustedData, validateCheck, validateTerms, type JudgmentCheck } from '../packages/judgment/src/index.ts';

type J = any; // eslint-disable-line @typescript-eslint/no-explicit-any
const root = new URL('..', import.meta.url).pathname;
const FILES = ['robot-run.mjs', 'practice.json', 'signed.json'] as const;
const source = (name: string) => readFileSync(join(root, 'fixtures/terms/robot-run', name), 'utf8');
const page = readFileSync(join(root, 'site/robot-terms.txt'), 'utf8');

let dir: string, fingerprint: string, run: J, practice: WorkTemplate, signed: WorkTemplate;
const tool = (...args: string[]) => spawnSync(process.execPath, ['robot-run.mjs', ...args], { cwd: dir, encoding: 'utf8' });
const sign = (value: J): J => {
  writeFileSync(join(dir, 'changed.json'), JSON.stringify(value));
  const r = tool('sign', 'changed.json');
  expect(r.status, r.stderr).toBe(0);
  return JSON.parse(readFileSync(join(dir, 'delivery.json'), 'utf8'));
};
const changed = (f: (r: J) => void): J => {
  const copy = structuredClone(run);
  f(copy);
  return copy;
};
const failed = (t: WorkTemplate, delivery: J) =>
  runChecks(t.checks as JudgmentCheck[], { data: UntrustedData.wrap(JSON.stringify(delivery)), mime: 'application/json' }).outcomes.filter((o) => !o.passed).map((o) => o.checkId);

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'robot-run-'));
  writeFileSync(join(dir, 'robot-terms.txt'), page);
  const extract = /```sh\n([\s\S]*?)\n```/.exec(page)![1]!.split('\n').slice(1).join('\n');
  const got = spawnSync('sh', ['-c', extract], { cwd: dir, encoding: 'utf8' });
  expect(got.status, got.stderr).toBe(0);
  expect(tool('example').status).toBe(0);
  run = JSON.parse(readFileSync(join(dir, 'run.json'), 'utf8'));
  fingerprint = /sha256:[0-9a-f]{64}/.exec(tool('sign', 'run.json').stdout)![0];
  practice = readWorkTemplate(join(dir, 'practice.json'));
  writeFileSync(join(dir, 'mine.json'), readFileSync(join(dir, 'signed.json'), 'utf8').replace('sha256:PUT-YOUR-FINGERPRINT-HERE', fingerprint));
  signed = readWorkTemplate(join(dir, 'mine.json'));
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe('the robot run terms (site/robot-terms.txt, crow#1312)', () => {
  it("the page's own commands write the three files of fixtures/terms/robot-run", () => {
    for (const name of FILES) expect(readFileSync(join(dir, name), 'utf8').trimEnd(), name).toBe(source(name).trimEnd());
  });

  it('every check is one the library accepts, and the two templates state the same contract', () => {
    for (const t of [practice, signed]) {
      for (const c of t.checks as JudgmentCheck[]) expect([c.id, c.required, validateCheck(c)]).toEqual([c.id, true, undefined]);
      expect(validateTerms({ deterministicChecks: t.checks, rubric: { passThreshold: 0, criteria: [] } } as J, t.deliverable.description)).toEqual([]);
    }
    expect(signed.deliverable).toEqual(practice.deliverable);
  });

  it("practice.json uses only what Crow's test buyer takes, and signed.json does not", () => {
    const types = (t: WorkTemplate) => t.checks.map((c) => c.type).filter((x) => !(CHECK_TYPES as readonly string[]).includes(x));
    expect(types(practice)).toEqual([]);
    expect(types(signed)).toEqual(['signature_valid', 'equal_lengths', 'monotonic_column', 'passes_through']);
    expect(BigInt(practice.price)).toBeLessThanOrEqual(BigInt(MAX_PRICE_UNITS));
  });

  it('marks the licence as a draft no lawyer has reviewed, in the terms and on the page', () => {
    expect(practice.deliverable.description).toContain(`DRAFT LICENCE ${run.rights.licence}, not reviewed by a lawyer.`);
    expect(page).toContain('No lawyer has reviewed it');
  });

  it('passes the example run under both templates', () => {
    const delivery = sign(run);
    expect(failed(practice, delivery)).toEqual([]);
    expect(failed(signed, delivery)).toEqual([]);
  });

  const t = (r: J) => r.telemetry;
  const cases: [string, string, () => J][] = [
    ['record', 'a run marked real under terms for a simulated one', () => sign(changed((r) => (r.source = 'real')))],
    ['record', "another order's number", () => sign(changed((r) => (r.order_number = 'f'.repeat(32))))],
    ['record', 'another licence', () => sign(changed((r) => (r.rights.exclusive = true)))],
    ['record', 'a joint past its range', () => sign(changed((r) => (t(r).q1_mdeg[300] = 180_001)))],
    ['lengths', 'one series short by a sample', () => sign(changed((r) => t(r).t_ms.pop()))],
    ['time', 'a gap of 60 ms', () => sign(changed((r) => (t(r).t_ms = t(r).t_ms.map((x: number, i: number) => (i > 400 ? x + 50 : x)))))],
    ['record', 'an existing run sold as made for the order', () => sign(changed((r) => (r.made_for_this_order = true)))],
    ['route', 'a run that stops at the last point and does not return', () => sign(changed((r) => { for (const q of ['q1_mdeg', 'q2_mdeg']) t(r)[q] = t(r)[q].map((x: number, i: number) => (i > 400 ? t(r)[q][400] : x)); }))],
    ['route', 'a run that stays at the start', () => sign(changed((r) => (t(r).q1_mdeg = t(r).q1_mdeg.map(() => 0))))],
    ['signature', 'a value edited after signing', () => { const d = sign(run); d.run.telemetry.q1_mdeg[5] += 1; return d; }],
    ['hidden', 'an invisible character in the task', () => sign(changed((r) => (r.task += '​')))],
  ];
  for (const [id, what, make] of cases) it(`signed.json refuses ${what} by ${id}`, () => expect(failed(signed, make())).toContain(id));

  it('accepts a run whose recording time is unknown', () => expect(failed(signed, sign(changed((r) => (r.recorded_at = 'unknown'))))).toEqual([]));

  it('terms prints a template or an offer for a person, marks the public example, and passes no control character on', () => {
    expect(tool('terms', 'mine.json').stdout).toMatch(/^Price: 5 tUSDC, plus the judge's fee\n[\s\S]*\| 1\. Licence\.[\s\S]*NOTE: this is the order number of the public example/);
    expect(tool('terms', 'mine.json').stdout).toMatch(/time: steps in \/run\/telemetry\/t_ms: 1 to 50\nroute: passes in order \(10000, -45000\), \(30000, -20000\), \(0, 0\), each value within 500\n/);
    expect(tool('terms', 'mine.json').stdout).toContain(`record: run.source is "simulated"`);
    const loose = JSON.parse(source('signed.json'));
    loose.checks[0].schema.properties.run.required = loose.checks[0].schema.properties.run.required.filter((x: string) => x !== 'source');
    writeFileSync(join(dir, 'loose.json'), JSON.stringify(loose));
    expect(tool('terms', 'loose.json').stdout).toContain('record: run.source is "simulated" (but source MAY BE MISSING)');
    expect(tool('terms', 'mine.json').stdout).not.toContain('MAY BE MISSING');
    const offer = { price: { amount: '5000000' }, fees: { total: { amount: '6000000' } }, timeline: { deliverBy: { at: '2026-12-17T00:00:00Z', fromNow: 'in 1 d' } }, deliverable: { description: 'a\u001b[2Jb\nThe checks:' }, checks: [] };
    writeFileSync(join(dir, 'offer.json'), JSON.stringify(offer));
    const out = tool('terms', 'offer.json').stdout;
    expect(out).toContain('You pay in all: 6 tUSDC\ndeliverBy: 2026-12-17T00:00:00Z (in 1 d)');
    expect(out).toContain('| a?[2Jb\n| The checks:');
    expect(out).not.toMatch(/\u001b|NOTE/);
  });

  it('show reports a good file, and an edit after signing', () => {
    sign(run);
    expect(JSON.parse(tool('show', 'delivery.json').stdout)).toMatchObject({ signatureValid: true, signedTextIsTheRun: true, fingerprint, source: 'simulated', largestGapMs: 10, series: { q2_mdeg: { first: 0, last: 0, min: -45000 } } });
    const edited = JSON.parse(readFileSync(join(dir, 'delivery.json'), 'utf8'));
    edited.run.source = 'real';
    writeFileSync(join(dir, 'edited.json'), JSON.stringify(edited));
    expect(JSON.parse(tool('show', 'edited.json').stdout)).toMatchObject({ signatureValid: true, signedTextIsTheRun: false });
  });
});
