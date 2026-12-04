# T-699: The code repositories carry code and the docs code needs

- **Lane:** docs
- **Phase:** 2
- **Depends on:** none
- **Paths this task may touch:** `docs/research/`, `docs/reviews/`, `docs/archive/`, `docs/PRD.md`, `docs/cutover-phase-one.md`, `docs/procurement-agent.md`, `docs/private-materials.md`, `docs/report-corpus/`, `tools/envelope-proof/README.md`, `tools/envelope-proof/methods/guest/src/main.rs`, `tools/one-click/README.md`, `examples/security-review-form.md`, `spec/protocol-sources.md`, `eslint.config.js`, `scripts/record-copies.mjs`, `tests/security-review-form.test.ts`, `tests/install-rules.test.ts`, `tests/cut-feature-alignment.test.ts`, `tests/design-map.test.ts`, `docs/operations.md`, `docs/redeploy-contracts.md`, `docs/demo.md`, `README.md`, `docs/audit/`, this file
- **Human gate:** no
- **Status:** review
- **Agent/session:** code-repos-doc-trim, a side session of the coordinator
- **Roadmap row:** none

## What exists

Nothing in the product does this: it is repository housekeeping. The plan is crow-ops-private `research/2026-12-04-code-repos-doc-trim.md`. On 2026-11-11 T-313 moved the planning and business docs out the same way, into crow-ops-private `from-holdback/`.

## Intent

Rafa, 2026-12-04: the code repositories carry code, plus only the docs that code, its agents, its partners and its auditors need, so agents reading them spend fewer tokens. Docs with historical value move to crow-ops-private, not into the bin. Wave A moves history only: research, the reviews the audit docs do not cite, the archive, the PRD, the cutover record and the procurement agent's design. Not in this wave: task files, the plan, the ADRs, the decision log, the deploy records and CLAUDE.md (wave B, after the open CI-rehaul PRs merge and Rafa's remaining decisions).

## Acceptance criteria

- [ ] Every file this wave removes is byte for byte in crow-ops-private `from-crow/`, with its SHA-256 in `from-crow/README.md`.
- [ ] The report corpus's data and scripts, which a test reads, stay in crow at `docs/report-corpus/`, outside the comment guard's scope like the rest of `docs/`.
- [ ] No kept doc, code file or test names a removed path, except dated records (task files, ADRs, the decision log, the deploy records), which keep their links as written.
- [ ] `node site/build.mjs && node site/check.mjs` passes, and no file under `site/` changes.
- [ ] The tests that read or scan docs pass.

## Out of scope

- Wave B: `docs/tasks/`, `docs/plan.md`, `docs/team.md`, the ADRs, `docs/decisions-today.md`, `docs/operations.md`'s deploy records, CLAUDE.md, the `.claude` commands, Crow Control.
- gofer's `redteam/live.md` (its own pull request in gofer).

## Evidence

- **PR 1, research and reviews.** crow-ops-private `7b65b65` holds 67 files in `from-crow/`, 67 of 67 SHA-256 matches against crow `58de63ac` (measured). This PR removes 48 research files and 13 review files, and moves the corpus's 9 files with `git mv` to `docs/report-corpus/` (measured, `git status`). A first try moved the corpus to `tools/report-corpus/` and `waiver.ts` to `tools/envelope-proof/`; `tests/no-comments.test.ts` (N263) refused their 111 comments, so `waiver.ts` went to crow-ops-private (`44b6c76`) and the corpus to `docs/`.
- After the fix, `vitest run` on `no-comments`, `security-review-form`, `cut-feature-alignment`, `docs-tests`, `secrets-refs`, `install-rules`, `record-copies`: 7 files passed, 58 tests passed (measured).
- `node_modules/.bin/eslint .`: no problems (measured).
- `vitest run` on `security-review-form`, `install-rules`, `cut-feature-alignment`, `record-copies`, `secrets-refs`, `docs-tests`, `design-map`, `contract-stack`, `outside-scan`: 9 files passed, 117 tests passed, 2 skipped (measured).
- `node site/build.mjs && node site/check.mjs`: PASS; `git status site` empty (measured).
- **PR 2, archive, PRD, cutover record, procurement design.** Removes 8 files: the archive's 4 pages and `feature-map.md` (deleted: archived on 2026-11-25 as a repeat), `PRD.md`, `cutover-phase-one.md`, `procurement-agent.md`. All but `feature-map.md` are in crow-ops-private `from-crow/` (measured). Crow Control's strategy view names the PRD at `from-crow/`, and its render test derives the expected sources from `strategy.json` (crow-ops-private `d3b3062`; `node --test control/test/plain-sections.test.mjs`: 6 passed, measured).
- `vitest run` on `design-map`, `record-copies`, `docs-tests`, `secrets-refs`, `cut-feature-alignment`, `install-rules`: 6 files passed, 79 tests passed (measured). Site build and check: PASS, `git status site` empty (measured). `eslint` on the changed script and test: no problems (measured).
- **PR 3, wave B, the ADRs, the decision log and the design map.** crow-v0.2 PR 5 holds the 59 ADRs and `decisions-today.md`; before this PR, all 60 matched crow's `main` by SHA-256 (measured). This PR deletes them (the registry log stays), retires the design map (`scripts/design-map.mjs`, its template, its test, `/map`, `pnpm map`) after crow-ops-private PR 98 gave Crow Control its own collector, and keeps the design-map test's standing-docs check as `tests/standing-docs.test.ts`. The trust page, `openapi` sources, the audit docs, the test-vector README, `protocol-sources.md`, CLAUDE.md and `/decide` point to crow-spec's `decisions/`.
- `vitest run` on `standing-docs`, `docs-tests`, `cut-feature-alignment`, `no-comments`, `openapi.contract`, `what-a-deal-can-do`, `secrets-refs`, `test-classes`: 8 files passed (measured). `pnpm validate:spec`: `spec/openapi.json` fresh (measured). Site build and check: PASS (measured).

## Decisions

- The corpus scripts stay out of lint and out of the comment guard, as they were under `docs/research/`.
- Public docs that cited a moved research note now name it as kept privately and point to `docs/private-materials.md`, rather than linking a private path.

## Handoff

PR 1 (research and reviews) and PR 2 (archive, PRD, cutover record, procurement design) of wave A are open; PR 2 is stacked on PR 1. Left for wave B, because open PRs change these files: `CLAUDE.md` (PR 943) still lists `PRD.md` and says research is in `docs/research/`; `docs/team.md` (PR 938) names `docs/research/`; `site/check.mjs` (PR 937) names `docs/archive/site/` in one failure message; `tests/secrets-refs.test.ts` (PR 912) excludes paths that no longer exist, which is harmless. The deploy records stay in `docs/operations.md` until wave B: five deploy scripts print "the record line for docs/operations.md", and the contract-stack page reads its Sepolia gas figure from that section.
