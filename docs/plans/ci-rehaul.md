# CI rehaul plan, 2026-12-03

**State: approved, in progress.** Rafa approved carrying it out on 2026-12-04 ("ok fix it across all github repos of this project"). Recommendations 1 and 2 are T-680 (PR 937) and T-685 (PR 939); 3, 4, 6 and 7 are T-681, T-682, T-683 and T-684, each in its own session. Recommendation 5 changed to leaving the setting off, on the coordinator's rule of 2026-12-04. Merged so far: PRs 940, 935, 934, 937 and 946.

## Summary

From 2026-11-26 to 2026-12-03 21:40 UTC, 34 of 154 finished `ci` runs on pull requests failed (22 %) [measured]. Only 6 of the 34 caught a real defect, and 3 of those 6 were Dependabot updates. 27 failed for process reasons: generated files that went stale, lists that tests check by hand, gitleaks false positives, flaky tests and a task-number collision. No run on `main` failed: 0 of 82 push runs [measured].

Four changes remove most of the process failures:

1. **Stop committing the bundles that change with every package edit.** `pnpm build` and the site deploy build them; the certified release builds `certified.json`. Removes 7 of the 34 failures, and stops one merge from making every other open PR stale.
2. **A one-minute local check before each push** (`pnpm precheck`, run by a pre-push hook and by `/verify`). It catches the list, gitleaks, bundle and ID failures before CI does: up to 23 of the 34 [inferred].
3. **Move CI's test lists out of `ci.yml`.** Adding a gated test then edits a list file, not a workflow that needs Rafa. 6 failures came from those lists, 4 of them on one branch.
4. **Reserve task numbers as tags in the public repository,** so `id-check` can refuse an unreserved number before it collides.

With all four in place, the expected failure rate falls from 22 % to about 6 %: the real defects and the flaky tests [guessed, from this week's mix].

## Data

- **Source:** every Actions run of `rafaeldavid/crow` created from 2026-11-26 to 2026-12-03 21:40 UTC (1,087 runs), each failed `ci` run's jobs and failed-step logs (`gh run view --log-failed`), the jobs of every finished `ci` run (2,967 jobs), the `main` ruleset and code scanning alerts. Read only, on 2026-12-03.
- **Raw files:** the session's scratch folder (`runs.tsv`, `failed-jobs.tsv`, `jobs.tsv`, `logs/`), not committed. The appendix lists every failed run.
- **Reruns:** 0. No run in the window has `run_attempt` above 1 [measured]. Sessions pushed fixes instead of rerunning.
- **Volume by day** (failed / finished `ci` PR runs): 11-26 0/20, 11-29 0/1, 11-30 8/42, 12-01 0/4, 12-02 12/44, 12-03 14/43 [measured].

### Failed `ci` runs by cause

Each run counts once, under the cause that failed it first. "Also" names a second cause in the same run.

| Cause | Runs | Share | Kind |
| --- | --- | --- | --- |
| Real defect caught | 6 | 18 % | real (3 Dependabot, 3 agent PRs) |
| Hand-kept list out of date (cut-feature list, CI's anvil and docs-tests lists) | 10 | 29 % | process |
| Generated files stale (site bundles 7, `site/llms.txt` copies 2) | 9 | 26 % | process |
| gitleaks false positive on a test constant | 3 | 9 % | process (also in 2 more runs) |
| Flaky test | 3 | 9 % | defect in the test |
| Runner network (solc download) | 1 | 3 % | infrastructure, fixed by T-657 |
| Task-number collision | 1 | 3 % | process (also in 1 more run) |
| A check proving itself on purpose (T-652's test commit) | 1 | 3 % | intended |
| **Total** | **34** | | process 27, real 6, intended 1 |

The real defects: a `@noble/curves` major update that broke imports (Dependabot, 1 run); a grouped update that carried two `@noble/curves` versions and lost `viem` (Dependabot PR 903, 2 runs); T-667's schema change before its fixes (1 run); a stack overflow in the release-letter parser on deep nesting, on both branches the collided number produced (2 runs).

### The coordinator's four observations, checked

1. **Stale committed bundles: confirmed** [measured]. Stale bundles failed 8 runs, 7 of them first, on PRs 893, 920, 921, 922, 924, 925 and 927. PR 930's rebuilds fall after this window's end. The check is new: T-652 added it on 2026-12-02 (PR 878). Before that, stale bundles merged green and only the deploy's own pre-check caught them. `node site/build.mjs` takes about 1 s in CI [measured, step time in run 47129151542].
2. **Stale branches can break `main`: possible, not seen.** 0 of 82 push runs failed in the window [measured]. The ruleset has `strict_required_status_checks_policy: false` and `allow_update_branch: false` [measured], so a branch behind `main` can merge. The coordinator's rule since tonight (refuse a branch behind `main`) covers it by hand.
3. **Task-number collisions: confirmed, smaller than it felt.** 1 `ci` run and 3 `id-check` runs failed on a duplicate number (T-665 twice, T-670 once). The cost was the renames: T-670 became T-676 and T-671 became T-677, each a second CI round [measured]. The other 4 `id-check` failures were a PR that named no task (3) and a malformed "Roadmap row" line (1).
4. **Docs-path tests, a timing test and CodeQL: partly.** Tests that check hand-kept lists failed 10 runs. The timing test was `apps/demo-cloud/src/limits.test.ts`, fixed by T-646 on 2026-11-30. CodeQL failed no run and opened no alert since 2026-11-25 [measured].

### Other workflows in the window

| Workflow | Failed / finished | Cause |
| --- | --- | --- |
| `id-check` | 7 / 237 | 3 collisions, 3 PRs that named no task, 1 row-line shape |
| `dependency-scan` | 10 / 29 | all one advisory (RUSTSEC-2026-0620, `curve25519-dalek` 4.1.3 in `tools/envelope-proof/methods/guest/Cargo.lock`) that no PR introduced; it failed every PR touching a manifest until PR 879's override |
| `runner-install` | 7 / 66 | 6 on one branch (T-659) while it built the heartbeat, 1 on Dependabot PR 903: real |
| `walkthrough` | 1 / 150 | Dependabot's `@noble/curves` break: real |
| CodeQL (default setup) | 0 / 269 | none |

### Time per job

Run time is from the job's start to its end; queue is from its creation to its start [measured, `jobs.tsv`].

| Job | Event | Runs | Run p50 | Run p90 | Queue p90 |
| --- | --- | --- | --- | --- | --- |
| anvil tests, world | PR | 111 | 7 min 10 s | 8 min 0 s | 1 min 38 s |
| anvil tests, settlement | PR | 111 | 6 min 14 s | 6 min 31 s | 41 s |
| test (4 shards) | PR | 556 | 3 min 52 s | 4 min 50 s | 54 s |
| typecheck, lint, spec, snap | PR | 139 | 1 min 24 s | 1 min 36 s | 46 s |
| contracts (forge test) | PR | 9 | 11 min 57 s | 13 min 30 s | 3 min 46 s |
| formal (TLC) | PR | 9 | 6 min 47 s | 6 min 57 s | 4 min 59 s |
| formal (TLC) | push | 4 | 25 min 13 s | 27 min 53 s | 24 s |
| contracts (forge test) | push | 69 | 11 min 23 s | 13 min 16 s | 42 s |

- **A PR run** takes 7 min 25 s from push to its last job (p50), 10 min 55 s (p90), 18 min 26 s at most, over 154 runs. The world anvil suite sets it.
- **A push run on `main`** takes 11 min 13 s (p50) and 14 min 38 s (p90). `forge test` sets it.
- **Each job builds again:** `pnpm build` takes about 35 s in each of the 7 jobs that run it.
- Speed is not what fails PRs. A rejected PR costs a session one more round of about 7 to 11 min plus the tokens it spends waiting and fixing.

## What depends on the committed bundles

`site/build.mjs` writes 22 files under `site/` and `examples/seller-worker-pin.ts`. They fall into three groups [measured from `site/build.mjs`, `site/deploy.mjs`, `site/certified.mjs`]:

| Group | Files | Changes when | Who reads the committed copy |
| --- | --- | --- | --- |
| Pinned one-command tools | `try.mjs`, `buy.mjs`, `try-sell.mjs`, `try-judged.mjs`, `try-reclaim.mjs`, `preflight.mjs` | only on a deliberate change to `examples/`; `try.mjs` names its source commit | agents pin their SHA-256 (`site/llms.txt`, the certified set); `buy.mjs` and `try.mjs` change only on Rafa's word |
| Fast-moving bundles | `seller-worker.mjs`, `setup.mjs`, `take.mjs`, `serve.mjs`, `examples/seller-worker-pin.ts`, `certified.json` | any change to `packages/settlement`, `packages/judgment`, `packages/core` or `examples/` they import | the deploy copies them into its upload after checking they equal a fresh build; tests compare them with a fresh build; `setup-cloudflare.ts` imports the pin; the certified release uploads `certified.json` from `main` |
| Pages | `index.html`, `home.css`, `home.js`, `404.html`, `trust.*`, `status.*`, `legal.*`, `pages.css` | `site/llms.txt` or the page code | nothing: the deploy writes its own copies into its output folder |

- **The partner pages** (the robot buyer's `serve.mjs`, partner C's `setup.mjs`) pin the SHA-256 of the live file at `crow.direct`. Each deploy repins them, and crow-private's `control/check-pinned-pages.mjs` compares the pin with the live file. Neither reads the committed copy [inferred from the stable pass note of 2026-12-03, step 5].
- **The certified set** is a signed tag on a commit plus a GitHub release whose asset is `site/certified.json`. Anyone can rebuild the asset from the tagged commit, because the build is deterministic: CI rebuilds on Linux the bundles a Mac committed and gets the same bytes on every green run [inferred from the passing bundle check].
- **The chain of hashes:** `packages/*` → `seller-worker.mjs` → its pin → `setup.mjs` → `certified.json`. One line changed in settlement code changes four committed files. That is why the bundles go stale on almost every package PR.

## Recommendations

One recommendation per problem, cheapest first within each.

### 1. Stale generated files: stop committing the fast-moving bundles

- **Change:** remove the fast-moving bundles and the pages from git and list them in `.gitignore`. `pnpm build` becomes `tsc -b && node site/build.mjs`, so every CI job and every local build has them. The deploy writes fresh output into its upload folder instead of copying committed files. `node site/certified.mjs release` builds `certified.json` from a clean build of the release commit and attaches that file to the signed release. The seller-worker pin stops being an imported TypeScript file: the bundler writes the hash into `setup.mjs` at build time.
- **Keep committed:** the pinned one-command tools. They change rarely and on purpose, and `try.mjs` must name its source commit. The existing CI step still fails a PR that leaves one of them stale, with no workflow edit: `git status` does not list ignored files.
- **Tests:** "the committed bundle equals a fresh build" becomes "two builds give the same bytes", which keeps the reproducibility claim. The anvil tests run the built files.
- **Measured need:** 7 failed runs this week, plus a rebuild commit on every open package PR after each merge. PR 930 needed two.
- **Cost:** about one session in the site lane, 2 PRs (below). No `.github/` change.
- **Risk: medium.** It touches the deploy and the certified release, which reach outside the repository when Rafa runs them. Mitigation: the first deploy after it runs `site/build.mjs --out` and compares hashes with the live site before uploading; the release steps stay printed for Rafa, never run.
- **Rejected: a bot that commits rebuilt bundles to PR branches.** It needs a write token in a workflow that PR code can reach, on a public repository. Commits pushed with `GITHUB_TOKEN` start no CI run, and every merge would make the bot push to every open PR again.

### 2. Lists out of date, gitleaks and IDs found late: a one-minute local check

- **Change:** `pnpm precheck` runs `tsc -b`, the bundle staleness check, `scripts/id-check.mjs` against the branch, the list guards (`tests/cut-feature-alignment.test.ts`, `tests/ci-gated.test.ts`, `tests/docs-tests.test.ts`, `tests/id-check.test.ts`, `tests/record-copies.test.ts`) and gitleaks over `origin/main..HEAD` when gitleaks is installed. `pnpm install` sets `core.hooksPath` to a committed `.githooks/` folder whose `pre-push` hook runs it. `/verify` runs it too.
- **Measured need:** of the 34 failures, 10 list, 3 gitleaks, 9 generated-file and 1 ID failure are each a check this command runs. They took a CI round of 7 to 11 min each.
- **Cost:** small. One PR, no `.github/` change. Target under 60 s: typecheck 22 s, the guard tests a few seconds each [measured in CI, step times].
- **Risk: low.** A session can skip the hook with `--no-verify`; briefs forbid it, and CI stays the gate.

### 3. CI's test lists live in a workflow file: move them out

- **Change:** the anvil suites' paths and the docs-tests job's paths move from `ci.yml` into `ci/anvil-settlement.txt`, `ci/anvil-world.txt` and `ci/docs-tests.txt`. The jobs read them; `scripts/health.mjs` and the two guards read the same files. The guards still fail when a gated or docs-reading test is missing from its list, so no test can drop out unseen.
- **Measured need:** 6 failed runs (5 `ci-gated`, 2 `docs-tests`, one run had both). Branch t-649-inbox-robot failed 4 times in 35 min on one list: a new gated test needed a `.github/` edit.
- **Cost:** small. One `.github/` PR for Rafa.
- **Risk: low.** Choosing which tests run moves out of the gated folder. The guards keep the lists complete, and removing a file from a list fails them.

### 4. Task-number collisions: public reservation tags

- **Change:** `roadmap/ids.mjs reserve` (crow-private) also pushes an annotated tag `task/T-nnn` to `rafaeldavid/crow`, with the short slug and the session in its message. A tag push fails when the tag exists, so the first session wins atomically. `scripts/id-check.mjs` refuses a new task file whose number has no tag, read with `git ls-remote` (public, no token, no workflow change). A tag ruleset on `task/*` blocks updates and deletions.
- **Also:** the three-digit range runs out in about 16 days at this week's pace of about 14 numbers a day, because the top hundred numbers are kept for fixtures [inferred from T-634 on 2026-11-30 and T-677 on 2026-12-03]. `id-check` and `ids.mjs` match three digits only (`T-(\d{3})`). The same PR teaches both four digits.
- **And:** `ids.mjs` counts any T-number written in any PR's title, branch or body as used. On 2026-12-04 this plan's PR body named the last three-digit number in prose, and `reserve` refused every session until the body changed [measured]. Reservation tags make the tag the source of truth, so prose stops counting.
- **Measured need:** 4 failed runs and 2 renames this week; the crow-private triage note of 2026-12-03 shows that the brief rule alone already failed.
- **Cost:** small. One PR in each repository, one ruleset setting for Rafa.
- **Risk: low.** The tags are public and carry only the number and the branch slug, which branch names already show. Slugs must not name a customer (`customer-names-private`). The certified release uses `--latest`, so the extra tags do not change it [inferred].
- **Rejected: a reservations file in the public repository.** Every reservation would need a PR, and two sessions reserving at once would conflict.

### 5. Branches behind `main`: do not require them up to date

- **Decision (coordinator, 2026-12-04):** leave `strict_required_status_checks_policy: false`. The coordinator merges a PR once it is green and mergeable, then watches `main`'s CI. A PR is not brought up to date before it merges.
- **Why:** with the generated bundles out of git (recommendation 1), two green PRs rarely conflict in a way only a rebuild shows. Requiring up to date makes every merge re-run every other open PR's CI, 7 min 25 s at p50. On 2026-12-04, bringing six PRs up to date one at a time took most of a day, and two out-of-turn merges put one PR behind twice [measured].
- **The safety net:** `main`'s push run. 0 of 82 push runs failed from 2026-11-26 to 2026-12-03 [measured]. A red `main` gets a fix PR first, before any other merge.
- **Revisit when:** `main`'s push run fails twice in a week from merging a PR that was behind.
- **Not available either way: GitHub's merge queue.** It needs a repository owned by an organization, and `rafaeldavid` is a user account [documented, GitHub docs; measured, `gh api users/rafaeldavid`].

### 6. Dependency scan: fail a PR only on what it adds

- **Change:** the PR scan scans the base and the head lockfiles and fails only on advisory IDs the head adds. A daily scheduled scan of `main` fails on any advisory, so a new advisory on an existing package shows within 24 h.
- **Measured need:** 10 of 29 PR scans failed on one advisory no PR introduced.
- **Cost:** small. One `.github/` PR for Rafa.
- **Keep in full:** any package new to the lockfile and any package listed in `minimumReleaseAgeExclude` is scanned in full, because the release-age rule is the control against a poisoned release (the oracles pilot, PR 933, citing GHSA-g7cv-rxg3-hmpx).
- **Risk: medium.** A new advisory waits up to 24 h for the daily scan instead of failing the next PR. Gitleaks and CodeQL stay as they are.

### 7. Flaky tests: root-cause, no general quarantine

- **Change:** two tasks for the two flaky tests still open [inferred: no fix landed since]:
  - `packages/settlement/evm/deploy-script.test.ts`: "forge create DrandQuicknetBeacon at nonce 2 failed: contract was not deployed", run 46387907654, passed on the next commit with no related change.
  - `examples/deal-record.test.ts`, "retries a 429 and a 500 on the events read", run 46434722173, passed on the next commit, which changed only `spec/`.
- **Quarantine:** not recommended as a standing mechanism, under the rule that an intermittent failure is a defect. If Rafa wants one for a test that fails unrelated PRs, it takes a task number and a 72 h deadline in `tests/quarantine.json`, and a guard fails once the deadline passes.
- **Cost:** two product-lane tasks, no CI change.
- **Risk: low.**

### 8. Later, for speed: split the world anvil suite

- **Change:** split `anvil tests, world` (14 files, 7 min 10 s) into two jobs of about 3.5 min, and share one `pnpm build` output between jobs as an artifact.
- **Expected:** a PR run's p50 from 7 min 25 s to about 5 min [guessed].
- **Cost:** one `.github/` PR. Do it after 1 to 6, once the failure rate is measured again.

### 9. Later, off the PR path: one nightly workflow for slow checks

From the oracles pilot (T-679, draft PR 933, `docs/plans/oracles-pilot.md`), reviewed independently there.

- **Change:** one nightly workflow, never per PR: the laws on random seeds; `oracle-gaps` on owned files with a scrubbed environment; the existing `contracts` `mutate.mjs --quick`; and a run-twice determinism check of the EVM suite that files a task for each test whose result differs.
- **Measured need:** `oracle-gaps` ran the 25-file EVM suite in `packages/settlement/evm` twice on unchanged code (349 tests, 579 s and 590 s) and marked 100 tests as differing between runs, in outcome or in traced coverage; the pilot did not split the two [measured by the pilot, 2026-12-04]. That is a larger flakiness signal than the 3 flaky tests CI showed this week.
- **Measured cost:** `oracle-gaps` on `state.ts` took 2 h 18 min on 8 cores; laws only on `evm-settlement.ts` took 21 min.
- **Gate later, with Rafa's yes and after 2026-12-17 (the pnpm release age):** the laws on fixed seeds as one step of the `static` job, about 20 s. Before that: give `packages/*/oracles/` a tsconfig so `tsc -b` checks them, and fix or exclude the two laws that fail on purpose today.
- **Not done:** no unit test retires to save CI time. The world anvil suite sets the PR wait, and on `state.ts` the unit tests kill 948 planted bugs the laws miss [measured by the pilot]. Forge tests stay.

## Order of work

Small PRs, each proven by a named CI run. "Rafa" marks a PR that needs his approval under change recipe 11.

| # | PR | Lane | Proof (the CI run) |
| --- | --- | --- | --- |
| 1 | `pnpm precheck` and the pre-push hook (rec. 2) | tooling | a green run; the PR's Evidence shows the hook refusing a commit that leaves a list stale, locally |
| 2 | Determinism test, and `pnpm build` runs `site/build.mjs` (rec. 1, part a) | site | a green run, with the test building twice and comparing bytes |
| 3 | Fast-moving bundles and pages out of git; deploy and certified release build fresh (rec. 1, part b) | site | a test commit that changes `packages/settlement` only goes green; the deploy's `--out` build matches the live hashes, run locally |
| 4 | CI test lists move to `ci/*.txt` (rec. 3), Rafa | CI | a test commit adding a gated test with only a list edit goes green; a commit leaving it out fails `ci-gated` |
| 5 | Reservation tags, four-digit IDs (rec. 4), plus Rafa's tag ruleset | tooling, both repos | a test PR with an unreserved number fails `id-check`; it passes after `reserve` |
| 6 | Dropped: no "require up to date" (rec. 5) | none | `main`'s push runs stay green |
| 7 | Dependency scan on the PR's additions, daily scan of `main` (rec. 6), Rafa | CI | a test PR adding a package with a known advisory fails; a PR touching `package.json` only passes while an old advisory sits in `main` |
| 8 | Two flaky-test tasks (rec. 7) | settlement, examples | each fix's run, plus 20 local repeats of the test passing |
| 9 | Measure again a week after 1 to 7, with this plan's method; then decide on rec. 8 | metrics | the new failure table |
| 10 | Nightly slow checks (rec. 9), Rafa; after PR 933 lands | CI | one nightly run with its determinism list and mutation scores |

PRs 1, 4, 5 and 7 touch separate files and can run in parallel. PR 3 follows PR 2.

## Appendix: every failed `ci` run on a pull request, 2026-11-26 to 2026-12-03

| Run | Created (UTC) | Branch | Cause | Failed check |
| --- | --- | --- | --- | --- |
| 46385466498 | 11-30 08:52 | t-634-agg-7 | list | cut-feature known list |
| 46386509147 | 11-30 09:00 | t-634-agg-7 | list | cut-feature known list |
| 46387907654 | 11-30 09:09 | t-634-agg-7 | flaky | `deploy-script.test.ts`, contract not deployed |
| 46396039520 | 11-30 10:01 | t-636-strip-code-comments | generated (inferred) | `setup.test.ts` resume case; fixed by a bundle rebuild |
| 46398860650 | 11-30 10:19 | t-637-remove-frozen-test | list | `ci-gated` |
| 46422376166 | 11-30 12:49 | t-638-seed-permit2 | list | cut-feature known list |
| 46434722173 | 11-30 14:03 | t-638-sync-v0.20011 | flaky | `deal-record.test.ts`, 429 retry |
| 46494665378 | 11-30 19:23 | t-645-erc1271-read-callback | flaky | `limits.test.ts`, off by one second; fixed by T-646 |
| 46855197966 | 12-02 09:51 | t-652-stale-bundle-ci-check | intended | the new bundle check on its own test commit |
| 46860641425 | 12-02 10:23 | t-649-procurement-runner | generated; also gitleaks | `record-copies`, `site/llms.txt` |
| 46861748405 | 12-02 10:29 | t-649-runner-contract | generated | `record-copies`, `site/llms.txt` |
| 46864276814 | 12-02 10:44 | t-649-procurement-runner | gitleaks | test token in `tools/procure/procure.test.ts` |
| 46870047787 | 12-02 11:19 | t-r17-extras | infrastructure | `forge build`: error decoding response body; fixed by T-657 |
| 46882367698 | 12-02 12:33 | dependabot (npm) | real | `@noble/curves` imports gone |
| 46913398874 | 12-02 15:20 | t-658-serve-answers-proposals | generated | `setup.mjs`, `serve.mjs` stale |
| 46913898871 | 12-02 15:23 | t-649-inbox-robot | list | `ci-gated` |
| 46916336145 | 12-02 15:34 | t-649-inbox-robot | list | `ci-gated` |
| 46918094562 | 12-02 15:43 | t-649-inbox-robot | list | `ci-gated` |
| 46921038258 | 12-02 15:58 | t-649-inbox-robot | list | `ci-gated` |
| 46957055479 | 12-02 19:53 | t-no-comments-guard | list | cut-feature known list, `docs-tests` |
| 47062341945 | 12-03 07:58 | dependabot PR 903 | real | two `@noble/curves` versions, `viem` unresolved |
| 47107479929 | 12-03 12:37 | t-n277-agent-selection-benchmark | collision | T-665 has two task files |
| 47122621054 | 12-03 14:04 | dependabot PR 903 | real | as above |
| 47124730498 | 12-03 14:16 | t-667-sealed-notes | real; also generated | schema 0.17 fixes, bundles stale |
| 47133608713 | 12-03 15:01 | t-667-hashed-terms | generated; also list | bundles stale, `ci-gated` |
| 47179656239 | 12-03 18:57 | t-668-fast-listing (PR 922) | generated | bundles stale |
| 47185838798 | 12-03 19:30 | t-671-judge-pin-check | generated; also list | bundles stale, `docs-tests` |
| 47185979259 | 12-03 19:31 | t-672-inbox-retry | generated | bundles stale |
| 47186511179 | 12-03 19:34 | t-670-release-letter | real; also collision | parser stack overflow; T-670 has two task files |
| 47186590543 | 12-03 19:35 | t-675-deal-keys | generated; also gitleaks | bundles stale |
| 47186796269 | 12-03 19:36 | t-676-release-letter (PR 928) | real | parser stack overflow |
| 47188991482 | 12-03 19:48 | t-675-deal-keys | gitleaks | `DealKey` test digest |
| 47191416317 | 12-03 20:01 | t-669-retention-residuals (PR 929) | list | cut-feature known list |
| 47192981546 | 12-03 20:10 | t-675-deal-keys | gitleaks | `DealKey` test digest |
