import {
  contractSignerRule,
  err,
  ok,
  SIM_BEACON,
  type AdjudicatorAcceptance,
  type AdjudicatorPolicy,
  type AdjudicatorRegistration,
  type Address,
  type AppealGround,
  type Commitment,
  type CommitmentTerms,
  type DealKey,
  type Decision,
  type Delivery,
  type EscrowState,
  type Hex32,
  type Judgment,
  type Problem,
  type Result,
  type Signature,
  type SignerCheck,
  type Timestamp,
  type TokenAmount,
} from '@holdback/core';
import type { Settlement, SubmitResult } from '@holdback/settlement';
import type { AdjudicatorSettlement, DecisionTask, OfferTask } from './settlement-port.js';
import { withMargin, type RandomnessSource } from './randomness.js';

export interface SettlementReads extends Settlement {
  now(): Timestamp;
  beacon(round: number): Hex32 | null;
  escrowState(id: Hex32): EscrowState | null;
  pool(adjudicator: Address): { junior: bigint; senior: bigint; reserved: bigint };
  reservations?(): Array<{ commitmentId: Hex32; adjudicator: string; amount: bigint }>;
}

export interface ContentStore {
  ciphertext(uri: string): Promise<Uint8Array>;
  publishRecord(record: Judgment): Promise<string>;
  publishDealKey?(key: DealKey): Promise<void>;
  dealKeys?(commitmentId: Hex32): Promise<readonly DealKey[]>;
}

const KEYED_STATES: ReadonlySet<EscrowState['kind']> = new Set(['AcceptedByAdjudicator', 'Agreed', 'Held']);

export interface AdapterOptions {
  chain: SettlementReads;
  store: ContentStore;
  registration(address: Address): Promise<AdjudicatorRegistration | null>;
  policy?(hash: Hex32): Promise<AdjudicatorPolicy | null>;
  drand?: RandomnessSource;
}

const APPEAL_GROUNDS: readonly AppealGround[] = ['wrong-outcome', 'missing-or-wrong-key', 'policy-or-panel-violation', 'mislabeled-model'];
const lc = (a: string): string => a.toLowerCase();
const fromSubmit = (r: SubmitResult): Result<unknown, Problem> => (r.ok ? ok(r.state) : err(r.problem));

export class SettlementAdapter implements AdjudicatorSettlement {
  readonly #o: AdapterOptions;
  readonly #sim: RandomnessSource;
  readonly #commitments = new Map<Hex32, Commitment>();
  #seq = 0;

  constructor(o: AdapterOptions) {
    if (o.drand && o.drand.kind !== 'drand-quicknet') throw new RangeError(`the drand option is a drand-quicknet source, not ${o.drand.kind}`);
    this.#o = o;
    this.#sim = {
      kind: 'sim',
      clock: SIM_BEACON,
      value: async (round) => {
        const value = o.chain.beacon(round);
        return value ? { value } : null;
      },
    };
  }

  get phaseOne(): boolean {
    const chain = this.#o.chain as SettlementReads & { profile?: string };
    return chain.kind !== 'sim' || chain.profile === 'phase_one';
  }

  signerCheck(): SignerCheck {
    return this.#o.chain.signerCheck?.() ?? contractSignerRule({ code: async () => '0x', isValidSignature: async () => false });
  }

  randomness(c: Commitment): RandomnessSource | null {
    const s = this.#o.chain.escrowState(c.id);
    if (!s) return null;
    const source = s.beaconSource ?? 'sim';
    return withMargin(source === 'sim' ? this.#sim : source === 'drand-quicknet' ? (this.#o.drand ?? null) : null, this.#o.chain.beaconMarginSec ?? 0);
  }

  now(): Timestamp {
    return this.#o.chain.now();
  }

  forget(commitmentId: Hex32): boolean {
    return this.#commitments.delete(commitmentId);
  }

  async #sync(): Promise<void> {
    for await (const e of this.#o.chain.events(this.#seq)) {
      this.#seq = e.seq + 1;
      if (!e.commitmentId) continue;
      if (e.type === 'commitment.offered') {
        const p = e.payload as { terms: CommitmentTerms; sellerSignature: Signature };
        const terms = (this.#o.chain.escrowState(e.commitmentId)?.terms as CommitmentTerms | undefined) ?? p.terms;
        this.#commitments.set(e.commitmentId, { ...terms, id: e.commitmentId, signatures: { seller: p.sellerSignature } });
      }
    }
  }

  async #cases(): Promise<Array<{ c: Commitment; s: EscrowState }>> {
    await this.#sync();
    const out: Array<{ c: Commitment; s: EscrowState }> = [];
    for (const [id, c] of this.#commitments) {
      const s = this.#o.chain.escrowState(id);
      if (s) out.push({ c, s });
    }
    return out;
  }

  #delivery(s: EscrowState): Delivery | null {
    if ('delivery' in s) return s.delivery;
    if ((s.kind === 'Released' || s.kind === 'Refunded') && s.via.kind === 'first_instance') return s.via.delivery;
    return null;
  }

  async offers(adjudicator: Hex32): Promise<OfferTask[]> {
    const me = lc(adjudicator);
    const pool = this.#o.chain.pool(adjudicator as Address);
    const free = pool.junior + pool.senior - pool.reserved;
    const bond = (token: string) => ({ token, amount: (free > 0n ? free : 0n).toString() }) as TokenAmount;
    return (await this.#cases())
      .filter(({ c, s }) => s.kind === 'Offered' && lc(c.adjudication.adjudicator) === me)
      .map(({ c }) => ({ commitment: c, unencumberedBond: bond(c.price.token) }));
  }

  async tasks(adjudicator: Hex32): Promise<DecisionTask[]> {
    const me = lc(adjudicator);
    const out: DecisionTask[] = [];
    for (const { c, s } of await this.#cases()) {
      const { adjudicator: primary, fallbackAdjudicator, appealAdjudicator } = c.adjudication;
      let task: Omit<DecisionTask, 'commitment' | 'attempt' | 'delivery'> | null = null;
      if (s.kind === 'Delivered' && lc(primary) === me) task = { role: 'primary', deadline: c.timing.judgeBy };
      else if (s.kind === 'FallbackJudging' && lc(fallbackAdjudicator) === me) task = { role: 'fallback', roundFixedAt: c.timing.judgeBy, deadline: c.timing.fallbackBy };
      else if (s.kind === 'Escalated' && lc(appealAdjudicator) === me) task = { role: 'appeal', roundFixedAt: s.escalation.at, firstDecider: s.escalation.by === 'fallback' ? fallbackAdjudicator : primary, deadline: s.escalation.appealDecideBy };
      else if ((s.kind === 'Released' || s.kind === 'Refunded') && s.via.kind === 'first_instance' && s.via.appeal.kind === 'open' && lc(appealAdjudicator) === me) {
        const grounds = s.via.appeal.appeal.grounds as AppealGround;
        task = {
          role: 'appeal',
          roundFixedAt: s.via.appeal.openedAt,
          firstOutcome: s.kind === 'Released' ? 'accept' : 'reject',
          firstDecider: s.via.decision.adjudicator,
          ...(APPEAL_GROUNDS.includes(grounds) ? { appealGround: grounds } : {}),
          deadline: s.via.appeal.appealDecideBy,
        };
      }
      if (!task) continue;
      const released = await this.#o.chain.keysFor(c.id, adjudicator as Address);
      const delivery = this.#delivery(s);
      if (!delivery) continue;
      const releasedKey = task.role === 'primary' ? undefined : released.at(-1);
      out.push({ ...task, commitment: c, attempt: delivery.attempt, delivery, ...(releasedKey ? { releasedKey } : {}) });
    }
    return out;
  }

  async dealKeysDue(adjudicator: Hex32): Promise<Commitment[]> {
    const store = this.#o.store;
    if (!store.dealKeys) return [];
    const me = lc(adjudicator);
    const out: Commitment[] = [];
    for (const { c, s } of await this.#cases()) {
      if (!KEYED_STATES.has(s.kind)) continue;
      const a = c.adjudication;
      if (![a.adjudicator, a.fallbackAdjudicator, a.appealAdjudicator].some((x) => lc(x) === me)) continue;
      if ((await store.dealKeys(c.id)).some((k) => lc(k.adjudicator) === me)) continue;
      out.push(c);
    }
    return out;
  }

  async publishDealKey(key: DealKey): Promise<void> {
    if (!this.#o.store.publishDealKey) throw new Error('this store publishes no deal keys');
    await this.#o.store.publishDealKey(key);
  }

  async dealKey(commitmentId: Hex32, adjudicator: Address): Promise<DealKey | null> {
    return (await this.#o.store.dealKeys?.(commitmentId))?.find((k) => lc(k.adjudicator) === lc(adjudicator)) ?? null;
  }

  async takeoversDue(adjudicator: Hex32): Promise<Commitment[]> {
    const now = Date.parse(this.now());
    return (await this.#cases())
      .filter(({ c, s }) => s.kind === 'Delivered' && lc(c.adjudication.fallbackAdjudicator) === lc(adjudicator) && now >= Date.parse(c.timing.judgeBy) && now < Date.parse(c.timing.fallbackBy))
      .map(({ c }) => c);
  }

  async triggerFallback(commitmentId: Hex32): Promise<Result<unknown, Problem>> {
    return fromSubmit(await this.#o.chain.trigger(commitmentId, 'fallback'));
  }

  async bondCover(adjudicator: Hex32, c: Commitment): Promise<bigint> {
    const { chain } = this.#o;
    const a = adjudicator as Address;
    const pool = chain.pool(a);
    const free = pool.junior + pool.senior - pool.reserved;
    const held = chain.reservations?.().find((r) => r.commitmentId === c.id && lc(r.adjudicator) === lc(a))?.amount ?? 0n;
    return (free > 0n ? free : 0n) + held;
  }

  async appealExpiriesDue(adjudicator: Hex32): Promise<Hex32[]> {
    if (this.phaseOne) return [];
    const now = Date.parse(this.now());
    return (await this.#cases())
      .filter(({ s }) => {
        if ((s.kind !== 'Released' && s.kind !== 'Refunded') || s.via.kind !== 'first_instance' || lc(s.via.decision.adjudicator) !== lc(adjudicator)) return false;
        const a = s.via.appeal;
        return (a.kind === 'none' && now >= Date.parse(a.appealBy)) || (a.kind === 'open' && now >= Date.parse(a.appealDecideBy));
      })
      .map(({ c }) => c.id);
  }

  // SimChain only: party appeals and bonds stay in the full protocol (ADR-0031 §8).
  async expireAppeal(commitmentId: Hex32): Promise<Result<unknown, Problem>> {
    return fromSubmit(await this.#o.chain.trigger(commitmentId, 'appeal_expiry'));
  }

  ciphertext(uri: string): Promise<Uint8Array> {
    return this.#o.store.ciphertext(uri);
  }

  publishRecord(record: Judgment): Promise<string> {
    return this.#o.store.publishRecord(record);
  }

  async submit(message: AdjudicatorAcceptance | Decision): Promise<Result<unknown, Problem>> {
    const idempotencyKey = `${message.type}:${message.commitmentId}:${message.nonce}`;
    const r =
      message.type === 'AdjudicatorAcceptance'
        ? await this.#o.chain.submit({ kind: 'adjudicator_accept', message }, { idempotencyKey })
        : await this.#o.chain.submit({ kind: 'decide', message }, { idempotencyKey });
    return fromSubmit(r);
  }

  registration(address: Hex32): Promise<AdjudicatorRegistration | null> {
    return this.#o.registration(address as Address);
  }

  async policy(hash: Hex32): Promise<AdjudicatorPolicy | null> {
    return (await this.#o.policy?.(hash)) ?? null;
  }
}
