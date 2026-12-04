# T-681: CI reads its test lists from files outside the workflow

- **Lane:** shipping (CI)
- **Phase:** 2 (roadmap stage 2)
- **Depends on:** none
- **Paths this task may touch:** `.github/workflows/ci.yml`, `ci/anvil-settlement.txt`, `ci/anvil-world.txt`, `ci/docs-tests.txt`, `scripts/health.mjs`, `tests/health.test.ts`, `tests/ci-gated.test.ts`, `tests/docs-tests.test.ts`, `scripts/metrics/ci-runs.mjs` (its copy of the changes job's chain pattern), this file. Not the sibling tasks' files: `site/`, `package.json`, `.gitignore`, `.githooks/`, `scripts/id-check.mjs`, `.github/workflows/dependency-scan.yml`.
- **Human gate:** yes, `.github/` (Rafa approved on 2026-12-04 in the CI rehaul session: "ok fix it across all github repos of this project")
- **Status:** in review
- **Agent/session:** a side session of the CI rehaul coordinator, 2026-12-04
- **Roadmap row:** N173
- **Change kind:** 11, CI and repository settings

## What exists

- `.github/workflows/ci.yml` holds three test path lists: the anvil job's `settlement` and `world` legs, and the `docs tests` job.
- `tests/ci-gated.test.ts` fails when a test file with a gated suite is in no anvil leg and not exempt. `tests/docs-tests.test.ts` fails when a test file reads docs and the `docs tests` job does not run it. Both read the lists from `ci.yml`, so a new gated or docs-reading test needed a `.github/` edit, which is a human-gated path.
- The CI review (crow-ops-private `roadmap/plans/2026-12-04-ci-rehaul.md`, recommendation 3, PR 931) measured 6 of 34 failed `ci` runs on pull requests from 2026-11-26 to 2026-12-03 on these two guards. Branch t-649-inbox-robot failed 4 times in 35 min on one list.

## Intent

The lists move to `ci/anvil-settlement.txt`, `ci/anvil-world.txt` and `ci/docs-tests.txt`, one path per line. The workflow reads them; the guards and `scripts/health.mjs` read the same files. Adding a gated or docs-reading test then means one line in a `ci/` file, outside `.github/`. The guards keep the lists complete and correct, so no test drops out unseen.

Non-goals: which tests run where; the other recommendations of the CI review.

## Acceptance criteria

- [x] The anvil matrix reads `ci/anvil-settlement.txt` and `ci/anvil-world.txt`; the `docs tests` job reads `ci/docs-tests.txt`. The anvil legs keep the "must not skip" check. The guards fail on an empty list, so the workflow carries no check of its own.
- [x] `ci.yml` names no test path. `tests/ci-gated.test.ts` fails if it does, or if it stops naming a `ci/` list.
- [x] `scripts/health.mjs` (`readCiPaths`, which replaces `ciAnvilPaths` and its parser of the workflow), `tests/ci-gated.test.ts`, `tests/docs-tests.test.ts` and `tests/health.test.ts` read the list files.
- [x] The guards fail when a gated or docs-reading test is missing from its list, and when a list names a path that does not exist.
- [x] A pull request that changes a file under `ci/` runs the anvil job (the changes job's chain pattern names `ci/`).
- [x] CI on this PR: a test commit that adds a gated test listed only in a `ci/` file passes; a commit that leaves it out fails `ci-gated`.

## Evidence

Measured on this Mac, 2026-12-04:

- `pnpm vitest run tests/ci-gated.test.ts tests/docs-tests.test.ts tests/health.test.ts tests/metrics/ci-runs.test.ts`: 4 files, 24 tests passed, 0.9 s.
- With `examples/signer-anvil.test.ts` removed from `ci/anvil-world.txt`, `ci-gated` failed: "every gated test file is named in CI or exempt here with a reason" listed that file.
- With `examples/nope.test.ts` added to `ci/anvil-world.txt`, `ci-gated` failed: "the anvil lists name test paths that exist" listed that path.
- With `tests/outside-scan.test.ts` removed from `ci/docs-tests.txt`, `docs-tests` failed: "runs every test file that names a doc" listed that file.

- `pnpm typecheck && pnpm test` at 84fee5cd: typecheck passed. 7,443 tests passed; 4 failed in files this change does not touch or import, with the Mac's load average at 100 to 131: `tests/infra-host.test.ts`, `examples/buyer-signer-outcome.test.ts` (fast-clock case), `packages/judgment/src/screen.test.ts` (9 MB spaced letters), `apps/adjudicator/src/hung-read.test.ts`. Run alone, the first three passed. `hung-read.test.ts` failed one case ("the pass did not return within 2000 ms") in 1 of 3 runs alone, so it is load-sensitive [measured]. These are defects for the flaky-test lane, not passes.

Measured in CI on PR 934, 2026-12-04:

- Green: run 47311183132 at fcc847f1, the final code plus `tests/ci-lists-proof.test.ts` (a `describe.runIf` suite) listed only in `ci/anvil-settlement.txt`. Every job passed; the settlement leg ran the proof test and 27 files with none skipped.
- Red: run 47313395226 at 5abddde9, the same test in no list. Only `test (4/4)` failed, and `check` with it: `ci-gated`, "every gated test file is named in CI or exempt here with a reason", listed `tests/ci-lists-proof.test.ts`.
- The commit after 5abddde9 removes the proof test; `ci/anvil-settlement.txt` again holds its two paths from main.

## Handoff

- The coordinator merges after CI, on Rafa's approval of 2026-12-04.
- Left for after T-680 merges: T-680 removes `examples/seller-worker-pin.ts`, which makes the `'examples/*-pin.ts'` path in the static job's "site bundles and pins match the source" step dead. On main the pin file still exists, so this PR keeps the path; the PR that lands second, or a one-line follow-up, drops it.
- `scripts/metrics/ci-runs.mjs` mirrors the changes job's chain pattern, and `tests/metrics/ci-runs.test.ts` checks that the two match, so its pattern gained `ci/` too.
- Out of date after the merge, in another lane's doc: `docs/team.md`, Rules and checks, the row for `tests/ci-gated.test.ts`, says the workflow's anvil job names each gated test. It should say `ci/anvil-settlement.txt` or `ci/anvil-world.txt`. The task files that tell a session to edit `ci.yml` for a gated test (T-365, T-439) are dated records and stay.
