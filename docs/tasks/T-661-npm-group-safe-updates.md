# T-661: Take the safe updates from the npm group, hold the rest

- **Lane:** infra
- **Phase:** 2
- **Depends on:** Dependabot's pull request 892
- **Paths this task may touch:** `package.json`, `pnpm-lock.yaml`, this file
- **Human gate:** no
- **Status:** review
- **Agent/session:** deps-december, 2026-12-03; branch `t-661-npm-group`
- **Roadmap row:** none (item 5 of the coordinator's plan of 2026-12-03)

## What exists

Read on 2026-12-03 at `origin/main` `2baff82d`.

- Dependabot's pull request 892 bumps 8 npm packages in one group. Its checks fail.
- `.github/dependabot.yml` groups every npm package into one pull request, allows one open at a time and waits 14 days after a release.
- `id-check` skips Dependabot's pull requests since T-652, so the task-ID check is not a cause. Pull request 892 shows it skipped.
- `osv-scanner.toml` already lets `cross-spawn` 7.0.6 (`GHSA-ghv9-86vm-4v8m`) through until 2026-12-13.

## Intent

Find which of the 8 packages breaks what. Take the updates that change nothing a user runs or downloads. Hold the others and say why.

- **Inputs:** pull request 892, its job logs, the npm registry, the OSV database.
- **Outputs:** one pull request with the safe updates, and the cause written on pull request 892.
- **Non-goals:** no source change, no migration to a new major version, no site bundle change, no `.github/` change, no change to pull requests 830 and 886.

## Acceptance criteria

- [x] Each of the 8 packages has a measured result or a stated reason.
- [x] Every version the change adds to the lockfile is at least 14 days old.
- [x] Typecheck, lint, spec validation, snapshots, tests and the site check pass.
- [x] No file under `site/` changes.

## Result by package

All measured on 2026-12-03 on the Mac unless marked.

| Package | Pull request 892 | This change | Why |
| --- | --- | --- | --- |
| `eslint` | 10.13.0 to 10.15.0 | taken | Development tool; every check below passes. |
| `typescript-eslint` | 8.72.1 to 8.73.0 | taken | As above. |
| `vitest` | 5.0.5 to 5.1.1 | taken | As above. |
| `@noble/curves` | 1.9.1 to 2.4.0 | held | **Breaks the typecheck.** The 8 failed jobs of pull request 892 each report 8 `TS2307` errors, `Cannot find module`, for its import paths, and no other TypeScript error (their logs). The `check` job fails because they do. |
| `typescript` | 6.0.3 to 7.0.2 | held | **Breaks lint and 2 test files.** Alone on `main`, `tsc -b --force` passes. `pnpm lint` stops with "typescript-eslint does not support TS 7.0" (8.73.0 also declares `typescript <6.1.0`, the registry). `tests/no-comments.test.ts` and `tests/strip-comments.test.ts` fail: the package's default export has no scanner API. |
| `rolldown` | 1.2.15 to 1.3.3 | held | **Changes 10 published site bundles.** Alone on `main`, `site/build.mjs` writes new bytes for them. |
| `viem` | 2.57.13 to 2.58.0 | held | **Changes 9 published site bundles** and the seller Worker's pin, the same way. |
| `wrangler` | 4.151.3 to 4.164.0 | held | **Fails the one-version test.** Alone on `main`, no bundle changes, and `tests/install-rules.test.ts` fails: `examples/setup-cloudflare.ts` and documents still name 4.151.3. |

Pull request 892's failures stop at the typecheck, so they hid the `typescript`, `wrangler` and bundle results.

## What each held update needs

- **`@noble/curves` 2:** new import paths in `packages/judgment/src/checks/signature.ts` and its test, `apps/adjudicator/src/drand.ts` and its tests, and `spec/test-vectors/signature-valid/verify.mjs`. A major version of a signature library inside a judgment check needs its own task and review (change kind 5). Whether its verification defaults differ from 1.9.1 is not measured.
- **`typescript` 7:** wait for a `typescript-eslint` release that supports it. The two comment tools also need the old JavaScript API or a replacement.
- **`rolldown` and `viem`:** take them with a planned bundle rebuild and a site deploy, which is Rafa's. Partners pin published hashes. Whether the tests pass with the rebuilt bundles is not measured.
- **`wrangler`:** move every pin at once, rebuild `site/setup.mjs`, and rehearse a deploy (T-518 left this to a deploy session).

## `cross-spawn` alerts

- Both critical alerts name `cross-spawn` below 7.1.0. The first fixed version, 7.1.0, was published on 2026-11-28 at 18:48 UTC, and 7.1.2 on 2026-11-29 at 03:57 UTC (npm registry). 7.1.0 turns 14 days old on 2026-12-12 at 18:48 UTC and 7.1.2 on 2026-12-13 at 03:57 UTC.
- Neither pull request 892 nor this change moves it. `main` already plans the bump for 2026-12-13 (T-653), and pull request 886 stays as it is.
- The reason text of the `osv-scanner.toml` entry names `eslint` 10.13.0 as the one dependent. With this change it is `eslint` 10.15.0, still with `cross-spawn` 7.0.6 (`pnpm-lock.yaml`). The bump of 2026-12-13 deletes the entry.

## Evidence

- Measured: `package.json` changes 3 ranges. `pnpm-lock.yaml` adds 17 versions and removes 17. The youngest added one, `tinybench` 6.2.4, was 14.4 days old on 2026-12-03.
- Measured: OSV `querybatch` over the 261 packages of the new lockfile reports one finding, `cross-spawn` 7.0.6.
- Measured: `pnpm typecheck`, `pnpm lint` and `pnpm validate:spec` pass. `pnpm snap`: 73 passed, 0 failed.
- Measured: `pnpm test` with `vitest` 5.1.1: 345 test files passed and 27 skipped; 7,216 tests passed, 5 expected fail, 335 skipped, 0 failed.
- Measured: `node site/build.mjs && node site/check.mjs` passes, no file under `site/` changes, and the SHA-256 of each `site/*.mjs` file equals `main`'s.
- Measured: `scripts/id-check.mjs` passes for this branch. The 5 test files that read task files, comments and install rules: 277 tests passed.
- Not run locally: the anvil suites and `forge test`. CI runs the anvil suites.

## Decisions

- **Hold `rolldown` and `viem` although nothing shows them broken.** They change files that partners pin by hash, and publishing those is a deploy.
- **Hold `wrangler`.** Taking it changes a published script and the deploy tool.
- **Close pull request 892 with the cause.** `dependabot.yml` allows one open npm pull request, so a failing one would block the next.

## Handoff

- **State:** the safe updates are in a pull request.
- **Open for Rafa (`.github/`):** closing a grouped pull request does not stop Dependabot from offering the held versions again (inferred). To stop that, add `ignore` entries to the npm block of `.github/dependabot.yml` for major versions of `@noble/curves` and `typescript`.
- **Later:** one task each for `@noble/curves` 2 and `wrangler`; `rolldown` and `viem` with the next bundle rebuild.
- **Stale roadmap row:** N229 still reads "Review on 2026-12-26", but its change is on `main` since T-652. The scheduled reminder of 2026-12-26 reads the current state first.
