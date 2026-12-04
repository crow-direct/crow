# T-696: Crow Vault's CI compiles only what changed

- **Lane:** infra (Crow Vault repository, rafaeldavid/crest)
- **Phase:** 2
- **Depends on:** none
- **Paths this task may touch:** in rafaeldavid/crest: `.github/workflows/ci.yml`, `foundry.toml` (a `ci` profile, seeds only); in holdback: this file
- **Human gate:** yes, Rafa merges the CI change (change recipe 11)
- **Status:** todo
- **Agent/session:** not started
- **Roadmap row:** N281
- **Change kind:** 11 (CI)

## What exists

- Vault's PR runs take 430 s at the median (30 runs, 0 failed) [measured]. In the 2026-12-02 run, `forge test` took 466 s: compiling 119 files with solc 0.8.28 through the IR pipeline took 388 s, and the 569 tests 75 s [measured, job log].
- The workflow caches nothing. Holdback's contracts, pinned as a submodule, compile again on every run.
- Every Vault test is evidence (`docs/plans/test-burden.md`).

## Intent

Cache forge's `out/` and `cache/` keyed on the Holdback submodule pin and the hash of `src/`, `test/` and `foundry.toml`, with a fallback key on the pin alone so forge recompiles only what changed. Restore on PRs; save on pushes to `main`. Every test keeps running at today's depth.

Non-goals: fewer fuzz runs; dropping `via_ir`.

## Acceptance criteria

- [ ] A PR that changes one test file goes green in about 2 min [measured].
- [ ] A PR that changes a source file recompiles only what depends on it [measured, compile line in the log].
- [ ] A cold cache still passes; the cache never skips a test.

## Out of scope

- Holdback's own `contracts` job, which can take the same cache as a follow-up.

## Evidence

## Decisions

## Handoff
