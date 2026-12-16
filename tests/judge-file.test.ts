import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { outsideFacts } from '../packages/judgment/src/index.ts';
import { fileResult, requestFrom } from '../tools/verdict/cli.ts';

const page = readFileSync(new URL('../site/judge-file.txt', import.meta.url), 'utf8');
const block = (lang: string) => new RegExp(`\`\`\`${lang}\\n([\\s\\S]*?)\\n\`\`\``).exec(page)![1]!;

describe('the worked example on site/judge-file.txt (crow#1223)', () => {
  const request = requestFrom(JSON.parse(block('json')));
  const notice = new TextEncoder().encode(`${block('text')}\n`);

  it('is a request the tool takes, whose terms ask for nothing outside the file', () => {
    expect(request).toMatchObject({ format: 'text/markdown', attempts: 2 });
    expect(request.acceptance.rubric.criteria).toHaveLength(3);
    expect(outsideFacts({ description: request.description, acceptance: request.acceptance as never })).toEqual([]);
  });

  it('comes with a file that can be judged and passes its check', () => {
    const r = fileResult(notice, request, 524_288);
    expect(r.ok).toBe(true);
    expect(r.lines.join('\n')).toMatch(/It can be judged[\s\S]*no-hidden-text passes/);
  });

  it('makes no claim about how often the judges are right', () => {
    expect(page).toContain('this page makes no claim about it');
    expect(page).not.toMatch(/\d+ ?%|accura/i);
  });
});
