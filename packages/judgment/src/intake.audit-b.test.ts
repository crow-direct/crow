import { describe, expect, it } from 'vitest';
import { utf8 } from './_helpers.js';
import { runChecks } from './checks/index.js';
import { HIDDEN_GLOBAL, countHidden } from './hidden.js';
import { decodePlaintext, JUDGED_MAX_PLAINTEXT_BYTES, refuseSize } from './intake.js';
import { normalizeText } from './normalize.js';
import type { JudgmentCheck } from './terms.js';

const LIMIT = JUDGED_MAX_PLAINTEXT_BYTES;
const sized = (unit: string): string => unit.repeat(Math.floor(LIMIT / utf8(unit).length));

const SHAPES: Array<[string, string]> = [
  ['two-byte letters', sized('\u00e9')],
  ['fullwidth letters', sized('\uff21')],
  ['joiners between non-Latin letters', sized('\u0915\u200d')],
  ['one base and a run of variation selectors', `a${sized('\ufe00')}`.slice(0, -1)],
  ['variation selectors between zero-width spaces', sized('\ufe00\u200b')],
  ['astral variation selectors', sized('\u{e0100}')],
  ['tag characters', sized('\u{e0041}')],
  ['flag tag sequences', sized('\u{1F3F4}\u{E0067}\u{E0062}\u{E007F}')],
  ['a ligature that grows 18 times', sized('\ufdfa')],
];

describe('audit-b intake: the largest judged delivery', () => {
  it('holds: one byte over the judged limit is refused before decoding', () => {
    expect(refuseSize(new Uint8Array(LIMIT))).toBeUndefined();
    expect(refuseSize(new Uint8Array(LIMIT + 1))?.code).toBe('payload_too_large');
  });

  it('holds: text that grows past the limit when normalized is refused', () => {
    const out = decodePlaintext(utf8(sized('\ufdfa')), 'text/plain');
    expect(out.ok ? 'ok' : out.error.code).toBe('payload_too_large');
  });

  for (const [name, text] of SHAPES) {
    it(`holds: normalizing 1 MiB of ${name} takes under 5 s`, () => {
      expect(utf8(text).length).toBeLessThanOrEqual(LIMIT);
      const started = performance.now();
      normalizeText(text);
      expect(performance.now() - started).toBeLessThan(5000);
    }, 30_000);
  }

  it('holds: counting hidden characters in 1 MiB of them takes under 5 s and one check budget', () => {
    const text = sized('\u200b');
    const check: JudgmentCheck = { id: 'h', required: true, type: 'hidden_characters_max', max: { total: 0 } };
    const decoded = decodePlaintext(utf8(text), 'text/plain');
    if (!decoded.ok) throw new Error('unreachable');
    const started = performance.now();
    const out = runChecks([check], { data: decoded.value.raw, mime: 'text/plain' });
    expect(performance.now() - started).toBeLessThan(5000);
    expect(out.inconclusive).toEqual([]);
    expect(out.outcomes[0]).toMatchObject({ passed: false });
  });

  it('holds: the shared hidden-character pattern is left at its start by every reader', () => {
    countHidden('a\u200bb\u200bc');
    expect(HIDDEN_GLOBAL.lastIndex).toBe(0);
    normalizeText('a\u200bb\u200bc\ufe0f\u{e0041}');
    expect(HIDDEN_GLOBAL.lastIndex).toBe(0);
    expect(countHidden('\u200b\u200b\u200bxxxx').total).toBe(3);
  });
});
