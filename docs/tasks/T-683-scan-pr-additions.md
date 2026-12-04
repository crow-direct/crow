# T-683: the dependency scan fails a pull request only on advisories it adds

- **Lane:** shipping (CI)
- **Phase:** 2 (roadmap stage 2)
- **Depends on:** none
- **Paths this task may touch:** `.github/workflows/dependency-scan.yml`, `scripts/osv-diff.mjs`, `tests/osv-diff.test.ts`, this file; in rafaeldavid/gofer and rafaeldavid/crow-slack-app, their `.github/workflows/dependency-scan.yml` and a copy of the comparison script with its test. Not `ci.yml`, `package.json`, `site/` or `scripts/health.mjs`.
- **Human gate:** yes, `.github/` (Rafa approved on 2026-12-04: "ok fix it across all github repos of this project")
- **Status:** review
- **Agent/session:** a side session of the CI rehaul plan, 2026-12-04
- **Roadmap row:** N173
- **Change kind:** 11, CI and repository settings

## What exists

- The CI review in `docs/plans/ci-rehaul.md` (draft PR 931, item 6) measured 10 of 29 `dependency-scan` runs on pull requests failing from 2026-11-26 to 2026-12-03. All 10 failed on one advisory, RUSTSEC-2026-0620 (curve25519-dalek in `tools/envelope-proof/methods/guest/Cargo.lock`), which none of those pull requests added. Every pull request that touched a manifest failed until PR 879 added an ignore entry.
- The scan ran OSV-Scanner v2.7.0 on the head and failed on any advisory. A weekly schedule (Mondays 06:17 UTC) scanned `main`, so a new advisory on an existing package could stay unseen for up to 7 days, and the next unrelated pull request found it instead.
- rafaeldavid/gofer and rafaeldavid/crow-slack-app carry the same job, run on pull requests and on pushes to `main`, with no schedule.

## Intent

1. On a pull request, the job scans the base commit and the head commit with the same pinned OSV-Scanner (version and SHA-256 unchanged), JSON output, and fails only when the head has an advisory the base lacks. It prints both lists and the added one.
2. A finding counts as added when no finding on the base for the same package (ecosystem and name) shares any of its IDs or aliases. A version bump that keeps an advisory passes; a new advisory on an existing package, or an existing advisory on a new package, fails.
3. Each side uses its own `osv-scanner.toml` files. A pull request that removes an ignore entry fails; one that adds an entry passes.
4. A daily schedule (06:17 UTC) scans `main` and fails on any advisory, so a new advisory on an existing package shows within 24 h. `workflow_dispatch` runs the same full scan.
5. The comparison lives in `scripts/osv-diff.mjs` (Node built-ins only, no install needed), with a unit test.

Non-goals: fixing the advisories on `main`; gitleaks and CodeQL; the sibling tasks' files.

## Acceptance criteria

- [ ] `tests/osv-diff.test.ts` passes.
- [ ] In CI, a test commit that adds a package version with a known advisory fails the scan.
- [ ] In CI, a test commit that touches only `package.json` passes while `main` carries an advisory.
- [ ] Both test commits are reverted; the run IDs are below.
- [ ] gofer and crow-slack-app have the same change in one small pull request each, or Handoff says why not.

## Evidence

Measured on this Mac, 2026-12-04:

- `pnpm vitest run tests/osv-diff.test.ts`: 1 file, 8 tests passed, 1.4 s.

Measured in CI:

- `main` carries a live advisory: GHSA-m6qr-m48x-3xhh, cross-spawn 7.0.6, in `pnpm-lock.yaml` and `tools/one-click/package-lock.json` (run 47289642370 on another pull request, 2026-12-04 07:29 UTC). The old scan fails every manifest-touching pull request on it.

## Handoff

The coordinator merges after CI, on Rafa's approval of 2026-12-04.
