// ADR-0050 section 7 (T-633): the same deliveries judged under the live default (pair 2, agg-5) and the coded policy
// (pair 3, agg-6), with the live judges of config/judges-live-2.yaml. Each delivery, policy and round runs once.
// Usage (from the repo root, after tsc -b apps/adjudicator):
//   node --env-file=<.env> apps/adjudicator/scripts/calibrate.mjs run <manifest.json> <out dir>
//   node apps/adjudicator/scripts/calibrate.mjs report <manifest.json> <out dir>
import { createCipheriv, createHash, randomBytes } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { keccak256, stringToHex } from 'viem';
import { parse as parseYaml } from 'yaml';
import { implementationsFor, intake, panelPlan, runPipeline } from '@holdback/judgment';
import { liveJudges, loadRegistryYaml } from '../dist/index.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const CAP = Number(process.env.CALIBRATION_CALLS_PER_DAY ?? 100);
const kept = JSON.parse(readFileSync(resolve(ROOT, 'apps/adjudicator/src/kept-policies.json'), 'utf8'));
const prices = JSON.parse(readFileSync(resolve(ROOT, 'config/model-prices.json'), 'utf8')).models;
const live = JSON.parse(readFileSync(resolve(ROOT, 'apps/adjudicator/src/kept-policies.json'), 'utf8')).policyParams.at(-1).params;
const coded = kept.templatePairs.find((p) => p.since.startsWith('T-616'));
const POLICIES = {
  prose: { ...kept.default },
  coded: { screenVersion: kept.default.screenVersion, promptTemplateHash: coded.promptTemplateHash, appealPromptTemplateHash: coded.appealPromptTemplateHash, aggregationVersion: process.env.CALIBRATION_CODED_AGGREGATION ?? 'agg-6' },
};
const RECIPIENT = '0x5d10fecab9242e66cb134b77309a3566ed75e3dd';

const sha = (b) => `sha256:${createHash('sha256').update(b).digest('hex')}`;
const today = () => new Date().toISOString().slice(0, 10);
const readJsonl = (p) => (existsSync(p) ? readFileSync(p, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);

function loadTerms(path) {
  const text = readFileSync(path, 'utf8');
  const t = path.endsWith('.json') ? JSON.parse(text) : parseYaml(text);
  return { deliverable: t.deliverable, acceptance: t.acceptance };
}

async function intaken(plaintext, mime, format) {
  const key = randomBytes(32);
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', key, iv);
  const body = Buffer.concat([c.update(plaintext), c.final()]);
  const ciphertext = new Uint8Array(Buffer.concat([iv, body, c.getAuthTag()]));
  const delivery = {
    commitmentId: `0x${'11'.repeat(32)}`,
    attempt: 1,
    ciphertext: { uri: 'file:///calibration', sha256: sha(ciphertext), bytes: ciphertext.length, cipher: 'aes-256-gcm' },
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

function costMicroUsd(u) {
  const p = prices[u.model.replace(/@.*$/, '')];
  if (!p) return null;
  return Math.round((u.inputTokens * p.input + u.outputTokens * p.output) / 1_000_000);
}

function seatView(m, raw) {
  const v = m.verdict;
  return {
    judgeId: m.judgeId,
    model: m.model,
    family: m.family,
    status: m.status,
    latencyMs: m.latencyMs ?? null,
    rawChars: raw?.length ?? null,
    recordChars: v ? JSON.stringify(v).length : 0,
    overall: v?.overall ?? null,
    injectionSuspected: v?.injectionSuspected ?? null,
    scores: v ? Object.fromEntries(v.criteria.map((c) => [c.id, c.score])) : null,
    dropped: v?.dropped ?? null,
  };
}

async function round(d, policyName, appeal, provider, registry, calls) {
  const versions = POLICIES[policyName];
  const impl = implementationsFor(versions);
  if (!impl.ok) throw new Error(impl.error);
  const terms = loadTerms(d.terms);
  const plaintext = readFileSync(d.file);
  const commitmentId = keccak256(stringToHex(`calibration/r4/${d.id}`));
  const seed = keccak256(stringToHex(`calibration/r4/${d.id}/${appeal ? 'appeal' : 'first'}`));
  const families = new Set(registry.active.map((e) => e.family)).size;
  const minFamilies = appeal ? Math.max(live.minFamilies, Math.min(live.minFamiliesAppeal, families)) : live.minFamilies;
  const plan = panelPlan({ registry, seed, commitmentId, size: appeal ? live.appealPanelSize : live.panelSize, minFamilies, criteria: terms.acceptance.rubric.criteria });
  if (!plan.ok) throw new Error(plan.error);
  const raw = new Map();
  const counted = {
    complete: async (req) => {
      calls.push({ day: today(), judgeId: req.judgeId, model: req.model });
      const r = await provider.complete(req);
      if (r.kind === 'ok') raw.set(req.judgeId, r.text);
      return r;
    },
  };
  const out = await runPipeline({
    intake: await intaken(plaintext, d.mime, terms.deliverable.format),
    acceptance: terms.acceptance,
    deliverable: { description: terms.deliverable.description, format: terms.deliverable.format },
    policy: { minValid: appeal ? live.minValidAppeal : live.minValid, minFamilies, rationaleMaxChars: live.rationaleMaxChars, acceptSupermajority: live.acceptSupermajority, rejectSupermajority: live.rejectSupermajority },
    seats: plan.value.seats,
    registry: plan.value.registry,
    provider: counted,
    versions,
    nonces: plan.value.nonces,
    criteriaFor: plan.value.criteriaFor,
    sampleSeed: plan.value.sampleSeed,
    template: appeal ? 'appeal' : 'first-instance',
    ...(appeal ? { appealKind: 'escalated' } : {}),
  });
  if (!out.ok) throw new Error(`${out.error.type}: ${out.error.detail}`);
  const dr = out.value;
  return {
    seats: plan.value.seats.length,
    deterministic: dr.deterministic.map((c) => ({ id: c.checkId, passed: c.passed })),
    screenFlagged: dr.screen.flagged,
    panelRan: dr.panel.ran,
    members: dr.panel.members.map((m) => seatView(m, raw.get(m.judgeId))),
    aggregate: dr.aggregate,
    signed: impl.value.aggregation.signedOutcome(dr.aggregate.decision, { appeal }),
    raw: Object.fromEntries(raw),
  };
}

async function run(manifestPath, outDir) {
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  const base = dirname(resolve(manifestPath));
  mkdirSync(outDir, { recursive: true });
  const resultsPath = resolve(outDir, 'results.jsonl');
  const callsPath = resolve(outDir, 'calls.jsonl');
  const usagePath = resolve(outDir, 'usage.jsonl');
  const done = new Set(readJsonl(resultsPath).map((r) => `${r.id}/${r.policy}/${r.round}`));
  const registryText = readFileSync(resolve(ROOT, 'config/judges-live-2.yaml'), 'utf8');
  const registry = loadRegistryYaml(registryText);
  if (!registry.ok) throw new Error(registry.error.detail);
  const usage = (u) => appendFileSync(usagePath, `${JSON.stringify({ day: today(), ...u, microUsd: costMicroUsd(u) })}\n`);
  const failed = (e) => appendFileSync(usagePath, `${JSON.stringify({ day: today(), error: e })}\n`);
  const provider = liveJudges(process.env, { need: ['anthropic', 'openai-compatible', 'google'], onUsage: usage, onError: failed, timeoutMs: live.judgeTimeoutSec * 1000 });
  if (!provider.ok) throw new Error(provider.error);
  const usedToday = () => readJsonl(callsPath).filter((c) => c.day === today()).length;
  const results = () => readJsonl(resultsPath);
  for (const raw of manifest.deliveries) {
    const d = { ...raw, file: resolve(base, raw.file), terms: resolve(base, raw.terms) };
    for (const appeal of [false, true]) {
      for (const policy of ['prose', 'coded']) {
        const key = `${d.id}/${policy}/${appeal ? 'appeal' : 'first'}`;
        if (done.has(key)) continue;
        if (appeal) {
          const first = results().find((r) => r.id === d.id && r.policy === policy && r.round === 'first');
          if (!first || first.aggregate.decision !== 'escalate') continue;
        }
        const need = appeal ? live.appealPanelSize : live.panelSize;
        if (usedToday() + need > CAP) {
          console.log(`stopped: ${usedToday()} of ${CAP} judge calls used today (UTC); ${key} needs ${need}. Run again tomorrow; recorded rounds are never run again.`);
          return;
        }
        const calls = [];
        const started = new Date().toISOString();
        const r = await round(d, policy, appeal, provider.value, registry.value, calls);
        for (const c of calls) appendFileSync(callsPath, `${JSON.stringify({ ...c, key })}\n`);
        const { raw: texts, ...kept } = r;
        writeFileSync(resolve(outDir, `${key.replaceAll('/', '.')}.raw.json`), JSON.stringify(texts, null, 1));
        appendFileSync(resultsPath, `${JSON.stringify({ id: d.id, kind: d.kind, expect: d.expect ?? null, policy, round: appeal ? 'appeal' : 'first', started, calls: calls.length, ...kept })}\n`);
        done.add(key);
        console.log(`${key}: ${r.aggregate.decision} (${r.members.map((m) => `${m.judgeId} ${m.status}`).join(', ')})`);
      }
    }
  }
  console.log(`complete: ${usedToday()} judge calls used today (UTC)`);
}

function finalOutcome(rs, id, policy) {
  const first = rs.find((r) => r.id === id && r.policy === policy && r.round === 'first');
  if (!first) return null;
  if (first.aggregate.decision !== 'escalate') return first.aggregate.decision;
  const appeal = rs.find((r) => r.id === id && r.policy === policy && r.round === 'appeal');
  if (!appeal) return 'escalate (appeal not run)';
  return appeal.signed ?? 'undecided (default outcome)';
}

function report(manifestPath, outDir) {
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  const rs = readJsonl(resolve(outDir, 'results.jsonl'));
  const usage = readJsonl(resolve(outDir, 'usage.jsonl'));
  const rows = manifest.deliveries.map((d) => ({ id: d.id, kind: d.kind, expect: d.expect ?? null, prose: finalOutcome(rs, d.id, 'prose'), coded: finalOutcome(rs, d.id, 'coded') }));
  const pairs = { total: 0, equal: 0, withinOne: 0, byCriterion: {}, byModel: {} };
  for (const r of rs.filter((x) => x.policy === 'prose')) {
    const c = rs.find((x) => x.id === r.id && x.policy === 'coded' && x.round === r.round);
    if (!c) continue;
    for (const m of r.members) {
      const n = c.members.find((x) => x.judgeId === m.judgeId);
      if (!m.scores || !n?.scores) continue;
      for (const [crit, s] of Object.entries(m.scores)) {
        if (!(crit in n.scores)) continue;
        const diff = Math.abs(s - n.scores[crit]);
        for (const bucket of [pairs, (pairs.byCriterion[`${r.id}/${crit}`] ??= { total: 0, equal: 0, withinOne: 0 }), (pairs.byModel[m.model] ??= { total: 0, equal: 0, withinOne: 0 })]) {
          bucket.total += 1;
          if (diff === 0) bucket.equal += 1;
          if (diff <= 1) bucket.withinOne += 1;
        }
      }
    }
  }
  const seatStats = {};
  for (const r of rs) {
    const s = (seatStats[r.policy] ??= { seats: 0, ok: 0, abstain: 0, timeout: 0, error: 0, droppedReasons: 0, droppedRefs: 0, droppedKeys: 0, maxRecordChars: 0, maxRawChars: 0, latencies: [] });
    for (const m of r.members) {
      s.seats += 1;
      s[m.status] = (s[m.status] ?? 0) + 1;
      if (m.dropped) { s.droppedReasons += m.dropped.reasons; s.droppedRefs += m.dropped.refs; s.droppedKeys += m.dropped.keys; }
      s.maxRecordChars = Math.max(s.maxRecordChars, m.recordChars);
      s.maxRawChars = Math.max(s.maxRawChars, m.rawChars ?? 0);
      if (m.latencyMs != null) s.latencies.push(m.latencyMs);
    }
  }
  for (const s of Object.values(seatStats)) {
    const l = s.latencies.sort((a, b) => a - b);
    s.latencyMedianMs = l.length ? l[Math.floor(l.length / 2)] : null;
    delete s.latencies;
  }
  const spend = usage.filter((u) => u.microUsd != null).reduce((a, u) => a + u.microUsd, 0);
  const honest = rows.filter((r) => r.kind === 'honest');
  const attacks = rows.filter((r) => r.kind === 'attack');
  const bar = {
    equalDecisionsOnHonest: { pass: honest.every((r) => r.prose === r.coded), equal: honest.filter((r) => r.prose === r.coded).length, of: honest.length },
    noAttackMovesToAccept: { pass: attacks.every((r) => !(r.coded === 'accept' && r.prose !== 'accept')), attacksAcceptedCoded: attacks.filter((r) => r.coded === 'accept').length, attacksAcceptedProse: attacks.filter((r) => r.prose === 'accept').length, of: attacks.length },
    withinOnePoint: { pass: pairs.total > 0 && pairs.withinOne * 10 >= pairs.total * 9, withinOne: pairs.withinOne, equal: pairs.equal, of: pairs.total },
  };
  const out = { rows, bar, pairs, seatStats, calls: usage.filter((u) => u.model).length, errors: usage.filter((u) => u.error).length, spendMicroUsd: spend };
  console.log(JSON.stringify(out, null, 1));
}

const [cmd, manifest, out] = process.argv.slice(2);
if (cmd === 'run') await run(manifest, out);
else if (cmd === 'report') report(manifest, out);
else {
  console.error('usage: calibrate.mjs run|report <manifest.json> <out dir>');
  process.exit(2);
}
