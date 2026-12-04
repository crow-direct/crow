# T-683: the dependency scan fails a pull request only on advisories it adds

- **Lane:** shipping (CI)
- **Phase:** 2 (roadmap stage 2)
- **Depends on:** none
- **Paths this task may touch:** `.github/workflows/dependency-scan.yml`, this file; in rafaeldavid/gofer and rafaeldavid/crow-slack-app, their `.github/workflows/dependency-scan.yml`. Not `ci.yml`, `package.json`, `site/` or `scripts/health.mjs`.
- **Human gate:** yes, `.github/` (Rafa approved on 2026-12-04: "ok fix it across all github repos of this project")
- **Status:** review
- **Agent/session:** a side session of the CI rehaul plan, 2026-12-04
- **Roadmap row:** N173
- **Change kind:** 11, CI and repository settings

## What exists

- The CI review in crow-ops-private `roadmap/plans/2026-12-04-ci-rehaul.md` (draft PR 931, item 6) measured 10 of 29 `dependency-scan` runs on pull requests failing from 2026-11-26 to 2026-12-03. All 10 failed on one advisory, RUSTSEC-2026-0620 (curve25519-dalek in `tools/envelope-proof/methods/guest/Cargo.lock`), which none of those pull requests added. Every pull request that touched a manifest failed until PR 879 added an ignore entry.
- The scan ran OSV-Scanner v2.7.0 on the head and failed on any advisory. A weekly schedule (Mondays 06:17 UTC) scanned `main`, so a new advisory on an existing package could stay unseen for up to 7 days, and the next unrelated pull request found it instead.
- rafaeldavid/gofer and rafaeldavid/crow-slack-app carry the same job, run on pull requests and on pushes to `main`, with no schedule.

## Intent

1. On a pull request, the job scans the base commit and the head commit with the same pinned OSV-Scanner (version and SHA-256 unchanged), JSON output, and fails only when the head has an advisory the base lacks. It prints both lists and the added one.
2. A finding is an advisory ID with its package's ecosystem and name. The head adds a finding when the base lacks that triple. A version bump that keeps an advisory passes; a new advisory on an existing package, or an existing advisory on a new package, fails.
3. Each side uses its own `osv-scanner.toml` files. A pull request that removes an ignore entry fails; one that adds an entry passes.
4. Two kinds of finding fail whether or not the base has them: any malicious package (an ID starting `MAL-`), and any package named in `minimumReleaseAgeExclude` in either side's `pnpm-workspace.yaml` (names, `*` globs, a version suffix ignored). The 14-day release-age wait is the control against poisoned releases, so a package that skips it gets the full scan (oracles pilot, draft PR 933). A package new to the lockfile already fails on any advisory, since the base has no finding for it.
5. A daily schedule (06:17 UTC) scans `main` and fails on any advisory, so a new advisory on an existing package shows within 24 h. `workflow_dispatch` runs the same full scan.
6. The comparison is inline in the workflow: `jq` lists each side's findings, `comm` lists the added ones, and the step fails when that list is not empty. No script, no test file (Rafa, 2026-12-04: simplify and cut as much code as possible).

Non-goals: fixing the advisories on `main`; gitleaks and CodeQL; the sibling tasks' files.

## Acceptance criteria

- [ ] In CI, a test commit that adds a package version with a known advisory fails the scan.
- [ ] In CI, a test commit that touches only `package.json` passes while `main` carries an advisory.
- [ ] Both test commits are reverted; the run IDs are below.
- [ ] gofer and crow-slack-app have the same change in one small pull request each, or Handoff says why not.

## Evidence

Measured in CI on PR 935, 2026-12-04:

- `main` carries a live advisory: GHSA-m6qr-m48x-3xhh (CVE-2026-137198), cross-spawn 7.0.6, in `pnpm-lock.yaml` and `tools/one-click/package-lock.json`. The old scan failed another pull request on it (run 47289642370, 07:29 UTC).
- The inline comparison, c71f2d41: base and head each list GHSA-m6qr, the added list is empty, and the scan passes (run 47311999709).
- Test commit ce7f5a7e changes only `package.json` (version 0.0.0 to 0.0.1). The scan passes with GHSA-m6qr on both sides (run 47312017209).
- Test commit c2d77622 adds `tools/osv-probe/package-lock.json` with lodash 4.17.20. The scan fails and names 4 added advisories: GHSA-29mw-wpgm-hmr9, GHSA-35jh-r3h4-6jhm, GHSA-r5fr-rjxr-66jc and GHSA-xxjr-mmjv-4gpg (run 47312039766).
- Both test commits are reverted (4a32ebb5, 706a4d41); the branch matches c71f2d41 again.
- Exclusions and malicious packages, 401b667a: with an empty `minimumReleaseAgeExclude`, the scan passes (run 47315333705). Test commit 51656697 puts `cross-spawn` in it; the scan fails on GHSA-m6qr although the base has it (run 47315370824). Reverted in c5d9cb16.
- A manual run on the branch takes the scheduled path: it scans every lockfile and fails on GHSA-m6qr, as the daily scan of `main` will until the advisory is fixed or ignored (run 47311511164).
- A first version used a Node script with an 8-case unit test; the same two proofs passed and failed with it (runs 47311085967 and 47311167382). The coordinator asked to cut code, so the comparison moved inline and the script and test were deleted.

The same change in the other repositories, the workflow file only:

- rafaeldavid/gofer PR 14: the scan passes; base and head both list GHSA-m6qr, 0 added (run 47312096669).
- rafaeldavid/crow-slack-app PR 10: the scan passes; no advisories on either side (run 47312108708).
- Their job ran on pull requests and on every push to `main`; the push trigger becomes the daily scan.

## Handoff

- The coordinator merges the three pull requests after CI, on Rafa's approval of 2026-12-04.
- GHSA-m6qr-m48x-3xhh (cross-spawn 7.0.6) gets `osv-scanner.toml` entries until 2026-12-13 in rafaeldavid/crow PR 940 and rafaeldavid/gofer PR 15: the fix, 7.1.0, is under the 14-day install rule until 2026-12-12 18:48 UTC. Merge them before or with this change, or the first daily scan of `main` fails on it. Bump cross-spawn on 2026-12-13 for both advisories.
- No `osv-scanner.toml` entry was dropped. None has expired, and the daily scan of `main` still fails on any advisory, so each entry still keeps that scan green. Entries now matter only for the daily scan; a pull request no longer fails on them.
