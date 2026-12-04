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
5. Tags for T-680 to T-685, reserved before this change, are pushed by hand.

Non-goals: a ruleset on `task/*` (Rafa's); four-digit support in the console, tracking and roadmap scripts.

## Acceptance criteria

- [ ] `ids.mjs reserve` creates the tag, and a race for one number ends with two numbers and two tags.
- [ ] A T-number only in a PR body or a doc does not move the next number.
- [ ] `ids.mjs` hands out T-1000 after T-899; both scripts read T-1000.
- [ ] A test PR with an unreserved task file fails `id-check`, then passes after `reserve`.
- [ ] Tests pass in both repositories.

## Evidence

To be filled before review.

## Handoff

To be filled before review.
