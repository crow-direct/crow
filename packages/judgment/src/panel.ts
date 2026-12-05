import { concat, keccak256, stringToBytes, toBytes } from 'viem';
import { err, ok, type Hex32, type Result } from '@holdback/core';
import type { JudgeRegistry, PanelSeat } from './pipeline.js';
import type { Nonces } from './prompt.js';
import type { LoadedRegistry } from './providers/registry.js';
import { seededIndex } from './sample.js';
import type { JudgmentCriterion } from './terms.js';

export const PANEL_VERSION = 'panel-1';
export const REPEAT_SUFFIX = ':2';

export const panelKey = (seed: Hex32, commitmentId: Hex32): Hex32 => keccak256(concat([toBytes(seed), toBytes(commitmentId)]));
const derive = (seed: Hex32, commitmentId: Hex32, label: string): Hex32 => keccak256(concat([toBytes(panelKey(seed, commitmentId)), stringToBytes(label)]));

function shuffle<T>(items: readonly T[], key: Hex32, label: string): T[] {
  const out = [...items];
  for (let i = 0; i < out.length - 1; i++) {
    const j = i + seededIndex(key, label, i, out.length - i);
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}

export interface SelectInput {
  registry: LoadedRegistry;
  seed: Hex32;
  commitmentId: Hex32;
  size: number;
  minFamilies: number;
}

export function selectPanel(input: SelectInput): Result<PanelSeat[], string> {
  const { registry, size, minFamilies } = input;
  if (!Number.isSafeInteger(size) || size < 1) return err('panel size must be a positive integer');
  const order = shuffle(registry.active, panelKey(input.seed, input.commitmentId), `${PANEL_VERSION}:seats`);
  const seats: PanelSeat[] = [];
  const families = new Set<string>();
  for (const e of order) {
    if (seats.length === size) break;
    const distinctAfter = families.size + (families.has(e.family) ? 0 : 1);
    const seatsLeftAfter = size - seats.length - 1;
    if (distinctAfter + seatsLeftAfter < minFamilies) continue;
    seats.push({ judgeId: e.id, provider: e.provider, family: e.family, model: e.model });
    families.add(e.family);
  }
  if (seats.length === registry.active.length && size <= 2 * registry.active.length) {
    for (const e of shuffle(registry.active, panelKey(input.seed, input.commitmentId), `${PANEL_VERSION}:repeats`)) {
      if (seats.length === size) break;
      seats.push({ judgeId: `${e.id}${REPEAT_SUFFIX}`, provider: e.provider, family: e.family, model: e.model });
    }
  }
  if (seats.length < size) return err(`the registry has ${registry.active.length} active judges; the panel needs ${size} meeting ${minFamilies} families, each judge seated at most twice`);
  if (families.size < minFamilies) return err(`the registry cannot seat ${minFamilies} model families`);
  return ok(seats);
}

export const criteriaOrder = (seed: Hex32, commitmentId: Hex32, judgeId: string, criteria: readonly JudgmentCriterion[]): JudgmentCriterion[] =>
  shuffle(criteria, panelKey(seed, commitmentId), `${PANEL_VERSION}:criteria:${judgeId}`);

export function judgeNonces(seed: Hex32, commitmentId: Hex32, judgeId: string): Nonces {
  return {
    boundary: derive(seed, commitmentId, `${PANEL_VERSION}:boundary:${judgeId}`).slice(2, 34),
    canary: derive(seed, commitmentId, `${PANEL_VERSION}:canary:${judgeId}`).slice(2, 34),
  };
}

export const sampleSeedFor = (seed: Hex32, commitmentId: Hex32, judgeId: string): Hex32 => derive(seed, commitmentId, `${PANEL_VERSION}:sample:${judgeId}`);

export interface PanelPlan {
  seats: PanelSeat[];
  registry: JudgeRegistry;
  nonces: (seat: PanelSeat, index: number) => Nonces;
  criteriaFor: (seat: PanelSeat, index: number) => JudgmentCriterion[];
  sampleSeed: (seat: PanelSeat, index: number) => Hex32;
}

export function panelPlan(input: SelectInput & { criteria: readonly JudgmentCriterion[] }): Result<PanelPlan, string> {
  const seats = selectPanel(input);
  if (!seats.ok) return seats;
  const { seed, commitmentId, criteria } = input;
  return ok({
    seats: seats.value,
    registry: input.registry.judges,
    nonces: (s) => judgeNonces(seed, commitmentId, s.judgeId),
    criteriaFor: (s) => criteriaOrder(seed, commitmentId, s.judgeId, criteria),
    sampleSeed: (s) => sampleSeedFor(seed, commitmentId, s.judgeId),
  });
}
