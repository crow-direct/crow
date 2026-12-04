# T-690: Unit tests run from source, with no build step in test jobs

- **Lane:** infra
- **Phase:** 2
- **Depends on:** none
- **Paths this task may touch:** `vitest.config.ts`, the `exports` of `packages/*/package.json` (a source condition only), `.github/workflows/ci.yml` (the `pnpm build` steps of test jobs), `docs/testing.md` (CI layout), this file
- **Human gate:** yes, Rafa merges the `.github/` change (change recipe 11)
- **Status:** todo
- **Agent/session:** not started
- **Roadmap row:** N281
- **Change kind:** 11 (CI), with a package-config part

## What exists

- `pnpm build` and `pnpm typecheck` are both `tsc -b`. Every test shard, both anvil jobs and the docs-tests job run `pnpm build` first: 29 to 36 s each, 7 times per PR run [measured, 40 runs to 2026-12-04].
- Packages import each other through their built `dist/` output.

## Intent

Vitest resolves workspace packages to their TypeScript source through a `source` export condition, so test jobs need no build. The static job still builds and typechecks. Tests that run a built file on purpose (a CLI, a bundle, the pinned tools) declare it and build only what they run.

Non-goals: changing what `pnpm build` produces; changing the deploy builds.

## Acceptance criteria

- [ ] `pnpm test` passes on a clean checkout with no `dist/` folders, apart from tests that declare a build.
- [ ] Test jobs in `ci.yml` drop `pnpm build`, or build only the declared targets.
- [ ] A PR run's test shards start their tests at least 25 s sooner than before [measured, job step times].
- [ ] A test that would read stale `dist/` output now fails instead: one proof run.

## Out of scope

- Per-PR selection (T-691).

## Evidence

## Decisions

## Handoff
