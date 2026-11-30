import type { Hex32, RandomnessSource } from './types.js';

export interface BeaconClock {
  genesis: number;
  period: number;
}

export const DRAND_QUICKNET: BeaconClock = { genesis: 1692803367, period: 3 };

export const DRAND_QUICKNET_CHAIN_HASH: Hex32 = '0x52db9ba70e0cc0f6eaf7803dd07447a1f5477735fd3f661792ba94600c84e971';

export const SIM_BEACON: BeaconClock = { genesis: 1, period: 1 };

export function beaconClockOf(source: RandomnessSource | undefined): BeaconClock | null {
  if (source === undefined || source === 'sim') return SIM_BEACON;
  return source === 'drand-quicknet' ? DRAND_QUICKNET : null;
}

export function beaconRoundAt(clock: BeaconClock, t: number): number {
  if (!Number.isSafeInteger(t) || t < 0) throw new RangeError(`beacon time must be whole non-negative seconds, got ${t}`);
  return t < clock.genesis ? 0 : Math.floor((t - clock.genesis) / clock.period) + 1;
}

export function roundAfter(clock: BeaconClock, lastChoiceSec: number, marginSec: number): number {
  if (!Number.isSafeInteger(marginSec) || marginSec < 0) throw new RangeError(`beacon margin must be whole non-negative seconds, got ${marginSec}`);
  return beaconRoundAt(clock, lastChoiceSec + marginSec) + 1;
}
