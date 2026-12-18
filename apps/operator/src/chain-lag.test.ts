import { parseOperatorStatus } from '@holdback/core';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { world, type World } from './_world.js';

let w: World;
beforeEach(async () => {
  w = await world();
});
afterEach(async () => w.close());

type J = Record<string, unknown>;
const get = async (base: string, path: string): Promise<J> => (await (await fetch(`${base}${path}`)).json()) as J;

describe("head.lagSec: how far the node's view trails the chain (crow#1376)", () => {
  it('publishes the lag the world reports in /v1/status and discovery', async () => {
    let lag = 7;
    const op = await w.operator('op-1', { chainLagSec: () => lag });
    const status = await get(op.url, '/v1/status');
    expect(parseOperatorStatus(status).ok).toBe(true);
    expect(status['head']).toEqual({ eventSeq: expect.any(Number), lagSec: 7 });
    expect(((await get(op.url, '/.well-known/holdback.json'))['head'] as J)['lagSec']).toBe(7);
    lag = 95;
    expect(((await get(op.url, '/v1/status'))['head'] as J)['lagSec']).toBe(95);
  });

  it('a node with no chain to read reports 0, as before', async () => {
    const op = await w.operator('op-2');
    expect(((await get(op.url, '/v1/status'))['head'] as J)['lagSec']).toBe(0);
    const none = await w.operator('op-3', { chainLagSec: () => null });
    expect(((await get(none.url, '/v1/status'))['head'] as J)['lagSec']).toBe(0);
  });
});
