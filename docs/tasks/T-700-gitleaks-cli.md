# T-700: The gitleaks job runs the gitleaks command-line tool, pinned by SHA-256

- **Lane:** infra
- **Phase:** 2
- **Depends on:** nothing
- **Paths this task may touch:** `.github/workflows/ci.yml` (the `gitleaks` job only), `.gitleaksignore`, this file
- **Human gate:** no. The coordinator's brief of 2026-12-04 (T-058, step S2) asks for the merge once CI passes.
- **Status:** in progress
- **Agent/session:** org-folds, a side session of the coordinator
- **Roadmap row:** T-058
- **Change kind:** 11 (CI)

## What exists

- The `gitleaks` job runs `gitleaks/gitleaks-action` v3.0.0, which installs gitleaks 8.24.3. The action needs a paid licence key when the repository belongs to an organization, and `crow` moves into the organization `crow-direct` (T-058).
- The action scans a pull request from its first commit's parent to its last commit, with `--no-merges --first-parent`. It reads the commits from one page of the pull request commits API, so it saw at most 30 commits (measured from its source, `src/gitleaks.js`).

## Intent

The `gitleaks` job downloads gitleaks 8.30.1, checks the archive against a SHA-256 written in the workflow, and runs it over the same range the action scanned: on a pull request, `--no-merges --first-parent base..head`; on a push, the pushed commits from the event, or `-1` for a single commit. The job name stays `gitleaks`, so the required check still matches.

Non-goals: the other repositories (their own tasks); a full-history scan in CI.

## Acceptance criteria

- [x] The job uses no third-party action, so it needs no licence key in an organization.
- [x] The archive's SHA-256 equals the release's `gitleaks_8.30.1_checksums.txt`.
- [x] A full-history scan with 8.30.1 finds no leak once `.gitleaksignore` lists its false positives, each with a reason.
- [ ] The job fails on a pull request that adds a secret-shaped value (one CI run).

## Evidence

- gitleaks 8.30.1 is the newest release, published 2026-03-21 (measured, GitHub releases API).
- SHA-256 of `gitleaks_8.30.1_linux_x64.tar.gz`: `551f6fc8…f2470eb`, equal in the release's checksums file and in the downloaded archive (measured).
- Full history, local, gitleaks 8.30.1, all refs: 3,043 commits, 15 findings, all `generic-api-key` false positives: test placeholders, public Sepolia contract addresses, a 1Password item title and test Idempotency-Keys (measured). With the 15 lines in `.gitleaksignore`: 3,046 commits, no leaks (measured).

## Handoff

Merge once every check passes. After the merge, the other repositories that run the action need the same change before their transfer (T-058, S2).
