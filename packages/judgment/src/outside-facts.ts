import type { JudgmentAcceptance } from './terms.js';

export interface OutsideFact {
  where: string;
  why: string;
}

const CLAIM = /^(yes|no|true|false|ok|pass|passed|fail|valid|verified|certified|compliant|approved|confirmed|tested|inspected|clean|clear|negative|free|genuine|accredited)$/i;
const EVIDENCE: ReadonlyArray<readonly [string, RegExp]> = [
  ['where something came from', /\b(traceab(?:le|ility)|traced (?:to|back)|provenance|country of origin|proof of origin|origin (?:evidence|proof|certificate)|chain of custody|customs)\b/i],
  ['a place', /\b(geo-?locat\w*|gps|satellite|on[- ]site|site visit|field (?:visit|survey))\b/i],
  ['a test or an inspection', /\b(lab(?:oratory)?|lab[- ]tested|pesticides?|deforestation|inspect(?:ed|ion)s?|accredited|calibrated|sampled|assay)\b/i],
  ['a certificate or an approval', /\b(certificates?|certified|notari[sz]ed|licen[cs]ed by|approved by|signed off by)\b/i],
  ['something that happened', /\b(was (?:delivered|shipped|installed|paid|picked|harvested)|were (?:delivered|shipped|installed|paid|picked|harvested)|proof of (?:delivery|payment)|eyewitness\w*)\b/i],
];

const MAX_PATTERN = 200;

function onlyClaims(pattern: unknown): string | undefined {
  if (typeof pattern !== 'string' || pattern.length > MAX_PATTERN) return undefined;
  const words = pattern.replace(/^\^/, '').replace(/\$$/, '').replace(/^\((?:\?:)?([^()]*)\)$/, '$1').split('|');
  return words.every((w) => CLAIM.test(w)) ? words.join(' or ') : undefined;
}

function claimedInSchema(node: unknown, name = '', depth = 0): string | undefined {
  if (typeof node !== 'object' || node === null || depth > 12) return undefined;
  const n = node as Record<string, unknown>;
  const only = 'const' in n ? [n['const']] : Array.isArray(n['enum']) ? n['enum'] : [];
  if (name && only.length === 1 && (only[0] === true || (typeof only[0] === 'string' && CLAIM.test(only[0])))) return name;
  for (const [k, v] of Object.entries((n['properties'] ?? {}) as Record<string, unknown>)) {
    const found = claimedInSchema(v, k, depth + 1);
    if (found) return found;
  }
  return claimedInSchema(n['items'], name, depth + 1);
}

export function outsideFacts(terms: { description: string; acceptance: JudgmentAcceptance }): OutsideFact[] {
  const out: OutsideFact[] = [];
  for (const c of terms.acceptance.deterministicChecks) {
    if (c.type === 'regex_match_rate_min') {
      const word = onlyClaims(c.pattern);
      if (word) out.push({ where: `check ${c.id}`, why: `it passes when the file says ${word} in ${c.column}. It does not show that this is true` });
    }
    if (c.type === 'json_schema') {
      const field = claimedInSchema(c.schema);
      if (field) out.push({ where: `check ${c.id}`, why: `it passes when the file makes the one allowed claim in ${field}. It does not show that this is true` });
    }
  }
  const asks = (text: string) => EVIDENCE.filter(([, re]) => re.test(text)).map(([what]) => what);
  terms.acceptance.rubric.criteria.forEach((c, i) => {
    const what = asks(c.description);
    if (what.length) out.push({ where: `judged point ${i + 1}`, why: `it rests on ${what.join(' and ')}, which the judges cannot see. They can only read what the file says about it` });
  });
  const what = asks(terms.description);
  if (what.length) out.push({ where: 'the work', why: `it asks the seller to state ${what.join(' and ')}. A made-up answer looks the same to the judges as a true one` });
  return out;
}

export const OUTSIDE_FACTS_ADVICE = 'Ask for evidence the file itself can carry, such as a report its issuer signed (the signature_valid check), or agree who checks these facts outside this verdict.';
