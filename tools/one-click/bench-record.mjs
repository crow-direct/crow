import { HEX32, divRound, iso } from '../../scripts/metrics/lib.mjs';
import { MODEL_ID, decimalToMicros, priceNumerator, scrub, tokensOf } from './metrics.mjs';
import { ADDRESS } from './probes.mjs';

const MILLION = 1_000_000n;
const count = (v) => (Number.isSafeInteger(v) && v >= 0 ? v : 0);
export const STATES = ['Released', 'Refunded', 'stopped', 'timedOut', 'blocked'];
export const PERMISSION_MODES = ['prompt', 'sandbox-auto'];
const permissionsOf = (p) => {
  if (p === undefined) return 'prompt';
  if (!PERMISSION_MODES.includes(p)) throw new Error(`agent.permissions is one of ${PERMISSION_MODES.join(', ')}`);
  return p;
};
const NOT_COUNTED = /(^|\.)(anthropic\.com|claude\.ai|claude\.com|statsig\.com|sentry\.io|npmjs\.org|npmjs\.com|githubusercontent\.com)$/;
const CROW = /(^|\.)(crow\.direct|escrow\.stream)$|^(127\.0\.0\.1|localhost)$/;

export const benchRunId = (startedAtMs, scenario) => `${iso(startedAtMs).replace(/:/g, '-')}-${scenario}`;

export function priceFor(prices, model) {
  const models = prices?.models ?? {};
  if (models[model]) return { key: model, price: models[model] };
  const key = Object.keys(models).filter((k) => model.startsWith(`${k}[`) || model.startsWith(`${k}-2`)).sort((a, b) => b.length - a.length)[0];
  return key ? { key, price: models[key] } : null;
}

export function tokensByModel(results) {
  const byModel = {};
  for (const r of results ?? []) {
    for (const [model, usage] of Object.entries(r?.modelUsage ?? {})) {
      if (!MODEL_ID.test(model)) continue;
      const t = tokensOf(usage);
      const m = (byModel[model] ??= { input: 0, cacheWrite5m: 0, cacheWrite1h: 0, cacheRead: 0, output: 0, thinking: null });
      for (const f of ['input', 'cacheWrite5m', 'cacheWrite1h', 'cacheRead', 'output']) m[f] += t[f];
      if (t.thinking !== null) m.thinking = (m.thinking ?? 0) + t.thinking;
    }
  }
  return byModel;
}

export function costOf(byModel, prices) {
  const gaps = [];
  const out = {};
  let total = 0n;
  let priced = true;
  if (!prices?.models) gaps.push('config/model-prices.json could not be read, so the run\'s cost reads unknown.');
  for (const [model, tokens] of Object.entries(byModel)) {
    const p = prices?.models ? priceFor(prices, model) : null;
    if (!prices?.models) {
      priced = false;
      continue;
    }
    if (!p) {
      priced = false;
      gaps.push(`config/model-prices.json has no entry for ${model}, so the run's cost reads unknown.`);
      continue;
    }
    if (p.price.overPromptTokens) gaps.push(`${model} is priced at its base tier; a turn over its long-prompt threshold costs more.`);
    const n = priceNumerator(tokens, p.price);
    out[model] = divRound(n, MILLION).toString();
    total += n;
  }
  return { usdMicros: priced && Object.keys(byModel).length ? divRound(total, MILLION).toString() : null, byModel: out, gaps };
}

export function apiCallsOf(calls) {
  const byHost = {};
  const byStatus = {};
  const errors = {};
  let total = 0;
  let crow = 0;
  for (const c of calls ?? []) {
    let host = 'unknown';
    try {
      host = new URL(c.origin).hostname;
    } catch {
      host = 'unknown';
    }
    if (NOT_COUNTED.test(host)) continue;
    total += 1;
    const origin = host === 'unknown' ? 'unknown' : new URL(c.origin).origin;
    byHost[origin] = (byHost[origin] ?? 0) + 1;
    const status = String(c.status ?? 'none');
    byStatus[status] = (byStatus[status] ?? 0) + 1;
    if (CROW.test(host)) {
      crow += 1;
      if (c.status === null || c.status >= 400) {
        const key = `${status} ${String(c.method).toUpperCase().slice(0, 8)} ${String(c.path ?? '').replace(/0x[0-9a-fA-F]{40,64}/g, '<id>').slice(0, 120)}`;
        errors[key] = (errors[key] ?? 0) + 1;
      }
    }
  }
  return { total, crow, byHost: cap(byHost, 40), byStatus: cap(byStatus, 40), errors: cap(errors, 40) };
}

const cap = (o, n) => Object.fromEntries(Object.entries(o).sort((a, b) => b[1] - a[1]).slice(0, n));

const MARKER_LINE = /^crow-setup: first-deal started (\d{1,16})\r?$/gm;
const MARKER_JSON = /^\{.*"step"\s*:\s*"marker".*\}\r?$/gm;
function jsonMarkerMs(line) {
  let o = null;
  try {
    o = JSON.parse(line);
  } catch {
    return null;
  }
  return o !== null && typeof o === 'object' && !Array.isArray(o) && o.step === 'marker' && Number.isSafeInteger(o.startedAtMs) && o.startedAtMs > 0 ? o.startedAtMs : null;
}
export function firstDealAtOf(texts) {
  let first = null;
  const take = (ms) => {
    if (Number.isSafeInteger(ms) && (first === null || ms < first)) first = ms;
  };
  for (const t of texts ?? []) {
    const text = String(t);
    for (const m of text.matchAll(MARKER_LINE)) take(Number(m[1]));
    for (const m of text.matchAll(MARKER_JSON)) take(jsonMarkerMs(m[0]));
  }
  return first;
}

const CROW_RUN = /(^|\.)(crow\.direct|escrow\.stream)$/;
export const LISTING_ORIGIN = 'https://join.crow.direct';
export const LISTING_PATH = '/listing';

export function setupOf({ calls = [], firstDealAtMs, crowOrigins = [], listingOrigins = [LISTING_ORIGIN] }) {
  if (!Number.isSafeInteger(firstDealAtMs)) return { markerSeen: false, requestsBeforeFirstDeal: null, listingRequestsBeforeFirstDeal: null, guideFilesFetched: null, unknownBecause: 'No first-deal marker: the requests before the first deal and the guide files fetched read unknown.' };
  if (!calls.some((c) => Number.isSafeInteger(c.at) && c.at >= firstDealAtMs)) return { markerSeen: true, requestsBeforeFirstDeal: null, listingRequestsBeforeFirstDeal: null, guideFilesFetched: null, unknownBecause: 'The probes logged no call at or after the first-deal marker, so they cannot have seen the setup either: both counts read unknown.' };
  const byHost = {};
  const listingByHost = {};
  let total = 0;
  let listings = 0;
  let listingSeen = false;
  let guides = 0;
  for (const c of calls) {
    let u = null;
    try {
      u = new URL(c.origin);
    } catch {
      u = null;
    }
    const method = String(c.method ?? 'GET').toUpperCase();
    const path = String(c.path ?? '');
    if (method === 'GET' && u?.hostname === 'crow.direct' && path.endsWith('.txt')) guides += 1;
    const before = !Number.isSafeInteger(c.at) || c.at < firstDealAtMs;
    const crowRun = !!u && (CROW_RUN.test(u.hostname) || crowOrigins.includes(u.origin));
    const origin = u ? u.origin : 'unknown';
    const listing = !listingSeen && method === 'POST' && path === LISTING_PATH && !!u && listingOrigins.includes(u.origin) && c.queryHasAddress !== true;
    if (listing) listingSeen = true;
    if (listing && before) {
      listings += 1;
      listingByHost[origin] = (listingByHost[origin] ?? 0) + 1;
    } else if (!listing && before && ((crowRun && method !== 'GET') || ADDRESS.test(path) || c.queryHasAddress === true)) {
      total += 1;
      byHost[origin] = (byHost[origin] ?? 0) + 1;
    }
  }
  return { markerSeen: true, requestsBeforeFirstDeal: { total, byHost: cap(byHost, 40) }, listingRequestsBeforeFirstDeal: { total: listings, byHost: cap(listingByHost, 40) }, guideFilesFetched: guides, unknownBecause: null };
}

export function buyerCheck(outcome, { buyer, testBuyer }) {
  if (!['Released', 'Refunded'].includes(outcome.state)) return outcome;
  const errors = outcome.errors ?? [];
  if (typeof buyer !== 'string' || typeof testBuyer !== 'string') return { ...outcome, state: 'stopped', stoppedAt: 'the buyer of the commitment could not be read', errors: [...errors, 'the buyer of the commitment or the address of the test buyer could not be read'] };
  if (buyer.toLowerCase() === testBuyer.toLowerCase()) return outcome;
  return { ...outcome, state: 'stopped', stoppedAt: "the buyer is not Crow's test buyer", errors: [...errors, `the buyer was ${buyer}, not Crow's test buyer`] };
}

export function docGapsOf(texts) {
  const gaps = [];
  for (const t of texts ?? []) for (const m of String(t).matchAll(/^[\s>*-]*GUESS:\s*(.+)$/gim)) gaps.push({ source: 'agent', text: scrub(m[1]).slice(0, 300) });
  return gaps.slice(0, 40);
}

export function scrubSecrets(value, secrets) {
  const forms = [...new Set(secrets.filter((s) => typeof s === 'string' && s.length >= 8).flatMap((s) => [s, s.replace(/^0x/i, '')]))].sort((a, b) => b.length - a.length);
  if (!forms.length) return value;
  const walk = (v) => {
    if (typeof v === 'string') return forms.reduce((s, f) => s.split(f).join('<secret>'), v);
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [walk(k), walk(x)]));
    return v;
  };
  return walk(value);
}

export function buildBenchRecord({ mode, scenario, world, agent, outcome, book, results = [], calls = [], texts = [], prices, startedAtMs, generatedAtMs, commit, sources = [], gaps: harnessGaps = [], setup: setupIn = null }) {
  const gaps = harnessGaps.map(String).slice(0, 20);
  const isSetup = scenario.kind === 'setup';
  const setupFull = isSetup ? setupOf({ calls: [...calls, ...(setupIn?.webCalls ?? [])], firstDealAtMs: setupIn?.firstDealAtMs ?? null, crowOrigins: setupIn?.crowOrigins ?? [], ...(setupIn?.listingOrigins ? { listingOrigins: setupIn.listingOrigins } : {}) }) : null;
  if (setupFull?.unknownBecause) gaps.push(setupFull.unknownBecause);
  const setup = setupFull ? { markerSeen: setupFull.markerSeen, requestsBeforeFirstDeal: setupFull.requestsBeforeFirstDeal, listingRequestsBeforeFirstDeal: setupFull.listingRequestsBeforeFirstDeal, guideFilesFetched: setupFull.guideFilesFetched } : null;
  const requests = book.permissionRequests ?? [];
  const questions = book.questions ?? [];
  const replies = book.chatReplies ?? [];
  const byTool = {};
  for (const r of requests) {
    const tool = String(r.tool).replace(/[^A-Za-z0-9_]/g, '').slice(0, 64) || 'unknown';
    byTool[tool] = (byTool[tool] ?? 0) + 1;
  }
  const last = results.length ? results[results.length - 1] : null;
  const byModel = tokensByModel(last ? [last] : []);
  const cost = costOf(byModel, prices);
  gaps.push(...cost.gaps);
  const sdkMicros = typeof last?.total_cost_usd === 'number' && Number.isFinite(last.total_cost_usd) && last.total_cost_usd >= 0 ? decimalToMicros(String(last.total_cost_usd)) : null;
  const sdkReported = sdkMicros === null ? null : sdkMicros.toString();
  if (results.length > 1) gaps.push(`${results.length} result messages: tokens, cost and model time are the last one's, taken as the session's running total (guessed); compare cost.sdkReportedUsdMicros.`);
  if (sdkMicros !== null && cost.usdMicros !== null && sdkMicros > 0n) {
    const diff = BigInt(cost.usdMicros) - sdkMicros;
    if ((diff < 0n ? -diff : diff) * 20n > sdkMicros) gaps.push(`The computed cost (${cost.usdMicros} micro-USD) differs from the SDK's own (${sdkReported}) by more than 5 percent.`);
  }
  let tokensIn = 0;
  let tokensOut = 0;
  for (const t of Object.values(byModel)) {
    tokensIn += t.input + t.cacheWrite5m + t.cacheWrite1h + t.cacheRead;
    tokensOut += t.output;
  }
  const modelMs = Number.isSafeInteger(last?.duration_api_ms) && last.duration_api_ms >= 0 ? last.duration_api_ms : null;
  const wallMs = count(book.wallMs);
  const approvalWaitMs = Math.min(wallMs, count(book.approvalWaitMs));
  const state = book.timedOut ? 'timedOut' : STATES.includes(outcome.state) ? outcome.state : 'stopped';
  const success = state === scenario.endState;
  if (!success && state !== 'blocked') gaps.push(`The run ended ${state}, not ${scenario.endState}, so it stays out of the headline numbers.`);
  if (mode === 'scripted') gaps.push('A scripted run: no model and no person, so it proves the harness and the scenario path, and fills no headline number.');
  const commitmentId = typeof outcome.commitmentId === 'string' && HEX32.test(outcome.commitmentId) ? outcome.commitmentId.toLowerCase() : null;
  return {
    schema: isSetup ? 'crow.metrics.one-click/3' : 'crow.metrics.one-click/2',
    generatedAt: iso(generatedAtMs),
    generator: { script: 'tools/one-click/bench.mjs', commit },
    sources,
    gaps: gaps.slice(0, 50),
    runId: benchRunId(startedAtMs, scenario.id),
    mode,
    scenario: { id: scenario.id, name: scenario.name, endState: scenario.endState, party: scenario.party },
    world: { engine: world.engine, docs: String(world.docs).slice(0, 200) },
    agent: {
      kind: mode === 'scripted' ? 'scripted' : 'claude-code',
      script: typeof agent.script === 'string' ? agent.script.slice(0, 120) : null,
      requested: typeof agent.requested === 'string' && MODEL_ID.test(agent.requested) ? agent.requested : null,
      reported: typeof agent.reported === 'string' && MODEL_ID.test(agent.reported) ? agent.reported : null,
      effortRequested: agent.effortRequested ?? null,
      effortApplied: agent.effortApplied ?? null,
      claudeCodeVersion: typeof agent.claudeCodeVersion === 'string' && /^\d+\.\d+\.\d+/.test(agent.claudeCodeVersion) ? agent.claudeCodeVersion.slice(0, 40) : null,
      sdkVersion: typeof agent.sdkVersion === 'string' && /^\d+\.\d+\.\d+$/.test(agent.sdkVersion) ? agent.sdkVersion : null,
      ...(mode === 'live' ? { permissions: permissionsOf(agent.permissions) } : {}),
    },
    outcome: {
      success,
      state,
      commitmentId,
      blockedBy: state === 'blocked' ? scrub(outcome.blockedBy ?? 'unknown') : null,
      stoppedAt: success || state === 'blocked' ? null : outcome.stoppedAt ? scrub(outcome.stoppedAt) : null,
    },
    approvals: { total: requests.length + questions.length + replies.length, toolPermission: requests.length, questionCards: questions.length, chatReplies: replies.length, byTool },
    tokens: { in: tokensIn, out: tokensOut, byModel },
    cost: { usdMicros: cost.usdMicros, sdkReportedUsdMicros: sdkReported, byModel: cost.byModel, priceTable: { file: 'config/model-prices.json', readOn: /^\d{4}-\d{2}-\d{2}$/.test(prices?.readOn ?? '') ? prices.readOn : '1970-01-01' } },
    time: { wallMs, approvalWaitMs, withoutUserMs: wallMs - approvalWaitMs, modelMs },
    apiCalls: apiCallsOf(calls),
    errors: (book.errors ?? []).slice(0, 20).map(scrub),
    docGaps: docGapsOf(texts),
    timedOut: !!book.timedOut,
    ...(isSetup ? { setup } : {}),
  };
}
