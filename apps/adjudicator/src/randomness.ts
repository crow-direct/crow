import { roundAfter, SIM_BEACON, type AdjudicatorRole, type BeaconClock, type Hex32, type RandomnessSource as RandomnessSourceKind, type Timestamp } from '@holdback/core';
import { concat, keccak256, numberToBytes, toBytes, type Hex } from 'viem';

export { panelSeed } from '@holdback/core';

export interface BeaconRound {
  value: Hex32;
  signature?: Hex;
}

export interface RandomnessSource {
  readonly kind: RandomnessSourceKind;
  readonly clock: BeaconClock;
  readonly marginSec?: number;
  value(round: number): Promise<BeaconRound | null>;
}

export const simRoundAt = (ts: Timestamp): number => Math.floor(Date.parse(ts) / 1000);

export function roundFor(role: Exclude<AdjudicatorRole, 'primary'>, fixedAt: Timestamp, clock: BeaconClock, marginSec = 0): number {
  const t = simRoundAt(fixedAt);
  if (!Number.isSafeInteger(t)) throw new RangeError(`not a timestamp: ${fixedAt}`);
  return roundAfter(clock, Math.max(0, role === 'fallback' ? t - 1 : t), marginSec);
}

export function withMargin(source: RandomnessSource | null, marginSec: number): RandomnessSource | null {
  if (!source || (source.marginSec ?? 0) === marginSec) return source;
  return { kind: source.kind, clock: source.clock, marginSec, value: (round) => source.value(round) };
}

export function simBeacon(simSeed: Hex32, now: () => Timestamp): RandomnessSource {
  return {
    kind: 'sim',
    clock: SIM_BEACON,
    async value(round) {
      if (simRoundAt(now()) < round) return null;
      return { value: keccak256(concat([toBytes(simSeed), numberToBytes(BigInt(round), { size: 8 })])) };
    },
  };
}
