# T-670: Name the margin when a quote fails only on the deadline

- **Lane:** demo (the procurement runner); the Slack app in its own repository
- **Phase:** 2
- **Depends on:** T-649, T-666
- **Paths this task may touch:** `tools/procure/`, this task file; `src/app.ts` and `test/alerts.test.ts` in rafaeldavid/crow-slack-app
- **Human gate:** no (the change itself); restarting the runner and the Slack app on their host is a deploy and waits for Rafa
- **Status:** review
- **Agent/session:** t-triage-fixes-1203 (Rafa, 2026-12-03: "Start all five")
- **Roadmap row:** none (crow-private triage note `roadmap/triage/2026-12-03-deadline-reason.md`)

## What exists

- `offerRefusals` in `tools/procure/rules.ts` refuses an offer whose `deliverBy` is after the job's deadline, with a line such as "deadline: delivery is due at …, after the job's deadline …".
- The runner ends such a job with "refused: nothing bought" (structured requests) or "refused: …" with the joined refusals (plain words). When the buying agent sees the late quote and buys nothing, the end says only "the agent bought nothing: …" in the model's own words.
- The Slack app's not-bought line says "refused by your rules"; #alerts repeats the runner's outcome.

On 2026-12-03 in the #alerts demo the runner refused a quote due 8 s after the job's deadline, correctly, and nobody could tell why from the message (measured, triage note).

## Intent

When the job's deadline is the only reason a quote fails, the not-bought reason names the seller's delivery time and the margin: "the seller delivers by 12:06:07 UTC, 8 s after your deadline; ask again with more time".

- The rule doesn't change. The deadline stays a hard, deterministic limit with no grace (D31).
- Only the explanation changes, and only when the deadline is the sole refusal. With other refusals the end reads as before.
- Non-goal: the rules' own `maxDeliverSec` cap. Asking again with more time does not help there.

## Acceptance criteria

- [x] A structured request whose quote fails only on the deadline ends `refused` with the margin in the outcome and `late` (`deliverBy`, `deadline`, `lateSec`) on `job.end`. Nothing is funded.
- [x] A quote that also breaks another rule ends with today's plain refusal and no `late`.
- [x] On the plain-words path the margin appears both when the agent tries to buy the late quote and when it sees the quote and buys nothing.
- [x] The margin rounds up (seconds under 120 s, minutes under 2 h, then hours), and the date shows when the delivery falls on another day.
- [x] The Slack app shows the line in the thread and in #alerts, checks the shape of `late`, and falls back to the plain reason when it is malformed.
- [x] `buy.mjs`, `try.mjs` and every other pinned bundle are unchanged.

## Out of scope

- A grace period at the deadline. Coyote time does not apply past a hard limit the owner states; the stated forgiveness here is the explanation and the suggested retry.

## Evidence

- **Runner** [measured]: `pnpm vitest run tools/procure`, 141 of 141. Five new cases in `procure.test.ts`, "a quote that fails only on the deadline": the 8 s structured case, the mixed-refusal case, both plain-words paths, and the formatter.
- **Types and lint** [measured]: `pnpm typecheck` clean; `pnpm exec eslint tools/procure` clean.
- **Slack app** [measured]: rafaeldavid/crow-slack-app pull request 9, `pnpm typecheck` clean and `pnpm test` 93 of 93, with three new cases.
- **Bundles** [measured]: the diff touches no file under `site/` and no `examples/` file; `buy.mjs`, `try.mjs`, `serve.mjs` and `seller-worker.mjs` are unchanged.

## Decisions

- **The runner names the margin; the app formats it again from fields.** The runner puts the sentence in its outcome for the terminal and the job record. The Slack app does not trust the outcome text: it rebuilds the sentence from the three `late` fields after checking their shape.
- **"Only reason" is counted after the grant's headroom check.** A late quote that also exceeds the grant's counts reads as before.
- **Times are shown in UTC** with the unit, because the runner and the owner may sit in different zones.

## Handoff

Done: runner and Slack app, with tests. To ship it, after both PRs merge, Rafa updates the runner's and the Slack app's checkouts on the host that runs them (crow-runner-1 in the 2026-12-03 demo) and restarts the app. No site deploy and no repinning are needed.
