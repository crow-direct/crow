import { ESLint } from 'eslint';
import { describe, expect, it } from 'vitest';

const root = new URL('../../../../', import.meta.url).pathname;
const eslint = new ESLint({ cwd: root });

async function messages(code: string, filePath: string): Promise<string[]> {
  const [result] = await eslint.lintText(code, { filePath });
  return (result?.messages ?? []).filter((m) => m.ruleId === 'no-restricted-syntax').map((m) => m.message);
}

const inMoney = 'packages/core/src/money/probe.ts';

describe('money lint rule', () => {
  it.each([
    ['a number type', 'export const f = (x: number) => x;\n'],
    ['a fractional literal', 'export const x = 0.5;\n'],
    ['an exponent literal', 'export const x = 1e18;\n'],
    ['Number()', "export const x = Number('1');\n"],
    ['parseFloat()', "export const x = parseFloat('1');\n"],
    ['Math', 'export const x = Math.floor;\n'],
    ['unary plus', "export const x = +'1';\n"],
    ['new Number()', "export const x = new Number('1');\n"],
    ['toFixed()', 'export const f = (x: bigint) => x.toLocaleString().toFixed;\n'],
  ])('rejects %s in money code', async (_name, code) => {
    expect(await messages(code, inMoney)).not.toEqual([]);
  });

  it('accepts bigint arithmetic and integer literals in money code', async () => {
    const code = 'export const f = (a: bigint, b: bigint): bigint => a + b * 2n;\nexport const sign: -1 | 0 | 1 = 0;\n';
    expect(await messages(code, inMoney)).toEqual([]);
  });

  it('rejects fractional literals anywhere in core source (ADR-0022), but allows number there', async () => {
    expect(await messages('export const x = 0.5;\n', 'packages/core/src/probe.ts')).not.toEqual([]);
    expect(await messages('export const x = 1e3;\n', 'packages/core/src/probe.ts')).not.toEqual([]);
    expect(await messages('export const n: number = 3;\n', 'packages/core/src/probe.ts')).toEqual([]);
  });

  it('exempts core tests, which must write fractional values to prove the parsers refuse them', async () => {
    expect(await messages('export const x = 0.5;\n', 'packages/core/src/probe.test.ts')).toEqual([]);
  });

  it('rejects fractional literals in the judgment aggregation (ADR-0022)', async () => {
    expect(await messages('export const x = 0.5;\n', 'packages/judgment/src/aggregate.ts')).not.toEqual([]);
  });

  it('does not apply outside core and the judgment aggregation', async () => {
    expect(await messages('export const x: number = 0.5;\n', 'packages/testkit/src/probe.ts')).toEqual([]);
    expect(await messages('export const x = 0.5;\n', 'packages/judgment/src/screen.ts')).toEqual([]);
  });
});
