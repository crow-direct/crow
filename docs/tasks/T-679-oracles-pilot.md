# T-679: Pilot TanStack Oracles on the deal state machine

- **Lane:** testing (pilot, local only)
- **Phase:** 2
- **Depends on:** none
- **Paths this task may touch:** `packages/core/oracles/`, `packages/core/vitest.oracle.config.ts`, `packages/settlement/oracles/`, `packages/settlement/vitest.oracle.config.ts`, `docs/plans/oracles-pilot.md`, this task file; `package.json`, `pnpm-lock.yaml` and `pnpm-workspace.yaml` only to add `@tanstack/oracles` at an exact version with its pinned release-age exclude
- **Human gate:** yes. The package is under pnpm's 14-day release-age rule (`minimumReleaseAge` in `pnpm-workspace.yaml`), so loading it before 2026-12-17 needs Rafa's word. He gave it on 2026-12-04 ("Load now"); the exclude is pinned to `@tanstack/oracles@0.0.1` on this branch only. CI adoption needs his approval after that date. No CI workflow changes in this task.
- **Status:** in progress
- **Agent/session:** t-oracles-pilot (Rafa, 2026-12-03: "start it")
- **Roadmap row:** none

## Intent

Measure whether oracle testing should replace part of the unit-test suite. An oracle is a plain-English law, plus generated action histories, a model independent of production, a driver that runs the real code, and a check. Calibrations prove that the check rejects wrong observations, and `oracle-gaps` mutates production copies to find mutants no law kills. The pilot starts on the riskiest code: the deal state machine and the EVM settlement book.

- Non-goal: changing CI, retiring any test, or fixing the findings. Findings go to triage.

## Acceptance criteria

- [x] Supply chain: one exact version, its code read for network access, install scripts and environment access, and the findings written down.
- [x] Three laws on the state machine, driven through SimChain, with a model taken from `formal/Holdback.tla` and independent of production: money conserved, settled once into one final state, no readable content at the final state (ADR-0058). Each law has calibrations.
- [x] `oracle-gaps` run on `packages/core/src/state.ts` and on `packages/settlement/evm/evm-settlement.ts`, reporting the mutants that survive both today's tests and the new laws.
- [x] `docs/plans/oracles-pilot.md` covers what the pilot caught, runtime cost, flakiness, the fit with Vitest and the CI rehaul, and a recommendation.
- [ ] A draft PR, not merged.

## Evidence

All numbers are from this branch on 2026-12-04, on 8 cores.

- Supply chain [measured]:
  - tarball read before install: no install scripts, no network calls, sockets only under the OS temp folder, and only `ORACLE_*`, NODE_ENV, TEST and VITEST read;
  - the installed files match the audited tarball byte for byte (`diff -rq`).
- Laws [measured]:
  - `cd packages/core && pnpm exec vitest run --config vitest.oracle.config.ts oracles/`: money-conserved, settles-once and rails-forget-at-final pass every unit and every calibration. phase-one-cuts and settlement-book fail on production, findings 1 and 2. 19 s.
  - `cd packages/settlement && pnpm exec vitest run --config vitest.oracle.config.ts oracles/`: 20 of 20 pass, in 2.6 s.
- Gap check, `src/state.ts`, with ordinary tests [measured]:
  - 1,229 mutants: the laws kill 215, 56 survive both the laws and the 36 ordinary files.
  - Replaying the laws' 215 kills plus the 252 crashes against the 36 files: the laws alone kill 2 mutants; the ordinary tests alone kill 948.
- Gap check, `evm/evm-settlement.ts`, laws only [measured]: 4,109 mutants, the law kills 25, 4,008 unreached by design. The postings tests also kill all 25.
- Gap check, `evm/evm-settlement.ts`, `--ordinary` 12-mutant sample [measured]: 6 killed by the ordinary tests, 6 survive both, 100 of 349 EVM tests nondeterministic across two unmutated runs; 1 h 32 min.
- Verify [measured, 2026-12-04]:
  - ESLint on every new file passes.
  - A typecheck of the oracle files (strict base config, Node types) passes.
  - The final law run: core 104 passed and 21 failed, the failures only in the two finding laws; settlement 20 of 20 passed.
  - The default `vitest run` include and the package tsconfigs do not reach `packages/*/oracles/`, so CI neither runs nor typechecks the laws.
- Write-up: `docs/plans/oracles-pilot.md`, including an independent Fable review and the revised recommendation.

## Handoff

- **State:** draft PR, not to be merged before 2026-12-17 (release age) and Rafa's approval for CI. No CI workflow changed.
- **Findings for triage** (not fixed here):
  1. SimChain phase one reaches Expired and a two-call Defaulted, where TLA+ and the contract have neither;
  2. SimChain's book keeps the terms' bodies after the final state (ADR-0058 section 3).
- **Resume:** expand by behavior as the plan's recommendation lists. Before retiring any unit test, add the leave-one-file-out replay the plan describes. The replay harness used for the comparison lives outside the repo and is described in the plan.
- **Crow Vault:** recommended a Forge-native plan, no TanStack in the contracts; waiting for Rafa.
