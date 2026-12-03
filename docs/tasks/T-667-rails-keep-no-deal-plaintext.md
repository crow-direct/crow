# T-667: Crow's servers keep no readable deal content once a deal settles

- **Lane:** settlement
- **Phase:** 2
- **Depends on:** none
- **Paths this task may touch:** `docs/decisions/ADR-0058-*`, `docs/decisions-today.md` (its D entry), `docs/api.md` (the record and the new route), `spec/` (inside ADR-0058), `packages/core/src/`, `apps/adjudicator/src/`, `apps/operator/src/`, `apps/demo-cloud/src/`, `apps/demo/` (the transcript opens the notes), `packages/settlement/` (terms only), `examples/`, `site/llms.txt` and `site/ref/` (the record's new shape), `eslint.config.js` (the log rule), `tests/`, fixtures and tests for each
- **Human gate:** yes, for the operator deploys only (each PR names the deploy it needs)
- **Status:** in progress
- **Agent/session:** t-rails-retention-621dd7, started by the coordinator on 2026-12-03
- **Roadmap row:** N278

## What exists

- The adjudicators open a delivery in memory and write no copy (`apps/adjudicator/src/service.ts`, `intake`).
- The judgment record is public for every live deal and kept forever: each check's `detail`, each screen signal's `detail`, and each prose verdict's `evidence`, `injectionEvidence` and `rationale` can quote the delivery (`apps/demo-cloud/src/world.ts`, `jr:`, `jrr:`, `jd:`).
- The terms, including the order text a party puts in the scope, sit in plaintext in the World object's events (`e:`) and books (`b:`) forever.
- The operator's idempotency cache holds full response bodies in memory until a restart (`apps/operator/src/idempotency.ts`).
- No log line carries content today, by convention only.
- The investigation that mapped every holder: crow-private `security/2026-12-03-deal-data-retention.md` at 76c52e4.

## Intent

The rule, Rafa's on 2026-12-03: once a deal is settled (its final state, never a timer), Crow's rails keep no plaintext of its content. The rails are the operators, the adjudicators, their panels, their logs and caches, and Crow Control. Ciphertext that only the parties' keys open may stay, and so does the minimal signed record: hashes, signatures, states, amounts and outcomes. The buyer's and the seller's copies are theirs and untouched.

This task builds the rails side of that rule, as changes D, F, H, L and J of the plan, plus the deletion record:

- **D:** a new judgment record carries its free text sealed to the parties, so the public record keeps check IDs, pass or fail, scores, decisions and hashes.
- **F:** at a deal's final state the World object deletes the plaintext the rails still hold for it.
- **H:** at the final state the stored terms body is replaced by its hash.
- **L:** at the final state the idempotency cache drops the deal's entries.
- **J:** a test fails when a log line carries terms or delivery text; a lint rule keeps `console` out of the judging path.
- **The deletion record:** one record per deal, signed by the operator, saying when, which kinds, and the hash of each deleted item.

Non-goals: the model providers' retention (E, Rafa is choosing) and per-deal adjudicator keys (G). Both are separate tasks.

## Context

- ADR-0058 (this task's decision), ADR-0001, ADR-0020, ADR-0024, ADR-0031, ADR-0049, ADR-0050.
- D26 (the law is the backstop), D32 (parties carry responsibility), D35 (rails, not a record-keeper).

## Acceptance criteria

- [ ] ADR-0058 records the design, the alternatives and the litmus tests, with the schema version bump inside it.
- [ ] J: `apps/demo-cloud/src/log-guard.test.ts` runs deals with marker strings in the terms and the delivery and fails if any captured log line carries one; a mutation that logs the deliverable description makes it fail. ESLint refuses `console` in `apps/adjudicator/src` and `packages/judgment/src`.
- [ ] D: a judgment record written after the change carries no check detail, screen detail or judge free text in plaintext; its sealed notes open with the buyer's key (and the seller's, when the terms name one) and match the hash the record binds; the record's hash recomputes from the served body.
- [ ] F: on a settled deal the World object holds no plaintext judge text, check detail or adjudicator copy; the operator still serves the state, the receipts and the record's outcome.
- [ ] H: new events carry the terms in hashed form; on a settled deal the book holds no terms body; the commitment ID and every event hash still recompute from what is served.
- [ ] L: no rails cache holds a settled deal's content, and every idempotency replay still returns its first response.
- [ ] The deletion record exists for each settled deal, verifies against the operator's receipt signer, and lists each deleted item's kind and hash.
- [ ] A `neutrality.*` fixture shows a deal still settles when deletion runs, and that deletion never runs before the final state.

## Out of scope

- E (model providers) and G (per-deal adjudicator keys).
- Crow's own copies as a party (the procurement runner, the test seller, Slack).

## Evidence

Fill this in before review. Label each item measured, inferred or guessed.

- J: `pnpm vitest run apps/demo-cloud/src/log-guard.test.ts`: 3 passed (measured, 2026-12-03). With a `console.warn` of the deliverable description added to `Adjudicator` intake and `tsc -b apps/demo-cloud` run, 2 of 3 failed (measured); reverted. ESLint flags a `console.log` in a probe file under `packages/judgment/src` (measured).
- D: `packages/core/src/notes.test.ts` 3 passed: each party opens the same notes, a stranger and a moved record open nothing, two seals of one short note differ (measured). The adjudicator, demo and reference suites open the notes with the buyer's key where they read details (measured).
- H: `apps/demo-cloud/src/hashed-terms.anvil.test.ts` 1 passed on a local chain (measured, 2026-12-03). Events carry hashed terms from the start; after the final state neither the book nor the events hold the body; `/terms` serves `prunedTerms`, from which the commitment ID recomputes and the seller's signature verifies; a pre-change event is rewritten once and marked; a storage scan of `b:` and `e:` finds no terms marker.
- F and the deletion record: `apps/demo-cloud/src/retire.test.ts` 6 passed, including `neutrality.deletion-waits-for-final` and a deletion cut short and finished on reopen (measured). A storage scan after a settled deal finds no check or delivery marker (measured).
- Operator, World, anvil and contract suites: 2,243 passed, 0 failed, with contracts built so the anvil worlds ran (measured, 2026-12-03). `pnpm validate:spec`: 43 of 43 examples valid, `spec/openapi.json` fresh (measured).

## Decisions

- Every check and screen `detail` is sealed, not only the ones a check might fill with values: one rule, no classifier of which detail can echo content.
- The research pass (Fable, max effort) changed three things: the operator's idempotency cache is not evicted, because it holds no content and eviction would break exact replays; the terms go to a hashed form in events from the start rather than being pruned from hash-chained events; and the deletion writes a pending row first, so a crash keeps the hashes.
- `prepare/offer` adds a notice when the seller names no encryption key, rather than refusing the offer.
- The deletion is counted in the day's telemetry, which never carries a deal ID; the signed record is the per-deal log.

## Handoff

- PR 1: ADR-0058, D114, this file, and J (the log guard and the lint rule).
- PR 2: D, F and the deletion record, schema 0.17. Needs the operator deploy; the pinned site bundles (`setup.mjs`, `take.mjs`, `serve.mjs`, `seller-worker.mjs`) embed core's validators and need `node site/build.mjs` before they read 0.17 records, which waits for the coordinator.
- PR 3: H, the hashed terms form in events, the book's body dropped at the final state, the one-time rewrite of pre-change events, and `examples/verify.ts` reading `prunedTerms`. The pinned bundles that embed `verify.ts` (`buy.mjs` among them) need the coordinator's rebuild before their deal record verifies a settled deal's terms.
- Left for a follow-up task: books left `behind`, unaccepted offers that never expire on a chain, and reference files in the public store.
- After the track is live: update the Q7 draft in crow-private `security/2026-12-03-deal-data-retention.md`.
