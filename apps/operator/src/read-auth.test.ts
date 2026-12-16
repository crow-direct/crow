import { holdbackDomain, readTokenHeader, signMessage, type Address, type ReadToken, type SignerCheck } from '@holdback/core';
import { privateKeyToAccount } from 'viem/accounts';
import { describe, expect, it } from 'vitest';
import { readerOf, type ReadCheck } from './read-auth.js';

const domain = holdbackDomain(31337);
const key = (b: string) => `0x${b.repeat(32)}` as const;
const addr = (k: `0x${string}`) => privateKeyToAccount(k).address.toLowerCase() as Address;
const BUYER = key('21');
const SELLER = key('22');
const PRIMARY = key('23');
const FALLBACK = key('24');
const OUTSIDER = key('25');
const OP_A = '0x00000000000000000000000000000000000000a1' as Address;
const OP_B = '0x00000000000000000000000000000000000000b2' as Address;
const ID = `0x${'aa'.repeat(32)}` as const;

const check = (over: Partial<ReadCheck> = {}): ReadCheck => ({
  domain,
  operator: OP_A,
  now: '2026-11-01T10:00:00Z',
  commitmentId: ID,
  parties: { buyer: addr(BUYER), seller: addr(SELLER), adjudicator: addr(PRIMARY), fallbackAdjudicator: addr(FALLBACK), appealAdjudicator: addr(key('26')) },
  state: { escrowState: 'Offered', appealState: 'none' },
  ...over,
});

async function token(k: `0x${string}`, over: Partial<Omit<ReadToken, 'signature' | 'type'>> = {}): Promise<string> {
  const unsigned = { type: 'ReadToken' as const, viewer: addr(k), commitmentId: ID, nonce: key('0f'), expiresAt: '2026-11-01T10:05:00Z', ...over };
  return readTokenHeader({ ...unsigned, signature: await signMessage(k, domain, unsigned) } as ReadToken);
}

describe('read tokens (ADR-0024 §3)', () => {
  it('reads anonymously without a header', async () => {
    expect(await readerOf(undefined, check())).toEqual({ ok: true, reader: { kind: 'anonymous' } });
  });

  it('admits the buyer, the seller and the primary', async () => {
    for (const [k, kind] of [[BUYER, 'party'], [SELLER, 'party'], [PRIMARY, 'adjudicator']] as const) {
      const r = await readerOf(await token(k), check());
      expect(r.ok && r.reader.kind, kind).toBe(kind);
    }
  });

  it('refuses an outsider, and the fallback until it is involved', async () => {
    const out = await readerOf(await token(OUTSIDER), check());
    expect(!out.ok && out.problem.type).toBe('unauthorized');
    const early = await readerOf(await token(FALLBACK), check());
    expect(early.ok).toBe(false);
    const late = await readerOf(await token(FALLBACK), check({ state: { escrowState: 'FallbackJudging', appealState: 'none' } }));
    expect(late.ok && late.reader.kind).toBe('adjudicator');
  });

  it('error.read-token-audience: a token for one operator is refused at another', async () => {
    const t = await token(BUYER, { audience: OP_A });
    expect((await readerOf(t, check({ operator: OP_A }))).ok).toBe(true);
    const replay = await readerOf(t, check({ operator: OP_B }));
    expect(replay.ok).toBe(false);
    if (!replay.ok) expect(replay.problem.detail).toContain('not this one');
  });

  it('error.read-token-expired: refused at and after its expiry', async () => {
    const r = await readerOf(await token(BUYER), check({ now: '2026-11-01T10:05:00Z' }));
    expect(!r.ok && r.problem.detail).toContain('expired');
  });

  it('refuses a token for another commitment, a forged signature and a malformed header', async () => {
    expect((await readerOf(await token(BUYER, { commitmentId: `0x${'bb'.repeat(32)}` }), check())).ok).toBe(false);
    const forged = await token(OUTSIDER, { viewer: addr(BUYER) });
    const f = await readerOf(forged, check());
    expect(!f.ok && f.problem.detail).toContain('does not recover');
    expect((await readerOf('Bearer abc', check())).ok).toBe(false);
  });
});

describe('a read token signed by a contract (schema v0.28)', () => {
  const VAULT = '0x00000000000000000000000000000000000c0de1' as Address;
  const AGENT = key('31');
  const long = `0x${'ab'.repeat(900)}` as const;
  const header = (over: Partial<ReadToken> = {}) => readTokenHeader({ type: 'ReadToken', viewer: VAULT, commitmentId: ID, nonce: key('0f'), expiresAt: '2026-11-01T10:05:00Z', signature: long, ...over } as ReadToken);
  const asking = (answer: boolean | Error = true) => {
    const asked: Address[] = [];
    const contractCheck: SignerCheck = async (_digest, _signature, signer) => {
      asked.push(signer);
      if (answer instanceof Error) throw answer;
      return answer;
    };
    return { asked, contractCheck };
  };
  const vaultBuys = (over: Partial<ReadCheck> = {}) => check({ parties: { ...check().parties, buyer: VAULT }, ...over });

  it('admits a buyer or a seller that is a contract, when the contract accepts the signature', async () => {
    const a = asking();
    const r = await readerOf(header(), vaultBuys({ contractCheck: a.contractCheck }));
    expect(r.ok && r.reader).toMatchObject({ kind: 'party', viewer: VAULT });
    const s = await readerOf(header(), check({ parties: { ...check().parties, seller: VAULT }, contractCheck: a.contractCheck }));
    expect(s.ok && s.reader.kind).toBe('party');
    expect(a.asked).toEqual([VAULT, VAULT]);
  });

  it('attack.strangers-contract-says-yes: a contract that is no party is refused before it is asked', async () => {
    const a = asking();
    const r = await readerOf(header({ viewer: '0x00000000000000000000000000000000000bad01' }), vaultBuys({ contractCheck: a.contractCheck }));
    expect(!r.ok && r.problem).toMatchObject({ type: 'unauthorized', detail: expect.stringContaining('not a party') });
    expect(a.asked).toEqual([]);
  });

  it('attack.free-chain-calls: nothing is asked of the chain for another deal, another operator or an expired token', async () => {
    const a = asking();
    const c = vaultBuys({ contractCheck: a.contractCheck });
    for (const h of [header({ commitmentId: `0x${'bb'.repeat(32)}` }), header({ audience: OP_B }), header({ expiresAt: '2026-11-01T09:59:00Z' })]) expect((await readerOf(h, c)).ok).toBe(false);
    expect(a.asked).toEqual([]);
  });

  it('refuses when the contract says no, when nothing can ask it, and when the chain does not answer', async () => {
    expect((await readerOf(header(), vaultBuys({ contractCheck: asking(false).contractCheck }))).ok).toBe(false);
    expect((await readerOf(header(), vaultBuys())).ok).toBe(false);
    await expect(readerOf(header(), vaultBuys({ contractCheck: asking(new Error('no answer')).contractCheck }))).rejects.toThrow('no answer');
  });

  it('never asks a contract for an adjudicator, and never for a key that signed itself', async () => {
    const a = asking();
    const judge = await readerOf(header(), check({ parties: { ...check().parties, adjudicator: VAULT }, contractCheck: a.contractCheck }));
    expect(judge.ok).toBe(false);
    expect((await readerOf(await token(BUYER), check({ contractCheck: asking(false).contractCheck }))).ok).toBe(true);
    expect((await readerOf(await token(PRIMARY), check({ contractCheck: a.contractCheck }))).ok).toBe(true);
    expect(a.asked).toEqual([]);
  });

  it('attack.agents-own-key: the key behind a contract cannot read as itself', async () => {
    expect((await readerOf(await token(AGENT), vaultBuys({ contractCheck: asking().contractCheck }))).ok).toBe(false);
  });

  it('refuses a signature above 2,048 bytes before it asks', async () => {
    const a = asking();
    const r = await readerOf(header({ signature: `0x${'ab'.repeat(2049)}` }), vaultBuys({ contractCheck: a.contractCheck }));
    expect(!r.ok && r.problem.type).toBe('unauthorized');
    expect((await readerOf(header({ signature: `0x${'ab'.repeat(2048)}` }), vaultBuys({ contractCheck: a.contractCheck }))).ok).toBe(true);
    expect(a.asked).toHaveLength(1);
  });
});
