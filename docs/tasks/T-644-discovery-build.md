# T-644: Discovery names the build the World runs, after a rollback too

- **Lane:** api
- **Phase:** 2
- **Depends on:** T-413, T-422, T-629
- **Paths this task may touch:** `apps/demo-cloud/src/worker.ts`; `apps/demo-cloud/src/world.ts`; `apps/demo-cloud/src/limits.test.ts`; `spec/openapi/paths.json`; `spec/openapi.json` (generated); `docs/api.md` (the discovery fields table); `docs/decisions/ADR-0056-discovery-names-the-world-build.md`; this file.
- **Human gate:** no. The change runs no deploy; the next operator deploy carries it on Rafa's word.
- **Status:** review
- **Agent/session:** t-r9-discovery-build session, 2026-11-30; branch `t-644-discovery-build`
- **Roadmap row:** N235
- **Change kind:** API and operator code (kind 4): `apps/demo-cloud`, plus the OpenAPI paths file

## What exists

Discovery's `demo.build` has `commit`, from the World Durable Object's `BUILD_COMMIT` (T-370), and `deployedAt`, which each front Worker sent from its own version metadata in the `x-holdback-deployed-at` header (T-413, T-422). The deploy script waits for discovery's commit to move after a deploy and after a rollback (T-629). On 2026-11-26, after the 07:29 UTC rollback, both nodes named commit `9375c7d` with `deployedAt` 06:19 and 06:20 UTC, not the build they then ran [measured, control log 2026-11-26].

## Intent

Make one discovery read describe one build. Commit and time both come from the holdback-op1 version the World runs, since the World serves the API. Both nodes name the same pair; after a rollback they name the older build once the World moves back. Non-goals: making the World move back faster; changing the deploy script; running a deploy or a rollback.

## Acceptance criteria

- [x] An ADR says what `demo.build.commit` and `deployedAt` mean across a deploy and a rollback (ADR-0056).
- [x] A test deploys A, deploys B, rolls the front Workers back while the World runs B, then moves the World to A: every read names one version, commit and time together, on both nodes, and the last names A with A's time.
- [x] Without the World's binding, `deployedAt` is `null` on both nodes.
- [x] The front Worker forwards no deploy time and drops one a caller sent.
- [x] `spec/openapi/paths.json` describes the new meaning, and its `info.version` moves from 0.4 to 0.5; `spec/schemas/` is unchanged.
- [ ] After the next operator deploy, both nodes name the same `deployedAt` (Rafa deploys).

## Out of scope

- The end-to-end test of `deploy.mjs` through a rollback with stand-ins for wrangler (T-629's follow-up).
- Showing each front Worker's own version in discovery.

## Evidence

All on 2026-11-30, at this branch's head, after `pnpm install` and `pnpm build`.

- The three new or changed tests failed on the code before the fix: 3 failed [measured]. The rollback test failed at the deploy of B, where node 2 named its front Worker's time [inferred from the test's order; the failure output was not split by step].
- After the fix, `apps/demo-cloud/src/limits.test.ts` and `world.test.ts`: 2 files, 88 tests passed [measured].
- `pnpm typecheck` and `eslint apps/demo-cloud/src` pass [measured].
- `pnpm openapi` regenerated `spec/openapi.json`; `pnpm validate:spec`: 40 of 40 examples valid, OpenAPI fresh [measured].
- `/verify` for kind 4: `pnpm exec vitest run apps/demo-cloud`: 19 files passed, 7 skipped; 252 tests passed, 2 expected failures, 22 skipped [measured]. The skipped files need anvil and `forge build` output, which this worktree lacks; CI runs them.
- `pnpm lint` passes; `tests/spec.test.ts`: 302 tests passed [measured]. No snapshot changed [measured by `git diff --stat`].

## Decisions

- **The World's version, not the front Worker's** (ADR-0056). The World serves every route, and T-629's wait depends on discovery following it.
- **No new field.** A front Worker's own version is in `wrangler deployments status`.
- **OpenAPI revision 0.5, schema version unchanged.** The field's shape is the same; only its meaning on holdback-op2 changes.

## Handoff

- **Done:** the ADR, the test, the fix and the spec description. Not deployed.
- **Next:** the coordinator merges after CI; the next operator deploy carries it on Rafa's word. Then check that both nodes' `demo.build` are equal: `curl -s https://api.crow.direct/.well-known/holdback.json | jq -c .demo.build` and the same for `api2.crow.direct`.
- **To resume:** `pnpm install`, `pnpm build`, then `pnpm exec vitest run apps/demo-cloud/src/limits.test.ts`.
