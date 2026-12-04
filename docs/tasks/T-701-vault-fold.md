# T-701: Crow Vault moves into `vault/`, with its history

- **Lane:** infra
- **Phase:** 2
- **Depends on:** T-700 (the `gitleaks` job), for a clean merge of `.gitleaksignore`
- **Paths this task may touch:** `vault/`, `.gitmodules`, `.github/workflows/ci.yml` (the `changes`, `vault` and `check` jobs), `.github/dependabot.yml`, `.github/CODEOWNERS`, `.gitleaksignore`, `eslint.config.js`, `scripts/comment-guard.mjs`, `scripts/record-copies.mjs`, `tests/cut-feature-alignment.test.ts`, `README.md`, `docs/procurement-agent.md`, `site/vault.txt`, this file
- **Human gate:** yes. The merge waits until Rafa says he told the engineering partner about the fold (T-058, R6).
- **Status:** in progress
- **Agent/session:** org-folds, a side session of the coordinator
- **Roadmap row:** T-058
- **Change kind:** 11 (CI and repository layout)

## What exists

- Crow Vault lives in its own public repository, `rafaeldavid/crow-agent-vault`: 109 commits on `main`, the tag `vault-stable-1` at `7fbeed4`, and the Sepolia deployment's code at `8decee3`. Its CI runs `forge fmt --check` and `forge test` with Foundry v1.0.0. Its submodule `lib/holdback` is Holdback at `978aa38`, the tag `contracts-phase-one-2`.
- `crow` moves into the organization `crow-direct`. Folding the Vault first leaves fewer repositories to transfer (T-058, step S3).

## Intent

The Vault's `main` is merged into `crow` with `git merge -s ours --allow-unrelated-histories` and read into `vault/` with `git read-tree --prefix=vault/ -u`. Every Vault commit keeps its ID, so deployment records, the stable tag and Sourcify's matches still point at real commits in `crow`. The Vault stays a protocol of its own in its own folder, with its README, LICENSE, SECURITY, CLAUDE.md and `vault-*` tags.

- The root `.gitmodules` maps `vault/lib/holdback` to `crow` itself, pinned at `978aa38`.
- A `vault (forge test)` job runs the Vault's own `forge fmt --check` and `forge test`, only when a pull request or push touches `vault/`, `.gitmodules` or `ci.yml`. The aggregate `check` job requires it when it ran. Required checks stay `check`, `gitleaks` and `id-check`.
- The Vault's own workflow, `.gitmodules` and `.gitleaksignore` leave `vault/`; their content moves to the root files.
- Crow's ESLint, comment check and phase-one cut scan leave `vault/` out: the Vault never ran them, and its Solidity comments are part of the source Sourcify matched. The redeploy sweep (`scripts/record-copies.mjs`) treats `vault/` as history: the Vault's module is bound to the Holdback rules contract its record names.
- Dependabot's `gitsubmodule` entry reads the root `.gitmodules`, which maps both submodules. It leaves `vault/lib/holdback` at its pin.

Non-goals: the procurement runner, which still clones the Vault's repository by commit (`infra/runner/install.sh`); archiving the old repository (T-058, transfer day); fixing the Vault client's lint findings.

## Acceptance criteria

- [x] `7fbeed4` (`vault-stable-1`), `8decee3` and `36485df` are ancestors of the branch head.
- [x] `vault/` at the fold commit has the same tree as the Vault's `main` (`0dc1e47…`).
- [x] `git submodule status` lists `vault/lib/holdback` at `978aa38`.
- [ ] The `vault (forge test)` job passes on the pull request.
- [ ] Merged with a merge commit, never squashed, after Rafa's word.
- [ ] After the merge: the tag `vault-stable-1` pushed to `crow`.

## Evidence

See the pull request body for the measured checks.

## Handoff

1. Wait for Rafa's word that the engineering partner knows. Then merge with a merge commit (`gh pr merge --merge`), never squash or rebase: either drops the Vault's history.
2. Push the tag: `git push origin refs/tags/vault-stable-1`.
3. Follow-ups: the runner can read the Vault client from the `crow` checkout instead of a second clone; the Vault client's 5 ESLint findings (unused names, one `let`).
