import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { classify, parseRules } from '../scripts/test-classes.mjs';
import { categorize, collect, encodeProject, makeLocator, summarize } from '../scripts/test-tokens.mjs';

const ROOT = '/w/repo';
const RULES = parseRules('test **/*.test.ts\ntest tests/**\nevidence **/*redteam*\nguard tests/**');
const CLASS_OF = { holdback: (p: string) => classify(p, RULES) };
const locate = makeLocator([{ name: 'holdback', root: ROOT }]);
const WT = `${ROOT}/.claude/worktrees/x`;

describe('token split', () => {
  it.each([
    ['Read', { file_path: `${ROOT}/packages/core/src/state.test.ts` }, ROOT, 'test:read', 'working'],
    ['Edit', { file_path: `${WT}/packages/judgment/src/redteam.test.ts` }, WT, 'test:write', 'evidence'],
    ['Write', { file_path: `${ROOT}/packages/core/src/state.ts` }, ROOT, 'src', undefined],
    ['Read', { file_path: `${ROOT}/reports/scratch/notes.md` }, ROOT, 'outside', undefined],
    ['Bash', { command: 'pnpm exec vitest run packages/core' }, ROOT, 'test:run', undefined],
    ['Bash', { command: 'pnpm t' }, ROOT, 'test:run', undefined],
    ['Bash', { command: 'pnpm near packages/core/src/state.ts' }, ROOT, 'test:run', undefined],
    ['Bash', { command: 'gh pr checks 12' }, ROOT, 'ci:poll', undefined],
    ['Bash', { command: 'git push -u origin t-1-x' }, ROOT, 'push', undefined],
    ['Bash', { command: 'pnpm -s typecheck' }, ROOT, 'check', undefined],
    ['Bash', { command: 'sed -n 1,40p tests/id-check.test.ts' }, WT, 'test:read', 'guard'],
    ['Bash', { command: 'grep -n x packages/core/src/state.ts packages/core/src/state.test.ts' }, ROOT, 'mixed', 'working'],
    ['WebSearch', { query: 'q' }, ROOT, 'web', undefined],
  ])('%s %j is %s', (tool, input, cwd, bucket, cls) => {
    const c = categorize(tool, input, cwd, locate, CLASS_OF);
    expect(c.bucket).toBe(bucket);
    expect(c.cls).toBe(cls);
  });

  it('groups a session and its agents by task and prices each call across its tool calls', async () => {
    const projects = mkdtempSync(join(tmpdir(), 'test-tokens-'));
    const repo = mkdtempSync(join(tmpdir(), 'test-tokens-repo-'));
    const dir = join(projects, encodeProject(repo));
    const session = '0f0f0f0f-0000-4000-8000-000000000001';
    mkdirSync(join(dir, session, 'subagents'), { recursive: true });
    const call = (id: string, branch: string, tools: object[], out: number) => JSON.stringify({
      type: 'assistant', timestamp: new Date().toISOString(), cwd: repo, gitBranch: branch,
      message: { id, model: 'claude-opus-5-5', usage: { input_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: out }, content: tools },
    });
    const tool = (name: string, input: object) => ({ type: 'tool_use', id: 'x', name, input });
    writeFileSync(join(dir, `${session}.jsonl`), [
      call('m1', 't-123-thing', [tool('Edit', { file_path: `${repo}/src/a.ts` })], 1000),
      call('m2', 't-123-thing', [tool('Bash', { command: 'pnpm exec vitest run src' })], 1000),
    ].join('\n'));
    writeFileSync(join(dir, session, 'subagents', 'agent-a1.jsonl'), call('m3', 'main', [tool('Read', { file_path: `${repo}/src/a.test.ts` })], 2000));
    writeFileSync(join(dir, session, 'subagents', 'agent-a1.meta.json'), JSON.stringify({ description: 'T-124 (4, API): review' }));
    const s = summarize(await collect({ projects, repos: [{ name: 'holdback', root: repo, classes: '/nonexistent' }], since: 0 }));
    expect(s.taskSessions).toBe(1);
    expect(s.pooled.total).toBeCloseTo(0.75, 6);
    expect(s.pooled.run).toBeCloseTo(0.25, 6);
    expect(s.tasks.map((t) => t.task).sort()).toEqual(['T-123', 'T-124']);
  });
});
