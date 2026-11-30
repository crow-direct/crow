# ADR-0055: Discovery names the build the World runs

- **Status:** Accepted, 2026-11-30 (T-642, roadmap row N235, recommendation R9; Rafa approved R9 on 2026-11-26).
- **Date:** 2026-11-30
- **Builds on:** T-370 (`demo.build.commit`), T-413 and T-422 (`demo.build.deployedAt`), T-629 (the deploy waits for the World).
- **Amends:** T-422's decision 8, "`demo.build.deployedAt` is per node".

## Context

- **Discovery serves `demo.build: { commit, deployedAt }`** on both operator nodes. Crow Control and the deploy script read it to say what is live.
- **The two fields came from two places** [measured in the code before this change]. `commit` came from the World Durable Object's `BUILD_COMMIT`, which is holdback-op1's version. `deployedAt` came from the front Worker that answered: each front Worker sent its own version-metadata time in a header.
- **The front Workers and the World move at different times** [measured, 2026-11-26]. A rollback moves the front Workers at once. The World kept running the newer code for 40 to 55 minutes after the 07:29 UTC rollback, until between 08:28 and 08:40 UTC.
- **So one read could mix two versions.** After the rollback both nodes named commit `9375c7d` with `deployedAt` 06:19 and 06:20 UTC, which was not the build the front Workers then ran [measured, control log 2026-11-26]. Why the front Workers' times were the newer ones is not established [the cause is unmeasured]; by the code, a rolled-back front Worker sends the older version's time, which would have paired the newer commit with the older time.
- **The World serves the API.** Every route, the deal state and the judging run in it; the front Workers only forward. T-629's deploy wait relies on discovery's commit moving when the World moves.

## Decision

1. **`demo.build` describes one version: the holdback-op1 version the World object runs.** `commit` is that version's `BUILD_COMMIT`. `deployedAt` is that version's creation time, from the World's own version-metadata binding (`CF_VERSION_METADATA`).
2. **Both nodes name the same pair.** The front Worker sends no deploy time; it drops an `x-holdback-deployed-at` header a caller sent.
3. **Across a deploy.** Until the World moves to the new version, both nodes name the old commit with the old time. After it moves, the new commit with the new time.
4. **Across a rollback.** Until the World moves back, both nodes name the newer commit with the newer time, because that is the code serving the API. After it moves, the older commit with the older time. The deploy script's rollback wait (T-629) already watches for that move.
5. **`null`.** `deployedAt` is `null` when the World has no binding, and `commit` is `null` when the deploy named none. Neither borrows the other's source.
6. **What discovery no longer shows:** each front Worker's own version time. A front Worker that runs a different version from the World is visible in `wrangler deployments status`, which the deploy script reads, not in discovery.

## Consequences

- A reader of discovery can trust that `commit` and `deployedAt` describe the same build, on either node, at any point of a deploy or a rollback.
- Discovery's `deployedAt` changes meaning on holdback-op2: it used to be op2's own time and is now op1's. The OpenAPI document's revision moves from 0.4 to 0.5 (`info.version` in `spec/openapi/paths.json`). The field's shape is unchanged, and `spec/schemas/` is untouched, so `schemaVersion` stays 0.15.
- Crow Control reads `commit` and `deployedAt` as a pair per Worker; it now shows op1's World time on both rows.

## Alternatives considered

- **Report the front Worker's commit and time.** Rejected: discovery would say a rollback was done while the World still ran the newer code, and T-629's wait for the World would pass at once.
- **Report both, front and World, as separate fields.** Rejected for now: it adds surface no reader asked for; the front version is in `wrangler deployments status`.

## Proof

`apps/demo-cloud/src/limits.test.ts`, "discovery names the build the World runs, across a deploy and a rollback (ADR-0055)": deploy A, deploy B, roll back the front Workers while the World runs B, then move the World back to A. Each read names one version, commit and time together, on both nodes.
