# T-702: Crow's Slack app moves into `apps/slack-app/`, with its history

- **Lane:** infra
- **Phase:** 2
- **Depends on:** T-700 (the `gitleaks` job)
- **Paths this task may touch:** `apps/slack-app/`, `pnpm-lock.yaml`, `.github/workflows/ci.yml` (the `changes`, `slack-app` and `check` jobs), `.github/CODEOWNERS`, `infra/runner/deploy.sh`, `infra/runner/README.md`, this file
- **Human gate:** yes. The merge makes private code public, so it waits until Rafa says "go publish the Slack app" (T-058, G2).
- **Status:** in progress
- **Agent/session:** org-folds, a side session of the coordinator
- **Roadmap row:** T-058
- **Change kind:** 11 (CI and repository layout)

## What exists

- Crow's Slack app lives in the private repository `rafaeldavid/crow-slack-app`: 34 commits on `main`, 24 of them not merges. It runs on Node with no packages at run time; its CI runs `tsc` and `node --test`.
- The runner's `infra/runner/deploy.sh` uploads the app from a second clone on the Mac, `~/crow-procure/crow-slack-app`.

## Intent

The app's `main` is merged into `crow` with `git merge -s ours --allow-unrelated-histories` and read into `apps/slack-app/` with `git read-tree --prefix=apps/slack-app/ -u`. Every commit keeps its ID.

- The app joins the `apps/*` pnpm workspace: its own lockfile, workspace file, `.nvmrc` and `packageManager` field give way to the root ones, at the same versions.
- A `slack app` job runs its typecheck and tests when a pull request or push touches `apps/slack-app/`, `pnpm-lock.yaml`, `.nvmrc` or `ci.yml`. The aggregate `check` job requires it when it ran. Required checks stay `check`, `gitleaks` and `id-check`.
- Crow's ESLint covers it like any app: 13 `type J = any;` lines take the marker the other apps use, and one unused constant goes.
- `deploy.sh` archives `apps/slack-app` from the `crow` commit it deploys and records that commit; `--slack-app` and the second clone go. The Slack config and runner paths stay outside the repository.

Non-goals: moving Crow's own Slack config to the private repository (another session); archiving the old repository (T-058, transfer day).

## Acceptance criteria

- [x] The app's `main` (`b26f6bc`) is an ancestor of the branch head, and `apps/slack-app/` at the fold commit has its tree.
- [x] gitleaks 8.30.1 over its whole history finds no leak; its Slack IDs are placeholders.
- [x] Typecheck and the app's 93 tests pass in the workspace.
- [ ] The `slack app` job passes on the pull request.
- [ ] Merged with a merge commit, never squashed, after Rafa's "go publish the Slack app".

## Evidence

See the pull request body for the measured checks.

## Handoff

1. Wait for Rafa's "go publish the Slack app". Then merge with a merge commit (`gh pr merge --merge`), never squash or rebase.
2. The next runner deploy takes the app from `apps/slack-app`; `~/crow-procure/crow-slack-app` is no longer read.
