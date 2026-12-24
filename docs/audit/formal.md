# Formal results on the next contracts: what is proved, what is bounded, what is open

**State:** on `contracts-next` at `667f3bab` (signing domain 0.9, not deployed), the model checks and the symbolic tests of 2026-12-22 found no way to move held funds outside a deal's signed terms. One symbolic check, of the settlement, timed out in the solver with no counterexample found, and is open. This page lists each property, how far its result reaches and the command. The models are described in [`formal/README.md`](../../formal/README.md); [`invariants.md`](invariants.md) maps every property to its tests.

Three words, used strictly:

- **Proved:** the tool searched every case of the stated question and found no counterexample. Each row says what it assumes.
- **Bounded:** the tool searched every case up to a stated bound.
- **Open:** the tool did not finish, or the property was not put to a tool.

Labels: **measured** (produced by the named command on 2026-12-22 or 23), **inferred** (concluded from reading).

## 1. The properties that matter most

| Property | Result | By what | What the result assumes |
| --- | --- | --- | --- |
| Each escrow pays out at most once, or twice in one fixed order: the fee at a reject that holds the price, then the price once | **Bounded** by Halmos for every function but the settlement, whose check timed out; **proved for the model** by TLC (`SettleOnce`) | Halmos: `check_closed_*` and one check per function | One deal from any stored state, one call. The escrow is a recorder, not Commerce Payments' code |
| Money lands only on the two addresses the terms name, plus the fee to the adjudicator whose turn it is | the same | Halmos: `_paymentOfTerms` and `_feeOnlyTo` in every check; TLC: `PaidAsClosed`, `SignersHoldNothing` | The rules contract names the payer, the receiver and the fee receiver; the escrow then pays them |
| No two valid calls give opposite payouts for one deal (crow#1414) | **False by design, and listed:** 49 pairs, each reached with a trace; the pairs the design means to exclude are not reached | TLC: `OnlyKnownOverlaps`, `BlocksAsListed`, the `W_Overlap_` witnesses (crow-direct/crow#1446) | A property of the model. [`known-issues.md`](known-issues.md) records each pair |
| A timeout and the step it ends never land at one block time | **Proved** for the four timeouts, **bounded** for the steps they end | Halmos: the time assertions of each check | As the first row |
| Each signed digest binds the chain, the contract, the deal and the signer's role | **Proved**, given that keccak256 has no collisions, for the offer, the agree, the early accept, the cancel, the delivery and the acceptance | Halmos: `Digests.sym.t.sol`, 12 checks | The token is fixed. The two-chains check leaves out the chain of deployment. The decision and the settlement are pinned by the test vectors, not by these checks |
| Arithmetic on price, fee and deadlines cannot wrap | **Proved** | Halmos: `check_paymentInfo_isExact`, `check_paymentInfo_fundByFits` | None beyond the harness |
| Which key a payment releases | **Proved for the model** | TLC: `formal/KeyRelease.tla` | The model, not the bytecode |
| A seller's standing-offer contract approves only what its key signed or its template implies | **Proved for the model** | TLC: `formal/StandingSeller.tla`, every property (section 2) | The model, not the bytecode. The model shows that its guards are enough for the properties in every order of the steps; that the Solidity has those guards was checked by reading and by tests. Three of the seven properties are true by construction and add nothing to the definitions they restate (`BlobSignsOnlyItsOwn`, `OnlyTheKeyWrites`, `FundsOnce`; `formal/README.md` marks them). It takes "the take's terms are the template's" as given. Tests check the bytes (`contracts/test/unit/StandingOfferVectors.t.sol`, `contracts/test/attack/ReviewStandingSeller.t.sol`) |

## 2. Model checking (TLC)

| What | Result [measured] | Command |
| --- | --- | --- |
| `Holdback.tla`, both profiles: the safety configs and the reach witnesses | 122 of 122 configs meet expectations | `formal/check.sh safety` |
| The broken variants | 99 of 99 fail as written | `formal/check.sh broken/` |
| `KeyRelease.tla` | 11 of 11 | `formal/check.sh key/` |
| The overlap property (crow#1446): four configs and nine broken variants | 13 of 13 | `formal/check.sh overlap` |
| Its 49 reach witnesses | 49 of 49 reached | `formal/check.sh Overlap` |
| The liveness configs | **not run** on this branch for this record | `formal/check.sh live-` |
| `StandingSeller.tla` (from `main`; on this branch the seller contract differs in the 0.9 fields only): one safety config, 26 broken variants, 7 reach witnesses | 34 of 34 meet expectations on `main` | `formal/check.sh standing` |

The first three ran with the overlap property's definitions in the model, on the branch of crow#1446.

## 3. Symbolic tests (Halmos)

The tests are in `contracts/symbolic/` (crow-direct/crow#1453), and `contracts/symbolic/README.md` says what each check assumes: any stored state for one deal, one call with any arguments, free signatures, a recording escrow, the deployment's token, byte strings of 0, 65 or 1,024 bytes and lists of at most two entries, and, for the later steps, terms that could have funded.

| Checks | Result [measured] |
| --- | --- |
| A closed deal takes no call: `check_closed_agreeAndFund`, `_deliver`, `_cancel`, `_decide`, `_earlyAccept`, `_mutualSettle`, `_timeouts` | 7 of 7 pass |
| `check_agreeAndFund`, `check_deliver`, `check_cancel` | pass |
| `check_decide`: every outcome, the return for cure and the reject that holds the price included | pass, after 65 minutes of search |
| `check_earlyAccept`: before a decision and during the grace period after a reject | pass |
| `check_mutualSettle` | **timed out**: the search of every path finished after 110 minutes and found no counterexample, but the solver did not settle every query within its limit of 120 s each. Not proved and not refuted |
| `check_reclaim`, `check_triggerFallback`, `check_triggerDefault`, `check_triggerRefund` | 4 of 4 pass |
| `check_paymentInfo_isExact`, `check_paymentInfo_fundByFits` | pass |
| The 12 digest checks | 12 of 12 pass |

Two results needed a change to a check before they passed, and neither was a fault in the contract: the later-step checks assume terms that could have funded (the first run found terms with a `fundBy` above 48 bits, which never fund), and the two-chains check leaves out the chain of deployment, where Halmos reports a false equality.

Tool [measured]: Halmos 0.3.3 with z3-solver 4.12.6.0. From `contracts/`:

```bash
FOUNDRY_PROFILE=symbolic halmos --forge-build-out out-symbolic --solver-timeout-assertion 120000
```

## 4. What no tool settled

- **The settlement path, symbolically.** The check timed out. Unit, fuzz and invariant tests cover it.
- **The bytecode of the escrow**, relied on unchanged; the invariant campaigns run the real one.
- **The drand verifier**, by a solver. The review re-derived its constants, and the tests run nine real rounds.
- **Messages signed and held back.** The model signs an accept, a settlement or a cancel ahead, never a decision, so it does not find a held-back return for cure ahead of a later decision ([`known-issues.md`](known-issues.md), CX-3). A test shows that one.
- **The release rule.** The model has no variable for `on_decision` against `on_decision_and_key`, so it returns any posted delivery for cure. The contract refuses a cure where the terms name `on_decision` (STD-1); every behaviour of the contract is still a behaviour of the model, and tests show the refusal.
- **Sequences of two or more calls, symbolically.** The single-call checks start from any stored state; the invariant campaigns run random sequences.
- **Liveness of the bytecode.** That every funded deal ends is a property of the model.
- **The seller contract's bytes.** The model takes the blob's decoding and the template's field-by-field copy as given. Tests and mutation testing cover them ([`test-quality.md`](test-quality.md)).
