# T-675: Each adjudicator opens a delivery with a key made for that deal

- **Lane:** settlement
- **Phase:** 2
- **Depends on:** T-667 (ADR-0058, merged)
- **Paths this task may touch:** `docs/decisions/ADR-0059-*`, `docs/decisions-today.md` (D116), `docs/tasks/T-675-*`, `packages/core/src/` (DealKey type, EIP-712, validators), `spec/schemas/`, `spec/openapi/`, `spec/examples/`, `apps/adjudicator/src/`, `apps/operator/src/` (recipients, retire), `apps/demo-cloud/src/` (wiring, key store), `examples/` (seller sealing), `site/ref/http-seller.txt`, `site/llms.txt`, `docs/api.md`
- **Human gate:** yes, for the operator deploy only (Rafa)
- **Status:** review
- **Agent/session:** t-adjudicator-keys-d4d7de, 2026-12-03
- **Roadmap row:** N278

## What exists

- ADR-0058 deletes the rails' plaintext at the final state and signs a deletion record (`apps/operator/src/retire.ts`, `GET /v1/commitments/{id}/deletion`).
- The adjudicators' decryption keys all derive from the World's one secret, `meta.secret` (`apps/demo-cloud/src/world.ts`, `key`), and sellers seal to the registration keys (`site/ref/http-seller.txt`). Nothing makes or erases a per-deal adjudicator key, so the task is still needed.

## Intent

Make the key that opens a delivery on the rails one made for that deal, held by one adjudicator, and erased when the deal reaches its final state. Inputs: a commitment accepted by the primary. Outputs: a signed DealKey per adjudicator and deal, served in the recipients answer; sellers seal to it; adjudicators open with it; the deletion erases it and lists it. Non-goals: puncturable encryption, an HTTP route for outside adjudicators to publish DealKeys, changing deliveries made before the deploy.

## Context

ADR-0059 (this task), ADR-0058, ADR-0040 (standing offers), ADR-0030 (registrations), `docs/neutrality.md`.

## Acceptance criteria

- [x] ADR-0059 and D116 recorded.
- [x] Each adjudicator issues one signed DealKey per commitment it is named in, after the primary's acceptance; the operators serve it in `recipients` only when its signature verifies.
- [x] Our sellers seal to a verified DealKey and fall back to the registration key; the adjudicator opens with the DealKey, then the registration key; an escalation wraps to the appeal adjudicator's DealKey.
- [x] The deletion at the final state erases every adjudicator's deal secret and lists `deal_key` with the public key's SHA-256; nothing erases it earlier.
- [x] An adjudicator that lost its deal key does not judge; its turn passes.
- [x] `neutrality.fallback-judges-with-its-own-deal-key` and `neutrality.adjudicator-withholds-deal-key` pass.
- [x] A test shows `meta.secret` alone opens no delivery sealed to DealKeys.
- [x] Red team on the key lifecycle: early erasure, key reuse, a stolen operator secret, a rotation during an open deal (no rotation is built, so no rotation test: ADR-0059 §3 sets rotation aside; a deal key never rotates).
- [x] Schema 0.18, OpenAPI 0.8; `pnpm validate:spec`, typecheck, tests, lint pass.

## Out of scope

- Deliveries made before the deploy (ADR-0059 §4: Rafa decides).
- Rotation of the registration key, and per-offer keys for standing offers (ADR-0059 §3: a follow-up task).
- The model providers' retention (change E).

## Evidence

- measured: `pnpm typecheck`, `pnpm lint`, `node scripts/comment-guard.mjs` (0 comments not allowed), `pnpm validate:spec` (44/44 examples; OpenAPI fresh), `node site/build.mjs && node site/check.mjs` (PASS).
- measured: `apps/adjudicator/src/deal-keys.test.ts` 7 passed: one key per deal and adjudicator, none before the primary accepts, no registration key opens an adjudicator envelope, `neutrality.fallback-judges-with-its-own-deal-key`, `neutrality.adjudicator-withholds-deal-key`, a lost key passes the turn, an escalation wraps to the appeal adjudicator's deal key.
- measured: `apps/demo-cloud/src/deal-keys.test.ts` 1 passed: over HTTP on the World, both operators serve the same verified keys; no key derived from `meta.secret` opens any adjudicator envelope; the deletion record lists the three `deal_key` digests; the `dk:` rows are gone and the public `dkp:` row stays.
- measured: `packages/core/src/deal-key.test.ts` 3 passed: a DealKey verifies only for its own commitment, adjudicator and domain; a forged signer, a low-order key and junk are refused.
- measured: red team (red-teamer agent, 2026-12-03): 24 tests in `apps/adjudicator/src/deal-keys.redteam.test.ts` and `apps/demo-cloud/src/deal-keys.redteam.test.ts`; four defects and a vacuous test found, all fixed (ADR-0059, Red team); every red-team test passes, none skipped.
- measured: review (reviewer agent): ISSUES, no Critical or High; the Medium (an adjudicator signing two keys could stop a delivery) and the Lows are fixed or recorded in the ADR. One test failed once during the reviewer's run while the full suite ran beside it and passed on its rerun; the full run below is the check.
- measured: the first full `pnpm vitest run` (before the version bump and bundle rebuild were finished): 7,358 passed, 10 failed, all in files rerun since: 162 of 163 passed, and the last (`examples/try.test.ts`) passed after the bundle was rebuilt from committed source.

## Decisions

- DealKeys are issued after the primary's acceptance, not in the terms (ADR-0059, alternative F).
- A seller with no verified DealKey seals to the registration key; there is no refusal.

## Handoff

- **Done:** per-deal keys end to end (PR rafaeldavid/crow#927).
- **Not done:** per-offer keys for standing offers and any rotation of the registration key (ADR-0059 §3, a follow-up task); an HTTP route for an outside adjudicator to publish its DealKey.
- **Deploy (Rafa):** from `main` at the merge commit, in a clean worktree after `main`'s checks pass: `pnpm demo-cloud:deploy` (op1 then op2, then a test deal that must end Released), then `pnpm site:deploy` (the seller reference describes the deal key). No Worker secret is set or rotated. Deals open at the deploy keep their registration-key envelopes and judge as before; deals accepted after it get deal keys.
- **After the deploy:** check `GET /v1/commitments/<id>/recipients` on a new deal shows `dealKey` for all three adjudicators at both nodes, and its deletion record lists `deal_key`.
- **Open for Rafa:** deliveries made before the deploy (ADR-0059 §4).
- **Other lanes' files, left alone:** `docs/quickstart.md` (around line 120) still says to seal to the registration key; `docs/neutrality.md` does not list the new `neutrality.*` deal-key fixtures. The name `dealKey` in `recipients` also names a party's per-deal signing address in `Delegation`; renaming it is cheap only before 0.18 deploys.
