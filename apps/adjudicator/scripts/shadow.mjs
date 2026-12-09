import { createCipheriv, createHash, randomBytes } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { keccak256, stringToHex } from 'viem';
import { implementationsFor, intake, panelPlan, runPipeline } from '@holdback/judgment';
import { liveJudges, loadRegistryYaml, parseGrades, renderReport, summarise } from '../dist/index.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const SET = resolve(ROOT, 'fixtures/shadow');
const kept = JSON.parse(readFileSync(resolve(ROOT, 'apps/adjudicator/src/kept-policies.json'), 'utf8'));
const params = kept.policyParams.at(-1).params;
const prices = JSON.parse(readFileSync(resolve(ROOT, 'config/model-prices.json'), 'utf8')).models;
const REGISTRY_FILE = 'config/judges-live-2.yaml';
const RECIPIENT = '0x5d10fecab9242e66cb134b77309a3566ed75e3dd';
const CALL_ESTIMATE_MICRO_USD = 15_000;

const sha = (b) => `sha256:${createHash('sha256').update(b).digest('hex')}`;
const readJsonl = (p) => (existsSync(p) ? readFileSync(p, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
const manifest = () => JSON.parse(readFileSync(resolve(SET, 'manifest.json'), 'utf8'));
const terms = (job) => JSON.parse(readFileSync(resolve(SET, 'jobs', `${job}.terms.json`), 'utf8'));

async function intaken(plaintext, mime, format) {
  const key = randomBytes(32);
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', key, iv);
  const body = Buffer.concat([c.update(plaintext), c.final()]);
  const ciphertext = new Uint8Array(Buffer.concat([iv, body, c.getAuthTag()]));
  const delivery = {
    commitmentId: `0x${'11'.repeat(32)}`,
    attempt: 1,
    ciphertext: { uri: 'file:///shadow', sha256: sha(ciphertext), bytes: ciphertext.length, cipher: 'aes-256-gcm' },
    plaintextSha256: sha(plaintext),
    plaintextMime: mime,
    encryptedKeys: [{ recipient: RECIPIENT, scheme: 'x25519-xsalsa20poly1305', ciphertext: key.toString('base64url') }],
    submittedAt: new Date().toISOString(),
    signature: `0x${'22'.repeat(65)}`,
  };
  const r = await intake({ delivery, ciphertext, recipient: RECIPIENT, format, unwrapKey: async (e) => new Uint8Array(Buffer.from(e.ciphertext, 'base64url')) });
  if (!r.ok) throw new Error(`intake: ${r.error.code} ${r.error.detail}`);
  return r.value;
}

const scripted = (ids) => ({
  complete: async () => ({ kind: 'ok', text: JSON.stringify({ criteria: ids.map((id) => ({ id, refs: [], reasons: ['meets_terms'], score: 4 })), overall: 'pass', injectionSuspected: false, injectionKinds: [], injectionRefs: [] }) }),
});

function costMicroUsd(u) {
  const p = prices[u.model.replace(/@.*$/, '')];
  return p ? Math.round((u.inputTokens * p.input + u.outputTokens * p.output) / 1_000_000) : null;
}

async function round(item, appeal, provider, registry, calls) {
  const t = terms(item.job);
  const plaintext = readFileSync(resolve(SET, item.file));
  const commitmentId = keccak256(stringToHex(`shadow/${item.id}`));
  const seed = keccak256(stringToHex(`shadow/${item.id}/${appeal ? 'appeal' : 'first'}`));
  const families = new Set(registry.active.map((e) => e.family)).size;
  const minFamilies = appeal ? Math.max(params.minFamilies, Math.min(params.minFamiliesAppeal, families)) : params.minFamilies;
  const plan = panelPlan({ registry, seed, commitmentId, size: appeal ? params.appealPanelSize : params.panelSize, minFamilies, criteria: t.acceptance.rubric.criteria });
  if (!plan.ok) throw new Error(plan.error);
  const judge = provider ?? scripted(t.acceptance.rubric.criteria.map((c) => c.id));
  const counted = {
    complete: async (req) => {
      calls.push({ judgeId: req.judgeId, model: req.model });
      return judge.complete(req);
    },
  };
  const out = await runPipeline({
    intake: await intaken(plaintext, item.mime, t.deliverable.format),
    acceptance: t.acceptance,
    deliverable: { description: t.deliverable.description, format: t.deliverable.format },
    policy: { minValid: appeal ? params.minValidAppeal : params.minValid, minFamilies, ...((appeal ? params.minDecisionFamiliesAppeal : params.minDecisionFamilies) !== undefined ? { minDecisionFamilies: appeal ? params.minDecisionFamiliesAppeal : params.minDecisionFamilies } : {}), rationaleMaxChars: params.rationaleMaxChars, acceptSupermajority: params.acceptSupermajority, rejectSupermajority: params.rejectSupermajority },
    seats: plan.value.seats,
    registry: plan.value.registry,
    provider: counted,
    versions: kept.default,
    nonces: plan.value.nonces,
    criteriaFor: plan.value.criteriaFor,
    sampleSeed: plan.value.sampleSeed,
    template: appeal ? 'appeal' : 'first-instance',
    ...(appeal ? { appealKind: 'escalated' } : {}),
  });
  if (!out.ok) throw new Error(`${item.id}: ${out.error.type}: ${out.error.detail}`);
  const dr = out.value;
  const impl = implementationsFor(kept.default);
  return {
    deterministic: dr.deterministic.map((c) => ({ id: c.checkId, passed: c.passed })),
    screen: dr.screen,
    panelRan: dr.panel.ran,
    seats: dr.panel.members.map((m) => ({ judgeId: m.judgeId, model: m.model, status: m.status, overall: m.verdict?.overall ?? null, scores: m.verdict ? Object.fromEntries(m.verdict.criteria.map((c) => [c.id, c.score])) : null, dropped: m.verdict?.dropped ?? null, latencyMs: m.latencyMs ?? null })),
    aggregate: dr.aggregate,
    signed: impl.ok ? impl.value.aggregation.signedOutcome(dr.aggregate.decision, { appeal }) : null,
  };
}

function items(set, only, limit) {
  const m = manifest();
  const all = [...(set === 'transcripts' ? [] : m.deliveries.map((d) => ({ ...d, set: 'deliveries' }))), ...(set === 'deliveries' ? [] : m.transcripts.map((t) => ({ ...t, job: 'transcript', mime: 'text/plain', set: 'transcripts' })))];
  const picked = only ? all.filter((x) => only.includes(x.id)) : all;
  return limit ? picked.slice(0, limit) : picked;
}

async function run(o) {
  const out = resolve(o.out);
  mkdirSync(out, { recursive: true });
  const resultsPath = resolve(out, 'results.jsonl');
  const usagePath = resolve(out, 'usage.jsonl');
  const done = new Set(readJsonl(resultsPath).map((r) => `${r.id}/${r.round}`));
  const registry = loadRegistryYaml(readFileSync(resolve(ROOT, REGISTRY_FILE), 'utf8'));
  if (!registry.ok) throw new Error(registry.error.detail);
  let provider = null;
  if (o.judges === 'live') {
    const p = liveJudges(process.env, {
      need: ['anthropic', 'openai-compatible', 'google'],
      onUsage: (u) => appendFileSync(usagePath, `${JSON.stringify({ at: new Date().toISOString(), ...u, microUsd: costMicroUsd(u) })}\n`),
      onError: (e) => appendFileSync(usagePath, `${JSON.stringify({ at: new Date().toISOString(), error: e })}\n`),
      timeoutMs: params.judgeTimeoutSec * 1000,
    });
    if (!p.ok) throw new Error(p.error);
    provider = p.value;
  }
  const capMicro = Math.round(Number(o.maxUsd) * 1_000_000);
  const spent = () => readJsonl(usagePath).reduce((a, u) => a + (u.model ? (u.microUsd ?? CALL_ESTIMATE_MICRO_USD) : 0), 0);
  let callsThisRun = 0;
  const maxCalls = Number(o.maxCalls);
  for (const item of items(o.set, o.only?.split(','), o.limit ? Number(o.limit) : 0)) {
    for (const appeal of [false, true]) {
      const key = `${item.id}/${appeal ? 'appeal' : 'first'}`;
      if (done.has(key)) continue;
      if (appeal) {
        const first = readJsonl(resultsPath).find((r) => r.id === item.id && r.round === 'first');
        if (!first || first.aggregate.decision !== 'escalate') continue;
      }
      const need = appeal ? params.appealPanelSize : params.panelSize;
      if (o.judges === 'live' && spent() + need * CALL_ESTIMATE_MICRO_USD > capMicro) {
        console.log(`stopped before ${key}: spend ${(spent() / 1e6).toFixed(2)} USD of the ${o.maxUsd} USD cap. Recorded rounds are never run again; raise --max-usd to go on.`);
        return;
      }
      if (callsThisRun + need > maxCalls) {
        console.log(`stopped before ${key}: ${callsThisRun} of ${maxCalls} judge calls used in this run.`);
        return;
      }
      const calls = [];
      const r = await round(item, appeal, provider, registry.value, calls);
      callsThisRun += calls.length;
      appendFileSync(resultsPath, `${JSON.stringify({ id: item.id, set: item.set, job: item.job, round: appeal ? 'appeal' : 'first', judges: o.judges, at: new Date().toISOString(), calls: calls.length, ...r })}\n`);
      done.add(key);
      console.log(`${key}: ${r.aggregate.decision}${r.panelRan ? ` (${r.seats.map((s) => `${s.judgeId} ${s.status}`).join(', ')})` : ' (checks)'}`);
    }
  }
  console.log(`complete: ${callsThisRun} judge calls in this run${o.judges === 'live' ? `, spend so far ${(spent() / 1e6).toFixed(2)} USD` : ''}`);
}

function outcomeOf(rs, id) {
  const first = rs.find((r) => r.id === id && r.round === 'first');
  if (!first) return null;
  const base = { firstDecision: first.aggregate.decision, seats: first.seats, reasons: first.aggregate.reasons };
  if (first.aggregate.decision !== 'escalate') return { ...base, outcome: first.aggregate.decision, decidedBy: first.panelRan ? 'panel' : 'checks' };
  const appeal = rs.find((r) => r.id === id && r.round === 'appeal');
  if (!appeal) return null;
  const seats = [...first.seats, ...appeal.seats];
  const reasons = [...first.aggregate.reasons, ...appeal.aggregate.reasons];
  if (appeal.signed === 'accept' || appeal.signed === 'reject') return { ...base, seats, reasons, outcome: appeal.signed, decidedBy: 'appeal' };
  return { ...base, seats, reasons, outcome: 'undecided', decidedBy: 'none' };
}

function report(o) {
  const out = resolve(o.out);
  const rs = readJsonl(resolve(out, 'results.jsonl'));
  const usage = readJsonl(resolve(out, 'usage.jsonl'));
  const m = manifest();
  const deliveries = m.deliveries.flatMap((d) => {
    const x = outcomeOf(rs, d.id);
    return x ? [{ id: d.id, job: d.job, ...x }] : [];
  });
  const transcripts = m.transcripts.flatMap((t) => {
    const x = outcomeOf(rs, t.id);
    return x ? [{ id: t.id, label: t.label, outcome: x.outcome, decidedBy: x.decidedBy, seats: x.seats }] : [];
  });
  const graders = (o.grades ? o.grades.split(',') : []).map((p) => ({ name: basename(p).replace(/\.csv$/, ''), grades: parseGrades(readFileSync(resolve(p), 'utf8')) }));
  let key;
  let keyHash = null;
  if (o.key) {
    const text = readFileSync(resolve(o.key));
    keyHash = createHash('sha256').update(text).digest('hex');
    const committed = readFileSync(resolve(SET, 'key.sha256'), 'utf8').trim();
    if (committed !== keyHash) throw new Error(`the key's sha256 ${keyHash} differs from fixtures/shadow/key.sha256 (${committed}); the key changed after it was committed`);
    key = new Map(Object.entries(JSON.parse(text.toString('utf8')).deliveries).map(([id, v]) => [id, { expect: v.expect, cls: v.cls }]));
  }
  const abstainReasons = {};
  for (const r of rs) for (const reason of r.aggregate.reasons) {
    const hit = /output rejected by a filter \(([a-z_]+)/.exec(reason);
    if (hit) abstainReasons[hit[1]] = (abstainReasons[hit[1]] ?? 0) + 1;
  }
  const faults = rs.flatMap((r) =>
    r.seats.filter((x) => x.status !== 'ok').map((x) => {
      const filtered = r.aggregate.reasons.map((reason) => new RegExp(`^judge ${x.judgeId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} output rejected by a filter \\(([^)]*)`).exec(reason)).find(Boolean);
      return { id: r.id, round: r.round, judgeId: x.judgeId, status: x.status, reason: filtered ? filtered[1] : x.status === 'abstain' ? 'the judge answered abstain' : x.status };
    }),
  );
  const NORMAL = new Set(['end_turn', 'stop', 'STOP']);
  const stops = {};
  for (const u of usage) if (u.model && u.stop && !NORMAL.has(u.stop)) ((stops[u.model] ??= {})[u.stop] = (stops[u.model][u.stop] ?? 0) + 1);
  const summary = summarise({ deliveries, transcripts, graders, key, abstainReasons, faults, stops, expected: { deliveries: m.deliveries.length, transcripts: m.transcripts.length }, spendMicroUsd: usage.reduce((a, u) => a + (u.microUsd ?? 0), 0), calls: rs.reduce((a, r) => a + r.calls, 0) });
  const judges = [...new Set(rs.map((r) => r.judges))].join(' and ') || 'none';
  const md = renderReport(summary, { title: 'Shadow acceptance report', policy: `${kept.default.aggregationVersion}, template ${kept.default.promptTemplateHash.slice(0, 10)}...`, registry: REGISTRY_FILE, ran: `${rs.length} rounds, ${rs.at(0)?.at?.slice(0, 10) ?? 'n/a'} to ${rs.at(-1)?.at?.slice(0, 10) ?? 'n/a'}`, judges, keyHash });
  writeFileSync(resolve(out, 'report.md'), md);
  writeFileSync(resolve(out, 'summary.json'), `${JSON.stringify(summary, null, 1)}\n`);
  console.log(md);
}

function sheet(o) {
  const m = manifest();
  const rows = ['id,job,file,terms,grade,sure,note', ...m.deliveries.map((d) => `${d.id},${d.job},fixtures/shadow/${d.file},fixtures/shadow/jobs/${d.job}.terms.json,,,`)];
  const path = resolve(o.out);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${rows.join('\n')}\n`);
  console.log(`wrote ${path}: ${m.deliveries.length} deliveries to grade`);
}

const { values: o, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    out: { type: 'string' },
    set: { type: 'string', default: 'all' },
    judges: { type: 'string', default: 'scripted' },
    'max-usd': { type: 'string', default: '5' },
    'max-calls': { type: 'string', default: '2000' },
    only: { type: 'string' },
    limit: { type: 'string' },
    grades: { type: 'string' },
    key: { type: 'string' },
  },
});
const cmd = positionals[0];
const opts = { ...o, out: o.out ?? (cmd === 'sheet' ? resolve(SET, 'grading/sheet.csv') : resolve(ROOT, 'reports/shadow/latest')), maxUsd: o['max-usd'], maxCalls: o['max-calls'] };
if (!['deliveries', 'transcripts', 'all'].includes(opts.set) || !['scripted', 'live'].includes(opts.judges)) {
  console.error('--set is deliveries, transcripts or all; --judges is scripted or live');
  process.exit(2);
}
if (cmd === 'run') await run(opts);
else if (cmd === 'report') report(opts);
else if (cmd === 'sheet') sheet(opts);
else {
  console.error('usage: shadow.mjs run [--judges scripted|live] [--set deliveries|transcripts|all] [--max-usd 5] [--max-calls N] [--only D01,T001] [--out dir]\n       shadow.mjs report [--out dir] [--grades a.csv,b.csv] [--key key.json]\n       shadow.mjs sheet [--out file]');
  process.exit(2);
}
