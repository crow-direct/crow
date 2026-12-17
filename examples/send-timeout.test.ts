import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { encodeFunctionData, type Hex } from 'viem';
import { foundry } from 'viem/chains';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ANVIL_SKIP, anvilReady, root } from './e2e-world.ts';
import { dealOfTerms, parseArgs, planTimeout, sendTimeout, type OnChain } from './send-timeout.ts';
import { jcsHash, Refusal } from './verify.ts';

type J = any; // eslint-disable-line @typescript-eslint/no-explicit-any
const here = (f: string) => fileURLToPath(new URL(f, import.meta.url));
const lc = (a: string) => a.toLowerCase();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const secs = (iso: string) => BigInt(Date.parse(iso) / 1000);
const without = (o: J, ...keys: string[]): J => Object.fromEntries(Object.entries(o).filter(([k]) => !keys.includes(k)));

const ASSET = '0x5029787d7e141f2d51788035cc23903652d196b6';

const TERMS: J = {
  schemaVersion: '0.9',
  clubId: 'evm-club',
  rulebookHash: `0x${'11'.repeat(32)}`,
  buyer: '0x1111111111111111111111111111111111111111',
  seller: '0x2222222222222222222222222222222222222222',
  buyerPaymentAddress: '0x7777777777777777777777777777777777777777',
  sellerPayoutAddress: '0x8888888888888888888888888888888888888888',
  deliverable: { kind: 'dataset', description: 'A test deal', format: 'text/csv' },
  acceptance: { deterministicChecks: [], rubric: { criteria: [], passThreshold: 0 } },
  price: { token: ASSET, amount: '2000000' },
  adjudication: {
    adjudicator: '0x3333333333333333333333333333333333333333',
    fallbackAdjudicator: '0x4444444444444444444444444444444444444444',
    appealAdjudicator: '0x5555555555555555555555555555555555555555',
    policyId: 'test/p1',
    fee: { token: ASSET, amount: '10000' },
    registryHash: `0x${'22'.repeat(32)}`,
    policyHash: `0x${'33'.repeat(32)}`,
  },
  timing: { offerExpiresAt: '2026-11-12T10:15:00Z', fundBy: '2026-11-12T10:30:00Z', deliverBy: '2026-11-12T11:00:00Z', judgeBy: '2026-11-12T11:10:00Z', fallbackBy: '2026-11-12T11:20:00Z', appealWindowSec: 0, appealDecideSec: 600, rejectGraceSec: 0, maxSubmissions: 1 },
  settlement: { mode: 'guaranteed_on_decision', token: ASSET, release: 'on_decision_and_key' },
  remedy: { onReject: 'full_refund' },
  disclosure: { level: 'public' },
  buyerEncryptionPublicKey: 'buyer-x25519-public-key',
  nonce: `0x${'44'.repeat(32)}`,
  createdAt: '2026-11-12T10:00:00Z',
};

describe('parseArgs: the command line', () => {
  it('takes the terms and the deployment, an optional RPC, and sends unless --dry-run', () => {
    expect(parseArgs(['--terms', 't.json', '--deployment', 'd.json'])).toEqual({ terms: 't.json', deployment: 'd.json', rpc: null, dryRun: false });
    expect(parseArgs(['--dry-run', '--rpc', 'http://127.0.0.1:8545', '--deployment', 'd.json', '--terms', 't.json'])).toEqual({ terms: 't.json', deployment: 'd.json', rpc: 'http://127.0.0.1:8545', dryRun: true });
  });
  it('refuses an option it does not know, so a mistyped --dry-run never sends; a missing value; a repeat; a missing file', () => {
    expect(parseArgs(['--terms', 't.json', '--deployment', 'd.json', '--dryrun'])).toEqual({ error: 'send-timeout does not take --dryrun' });
    expect(parseArgs(['--terms', '--deployment', 'd.json'])).toEqual({ error: '--terms needs a value' });
    expect(parseArgs(['--terms', 'a', '--terms', 'b', '--deployment', 'd.json'])).toEqual({ error: '--terms is given twice' });
    expect(parseArgs(['--deployment', 'd.json'])).toEqual({ error: 'send-timeout needs --terms <file>' });
    expect(parseArgs(['--terms', 't.json'])).toEqual({ error: 'send-timeout needs --deployment <file>' });
  });
});

describe('dealOfTerms: the terms must hash to their own commitment ID', () => {
  const id = dealOfTerms(TERMS).id;
  it('takes terms with no id, or with the id they hash to, in either case', () => {
    expect(dealOfTerms({ ...TERMS, id, signatures: { seller: '0x00' } }).id).toBe(id);
    expect(dealOfTerms({ ...TERMS, id: id.toUpperCase().replace('0X', '0x') }).id).toBe(id);
  });
  it('refuses terms whose id is another commitment ID, and terms one signed field away from it', () => {
    expect(() => dealOfTerms({ ...TERMS, id: `0x${'ab'.repeat(32)}` })).toThrow(`refusing: the terms name the commitment ID 0x${'ab'.repeat(32)}, but they hash to ${id}`);
    expect(() => dealOfTerms({ ...TERMS, id, price: { ...TERMS.price, amount: '2000001' } })).toThrow(Refusal);
    expect(() => dealOfTerms({ ...TERMS, id, timing: { ...TERMS.timing, deliverBy: '2026-11-12T11:00:01Z' } })).toThrow(/but they hash to/);
  });
  it('binds the two money addresses: moving either one names another commitment ID (ADR-0033)', () => {
    const id = dealOfTerms(TERMS).id;
    expect(dealOfTerms({ ...TERMS, buyerPaymentAddress: TERMS.buyer }).id).not.toBe(id);
    expect(dealOfTerms({ ...TERMS, sellerPayoutAddress: TERMS.seller }).id).not.toBe(id);
    expect(dealOfTerms(TERMS).tuple).toMatchObject({ buyerPaymentAddress: '0x7777777777777777777777777777777777777777', sellerPayoutAddress: '0x8888888888888888888888888888888888888888' });
  });
  it('gives the private wire form the same ID and the same tuple as the public form, from privateTerms\' hashes (ADR-0024)', () => {
    const { deliverable, acceptance, ...rest } = TERMS;
    const sealed = { ...rest, privateTerms: { deliverable: { hash: jcsHash(deliverable), ciphertext: 'x' }, acceptance: { hash: jcsHash(acceptance), ciphertext: 'y' } } };
    const a = dealOfTerms(TERMS);
    const b = dealOfTerms({ ...sealed, id });
    expect(b.id).toBe(a.id);
    expect(b.tuple).toEqual(a.tuple);
  });
  it('refuses an outsider\'s projection, a key file, terms missing a field, and a settlement the contracts do not run', () => {
    expect(() => dealOfTerms(without(TERMS, 'deliverable', 'acceptance'))).toThrow(/neither the deliverable and acceptance bodies nor privateTerms/);
    expect(() => dealOfTerms({ version: 1, address: TERMS.buyer, privateKey: `0x${'99'.repeat(32)}`, checked: { terms: TERMS } })).toThrow('refusing: the terms file holds a key');
    expect(() => dealOfTerms(without(TERMS, 'nonce'))).toThrow('refusing: the terms lack nonce');
    expect(() => dealOfTerms(without(TERMS, 'buyerPaymentAddress', 'sellerPayoutAddress'))).toThrow('refusing: the terms lack buyerPaymentAddress, sellerPayoutAddress');
    expect(() => dealOfTerms({ ...TERMS, sellerPayoutAddress: 'the seller' })).toThrow("refusing: the terms' sellerPayoutAddress is not an address");
    expect(() => dealOfTerms({ ...TERMS, settlement: { mode: 'settle_after_window', token: TERMS.price.token } })).toThrow(/settle only guaranteed_on_decision/);
    const upper = '0x5029787D7E141F2D51788035CC23903652D196B6';
    expect(() => dealOfTerms({ ...TERMS, price: { ...TERMS.price, token: upper }, settlement: { ...TERMS.settlement, token: upper } })).toThrow(/one token, named by its lowercase address/);
    expect(() => dealOfTerms({ ...TERMS, adjudication: { ...TERMS.adjudication, fee: { token: `0x${'66'.repeat(20)}`, amount: '10000' } } })).toThrow(/one token, named by its lowercase address/);
  });
});

describe('planTimeout: the one timeout the phase-one HoldbackRules finds due, by stage and chain time', () => {
  const timing = dealOfTerms(TERMS).timing;
  const t1 = secs('2026-11-12T11:05:00Z');
  const deal = (stage: string): OnChain => ({ stage, t1 });
  const at = (d: OnChain, when: bigint) => {
    const p = planTimeout(d, timing, when);
    return p.kind === 'closed' ? 'closed' : `${p.kind} ${p.fn} ${p.at - when}`;
  };
  it('names each of the three timeouts at its deadline: due at the deadline\'s second, waiting the second before', () => {
    const cases: Array<[OnChain, string, bigint]> = [
      [deal('Held'), 'reclaim', secs(TERMS.timing.deliverBy)],
      [deal('Delivered'), 'triggerFallback', secs(TERMS.timing.judgeBy)],
      [deal('FallbackJudging'), 'triggerDefault', secs(TERMS.timing.fallbackBy)],
      [deal('Escalated'), 'triggerDefault', t1 + 600n],
    ];
    for (const [d, fn, deadline] of cases) {
      expect(at(d, deadline), d.stage).toBe(`due ${fn} 0`);
      expect(at(d, deadline - 1n), d.stage).toBe(`wait ${fn} 1`);
    }
  });
  it('a refund goes to the buyer\'s payment address (ADR-0033)', () => {
    expect(planTimeout(deal('Held'), timing, secs(TERMS.timing.deliverBy))).toMatchObject({ kind: 'due', effect: "nothing was delivered: the price and fee go back to the buyer's payment address" });
  });
  it('sends nothing for an unfunded offer, which stores nothing on chain (ADR-0031 §7), nor for a decided or settled deal, final when written (§8)', () => {
    for (const stage of ['None', 'Released', 'Refunded', 'Settled']) expect(planTimeout(deal(stage), timing, t1 + 10n ** 9n).kind, stage).toBe('closed');
    expect(planTimeout(deal('None'), timing, 0n)).toMatchObject({ kind: 'closed', why: expect.stringContaining('nothing is held on chain') });
  });
});

describe('sendTimeout: refusals before any chain read', () => {
  const dir = mkdtempSync(join(tmpdir(), 't365-offline-'));
  const file = (name: string, v: unknown) => {
    const p = join(dir, name);
    writeFileSync(p, typeof v === 'string' ? v : JSON.stringify(v));
    return p;
  };
  const record = (chainId: number) => ({ chainId, rules: TERMS.buyer, escrow: TERMS.buyer, multicall: TERMS.buyer, token: { address: TERMS.price.token } });
  const run = (o: { terms?: string; deployment: string; rpc?: string; dryRun?: boolean }, env: Record<string, string> = {}) =>
    sendTimeout({ terms: o.terms ?? file('terms.json', TERMS), deployment: o.deployment, rpc: o.rpc ?? 'http://127.0.0.1:9', dryRun: o.dryRun ?? true }, { say: () => {}, env });
  it('refuses a mainnet deployment record by name, before it connects to any RPC', async () => {
    await expect(run({ deployment: file('mainnet.json', record(1)) })).rejects.toThrow('refusing: chain 1 is a mainnet (hard rule: no real money)');
    await expect(run({ deployment: file('base.json', record(8453)) })).rejects.toThrow('refusing: chain 8453 is a mainnet');
  });
  it('refuses a file that is not a deployment record, and a terms file that is not JSON', async () => {
    await expect(run({ deployment: file('not-a-record.json', { chainId: 31337 }) })).rejects.toThrow('has no rules address');
    await expect(run({ deployment: file('no-escrow.json', without(record(31337), 'escrow')) })).rejects.toThrow('has no escrow address');
    await expect(run({ deployment: file('ok.json', record(31337)), terms: file('bad.json', '{') })).rejects.toThrow('is not JSON');
  });
  it('refuses a real send with no sender key, or a key of the wrong shape, without printing it', async () => {
    await expect(run({ deployment: file('ok.json', record(31337)), dryRun: false })).rejects.toThrow('TIMEOUT_SENDER_KEY is not set');
    const bad = 'not-a-key-1234';
    const e = await run({ deployment: file('ok.json', record(31337)), dryRun: false }, { TIMEOUT_SENDER_KEY: bad }).catch((x: Error) => x);
    expect(String(e)).toContain('is not a 32-byte hex private key');
    expect(String(e)).not.toContain(bad);
    const zero = `0x${'0'.repeat(64)}`;
    const z = await run({ deployment: file('ok.json', record(31337)), dryRun: false }, { TIMEOUT_SENDER_KEY: zero }).catch((x: Error) => x);
    expect(String(z)).toContain('is not a valid secp256k1 private key');
    expect(String(z)).not.toMatch(/got|0x0{64}/);
  });
});

const RELAYER: Hex = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d';

describe.skipIf(!anvilReady)(`send-timeout on anvil against the phase-one contracts, with no operator pass running${ANVIL_SKIP}`, () => {
  let anvil: J;
  let chain: J;
  let live: J;
  let s: J;
  let genesis: J;
  let club: J;
  let EvmDeal: J;
  let testActor: J;
  let cast: J;
  let deployment: J;
  let skew = 0;
  const wall = () => Date.now() + skew;
  const dir = mkdtempSync(join(tmpdir(), 't374-anvil-'));
  const deploymentFile = () => join(dir, 'deployment.json');
  let sender: { key: Hex; address: string };

  beforeAll(async () => {
    const fromDemo = createRequire(join(root, 'apps/demo-cloud/package.json'));
    const evm = await import(pathToFileURL(fromDemo.resolve('@holdback/settlement/evm')).href);
    live = await import(pathToFileURL(fromDemo.resolve('@holdback/settlement/live')).href);
    const testing = await import(pathToFileURL(join(root, 'packages/settlement/dist/evm/testing.js')).href);
    EvmDeal = testing.EvmDeal;
    testActor = testing.testActor;
    cast = testing.evmCast();
    sender = testActor('t-374/anyone');
    anvil = await evm.EvmWorld.start(root, { blockTimeSec: 1, token: 'test-usdc' });
    const d = anvil.deployment;
    deployment = {
      chainId: anvil.chainId, fromBlock: Number(d.fromBlock),
      token: { address: d.token, name: anvil.tokenDomain.name, version: anvil.tokenDomain.version, symbol: 'tUSDC', decimals: 6 },
      escrow: d.escrow, erc3009Collector: d.erc3009Collector, multicall: d.multicall, rules: d.rules, beacon: d.beacon, expiryMarginSec: Number(anvil.expiryMargin), appliesCure: anvil.appliesCure, appliesCancel: anvil.appliesCancel,
    };
    writeFileSync(deploymentFile(), JSON.stringify(deployment, null, 2));
    chain = new live.LiveChain({ deployment, rpcUrls: [anvil.rpcUrl], relayerKey: RELAYER, pollMs: 100, rebroadcastMs: 10_000, mintBatchMs: 50 });
    for (const a of [...chain.lanes.map((l: J) => l.address), ...Object.values(cast).map((a: J) => a.address), sender.address]) await anvil.rpc('anvil_setBalance', [a, '0x56bc75e2d63100000']);
    const start = new Date(Math.floor(wall() / 1000) * 1000).toISOString().replace('.000Z', 'Z');
    ({ genesis, club } = await testing.evmGenesis({ cast, token: lc(d.token), chainId: anvil.chainId, rules: d.rules, start, buyer: 0n }));
    genesis = { ...genesis, simSeed: `0x${'00'.repeat(32)}` };
    await chain.mint(cast.buyer.address, 10n ** 12n);
    await chain.mint(cast.seller.address, 10n ** 10n);
    s = await live.EvmSettlement.restore(shimmed(chain), genesis, undefined, wall);
  }, 180_000);
  afterAll(async () => {
    await anvil?.stop();
  });

  function shimmed(base: J): J {
    const client = new Proxy(base.publicClient, {
      get(target, prop) {
        if (prop === 'estimateGas') {
          return async (a: J) => {
            try {
              return await target.estimateGas(a);
            } catch (e) {
              if (!/gas floor exceeds the gas limit/.test(String((e as Error).message))) throw e;
              await target.call(a);
              return 1_000_000n;
            }
          };
        }
        const v = Reflect.get(target, prop);
        return typeof v === 'function' ? v.bind(target) : v;
      },
    });
    const c = Object.create(base);
    Object.defineProperty(c, 'publicClient', { value: client });
    return c;
  }

  const ok = async (sub: J) => {
    const r = await s.submit(sub, { via: 'op-1' });
    if (!r.ok) throw new Error(`${sub.kind}: ${r.problem.type}: ${r.problem.detail}`);
  };
  async function funded(tag: string, o: { deliver?: boolean; money?: { payment: J; payout: string } } = {}): Promise<J> {
    const d = new EvmDeal(s, cast, club, tag, undefined, undefined, o.money);
    await ok(await d.offer());
    await ok(await d.accept());
    await ok(await d.agreeAndFund());
    if (o.deliver) await ok(await d.deliver());
    return d;
  }
  async function termsFile(d: J, over: (c: J) => J = (c) => c): Promise<string> {
    const p = join(dir, `${d.id}-${Math.random().toString(36).slice(2, 8)}.json`);
    writeFileSync(p, JSON.stringify(over((await d.offer()).commitment), null, 2));
    return p;
  }
  async function jump(sec: number): Promise<void> {
    await anvil.rpc('evm_increaseTime', [sec]);
    skew += sec * 1000;
    const target = BigInt(Math.floor(wall() / 1000) - 1);
    for (let i = 0; i < 100; i++) {
      if ((await chain.publicClient.getBlock({ blockTag: 'latest' })).timestamp >= target) return;
      await sleep(100);
    }
    throw new Error(`anvil did not reach ${target}`);
  }
  const STAGE = ['None', 'Held', 'Delivered', 'FallbackJudging', 'Escalated', 'Released', 'Refunded', 'Settled'];
  const dealOf = async (id: Hex) => {
    const r = (await chain.publicClient.readContract({ address: deployment.rules, abi: chain.abis.rules, functionName: 'dealOf', args: [id] })) as J;
    return STAGE[r.stage];
  };
  const balance = (a: string): Promise<bigint> => chain.publicClient.readContract({ address: deployment.token.address, abi: chain.abis.token, functionName: 'balanceOf', args: [a] });
  const nonce = (a: string): Promise<number> => chain.publicClient.getTransactionCount({ address: a, blockTag: 'pending' });

  function cli(args: string[], env: Record<string, string> = {}): Promise<{ code: number | null; out: string }> {
    return new Promise((resolve) => {
      const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !['TIMEOUT_SENDER_KEY', 'SEPOLIA_RPC_URL'].includes(k)));
      const child = spawn(process.execPath, [here('./send-timeout.ts'), ...args], { env: { ...clean, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '';
      child.stdout.on('data', (b: Buffer) => (out += b.toString()));
      child.stderr.on('data', (b: Buffer) => (out += b.toString()));
      child.on('exit', (code) => resolve({ code, out }));
    });
  }
  const args = (terms: string, o: { dryRun?: boolean; deployment?: string } = {}) => ['--terms', terms, '--deployment', o.deployment ?? deploymentFile(), '--rpc', anvil.rpcUrl, ...(o.dryRun ? ['--dry-run'] : [])];
  async function send(terms: string): Promise<{ code: number | null; out: string }> {
    const r = await cli(args(terms), { TIMEOUT_SENDER_KEY: sender.key });
    expect(r.out.toLowerCase()).not.toContain(sender.key.slice(2).toLowerCase());
    return r;
  }
  const total = (d: J) => BigInt(d.terms.price.amount) + BigInt(d.terms.adjudication.fee.amount);

  it('an unfunded offer has no timeout on chain: the command refuses before and after offerExpiresAt, and sends nothing (ADR-0031 §7)', async () => {
    const d = new EvmDeal(s, cast, club, 't-374-offer');
    const terms = await termsFile(d);
    const senderNonce = await nonce(sender.address);
    for (const wait of [0, 901]) {
      if (wait) await jump(wait);
      const r = await send(terms);
      expect(r.code).toBe(1);
      expect(r.out).toContain(`refusing: no timeout remains for ${d.id} on chain 31337 (rules ${lc(deployment.rules)}): it is None: nothing is held on chain`);
    }
    expect(await dealOf(d.id)).toBe('None');
    expect(await nonce(sender.address)).toBe(senderNonce);
  }, 120_000);

  it('reclaim: nothing delivered by deliverBy; the dry run changes nothing, then the send refunds the price and fee to the payment address, not the signing address (ADR-0033)', async () => {
    const payment = testActor('t-374/payment');
    const payout = testActor('t-374/payout').address;
    await chain.mint(payment.address, 10n ** 12n);
    const d = await funded('t-374-reclaim', { money: { payment, payout } });
    expect(lc(d.terms.buyerPaymentAddress)).toBe(lc(payment.address));
    const terms = await termsFile(d);
    await jump(3_601);
    const [paid, signer, senderNonce] = [await balance(payment.address), await balance(cast.buyer.address), await nonce(sender.address)];

    const dry = await cli(args(terms, { dryRun: true }));
    expect(dry.code, dry.out).toBe(0);
    expect(dry.out).toContain(`${d.id} is Held on chain 31337 (rules ${lc(deployment.rules)}): deliverBy passed at ${d.terms.timing.deliverBy}`);
    expect(dry.out).toContain("Due: reclaim, which nothing was delivered: the price and fee go back to the buyer's payment address.");
    expect(dry.out).toContain('dry run: nothing signed or sent');
    expect(await dealOf(d.id)).toBe('Held');
    expect(await nonce(sender.address)).toBe(senderNonce);

    const r = await send(terms);
    expect(r.code, r.out).toBe(0);
    expect(r.out).toContain(`${d.id} is now Refunded.`);
    expect(await balance(payment.address)).toBe(paid + total(d));
    expect(await balance(cast.buyer.address)).toBe(signer);
    expect(await balance(payout)).toBe(0n);
    expect(await nonce(sender.address)).toBe(senderNonce + 1);
  }, 120_000);

  it('triggerFallback: the primary misses judgeBy after a delivery; the fallback adjudicator takes over', async () => {
    const d = await funded('t-374-fallback', { deliver: true });
    const terms = await termsFile(d);
    const early = await send(terms);
    expect(early.code).toBe(1);
    expect(early.out).toContain(`The next one, triggerFallback, opens at judgeBy ${d.terms.timing.judgeBy}`);
    await jump(4_201);
    const r = await send(terms);
    expect(r.code, r.out).toBe(0);
    expect(r.out).toContain(`${d.id} is Delivered on chain 31337 (rules ${lc(deployment.rules)}): judgeBy passed at ${d.terms.timing.judgeBy}`);
    expect(r.out).toContain(`events FallbackTriggered. ${d.id} is now FallbackJudging.`);
    expect(await dealOf(d.id)).toBe('FallbackJudging');
  }, 120_000);

  it('triggerDefault after an escalation: the appeal adjudicator misses appealDecideSec; the price and fee go back to the buyer', async () => {
    const d = await funded('t-374-escalated', { deliver: true });
    await ok(await d.decide('primary', 'escalate'));
    const terms = await termsFile(d);
    const early = await send(terms);
    expect(early.code).toBe(1);
    expect(early.out).toMatch(/The next one, triggerDefault, opens at appealDecideBy \(escalated at \S+ \+ appealDecideSec \d+ s\)/);
    await jump(Number(d.terms.timing.appealDecideSec) + 1);
    const buyer = await balance(cast.buyer.address);
    const r = await send(terms);
    expect(r.code, r.out).toBe(0);
    expect(r.out).toMatch(new RegExp(`${d.id} is Escalated on chain 31337 \\(rules ${lc(deployment.rules)}\\): appealDecideBy \\(escalated at \\S+ \\+ appealDecideSec \\d+ s\\) passed`));
    expect(r.out).toContain('Due: triggerDefault');
    expect(r.out).toContain(`${d.id} is now Refunded.`);
    expect(await balance(cast.buyer.address)).toBe(buyer + total(d));
  }, 120_000);

  it('a decision is final when written: after an accept the command finds no timeout left (ADR-0031 §8)', async () => {
    const d = await funded('t-374-decided', { deliver: true });
    await ok(await d.decide('primary', 'accept'));
    const r = await send(await termsFile(d));
    expect(r.code).toBe(1);
    expect(r.out).toContain(`refusing: no timeout remains for ${d.id} on chain 31337 (rules ${lc(deployment.rules)}): it is Released: the decision is final`);
  }, 120_000);

  it('neutrality.operators-offline-after-funding: with every operator gone once the deal is funded, the seller delivers to the contract itself, both adjudicators stay silent, and a stranger closes the deal with this command alone in two runs: the fallback, then the default refund', async () => {
    const d = await funded('t-374-neutrality');
    const terms = await termsFile(d);
    const delivery = (await d.deliver()).delivery;
    const wallet = anvil.wallet(cast.seller.key);
    const data = encodeFunctionData({ abi: chain.abis.rules, functionName: 'deliver', args: [live.termsView(d.terms), live.deliveryView(delivery), delivery.signature] });
    const hash = await wallet.sendTransaction({ account: wallet.account, chain: foundry, to: deployment.rules, data, gas: 8_000_000n });
    expect((await anvil.receipt(hash)).status).toBe('success');
    expect(await dealOf(d.id)).toBe('Delivered');
    const [buyer, parties] = [await balance(cast.buyer.address), [await nonce(cast.buyer.address), await nonce(cast.seller.address)]];

    await jump(4_201);
    const fallback = await send(terms);
    expect(fallback.code, fallback.out).toBe(0);
    expect(fallback.out).toContain(`${d.id} is now FallbackJudging.`);
    await jump(600);
    const def = await send(terms);
    expect(def.code, def.out).toBe(0);
    expect(def.out).toContain(`${d.id} is FallbackJudging on chain 31337 (rules ${lc(deployment.rules)}): fallbackBy passed at ${d.terms.timing.fallbackBy}`);
    expect(def.out).toMatch(new RegExp(`events Defaulted, Refunded\\. ${d.id} is now Refunded\\.`));
    expect(await balance(cast.buyer.address)).toBe(buyer + total(d));
    expect([await nonce(cast.buyer.address), await nonce(cast.seller.address)]).toEqual(parties);
    const closed = await send(terms);
    expect(closed.code).toBe(1);
    expect(closed.out).toContain(`no timeout remains for ${d.id} on chain 31337`);
  }, 120_000);

  describe('refusals against the chain', () => {
    const deal = () => new EvmDeal(s, cast, club, `t-374-refusal-${Math.random()}`);
    const record = (over: J) => {
      const p = join(dir, `record-${Math.random().toString(36).slice(2, 8)}.json`);
      writeFileSync(p, JSON.stringify({ ...deployment, ...over }));
      return p;
    };
    it('refuses an RPC that serves another chain than the record names', async () => {
      const r = await cli(args(await termsFile(deal()), { dryRun: true, deployment: record({ chainId: 11155111 }) }));
      expect(r.code).toBe(1);
      expect(r.out).toContain('refusing: the RPC serves chain 31337, but the pinned deployment is on chain 11155111');
    });
    it('refuses terms whose commitment ID is not their own hash', async () => {
      const r = await cli(args(await termsFile(deal(), (c) => ({ ...c, id: `0x${'ab'.repeat(32)}` })), { dryRun: true }));
      expect(r.code).toBe(1);
      expect(r.out).toMatch(/refusing: the terms name the commitment ID 0x(ab){32}, but they hash to 0x[0-9a-f]{64}/);
    });
    it('refuses a record whose rules contract has no code at that address', async () => {
      const r = await cli(args(await termsFile(deal()), { dryRun: true, deployment: record({ rules: sender.address }) }));
      expect(r.code).toBe(1);
      expect(r.out).toContain(`refusing: the deployment record's rules contract ${sender.address} has no code on chain 31337`);
    });
    it('refuses terms signed for the contracts on main (domain 0.7): the rules contract signs under 0.9 (T-358)', async () => {
      const r = await cli(args(await termsFile(deal(), (c) => ({ ...without(c, 'id', 'signatures'), schemaVersion: '0.7' })), { dryRun: true }));
      expect(r.code).toBe(1);
      expect(r.out).toContain(`refusing: the rules contract signs under Holdback 0.9, chain 31337, ${lc(deployment.rules)}, and the terms are signed under Holdback 0.7, chain 31337, ${lc(deployment.rules)}`);
    });
    it('refuses a contract that is not HoldbackRules at the rules address', async () => {
      const r = await cli(args(await termsFile(deal()), { dryRun: true, deployment: record({ rules: deployment.multicall }) }));
      expect(r.code).toBe(1);
      expect(r.out).toContain('does not answer eip712Domain(); it is not a HoldbackRules contract');
    });
  });
});
