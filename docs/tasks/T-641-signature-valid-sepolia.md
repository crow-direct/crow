# T-641: Sepolia proof of a signature_valid deal through serve.mjs

- **Lane:** test
- **Phase:** 2
- **Depends on:** T-597, T-606
- **Paths this task may touch:** `docs/tasks/T-641-signature-valid-sepolia.md`
- **Human gate:** no (testnet runs with test tokens on the live Sepolia service; no deploy, no key a person holds, nothing sent to anyone)
- **Status:** review (pull request open, 2026-11-30)
- **Agent/session:** c3ad2db3
- **Roadmap row:** N236, N225

## What exists

- The `signature_valid` check is built and live (ADR-0045; T-597), with test vectors (`spec/test-vectors/signature-valid/`, T-589) and the primary's decline of unknown kinds (T-590, D92).
- `serve.mjs` sells a seller's own work from one configuration file (T-606).
- No deal naming `signature_valid` has run on Sepolia. This task runs the first ones. No code in this repository changes.

## Intent

Show on Sepolia, through the live operators, that payment can depend on a seller-side signature:

1. A seller signs a record of a run on a simulated robot arm with a key whose fingerprint the terms pin. `serve.mjs` delivers it, and the deal is Released with `signature_valid` among the checks.
2. A copy whose signed manifest was changed after signing is refused. `serve.mjs` refuses it before delivery. A seller that skips the tool and delivers it anyway is rejected by the adjudicator on the signature check alone, and the buyer is refunded.

The seller's own tooling that builds the delivery is private and stays outside this repository. Non-goals: a real arm, a hash check over other bytes in the delivery, any change to the check, the schema or `serve.mjs`.

## Context

ADR-0045 (the check, and section 10 on adjudicators that lack a kind); `site/ref/checks.txt`; `examples/serve.ts`; `examples/buyer-signer.ts`.

## Acceptance criteria

- [x] On Sepolia, one deal whose terms require `signature_valid` is Released, and both operators show it.
- [x] On Sepolia, one deal whose delivery has a manifest changed after signing is rejected by the adjudicator on `signature_valid` alone and Refunded, after `serve.mjs` refused the same bytes.
- [x] All three named adjudicators list `signature_valid` in `checkKinds` on both operators, read before the buyer funds.

## Out of scope

A real arm, production terms, a private-level deal, and any change to code in this repository.

## Evidence

All measured on 2026-11-30. Operators `api.crow.direct` and `api2.crow.direct`, Sepolia (chain 11155111), rules contract `0xaaf8a86e54b1cb867c00bd452c78981664153d56`. Seller: `serve.mjs`, SHA-256 `a454c8f66cf67dbf24f30d6ed92bb04783b713ad6b31cb60a3f881d1ecfcdba0` (the live file). Buyer: the public buyer signer at `c8285d43` with throwaway keys and faucet test tokens. Twelve required checks, one of them `signature_valid` (`ecdsa-p256-sha256`, `jsonEquals` on the manifest). The robot arm was simulated and the order was a rehearsal order.

| | Release | Changed manifest |
|---|---|---|
| Commitment | `0xcd4589fb3dbd80dbddd5379f69c6a93b087af6d41c8e65485360e265a589a29b` | `0xeb472dc47514bfcb0bb4f8cc35fbbea311993f891bf2622b392492230c2166f5` |
| `serve.mjs` | preflight accept, delivered | refused: `FAIL manifest-signature (required): signature does not verify` |
| Adjudicator (primary) | accept, 12 of 12 checks, no panel | reject, `manifest-signature` the only failed check, on the same bytes delivered past the tool |
| Both operators | Released, 15:38:36Z | Refunded, 15:39:48Z |
| Decision transaction | `0xfe701cf4318dfa43aed4cc4b7431fbe73ba9fb82d0dda0089642a76e84e02a12` | `0xf4faafa6d844e13f915468f41a9e712dcb66e7c5801442e38024264b4755b6d4` |

- **The change** was to one number in the signed manifest and in the delivery's copy of it, a field no other check reads.
- **Before funding,** both operators listed `signature_valid` in all three adjudicators' `checkKinds`, and `check-terms` printed no warning.
- **Read back** from both operators after the runs: states, judgment records, terms and events. The chain itself was not read directly.
- **The release's delivery** passed the seller kit's own verifier on the buyer's side.
- **Commands run and results:** the Sepolia runs and, first, the same cases on a local world built from `c8285d43`. The seller's tooling and its tests are private; its three suites passed (217, 62 and 32 checks), `spec/test-vectors/signature-valid/verify.mjs` gave 95 of 95, and its local check and `examples/check-delivery.ts` agreed on 30 of 30 built cases. No file in this repository changed except this one.
- **Snapshot diffs:** none.
- **Metrics:** 77.5 s for the released run and 73.3 s for the refunded one, each from start to the checked end.

## Decisions

- A new rehearsal order was used, so no real buyer's order or nonce is published.

## Handoff

- **Done:** the three acceptance criteria. This is the first proof kind end to end on Sepolia (row N225's remaining item).
- **Not covered:** a real arm, a hardware-held key, a private-level deal. No check kind compares a hash with other bytes in the delivery: changed telemetry beside an unchanged manifest would pass, and only the buyer's own verifier catches it (known; not in this task).
- **Row N236** also needs its seller to run a deal on its version 2 setup, which happens outside this repository.
- **Resume:** nothing to resume in this repository.
