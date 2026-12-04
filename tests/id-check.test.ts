import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { FIRST_TAGGED, FIRST_WITH_ROW, KNOWN_DUPLICATES, NO_TASK, RESERVE, ROW_LINE, TAG_REMOTE, checkPr, duplicateProblems, rowLine, runCheck, tagMissing, tagProblems, taskIds } from '../scripts/id-check.mjs';

const head = (id: string, extra: string) => `# ${id}: a task\n\n- **Lane:** infra\n${extra}- **Status:** todo\n\n## Intent\n\nNames N88 here, which does not count.\n`;
function dir(files: Record<string, string>): string {
  const d = mkdtempSync(join(tmpdir(), 'id-check-'));
  for (const [name, text] of Object.entries(files)) writeFileSync(join(d, name), text);
  return d;
}
const D = dir({
  'T-440-row.md': head('T-440', '- **Roadmap row:** N70\n'),
  'T-441-rows.md': head('T-441', '- **Roadmap row:** N109, N119 (the trust page, part 1)\n'),
  'T-442-none.md': head('T-442', '- **Roadmap row:** none (a CI fix)\n'),
  'T-443-nothing.md': head('T-443', ''),
  'T-444-bad.md': head('T-444', '- **Roadmap row:** the trust page\n'),
  'T-445-intent-only.md': '# T-445: x\n\n- **Lane:** infra\n\n## Intent\n\n- **Roadmap row:** N70\n',
  'T-301-old.md': head('T-301', ''),
  'T-446-twice.md': head('T-446', '- **Roadmap row:** N37\n- **Roadmap row:** N134\n'),
  'T-447-one.md': head('T-447', '- **Roadmap row:** N70\n'),
  'T-447-two.md': head('T-447', ''),
});
const ids = taskIds(D);
const check = (pr: { title?: string; branch?: string; body?: string }) => checkPr(pr, ids, D);

describe('the ID check: the task file names its roadmap row (T-437)', () => {
  it('passes a PR whose task file names one row, several, or none', () => {
    expect(check({ branch: 't-440-x' })).toMatchObject({ ok: true, ids: ['T-440'] });
    expect(check({ title: 'feat: y (T-441)' }).ok).toBe(true);
    expect(check({ body: 'Closes T-442' }).ok).toBe(true);
  });

  it('fails a PR whose task file has no Roadmap row line, and says what to add and where', () => {
    const r = check({ branch: 't-443-x' });
    expect(r.ok).toBe(false);
    expect(r.reason).toContain('T-443');
    expect(r.reason).toContain('T-443-nothing.md');
    expect(r.reason).toContain('- **Roadmap row:** N70');
    expect(r.reason).toContain('"none"');
    expect(r.reason).toContain('## Intent');
  });

  it('fails a malformed line, and a line below the header does not count', () => {
    expect(check({ branch: 't-444-x' })).toMatchObject({ ok: false });
    expect(check({ branch: 't-444-x' }).reason).toContain('not a list of row IDs');
    expect(check({ branch: 't-445-x' })).toMatchObject({ ok: false });
  });

  it('fails when any named task lacks the line, naming each one', () => {
    const r = check({ branch: 't-440-x', body: 'Closes T-443' });
    expect(r.ok).toBe(false);
    expect(r.reason).toContain('T-443');
    expect(r.reason).not.toContain('T-440-row.md');
  });

  it('fails a header with two Roadmap row lines (a merge can leave both), and checks every file of a shared number', () => {
    const r = check({ branch: 't-446-x' });
    expect(r.ok).toBe(false);
    expect(r.reason).toContain('has 2 "Roadmap row:" lines');
    expect(r.reason).toContain('keep one');
    const s = check({ branch: 't-447-x' });
    expect(s.ok).toBe(false);
    expect(s.reason).toContain('T-447-two.md');
    expect(s.reason).not.toContain('T-447-one.md');
  });

  it('exempts files filed before 2026-11-13 (below T-402) by their number', () => {
    expect(FIRST_WITH_ROW).toBe(402);
    expect(check({ branch: 't-301-old' }).ok).toBe(true);
  });

  it('keeps the first link: a PR that names no task fails with the shared message; "no ticket" passes', () => {
    expect(check({ branch: 'misc', title: 'tidy' })).toEqual({ ok: false, ids: [], reason: NO_TASK });
    expect(NO_TASK).toBe('names no task: put its ID in the branch (t-405-…), the title or a "Closes" line, or write "no ticket" in the body');
    expect(check({ title: 'chore: bump', body: 'No ticket: a dependency bump.' }).ok).toBe(true);
    expect(check({ branch: 't-999-unfiled' }).ok).toBe(false);
  });

  it('ignores the template\'s HTML comments: guidance in them is no answer', () => {
    expect(check({ branch: 'misc', body: '<!-- No task: write "no ticket" here. Closes T-440 -->\nTask: T-xxx' }).ok).toBe(false);
    expect(check({ branch: 'misc', body: '<!-- guidance -->\nNo ticket: a dependency bump.' }).ok).toBe(true);
    expect(check({ branch: 'misc', body: 'Run `grep "<!--"` then Closes T-440' }).ok, 'an unclosed comment is text').toBe(true);
  });

  it('reads the line\'s shape: row IDs separated by commas, a bracketed note, or none', () => {
    expect(rowLine('N70')).toEqual({ ok: true, none: false, ids: ['N70'] });
    expect(rowLine('N1a, T-252 and B1')).toEqual({ ok: true, none: false, ids: ['N1a', 'T-252', 'B1'] });
    expect(rowLine('none, a CI fix')).toEqual({ ok: true, none: true, ids: [] });
    for (const bad of ['', 'TBD', 'n70', 'N70 N71', 'roadmap row N70', 'N1234']) expect(rowLine(bad).ok, bad).toBe(false);
  });
});

describe('every task file from T-402 on carries the line (the backfill, T-437)', () => {
  const tasks = new URL('../docs/tasks/', import.meta.url);
  const files = readdirSync(tasks).filter((f) => Number(/^T-(\d{3,4})(?![0-9])/.exec(f)?.[1] ?? 0) >= FIRST_WITH_ROW);
  it('has files to check', () => expect(files.length).toBeGreaterThan(0));
  for (const f of files) {
    it(f, () => {
      const text = readFileSync(new URL(f, tasks), 'utf8');
      const m = ROW_LINE.exec(text.split(/^## /m)[0]);
      expect(m, `${f} has no "- **Roadmap row:**" line in its header`).not.toBeNull();
      expect(rowLine(m![1]).ok, `${f}: ${m![1]}`).toBe(true);
    });
  }
});

describe('a task number has one task file (T-464)', () => {
  const twin = dir({
    'T-440-row.md': head('T-440', '- **Roadmap row:** N70\n'),
    'T-450-first.md': head('T-450', '- **Roadmap row:** N70\n'),
    'T-450-second.md': head('T-450', '- **Roadmap row:** N71\n'),
    'T-427-buyer-path-headroom.md': head('T-427', '- **Roadmap row:** none (old)\n'),
    'T-427-demo-refresh.md': head('T-427', '- **Roadmap row:** none (old)\n'),
  });

  it('fails a checkout with two task files for one number, names both, and says to reserve a number', () => {
    const p = duplicateProblems(twin);
    expect(p).toHaveLength(1);
    expect(p[0]).toContain('T-450');
    expect(p[0]).toContain('docs/tasks/T-450-first.md');
    expect(p[0]).toContain('docs/tasks/T-450-second.md');
    expect(p[0]).toContain(RESERVE);
    expect(RESERVE).toContain('node roadmap/ids.mjs reserve');
  });

  it('fails the whole check even when the pull request names a sound task', () => {
    const r = runCheck({ branch: 't-440-x' }, twin);
    expect(r.ok).toBe(false);
    expect(r.reason).toContain('T-450');
    const clean = dir({ 'T-440-row.md': head('T-440', '- **Roadmap row:** N70\n') });
    expect(runCheck({ branch: 't-440-x' }, clean).ok).toBe(true);
  });

  it('excepts the T-427 pair already on main by file name, and only that pair', () => {
    expect(KNOWN_DUPLICATES).toEqual({ 'T-427': ['T-427-buyer-path-headroom.md', 'T-427-demo-refresh.md'] });
    const third = dir({
      'T-427-buyer-path-headroom.md': '# T-427\n',
      'T-427-demo-refresh.md': '# T-427\n',
      'T-427-a-third.md': '# T-427\n',
    });
    expect(duplicateProblems(third)[0]).toContain('T-427-a-third.md');
  });

  it('counts task files only (.md), in either case, and ignores other files', () => {
    expect(duplicateProblems(dir({ 'T-460-a.md': '# T-460\n', 't-460-lower.md': '# T-460\n' }))[0]).toContain('t-460-lower.md');
    expect(duplicateProblems(dir({ 'T-461-a.md': '# T-461\n', 'T-461-notes.txt': 'x', 'T-4610-x.md': 'x', 'T-46100-x.md': 'x', '_template.md': 'x' }))).toEqual([]);
    expect(duplicateProblems(dir({ 'T-1000-a.md': '# T-1000\n', 'T-1000-b.md': '# T-1000\n' }))[0]).toContain('T-1000 has 2 task files');
  });

  it('passes this repository\'s docs/tasks/', () => {
    expect(duplicateProblems()).toEqual([]);
  });
});

describe('a task file from T-686 on has a task/ tag on rafaeldavid/crow (T-682)', () => {
  const tags = (...ids: string[]) => () => new Set(ids);
  const cut = dir({
    'T-685-before.md': head('T-685', '- **Roadmap row:** N173\n'),
    'T-686-tagged.md': head('T-686', '- **Roadmap row:** N173\n'),
    'T-687-guessed.md': head('T-687', '- **Roadmap row:** N173\n'),
    'T-1000-four.md': head('T-1000', '- **Roadmap row:** N173\n'),
  });

  it('refuses each file from T-686 on with no tag, and says how to reserve', () => {
    expect(FIRST_TAGGED).toBe(686);
    expect(TAG_REMOTE).toBe('https://github.com/rafaeldavid/crow.git');
    const p = tagProblems(cut, tags('T-686'));
    expect(p).toEqual([`docs/tasks/T-1000-four.md ${tagMissing('T-1000')}`, `docs/tasks/T-687-guessed.md ${tagMissing('T-687')}`]);
    expect(p[1]).toContain('node roadmap/ids.mjs reserve');
    expect(p[1]).toContain('task/T-687');
  });

  it('passes once each file has its tag; files below T-686 need none', () => {
    expect(tagProblems(cut, tags('T-686', 'T-687', 'T-1000'))).toEqual([]);
    expect(tagProblems(dir({ 'T-685-x.md': '# T-685\n' }), () => { throw new Error('no read below T-686'); })).toEqual([]);
  });

  it('fails closed when the tags cannot be read, and names the numbers it could not check', () => {
    const p = tagProblems(cut, () => { throw Object.assign(new Error('x'), { stderr: 'fatal: unable to access\nmore' }); });
    expect(p).toHaveLength(1);
    expect(p[0]).toContain('fatal: unable to access');
    expect(p[0]).toContain('T-687');
  });

  it('fails the whole check on a missing tag, even when the pull request names a sound task', () => {
    const r = runCheck({ branch: 't-686-x' }, cut, tags('T-686'));
    expect(r.ok).toBe(false);
    expect(r.reason).toContain('task/T-687');
    expect(runCheck({ branch: 't-686-x' }, cut, tags('T-686', 'T-687', 'T-1000')).ok).toBe(true);
  });

  it('reads four-digit numbers in branches, titles and rows', () => {
    expect(runCheck({ branch: 't-1000-four' }, cut, tags('T-686', 'T-687', 'T-1000'))).toMatchObject({ ok: true, ids: ['T-1000'] });
    expect(rowLine('T-1000, N70').ok).toBe(true);
    expect(taskIds(cut).has('T-1000')).toBe(true);
  });
});
