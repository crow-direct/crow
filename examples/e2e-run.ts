import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { BaseError, ContractFunctionRevertedError, recoverTypedDataAddress, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { Agent } from './agent.ts';
import { SEPOLIA, type DeploymentFile } from './deployments.ts';
import { RoundChain, type TxRecord } from './e2e-chain.ts';
import { printable, roundEncryptionKey, roundKey, type MoneyRole, type Role } from './e2e-keys.ts';
import { commitmentIdOf, freshNonce, fundingNonceOf, jcs, knownPins, operatorFeeNonceOf, operatorFeeOf, Refusal, servedDomain, typedOf, verifyPrepared, type Intent, type Pin } from './verify.ts';

type J = any; // eslint-disable-line @typescript-eslint/no-explicit-any

export const short = (h: string) => `${h.slice(0, 8)}...${h.slice(-4)}`;
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const lowerHex = (v: J): J => JSON.parse(JSON.stringify(v), (_k, x) => (typeof x === 'string' && /^0x[0-9a-fA-F]+$/.test(x) ? x.toLowerCase() : x));
export const same = (a: J, b: J) => jcs(lowerHex(a)) === jcs(lowerHex(b));

export class Waits extends Error {
  readonly tasks: string[];
  constructor(tasks: string[], why: string) {
    super(`waits for ${tasks.join(' and ')}: ${why}`);
    this.tasks = tasks;
  }
}

export interface RoundOptions {
  operators: string[];
  seed: string;
  rpcUrl: string;
  t220?: boolean;
  homepage?: boolean;
  trySeller?: string;
  tryBundleUrl?: string;
  log?: (line: string) => void;
}

export interface Demo {
  clubId: string;
  token: string;
  symbol: string;
  adjudicators: { primary: string; fallback: string; appeal: string };
  minWindowSec: number;
  feeSchedule: J | null;
}

export class Round {
  readonly o: RoundOptions;
  readonly pin: Pin;
  readonly demo: Demo;
  readonly chain: RoundChain | undefined;
  readonly status: J[];
  private readonly agents = new Map<string, Agent>();

  private constructor(o: RoundOptions, pin: Pin, demo: Demo, chain: RoundChain | undefined, status: J[]) {
    this.o = o;
    this.pin = pin;
    this.demo = demo;
    this.chain = chain;
    this.status = status;
  }

  static async open(o: RoundOptions): Promise<Round> {
    const reader = new Agent(o.operators, roundKey(o.seed, 'master'), roundEncryptionKey(o.seed, 'master'));
    const found: J = await reader.trusted('/.well-known/holdback.json', (x) => ({ domain: x.domain, demo: x.demo ? { clubId: x.demo.clubId, token: x.demo.token?.id, adjudicators: x.demo.adjudicators, minWindowSec: x.demo.minWindowSec } : null, fees: x.fees?.operator ?? null }));
    const pin = knownPins().find((p) => same(p.domain, found.domain));
    if (!pin) throw new Refusal(`refusing to sign: the operators serve ${servedDomain(found.domain, knownPins())}, not one pinned here`);
    if (!found.demo?.clubId || found.demo.token !== pin.token.id) throw new Error(`these operators run no ${pin.token.symbol} demo (discovery has no demo.clubId or demo.token ${pin.token.id})`);
    const role = (r: string): string => {
      const a = found.demo.adjudicators?.find((x: J) => x.role === r)?.address;
      if (!a) throw new Error(`discovery names no ${r} adjudicator under demo.adjudicators`);
      return String(a).toLowerCase();
    };
    const demo: Demo = {
      clubId: found.demo.clubId, token: pin.token.id, symbol: pin.token.symbol,
      adjudicators: { primary: role('primary'), fallback: role('fallback'), appeal: role('appeal') },
      minWindowSec: Number(found.demo.minWindowSec ?? 60), feeSchedule: found.fees,
    };
    let chain: RoundChain | undefined;
    if (pin.chain) {
      const env = process.env['HOLDBACK_DEPLOYMENT'];
      const deployments = [SEPOLIA, env ? (JSON.parse(env) as DeploymentFile) : null].filter((d): d is DeploymentFile => d !== null);
      const deployment = deployments.find((d) => d.rules.toLowerCase() === pin.domain.verifyingContract.toLowerCase());
      if (!deployment) throw new Error(`no deployment file pins the rules contract ${pin.domain.verifyingContract}`);
      chain = await RoundChain.open(o.rpcUrl, deployment, pin.chain.explorer);
    }
    const status = await Promise.all(reader.sources().map(async (api) => ({ origin: new URL(api).origin, ...(await reader.call('GET', '/v1/status', undefined, api)) })));
    return new Round(o, pin, demo, chain, status);
  }

  get operators(): string[] {
    return this.o.operators;
  }

  get t220(): boolean {
    return this.o.t220 === true;
  }

  agent(role: Role, relay = 0): Agent {
    const key = `${role}/${relay}`;
    let a = this.agents.get(key);
    if (!a) {
      const ops = [...this.o.operators.slice(relay), ...this.o.operators.slice(0, relay)];
      a = new Agent(ops, roundKey(this.o.seed, role), roundEncryptionKey(this.o.seed, role), this.pin.domain, this.pin.chain);
      this.agents.set(key, a);
    }
    return a;
  }

  key(role: Role): Hex {
    return roundKey(this.o.seed, role);
  }

  address(role: Role): string {
    return this.agent(role).address;
  }

  moneyKey(role: MoneyRole): Hex {
    return roundKey(this.o.seed, role);
  }

  moneyAddress(role: MoneyRole): string {
    return privateKeyToAccount(this.moneyKey(role)).address.toLowerCase();
  }

  amount(base: string | bigint): string {
    const v = BigInt(base);
    const neg = v < 0n;
    const a = neg ? -v : v;
    const frac = (a % 1_000_000n).toString().padStart(6, '0').replace(/0+$/, '');
    return `${neg ? '-' : ''}${a / 1_000_000n}${frac ? `.${frac}` : ''} ${this.demo.symbol}`;
  }
}

export interface Check {
  name: string;
  ok: boolean;
  detail: string;
  label: 'measured' | 'inferred';
}

export interface DealRecord {
  label: string;
  id: Hex;
  relay: string;
  transactions: Array<TxRecord & { steps: string[]; link: string; sentBy: string }>;
  chain?: { stage: string; attempt: number; payment: { collected: boolean; capturable: string; refundable: string }; block?: number };
  operators?: { views: Array<{ origin: string; escrowState: string; appealState?: string; events: number; head: string | null }>; agree: boolean };
  balances: { before: Record<string, Holding>; after?: Record<string, Holding> };
  fromBlock?: number;
  flows?: Record<string, Holding>;
  buyerOpened?: boolean;
  notes: string[];
}
export type Holding = { token: string; bond: string; free: string };

export interface Deal {
  label: string;
  id: Hex;
  terms: J;
  buyer: Agent;
  seller: Agent;
  record: DealRecord;
  operatorFee?: bigint;
  hold?: bigint;
  delivery?: J;
  payer?: Hex;
  sent: Array<{ step: string; tx: TxRecord }>;
}

export type Status = 'pass' | 'fail' | 'waits' | 'error';

export class Run {
  readonly round: Round;
  readonly scenario: string;
  readonly title: string;
  step = 'start';
  readonly checks: Check[] = [];
  readonly deals: DealRecord[] = [];
  readonly notes: string[] = [];
  readonly attachments: Record<string, string> = {};
  readonly startedAt = new Date().toISOString();
  error?: string;
  waitsFor: string[] = [];

  constructor(round: Round, scenario: string, title: string) {
    this.round = round;
    this.scenario = scenario;
    this.title = title;
  }

  say(text: string): void {
    (this.round.o.log ?? console.log)(`[${this.scenario}] ${this.step.padEnd(9)} ${text}`);
  }

  check(name: string, ok: boolean, detail: string, label: Check['label'] = 'measured'): boolean {
    this.checks.push({ name, ok, detail, label });
    this.say(`${ok ? 'ok  ' : 'FAIL'} ${name}: ${detail}${label === 'inferred' ? ' (inferred)' : ''}`);
    return ok;
  }

  note(text: string): void {
    this.notes.push(text);
    this.say(`note ${text}`);
  }

  result(endedAt = new Date().toISOString()): J {
    const status: Status = this.error ? (this.waitsFor.length ? 'waits' : 'error') : this.checks.every((c) => c.ok) ? 'pass' : 'fail';
    return {
      scenario: this.scenario, title: this.title, status, startedAt: this.startedAt, endedAt,
      ...(this.error ? { stoppedAt: this.step, error: this.error } : {}), waitsFor: this.waitsFor,
      deployment: this.round.chain ? { chainId: this.round.chain.deployment.chainId, rules: this.round.chain.deployment.rules, explorer: this.round.chain.explorer ?? null } : { chainId: this.round.pin.domain.chainId, rules: null, explorer: null },
      domain: this.round.pin.domain, operators: this.round.status, checks: this.checks, deals: this.deals, notes: this.notes, attachments: this.attachments,
    };
  }
}

export async function retry<T>(read: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await read();
    } catch (e) {
      const transient = e instanceof TypeError || e instanceof SyntaxError || /internal|rate_limited|unavailable|fetch failed|timed? ?out|ECONNRESET|50\d|429/i.test(String((e as Error).message));
      if (!transient || attempt === 4) throw e;
      await sleep(1000 * 2 ** (attempt - 1));
    }
  }
}

export function reason(e: unknown): string {
  const reverted = e instanceof BaseError ? (e.walk((x) => x instanceof ContractFunctionRevertedError) as ContractFunctionRevertedError | null) : null;
  const name = reverted?.data?.errorName;
  return `${printable(e)}${name ? ` (${name})` : ''}`;
}

export const get = (agent: Agent, path: string, api = agent.operators[0]): Promise<J> => retry(() => agent.call('GET', path, undefined, api));

export async function until(run: Run, agent: Agent, id: Hex, states: string[], timeoutMs: number): Promise<J> {
  let seen: J[] = [];
  for (const end = Date.now() + timeoutMs; Date.now() < end; await sleep(1000)) {
    seen = await Promise.all(agent.sources().map((api) => get(agent, `/v1/commitments/${id}`, api)));
    if (seen.every((s) => states.includes(s.escrowState))) return seen[0];
  }
  const notices = [...new Set(seen.flatMap((s) => s.notices ?? []))];
  throw new Error(`${short(id)} still ${seen.map((s) => s.escrowState).join(' / ')} after ${timeoutMs / 1000} s, waiting for ${states.join(' or ')}${notices.length ? `; the operators say: ${notices.join(' | ')}` : ''}`);
}

export async function waitPast(run: Run, agent: Agent, iso: string, marginSec = 2): Promise<void> {
  const at = Date.parse(iso) + marginSec * 1000;
  for (let now = await retry(() => agent.settlementNow()); now < at; now = await retry(() => agent.settlementNow())) await sleep(Math.min(5000, at - now));
}

export async function trigger(run: Run, deal: Deal, kind: string, timeoutMs = 120_000): Promise<J> {
  for (const end = Date.now() + timeoutMs; ; await sleep(3000)) {
    try {
      return await deal.buyer.call('POST', `/v1/commitments/${deal.id}/triggers/${kind}`, {});
    } catch (e) {
      if (!/invalid_state: .*(has not passed|too ?early)/i.test((e as Error).message) || Date.now() > end) throw e;
    }
  }
}

export async function eventsOf(agent: Agent, id: Hex, api: string): Promise<J[]> {
  const out: J[] = [];
  let cursor: string | null = null;
  do {
    const page: J = await get(agent, `/v1/commitments/${id}/events?limit=200${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`, api);
    out.push(...page.items);
    cursor = page.nextCursor;
  } while (cursor);
  return out.sort((a, b) => a.seq - b.seq);
}

export async function holdings(run: Run, addresses: readonly string[], at?: bigint): Promise<Record<string, Holding>> {
  const { chain } = run.round;
  if (chain) return chain.holdings(addresses, at);
  const reader = run.round.agent('master');
  const out: Record<string, Holding> = {};
  for (const a of addresses) {
    const token = (await retry(() => reader.trusted(`/v1/balances/${a}`, (x) => x.amount))) as string;
    const pool = await reader.trusted(`/v1/adjudicators/${a}`, (x) => x.pool ?? null).catch(() => null);
    const bond = BigInt(pool?.junior?.amount ?? '0');
    out[a.toLowerCase()] = { token, bond: bond.toString(), free: (bond - BigInt(pool?.reserved?.amount ?? '0')).toString() };
  }
  return out;
}

export async function holdingsNow(run: Run, addresses: readonly string[]): Promise<Record<string, Holding>> {
  const { chain } = run.round;
  return holdings(run, addresses, chain ? await chain.fresh() : undefined);
}

export async function operatorView(run: Run, agent: Agent, id: Hex): Promise<NonNullable<DealRecord['operators']>> {
  const views = await Promise.all(
    agent.sources().map(async (api) => {
      const [s, events] = await Promise.all([get(agent, `/v1/commitments/${id}`, api), eventsOf(agent, id, api)]);
      return { origin: new URL(api).origin, escrowState: s.escrowState, appealState: s.appealState, events: events.length, head: events.at(-1)?.hash ?? null };
    }),
  );
  const agree = views.every((v) => v.escrowState === views[0]!.escrowState && v.events === views[0]!.events && v.head === views[0]!.head);
  return { views, agree };
}

export async function ensureFunds(run: Run, role: Role, need: bigint): Promise<void> {
  const { round } = run;
  const agent = round.agent(role);
  const member = async () => ((await agent.trusted(`/v1/agents/${agent.address}`, (x) => x.mandates ?? []).catch(() => [])) as J[]).some((m) => m.clubId === round.demo.clubId);
  const balance = async () => BigInt((await holdingsNow(run, [agent.address]))[agent.address]!.token);
  if (!(await member()) || (await balance()) < need) {
    try {
      const grant = await agent.call('POST', '/v1/faucet', { address: agent.address });
      run.say(`faucet: ${role} ${short(agent.address)} admitted to ${grant.clubId}, granted ${round.amount(grant.granted.amount)}`);
    } catch (e) {
      run.say(`faucet: ${role} ${short(agent.address)} refused (${reason(e)})`);
    }
  }
  if (!(await member())) throw new Error(`${role} ${agent.address} holds no mandate in ${round.demo.clubId}, and the faucet did not admit it`);
  const held = await balance();
  if (held >= need) return;
  if (!round.chain) throw new Error(`${role} holds ${round.amount(held)}, needs ${round.amount(need)}, and the faucet is spent`);
  const minted = await round.chain.mint(round.key(role), agent.address, need - held);
  run.say(`minted ${round.amount(need - held)} to ${role} from its own key: ${round.chain.link(minted.tx)} (${minted.gasUsed} gas)`);
}

export interface OfferSpec {
  label: string;
  template: 'default' | 'checks-only';
  deliverable: J;
  price: string;
  checks?: J[];
  rubric?: J;
  cureCap?: number;
  timing?: Record<string, number>;
  adjudicators?: { primary: string; fallback: string; appeal: string };
  relay?: number;
  money?: boolean;
}

export const shortWindows = (run: Run, extra: Record<string, number> = {}) => {
  const m = run.round.demo.minWindowSec;
  return { judgeWithinSec: m, fallbackWithinSec: m, appealWindowSec: 0, appealDecideSec: m, ...extra };
};

export async function offer(run: Run, spec: OfferSpec, parties: readonly string[]): Promise<Deal> {
  const { round } = run;
  const relay = spec.relay ?? 0;
  const seller = round.agent('seller', relay);
  const buyer = round.agent('buyer', relay);
  await ensureFunds(run, 'seller', 0n);
  await ensureFunds(run, 'buyer', 0n);
  const from = round.chain ? await round.chain.fresh() : undefined;
  const before = await holdings(run, parties, from);
  run.step = 'offer';
  const offered = await seller.offer({
    disclosure: 'public',
    template: spec.template, clubId: round.demo.clubId, seller: seller.address,
    buyer: { address: buyer.address, encryptionPublicKey: buyer.encryptionPublicKey, ...(spec.money ? { paymentAddress: round.moneyAddress('buyer-payment') } : {}) },
    ...(spec.money ? { sellerPayoutAddress: round.moneyAddress('seller-payout') } : {}),
    adjudicators: spec.adjudicators ?? round.demo.adjudicators, price: { token: round.demo.token, amount: spec.price },
    deliverable: spec.deliverable, ...(spec.checks ? { checks: spec.checks } : {}), ...(spec.rubric ? { rubric: spec.rubric } : {}), ...(spec.cureCap === undefined ? {} : { cureCap: spec.cureCap }), timing: spec.timing ?? shortWindows(run),
  });
  const record: DealRecord = { label: spec.label, id: offered.id, relay: new URL(seller.operators[0]!).origin, transactions: [], balances: { before }, ...(from === undefined ? {} : { fromBlock: Number(from) }), notes: [] };
  run.deals.push(record);
  run.say(`${short(offered.id)} ${offered.state.escrowState}: ${spec.label}, ${round.amount(spec.price)}, relayed by ${record.relay}`);
  return { label: spec.label, id: offered.id, terms: offered.terms, buyer, seller, record, sent: [], ...(spec.money ? { payer: round.moneyKey('buyer-payment') } : {}) };
}

export async function checkTerms(run: Run, deal: Deal): Promise<void> {
  run.step = 'check';
  const { id: servedId, signatures, ...served } = await deal.buyer.trusted(`/v1/commitments/${deal.id}/terms`);
  if (!same(served, deal.terms)) throw new Refusal('refusing to agree: the terms the operators serve are not the ones the seller sent');
  if (commitmentIdOf(deal.terms) !== deal.id || String(servedId).toLowerCase() !== deal.id) throw new Refusal('refusing to agree: the commitment ID does not match the terms');
  const signer = await recoverTypedDataAddress({ ...typedOf('CommitmentTerms', deal.terms, deal.buyer.domain), signature: signatures?.seller });
  if (signer.toLowerCase() !== deal.seller.address) throw new Refusal("refusing to agree: the seller's signature does not recover to the seller");
  run.say('the buyer: same terms on every operator, ID recomputed, seller signature recovers');
}

export async function openDeal(run: Run, spec: OfferSpec, parties: readonly string[]): Promise<Deal> {
  const deal = await offer(run, spec, parties);
  run.step = 'accepted';
  await until(run, deal.buyer, deal.id, ['AcceptedByAdjudicator'], 120_000);
  run.say(`AcceptedByAdjudicator on every operator`);
  await checkTerms(run, deal);
  return deal;
}

export async function refreshBefore(run: Run, deal: Deal, address: string): Promise<void> {
  const a = address.toLowerCase();
  if (a in deal.record.balances.before) deal.record.balances.before[a] = (await holdingsNow(run, [a]))[a]!;
}

async function fundPayer(run: Run, deal: Deal, need: bigint): Promise<void> {
  const { round } = run;
  const payer = privateKeyToAccount(deal.payer!).address.toLowerCase();
  const held = BigInt((await holdingsNow(run, [payer]))[payer]!.token);
  if (held < need) {
    let now = held;
    try {
      const grant = await deal.buyer.call('POST', '/v1/faucet', { address: payer });
      run.say(`faucet: the payment address ${short(payer)} granted ${round.amount(grant.granted.amount)}`);
      now = BigInt((await holdingsNow(run, [payer]))[payer]!.token);
    } catch (e) {
      if (!round.chain) throw e;
      run.say(`faucet: no grant for the payment address ${short(payer)}: ${(e as Error).message.slice(0, 200)}`);
    }
    if (now < need) {
      if (!round.chain) throw new Error(`the payment address holds ${round.amount(now)}, needs ${round.amount(need)}, and the faucet is spent`);
      const minted = await round.chain.mint(round.key('buyer'), payer, need - now);
      run.say(`minted ${round.amount(need - now)} to the payment address ${short(payer)} from the buyer's key: ${round.chain.link(minted.tx)} (${minted.gasUsed} gas)`);
    }
  }
  await refreshBefore(run, deal, payer);
}

async function agreeAndFundFrom(buyer: Agent, buyerKey: Hex, payerKey: Hex, terms: J, maxTotal: bigint): Promise<J> {
  const payer = privateKeyToAccount(payerKey);
  const signer = privateKeyToAccount(buyerKey);
  if (signer.address.toLowerCase() !== buyer.address) throw new Error(`the buyer's key signs for ${signer.address}, not the agent's ${buyer.address}`);
  const schedule = await buyer.operatorFeeSchedule();
  const id = commitmentIdOf(terms);
  const c = buyer.chain;
  const nonces = { agreeNonce: freshNonce(), fundingNonce: c ? fundingNonceOf(terms, id, c) : freshNonce() };
  const feeNonce = c ? operatorFeeNonceOf(id) : freshNonce();
  const prepared = await buyer.call('POST', '/v1/prepare/agree-and-fund', { commitmentId: id, ...nonces, ...(schedule ? { operatorFeeNonce: feeNonce } : {}) });
  const intent = { kind: 'agree-and-fund', terms, me: buyer.address, paymentAddress: payer.address, encryptionPublicKey: buyer.encryptionPublicKey, maxTotal, ...nonces, ...(schedule ? { operatorFee: { schedule, nonce: feeNonce } } : {}), ...(c ? { chain: c } : {}) } as Intent;
  const now = await buyer.settlementNow();
  const mine = verifyPrepared(prepared, intent, buyer.address, buyer.domain, now);
  const theirs = verifyPrepared(prepared, intent, payer.address, buyer.domain, now);
  if (theirs.toSign.length === 0) throw new Refusal(`refusing to fund: no slot of the prepared funding is the payment address ${payer.address}'s to sign`);
  const body = mine.body;
  for (const [s, account] of [...mine.toSign.map((x) => [x, signer] as const), ...theirs.toSign.map((x) => [x, payer] as const)]) {
    const keys = s.slot.split('.');
    const parent = keys.slice(0, -1).reduce((o: J, k: string) => o[k], body);
    parent[keys.at(-1)!] = await account.signTypedData(s.typed);
  }
  return buyer.call('POST', mine.path, body);
}

export async function fund(run: Run, deal: Deal): Promise<void> {
  const { round } = run;
  const t = deal.terms;
  const schedule = await deal.buyer.operatorFeeSchedule();
  const operatorFee = schedule ? operatorFeeOf(t.price, schedule) : 0n;
  const hold = BigInt(t.price.amount) + BigInt(t.adjudication.fee.amount);
  if (deal.payer) await fundPayer(run, deal, hold + operatorFee);
  else {
    await ensureFunds(run, 'buyer', hold + operatorFee);
    await refreshBefore(run, deal, deal.buyer.address);
  }
  run.step = 'fund';
  const held = deal.payer ? await agreeAndFundFrom(deal.buyer, round.key('buyer'), deal.payer, t, hold + operatorFee) : await deal.buyer.agreeAndFund(t, hold + operatorFee);
  if (held.escrowState !== 'Held' || held.hold?.amount?.amount !== hold.toString()) throw new Error(`expected Held with ${hold} base units, got ${held.escrowState} ${jcs(held.hold?.amount ?? null)}`);
  deal.operatorFee = operatorFee;
  deal.hold = hold;
  run.say(`Held: ${round.amount(hold)} held (price ${round.amount(t.price.amount)} + adjudication fee ${round.amount(t.adjudication.fee.amount)}), operator fee ${round.amount(operatorFee)}`);
}

export async function deliver(run: Run, deal: Deal, content: string): Promise<void> {
  run.step = 'deliver';
  await until(run, deal.seller, deal.id, ['Held'], 120_000);
  const { state, delivery } = await deal.seller.deliverAndShare(deal.terms, new TextEncoder().encode(content));
  deal.delivery = delivery;
  run.say(`${state.escrowState}: ${delivery.ciphertext.bytes} encrypted bytes, the key sealed to ${delivery.encryptedKeys.length - 1} adjudicators and the buyer`);
}

export async function buyerOpens(run: Run, deal: Deal, expected: string): Promise<boolean> {
  run.step = 'open';
  try {
    const opened = await deal.buyer.openDelivery(deal.id);
    deal.record.buyerOpened = opened === expected;
  } catch (e) {
    run.say(`the buyer could not open the work: ${reason(e)}`);
    deal.record.buyerOpened = false;
  }
  return deal.record.buyerOpened;
}

export async function buyerKeys(deal: Deal): Promise<number[]> {
  return Promise.all(deal.buyer.sources().map(async (api) => (await get(deal.buyer, `/v1/commitments/${deal.id}/key?recipient=${deal.buyer.address}`, api)).items.length));
}

export async function finish(run: Run, deal: Deal): Promise<void> {
  const { round } = run;
  run.step = 'evidence';
  const r = deal.record;
  const reader = round.agent('master');
  const events = await eventsOf(reader, deal.id, reader.operators[0]!);
  const steps = new Map<string, string[]>();
  for (const e of events) if (typeof e.payload?.tx === 'string') steps.set(e.payload.tx.toLowerCase(), [...(steps.get(e.payload.tx.toLowerCase()) ?? []), e.type]);
  for (const s of deal.sent) steps.set(s.tx.tx.toLowerCase(), [...(steps.get(s.tx.tx.toLowerCase()) ?? []), s.step]);
  let at: bigint | undefined;
  if (round.chain) {
    const sentBy = new Map(deal.sent.map((s) => [s.tx.tx.toLowerCase(), 'round']));
    r.transactions = [];
    for (const [tx, kinds] of steps) {
      const rec = await round.chain.transaction(tx as Hex);
      r.transactions.push({ ...rec, steps: kinds, link: round.chain.link(tx), sentBy: sentBy.get(tx) ?? 'operator' });
    }
    const first = r.fromBlock ?? Math.min(...r.transactions.map((t) => t.block));
    if (Number.isFinite(first)) {
      const known = r.transactions.filter((t) => t.logs.some((l) => l.contract === 'rules')).map((t) => t.tx);
      for (const tx of await round.chain.dealTransactions(deal.id, BigInt(first), await round.chain.fresh(), known)) {
        if (steps.has(tx.toLowerCase())) continue;
        const rec = await round.chain.transaction(tx);
        r.transactions.push({ ...rec, steps: ['on chain only'], link: round.chain.link(tx), sentBy: 'chain' });
        r.notes.push(`${round.chain.link(tx)} touched the deal on chain, and neither operator's events nor the round's own sends name it`);
      }
    }
    r.transactions.sort((a, b) => a.block - b.block);
    const last = r.transactions.at(-1)?.block;
    at = last === undefined ? undefined : BigInt(last);
    r.chain = { ...(await round.chain.deal(deal.id, at)), payment: await round.chain.payment(deal.terms, deal.id, at), ...(last === undefined ? {} : { block: last }) };
    for (const t of r.transactions) run.say(`${t.steps.join(', ').padEnd(28)} ${t.link} ${t.gasUsed} gas, block ${t.block}${t.status === 'success' ? '' : ' REVERTED'}`);
    run.say(`dealOf${last === undefined ? '' : ` after block ${last}`}: ${r.chain.stage}; CPP capturable ${round.amount(r.chain.payment.capturable)}, refundable ${round.amount(r.chain.payment.refundable)}`);
  } else {
    r.notes.push('SimChain: no chain to read; the evidence is the operators\' view only');
  }
  r.operators = await operatorView(run, reader, deal.id);
  run.say(`operators: ${r.operators.views.map((v) => `${v.origin} ${v.escrowState}, ${v.events} events`).join('; ')}; ${r.operators.agree ? 'they agree' : 'THEY DISAGREE'}`);
  r.balances.after = await holdings(run, Object.keys(r.balances.before), at);
  if (round.chain) r.flows = Object.fromEntries(Object.keys(r.balances.before).map((a) => [a, flowOf(r, a)]));
}

const HOLDING = ['Agreed', 'Held', 'Delivered', 'FallbackJudging', 'Escalated', 'Rejected', 'Defaulted'];

export type DealRef = { id: Hex; chain?: { block?: number } };

export async function openDeals(run: Run, deals: readonly DealRef[] = run.deals): Promise<Array<{ id: Hex; state: string }>> {
  const { chain } = run.round;
  const open: Array<{ id: Hex; state: string }> = [];
  for (const d of deals) {
    let state: string;
    if (chain) {
      const fresh = await chain.fresh();
      const last = BigInt(d.chain?.block ?? 0);
      state = (await chain.deal(d.id, last > fresh ? last : fresh)).stage;
    } else {
      state = (await get(run.round.agent('master'), `/v1/commitments/${d.id}`)).escrowState;
    }
    if (HOLDING.includes(state)) open.push({ id: d.id, state });
  }
  return open;
}

export function flowOf(r: DealRecord, address: string): Holding {
  const a = address.toLowerCase();
  const is = (x: unknown) => String(x).toLowerCase() === a;
  let token = 0n;
  for (const t of r.transactions) {
    for (const l of t.logs) {
      const amount = BigInt(l.args?.amount ?? 0);
      if (l.contract === 'token' && l.event === 'Transfer') token += (is(l.args.to) ? amount : 0n) - (is(l.args.from) ? amount : 0n);
    }
  }
  return { token: token.toString(), bond: '0', free: '0' };
}

export const delta = (r: DealRecord, address: string, field: keyof Holding = 'token'): bigint =>
  r.chain
    ? BigInt(flowOf(r, address)[field])
    : BigInt(r.balances.after?.[address.toLowerCase()]?.[field] ?? '0') - BigInt(r.balances.before[address.toLowerCase()]?.[field] ?? '0');

export const SETTLE_WAIT_MS = 15 * 60_000;

export type Timeout = { kind: 'reclaim' | 'fallback' | 'default' | 'apply-default' | 'refund'; deadline?: string; at: number; settleBy: number };

export function nextTimeout(state: string, timing: J, deadlines: Record<string, string> = {}): Timeout | null {
  const t = (iso: string) => Date.parse(iso);
  switch (state) {
    case 'Agreed':
    case 'Held':
      return { kind: 'reclaim', deadline: 'deliverBy', at: t(timing.deliverBy), settleBy: t(timing.deliverBy) };
    case 'Delivered':
      return { kind: 'fallback', deadline: 'judgeBy', at: t(timing.judgeBy), settleBy: t(timing.fallbackBy) };
    case 'FallbackJudging':
      return { kind: 'default', deadline: 'fallbackBy', at: t(timing.fallbackBy), settleBy: t(timing.fallbackBy) };
    case 'Escalated': {
      const by = deadlines['appealDecideBy'] ? t(deadlines['appealDecideBy']) : t(timing.fallbackBy) + Number(timing.appealDecideSec) * 1000;
      return { kind: 'default', deadline: 'appealDecideBy', at: by, settleBy: by };
    }
    case 'Rejected': {
      if (!deadlines['rejectGraceEndsAt']) return null;
      const by = t(deadlines['rejectGraceEndsAt']);
      return { kind: 'refund', deadline: 'rejectGraceEndsAt', at: by, settleBy: by };
    }
    case 'Defaulted':
      return { kind: 'apply-default', at: 0, settleBy: 0 };
    default:
      return null;
  }
}

const iso = (ms: number) => new Date(ms).toISOString().replace('.000Z', 'Z');
const tooEarly = (e: unknown) => /invalid_state: .*(has not passed|too ?early)/i.test(String((e as Error).message));

export async function settleOpen(run: Run, deals: readonly DealRef[], o: { waitMs?: number; gapMs?: number } = {}): Promise<string[]> {
  const waitMs = o.waitMs ?? SETTLE_WAIT_MS;
  const reader = run.round.agent('master');
  const lines: string[] = [];
  const terms = new Map<string, J>();
  const sent = new Set<string>();
  const late = new Map<string, number>();
  const refused = new Map<string, { why: string; times: number }>();
  const started = Date.now();
  const end = started + waitMs;
  let waited: Array<{ id: Hex; state: string }> = [];
  let last = '';
  for (;;) {
    const open = await openDeals(run, deals).catch((e) => {
      last = `reading the deals: ${reason(e)}`;
      return null;
    });
    if (open && !open.length) {
      if (waited.length) lines.push(`waited ${Math.round((Date.now() - started) / 1000)} s for ${waited.map((d) => `${short(d.id)} (${d.state})`).join(', ')} to settle`);
      return lines;
    }
    if (open) {
      waited = open;
      const now = await retry(() => reader.settlementNow());
      for (const d of open) {
        if (!terms.has(d.id)) terms.set(d.id, await get(reader, `/v1/commitments/${d.id}/terms`));
        const view = await get(reader, `/v1/commitments/${d.id}`);
        const next = nextTimeout(d.state, terms.get(d.id).timing, view.deadlines ?? {});
        if (!next) continue;
        if (next.settleBy > now + (end - Date.now())) {
          const passes = (late.get(d.id) ?? 0) + 1;
          late.set(d.id, passes);
          if (passes >= 2) throw new Error(`${d.id} still holds money: it is ${d.state}, and its timeouts can close it only at ${iso(next.settleBy)}, after this run's ${waitMs / 60_000}-minute wait ends; run the remaining scenarios after then`);
          continue;
        }
        late.delete(d.id);
        const key = `${d.id}/${next.kind}`;
        if (now < next.at || sent.has(key)) continue;
        try {
          await reader.call('POST', `/v1/commitments/${d.id}/triggers/${next.kind}`, {});
          sent.add(key);
          lines.push(`${short(d.id)} was ${d.state}${next.deadline ? ` past ${next.deadline} ${iso(next.at)}` : ''}: the driver sent ${next.kind} through the API at ${iso(now)}`);
          run.say(lines.at(-1)!);
        } catch (e) {
          if (tooEarly(e)) continue;
          const why = reason(e);
          const times = refused.get(key)?.why === why ? refused.get(key)!.times + 1 : 1;
          refused.set(key, { why, times });
          last = `${next.kind} for ${short(d.id)}: ${why}`;
          if (times >= 3) throw new Error(`${d.id} still holds money: it is ${d.state}, and the API refused ${next.kind} ${times} times in a row (${why}); run the remaining scenarios once it settles`);
        }
      }
    }
    if (Date.now() >= end) throw new Error(`${(open ?? waited).map((d) => `${d.id} is still ${d.state}`).join('; ') || "the round's deals could not be read"} after this run's ${waitMs / 60_000}-minute wait${last ? `; last refusal: ${last}` : ''}; run the remaining scenarios once it settles`);
    await sleep(o.gapMs ?? 5000);
  }
}

async function listed(agent: Agent, query: string): Promise<J[]> {
  const out: J[] = [];
  let cursor: string | null = null;
  do {
    const page: J = await get(agent, `/v1/commitments?${query}&limit=200${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
    out.push(...page.items);
    cursor = page.nextCursor;
  } while (cursor);
  return out;
}

export async function heldDeals(run: Run): Promise<Array<DealRef & { state: string; updatedAt: string }>> {
  const states = HOLDING.map((s) => `escrowState=${s}`).join('&');
  return (await listed(run.round.agent('master'), `party=${run.round.address('buyer')}&role=buyer&${states}`)).map((v) => ({ id: v.commitmentId as Hex, state: v.escrowState, updatedAt: v.updatedAt }));
}

export const ACTIVE_MS = 2 * 60_000;

export function refuseActive(held: ReadonlyArray<{ id: Hex; state: string; updatedAt: string }>, nowMs: number): void {
  const active = held.filter((d) => nowMs - Date.parse(d.updatedAt) < ACTIVE_MS);
  if (!active.length) return;
  throw new Refusal(`refusing to start: ${active.map((d) => `${d.id} (${d.state}) changed at ${d.updatedAt}`).join('; ')}, less than ${ACTIVE_MS / 60_000} minutes before this run, and still holds money; another run of the round's keys may be driving it. Run again once it ends`);
}

export async function otherRunDeals(run: Run, ours: ReadonlySet<string>, sinceMs: number): Promise<Array<{ id: Hex; state: string; createdAt: string }>> {
  const reader = run.round.agent('master');
  const recent = (await listed(reader, `party=${run.round.address('buyer')}&role=buyer`)).filter((v) => !ours.has(String(v.commitmentId).toLowerCase()) && Date.parse(v.updatedAt) >= sinceMs);
  const out: Array<{ id: Hex; state: string; createdAt: string }> = [];
  for (const v of recent) {
    const t = await get(reader, `/v1/commitments/${v.commitmentId}/terms`);
    if (Date.parse(t.createdAt) >= sinceMs) out.push({ id: v.commitmentId, state: v.escrowState, createdAt: t.createdAt });
  }
  return out;
}

export function sharedReports(cwd: string): string | null {
  try {
    const common = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    return join(dirname(common), 'reports', 'e2e-round-1');
  } catch {
    return null;
  }
}

export interface RunLock { path: string; pid: number; startedAt: string; folder: string }

export const lockFile = (dir: string, master: string): string => join(dir, `run-${master.toLowerCase()}.lock`);

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
};

export function takeLock(dir: string, master: string, o: { folder: string }): { lock: RunLock; tookOver?: string } {
  mkdirSync(dir, { recursive: true });
  const path = lockFile(dir, master);
  const lock: RunLock = { path, pid: process.pid, startedAt: new Date().toISOString().replace(/\.\d+Z$/, 'Z'), folder: o.folder };
  const body = `${JSON.stringify({ pid: lock.pid, startedAt: lock.startedAt, folder: lock.folder })}\n`;
  try {
    writeFileSync(path, body, { flag: 'wx' });
    return { lock };
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
  }
  let held: { pid?: number; startedAt?: string; folder?: string } = {};
  try {
    held = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
  }
  if (typeof held.pid === 'number' && alive(held.pid)) {
    throw new Refusal(`refusing to start: another run of the round's keys is in progress (process ${held.pid}, started ${held.startedAt ?? 'at an unknown time'}, writing ${held.folder ?? 'an unknown folder'}). Two runs share the buyer, the seller and the round's adjudicators, so each would count the other's deals. Wait for it to end or stop it, then run again; if no run is in progress, delete ${path}`);
  }
  writeFileSync(path, body);
  return { lock, tookOver: `the lock of an earlier run (process ${held.pid ?? 'unknown'}, started ${held.startedAt ?? 'at an unknown time'}) was left behind; that process has ended, so this run takes it over` };
}

export function releaseLock(lock: RunLock): void {
  try {
    if (JSON.parse(readFileSync(lock.path, 'utf8')).pid === lock.pid) unlinkSync(lock.path);
  } catch {
  }
}

export const logsOf = (r: DealRecord, event?: string) => r.transactions.flatMap((t) => t.logs.filter((l) => !event || l.event === event).map((l) => ({ ...l, tx: t.tx })));
