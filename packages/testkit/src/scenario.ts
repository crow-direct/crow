import { PROBLEM_TYPES, type Hex32, type ProblemType } from '@holdback/core';
import { parseDocument } from 'yaml';
import { parsePragmas, type Pragmas } from './pragma.js';
import { prefixOf, TERMINAL_STATES, type ScenarioExpect } from './prefix.js';

export class ScenarioError extends Error {
  override name = 'ScenarioError';
}

export type Via = 'direct' | string;

export type StepBody =
  | { kind: 'offer'; by: 'seller'; via: Via; signer?: string }
  | { kind: 'adjudicator_accept'; via: Via }
  | { kind: 'agree_and_fund'; by: 'buyer'; via: Via; signer?: string }
  | { kind: 'fund'; by: 'buyer'; via: Via; signer?: string }
  | { kind: 'deliver'; by: 'seller' | 'buyer'; via: Via; file: string; signer?: string; stubBytes?: true; attempt?: number; buyerEnvelope?: BuyerEnvelope }
  | { kind: 'advance_clock'; seconds: number }
  | { kind: 'judge'; adjudicator: string }
  | { kind: 'settle'; trigger: 'anyone' | 'buyer' | 'seller'; via: Via }
  | { kind: 'reclaim'; by: 'buyer'; via: Via }
  | { kind: 'cancel'; by: 'seller'; via: Via; signer?: string; reason?: string }
  | { kind: 'verify_key_release'; by: 'buyer'; via: Via }
  | { kind: 'early_accept'; by: 'buyer'; via: Via; signer?: string; opened?: string; afterReject?: boolean }
  | { kind: 'mutual_settle'; via: Via; payouts: Record<string, string>; releaseKey: boolean; signer?: string; carry?: string; names?: string; afterReject?: boolean }
  | { kind: 'offline'; actor: string }
  | { kind: 'operator_refuses'; operator: string }
  | { kind: 'sequencer_withholds'; from: string[] }
  | { kind: 'sequencer_includes' }
  | { kind: 'refuses'; actor: string }
  | { kind: 'top_up'; from: string; to: string; amount: string }
  | { kind: 'restart_adjudicators'; screenVersion?: string; registry?: string }
  | { kind: 'trigger_fallback'; via: Via }
  | { kind: 'trigger_default'; via: Via }
  | { kind: 'trigger_refund'; via: Via }
  | { kind: 'apply_default_outcome'; via: Via }
  | { kind: 'expire'; via: Via };

export const BUYER_ENVELOPES = ['wrong_key', 'two_keys', 'another_deal', 'none'] as const;
export type BuyerEnvelope = (typeof BUYER_ENVELOPES)[number];

export const TAMPERS = ['reuse_nonce', 'wrong_seed', 'wrong_seed_commitment', 'wrong_policy_hash', 'wrong_registry_hash', 'wrong_commitment_id', 'wrong_attempt', 'buyer_key', 'other_key'] as const;
export type Tamper = (typeof TAMPERS)[number];

const TAMPERABLE: Record<string, readonly Tamper[]> = {
  offer: ['reuse_nonce'],
  adjudicator_accept: ['reuse_nonce', 'wrong_seed_commitment', 'wrong_policy_hash', 'wrong_registry_hash', 'wrong_commitment_id'],
  agree_and_fund: ['reuse_nonce'],
  early_accept: ['reuse_nonce'],
  judge: ['reuse_nonce', 'wrong_seed', 'wrong_policy_hash', 'wrong_registry_hash', 'wrong_attempt', 'buyer_key', 'other_key'],
};

export type Step = StepBody & { commitment?: number; tamper?: Tamper[] };
export const MAX_COMMITMENTS = 4;

export interface Scenario {
  name: string;
  description?: string;
  pragmas: Pragmas;
  club?: string;
  terms?: string;
  parties: { buyer: string; seller: string; buyerPayment?: string; sellerPayout?: string };
  fails?: string;
  outside: string[];
  adjudicators: { primary: string; fallback: string; appeal: string };
  lacksCheckKinds?: Record<string, string[]>;
  cure?: boolean;
  cancel?: boolean;
  build?: { screenVersion?: string; promptTemplateHash?: Hex32; appealPromptTemplateHash?: Hex32; aggregationVersion?: string };
  operators: string[];
  faucet: Record<string, string>;
  steps: Step[];
  expect: ScenarioExpect;
}

type Obj = Record<string, unknown>;

const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const NAME = /^[a-z0-9][a-z0-9._-]*$|^_[a-z0-9._-]+$/;
const DECIMAL = /^(0|[1-9][0-9]{0,77})$/;
export const RESERVED_NAMES: readonly string[] = ['escrow', 'appeal-hold', 'anyone', 'direct', 'faucet', 'outside'];

function fail(path: string, message: string): never {
  throw new ScenarioError(`${path}: ${message}`);
}

function object(v: unknown, path: string, allowed: readonly string[], required: readonly string[] = []): Obj {
  if (!isObj(v)) fail(path, 'must be a mapping');
  for (const k of Object.keys(v)) if (!allowed.includes(k)) fail(path, `unknown key "${k}"; allowed: ${allowed.join(', ') || '(none)'}`);
  for (const k of required) if (!(k in v)) fail(path, `missing key "${k}"`);
  return v;
}

function str(v: unknown, path: string): string {
  if (typeof v !== 'string' || v === '') fail(path, 'must be a non-empty string');
  return v;
}

function name(v: unknown, path: string): string {
  const s = str(v, path);
  if (!NAME.test(s)) fail(path, `"${s}" must be lowercase letters, digits, ".", "_" or "-"`);
  return s;
}

function literal<T extends string>(v: unknown, path: string, allowed: readonly T[]): T {
  if (typeof v !== 'string' || !(allowed as readonly string[]).includes(v)) fail(path, `must be one of ${allowed.join(', ')}; got ${JSON.stringify(v)}`);
  return v as T;
}

function money(v: unknown, path: string): string {
  if (typeof v !== 'string' || !DECIMAL.test(v)) fail(path, `money must be a quoted decimal string in base units; got ${JSON.stringify(v)}`);
  return v;
}

function moneyMap(v: unknown, path: string): Record<string, string> {
  if (!isObj(v)) fail(path, 'must be a mapping of account to amount');
  return Object.fromEntries(Object.entries(v).map(([k, amount]) => [name(k, `${path}.${k}`), money(amount, `${path}.${k}`)]));
}

function positiveInt(v: unknown, path: string): number {
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 1) fail(path, `must be a positive integer; got ${JSON.stringify(v)}`);
  return v;
}

const STEP_KINDS = [
  'offer',
  'adjudicator_accept',
  'agree_and_fund',
  'sequencer_withholds',
  'sequencer_includes',
  'deliver',
  'advance_clock',
  'judge',
  'settle',
  'reclaim',
  'verify_key_release',
  'offline',
  'operator_refuses',
  'restart_adjudicators',
  'trigger_fallback',
  'trigger_default',
  'trigger_refund',
  'apply_default_outcome',
  'expire',
  'early_accept',
  'cancel',
  'mutual_settle',
  'fund',
  'refuses',
  'top_up',
];

const UNSUPPORTED: Record<string, string> = {
  dispute: 'a dispute belongs to optimistic mode (settle_after_window, D19, Phase 4); SimChain accepts no Dispute submission yet',
  revoke_member: 'SimChain has no member revocation: club membership is fixed at genesis (needs a settlement submission; see the T-016 Handoff)',
  revoke_mandate: 'SimChain has no mandate revocation: mandates are fixed at genesis (needs a settlement submission; see the T-016 Handoff)',
  appeal: 'there is no party appeal on SimChain or on the phase-one contracts: the first decision is final (crow-spec ADR-0072)',
  expire_appeal: 'there is no party appeal on SimChain or on the phase-one contracts, so no appeal window expires (crow-spec ADR-0072)',
};

const NO_COMMITMENT = ['advance_clock', 'offline', 'operator_refuses', 'restart_adjudicators', 'refuses', 'top_up'];

interface Names {
  outside: readonly string[];
  payer: string;
}

function parseStep(raw: unknown, path: string, operators: readonly string[], actors: readonly string[], names: Names): Step {
  if (!isObj(raw) || Object.keys(raw).length !== 1) fail(path, 'each step is a mapping with exactly one key, e.g. "- offer: { by: seller }"');
  const [kind, rawBody] = Object.entries(raw)[0]!;
  const p = `${path}.${kind}`;
  if (kind in UNSUPPORTED) fail(path, `step "${kind}" is not supported: ${UNSUPPORTED[kind]}`);
  if (!isObj(rawBody) || !('commitment' in rawBody || 'tamper' in rawBody)) return parseStepBody(kind, rawBody, path, operators, actors, names);
  const extra: { commitment?: number; tamper?: Tamper[] } = {};
  if ('commitment' in rawBody) {
    if (NO_COMMITMENT.includes(kind)) fail(`${p}.commitment`, `${kind} does not act on a commitment`);
    const n = positiveInt(rawBody.commitment, `${p}.commitment`);
    if (n > MAX_COMMITMENTS) fail(`${p}.commitment`, `a scenario drives at most ${MAX_COMMITMENTS} commitments`);
    extra.commitment = n;
  }
  if ('tamper' in rawBody) {
    const allowed = TAMPERABLE[kind] ?? [];
    if (!allowed.length) fail(`${p}.tamper`, `${kind} signs nothing that can be tampered with`);
    const list = Array.isArray(rawBody.tamper) ? rawBody.tamper : [rawBody.tamper];
    if (!list.length) fail(`${p}.tamper`, 'needs at least one fault');
    extra.tamper = list.map((t, i) => literal(t, `${p}.tamper[${i}]`, allowed));
  }
  const rest = { ...rawBody };
  delete rest.commitment;
  delete rest.tamper;
  return { ...parseStepBody(kind, Object.keys(rest).length ? rest : undefined, path, operators, actors, names), ...extra };
}

function parseStepBody(kind: string, body: unknown, path: string, operators: readonly string[], actors: readonly string[], names: Names): StepBody {
  const p = `${path}.${kind}`;
  const via = (o: Obj): Via => {
    if (o.via === undefined || o.via === 'direct') return 'direct';
    const op = name(o.via, `${p}.via`);
    if (!operators.includes(op)) fail(`${p}.via`, `operator "${op}" is not in operators [${operators.join(', ')}]`);
    return op;
  };
  const afterReject = (o: Obj): { afterReject?: boolean } => {
    if (o.after_reject === undefined) return {};
    if (typeof o.after_reject !== 'boolean') return fail(`${p}.after_reject`, 'must be true or false');
    return { afterReject: o.after_reject };
  };
  const signer = (o: Obj): { signer?: string } => (o.signer === undefined ? {} : { signer: name(o.signer, `${p}.signer`) });
  switch (kind) {
    case 'offer': {
      const o = object(body, p, ['by', 'via', 'signer'], ['by']);
      return { kind, by: literal(o.by, `${p}.by`, ['seller'] as const), via: via(o), ...signer(o) };
    }
    case 'adjudicator_accept': {
      const o = object(body ?? {}, p, ['via']);
      return { kind, via: via(o) };
    }
    case 'agree_and_fund':
    case 'fund': {
      const o = object(body, p, ['by', 'via', 'signer'], ['by']);
      return { kind, by: literal(o.by, `${p}.by`, ['buyer'] as const), via: via(o), ...signer(o) };
    }
    case 'deliver': {
      const o = object(body, p, ['by', 'via', 'file', 'signer', 'stub_bytes', 'attempt', 'buyer_envelope'], ['by', 'file']);
      const file = str(o.file, `${p}.file`);
      if (file.startsWith('/') || file.split('/').includes('..')) fail(`${p}.file`, 'must be a path relative to fixtures/ without ".."');
      if (o.stub_bytes !== undefined && o.stub_bytes !== true) fail(`${p}.stub_bytes`, 'must be true when present');
      if (o.by === 'buyer' && o.buyer_envelope !== 'none') fail(`${p}.by`, 'the buyer posts only a standing delivery the seller signed at setup: set buyer_envelope: none');
      return {
        kind,
        by: literal(o.by, `${p}.by`, ['seller', 'buyer'] as const),
        via: via(o),
        file,
        ...signer(o),
        ...(o.stub_bytes === true ? { stubBytes: true as const } : {}),
        ...(o.attempt !== undefined ? { attempt: positiveInt(o.attempt, `${p}.attempt`) } : {}),
        ...(o.buyer_envelope !== undefined ? { buyerEnvelope: literal(o.buyer_envelope, `${p}.buyer_envelope`, BUYER_ENVELOPES) } : {}),
      };
    }
    case 'early_accept': {
      const o = object(body, p, ['by', 'via', 'signer', 'opened', 'after_reject'], ['by']);
      let opened: string | undefined;
      if (o.opened !== undefined) {
        opened = str(o.opened, `${p}.opened`);
        if (opened.startsWith('/') || opened.split('/').includes('..')) fail(`${p}.opened`, 'must be a path relative to fixtures/ without ".."');
      }
      return { kind, by: literal(o.by, `${p}.by`, ['buyer'] as const), via: via(o), ...signer(o), ...(opened !== undefined ? { opened } : {}), ...afterReject(o) };
    }
    case 'mutual_settle': {
      const o = object(body, p, ['via', 'payouts', 'release_key', 'signer', 'carry', 'names', 'after_reject'], ['payouts']);
      const payouts = moneyMap(o.payouts, `${p}.payouts`);
      for (const who of Object.keys(payouts)) if (!actors.includes(who)) fail(`${p}.payouts.${who}`, 'not a party, adjudicator or operator of this scenario');
      if (Object.keys(payouts).length === 0) fail(`${p}.payouts`, 'needs at least one payout');
      if (o.release_key !== undefined && typeof o.release_key !== 'boolean') fail(`${p}.release_key`, 'must be true or false');
      const file = (k: 'carry' | 'names'): { carry?: string } | { names?: string } => {
        if (o[k] === undefined) return {};
        const f = str(o[k], `${p}.${k}`);
        if (f.startsWith('/') || f.split('/').includes('..')) fail(`${p}.${k}`, 'must be a path relative to fixtures/ without ".."');
        return { [k]: f };
      };
      if (o.names !== undefined && o.carry === undefined) fail(`${p}.names`, 'names needs carry: it names another delivery than the one carried');
      return { kind, via: via(o), payouts, releaseKey: o.release_key === true, ...signer(o), ...file('carry'), ...file('names'), ...afterReject(o) };
    }
    case 'advance_clock': {
      const o = object(body, p, ['seconds'], ['seconds']);
      return { kind, seconds: positiveInt(o.seconds, `${p}.seconds`) };
    }
    case 'judge': {
      const o = object(body, p, ['adjudicator'], ['adjudicator']);
      return { kind, adjudicator: name(o.adjudicator, `${p}.adjudicator`) };
    }
    case 'settle': {
      const o = object(body ?? {}, p, ['trigger', 'via']);
      return { kind, trigger: o.trigger === undefined ? 'anyone' : literal(o.trigger, `${p}.trigger`, ['anyone', 'buyer', 'seller'] as const), via: via(o) };
    }
    case 'reclaim': {
      const o = object(body, p, ['by', 'via'], ['by']);
      return { kind, by: literal(o.by, `${p}.by`, ['buyer'] as const), via: via(o) };
    }
    case 'cancel': {
      const o = object(body, p, ['by', 'via', 'signer', 'reason'], ['by']);
      const reason = o.reason === undefined ? undefined : str(o.reason, `${p}.reason`);
      if (reason !== undefined && new TextEncoder().encode(reason).length > 32) fail(`${p}.reason`, 'a reason code is at most 32 bytes (ADR-0073)');
      return { kind, by: literal(o.by, `${p}.by`, ['seller'] as const), via: via(o), ...signer(o), ...(reason !== undefined ? { reason } : {}) };
    }
    case 'verify_key_release': {
      const o = object(body, p, ['by', 'via'], ['by']);
      return { kind, by: literal(o.by, `${p}.by`, ['buyer'] as const), via: via(o) };
    }
    case 'offline': {
      const o = object(body, p, ['actor'], ['actor']);
      const actor = name(o.actor, `${p}.actor`);
      if (!actors.includes(actor) && !names.outside.includes(actor)) fail(`${p}.actor`, `"${actor}" is not a party, adjudicator, operator or outside actor of this scenario`);
      return { kind, actor };
    }
    case 'refuses': {
      const o = object(body, p, ['actor'], ['actor']);
      const actor = name(o.actor, `${p}.actor`);
      if (!names.outside.includes(actor)) fail(`${p}.actor`, `"${actor}" is not an outside actor of this scenario (outside: [${names.outside.join(', ')}]); a party or an adjudicator goes offline, an operator has operator_refuses`);
      return { kind, actor };
    }
    case 'top_up': {
      const o = object(body, p, ['from', 'to', 'amount'], ['from', 'to', 'amount']);
      const from = name(o.from, `${p}.from`);
      if (!names.outside.includes(from)) fail(`${p}.from`, `"${from}" is not an outside actor of this scenario (outside: [${names.outside.join(', ')}])`);
      const to = name(o.to, `${p}.to`);
      if (to !== names.payer) fail(`${p}.to`, `"${to}" is not the buyer's paying address (${names.payer}); a top-up fills only that address`);
      const amount = money(o.amount, `${p}.amount`);
      if (BigInt(amount) === 0n) fail(`${p}.amount`, 'must be above 0');
      return { kind, from, to, amount };
    }
    case 'operator_refuses': {
      const o = object(body, p, ['operator'], ['operator']);
      const op = name(o.operator, `${p}.operator`);
      if (!operators.includes(op)) fail(`${p}.operator`, `operator "${op}" is not in operators [${operators.join(', ')}]`);
      return { kind, operator: op };
    }
    case 'sequencer_withholds': {
      const o = object(body, p, ['from'], ['from']);
      if (!Array.isArray(o.from) || o.from.length === 0) fail(`${p}.from`, 'must list at least one actor whose steps the sequencer leaves out');
      const from = (o.from as unknown[]).map((a, i) => name(a, `${p}.from[${i}]`));
      for (const a of from) if (!actors.includes(a)) fail(`${p}.from`, `"${a}" is not a party, adjudicator or operator of this scenario`);
      return { kind, from };
    }
    case 'sequencer_includes': {
      object(body ?? {}, p, []);
      return { kind };
    }
    case 'restart_adjudicators': {
      const o = object(body, p, ['screen', 'registry']);
      if (!('screen' in o) && !('registry' in o)) fail(p, 'name the new default: screen, registry or both');
      const registry = 'registry' in o ? str(o.registry, `${p}.registry`) : undefined;
      if (registry !== undefined && !/^config\/[a-z0-9-]+\.yaml$/.test(registry)) fail(`${p}.registry`, `must be a registry file under config/, e.g. config/judges-live.yaml; got ${JSON.stringify(registry)}`);
      return { kind, ...('screen' in o ? { screenVersion: name(o.screen, `${p}.screen`) } : {}), ...(registry ? { registry } : {}) };
    }
    case 'trigger_fallback':
    case 'trigger_default':
    case 'trigger_refund':
    case 'apply_default_outcome':
    case 'expire': {
      const o = object(body ?? {}, p, ['via']);
      return { kind, via: via(o) };
    }
    default:
      fail(path, `unknown step "${kind}"; known: ${STEP_KINDS.join(', ')}`);
  }
}

function parseExpect(raw: unknown, shorthand: unknown): ScenarioExpect {
  const out: ScenarioExpect = {};
  if (raw !== undefined) {
    const o = object(raw, 'expect', ['terminal', 'balances', 'problem']);
    if (o.terminal !== undefined) out.terminal = literal(o.terminal, 'expect.terminal', TERMINAL_STATES);
    if (o.balances !== undefined) out.balances = moneyMap(o.balances, 'expect.balances');
    if (o.problem !== undefined) {
      const pr = object(o.problem, 'expect.problem', ['step', 'type'], ['type']);
      out.problem = { type: literal(pr.type, 'expect.problem.type', PROBLEM_TYPES as readonly ProblemType[]) };
      if (pr.step !== undefined) out.problem.step = positiveInt(pr.step, 'expect.problem.step');
    }
  }
  if (shorthand !== undefined) {
    if (out.terminal !== undefined) fail('expect_terminal', 'use expect.terminal or expect_terminal, not both');
    out.terminal = literal(shorthand, 'expect_terminal', TERMINAL_STATES);
  }
  return out;
}

const TOP = ['name', 'description', 'club', 'terms', 'parties', 'fails', 'outside', 'adjudicators', 'lacks_check_kinds', 'cure', 'cancel', 'build', 'operators', 'faucet', 'steps', 'expect', 'expect_terminal'] as const;

export function parseScenario(source: string, fileName: string): Scenario {
  const pragmas = parsePragmas(source);
  if (!pragmas.ok) fail('pragmas', pragmas.error);

  const doc = parseDocument(source, { schema: 'core', customTags: [], uniqueKeys: true, prettyErrors: false, strict: true });
  if (doc.errors.length) fail('yaml', doc.errors[0]!.message);
  if (doc.warnings.length) fail('yaml', doc.warnings[0]!.message);
  let data: unknown;
  try {
    data = doc.toJS({ maxAliasCount: 20 });
  } catch (e) {
    fail('yaml', (e as Error).message);
  }

  const top = object(data, fileName, TOP, ['name', 'parties', 'adjudicators', 'steps']);
  const scenarioName = name(top.name, 'name');
  if (scenarioName !== fileName) fail('name', `"${scenarioName}" must match the file name "${fileName}"`);
  const partiesObj = object(top.parties, 'parties', ['buyer', 'seller', 'buyer_payment', 'seller_payout'], ['buyer', 'seller']);
  const adjObj = object(top.adjudicators, 'adjudicators', ['primary', 'fallback', 'appeal'], ['primary', 'fallback', 'appeal']);
  const operators = top.operators === undefined ? [] : Array.isArray(top.operators) ? top.operators.map((o, i) => name(o, `operators[${i}]`)) : fail('operators', 'must be a list');
  if (!Array.isArray(top.steps)) fail('steps', 'must be a list');
  const parties = {
    buyer: name(partiesObj.buyer, 'parties.buyer'),
    seller: name(partiesObj.seller, 'parties.seller'),
    ...(partiesObj.buyer_payment !== undefined ? { buyerPayment: name(partiesObj.buyer_payment, 'parties.buyer_payment') } : {}),
    ...(partiesObj.seller_payout !== undefined ? { sellerPayout: name(partiesObj.seller_payout, 'parties.seller_payout') } : {}),
  };
  const adjudicators = {
    primary: name(adjObj.primary, 'adjudicators.primary'),
    fallback: name(adjObj.fallback, 'adjudicators.fallback'),
    appeal: name(adjObj.appeal, 'adjudicators.appeal'),
  };
  const money = [parties.buyerPayment, parties.sellerPayout].filter((n): n is string => n !== undefined);
  const actors = [parties.buyer, parties.seller, ...money, ...Object.values(adjudicators), ...operators];
  for (const a of actors) if (RESERVED_NAMES.includes(a)) fail('parties', `"${a}" is reserved for the runner (${RESERVED_NAMES.join(', ')})`);
  if (new Set(actors).size !== actors.length) fail('parties', 'buyer, seller, adjudicators and operators must all have distinct names');
  const outside = top.outside === undefined ? [] : Array.isArray(top.outside) ? top.outside.map((o, i) => name(o, `outside[${i}]`)) : fail('outside', 'must be a list');
  for (const a of outside) if (RESERVED_NAMES.includes(a)) fail('outside', `"${a}" is reserved for the runner (${RESERVED_NAMES.join(', ')})`);
  if (new Set([...actors, ...outside]).size !== actors.length + outside.length) fail('outside', 'outside actors must have names distinct from each other and from every party, adjudicator and operator');
  const names: Names = { outside, payer: parties.buyerPayment ?? parties.buyer };

  const faucet = top.faucet === undefined ? {} : moneyMap(top.faucet, 'faucet');
  for (const who of Object.keys(faucet)) if (!actors.includes(who)) fail(`faucet.${who}`, 'not a party, adjudicator or operator of this scenario');

  const scenario: Scenario = {
    name: scenarioName,
    pragmas: pragmas.value,
    parties,
    adjudicators,
    operators,
    outside,
    faucet,
    steps: top.steps.map((s, i) => parseStep(s, `steps[${i + 1}]`, operators, actors, names)),
    expect: parseExpect(top.expect, top.expect_terminal),
  };
  if (top.lacks_check_kinds !== undefined) {
    const raw = top.lacks_check_kinds;
    if (!isObj(raw)) fail('lacks_check_kinds', 'must map an adjudicator to a list of check kinds');
    const lacks: Record<string, string[]> = {};
    for (const [who, kinds] of Object.entries(raw)) {
      if (!Object.values(adjudicators).includes(who)) fail(`lacks_check_kinds.${who}`, 'not an adjudicator of this scenario');
      if (!Array.isArray(kinds) || kinds.length === 0) fail(`lacks_check_kinds.${who}`, 'must be a non-empty list of check kinds');
      lacks[who] = (kinds as unknown[]).map((k, i) => str(k, `lacks_check_kinds.${who}[${i}]`));
    }
    scenario.lacksCheckKinds = lacks;
  }
  if (top.build !== undefined) {
    const raw = top.build;
    if (!isObj(raw)) fail('build', 'must be {screen?, prompt_template?, appeal_prompt_template?, aggregation?}');
    const keys = { screen: 'screenVersion', prompt_template: 'promptTemplateHash', appeal_prompt_template: 'appealPromptTemplateHash', aggregation: 'aggregationVersion' } as const;
    const build: NonNullable<Scenario['build']> = {};
    for (const [k, v] of Object.entries(raw)) {
      if (!(k in keys)) fail(`build.${k}`, `not a build field (${Object.keys(keys).join(', ')})`);
      const value = str(v, `build.${k}`);
      if (k.endsWith('template') && !/^0x[0-9a-f]{64}$/.test(value)) fail(`build.${k}`, 'must be a template hash, 0x and 64 lowercase hex digits');
      (build as Record<string, string>)[keys[k as keyof typeof keys]] = value;
    }
    if ((build.promptTemplateHash === undefined) !== (build.appealPromptTemplateHash === undefined)) fail('build', 'prompt_template and appeal_prompt_template name one template pair: give both or neither');
    scenario.build = build;
  }
  if (top.cure !== undefined) {
    if (typeof top.cure !== 'boolean') fail('cure', 'must be true or false: whether the settlement applies cure (ADR-0062, hold.md 14)');
    scenario.cure = top.cure;
  }
  if (top.cancel !== undefined) {
    if (typeof top.cancel !== 'boolean') fail('cancel', "must be true or false: whether the settlement applies the seller's cancel (ADR-0073, hold.md 14)");
    scenario.cancel = top.cancel;
  }
  if (top.description !== undefined) scenario.description = str(top.description, 'description');
  if (top.club !== undefined) scenario.club = str(top.club, 'club');
  if (top.terms !== undefined) scenario.terms = str(top.terms, 'terms');

  const prefix = prefixOf(scenarioName);
  if (top.fails !== undefined) {
    if (prefix !== 'neutrality') fail('fails', 'only neutrality. fixtures name a failing actor');
    const failing = name(top.fails, 'fails');
    if (failing !== 'sequencer' && !actors.includes(failing) && !outside.includes(failing)) fail('fails', `"${failing}" is not a party, adjudicator, operator or outside actor of this scenario`);
    scenario.fails = failing;
  } else if (prefix === 'neutrality') {
    fail('fails', 'neutrality. fixtures must name the actor that refuses or disappears, e.g. "fails: bench-a"');
  }
  if (prefix === 'error') {
    if (!scenario.expect.problem) fail('expect.problem', 'error. fixtures must state the refused step and problem type, e.g. "expect: { problem: { step: 2, type: invalid_state } }"');
    if (scenario.expect.problem.step === undefined) fail('expect.problem.step', 'error. fixtures must state which step is refused');
  }
  return scenario;
}
