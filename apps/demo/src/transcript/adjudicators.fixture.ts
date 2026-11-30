import type { AdjudicatorProfile, BeatTranscript, DemoEvent } from './types.js';

const tusdWhole = (whole: bigint) => ({ token: 'tUSD', amount: (whole * 1_000_000n).toString() });

function profile(name: string, selected: AdjudicatorProfile['selected'], who?: AdjudicatorProfile['who']): AdjudicatorProfile {
  return {
    ...(who ? { who } : {}),
    name,
    tagline: `${name} tagline`,
    roles: selected === 'declined' ? ['primary'] : [selected],
    selected,
    ...(selected === 'declined'
      ? { declinedBecause: [`${name}: panel of 1 judge (rulebook minimum 3, panelPolicyMin.panelSize)`] }
      : { sellerChecks: [`offers the ${selected} role`, 'free bond 25,000 tUSD covers 2,000 tUSD'] }),
    judges: [{ id: 'gpt-a', model: 'placeholder-gpt-a-20260601', family: 'gpt', effort: `${name} effort` }],
    harness: [`${name} harness`],
    terms: [
      { label: 'Fee', value: '50 tUSD' },
      { label: 'Bond', value: '25,000 tUSD' },
    ],
    history: { rolePlay: true, lines: [`${name} history, 1,204 cases`] },
  };
}

export function withAdjudicators(t: BeatTranscript, name = 'Swiftline Verdicts'): BeatTranscript {
  const steps: DemoEvent[] = [
    {
      kind: 'adjudicator-proposal',
      atMs: 0,
      actor: 'buyer',
      registrations: 4,
      rules: ['panels of at least 3 judges from at least 2 model families (panelPolicyMin)', `free bond of at least ${tusdWhole(2000n).amount} base units`],
      considered: [
        { name: 'Clearfield Adjudication', who: 'benchA', eligible: true, reasons: [] },
        { name, eligible: false, reasons: [`${name}: 1 model family (rulebook minimum 2, panelPolicyMin.minFamilies)`, 'appeal panel of 1 judge (rulebook minimum 5, panelPolicyMin.appealPanelSize)'] },
      ],
      proposed: { primary: 'benchA', fallback: 'benchB', appeal: 'benchC' },
    },
    {
      kind: 'adjudicator-agreement',
      atMs: 1,
      actor: 'seller',
      agreed: { primary: 'benchA', fallback: 'benchB', appeal: 'benchC' },
      policy: ['valid registration', 'policy hash matches its policy'],
      bondRequired: tusdWhole(2000n),
      bonds: (['benchA', 'benchB', 'benchC'] as const).map((who) => ({ who, free: tusdWhole(25_000n) })),
    },
  ];
  return {
    ...t,
    events: [...steps, ...t.events],
    adjudicators: [profile('Clearfield Adjudication', 'primary', 'benchA'), profile('Northgate Review', 'fallback', 'benchB'), profile('Atrium Appeals', 'appeal', 'benchC'), profile(name, 'declined')],
  };
}
