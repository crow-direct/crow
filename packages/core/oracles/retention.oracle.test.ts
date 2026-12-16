import { differs, oracleProperty, pass, violation, type Observation, type Verdict } from '@tanstack/oracles';
import { arbitrary, drive, expect, PATHS, type Expected, type Holders, type Path, type Retired, type RetentionHistory } from './retention-driver.js';
import { quietReach } from './quiet-reach.js';

quietReach();

const rails = ({ storage, records, events }: Holders) => ({ storage, records, events });
const at = (trace: ReadonlyArray<Observation>, cp: string) => trace.find((o) => o.checkpoint === cp)?.value;

function checkRails(_h: RetentionHistory, trace: ReadonlyArray<Observation>, e: Expected): Verdict {
  const before = at(trace, 'before') as Holders | undefined;
  const retired = at(trace, 'retired') as Retired | undefined;
  const after = at(trace, 'after') as Holders | undefined;
  if (!before || !retired || !after) return violation('after', 'the history ended before the deal was retired', 'retired at final');
  const b = rails(before);
  const a = rails(after);
  return (
    differs('before', 'rails held content', b, e.before, 'the rails did not hold the content the deal gave them before the final state, or the events carried it in the clear') ??
    differs('retired', 'retired at final', { final: retired.final, kinds: retired.kinds, verifies: retired.verifies }, e.retired, 'the deal reached its final state and the deletion record is missing, lists other items, or does not verify under the operator') ??
    differs('after', 'no plaintext after final', a, { storage: e.after.storage, records: e.after.records, events: e.after.events }, 'readable content is still on the rails after the final state') ??
    pass
  );
}

function checkBook(_h: RetentionHistory, trace: ReadonlyArray<Observation>, e: Expected): Verdict {
  const after = at(trace, 'after') as Holders | undefined;
  if (!after) return violation('after', 'the history ended before the deal was retired', 'book pruned at final');
  return differs('after', 'book pruned at final', after.book, e.after.book, "the settlement layer's book still serves the terms' deliverable and acceptance bodies after the final state") ?? pass;
}

const constructed = (Object.keys(PATHS) as Path[]).map((path) => ({ name: path, enters: [`retired-${path}`], build: (g: RetentionHistory): RetentionHistory => ({ ...g, path, rows: 2, legacy: 1, dealKey: true }) }));
const histories = { arbitrary, runs: 20, fixedSeeds: [20261203], bases: 1, states: (Object.keys(PATHS) as Path[]).map((p) => `retired-${p}`), constructed };

const swap = (trace: ReadonlyArray<Observation>, cp: string, f: (v: Record<string, unknown>) => Record<string, unknown>) => trace.map((o) => (o.checkpoint === cp ? { ...o, value: f(structuredClone(o.value) as Record<string, unknown>) } : o));

oracleProperty<RetentionHistory, Expected>({
  id: 'retention.rails-forget-at-final',
  law: {
    statement:
      'Before a deal is final, its terms reach the settlement events only as hashes. Once the deal reaches a final state (Released, Refunded or Settled), the operator writes one signed deletion record that lists each adjudicator copy, each pre-change judgment text, the deal key it held and the terms body the settlement book pruned. Afterwards no operator store, judgment record or settlement event holds any readable text from the deliverable, the acceptance terms or a judgment.',
    authority: 'ADR-0058 sections 1, 2 and 3 (Rafa, 2026-12-03: "Nothing unencrypted", "once deal is settled"); retire.ts is the code it names',
    limits: "SimChain phase-one profile, with one deal and the operator's Retirement wired as the local sim world wires it, settlement pruning included. It does not cover the live World's EVM book, the idempotency cache or logs (ADR-0058 section 5 has its own test). The settlement book is a separate law (retention.settlement-book).",
  },
  owns: ['src/eip712.ts#hashedTermsOf', 'src/eip712.ts#pruneTerms', 'src/notes.ts#splitNotes', 'src/eip712.ts#verifyMessage'],
  histories,
  model: expect,
  driver: drive,
  check: checkRails,
  timeout: 300_000,
  calibrations: [
    { name: 'an adjudicator row survives', law: 'no plaintext after final', history: { constructed: 'release' }, corrupt: (t) => swap(t, 'after', (v) => ({ ...v, storage: 1 })) },
    { name: 'the offered event carries the description', law: 'rails held content', history: { constructed: 'reclaim' }, corrupt: (t) => swap(t, 'before', (v) => ({ ...v, events: 1 })) },
    { name: 'the deletion record leaves out the deal key', law: 'retired at final', history: { constructed: 'mutual' }, corrupt: (t) => swap(t, 'retired', (v) => ({ ...v, kinds: { ...(v['kinds'] as object), deal_key: 0 } })) },
    { name: 'the deletion record is signed by someone else', law: 'retired at final', history: { constructed: 'early' }, corrupt: (t) => swap(t, 'retired', (v) => ({ ...v, verifies: false })) },
  ],
});

oracleProperty<RetentionHistory, Expected>({
  id: 'retention.settlement-book',
  law: {
    statement: "Once a deal reaches a final state, the settlement layer's book serves its terms only in the hashed form: no deliverable or acceptance body.",
    authority: 'ADR-0058 section 3, "The terms (H)": "Settlement reads the bodies only from the deal\'s book, which keeps them until the final state and then takes the same hashed form."',
    limits: 'SimChain, which plays both the chain and the book in the local sim world. On EVM the book is EvmSettlement.pruneSettled.',
  },
  owns: ['src/eip712.ts#pruneTerms'],
  histories,
  model: expect,
  driver: drive,
  check: checkBook,
  timeout: 300_000,
  calibrations: [{ name: 'the book keeps the body', law: 'book pruned at final', history: { constructed: 'release' }, corrupt: (t) => swap(t, 'after', (v) => ({ ...v, book: true })) }],
});
