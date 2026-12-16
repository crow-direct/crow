import { createHash, randomBytes } from 'node:crypto';
import { jcs } from '../../examples/verify.ts';
import { commandProblems } from './verifywork.ts';

type J = any; // eslint-disable-line @typescript-eslint/no-explicit-any

export type Policy = 'auto' | 'ask' | 'refuse';
export type Adjudicators = { primary: string; fallback: string; appeal: string };
export type Field = { type: 'integer'; min: number; max: number } | { type: 'string'; pattern: string; maxLength: number } | { type: 'enum'; values: string[] };

export interface Vendor {
  id: string;
  seller: string;
  policy: Policy;
  card?: string;
  name?: string;
  aliases?: string[];
  payout?: string;
}

export interface Task {
  id: string;
  vendor: string;
  description: string;
  policy: Policy;
  autoLimit: string;
  most: string;
  quote?: { url: string; defaults?: string; credentialEnv?: string; options?: Record<string, J>; waitSec?: number };
  inbox?: { card: string; offer?: string; waitSec: number; price?: string; validate?: string };
  scope: Record<string, Field>;
  fixed?: Record<string, J>;
  order?: { template: J };
  expect: { checks: J[]; deliverable?: J; rubric?: J; maxSubmissions?: number; exact?: boolean };
  maxDeliverSec?: number;
  verify?: { command: string[]; timeoutSec: number; pins?: Record<string, string> };
  chart?: { csv?: { pointer: string; encoding: 'text' | 'base64-gzip' }; x: { pointer?: string; column?: string; scale?: number }; series: Array<{ name: string; pointer?: string; column?: string; scale?: number }> };
  approvers?: string[];
}

export interface Rules {
  version: 1;
  mostPerJob: string;
  maxDeliverSec: number;
  maxQuotesPerJob: number;
  maxModelTokensPerJob: number;
  minOfferWindowSec?: number;
  requireChecks: Array<{ id?: string; type?: string }>;
  acceptAdjudicators: Adjudicators[];
  vendors: Vendor[];
  tasks: Task[];
}

export class RulesError extends Error {}

const AMOUNT = /^(0|[1-9][0-9]{0,30})$/;
const ADDRESS = /^0x[0-9a-f]{40}$/;
const ID = /^[a-z0-9][a-z0-9-]{0,40}$/;
const ENV_NAME = /^HOLDBACK_AGENT_[A-Z0-9_]{1,60}$/;
const APPROVER = /^[a-z][a-z0-9-]{0,20}:[^\s]{1,200}$/;

function only(o: J, keys: string[], where: string): void {
  if (o === null || typeof o !== 'object' || Array.isArray(o)) throw new RulesError(`${where} is not an object`);
  const extra = Object.keys(o).filter((k) => !keys.includes(k));
  if (extra.length) throw new RulesError(`${where} has fields the rules do not know: ${extra.join(', ')}; a misspelt rule must not be dropped unseen`);
}
const amount = (v: J, where: string): string => {
  if (typeof v !== 'string' || !AMOUNT.test(v)) throw new RulesError(`${where} is not an amount in base units as a decimal string`);
  return v;
};
const whole = (v: J, where: string, min = 0): number => {
  if (!Number.isSafeInteger(v) || v < min) throw new RulesError(`${where} is not a whole number of at least ${min}`);
  return v;
};
const address = (v: J, where: string): string => {
  if (typeof v !== 'string' || !ADDRESS.test(v.toLowerCase())) throw new RulesError(`${where} is not an address`);
  return v.toLowerCase();
};
const policy = (v: J, where: string): Policy => {
  if (v !== 'auto' && v !== 'ask' && v !== 'refuse') throw new RulesError(`${where} is auto, ask or refuse`);
  return v;
};
const https = (v: J, where: string): string => {
  let u: URL;
  try { u = new URL(String(v)); } catch { throw new RulesError(`${where} is not a URL`); }
  const local = u.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname);
  if (u.protocol !== 'https:' && !local) throw new RulesError(`${where} is not https`);
  return u.toString();
};

function field(v: J, where: string): Field {
  if (v?.type === 'integer') {
    only(v, ['type', 'min', 'max'], where);
    const min = whole(v.min, `${where}.min`), max = whole(v.max, `${where}.max`);
    if (max < min) throw new RulesError(`${where}.max is below its min`);
    return { type: 'integer', min, max };
  }
  if (v?.type === 'string') {
    only(v, ['type', 'pattern', 'maxLength'], where);
    if (typeof v.pattern !== 'string' || !v.pattern.startsWith('^') || !v.pattern.endsWith('$')) throw new RulesError(`${where}.pattern is anchored with ^ and $`);
    new RegExp(v.pattern);
    return { type: 'string', pattern: v.pattern, maxLength: whole(v.maxLength, `${where}.maxLength`, 1) };
  }
  if (v?.type === 'enum') {
    only(v, ['type', 'values'], where);
    if (!Array.isArray(v.values) || v.values.length === 0 || v.values.some((x: J) => typeof x !== 'string')) throw new RulesError(`${where}.values is a list of strings`);
    return { type: 'enum', values: v.values };
  }
  throw new RulesError(`${where}.type is integer, string or enum`);
}

export function checkRules(raw: J): Rules {
  only(raw, ['version', 'mostPerJob', 'maxDeliverSec', 'maxQuotesPerJob', 'maxModelTokensPerJob', 'minOfferWindowSec', 'requireChecks', 'acceptAdjudicators', 'vendors', 'tasks'], 'the rules');
  if (raw.version !== 1) throw new RulesError('the rules are version 1');
  const mostPerJob = amount(raw.mostPerJob, 'mostPerJob');
  const maxDeliverSec = whole(raw.maxDeliverSec, 'maxDeliverSec', 1);
  const maxQuotesPerJob = whole(raw.maxQuotesPerJob, 'maxQuotesPerJob', 1);
  const maxModelTokensPerJob = whole(raw.maxModelTokensPerJob, 'maxModelTokensPerJob', 1000);
  const minOfferWindowSec = raw.minOfferWindowSec === undefined ? undefined : whole(raw.minOfferWindowSec, 'minOfferWindowSec', 0);
  if (!Array.isArray(raw.requireChecks)) throw new RulesError('requireChecks is a list');
  const requireChecks = raw.requireChecks.map((c: J, i: number) => {
    only(c, ['id', 'type'], `requireChecks[${i}]`);
    if (typeof c.id !== 'string' && typeof c.type !== 'string') throw new RulesError(`requireChecks[${i}] names an id or a type`);
    return { ...(typeof c.id === 'string' ? { id: c.id } : {}), ...(typeof c.type === 'string' ? { type: c.type } : {}) };
  });
  if (!Array.isArray(raw.acceptAdjudicators) || raw.acceptAdjudicators.length === 0) throw new RulesError('acceptAdjudicators lists at least one set of three adjudicators');
  const acceptAdjudicators = raw.acceptAdjudicators.map((a: J, i: number) => {
    only(a, ['primary', 'fallback', 'appeal'], `acceptAdjudicators[${i}]`);
    return { primary: address(a.primary, `acceptAdjudicators[${i}].primary`), fallback: address(a.fallback, `acceptAdjudicators[${i}].fallback`), appeal: address(a.appeal, `acceptAdjudicators[${i}].appeal`) };
  });
  if (!Array.isArray(raw.vendors) || raw.vendors.length === 0) throw new RulesError('vendors lists at least one approved vendor');
  const vendors: Vendor[] = raw.vendors.map((v: J, i: number) => {
    only(v, ['id', 'seller', 'policy', 'card', 'name', 'aliases', 'payout'], `vendors[${i}]`);
    if (v.aliases !== undefined && (!Array.isArray(v.aliases) || v.aliases.length > 10 || v.aliases.some((x: J) => typeof x !== 'string' || x.length === 0 || x.length > 80))) throw new RulesError(`vendors[${i}].aliases is a list of up to 10 names of 1 to 80 characters`);
    if (v.name !== undefined && (typeof v.name !== 'string' || v.name.length === 0 || v.name.length > 80)) throw new RulesError(`vendors[${i}].name is 1 to 80 characters`);
    if (typeof v.id !== 'string' || !ID.test(v.id)) throw new RulesError(`vendors[${i}].id is lower-case letters, digits and dashes`);
    return { id: v.id, seller: address(v.seller, `vendors[${i}].seller`), policy: policy(v.policy, `vendors[${i}].policy`), ...(v.card !== undefined ? { card: https(v.card, `vendors[${i}].card`) } : {}), ...(v.name !== undefined ? { name: v.name } : {}), ...(v.aliases !== undefined ? { aliases: [...v.aliases] } : {}), ...(v.payout !== undefined ? { payout: address(v.payout, `vendors[${i}].payout`) } : {}) };
  });
  if (new Set(vendors.map((v) => v.id)).size !== vendors.length) throw new RulesError('two vendors share an id');
  if (!Array.isArray(raw.tasks) || raw.tasks.length === 0) throw new RulesError('tasks lists at least one approved task');
  const tasks: Task[] = raw.tasks.map((t: J, i: number) => {
    const w = `tasks[${i}]`;
    only(t, ['id', 'vendor', 'description', 'policy', 'autoLimit', 'most', 'quote', 'inbox', 'scope', 'fixed', 'order', 'expect', 'maxDeliverSec', 'verify', 'chart', 'approvers'], w);
    if (t.approvers !== undefined && (!Array.isArray(t.approvers) || t.approvers.some((x: J) => typeof x !== 'string' || !APPROVER.test(x)))) throw new RulesError(`${w}.approvers is a list of identities such as slack:T0123:U0456`);
    if (typeof t.id !== 'string' || !ID.test(t.id)) throw new RulesError(`${w}.id is lower-case letters, digits and dashes`);
    if (!vendors.some((v) => v.id === t.vendor)) throw new RulesError(`${w}.vendor names no approved vendor`);
    if (typeof t.description !== 'string' || t.description.length === 0 || t.description.length > 400) throw new RulesError(`${w}.description is 1 to 400 characters`);
    const most = amount(t.most, `${w}.most`), autoLimit = amount(t.autoLimit, `${w}.autoLimit`);
    if (BigInt(autoLimit) > BigInt(most)) throw new RulesError(`${w}.autoLimit is above its most`);
    if (BigInt(most) > BigInt(mostPerJob)) throw new RulesError(`${w}.most is above mostPerJob`);
    if ((t.quote === undefined) === (t.inbox === undefined)) throw new RulesError(`${w} takes a quote or an inbox, not both or neither`);
    if (t.inbox !== undefined) {
      only(t.inbox, ['card', 'offer', 'waitSec', 'price', 'validate'], `${w}.inbox`);
      if (t.inbox.validate !== undefined && t.order === undefined) throw new RulesError(`${w}.inbox.validate needs an order to validate`);
      if (t.inbox.offer !== undefined && (typeof t.inbox.offer !== 'string' || !/^[A-Za-z0-9._-]{1,80}$/.test(t.inbox.offer))) throw new RulesError(`${w}.inbox.offer is an offer id from the card`);
      whole(t.inbox.waitSec, `${w}.inbox.waitSec`, 1);
      if (t.inbox.price !== undefined && BigInt(amount(t.inbox.price, `${w}.inbox.price`)) > BigInt(most)) throw new RulesError(`${w}.inbox.price is above its most`);
    } else {
      only(t.quote, ['url', 'defaults', 'credentialEnv', 'options', 'waitSec'], `${w}.quote`);
      if (t.quote.options !== undefined && (!t.quote.options || typeof t.quote.options !== 'object' || Array.isArray(t.quote.options))) throw new RulesError(`${w}.quote.options is an object of the seller's quote options`);
      if (t.quote.waitSec !== undefined) whole(t.quote.waitSec, `${w}.quote.waitSec`, 1);
    }
    if (t.quote?.credentialEnv !== undefined && !ENV_NAME.test(t.quote.credentialEnv)) throw new RulesError(`${w}.quote.credentialEnv is a HOLDBACK_AGENT_ variable name`);
    only(t.scope, Object.keys(t.scope ?? {}), `${w}.scope`);
    const scope = Object.fromEntries(Object.entries(t.scope).map(([k, f]) => [k, field(f, `${w}.scope.${k}`)]));
    if (t.fixed !== undefined) only(t.fixed, Object.keys(t.fixed), `${w}.fixed`);
    const both = Object.keys(t.fixed ?? {}).filter((k) => Object.hasOwn(scope, k));
    if (both.length) throw new RulesError(`${w}.fixed.${both[0]} is also a scope field: a requester could replace the owner's fixed value`);
    if (t.order !== undefined) only(t.order, ['template'], `${w}.order`);
    only(t.expect, ['checks', 'deliverable', 'rubric', 'maxSubmissions', 'exact'], `${w}.expect`);
    if (t.expect.exact !== undefined && typeof t.expect.exact !== 'boolean') throw new RulesError(`${w}.expect.exact is true or false`);
    if (!Array.isArray(t.expect.checks) || t.expect.checks.length === 0) throw new RulesError(`${w}.expect.checks lists the checks every offer must carry`);
    if (t.chart !== undefined) {
      const POINTER = /^(\/[^/]*){1,12}$/;
      const csv = t.chart.csv !== undefined;
      if (csv && (typeof t.chart.csv?.pointer !== 'string' || !POINTER.test(t.chart.csv.pointer) || !['text', 'base64-gzip'].includes(t.chart.csv.encoding))) throw new RulesError(`${w}.chart.csv is {pointer, encoding: text or base64-gzip}`);
      const ptr = (v: J, at: string) => {
        const ok = csv ? typeof v?.column === 'string' && /^[A-Za-z0-9_.-]{1,40}$/.test(v.column) : typeof v?.pointer === 'string' && POINTER.test(v.pointer);
        if (!ok || (v.scale !== undefined && (typeof v.scale !== 'number' || !Number.isFinite(v.scale)))) throw new RulesError(`${at} is {${csv ? 'column' : 'pointer'}, scale?} with a ${csv ? 'CSV column name' : 'JSON pointer'}`);
      };
      only(t.chart, ['csv', 'x', 'series'], `${w}.chart`);
      ptr(t.chart.x, `${w}.chart.x`);
      if (!Array.isArray(t.chart.series) || t.chart.series.length === 0 || t.chart.series.length > 6) throw new RulesError(`${w}.chart.series lists 1 to 6 series`);
      t.chart.series.forEach((x: J, i: number) => { ptr(x, `${w}.chart.series[${i}]`); if (typeof x.name !== 'string' || !/^[A-Za-z0-9 ._-]{1,24}$/.test(x.name)) throw new RulesError(`${w}.chart.series[${i}].name is 1 to 24 plain characters`); });
    }
    if (t.verify !== undefined) {
      only(t.verify, ['command', 'timeoutSec', 'pins'], `${w}.verify`);
      if (t.verify.pins !== undefined && (typeof t.verify.pins !== 'object' || Array.isArray(t.verify.pins) || Object.entries(t.verify.pins).some(([f, h]) => !f.startsWith('/') || typeof h !== 'string' || !/^[0-9a-f]{64}$/.test(h)))) throw new RulesError(`${w}.verify.pins maps absolute file paths to their SHA-256 in hex`);
      if (!Array.isArray(t.verify.command) || t.verify.command.length === 0 || t.verify.command.some((x: J) => typeof x !== 'string')) throw new RulesError(`${w}.verify.command is a list of strings`);
      whole(t.verify.timeoutSec, `${w}.verify.timeoutSec`, 1);
      const cmd = commandProblems(t.verify.command, t.verify.pins);
      if (cmd.length) throw new RulesError(`${w}.verify: ${cmd.join('; ')}`);
    }
    return {
      id: t.id, vendor: t.vendor, description: t.description, policy: policy(t.policy, `${w}.policy`), autoLimit, most,
      ...(t.quote !== undefined ? { quote: { url: https(t.quote.url, `${w}.quote.url`), ...(t.quote.defaults !== undefined ? { defaults: https(t.quote.defaults, `${w}.quote.defaults`) } : {}), ...(t.quote.credentialEnv !== undefined ? { credentialEnv: t.quote.credentialEnv } : {}), ...(t.quote.options !== undefined ? { options: t.quote.options } : {}), ...(t.quote.waitSec !== undefined ? { waitSec: t.quote.waitSec } : {}) } } : {}),
      ...(t.inbox !== undefined ? { inbox: { card: https(t.inbox.card, `${w}.inbox.card`), ...(t.inbox.offer !== undefined ? { offer: t.inbox.offer } : {}), waitSec: t.inbox.waitSec, ...(t.inbox.price !== undefined ? { price: t.inbox.price } : {}), ...(t.inbox.validate !== undefined ? { validate: https(t.inbox.validate, `${w}.inbox.validate`) } : {}) } } : {}),
      scope, ...(t.fixed !== undefined ? { fixed: t.fixed } : {}), ...(t.order !== undefined ? { order: { template: t.order.template } } : {}),
      expect: { checks: t.expect.checks, ...(t.expect.deliverable !== undefined ? { deliverable: t.expect.deliverable } : {}), ...(t.expect.rubric !== undefined ? { rubric: t.expect.rubric } : {}), ...(t.expect.maxSubmissions !== undefined ? { maxSubmissions: whole(t.expect.maxSubmissions, `${w}.expect.maxSubmissions`, 1) } : {}), ...(t.expect.exact === true ? { exact: true } : {}) },
      ...(t.maxDeliverSec !== undefined ? { maxDeliverSec: whole(t.maxDeliverSec, `${w}.maxDeliverSec`, 1) } : {}),
      ...(t.chart !== undefined ? { chart: { ...(t.chart.csv ? { csv: { pointer: t.chart.csv.pointer, encoding: t.chart.csv.encoding } } : {}), x: { ...(t.chart.x.pointer ? { pointer: t.chart.x.pointer } : {}), ...(t.chart.x.column ? { column: t.chart.x.column } : {}), ...(t.chart.x.scale !== undefined ? { scale: t.chart.x.scale } : {}) }, series: t.chart.series.map((x: J) => ({ name: x.name, ...(x.pointer ? { pointer: x.pointer } : {}), ...(x.column ? { column: x.column } : {}), ...(x.scale !== undefined ? { scale: x.scale } : {}) })) } } : {}),
      ...(t.verify !== undefined ? { verify: { command: t.verify.command, timeoutSec: t.verify.timeoutSec, ...(t.verify.pins !== undefined ? { pins: { ...t.verify.pins } } : {}) } } : {}),
      ...(t.approvers !== undefined ? { approvers: [...t.approvers] } : {}),
    };
  });
  if (new Set(tasks.map((t) => t.id)).size !== tasks.length) throw new RulesError('two tasks share an id');
  return { version: 1, mostPerJob, maxDeliverSec, maxQuotesPerJob, maxModelTokensPerJob, ...(minOfferWindowSec !== undefined ? { minOfferWindowSec } : {}), requireChecks, acceptAdjudicators, vendors, tasks };
}

export const rulesHash = (bytes: Buffer | string): `0x${string}` => `0x${createHash('sha256').update(bytes).digest('hex')}`;

export function fill(node: J, values: Record<string, J>): J {
  if (typeof node === 'string') {
    const whole = /^\{\{([A-Za-z0-9_]+)\}\}$/.exec(node);
    if (whole && Object.hasOwn(values, whole[1]!)) return values[whole[1]!];
    return node.replace(/\{\{([A-Za-z0-9_]+)\}\}/g, (m, k: string) => (Object.hasOwn(values, k) ? String(values[k]) : m));
  }
  if (Array.isArray(node)) return node.map((x) => fill(x, values));
  if (node && typeof node === 'object') return Object.fromEntries(Object.entries(node).map(([k, v]) => [k, fill(v, values)]));
  return node;
}

export function scopeValues(task: Task, given: J): { values: Record<string, J>; problems: string[] } {
  const problems: string[] = [];
  const values: Record<string, J> = {};
  if (given === null || typeof given !== 'object' || Array.isArray(given)) return { values, problems: ['the scope is not an object'] };
  for (const k of Object.keys(given)) if (!Object.hasOwn(task.scope, k)) problems.push(`scope.${k} is not a field of the task ${task.id}`);
  for (const [k, f] of Object.entries(task.scope)) {
    const v = given[k];
    if (v === undefined) { problems.push(`scope.${k} is missing`); continue; }
    if (f.type === 'integer' && (!Number.isSafeInteger(v) || v < f.min || v > f.max)) problems.push(`scope.${k} is not a whole number from ${f.min} to ${f.max}`);
    else if (f.type === 'string' && (typeof v !== 'string' || v.length > f.maxLength || !new RegExp(f.pattern).test(v))) problems.push(`scope.${k} does not match the task's pattern`);
    else if (f.type === 'enum' && !f.values.includes(v)) problems.push(`scope.${k} is not one of ${f.values.join(', ')}`);
    else values[k] = v;
  }
  return { values, problems };
}

export function buildScope(task: Task, given: J, nonce = randomBytes(16).toString('hex'), issuedAt = new Date(Date.now() - 60_000).toISOString().replace(/\.\d{3}Z$/, 'Z')): { scope: J; values: Record<string, J>; problems: string[] } {
  const { values, problems } = scopeValues(task, given);
  if (problems.length) return { scope: null, values, problems };
  if (!task.order) return { scope: { ...values, ...(task.fixed ?? {}) }, values, problems };
  const fixed = task.fixed ?? {};
  const orderText = JSON.stringify(fill(task.order.template, { ...fixed, ...values, nonce, issuedAt }));
  const orderSha256 = createHash('sha256').update(orderText, 'utf8').digest('hex');
  const all = { ...fixed, ...values, nonce, issuedAt, orderText, orderSha256 };
  return { scope: { ...fixed, orderText, nonce, orderSha256 }, values: all, problems };
}

export interface Offer {
  commitmentId: string;
  seller: string;
  price: { token: string; amount: string };
  fees: { adjudication: { amount: string }; operator: { amount: string }; total: { token: string; amount: string } };
  deliverable: J;
  checks: J[];
  rubric: J;
  deadlines: { deliverBy: string; maxSubmissions?: number; [k: string]: J };
  adjudicators: Adjudicators;
  sellerPayoutAddress: string;
  timeline?: J;
  sealedChecks?: J;
}

export interface Limits {
  budget: bigint;
  deliverBy?: number;
}

const lc = (v: J) => String(v ?? '').toLowerCase();
const same = (a: J, b: J) => jcs(a ?? null) === jcs(b ?? null);

export function limitsFor(rules: Rules, task: Task, narrowing: Array<bigint | undefined>, deliverBy?: number): Limits {
  let budget = BigInt(task.most) < BigInt(rules.mostPerJob) ? BigInt(task.most) : BigInt(rules.mostPerJob);
  for (const n of narrowing) if (n !== undefined && n < budget) budget = n;
  return { budget, ...(deliverBy !== undefined ? { deliverBy } : {}) };
}

const RFC3339 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;
const realDay = (day: string): boolean => {
  const ms = Date.parse(`${day}T00:00:00Z`);
  return Number.isFinite(ms) && new Date(ms).toISOString().startsWith(day);
};
export const timeOf = (v: unknown): number => (typeof v === 'string' && RFC3339.test(v) && realDay(v.slice(0, 10)) && v.slice(11, 13) !== '24' ? Date.parse(v) / 1000 : NaN);

export function offerRefusals(rules: Rules, task: Task, offer: Offer, limits: Limits, nowSec: number, vaultAllows: boolean | undefined, refusedTexts: (checks: J[]) => string[]): string[] {
  const out: string[] = [];
  const vendor = rules.vendors.find((v) => v.id === task.vendor)!;
  if (lc(offer.seller) !== vendor.seller) out.push(`seller: the offer is signed by ${lc(offer.seller)}, not the approved vendor ${vendor.id}`);
  if (offer.sellerPayoutAddress !== undefined && lc(offer.sellerPayoutAddress) !== (vendor.payout ?? vendor.seller)) out.push(`payout: the offer pays ${lc(offer.sellerPayoutAddress)}, not ${vendor.id}'s payout address`);
  const a = offer.adjudicators;
  if (!rules.acceptAdjudicators.some((x) => x.primary === lc(a?.primary) && x.fallback === lc(a?.fallback) && x.appeal === lc(a?.appeal))) out.push('adjudicators: the three adjudicators are not a set the rules accept');
  const checks: J[] = Array.isArray(offer.checks) ? offer.checks : [];
  for (const r of rules.requireChecks) if (!checks.some((c) => c?.required === true && (r.id === undefined || c.id === r.id) && (r.type === undefined || c.type === r.type))) out.push(`checks: the offer drops the required check ${r.id ?? r.type}`);
  for (const r of refusedTexts(checks)) out.push(`checks: ${r}`);
  let total: bigint | undefined;
  try { total = BigInt(offer.fees?.total?.amount); } catch { out.push('price: the total is not an amount'); }
  if (total !== undefined && total > limits.budget) out.push(`price: the hold is ${total} base units, above the limit of ${limits.budget} for this job`);
  if (lc(offer.price?.token) !== lc(offer.fees?.total?.token)) out.push('price: the price and the total name different tokens');
  if (lc(offer.fees?.operator?.amount) !== '0') out.push('price: the offer carries an operator fee');
  const deliverBy = timeOf(offer.deadlines?.deliverBy);
  const maxSec = Math.min(rules.maxDeliverSec, task.maxDeliverSec ?? Infinity);
  if (!Number.isFinite(deliverBy)) out.push('deadline: the delivery deadline is not an RFC 3339 time');
  else {
    if (deliverBy - nowSec > maxSec) out.push(`deadline: delivery is due in ${Math.round(deliverBy - nowSec)} s, past the ${maxSec} s the rules allow`);
    if (limits.deliverBy !== undefined && deliverBy > limits.deliverBy) out.push(`deadline: delivery is due at ${new Date(deliverBy * 1000).toISOString()}, after the job's deadline ${new Date(limits.deliverBy * 1000).toISOString()}`);
  }
  if (task.expect.maxSubmissions !== undefined && offer.deadlines?.maxSubmissions !== task.expect.maxSubmissions) out.push(`submissions: the offer allows ${offer.deadlines?.maxSubmissions} deliveries, not ${task.expect.maxSubmissions}`);
  for (const [field, name] of [['offerExpiresAt', 'the offer'], ['fundBy', 'the funding window']] as const) {
    const raw = offer.deadlines?.[field];
    const at = timeOf(raw);
    if (raw !== undefined && raw !== null && !Number.isFinite(at)) out.push(`window: ${field} is not an RFC 3339 time`);
    if (Number.isFinite(at) && at <= nowSec) out.push(`window: ${name} lapsed at ${new Date(at * 1000).toISOString()}`);
  }
  const lapse = offerLapse(offer);
  if (rules.minOfferWindowSec !== undefined && lapse !== undefined && lapse > nowSec && lapse - nowSec < rules.minOfferWindowSec) out.push(`window: the offer lapses in ${Math.round(lapse - nowSec)} s, under the ${rules.minOfferWindowSec} s the rules ask for`);
  if (vaultAllows === false) out.push('vault: the vault refuses this hold in its dry run');
  return out;
}

export interface Late {
  deliverBy: string;
  deadline: string;
  lateSec: number;
}

export function lateBy(offer: Offer, limits: Limits): Late | undefined {
  const at = timeOf(offer.deadlines?.deliverBy);
  if (!Number.isFinite(at) || limits.deliverBy === undefined || at <= limits.deliverBy) return undefined;
  return { deliverBy: new Date(at * 1000).toISOString(), deadline: new Date(limits.deliverBy * 1000).toISOString(), lateSec: Math.ceil(at - limits.deliverBy) };
}

export const onlyLate = (refusals: string[], offer: Offer, limits: Limits): Late | undefined => (refusals.length === 1 ? lateBy(offer, limits) : undefined);

const span = (s: number) => (s < 120 ? `${s} s` : s < 7200 ? `${Math.ceil(s / 60)} min` : `${Math.ceil(s / 3600)} h`);

export function lateText(l: Late): string {
  const at = l.deliverBy.slice(0, 19).replace('T', ' ');
  const clock = at.slice(0, 10) === l.deadline.slice(0, 10) ? at.slice(11) : at;
  return `the seller delivers by ${clock} UTC, ${span(l.lateSec)} after your deadline; ask again with more time`;
}

export function offerLapse(offer: Offer): number | undefined {
  const at = ['offerExpiresAt', 'fundBy'].map((f) => timeOf(offer.deadlines?.[f])).filter((x) => Number.isFinite(x));
  return at.length ? Math.min(...at) : undefined;
}

const EXACT = ' (the task takes only its own checks)';
export const exactRefusals = (task: Task, offer: Offer, values: Record<string, J>): string[] => (task.expect.exact ? templateMatches(task, offer, values).map((x) => `${x}${EXACT}`) : []);

export function templateMatches(task: Task, offer: Offer, values: Record<string, J>): string[] {
  const out: string[] = [];
  const want = fill(task.expect, values);
  const theirs: J[] = Array.isArray(offer.checks) ? offer.checks : [];
  const group = (cs: J[], id: unknown) => cs.filter((x) => x?.id === id).map((x) => jcs(x ?? null)).sort();
  for (const id of [...new Set((want.checks as J[]).map((c) => c.id))]) {
    if (jcs(group(want.checks, id)) !== jcs(group(theirs, id))) out.push(`template: the check ${id} differs from the task's`);
  }
  if (theirs.length !== want.checks.length) out.push(`template: the offer has ${theirs.length} checks, the task ${want.checks.length}`);
  if (want.deliverable !== undefined && !same(offer.deliverable, want.deliverable)) out.push("template: the deliverable differs from the task's");
  const criteria = offer.rubric?.criteria;
  const judged = criteria !== undefined && criteria !== null && !(Array.isArray(criteria) && criteria.length === 0);
  if (want.rubric !== undefined ? !same(offer.rubric, want.rubric) : judged) out.push("template: the judged criteria differ from the task's");
  if (offer.sealedChecks === undefined) out.push('template: the offer does not show whether it carries sealed checks');
  else if (offer.sealedChecks !== null) out.push(`template: the offer carries ${Number.isSafeInteger(offer.sealedChecks?.count) ? `${offer.sealedChecks.count} ` : ''}sealed checks the task does not expect`);
  return out;
}

export function policyRefusals(rules: Rules, task: Task): string[] {
  const vendor = rules.vendors.find((v) => v.id === task.vendor);
  if (!vendor) return [`vendor: the rules no longer list ${task.vendor}`];
  return [...(vendor.policy === 'refuse' ? [`vendor: the rules refuse every purchase from ${vendor.id}`] : []), ...(task.policy === 'refuse' ? [`task: the rules refuse the task ${task.id}`] : [])];
}

export type Label = 'routine' | 'unusual' | 'refuse';

export interface Decision {
  action: Policy;
  why: string[];
}

export function decide(rules: Rules, task: Task, offer: Offer, o: { refusals: string[]; template: string[]; label: Label; labelTask: string | null; ask: boolean; askWhy?: string }): Decision {
  const vendor = rules.vendors.find((v) => v.id === task.vendor)!;
  if (o.refusals.length) return { action: 'refuse', why: o.refusals };
  if (task.expect.exact && o.template.length) return { action: 'refuse', why: o.template.map((x) => `${x}${EXACT}`) };
  const policy = policyRefusals(rules, task);
  if (policy.length) return { action: 'refuse', why: policy.slice(0, 1) };
  if (o.label === 'refuse') return { action: 'refuse', why: ['classifier: the classifier refused the job'] };
  const why: string[] = [];
  if (o.ask) why.push(o.askWhy ?? 'owner: this run asks before every funding');
  if (vendor.policy === 'ask') why.push(`vendor: the rules ask before buying from ${vendor.id}`);
  if (task.policy === 'ask') why.push(`task: the rules ask before buying ${task.id}`);
  if (BigInt(offer.fees.total.amount) > BigInt(task.autoLimit)) why.push(`price: ${offer.fees.total.amount} base units is above the auto limit of ${task.autoLimit}`);
  if (o.label !== 'routine') why.push('classifier: the classifier did not label the job routine');
  if (o.labelTask !== task.id) why.push(`classifier: the classifier matched ${o.labelTask ?? 'no task'}, not ${task.id}`);
  why.push(...o.template);
  return why.length ? { action: 'ask', why } : { action: 'auto', why: [] };
}

const UNITS: Record<string, number> = { minute: 60, minutes: 60, hour: 3600, hours: 3600, day: 86400, days: 86400 };
const BUDGET = /\b(?:under|below|at most|max(?:imum)?|up to|for|budget(?: of)?)\s+(\d{1,12})(?:\.(\d{1,6}))?\s*t?usdc\b(?!\s*(?:per|each|a|an|every|x|times)\b|\s*\/)/gi;
const AMOUNT_TEXT = /(?:\$\s*\d|€\s*\d|\b\d[\d,]*(?:\.\d+)?\s*(?:t?usdc|usd|dollars?|eur|euros?|cents?|tokens?)\b)/gi;
const TIMES: Array<[RegExp, (m: RegExpExecArray, nowSec: number) => number | undefined]> = [
  [/\bby tomorrow\b(?!\s+(?:at|morning|noon|evening|night))/gi, (_m, now) => { const d = new Date(now * 1000); return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 2) / 1000 - 1; }],
  [/\bwithin\s+(\d{1,4})\s+(minutes?|hours?|days?)\b/gi, (m, now) => now + Number(m[1]) * UNITS[m[2]!.toLowerCase()]!],
  [/\bby\s+([01]?\d|2[0-3]):([0-5]\d)\s*UTC(?:\s+(today|tomorrow))?\b/gi, (m, now) => { const d = new Date(now * 1000); return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + (m[3]?.toLowerCase() === 'tomorrow' ? 1 : 0), Number(m[1]), Number(m[2])) / 1000; }],
  [/\b(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?Z)\b/g, (m) => { const t = Date.parse(m[1]!) / 1000; return Number.isFinite(t) ? t : undefined; }],
];
const TIMELIKE = /\b(?:\d{1,2}:\d{2}|\d{4}-\d{2}-\d{2}|mon(?:day)?|tue(?:s(?:day)?)?|wed(?:nesday)?|thu(?:rs(?:day)?)?|fri(?:day)?|sat(?:urday)?|sun(?:day)?|tonight|today|tomorrow|end of (?:the )?(?:day|week|month)|eod|eow|next week|asap|noon|midnight|\d+\s*(?:minutes?|hours?|days?|weeks?|months?))\b/gi;

export function jobLimits(job: string, nowSec: number): { budget?: bigint; deliverBy?: number } {
  const out: { budget?: bigint; deliverBy?: number } = {};
  for (const m of job.matchAll(BUDGET)) {
    const b = BigInt(m[1]!) * 1_000_000n + BigInt((m[2] ?? '').padEnd(6, '0') || '0');
    if (out.budget === undefined || b < out.budget) out.budget = b;
  }
  for (const [re, at] of TIMES) for (const m of job.matchAll(re)) {
    const t = at(m, nowSec);
    if (t !== undefined && (out.deliverBy === undefined || t < out.deliverBy)) out.deliverBy = t;
  }
  return out;
}

export function unreadDetails(job: string, nowSec: number): string[] {
  const out: string[] = [];
  const amounts = [...job.matchAll(AMOUNT_TEXT)].length;
  const read = [...job.matchAll(BUDGET)].length;
  if (amounts > read) out.push('the request names an amount the runner cannot read as one budget');
  let rest = job;
  for (const [re, at] of TIMES) rest = rest.replace(re, (...args) => (at(args.slice(0, -2) as unknown as RegExpExecArray, nowSec) === undefined ? args[0] : ' '));
  if (TIMELIKE.test(rest)) out.push('the request names a time the runner cannot read');
  TIMELIKE.lastIndex = 0;
  return out;
}
