---
description: Run the checks for the current change's kind and collect evidence
---

Run the local checks the change's kind names in `docs/team.md`, Change recipes: for example `node site/build.mjs && node site/check.mjs` for copy, `pnpm near` for code (the tests the changed files reach, against `origin/main`; `pnpm near <paths>` to choose them; one line on a pass, at most 40 on a failure, the full output in `reports/scratch/near-tests.log`), `forge test` for contracts, and nothing for process docs. CI is the gate and runs everything.

Then run `pnpm precheck` (about a minute): types, the committed site files against a fresh build, lint, the guard tests that keep hand-kept lists current, and gitleaks over the branch. The pre-push hook in `.githooks/` runs it on every push once `git config core.hooksPath .githooks` is set, which one command does for every worktree of a checkout. Do not skip it with `--no-verify`.

Run the full `pnpm verify` only before a deploy, and only one at a time on the Mac. It runs typecheck, lint, test, spec validation, snap and demo, and writes `reports/verify-<branch>.md` with pass, fail or placeholder per step.

Then:
- read the output; do not mark anything as passing unless the output shows it passing;
- explain every snapshot diff in one line;
- copy the result into the PR body's Evidence, labeled measured, and summarize it in 1 to 3 bullets in the PR's Verification section.
