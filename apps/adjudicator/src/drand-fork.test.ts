import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { createServer as createNetServer, type AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import {
  beaconRoundFor,
  beaconRoundAt,
  commitmentId,
  DRAND_QUICKNET,
  DRAND_QUICKNET_CHAIN_HASH,
  holdbackDomain,
  plusSeconds,
  rulebookHash,
  signMessage,
  signTerms,
  wholeSecond,
  type AdjudicatorRegistration,
  type Address,
  type Club,
  type Commitment,
  type CommitmentTerms,
  type Decision,
  type Delivery,
  type Hex32,
  type Judgment,
  type Mandate,
  type Rulebook,
  type TokenAmount,
  type UnsignedMessage,
} from '@holdback/core';
import { encodePublicKey, encryptionKeyPairFromSecretKey, seal, keysForDelivery } from '@holdback/core/crypto';
import { anvilAvailable } from '@holdback/settlement/evm';
import { EvmSettlement, LIVE_ABIS, LiveChain, rebindToken, type DeploymentFile } from '@holdback/settlement/live';
import { SIM_RULEBOOK, type Genesis } from '@holdback/settlement/sim';
import { createPublicClient, decodeFunctionData, http, keccak256, sha256, stringToBytes, type Hex } from 'viem';
import { privateKeyToAccount, sign } from 'viem/accounts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DRAND_RELAYS, drandQuicknet } from './drand.js';
import { policyHashOf } from './policy.js';
import type { FakeScript } from '@holdback/judgment';
import type { RandomnessSource } from './randomness.js';
import { placeholderRegistry, testAdjudicator, type TestAdjudicator } from './test-adjudicator.js';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const forkRpc = process.env['SEPOLIA_FORK_RPC'];
const deploymentFile = `${root}contracts/deployments/sepolia.json`;
const forkReady = anvilAvailable() && !!forkRpc && existsSync(deploymentFile);
const RELAYER = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d';
const EXAMPLE = JSON.parse(readFileSync(`${root}spec/examples/commitment.example.json`, 'utf8')) as Commitment;
const CSV = readFileSync(`${root}fixtures/data/dataset-cleaning/customers.clean.csv`, 'utf8');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const FORK_BEHIND = 8n;
async function rpcCall(url: string, method: string, params: unknown[]): Promise<unknown> {
  const r = (await (await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) })).json()) as { result?: unknown; error?: { message?: string } };
  if (r.error || r.result === undefined) throw new Error(`${method} at the fork RPC: ${r.error?.message ?? 'no result'}`);
  return r.result;
}
const actor = (name: string) => {
  const key = keccak256(stringToBytes(`holdback/t-217-fork/${name}`));
  return { name, key, address: privateKeyToAccount(key).address.toLowerCase() as Address, enc: encryptionKeyPairFromSecretKey(Uint8Array.from(Buffer.from(keccak256(stringToBytes(`enc/${name}`)).slice(2), 'hex'))) };
};

async function estimateShim(upstream: string): Promise<{ url: string; close(): Promise<void> }> {
  type Rpc = { id: number; method: string; params?: unknown[] };
  const forward = (body: unknown) => fetch(upstream, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).then((r) => r.json() as Promise<{ result?: unknown; error?: { message?: string } }>);
  const one = async (r: Rpc) => {
    const answer = await forward(r);
    if (r.method !== 'eth_estimateGas' || !/gas floor exceeds the gas limit/.test(answer.error?.message ?? '')) return answer;
    const call = await forward({ ...r, method: 'eth_call', params: [r.params?.[0], 'latest'] });
    return call.error ? { jsonrpc: '2.0', id: r.id, error: call.error } : { jsonrpc: '2.0', id: r.id, result: '0xf4240' };
  };
  const server: Server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Rpc | Rpc[];
    const out = Array.isArray(body) ? await Promise.all(body.map(one)) : await one(body);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(out));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, close: () => new Promise((resolve) => server.close(() => resolve())) };
}

async function until<T>(what: string, f: () => Promise<T | undefined>, ms = 120_000): Promise<T> {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(1000)) {
    const v = await f();
    if (v !== undefined) return v;
  }
  throw new Error(`${what} did not happen within ${ms / 1000} s`);
}

describe.skipIf(!forkReady)(`drand quicknet decisions on a Sepolia fork (T-217)${forkReady ? '' : ' (SKIPPED: needs SEPOLIA_FORK_RPC, anvil and contracts/deployments/sepolia.json)'}`, () => {
  let anvil: ChildProcess;
  let rpc: string;
  let shim: Awaited<ReturnType<typeof estimateShim>> | undefined;
  let forkBlock: bigint;
  const deployment = forkReady ? (JSON.parse(readFileSync(deploymentFile, 'utf8')) as DeploymentFile) : (undefined as never);

  beforeAll(async () => {
    const port = await new Promise<number>((resolve) => {
      const s = createNetServer().listen(0, '127.0.0.1', () => {
        const p = (s.address() as AddressInfo).port;
        s.close(() => resolve(p));
      });
    });
    const head = (await rpcCall(forkRpc!, 'eth_blockNumber', [])) as string;
    const pinned = BigInt(head) - FORK_BEHIND;
    anvil = spawn('anvil', ['--fork-url', forkRpc!, '--fork-block-number', String(pinned), '--hardfork', 'prague', '--prune-history', '100', '--host', '127.0.0.1', '--port', String(port), '--block-time', '1', '--silent'], { stdio: ['ignore', 'ignore', 'pipe'] });
    let anvilError = '';
    anvil.stderr?.on('data', (d) => (anvilError += String(d)));
    rpc = `http://127.0.0.1:${port}`;
    const call = (method: string, params: unknown[]) => fetch(rpc, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) }).then((r) => r.json() as Promise<{ result?: unknown }>);
    let up = false;
    for (let i = 0; i < 400 && !up; i++) up = !!(await call('eth_chainId', []).catch(() => ({ result: undefined }))).result || (await sleep(200), false);
    if (!up) throw new Error(`anvil did not fork ${forkRpc} within 80 s${anvilError ? `: ${anvilError.trim().slice(-300)}` : ''}`);
    await call('anvil_setTime', [Math.floor(Date.now() / 1000)]);
    forkBlock = BigInt((await call('eth_blockNumber', [])).result as string);
    await call('anvil_setBalance', [privateKeyToAccount(RELAYER).address, '0x8ac7230489e80000']);
    shim = await estimateShim(rpc);
  }, 90_000);
  afterAll(async () => {
    await shim?.close();
    anvil?.kill();
  });

  it('the fallback escalates and the appeal adjudicator decides the escalation from live quicknet rounds; the contract accepts both, and a bad proof never reaches it', async () => {
    const chain = new LiveChain({ deployment, rpcUrls: [shim!.url], relayerKey: RELAYER, pollMs: 300, rebroadcastMs: 20_000, mintBatchMs: 300 });
    await chain.verify();
    await chain.topUpLanes(10n ** 17n, 10n ** 18n);
    const token = deployment.token.address.toLowerCase();
    const amount = (v: bigint) => ({ token, amount: v.toString() }) as TokenAmount;
    const domain = holdbackDomain(deployment.chainId, deployment.rules.toLowerCase() as Address);
    const [buyer, seller, primary, fallback, appeal] = ['buyer', 'seller', 'primary', 'fallback', 'appeal'].map(actor) as [ReturnType<typeof actor>, ReturnType<typeof actor>, ReturnType<typeof actor>, ReturnType<typeof actor>, ReturnType<typeof actor>];

    const rulebook: Rulebook = { ...rebindToken(SIM_RULEBOOK, 'tUSD', token), disclosureMin: 'public', minWindowsSec: { judge: 10, fallback: 60, appealWindow: 60, appealDecide: 60 }, appealFee: amount(0n), randomness: { source: 'drand-quicknet', chainHash: DRAND_QUICKNET_CHAIN_HASH } };
    const club: Club = { id: 't-217-fork', name: 'T-217 fork club', operator: primary.address, rulebook, rulebookHash: rulebookHash(rulebook) };
    const start = wholeSecond(Date.now());
    const mandates: Mandate[] = [];
    for (const who of [buyer, seller]) {
      const principal = actor(`${who.name}-principal`);
      const big = amount(10n ** 15n);
      const body = { principal: principal.address, agent: who.address, clubId: club.id, scope: { roles: ['buyer', 'seller'], maxPerCommitment: big, maxDaily: big, expiresAt: plusSeconds(start, 86_400) }, nonce: keccak256(stringToBytes(`mandate/${who.name}/${start}`)), issuedAt: start } as Omit<Mandate, 'signature'>;
      mandates.push({ ...body, signature: await signMessage(principal.key, domain, { ...body, type: 'Mandate' } as UnsignedMessage) } as Mandate);
    }
    const genesis: Genesis = { start, simSeed: keccak256(stringToBytes('t-217-fork')), chainId: deployment.chainId, token, clubs: [club], mandates, members: [], balances: {} };
    const evm = await EvmSettlement.restore(chain, genesis);

    const price = 5_000_000n;
    const fee = 1_000_000n;
    await chain.mint(buyer.address, 100n * price);

    const blobs = new Map<string, Uint8Array>();
    const records = new Map<string, Judgment>();
    const registrations = new Map<string, AdjudicatorRegistration>();
    const relayRequests = new Map<string, string[]>();
    const counted = (who: string, over?: RandomnessSource): RandomnessSource => {
      relayRequests.set(who, []);
      return over ?? drandQuicknet({ fetch: (input, init) => (relayRequests.get(who)!.push(String(input)), fetch(input, init)), log: (l) => console.log(`${who}: ${l}`) });
    };
    const registry = placeholderRegistry();
    const service = (a: ReturnType<typeof actor>, drand: RandomnessSource, judges?: FakeScript): TestAdjudicator => {
      const adj = testAdjudicator({
        name: a.name,
        label: `t217-${a.name}`,
        signingKey: a.key,
        encryptionSecretKey: a.enc.secretKey,
        chain: evm,
        store: { ciphertext: async (uri) => blobs.get(uri)!, publishRecord: async (r) => (records.set(r.recordHash, r), `mem://records/${r.recordHash}`) },
        registration: async (address) => registrations.get(address.toLowerCase()) ?? null,
        domain,
        fee: amount(fee),
        registry,
        trustedAdjudicators: [primary.address, fallback.address, appeal.address],
        drand,
        ...(judges ? { judges } : {}),
      });
      registrations.set(adj.address, { ...adj.registration(), pool: {} as never, poolTermsHash: `0x${'00'.repeat(32)}`, status: 'active' });
      return adj;
    };
    const p = service(primary, counted('primary'));
    const f = service(fallback, counted('fallback'), { 'gpt-a': 'timeout', 'gpt-b': 'timeout', 'qwen-a': 'timeout', 'qwen-b': 'timeout' });
    const a = service(appeal, counted('appeal'));
    const decided = async (adj: TestAdjudicator, role: 'fallback' | 'appeal') => {
      let last: Awaited<ReturnType<TestAdjudicator['runOnce']>> | undefined;
      await until(`the ${role} decision`, async () => ((last = await adj.runOnce()).decided.some((d) => d.role === role) ? true : undefined)).catch((e: Error) => {
        throw new Error(`${e.message}; the last pass refused: ${JSON.stringify(last?.refused.map((r) => r.problem.detail.slice(0, 300)))}`);
      });
    };

    const now = wholeSecond(Date.now());
    const terms: CommitmentTerms = {
      schemaVersion: '0.9',
      clubId: club.id,
      rulebookHash: club.rulebookHash,
      buyer: buyer.address,
      seller: seller.address,
      buyerPaymentAddress: buyer.address,
      sellerPayoutAddress: seller.address,
      deliverable: EXAMPLE.deliverable,
      acceptance: EXAMPLE.acceptance,
      price: amount(price),
      adjudication: { adjudicator: primary.address, fallbackAdjudicator: fallback.address, appealAdjudicator: appeal.address, policyId: p.service.policy.id, fee: amount(fee), registryHash: registry.hash, policyHash: policyHashOf(p.service.policy) },
      timing: { offerExpiresAt: plusSeconds(now, 60), fundBy: plusSeconds(now, 70), deliverBy: plusSeconds(now, 80), judgeBy: plusSeconds(now, 90), fallbackBy: plusSeconds(now, 600), appealWindowSec: 0, appealDecideSec: 300, rejectGraceSec: 0, maxSubmissions: 1 },
      settlement: { mode: 'guaranteed_on_decision', token, release: 'on_decision_and_key' },
      remedy: { onReject: 'full_refund' },
      disclosure: { level: 'public' },
      buyerEncryptionPublicKey: encodePublicKey(buyer.enc.publicKey),
      nonce: keccak256(stringToBytes(`t-217-fork/terms/${now}`)),
      createdAt: now,
    } as CommitmentTerms;
    const id = commitmentId(terms);
    const must = (r: { ok: boolean; problem?: { detail: string } }) => {
      if (!r.ok) throw new Error(r.problem?.detail);
    };
    const signed = async <T extends UnsignedMessage>(who: ReturnType<typeof actor>, m: T) => ({ ...m, signature: await signMessage(who.key, domain, m) });
    must(await evm.submit({ kind: 'offer', commitment: { ...terms, id, signatures: { seller: await signTerms(seller.key, domain, terms) } } }));
    expect(evm.escrowState(id)?.beaconSource).toBe('drand-quicknet');
    expect((await p.runOnce()).accepted).toEqual([id]);
    const agree = await signed(buyer, { type: 'Agree', commitmentId: id, buyer: buyer.address, nonce: keccak256(stringToBytes(`agree/${id}`)), expiresAt: terms.timing.offerExpiresAt } as const);
    const fa = await evm.fundingAuthorization(terms);
    const funding = { type: 'FundingAuthorization' as const, scheme: 'erc3009' as const, commitmentId: id, from: buyer.address, value: fa.value.toString(), token, validAfter: fa.validAfter, validBefore: fa.validBefore, nonce: fa.nonce, expiresAt: terms.timing.fundBy, signature: await sign({ hash: fa.digest, privateKey: buyer.key, to: 'hex' }) };
    must(await evm.submit({ kind: 'agree_and_fund', agree, funding }, { idempotencyKey: `fund/${id}` }));
    const sealed = await seal(new TextEncoder().encode(CSV));
    const uri = `mem://ciphertext/${sealed.ciphertextSha256}`;
    blobs.set(uri, sealed.ciphertext);
    const recipients = [primary, fallback, appeal, buyer].map((x) => ({ recipient: x.address, publicKey: x.enc.publicKey }));
    const body: Omit<Delivery, 'signature'> = { commitmentId: id, attempt: 1, ciphertext: { uri, sha256: sealed.ciphertextSha256, bytes: sealed.ciphertext.length, cipher: 'aes-256-gcm' }, plaintextSha256: sealed.plaintextSha256, plaintextMime: 'text/csv', ...keysForDelivery(sealed.key, { id, buyer: buyer.address, buyerEncryptionPublicKey: buyer.enc.publicKey }, recipients.slice(0, 3)), submittedAt: evm.now() };
    must(await evm.submit({ kind: 'deliver', delivery: (await signed(seller, { ...body, type: 'Delivery' as const })) as unknown as Delivery }, { idempotencyKey: `deliver/${id}` }));
    expect(evm.escrowState(id)?.kind).toBe('Delivered');

    const margin = evm.beaconMarginSec;
    const fallbackRound = beaconRoundFor(evm.escrowState(id)!, 'fallback', margin)!;
    expect(fallbackRound).toBe(beaconRoundAt(DRAND_QUICKNET, Date.parse(terms.timing.judgeBy) / 1000 - 1 + margin) + 1);
    await decided(f, 'fallback');
    const escalated = evm.escrowState(id);
    expect(escalated?.kind).toBe('Escalated');
    expect(escalated?.kind === 'Escalated' ? escalated.escalation.by : undefined).toBe('fallback');
    const asked = (who: string, round: number) => {
      const urls = relayRequests.get(who)!;
      expect(urls.length).toBeGreaterThanOrEqual(1);
      expect(urls.length).toBeLessThanOrEqual(DRAND_RELAYS.length);
      for (const u of urls) expect(u).toMatch(new RegExp(`/${DRAND_QUICKNET_CHAIN_HASH.slice(2)}/public/${round}$`));
      console.log(`${who} decision: round ${round}, ${urls.length} relay request(s): ${urls.join(', ')}`);
    };
    asked('fallback', fallbackRound);

    const appealRound = beaconRoundFor(escalated!, 'appeal', margin)!;
    expect(appealRound).toBeGreaterThan(fallbackRound);
    const honest = drandQuicknet({});
    const lying: RandomnessSource = {
      kind: 'drand-quicknet',
      clock: DRAND_QUICKNET,
      async value(round) {
        const real = await honest.value(round);
        if (!real?.signature) return null;
        const signature = `${real.signature.slice(0, 40)}${real.signature[40] === '0' ? '1' : '0'}${real.signature.slice(41)}` as Hex;
        return { value: sha256(signature) as Hex32, signature };
      },
    };
    const liar = service(appeal, counted('liar', lying));
    const fork = createPublicClient({ transport: http(rpc) });
    const head = () => fork.getBlockNumber({ cacheTime: 0 });
    const before = await head();
    const refused = await until('the bad proof refused', async () => (await liar.runOnce()).refused.find((r) => /does not prove drand quicknet round/.test(r.problem.detail)));
    expect(refused.problem.type).toBe('seed_mismatch');
    let sent = 0;
    const refusedAt = await head();
    await until('two more blocks', async () => ((await head()) >= refusedAt + 2n ? true : undefined), 30_000);
    const latest = await head();
    expect(latest).toBeGreaterThan(before);
    for (let b = before + 1n; b <= latest; b++) sent += (await fork.getBlock({ blockNumber: b })).transactions.length;
    expect(sent).toBe(0);
    registrations.set(a.address, { ...a.registration(), pool: {} as never, poolTermsHash: `0x${'00'.repeat(32)}`, status: 'active' });

    await decided(a, 'appeal');
    const after = evm.escrowState(id);
    expect(after?.kind).toBe('Released');
    const final = after?.kind === 'Released' && after.via.kind === 'escalation' ? after.via.decision : (undefined as never as Decision);
    expect(final).toMatchObject({ role: 'appeal', outcome: 'accept' });
    expect(final.beacon).toMatchObject({ source: 'drand-quicknet', round: appealRound });
    expect(final.beacon!.value).toBe(sha256(final.beacon!.signature!));
    asked('appeal', appealRound);

    const calls: string[] = [];
    for (let b = forkBlock + 1n, end = await head(); b <= end; b++) {
      for (const t of (await fork.getBlock({ blockNumber: b, includeTransactions: true })).transactions) {
        if (t.to?.toLowerCase() !== deployment.rules.toLowerCase()) continue;
        const r = await fork.getTransactionReceipt({ hash: t.hash });
        calls.push(`${decodeFunctionData({ abi: LIVE_ABIS.rules, data: t.input }).functionName} ${r.gasUsed} gas ${r.status}`);
      }
    }
    console.log(`rules contract calls on the fork: ${calls.join('; ')}`);
    expect(calls.filter((c) => c.startsWith('decide ')).map((c) => c.endsWith('success'))).toEqual([true, true]);
  }, 600_000);
});
