import { verdictWorkId, type SignedVerdictFile } from '@holdback/core';
import { selectPanel } from './panel.js';
import type { LoadedRegistry } from './providers/registry.js';

export type DrawCheck = { state: 'matches'; seats: number; pool: number } | { state: 'differs' } | { state: 'no_panel' } | { state: 'unknown_registry' };

export function checkDraw(file: Pick<SignedVerdictFile, 'terms' | 'acceptance' | 'work' | 'verdict' | 'record'>, registries: readonly LoadedRegistry[]): DrawCheck {
  const { panel } = file.record;
  if (!panel.ran) return { state: 'no_panel' };
  const registry = registries.find((r) => r.hash === file.terms.registryHash);
  if (!registry) return { state: 'unknown_registry' };
  const drawn = selectPanel({ registry, seed: file.verdict.seed, commitmentId: verdictWorkId(file.work), size: file.acceptance.panelSize, minFamilies: file.acceptance.minFamilies });
  const same = drawn.ok && drawn.value.length === panel.members.length && drawn.value.every((s, i) => panel.members[i]!.judgeId === s.judgeId && panel.members[i]!.model === s.model);
  return same ? { state: 'matches', seats: panel.members.length, pool: registry.active.length } : { state: 'differs' };
}
