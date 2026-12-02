import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { loadKeys, makeKeys } from './buyer-signer.ts';
import { SEPOLIA } from './deployments.ts';
import { checkServedSettlement, configuredDomain, jcs, knownPins, LOCAL_CHAIN_ID, pinOf, Refusal, SIMCHAIN_DOMAIN } from './verify.ts';

// R17 item 6 (T-655): the clients take their settlement pins from the code, not from the environment or one operator.
type J = any; // eslint-disable-line @typescript-eslint/no-explicit-any
const ATTACKER = `0x${'a7'.repeat(20)}`;
const sepolia = SEPOLIA!;
const servers: Server[] = [];
const stores: string[] = [];

afterEach(() => vi.unstubAllEnvs());
afterAll(async () => {
  for (const s of servers) await new Promise((r) => s.close(r));
  for (const d of stores) rmSync(d, { recursive: true, force: true });
});

async function operator(discovery: J | null): Promise<string> {
  const server = createServer((req, res) => {
    if (discovery === null || req.url !== '/.well-known/holdback.json') return void res.writeHead(503, { 'content-type': 'application/json' }).end('{"type":"down"}');
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(discovery));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  servers.push(server);
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}
const store = () => {
  const d = mkdtempSync(join(tmpdir(), 'client-pins-'));
  stores.push(d);
  return d;
};
const sepoliaDomain = () => pinOf(sepolia).domain;

describe('attack.env-pin-live-chain: an environment pin cannot add or change a live chain deployment', () => {
  it('refuses HOLDBACK_DEPLOYMENT on Sepolia with an attacker\'s rules contract and collector', () => {
    vi.stubEnv('HOLDBACK_DEPLOYMENT', JSON.stringify({ ...sepolia, rules: ATTACKER, erc3009Collector: ATTACKER }));
    expect(() => knownPins()).toThrow(Refusal);
    expect(() => knownPins()).toThrow(/local chain \(31337\) only/);
  });
  it('refuses HOLDBACK_DEPLOYMENT on another live chain', () => {
    vi.stubEnv('HOLDBACK_DEPLOYMENT', JSON.stringify({ ...sepolia, chainId: 8453 }));
    expect(() => knownPins()).toThrow(Refusal);
  });
  it('refuses a local chain ID written as a string or hex, which would leave the chain out of the signed domain', () => {
    for (const chainId of ['31337', '0x7a69']) {
      vi.stubEnv('HOLDBACK_DEPLOYMENT', JSON.stringify({ ...sepolia, chainId, rules: ATTACKER }));
      expect(() => knownPins(), chainId).toThrow(Refusal);
    }
  });
  it('marks an earlier deployment a read-only check accepts as unpinned', () => {
    vi.stubEnv('HOLDBACK_DEPLOYMENT', JSON.stringify({ ...sepolia, rules: ATTACKER }));
    expect(knownPins({ readOnly: true }).find((p) => p.domain.verifyingContract === ATTACKER)?.unpinned).toBe(true);
  });
  it('refuses HOLDBACK_CHAIN_ID naming a live chain, so the SimChain pin cannot take a live domain', () => {
    vi.stubEnv('HOLDBACK_CHAIN_ID', String(sepolia.chainId));
    vi.stubEnv('HOLDBACK_VERIFYING_CONTRACT', sepolia.rules);
    expect(() => knownPins()).toThrow(Refusal);
    expect(() => configuredDomain()).toThrow(/HOLDBACK_CHAIN_ID/);
  });
  it('accepts the built-in Sepolia deployment from the environment once, and a local deployment as before', () => {
    vi.stubEnv('HOLDBACK_DEPLOYMENT', JSON.stringify(sepolia));
    expect(knownPins().filter((p) => p.domain.chainId === sepolia.chainId)).toHaveLength(1);
    vi.stubEnv('HOLDBACK_DEPLOYMENT', JSON.stringify({ ...sepolia, chainId: LOCAL_CHAIN_ID, rules: ATTACKER }));
    expect(knownPins().some((p) => p.domain.chainId === LOCAL_CHAIN_ID && p.domain.verifyingContract === ATTACKER)).toBe(true);
    vi.stubEnv('HOLDBACK_CHAIN_ID', String(LOCAL_CHAIN_ID));
    vi.stubEnv('HOLDBACK_VERIFYING_CONTRACT', ATTACKER);
    expect(configuredDomain()).toEqual({ ...SIMCHAIN_DOMAIN, verifyingContract: ATTACKER });
  });
  it('lets a read-only check name an earlier Sepolia deployment, and never another chain', () => {
    vi.stubEnv('HOLDBACK_DEPLOYMENT', JSON.stringify({ ...sepolia, rules: ATTACKER }));
    expect(knownPins({ readOnly: true }).some((p) => p.domain.verifyingContract === ATTACKER)).toBe(true);
    vi.stubEnv('HOLDBACK_DEPLOYMENT', JSON.stringify({ ...sepolia, chainId: 1 }));
    expect(() => knownPins({ readOnly: true })).toThrow(Refusal);
  });
});

describe('attack.simchain-pin-live-settlement: the SimChain pin holds only where the operators report SimChain', () => {
  const sim = knownPins()[0]!;
  it('refuses the SimChain pin when the operators report a live chain, or report no settlement', () => {
    expect(() => checkServedSettlement(sim, { kind: 'chain', chainId: String(sepolia.chainId) })).toThrow(Refusal);
    expect(() => checkServedSettlement(sim, undefined)).toThrow(Refusal);
    expect(() => checkServedSettlement(sim, { kind: 'sim' })).not.toThrow();
    expect(() => checkServedSettlement(sim, { kind: 'chain', chainId: String(LOCAL_CHAIN_ID) })).not.toThrow();
  });
  it('refuses a chain pin when the operators report SimChain or another chain', () => {
    const live = pinOf(sepolia);
    expect(() => checkServedSettlement(live, { kind: 'sim' })).toThrow(Refusal);
    expect(() => checkServedSettlement(live, { kind: 'chain', chainId: '8453' })).toThrow(Refusal);
    expect(() => checkServedSettlement(live, { kind: 'chain', chainId: String(sepolia.chainId) })).not.toThrow();
  });
  it('the buyer tool refuses operators that serve the SimChain domain and report Sepolia settlement', async () => {
    const discovery = { domain: SIMCHAIN_DOMAIN, settlement: { kind: 'chain', chainId: String(sepolia.chainId) }, demo: { token: { id: 'tUSD' } } };
    const signer = await makeKeys(store(), { operators: [await operator(discovery), await operator(discovery)], log: () => {} });
    await expect(signer.token()).rejects.toThrow(/SimChain/);
  });
});

describe('attack.domain-read-one-operator: the buyer tool reads the settlement domain from both operators', () => {
  it('refuses when one operator is down and the other alone names the domain', async () => {
    const discovery = { domain: sepoliaDomain(), settlement: { kind: 'chain', chainId: String(sepolia.chainId) }, demo: { token: { id: pinOf(sepolia).token.id } } };
    const signer = await makeKeys(store(), { operators: [await operator(discovery), await operator(null)], log: () => {} });
    await expect(signer.token()).rejects.toThrow(/1 of 2 operators answered/);
  });
  it('after funding, one operator is enough only for the domain the key agreed on with both', async () => {
    const dir = store();
    const live = { domain: sepoliaDomain(), settlement: { kind: 'chain', chainId: String(sepolia.chainId) }, demo: { token: { id: pinOf(sepolia).token.id } } };
    const signer = await makeKeys(dir, { operators: [await operator(live), await operator(live)], log: () => {} });
    await signer.token();
    const file = join(dir, `${signer.address}.json`);
    const saved = JSON.parse(readFileSync(file, 'utf8')) as J;
    expect(saved.domain).toBe(jcs(sepoliaDomain()));
    writeFileSync(file, JSON.stringify({ ...saved, funding: { commitmentId: `0x${'ab'.repeat(32)}`, nonces: {}, files: [] } }));
    const sim = { domain: SIMCHAIN_DOMAIN, settlement: { kind: 'sim' }, demo: { token: { id: 'tUSD' } } };
    const lied = await loadKeys(dir, signer.address, { operators: [await operator(sim), await operator(null)], log: () => {} });
    await expect(lied.token()).rejects.toThrow(/this key agreed on/);
    const kept = await loadKeys(dir, signer.address, { operators: [await operator(live), await operator(null)], log: () => {} });
    await expect(kept.token()).rejects.toThrow(/^GET \/\.well-known\/holdback\.json: down/); // past the domain read; the token read still asks both
  });
  it('accepts the domain when both operators answer and agree', async () => {
    const discovery = { domain: sepoliaDomain(), settlement: { kind: 'chain', chainId: String(sepolia.chainId) }, demo: { token: { id: pinOf(sepolia).token.id } } };
    const signer = await makeKeys(store(), { operators: [await operator(discovery), await operator(discovery)], log: () => {} });
    await expect(signer.token()).resolves.toMatchObject({ id: pinOf(sepolia).token.id });
  });
});
