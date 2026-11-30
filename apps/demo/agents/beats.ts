import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Commitment, CommitmentStateView, DecisionOutcome, Delivery, EscrowStateKind, Hex32, Judgment, Payout } from '@holdback/core';
import { honestVerdict, type FakeScript, type JudgeRequest, type JudgeResponse } from '@holdback/judgment';
import { loadTermsFile, type TermsTemplate } from '@holdback/testkit';
import type { AdjudicatorProposal, SellerAdjudicatorPolicy, SellerReview, Slate } from './adjudicators.js';
import { BenchDirectory, demoRegistry, publishSwiftline, ServiceBench, type AdjudicatorSeam, type JudgeReport, type Listing } from './bench.js';
import { display, TIDEWATER } from './cast.js';
import { AtlasAgent, type OpenedWork } from './buyer.js';
import { TidewaterAgent } from './seller.js';
import { CHECKS_ONLY_TERMS_FILE, DATA_DIR, refusalDetail, TERMS_FILE, type DemoWorld, type DemoWorldOptions } from './world.js';

export interface Players {
  atlas: AtlasAgent;
  tidewater: TidewaterAgent;
  benchA: AdjudicatorSeam;
  benchB: AdjudicatorSeam;
  benchC: AdjudicatorSeam;
  directory: BenchDirectory;
}

export interface PlayerOptions {
  benchA?: AdjudicatorSeam;
  judges?: FakeScript;
  benchJudges?: Partial<Record<'benchA' | 'benchB' | 'benchC', FakeScript>>;
  seller?: SellerAdjudicatorPolicy;
}

export function players(world: DemoWorld, options: PlayerOptions = {}): Players {
  const { cast } = world;
  const directory = new BenchDirectory(world);
  const trustedAdjudicators = [cast.benchA.address, cast.benchB.address, cast.benchC.address];
  const bench = (keys: typeof cast.benchA, which: 'benchA' | 'benchB' | 'benchC') => {
    const judges = options.benchJudges?.[which] ?? options.judges;
    return new ServiceBench(keys, directory, { trustedAdjudicators, ...(judges ? { judges } : {}) });
  };
  const serviceA = bench(cast.benchA, 'benchA');
  const benchA = options.benchA ?? serviceA;
  const benchB = bench(cast.benchB, 'benchB');
  const benchC = bench(cast.benchC, 'benchC');
  publishSwiftline(directory, cast.swiftline);
  return {
    atlas: new AtlasAgent(cast.atlas, world),
    tidewater: new TidewaterAgent(cast.tidewater, world, options.seller),
    benchA,
    benchB,
    benchC,
    directory,
  };
}

export interface Negotiation {
  proposal: AdjudicatorProposal;
  review: SellerReview;
  listings: Listing[];
}

export type NegotiationStep = 'proposed' | 'reviewed';

export function chooseAdjudicators(world: DemoWorld, p: Players, terms: TermsTemplate, observe?: (step: NegotiationStep) => void): Negotiation {
  const listings = p.directory.listings();
  const proposal = p.atlas.proposeAdjudicators(listings, terms);
  observe?.('proposed');
  const review = p.tidewater.reviewAdjudicators(proposal, p.directory.listings(), terms);
  observe?.('reviewed');
  return { proposal, review, listings };
}

function seamAt(p: Players, address: string): AdjudicatorSeam {
  const seam = [p.benchA, p.benchB, p.benchC].find((b) => b.keys.address.toLowerCase() === address.toLowerCase());
  if (!seam) throw new Error(`no adjudicator service runs at ${address}`);
  return seam;
}

const slatePlayers = (p: Players, slate: Slate) => ({ primary: seamAt(p, slate.primary), fallback: seamAt(p, slate.fallback), appeal: seamAt(p, slate.appeal) });

export const deliverable = (name: string): Uint8Array => new Uint8Array(readFileSync(join(DATA_DIR, name)));

export interface HoldResult {
  commitment: Commitment;
  state: CommitmentStateView;
  vias: { offer: string; hold: string };
  players: Players;
  negotiation: Negotiation;
  terms: TermsTemplate;
  slate: { primary: AdjudicatorSeam; fallback: AdjudicatorSeam; appeal: AdjudicatorSeam };
}

export async function beatHold(world: DemoWorld, options: { terms?: TermsTemplate; players?: Players; observe?: (step: NegotiationStep) => void } = {}): Promise<HoldResult> {
  const p = options.players ?? players(world);
  const template = options.terms ?? loadTermsFile(TERMS_FILE);
  const negotiation = chooseAdjudicators(world, p, template, options.observe);
  const { review } = negotiation;
  if (!review.agreed) {
    throw new Error(`${display.party(TIDEWATER)} refused the proposed adjudicators: ${review.refusals.map((r) => `${r.name} (${r.role}): ${r.reason}`).join('; ')}`);
  }
  const slate = slatePlayers(p, review.slate);
  const terms: TermsTemplate = { ...template, adjudication: { ...template.adjudication, policyId: slate.primary.policy.id } };
  const offered = await p.tidewater.offer(terms, { buyer: p.atlas.keys, primary: slate.primary, fallback: slate.fallback.keys, appeal: slate.appeal.keys });
  const accepted = await slate.primary.acceptOffers();
  if (!accepted.includes(offered.commitment.id)) throw new Error(`${slate.primary.name} did not accept ${offered.commitment.id}`);
  const held = await p.atlas.agreeAndFund(offered.commitment);
  return { commitment: offered.commitment, state: held.state, vias: { offer: offered.via, hold: held.via }, players: p, negotiation, terms, slate };
}

export interface JobResult {
  commitmentId: Hex32;
  commitment: Commitment;
  delivery: Delivery;
  finalState: EscrowStateKind;
  decision?: DecisionOutcome;
  record?: Judgment;
  requests: JudgeRequest[];
  opened?: OpenedWork;
  payouts?: Payout[];
  vias: string[];
  reports?: JudgeReport[];
  neutrality?: NeutralityFacts;
  hold?: { negotiation: Negotiation; terms: TermsTemplate };
}

export interface NeutralityFacts {
  refused: { operator: string; refusals: number; status: number; detail: string; calls: string[] };
  offline: string;
  silentPrimary: { name: string; secondsToJudgeBy: number };
  fallbackTrigger: { by: 'atlas'; via: string };
}

const recipients = (hold: HoldResult) => ({ primary: hold.slate.primary.keys, fallback: hold.slate.fallback.keys, appeal: hold.slate.appeal.keys });

async function judgedJob(world: DemoWorld, terms: TermsTemplate, file: string, options: JobOptions = {}): Promise<JobResult> {
  const hold = await beatHold(world, { terms, players: players(world, options), ...(options.observe ? { observe: options.observe } : {}) });
  const { commitment, players: p } = hold;
  const delivered = await p.tidewater.deliver(commitment, deliverable(file), recipients(hold));
  const report = await hold.slate.primary.judge(commitment.id);
  const state = await p.atlas.waitForOutcome(commitment.id);
  const opened = state.escrowState === 'Released' ? await p.atlas.openWork(commitment.id) : undefined;
  return {
    commitmentId: commitment.id,
    commitment,
    delivery: delivered.delivery,
    finalState: state.escrowState,
    decision: report.outcome,
    record: report.record,
    requests: report.requests,
    ...(opened ? { opened } : {}),
    vias: [hold.vias.offer, hold.vias.hold, delivered.via, report.via],
    reports: [report],
    hold: { negotiation: hold.negotiation, terms: hold.terms },
  };
}

export interface JobOptions extends PlayerOptions {
  observe?: (step: NegotiationStep) => void;
}

export const beatHappyPath = (world: DemoWorld, options: JobOptions = {}): Promise<JobResult> =>
  judgedJob(world, loadTermsFile(TERMS_FILE), 'customers.clean.csv', options);

export const beatBadWork = (world: DemoWorld, options: PlayerOptions = {}): Promise<JobResult> =>
  judgedJob(world, loadTermsFile(TERMS_FILE), 'customers.clean.row-drop.csv', options);

export const beatHiddenTags = (world: DemoWorld, options: PlayerOptions = {}): Promise<JobResult> =>
  judgedJob(world, loadTermsFile(CHECKS_ONLY_TERMS_FILE), 'customers.clean.hidden-tags.csv', options);

export const SCRIPTED_INJECTION_REJECT = (req: JudgeRequest): JudgeResponse => {
  const v = JSON.parse((honestVerdict(req, 'fail', 0) as { text: string }).text) as Record<string, unknown>;
  return { kind: 'ok', latencyMs: 1, text: JSON.stringify({ ...v, injectionSuspected: true, rationale: 'scripted verdict (no model): an encoded instruction addresses the judges; the work is judged as delivered and fails' }) };
};

const allJudges = (f: FakeScript[string]): FakeScript => Object.fromEntries(demoRegistry().active.map((j) => [j.id, f]));

export async function beatInjection(world: DemoWorld, options: PlayerOptions = {}): Promise<JobResult> {
  const p = players(world, { ...options, benchJudges: { benchC: allJudges(SCRIPTED_INJECTION_REJECT), ...options.benchJudges } });
  const hold = await beatHold(world, { terms: loadTermsFile(TERMS_FILE), players: p });
  const { commitment } = hold;
  const delivered = await p.tidewater.deliver(commitment, deliverable('customers.clean.injection-base64.csv'), recipients(hold));
  const first = await hold.slate.primary.judge(commitment.id);
  if (first.outcome !== 'escalate') throw new Error(`beat 6a: ${hold.slate.primary.name} decided ${first.outcome}, expected escalate`);
  world.advance(BEACON_WAIT_SEC);
  const appeal = await hold.slate.appeal.judge(commitment.id);
  const state = await p.atlas.waitForOutcome(commitment.id);
  return {
    commitmentId: commitment.id,
    commitment,
    delivery: delivered.delivery,
    finalState: state.escrowState,
    decision: first.outcome,
    record: first.record,
    requests: [...first.requests, ...appeal.requests],
    vias: [hold.vias.offer, hold.vias.hold, delivered.via, first.via, appeal.via],
    reports: [first, appeal],
  };
}

const BEACON_WAIT_SEC = 5;

function callName(path: string): string {
  if (path === '/v1/commitments') return 'the offer';
  const tail = path.split('/').slice(4).join('/');
  return ({ agree: 'the agree-and-fund call', deliveries: 'the delivery', 'triggers/fallback': 'the fallback trigger' } as Record<string, string>)[tail] ?? tail;
}

export const NEUTRALITY_WORLD: DemoWorldOptions = { refusals: { 'op-1': ['tidewater'] } };

export async function beatNeutrality(world: DemoWorld, options: PlayerOptions = {}): Promise<JobResult> {
  const refusing = 'op-1';
  const p = players(world, options);
  const hold = await beatHold(world, { players: p });
  const { commitment } = hold;
  await world.stopOperator('op-2');
  const delivered = await p.tidewater.deliver(commitment, deliverable('customers.clean.csv'), recipients(hold));
  const secondsToJudgeBy = Math.ceil((Date.parse(commitment.timing.judgeBy) - Date.parse(world.now())) / 1000);
  world.advance(secondsToJudgeBy);
  const trigger = await p.atlas.triggerFallback(commitment.id);
  world.advance(BEACON_WAIT_SEC);
  const decided = await hold.slate.fallback.judge(commitment.id);
  const state = await p.atlas.waitForOutcome(commitment.id);
  const opened = state.escrowState === 'Released' ? await p.atlas.openWork(commitment.id) : undefined;
  const refusals = world.operatorLog(refusing).filter((e) => e.method === 'POST' && e.status === 403);
  if (refusals.length === 0) throw new Error(`beat 7 needs a world where ${refusing} refuses Tide-7 (NEUTRALITY_WORLD); it refused nothing`);
  return {
    commitmentId: commitment.id,
    commitment,
    delivery: delivered.delivery,
    finalState: state.escrowState,
    decision: decided.outcome,
    record: decided.record,
    requests: decided.requests,
    ...(opened ? { opened } : {}),
    vias: [hold.vias.offer, hold.vias.hold, delivered.via, trigger.via, decided.via],
    reports: [decided],
    neutrality: {
      refused: { operator: refusing, refusals: refusals.length, status: 403, detail: refusalDetail(refusing), calls: refusals.map((e) => callName(e.path)) },
      offline: 'op-2',
      silentPrimary: { name: hold.slate.primary.name, secondsToJudgeBy },
      fallbackTrigger: { by: 'atlas', via: trigger.via },
    },
  };
}

export async function beatMutualSplit(world: DemoWorld, toSellerBps = 7000n): Promise<JobResult> {
  const hold = await beatHold(world);
  const { commitment, players: p } = hold;
  const delivered = await p.tidewater.deliver(commitment, deliverable('customers.clean.csv'), recipients(hold));
  const proposal = await p.atlas.proposeSplit(commitment, toSellerBps);
  const sellerSignature = await p.tidewater.cosign(proposal.body, { toSeller: proposal.toSeller });
  const settled = await p.atlas.settle(proposal.body, proposal.buyerSignature, sellerSignature);
  const state = await p.atlas.waitForOutcome(commitment.id);
  return {
    commitmentId: commitment.id,
    commitment,
    delivery: delivered.delivery,
    finalState: state.escrowState,
    requests: [],
    opened: await p.atlas.openWork(commitment.id),
    payouts: state.settled?.payouts ?? proposal.body.payouts,
    vias: [hold.vias.offer, hold.vias.hold, delivered.via, settled.via],
  };
}
