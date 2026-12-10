import { canonicalKeccak, err, ok, problem, type AdjudicatorPolicy, type Address, type CommitmentTerms, type Delivery, type DecisionOutcome, type Hex32, type PanelNumbers, type Problem, type Result, type Sha256 } from '@holdback/core';
import { sha256 } from '@holdback/core/crypto';
import {
  describeUnavailable,
  implementationsFor,
  intake,
  loadReferences,
  panelPlan,
  requestInputHash,
  runPipeline,
  type IntakeErrorCode,
  type KeptTable,
  type JudgeProvider as PipelineProvider,
  type LoadedRegistry,
  type PanelSeat,
} from '@holdback/judgment';
import { readdirSync, readFileSync } from 'node:fs';
import { keccak256 } from 'viem';
import type { CapturedFrom, JudgeProvider, JudgeRequest } from './recorded.js';

const REFERENCE_DIR = new URL('../../../fixtures/data/reference/', import.meta.url);
let referenceStore: Map<string, Uint8Array> | undefined;
async function readReference(uri: string): Promise<Uint8Array> {
  if (!referenceStore) {
    referenceStore = new Map();
    let names: string[] = [];
    try {
      names = readdirSync(REFERENCE_DIR);
    } catch {
    }
    for (const name of names) {
      const bytes = new Uint8Array(readFileSync(new URL(name, REFERENCE_DIR)));
      referenceStore.set(sha256(bytes), bytes);
    }
  }
  const id = /(sha256:[0-9a-f]{64})$/.exec(uri)?.[1];
  const bytes = id ? referenceStore.get(id) : undefined;
  if (!bytes) throw new Error(`no reference ${uri.slice(0, 120)} in the runner's store`);
  return bytes;
}

const UNSTORED_DIR = 'fixtures/data/unstored/';

export type Role = 'primary' | 'fallback' | 'appeal';

export interface PanelMemberView {
  judgeId: string;
  provider: string;
  family: string;
  model: string;
  status: 'ok' | 'abstain' | 'timeout' | 'error';
  source: 'recorded' | 'fake';
  capturedFrom?: CapturedFrom;
  overall: 'pass' | 'fail' | 'abstain' | null;
  scores: number[];
  injectionSuspected: boolean;
  inputHash: Hex32;
  verdictHash?: Hex32;
}

export interface CheckView {
  id: string;
  type: string;
  required: boolean;
  passed: boolean;
  detail?: string;
}

export interface JudgmentView {
  adjudicator: string;
  role: Role;
  attempt: number;
  intake: { plaintextSha256: Sha256; mime: string; bytes: number; source: string; hashVerified: boolean; normalized: boolean; refused?: IntakeErrorCode };
  checks: CheckView[];
  screen: { flagged: boolean; signals: Array<{ kind: string; detail?: string }> };
  panel: {
    ran: boolean;
    size: number;
    minFamilies: number;
    template: 'first-instance' | 'appeal';
    promptTemplateHash: Hex32;
    rubricHash: Hex32;
    seedSource: 'commit-reveal' | 'beacon';
    beaconRound: number | null;
    seedCommitment: Hex32 | null;
    seed: Hex32;
    seedMatches: boolean | null;
    members: PanelMemberView[];
    numbers?: PanelNumbers;
  };
  aggregate: { decision: DecisionOutcome; weightedScore: number | null; passCount?: number; failCount?: number; validCount?: number; passFamilies?: string[]; reasons: string[] };
  outcome: DecisionOutcome | null;
  bound?: { screenVersion: string; registryHash: Hex32; buildScreenVersion: string; buildRegistryHash: Hex32 };
}

export interface RunJudgmentInput {
  scenario: string;
  adjudicator: string;
  adjudicatorAddress: Address;
  role: Role;
  terms: Pick<CommitmentTerms, 'acceptance' | 'deliverable'>;
  commitmentId: Hex32;
  delivery: Delivery;
  plaintext: Uint8Array;
  source: string;
  seed: Hex32;
  seedCommitment: Hex32 | null;
  beaconRound: number | null;
  registry: LoadedRegistry;
  policy: AdjudicatorPolicy;
  kept?: KeptTable;
  firstOutcome?: 'accept' | 'reject';
}

const SELLER_FAULTS: readonly IntakeErrorCode[] = ['mime_not_allowed', 'mime_mismatch', 'payload_too_large', 'decrypt_failed', 'plaintext_hash_mismatch', 'not_utf8', 'view_not_applied'];

export async function runJudgment(input: RunJudgmentInput, judges: JudgeProvider): Promise<Result<JudgmentView, Problem>> {
  const { terms, role, policy, registry } = input;
  const appeal = role === 'appeal';
  const rubric = terms.acceptance.rubric;
  const rubricHash = canonicalKeccak(rubric);
  const impl = implementationsFor(policy, input.kept);
  if (!impl.ok) return err(problem('policy_mismatch', impl.error));
  const promptTemplateHash = appeal ? impl.value.templates.appealHash : impl.value.templates.firstHash;
  const familiesAvailable = new Set(registry.active.map((e) => e.family)).size;
  const size = appeal ? policy.appealPanelSize : policy.panelSize;
  const minFamilies = appeal ? Math.max(policy.minFamilies, Math.min(policy.minFamiliesAppeal, familiesAvailable)) : policy.minFamilies;

  if (input.source.startsWith(UNSTORED_DIR)) {
    const { uri, sha256: ct } = input.delivery.ciphertext;
    return err(problem('adjudicator_unavailable', `the delivery's ciphertext ${uri} (${ct}) was not returned by the runner's store (${input.source} is under ${UNSTORED_DIR}); not judged, retrying (no record)`));
  }

  const ciphertext = input.plaintext;
  const intaken = await intake({
    delivery: {
      ...input.delivery,
      ciphertext: { ...input.delivery.ciphertext, sha256: sha256(ciphertext) },
      encryptedKeys: [{ recipient: input.adjudicatorAddress, scheme: 'x25519-xsalsa20poly1305', ciphertext: 'AA' }],
    },
    ciphertext,
    recipient: input.adjudicatorAddress,
    format: terms.deliverable.format,
    ...(terms.acceptance.judgedView ? { view: terms.acceptance.judgedView } : {}),
    unwrapKey: async () => new Uint8Array(32),
    open: async (ct) => ct,
  });

  const base = {
    adjudicator: input.adjudicator,
    role,
    attempt: input.delivery.attempt,
  };
  const panelBase = {
    size,
    minFamilies,
    template: appeal ? ('appeal' as const) : ('first-instance' as const),
    promptTemplateHash,
    rubricHash,
    seedSource: role === 'primary' ? ('commit-reveal' as const) : ('beacon' as const),
    beaconRound: input.beaconRound,
    seedCommitment: input.seedCommitment,
    seed: input.seed,
    seedMatches: input.seedCommitment === null ? null : keccak256(input.seed) === input.seedCommitment,
  };
  const intakeView = { plaintextSha256: input.delivery.plaintextSha256, mime: input.delivery.plaintextMime, bytes: input.plaintext.length, source: input.source };

  if (!intaken.ok) {
    if (!SELLER_FAULTS.includes(intaken.error.code)) return err(problem('invalid_state', `intake: ${intaken.error.code}`));
    const view: JudgmentView = {
      ...base,
      intake: { ...intakeView, hashVerified: false, normalized: false, refused: intaken.error.code },
      checks: [],
      screen: { flagged: false, signals: [] },
      panel: { ...panelBase, ran: false, members: [] },
      aggregate: { decision: 'reject', weightedScore: null, reasons: [`intake refused the delivery: ${intaken.error.code}`] },
      outcome: 'reject',
    };
    return ok(view);
  }

  const plan = panelPlan({ registry, seed: input.seed, commitmentId: input.commitmentId, size, minFamilies, criteria: rubric.criteria });
  if (!plan.ok) return err(problem('invalid_terms', `panel: ${plan.error}`));
  const seats = new Map<string, PanelSeat>(plan.value.seats.map((s) => [s.judgeId, s]));

  const sources = new Map<string, { source: 'recorded' | 'fake'; capturedFrom?: CapturedFrom }>();
  let loud: Error | null = null;
  const provider: PipelineProvider = {
    async complete(req) {
      const seat = seats.get(req.judgeId)!;
      const request: JudgeRequest = {
        scenario: input.scenario,
        role,
        judgeId: seat.judgeId,
        provider: seat.provider,
        family: seat.family,
        model: req.model,
        promptTemplateHash,
        inputHash: requestInputHash(req),
        rubricHash,
      };
      try {
        const r = judges.judge(request);
        sources.set(req.judgeId, { source: r.status === 'recorded' ? 'recorded' : 'fake', ...(r.capturedFrom ? { capturedFrom: r.capturedFrom } : {}) });
        return { kind: 'ok', text: JSON.stringify(r.verdict) };
      } catch (e) {
        loud ??= e as Error;
        return { kind: 'error', transport: false, detail: (e as Error).name };
      }
    },
  };
  const loaded = await loadReferences(terms.acceptance.deterministicChecks, readReference);
  if (loaded.unavailable.length) return err(problem('adjudicator_unavailable', `reference files unavailable from the runner's store: ${describeUnavailable(loaded.unavailable)}`));
  const references = loaded.references;
  const run = await runPipeline({
    intake: intaken.value,
    acceptance: terms.acceptance,
    references,
    deliverable: { description: terms.deliverable.description, format: terms.deliverable.format },
    policy: {
      minValid: appeal ? policy.minValidAppeal : policy.minValid,
      minFamilies,
      ...((appeal ? policy.minDecisionFamiliesAppeal : policy.minDecisionFamilies) !== undefined ? { minDecisionFamilies: (appeal ? policy.minDecisionFamiliesAppeal : policy.minDecisionFamilies)! } : {}),
      rationaleMaxChars: policy.rationaleMaxChars,
      acceptSupermajority: policy.acceptSupermajority,
      rejectSupermajority: policy.rejectSupermajority,
    },
    seats: plan.value.seats,
    registry: plan.value.registry,
    provider,
    nonces: plan.value.nonces,
    criteriaFor: plan.value.criteriaFor,
    sampleSeed: plan.value.sampleSeed,
    template: appeal ? 'appeal' : 'first-instance',
    versions: impl.value.versions,
    ...(input.kept ? { kept: input.kept } : {}),
    ...(appeal ? { appealKind: input.firstOutcome ? ('party' as const) : ('escalated' as const) } : {}),
  });
  if (loud) throw loud;
  if (!run.ok) return err(run.error);
  const draft = run.value;

  const types = new Map(terms.acceptance.deterministicChecks.map((c) => [c.id, c.type as string]));
  const members: PanelMemberView[] = draft.panel.members.map((m) => {
    const v = m.verdict;
    const byId = new Map((v?.criteria ?? []).map((c) => [c.id, c.score]));
    const src = sources.get(m.judgeId) ?? { source: judges.kind };
    const view: PanelMemberView = {
      judgeId: m.judgeId,
      provider: m.provider,
      family: m.family,
      model: m.model,
      status: m.status === 'recorded' ? 'ok' : m.status,
      source: src.source,
      overall: v ? v.overall : m.status === 'abstain' ? 'abstain' : null,
      scores: v ? rubric.criteria.map((c) => byId.get(c.id) ?? 0) : [],
      injectionSuspected: v?.injectionSuspected ?? false,
      inputHash: m.inputHash,
    };
    if (src.capturedFrom) view.capturedFrom = src.capturedFrom;
    if (v && 'format' in v) view.verdictHash = canonicalKeccak(v);
    return view;
  });

  const outcome: DecisionOutcome | null = impl.value.aggregation.signedOutcome(draft.aggregate.decision, { appeal, ...(input.firstOutcome ? { firstOutcome: input.firstOutcome } : {}) });

  return ok({
    ...base,
    intake: { ...intakeView, hashVerified: draft.intake.plaintextHashVerified, normalized: draft.intake.normalized },
    checks: draft.deterministic.map((c) => ({ id: c.checkId, type: types.get(c.checkId) ?? 'unknown', required: c.required, passed: c.passed, ...(c.detail !== undefined ? { detail: c.detail } : {}) })),
    screen: { flagged: draft.screen.flagged, signals: draft.screen.signals.map((s) => ({ kind: s.kind, ...(s.detail !== undefined ? { detail: s.detail } : {}) })) },
    panel: { ...panelBase, ran: draft.panel.ran, members, ...(draft.panel.numbers ? { numbers: draft.panel.numbers } : {}) },
    aggregate: draft.aggregate,
    outcome,
  });
}
