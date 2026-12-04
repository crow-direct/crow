# Test-burden plan, 2026-12-04

**State: started.** Rafa set four targets on 2026-12-04 for holdback, Crow Vault and Gofer. This plan ranks the levers that reach them by measured impact, keeps every piece of security and audit evidence, and queues the work as task files T-687 to T-698 (roadmap row N281). The first three pieces are this plan, the brief rule with the test classes file (T-687), and the token split by test class (T-688).

## Summary

- **The cost sits in the loop around tests, not in test lines** [measured, research pass of 2026-12-04]. Running tests is 8 of the 13 points of token cost, test code caused 16 of 34 failed PR runs without catching a product defect, and one anvil file sets the PR wait.
- **Time to green has one long pole.** `apps/demo-cloud/src/timeouts.anvil.test.ts` ran for 476 s of the world anvil suite's 512 s in run 144991009501 [measured]. Its four tests wait for real deadlines on a chain that mines a block a second. Three settlement files take about 180 s each [measured, job 144991009511].
- **The targets need structural changes:** tests that agents run once and quietly, per-PR test selection with full runs on `main` and nightly, a chain clock that jumps instead of waiting, and tests that run from source without a build.
- **Evidence stays.** No evidence test retires before the outside audit reports, Forge tests stay (Rafa, 2026-12-04), every evidence test runs on every push to `main` and nightly at full depth, and an evidence assertion changes only with a decision ID.
- **Confidence** [guessed]: 70% for time to green, 60% for the flake rate, 50% for test lines per PR and 40% for the token share, within the first quarter of 2027.

## Targets

| Metric | Today [measured] | Research floor | Target | Measured by |
| --- | --- | --- | --- | --- |
| Tests' share of task-session token cost | 13%; 27% at the 90th percentile | 10%; 20% | under 2% | `scripts/test-tokens.mjs` (T-688) |
| Test lines added per source PR, median | 112, against 50 source lines | 75 | 10 | T-698 |
| PR runs failed by a flaky test | 1.9% (3 of 154) | under 1% | under 0.5% | T-698 |
| Time to green, PR run, median | 7 min 25 s | 5 min | 2 min or less | `scripts/metrics/ci-runs.mjs` (T-681), T-698 |

How each metric is counted:
- **Token share.** A model call's cost, at list price, is split evenly across the tool calls it issued. A test call runs tests, or reads or writes a file that `ci/test-classes.txt` classes as a test; a call that mixes test and source files counts half. A task session is one with a source write and a test run. T-688 reports it per change (the task ID in the branch or the agent's description), per week and at the 90th percentile.
- **Test lines.** Lines added to test files of any class in merged PRs that change source code, median per PR. Snapshots that `pnpm snap` writes count apart, and evidence lines are reported beside the total. Evidence is never cut to meet the target: if evidence lines alone hold the median above 10, the budget yields.
- **Flaky.** A PR run that failed on a test, where the next run on a commit that changes neither the test nor anything it imports passed.
- **Time to green.** Median, over successful `ci` PR runs in a rolling week, from the run's creation to its last job's end. Queue time counts.

## Where the time and tokens go

### A PR run, today

40 successful PR runs to 2026-12-04 [measured, job times from the GitHub API]:

| Job | Runs in 40 | p50 | Of which |
| --- | --- | --- | --- |
| anvil, world | 26 | 485 s | tests 427 s; `pnpm build` 34 s |
| anvil, settlement | 26 | 378 s | tests 308 s; `pnpm build` 29 s |
| test, 4 shards | 34 | 247 s | tests 145 to 214 s; `pnpm build` 30 s |
| typecheck, lint, spec, snap | 34 | 90 s | typecheck 29 s, snap 18 s, lint 14 s |
| docs tests | 6 | 78 s | `pnpm build` 36 s; tests 25 s |
| contracts (forge test) | 1 | 512 s | forge test 491 s |
| formal (TLC) | 1 | 319 s | model check 312 s |

- **Wall time:** p50 502 s, p90 885 s. The `check` job finished last in all 40, behind the anvil jobs.
- **Queue:** each job waits 41 s to 1 min 38 s at the 90th percentile [measured, CI rehaul plan]. A user-owned repository on GitHub's free runners shares a cap on parallel jobs, so more shards can mean more queue.
- **The world suite's files** [measured, run 144991009501]: `timeouts.anvil.test.ts` 476 s over 4 tests, `one-world.anvil.test.ts` 110 s, `registration.anvil.test.ts` 81 s, `e2e-adjudicator.test.ts` 67 s, the other 10 files under 45 s each.
- **The settlement suite's files** [measured, run 144991009511]: `sync.test.ts` 184 s, `deploy-script.test.ts` 182 s, `attack-t230.test.ts` 169 s, the other 22 files under 52 s each.

### The other repositories

| Repository | PR runs | Failed | p50 | Where the time goes |
| --- | --- | --- | --- | --- |
| Crow Vault | 30 | 0 | 430 s | `forge test` 466 s, of which compiling 119 files through the IR pipeline takes 388 s and the 569 tests 75 s [measured, 2026-12-02 run] |
| Gofer | 30 | 2 | 59 s | no step over 3 s [measured] |

Vault's CI caches no build output, so every PR compiles Holdback's contracts again.

### Tokens

From the research pass (44 task sessions over 7 days) [measured]:
- **Running tests: 8 points.** Each run is one model call at the session's full context, plus the output it adds to every later call.
- **Reading and writing tests: 5 points.** The median source PR adds 112 test lines and edits 1 existing test file, 7 at the 90th percentile. Test files hold 1,503 local helpers under 771 names.
- `vitest list` prints a file's test titles at one seventh of the bytes of opening it.

## Levers, ranked by measured impact

| # | Lever | Moves | Measured basis | Expected [label] | Cost | Gate | Task |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | The chain clock jumps instead of waiting, in the time-bound anvil tests | time to green, flakes | one file is 476 of 512 s | world suite under 2 min of test time [inferred] | M; evidence setup changes, assertions kept | one red-team review; Rafa for the CI split | T-692 |
| 2 | Agents run the tests beside the change once, quietly, and CI runs the rest | token share | test runs are 8 of 13 points | runs from 8 to about 1 point [guessed] | S | none | T-689 |
| 3 | Per-PR selection by changed files, unit and anvil; everything on `main` and nightly | time to green | anvil ran on 26 of 40 runs; a replay of 61 PRs cut unit time 32% | median PR skips anvil [guessed] | M | Rafa (CI) | T-691 |
| 4 | Split the slow anvil files into parallel jobs by test | time to green | 3 settlement files take about 180 s each | settlement suite about 1 min per job [inferred] | S | Rafa (CI) | T-692 |
| 5 | The brief rule: one test per acceptance criterion, a new case is a table row | test lines, token share | 112 lines per PR; 5 points reading and writing | lines per PR to about 30, then lower with tables [guessed] | S | none | T-687 |
| 6 | Tests run from source, with no build step in test jobs | time to green | `pnpm build` is 29 to 36 s in each of 7 jobs | 30 s off every test job [measured basis, inferred saving] | M | Rafa (CI part) | T-690 |
| 7 | Cache forge build output, keyed on the sources | time to green (Vault, contracts) | Vault compiles for 388 of 466 s | Vault PR run about 2 min on a test-only change [inferred] | S | Vault CI | T-696 |
| 8 | Make the ten slowest unit files fast | time to green | 10 of 392 files take 63% of unit time | unit shard about 1 min [guessed] | M | none | T-693 |
| 9 | Seeds fixed by the commit on PRs, random seeds nightly, and a 72-hour deadline for a flaky test | flakes | 3 flaky runs in 154; 100 of 349 EVM tests differed across two runs | flakes under 0.5% [guessed] | S | Rafa (CI) | T-694 |
| 10 | The token split by test class, per change | all, as the gauge | none today | every change shows its test share | S | none | T-688 |
| 11 | Evidence guards: no hand edit of a snapshot, no evidence deletion without a trailer | evidence safety | ImpossibleBench: models that cheat mostly edit the tests | lower risk, no metric change | S | Rafa (settings, CI) | T-695 |
| 12 | Metrics and budgets on Crow Control | all, as the gauge | none today | weekly numbers without a session | M | none | T-698 |

Gofer gets levers 2, 5 and 10 (T-697). Its CI already takes 59 s.

What is not on the list:
- **Deleting tests for speed.** The world anvil suite sets the wait, and on `state.ts` the unit tests kill 948 planted bugs the laws miss [measured by the oracles pilot]. Working tests are pruned only on mutation evidence (below).
- **Lower fuzz or property counts on PRs than today.** PRs keep today's counts with seeds fixed by the commit; nightly adds random seeds and full counts.
- **A general quarantine.** A flaky working test gets 72 hours, then it is fixed or deleted (T-694). A flaky evidence test is fixed; it never leaves the PR path.
- **Larger paid runners.** They need a paid plan or an organisation account (session org-repo-plan). The levers above aim at 2 minutes on today's runners; Rafa decides on runners if they fall short.

## Structure

### Four test classes

`ci/test-classes.txt` (T-687) holds the rules. `node scripts/test-classes.mjs <paths>` prints each file's class, so CI, the token split and agents read one source. The file holds glob rules, never a list of test files, so a new test needs no edit there.

| Class | What | Agent rule |
| --- | --- | --- |
| Evidence | `contracts/test`, `formal`, the attack, neutrality and error fixtures, red-team tests, the anvil suites, and the tests a standing doc names. In Vault, every test; in Gofer, the red-team tests | Run; open only on a failure. Add cases freely. Change or delete an assertion only with a decision ID. Never hand-edit a snapshot. |
| Spec | Laws, property tests, the API contract test, the other scenario fixtures | Read first. Edit only with a decision. |
| Working | Every other unit test | Read and edit only the file beside the changed source. |
| Guard | Tests that check the repository itself, mostly `tests/` | No new hand-kept list. A guard prints its fix command. |

### The brief rule

Every coding brief and `CLAUDE.md` carry it (T-687):
- One focused test per acceptance criterion. A new case is a row in an existing table.
- Find tests by title with `pnpm exec vitest list <path>`; open one file, the one beside the change.
- Run the tests beside the change once before pushing, quietly. CI runs the rest. Never run the full suite to check a change.
- Scratch checks stay in `reports/scratch/`, never in the repository.

### Evidence protection

- **Not weakened by speed work.** A lever that changes an evidence test's setup (the chain clock, a split into jobs) keeps every assertion and takes one red-team review that the test still reaches the same code path.
- **Full depth on `main` and nightly.** Per-PR selection may skip an evidence test the change cannot reach. Every push to `main` and every nightly run runs all of them, and a deploy refuses a commit whose `main` run has not passed (T-691).
- **Guards** (T-695): a Claude Code deny rule on editing `*.expect.md`, which only `pnpm snap` writes, and a check that fails a branch deleting evidence lines without an `Evidence-change:` trailer naming a decision. Agents act under Rafa's identity today, so the trailer is a record, not a lock [inferred]. A lock needs a bot identity with CODEOWNERS; that waits for its trigger.
- **Deletion:** no evidence test before the outside audit reports, then only by recorded decision.

### Pruning working tests

A working test may go when no standing doc names it, a mutation replay of its source adds no surviving mutant, and coverage holds. Task files do not count as naming a test: they name 345 of 392 test files [measured]. The trigger is the nightly mutation report (CI rehaul plan, recommendation 9). Tests of deleted code, scratch checks and a flaky test past its deadline always go.

## Order of work

Waves run in parallel lanes. Each PR proves itself with a named CI run or a measured local run.

| Wave | Work | Tasks | Gate |
| --- | --- | --- | --- |
| 1, now | This plan; brief rule and classes; token split | T-687, T-688 | none |
| 2 | Quiet near tests; tests from source; slow unit files; Gofer | T-689, T-690, T-693, T-697 | Rafa for the `.github/` part of T-690 |
| 3 | Chain clock and anvil split; Vault build cache | T-692, T-696 | one red-team review of the evidence setup changes; Rafa for CI |
| 4 | Per-PR selection; seeds and flake deadline (with the CI rehaul's nightly); evidence guards | T-691, T-694, T-695 | Rafa |
| 5 | Metrics and budgets on Crow Control; first weekly review | T-698 | none |

Dependencies outside this plan:
- The CI rehaul (`docs/plans/ci-rehaul.md`, PR 931) lands first where it overlaps: its test lists in `ci/*.txt` (T-681), the precheck (T-685), the two flaky tests (T-684) and its nightly workflow (recommendation 9), which T-694 extends.
- The oracle rematches (session t-oracles-pilot, Crow's `state.ts` and Gofer's PR 12) decide how far laws can replace example tables in T-687's rule. After 2026-12-17, the laws may run on fixed seeds in the static job.

## Review

- **Weekly,** from T-688 and T-698: the four metrics, per repository, against the targets.
- **Stop or rethink** a lever when it fails its proving run, raises the failed-run rate, or would need an evidence test removed.
- **Budgets** show on Crow Control, not in briefs, until a measured test shows that a budget in a brief helps: Anthropic found that a budget shown to a model changes its spend [documented, prompting guide].

## Sources

- Research pass of 2026-12-04 (Fable, max effort): 7 days of local transcripts, 72 merged PRs, the CI rehaul plan. Totals only, in the coordinator's scratch folder.
- CI rehaul plan: `docs/plans/ci-rehaul.md` (PR 931).
- Oracles pilot: `docs/plans/oracles-pilot.md` (draft PR 933, T-679).
- Job and step times: the GitHub Actions API for rafaeldavid/crow, rafaeldavid/crest and rafaeldavid/gofer, read on 2026-12-04.
