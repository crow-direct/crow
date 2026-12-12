import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { commitmentId, encodeStandingSignature, fillView, STANDING_DELIVERY, standingDeliveryFor, type StandingDeliveryBody, holdbackDomain, signMessage, standingOfferView, TAKE, takeTerms, templateDigest, templateFrom, templateHash, templateHashOfView, type Club, type StandingOffer, type TakeFill, type Timestamp, type CommitmentTerms, type Hex32, type Mandate, type TokenAmount, type UnsignedMessage, type AdjudicatorAcceptance } from '@holdback/core';
import { concat, encodeFunctionData, getContractAddress, keccak256, parseAbi, stringToBytes, type Abi, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { foundry } from 'viem/chains';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Submission } from '../src/interface.js';
import { NO_DELIVERY, NO_KEY, acceptanceView, agreeView, mutualView, termsView } from './encode.js';
import { EvmSettlement, RETRY_FIRST_MS, RETRY_FOR_MS, RETRY_MAX_MS } from './evm-settlement.js';
import { must } from './gas.js';
import { ChainSync } from './sync.js';
import { EvmDeal, evmCast, evmGenesis, testActor, type EvmCast } from './testing.js';
import { anvilAvailable, artifact, EvmWorld } from './world.js';

const root = join(import.meta.dirname, '..', '..', '..');
const out = (file: string, name: string) => join(root, 'contracts', 'out', file, `${name}.json`);
const ready =
  anvilAvailable() &&
  existsSync(out('HoldbackRules.sol', 'HoldbackRules')) &&
  existsSync(out('HoldbackStandingSeller.sol', 'HoldbackStandingSeller')) &&
  existsSync(out("ContractSigners.sol", "SwitchWallet"));

const START = '2026-01-01T00:00:00Z';
const CONTRACTS_KEY: Hex = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d';
const contractsDeployer = privateKeyToAccount(CONTRACTS_KEY).address;
const WALLET = getContractAddress({ from: contractsDeployer, nonce: 0n });
const SELLER_CONTRACT = getContractAddress({ from: contractsDeployer, nonce: 1n });
const FORWARDER_CODE: Hex = '0x601c8060095f395ff35f5f601436038060145f375f5f5f3560601c5af1601a575f5ffd5b00';
const FORWARDER = getContractAddress({ from: contractsDeployer, nonce: 2n });
const ERC1271_ABI = parseAbi(['function isValidSignature(bytes32 hash, bytes signature) view returns (bytes4)']);
const CALLBACK_WALLET = getContractAddress({ from: contractsDeployer, nonce: 3n });
const callbackWalletCode = (rules: Hex, expected: Hex): Hex => concat(['0x60688060095f395ff363e4ed077060e01b600052602060006024600073', rules, '0x5afa6000517f', expected, '0x1416605757600080fd5b631626ba7e60e01b60005260206000f3']);

interface Setup {
  chain: EvmSettlement;
  cast: EvmCast;
  club: Club;
  sellerAbi: Abi;
  walletAbi: Abi;
}

describe.skipIf(!ready)(`contract signers on anvil (T-549)${ready ? '' : ' (SKIPPED: needs anvil on PATH and forge build output in contracts/out)'}`, () => {
  let world: EvmWorld;
  beforeAll(async () => {
    world = await EvmWorld.start(root);
  }, 60_000);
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
    for (const [name, agent] of [['wallet', WALLET], ['standing-seller', SELLER_CONTRACT], ['callback-wallet', CALLBACK_WALLET]] as const) {
      const principal = testActor(`${name}-principal`);
      const body = { principal: principal.address, agent, clubId: club.id, scope: { roles: ['buyer', 'seller'], maxPerCommitment: big, maxDaily: big, expiresAt: '2027-01-01T00:00:00Z' }, nonce: keccak256(stringToBytes(`mandate/${name}`)), issuedAt: START } as Omit<Mandate, 'signature'>;
      mandates.push({ ...body, signature: await signMessage(principal.key, domain, { ...body, type: 'Mandate' } as UnsignedMessage) } as Mandate);
    }
    const chain = await EvmSettlement.create(world, { ...genesis, mandates: [...genesis.mandates, ...mandates] }, Object.values(cast).map((a) => a.address));
    const wallet = artifact(root, 'ContractSigners.sol', 'SwitchWallet');
    const seller = artifact(root, 'HoldbackStandingSeller.sol', 'HoldbackStandingSeller');
    const w = world.wallet(CONTRACTS_KEY);
    const at = () => world.rpc('evm_setNextBlockTimestamp', [Math.floor(Date.parse(chain.now()) / 1000)]);
    for (const [a, args] of [[wallet, [cast.buyer.address]], [seller, [cast.seller.address]]] as const) {
      await at();
      const hash = await w.deployContract({ abi: a.abi, bytecode: a.bytecode, args, account: w.account!, chain: foundry } as Parameters<typeof w.deployContract>[0]);
      expect((await world.receipt(hash)).status).toBe('success');
    }
    await at();
    const fwd = await w.sendTransaction({ account: w.account!, chain: foundry, data: FORWARDER_CODE });
    expect((await world.receipt(fwd)).contractAddress?.toLowerCase()).toBe(FORWARDER.toLowerCase());
    const domainOfZero = (await world.publicClient.readContract({ address: world.deployment.rules, abi: world.abis.rules, functionName: 'typedDataHash', args: [`0x${'0'.repeat(64)}`] })) as Hex;
    await at();
    const cb = await w.sendTransaction({ account: w.account!, chain: foundry, data: callbackWalletCode(world.deployment.rules, domainOfZero) });
    expect((await world.receipt(cb)).contractAddress?.toLowerCase()).toBe(CALLBACK_WALLET.toLowerCase());
    expect(await world.publicClient.call({ to: CALLBACK_WALLET, data: encodeFunctionData({ abi: ERC1271_ABI, functionName: 'isValidSignature', args: [`0x${'0'.repeat(64)}`, '0x'] }) }).then((r) => r.data?.slice(0, 10))).toBe('0x1626ba7e');
    expect((await world.publicClient.getCode({ address: WALLET }))?.length).toBeGreaterThan(2);
    expect((await world.publicClient.getCode({ address: SELLER_CONTRACT }))?.length).toBeGreaterThan(2);
    return { chain, cast, club, sellerAbi: seller.abi, walletAbi: wallet.abi };
  }

  const submit = (chain: EvmSettlement, cast: EvmCast, s: Submission) => chain.submit(s, { via: 'op-1', sender: cast.operator.key });
  const txCount = () => world.publicClient.getTransactionCount({ address: evmCast().operator.address });

  const walletDeal = (x: Setup, tag: string) => new EvmDeal(x.chain, x.cast, x.club, tag, undefined, undefined, { payment: x.cast.buyer, payout: x.cast.seller.address }, { buyer: WALLET });

  async function take(x: Setup, tag: string, withDelivery?: StandingDeliveryBody): Promise<{ deal: EvmDeal; blob: Hex; terms: CommitmentTerms; template: StandingOffer; fill: TakeFill; keySignature: Hex }> {
    const draft = new EvmDeal(x.chain, x.cast, x.club, tag, undefined, undefined, undefined, { seller: SELLER_CONTRACT, sellerPayoutAddress: x.cast.seller.address });
    const template = templateFrom(draft.terms, { rules: world.deployment.rules, expiresAt: new Date(Date.parse(draft.terms.createdAt) + 86_400_000).toISOString().replace('.000Z', 'Z') as Timestamp, offerId: `offer/${tag}`, ...(withDelivery ? { delivery: withDelivery } : {}) });
    const fill: TakeFill = { buyer: draft.terms.buyer, buyerPaymentAddress: draft.terms.buyerPaymentAddress, buyerEncryptionPublicKey: draft.terms.buyerEncryptionPublicKey, nonceSeed: keccak256(stringToBytes(`seed/${tag}`)), createdAt: draft.terms.createdAt };
    const terms = takeTerms(template, fill, SELLER_CONTRACT);
    const deal = new EvmDeal(x.chain, x.cast, x.club, tag, undefined, undefined, undefined, { seller: SELLER_CONTRACT, sellerPayoutAddress: x.cast.seller.address, nonce: terms.nonce, settlement: terms.settlement });
    expect(deal.terms).toEqual(terms);
    const read = <T>(functionName: string, args: unknown[]) => world.publicClient.readContract({ address: SELLER_CONTRACT, abi: x.sellerAbi, functionName, args }) as Promise<T>;
    expect(await read<Hex32>('templateHash', [standingOfferView(template)])).toBe(templateHash(template));
    expect(templateHashOfView(standingOfferView(template))).toBe(templateHash(template));
    expect(await read<Hex32>('commitmentId', [await read('termsOf', [standingOfferView(template), fillView(fill)])])).toBe(commitmentId(terms));
    const keySignature = await privateKeyToAccount(x.cast.seller.key).sign({ hash: templateDigest(template, SELLER_CONTRACT, world.chainId) });
    return { deal, blob: encodeStandingSignature(TAKE, template, keySignature, fill), terms, template, fill, keySignature };
  }

  const takeOffer = (t: { deal: EvmDeal; blob: Hex; terms: CommitmentTerms }, over: Partial<CommitmentTerms> = {}): Submission => {
    const terms = { ...t.terms, ...over };
    return { kind: 'offer', commitment: { ...terms, id: commitmentId(terms), signatures: { seller: t.blob } } };
  };

  it('a take of a standing offer is read through ERC-1271, accepted, funded, delivered with the key and settled by the primary', async () => {
    const x = await setup();
    const t = await take(x, 'take-happy');
    expect(t.blob.length).toBeGreaterThan(132);
    await must(x.chain, x.cast, takeOffer(t));
    await must(x.chain, x.cast, t.deal.accept());
    await must(x.chain, x.cast, t.deal.agreeAndFund());
    expect((await x.chain.stage(t.deal.id)).stage).toBe('Held');
    const sub = await t.deal.deliver();
    if (sub.kind !== 'deliver') throw new Error('unreachable');
    expect(await x.chain.carryDelivery(sub.delivery)).toBeNull();
    x.chain.advance(1);
    await must(x.chain, x.cast, t.deal.decide('primary', 'accept'));
    expect((await x.chain.stage(t.deal.id)).stage).toBe('Released');
    expect(await x.chain.tokenBalance(x.cast.seller.address)).toBe(BigInt(t.deal.terms.price.amount));
    expect(await x.chain.tokenBalance(SELLER_CONTRACT)).toBe(0n);
    expect(await x.chain.replayCheck()).toMatchObject({ ok: true });
  }, 120_000);

  it('attack.take-changes-a-fixed-field: a take with a changed price, payout address or adjudicator is refused before any transaction', async () => {
    const x = await setup();
    const t = await take(x, 'take-changed');
    const before = await txCount();
    for (const over of [
      { price: { ...t.terms.price, amount: '1' } as TokenAmount },
      { sellerPayoutAddress: x.cast.stranger.address },
      { adjudication: { ...t.terms.adjudication, adjudicator: x.cast.stranger.address } },
      { buyerEncryptionPublicKey: 'changed-key' },
    ]) {
      const r = await submit(x.chain, x.cast, takeOffer(t, over));
      expect(r.ok ? 'ok' : [r.problem.type, r.problem.detail]).toEqual(['invalid_signature', 'the seller did not sign these terms']);
    }
    expect(await txCount()).toBe(before);
    expect(await x.chain.state(t.deal.id)).toBeNull();
    await must(x.chain, x.cast, takeOffer(t));
  }, 120_000);

  it('neutrality.standing-seller-refund-by-agreement: the seller contract approves its key\'s signature on a full refund, and the node relays it', async () => {
    const x = await setup();
    const t = await take(x, 'take-refund');
    await must(x.chain, x.cast, takeOffer(t));
    await must(x.chain, x.cast, t.deal.accept());
    await must(x.chain, x.cast, t.deal.agreeAndFund());
    const payment = await x.chain.tokenBalance(x.cast.buyer.address);
    await must(x.chain, x.cast, t.deal.mutual(0n, false));
    expect((await x.chain.stage(t.deal.id)).stage).toBe('Settled');
    expect(await x.chain.tokenBalance(x.cast.buyer.address)).toBe(payment + BigInt(t.deal.terms.price.amount) + BigInt(t.deal.terms.adjudication.fee.amount));
  }, 120_000);

  it('a contract buyer: the wallet agrees, accepts early and is paid back by agreement, each read through ERC-1271', async () => {
    const x = await setup();
    const d = walletDeal(x, 'wallet-early');
    await must(x.chain, x.cast, d.offer());
    await must(x.chain, x.cast, d.accept());
    await must(x.chain, x.cast, d.agreeAndFund());
    expect((await x.chain.stage(d.id)).stage).toBe('Held');
    await must(x.chain, x.cast, d.deliver());
    await must(x.chain, x.cast, d.earlyAccept());
    expect((await x.chain.stage(d.id)).stage).toBe('Released');
    expect(await x.chain.keysFor(d.id, WALLET)).toHaveLength(1);

    const r = walletDeal(x, 'wallet-refund');
    await must(x.chain, x.cast, r.offer());
    await must(x.chain, x.cast, r.accept());
    await must(x.chain, x.cast, r.agreeAndFund());
    await must(x.chain, x.cast, r.mutual(0n, false));
    expect((await x.chain.stage(r.id)).stage).toBe('Settled');
  }, 120_000);

  it("a contract buyer's agreement with a changed field, or a wallet that answers no, is refused before any transaction", async () => {
    const x = await setup();
    const d = walletDeal(x, 'wallet-changed');
    await must(x.chain, x.cast, d.offer());
    await must(x.chain, x.cast, d.accept());
    const s = await d.agreeAndFund();
    if (s.kind !== 'agree_and_fund') throw new Error('unreachable');
    const before = await txCount();
    const changed = await submit(x.chain, x.cast, { ...s, agree: { ...s.agree, expiresAt: d.terms.timing.fundBy } });
    expect(changed.ok ? 'ok' : changed.problem.type).toBe('invalid_signature');
    const w = world.wallet(CONTRACTS_KEY);
    const mode = async (m: number) => {
      await world.rpc('evm_setNextBlockTimestamp', [Math.floor(Date.parse(x.chain.now()) / 1000)]);
      expect((await world.receipt(await w.writeContract({ address: WALLET, abi: x.walletAbi, functionName: 'setMode', args: [m], account: w.account!, chain: foundry }))).status).toBe('success');
    };
    await mode(1);
    const refused = await submit(x.chain, x.cast, s);
    expect(refused.ok ? 'ok' : refused.problem.type).toBe('invalid_signature');
    expect(await txCount()).toBe(before);
    expect((await x.chain.stage(d.id)).stage).toBe('None');
    await mode(0);
    await must(x.chain, x.cast, s);
    expect((await x.chain.stage(d.id)).stage).toBe('Held');
  }, 120_000);

  it("a contract buyer whose ERC-1271 answer calls the rules contract is accepted off chain as on chain, at the agreement and when followed at its block (T-645)", async () => {
    const x = await setup();
    const sync = new ChainSync(x.chain);
    await sync.pass();
    const d = new EvmDeal(x.chain, x.cast, x.club, 'callback-wallet', undefined, undefined, { payment: x.cast.buyer, payout: x.cast.seller.address }, { buyer: CALLBACK_WALLET });
    await must(x.chain, x.cast, d.offer());
    await must(x.chain, x.cast, d.accept());
    await must(x.chain, x.cast, d.agreeAndFund());
    expect((await x.chain.stage(d.id)).stage).toBe('Held');
    await sync.pass();
    const s = await d.mutual(0n, false);
    if (s.kind !== 'mutual_settle') throw new Error('unreachable');
    const call = encodeFunctionData({ abi: world.abis.rules, functionName: 'mutualSettle', args: [termsView(d.terms), mutualView(s.message), NO_DELIVERY, NO_KEY] });
    expect((await world.send({ key: x.cast.stranger.key, to: FORWARDER, data: concat([world.deployment.rules, call]) }, Math.floor(Date.parse(x.chain.now()) / 1000) + 1)).status).toBe('success');
    expect(await sync.pass()).toMatchObject({ applied: 1, behind: 0 });
    expect(x.chain.escrowState(d.id)?.kind).toBe('Settled');
  }, 120_000);

  describe('a contract buyer funded through another contract while the RPC provider fails (T-677)', () => {
    const client = () => world.publicClient as unknown as { getCode: (...a: unknown[]) => Promise<unknown> };
    const blockNotFound = () => Object.assign(new Error('Requested resource not found.\n\nDetails: block not found: 0xbb2585'), { name: 'ResourceNotFoundRpcError', code: -32001 });
    const timedOut = () => Object.assign(new Error('The request took too long to respond.'), { name: 'TimeoutError' });

    async function fundedThroughForwarder(x: Setup, tag: string) {
      const sync = new ChainSync(x.chain);
      await sync.pass();
      const d = walletDeal(x, tag);
      await must(x.chain, x.cast, d.offer());
      await must(x.chain, x.cast, d.accept());
      const served = x.chain.log().find((e) => e.commitmentId === d.id && e.type === 'adjudicator.accepted')!.payload['acceptance'] as AdjudicatorAcceptance;
      const sellerSignature = x.chain.log().find((e) => e.commitmentId === d.id && e.type === 'commitment.offered')!.payload['sellerSignature'] as Hex;
      const af = await d.agreeAndFund();
      if (af.kind !== 'agree_and_fund') throw new Error('unreachable');
      const call = encodeFunctionData({ abi: world.abis.rules, functionName: 'agreeAndFund', args: [termsView(d.terms), sellerSignature, acceptanceView(served), agreeView(af.agree), { signature: af.funding.signature }] });
      const sent = await world.send({ key: x.cast.stranger.key, to: FORWARDER, data: concat([world.deployment.rules, call]) }, Math.floor(Date.parse(x.chain.now()) / 1000) + 1);
      expect(sent.status).toBe('success');
      expect((await x.chain.stage(d.id)).stage).toBe('Held');
      return { d, sync, sent };
    }

    async function failing<T>(fail: (n: number) => Error | null, f: () => Promise<T>): Promise<{ value: T; calls: number }> {
      const c = client();
      const getCode = c.getCode;
      let calls = 0;
      c.getCode = async (...a: unknown[]) => {
        const e = fail(calls++);
        if (e) throw e;
        return getCode.apply(world.publicClient, a);
      };
      try {
        return { value: await f(), calls };
      } finally {
        c.getCode = getCode;
      }
    }

    const mine = async (x: Setup, seconds: number) => {
      x.chain.advance(seconds);
      await world.rpc('evm_mine', [Math.floor(Date.parse(x.chain.now()) / 1000) + 1]);
    };

    it('a block the provider has not seen yet leaves the funding unapplied, not behind; the next pass after the backoff applies it once', async () => {
      const x = await setup();
      const { d, sync, sent } = await fundedThroughForwarder(x, 'retry-block-not-found');
      const seq = x.chain.log().length;
      const first = await failing(() => blockNotFound(), () => sync.pass());
      expect(first.value).toMatchObject({ applied: 0, behind: 0, retry: 1 });
      expect(x.chain.escrowState(d.id)!.kind).not.toBe('Held');
      expect(x.chain.applied(d.id, sent.hash)).toBe(false);
      expect(x.chain.lag(d.id)).toMatch(new RegExp(`^Catching up with the chain: .*${sent.hash}.*block not found`));
      expect(x.chain.behindStage(d.id)).toEqual({ stage: 'Held' });
      await mine(x, RETRY_FIRST_MS / 1000);
      expect(await sync.pass()).toMatchObject({ applied: 1, behind: 0, retry: 0 });
      expect(x.chain.escrowState(d.id)!.kind).toBe('Held');
      expect(x.chain.lag(d.id)).toBeNull();
      const funded = x.chain.log().filter((e) => e.commitmentId === d.id && e.seq >= seq && e.type === 'hold.funded');
      expect(funded).toHaveLength(1);
      expect(funded[0]!.payload['tx']).toBe(sent.hash);
      await mine(x, 1);
      expect(await sync.pass()).toMatchObject({ applied: 0, behind: 0, retry: 0 });
      expect(x.chain.log().filter((e) => e.commitmentId === d.id && e.type === 'hold.funded')).toHaveLength(1);
    }, 120_000);

    it('a provider timeout is retried the same way', async () => {
      const x = await setup();
      const { d, sync } = await fundedThroughForwarder(x, 'retry-timeout');
      expect((await failing(() => timedOut(), () => sync.pass())).value).toMatchObject({ applied: 0, behind: 0, retry: 1 });
      await mine(x, RETRY_FIRST_MS / 1000);
      expect(await sync.pass()).toMatchObject({ applied: 1, behind: 0 });
      expect(x.chain.escrowState(d.id)!.kind).toBe('Held');
    }, 120_000);

    it('a later transaction for the deal waits behind the one being retried, and both apply in chain order; nothing is skipped or applied twice', async () => {
      const x = await setup();
      const { d, sync, sent } = await fundedThroughForwarder(x, 'retry-order');
      expect((await failing(() => blockNotFound(), () => sync.pass())).value).toMatchObject({ retry: 1, behind: 0 });
      const m = ((await d.mutual(0n, false)) as { message: Parameters<typeof mutualView>[0] }).message;
      x.chain.advance(1);
      const settle = await world.send({ key: x.cast.seller.key, to: world.deployment.rules, data: encodeFunctionData({ abi: world.abis.rules, functionName: 'mutualSettle', args: [termsView(d.terms), mutualView(m), NO_DELIVERY, NO_KEY] }) }, Math.floor(Date.parse(x.chain.now()) / 1000) + 1);
      expect(settle.status).toBe('success');
      expect((await x.chain.stage(d.id)).stage).toBe('Settled');
      const early = await sync.pass();
      expect(early).toMatchObject({ applied: 0, behind: 0 });
      expect(early!.retry).toBeGreaterThanOrEqual(1);
      expect(x.chain.applied(d.id, settle.hash)).toBe(false);
      expect(x.chain.behindStage(d.id)).toEqual({ stage: 'Held' });
      await mine(x, RETRY_FIRST_MS / 1000);
      expect(await sync.pass()).toMatchObject({ applied: 2, behind: 0, retry: 0 });
      expect(x.chain.escrowState(d.id)!.kind).toBe('Settled');
      const steps = x.chain.log().filter((e) => e.commitmentId === d.id && typeof e.payload['tx'] === 'string').map((e) => [e.type, e.payload['tx']]);
      const fundAt = steps.findIndex(([t]) => t === 'hold.funded');
      const settleAt = steps.findIndex(([, h]) => h === settle.hash);
      expect(steps[fundAt]![1]).toBe(sent.hash);
      expect(fundAt).toBeGreaterThanOrEqual(0);
      expect(settleAt).toBeGreaterThan(fundAt);
      expect(steps.filter(([t]) => t === 'hold.funded')).toHaveLength(1);
      for (const [i, e] of x.chain.log().entries()) {
        expect(e.seq).toBe(i);
        if (i > 0) expect(e.prevHash).toBe(x.chain.log()[i - 1]!.hash);
      }
    }, 120_000);

    it('a provider that keeps failing puts the deal behind after the stated ceiling, with the tries in the notice', async () => {
      const x = await setup();
      const { d, sync, sent } = await fundedThroughForwarder(x, 'retry-ceiling');
      const run = await failing(() => blockNotFound(), async () => {
        const reports = [await sync.pass()];
        await mine(x, 2);
        reports.push(await sync.pass());
        await mine(x, RETRY_FIRST_MS / 1000);
        reports.push(await sync.pass());
        await mine(x, RETRY_FOR_MS / 1000);
        reports.push(await sync.pass());
        return reports;
      });
      expect(run.value.map((r) => [r!.retry > 0, r!.behind])).toEqual([[true, 0], [true, 0], [true, 0], [false, 1]]);
      expect(x.chain.behindStage(d.id)).toMatchObject({ stage: 'Held' });
      expect(x.chain.lag(d.id)).toMatch(new RegExp(`^Behind the chain: .*${sent.hash}.*tried 3 times over ${2 + RETRY_FIRST_MS / 1000 + RETRY_FOR_MS / 1000} s`));
      expect(x.chain.applied(d.id, sent.hash)).toBe(true);
    }, 120_000);

    it('an error that is not the provider\'s, such as a read that answers wrongly, still puts the deal behind at once', async () => {
      const x = await setup();
      const { d, sync } = await fundedThroughForwarder(x, 'retry-not-transport');
      expect((await failing(() => new Error('the rules contract 0x00 has no code'), () => sync.pass())).value).toMatchObject({ applied: 0, retry: 0, behind: 1 });
      expect(x.chain.lag(d.id)).toMatch(/^Behind the chain: this node could not rebuild transaction .*has no code/);
    }, 120_000);

    type Req = { method: string; params?: unknown[] };
    const rpcClient = () => world.publicClient as unknown as { request: (a: Req) => Promise<unknown> };
    const dealScan = (a: Req) => a.method === 'eth_getLogs' && Array.isArray((a.params?.[0] as { topics?: unknown } | undefined)?.topics);

    async function intercept<T>(on: (a: Req) => Error | null, f: () => Promise<T>): Promise<T> {
      const c = rpcClient();
      const request = c.request;
      c.request = async (a: Req) => {
        const e = on(a);
        if (e) throw e;
        return request.call(world.publicClient, a);
      };
      try {
        return await f();
      } finally {
        c.request = request;
      }
    }

    async function forward(x: Setup, d: EvmDeal) {
      const served = x.chain.log().find((e) => e.commitmentId === d.id && e.type === 'adjudicator.accepted')!.payload['acceptance'] as AdjudicatorAcceptance;
      const sellerSignature = x.chain.log().find((e) => e.commitmentId === d.id && e.type === 'commitment.offered')!.payload['sellerSignature'] as Hex;
      const af = await d.agreeAndFund();
      if (af.kind !== 'agree_and_fund') throw new Error('unreachable');
      const call = encodeFunctionData({ abi: world.abis.rules, functionName: 'agreeAndFund', args: [termsView(d.terms), sellerSignature, acceptanceView(served), agreeView(af.agree), { signature: af.funding.signature }] });
      const sent = await world.send({ key: x.cast.stranger.key, to: FORWARDER, data: concat([world.deployment.rules, call]) }, Math.floor(Date.parse(x.chain.now()) / 1000) + 1);
      expect(sent.status).toBe('success');
      return sent;
    }

    it('attack.T-677-reorg-drops-retried-tx: a reorg that removes the transaction being retried ends the retry within the stated ceiling; the deal does not stay "Catching up" for good', async () => {
      const x = await setup();
      const snap = await world.rpc<Hex>('evm_snapshot', []);
      const { d, sync, sent } = await fundedThroughForwarder(x, 'attack-retry-reorg');
      expect((await failing(() => blockNotFound(), () => sync.pass())).value).toMatchObject({ retry: 1, behind: 0 });
      expect(await world.rpc<boolean>('evm_revert', [snap])).toBe(true);
      expect(await world.publicClient.getTransactionReceipt({ hash: sent.hash }).catch(() => null)).toBeNull();
      for (let i = 0; i < 4; i++) await mine(x, 1);
      await mine(x, RETRY_FIRST_MS / 1000);
      await sync.pass();
      await mine(x, RETRY_FOR_MS / 1000);
      await sync.pass();
      await mine(x, RETRY_MAX_MS / 1000);
      await sync.pass();
      let scans = 0;
      await mine(x, 1);
      await intercept((a) => {
        if (dealScan(a)) scans++;
        return null;
      }, () => sync.pass());
      expect.soft(x.chain.lag(d.id) ?? '').not.toMatch(/^Catching up with the chain/);
      expect.soft(scans).toBe(0);
    }, 120_000);

    it('attack.T-677-retry-read-fails-without-backoff: when the retry pass itself cannot read the deal\'s transactions, the node waits out a backoff before it reads the deal again, instead of rescanning its whole history on every pass', async () => {
      const x = await setup();
      const { sync } = await fundedThroughForwarder(x, 'attack-retry-no-backoff');
      let scans = 0;
      const limited = () => Object.assign(new Error('HTTP request failed. Status: 429'), { name: 'HttpRequestError', status: 429 });
      await failing(() => blockNotFound(), async () => {
        expect(await sync.pass()).toMatchObject({ retry: 1, behind: 0 });
        for (let i = 0; i < 4; i++) {
          await mine(x, 1);
          await sync.pass();
        }
        await intercept((a) => (dealScan(a) ? (scans++, limited()) : null), async () => {
          await mine(x, RETRY_FIRST_MS / 1000);
          for (let i = 0; i < 4; i++) {
            expect(await sync.pass()).toMatchObject({ behind: 0 });
            await mine(x, 1);
          }
        });
      });
      expect(scans).toBeLessThanOrEqual(2);
    }, 120_000);

    it('attack.T-677-timeout-relay-while-retrying: after the deliver-by deadline, the buyer\'s reclaim through this node is relayed or refused with the catching-up notice, not failed with an internal divergence error, while the funding is being retried', async () => {
      const x = await setup();
      const sync = new ChainSync(x.chain);
      await sync.pass();
      const at = (s: number) => new Date(Date.parse(x.chain.now()) + s * 1000).toISOString().replace('.000Z', 'Z') as Timestamp;
      const timing = { offerExpiresAt: at(300), fundBy: at(400), deliverBy: at(600), judgeBy: at(800), fallbackBy: at(1000), appealWindowSec: 0, appealDecideSec: 300, rejectGraceSec: 0, maxSubmissions: 1 };
      const d = new EvmDeal(x.chain, x.cast, x.club, 'attack-retry-timeout', undefined, undefined, { payment: x.cast.buyer, payout: x.cast.seller.address }, { buyer: WALLET, timing } as Partial<CommitmentTerms>);
      await must(x.chain, x.cast, d.offer());
      await must(x.chain, x.cast, d.accept());
      await forward(x, d);
      expect((await x.chain.stage(d.id)).stage).toBe('Held');
      await failing(() => blockNotFound(), async () => {
        expect(await sync.pass()).toMatchObject({ retry: 1, behind: 0 });
        await mine(x, 620);
        expect(await sync.pass()).toMatchObject({ behind: 0 });
      });
      expect(x.chain.lag(d.id)).toMatch(/^Catching up with the chain/);
      x.chain.advance(2);
      const r = await x.chain.trigger(d.id, 'reclaim', { via: 'op-1', sender: x.cast.operator.key }).catch((e: unknown) => ({ thrown: (e as Error).message }));
      expect(r).not.toHaveProperty('thrown');
      if ('ok' in r && !r.ok) expect(r.problem.detail).toMatch(/^Catching up with the chain/);
    }, 120_000);

    it('T-677 control for attack.T-677-timeout-relay-while-retrying: the same reclaim relays when the deal is behind the chain instead', async () => {
      const x = await setup();
      const sync = new ChainSync(x.chain);
      await sync.pass();
      const at = (s: number) => new Date(Date.parse(x.chain.now()) + s * 1000).toISOString().replace('.000Z', 'Z') as Timestamp;
      const timing = { offerExpiresAt: at(300), fundBy: at(400), deliverBy: at(600), judgeBy: at(800), fallbackBy: at(1000), appealWindowSec: 0, appealDecideSec: 300, rejectGraceSec: 0, maxSubmissions: 1 };
      const d = new EvmDeal(x.chain, x.cast, x.club, 'control-behind-timeout', undefined, undefined, { payment: x.cast.buyer, payout: x.cast.seller.address }, { buyer: WALLET, timing } as Partial<CommitmentTerms>);
      await must(x.chain, x.cast, d.offer());
      await must(x.chain, x.cast, d.accept());
      await forward(x, d);
      expect((await failing(() => new Error('the rules contract 0x00 has no code'), () => sync.pass())).value).toMatchObject({ behind: 1 });
      await mine(x, 620);
      x.chain.advance(2);
      const r = await x.chain.trigger(d.id, 'reclaim', { via: 'op-1', sender: x.cast.operator.key });
      expect(r.ok).toBe(true);
      expect((await x.chain.stage(d.id)).stage).not.toBe('Held');
    }, 120_000);

    it('attack.T-677-partial-read-then-retry: a provider that fails on the second read inside one rebuild leaves no event behind, and the retry applies the funding once with an intact hash chain', async () => {
      const x = await setup();
      const { d, sync, sent } = await fundedThroughForwarder(x, 'attack-retry-partial');
      const count = (type: string) => x.chain.log().filter((e) => e.commitmentId === d.id && e.type === type).length;
      const before = { events: x.chain.log().length };
      const first = await failing((n) => (n === 1 ? timedOut() : null), () => sync.pass());
      expect(first.calls).toBeGreaterThanOrEqual(2);
      expect(first.value).toMatchObject({ applied: 0, behind: 0, retry: 1 });
      expect(x.chain.log().length).toBe(before.events);
      const kept = x.chain.drain().books.find(([id]) => id === d.id)?.[1];
      expect(kept?.retry).toMatchObject({ tx: sent.hash, tries: 1 });
      expect(kept?.chainTxs ?? []).not.toContain(sent.hash.toLowerCase());
      await mine(x, RETRY_FIRST_MS / 1000);
      expect(await sync.pass()).toMatchObject({ applied: 1, behind: 0, retry: 0 });
      expect(count('hold.funded')).toBe(1);
      expect(count('adjudicator.accepted')).toBe(1);
      expect(count('commitment.agreed')).toBe(1);
      const after = x.chain.drain().books.find(([id]) => id === d.id)?.[1];
      expect(after?.retry).toBeUndefined();
      expect(after?.chainTxs ?? []).toContain(sent.hash.toLowerCase());
      for (const [i, e] of x.chain.log().entries()) {
        expect(e.seq).toBe(i);
        if (i > 0) expect(e.prevHash).toBe(x.chain.log()[i - 1]!.hash);
      }
    }, 120_000);
  });

  it("residual 13: a contract buyer's settlement sent through another contract is read at its block and followed, not left behind", async () => {
    const x = await setup();
    const sync = new ChainSync(x.chain);
    await sync.pass();
    const d = walletDeal(x, 'wallet-forwarded');
    await must(x.chain, x.cast, d.offer());
    await must(x.chain, x.cast, d.accept());
    await must(x.chain, x.cast, d.agreeAndFund());
    await sync.pass();
    const s = await d.mutual(0n, false);
    if (s.kind !== 'mutual_settle') throw new Error('unreachable');
    const call = encodeFunctionData({ abi: world.abis.rules, functionName: 'mutualSettle', args: [termsView(d.terms), mutualView(s.message), NO_DELIVERY, NO_KEY] });
    const sent = await world.send({ key: x.cast.stranger.key, to: FORWARDER, data: concat([world.deployment.rules, call]) }, Math.floor(Date.parse(x.chain.now()) / 1000) + 1);
    expect(sent.status).toBe('success');
    expect(await sync.pass()).toMatchObject({ applied: 1, behind: 0 });
    expect(x.chain.escrowState(d.id)?.kind).toBe('Settled');
  }, 120_000);

  it('attack.follower-signer-read-fails-open: a key parties\' settlement sent through another contract is followed while every code read fails', async () => {
    const x = await setup();
    const sync = new ChainSync(x.chain);
    await sync.pass();
    const d = new EvmDeal(x.chain, x.cast, x.club, 'keys-forwarded');
    await must(x.chain, x.cast, d.offer());
    await must(x.chain, x.cast, d.accept());
    await must(x.chain, x.cast, d.agreeAndFund());
    await sync.pass();
    const s = await d.mutual(0n, false);
    if (s.kind !== 'mutual_settle') throw new Error('unreachable');
    const call = encodeFunctionData({ abi: world.abis.rules, functionName: 'mutualSettle', args: [termsView(d.terms), mutualView(s.message), NO_DELIVERY, NO_KEY] });
    expect((await world.send({ key: x.cast.stranger.key, to: FORWARDER, data: concat([world.deployment.rules, call]) }, Math.floor(Date.parse(x.chain.now()) / 1000) + 1)).status).toBe('success');
    const client = world.publicClient as { getCode: (...a: unknown[]) => Promise<unknown> };
    const getCode = client.getCode;
    client.getCode = async () => {
      throw Object.assign(new Error('HTTP request failed. Status: 429'), { name: 'HttpRequestError' });
    };
    try {
      expect(await sync.pass()).toMatchObject({ applied: 1, behind: 0 });
    } finally {
      client.getCode = getCode;
    }
    expect(x.chain.escrowState(d.id)?.kind).toBe('Settled');
  }, 120_000);
  it("neutrality.standing-delivery-carried-by-decision: a take's standing delivery, approved by the template alone, rides on the primary's accept and settles", async () => {
    const x = await setup();
    const c = x.cast;
    const file: StandingDeliveryBody = {
      ciphertext: { uri: 'sim://blobs/standing-file', sha256: `sha256:${'c'.repeat(64)}`, bytes: 100, cipher: 'aes-256-gcm' },
      plaintextSha256: `sha256:${'d'.repeat(64)}`,
      plaintextMime: 'text/csv',
      encryptedKeys: [c.primary.address, c.fallback.address, c.appeal.address].map((recipient) => ({ recipient, scheme: 'x25519-xsalsa20poly1305' as const, ciphertext: 'ZW52ZWxvcGU' })),
      submittedAt: '2026-01-01T00:00:00Z',
    };
    const t = await take(x, 'take-standing-file', file);
    await must(x.chain, c, takeOffer(t));
    await must(x.chain, c, t.deal.accept());
    await must(x.chain, c, t.deal.agreeAndFund());
    const d = { ...standingDeliveryFor(t.template, t.deal.id)!, signature: encodeStandingSignature(STANDING_DELIVERY, t.template, t.keySignature, t.fill) };
    expect(await x.chain.carryDelivery(d)).toBeNull();
    t.deal.delivery = d;
    x.chain.advance(1);
    await must(x.chain, c, t.deal.decide('primary', 'accept'));
    expect((await x.chain.stage(t.deal.id)).stage).toBe('Released');
    expect(await x.chain.tokenBalance(c.seller.address)).toBe(BigInt(t.deal.terms.price.amount));
  }, 120_000);
  it('the differential check holds for a template with dispute offsets: the contract counts disputeBy from the take, and the windows pass through', async () => {
    const x = await setup();
    const draft = new EvmDeal(x.chain, x.cast, x.club, 'take-dispute', undefined, undefined, undefined, { seller: SELLER_CONTRACT, sellerPayoutAddress: x.cast.seller.address });
    const at = Date.parse(draft.terms.createdAt);
    const iso = (ms: number) => new Date(ms).toISOString().replace('.000Z', 'Z') as Timestamp;
    const timing = { ...draft.terms.timing, disputeBy: iso(at + 5_400_000), disputeJudgeSec: 600, disputeFallbackSec: 900 };
    const template = templateFrom({ ...draft.terms, timing }, { rules: world.deployment.rules, expiresAt: iso(at + 86_400_000), offerId: 'offer/take-dispute' });
    expect(template.terms.timing).toMatchObject({ disputeBy: 5_400, disputeJudgeSec: 600, disputeFallbackSec: 900 });
    for (const later of [0, 3_600]) {
      const fill: TakeFill = { buyer: draft.terms.buyer, buyerPaymentAddress: draft.terms.buyerPaymentAddress, buyerEncryptionPublicKey: draft.terms.buyerEncryptionPublicKey, nonceSeed: keccak256(stringToBytes(`seed/dispute/${later}`)), createdAt: iso(at + later * 1000) };
      const terms = takeTerms(template, fill, SELLER_CONTRACT);
      expect(terms.timing.disputeBy).toBe(iso(at + later * 1000 + 5_400_000));
      const read = <T>(functionName: string, args: unknown[]) => world.publicClient.readContract({ address: SELLER_CONTRACT, abi: x.sellerAbi, functionName, args }) as Promise<T>;
      expect(await read<Hex32>('templateHash', [standingOfferView(template)])).toBe(templateHash(template));
      expect(templateHashOfView(standingOfferView(template))).toBe(templateHash(template));
      expect(await read<Hex32>('commitmentId', [await read('termsOf', [standingOfferView(template), fillView(fill)])])).toBe(commitmentId(terms));
    }
  }, 120_000);
});
