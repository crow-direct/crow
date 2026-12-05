import type { AdjudicatorRole } from '@holdback/core';
import { TUSD } from './units.js';

export interface PartyCast {
  label: string;
  agent: string;
  org: string;
  role: 'buyer' | 'seller';
  principal: { label: string; name: string; title: string };
}

export interface BenchCast {
  label: string;
  name: string;
  role: 'primary' | 'fallback' | 'appeal';
}

export const ATLAS: PartyCast & { mandate: { category: string; maxPerJob: bigint; maxDaily: bigint } } = {
  label: 'atlas',
  agent: 'Ledger',
  org: 'Atlas Research',
  role: 'buyer',
  principal: { label: 'atlas-research', name: 'Priya Raman', title: 'Head of Data Ops' },
  mandate: { category: 'data services', maxPerJob: 5_000n * TUSD, maxDaily: 20_000n * TUSD },
};

export const TIDEWATER: PartyCast = {
  label: 'tidewater',
  agent: 'Tide-7',
  org: 'Tidewater Data',
  role: 'seller',
  principal: { label: 'tidewater-data', name: 'Marcus Oyelaran', title: 'Founder' },
};

export const BENCH_A: BenchCast = { label: 'bench-a', name: 'Clearfield Adjudication', role: 'primary' };
export const BENCH_B: BenchCast = { label: 'bench-b', name: 'Northgate Review', role: 'fallback' };
export const BENCH_C: BenchCast = { label: 'bench-c', name: 'Atrium Appeals', role: 'appeal' };

export const SWIFTLINE = { label: 'swiftline', name: 'Swiftline Verdicts' } as const;

export interface BenchProfile {
  tagline: string;
  roles: readonly AdjudicatorRole[];
  judges: readonly { judge: string; effort: string }[];
  harness: readonly string[];
  feeRateBps?: number;
  history: readonly string[];
}

export const ROLE_PLAY = 'Role-play: invented for this demo, not a real firm or record.';

const SERVICE_HARNESS = [
  'Sealed sandbox: judges get no tools, no network access and no secrets.',
  'Deterministic checks run first; a failed required check decides without a panel.',
  'Screen for hidden characters (Unicode tags, bidi controls) and injection before any judge reads the work.',
  'The deliverable is spotlighted as data, never placed in a system or instruction position.',
  'Each judge reads its own seeded sample of the deliverable.',
  'Verdicts must match judge-verdict.schema.json, or the judge abstains.',
  "Primary panels are seated by commit-reveal; fallback and appeal panels by a seed from the settlement layer's beacon.",
] as const;

const effortFor = (claude: string, gpt: string, qwen: string) => [
  { judge: 'claude-a', effort: claude },
  { judge: 'claude-b', effort: claude },
  { judge: 'gpt-a', effort: gpt },
  { judge: 'gpt-b', effort: gpt },
  { judge: 'qwen-a', effort: qwen },
];

export const PROFILES: Readonly<Record<string, BenchProfile>> = {
  [BENCH_A.label]: {
    tagline: 'Document-examiner rigor for data deliverables.',
    roles: ['primary'],
    judges: effortFor('extended thinking, 16,000-token budget', 'reasoning effort high', 'thinking mode on, 8,192-token budget'),
    harness: SERVICE_HARNESS,
    history: ['Founded in 2025 by former letter-of-credit examiners.', '48,210 cases decided; 2 missed deadlines.'],
  },
  [BENCH_B.label]: {
    tagline: 'When the primary misses its deadline, we decide.',
    roles: ['fallback'],
    judges: effortFor('extended thinking, 4,000-token budget', 'reasoning effort medium', 'thinking mode on, 4,096-token budget'),
    harness: SERVICE_HARNESS,
    history: ['Built by a former insurance claims-adjusting team; a fallback specialist.', '9,870 takeovers; median 41 s from takeover to decision.'],
  },
  [BENCH_C.label]: {
    tagline: 'A second look by five judges from three families.',
    roles: ['appeal'],
    judges: effortFor('extended thinking, 32,000-token budget', 'reasoning effort high', 'thinking mode on, 16,384-token budget'),
    harness: SERVICE_HARNESS,
    history: ['Chaired by Lena Hoffmann, a former contract lawyer; hears appeals only.', '1,204 appeals heard; 71% of first decisions upheld.'],
  },
  [SWIFTLINE.label]: {
    tagline: 'One model, one verdict, the lowest fee.',
    roles: ['primary'],
    judges: [{ judge: 'gpt-a', effort: 'reasoning effort minimal' }],
    harness: ['One judge reads the whole deliverable in a single call.', 'Verdicts must match judge-verdict.schema.json, or the case is returned undecided.'],
    feeRateBps: 100,
    history: ['Launched in 2026 as a low-cost verdict service.', 'Median verdict in 0.8 s.'],
  },
};

export function resolveJudges(
  profile: BenchProfile,
  registry: { active: readonly { id: string; model: string; family: string }[] },
): { id: string; model: string; family: string; effort: string }[] {
  return profile.judges.map(({ judge, effort }) => {
    const e = registry.active.find((x) => x.id === judge);
    if (!e) throw new Error(`profile names judge ${judge}, which the registry does not hold as active`);
    return { id: e.id, model: e.model, family: e.family, effort };
  });
}

export const BOND_BACKER = { name: 'Kite Capital' } as const;

export const CLUB_NAME = 'Data Services Club';

export const display = {
  party: (p: PartyCast) => `${p.agent} (${p.org})`,
  bench: (b: BenchCast) => `${b.name} (Bench ${b.label.slice(-1).toUpperCase()})`,
};
