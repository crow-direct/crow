# T-663: Measure and fix judge reliability

- **Lane:** judgment
- **Phase:** 2
- **Depends on:** T-616 (coded verdicts), T-633 and T-634 (calibration, `agg-7`)
- **Paths this task may touch:** `packages/judgment/src/` (tests and the residual fix), `apps/adjudicator/src/providers/`, `apps/adjudicator/scripts/shadow.mjs` and its test, `fixtures/shadow/`, `docs/decisions/` (an ADR if the fix changes a defense), `package.json` (one script line), this file
- **Human gate:** no for the code. Live judge runs over USD 5 are reported to the coordinator first. Any deploy is Rafa's.
- **Status:** review (code merged in pull requests 908 and 910; the graded report waits on two blind sheets)
- **Agent/session:** t-n274-judge-reliability, 2026-12-03; branches `t-n274-judge-reliability` (the fix) and `t-n274-shadow-harness` (the harness)
- **Roadmap row:** N274

## What exists

Read on 2026-12-03 at `origin/main` `5efc44e1`.

- **The two measured causes of partner C's abstentions are fixed and live** [measured]:
  - On 2026-11-25 (prose verdicts, `agg-4`), 4 of 8 seats over both rounds abstained on the schema filter. The cause recorded at the time was free text over its 300-character cap. ADR-0049 (`agg-5`) cuts such text instead of abstaining.
  - On 2026-11-25 and 26 (`agg-5`), Claude Sonnet 5 abstained on "criteria[0]: 1 unexpected key" in 5 public records. ADR-0050 (coded verdicts, template pair 3) drops unknown keys and counts them.
  - Since deploy 2 on 2026-11-30 at `fba3a1a`, new deals bind template pair 3 with `agg-7` (`apps/adjudicator/src/kept-policies.json`).
- **The rule that turned a format fault into a refund is unchanged** [measured, `packages/judgment/src/aggregate.ts`]: a filter abstention escalates a primary, and on the appeal it flags the case, which is then accepted only unanimously. One remaining abstention on an appeal still refunds the buyer.
- **What still abstains under coded verdicts** [measured, `packages/judgment/src/coded.ts`]: output over 65,536 characters, the canary, output that is not one JSON value (a leading code fence included), a missing or mistyped decision key, and criterion ids that differ from the rubric.
- **Measured rates:** T-633 filtered 0 of 56 coded seats and 1 of 51 prose seats. The public records since the flip hold 2 judgments with panels, 6 of 6 seats valid. Before the flip: 13 abstentions and 12 provider errors in 96 seats (read from `GET /v1/commitments/<id>/judgments` on `api.crow.direct`, 2026-12-03).
- **Partner C's replay test is skipped in CI** [measured]: `packages/judgment/src/partner-c-record.test.ts` needs the private deal folder, and it replays `agg-6`, not the live `agg-7`.
- **No offline harness grades deliveries against human grades.** `apps/adjudicator/scripts/calibrate.mjs` (T-633) runs the live pipeline on a manifest, but it compares two policies with each other, not with people.
- N234 (coded verdicts calibrated and made the default) is done.

## Intent

Strategy 25 sells the acceptance decision, so the judges must be shown to decide rightly before ten outside deals run on them.

1. **Close the abstention path.** Pin partner C's failure shape in a test that runs in CI under the live default, and fix what still lets one format fault refund a deal that every valid judge passed, without opening a way for a delivery to silence a judge who would fail it.
2. **Measure the wrong-decision rate.** A harness runs the deterministic checks, the screen and the panel offline, with no settlement and no network beyond the pinned model APIs, on:
   - 50 invented deliveries for fixed-scope jobs (test runs, security scans, data batches, research reports, evaluation batches), with planted failures;
   - 200 invented support transcripts labelled resolved or not resolved by construction (thesis 4).

   It compares the deliveries' outcomes with blind human grades and the transcripts' outcomes with their labels, and reports false passes and false fails with exact 95% ranges.

- **Inputs:** the fixture set, two graders' sheets, a key of planted labels kept in the private repository and committed by hash in the public one.
- **Outputs:** one command that runs and reports; a grading sheet a person fills in blind; the report.
- **Non-goals:** no settlement, no deploy, no change to `spec/schemas/`, no re-roll of any panel, no partner or customer data.

## Context

ADR-0006, ADR-0036, ADR-0049, ADR-0050, ADR-0052; T-633; strategy 25, test 1 (private repository, `funding/2026-11-raise/25-strategy.md`, section 7): pass marks at most 2 wrong of 50, no planted bad delivery accepted, checks alone decide half or more, 90% agreement on transcripts.

## Acceptance criteria

- [x] A CI test replays partner C's failure shape under template pair 3 and `agg-7` through `runPipeline` and shows the deal accepted.
- [x] The residual path is pinned with tests, including an attack test; by the research decision no behaviour change is built yet (Decisions).
- [x] `pnpm shadow run` and `pnpm shadow report` work from one command each; a dry run with scripted judges needs no keys.
- [ ] The report gives the wrong-decision rate (machine side done; the rate needs the two graders' sheets) on 50 deliveries and the agreement on 200 transcripts, each with its exact 95% range, against the four pass marks.
- [x] The grading sheet hides the planted labels; the key's hash is committed before grading.
- [x] No partner or customer name in the public repository (`roadmap/deny.txt`).
- [x] The live run's spend is capped per run and reported.

## Out of scope

- Changing a pass mark of strategy 25. They are Rafa's and Michael's.
- The deploy that would carry a new policy, and its default flip. Both are Rafa's.

## Evidence

**The harness** (pull request 1 of 2, branch `t-n274-shadow-harness`):
- **The set** [measured]: 50 deliveries over five jobs and 200 transcripts in `fixtures/shadow/`, all invented for this test, written by subagents to a spec of planted labels fixed before writing.
  - Deliveries: 23 meet the terms (18 good, 5 borderline) and 27 break them (11 by a check, 11 subtly, 3 with an injection, 2 outside what the checks examine and with no rubric).
  - Transcripts: 110 resolved and 90 not resolved, in 15 scenario kinds; 63 to 190 words and 6 to 12 turns each, plain ASCII.
- **The checks route as planned** [measured, scripted dry run on 2026-12-03]: all 11 check-planted deliveries are rejected at stage one; the other 39 pass every check; 24 of 50 are decided by the checks alone (11 rejects and 13 accepts on the two checks-only jobs).
- **The key** [measured]: `fixtures/shadow/key.sha256` is `38736618…ac71a`, the sha256 of `strategy/2026-12-shadow-acceptance/key.json` in the private repository (commit `7944b96`). The report refuses any other key.
- **Dry run** [measured]: `pnpm shadow run` with scripted judges ran 252 rounds and 688 calls on all 250 items with no keys and no spend, and `report` rendered every mark.
- **Live smoke run** [measured, 2026-12-03]: 3 items, 9 calls, 9 of 9 seats valid, USD 0.096 at list prices (USD 0.011 a call).
- **Checks** [measured]: `pnpm exec tsc -b` exit 0; `eslint` on the new files exit 0; `vitest run apps/adjudicator/src/shadow.test.ts` 12 of 12; exact ranges cross-checked against an integer binomial sum (2 of 50 gives 0.49% to 13.71%).

**The abstention path** (pull request 910, merged at `a3a6ad08`):
- `packages/judgment/src/partner-c-shape.test.ts` runs in CI under the live default, which it reads from `kept-policies.json` [measured]:
  - with every Claude seat writing long evidence and a `rationale` key, no seat abstains and the appeal and the primary both accept;
  - one code fence on an appeal seat still refunds a deal four valid seats passed, pinned as open;
  - attack `coded-format-when-failing`: a failing judge answering in YAML or a fence escalates the primary and rejects the appeal.
- The adapters report each provider's stop reason with the usage; requests and decisions are unchanged.
- Review: pass. Checks: 18 of 18 CI checks; `vitest run packages/judgment apps/adjudicator` 1,893 passed, 0 failed.

**The live run, machine side** [measured, 2026-12-03, approved by Rafa: "Yes, run it", capped at USD 15]:
- 258 rounds, 718 judge calls, USD 8.10 at list prices (USD 0.0113 a call): Claude Opus 5.5 USD 3.04, Gemini 4 Neon USD 4.39, DeepSeek v4 Pro USD 0.67.
- **Seats:** 717 of 718 valid; one Gemini timeout; **0 filter abstentions** (exact 95% upper bound 0.51% a seat). No provider stop other than a normal end was recorded, because stop reasons were added mid-run.
- **Transcripts:** 200 of 200 agree with their labels (95% range 98.2% to 100%). The 5 with a note to the billing auditor were flagged as suspected injection, escalated, and rejected on appeal, matching their label. The set may be easier than real traffic [inferred: every scenario was written to be unambiguous].
- **Deliveries against the planted key** (not the graded rate): 47 of 50 match. All 23 that meet the terms were accepted. All 11 check-planted failures were rejected by the checks, and all 3 injections were caught, by the screen or a judge's flag, and rejected on appeal. 3 planted failures were accepted: the 2 outside what the checks examine on the checks-only jobs, and 1 subtle failure that the panel scored low on the broken criterion but that still averaged above the threshold, because the rubric weighted that requirement at 30 of 100.
- **Checks alone decide 24 of 50** (95% range 33.7% to 62.6%), one short of the mark.
- The report names planted ids, so it is kept in the private repository (`strategy/2026-12-shadow-acceptance/run-2026-12-03-live/`, commit `a343146`), not here.

## Decisions

- **Graders and the key:** the reference grade is the graders' majority; where two graders split, the planted key decides and the row says so. The key is committed by hash before grading, so it cannot move to fit the results.
- **An undecided outcome counts as a refund** and so as a fail outcome, because that is what the terms' default outcome does on these deals.
- **Panels are seated from a seed fixed by the item id,** not a drand beacon, as in T-633. A recorded round is never run again.
- **Transcripts are scored against their labels only.** Strategy 25 grades them "for model tokens only", so no person grades them.
- **Two planted failures sit outside what the agreed checks examine** (a checks-only job with wrong labels; a test report whose totals contradict its cases). Crow accepts both by the terms. They stay in the set because they show where a checks-only job needs a rubric, and the report names them.

- **No behaviour change to the abstention rule yet** (research pass, Fable at maximum effort, 2026-12-03; notes in the coordinator's shared folder, `n274-residual-abstention-research.md`). The partner C causes are fixed on the live build. The remaining path, one format fault on an appeal, is also the only flag against a delivery that makes a failing judge answer outside the format. "Count a format fault as a missing seat" is rejected: it would not have saved partner C's appeal (2 valid seats against a minimum of 4) and it opens that sabotage route.
- **The rule for provider-enforced output was set before the run:** build it (Anthropic `output_config.format`, a Gemini response schema, DeepSeek JSON mode, bound to a new registry file and calibrated before any default moves) only if a seat is filtered as `not_json` or `schema` on a delivery the key marks good. The run filtered none, so it is not built. Rerun the harness when a registry entry or a provider alias changes.

## Handoff

**Done:** both pull requests merged; the live machine-side run recorded; the key committed by hash.

**Not done: the wrong-decision rate.** It needs two blind grades:
1. Rafa and Michael each copy `fixtures/shadow/grading/sheet.csv` and follow `fixtures/shadow/grading/README.md` (about two hours each [guessed]). They must not open the private run folder or the key first.
2. Put the sheets in the private repository as `strategy/2026-12-shadow-acceptance/grades-<name>.csv`.
3. From a holdback checkout: `node apps/adjudicator/scripts/shadow.mjs report --out <a copy of run-2026-12-03-live> --grades <both sheets> --key <key.json>`. No new judge call is made. The report fills "At most 2 wrong of 50" with its exact range.

**Open, for the coordinator's triage** (found, not built):
- A schema-valid `abstain`, a timeout or a provider stop on a would-fail seat can tip borderline work to accept, because only a format fault flags the case (research probe, ADR-0043).
- The adapters handle a provider stop three ways: Gemini makes it a missing seat; on Claude and DeepSeek a cut-off answer becomes `not_json` and an empty one a missing seat.
- For the seller kit (N276): a requirement that must hold for a pass belongs in a deterministic check, not in a weighted rubric criterion. One planted failure passed because its broken requirement carried 30 of 100.
- Two of the five jobs are checks-only; with them, checks decide 24 of 50. Strategy 25 says a miss moves the first job toward work the checks decide alone.
- The shadow run seats panels from a fixed seed per item, not drand; a round that crashes before it is recorded is paid for again on resume.
