import type { LaneRow, LaneStore } from '@holdback/settlement/live';
import type { WorldStorage } from './storage.js';

export const LANE_PREFIX = 'lane:';

export const laneRowKey = (r: Pick<LaneRow, 'lane' | 'from' | 'nonce'>): string => `${LANE_PREFIX}${r.lane}:${r.from.toLowerCase()}:${String(r.nonce).padStart(12, '0')}`;

export class StorageLanes implements LaneStore {
  constructor(private readonly storage: WorldStorage) {}

  async load(): Promise<LaneRow[]> {
    return [...(await this.storage.list<LaneRow>({ prefix: LANE_PREFIX })).values()];
  }

  async write(row: LaneRow): Promise<void> {
    await this.storage.put({ [laneRowKey(row)]: row });
  }

  async remove(rows: readonly LaneRow[]): Promise<void> {
    if (rows.length > 0) await this.storage.delete(rows.map(laneRowKey));
  }
}
