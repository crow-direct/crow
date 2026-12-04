# T-699: The code repositories carry code and the docs code needs

- **Lane:** docs
- **Phase:** 2
- **Depends on:** none
- **Paths this task may touch:** `docs/research/`, `docs/reviews/`, `docs/archive/`, `docs/PRD.md`, `docs/cutover-phase-one.md`, `docs/procurement-agent.md`, `docs/private-materials.md`, `docs/report-corpus/`, `tools/envelope-proof/README.md`, `tools/envelope-proof/methods/guest/src/main.rs`, `tools/one-click/README.md`, `examples/security-review-form.md`, `spec/protocol-sources.md`, `eslint.config.js`, `scripts/record-copies.mjs`, `tests/security-review-form.test.ts`, `tests/install-rules.test.ts`, `tests/cut-feature-alignment.test.ts`, `README.md`, `docs/audit/`, this file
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

## Decisions

- The corpus scripts stay out of lint and out of the comment guard, as they were under `docs/research/`.
- Public docs that cited a moved research note now name it as kept privately and point to `docs/private-materials.md`, rather than linking a private path.

## Handoff

PR 1 of wave A is open. Next: PR 2 removes the archive, the PRD, the cutover record and the procurement agent's design, and fixes their references (the PRD's in Crow Control's strategy view among them). Wave B waits for the coordinator.
