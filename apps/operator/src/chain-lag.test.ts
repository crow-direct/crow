import { parseOperatorStatus } from '@holdback/core';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ChainSyncFacts } from './server.js';
import { world, type World } from './_world.js';

let w: World;
beforeEach(async () => {
  w = await world();
});
afterEach(async () => w.close());

type J = Record<string, unknown>;
const get = async (base: string, path: string): Promise<J> => (await (await fetch(`${base}${path}`)).json()) as J;

describe("head.lagSec: how far the node's view trails the chain (crow#1376)", () => {
  it('publishes the lag the world reports in /v1/status, and the newest block read and when it caught up in discovery', async () => {
    let facts: ChainSyncFacts = { lagSec: 7, block: '123', caughtUpAt: '2026-12-18T10:00:00Z' };
    const op = await w.operator('op-1', { chainSync: () => facts });
    const status = await get(op.url, '/v1/status');
    expect(parseOperatorStatus(status).ok).toBe(true);
    expect(status['head']).toEqual({ eventSeq: expect.any(Number), lagSec: 7 });
    const discovery = await get(op.url, '/.well-known/holdback.json');
    expect([(discovery['head'] as J)['lagSec'], discovery['chainSync']]).toEqual([7, { block: '123', caughtUpAt: '2026-12-18T10:00:00Z' }]);
    facts = { lagSec: 95, block: '123', caughtUpAt: '2026-12-18T10:00:00Z' };
    expect(((await get(op.url, '/v1/status'))['head'] as J)['lagSec']).toBe(95);
  });

  it('a node with no chain to read reports 0 and no chainSync, as before', async () => {
    const op = await w.operator('op-2');
    expect(((await get(op.url, '/v1/status'))['head'] as J)['lagSec']).toBe(0);
    expect((await get(op.url, '/.well-known/holdback.json'))['chainSync']).toBeUndefined();
    const none = await w.operator('op-3', { chainSync: () => null });
    expect(((await get(none.url, '/v1/status'))['head'] as J)['lagSec']).toBe(0);
  });
});
