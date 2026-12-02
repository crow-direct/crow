# T-652: CI fails a pull request that leaves a site bundle or pin stale

- **Lane:** shipping (CI)
- **Phase:** 2 (roadmap stage 2)
- **Depends on:** none
- **Paths this task may touch:** `.github/workflows/ci.yml`, `.github/workflows/id-check.yml`, `.github/workflows/dependency-scan.yml`, `site/deploy.mjs`, `tests/site-deploy.test.ts`, `tests/docs-tests.test.ts`, `scripts/health.mjs`, `tests/health.test.ts`, this file. Not `site/buy.mjs` or `site/try.mjs`.
- **Human gate:** yes, `.github/` (Rafa approved on 2026-12-02 in the next-20 session)
- **Status:** done with the merge of pull request 878 on 2026-12-02
- **Agent/session:** a side session of the coordinator, 2026-12-02
- **Roadmap row:** N173, N229, N230
- **Change kind:** 11, CI and repository settings

## What exists

- PR 873 changed code that `site/seller-worker.mjs` bundles and merged with every check green. The bundle and its pin stayed stale until PR 876. Only the site deploy's own pre-check caught it.
- On 2026-11-30 a deploy worktree with stale `packages/*/dist` built bundles from old compiled output.
- N173's change A (crow-private `roadmap/triage/2026-11-25-docs-cleanup.md`, batch b) waited for Rafa: a docs-only pull request ran 5 of the 18 test files that read docs.
- N229 and N230 were proposed in PR 830: Dependabot pull requests fail `id-check`, and a change to a `Cargo.lock` or a nested `osv-scanner.toml` did not start the dependency scan.

## Intent

1. The `static` job runs `node site/build.mjs` after `pnpm typecheck` (`tsc -b`) and fails when any file under `site/` or any `examples/*-pin.ts` changes or appears.
2. `pnpm site:deploy` runs `tsc -b` before the site build, so stale `dist` cannot reach a bundle.
3. The `docs tests` job builds and runs all 18 docs-reading test files plus a guard, `tests/docs-tests.test.ts`, which fails when a test file names a doc and the job does not run it. A pull request that touches a script under `docs/audit/` counts as code.
4. `id-check` skips Dependabot's pull requests. The dependency scan starts on `**/Cargo.lock` and `**/osv-scanner.toml`.

Non-goals: the Fable review's changes B and D; deploys.

## Acceptance criteria

- [ ] CI fails a commit that leaves a bundle stale, and passes once it is reverted.
- [ ] `tsc -b` runs before the site build in `pnpm site:deploy`; a failing `tsc -b` uploads nothing.
- [ ] The guard fails on a docs-reading test the job does not run.
- [ ] `id-check` and `dependency-scan` carry the PR 830 edits.

## Evidence

Measured on this Mac, 2026-12-02:

- `node site/build.mjs` takes 0.97 s after `tsc -b` (23 s) and leaves no diff on main at 134e73bd.
- The 18 docs files, the guard, `health` and `ci-gated` pass: 21 files, 599 passed, 2 skipped, 21 s.
- `tests/site-deploy.test.ts` passes (12 tests), with a new case: a failing `tsc -b` uploads nothing.
- `scripts/health.mjs` `ciAnvilPaths` now reads the anvil job only. It had read every test path in `ci.yml`, so the widened docs job made `tests/outside-scan.test.ts` look anvil-gated.

Measured in CI on PR 878:

- Test commit 6d21c48f changed `packages/settlement/evm/signer-reads.ts` without rebuilding. The new step failed in about 1 s and named `site/seller-worker.mjs`, `site/setup.mjs` and `examples/seller-worker-pin.ts`, the files PR 873 left stale (run 46855197966).
- On the revert, 15353212, the step still failed on `site/try.mjs` and `site/index.html` (run 46857065370). Cause: `try.mjs`'s banner names a source commit that the build checks with `git cat-file` and `merge-base`, and the job's checkout was shallow. The `static` job now fetches full history.
- The dependency scan fails on advisories already in main's lockfiles: cross-spawn 7.0.6, minimatch 11.0.1 and ws 8.21.0 in `pnpm-lock.yaml`, and cross-spawn in `tools/one-click/package-lock.json`. This PR changes no lockfile; the scan ran because the PR edits `dependency-scan.yml`.

## Handoff

The coordinator merges after CI, on Rafa's approval of 2026-12-02. Watch the first docs-only pull request's `docs tests` time; batch b estimated 1 to 1.5 minutes.
