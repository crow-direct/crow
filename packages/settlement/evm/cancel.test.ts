import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { cancelHash, holdbackDomain, parseEvent, plusSeconds, signMessage, type Cancel, type Hex32, type Mandate, type SettlementEvent, type TokenAmount, type UnsignedMessage } from '@holdback/core';
import { encodeFunctionData, getContractAddress, keccak256, stringToBytes, stringToHex, type Abi, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { foundry } from 'viem/chains';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Submission } from '../src/interface.js';
import { cancelView, termsView } from './encode.js';
import { EvmSettlement } from './evm-settlement.js';
import { ChainSync } from './sync.js';
import { must } from './gas.js';
import { EvmDeal, evmCast, evmGenesis, testActor, type EvmCast } from './testing.js';
import { anvilAvailable, artifact, EvmWorld } from './world.js';

const root = join(import.meta.dirname, '..', '..', '..');
const out = (file: string, name: string) => join(root, 'contracts', 'out', file, `${name}.json`);
const ready = anvilAvailable() && existsSync(out('HoldbackRules.sol', 'HoldbackRules')) && existsSync(out('ContractSigners.sol', 'SwitchWallet'));

const START = '2026-01-01T00:00:00Z';
const PRICE = 2_000_000_000n;
const FEE = 50_000_000n;
const HOLD = PRICE + FEE;
const DEPLOYER: Hex = keccak256(stringToBytes('crow#1159/cancel-test/deployer'));
const deployer = privateKeyToAccount(DEPLOYER).address;
const SELLER_WALLET = getContractAddress({ from: deployer, nonce: 0n });
const BUYER_WALLET = getContractAddress({ from: deployer, nonce: 1n });
const WRONG_MAGIC = 1;

interface Setup {
  chain: EvmSettlement;
  cast: EvmCast;
  club: Awaited<ReturnType<typeof evmGenesis>>['club'];
  walletAbi: Abi;
}

const eventSchemaErrors = (log: readonly SettlementEvent[]): string[] => log.flatMap((e) => (parseEvent(e).ok ? [] : [`#${e.seq} ${e.type}`]));

describe.skipIf(!ready)(`the seller's cancel on the EVM adapter (ADR-0073, crow#1159)${ready ? '' : ' (SKIPPED: needs anvil on PATH and forge build output in contracts/out)'}`, () => {
  let world: EvmWorld;
  let x: Setup;
  beforeAll(async () => {
    world = await EvmWorld.start(root);
    x = await setup();
  }, 90_000);
  afterAll(async () => {
    await world?.stop();
  });

  async function setup(): Promise<Setup> {
    const cast = evmCast();
    const token = world.deployment.token.toLowerCase();
    const { genesis, club } = await evmGenesis({ cast, token, chainId: world.chainId, rules: world.deployment.rules, start: START, buyer: 100_000_000_000n });
    const big = { token, amount: '1000000000000000' } as TokenAmount;
    const domain = holdbackDomain(world.chainId, world.deployment.rules);
    const mandates: Mandate[] = [];
    for (const [name, agent] of [['seller-wallet', SELLER_WALLET], ['buyer-wallet', BUYER_WALLET]] as const) {
      const principal = testActor(`${name}-principal`);
      const body = { principal: principal.address, agent, clubId: club.id, scope: { roles: ['buyer', 'seller'], maxPerCommitment: big, maxDaily: big, expiresAt: plusSeconds(START, 365 * 86_400) }, nonce: keccak256(stringToBytes(`mandate/${name}`)), issuedAt: START } as Omit<Mandate, 'signature'>;
      mandates.push({ ...body, signature: await signMessage(principal.key, domain, { ...body, type: 'Mandate' } as UnsignedMessage) } as Mandate);
    }
    const chain = await EvmSettlement.create(world, { ...genesis, mandates: [...genesis.mandates, ...mandates], balances: genesis.balances }, Object.values(cast).map((a) => a.address));
    const wallet = artifact(root, 'ContractSigners.sol', 'SwitchWallet');
    await world.rpc('anvil_setBalance', [deployer, '0x8ac7230489e80000']);
    const w = world.wallet(DEPLOYER);
    for (const owner of [cast.seller.address, cast.buyer.address]) {
      await world.rpc('evm_setNextBlockTimestamp', [Math.floor(Date.parse(chain.now()) / 1000)]);
      const hash = await w.deployContract({ abi: wallet.abi, bytecode: wallet.bytecode, args: [owner], account: w.account!, chain: foundry } as Parameters<typeof w.deployContract>[0]);
      expect((await world.receipt(hash)).status).toBe('success');
    }
    await world.rpc('evm_setNextBlockTimestamp', [Math.floor(Date.parse(chain.now()) / 1000)]);
    const mint = await w.sendTransaction({ account: w.account!, chain: foundry, to: world.deployment.token, data: encodeFunctionData({ abi: world.abis.token, functionName: 'mint', args: [BUYER_WALLET, 100_000_000_000n] }) });
    expect((await world.receipt(mint)).status).toBe('success');
    return { chain, cast, club, walletAbi: wallet.abi };
  }

  const at = () => Math.floor(Date.parse(x.chain.now()) / 1000) + 1;
  const funded = async (tag: string, deal?: EvmDeal) => {
    const d = deal ?? new EvmDeal(x.chain, x.cast, x.club, tag, PRICE, FEE);
    for (const s of [d.offer(), d.accept(), d.agreeAndFund()]) await must(x.chain, x.cast, s);
    return d;
  };
  const message = (s: Submission): Cancel => {
    if (s.kind !== 'cancel') throw new Error('unreachable');
    return s.message;
  };
  const ours = (id: Hex32) => x.chain.log().filter((e) => e.commitmentId === id);
  const sent = () => x.chain.transactions().length;

  it("relays a cancel: price + fee back to the buyer's payment address, settlement.cancelled with the cancel's struct hash, and the chain replays to the same events", async () => {
    const d = await funded('cancel-relayed');
    const before = await x.chain.tokenBalance(d.terms.buyerPaymentAddress);
    const s = await d.cancel({ reasonCode: stringToHex('cannot-deliver', { size: 32 }) });
    await must(x.chain, x.cast, s);
    expect([(await x.chain.stage(d.id)).stage, x.chain.escrowState(d.id)?.kind]).toEqual(['Refunded', 'Refunded']);
    expect((await x.chain.tokenBalance(d.terms.buyerPaymentAddress)) - before).toBe(HOLD);
    const ev = ours(d.id).at(-1)!;
    expect(ev.type).toBe('settlement.cancelled');
    expect(ev.payload).toMatchObject({ cancelHash: cancelHash(message(s)), reasonCode: message(s).reasonCode, postings: [{ to: d.terms.buyerPaymentAddress.toLowerCase(), amount: { amount: HOLD.toString() } }] });
    expect(x.chain.transactions().at(-1)!.call).toBe('cancel');
    expect(eventSchemaErrors(x.chain.log())).toEqual([]);
    expect(await x.chain.replayCheck()).toMatchObject({ ok: true });
  }, 120_000);

  it('a cancel already applied answers with the final state and sends nothing; another one is refused', async () => {
    const d = await funded('cancel-twice');
    const s = await d.cancel();
    await must(x.chain, x.cast, s);
    const n = sent();
    const again = await x.chain.submit(s, { via: 'op-1', sender: x.cast.operator.key });
    expect(again.ok && [again.replayed, again.events.length, again.state.escrowState]).toEqual([true, 0, 'Refunded']);
    const other = await x.chain.submit(await d.cancel(), { via: 'op-1', sender: x.cast.operator.key });
    expect(other.ok ? 'ok' : other.problem.type).toBe('invalid_state');
    expect(sent()).toBe(n);
  }, 120_000);

  it("a cancel after the seller's own delivery is refused by core's reason, and nothing is sent", async () => {
    const d = await funded('cancel-after-delivery');
    await must(x.chain, x.cast, d.deliver());
    const n = sent();
    const r = await x.chain.submit(await d.cancel(), { via: 'op-1', sender: x.cast.operator.key });
    expect(r.ok ? 'ok' : r.problem.type).toBe('invalid_state');
    expect([sent(), (await x.chain.stage(d.id)).stage]).toEqual([n, 'Delivered']);
  }, 120_000);

  it('a cancel sent straight to the contract by a stranger is read back from the chain, its reason code with it', async () => {
    const d = await funded('cancel-direct');
    const m = message(await d.cancel({ reasonCode: stringToHex('start-unknown', { size: 32 }) }));
    const tx = await world.send({ key: x.cast.stranger.key, to: world.deployment.rules, data: encodeFunctionData({ abi: world.abis.rules, functionName: 'cancel', args: [termsView(d.terms), cancelView(m)] }) }, at());
    expect(tx.status).toBe('success');
    x.chain.advance(2);
    await x.chain.resync(d.id);
    expect(x.chain.escrowState(d.id)).toMatchObject({ kind: 'Refunded', via: { kind: 'cancel', cancel: { signature: m.signature, reasonCode: m.reasonCode } } });
    const ev = ours(d.id).at(-1)!;
    expect([ev.type, ev.payload['cancelHash'], ev.payload['reasonCode'], ev.submittedVia]).toEqual(['settlement.cancelled', cancelHash(m), m.reasonCode, 'direct']);
  }, 120_000);

  it('after a cancel sent straight to the contract, the node is not behind: the deal reads settled, and a later delivery and the reclaim are refused as on a refunded deal, with nothing sent (review of crow#1339, finding 1)', async () => {
    const d = await funded('cancel-direct-then');
    const m = message(await d.cancel());
    const tx = await world.send({ key: x.cast.stranger.key, to: world.deployment.rules, data: encodeFunctionData({ abi: world.abis.rules, functionName: 'cancel', args: [termsView(d.terms), cancelView(m)] }) }, at());
    expect(tx.status).toBe('success');
    x.chain.advance(2);
    const sync = new ChainSync(x.chain);
    for (let r = await sync.read(); r; r = await sync.read()) sync.commit(r.cursor);
    expect([x.chain.escrowState(d.id)?.kind, x.chain.behindStage(d.id), x.chain.lag(d.id) ?? null]).toEqual(['Refunded', null, null]);
    expect(x.chain.finality(d.id)?.settledAt).toBeTruthy();
    const n = sent();
    const late = await x.chain.submit(await d.deliver(), { via: 'op-1', sender: x.cast.operator.key });
    expect(late.ok ? 'ok' : [late.problem.type, /behind/i.test(late.problem.detail)]).toEqual(['invalid_state', false]);
    x.chain.advanceTo(d.terms.timing.deliverBy);
    const reclaim = await x.chain.submit(d.trigger('reclaim'), { via: 'op-1', sender: x.cast.operator.key });
    expect(reclaim.ok ? 'ok' : reclaim.problem.type).toBe('invalid_state');
    expect(sent()).toBe(n);
  }, 120_000);

  it('a seller that is a contract wallet cancels a deal its buyer pays from a contract wallet (a vault); the wallet decides, and a no stops it before anything is sent', async () => {
    const vault = { name: 'buyer-wallet', key: x.cast.buyer.key, address: BUYER_WALLET };
    const d = await funded('cancel-wallets', new EvmDeal(x.chain, x.cast, x.club, 'cancel-wallets', PRICE, FEE, { payment: vault, payout: x.cast.seller.address }, { seller: SELLER_WALLET, buyer: BUYER_WALLET }));
    const before = await x.chain.tokenBalance(BUYER_WALLET);
    const s = await d.cancel();
    const w = world.wallet(DEPLOYER);
    const mode = async (m: number) => {
      x.chain.advance(1);
      await world.rpc('evm_setNextBlockTimestamp', [at() - 1]);
      await world.receipt(await w.writeContract({ address: SELLER_WALLET, abi: x.walletAbi, functionName: 'setMode', args: [m], account: w.account!, chain: foundry } as Parameters<typeof w.writeContract>[0]));
      x.chain.advance(1);
    };
    await mode(WRONG_MAGIC);
    const n = sent();
    const no = await x.chain.submit(s, { via: 'op-1', sender: x.cast.operator.key });
    expect([no.ok ? 'ok' : no.problem.type, sent()]).toEqual(['invalid_signature', n]);
    await mode(0);
    await must(x.chain, x.cast, s);
    expect([(await x.chain.stage(d.id)).stage, (await x.chain.tokenBalance(BUYER_WALLET)) - before]).toEqual(['Refunded', HOLD]);
  }, 120_000);

  async function takenBack(tag: string) {
    const d = await funded(tag);
    const before = await x.chain.tokenBalance(d.terms.buyerPaymentAddress);
    const snap = await world.rpc<Hex>('evm_snapshot', []);
    const s = await d.cancel();
    await must(x.chain, x.cast, s);
    expect([(await x.chain.stage(d.id)).stage, x.chain.escrowState(d.id)?.kind]).toEqual(['Refunded', 'Refunded']);
    expect(await world.rpc<boolean>('evm_revert', [snap])).toBe(true);
    await world.rpc('evm_mine', []);
    x.chain.advance(2);
    await x.chain.resync(d.id);
    expect((await x.chain.stage(d.id)).stage).toBe('Held');
    return { d, s, before };
  }

  it('a chain that takes the cancel back after the operator saw it: the operator does not answer the same cancel as done, and the signed cancel sent again to the contract refunds the buyer', async () => {
    const { d, s, before } = await takenBack('cancel-taken-back');
    const n = sent();
    const again = await x.chain.submit(s, { via: 'op-1', sender: x.cast.operator.key });
    expect(again.ok).toBe(false);
    expect(sent()).toBe(n);
    const tx = await world.send({ key: x.cast.stranger.key, to: world.deployment.rules, data: encodeFunctionData({ abi: world.abis.rules, functionName: 'cancel', args: [termsView(d.terms), cancelView(message(s))] }) }, at());
    expect(tx.status).toBe('success');
    x.chain.advance(2);
    await x.chain.resync(d.id);
    expect((await x.chain.stage(d.id)).stage).toBe('Refunded');
    expect(await x.chain.tokenBalance(d.terms.buyerPaymentAddress)).toBe(before + HOLD);
    expect((await x.chain.state(d.id))?.escrowState).toBe('Refunded');
  }, 120_000);

  it.fails('residual until the reading of blocks a chain takes back reaches contracts-next (crow 1301, crow 1327): after the rewrite the book still says Refunded while the contract holds the deal in Held', async () => {
    const { d } = await takenBack('cancel-taken-back-book');
    expect(x.chain.escrowState(d.id)?.kind).toBe('Held');
  }, 120_000);

  describe("a live operator posts a delivery in its own transaction before a decision or an accept that would carry it, so a cancel cannot overtake work an adjudicator judged (ADR-0073 amendment)", () => {
    let y: Setup;
    beforeAll(async () => {
      const cast = evmCast();
      const { genesis, club } = await evmGenesis({ cast, token: world.deployment.token.toLowerCase(), chainId: world.chainId, rules: world.deployment.rules, start: START, buyer: 100_000_000_000n });
      y = { chain: await EvmSettlement.create(world, genesis, Object.values(cast).map((a) => a.address), { postDeliveryFirst: true }), cast, club, walletAbi: x.walletAbi };
    }, 90_000);
    const carried = async (tag: string) => {
      const d = new EvmDeal(y.chain, y.cast, y.club, tag, PRICE, FEE);
      for (const s of [d.offer(), d.accept(), d.agreeAndFund()]) await must(y.chain, y.cast, s);
      const c = await d.deliver();
      if (c.kind !== 'deliver') throw new Error('unreachable');
      expect(await y.chain.carryDelivery(c.delivery)).toBeNull();
      y.chain.advance(1);
      return d;
    };
    const calls = (id: Hex32, from: number) => y.chain.transactions().slice(from).filter((t) => t.commitmentId === id).map((t) => t.call);
    const n = () => y.chain.transactions().length;

    it("the primary's accept: the delivery lands in its own transaction first, then the accept pays", async () => {
      const d = await carried('post-first-accept');
      const from = n();
      await must(y.chain, y.cast, d.decide('primary', 'accept'));
      expect(calls(d.id, from)).toEqual(['deliver', 'decide']);
      const deliverTx = y.chain.transactions().find((t) => t.commitmentId === d.id && t.call === 'deliver')!.hash;
      expect(y.chain.log().find((e) => e.commitmentId === d.id && e.type === 'delivery.submitted')!.payload['tx']).toBe(deliverTx);
      expect((await y.chain.stage(d.id)).stage).toBe('Released');
    }, 120_000);

    it("the buyer's early accept: the delivery lands in its own transaction first, then the accept pays", async () => {
      const d = await carried('post-first-early');
      const from = n();
      await must(y.chain, y.cast, d.earlyAccept());
      expect(calls(d.id, from)).toEqual(['deliver', 'earlyAccept']);
      expect((await y.chain.stage(d.id)).stage).toBe('Released');
    }, 120_000);

    it('once the delivery is posted, a cancel the seller signed earlier is refused, and nothing is sent', async () => {
      const d = await carried('post-first-cancel');
      const early = await d.cancel();
      await must(y.chain, y.cast, d.decide('primary', 'reject'));
      const before = n();
      const r = await y.chain.submit(early, { via: 'op-1', sender: y.cast.operator.key });
      expect([r.ok ? 'ok' : r.problem.type, n()]).toEqual(['invalid_state', before]);
    }, 120_000);

    it('restore, which every operator world uses on a live chain, always posts first; create, the local measurement world, only when asked', async () => {
      const live = { ...world, clock: 'wall' as const, chainId: world.chainId, deployment: world.deployment, abis: world.abis } as unknown as Parameters<typeof EvmSettlement.restore>[0];
      const { genesis } = await evmGenesis({ cast: y.cast, token: world.deployment.token.toLowerCase(), chainId: world.chainId, rules: world.deployment.rules, start: START, buyer: 1n });
      expect((await EvmSettlement.restore(live, genesis)).postDeliveryFirst).toBe(true);
      expect([y.chain.postDeliveryFirst, x.chain.postDeliveryFirst]).toEqual([true, false]);
    }, 120_000);
  });
});
