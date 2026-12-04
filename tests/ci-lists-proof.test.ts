import { describe, expect, it } from 'vitest';

describe.runIf(true)('a gated test listed only in ci/anvil-settlement.txt', () => {
  it('runs', () => expect(1 + 1).toBe(2));
});
