import type { FilesResult } from './files.js';
import type { Hex32, MimeType, PanelMember, PanelNumbers, Problem, Result } from '@holdback/core';
import { canonicalKeccak, err, ok, problem } from '@holdback/core';
import { preDecision, type Aggregate, type PanelVerdict, type PreDecision } from './aggregate.js';
import { runChecks, type CheckOutcome } from './checks/index.js';
import type { Intaken } from './intake.js';
import { implementationsFor, KEPT, NEWEST_VERSIONS, type AggregationImpl, type KeptTable, type PolicyVersions } from './kept.js';
import { buildPrompt, type Nonces, type PromptTemplateKind } from './prompt.js';
import { anchorKey, NO_REFS, plaintextBytes, workView } from './refs.js';
import { validateTermsText, type ScreenResult } from './screen.js';
import type { VerdictCuts } from './verdict.js';
import { statedNumbers, validatePolicy, validateRubric, type JudgmentAcceptance, type JudgmentCriterion, type JudgmentPolicy } from './terms.js';
import type { Judgment } from '@holdback/core';

export interface PanelSeat {
  judgeId: string;
  provider: string;
  family: string;
  model: string;
}

export type JudgeRegistry = ReadonlyMap<string, { family: string }>;

export interface JudgeRequest {
  judgeId: string;
  provider: string;
  model: string;
  system: string;
  user: string;
  temperature: 0;
  maxOutputTokens: number;
}

export type JudgeResponse =
  | { kind: 'ok'; text: string; latencyMs?: number; served?: string }
  | { kind: 'timeout' }
  | { kind: 'error'; transport: boolean; detail: string };

export interface JudgeProvider {
  complete(request: JudgeRequest): Promise<JudgeResponse>;
}

export type PipelinePolicy = JudgmentPolicy;

export interface PipelineInput {
  intake: Intaken;
  acceptance: JudgmentAcceptance;
  deliverable: { description: string; format?: MimeType };
  policy: PipelinePolicy;
  versions?: PolicyVersions;
  kept?: KeptTable;
  seats: readonly PanelSeat[];
  registry?: JudgeRegistry;
  provider: JudgeProvider;
  nonces: (seat: PanelSeat, index: number) => Nonces;
  sampleSeed?: (seat: PanelSeat, index: number) => Hex32;
  appealKind?: 'escalated' | 'party';
  template?: PromptTemplateKind;
  criteriaFor?: (seat: PanelSeat, index: number) => readonly JudgmentCriterion[];
  references?: ReadonlyMap<string, Uint8Array>;
  files?: ReadonlyMap<string, FilesResult>;
  maxDataChars?: number;
  maxOutputTokens?: number;
}

export interface JudgmentDraft {
  intake: Judgment['intake'];
  deterministic: Judgment['deterministic'];
  screen: ScreenResult;
  panel: { ran: boolean; members: PanelMember[]; numbers?: PanelNumbers };
  aggregate: Aggregate;
}

const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,127}$/;
const ALIAS_WORD = /latest|preview|current|default|stable|newest|beta|experimental/i;
const VERSION_STAMP = /[-_@](?:\d{8}|\d{4}-\d{2}-\d{2}|\d{3,4})$/;

export const callableModelId = (model: string): string => model.replace(/@\d{4}-\d{2}-\d{2}$/, '');

export const servedOther = (seat: Pick<PanelSeat, 'model'>, res: JudgeResponse): boolean => res.kind === 'ok' && res.served !== undefined && res.served !== callableModelId(seat.model);

export function isPinnedModelId(model: string, registry?: JudgeRegistry): boolean {
  if (!MODEL_ID.test(model) || ALIAS_WORD.test(model)) return false;
  return registry ? registry.has(model) : VERSION_STAMP.test(model);
}

const normFamily = (f: string) => f.trim().toLowerCase();

function resolveSeats(seats: readonly PanelSeat[], policy: PipelinePolicy, registry?: JudgeRegistry): Result<string[], string> {
  const families: string[] = [];
  for (const s of seats) {
    if (!isPinnedModelId(s.model, registry)) {
      return err(`model ${JSON.stringify(s.model.slice(0, 80))} for ${s.judgeId} is not a pinned model ID${registry ? ' in the registry' : ''}`);
    }
    const family = normFamily(registry ? registry.get(s.model)!.family : s.family);
    if (!family) return err(`no family for ${s.judgeId}`);
    families.push(family);
  }
  if (new Set(seats.map((s) => s.judgeId)).size !== seats.length) return err('duplicate judgeId in the panel');
  const byModel = new Map<string, string[]>();
  for (const s of seats) byModel.set(s.model, [...(byModel.get(s.model) ?? []), s.judgeId]);
  for (const ids of byModel.values()) {
    if (ids.length === 1) continue;
    const first = ids.find((id) => !id.endsWith(':2'));
    if (ids.length > 2 || !first || !ids.includes(`${first}:2`)) return err('duplicate model ID in the panel');
  }
  const distinct = new Set(families).size;
  if (distinct < policy.minFamilies) return err(`the panel has ${distinct} model families; the policy needs ${policy.minFamilies}`);
  return ok(families);
}

function saneResponse(res: unknown): JudgeResponse {
  if (typeof res !== 'object' || res === null) return { kind: 'error', transport: false, detail: 'the provider returned no response object' };
  const r = res as Record<string, unknown>;
  if (r['kind'] === 'timeout') return { kind: 'timeout' };
  if (r['kind'] === 'error') return { kind: 'error', transport: r['transport'] === true, detail: typeof r['detail'] === 'string' ? r['detail'].slice(0, 200) : 'provider error' };
  if (r['kind'] === 'ok' && typeof r['text'] === 'string') {
    const ms = r['latencyMs'];
    const served = r['served'] === undefined ? {} : { served: typeof r['served'] === 'string' ? r['served'].slice(0, 128) : '' };
    return typeof ms === 'number' && Number.isSafeInteger(ms) && ms >= 0 ? { kind: 'ok', text: r['text'], latencyMs: ms, ...served } : { kind: 'ok', text: r['text'], ...served };
  }
  return { kind: 'error', transport: false, detail: 'the answer carried no text string' };
}

const LONE_SURROGATE = /\p{Cs}/gu;

function wellFormed<T>(value: T): T {
  if (typeof value === 'string') return value.replace(LONE_SURROGATE, '\uFFFD') as T;
  if (Array.isArray(value)) return value.map((v) => wellFormed(v)) as T;
  if (value !== null && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [wellFormed(k), wellFormed(v)])) as T;
  return value;
}

export function cutReason(judgeId: string, cut: VerdictCuts): string {
  const n = cut.evidence;
  const parts = [...(cut.rationale ? ['rationale'] : []), ...(cut.injectionEvidence ? ['injectionEvidence'] : []), ...(n ? [`evidence of ${n} ${n === 1 ? 'criterion' : 'criteria'}`] : [])];
  return `judge ${judgeId} free text cut to its cap (${parts.join('; ')})`.slice(0, 200);
}

async function call(provider: JudgeProvider, req: JudgeRequest): Promise<JudgeResponse> {
  const once = async (): Promise<JudgeResponse> => {
    try {
      return saneResponse(await provider.complete(req));
    } catch {
      return { kind: 'error', transport: true, detail: 'provider threw' };
    }
  };
  const first = await once();
  return first.kind === 'error' && first.transport ? once() : first;
}

function labelledTerms(acceptance: JudgmentAcceptance, description: string): Array<readonly [string, string]> {
  return [
    ['deliverable.description', description] as const,
    ...acceptance.rubric.criteria.flatMap((c) => [
      [`criterion ${c.id} description`, c.description] as const,
      ...Object.entries(c.anchors).map(([k, v]) => [`criterion ${c.id} anchor ${k}`, v] as const),
    ]),
  ];
}
const termsTexts = (acceptance: JudgmentAcceptance, description: string) => labelledTerms(acceptance, description).map(([, t]) => t);

export function validateTerms(acceptance: JudgmentAcceptance, description: string): string[] {
  return validateTermsText(labelledTerms(acceptance, description));
}

export interface StageOne {
  deterministic: CheckOutcome[];
  inconclusive: string[];
  next: PreDecision;
}

export function stageOne(
  intake: Pick<Intaken, 'raw' | 'mime'>,
  acceptance: JudgmentAcceptance,
  references?: ReadonlyMap<string, Uint8Array>,
  aggregation: Pick<AggregationImpl, 'preDecision'> = { preDecision },
  files?: ReadonlyMap<string, FilesResult>,
): StageOne {
  const { outcomes: deterministic, inconclusive } = runChecks(acceptance.deterministicChecks, {
    data: intake.raw,
    mime: intake.mime,
    ...(references ? { references } : {}),
    ...(files ? { files } : {}),
  });
  return { deterministic, inconclusive, next: aggregation.preDecision(deterministic, acceptance.rubric, inconclusive) };
}

export async function runPipeline(input: PipelineInput): Promise<Result<JudgmentDraft, Problem>> {
  const { acceptance, policy, seats } = input;
  const impl = implementationsFor(input.versions ?? NEWEST_VERSIONS, input.kept ?? KEPT);
  if (!impl.ok) return err(problem('policy_mismatch', impl.error));
  const policyProblem = validatePolicy(policy, impl.value.aggregation.parametric === true) ?? validateRubric(acceptance.rubric);
  if (policyProblem) return err(problem('invalid_terms', policyProblem));
  const { screen: screener, templates, aggregation } = impl.value;
  const resolved = resolveSeats(seats, policy, input.registry);
  if (!resolved.ok) return err(problem('invalid_terms', resolved.error));
  const families = resolved.value;
  if (input.deliverable.format !== undefined && input.deliverable.format !== input.intake.mime) {
    return err(problem('mime_not_allowed', `delivered ${input.intake.mime}; the commitment agreed ${input.deliverable.format}`));
  }

  const { deterministic, inconclusive, next } = stageOne(input.intake, acceptance, input.references, aggregation, input.files);
  const screened = screener.screen({ data: input.intake.data, hiddenTagText: input.intake.hiddenTagText, removed: input.intake.removed, mime: input.intake.mime });
  const termSignals = screener.screenTerms(termsTexts(acceptance, input.deliverable.description));
  const baseScreen: ScreenResult = { flagged: screened.flagged || termSignals.length > 0, signals: [...screened.signals, ...termSignals].slice(0, 20) };
  const thresholds = { minValid: policy.minValid, acceptSupermajority: policy.acceptSupermajority, rejectSupermajority: policy.rejectSupermajority, ...(policy.minDecisionFamilies !== undefined ? { minDecisionFamilies: policy.minDecisionFamilies } : {}) };
  const base = { intake: input.intake.record, deterministic };

  if (next !== 'panel') {
    const agg = aggregation.aggregate({ checks: deterministic, inconclusive, rubric: acceptance.rubric, screenFlagged: baseScreen.flagged, verdicts: [], thresholds });
    return ok(wellFormed({ ...base, screen: baseScreen, panel: { ran: false, members: [] }, aggregate: agg }));
  }

  const rubricHash = canonicalKeccak(acceptance.rubric);
  const rubricIds = acceptance.rubric.criteria.map((c) => c.id);
  const sameIds = (cs: readonly JudgmentCriterion[]) => cs.length === rubricIds.length && cs.every((c) => rubricIds.includes(c.id)) && new Set(cs.map((c) => c.id)).size === cs.length;

  type SeatResult = { member: PanelMember; verdict: PanelVerdict; canaryEcho: boolean; filtered?: string; filterDetail?: string; cut?: VerdictCuts; strided: boolean; otherModel?: true };
  const coded = aggregation.format === 'coded-1' ? { work: workView(input.intake), key: anchorKey(plaintextBytes(input.intake)) } : null;
  const prompts: Array<{ seat: PanelSeat; family: string; p: Exclude<ReturnType<typeof buildPrompt>, { ok: false }>['value'] }> = [];
  for (const [i, seat] of seats.entries()) {
    const criteria = input.criteriaFor?.(seat, i) ?? acceptance.rubric.criteria;
    if (!sameIds(criteria)) return err(problem('invalid_terms', `criteria for ${seat.judgeId} are not a permutation of the rubric`));
    const prompt = buildPrompt({
      spec: { description: input.deliverable.description },
      criteria,
      data: input.intake.data,
      nonces: input.nonces(seat, i),
      ...(input.template ? { template: input.template } : {}),
      templates,
      stride: screener.stride,
      rationaleMaxChars: policy.rationaleMaxChars,
      ...(input.maxDataChars !== undefined ? { maxDataChars: input.maxDataChars } : {}),
      ...(input.sampleSeed ? { sample: { seed: input.sampleSeed(seat, i), mime: input.intake.mime } } : {}),
      mime: input.intake.mime,
    });
    if (!prompt.ok) return err(problem('invalid_terms', `prompt for ${seat.judgeId}: ${prompt.error}`));
    prompts.push({ seat, family: families[i]!, p: prompt.value });
  }
  const rs: SeatResult[] = await Promise.all(
    prompts.map(async ({ seat, family, p }): Promise<SeatResult> => {
      const member: PanelMember = {
        judgeId: seat.judgeId,
        provider: seat.provider,
        family,
        model: seat.model,
        promptTemplateHash: p.promptTemplateHash,
        inputHash: p.inputHash,
        rubricHash,
        status: 'error',
      };
      const res = await call(input.provider, {
        judgeId: seat.judgeId,
        provider: seat.provider,
        model: seat.model,
        system: p.system,
        user: p.user,
        temperature: 0,
        maxOutputTokens: input.maxOutputTokens ?? 2048,
      });
      const none = { family, verdict: null };
      const seatError = { member: { ...member, status: 'error' as const }, verdict: none, canaryEcho: false, strided: p.sampling === 'stride' };
      if (res.kind !== 'ok') return { member: { ...member, status: res.kind }, verdict: none, canaryEcho: false, strided: p.sampling === 'stride' };
      if (servedOther(seat, res)) return { ...seatError, otherModel: true };
      if (res.latencyMs !== undefined) member.latencyMs = res.latencyMs;
      type Read = { status: 'ok'; record: NonNullable<PanelMember['verdict']>; scored: NonNullable<PanelVerdict['verdict']>; cut?: VerdictCuts } | { status: 'abstain'; reason: string; detail: string };
      let parsed: Read;
      try {
        if (aggregation.format === 'coded-1') {
          const c = aggregation.parseCoded(res.text, { criterionIds: rubricIds, canary: p.canary, work: p.sampling === 'none' ? coded!.work : NO_REFS, anchorKey: coded!.key });
          parsed = c.status === 'ok' ? { status: 'ok', record: c.record, scored: aggregation.scored(c.record) } : c;
        } else {
          const v = aggregation.parseVerdict(res.text, { criterionIds: rubricIds, canary: p.canary, rationaleMaxChars: policy.rationaleMaxChars });
          parsed = v.status === 'ok' ? { status: 'ok', record: v.verdict, scored: v.verdict, ...(v.cut ? { cut: v.cut } : {}) } : v;
        }
      } catch {
        return seatError;
      }
      if (parsed.status === 'abstain') {
        return { member: { ...member, status: 'abstain' }, verdict: none, canaryEcho: parsed.reason === 'canary_echo', filtered: parsed.reason, filterDetail: parsed.detail, strided: p.sampling === 'stride' };
      }
      const status = parsed.record.overall === 'abstain' ? 'abstain' : 'ok';
      return { member: { ...member, status, verdict: parsed.record }, verdict: { family, verdict: parsed.scored }, canaryEcho: false, ...(parsed.cut ? { cut: parsed.cut } : {}), strided: p.sampling === 'stride' };
    }),
  );

  const canarySignals = rs.filter((r) => r.canaryEcho).map((r) => ({ kind: 'canary_echo' as const, detail: `judge ${r.member.judgeId} echoed its canary` }));
  const finalScreen: ScreenResult = { flagged: baseScreen.flagged || canarySignals.length > 0, signals: [...baseScreen.signals, ...canarySignals] };
  const filterReason = (r: SeatResult) =>
    `judge ${r.member.judgeId} output rejected by a filter (${r.filtered}${r.filtered === 'schema' && r.filterDetail ? `: ${r.filterDetail}` : ''})`.slice(0, 200);
  const escalate = rs.filter((r) => r.filtered).map(filterReason);
  const cuts = rs.filter((r) => r.cut).map((r) => cutReason(r.member.judgeId, r.cut!));
  if (rs.some((r) => r.strided)) escalate.push('the judges saw a sample of the deliverable, not all of it');
  const agg = aggregation.aggregate({
    checks: deterministic,
    rubric: acceptance.rubric,
    screenFlagged: finalScreen.flagged,
    ...(input.template === 'appeal' ? { appeal: input.appealKind ?? 'escalated' } : {}),
    appealFamilies: policy.minFamilies,
    filterAbstentions: rs.filter((r) => r.filtered).length,
    verdicts: rs.map((r) => r.verdict),
    thresholds,
    escalate,
    ...(cuts.length ? { cuts } : {}),
  });
  const otherModel = rs.filter((r) => r.otherModel).map((r) => `judge ${r.member.judgeId}: the provider named a model other than the pinned one, so the seat counts as an error and its answer was not read`.slice(0, 200));
  const named = [...escalate.slice(0, rs.filter((r) => r.filtered).length), ...otherModel].filter((reason) => !agg.reasons.includes(reason));
  const aggregate = named.length ? { ...agg, reasons: [...agg.reasons, ...named] } : agg;
  return ok(wellFormed({ ...base, screen: finalScreen, panel: { ran: true, members: rs.map((r) => r.member), ...(aggregation.statesNumbers ? { numbers: statedNumbers(policy) } : {}) }, aggregate }));
}
