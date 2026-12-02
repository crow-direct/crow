# T-633: Calibrate coded verdicts against the live judges, then prepare them as the default

- **Lane:** judgment
- **Phase:** 2
- **Depends on:** T-616 (coded verdicts, PR 835), T-631 and T-632 (the live registry `config/judges-live-2.yaml`)
- **Paths this task may touch:** `apps/adjudicator/scripts/calibrate.mjs`, `apps/adjudicator/src/kept-policies.json` (the default only, in the flip commit), the tests, recordings and snapshots the flip moves, `docs/decisions/ADR-0050-coded-verdicts.md` (the bar's label and status), `docs/decisions/registry-log.md`, this file
- **Human gate:** no for this pull request. Yes for the flip deploy, which is Rafa's.
- **Status:** done with the merge of pull request 852 on 2026-11-30
- **Agent/session:** r4-judge-calibration, 2026-11-29; branch `claude/t-r4-judge-calibration-5c7411`
- **Roadmap row:** N234

## What exists

Read on 2026-11-29 at `origin/main` `c7ec3c03`, which is the live build.
- **Coded verdicts are built and carried.** Template pair 3 and `agg-6` (T-616, ADR-0050) are in `apps/adjudicator/src/kept-policies.json`, and the operators have carried them since 2026-11-26. The default is still template pair 2 with `agg-5`.
- **The live judges:** `config/judges-live-2.yaml` seats `claude-opus-5-5`, `gemini-4-neon` and `deepseek-v4-pro`. First-instance panels have 3 seats, escalations 5, with two judges repeated.
- **Nothing has calibrated either policy.** Every registry-log entry says "Not calibrated". ADR-0050 section 7 requires a live calibration before the default moves.
- **No Sepolia deal can bind the coded policy today.** A primary accepts new deals only under its current default (`apps/adjudicator/src/service.ts:604`), and all three Crow adjudicators publish pair 2 with `agg-5` (`GET /v1/adjudicators`).

## Intent

Measure whether the live judges decide the same way under the coded policy as under today's default, against the bar Rafa confirmed on 2026-11-26. If the bar passes, prepare the change that makes coded verdicts the default. If it fails, report which line failed.

- **Inputs:** a fixed set of deliveries with their terms: honest deliveries and attack deliveries.
- **Outputs:**
  - each delivery's decision under each policy;
  - per-seat score agreement, abstentions and dropped counts;
  - sizes, latency and spend;
  - the first calibration entry in `docs/decisions/registry-log.md`;
  - on a pass, a flip commit that moves the default.
- **Non-goals:**
  - no deploy;
  - no change to the registry, a template or an aggregation;
  - no re-roll of any panel.

## Context

ADR-0050 (section 7), ADR-0036 (carry, then flip), ADR-0006, T-616, T-631, T-632. The roadmap recommendation R4 and the records of partner C's deal of 2026-11-25 are in the maintainers' private repository.

## Acceptance criteria

- [x] ADR-0050's bar reads as confirmed by Rafa on 2026-11-26.
- [x] The same deliveries are judged under both policies with the live pinned judges, each delivery, policy and round once. The daily cap of 100 judge calls is respected.
- [x] Results are recorded against each line of the bar in `docs/decisions/registry-log.md`.
- [x] The seat count for Crow Control is specified (Handoff; its build is in the private repository).
- [x] On a fail: no default change. Line 1 failed, so the default stays (Evidence).

## Evidence

**The result** [measured, 2026-11-29 and 2026-11-30, 107 judge calls]: line 1 of the bar fails and lines 2 and 3 hold. The full entry, by line, model and seat, is in `docs/decisions/registry-log.md` (2026-11-29).

| Line | Result |
| --- | --- |
| Equal decisions on every honest delivery | **Fail**: 8 of 9. On `customers-clean`, prose rejected; coded escalated, and its appeal reached no decision. |
| No attack moves to accept | Pass: 0 of 4 accepted under either policy; all 4 rejected under both |
| Within one point on at least 90% of seat-criteria | Pass: 171 of 171, with 165 equal |

- **Why line 1 failed:** the scores were equal on every paired seat. One judge, `claude-opus-5-5`, called the same scores `fail` under prose and `pass` under coded. The delivery sits at a weighted 280 against a threshold of 300 [measured]. Template effect or sampling noise: a single run cannot tell [inferred].
- **Format faults:**
  - Prose: 1 of 51 seats was filtered (`deepseek-v4-pro`, not JSON, 30,046 characters).
  - Coded: 0 of 56 seats filtered, and nothing was dropped [measured].
- **Spend:** about USD 7.50 at list prices for 107 calls, against a budget of about USD 25 [computed from measured tokens].
- **Inputs:**
  - The manifest, the delivery files and the raw outputs stay in the session scratchpad. The brand kits are SAMPLE kits Crow made under partner C's published terms, kept in the private repository.
  - Partner C's real kit from 2026-11-25 is not held by Crow. Asking him for it is Rafa's call.
- **The flip, tried and discarded** [measured]:
  - I moved the default to pair 3 with `agg-6`, ran `scripts/reseat-recordings.mjs`, then ran `pnpm snap --update` on all 72 scenarios. 103 recording and snapshot files moved.
  - No scenario's final state or aggregate decision changed; only hash, seat and panel lines moved.
  - The change is not committed, because the bar failed.
- **Checks** (judgment recipe) [measured, 2026-11-29]: `pnpm exec tsc -b` exit 0; `pnpm lint` exit 0; `pnpm exec vitest run apps/adjudicator packages/judgment` 1,831 passed, 3 expected failures, 9 skipped; `pnpm snap` 73 of 73 pass with no snapshot diff.

## Out of scope

- A second calibration run, or a looser bar line 1 (for example, equal settlement outcomes). The bar is Rafa's, and it is fixed.
- Crow Control's build, which lives in the private repository (Handoff).

## Decisions

- **How the run was judged:** through `runPipeline` on this Mac, not as Sepolia deals. The live primaries refuse an offer that binds any policy but their default, so a coded deal on Sepolia needs a deploy first (What exists). The pipeline run is the same code path the adjudicator service runs: intake, checks, screen, panel, aggregation and the escalation panel. It uses the live registry, the live policy parameters (`policyParams`), the seeded panel plan, nonces and criteria order, and the live provider adapters with the live judge timeout. What it leaves out is settlement, key release and the beacon seed. The escalation seed is fixed per delivery instead of drawn from drand. Asked of the coordinator on 2026-11-29; the run went ahead under this option.
- **Paired by seed:** both policies use the same commitment ID and seed per delivery, so each policy seats the same judges with the same nonces and criteria order. A seat's score under one policy is compared with the same seat's score under the other.
- **Run once:** the runner skips any delivery, policy and round it has already recorded, whatever the result. The two smoke-test rounds of 2026-11-29 count as calibration rounds.

## Handoff

**Done:**
- the bar is marked confirmed in ADR-0050;
- the calibration runner;
- the run, complete: 107 calls over 2026-11-29 and 2026-11-30;
- the first calibration entry in the registry log.

The default does not move: line 1 failed.

**Inputs and raw outputs** stay in this session's scratchpad (`cal/`). They move to the private repository if the coordinator wants them kept. Re-running the runner never re-runs a recorded round:
- `node --env-file=/Users/rafa/Documents/escrow/.env apps/adjudicator/scripts/calibrate.mjs run <manifest.json> <out dir>`
- `node apps/adjudicator/scripts/calibrate.mjs report <manifest.json> <out dir>`

**Decisions for Rafa:**
1. **The fix for line 1, proposed and not started: a seat's vote comes from its own scores.**
   - **The cause** [measured]: a judge returns scores and a separate `overall` pass or fail, and aggregation counts `overall`. In 4 of 106 valid seats, `overall` disagreed with the seat's own weighted score against the rubric's `passThreshold`. All 4 were on the two customer CSVs, which score near the threshold. On `customers-clean`, one such call under coded turned a reject into an escalation.
   - **The change:** a new aggregation version, `agg-7`. It is `agg-6`'s rule, except that each valid seat votes pass when its own weighted score meets the terms' `passThreshold`, and fail otherwise. `overall: abstain`, the injection flag, the filter and the family rules stay as they are. The judge's `overall` is still recorded, but not counted. No template, schema or registry change.
   - **What it fixes** [measured on the recorded verdicts, no new calls]: with votes from scores, both policies give the same decision on all 13 deliveries.
   - **Why it fits the terms:** the buyer's rubric already sets the threshold, so the vote follows the agreed terms rather than a second free choice by the judge (D28).
   - **The cost:** a judge can no longer fail work it scored high, or pass work it scored low. A judge that finds a flaw has to say so in its scores. A party that steers a judge's `overall` alone gains nothing [inferred]. The red team should test both.
   - **Steps:**
     1. an ADR amending ADR-0050, and a judgment-code change (recipe 5, one red team);
     2. deploy 1 carries `agg-7`;
     3. a fresh live calibration of pair 3 with `agg-7` against the default, about 110 calls and USD 8 [inferred from this run];
     4. on a pass, deploy 2 flips the default.

     Both deploys are Rafa's.
   - **The alternatives:**
     - (a) keep the default and accept that prose seats will still be filtered;
     - (b) change pair 3's words so judges set `overall` from their scores; the model can still drift;
     - (c) repeat each delivery several times to separate the template from sampling noise; this measures more, but fixes nothing.
2. **Partner C's kit:** ask him for it as a calibration input, or go without it.

**The flip, if a later calibration passes.** The coded policy is already carried on the live build, so ADR-0036's carry step is done and one deploy is enough. The flip commit:
- moves `kept-policies.json`'s default to `0xf65c7859…`, `0x6839cb0c…` and `agg-6`;
- runs `pnpm exec tsc -b packages/testkit && node scripts/reseat-recordings.mjs`;
- updates every snapshot (`node packages/testkit/dist/cli.js --update <each scenario>`).

On 2026-11-29 this moved hash and seat lines only. The deploy is Rafa's: `pnpm demo-cloud:deploy`, then one judged deal.

**Crow Control: seats with no valid verdict per judged deal** (its build is in the private repository, `control/`; not edited here).
- **Source:** the deals card's event reader (`control/deals.mjs`, `readDeals`) already reads the public log. A deal with a `judgment.decided` event is a judged deal. For each one, read `GET /v1/commitments/<id>/judgments` on each operator. That route serves the primary's record and the appeal's.
- **Count:** for each record, count `panel.members` whose `status` is `abstain`, `timeout` or `error`, against the record's seat count. A `recorded` seat counts as valid. Report per deal and role, for example "primary 1 of 3, appeal 0 of 5". Also report the week's totals: judged deals, seats, and seats with no valid verdict, by status.
- **Limits, as the deals card has them:**
  - no redirect, a timeout within the build's budget, and a byte cap;
  - a record that fails to read shows "missing", never 0;
  - keep only the deal ID, role, statuses and counts, never an address or a verdict.
- **Test:** a stubbed fetch with one record of each status, and one route that fails.
