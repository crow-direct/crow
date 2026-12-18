import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadRegistryFile } from '../../apps/adjudicator/src/registry-file.ts';
import { anchorKey, anchorOf } from '../../packages/judgment/src/index.ts';
import { judgeLists, outsideFacts, type SignedVerdictFile } from '../../examples/signed-verdict.ts';
import { REPORT, standIn } from '../contract/stand-ins.ts';
import { main as check } from './check.ts';
import { ACCEPTANCE, main as run } from './run.ts';
import { ruleLines } from './show.ts';

const example = new URL('../../spec/examples/signed-verdict.example.json', import.meta.url).pathname;
let out: string[];
const said = () => out.join('\n');
const before = process.env['HOLDBACK_OPERATORS'];
beforeEach(() => {
  out = [];
  delete process.env['HOLDBACK_OPERATORS'];
  for (const how of ['log', 'error'] as const) vi.spyOn(console, how).mockImplementation((x: unknown = '') => void out.push(String(x)));
});
afterEach(() => {
  vi.restoreAllMocks();
  if (before === undefined) delete process.env['HOLDBACK_OPERATORS'];
  else process.env['HOLDBACK_OPERATORS'] = before;
});

describe('pnpm verdict', () => {
  it('runs on SimChain from the terms to the offline check, and the saved file checks with the other command', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'verdict-'));
    expect(await run(['--out', dir]), said()).toBe(0);
    for (const line of ['1. WHAT BOTH SIDES AGREE', '4. WHO JUDGED', 'ACCEPTED     attempt 1 of 3', 'stand-ins: no model read the report', 'reads nothing, and cannot tell that this verdict exists', 'in a copy, and the check fails']) expect(said()).toContain(line);
    expect(said()).not.toMatch(/certified|guaranteed|audited|random|pool|drawn/i);
    const [report, verdict] = [/report\.md$/, /verdict\.json$/].map((re) => join(dir, readdirSync(dir).find((f) => re.test(f))!)) as [string, string];
    const judge = ['--judge', JSON.parse(readFileSync(verdict, 'utf8')).terms.adjudicator as string];
    expect(await check([verdict, '--work', report, ...judge])).toBe(0);
    expect(await check([verdict, '--work', report])).toBe(2);
    expect(await check([verdict, '--work', example])).toBe(1);
    expect(said()).toContain('the file you gave is not the file that was judged');
  }, 60_000);

  it('has a model write the report when asked', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'verdict-'));
    const writer = standIn('seller', async () => ({ name: 'deliver', input: { file: REPORT } }) as never);
    expect(await run(['--out', dir, '--seller-model', 'any'], writer), said()).toBe(0);
    expect(readFileSync(join(dir, readdirSync(dir).find((f) => f.endsWith('.md'))!), 'utf8')).toBe(REPORT);
  }, 60_000);

  it('without --live, refuses live addresses left in the shell and sends nothing', async () => {
    process.env['HOLDBACK_OPERATORS'] = 'https://api.crow.direct';
    const sent = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('no network'));
    expect(await run([])).toBe(2);
    expect(said()).toMatch(/not on this computer: nothing was sent.*pass --live for the live test service/);
    expect(sent).not.toHaveBeenCalled();
  });

  it('with --live, says so and stops when the service offers no signed verdicts', async () => {
    const sent = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({ settlementTime: '2026-12-11T12:00:00Z' })));
    expect(await run(['--live'])).toBe(3);
    expect(sent.mock.calls.map(([u]) => String(u))).toEqual(['https://api.crow.direct/.well-known/holdback.json']);
    expect(said()).toContain('offers no signed verdicts, so nothing was sent');
  });

  it('asks for nothing the judges cannot check', () => {
    expect(outsideFacts({ description: 'a review', acceptance: ACCEPTANCE })).toEqual([]);
  });
});

describe('ruleLines', () => {
  const bytes = (s: string) => new TextEncoder().encode(s);
  const verdict = (work: Uint8Array, mime: string, rules: Array<{ score: number; reasons: string[]; at: string[] }>) =>
    ({
      work: { mime },
      terms: { acceptance: { deterministicChecks: [], rubric: { criteria: rules.map((_, i) => ({ description: `rule text ${i + 1}`, weight: 10 * (i + 1) })) } } },
      record: { panel: { ran: true, members: [{ model: 'model-a', status: 'ok', verdict: { overall: 'fail', criteria: rules.map((r) => ({ score: r.score, reasons: r.reasons, refs: r.at.map((a) => anchorOf(anchorKey(work), a)) })) } }, { model: 'model-b', status: 'timeout' }] } },
    }) as unknown as SignedVerdictFile;

  it('prints each rule with its scores, its reasons in words, and the lines at fault', () => {
    const work = bytes('# Plants\nFern: 500 ml\u001b[31m a day\nIvy: none\n');
    const f = verdict(work, 'text/markdown', [{ score: 0, reasons: ['inaccurate'], at: ['L2'] }, { score: 4, reasons: ['meets_terms'], at: ['L3'] }]);
    const said = ruleLines(f, work).join('\n');
    expect(said).toMatch(/Rule 1 +weight 10: rule text 1\n +model-a +0 of 4: something in it is wrong\n +Look at +line 2 of the file: "Fern: 500 ml.* a day"\n +Rule 2 +weight 20: rule text 2\n +model-a +4 of 4: meets the rule$/);
    expect(said).not.toContain('\u001b');
    expect(ruleLines(f).join('\n')).toMatch(/Give the file to this command to see them/);
    expect(ruleLines(f).join('\n')).not.toContain('Fern');
  });

  it('names the place in a JSON file, and prints nothing when the rules are not in the verdict', () => {
    const work = bytes('{"items":[{"name":"fern"}]}');
    const f = verdict(work, 'application/json', [{ score: 2, reasons: ['incomplete'], at: ['/items/0/name'] }]);
    expect(ruleLines(f, work).join('\n')).toContain('the value at /items/0/name');
    expect(ruleLines({ ...f, terms: {} } as never, work)).toEqual([]);
  });
});

describe('pnpm verdict:check', () => {
  const saved = (edit: (f: { verdict: { outcome: string }; record: { panel: { members: unknown[] } } }) => void) => {
    const f = JSON.parse(readFileSync(example, 'utf8'));
    edit(f);
    const path = join(mkdtempSync(join(tmpdir(), 'verdict-')), 'v.json');
    writeFileSync(path, JSON.stringify(f));
    return path;
  };

  it('passes the published example with no network, and says what it does not show', async () => {
    const sent = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('no network'));
    expect(await check([example])).toBe(2);
    expect(sent).not.toHaveBeenCalled();
    expect(out[0]).toMatch(/^THE SIGNATURES IN THIS FILE MATCH\. NOT CHECKED: WHO THE JUDGE IS, WHICH FILE WAS JUDGED\n/);
    expect(await check([example, '--judge', JSON.parse(readFileSync(example, 'utf8')).terms.adjudicator]), 'a judge with no file checked is not finished').toBe(2);
    expect(out[1]).toMatch(/^THE SIGNATURES IN THIS FILE MATCH\. NOT CHECKED: WHICH FILE WAS JUDGED\n/);
    expect(said()).toContain('these 3 judges are the ones the seed gives');
    expect(said()).toContain('that two different companies signed. One company can hold both keys');
  });

  it.each([
    ['a changed outcome', (f) => (f.verdict.outcome = 'reject')],
    ['a removed judge', (f) => f.record.panel.members.pop()],
    ['an added key', (f) => ((f as Record<string, unknown>)['certified'] = true)],
  ] as Array<[string, Parameters<typeof saved>[0]]>)('fails %s', async (_what, edit) => {
    expect(await check([saved(edit)])).toBe(1);
    expect(said()).toContain('THIS VERDICT DOES NOT CHECK OUT');
  });

  it('fails when another judge signed than the one named, and refuses a file it cannot read', async () => {
    expect(await check([example, '--judge', `0x${'12'.repeat(20)}`])).toBe(1);
    expect(await check(['/no/such/file'])).toBe(4);
    expect(await check([])).toBe(4);
  });

  it('reads the judge lists to the same hashes the service uses', () => {
    const load = (name: string) => loadRegistryFile(new URL(`../../config/${name}`, import.meta.url).pathname);
    expect(judgeLists().map((r) => r.hash)).toEqual(['judges.yaml', 'judges-live.yaml', 'judges-live-2.yaml'].map((n) => { const r = load(n); return r.ok ? r.value.hash : r.error.detail; }));
  });
});
