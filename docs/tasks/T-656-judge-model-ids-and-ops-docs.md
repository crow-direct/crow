# T-656: Judges record the model ID each provider returns, and the operations page names the live registry

- **Lane:** judgment (provider adapter) and docs
- **Phase:** 2
- **Depends on:** none
- **Paths this task may touch:** `apps/adjudicator/src/providers/live.ts` and its test; `apps/demo-cloud/src/judges.ts` and its test; `docs/operations.md` (the live judges line); `site/vault.txt` (which factory to use, R17 item 10); `docs/decisions/registry-log.md`; this file.
- **Human gate:** no for this pull request. The deploy that puts the log line live is Rafa's.
- **Status:** done with the merge of pull request 881 on 2026-12-02
- **Agent/session:** t-r17-small-fixes, 2026-12-02; branch `claude/t-r17-small-fixes-3a3b5e`
- **Roadmap row:** N264
- **Change kind:** 4, API and operator code (with tests), plus 2, process docs

## What exists

`config/judges-live-2.yaml` pins three judges. Opus is pinned by Anthropic's snapshot ID. Gemini and DeepSeek are pinned by provider aliases, dated the day they were checked (registry log, 2026-11-26). The provider adapter reads text and token counts from each response, but not the model ID the response names. `docs/operations.md` still named `config/judges-live.yaml` and two families.

## Intent

R17 items 13 (first half) and 15, approved by Rafa on 2026-12-02. Pin a dated snapshot wherever a provider offers one. Record the model ID each response names, and flag a difference from the pin without touching the verdict. Correct the operations page. Non-goals: the deal-bound operator fee (item 13, second half, parked); any registry, calibration or deploy.

## Acceptance criteria

- [x] Each provider's own model list checked for a dated ID, with the source and date recorded (registry log, 2026-12-02). None is offered for Gemini or DeepSeek, so no pin changed.
- [x] Each call reports `served`, and `mismatch` when `served` differs from the pin. A missing or malformed ID is dropped. The answer is unchanged.
- [x] The demo World counts `served` IDs (at most 4 a model, then `other`) and mismatches by model, and logs one line per mismatch.
- [x] `site/vault.txt` tells a new vault to use only the current factory, and calls the 2026-11-19 factory retired for new vaults (R17 item 10; the vault repo's own pages are in vault PR 25).
- [x] `docs/operations.md` names `config/judges-live-2.yaml` and three families.

## Evidence

- `pnpm typecheck`: pass [measured].
- `vitest run apps/adjudicator/src/providers apps/demo-cloud/src/judges.test.ts apps/demo-cloud/src/world.test.ts`: 5 files, 123 tests, pass [measured].
- `/verify`, kind 4 checks: `vitest run apps/adjudicator apps/demo-cloud`: 38 files pass, 9 skipped; 662 tests pass, 2 expected fail, 26 skipped. ESLint on the changed files: clean. No snapshot diffs. Kind 1 checks for `site/vault.txt`: `node site/build.mjs && node site/check.mjs`, PASS [measured, 2026-12-02].
- **Not measured:** what Gemini's `modelVersion` and DeepSeek's `model` return live. DeepSeek's docs show the alias in their example. Google documents the field but gives no example value. If Gemini returns a versioned string, every Gemini call is flagged. That would itself be the information this task asks for [inferred].

## Decisions

- A mismatch is a flag and a count, never a refusal or a re-roll (hard rule: never re-roll a panel).
- Discovery shows the served IDs only after a plain-identifier check, at most 64 characters, starting with a letter or digit. At most four IDs a model are kept, so a provider cannot grow the day record.

## Handoff

- **Site deploy:** the `site/vault.txt` line goes live with the next site deploy (Rafa's).
- **Deploy:** the log line and the counts go live with the next operators deploy (Rafa's).
- **Coordinator:** the secrets register's C18 in crow-private names `HOLDBACK_ADJUDICATOR_KEY`. No code reads that name (`grep -rn HOLDBACK_ADJUDICATOR_KEY` over the repository finds no other mention, on 2026-12-02 [measured]). Correct C18 from a crow-private clone.
- **If a provider later offers a dated ID:** write a new registry file and a registry-log entry, then run ADR-0050's calibration before the default moves, through Rafa's deploys.
