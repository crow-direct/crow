# T-653: minimatch 11.0.8 and ws 8.23.0 clear three December advisories

- **Lane:** security (dependencies)
- **Phase:** 2 (roadmap stage 2)
- **Depends on:** none
- **Paths this task may touch:** `pnpm-workspace.yaml`, `pnpm-lock.yaml`, `osv-scanner.toml`, `tools/one-click/osv-scanner.toml`, this file
- **Human gate:** no
- **Status:** done with the merge of pull request 879 on 2026-12-02
- **Agent/session:** a side session of the coordinator, 2026-12-02
- **Roadmap row:** N230
- **Change kind:** dependency update

## What exists

The dependency scan on PR 878 found advisories in main's lockfiles at 134e73bd:

| Package | Version on main | Advisory | Fixed in | Fix published | Pulled in by |
| --- | --- | --- | --- | --- | --- |
| minimatch | 11.0.1 | GHSA-c859-jr93-m5j4, GHSA-cf2h-pxjq-68xw | 11.0.8 | 2026-11-11 | eslint, `@eslint/config-array`, `@typescript-eslint/typescript-estree` |
| ws | 8.21.0 | GHSA-37g9-w4hg-h9qr | 8.23.0 | 2026-11-12 | viem, isows |
| cross-spawn | 7.0.6 | GHSA-ghv9-86vm-4v8m | 7.1.0 | 2026-11-28 18:48 UTC | eslint; also `tools/one-click/package-lock.json` |

## Intent

Override minimatch to 11.0.8 and ws to 8.23.0. Both fixes are older than the 14-day rule (`minimumReleaseAge: 20160`).

cross-spawn 7.1.0 is 4 days old and may install from 2026-12-12 18:48 UTC. On the coordinator's word (2026-12-02), GHSA-ghv9-86vm-4v8m gets one ignore entry ending 2026-12-13, in `osv-scanner.toml` and in `tools/one-click/osv-scanner.toml`. It is a dev dependency in the root lockfile (eslint), and a run-time dependency of the local one-click harness.

## Acceptance criteria

- [x] The lockfile has minimatch 11.0.8 and ws 8.23.0, and no other version of either.
- [x] `node site/build.mjs` moves no bundle or pin.
- [ ] CI passes, the dependency scan included.

## Evidence

Measured on this Mac, 2026-12-02:

- `pnpm install` follows the 14-day rule. The only other package that moved is `@isaacs/nonrecursive-glob-match` 1.0.3 to 1.1.0, published 2026-11-05.
- `tsc -b`, `pnpm lint` and `node site/build.mjs` pass, and the build leaves no diff.
- `tests/install-rules`, `examples/examples` and `apps/operator/src/sim-world` pass (46 tests).

## Handoff

On or after 2026-12-12 18:48 UTC, bump cross-spawn to 7.1.0 in `pnpm-lock.yaml` (override `cross-spawn@<7.1.0: 7.1.0`) and in `tools/one-click/package-lock.json`.
