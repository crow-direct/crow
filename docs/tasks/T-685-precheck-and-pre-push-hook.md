# T-685: A one-minute precheck runs before every push

- **Lane:** tooling
- **Phase:** 2 (roadmap stage 2)
- **Depends on:** none
- **Paths this task may touch:** `scripts/precheck.mjs`, `.githooks/pre-push`, `package.json` (one script line), `.claude/commands/verify.md`, this file.
- **Human gate:** no `.github/` change. Rafa approved the CI rehaul on 2026-12-04 ("ok fix it across all github repos of this project").
- **Status:** review
- **Agent/session:** the CI rehaul session, 2026-12-04
- **Roadmap row:** N173
- **Change kind:** 11, CI and repository settings (local gate only)

## What exists

From 2026-11-26 to 2026-12-03, 23 of the 34 failed `ci` runs failed a check a session could run in a minute before pushing: hand-kept lists (10), stale generated files (9), gitleaks on test values (3) and a duplicate task number (1). Each cost a CI round of 7 to 11 min (`docs/plans/ci-rehaul.md`, PR 931) [measured].

## Intent

`pnpm precheck` runs, in about a minute: `pnpm typecheck` (today `tsc -b`); `node site/build.mjs` and a check that no tracked file under `site/` changed; ESLint; the guard tests (`tests/cut-feature-alignment.test.ts`, `tests/ci-gated.test.ts`, `tests/docs-tests.test.ts`, `tests/id-check.test.ts`, `tests/no-comments.test.ts`, `tests/record-copies.test.ts`); and gitleaks over the commits since `origin/main`, skipped when gitleaks is not installed. `.githooks/pre-push` runs it. `git config core.hooksPath .githooks` turns the hook on for every worktree of a checkout at once, because worktrees share one repository config.

Non-goals: replacing CI, which stays the gate; a `prepare` script (pnpm 12 skips root lifecycle scripts when the install is already up to date, so it does not install the hook reliably).

## Acceptance criteria

- [ ] `pnpm precheck` passes on `main` in about a minute.
- [ ] It fails a change that leaves a committed site file stale, and names the file.
- [ ] A push from a worktree runs it once the hook path is set.

## Evidence

Measured on this Mac, 2026-12-04, at load averages of 100 to 157:

- `node scripts/precheck.mjs` on `main` plus this change: every step passes, 50 s in all (lint 36 s, guard tests 11 s, site build 2.6 s).
- With a one-word edit to `site/llms.txt`: "FAIL committed site files match a fresh build", the other steps pass, exit 1.
- `git config core.hooksPath .githooks` is set in `/Users/rafa/Documents/escrow/.git/config`, so every session's worktree on this Mac runs the hook on branches that carry `.githooks/`.
- **Incident, 2026-12-04 11:09 to 11:10 local:** the first version passed git's hook environment to its children. Git gives a pre-push hook `GIT_DIR` (measured: `GIT_DIR=/Users/rafa/Documents/escrow/.git/worktrees/<name>`). `tests/record-copies.test.ts` runs `git -C <temp> init`, which with `GIT_DIR` set re-initialised the shared repository as bare (`core.bare=true` in `/Users/rafa/Documents/escrow/.git/config`). For about a minute, git commands in the main checkout and every worktree on this Mac failed with "this operation must be run in a work tree". The session set `core.bare` back to `false` at 11:10:16, and `git status` worked again in the main checkout and in this worktree. The fix: `scripts/precheck.mjs` drops every `GIT_*` variable before it runs anything. A dry-run push through the hook then passed every step, and `core.bare` stayed `false`.

## Handoff

- A new clone elsewhere runs `git config core.hooksPath .githooks` once.
- Once T-681 moves CI's test lists into `ci/*.txt`, the guard list here still names the same test files; no change is needed.
