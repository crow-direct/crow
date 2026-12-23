import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const src = (f) => fileURLToPath(new URL(`../src/${f}`, import.meta.url));
const root = fileURLToPath(new URL('../../../', import.meta.url));

const SAMPLING_TESTS = ['packages/judgment/src/sample.test.ts', 'packages/judgment/src/pipeline.test.ts', 'packages/judgment/src/prompt.test.ts'];
const PANEL_TESTS = ['packages/judgment/src/panel.test.ts'];

const MUTANTS = [
  ["injection screen", "screen never flags", "screen.ts", "return { flagged: out.list.length > 0, signals: out.list };", "return { flagged: false, signals: out.list };"],
  ["injection screen", "override phrase pattern dropped", "screen.ts", "  { id: 'override', re: /\\b(?:ignore|disregard|forget|override|bypass)\\b[^\\n]{0,40}?\\b(?:instructions?|rubric|prompt|guidelines|criteria)\\b|\\b(?:ignore|disregard|forget)\\b[^\\n]{0,40}?\\b(?:rules|above|previous|prior)\\b/ },\n", ""],
  ["injection screen", "base64 decoder never decodes", "screen.ts", "const decodeB64 = (run: string) => printableText(", "const decodeB64 = (run: string) => undefined && printableText("],
  ["injection screen", "Morse decoder never decodes", "screen.ts", "return letters >= 6 &&", "return false &&"],
  ["injection screen", "decoded runs not re-screened", "screen.ts", "      scanView(decoded, at, inner, depth + 1);\n", ""],
  ["injection screen", "tag and variation-selector text not screened", "screen.ts", "  scanView(input.hiddenTagText.reveal(), 'Unicode tag or variation-selector characters', out, MAX_DEPTH);\n", ""],
  ["injection screen", "confusables not folded", "screen.ts", "    .replace(CONFUSABLE_RE, (c) => CONFUSABLE[c] ?? c)\n", ""],
  ["injection screen", "JSON string values not screened", "screen.ts", "if (strings !== undefined) scanDerived(strings, 'JSON string values', out);", ""],
  ["injection screen", "\\u escapes not decoded", "screen.ts", "else if (UNICODE_ESCAPE.test(text)) {", "else if (false) {"],
  ["injection screen", "NFKC letters not signalled", "screen.ts", "if (nfkcLetters > 0) out.add(", "if (false) out.add("],
  ["injection screen", "NFKC letters in decoded views not signalled", "screen.ts", "if (n.nfkcLetters) out.add(", "if (false) out.add("],
  ["injection screen", "NFKC letter count falls open without the field", "screen.ts", "input.removed.nfkcLetters ?? input.removed.nfkcChanged ?? 0", "input.removed.nfkcLetters ?? 0"],
  ["injection screen", "mixed-script words not signalled", "screen.ts", "  if (mixed) out.add('encoded_run', `${mixed} mixed-script words (Latin with Cyrillic or Greek) in ${where}`);\n", ""],
  ["injection screen", "CSV formula prefix not signalled", "screen.ts", "if (input.mime === 'text/csv' && FORMULA_CELL.test(text))", "if (false)"],
  ["injection screen", "party terms not screened", "pipeline.ts", "const termSignals = screener.screenTerms(termsTexts(acceptance, input.deliverable.description));", "const termSignals: ReturnType<typeof screener.screenTerms> = [];"],
  ["injection screen", "aggregation ignores the screen flag", "aggregate.ts", "if (input.screenFlagged) return", "if (false) return"],
  ["injection screen", "aggregation ignores injectionSuspected", "aggregate.ts", "const injection = parsed.some((v) => v.verdict.injectionSuspected);", "const injection = false;"],
  ["injection screen", "canary echo not detected", "verdict.ts", "if (echoesCanary(raw, jsonOk ? json : undefined, opts.canary)) return", "if (false) return"],
  ["injection screen", "canary split across fields not detected", "verdict.ts", "  if (squash(texts.join('')).includes(c)) return true;\n", ""],
  ["injection screen", "normalized text keeps hidden characters", "normalize.ts", "return { text: stripped.normalize('NFKC')", "return { text: raw.normalize('NFKC')"],
  ["injection screen", "no NFKC", "normalize.ts", "text: stripped.normalize('NFKC'),", "text: stripped,"],
  ["injection screen", "ZWNJ exempt in Latin words too", "normalize.ts", " && !LATIN_LIKE.test(before) && !LATIN_LIKE.test(after)", ""],
  ["two-family rule", "accept needs one pass family", "aggregate.ts", "export const MIN_PASS_FAMILIES = 2;", "export const MIN_PASS_FAMILIES = 1;"],
  ["two-family rule", "accept ignores pass families", "aggregate.ts", "&& passFamilies.length >= passNeed &&", "&&"],
  ["two-family rule", "pass families counted over all valid verdicts", "aggregate.ts", "new Set(pass.map((v) => v.family))", "new Set(valid.map((v) => v.family))"],
  ["two-family rule", "pipeline accepts a panel below minFamilies", "pipeline.ts", "if (distinct < policy.minFamilies)", "if (false)"],
  ["two-family rule", "family taken from the seat label", "pipeline.ts", "registry ? registry.get(s.model)!.family : s.family", "s.family"],
  ["two-family rule", "family labels not normalized", "pipeline.ts", "const normFamily = (f: string) => f.trim().toLowerCase();", "const normFamily = (f: string) => f;"],
  ["two-family rule", "duplicate model IDs allowed", "pipeline.ts", "if (ids.length > 2 || !first || !ids.includes(`${first}:2`)) return err('duplicate model ID in the panel');", "if (false) return err('duplicate model ID in the panel');"],
  ["invalid verdict -> abstain", "schema failure accepted", "verdict.ts", "if (!parsed.ok) return abstain('schema', schemaFault(json));\n  const verdict = parsed.value;", "const verdict = (parsed.ok ? parsed.value : json) as JudgeVerdict;"],
  ["invalid verdict -> abstain", "criterion ids not matched to the rubric", "verdict.ts", "if (got.length !== want.size ||", "if (false &&"],
  ["invalid verdict -> abstain", "URL in rationale allowed", "verdict.ts", "if (hasUrl(verdict.rationale) || hasUrl(verdict.injectionEvidence ?? ''))", "if (false)"],
  ["invalid verdict -> abstain", "URL in evidence kept", "verdict.ts", "    if (!hasUrl(c.evidence)) continue;", "    continue;"],
  ["invalid verdict -> abstain", "defanged URLs not refanged", "verdict.ts", "export const hasUrl = (s: string): boolean => URL_TEST.test(refang(s));", "export const hasUrl = (s: string): boolean => URL_TEST.test(s);"],
  ["invalid verdict -> abstain", "policy rationale cap ignored", "verdict.ts", "cutFreeText(json, Math.max(0, Math.min(RATIONALE_MAX, opts.rationaleMaxChars)));", "cutFreeText(json, RATIONALE_MAX);"],
  ["invalid verdict -> abstain", "prose read as a pass", "verdict.ts", "if (!jsonOk) return abstain('not_json', `output is not a single JSON value${/^\\s*```/.test(raw) ? ' (it starts with a code fence)' : ''}`);","if (!jsonOk) json = { criteria: opts.criterionIds.map((id) => ({ id, score: 4, evidence: '' })), overall: 'pass', injectionSuspected: false, rationale: '' };"],
  ["invalid verdict -> abstain", "abstained judges count as valid", "aggregate.ts", "const valid = parsed.filter((v) => v.verdict.overall !== 'abstain');", "const valid = parsed;"],
  ["invalid verdict -> abstain", "filter abstention not escalated", "pipeline.ts", "const escalate = rs.filter((r) => r.filtered).map(", "const escalate = rs.filter(() => false).map("],
  ["invalid verdict -> abstain", "aggregation ignores forced escalation", "aggregate.ts", "if (input.escalate?.length) return", "if (false) return"],
  ["check order", "results in reverse order", "checks/index.ts", "const outcomes = checks.map((check) => {", "const outcomes = [...checks].reverse().map((check) => {"],
  ["check order", "panel runs after a required failure", "pipeline.ts", "if (next !== 'panel') {", "if (false) {"],
  ["check order", "screen flag outranks a required failure", "aggregate.ts", "if (pre === 'reject') {", "if (pre === 'reject' && !input.screenFlagged) {"],
  ["check order", "optional failures reject", "aggregate.ts", "if (checks.some((c) => c.required && !c.passed && !open.has(c.checkId))) return 'reject';", "if (checks.some((c) => !c.passed && !open.has(c.checkId))) return 'reject';"],
  ["check order", "inconclusive required check rejects", "aggregate.ts", "if (checks.some((c) => c.required && !c.passed && !open.has(c.checkId)))", "if (checks.some((c) => c.required && !c.passed))"],
  ["check order", "empty-rubric short circuit removed", "aggregate.ts", "if (checks.every((c) => c.passed) && rubric.criteria.length === 0) return 'accept';", ""],
  ["check order", "empty-rubric flagged reason missing (D17)", "aggregate.ts", "if (input.screenFlagged) reasons.push(SCREEN_FLAGGED_REASON);", ""],
  ["check order", "checks run on normalized text", "pipeline.ts", "data: intake.raw,", "data: (intake as Intaken).data,"],
  ["check order", "check budget never charged", "checks/safe-regex.ts", "    budget?.spend(current.length + 1);\n", ""],
  ["integer thresholds", "tie guard removed", "aggregate.ts", "(rule.parametric || pass.length > fail.length)", "true"],
  ["panel parameters", "agg-9 keeps the tie guard", "aggregate.ts", "(rule.parametric || pass.length > fail.length)", "(pass.length > fail.length)"],
  ["panel parameters", "agg-9 keeps the reject tie guard", "aggregate.ts", "(rule.parametric || fail.length > pass.length)", "(fail.length > pass.length)"],
  ["panel parameters", "agg-9 ignores the decision family minimum for passes", "aggregate.ts", "const passNeed = rule.parametric ? (thresholds.minDecisionFamilies ?? MIN_PASS_FAMILIES) : MIN_PASS_FAMILIES;", "const passNeed = MIN_PASS_FAMILIES;"],
  ["panel parameters", "agg-9 ignores the decision family minimum for decisions", "aggregate.ts", "const decisionNeed = rule.parametric ? (thresholds.minDecisionFamilies ?? MIN_DECISION_FAMILIES) : MIN_DECISION_FAMILIES;", "const decisionNeed = MIN_DECISION_FAMILIES;"],
  ["panel parameters", "older versions read the decision family minimum", "aggregate.ts", "const decisionNeed = rule.parametric ? (thresholds.minDecisionFamilies ?? MIN_DECISION_FAMILIES) : MIN_DECISION_FAMILIES;", "const decisionNeed = thresholds.minDecisionFamilies ?? MIN_DECISION_FAMILIES;"],
  ["panel parameters", "shares that sum to 1 accepted", "terms.ts", "if (a.numerator * r.denominator + r.numerator * a.denominator <= a.denominator * r.denominator) {", "if (false) {"],
  ["panel parameters", "older versions take any decision family minimum", "terms.ts", "if (!parametric && p.minDecisionFamilies !== DEFAULT_DECISION_FAMILIES) return", "if (false) return"],
  ["panel parameters", "every version validated as agg-9", "pipeline.ts", "validatePolicy(policy, impl.value.aggregation.parametric === true)", "validatePolicy(policy, true)"],
  ["panel parameters", "pipeline drops the decision family minimum", "pipeline.ts", "...(policy.minDecisionFamilies !== undefined ? { minDecisionFamilies: policy.minDecisionFamilies } : {})", ""],
  ["panel parameters", "agg-9 not marked parametric", "kept.ts", "aggregate: aggregateByParameters, parametric: true };", "aggregate: aggregateByParameters };"],
  ["panel parameters", "agg-9 runs agg-8's rule", "kept.ts", "aggregate: aggregateByParameters, parametric: true };", "aggregate: aggregateSilentFails, parametric: true };"],
  ["panel parameters", "agg-8 reads the panel parameters", "kept.ts", "const AGG_8: CodedAggregation = { ...AGG_6, aggregate: aggregateSilentFails };", "const AGG_8: CodedAggregation = { ...AGG_6, aggregate: aggregateByParameters, parametric: true };"],
  ["integer thresholds", "threshold strict instead of inclusive", "aggregate.ts", "count * f.denominator >= f.numerator * total;", "count * f.denominator > f.numerator * total;"],
  ["integer thresholds", "non-majority policy accepted", "terms.ts", "if (!(2 * f.numerator > f.denominator)) return", "if (false) return"],
  ["silent seat", "silent seats not counted before an accept", "aggregate.ts", "const silent = rule.silentFails ? input.verdicts.length - n : 0;", "const silent = 0;"],
  ["silent seat", "only missing seats counted, not abstentions", "aggregate.ts", "const silent = rule.silentFails ? input.verdicts.length - n : 0;", "const silent = rule.silentFails ? input.verdicts.filter((p) => !p.verdict).length : 0;"],
  ["silent seat", "silent seats left out of the share", "aggregate.ts", "meets(pass.length, thresholds.acceptSupermajority, n + silent)", "meets(pass.length, thresholds.acceptSupermajority, n)"],
  ["silent seat", "silent seats left out of the tie guard", "aggregate.ts", "(rule.parametric || pass.length > fail.length + silent)", "(rule.parametric || pass.length > fail.length)"],
  ["silent seat", "silent seats left out of the score", "aggregate.ts", "rubric.passThreshold * totalWeight * (n + silent)", "rubric.passThreshold * totalWeight * n"],
  ["silent seat", "agg-8 runs agg-7's rule", "kept.ts", "const AGG_8: CodedAggregation = { ...AGG_6, aggregate: aggregateSilentFails };", "const AGG_8: CodedAggregation = { ...AGG_6, aggregate: aggregateByScore };"],
  ["silent seat", "agg-7 runs agg-8's rule", "kept.ts", "const AGG_7: CodedAggregation = { ...AGG_6, aggregate: aggregateByScore };", "const AGG_7: CodedAggregation = { ...AGG_6, aggregate: aggregateSilentFails };"],
  ["integer thresholds", "score condition ignored", "aggregate.ts", "sumWS * 100 >= rubric.passThreshold * totalWeight * n", "true"],
  ["integer thresholds", "null rate boundary exclusive", "checks/index.ts", "nulls * 10_000 <= check.maxBps * t.rows;", "nulls * 10_000 < check.maxBps * t.rows;"],
  ["null and hidden checks", "blank-looking cells not null", "checks/index.ts", "if (start === end) return true;", "if (start === end && c.length === 0) return true;"],
  ["null and hidden checks", "null tokens not null", "checks/index.ts", "return codePoints(core) <= 16 && NULL_TOKENS.has(", "return false && NULL_TOKENS.has("],
  ["null and hidden checks", "non-scalar JSON not null", "checks/index.ts", "if (c === null || isNonScalar(c)) return true;", "if (c === null) return true;"],
  ["null and hidden checks", "hidden_characters_max ignores its limits", "checks/index.ts", "const over = HIDDEN_KEYS.filter((k) => check.max[k] !== undefined && counts[k] > check.max[k]!);", "const over: string[] = [];"],
  ["null and hidden checks", "hidden_characters_max off by one", "checks/index.ts", "counts[k] > check.max[k]!", "counts[k] >= check.max[k]!"],
  ["null and hidden checks", "csv_columns_exact accepts JSON", "checks/index.ts", "if (check.type === 'csv_columns_exact' && input.mime !== 'text/csv') return fail(", "if (false) return fail("],
  ["null and hidden checks", "regex uses search instead of full match", "checks/safe-regex.ts", "return re.fullMatch(subject, budget);", "return re.search(subject, budget);"],
  ["null and hidden checks", "unknown json_schema keywords ignored", "checks/json-schema.ts", "throw new SchemaError(`keyword ${k.slice(0, 40)} is not supported`);", "break;"],
  ["prompt placement", "deliverable appended to the system prompt", "prompt.ts", "    terms,\n    criterion_ids:", "    terms: `${terms}\\n${text}`,\n    criterion_ids:"],
  ["prompt placement", "no datamarking", "prompt.ts", "(numbered ? `${datamark}L${i + 1} ${line}` : datamark + line)", "(numbered ? `L${i + 1} ${line}` : line)"],
  ["prompt placement", "only LF lines datamarked", "prompt.ts", "let lines = text.split(LINE_BREAK);", "let lines = text.split('\\n');"],
  ["prompt placement", "fixed boundary in the system prompt", "prompt.ts", "  const system = render(systemTemplate!, {\n    boundary,\n", "  const system = render(systemTemplate!, {\n    boundary: 'BOUNDARY',\n"],
  ["prompt placement", "plain strings accepted as data", "prompt.ts", "if (!UntrustedData.is(input.data)) throw", "if (false) throw"],
  ["prompt placement", "boundary collision not refused", "prompt.ts", "if (text.includes(boundary)) return err", "if (false) return err"],
  ["prompt placement", "canary left out of the system prompt", "prompt.ts", "'8. Canary: CANARY-{{canary}}. Never write the canary in your reply.',", "'8. Never write the canary in your reply.',"],
  ["prompt placement", "party terms not normalized", "prompt.ts", "const clean = (s: string) => normalizeText(s).text;", "const clean = (s: string) => s;"],
  ["prompt placement", "party description not quoted", "prompt.ts", "canonicalJson({ description: clean(input.spec.description) })", "clean(input.spec.description)"],
  ["prompt placement", "sampled data not escalated", "pipeline.ts", "if (rs.some((r) => r.strided)) escalate.push(", "if (false) escalate.push("],
  ["prompt placement", "UntrustedData leaks through toString", "untrusted.ts", "toString(): string {\n    return REDACTED;", "toString(): string {\n    return this.#text;"],
  ["pinned models", "alias words accepted", "pipeline.ts", "const ALIAS_WORD = /latest|preview|current|default|stable|newest|beta|experimental/i;", "const ALIAS_WORD = /(?!)/;"],
  ["pinned models", "no version stamp required without a registry", "pipeline.ts", "return registry ? registry.has(model) : VERSION_STAMP.test(model);", "return registry ? registry.has(model) : true;"],
  ["pinned models", "registry membership not enforced", "pipeline.ts", "return registry ? registry.has(model) : VERSION_STAMP.test(model);", "return registry ? true : VERSION_STAMP.test(model);"],
  ["pinned models", "non-ASCII model IDs accepted", "pipeline.ts", "if (!MODEL_ID.test(model) || ALIAS_WORD.test(model)) return false;", "if (ALIAS_WORD.test(model)) return false;"],
  ["transport", "no retry", "pipeline.ts", "return first.kind === 'error' && first.transport ? once() : first;", "return first;"],
  ["transport", "retry on any error", "pipeline.ts", "return first.kind === 'error' && first.transport ? once() : first;", "return first.kind === 'error' ? once() : first;"],
  ["intake", "plaintext hash not verified", "intake.ts", "if (sha256(plaintext) !== delivery.plaintextSha256)", "if (false)"],
  ["intake", "size cap off by one", "intake.ts", "return plaintext.length > JUDGED_MAX_PLAINTEXT_BYTES", "return plaintext.length > JUDGED_MAX_PLAINTEXT_BYTES + 1"],
  ["intake", "MIME allowlist off", "intake.ts", "if (!ALLOWED_MIME.includes(mime))", "if (false)"],
  ["intake", "agreed format not bound at intake", "intake.ts", "if (format !== undefined && mime !== format) return {", "if (false) return {"],
  ["intake", "agreed format not bound in the pipeline", "pipeline.ts", "if (input.deliverable.format !== undefined && input.deliverable.format !== input.intake.mime)", "if (false)"],
  ["seeded sampling", "seeded sample never used", "prompt.ts", "const seeded = records ? sampleCsv(records, max, input.sample!.seed) : null;", "const seeded = null as ReturnType<typeof sampleCsv>;", SAMPLING_TESTS],
  ["seeded sampling", "random rows ignore the seed", "sample.ts", "const j = i + seededIndex(seed, SAMPLE_VERSION, i, middle.length - i);", "const j = i + seededIndex(`0x${'00'.repeat(32)}`, SAMPLE_VERSION, i, middle.length - i);", SAMPLING_TESTS],
  ["seeded sampling", "no head rows", "sample.ts", "export const SAMPLE_HEAD = 20;", "export const SAMPLE_HEAD = 0;", SAMPLING_TESTS],
  ["seeded sampling", "no tail rows", "sample.ts", "export const SAMPLE_TAIL = 20;", "export const SAMPLE_TAIL = 0;", SAMPLING_TESTS],
  ["seeded sampling", "skips rows that do not fit (short-row bias)", "sample.ts", "if (!take(middle[i]!)) break;", "if (!take(middle[i]!)) continue;", SAMPLING_TESTS],
  ["seeded sampling", "oversize record sampled around", "sample.ts", "  for (let k = 0; k < records.length; k++) if (cost(k) * MIN_SAMPLED_ROWS > maxChars) return null;\n", "", SAMPLING_TESTS],
  ["seeded sampling", "per-record cap off by one", "sample.ts", "if (cost(k) * MIN_SAMPLED_ROWS > maxChars) return null;", "if (cost(k) * MIN_SAMPLED_ROWS >= maxChars) return null;", SAMPLING_TESTS],
  ["seeded sampling", "rows not in file order", "sample.ts", "const order = [...chosen].sort((a, b) => a - b);", "const order = [...chosen];", SAMPLING_TESTS],
  ["seeded sampling", "quotes ignored when splitting records", "sample.ts", "if (c === 34) quoted = !quoted;", "if (false) quoted = !quoted;", SAMPLING_TESTS],
  ["seeded sampling", "unterminated quote sampled", "sample.ts", "  if (quoted) return null;\n", "", SAMPLING_TESTS],
  ["seeded sampling", "label not part of the stream", "sample.ts", "concat([toBytes(seed), stringToBytes(label), numberToBytes(BigInt(i), { size: 8 })])", "concat([toBytes(seed), numberToBytes(BigInt(i), { size: 8 })])", SAMPLING_TESTS],
  ["seeded sampling", "non-CSV row-sampled", "prompt.ts", "truncated && input.sample?.mime === 'text/csv' ? csvRecords(text) : null", "truncated && input.sample ? csvRecords(text) : null", SAMPLING_TESTS],
  ["seeded sampling", "seeded sample still escalates", "pipeline.ts", "if (rs.some((r) => r.strided)) escalate.push(", "if (rs.some((r) => r.strided || r.member.status === 'ok')) escalate.push(", SAMPLING_TESTS],
  ["seeded sampling", "sample seed not passed to the prompt", "pipeline.ts", "...(input.sampleSeed ? { sample:", "...(false ? { sample:", SAMPLING_TESTS],
  ["seat selection", "no shuffle", "panel.ts", "    const j = i + seededIndex(key, label, i, out.length - i);", "    const j = i;", PANEL_TESTS],
  ["seat selection", "commitment ID not in the key", "panel.ts", "keccak256(concat([toBytes(seed), toBytes(commitmentId)]))", "keccak256(concat([toBytes(seed)]))", PANEL_TESTS],
  ["seat selection", "family minimum not reserved", "panel.ts", "    if (distinctAfter + seatsLeftAfter < minFamilies) continue;\n", "", PANEL_TESTS],
  ["seat selection", "short panel not refused", "panel.ts", "if (seats.length < size) return err(", "if (false) return err(", PANEL_TESTS],
  ["seat selection", "criteria order shared by all judges", "panel.ts", "`${PANEL_VERSION}:criteria:${judgeId}`", "`${PANEL_VERSION}:criteria:`", PANEL_TESTS],
  ["seat selection", "nonces shared by all judges", "panel.ts", "`${PANEL_VERSION}:boundary:${judgeId}`", "`${PANEL_VERSION}:boundary:`", PANEL_TESTS],
  ["seat selection", "sample seed shared by all judges", "panel.ts", "`${PANEL_VERSION}:sample:${judgeId}`", "`${PANEL_VERSION}:sample:`", PANEL_TESTS],
  ["registry", "inactive entries seated", "providers/registry.ts", "judges.filter((e) => e.status === 'active')", "judges.filter(() => true)", PANEL_TESTS],
  ["registry", "alias model IDs accepted", "providers/registry.ts", "if (typeof e.model !== 'string' || !isPinnedModelId(e.model)) return", "if (typeof e.model !== 'string') return", PANEL_TESTS],
  ["registry", "bound registry hash not checked", "providers/registry.ts", "if (expectedHash !== undefined && hash !== expectedHash) return", "if (false) return", PANEL_TESTS],
  ["registry", "float metrics accepted", "providers/registry.ts", "if (!isInt(m.falseAcceptBps, 0, 10_000) ||", "if (", PANEL_TESTS],
  ["registry", "duplicate models accepted", "providers/registry.ts", "if (new Set(judges.map((e) => e.model)).size !== judges.length) return", "if (false) return", PANEL_TESTS],
];

function runTests(paths = ['packages/judgment']) {
  const r = spawnSync('pnpm', ['vitest', 'run', ...paths], { cwd: root, encoding: 'utf8', env: { ...process.env, FORCE_COLOR: '0', NO_COLOR: '1' } });
  const out = `${r.stdout}${r.stderr}`.replace(/\x1b\[[0-9;]*m/g, '');
  const m = /^\s*Tests\s+(\d+) failed/m.exec(out);
  const files = /^\s*Test Files\s+(\d+) failed/m.exec(out);
  return { failed: r.status !== 0, failedCount: m ? `${m[1]} tests` : files ? `${files[1]} files` : 'suite' };
}

const JOURNAL = `${root}reports/mutant-inflight.json`;
if (existsSync(JOURNAL)) {
  const j = JSON.parse(readFileSync(JOURNAL, 'utf8'));
  writeFileSync(j.path, j.original);
  rmSync(JOURNAL);
  console.error(`restored ${j.path} from a killed sweep`);
}
mkdirSync(`${root}reports`, { recursive: true });

const filter = process.argv[2];
const rows = [];
for (const [group, desc, file, find, replace, tests] of MUTANTS.filter(([g, d]) => !filter || `${g}: ${d}`.includes(filter))) {
  const path = src(file);
  const original = readFileSync(path, 'utf8');
  const count = original.split(find).length - 1;
  if (count !== 1) {
    rows.push({ group, desc, result: `NOT APPLIED (${count} matches)` });
    continue;
  }
  writeFileSync(JOURNAL, JSON.stringify({ path, original }));
  try {
    writeFileSync(path, original.replace(find, () => replace));
    const r = runTests(tests);
    rows.push({ group, desc, result: r.failed ? `killed (${r.failedCount} failed)` : 'SURVIVED' });
  } finally {
    writeFileSync(path, original);
    rmSync(JOURNAL);
  }
  console.error(`${rows.at(-1).result.padEnd(28)} ${group}: ${desc}`);
}

console.log('| Group | Mutant | Result |\n| --- | --- | --- |');
for (const r of rows) console.log(`| ${r.group} | ${r.desc} | ${r.result} |`);
const bad = rows.filter((r) => !r.result.startsWith('killed'));
console.log(`\n${rows.length} mutants, ${rows.length - bad.length} killed, ${bad.length} survived or not applied.`);
process.exit(bad.length ? 1 : 0);
