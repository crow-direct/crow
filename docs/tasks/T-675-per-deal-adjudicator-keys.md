# T-675: Each adjudicator opens a delivery with a key made for that deal

- **Lane:** settlement
- **Phase:** 2
- **Depends on:** T-667 (ADR-0058, merged)
- **Paths this task may touch:** `docs/decisions/ADR-0059-*`, `docs/decisions-today.md` (D116), `docs/tasks/T-675-*`, `packages/core/src/` (DealKey type, EIP-712, validators), `spec/schemas/`, `spec/openapi/`, `spec/examples/`, `apps/adjudicator/src/`, `apps/operator/src/` (recipients, retire), `apps/demo-cloud/src/` (wiring, key store), `examples/` (seller sealing), `site/ref/http-seller.txt`, `site/llms.txt`, `docs/api.md`
- **Human gate:** yes, for the operator deploy only (Rafa)
- **Status:** in progress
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

- [ ] ADR-0059 and D116 recorded.
- [ ] Each adjudicator issues one signed DealKey per commitment it is named in, after the primary's acceptance; the operators serve it in `recipients` only when its signature verifies.
- [ ] Our sellers seal to a verified DealKey and fall back to the registration key; the adjudicator opens with the DealKey, then the registration key; an escalation wraps to the appeal adjudicator's DealKey.
- [ ] The deletion at the final state erases every adjudicator's deal secret and lists `deal_key` with the public key's SHA-256; nothing erases it earlier.
- [ ] An adjudicator that lost its deal key does not judge; its turn passes.
- [ ] `neutrality.fallback-judges-with-its-own-deal-key` and `neutrality.adjudicator-withholds-deal-key` pass.
- [ ] A test shows `meta.secret` alone opens no delivery sealed to DealKeys.
- [ ] Red team on the key lifecycle: early erasure, key reuse, a stolen operator secret, a rotation during an open deal (no rotation is built: ADR-0059 §3).
- [ ] Schema 0.18, OpenAPI 0.8; `pnpm validate:spec`, typecheck, tests, lint pass.

## Out of scope

- Deliveries made before the deploy (ADR-0059 §4: Rafa decides).
- Rotation of the registration key, and per-offer keys for standing offers (ADR-0059 §3: a follow-up task).
- The model providers' retention (change E).

## Evidence

Fill this in before review.

## Decisions

- DealKeys are issued after the primary's acceptance, not in the terms (ADR-0059, alternative F).
- A seller with no verified DealKey seals to the registration key; there is no refusal.

## Handoff

Not started beyond the ADR.
