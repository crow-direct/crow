# T-665: the machine heartbeat beats to an outside watch

- **Lane:** infra
- **Phase:** 2
- **Depends on:** T-659
- **Paths this task may touch:** `infra/host/`, `infra/runner/README.md`, `tests/infra-host.test.ts`, this file
- **Human gate:** yes (deploying the watcher, setting its secrets and updating crow-runner-1 are Rafa's)
- **Status:** review
- **Agent/session:** t-runner-watch
- **Roadmap row:** N265

## What exists

`infra/host/heartbeat.mjs` posts to `#alerts` when a watched service stays down. It runs on the machine, so a machine that is off posts nothing (`infra/runner/README.md`, "Not covered yet"). Nothing outside the machine expects a signal from it.

## Intent

Let a watcher outside the machine notice silence. When two lines are set on the machine, each heartbeat run sends one authenticated beat that says `up` or `down`. The watcher is Crow's own and lives in the private repository (Rafa, 2026-12-03: "Build our own"). Without the two lines nothing changes. Non-goals: the watcher, and any deploy.

## Context

- `infra/host/README.md`, "The heartbeat"
- T-659, the always-on runner

## Acceptance criteria

- [x] With `CROW_WATCH_URL` and `CROW_WATCH_TOKEN` set, a run sends one HTTPS `POST` with the token and `up` or `down`.
- [x] Without them, a run sends nothing and logs nothing new.
- [x] A bad address or half a setup sends nothing.
- [x] No log line holds the address or the token.
- [x] A refused or failed beat does not fail the run or stop its Slack posts.

## Out of scope

- The watcher and its alerts.
- A second machine's watch.

## Evidence

- Commands run and results (measured, 2026-12-03): `pnpm exec vitest run tests/infra-host.test.ts` passed, 20 of 20; `pnpm typecheck` passed and ESLint passed on the two changed code files, after the last edit.
- Review (measured): one security review of this change and the private watcher. It found one Medium defect in the watcher, fixed before commit, and no Critical or High.
- Snapshot diffs: none.
- Metrics: none.

## Decisions

- The beat says `down` exactly while a Slack alert is open, so both agree. A problem younger than `CROW_HEARTBEAT_MINUTES` reads `up`.
- The beat starts before the Slack posts and is awaited after them, so neither delays the other.

## Handoff

After the merge, Rafa deploys the watcher, adds the two lines to `/etc/crow/alerts.env` on crow-runner-1 and runs `infra/runner/deploy.sh`. The steps are in the private repository, `control/plans/2026-12-03-runner-server-watch.md`.
