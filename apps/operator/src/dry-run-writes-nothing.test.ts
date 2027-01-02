import { sha256 } from '@holdback/core/crypto';
import { MemoryCiphertextStore } from '@holdback/core/store';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { world, type World } from './_world.js';
import type { QuotaSubject, QuotaTake } from './server.js';

type J = any; // eslint-disable-line @typescript-eslint/no-explicit-any

const FRESH = `0x${'5e'.repeat(20)}`;
const BYTES = new Uint8Array([1, 2, 3]);
const OTHER_BYTES = new Uint8Array([4, 5, 6, 7]);
const DRY = '?validateOnly=true';

let w: World;
let base: string;
let kept: QuotaSubject[];

beforeEach(async () => {
  w = await world();
  kept = [];
  const quota = async (about: QuotaSubject): Promise<QuotaTake> => ({ settle: async (accepted) => void (accepted && kept.push(about)) });
  base = (await w.operator('op-1', { store: new MemoryCiphertextStore(), quota })).url;
});
afterEach(async () => w.close());

const grant = (query: string, amount: string, key: string) =>
  fetch(`${base}/v1/faucet${query}`, { method: 'POST', headers: { 'content-type': 'application/json', 'idempotency-key': key }, body: JSON.stringify({ address: FRESH, amount }) });
const upload = (query: string, bytes: Uint8Array, key: string) =>
  fetch(`${base}/v1/ciphertext${query}`, { method: 'POST', headers: { 'content-type': 'application/octet-stream', 'idempotency-key': key }, body: bytes });
const balance = async (): Promise<string> => ((await (await fetch(`${base}/v1/balances/${FRESH}`)).json()) as J).amount;
const readBack = (bytes: Uint8Array) => fetch(`${base}/v1/ciphertext/${sha256(bytes)}`);
const refusal = async (r: Response) => {
  const p = (await r.json()) as J;
  return { status: r.status, type: p.type, field: p.field };
};

describe('a dry run of a route that has none writes nothing', () => {
  it('the faucet grants nothing and keeps no record under the Idempotency-Key', async () => {
    const chain = async () => ({ balance: await balance(), digest: w.chain.digest(), journal: w.chain.journalLength() });
    const before = await chain();
    await grant(DRY, '5000000', 'dry-grant');
    const afterDryRun = await chain();
    const live = await grant('', '7', 'dry-grant');
    expect({ afterDryRun, sameKeyAnotherBody: live.status, balance: await balance() }).toEqual({ afterDryRun: { ...before, balance: '0' }, sameKeyAnotherBody: 200, balance: '7' });
  });

  it('the ciphertext upload stores nothing, keeps no quota and keeps no record under the Idempotency-Key', async () => {
    await upload(DRY, BYTES, 'dry-upload');
    const afterDryRun = { readBack: (await readBack(BYTES)).status, quotaKept: kept.length };
    const live = await upload('', OTHER_BYTES, 'dry-upload');
    expect({ afterDryRun, sameKeyAnotherBody: live.status, readBack: (await readBack(OTHER_BYTES)).status }).toEqual({ afterDryRun: { readBack: 404, quotaKept: 0 }, sameKeyAnotherBody: 200, readBack: 200 });
  });

  it('both refuse it as the other routes without a dry run do: 400 invalid_terms naming validateOnly', async () => {
    const refused = { status: 400, type: 'invalid_terms', field: 'validateOnly' };
    expect({ faucet: await refusal(await grant(DRY, '5000000', 'dry-grant')), ciphertext: await refusal(await upload(DRY, BYTES, 'dry-upload')) }).toEqual({ faucet: refused, ciphertext: refused });
  });

  it('both answer 400 invalid_terms for a validateOnly that is neither true nor false, and write nothing', async () => {
    const refused = { status: 400, type: 'invalid_terms', field: 'validateOnly' };
    const odd = '?validateOnly=yes';
    expect({ faucet: await refusal(await grant(odd, '5000000', 'odd-grant')), ciphertext: await refusal(await upload(odd, BYTES, 'odd-upload')) }).toEqual({ faucet: refused, ciphertext: refused });
    expect({ balance: await balance(), readBack: (await readBack(BYTES)).status, quotaKept: kept.length }).toEqual({ balance: '0', readBack: 404, quotaKept: 0 });
  });
});

describe('the live calls of those routes still write', () => {
  it.each(['', '?validateOnly=false'])('the faucet grants once per Idempotency-Key with %j', async (query) => {
    const first = await grant(query, '5000000', 'grant-1');
    expect({ status: first.status, dryRun: first.headers.get('holdback-dry-run'), balance: await balance() }).toEqual({ status: 200, dryRun: null, balance: '5000000' });
    const again = await grant(query, '5000000', 'grant-1');
    expect({ body: await again.json(), balance: await balance() }).toEqual({ body: await first.json(), balance: '5000000' });
    expect((await grant(query, '7', 'grant-1')).status).toBe(409);
  });

  it.each(['', '?validateOnly=false'])('the upload stores the bytes and serves them back with %j', async (query) => {
    const first = await upload(query, BYTES, 'up-1');
    expect({ status: first.status, body: await first.json() }).toEqual({ status: 200, body: { id: sha256(BYTES), uri: `${base}/v1/ciphertext/${sha256(BYTES)}`, bytes: 3 } });
    expect(new Uint8Array(await (await readBack(BYTES)).arrayBuffer())).toEqual(BYTES);
    expect(kept).toMatchObject([{ kind: 'ciphertext', id: sha256(BYTES), bytes: 3 }]);
    expect((await upload(query, OTHER_BYTES, 'up-1')).status).toBe(409);
  });
});
