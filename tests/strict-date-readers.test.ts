import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const root = join(import.meta.dirname, '..');
const STRICT = /(?<![\w.])(parseAnyCommitment|parseCommitment|parseDelivery|parseDisclosure|parseMandate|parseMessage|parseAppeal|parseReceipt|parseDeletion|parseDealKey|parseSignedVerdict|parseVerdict[A-Z]\w*|parseReadTokenHeader|signedValidators|signedTimestamp|realInstant)\b(?=\s*[([)?:]|\s*;)/g;
const AGAIN = /(?<![\w.])(readCommitment|readDelivery|readSignedVerdict|readVerdict(?:Post|Terms|Receipt|View))\b(?=\s*[([)?:]|\s*;)/g;

const NEW_MESSAGE: Record<string, string[]> = {
  'apps/adjudicator/src/verdict-desk.ts': ['parseVerdictPost', 'parseVerdictReadHeader'],
  'apps/operator/src/inbox.ts': ['parseMessage', 'parseReadTokenHeader'],
  'apps/operator/src/prepare.ts': ['parseCommitment', 'parseDelivery', 'realInstant'],
  'apps/operator/src/read-auth.ts': ['parseReadTokenHeader'],
  'apps/operator/src/registrations.ts': ['parseMessage'],
  'apps/operator/src/server.ts': ['parseAnyCommitment', 'parseAnyCommitment', 'parseAppeal', 'parseDelivery', 'parseDisclosure', 'parseMessage'],
  'examples/setup-publish.ts': ['parseCommitment', 'parseDelivery'],
  'examples/take.ts': ['parseCommitment', 'parseDelivery'],
  'packages/core/src/private.ts': ['parseMessage'],
  'packages/core/src/signed-verdict.ts': ['parseVerdictRead'],
  'packages/testkit/src/fixture-files.ts': ['parseCommitment', 'parseCommitment'],
};
const READ_AGAIN: Record<string, string[]> = {
  'apps/adjudicator/src/verdict-desk.ts': ['readVerdictPost'],
  'apps/operator/src/server.ts': ['readDelivery'],
  'examples/signed-verdict.ts': ['readVerdictReceipt', 'readVerdictView'],
  'packages/core/src/private.ts': ['readCommitment'],
  'packages/core/src/signed-verdict.ts': ['readSignedVerdict', 'readVerdictTerms'],
  'tools/verdict/check.ts': ['readSignedVerdict'],
};
const DEFINES = new Set(['packages/core/src/parse.ts', 'packages/core/src/validators.ts', 'packages/core/src/timing.ts']);

function uses(pattern: RegExp): Record<string, string[]> {
  const files = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', 'packages', 'apps', 'examples', 'tools'], { cwd: root, encoding: 'utf8', maxBuffer: 1 << 26 }).split('\n');
  const out: Record<string, string[]> = {};
  for (const f of files) {
    if (!/\.(ts|tsx|mjs)$/.test(f) || /\.test\.|\.generated\./.test(f) || DEFINES.has(f)) continue;
    const text = readFileSync(join(root, f), 'utf8').split('\n').filter((l) => !/^export (const|function) (parse|read)\w+/.test(l)).join('\n').replace(/^(import|export) \{[^}]*\}.*$/gm, '');
    const found = [...text.matchAll(pattern)].map((m) => m[1]!).filter((name) => !text.includes(`\nfunction ${name}(`)).sort();
    if (found.length) out[f] = found;
  }
  return out;
}

describe('a date is refused only when its message is new (crow#1255)', () => {
  it('every use of a strict reader is for a new message: for a stored or served one, use its read… twin', () => {
    expect(uses(STRICT)).toEqual(NEW_MESSAGE);
  });

  it('every path that reads a message again uses the reader that takes it as it was signed', () => {
    expect(uses(AGAIN)).toEqual(READ_AGAIN);
  });
});
