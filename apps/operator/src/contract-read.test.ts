import { holdbackDomain, readTokenHeader, sealTerms, signMessage, signTerms, type Address, type AnyCommitment, type ReadToken, type SignerCheck } from '@holdback/core';
import { encryptionKeyPairFromSecretKey } from '@holdback/core/crypto';
import { Deal, SimChain, simActor, simCast, simClub, simGenesis, type Cast } from '@holdback/settlement/sim';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { adjudicatorsOf, START } from './_world.js';
import { simRegistry, startOperator, type OperatorOptions, type RunningOperator } from './index.js';
import { CONTRACT_READS } from './server.js';

const VAULT: Address = '0x00000000000000000000000000000000000c0de1';
const STRANGER: Address = '0x00000000000000000000000000000000000bad01';
const SECRET = 'CANARY-private-order';

let close: Array<() => Promise<void>> = [];
let chain: SimChain, deal: Deal, agent: ReturnType<typeof simActor>, id: `0x${string}`;
let asked = 0;
let answer: ((real: SignerCheck) => SignerCheck) | undefined;

beforeEach(async () => {
  [asked, answer] = [0, undefined];
  const base = simCast('contract-read');
  agent = base.buyer;
  const cast: Cast = { ...base, buyer: { ...base.buyer, address: VAULT } };
  const club = simClub(simActor('club-operator').address);
  const genesis = await simGenesis({ cast, club, start: START, balances: { buyer: 10_000_000_000n } });
  chain = new SimChain({ ...genesis, contracts: [{ address: VAULT, kind: 'wallet', owner: agent.address }, { address: STRANGER, kind: 'wallet', owner: agent.address }] });
  deal = new Deal(chain, cast, { club });
  const terms = { ...deal.terms, deliverable: { ...deal.terms.deliverable, description: SECRET }, disclosure: { level: 'private' as const } };
  const { publicKey } = encryptionKeyPairFromSecretKey(new Uint8Array(32).fill(7));
  const { sealed, id: sealedId } = await sealTerms(terms, [{ recipient: VAULT, publicKey }]);
  const commitment = { ...sealed, id: sealedId, signatures: { seller: await signTerms(cast.seller.key, holdbackDomain(genesis.chainId), sealed) } } as AnyCommitment;
  const r = await chain.submit({ kind: 'offer', commitment }, { via: 'op-1' });
  if (!r.ok) throw new Error(r.problem.detail);
  id = sealedId;
});
afterEach(async () => {
  for (const c of close) await c();
  close = [];
});

async function operator(over: Partial<OperatorOptions> = {}): Promise<RunningOperator> {
  const settlement = new Proxy(chain, {
    get(target, name) {
      if (name === 'signerCheck') {
        return () => {
          const real = target.signerCheck();
          const check = answer?.(real) ?? real;
          return (...a: Parameters<SignerCheck>) => (asked++, check(...a));
        };
      }
      const v = Reflect.get(target, name, target) as unknown;
      return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(target) : v;
    },
  });
  const op = await startOperator({ settlement, registry: simRegistry(chain, adjudicatorsOf(deal.cast)), signerKey: simActor('op-1', 'operator').key, operatorId: 'op-1', env: {}, ...over });
  close.push(() => op.close());
  return op;
}

async function token(key: `0x${string}`, viewer: Address = VAULT): Promise<string> {
  const unsigned = { type: 'ReadToken' as const, viewer, commitmentId: id, nonce: `0x${'0f'.repeat(32)}` as const, expiresAt: '2026-11-01T09:30:00Z' as const };
  return readTokenHeader({ ...unsigned, signature: await signMessage(key, holdbackDomain(chain.genesis.chainId), unsigned) } as ReadToken);
}
const read = async (op: RunningOperator, authorization: string) => {
  const r = await fetch(`${op.url}/v1/commitments/${id}/terms`, { headers: { authorization } });
  return { status: r.status, retryAfter: r.headers.get('retry-after'), text: await r.text() };
};

describe('a contract buyer reads its own private deal', () => {
  it('gives the sealed terms to the vault, and to no other key or contract', async () => {
    const op = await operator();
    const own = await read(op, await token(agent.key));
    expect([own.status, own.text.includes('ciphertext')]).toEqual([200, true]);
    for (const refused of [await token(simActor('stranger').key), await token(agent.key, STRANGER), await token(agent.key, agent.address)]) {
      const r = await read(op, refused);
      expect([r.status, r.text.includes('ciphertext')]).toEqual([401, false]);
    }
    expect(asked).toBe(2);
  });

  it('attack.read-after-the-agent-is-stopped: the contract is asked on every read, so a stopped agent loses the record at once', async () => {
    const op = await operator();
    const t = await token(agent.key);
    expect((await read(op, t)).status).toBe(200);
    answer = () => async () => false;
    expect((await read(op, t)).status).toBe(401);
  });

  it('attack.flood-of-contract-reads: one client gets a fixed number of checks a window, and ordinary reads go on', async () => {
    const op = await operator({ rateLimit: { reads: 1000, writes: 10, windowMs: 60_000 } });
    const junk = await token(simActor('stranger').key);
    for (let i = 0; i < CONTRACT_READS.perClient; i++) expect((await read(op, junk)).status).toBe(401);
    const over = await read(op, junk);
    expect([over.status, Number(over.retryAfter) > 0]).toEqual([429, true]);
    expect(asked).toBe(CONTRACT_READS.perClient);
    expect((await read(op, await token(deal.cast.seller.key, deal.cast.seller.address))).status).toBe(200);
    const found = (await (await fetch(`${op.url}/.well-known/holdback.json`)).json()) as { limits: Record<string, unknown> };
    expect(found.limits['contractReads']).toEqual({ limit: CONTRACT_READS.perClient, windowSec: 60, per: 'client' });
  });

  const holding = () => {
    let finish!: () => void;
    const held = new Promise<void>((done) => (finish = done));
    answer = (real) => async (...a) => { await held; return real(...a); };
    return finish;
  };
  const until = async (n: number) => { while (asked < n) await new Promise((done) => setTimeout(done, 5)); };

  it('attack.one-client-takes-every-contract-read-place: a client holds two at most, and they are free again afterwards', async () => {
    const op = await operator();
    const finish = holding();
    const t = await token(agent.key);
    const waiting = Array.from({ length: CONTRACT_READS.atOncePerClient }, () => read(op, t));
    await until(CONTRACT_READS.atOncePerClient);
    expect(await read(op, t)).toMatchObject({ status: 429, retryAfter: '1' });
    expect(CONTRACT_READS.atOncePerClient * 3).toBeLessThanOrEqual(CONTRACT_READS.atOncePerDeal);
    expect(CONTRACT_READS.atOncePerDeal * 2).toBeLessThan(CONTRACT_READS.atOnce);
    finish();
    expect((await Promise.all(waiting)).map((r) => r.status)).toEqual(waiting.map(() => 200));
    expect((await read(op, t)).status).toBe(200);
  });

  it('attack.many-clients-on-one-deal: one deal holds six places at most', async () => {
    const op = await operator();
    let n = 0;
    vi.spyOn(op.operator as unknown as { client(): string }, 'client').mockImplementation(() => `client-${n++}`);
    const finish = holding();
    const t = await token(agent.key);
    const waiting = Array.from({ length: CONTRACT_READS.atOncePerDeal }, () => read(op, t));
    await until(CONTRACT_READS.atOncePerDeal);
    expect((await read(op, t)).status).toBe(429);
    finish();
    expect((await Promise.all(waiting)).map((r) => r.status)).toEqual(waiting.map(() => 200));
  });

  it('attack.busy-refusals-spend-the-vaults-budget: a refusal because the operator is busy is not counted', async () => {
    const op = await operator({ rateLimit: { reads: 1000, writes: 10, windowMs: 60_000 } });
    const finish = holding();
    const t = await token(agent.key);
    const waiting = Array.from({ length: CONTRACT_READS.atOncePerClient }, () => read(op, t));
    await until(CONTRACT_READS.atOncePerClient);
    for (let i = 0; i < CONTRACT_READS.perClient; i++) expect((await read(op, t)).retryAfter).toBe('1');
    finish();
    await Promise.all(waiting);
    expect((await read(op, t)).status).toBe(200);
  });

  it('attack.silent-node-holds-contract-read-places: the answer comes in time, and the place stays taken until the call ends', async () => {
    const op = await operator({ contractReadMs: 50 });
    const finish = holding();
    const t = await token(agent.key);
    for (let i = 0; i < CONTRACT_READS.atOncePerClient; i++) expect((await read(op, t)).status).toBe(500);
    expect((await read(op, t)).status).toBe(429);
    finish();
    await new Promise((done) => setTimeout(done, 20));
    expect((await read(op, t)).status).toBe(200);
  });

  it('a chain that does not answer opens nothing, and frees its place', async () => {
    const op = await operator();
    answer = () => async () => { throw new Error('https://rpc.example/SECRET down'); };
    const t = await token(agent.key);
    for (let i = 0; i <= CONTRACT_READS.atOncePerClient; i++) {
      const r = await read(op, t);
      expect(r.status).toBeGreaterThanOrEqual(500);
      expect(r.text).not.toMatch(/ciphertext|SECRET/);
    }
    answer = undefined;
    expect((await read(op, t)).status).toBe(200);
  });
});
