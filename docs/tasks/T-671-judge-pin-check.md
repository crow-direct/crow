# T-671: A judge whose provider names another model counts as an error

- **Lane:** judgment (pipeline and provider adapter), with the demo operators' alert line
- **Phase:** 2
- **Depends on:** T-656
- **Paths this task may touch:** the bundles and pins `node site/build.mjs` writes; `packages/judgment/src/pipeline.ts` and a new test beside it; `apps/adjudicator/src/providers/live.ts` and its test; `apps/demo-cloud/src/judges.ts` and its test; `docs/decisions/registry-log.md`; the live judges line of `docs/operations.md`; this file
- **Human gate:** no for this pull request. The operators deploy that puts it live is Rafa's.
- **Status:** review
- **Agent/session:** t-triage-fixes-1203 (Rafa, 2026-12-03: "Start all five")
- **Roadmap row:** none (crow-private triage note `roadmap/triage/2026-12-03-deepseek-judge-pin-reroute.md`)
- **Change kind:** 5, judgment code (one light red team), plus 2, records

## What exists

T-656 made each live judge call record the model ID the provider's response names (`served`) and flag a difference from the pin (`mismatch`). The flag only counted and logged: the answer was still read and could decide the deal (registry log, 2026-12-02).

DeepSeek's change log planned to move `deepseek-v4-pro`, the name Crow's judges pin, to a newer model (triage note, from the N277 benchmark research). If that happens, the panel changes without a new registry.

## Intent

Make a mismatch a fault. For every judge call, compare the model ID the response names with the pinned registry entry. On a difference:
- the seat counts as an error and its answer is never read;
- the event is recorded without content: the seat's ID in the judgment's reasons, and one alert line on the operators;
- the call is not retried and the panel is not re-rolled.

Non-goals: moving to the next DeepSeek model (a new registry and a calibration), and routing the alert to Slack.

## Acceptance criteria

- [x] The pipeline compares each `ok` response's `served` ID with the seat's callable ID (the pin without `@<date>`), before it reads the text. A difference, or a `served` that is not a string, makes the seat `error`.
- [x] The faulted seat is called once. Its text never reaches the record, the screen or the aggregate.
- [x] The aggregate's reasons name the seat, with no model text or answer.
- [x] A provider gains no power over the verdict. Whatever answer it attaches, a seat naming another model decides exactly as a seat answering HTTP 400 (property test).
- [x] The live adapter passes `served` on with the answer. A missing or malformed ID is still dropped, so no check runs on it.
- [x] The demo operators log one structured `alert: "judge-model-mismatch"` line with the provider, the pinned ID and the named ID.
- [x] Measured before the change: live responses name exactly the pinned ID, so no healthy seat is voided.

## Out of scope

- A provider serving another model under the same name. The check reads only the returned name.
- Sending the alert to the Slack app's #alerts. The counts are in discovery for whoever wires that.

## Evidence

- **Live baseline** [measured]: the shadow-acceptance run of 2026-12-03 in crow-private (`strategy/2026-12-shadow-acceptance/run-2026-12-03-live/usage.jsonl`, 718 calls). Every response named exactly the pinned callable ID: 240 `claude-opus-5-5`, 240 `deepseek-v4-pro`, 238 `gemini-4-neon`, and 0 mismatches.
- **Pin check** [measured]: `pnpm exec vitest run packages/judgment/src/served-model.redteam.test.ts`, 5 of 5. The property test runs 60 random panels: three answers from pass, fail and abstain, one rogue seat, and any attached answer.
- **Kind 5 checks** [measured]: `pnpm typecheck` clean. `pnpm exec vitest run packages/judgment apps/adjudicator apps/demo-cloud`: 85 files passed and 10 skipped; 2,194 tests passed, 5 expected fails, 32 skipped. ESLint on the six changed source and test files: clean. No snapshot diffs.
- **Red team** (one light pass by a `red-teamer` subagent at commit 940c2f60): PASS, no blocking findings [measured by the reviewer: code read, and the new test rebuilt and run in a throwaway worktree, 5 of 5].
  - Every answer reaches the verdict through `call()` and `saneResponse()`, and the check runs before both parsers, so the coded format is covered. The timeout, routing, budget and fake wrappers pass `served` through.
  - A mismatch is an `ok` answer, so `call()` never retries it, and the adjudicator service reuses a held draft and never re-judges on a seat error.
  - Only the registry's `judgeId` reaches the reasons. The alert logs `served` only after `servedModelId` limits it to at most 64 plain characters, written with `JSON.stringify`.
  - Non-blocking, kept as open items below: recorded replays drop `served`; the check fails open on a missing or malformed name; the older registry's models are not in the baseline.

## Decisions

- **The pipeline owns the rule, not the adapter.** Any provider adapter that reports `served` gets the same check, and the comparison happens before parsing, so the text cannot influence anything. `callableModelId` moved into `packages/judgment`; the adjudicator's `providerModelId` is now that function.
- **An error, not an abstention by filter.** A filter abstention can force an escalation under agg-5. An error is exactly what a provider can already cause by failing the call, so the fault adds no lever. The policy, the aggregation version and the registry hash are unchanged.
- **Not retried.** A transport error is retried once; this fault is not, because a second sample after an answer was produced would be a re-roll.

## Handoff

Done: pipeline, adapter, alert line, tests and records. To ship it, each step is Rafa's:
1. The next operators deploy.
2. The site deploy: `seller-worker.mjs` and `setup.mjs` bundle `packages/judgment`, so both change, with their pins in `site/certified.json` and `examples/seller-worker-pin.ts`. `serve.mjs`, `buy.mjs` and `try.mjs` are unchanged.
3. Repin the partner pages that pin `seller-worker.mjs` or `setup.mjs`.

Open:
- **Deals bound to the older registry** (`config/judges-live.yaml`) call `claude-sonnet-5-5`, `claude-sonnet-5` and `deepseek-flash`, which the 718-call baseline did not cover [inferred, red team]. If a provider names one of them differently, those seats become errors and the deal escalates; the fallback or the terms' default outcome then decides it, and no funds move without a decision. Check the served names in discovery (`demo.judges.tokensToday.byModel`) after the deploy.
- **Recorded replays** (`packages/judgment/src/providers/recorded.ts`) save and replay an answer without `served`, so a replay reads an answer the live run faulted. Only tests use them today.
- Alert routing to Slack #alerts is not built. The counts are at `demo.judges.tokensToday.byModel.<model>.mismatches`.
- Moving to the next pinned DeepSeek model needs a calibration run before DeepSeek ends the old one (triage note).
