import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const root = join(import.meta.dirname, '..');
const STRICT = /\b(parseAnyCommitment|parseCommitment|parseDelivery|parseDisclosure|parseMandate|parseMessage|parseAppeal|parseReceipt|parseDeletion|parseDealKey|parseSignedVerdict|parseVerdict[A-Z]\w*|parseReadTokenHeader|parseRules|parsers|signedValidators|signedTimestamp|realInstant)\b/g;
const AGAIN = /\b(readCommitment|readDelivery|readSignedVerdict|readVerdict(?:Post|Terms|Receipt|View)|readRules|storedValidators)\b/g;

const NEW_MESSAGE = {
  'apps/adjudicator/src/verdict-desk.ts': { parseVerdictPost: 2, parseVerdictReadHeader: 2 },
  'apps/operator/src/delivery-reader.ts': { parseDelivery: 2 },
  'apps/operator/src/inbox.ts': { parseMessage: 2, parseReadTokenHeader: 2 },
  'apps/operator/src/prepare.ts': { parseCommitment: 2, realInstant: 2 },
  'apps/operator/src/read-auth.ts': { parseReadTokenHeader: 2 },
  'apps/operator/src/registrations.ts': { parseMessage: 2 },
  'apps/operator/src/server.ts': { parseAnyCommitment: 3, parseAppeal: 2, parseDisclosure: 2, parseMessage: 2 },
  'examples/setup-publish.ts': { parseCommitment: 2, parseDelivery: 2 },
  'examples/signed-verdict.ts': { parseVerdictTerms: 1 },
  'examples/take.ts': { parseCommitment: 2, parseDelivery: 2 },
  'packages/core/src/private.ts': { parseMessage: 2, parseReadTokenHeader: 1 },
  'packages/core/src/signed-verdict.ts': { parseRules: 7, parseSignedVerdict: 1, parseVerdictPost: 1, parseVerdictRead: 2, parseVerdictReadHeader: 1, parseVerdictReceipt: 1, parseVerdictTerms: 1, parseVerdictView: 1 },
  'packages/testkit/src/fixture-files.ts': { parseCommitment: 3 },
  'tools/verdict/cli.ts': { parseVerdictTerms: 3 },
};
const READ_AGAIN = {
  'apps/adjudicator/src/verdict-desk.ts': { readVerdictPost: 2 },
  'apps/operator/src/delivery-reader.ts': { readDelivery: 2 },
  'examples/signed-verdict.ts': { readSignedVerdict: 1, readVerdictReceipt: 2, readVerdictTerms: 1, readVerdictView: 2 },
  'packages/core/src/private.ts': { readCommitment: 2 },
  'packages/core/src/signed-verdict.ts': { readRules: 6, readSignedVerdict: 2, readVerdictPost: 1, readVerdictReceipt: 1, readVerdictTerms: 2, readVerdictView: 1 },
  'tools/verdict/check.ts': { readSignedVerdict: 2 },
  'tools/verdict/cli.ts': { readVerdictTerms: 2 },
};
const DEFINES = new Set(['packages/core/src/parse.ts', 'packages/core/src/validators.ts', 'packages/core/src/timing.ts']);

function uses(pattern: RegExp): Record<string, Record<string, number>> {
  const files = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', 'packages', 'apps', 'examples', 'tools'], { cwd: root, encoding: 'utf8', maxBuffer: 1 << 26 }).split('\n');
  const out: Record<string, Record<string, number>> = {};
  for (const f of files) {
    if (!/\.(ts|tsx|mjs)$/.test(f) || /\.test\.|\.generated\./.test(f) || DEFINES.has(f)) continue;
    const text = readFileSync(join(root, f), 'utf8');
    for (const [, name] of text.matchAll(pattern)) if (!text.includes(`\nfunction ${name}(`)) ((out[f] ??= {})[name!] = (out[f]![name!] ?? 0) + 1);
  }
  return out;
}

describe('a date is refused only when its message is new (crow#1255)', () => {
  it('each strict reader is named only where a new message arrives; for a stored or served one, use its read… twin', () => {
    expect(uses(STRICT)).toEqual(NEW_MESSAGE);
  });

  it('every path that reads a message again uses the reader that takes it as it was signed', () => {
    expect(uses(AGAIN)).toEqual(READ_AGAIN);
  });
});
