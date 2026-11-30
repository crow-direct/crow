import { afterEach, describe, expect, it } from 'vitest';
import { parsers } from './parse.js';

const RealFunction = globalThis.Function;
afterEach(() => {
  globalThis.Function = RealFunction;
});

describe('the parsers generate no code', () => {
  it('runs every parser with code generation disallowed', () => {
    const forbidden = function () {
      throw new EvalError('Code generation from strings disallowed for this context');
    } as unknown as FunctionConstructor;
    globalThis.Function = forbidden;
    for (const [name, parse] of Object.entries(parsers)) {
      expect(() => parse({}), name).not.toThrow();
    }
  });
});
