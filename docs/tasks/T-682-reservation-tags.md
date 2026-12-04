# T-682: a reserved task number is a public tag, and the ID check refuses an unreserved one

- **Lane:** shipping (CI)
- **Phase:** 2 (roadmap stage 2)
- **Depends on:** none
- **Paths this task may touch:** `scripts/id-check.mjs`, `tests/id-check.test.ts`, `docs/team.md` (the reservation line only), this file. In crow-private: `roadmap/ids.mjs`, `roadmap/test/ids.test.mjs`, `control/reservations.mjs`, `control/id-check.mjs`, `control/test/reservations.test.mjs`. Not `.github/`, `site/`, `package.json` or `.githooks/`.
- **Human gate:** no (repository-only); the tag ruleset on `task/*` is Rafa's
- **Status:** in review
- **Agent/session:** a side session of the CI rehaul session, 2026-12-04
- **Roadmap row:** N173
- **Change kind:** 11, CI and repository settings (tooling across two repositories)

## What exists

- Reservations live in crow-private (`control/reservations.txt`, written by `roadmap/ids.mjs reserve`). Public CI cannot read them, so `scripts/id-check.mjs` cannot tell a reserved number from a guessed one. Two sessions used T-670 and T-671 on 2026-12-03; their PRs were renamed.
- `ids.mjs` counts every T-number in any PR's title, branch or body, and in every file of both repositories, as used. On 2026-12-04 one PR body named the last three-digit number in prose, and `reserve` refused every reservation after it.
- Both scripts read three-digit numbers only. At the current pace the three-digit range below the fixture range (T-900 to T-999) runs out in about two weeks.

## Intent

1. `ids.mjs reserve` pushes an annotated tag `task/T-nnn` to rafaeldavid/crow before it pushes its reservation line. A tag push fails when the tag exists; the command then takes the next number and tries again. The tag's message holds a slug of the title and `--by`. A title that holds a term from crow-private `roadmap/deny.txt` is refused before anything is fetched, since the tag is public.
2. `ids.mjs` counts a number as used only when it has a `task/` tag, a reservation line, a task file in either repository, or a branch name. A T-number in prose (PR titles and bodies, docs) no longer counts. The fixture range rule stays.
3. Both scripts read four-digit numbers. Allocation skips T-900 to T-999 and continues at T-1000.
4. `scripts/id-check.mjs` fails a pull request when a task file from T-686 on has no `task/T-nnn` tag on rafaeldavid/crow. It reads the tags with `git ls-remote`, which needs no token.
6. Simplify (Rafa, 2026-12-04, for the CI rehaul: cut as much code as possible). `ids.mjs` no longer lists PRs with `gh` at all; the tag is the only lock, so `reserve` always claims one. The tag check in `id-check.mjs` is a few lines.
5. Tags for T-680 to T-685, reserved before this change, are pushed by hand.

Non-goals: a ruleset on `task/*` (Rafa's); four-digit support in the console, tracking and roadmap scripts.

## Acceptance criteria

- [x] `ids.mjs reserve` creates the tag, and a race for one number ends with two numbers and two tags.
- [x] A T-number only in a PR body or a doc does not move the next number.
- [x] `ids.mjs` hands out T-1000 after T-899; both scripts read T-1000.
- [x] A test PR with an unreserved task file fails `id-check`, then passes after `reserve`.
- [x] Tests pass in both repositories.

## Evidence

Measured on this Mac, 2026-12-04:

- holdback: `pnpm exec vitest run tests/id-check.test.ts tests/docs-tests.test.ts tests/design-map.test.ts`: 3 files, 284 tests passed. `eslint scripts/id-check.mjs`: no findings. The first run failed one test: the new `docs/team.md` line named an ID range, which standing docs may not hold. The line now names `RESERVED_T` instead.
- crow-private, branch `t-682-reservation-tags`: `node --test control/test/*.test.mjs roadmap/test/*.test.mjs cohort/test/*.test.mjs`: 624 tests, 607 passed, 17 skipped, 0 failed, 57 s. `control/test/reservations.test.mjs` went from 12 to 18 tests; each new test pushes tags to local bare remotes.
- `node roadmap/ids.mjs next T` against both live repositories printed T-686 in 13 s. The `ids.mjs` on main refuses every reservation, because a PR body names the last three-digit number.
- After the simplification, `ids.mjs` reads no PR list: `next T` needs only `git` and no `gh` token. Tags `task/T-680` to `task/T-685` are on rafaeldavid/crow (`git ls-remote --tags origin 'refs/tags/task/*'`), annotated, at main, message `<slug>` and `by ci-rehaul`.

Measured in CI on rafaeldavid/crow, test PR 936 (based on this branch, closed unmerged):

- Commit 1 added `docs/tasks/T-686-proof-reservation-tags.md` with no tag. `id-check` failed and named the file and the missing `task/T-686` tag (run 47312154403).
- `node roadmap/ids.mjs reserve "Proof of the reservation tag check (test PR 936, closed unmerged)" --repo holdback --by t-682-proof` printed T-686, pushed the tag `task/T-686` and the reservation line to crow-private main.
- An empty commit started `id-check` again; it passed in 6 s (run 47312390658). No run was rerun.

Inferred: the PR body named T-686 in prose, and `reserve` still handed out T-686, so prose no longer burns a number.

## Handoff

- crow-ops-private PR 97 merged on 2026-12-04, before this one. On main, every task file from T-686 on has its tag (`task/T-686` to `task/T-703` were on rafaeldavid/crow when this branch last merged main), so `id-check` passes. A number reserved without a tag needs it pushed by hand (`git tag -a task/T-nnn -m "<slug>" origin/main` and `git push origin refs/tags/task/T-nnn`) before its PR runs `id-check`.
- Rafa: a tag ruleset on rafaeldavid/crow for `refs/tags/task/*` that blocks updates and deletions, so a claimed number stays claimed. Creation stays open: `reserve` creates the tags from each session's own push credentials. No `.github/` change was needed.
- `id-check` checks every task file from T-686 on, not only the files new in the PR. An older file passed the same check when it merged, so the result is the same, and the job needs no fetch of the base commit. A deleted tag would fail every later PR until it is pushed again; the ruleset prevents that.
- `id-check` fails closed when `git ls-remote` cannot reach GitHub: the error stops the script with a non-zero exit.
- `record` pushes no tag. A number recorded after the fact from T-686 on needs its tag pushed by hand.
- Follow-up: four-digit numbers in crow-private's console, tracking, metrics, task-states and roadmap sync scripts, and holdback's `scripts/design-map.mjs`. They read three digits and would skip a T-1000 file. About two weeks of numbers remain below the fixture range.
