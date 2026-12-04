# T-669: The deletion reaches books behind the chain, unaccepted offers and reference files

- **Lane:** settlement
- **Phase:** 2
- **Depends on:** T-667 (holdback PRs 919, 920 and 921, merged 2026-12-03, not deployed)
- **Paths this task may touch:** `docs/decisions/ADR-0058-*` (an amendment), `docs/decisions-today.md` (its D entry), `docs/api.md` (reference files), `spec/` (schema 0.19 inside the amendment), `packages/core/src/` (the deletion type, the memory store), `packages/settlement/evm/` (`evm-settlement.ts`, `timeouts.ts`), `apps/operator/src/` (`retire.ts`, `sim-world.ts`, the schema version), `apps/demo-cloud/src/` (`world.ts`), `site/llms.txt` and the rebuilt bundles, `tests/`, and fixtures and tests for each
- **Human gate:** yes, for the operator deploy only. It goes out with T-667's deploy.
- **Status:** review
- **Agent/session:** t-669-retention-residuals, started by the T-667 session on 2026-12-03
- **Roadmap row:** N278

## Intent

ADR-0058 deletes a deal's readable content when its state view reports `finalAt`. Three holders never reach that point, and this task brings each one to it without changing who gets paid:

- **A book left behind the chain.** The node cannot rebuild a transaction, so its book stops while the contract moves on to a final stage. Deletion treats the contract's Released, Refunded or Settled stage as final; the state view and settlement stay as they are.
- **An offer the primary never accepts.** The operators expire it at `offerExpiresAt`, as they already do for an accepted offer, with no transaction. Expired is final, so its terms are deleted.
- **Reference files in the public content store.** A file the terms name is deleted when the last deal that names it is retired, and that deal's deletion record lists it.

## Acceptance criteria

- [x] A behind book whose contract stage is final has its terms body pruned and gets a signed deletion record with `finalSource: "contract_stage"`; one whose stage is not final keeps everything; its view keeps `finalAt: null`.
- [x] An Offered deal past `offerExpiresAt` reaches Expired through the operators' pass with no transaction, and its terms are deleted.
- [x] A reference file stays while any deal the operator has not yet retired names its hash; the last deal to close deletes it and lists it as `reference_file`; a retired deal's delivery ciphertext is never deleted as a reference.
- [x] `neutrality.*` fixtures show deals still settle when deletion runs: `neutrality.reference-shared-by-open-deal`, `neutrality.unaccepted-offer-expires`, `neutrality.behind-final-deletes`.
- [x] ADR-0058 amendment and schema 0.19.
- [x] A red team (kind 5); its Critical and High findings fixed.

## Evidence

Labels: measured, inferred, guessed. All on this machine, 2026-12-03, anvil standing in for Sepolia; no Sepolia transaction was sent.

- Residuals 1 and 2, settlement level: `packages/settlement/evm/timeouts.test.ts`, `tests/spec.test.ts`, `apps/demo-cloud/src/retire.test.ts` and both T-667 red-team files: 5 files, 336 tests passed (measured). The behind-book test shows no prune before the contract stage is final, a prune after, `finalAt: null` in the view, and `finalSeenAt` kept across a restart.
- Residuals 1 and 2, World level: `apps/demo-cloud/src/timeouts.anvil.test.ts`, 4 of 4 passed in 484 s, including `neutrality.unaccepted-offer-expires` and `neutrality.behind-final-deletes` (measured).
- Residual 3: `apps/demo-cloud/src/retire-files.test.ts` 2 of 2 passed, including `neutrality.reference-shared-by-open-deal` (measured).
- Red team: 9 attack tests; after the fixes `apps/demo-cloud/src/retire-files.redteam.test.ts` 5 of 5 and `apps/operator/src/retire-files.redteam.test.ts` 3 of 3 pass (measured). The flood of 40 offers of 4,000 inputs each sweeps 19 waiting files in 60 ms (measured; the red team measured 4.2 to 5.0 s for 120 files before the fix, so the two numbers are not like for like).
- Kind 5 local checks after the red-team fixes, at df655885: `pnpm exec vitest run packages/settlement packages/core apps/operator apps/demo-cloud tests/spec.test.ts` with anvil: 129 files passed and 1 skipped; 2,532 tests passed, 2 expected failures, 2 skipped, in 1,013 s (measured). `examples/mandate.test.ts`, `verify.test.ts`, `deal-record.test.ts`: 70 passed (measured). `pnpm typecheck` and `pnpm lint` pass (measured).
- After merging main (T-675's schema 0.18) and moving this change to 0.19: `pnpm exec vitest run packages/settlement packages/core apps/operator apps/demo-cloud apps/adjudicator tests examples/mandate.test.ts examples/verify.test.ts` with anvil: 216 files passed and 2 skipped; 4,330 tests passed, 2 expected failures, 5 skipped, in 776 s (measured). This includes `tests/cut-feature-alignment.test.ts`, which failed on CI before the fix. `pnpm lint` passes; `pnpm validate:spec`: 45 of 45 examples valid (measured).
- `pnpm validate:spec`: 44 of 44 examples valid, `spec/openapi.json` fresh (measured). `node site/build.mjs && node site/check.mjs`: PASS; `buy.mjs` and `try.mjs` pins unchanged (measured).

## Decisions

- **The contract's final stage counts for deletion only.** Changing the state view's `finalAt` for behind books would change what clients and the day's metrics read; the task asked for deletion without a settlement change.
- **`finalAt` for a behind book is the time this node first read the final stage.** The contract keeps a time (`t1`) for decisions and escalations, but not for a reclaim, an early accept or a mutual settlement, so one rule covers every path. The record says so with `finalSource`.
- **A deal holds a file until it is retired, not until it is final.** Otherwise a pass between a deal's final state and its own retirement deletes the file unlisted.
- **A sealed open deal holds every file.** The operator cannot see which files it names.
- **Schema 0.19, additive,** for the new item kind and `finalSource`. The bump moves every `$id`; T-675 took 0.18 first (D116; live on both operators since 2026-12-03 20:38 UTC); 0.19 is not deployed.

## Handoff

- Left (Low): `expire_offer` makes two chain reads outside the timeouts' per-pass read cap; a stranger who knows a public reference's hash can delete it before a buyer's offer (recover by re-upload); a far-future sealed offer keeps reference files on the rails.

- The operator deploy waits for Rafa, together with T-667's.
- After the deploy, the Sepolia deal `0x53a891546e7795c930cd7fc09e605fe44cd6c9d956fc202307c5326f8352f3d9` should get a deletion record with `finalSource: "contract_stage"` on the first World pass; check `GET /v1/commitments/0x53a8…f3d9/deletion`.
