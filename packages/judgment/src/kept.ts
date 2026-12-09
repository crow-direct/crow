import type { AdjudicatorPolicy, CodedRecordVerdict, Hex32, JudgeVerdict, VerdictFormat } from '@holdback/core';
import { err, ok, type Result } from '@holdback/core';
import { aggregate, aggregateByParameters, aggregateByScore, aggregateSilentFails, AGGREGATION_VERSION, preDecision, signedOutcome } from './aggregate.js';
import * as agg3 from './kept/agg-3.js';
import * as agg4 from './kept/agg-4.js';
import * as screen0 from './kept/screen-0.js';
import * as screen1 from './kept/screen-1.js';
import { strideSample0 } from './kept/stride-0.js';
import * as verdict0 from './kept/verdict-0.js';
import { parseCodedVerdict } from './coded.js';
import { strideSample1, TEMPLATE_PAIR, TEMPLATE_PAIR_2, TEMPLATE_PAIR_3, type StrideSampler, type TemplatePair } from './prompt.js';
import { screen, screenTerms, SCREEN_VERSION, type ScreenInput, type ScreenResult } from './screen.js';
import { parseVerdict } from './verdict.js';

export interface ScreenImpl {
  screen(input: ScreenInput): ScreenResult;
  screenTerms(texts: readonly string[]): ScreenResult['signals'];
  stride: StrideSampler;
}

interface AggregationRule {
  parametric?: true;
  statesNumbers?: true;
  preDecision: typeof preDecision;
  aggregate: typeof aggregate;
  signedOutcome: typeof signedOutcome;
}
export interface ProseAggregation extends AggregationRule {
  format: 'prose-1';
  parseVerdict: typeof parseVerdict;
}
export interface CodedAggregation extends AggregationRule {
  format: 'coded-1';
  parseCoded: typeof parseCodedVerdict;
  scored(record: CodedRecordVerdict): JudgeVerdict;
}
export type AggregationImpl = ProseAggregation | CodedAggregation;

export interface KeptTable {
  screens: ReadonlyMap<string, ScreenImpl>;
  templatePairs: readonly TemplatePair[];
  aggregations: ReadonlyMap<string, AggregationImpl>;
}

export type PolicyVersions = Pick<AdjudicatorPolicy, 'screenVersion' | 'promptTemplateHash' | 'appealPromptTemplateHash' | 'aggregationVersion'>;

export interface PolicyImpl {
  versions: PolicyVersions;
  screen: ScreenImpl;
  templates: TemplatePair;
  aggregation: AggregationImpl;
}

const SCREEN_2: ScreenImpl = { screen, screenTerms, stride: strideSample1 };
const SCREEN_1: ScreenImpl = { screen: screen1.screen, screenTerms: screen1.screenTerms, stride: strideSample1 };
const SCREEN_0: ScreenImpl = { screen: screen0.screen, screenTerms: screen0.screenTerms, stride: strideSample0 };
const AGG_3: ProseAggregation = { format: 'prose-1', parseVerdict: verdict0.parseVerdict, preDecision: agg3.preDecision, aggregate: agg3.aggregate, signedOutcome: agg3.signedOutcome };
const AGG_4: ProseAggregation = { format: 'prose-1', parseVerdict: verdict0.parseVerdict, preDecision: agg4.preDecision, aggregate: agg4.aggregate, signedOutcome: agg4.signedOutcome };
const AGG_5: ProseAggregation = { format: 'prose-1', parseVerdict, preDecision, aggregate, signedOutcome };
export const scoredView = (r: CodedRecordVerdict): JudgeVerdict => ({
  criteria: r.criteria.map((c) => ({ id: c.id, score: c.score, evidence: '' })),
  overall: r.overall,
  injectionSuspected: r.injectionSuspected,
  rationale: '',
});
export const AGGREGATION_VERSION_CODED = 'agg-6';
const AGG_6: CodedAggregation = { format: 'coded-1', parseCoded: parseCodedVerdict, scored: scoredView, preDecision, aggregate, signedOutcome };
export const AGGREGATION_VERSION_SCORED = 'agg-7';
const AGG_7: CodedAggregation = { ...AGG_6, aggregate: aggregateByScore };
export const AGGREGATION_VERSION_SILENT_FAILS = 'agg-8';
const AGG_8: CodedAggregation = { ...AGG_6, aggregate: aggregateSilentFails };
export const AGGREGATION_VERSION_PARAMETERS = 'agg-9';
const AGG_9: CodedAggregation = { ...AGG_6, aggregate: aggregateByParameters, parametric: true };
export const AGGREGATION_VERSION_NUMBERS = 'agg-10';
const AGG_10: CodedAggregation = { ...AGG_9, statesNumbers: true };

export const KEPT: KeptTable = {
  screens: new Map([
    [screen0.SCREEN_VERSION, SCREEN_0],
    [screen1.SCREEN_VERSION, SCREEN_1],
    [SCREEN_VERSION, SCREEN_2],
  ]),
  templatePairs: [TEMPLATE_PAIR, TEMPLATE_PAIR_2, TEMPLATE_PAIR_3],
  aggregations: new Map<string, AggregationImpl>([
    [agg3.AGGREGATION_VERSION, AGG_3],
    [agg4.AGGREGATION_VERSION, AGG_4],
    [AGGREGATION_VERSION, AGG_5],
    [AGGREGATION_VERSION_CODED, AGG_6],
    [AGGREGATION_VERSION_SCORED, AGG_7],
    [AGGREGATION_VERSION_SILENT_FAILS, AGG_8],
    [AGGREGATION_VERSION_PARAMETERS, AGG_9],
    [AGGREGATION_VERSION_NUMBERS, AGG_10],
  ]),
};

export const NEWEST_VERSIONS: PolicyVersions = {
  screenVersion: SCREEN_VERSION,
  promptTemplateHash: TEMPLATE_PAIR.firstHash,
  appealPromptTemplateHash: TEMPLATE_PAIR.appealHash,
  aggregationVersion: AGGREGATION_VERSION,
};

const short = (h: Hex32) => `${h.slice(0, 10)}...`;

export function keptLabels(kept: KeptTable = KEPT): { screens: string[]; templatePairs: Array<{ promptTemplateHash: Hex32; appealPromptTemplateHash: Hex32 }>; aggregations: string[] } {
  return {
    screens: [...kept.screens.keys()],
    templatePairs: kept.templatePairs.map((p) => ({ promptTemplateHash: p.firstHash, appealPromptTemplateHash: p.appealHash })),
    aggregations: [...kept.aggregations.keys()],
  };
}

export function implementationsFor(v: PolicyVersions, kept: KeptTable = KEPT): Result<PolicyImpl, string> {
  const s = kept.screens.get(v.screenVersion);
  if (!s) return err(`this build does not carry screen ${JSON.stringify(String(v.screenVersion).slice(0, 40))}`);
  const templates = kept.templatePairs.find((p) => p.firstHash === v.promptTemplateHash && p.appealHash === v.appealPromptTemplateHash);
  if (!templates) return err(`this build does not carry the template pair ${short(v.promptTemplateHash)} / ${short(v.appealPromptTemplateHash)}`);
  const aggregation = kept.aggregations.get(v.aggregationVersion);
  if (!aggregation) return err(`this build does not carry aggregation ${JSON.stringify(String(v.aggregationVersion).slice(0, 40))}`);
  const asks: VerdictFormat = templates.format ?? 'prose-1';
  if (asks !== aggregation.format) {
    return err(`the template pair ${short(v.promptTemplateHash)} / ${short(v.appealPromptTemplateHash)} asks judges for ${asks} verdicts, and aggregation ${String(v.aggregationVersion).slice(0, 40)} reads ${aggregation.format} verdicts; a policy pairs a template and an aggregation of one format`);
  }
  return ok({ versions: { screenVersion: v.screenVersion, promptTemplateHash: v.promptTemplateHash, appealPromptTemplateHash: v.appealPromptTemplateHash, aggregationVersion: v.aggregationVersion }, screen: s, templates, aggregation });
}
