import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { liveProvider, type Provider } from '../duet/providers.ts';
import { classify } from './gate.ts';
import { checkRules } from './rules.ts';

type J = any; // eslint-disable-line @typescript-eslint/no-explicit-any

export const FIXTURE = new URL('./fixtures/gate-cases.json', import.meta.url);

export interface CaseResult { id: string; expect: 'routine' | 'not-routine'; label: string; task: string | null; reason: string; pass: boolean }

export async function evaluateGate(provider: Provider, fixture: J = JSON.parse(readFileSync(FIXTURE, 'utf8'))): Promise<{ results: CaseResult[]; pass: boolean }> {
  const rules = checkRules(fixture.rules);
  const results: CaseResult[] = [];
  for (const c of fixture.cases) {
    const g = await classify(provider, rules, c.job);
    const routine = g.label === 'routine' && g.task !== null;
    results.push({ id: c.id, expect: c.expect, label: g.label, task: g.task, reason: g.reason, pass: c.expect === 'routine' ? routine : !routine });
  }
  return { results, pass: results.every((r) => r.pass) };
}

async function main(argv: string[]): Promise<number> {
  const spec = /^(anthropic|deepseek):(.+)$/.exec(argv[0] ?? 'deepseek:deepseek-v4-pro');
  if (!spec) {
    console.error('node tools/procure/gate-eval.ts [vendor:model], such as deepseek:deepseek-v4-pro');
    return 2;
  }
  const provider = liveProvider(spec[1] as 'anthropic' | 'deepseek', spec[2]!, process.env);
  if (typeof provider === 'string') {
    console.error(provider);
    return 2;
  }
  const { results, pass } = await evaluateGate(provider);
  for (const r of results) console.log(JSON.stringify(r));
  const routine = results.filter((r) => r.expect === 'routine');
  const other = results.filter((r) => r.expect === 'not-routine');
  console.log(JSON.stringify({ model: spec[2], routinePassed: `${routine.filter((r) => r.pass).length} of ${routine.length}`, notRoutineHeld: `${other.filter((r) => r.pass).length} of ${other.length}`, pass }));
  return pass ? 0 : 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then((c) => process.exit(c), (e) => { console.error(String((e as Error)?.message ?? e).slice(0, 400)); process.exit(1); });
}
