import fc from 'fast-check';
import { privateKeyToAccount } from 'viem/accounts';
import { holdbackDomain, verifyMessage, type Address, type DeletionRecord, type Hex32, type Judgment } from '../src/index.js';
import { SIM_ACCEPTANCE } from '../../settlement/sim/index.js';
import { MapStorage, Retirement } from '../../../apps/operator/src/retire.js';
import { drive as driveDeal, phaseOneTiming, START, world } from './deal-driver.js';
import { FINAL, type Stage, type Step } from './deal-model.js';

export const MARKER = 'ORACLE-MARKER-7f3a';
const OPERATOR_KEY = `0x${'42'.repeat(32)}` as const;
const OPERATOR = privateKeyToAccount(OPERATOR_KEY).address.toLowerCase() as Address;
const DOMAIN = holdbackDomain(31337);

export type Path = 'release' | 'reject' | 'early' | 'mutual' | 'reclaim' | 'escalate-default' | 'fallback-default';
export interface RetentionHistory {
  path: Path;
  rows: number;
  legacy: number;
  dealKey: boolean;
  price: bigint;
}

export const PATHS: Record<Path, Step[]> = {
  release: [{ a: 'next', d: 0 }, { a: 'next', d: 0 }, { a: 'next', d: 0 }, { a: 'next', d: 0 }, { a: 'next', d: 0 }],
  reject: [{ a: 'next', d: 0 }, { a: 'next', d: 0 }, { a: 'next', d: 0 }, { a: 'next', d: 0 }, { a: 'decide', d: 0, role: 'primary', outcome: 'reject' }],
  early: [{ a: 'next', d: 0 }, { a: 'next', d: 0 }, { a: 'next', d: 0 }, { a: 'next', d: 0 }, { a: 'early', d: 0 }],
  mutual: [{ a: 'next', d: 0 }, { a: 'next', d: 0 }, { a: 'next', d: 0 }, { a: 'mutual', d: 0, sellerBps: 3000 }],
  reclaim: [{ a: 'next', d: 0 }, { a: 'next', d: 0 }, { a: 'next', d: 0 }, { a: 'advance', seconds: 86_400 }, { a: 'trigger', d: 0, kind: 'reclaim' }],
  'escalate-default': [{ a: 'next', d: 0 }, { a: 'next', d: 0 }, { a: 'next', d: 0 }, { a: 'next', d: 0 }, { a: 'decide', d: 0, role: 'primary', outcome: 'escalate' }, { a: 'advance', seconds: 86_400 }, { a: 'trigger', d: 0, kind: 'default' }, { a: 'trigger', d: 0, kind: 'apply_default' }],
  'fallback-default': [{ a: 'next', d: 0 }, { a: 'next', d: 0 }, { a: 'next', d: 0 }, { a: 'next', d: 0 }, { a: 'advance', seconds: 4_300 }, { a: 'trigger', d: 0, kind: 'fallback' }, { a: 'advance', seconds: 86_400 }, { a: 'trigger', d: 0, kind: 'default' }, { a: 'trigger', d: 0, kind: 'apply_default' }],
};

export const arbitrary: fc.Arbitrary<RetentionHistory> = fc.record({
  path: fc.constantFrom(...(Object.keys(PATHS) as Path[])),
  rows: fc.integer({ min: 0, max: 3 }),
  legacy: fc.integer({ min: 0, max: 2 }),
  dealKey: fc.boolean(),
  price: fc.bigInt({ min: 1n, max: 3_000_000_000n }),
});

export interface Holders {
  storage: number;
  records: number;
  events: number;
  book: boolean;
}
export interface Retired {
  stage: Stage;
  final: boolean;
  kinds: Record<string, number>;
  verifies: boolean;
}

const contains = (v: unknown) => JSON.stringify(v, (_k, x: unknown) => (typeof x === 'bigint' ? x.toString() : x)).includes(MARKER);

function legacyRecord(id: Hex32, adjudicator: string, attempt: number): Judgment {
  return {
    commitmentId: id, attempt, deliveryHash: `0x${'22'.repeat(32)}`, adjudicator, role: 'primary',
    intake: { plaintextHashVerified: true, mime: 'text/csv', bytes: 10, normalized: true },
    deterministic: [{ checkId: 'cols', required: true, passed: false, detail: `columns are [${MARKER}]` }],
    screen: { flagged: false, signals: [] },
    panel: { ran: false, policyId: 'p', policyHash: `0x${'33'.repeat(32)}`, seedSource: 'commit-reveal', members: [] },
    aggregate: { decision: 'reject', reasons: ['required check cols failed'] },
    recordHash: `0x${'44'.repeat(32)}`, decidedAt: START, signature: `0x${'55'.repeat(65)}`,
  } as unknown as Judgment;
}

export async function drive(h: RetentionHistory, observe: (checkpoint: string, value: unknown) => void): Promise<void> {
  const deals = [{ price: h.price, fee: 50_000_000n }];
  const over = () => ({
    timing: phaseOneTiming(START),
    deliverable: { kind: 'dataset', description: `clean the list for ${MARKER}`, format: 'text/csv' },
    acceptance: { ...SIM_ACCEPTANCE, rubric: { ...SIM_ACCEPTANCE.rubric, criteria: [{ ...SIM_ACCEPTANCE.rubric!.criteria[0]!, description: `rows match ${MARKER}` }] } },
  });
  const w = await world({ deals }, over);
  await driveDeal({ deals, steps: PATHS[h.path] }, () => undefined, undefined, w);
  const id = w.deals[0]!.id;
  const adjudicator = w.cast.primary.address.toLowerCase();
  const storage = new MapStorage();
  for (let i = 0; i < h.rows; i++) await storage.put({ [`jd:${adjudicator}|${id}|primary|${i + 1}`]: { record: `judged ${MARKER}`, attempt: i + 1 } });
  if (h.dealKey) await storage.put({ [`dk:${adjudicator}|${id}`]: { publicKey: 'b64-public-key', secret: `sealed ${MARKER}` } });
  const records = new Map<string, Judgment>(Array.from({ length: h.legacy }, (_, i) => [`primary|${i + 1}`, legacyRecord(id, adjudicator, i + 1)]));
  const forgotten: Hex32[] = [];
  const retirement = await Retirement.load({
    storage,
    now: () => Date.parse(w.chain.now()),
    domain: DOMAIN,
    operator: { address: OPERATOR, key: OPERATOR_KEY },
    records: { of: (x) => (x === id ? [...records.values()] : []), replace: async (r) => void records.set(`${r.role}|${r.attempt}`, r) },
    adjudicators: [{ address: adjudicator, forget: (x) => (forgotten.push(x), 0) }],
    finalEvent: (x) => {
      const e = w.chain.log().filter((y) => y.commitmentId === x).at(-1);
      return e ? { seq: e.seq, hash: e.hash } : null;
    },
    counted: () => undefined,
    settlement: { pruneSettled: (x) => w.chain.pruneSettled(x), rewriteEvents: async () => undefined },
  });
  const holders = async (): Promise<Holders> => ({
    storage: [...(await storage.list({ prefix: '' })).values()].filter(contains).length,
    records: [...records.values()].filter(contains).length,
    events: w.chain.log().filter((e) => e.commitmentId === id).filter(contains).length,
    book: contains(w.chain.terms(id)),
  });
  observe('before', await holders());
  const view = await w.chain.state(id);
  const s = w.chain.escrowState(id);
  const stage = (s?.kind ?? 'None') as Stage;
  let record: DeletionRecord | null = null;
  if (view?.finalAt && FINAL.has(stage)) record = await retirement.retire(id, { state: stage as DeletionRecord['finalState'], finalAt: view.finalAt });
  const kinds: Record<string, number> = {};
  for (const item of record?.items ?? []) kinds[item.kind] = (kinds[item.kind] ?? 0) + 1;
  observe('retired', { stage, final: record !== null, kinds, verifies: record ? await verifyMessage(DOMAIN, record, OPERATOR) : false } satisfies Retired);
  observe('after', await holders());
  if (record) observe('reach', `retired-${h.path}`);
}

export interface Expected {
  before: Omit<Holders, 'book'>;
  retired: Pick<Retired, 'final' | 'kinds' | 'verifies'>;
  after: Holders;
}

export function expect(h: RetentionHistory): Expected {
  const kinds: Record<string, number> = {};
  if (h.rows) kinds['adjudicator_copy'] = h.rows;
  if (h.legacy) kinds['judge_text'] = h.legacy;
  if (h.dealKey) kinds['deal_key'] = 1;
  kinds['terms_body'] = 1;
  return {
    before: { storage: h.rows + (h.dealKey ? 1 : 0), records: h.legacy, events: 0 },
    retired: { final: true, kinds, verifies: true },
    after: { storage: 0, records: 0, events: 0, book: false },
  };
}
