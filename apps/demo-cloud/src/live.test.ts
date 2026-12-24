import { readFileSync } from 'node:fs';
import nacl from 'tweetnacl';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { keccak256, stringToBytes, type Hex } from 'viem';
import { EvmSettlement, LiveChain, type DeploymentFile } from '@holdback/settlement/live';
import { EvmWorld } from '@holdback/settlement/evm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Agent } from '../../../examples/agent.ts';
import { pinOf } from '../../../examples/verify.ts';
import { CSV, deploymentOf, ENV, estimateShim, lc, ready, RELAYER, root, runTry, serve, untilBoth, type J } from '../test/anvil.ts';
import { MemoryStorage, PublicWorld } from './index.js';

describe.skipIf(!ready)(`the public world on a live chain (anvil for Sepolia)${ready ? '' : ' (SKIPPED: needs anvil on PATH and forge build output in contracts/out)'}`, () => {
  let anvil: EvmWorld;
  let deployment: DeploymentFile;
  const storage = new MemoryStorage();
  const chainOf = (rpcUrl = anvil.rpcUrl) => new LiveChain({ deployment, rpcUrls: [rpcUrl], relayerKey: RELAYER, pollMs: 200, rebroadcastMs: 10_000, mintBatchMs: 200 });
  beforeAll(async () => {
    anvil = await EvmWorld.start(root, { blockTimeSec: 1, token: 'test-usdc' });
    deployment = deploymentOf(anvil);
  }, 120_000);
  afterAll(async () => {
    await anvil?.stop();
  });

  it('sets up, runs try.ts to Released with a transaction per money step, and reopens from storage', async () => {
    const world = await PublicWorld.open({ storage, env: ENV, live: { chain: chainOf() } });
    const demo = await serve(world);
    let id = '0x' as Hex;
    try {
      const status = (await (await fetch(`${demo.urls[0]}/v1/status`)).json()) as { settlement: unknown; domain: { chainId: string; verifyingContract: string } };
      expect(status.settlement).toEqual({ kind: 'chain', chainId: String(anvil.chainId) });
      expect(status.domain.verifyingContract.toLowerCase()).toBe(deployment.rules.toLowerCase());
      for (const end = Date.now() + 90_000; !world.ready() && Date.now() < end; ) await new Promise((r) => setTimeout(r, 250));
      expect(world.ready()).toBe(true);

      const run = await runTry({ HOLDBACK_OPERATORS: demo.urls.join(','), HOLDBACK_DEPLOYMENT: JSON.stringify(deployment) });
      expect(run.out).toMatch(/^done\s+commitment 0x[0-9a-f]{64} Released$/m);
      expect(run.code).toBe(0);
      expect(run.out).toMatch(/^fund +Held: 26 tUSDC held \(25 price \+ 1 adjudication fee\), operator fee 4\.71 tUSDC$/m);
      const chainLines = run.out.split('\n').filter((l) => l.startsWith('chain'));
      expect(chainLines.map((l) => l.split(/\s+/)[1])).toEqual(['funded', 'delivered', 'decided']);
      for (const l of chainLines) expect(l).toMatch(/0x[0-9a-f]{64}$/);

      id = /commitment (0x[0-9a-f]{64}) Released/.exec(run.out)![1]! as Hex;
      const evm = world.chain as EvmSettlement;
      const fresh = privateKeyToAccount(keccak256(stringToBytes('t-314 fresh buyer'))).address.toLowerCase();
      const asked = await fetch(`${demo.urls[0]}/v1/faucet`, { method: 'POST', headers: { 'content-type': 'application/json', 'idempotency-key': 't-314' }, body: JSON.stringify({ address: fresh, amount: '2005710000' }) });
      const grant = (await asked.json()) as J;
      expect([asked.status, grant.granted?.amount, grant.balance?.amount]).toEqual([200, '2005710000', '2005710000']);
      expect(grant.notice).toMatch(/minted in 0x[0-9a-f]{64}/);
      expect((await evm.stage(id as `0x${string}`)).stage).toBe('Released');
      expect(await evm.heldFor(id as `0x${string}`)).toBe(0n);
      const paths = ['/', '/.well-known/holdback.json', '/llms.txt', '/v1/status', '/v1/adjudicators', '/v1/commitments', `/v1/commitments/${id}`, `/v1/commitments/${id}/events?limit=200`, `/v1/commitments/${id}/terms`];
      const bodies = await Promise.all(demo.urls.flatMap((u) => paths.map(async (p) => (await fetch(`${u}${p}`)).text())));
      const secrets = world.secretsForTest().map((s) => s.toLowerCase().replace(/^0x/, ''));
      expect(secrets).toContain(RELAYER.slice(2));
      for (const body of [...bodies, run.out]) for (const s of secrets) expect(body.toLowerCase().includes(s)).toBe(false);
    } finally {
      await demo.close();
    }

    const errors: string[] = [];
    const onError = (e: Error) => errors.push(e.message);
    const again = await PublicWorld.open({ storage, env: ENV, live: { chain: chainOf() }, onError });
    expect(again.ready()).toBe(false);
    expect(again.nextPass()! - Date.now()).toBeGreaterThan(1500);
    expect(again.nextPass()! - Date.now()).toBeLessThanOrEqual(2000);
    await again.work();
    expect(again.ready()).toBe(true);
    expect(again.nextPass()! - Date.now()).toBeGreaterThan(14 * 60_000);
    expect(again.nextPass()! - Date.now()).toBeLessThanOrEqual(15 * 60_000);
    expect(errors).toEqual([]);
    expect(again.lastSync()?.applied ?? 0).toBe(0);

    const down = await PublicWorld.open({ storage, env: ENV, live: { chain: chainOf('http://127.0.0.1:9') }, onError: () => {} });
    const waits: number[] = [];
    for (let i = 0; i < 3; i++) {
      await down.work();
      waits.push(down.nextPass()! - Date.now());
    }
    expect(down.ready()).toBe(false);
    for (const [i, w] of waits.entries()) {
      expect(w).toBeGreaterThan(4000 * 2 ** i - 500);
      expect(w).toBeLessThanOrEqual(4000 * 2 ** i);
    }
    const inside = down as unknown as { wake: number | null };
    inside.wake = Date.now() - 1000;
    expect(down.nextPass()!).toBeGreaterThan(Date.now());
    await down.work();
    expect(inside.wake).toBeNull();
    expect(again.digest()).toBe(world.digest());
    const before = (world.chain as EvmSettlement).log();
    expect((again.chain as EvmSettlement).log()).toEqual(before);
  }, 300_000);

  it('refuses to open a world created on another settlement layer', async () => {
    const sim = new MemoryStorage();
    await PublicWorld.open({ storage: sim, env: {} });
    await expect(PublicWorld.open({ storage: sim, env: {}, live: { chain: chainOf() } })).rejects.toThrow(/settles on sim/);
  });
});

function pilotFeeEnv(): Record<string, string> {
  const text = readFileSync(`${root}apps/demo-cloud/wrangler.op1.jsonc`, 'utf8');
  const config = JSON.parse(text.split('\n').filter((l) => !l.trimStart().startsWith('//')).join('\n')) as { vars: Record<string, string> };
  return Object.fromEntries(Object.entries(config.vars).filter(([k]) => k.startsWith('OPERATOR_FEE_')));
}

const PRICE = '25000000';
const BAD_CSV = 'customer_id,email\n1,ada@example.com\n2,alan@example.com\n';
const CHECKS = [
  { id: 'cols', type: 'csv_columns_exact', required: true, columns: ['customer_id', 'email'] },
  { id: 'rows', type: 'row_count_range', required: true, min: 3, max: 3 },
];
const TIMING = { judgeWithinSec: 60, fallbackWithinSec: 60, appealWindowSec: 0, appealDecideSec: 60 };

describe.skipIf(!ready)(`the first pilots' zero operator fee on a live chain (anvil for Sepolia)${ready ? '' : ' (SKIPPED: needs anvil on PATH and forge build output in contracts/out)'}`, () => {
  let anvil: EvmWorld;
  let deployment: DeploymentFile;
  let shim: { url: string; close(): Promise<void> };
  let demo: { urls: [string, string]; close(): Promise<void> };
  beforeAll(async () => {
    anvil = await EvmWorld.start(root, { blockTimeSec: 1, token: 'test-usdc' });
    deployment = deploymentOf(anvil);
    shim = await estimateShim(anvil.rpcUrl);
    const chain = new LiveChain({ deployment, rpcUrls: [shim.url], relayerKey: RELAYER, pollMs: 200, rebroadcastMs: 10_000, mintBatchMs: 200 });
    const world = await PublicWorld.open({ storage: new MemoryStorage(), env: pilotFeeEnv(), live: { chain } });
    demo = await serve(world);
    for (const end = Date.now() + 90_000; !world.ready() && Date.now() < end; ) await new Promise((r) => setTimeout(r, 250));
    expect(world.ready()).toBe(true);
  }, 180_000);
  afterAll(async () => {
    await demo?.close();
    await shim?.close();
    await anvil?.stop();
  });

  it('the live config sets every fee variable to 0, and both nodes publish the schedule at 0', async () => {
    expect(pilotFeeEnv()).toEqual({ OPERATOR_FEE_BPS: '0', OPERATOR_FEE_MIN: '0', OPERATOR_FEE_GAS: '0' });
    for (const url of demo.urls) {
      const d = (await (await fetch(`${url}/.well-known/holdback.json`)).json()) as J;
      expect(d.fees.operator).toMatchObject({ bps: 0, min: '0', max: null, appliesAt: 'agree-and-fund', refundable: false });
      expect(d.notes.join(' ')).toMatch(/Operator fee: published at 0 .* relay a funded agreement free for now/);
      expect(d.notes.join(' ')).not.toMatch(/4\.70|4\.71/);
    }
  });

  async function deal(work: string, outcome: 'Released' | 'Refunded'): Promise<void> {
    const pin = pinOf(deployment);
    const fresh = () => new Agent([...demo.urls], generatePrivateKey(), nacl.randomBytes(32), pin.domain, pin.chain);
    const [buyer, seller] = [fresh(), fresh()];
    const payer = privateKeyToAccount(generatePrivateKey());
    const payment = lc(payer.address);
    const d = (await (await fetch(`${demo.urls[0]}/.well-known/holdback.json`)).json()) as J;
    const role = (r: string): string => d.demo.adjudicators.find((a: J) => a.role === r).address;
    for (const a of [seller, buyer]) await a.call('POST', '/v1/faucet', { address: a.address });
    const balance = async (a: string) => BigInt(((await (await fetch(`${demo.urls[1]}/v1/balances/${a}`)).json()) as { amount: string }).amount);
    const offer = await seller.offer({
      disclosure: 'public',
      template: 'checks-only', clubId: d.demo.clubId, seller: seller.address,
      buyer: { address: buyer.address, encryptionPublicKey: buyer.encryptionPublicKey, paymentAddress: payment },
      adjudicators: { primary: role('primary'), fallback: role('fallback'), appeal: role('appeal') },
      price: { token: lc(deployment.token.address), amount: PRICE },
      deliverable: { kind: 'dataset', description: 'customers.csv, one row per customer', format: 'text/csv' }, checks: CHECKS, cureCap: 0, timing: TIMING,
    });
    const adjudicationFee = BigInt(offer.terms.adjudication.fee.amount);
    expect(adjudicationFee).toBeGreaterThan(0n);
    const grant = await buyer.call('POST', '/v1/faucet', { address: payment, amount: (BigInt(PRICE) + adjudicationFee).toString() });
    expect(grant.balance.amount).toBe((BigInt(PRICE) + adjudicationFee).toString());
    const sellerBefore = await balance(seller.address);
    await untilBoth(buyer, offer.id, ['AcceptedByAdjudicator'], 60_000);

    const { prepared, intent, slots } = await buyer.prepareAgreeAndFund(offer.terms, BigInt(PRICE) + adjudicationFee, { paymentAddress: payment });
    expect(slots.map((s) => [s.slot, s.signer])).toEqual([['signature', buyer.address], ['fund.signature', payment]]);
    expect(prepared.sign.map((s: J) => s.slot)).toEqual(['signature', 'fund.signature']);
    expect(prepared.submit.body).not.toHaveProperty('operatorFee');
    expect(prepared.check.join(' ')).not.toMatch(/operator fee/);
    const fundSlot = slots.find((s) => s.slot === 'fund.signature')!;
    const held = await buyer.submitAgreeAndFund(prepared, intent, { 'fund.signature': await payer.signTypedData(fundSlot.typed as never) });
    expect(held.escrowState).toBe('Held');
    expect(held.hold.amount.amount).toBe((BigInt(PRICE) + adjudicationFee).toString());

    await untilBoth(seller, offer.id, ['Held'], 60_000);
    await seller.deliver(offer.terms, new TextEncoder().encode(work));
    const done = await untilBoth(buyer, offer.id, ['Released', 'Refunded'], 180_000);
    expect(done.escrowState).toBe(outcome);

    const events = (await buyer.call('GET', `/v1/commitments/${offer.id}/events?limit=200`)).items as J[];
    expect(events.map((e) => e.type)).not.toContain('fee.operator');
    if (outcome === 'Released') {
      expect(await balance(payment)).toBe(0n);
      expect((await balance(seller.address)) - sellerBefore).toBe(BigInt(PRICE));
    } else {
      expect(await balance(payment)).toBe(BigInt(PRICE));
      expect(await balance(seller.address)).toBe(sellerBefore);
    }
  }

  it('a Released deal: the buyer pays the price plus the adjudication fee, the seller receives the price', () => deal(CSV, 'Released'), 300_000);
  it('a Refunded deal: the buyer gets the price back and is down only the adjudication fee', () => deal(BAD_CSV, 'Refunded'), 300_000);
});
