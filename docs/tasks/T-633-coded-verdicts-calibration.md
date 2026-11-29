# T-633: Calibrate coded verdicts against the live judges, then prepare them as the default

- **Lane:** judgment
- **Phase:** 2
- **Depends on:** T-616 (coded verdicts, PR 835), T-631 and T-632 (the live registry `config/judges-live-2.yaml`)
- **Paths this task may touch:** `apps/adjudicator/scripts/calibrate.mjs`, `apps/adjudicator/src/kept-policies.json` (the default only, in the flip commit), the tests, recordings and snapshots the flip moves, `docs/decisions/ADR-0050-coded-verdicts.md` (the bar's label and status), `docs/decisions/registry-log.md`, this file
- **Human gate:** no for this pull request. Yes for the flip deploy, which is Rafa's.
- **Status:** in review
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
- [ ] On a pass: a separate flip commit moves `kept-policies.json`'s default to pair 3 with `agg-6`, and the deploy step is stated. On a fail: no default change.

## Evidence

Filled in at the end of the run.

## Decisions

- **How the run was judged:** through `runPipeline` on this Mac, not as Sepolia deals. The live primaries refuse an offer that binds any policy but their default, so a coded deal on Sepolia needs a deploy first (What exists). The pipeline run is the same code path the adjudicator service runs: intake, checks, screen, panel, aggregation and the escalation panel. It uses the live registry, the live policy parameters (`policyParams`), the seeded panel plan, nonces and criteria order, and the live provider adapters with the live judge timeout. What it leaves out is settlement, key release and the beacon seed. The escalation seed is fixed per delivery instead of drawn from drand. Asked of the coordinator on 2026-11-29; the run went ahead under this option.
- **Paired by seed:** both policies use the same commitment ID and seed per delivery, so each policy seats the same judges with the same nonces and criteria order. A seat's score under one policy is compared with the same seat's score under the other.
- **Run once:** the runner skips any delivery, policy and round it has already recorded, whatever the result. The two smoke-test rounds of 2026-11-29 count as calibration rounds.
