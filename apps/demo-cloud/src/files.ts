import { isPruned, problem, type Address, type EscrowState, type Hex32, type Problem } from '@holdback/core';
import type { AdjudicatorConfig, FetchStarts } from '@holdback/adjudicator';
import type { StoreRead } from '@holdback/judgment';
import type { WorldStorage } from './storage.js';

export const HOST_OPEN_FILE_DEALS = 1;
export const UNFINISHED_FETCHES = 3;

export interface HostFiles {
  read: StoreRead;
  sellers: readonly Address[];
  background?: NonNullable<AdjudicatorConfig['files']>['background'];
}

export function fileSellers(setting: string | undefined): Address[] {
  const named = (setting ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  const wrong = named.filter((s) => !/^0x[0-9a-fA-F]{40}$/.test(s));
  if (wrong.length > 0) throw new RangeError(`FILES_SELLERS holds ${wrong.length === 1 ? 'an entry that is' : `${wrong.length} entries that are`} not an address, so no judge takes files from anyone`);
  return [...new Set(named.map((s) => s.toLowerCase() as Address))];
}

export function fetchStarts(storage: WorldStorage): FetchStarts {
  const row = (id: Hex32) => `fs:${id.toLowerCase()}`;
  return {
    async begin(id) {
      const unfinished = (await storage.get<number>(row(id))) ?? 0;
      if (unfinished >= UNFINISHED_FETCHES) return false;
      await storage.put({ [row(id)]: unfinished + 1 });
      return true;
    },
    async end(id) {
      await storage.delete([row(id)]);
    },
  };
}

export function fetchesUntil(s: EscrowState): number | null {
  if (isPruned(s.terms)) return null;
  const { fundBy, deliverBy, fallbackBy } = s.terms.timing;
  switch (s.kind) {
    case 'AcceptedByAdjudicator':
    case 'Agreed':
      return Date.parse(fundBy);
    case 'Held':
      return Date.parse(deliverBy);
    case 'Delivered':
    case 'FallbackJudging':
      return Date.parse(fallbackBy);
    case 'Escalated':
      return Date.parse(s.escalation.appealDecideBy);
    default:
      return null;
  }
}

export async function openFileDeals(o: { states: Iterable<EscrowState>; sellers: readonly Address[]; now: number; except: Hex32; hasFiles: (s: EscrowState) => Promise<boolean> }): Promise<number> {
  let open = 0;
  for (const s of o.states) {
    const until = fetchesUntil(s);
    if (until === null || o.now >= until || s.id === o.except || !o.sellers.includes(s.terms.seller.toLowerCase() as Address)) continue;
    if (await o.hasFiles(s)) open++;
  }
  return open;
}

export function tooManyFileDeals(open: number, most = HOST_OPEN_FILE_DEALS): Problem | null {
  if (open < most) return null;
  return problem('adjudicator_unavailable', `file_deals_open: Crow's adjudicators share one server and take at most ${most} deal${most === 1 ? '' : 's'} with files at once, over all sellers, and ${open} ${open === 1 ? 'is' : 'are'} open. Nothing is held: the offer stays unaccepted, and is tried again on each pass until it expires by its terms`);
}
