import { openJudgmentNotes, withNotes, type Commitment, type Hex32, type Judgment, type SettlementEvent } from '@holdback/core';
import { adjudicatorProfiles, type ProfileView, type Slate } from '@holdback/demo/agents/adjudicators.js';
import {
  beatBadWork,
  beatHappyPath,
  beatHiddenTags,
  beatInjection,
  beatMutualSplit,
  beatNeutrality,
  NEUTRALITY_WORLD,
  type JobResult,
  type Negotiation,
  type NegotiationStep,
} from '@holdback/demo/agents/beats.js';
import { clearJudgingTimes, liveJudgesInUse, takeJudgingTime, type JudgingTime } from '@holdback/demo/agents/bench.js';
import type { JudgeRequest } from '@holdback/judgment';
import { createDemoWorld, type ActorName, type DemoWorld, type DemoWorldOptions } from '@holdback/demo/agents/world.js';
import { judgePromptView, verdictView } from '../transcript/judge.js';
import { formatAmount } from '../transcript/money.js';
import { Holdback } from '@holdback/sdk';
import { fetchPartyView, sharedRecordEvent } from './record.js';
import { plain } from '@holdback/testkit';
import type { AdjudicatorProfile, Amount, BalanceRow, BeatTranscript, CastKey, DemoEvent, EventSource, JudgeSeat, JudgingTiming, Json, SlateKeys, Via } from '../transcript/types.js';

export const SIMCHAIN_NOTE =
  "measured on SimChain in this run: scripted agents over the operator API; the adjudicator service with scripted judges, seated from config/judges.yaml's pinned placeholder model IDs. Times are wall-clock milliseconds on this machine.";
export const SIMCHAIN_LIVE_NOTE =
  'measured on SimChain in this run: scripted agents over the operator API; the adjudicator service with live judges, pinned models from two families (Anthropic, DeepSeek) seated from config/judges-live.yaml and called during this run. Times are wall-clock milliseconds on this machine, model calls included.';

export const seedOf = (beat: number): number => (beat <= 4 ? 7 : 7 + beat);
export interface BeatMeta {
  title: string;
  summary: string;
  litmus: string;
}

export const BEAT_META: Readonly<Record<number, BeatMeta>> = {
  1: {
    title: 'Choose, agree and hold',
    summary:
      'Ledger filters the published adjudicators by the club rulebook and proposes three; Tide-7 checks them against its own policy and agrees; Tide-7 offers terms naming exactly that slate; Clearfield accepts and reserves bond; Ledger agrees and holds price plus fee in one call.',
    litmus: 'the agents choose the adjudicator; the hold; machine speed',
  },
  2: { title: 'Deliver without revealing', summary: 'Tide-7 uploads the cleaned CSV encrypted. Ledger sees only hashes; the content key is sealed to Clearfield.', litmus: 'the two-sided hold: money and work' },
  3: {
    title: 'Defended judgment',
    summary: 'Deterministic checks pass; the panel seed is revealed; three pinned judges from two families give scripted verdicts; one judge\'s prompt and verdict are shown; Clearfield accepts.',
    litmus: 'defended multi-model judgment',
  },
  4: { title: 'Settle', summary: 'Funds go to Tide-7 and the content key to Ledger in the same step; Ledger checks the plaintext hash.', litmus: 'fair exchange' },
  5: {
    title: 'Bad work',
    summary: 'A second job: the deliverable drops 8% of rows. A required check fails and Ledger is refunded in one step; Tide-7 keeps the work.',
    litmus: 'the hold; delivery versus payment for data',
  },
  6: {
    title: 'Injection attempt',
    summary:
      "A delivery hides a base64 instruction telling the judges to pass it: Clearfield's screen flags it, its panel cannot accept, it escalates to Atrium, whose five judges (scripted verdicts) reject with the flag in the record, and Ledger is refunded. A second delivery hides tag characters aimed at Ledger itself under an empty rubric: it is accepted, the screen report records it, and Ledger's SDK strips the payload before Ledger reads the file.",
    litmus: 'the defenses',
  },
  7: {
    title: 'Nobody in control',
    summary:
      "op-1 refuses to relay for Tide-7's commitment and op-2 then goes offline: the agents' SDKs fail over, then submit straight to SimChain. Clearfield stays silent past judgeBy; Ledger triggers the fallback and Northgate decides. The commitment settles under its signed terms. The club operator signs nothing in this flow.",
    litmus: 'neutrality',
  },
  10: {
    title: 'Agree without a judge',
    summary: 'A third job. Ledger finds a gap; both agents co-sign a 70/30 split. Ledger gets the key, Clearfield never judges and its reservation is released, and the fee returns to Ledger.',
    litmus: '2-of-3: consent first, adjudicator only on disagreement',
  },
};

const ACTORS: readonly [ActorName, CastKey][] = [
  ['atlas', 'buyer'],
  ['tidewater', 'seller'],
  ['bench-a', 'benchA'],
  ['bench-b', 'benchB'],
  ['bench-c', 'benchC'],
];
const BENCHES: readonly [ActorName, CastKey][] = ACTORS.slice(2);

const lc = (s: string) => s.toLowerCase();
const tusdBase = (v: bigint): Amount => ({ token: 'tUSD', amount: v.toString() });

interface Snapshot {
  ledger: Record<string, bigint>;
  reserved: Partial<Record<CastKey, bigint>>;
}

class Recorder {
  readonly stamps = new Map<number, { ms: number; snap: Snapshot }>();
  readonly marks = new Map<NegotiationStep, number>();

  mark(step: NegotiationStep): void {
    this.marks.set(step, this.elapsed());
  }
  private t0 = 0;
  initial!: Snapshot;

  constructor(private readonly world: DemoWorld) {
    const chain = world.chain;
    const submit = chain.submit.bind(chain);
    const trigger = chain.trigger.bind(chain);
    chain.submit = async (...args) => this.after(await submit(...args));
    chain.trigger = async (...args) => this.after(await trigger(...args));
  }

  start(): void {
    this.t0 = performance.now();
    this.initial = this.snapshot();
  }

  elapsed(): number {
    return this.at(performance.now());
  }

  at(mark: number): number {
    return Math.round(mark - this.t0);
  }

  private snapshot(): Snapshot {
    const reserved: Snapshot['reserved'] = {};
    for (const [name, key] of BENCHES) reserved[key] = this.world.chain.pool(this.world.addressOf(name)).reserved;
    return { ledger: this.world.chain.ledger(), reserved };
  }

  private after<T>(result: T): T {
    const ms = this.elapsed();
    const snap = this.snapshot();
    for (const e of this.world.chain.log()) if (!this.stamps.has(e.seq)) this.stamps.set(e.seq, { ms, snap });
    return result;
  }
}

interface Run {
  world: DemoWorld;
  recorder: Recorder;
  commitment: Commitment;
  result?: JobResult;
  doneMs: number;
  events: SettlementEvent[];
  choice?: { negotiation: Negotiation; profiles: ProfileView[] };
  judging?: JudgingTime;
  shared: DemoEvent;
}

type JobOut = (JobResult & { choice?: Run['choice'] }) | { commitment: Commitment; choice?: Run['choice'] };

async function openedByBuyer(world: DemoWorld, result: JobResult): Promise<JobResult> {
  const buyer = world.cast.atlas;
  const open = async (r: Judgment): Promise<Judgment> => {
    const notes = await openJudgmentNotes(r, buyer.address, buyer.encryption.secretKey);
    return notes ? withNotes(r, notes) : r;
  };
  return {
    ...result,
    ...(result.record ? { record: await open(result.record) } : {}),
    ...(result.reports ? { reports: await Promise.all(result.reports.map(async (x) => ({ ...x, record: await open(x.record) }))) } : {}),
  };
}

async function runJob(seed: number, job: (world: DemoWorld, recorder: Recorder) => Promise<JobOut>, options: DemoWorldOptions = {}): Promise<Run> {
  const world = await createDemoWorld({ ...options, seed });
  clearJudgingTimes();
  try {
    const recorder = new Recorder(world);
    recorder.start();
    const out = await job(world, recorder);
    const doneMs = recorder.elapsed();
    const events = world.chain.log().filter((e) => e.commitmentId === out.commitment.id);
    const choice = 'choice' in out && out.choice ? { choice: out.choice } : {};
    const result = 'vias' in out && Array.isArray(out.vias) ? (out as JobResult) : undefined;
    const judging = takeJudgingTime(out.commitment.id);
    const published = result?.reports?.map((r) => r.record) ?? (result?.record ? [result.record] : []);
    const shared = await compareRecords(world, out.commitment.id, published, recorder.elapsed());
    const read = result ? await openedByBuyer(world, result) : undefined;
    return { world, recorder, commitment: out.commitment, ...(read ? { result: read } : {}), doneMs, events, ...choice, ...(judging ? { judging } : {}), shared };
  } finally {
    await world.close();
  }
}

async function compareRecords(world: DemoWorld, id: Hex32, published: readonly Judgment[], atMs: number): Promise<DemoEvent> {
  const url = (op: string) => world.operatorUrl(op);
  const signers = new Map<string, Via>();
  for (const [op, via] of [['op-1', 'op1'], ['op-2', 'op2']] as const) {
    try {
      const status = await new Holdback({ operators: [url(op)], pollMs: 10, requestTimeoutMs: 500 }).status();
      signers.set(lc(status.receiptSigner), via);
    } catch {
    }
  }
  const records = (hash: string) => published.find((r) => r.recordHash === hash);
  const record = published.at(-1);
  const client = (first: string, second: string) => new Holdback({ operators: [url(first), url(second)], settlement: world.chain, pollMs: 10 });
  const copies = [
    { who: 'buyer' as const, view: await fetchPartyView(client('op-1', 'op-2'), id, records) },
    { who: 'seller' as const, view: await fetchPartyView(client('op-2', 'op-1'), id, records) },
  ];
  const judgedBy = record && ACTORS.find(([name]) => lc(world.addressOf(name)) === lc(record.adjudicator))?.[1];
  return sharedRecordEvent(atMs, copies, { signers, ...(judgedBy ? { judgedBy } : {}) });
}

const happyJob = async (world: DemoWorld, recorder: Recorder): Promise<JobOut> => {
  const result = await beatHappyPath(world, { observe: (step) => recorder.mark(step) });
  if (!result.hold) throw new Error('beatHappyPath returned no negotiation');
  return { ...result, choice: { negotiation: result.hold.negotiation, profiles: adjudicatorProfiles(result.hold) } };
};

class Narrator {
  private readonly who = new Map<string, CastKey>();
  private readonly out: { phase: 1 | 2 | 3 | 4; e: DemoEvent }[] = [];

  private readonly offStage = new Set<string>();

  constructor(private readonly run: Run) {
    for (const [name, key] of ACTORS) this.who.set(lc(run.world.addressOf(name)), key);
    this.offStage.add(lc(run.world.addressOf('swiftline')));
  }

  private key(address: string): CastKey {
    const k = this.who.get(lc(address));
    if (!k) throw new Error(`no cast member at ${address}`);
    return k;
  }

  private maybeKey(address: string): CastKey | undefined {
    return this.who.get(lc(address));
  }

  private account(acct: string): CastKey | null {
    if (acct.startsWith('escrow:')) return 'escrow';
    const bond = /^bond:(0x[0-9a-f]{40}):(junior|senior)$/.exec(acct);
    if (bond && this.offStage.has(bond[1]!)) return null;
    return this.key(bond ? bond[1]! : acct);
  }

  private balances(atMs: number, label: string, snap: Snapshot): DemoEvent {
    const sums = new Map<CastKey, bigint>();
    for (const [acct, v] of Object.entries(snap.ledger)) {
      const k = this.account(acct);
      if (k === null) continue;
      sums.set(k, (sums.get(k) ?? 0n) + v);
    }
    const order: CastKey[] = ['buyer', 'seller', 'escrow', 'benchA', 'benchB', 'benchC'];
    const rows: BalanceRow[] = order.map((k) => ({
      who: k,
      amount: tusdBase(sums.get(k) ?? 0n),
      ...(snap.reserved[k] === undefined ? {} : { reserved: tusdBase(snap.reserved[k]!) }),
    }));
    return { kind: 'balances', atMs, actor: 'chain', label, rows };
  }

  private recordFor(recordHash: string): Judgment | undefined {
    const r = this.run.result;
    return r?.reports?.find((x) => x.record.recordHash === recordHash)?.record ?? (r?.record?.recordHash === recordHash ? r.record : undefined);
  }

  private operatorKey(id: string): CastKey {
    if (id === 'op-1') return 'op1';
    if (id === 'op-2') return 'op2';
    throw new Error(`unknown operator ${id}`);
  }

  private via(e: SettlementEvent): Via {
    const v = e.submittedVia ?? 'direct';
    if (v === 'op-1') return 'op1';
    if (v === 'op-2') return 'op2';
    if (v === 'direct') return 'direct';
    throw new Error(`unknown relay ${v}`);
  }

  private push(phase: 1 | 2 | 3 | 4, e: DemoEvent): void {
    this.out.push({ phase, e });
  }

  build(options: { signed: boolean }): { phase: 1 | 2 | 3 | 4; e: DemoEvent }[] {
    const { commitment: c, result, events, recorder } = this.run;
    const record = result?.record;
    this.push(1, this.balances(0, 'before', recorder.initial));
    if (this.run.choice) this.negotiation(this.run.choice.negotiation);
    const stamp = (e: SettlementEvent) => recorder.stamps.get(e.seq)!;
    const facts = result?.neutrality;
    let decidedRole = 'primary';
    for (let i = 0; i < events.length; i++) {
      const e = events[i]!;
      const { ms, snap } = stamp(e);
      const p = e.payload;
      switch (e.type) {
        case 'commitment.offered':
          if (facts && e.submittedVia !== facts.refused.operator) {
            const r = facts.refused;
            this.push(1, {
              kind: 'neutrality',
              atMs: ms,
              actor: 'seller',
              target: this.operatorKey(r.operator),
              failure: 'refused',
              consequence: `${r.operator}'s own relay policy answered HTTP ${r.status} ("${r.detail}") to ${r.refusals} write calls during the job: ${r.calls.join(', ')}. Each agent's SDK moved on at once under the same idempotency key; ${r.operator} holds no authority over the commitment`,
              via: this.via(e),
            });
          }
          this.push(1, {
            kind: 'offer',
            atMs: ms,
            actor: 'seller',
            commitmentId: c.id,
            price: c.price,
            fee: c.adjudication.fee,
            primary: this.key(c.adjudication.adjudicator),
            fallback: this.key(c.adjudication.fallbackAdjudicator),
            appeal: this.key(c.adjudication.appealAdjudicator),
            disclosure: c.disclosure.level,
          });
          if (options.signed)
            this.push(1, {
              kind: 'signed',
              atMs: ms,
              actor: 'seller',
              messageType: 'Offer: the commitment terms Tide-7 signed',
              signer: c.seller,
              body: JSON.parse(JSON.stringify(p.terms)) as { [key: string]: Json },
              signature: String(p.sellerSignature),
            });
          break;
        case 'adjudicator.accepted':
          this.push(1, { kind: 'acceptance', atMs: ms, actor: this.key(String(e.actor)), bondReserved: p.bondReserved as Amount, seedCommitment: String(p.seedCommitment) });
          break;
        case 'hold.funded':
          this.push(1, { kind: 'hold', atMs: ms, actor: 'buyer', amount: (p.amount as Amount | null) ?? tusdBase(BigInt(c.price.amount) + BigInt(c.adjudication.fee.amount)), via: this.via(e) });
          this.push(1, this.balances(ms, 'after hold', snap));
          break;
        case 'delivery.submitted': {
          const recipients = events
            .slice(i + 1)
            .filter((x) => x.type === 'key.released' && stamp(x).ms === ms)
            .map((x) => this.key(String(x.payload.recipient)));
          const ct = p.ciphertext as { bytes: number };
          if (facts) {
            this.push(2, {
              kind: 'neutrality',
              atMs: ms,
              actor: 'seller',
              target: this.operatorKey(facts.offline),
              failure: 'offline',
              consequence: `${facts.offline} stopped before the delivery and ${facts.refused.operator} still refuses, so Tide-7's SDK submits the signed delivery straight to SimChain (${this.via(e) === 'direct' ? 'measured: submitted directly' : `measured: relayed by ${e.submittedVia}`}). No operator is required`,
              via: this.via(e),
            });
          }
          this.push(2, {
            kind: 'delivery',
            atMs: ms,
            actor: 'seller',
            deliveryHash: String(p.deliveryHash),
            plaintextSha256: String(p.plaintextSha256),
            ciphertextBytes: ct.bytes,
            keyRecipients: recipients,
            via: this.via(e),
          });
          this.push(2, this.balances(ms, 'after delivery', snap));
          break;
        }
        case 'fallback.triggered': {
          if (!facts) break;
          const t = facts.fallbackTrigger;
          this.push(3, {
            kind: 'neutrality',
            atMs: ms,
            actor: t.by === 'atlas' ? 'buyer' : 'chain',
            target: this.key(c.adjudication.adjudicator),
            failure: 'offline',
            consequence: `${facts.silentPrimary.name} never decided: SimChain time moved ${facts.silentPrimary.secondsToJudgeBy.toLocaleString('en-US')} s from the delivery to judgeBy with no decision on the log. Ledger triggered the fallback (anyone may; SimChain checks only the deadline). Northgate Review receives the content key only now, and its panel seed is beacon round ${String(p.beaconRound)}`,
            via: this.via(e),
          });
          break;
        }
        case 'judgment.decided': {
          const prevMs = i > 0 ? stamp(events[i - 1]!).ms : 0;
          this.push(3, this.balances(prevMs, 'before the decision', i > 0 ? stamp(events[i - 1]!).snap : recorder.initial));
          const report = result?.reports?.find((r) => r.record.recordHash === p.recordHash);
          const decidedRecord = report?.record ?? this.recordFor(String(p.recordHash)) ?? record;
          const j = report?.timing ?? this.run.judging;
          const clamp = (mark: number | undefined) => (mark === undefined ? ms : Math.min(ms, Math.max(prevMs, recorder.at(mark))));
          const checksDone = j?.panel?.startedAt ?? j?.publishedAt;
          if (decidedRecord) this.judgment({ checksMs: clamp(checksDone), panelMs: clamp(j?.panel?.endedAt) }, decidedRecord, report?.requests ?? result?.requests ?? []);
          decidedRole = String(p.role);
          const delivered = events.find((x) => x.type === 'delivery.submitted');
          const timing = j && delivered ? { timing: this.judgingTiming(j, ms, ms - stamp(delivered).ms, clamp, decidedRecord) } : {};
          if (p.outcome === 'escalate') {
            const appeal = result?.reports?.find((r) => r.record.role === 'appeal')?.record;
            this.push(3, {
              kind: 'escalation',
              atMs: ms,
              actor: this.key(String(e.actor)),
              to: this.key(c.adjudication.appealAdjudicator),
              reason: plain(decidedRecord?.aggregate.reasons[0] ?? 'escalated'),
              panelSize: appeal?.panel.members.length ?? 0,
              families: appeal ? new Set(appeal.panel.members.map((m) => m.family)).size : 0,
            });
            break;
          }
          this.push(3, { kind: 'decision', atMs: ms, actor: this.key(String(e.actor)), role: p.role as 'primary', outcome: p.outcome as 'accept' | 'reject', via: this.via(e), ...timing });
          break;
        }
        case 'settlement.released':
        case 'settlement.refunded': {
          const postings = (p.postings as { from: string; to: string; amount: Amount; why: string }[]).filter((x) => x.from.startsWith('escrow:'));
          const keyTo = this.keyReleasedAt(i, ms);
          this.push(4, {
            kind: 'settlement',
            atMs: ms,
            actor: 'escrow',
            settlement: e.type === 'settlement.released' ? 'release' : 'refund',
            payouts: postings.map((x) => ({ to: this.account(x.to) ?? this.key(x.to), amount: x.amount, reason: x.why })),
            ...(keyTo ? { keyReleasedTo: keyTo } : {}),
            via: this.via(e),
          });
          const decider = this.key(String(e.actor));
          if (decidedRole !== 'appeal') {
            this.push(4, {
              kind: 'finality',
              atMs: ms,
              actor: 'chain',
              payee: e.type === 'settlement.released' ? 'seller' : 'buyer',
              appealWindowSec: c.timing.appealWindowSec,
              bondAtRisk: c.price,
              bondHolder: decider,
            });
          }
          this.push(4, this.balances(ms, 'after settlement', snap));
          break;
        }
        case 'commitment.settled': {
          const payouts = (p.payouts as { to: string; amount: Amount }[]).map((x) => ({ to: this.key(x.to), amount: x.amount, reason: 'co-signed share of the price' }));
          const keyTo = this.keyReleasedAt(i, ms);
          this.push(4, {
            kind: 'settlement',
            atMs: ms,
            actor: 'escrow',
            settlement: 'mutual',
            payouts: [...payouts, { to: 'buyer', amount: c.adjudication.fee, reason: 'fee returned; no adjudicator judged' }],
            ...(keyTo ? { keyReleasedTo: keyTo } : {}),
            via: this.via(e),
          });
          this.push(4, this.balances(ms, 'after settlement', snap));
          break;
        }
        default:
          break;
      }
    }
    const opened = result?.opened;
    if (opened) {
      const stripped = opened.removed.tagChars > 0 ? { stripped: { what: 'Unicode tag characters', count: opened.removed.tagChars } } : {};
      this.push(4, { kind: 'open', atMs: this.run.doneMs, actor: 'buyer', plaintextSha256: opened.plaintextSha256, matchesDelivery: opened.matchesDelivery, bytes: opened.bytes, ...stripped });
    }
    this.push(4, this.run.shared);
    return this.out;
  }

  private negotiation(n: Negotiation): void {
    const { proposal, review } = n;
    if (!review.agreed) throw new Error('beat 1 ran without an agreed slate');
    const slate = (s: Slate): SlateKeys => ({ primary: this.key(s.primary), fallback: this.key(s.fallback), appeal: this.key(s.appeal) });
    const marks = this.run.recorder.marks;
    this.push(1, {
      kind: 'adjudicator-proposal',
      atMs: marks.get('proposed') ?? 0,
      actor: 'buyer',
      registrations: proposal.considered.length,
      rules: proposal.rules.map(plain),
      considered: proposal.considered.map((c) => {
        const who = this.maybeKey(c.address);
        return { name: plain(c.name), ...(who ? { who } : {}), eligible: c.eligible, reasons: c.reasons.map(plain) };
      }),
      proposed: slate(proposal.slate),
    });
    this.push(1, {
      kind: 'adjudicator-agreement',
      atMs: marks.get('reviewed') ?? 0,
      actor: 'seller',
      agreed: slate(review.slate),
      policy: review.policy.map(plain),
      bondRequired: tusdBase(review.requiredFreeBond),
      bonds: review.checks.map((c) => ({ who: this.key(c.address), free: tusdBase(c.freeBond) })),
    });
  }

  private keyReleasedAt(i: number, ms: number): CastKey | undefined {
    const { events, recorder } = this.run;
    const k = events.slice(i + 1).find((x) => x.type === 'key.released' && recorder.stamps.get(x.seq)!.ms === ms);
    return k ? this.key(String(k.payload.recipient)) : undefined;
  }

  private judgingTiming(j: JudgingTime, decisionMs: number, afterDeliveryMs: number, clamp: (mark: number | undefined) => number, record: Judgment | undefined): JudgingTiming {
    const seats = record?.panel.members.length ?? 0;
    const marks: [string, number | undefined][] = j.panel
      ? [
          ['reading the delivery and fetching its ciphertext', j.fetchedAt],
          ['decrypting, checks and screen', j.panel.startedAt],
          [`panel of ${seats} ${liveJudgesInUse() ? 'live' : 'scripted'} judges`, j.panel.endedAt],
          ['aggregating and publishing the signed record', j.publishedAt],
          ['signing and submitting the decision', decisionMs],
        ]
      : [
          ['reading the delivery and fetching its ciphertext', j.fetchedAt],
          ['decrypting, checks, screen and publishing the signed record', j.publishedAt],
          ['signing and submitting the decision', decisionMs],
        ];
    const parts: { what: string; ms: number }[] = [];
    let from = clamp(j.startedAt);
    let pending = '';
    for (const [what, mark] of marks) {
      if (mark === undefined) {
        pending = pending ? `${pending}; ${what}` : what;
        continue;
      }
      const to = what === 'signing and submitting the decision' ? decisionMs : clamp(mark);
      parts.push({ what: pending ? `${pending}; ${what}` : what, ms: to - from });
      pending = '';
      from = to;
    }
    return {
      afterDeliveryMs,
      judgingMs: decisionMs - clamp(j.startedAt),
      ...(j.panel ? { panelMs: Math.round(j.panel.endedAt - j.panel.startedAt) } : {}),
      parts,
    };
  }

  private judgment(at: { checksMs: number; panelMs: number }, record: Judgment, requests: readonly JudgeRequest[]): void {
    const r: Judgment = {
      ...record,
      deterministic: record.deterministic.map((d) => (d.detail === undefined ? d : { ...d, detail: plain(d.detail) })),
      screen: { ...record.screen, signals: record.screen.signals.map((s) => (s.detail === undefined ? s : { ...s, detail: plain(s.detail) })) },
      aggregate: { ...record.aggregate, reasons: record.aggregate.reasons.map(plain) },
    };
    const actor = this.key(r.adjudicator);
    const weights = this.run.commitment.acceptance.rubric.criteria.map((x) => x.weight);
    const totalWeight = weights.reduce((a, b) => a + b, 0);
    this.push(3, {
      kind: 'checks',
      atMs: at.checksMs,
      actor,
      results: r.deterministic.map((d) => ({
        id: d.checkId,
        type: this.run.commitment.acceptance.deterministicChecks.find((x) => x.id === d.checkId)?.type ?? 'check',
        required: d.required,
        passed: d.passed,
        detail: d.detail ?? (d.passed ? 'passed' : 'failed'),
      })),
    });
    const details = r.screen.signals.map((s) => s.detail ?? s.kind).join('; ');
    this.push(3, {
      kind: 'screen',
      atMs: at.checksMs,
      actor,
      flagged: r.screen.flagged,
      signals: r.screen.signals.map((s) => s.kind),
      consequence: r.screen.flagged
        ? `${details}; recorded in the signed judgment record, which says: ${r.aggregate.reasons.join('; ')}`
        : r.panel.ran
          ? 'the panel may decide'
          : `no panel sits, because ${r.aggregate.reasons.join('; ')}`,
    });
    if (!r.panel.ran) return;
    const judges: JudgeSeat[] = r.panel.members.map((m, n) => {
      const v = m.verdict;
      const score = v && totalWeight > 0 ? Math.trunc((v.criteria.reduce((s, x, j) => s + x.score * (weights[j] ?? 0), 0) * 100) / totalWeight) : undefined;
      return { seat: n + 1, model: m.model, family: m.family, verdict: v?.overall ?? 'abstain', ...(score === undefined ? {} : { score }) };
    });
    this.push(3, {
      kind: 'panel',
      atMs: at.panelMs,
      actor,
      seed: r.panel.seed ?? '',
      seedSource: r.panel.seedSource,
      rule: r.aggregate.reasons[0] ?? '',
      judges,
      outcome: r.aggregate.decision,
    });
    const seat = r.panel.members[0];
    const request = seat && requests.find((q) => q.judgeId === seat.judgeId && q.model === seat.model);
    if (seat && request)
      this.push(3, {
        kind: 'judge-prompt',
        atMs: at.panelMs,
        actor,
        seat: 1,
        model: seat.model,
        family: seat.family,
        inputHash: seat.inputHash,
        scripted: !liveJudgesInUse(),
        prompt: judgePromptView(request.system, request.user),
        ...(seat.verdict ? { verdict: verdictView(seat.verdict) } : {}),
      });
  }
}

const DEADLINE_FROM: Readonly<Record<ProfileView['terms']['deadline']['after'], string>> = {
  deliverBy: 'after the delivery deadline',
  judgeBy: "after the primary's judgeBy (fallback takeover)",
  appeal: 'after an appeal is filed',
};

function profileOf(v: ProfileView, who: CastKey | undefined): AdjudicatorProfile {
  const t = v.terms;
  const terms: { label: string; value: string }[] = [
    { label: 'Fee', value: `${formatAmount(t.fee)} minimum (registration)${t.feeRateBps === undefined ? '' : `; priced at ${Math.trunc(t.feeRateBps / 100)}.${String(t.feeRateBps % 100).padStart(2, '0')}% of the price`}` },
    {
      label: 'Panel',
      value: `${t.panelSize ?? '?'} judges from at least ${t.minFamilies ?? '?'} families${t.threshold ? `; accept or reject by ${t.threshold.numerator}/${t.threshold.denominator} of valid verdicts` : ''}`,
    },
    { label: 'Appeal panel', value: `${t.appealPanelSize ?? '?'} judges from at least ${t.minFamiliesAppeal ?? '?'} families` },
    { label: 'Decides within', value: `${t.deadline.sec} s ${DEADLINE_FROM[t.deadline.after]} (terms file)` },
    { label: 'Appeal window', value: `${t.appealWindowSec} s (terms file)` },
    { label: 'Bond', value: `${formatAmount(t.bond)} on SimChain; ${formatAmount(t.freeBond)} free` },
  ];
  if (t.registryHash) terms.push({ label: 'Registry', value: `${t.registryHash.slice(0, 10)}… (${liveJudgesInUse() ? 'config/judges-live.yaml' : 'config/judges.yaml'})` });
  return {
    ...(who ? { who } : {}),
    name: plain(v.name),
    tagline: v.tagline,
    roles: [...v.roles],
    selected: v.selected,
    ...(v.declinedBecause ? { declinedBecause: v.declinedBecause.map(plain) } : {}),
    ...(v.sellerChecks ? { sellerChecks: v.sellerChecks.map(plain) } : {}),
    judges: v.judges,
    harness: [...v.harness],
    terms,
    history: { rolePlay: true, lines: [...v.history.lines] },
  };
}

const NOTE_EXTRA: Readonly<Record<number, string>> = {
  6: " In the first delivery Atrium's five appeal judges are scripted to reject and report suspected injection (scripted verdicts, no model). The second delivery is a separate commitment on its own world; its times start where the first job's end.",
  7: ' op-1 refuses through its relay policy hook and op-2 is stopped, both on this run; SimChain time jumps to judgeBy while Clearfield stays silent, so the wall-clock times do not include that wait.',
};

const LIVE_SUMMARY: Readonly<Record<number, string>> = {
  3: "Deterministic checks pass; the panel seed is revealed; three pinned judges from two families (live models) give their verdicts; one judge's prompt and verdict are shown; Clearfield decides.",
  6: "A delivery hides a base64 instruction telling the judges to pass it: Clearfield's screen flags it, so its panel cannot accept and it escalates to Atrium, whose five live judges decide under the flagged-appeal rule (accept only unanimously with no injection suspected). A second delivery hides tag characters aimed at Ledger itself under an empty rubric: it is accepted, the screen report records it, and Ledger's SDK strips the payload before Ledger reads the file.",
};
const LIVE_NOTE_EXTRA: Readonly<Record<number, string>> = {
  6: " In the first delivery Atrium's five appeal judges are live models; nothing is scripted for them. The second delivery is a separate commitment on its own world; its times start where the first job's end.",
};

const transcript = (beat: number, run: Run, events: DemoEvent[]): BeatTranscript => {
  const live = liveJudgesInUse();
  const meta = { ...BEAT_META[beat]!, ...(live && LIVE_SUMMARY[beat] ? { summary: LIVE_SUMMARY[beat] } : {}) };
  const extra = (live ? LIVE_NOTE_EXTRA[beat] : undefined) ?? NOTE_EXTRA[beat] ?? '';
  const who = new Map(ACTORS.map(([name, key]) => [lc(run.world.addressOf(name)), key]));
  const adjudicators = run.choice && beat === 1 ? { adjudicators: run.choice.profiles.map((v) => profileOf(v, who.get(lc(v.address)))) } : {};
  return {
    ...adjudicators,
    format: 'holdback.demo.transcript/v0',
    beat,
    title: meta.title,
    summary: meta.summary,
    litmus: meta.litmus,
    mode: live ? 'live' : 'scripted',
    source: { kind: 'simchain', note: `${live ? SIMCHAIN_LIVE_NOTE : SIMCHAIN_NOTE}${extra}` },
    commitmentId: run.commitment.id as Hex32,
    events,
  };
};

async function beatSix(): Promise<BeatTranscript> {
  const injection = await runJob(seedOf(6), (w) => beatInjection(w));
  const tags = await runJob(TAGS_SEED, (w) => beatHiddenTags(w));
  const first = new Narrator(injection).build({ signed: false }).map((x) => x.e);
  const offset = injection.doneMs + 1;
  const second = new Narrator(tags)
    .build({ signed: false })
    .map((x) => x.e)
    .map((e) => ({ ...e, atMs: e.atMs + offset, ...(e.kind === 'balances' ? { label: `second delivery, ${e.label}` } : {}) }) as DemoEvent);
  return transcript(6, injection, [...first, ...second]);
}

const TAGS_SEED = 7 + 60;

export function simchainSource(): EventSource {
  let happy: Promise<Run> | undefined;
  const beats = [1, 2, 3, 4, 5, 6, 7, 10];
  return {
    name: 'simchain',
    beats: () => beats,
    run: async (beat) => {
      switch (beat) {
        case 1:
        case 2:
        case 3:
        case 4: {
          happy ??= runJob(seedOf(1), happyJob);
          const run = await happy;
          const all = new Narrator(run).build({ signed: true });
          return transcript(beat, run, all.filter((x) => x.phase === beat).map((x) => x.e));
        }
        case 6:
          return beatSix();
        case 7: {
          const run = await runJob(seedOf(7), (w) => beatNeutrality(w), NEUTRALITY_WORLD);
          return transcript(7, run, new Narrator(run).build({ signed: false }).map((x) => x.e));
        }
        case 5:
        case 10: {
          const job = beat === 5 ? beatBadWork : (w: DemoWorld) => beatMutualSplit(w);
          const run = await runJob(seedOf(beat), (w) => job(w));
          return transcript(beat, run, new Narrator(run).build({ signed: false }).map((x) => x.e));
        }
        default:
          throw new RangeError(`the SimChain source has no beat ${beat}; available: ${beats.join(', ')}`);
      }
    },
  };
}
