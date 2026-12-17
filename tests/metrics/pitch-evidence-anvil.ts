import { createRequire } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Agent } from '../../examples/agent.ts';
import { RoundChain, termsTuple, type TxRecord } from '../../examples/e2e-chain.ts';
import { deliveryTuple } from '../../examples/e2e-scenarios-direct.ts';
import { ENV, WORLD, root } from '../../examples/e2e-world.ts';
import { serveTwoOrigins, type TwoOrigins } from '../../examples/two-origins.ts';
import { deliveryHashOf, ERC3009_TYPES, freshNonce, fundingNonceOf, pinOf, typedDataFile, typedOf } from '../../examples/verify.ts';
import { releasedKey, NO_DELIVERY, NO_KEY } from '../../packages/settlement/evm/encode.ts';

type J = any; // eslint-disable-line @typescript-eslint/no-explicit-any
type Hex = `0x${string}`;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const secs = (iso: string) => BigInt(Date.parse(iso) / 1000);
export const freshKey = (): Hex => `0x${Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('hex')}`;
export const PRICE_UNITS = 25_000_000n;
const CHECKS = [{ id: 'cols', type: 'csv_columns_exact', required: true, columns: ['customer_id', 'email'] }];
export const CSV = 'customer_id,email\n1,ada@example.com\n';
const TIMING = { judgeWithinSec: 30, fallbackWithinSec: 30, appealWindowSec: 0, appealDecideSec: 30 };

export interface Party {
  agent: Agent;
  key: Hex;
}

export interface Apart {
  payer: Party;
  payout: string;
}

export interface LocalDeal {
  id: Hex;
  terms: J;
  buyer: Party;
  seller: Party;
  delivery: J | null;
}

export class LocalWorld {
  ticking = true;
  private loop: Promise<void> = Promise.resolve();
  stopped = false;

  private constructor(
    readonly anvil: J,
    readonly world: J,
    readonly served: TwoOrigins,
    readonly deployment: J,
    readonly chain: RoundChain,
    readonly discovery: J,
  ) {}

  static async start(): Promise<LocalWorld> {
    const fromDemo = createRequire(join(root, 'apps/demo-cloud/package.json'));
    const fromExamples = createRequire(join(root, 'examples/package.json'));
    const evm = await import(pathToFileURL(fromDemo.resolve('@holdback/settlement/evm')).href);
    const live = await import(pathToFileURL(fromDemo.resolve('@holdback/settlement/live')).href);
    const demo = await import(pathToFileURL(fromExamples.resolve('@holdback/demo-cloud')).href);
    const viemAccounts = await import(pathToFileURL(fromExamples.resolve('viem/accounts')).href);
    const anvil = await evm.EvmWorld.start(root, { blockTimeSec: 1, token: 'test-usdc' });
    const d = anvil.deployment;
    const deployment = {
      chainId: anvil.chainId, fromBlock: Number(d.fromBlock),
      token: { address: d.token, name: anvil.tokenDomain.name, version: anvil.tokenDomain.version, symbol: 'tUSDC', decimals: 6 },
      escrow: d.escrow, erc3009Collector: d.erc3009Collector, multicall: d.multicall, rules: d.rules, beacon: d.beacon, expiryMarginSec: Number(anvil.expiryMargin), appliesCure: anvil.appliesCure, appliesCancel: anvil.appliesCancel,
    };
    const account = viemAccounts.mnemonicToAccount('test test test test test test test test test test test junk', { addressIndex: 1 });
    const relayerKey = `0x${Buffer.from(account.getHdKey().privateKey).toString('hex')}`;
    const chainLive = new live.LiveChain({ deployment, rpcUrls: [anvil.rpcUrl], relayerKey, pollMs: 200, rebroadcastMs: 10_000, mintBatchMs: 200 });
    const world = await demo.PublicWorld.open({ storage: new demo.MemoryStorage(), env: ENV, ...WORLD, live: { chain: chainLive }, requireLiveJudges: false });
    const served = await serveTwoOrigins(world);
    const chain = await RoundChain.open(anvil.rpcUrl, deployment as J);
    const lw = new LocalWorld(anvil, world, served, deployment, chain, null);
    lw.tick();
    for (const end = Date.now() + 120_000; !world.ready() && Date.now() < end; ) await sleep(250);
    if (!world.ready()) throw new Error('the demo world on anvil was not ready within 120 s');
    (lw as J).discovery = await (await fetch(`${served.urls[0]}/.well-known/holdback.json`)).json();
    return lw;
  }

  tick(): void {
    this.ticking = true;
    this.loop = (async () => {
      while (this.ticking && !this.stopped) {
        await this.world.work();
        await sleep(200);
      }
    })();
  }

  async pause(): Promise<void> {
    this.ticking = false;
    await this.loop;
  }

  async stopOperators(): Promise<void> {
    await this.pause();
    this.stopped = true;
    await this.served.close();
  }

  async close(): Promise<void> {
    if (!this.stopped) await this.stopOperators();
    await this.anvil.stop();
  }

  pin() {
    return pinOf(this.deployment);
  }

  async party(wei = 10n ** 18n, o: { faucet?: boolean } = {}): Promise<Party> {
    const key = freshKey();
    const pin = this.pin();
    const agent = new Agent([...this.served.urls], key, crypto.getRandomValues(new Uint8Array(32)), pin.domain, pin.chain);
    if (o.faucet !== false) await agent.call('POST', '/v1/faucet', { address: agent.address });
    if (wei > 0n) await this.rpc('anvil_setBalance', [agent.address, `0x${wei.toString(16)}`]);
    return { agent, key };
  }

  async rpc(method: string, params: unknown[]): Promise<J> {
    const r = await fetch(this.anvil.rpcUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
    const body = (await r.json()) as J;
    if (body.error) throw new Error(`${method}: ${body.error.message}`);
    return body.result;
  }

  async warpTo(iso: string): Promise<void> {
    const block = await this.chain.client.getBlock();
    const want = secs(iso) + 1n;
    if (want > block.timestamp) await this.rpc('evm_setNextBlockTimestamp', [Number(want)]);
    await this.rpc('evm_mine', []);
  }

  async chainNowMs(): Promise<number> {
    return Number((await this.chain.client.getBlock()).timestamp) * 1000;
  }

  async expiry(sec = 3600): Promise<string> {
    return new Date((await this.chainNowMs()) + sec * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z');
  }

  async balances(addresses: string[]): Promise<Record<string, bigint>> {
    const h = await this.chain.holdings(addresses);
    return Object.fromEntries(Object.entries(h).map(([a, x]) => [a.toLowerCase(), BigInt(x.token)]));
  }

  async stage(id: Hex): Promise<string> {
    return (await this.chain.deal(id)).stage;
  }

  async until(agent: Agent, id: Hex, states: string[], ms = 60_000): Promise<string> {
    for (const end = Date.now() + ms; Date.now() < end; await sleep(250)) {
      const seen = await Promise.all(agent.sources().map((api) => agent.call('GET', `/v1/commitments/${id}`, undefined, api)));
      if (seen.every((s: J) => states.includes(s.escrowState))) return seen[0].escrowState;
    }
    throw new Error(`${id} did not reach ${states.join(' or ')} within ${ms / 1000} s`);
  }

  async deal(o: { buyer?: Party; seller?: Party; fund?: boolean; apart?: Apart } = {}): Promise<LocalDeal> {
    if (!this.ticking) this.tick();
    const buyer = o.buyer ?? (await this.party());
    const seller = o.seller ?? (await this.party());
    const a = (role: string) => this.discovery.demo.adjudicators.find((x: J) => x.role === role).address;
    const given = {
      template: 'checks-only', clubId: this.discovery.demo.clubId, seller: seller.agent.address,
      buyer: { address: buyer.agent.address, encryptionPublicKey: buyer.agent.encryptionPublicKey, ...(o.apart ? { paymentAddress: o.apart.payer.agent.address } : {}) },
      ...(o.apart ? { sellerPayoutAddress: o.apart.payout } : {}),
      adjudicators: { primary: a('primary'), fallback: a('fallback'), appeal: a('appeal') },
      price: { token: this.pin().token.id, amount: PRICE_UNITS.toString() },
      deliverable: { kind: 'dataset', description: `customers.csv, T-425 deal ${freshNonce().slice(2, 10)}`, format: 'text/csv' },
      checks: CHECKS, cureCap: 0, timing: TIMING,
    };
    const offer = o.apart ? await seller.agent.offerDirect(given) : await seller.agent.offer(given);
    await this.until(buyer.agent, offer.id, ['AcceptedByAdjudicator']);
    if (o.fund === false) return { id: offer.id, terms: offer.terms, buyer, seller, delivery: null };
    const hold = PRICE_UNITS + BigInt(offer.terms.adjudication.fee.amount);
    if (o.apart) {
      const payer = o.apart.payer.agent;
      const { prepared, intent, slots } = await buyer.agent.prepareAgreeAndFund(offer.terms, hold + 10_000_000n, { paymentAddress: payer.address });
      const outside: Record<string, Hex> = {};
      for (const sl of slots.filter((x) => x.signer === payer.address)) outside[sl.slot] = await payer.account.signTypedData(typedDataFile(sl.typed));
      await buyer.agent.submitAgreeAndFund(prepared, intent, outside);
    } else await buyer.agent.agreeAndFund(offer.terms, hold + 10_000_000n);
    await this.until(buyer.agent, offer.id, ['Held']);
    return { id: offer.id, terms: offer.terms, buyer, seller, delivery: null };
  }

  async deliver(deal: LocalDeal, o: { judge?: boolean; content?: string } = {}): Promise<void> {
    if (o.judge) {
      if (!this.ticking) this.tick();
    } else await this.pause();
    deal.delivery = (await deal.seller.agent.deliverAndShare(deal.terms, new TextEncoder().encode(o.content ?? CSV))).delivery;
  }

  async earlyAcceptDirect(deal: LocalDeal, signer: Party, sender: Hex): Promise<TxRecord> {
    const d = deal.delivery!;
    const m = { commitmentId: deal.id, buyer: deal.terms.buyer, attempt: d.attempt, deliveryHash: deliveryHashOf(d), afterReject: false, nonce: freshNonce(), expiresAt: await this.expiry() };
    const signature = await signer.agent.account.signTypedData(typedOf('EarlyAccept', m, signer.agent.domain));
    const proof = releasedKey(d, deal.terms.buyer);
    if (!proof) throw new Error('the delivery commits no key for the buyer');
    return this.chain.send(sender, 'rules', 'earlyAccept', [termsTuple(deal.terms), { attempt: m.attempt, deliveryHash: m.deliveryHash, afterReject: m.afterReject, nonce: m.nonce, expiresAt: secs(m.expiresAt), signature }, deliveryTuple(d), d.signature, proof]);
  }

  async drain(leaked: Party, to: string, sender: Hex): Promise<bigint> {
    const from = leaked.agent.address;
    const value = (await this.balances([from]))[from]!;
    if (value === 0n) return 0n;
    const pin = this.pin().chain!;
    const nonce = freshNonce();
    const validBefore = BigInt(Math.floor((await this.chainNowMs()) / 1000) + 3600);
    const signature = await leaked.agent.account.signTypedData({
      domain: pin.tokenDomain, types: { TransferWithAuthorization: ERC3009_TYPES.TransferWithAuthorization }, primaryType: 'TransferWithAuthorization',
      message: { from, to, value, validAfter: 0n, validBefore, nonce },
    } as J);
    const tx = await this.chain.send(sender, 'token', 'transferWithAuthorization', [from, to, value, 0n, validBefore, nonce, signature]);
    if (tx.status !== 'success') throw new Error('the transfer reverted');
    return value;
  }

  async mutualDirect(deal: LocalDeal, signer: Party, payTo: string, sender: Hex): Promise<TxRecord> {
    const d = deal.delivery;
    const m = {
      commitmentId: deal.id, deliveryHash: d ? deliveryHashOf(d) : null, releaseKey: false, afterReject: false, nonce: freshNonce(),
      payouts: [{ to: payTo, amount: deal.terms.price }], expiresAt: await this.expiry(),
    };
    const sig = await signer.agent.account.signTypedData(typedOf('MutualSettlement', m, signer.agent.domain));
    const view = {
      hasDelivery: d !== null, deliveryHash: m.deliveryHash ?? `0x${'00'.repeat(32)}`, payouts: [{ to: payTo, amount: BigInt(deal.terms.price.amount) }],
      releaseKey: false, afterReject: m.afterReject, nonce: m.nonce, expiresAt: secs(m.expiresAt), buyerSignature: sig, sellerSignature: sig,
    };
    return this.chain.send(sender, 'rules', 'mutualSettle', [termsTuple(deal.terms), view, d ? deliveryTuple(d) : NO_DELIVERY, NO_KEY]);
  }

  async fundDirect(deal: LocalDeal, agreer: Party, funder: Party, sender: Hex): Promise<TxRecord> {
    const t = deal.terms;
    const pin = this.pin().chain!;
    const sellerSig = await deal.buyer.agent.trusted(`/v1/commitments/${deal.id}/terms`, (x) => x.signatures?.seller ?? null);
    const acc = await deal.buyer.agent.trusted(`/v1/commitments/${deal.id}/events?limit=200`, (x) => x.items.find((e: J) => e.type === 'adjudicator.accepted')?.payload?.acceptance ?? null);
    const hold = BigInt(t.price.amount) + BigInt(t.adjudication.fee.amount);
    const agree = { commitmentId: deal.id, buyer: t.buyer, nonce: freshNonce(), expiresAt: t.timing.offerExpiresAt };
    const agreeSig = await agreer.agent.account.signTypedData(typedOf('Agree', agree, agreer.agent.domain));
    const fundSig = await funder.agent.account.signTypedData({
      domain: pin.tokenDomain, types: { ReceiveWithAuthorization: ERC3009_TYPES.ReceiveWithAuthorization }, primaryType: 'ReceiveWithAuthorization',
      message: { from: t.buyerPaymentAddress, to: pin.collector, value: hold, validAfter: 0n, validBefore: secs(t.timing.fundBy), nonce: fundingNonceOf(t, deal.id, pin) },
    } as J);
    return this.chain.send(sender, 'rules', 'agreeAndFund', [
      termsTuple(t), sellerSig,
      { seedCommitment: acc.seedCommitment, bondReserved: BigInt(acc.bondReserved.amount), nonce: acc.nonce, expiresAt: secs(acc.expiresAt), signature: acc.signature },
      { nonce: agree.nonce, expiresAt: secs(agree.expiresAt), signature: agreeSig },
      { signature: fundSig },
    ]);
  }

  async triggerDirect(deal: LocalDeal, fn: 'reclaim' | 'triggerFallback' | 'triggerDefault', sender: Hex): Promise<TxRecord> {
    return this.chain.send(sender, 'rules', fn, [termsTuple(deal.terms)]);
  }
}

export function revertOf(e: unknown): string {
  const msg = String((e as Error)?.message ?? e);
  const named = /\b(WrongStage|TooEarly|DeadlinePassed|MessageExpired|InvalidMessage|BadSignature|BadKeyProof|Unrepresentable|BadSeed)\b/.exec(msg)?.[1];
  return named ?? /reverted with the following reason:\s*([^\n]+)/.exec(msg)?.[1]?.trim() ?? msg.split('\n')[0]!.slice(0, 120);
}
