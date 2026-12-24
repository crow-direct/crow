import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  NO_SEALED_KEY,
  sealedKeyHash,
  ZERO_SEED,
  beaconRoundFor,
  canonicalKeccak,
  commitmentId as commitmentIdOf,
  deliveryHash,
  holdbackDomain,
  panelSeed,
  policyHash,
  problem,
  rulebookHash,
  signMessage,
  signTerms,
  wholeSecond,
  type Address,
  type Club,
  type CommitmentTerms,
  type Decision,
  type Delivery,
  type EscrowState,
  type EscrowStateKind,
  type Hex32,
  type Mandate,
  type Problem,
  type Scope,
  type SettlementEventType,
  type Timestamp,
  type TokenAmount,
  type UnsignedMessage,
} from '@holdback/core';
import { sha256 } from '@holdback/core/crypto';
import type { Submission, TimeoutKind } from '@holdback/settlement';
import { EvmSettlement, rebindToken, type EvmWorld } from '@holdback/settlement/evm';
import { account, b64url, SimChain, tusd, type Genesis } from '@holdback/settlement/sim';
import { encodeFunctionData, keccak256, stringToBytes, stringToHex, type Hex } from 'viem';
import { privateKeyToAccount, sign as signDigest } from 'viem/accounts';
import type { SimContext } from './context.js';
import { loadClubFile, loadTermsFile, termsFromTemplate, type TermsTemplate } from './fixture-files.js';
import type { AdjudicatorPolicy, Commitment, SealedKey } from '@holdback/core';
import { CHECK_TYPES, holdUntil, type LoadedRegistry, type PolicyVersions } from '@holdback/judgment';
import { buildDefaultVersions, keptRegistryFiles, loadJudgeRegistry, REGISTRY_FILE, runnerPolicy } from './judges-config.js';
import { runJudgment, type JudgmentView } from './judgment.js';
import type { Outage, StepProblem } from './prefix.js';
import type { JudgeProvider } from './recorded.js';
import type { BuyerEnvelope, Scenario, Step, Tamper } from './scenario.js';
import { ScenarioError } from './scenario.js';
import {
  SIM_CHAIN_ID,
  STUB_ACCEPTANCE,
  STUB_CLUB_ID,
  STUB_DELIVERABLE,
  STUB_FEE,
  STUB_PRICE,
  STUB_RULEBOOK,
  TOKEN,
} from './stub-terms.js';

export type ActorRole = 'buyer' | 'seller' | 'payment' | 'payout' | 'primary' | 'fallback' | 'appeal' | 'operator';

export interface Actor {
  name: string;
  role: ActorRole;
  address: Address;
}

export interface TimelineRow {
  t: number;
  step: number;
  actor: string;
  call: string;
  via: string;
  result: string;
  state: string;
  detail?: string;
}

export interface LedgerEvent {
  seq: number;
  step: number;
  type: SettlementEventType;
  hash: Hex32;
  commitmentId?: Hex32;
}

export interface Receipt {
  id: string;
  operator: string;
  call: string;
}

export interface Invariant {
  name: string;
  ok: boolean;
  note?: string;
}

export interface StubRun {
  actors: Actor[];
  accounts: string[];
  commitment: { id: Hex32; terms: CommitmentTerms } | null;
  others: Array<{ n: number; id: Hex32; finalState: EscrowStateKind }>;
  rulebookHash: Hex32;
  loaded: { club: boolean; terms: boolean };
  rows: TimelineRow[];
  balanceRows: Array<{ after: string; balances: Record<string, bigint> }>;
  judgments: JudgmentView[];
  events: LedgerEvent[];
  receipts: Receipt[];
  replay: { ok: boolean; events: number };
  invariants: Invariant[];
  states: EscrowStateKind[];
  finalState: EscrowStateKind | null;
  problems: StepProblem[];
  outages: Outage[];
  autoAccepted: boolean;
  balances: Record<string, bigint>;
}

const ESCROW = 'escrow';

interface Slot {
  terms: CommitmentTerms | null;
  id: Hex32 | null;
  seed: Hex32 | null;
  delivery: { message: Delivery; plaintext: Uint8Array; source: string; contentKey: Hex32 } | null;
  decision: Decision | null;
}
const GENESIS: Hex32 = `0x${'00'.repeat(32)}`;
const ZERO32: Hex32 = `0x${'00'.repeat(32)}`;

export interface LedgerView {
  balances: Record<string, bigint>;
  faucetTotal: bigint;
  events: Array<LedgerEvent & { prevHash: Hex32 }>;
  finalState: EscrowStateKind | null;
  releasedByDecision: boolean;
  keyForBuyer: boolean;
  settledWithKey: boolean;
  replayOk: boolean;
  escrowOfSettled?: { settled: boolean; amount: bigint };
}

const SETTLED_STATES: readonly EscrowStateKind[] = ['Released', 'Refunded', 'Settled'];

export function checkInvariants(v: LedgerView): Invariant[] {
  const values = Object.values(v.balances);
  const total = values.reduce((a, b) => a + b, 0n);
  const perCommitment = new Map<string, number>();
  for (const e of v.events) if ((e.type.startsWith('settlement.') && e.type !== 'settlement.reject_held') || e.type === 'commitment.settled') perCommitment.set(e.commitmentId ?? '', (perCommitment.get(e.commitmentId ?? '') ?? 0) + 1);
  const settled = v.escrowOfSettled ? v.escrowOfSettled.settled : v.finalState !== null && SETTLED_STATES.includes(v.finalState);
  const leftInEscrow = v.escrowOfSettled ? v.escrowOfSettled.amount : (v.balances[ESCROW] ?? 0n);
  const released = v.events.find((e) => e.type === (v.releasedByDecision ? 'settlement.released' : 'commitment.settled'));
  const key = released && v.events.find((e) => e.type === 'key.released' && e.step === released.step);
  const keyCarried = !v.releasedByDecision || v.keyForBuyer;
  const chain = v.events.every((e, i) => e.seq === i && e.prevHash === (i === 0 ? GENESIS : v.events[i - 1]!.hash));
  return [
    { name: 'conservation', ok: total === v.faucetTotal },
    { name: 'no negative balances', ok: values.every((x) => x >= 0n) },
    { name: 'settled once', ok: [...perCommitment.values()].every((n) => n <= 1) },
    settled ? { name: 'escrow empty after settlement', ok: leftInEscrow === 0n } : { name: 'escrow empty after settlement', ok: true, note: 'n/a' },
    v.releasedByDecision || v.settledWithKey
      ? { name: 'key released atomically with payment', ok: !!released && !!key && released.step === key.step && keyCarried }
      : { name: 'key released atomically with payment', ok: true, note: 'n/a' },
    { name: 'event hash chain links', ok: chain },
    { name: 'replay matches the settlement state', ok: v.replayOk },
  ];
}
const DAY = 86_400;
const OUTSIDE = 'outside';
const topUpCall = (to: string) => `top up ${to} (outside the protocol)`;
const MAX_SCOPE = tusd('1000000000000000');

const plus = (ts: Timestamp, seconds: number): Timestamp => new Date(Date.parse(ts) + seconds * 1000).toISOString();

type Signed<T extends UnsignedMessage> = T & { signature: Hex };

function testKey(seed: number, name: string): Hex {
  return keccak256(stringToBytes(`holdback/testkit/v0/${seed}/${name}`));
}

type TimeoutStep = 'trigger_fallback' | 'trigger_default' | 'trigger_refund' | 'apply_default_outcome' | 'expire';

const TIMEOUTS: Record<TimeoutStep, TimeoutKind> = {
  trigger_fallback: 'fallback',
  trigger_default: 'default',
  trigger_refund: 'refund',
  apply_default_outcome: 'apply_default',
  expire: 'expire_offer',
};

export type DriverBackend = { kind: 'sim' } | { kind: 'local'; world: EvmWorld; judgments?: ReadonlyMap<string, JudgmentView> };

export class StubSettlement {
  private readonly domain;
  private readonly token: string;
  private readonly keys = new Map<string, Hex>();
  private readonly actors: Actor[] = [];
  private faucetTotal: bigint;
  private readonly rows: TimelineRow[] = [];
  private readonly balanceRows: StubRun['balanceRows'] = [];
  private readonly judgments: JudgmentView[] = [];
  private readonly eventSteps: number[] = [];
  private readonly receipts: Receipt[] = [];
  private readonly problems: StepProblem[] = [];
  private readonly outages: Outage[] = [];
  private readonly offline = new Set<string>();
  private readonly refusingOperators = new Set<string>();
  private readonly withheld = new Set<string>();
  private readonly refusingOutside = new Set<string>();
  private readonly states: EscrowStateKind[] = [];

  private club: Club | null = null;
  private loadedClub = false;
  private template: TermsTemplate | null = null;
  private chain: SimChain | EvmSettlement | null = null;
  private genesis: Genesis | null = null;
  private readonly slots = new Map<number, Slot>();
  private current = 1;
  private readonly judged = new Map<string, JudgmentView>();
  private readonly judgedAt = new Map<string, Timestamp>();
  private readonly judgedBySlot = new Map<string, JudgmentView>();
  private readonly registryCache = new Map<string, LoadedRegistry>();
  private buildState: { versions: PolicyVersions; registryFile: string } | null = null;
  private get build(): { versions: PolicyVersions; registryFile: string } {
    this.buildState ??= { versions: this.buildVersions ?? { ...buildDefaultVersions(this.root), ...(this.scenario.build ?? {}) }, registryFile: REGISTRY_FILE };
    return this.buildState;
  }
  private set build(b: { versions: PolicyVersions; registryFile: string }) {
    this.buildState = b;
  }
  private readonly policies = new Map<string, AdjudicatorPolicy>();
  private stepNo = 0;
  private signerOverride: string | undefined;
  private tampers = new Set<Tamper>();
  private applied = new Set<Tamper>();
  private readonly lastNonce = new Map<string, Hex32>();

  constructor(
    private readonly ctx: SimContext,
    private readonly scenario: Scenario,
    private readonly judges: JudgeProvider,
    private readonly root: string,
    private readonly backend: DriverBackend = { kind: 'sim' },
    private readonly buildVersions?: PolicyVersions,
  ) {
    if (backend.kind === 'local') {
      this.domain = holdbackDomain(backend.world.chainId, backend.world.deployment.rules);
      this.token = backend.world.deployment.token.toLowerCase();
    } else {
      this.domain = holdbackDomain(SIM_CHAIN_ID);
      this.token = TOKEN;
    }
    const { parties, adjudicators, operators } = scenario;
    const add = (name: string, role: ActorRole) => {
      const key = testKey(ctx.seed, name);
      this.keys.set(name, key);
      this.actors.push({ name, role, address: privateKeyToAccount(key).address });
    };
    add(parties.buyer, 'buyer');
    add(parties.seller, 'seller');
    if (parties.buyerPayment) add(parties.buyerPayment, 'payment');
    if (parties.sellerPayout) add(parties.sellerPayout, 'payout');
    add(adjudicators.primary, 'primary');
    add(adjudicators.fallback, 'fallback');
    add(adjudicators.appeal, 'appeal');
    for (const op of operators) add(op, 'operator');
    let total = 0n;
    for (const amount of Object.values(scenario.faucet)) total += BigInt(amount);
    this.faucetTotal = total;
  }

  private async start(): Promise<SimChain | EvmSettlement> {
    const { scenario, ctx } = this;
    const at = wholeSecond(Date.parse(ctx.clock.now()));
    const balances: Record<Address, string> = {};
    for (const [who, amount] of Object.entries(scenario.faucet)) balances[this.address(who)] = amount;
    const operator = privateKeyToAccount(testKey(ctx.seed, 'club-operator')).address;
    const base: Club = this.club ?? { id: STUB_CLUB_ID, name: 'Stub club', operator, rulebook: STUB_RULEBOOK, rulebookHash: rulebookHash(STUB_RULEBOOK) };
    const rulebook = rebindToken(base.rulebook, TOKEN, this.token);
    const club: Club = this.token === TOKEN ? base : { ...base, rulebook, rulebookHash: rulebookHash(rulebook) };
    this.club = club;
    const mandates: Mandate[] = [];
    for (const name of [scenario.parties.buyer, scenario.parties.seller]) {
      const principalKey = testKey(ctx.seed, `${name}/principal`);
      const body = {
        principal: privateKeyToAccount(principalKey).address,
        agent: this.address(name),
        clubId: club.id,
        scope: { roles: ['buyer', 'seller'], maxPerCommitment: this.money(MAX_SCOPE.amount), maxDaily: this.money(MAX_SCOPE.amount), expiresAt: plus(at, 365 * DAY) } as Scope,
        nonce: keccak256(stringToBytes(`mandate/${name}`)),
        issuedAt: at,
      };
      const signature = await signMessage(principalKey, this.domain, { ...body, type: 'Mandate' });
      mandates.push({ ...body, signature });
    }
    this.genesis = {
      start: at,
      simSeed: keccak256(stringToBytes(`holdback/sim-beacon/v0/${ctx.seed}`)),
      chainId: SIM_CHAIN_ID,
      token: this.token,
      clubs: [club],
      mandates,
      members: [],
      balances,
      ...(scenario.cure ? { appliesCure: true } : {}),
      ...(scenario.cancel ? { appliesCancel: true } : {}),
    };
    if (this.backend.kind === 'local') return EvmSettlement.create(this.backend.world, this.genesis, this.actors.map((a) => a.address));
    return new SimChain(this.genesis);
  }

  private money(amount: string | bigint): TokenAmount {
    return { ...tusd(amount), token: this.token };
  }

  private get evm(): EvmSettlement | null {
    return this.chain instanceof EvmSettlement ? this.chain : null;
  }

  private sender(actor: string, via: string): Hex | undefined {
    if (this.backend.kind !== 'local') return undefined;
    if (via !== 'direct') return this.keys.get(via);
    return this.keys.get(actor) ?? this.keys.get(actor.split(' + ')[0]!) ?? testKey(this.ctx.seed, 'anyone');
  }

  async run(): Promise<StubRun> {
    const { scenario, root } = this;
    if (scenario.pragmas.mode !== 'guaranteed_on_decision') {
      throw new ScenarioError(`@mode ${scenario.pragmas.mode}: Phase 1 supports guaranteed_on_decision only (ADR-0007)`);
    }
    if (scenario.club !== undefined && existsSync(join(root, scenario.club))) {
      this.club = loadClubFile(join(root, scenario.club));
      this.loadedClub = true;
    }
    if (scenario.terms !== undefined && existsSync(join(root, scenario.terms))) this.template = rebindToken(loadTermsFile(join(root, scenario.terms)), TOKEN, this.token);
    this.chain = await this.start();
    this.balanceRows.push({ after: 'faucet', balances: await this.snapshotBalances() });
    for (const s of scenario.steps) {
      this.stepNo++;
      this.signerOverride = 'signer' in s ? s.signer : undefined;
      this.current = s.commitment ?? 1;
      this.tampers = new Set(s.tamper ?? []);
      this.applied = new Set();
      await this.runStep(s);
      const unapplied = [...this.tampers].filter((t) => !this.applied.has(t));
      if (unapplied.length) {
        throw new ScenarioError(
          `steps[${this.stepNo}].${s.kind}: tamper ${unapplied.join(', ')} was never applied (the step signed no such message${unapplied.includes('reuse_nonce') ? ', or the signer had no earlier nonce to reuse' : ''})`,
        );
      }
    }
    this.current = 1;
    return this.result();
  }

  private get slot(): Slot {
    let s = this.slots.get(this.current);
    if (!s) {
      s = { terms: null, id: null, seed: null, delivery: null, decision: null };
      this.slots.set(this.current, s);
    }
    return s;
  }
  private get terms(): CommitmentTerms | null {
    return this.slot.terms;
  }
  private set terms(v: CommitmentTerms | null) {
    this.slot.terms = v;
  }
  private get id(): Hex32 | null {
    return this.slot.id;
  }
  private set id(v: Hex32 | null) {
    this.slot.id = v;
  }
  private get seed(): Hex32 | null {
    return this.slot.seed;
  }
  private set seed(v: Hex32 | null) {
    this.slot.seed = v;
  }
  private get delivery(): Slot['delivery'] {
    return this.slot.delivery;
  }
  private set delivery(v: Slot['delivery']) {
    this.slot.delivery = v;
  }
  private get decision(): Decision | null {
    return this.slot.decision;
  }
  private set decision(v: Decision | null) {
    this.slot.decision = v;
  }

  private ids(): Hex32[] {
    return [...this.slots.entries()]
      .sort(([a], [b]) => a - b)
      .map(([, s]) => s.id)
      .filter((x): x is Hex32 => x !== null);
  }

  private get sim(): SimChain | EvmSettlement {
    if (!this.chain) throw new Error('settlement not started');
    return this.chain;
  }

  private registryFile(file: string): LoadedRegistry {
    let r = this.registryCache.get(file);
    if (!r) this.registryCache.set(file, (r = loadJudgeRegistry(this.root, file)));
    return r;
  }

  private get registry(): LoadedRegistry {
    return this.registryFile(this.build.registryFile);
  }

  private registryFor(terms: CommitmentTerms): LoadedRegistry | null {
    const files = [...new Set([this.build.registryFile, ...keptRegistryFiles(this.root)])];
    return files.map((f) => this.registryFile(f)).find((r) => r.hash === terms.adjudication.registryHash) ?? null;
  }

  private buildPolicy(id: string): AdjudicatorPolicy {
    const policy = runnerPolicy(id, this.build.versions);
    this.policies.set(policyHash(policy), policy);
    return policy;
  }

  private policyFor(terms: CommitmentTerms): AdjudicatorPolicy | null {
    return this.policies.get(terms.adjudication.policyHash) ?? null;
  }

  private get state(): EscrowState | null {
    return this.id ? this.sim.escrowState(this.id) : null;
  }

  private actor(name: string): Actor {
    const a = this.actors.find((x) => x.name === name);
    if (!a) throw new ScenarioError(`steps[${this.stepNo}]: "${name}" is not a party, adjudicator or operator of this scenario`);
    return a;
  }

  private address(name: string): Address {
    return this.actor(name).address;
  }

  private payer(): string {
    return this.scenario.parties.buyerPayment ?? this.scenario.parties.buyer;
  }

  private keyFor(name: string): Hex {
    const signer = this.signerOverride ?? name;
    this.actor(signer);
    return this.keys.get(signer)!;
  }

  private async sign<T extends UnsignedMessage>(signer: string, message: T): Promise<Signed<T>> {
    const signature = await signMessage(this.keyFor(signer), this.domain, message);
    return { ...message, signature } as Signed<T>;
  }

  private async snapshotBalances(): Promise<Record<string, bigint>> {
    const evm = this.evm;
    if (evm) {
      const h = await evm.holdings(this.actors.map((a) => a.address), this.ids());
      const out: Record<string, bigint> = {};
      for (const a of this.actors) out[a.name] = h.parties[a.address.toLowerCase()] ?? 0n;
      out[ESCROW] = h.escrow;
      return out;
    }
    const ledger = (this.sim as SimChain).ledger();
    const out: Record<string, bigint> = {};
    for (const a of this.actors) {
      out[a.name] = ledger[account.party(a.address)] ?? 0n;
    }
    out[ESCROW] = this.ids().reduce((a, id) => a + (ledger[account.escrow(id)] ?? 0n), 0n);
    return out;
  }

  private kind(): string {
    return this.state?.kind ?? '—';
  }

  private row(actor: string, call: string, via: string, result: string, detail?: string): void {
    const r: TimelineRow = { t: this.ctx.clock.elapsedMs(), step: this.stepNo, actor, call: this.label(call), via, result, state: this.kind() };
    if (detail !== undefined) r.detail = detail;
    this.rows.push(r);
    this.ctx.clock.advanceSeconds(1);
  }

  private refuse(actor: string, call: string, via: string, p: Problem): void {
    this.problems.push({ step: this.stepNo, call, actor, type: p.type });
    this.row(actor, call, via, p.type, p.detail);
  }

  private receipt(via: string, call: string): void {
    if (via !== 'direct') this.receipts.push({ id: this.ctx.ids.next('rcpt'), operator: via, call });
  }

  private async submit(actor: string, call: string, via: string, submission: Submission): Promise<boolean> {
    this.sim.advanceTo(this.ctx.clock.now());
    const sender = this.sender(actor, via);
    const r = await this.sim.submit(submission, sender ? { via, sender } : { via });
    if (!r.ok) {
      this.refuse(actor, call, via, r.problem);
      return false;
    }
    this.eventSteps.push(...r.events.map(() => this.stepNo));
    if (this.states.at(-1) !== r.state.escrowState) this.states.push(r.state.escrowState);
    return true;
  }

  private needCommitment(actor: string, call: string, via: string): { terms: CommitmentTerms; id: Hex32; state: EscrowState } | null {
    const state = this.state;
    if (!state || !this.terms || !this.id) {
      this.refuse(actor, call, via, problem('invalid_state', `${call} needs a commitment; none was offered`));
      return null;
    }
    return { terms: this.terms, id: this.id, state };
  }

  private actingParty(s: Step): { actor: string; via: string } | null {
    const { parties } = this.scenario;
    switch (s.kind) {
      case 'offer':
      case 'cancel':
        return { actor: parties.seller, via: s.via };
      case 'deliver':
        return { actor: s.by === 'buyer' ? parties.buyer : parties.seller, via: s.via };
      case 'agree_and_fund':
      case 'fund':
      case 'reclaim':
      case 'verify_key_release':
      case 'early_accept':
      case 'mutual_settle':
        return { actor: parties.buyer, via: s.via };
      case 'adjudicator_accept':
        return { actor: this.scenario.adjudicators.primary, via: s.via };
      case 'judge':
        return { actor: s.adjudicator, via: 'direct' };
      case 'settle':
        return { actor: s.trigger === 'anyone' ? 'anyone' : parties[s.trigger], via: s.via };
      case 'trigger_fallback':
      case 'trigger_default':
      case 'trigger_refund':
      case 'apply_default_outcome':
      case 'expire':
        return { actor: 'anyone', via: s.via };
      case 'top_up':
        return { actor: s.from, via: OUTSIDE };
      default:
        return null;
    }
  }

  private blocked(s: Step): boolean {
    const party = this.actingParty(s);
    if (!party) return false;
    const call = s.kind === 'judge' ? 'decide' : s.kind === 'top_up' ? topUpCall(s.to) : s.kind;
    if (this.offline.has(party.actor)) {
      this.outages.push({ step: this.stepNo, actor: party.actor, kind: 'offline' });
      this.row(party.actor, call, party.via, 'offline (no call)');
      return true;
    }
    if (party.via !== 'direct' && this.offline.has(party.via)) {
      this.outages.push({ step: this.stepNo, actor: party.via, kind: 'offline' });
      this.row(party.actor, call, party.via, `${party.via} is offline (not relayed)`);
      return true;
    }
    if (this.withheld.has(party.actor) && s.kind !== 'judge') {
      this.outages.push({ step: this.stepNo, actor: 'sequencer', kind: 'sequencer_withheld' });
      this.row(party.actor, call, party.via, 'left out by the sequencer');
      return true;
    }
    if (this.refusingOutside.has(party.actor)) {
      this.outages.push({ step: this.stepNo, actor: party.actor, kind: 'refused' });
      this.row(party.actor, call, party.via, 'refused (no call)');
      return true;
    }
    if (this.refusingOperators.has(party.via)) {
      this.outages.push({ step: this.stepNo, actor: party.via, kind: 'operator_refused' });
      this.row(party.actor, call, party.via, `refused by ${party.via}`);
      return true;
    }
    return false;
  }

  private async runStep(s: Step): Promise<void> {
    const { parties } = this.scenario;
    if (this.blocked(s)) return;
    switch (s.kind) {
      case 'offer':
        return this.offer(parties.seller, s.via);
      case 'adjudicator_accept':
        return this.adjudicatorAccept(s.via, false);
      case 'agree_and_fund':
        return this.agreeAndFund(parties.buyer, s.via);
      case 'fund': {
        const c = this.needCommitment(parties.buyer, 'fund', s.via);
        if (!c) return;
        if (Date.parse(this.ctx.clock.now()) >= Date.parse(c.terms.timing.offerExpiresAt)) {
          throw new ScenarioError(
            `steps[${this.stepNo}].fund: the sim time ${this.ctx.clock.now()} is at or past offerExpiresAt ${c.terms.timing.offerExpiresAt}; SimChain takes funding until fundBy ${c.terms.timing.fundBy}, but the contract refuses it from offerExpiresAt with deadline_passed, so fund before offerExpiresAt`,
          );
        }
        return this.fund(parties.buyer, s.via, c);
      }
      case 'refuses':
        this.refusingOutside.add(s.actor);
        return this.row(s.actor, 'starts refusing', OUTSIDE, 'ok');
      case 'top_up':
        return this.topUp(s.from, s.to, BigInt(s.amount));
      case 'deliver':
        return this.deliver(parties.seller, s.via, s.file, s.stubBytes === true, s.attempt ?? 1, s.buyerEnvelope, s.by === 'buyer' ? parties.buyer : undefined);
      case 'early_accept':
        return this.earlyAccept(parties.buyer, s.via, s.opened, s.afterReject);
      case 'cancel':
        return this.cancel(parties.seller, s.via, s.reason);
      case 'mutual_settle':
        return this.mutualSettle(s.payouts, s.releaseKey, s.via, s.carry, s.names, s.afterReject);
      case 'advance_clock':
        this.ctx.clock.advanceSeconds(s.seconds);
        return;
      case 'judge':
        return this.judge(s.adjudicator);
      case 'settle':
        return this.settle(s.trigger === 'anyone' ? 'anyone' : parties[s.trigger], s.via);
      case 'reclaim':
        return this.reclaim(parties.buyer, s.via);
      case 'verify_key_release':
        return this.verifyKeyRelease(parties.buyer, s.via);
      case 'offline':
        this.offline.add(s.actor);
        return this.row(s.actor, 'goes offline', 'direct', 'ok');
      case 'operator_refuses':
        this.refusingOperators.add(s.operator);
        return this.row(s.operator, 'starts refusing to relay', 'direct', 'ok');
      case 'sequencer_withholds':
        for (const a of s.from) this.withheld.add(a);
        return this.row('sequencer', `starts leaving out steps from ${s.from.join(', ')}`, 'direct', 'ok');
      case 'sequencer_includes':
        this.withheld.clear();
        return this.row('sequencer', 'includes every step again', 'direct', 'ok');
      case 'restart_adjudicators': {
        this.build = { versions: { ...this.build.versions, ...(s.screenVersion ? { screenVersion: s.screenVersion } : {}) }, registryFile: s.registry ?? this.build.registryFile };
        const what = [`default ${this.build.versions.screenVersion}`, `registry ${this.build.registryFile} ${this.registry.hash.slice(0, 6)}...${this.registry.hash.slice(-4)}`];
        for (const actor of new Set(Object.values(this.scenario.adjudicators))) this.outages.push({ step: this.stepNo, actor, kind: 'restarted' });
        return this.row('adjudicators', `restart on a build: ${what.join(' · ')}`, 'direct', 'ok');
      }
      case 'trigger_fallback':
      case 'trigger_default':
      case 'trigger_refund':
      case 'apply_default_outcome':
      case 'expire':
        return this.timeout(s.kind, s.via);
    }
  }

  private async offer(seller: string, via: string): Promise<void> {
    if (this.state) return this.refuse(seller, 'offer', via, problem('invalid_state', 'this scenario already has a commitment'));
    const now = this.ctx.clock.now();
    const { adjudicators } = this.scenario;
    const terms: CommitmentTerms = this.template
      ? termsFromTemplate(this.template, {
          club: this.club!,
          buyer: this.address(this.scenario.parties.buyer),
          seller: this.address(seller),
          buyerPaymentAddress: this.address(this.payer()),
          sellerPayoutAddress: this.address(this.scenario.parties.sellerPayout ?? seller),
          adjudicator: this.address(adjudicators.primary),
          fallbackAdjudicator: this.address(adjudicators.fallback),
          appealAdjudicator: this.address(adjudicators.appeal),
          registryHash: this.registry.hash,
          policyHash: policyHash(this.buildPolicy(this.template.adjudication.policyId)),
          buyerEncryptionPublicKey: b64url(this.ctx.rng.hex32()),
          nonce: this.nonceFor(seller, 'terms'),
          createdAt: wholeSecond(Date.parse(now)),
        })
      : rebindToken(this.stubTerms(seller, now), TOKEN, this.token);
    const signature = await signTerms(this.keyFor(seller), this.domain, terms);
    const id = commitmentIdOf(terms);
    if (await this.submit(seller, 'offer', via, { kind: 'offer', commitment: { ...terms, id, signatures: { seller: signature } } })) {
      this.terms = terms;
      this.id = id;
      if (this.states.at(-1) !== 'Offered') this.states.push('Offered');
      this.receipt(via, 'offer');
      this.row(seller, 'offer', via, 'ok');
    }
  }

  private stubTerms(seller: string, now: Timestamp): CommitmentTerms {
    const { adjudicators } = this.scenario;
    return {
      schemaVersion: '0.9',
      clubId: STUB_CLUB_ID,
      rulebookHash: rulebookHash(STUB_RULEBOOK),
      buyer: this.address(this.scenario.parties.buyer),
      seller: this.address(seller),
      buyerPaymentAddress: this.address(this.payer()),
      sellerPayoutAddress: this.address(this.scenario.parties.sellerPayout ?? seller),
      deliverable: STUB_DELIVERABLE,
      acceptance: STUB_ACCEPTANCE,
      price: STUB_PRICE,
      adjudication: {
        adjudicator: this.address(adjudicators.primary),
        fallbackAdjudicator: this.address(adjudicators.fallback),
        appealAdjudicator: this.address(adjudicators.appeal),
        policyId: `${adjudicators.primary}/p1`,
        fee: STUB_FEE,
        registryHash: this.registry.hash,
        policyHash: policyHash(this.buildPolicy(`${adjudicators.primary}/p1`)),
      },
      timing: {
        offerExpiresAt: plus(now, 900),
        fundBy: plus(now, 1800),
        deliverBy: plus(now, 3600),
        judgeBy: plus(now, 3600 + 600),
        fallbackBy: plus(now, 3600 + 1200),
        appealWindowSec: 0,
        appealDecideSec: 300,
        rejectGraceSec: 0,
        maxSubmissions: 1,
      },
      settlement: { mode: 'guaranteed_on_decision', token: TOKEN, release: 'on_decision_and_key' },
      remedy: { onReject: 'full_refund' },
      disclosure: { level: 'public' },
      buyerEncryptionPublicKey: b64url(this.ctx.rng.hex32()),
      nonce: this.nonceFor(seller, 'terms'),
      createdAt: now,
    };
  }

  private async adjudicatorAccept(via: string, implied: boolean): Promise<void> {
    const name = this.scenario.adjudicators.primary;
    const call = implied ? 'accept (implied by agree_and_fund)' : 'accept';
    if (implied && this.offline.has(name)) {
      this.outages.push({ step: this.stepNo, actor: name, kind: 'offline' });
      return this.row(name, call, via, 'offline (no call)');
    }
    const c = this.needCommitment(name, call, via);
    if (!c) return;
    const current = policyHash(this.buildPolicy(c.terms.adjudication.policyId));
    if (c.terms.adjudication.policyHash !== current) {
      return this.refuse(name, call, via, problem('policy_mismatch', `policy-hash-mismatch: the offer binds policy ${c.terms.adjudication.policyHash}; as primary ${name} accepts new deals only under its current policy ${current}`));
    }
    if (c.terms.adjudication.registryHash !== this.registry.hash) {
      return this.refuse(name, call, via, problem('registry_mismatch', `the offer binds registry ${c.terms.adjudication.registryHash}; as primary ${name} accepts new deals only under its current registry ${this.registry.hash}`));
    }
    const unrun = c.terms.acceptance?.deterministicChecks.find((k) => !CHECK_TYPES.has(k.type) || this.scenario.lacksCheckKinds?.[name]?.includes(k.type));
    if (unrun) return this.refuse(name, call, via, problem('adjudicator_unavailable', `${name} does not run the check kind ${unrun.type}, which check ${unrun.id} names, so it declines the offer`));
    const seed = this.ctx.rng.hex32();
    const message = await this.sign(name, {
      type: 'AdjudicatorAcceptance',
      commitmentId: this.tamperable('wrong_commitment_id', c.id),
      adjudicator: this.address(name),
      seedCommitment: this.tamperable('wrong_seed_commitment', keccak256(seed)),
      policyHash: this.tamperable('wrong_policy_hash', c.terms.adjudication.policyHash),
      registryHash: this.tamperable('wrong_registry_hash', c.terms.adjudication.registryHash),
      fee: c.terms.adjudication.fee,
      bondReserved: { ...c.terms.price, amount: '0' } as typeof c.terms.price,
      nonce: this.nonceFor(name, 'msg'),
      expiresAt: c.terms.timing.offerExpiresAt,
    } as const);
    if (await this.submit(name, call, via, { kind: 'adjudicator_accept', message })) {
      this.seed = seed;
      this.receipt(via, 'accept');
      this.row(name, call, via, 'ok');
    }
  }

  private async agreeAndFund(buyer: string, via: string): Promise<void> {
    if (this.state?.kind === 'Offered') {
      const override = this.signerOverride;
      const tampers = this.tampers;
      this.signerOverride = undefined;
      this.tampers = new Set();
      await this.adjudicatorAccept(via, true);
      this.signerOverride = override;
      this.tampers = tampers;
    }
    const c = this.needCommitment(buyer, 'agree', via);
    if (!c) return;
    const buyerAddress = this.address(buyer);

    const agree = await this.sign(buyer, { type: 'Agree', commitmentId: c.id, buyer: buyerAddress, nonce: this.nonceFor(buyer, 'msg'), expiresAt: c.terms.timing.offerExpiresAt } as const);
    if (!(await this.submit(buyer, 'agree', via, { kind: 'agree', message: agree }))) return;
    this.receipt(via, 'agree');
    this.row(buyer, 'agree', via, 'ok');
    await this.fund(buyer, via, c);
  }

  private async fund(buyer: string, via: string, c: { terms: CommitmentTerms; id: Hex32 }): Promise<void> {
    const payer = this.payer();
    const payerAddress = this.address(payer);
    const total = BigInt(c.terms.price.amount) + BigInt(c.terms.adjudication.fee.amount);
    const evm = this.evm;
    let funding;
    if (evm) {
      const f = await evm.fundingAuthorization(c.terms);
      funding = {
        type: 'FundingAuthorization',
        scheme: 'erc3009',
        commitmentId: c.id,
        from: payerAddress,
        value: f.value.toString(),
        token: this.token,
        validAfter: f.validAfter,
        validBefore: f.validBefore,
        nonce: f.nonce,
        expiresAt: c.terms.timing.fundBy,
        signature: await signDigest({ hash: f.digest, privateKey: this.keyFor(payer), to: 'hex' }),
      } as const;
    } else {
      funding = await this.sign(payer, {
        type: 'FundingAuthorization',
        scheme: 'erc3009',
        commitmentId: c.id,
        from: payerAddress,
        value: total.toString(),
        token: TOKEN,
        validAfter: c.terms.createdAt,
        validBefore: c.terms.timing.fundBy,
        nonce: this.nonceFor(payer, 'msg'),
        expiresAt: c.terms.timing.fundBy,
      } as const);
    }
    if (!(await this.submit(buyer, 'fund', via, { kind: 'fund', message: funding }))) return;
    this.receipt(via, 'fund');
    this.row(buyer, 'fund', via, 'ok');
    this.balanceRows.push({ after: 'fund', balances: await this.snapshotBalances() });
  }

  private async topUp(from: string, to: string, amount: bigint): Promise<void> {
    const address = this.address(to);
    const evm = this.evm;
    if (evm && this.backend.kind === 'local') {
      const { world } = this.backend;
      evm.advanceTo(this.ctx.clock.now());
      const data = encodeFunctionData({ abi: world.abis.token, functionName: 'mint', args: [address, amount] });
      const mined = await world.send({ to: world.deployment.token, data }, Math.floor(Date.parse(evm.now()) / 1000));
      if (mined.status !== 'success') throw new Error(`steps[${this.stepNo}].top_up: the test token's mint to ${to} reverted (${mined.hash})`);
      evm.forgetBalances([address]);
    } else {
      const sim = this.sim as SimChain;
      sim.advanceTo(this.ctx.clock.now());
      sim.faucet(address, amount);
    }
    this.faucetTotal += amount;
    this.row(from, topUpCall(to), OUTSIDE, 'ok');
    this.balanceRows.push({ after: 'top-up', balances: await this.snapshotBalances() });
  }

  private async deliver(seller: string, via: string, file: string, stubBytes: boolean, attempt: number, buyerEnvelope?: BuyerEnvelope, poster?: string): Promise<void> {
    const by = poster ?? seller;
    const c = this.needCommitment(by, 'deliver', via);
    if (!c) return;
    const built = await this.signedDelivery(seller, c, file, stubBytes, attempt, buyerEnvelope);
    const standing = c.terms.settlement.release === 'on_decision';
    const what = {
      wrong_key: ", buyer's envelope sealed to another key",
      two_keys: ', two envelopes for the buyer',
      another_deal: ", buyer's envelope derived for another deal",
      none: standing ? ', standing: no envelope for the buyer' : ', no envelope for the buyer',
      honest: '',
    }[buyerEnvelope ?? 'honest'];
    const call = `deliver (attempt ${attempt})${what}${poster ? ', signed by the seller at setup' : ''}`;
    if (!(await this.submit(by, call, via, { kind: 'deliver', delivery: built.message }))) return;
    this.delivery = built;
    this.receipt(via, 'deliver');
    this.row(by, call, via, 'ok');
  }

  private async signedDelivery(seller: string, c: { terms: CommitmentTerms; id: Hex32 }, file: string, stubBytes: boolean, attempt: number, buyerEnvelope?: BuyerEnvelope) {
    const path = join(this.root, 'fixtures', file);
    const present = existsSync(path);
    if (!present && !stubBytes) {
      throw new ScenarioError(`steps[${this.stepNo}].deliver: fixtures/${file} does not exist; add the file, or set stub_bytes: true to deliver placeholder bytes on purpose`);
    }
    if (present && stubBytes) {
      throw new ScenarioError(`steps[${this.stepNo}].deliver: fixtures/${file} exists, so stub_bytes: true would ignore it; remove stub_bytes`);
    }
    const plaintext = present ? new Uint8Array(readFileSync(path)) : new TextEncoder().encode(`stub deliverable for ${file}\n`);
    const source = present ? `fixtures/${file}` : `stub bytes by stub_bytes: true; fixtures/${file} absent`;
    const plaintextSha256 = sha256(plaintext);
    const contentKey = canonicalKeccak({ contentKey: plaintextSha256, commitmentId: c.id });
    const { adjudication } = c.terms;
    const toBuyer = (recipient: Address) =>
      ({ wrong_key: { contentKey, recipient, sealedTo: 'a key the buyer does not hold' }, another_deal: { contentKey, recipient, sealedFor: 'another deal' }, two_keys: { contentKey, recipient }, none: { contentKey, recipient }, honest: { contentKey, recipient } })[buyerEnvelope ?? 'honest'];
    const recipients = [adjudication.adjudicator, adjudication.fallbackAdjudicator, adjudication.appealAdjudicator, ...(buyerEnvelope === 'none' ? [] : [c.terms.buyer])];
    const body: Omit<Delivery, 'signature'> = {
      commitmentId: c.id,
      attempt,
      ciphertext: { uri: `sim://blobs/${this.ctx.ids.next('blob')}`, sha256: sha256(Buffer.from(`ciphertext:${plaintextSha256}`)), bytes: plaintext.length + 16, cipher: 'aes-256-gcm' },
      plaintextSha256,
      plaintextMime: c.terms.deliverable.format,
      encryptedKeys: recipients.map((recipient) => ({ recipient, scheme: 'x25519-xsalsa20poly1305', ciphertext: b64url(canonicalKeccak(recipient === c.terms.buyer ? toBuyer(recipient) : { contentKey, recipient })) })),
      buyerSealedKeyHash: NO_SEALED_KEY,
      proofs: [],
      submittedAt: this.ctx.clock.now(),
    };
    const buyers = body.encryptedKeys.find((k) => k.recipient === c.terms.buyer);
    if (buyers) body.buyerSealedKeyHash = sealedKeyHash(c.terms.buyer, buyers);
    if (buyerEnvelope === 'two_keys') body.encryptedKeys.push({ recipient: c.terms.buyer, scheme: 'x25519-xsalsa20poly1305', ciphertext: b64url(canonicalKeccak({ contentKey, recipient: c.terms.buyer, sealedTo: 'a key the buyer does not hold' })) });
    const signed = await this.sign(seller, { ...body, type: 'Delivery' as const });
    const message: Delivery = { ...body, signature: signed.signature };
    return { message, plaintext, source, contentKey };
  }

  private async judge(name: string): Promise<void> {
    const call = 'decide';
    const c = this.needCommitment(name, call, 'direct');
    if (!c) return;
    const actor = this.actor(name);
    const role = actor.role === 'fallback' ? 'fallback' : actor.role === 'appeal' ? 'appeal' : 'primary';
    if (!this.delivery || !this.seed) {
      return this.refuse(name, call, 'direct', problem('invalid_state', `nothing to judge in ${c.state.kind}`));
    }
    const d = this.delivery;
    this.sim.advanceTo(this.ctx.clock.now());
    const round = role === 'primary' ? null : beaconRoundFor(c.state, role);
    const beaconValue = round === null ? null : this.sim.beacon(round);
    if (role !== 'primary' && round === null) return this.refuse(name, call, 'direct', problem('not_your_turn', `the ${role} adjudicator has no turn in ${c.state.kind}`));
    if (role !== 'primary' && !beaconValue) return this.refuse(name, call, 'direct', problem('seed_mismatch', `beacon round ${round} is not published yet; no panel is drawn without it`));
    const seed = role === 'primary' ? this.seed : panelSeed(c.id, role, d.message.attempt, beaconValue!);
    const key = `${c.id}|${role}|${d.message.attempt}`;
    const keyFault = this.keyFault(c.terms, d);
    const slotKey = `${this.current}|${role}|${d.message.attempt}|${d.message.plaintextSha256}${keyFault ? '|wrong key' : ''}`;
    let view = this.judged.get(key);
    const reused = !view && this.backend.kind === 'local' ? this.backend.judgments?.get(slotKey) : undefined;
    if (reused) {
      view = reused;
      this.judged.set(key, view);
      this.judgedBySlot.set(slotKey, view);
      this.judgments.push(view);
    }
    if (!view) {
      const lacked = this.scenario.lacksCheckKinds?.[name];
      const unrun = c.terms.acceptance?.deterministicChecks.find((k) => !CHECK_TYPES.has(k.type) || lacked?.includes(k.type));
      if (unrun) return this.refuse(name, call, 'direct', problem('adjudicator_unavailable', `${name} does not run the check kind ${unrun.type}, which check ${unrun.id} names, so as ${role} adjudicator it signs no decision`));
      const bound = this.policyFor(c.terms);
      if (!bound) return this.refuse(name, call, 'direct', problem('policy_mismatch', `policy-hash-mismatch: no build registered policy ${c.terms.adjudication.policyHash}`));
      const boundRegistry = this.registryFor(c.terms);
      if (!boundRegistry) return this.refuse(name, call, 'direct', problem('registry_mismatch', `this build does not carry registry ${c.terms.adjudication.registryHash}`));
      const judged = await runJudgment(
        {
          scenario: this.scenario.name,
          adjudicator: name,
          adjudicatorAddress: actor.address,
          role,
          terms: c.terms,
          commitmentId: c.id,
          delivery: d.message,
          keyFault,
          plaintext: d.plaintext,
          source: d.source,
          seed,
          seedCommitment: role === 'primary' ? keccak256(this.seed) : null,
          beaconRound: round,
          registry: boundRegistry,
          policy: bound,
        },
        this.judges,
      );
      if (!judged.ok) return this.refuse(name, call, 'direct', judged.error);
      view = judged.value;
      if (bound.screenVersion !== this.build.versions.screenVersion || boundRegistry.hash !== this.registry.hash) {
        view = { ...view, bound: { screenVersion: bound.screenVersion, registryHash: boundRegistry.hash, buildScreenVersion: this.build.versions.screenVersion, buildRegistryHash: this.registry.hash } };
      }
      this.judged.set(key, view);
      this.judgedBySlot.set(slotKey, view);
      this.judgments.push(view);
    }
    if (this.curable(c.state, role, view)) return this.cure(name, c, view, key);
    const outcome = view.outcome;
    if (outcome === null) {
      return this.row(name, `${call}: none`, 'direct', 'no decision: the appeal panel was inconclusive, so the default outcome applies');
    }
    if (!this.judgedAt.has(key)) this.judgedAt.set(key, this.ctx.clock.now());
    const st = c.state;
    const heldUntil = holdUntil(
      {
        commitment: c.terms as unknown as Commitment,
        role,
        deadline: this.decisionDeadline(st, role),
      },
      outcome,
      this.judgedAt.get(key)!,
    );
    if (heldUntil && Date.parse(this.ctx.clock.now()) < Date.parse(heldUntil)) {
      const moves = st.kind === 'Delivered' ? 'the buyer may accept, or both parties may settle' : 'both parties may settle';
      return this.row(name, `${call}: ${outcome} held until ${heldUntil}`, 'direct', `held (ADR-0051): nothing signed; the deal stays ${st.kind}, and until then ${moves}`);
    }
    const envelope = (recipient: Address) => this.envelope(d.contentKey, recipient);
    const attempt = this.tampering('wrong_attempt') ? d.message.attempt + 1 : d.message.attempt;
    const signedSeed = role === 'primary' || attempt === d.message.attempt ? seed : panelSeed(c.id, role, attempt, beaconValue!);
    const honestKey = outcome === 'accept' && c.state.kind !== 'Refunded';
    const keyed = honestKey || this.tampering('buyer_key');
    const otherKey = honestKey && this.tampering('other_key');
    const decided = `${call}: ${outcome}${attempt !== d.message.attempt ? ` for attempt ${attempt}` : ''}${keyed && !honestKey ? " with the buyer's key" : ''}${otherKey ? ' with a key the delivery does not commit' : ''}`;
    const unsigned = {
      type: 'Decision',
      commitmentId: c.id,
      attempt,
      deliveryHash: deliveryHash(d.message),
      adjudicator: actor.address,
      role,
      outcome,
      seed: this.tamperable('wrong_seed', signedSeed),
      policyHash: this.tamperable('wrong_policy_hash', c.terms.adjudication.policyHash),
      registryHash: this.tamperable('wrong_registry_hash', c.terms.adjudication.registryHash),
      judgmentRecordHash: canonicalKeccak(view),
      nonce: this.nonceFor(name, 'msg'),
      expiresAt: this.decisionDeadline(c.state, role),
      ...(round !== null && beaconValue ? { beacon: { source: 'sim' as const, round, value: beaconValue } } : {}),
      ...(keyed ? { keyForBuyer: envelope(otherKey ? actor.address : c.terms.buyer) } : {}),
      ...(outcome === 'escalate' ? { encryptedKeys: [{ recipient: c.terms.adjudication.appealAdjudicator, ...envelope(c.terms.adjudication.appealAdjudicator) }] } : {}),
    } as const;
    const decision = (await this.sign(name, unsigned as UnsignedMessage & { type: 'Decision' })) as Decision;
    if (this.withheld.has(name)) {
      const would = await this.sim.validate({ kind: 'decide', message: decision });
      if (!would.ok) return this.refuse(name, decided, 'direct', would.problem);
      this.outages.push({ step: this.stepNo, actor: 'sequencer', kind: 'sequencer_withheld' });
      return this.row(name, decided, 'direct', 'signed, and settlement would take it; left out by the sequencer');
    }
    if (!(await this.submit(name, decided, 'direct', { kind: 'decide', message: decision }))) return;
    this.decision = decision;
    const next = this.state!;
    this.row(name, decided, 'direct', 'ok');
    if (next.kind === 'Released' || next.kind === 'Refunded' || next.kind === 'Rejected') this.balanceRows.push({ after: `decide: ${outcome}`, balances: await this.snapshotBalances() });
  }

  private envelope(contentKey: Hex32, recipient: Address): SealedKey {
    return { scheme: 'x25519-xsalsa20poly1305', ciphertext: b64url(canonicalKeccak({ contentKey, recipient })) };
  }

  private keyFault(terms: CommitmentTerms, d: { message: Delivery; contentKey: Hex32 }): boolean {
    const { buyerSealedKeyHash, encryptedKeys } = d.message;
    if (buyerSealedKeyHash === NO_SEALED_KEY) return terms.settlement.release !== 'on_decision';
    return sealedKeyHash(terms.buyer, this.envelope(d.contentKey, terms.buyer)) !== buyerSealedKeyHash || encryptedKeys.filter((k) => k.recipient === terms.buyer).length > 1;
  }

  private curable(s: EscrowState, role: 'primary' | 'fallback' | 'appeal', view: JudgmentView): boolean {
    if (!this.scenario.cure || role !== 'primary' || s.kind !== 'Delivered' || view.outcome !== 'reject' || view.panel.ran) return false;
    if (!view.intake.refused && !view.checks.some((k) => k.required && !k.passed)) return false;
    if (Date.parse(this.ctx.clock.now()) >= Date.parse(s.terms.timing.deliverBy)) return false;
    const cap = (s.terms as CommitmentTerms).acceptance?.cureCap;
    return cap === undefined || (s.cure?.count ?? 0) < cap;
  }

  private async cure(name: string, c: { terms: CommitmentTerms; id: Hex32 }, view: JudgmentView, key: string): Promise<void> {
    const d = this.delivery!;
    const failed = view.intake.refused ? [view.intake.refused] : view.checks.filter((k) => k.required && !k.passed).map((k) => k.id);
    const why = view.intake.refused ? `intake refused the delivery: ${view.intake.refused}` : `required deterministic check failed: ${failed.join(', ')}`;
    const record: JudgmentView = {
      ...view,
      panel: { ...view.panel, seed: ZERO_SEED, seedMatches: null },
      aggregate: { ...view.aggregate, decision: 'cure', reasons: [why, 'returned for cure before deliverBy, not a verdict (ADR-0062)'] },
      outcome: 'cure',
    };
    this.judged.delete(key);
    const unsignedView = this.judgments.lastIndexOf(view);
    if (unsignedView >= 0) this.judgments.splice(unsignedView, 1);
    this.judgments.push(record);
    const unsigned = {
      type: 'Decision',
      commitmentId: c.id,
      attempt: d.message.attempt,
      deliveryHash: deliveryHash(d.message),
      adjudicator: this.actor(name).address,
      role: 'primary',
      outcome: 'cure',
      seed: ZERO_SEED,
      policyHash: c.terms.adjudication.policyHash,
      registryHash: c.terms.adjudication.registryHash,
      judgmentRecordHash: canonicalKeccak(record),
      nonce: this.nonceFor(name, 'msg'),
      expiresAt: c.terms.timing.deliverBy,
    } as const;
    const decision = (await this.sign(name, unsigned as UnsignedMessage & { type: 'Decision' })) as Decision;
    if (!(await this.submit(name, 'decide: cure', 'direct', { kind: 'decide', message: decision }))) return;
    this.row(name, 'decide: cure', 'direct', `ok: returned for cure (${failed.join(', ')}); the deal is in Held, and the seller may deliver again until ${c.terms.timing.deliverBy}`);
  }

  private decisionDeadline(s: EscrowState, role: 'primary' | 'fallback' | 'appeal'): Timestamp {
    if (role === 'primary') return s.terms.timing.judgeBy;
    if (role === 'fallback') return s.terms.timing.fallbackBy;
    if (s.kind === 'Escalated') return s.escalation.appealDecideBy;
    return s.terms.timing.judgeBy;
  }

  private async timeout(kind: TimeoutStep, via: string): Promise<void> {
    const c = this.needCommitment('anyone', kind, via);
    if (!c) return;
    const { parties, adjudicators } = this.scenario;
    const before = c.state;
    if (!(await this.submit('anyone', kind, via, { kind: 'trigger', commitmentId: c.id, timeout: TIMEOUTS[kind] }))) return;
    const bypassed =
      kind === 'trigger_fallback'
        ? adjudicators.primary
        : kind === 'trigger_default'
          ? before.kind === 'Escalated'
            ? adjudicators.appeal
            : adjudicators.fallback
          : kind === 'expire'
            ? before.kind === 'Offered'
              ? adjudicators.primary
              : parties.buyer
            : null;
    if (bypassed) this.outages.push({ step: this.stepNo, actor: bypassed, kind: 'timeout' });
    this.receipt(via, kind);
    this.row('anyone', kind, via, 'ok');
    if (kind === 'apply_default_outcome' || kind === 'trigger_refund') this.balanceRows.push({ after: this.label(kind), balances: await this.snapshotBalances() });
  }

  private settle(who: string, via: string): void {
    const c = this.needCommitment(who, 'settle', via);
    if (!c) return;
    if (c.state.kind === 'Released' || c.state.kind === 'Refunded' || c.state.kind === 'Settled') {
      this.receipt(via, 'settle');
      return this.row(who, 'settle', via, 'ok (no-op: guaranteed_on_decision settled at the decision)');
    }
    this.refuse(who, 'settle', via, problem('invalid_state', `nothing to settle in ${c.state.kind}`));
  }

  private async reclaim(buyer: string, via: string): Promise<void> {
    const c = this.needCommitment(buyer, 'reclaim', via);
    if (!c) return;
    if (!(await this.submit(buyer, 'reclaim', via, { kind: 'trigger', commitmentId: c.id, timeout: 'reclaim' }))) return;
    this.outages.push({ step: this.stepNo, actor: this.scenario.parties.seller, kind: 'timeout', reclaim: true });
    this.receipt(via, 'reclaim');
    this.row(buyer, 'reclaim', via, 'ok');
    this.balanceRows.push({ after: 'reclaim', balances: await this.snapshotBalances() });
  }

  private async cancel(seller: string, via: string, reason?: string): Promise<void> {
    const c = this.needCommitment(seller, 'cancel', via);
    if (!c) return;
    const reasonCode = reason === undefined ? undefined : stringToHex(reason, { size: 32 });
    const call = reasonCode === undefined ? 'cancel' : `cancel (reason code ${reasonCode.slice(0, 10)}…, 32 bytes the seller chose)`;
    const message = await this.sign(seller, {
      type: 'Cancel',
      commitmentId: c.id,
      seller: this.address(seller),
      ...(reasonCode ? { reasonCode } : {}),
      nonce: this.nonceFor(seller, 'msg'),
      expiresAt: plus(wholeSecond(Date.parse(this.ctx.clock.now())), DAY),
    } as const);
    if (!(await this.submit(seller, call, via, { kind: 'cancel', message }))) return;
    this.receipt(via, 'cancel');
    this.row(seller, call, via, 'ok');
    this.balanceRows.push({ after: this.label('cancel'), balances: await this.snapshotBalances() });
  }

  private async earlyAccept(buyer: string, via: string, opened?: string, side?: boolean): Promise<void> {
    const c = this.needCommitment(buyer, 'early_accept', via);
    if (!c) return;
    const attempt = this.delivery?.message.attempt ?? 1;
    let named = this.delivery ? deliveryHash(this.delivery.message) : ZERO32;
    if (opened !== undefined) {
      const override = this.signerOverride;
      this.signerOverride = undefined;
      named = deliveryHash((await this.signedDelivery(this.scenario.parties.seller, c, opened, false, attempt)).message);
      this.signerOverride = override;
    }
    const call = side !== undefined ? `early_accept (signed for ${side ? 'after' : 'before'} a reject)` : opened === undefined ? 'early_accept' : `early_accept (names a second signed delivery, fixtures/${opened}, not the posted one)`;
    const message = await this.sign(buyer, {
      type: 'EarlyAccept',
      commitmentId: c.id,
      buyer: this.address(buyer),
      attempt,
      deliveryHash: named,
      afterReject: side ?? c.state.kind === 'Rejected',
      nonce: this.nonceFor(buyer, 'msg'),
      expiresAt: c.state.kind === 'Rejected' ? plus(wholeSecond(Date.parse(this.ctx.clock.now())), DAY) : c.terms.timing.judgeBy,
    } as const);
    if (!(await this.submit(buyer, call, via, { kind: 'early_accept', message }))) return;
    this.receipt(via, 'early_accept');
    this.row(buyer, call, via, 'ok');
    this.balanceRows.push({ after: this.label('early_accept'), balances: await this.snapshotBalances() });
  }

  private async mutualSettle(payouts: Record<string, string>, releaseKey: boolean, via: string, carry?: string, names?: string, side?: boolean): Promise<void> {
    const { buyer, seller } = this.scenario.parties;
    const c = this.needCommitment(buyer, 'mutual_settle', via);
    if (!c) return;
    const call = side !== undefined ? `mutual_settle (signed for ${side ? 'after' : 'before'} a reject)` : carry === undefined ? 'mutual_settle' : `mutual_settle (carries the unposted delivery of fixtures/${carry}${names ? `, names fixtures/${names}` : ''})`;
    if (this.offline.has(seller)) {
      this.outages.push({ step: this.stepNo, actor: seller, kind: 'offline' });
      return this.row(seller, call, via, 'offline (no call)');
    }
    const delivered = 'delivery' in c.state ? c.state.delivery : null;
    let carried: Awaited<ReturnType<typeof this.signedDelivery>> | undefined;
    let named = delivered ? deliveryHash(delivered) : null;
    if (carry !== undefined) {
      carried = await this.signedDelivery(seller, c, carry, false, 1);
      named = deliveryHash(names === undefined ? carried.message : (await this.signedDelivery(seller, c, names, false, 1)).message);
    }
    const unsigned = {
      type: 'MutualSettlement' as const,
      commitmentId: c.id,
      deliveryHash: named,
      payouts: Object.entries(payouts).map(([name, amount]) => ({ to: this.address(name), amount: this.money(amount) })),
      releaseKey,
      afterReject: side ?? c.state.kind === 'Rejected',
      nonce: this.ctx.rng.hex32(),
      expiresAt: plus(wholeSecond(Date.parse(this.ctx.clock.now())), DAY),
    };
    const buyerSignature = await signMessage(this.keyFor(buyer), this.domain, unsigned);
    const sellerSignature = await signMessage(this.keyFor(seller), this.domain, unsigned);
    if (!(await this.submit(`${buyer} + ${seller}`, call, via, { kind: 'mutual_settle', message: { ...unsigned, buyerSignature, sellerSignature }, ...(carried ? { delivery: carried.message } : {}) }))) return;
    if (carried) this.delivery = carried;
    this.receipt(via, 'mutual_settle');
    this.row(`${buyer} + ${seller}`, call, via, 'ok');
    this.balanceRows.push({ after: this.label(call), balances: await this.snapshotBalances() });
  }

  private nonceFor(signer: string, scope: 'terms' | 'msg'): Hex32 {
    const key = `${signer}|${scope}`;
    const prev = this.lastNonce.get(key);
    let n: Hex32;
    if (prev && this.tampers.has('reuse_nonce') && !this.applied.has('reuse_nonce')) {
      n = prev;
      this.applied.add('reuse_nonce');
    } else n = this.ctx.rng.hex32();
    this.lastNonce.set(key, n);
    return n;
  }

  private tampering(t: Tamper): boolean {
    if (!this.tampers.has(t)) return false;
    this.applied.add(t);
    return true;
  }

  private tamperable(t: Tamper, honest: Hex32): Hex32 {
    return this.tampering(t) ? this.ctx.rng.hex32() : honest;
  }

  private label(call: string): string {
    return this.current === 1 ? call : `${call} #${this.current}`;
  }

  private async verifyKeyRelease(buyer: string, via: string): Promise<void> {
    const call = 'fetch key + verify plaintext hash';
    const c = this.needCommitment(buyer, call, via);
    if (!c) return;
    const released = await this.sim.keysFor(c.id, c.terms.buyer);
    const keyed = c.state.kind === 'Released' || (c.state.kind === 'Settled' && c.state.keyReleased);
    if (!keyed || released.length === 0 || !this.delivery) {
      return this.refuse(buyer, call, via, problem('invalid_state', `no key was released to the buyer in ${c.state.kind}`));
    }
    const expected = b64url(canonicalKeccak({ contentKey: this.delivery.contentKey, recipient: c.terms.buyer }));
    const matches = released.some((k) => k.ciphertext === expected) && sha256(this.delivery.plaintext) === this.delivery.message.plaintextSha256;
    this.receipt(via, 'fetch_key');
    if (!matches) return this.refuse(buyer, call, via, problem('invalid_state', 'released key does not open the delivered plaintext'));
    this.row(buyer, call, via, 'hash matches');
  }

  private events(): Array<LedgerEvent & { prevHash: Hex32 }> {
    return this.sim.log().map((e) => ({
      seq: e.seq,
      step: this.eventSteps[e.seq] ?? 0,
      type: e.type as SettlementEventType,
      hash: e.hash,
      prevHash: e.prevHash,
      ...(e.commitmentId ? { commitmentId: e.commitmentId } : {}),
    }));
  }

  private async replay(): Promise<{ ok: boolean; events: number }> {
    const evm = this.evm;
    if (evm) {
      const r = await evm.replayCheck();
      return { ok: r.ok && SimChain.verifyLog(evm.log()), events: evm.transactions().length };
    }
    const sim = this.sim as SimChain;
    const journal = sim.journal();
    const submits = journal.filter((e) => e.op === 'submit').length;
    try {
      const again = await SimChain.replay(this.genesis!, journal);
      return { ok: again.digest() === sim.digest() && SimChain.verifyLog(sim.log()), events: submits };
    } catch {
      return { ok: false, events: submits };
    }
  }

  private async invariants(replay: { ok: boolean }): Promise<Invariant[]> {
    this.current = 1;
    const st = this.state;
    const many = this.ids().length > 1;
    const settledIds = this.ids().filter((id) => SETTLED_STATES.includes(this.sim.escrowState(id)!.kind));
    const evm = this.evm;
    let leftInSettled = 0n;
    for (const id of settledIds) leftInSettled += evm ? await evm.heldFor(id) : ((this.sim as SimChain).ledger()[account.escrow(id)] ?? 0n);
    return checkInvariants({
      ...(many ? { escrowOfSettled: { settled: settledIds.length > 0, amount: leftInSettled } } : {}),
      balances: await this.snapshotBalances(),
      faucetTotal: this.faucetTotal,
      events: this.events(),
      finalState: st?.kind ?? null,
      releasedByDecision: st?.kind === 'Released' && st.via.kind !== 'early_accept' && st.via.kind !== 'accept_after_reject',
      keyForBuyer: !!this.decision?.keyForBuyer,
      settledWithKey: st?.kind === 'Settled' && st.keyReleased,
      replayOk: replay.ok,
    });
  }

  private async result(): Promise<StubRun> {
    const replay = await this.replay();
    const { parties, adjudicators, operators } = this.scenario;
    const money = [parties.buyerPayment, parties.sellerPayout].filter((n): n is string => n !== undefined);
    const ordered = [parties.buyer, ...money, ESCROW, parties.seller, adjudicators.primary, adjudicators.fallback, adjudicators.appeal, ...operators];
    const touched = (name: string) => this.balanceRows.some((r) => (r.balances[name] ?? 0n) !== 0n) || name === ESCROW;
    const state = this.state;
    return {
      actors: this.actors,
      accounts: ordered.filter(touched),
      commitment: this.terms && this.id ? { id: this.id, terms: this.terms } : null,
      others: [...this.slots.entries()]
        .filter(([n, s]) => n !== 1 && s.id !== null)
        .sort(([a], [b]) => a - b)
        .map(([n, s]) => ({ n, id: s.id!, finalState: this.sim.escrowState(s.id!)!.kind })),
      rulebookHash: this.club?.rulebookHash ?? rulebookHash(STUB_RULEBOOK),
      loaded: { club: this.loadedClub, terms: this.template !== null },
      rows: this.rows,
      balanceRows: this.balanceRows,
      judgments: this.judgments,
      events: this.events().map((e) => ({ seq: e.seq, step: e.step, type: e.type, hash: e.hash })),
      receipts: this.receipts,
      replay,
      invariants: await this.invariants(replay),
      states: this.states,
      finalState: state?.kind ?? null,
      problems: this.problems,
      outages: this.outages,
      autoAccepted: state?.kind === 'Released' && state.via.kind === 'first_instance' && state.via.decision.outcome === 'accept',
      balances: await this.snapshotBalances(),
    };
  }

  judgmentsBySlot(): ReadonlyMap<string, JudgmentView> {
    return new Map(this.judgedBySlot);
  }

  transactions(): Array<{ call: string; gasUsed: bigint; from: string; sentBy: string; via: string }> {
    const anyone = privateKeyToAccount(testKey(this.ctx.seed, 'anyone')).address.toLowerCase();
    const nameOf = (a: string) => this.actors.find((x) => x.address.toLowerCase() === a.toLowerCase())?.name ?? (a.toLowerCase() === anyone ? 'an unrelated account' : a);
    return this.evm?.transactions().map((t) => ({ call: t.call, gasUsed: t.gasUsed, from: t.from, sentBy: nameOf(t.from), via: t.via })) ?? [];
  }
}
