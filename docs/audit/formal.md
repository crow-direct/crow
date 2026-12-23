# Formal results: what is proved, what is bounded, what is open

**State:** on `main` at `e562f1c4`, two model checks and one symbolic test suite ran on 2026-12-22, and none found a way to move held funds outside a deal's signed terms. Two symbolic checks, both of the settlement, timed out in the solver with no counterexample found, and are marked open. This page lists each property, how far its result reaches, and the command that reproduces it. It is the short index; [`invariants.md`](invariants.md) maps every property to its tests, and [`formal/README.md`](../../formal/README.md) describes the models.

Three words, used strictly on this page:

- **Proved:** the tool searched every case of the stated question and found no counterexample. The question is always narrower than "the contract is correct"; each row says what it assumes.
- **Bounded:** the tool searched every case up to a stated bound (the number of deals, the length of an array, the size of a byte string) and found none.
- **Open:** the tool did not finish or timed out, or the property was not put to a tool. Tests and reading cover it, as the row says.

Labels: **measured** (produced by the named command on 2026-12-22), **inferred** (concluded from reading).

## 1. The properties that matter most

| Property | Result | By what | What the result assumes |
| --- | --- | --- | --- |
| Each escrow pays out at most once | **Bounded** by Halmos for every function but the settlement, whose two checks timed out; **proved for the model** by TLC | Halmos: `check_closed_*` and the per-function checks (section 3); TLC: `SettleOnce` (section 2) | The symbolic checks start one deal from any stored state and make one call, so they hold for every sequence of calls [inferred: a closed deal takes no call, and every call that touches the escrow closes the deal]. They see the escrow as a recorder, not Commerce Payments' code |
| Money lands only on the two addresses the terms name, plus the fee to the adjudicator whose turn it is | **Bounded** by Halmos for every function but the settlement, whose two checks timed out; **proved for the model** by TLC | Halmos: `_paymentOfTerms` and `_feeOnlyTo` in every per-function check; TLC: `PaidAsClosed`, `SignersHoldNothing` | The rules contract names the payer, the receiver and the fee receiver in each escrow call. That the escrow then pays those addresses is Commerce Payments' behaviour, relied on unchanged ([`scope.md`](scope.md)) |
| No two valid calls give opposite payouts for one deal (crow#1414) | **False by design, and listed.** A timeout and the step it ends never both land (proved by Halmos for the three timeouts, bounded for the steps they end). A buyer's early accept in Delivered has no deadline, so it and the fallback's takeover are both valid from `judgeBy` | Halmos: the time assertions of the per-function checks; TLC on the next contracts' model: `OnlyKnownOverlaps`, 42 pairs, each reached (crow-direct/crow#1446) | The list of pairs is a property of the model of the next contracts. On `main` the pairs without a cancel, a return for cure or a grace period apply [inferred] |
| Each signed digest binds the chain, the contract, the deal and the signer's role | **Proved**, given that keccak256 has no collisions, for the offer, the agree, the early accept, the delivery and the acceptance. The decision and the settlement, whose hashes read byte strings and a list, are not in the symbolic checks; the test vectors pin them to `packages/core` | Halmos: `Digests.sym.t.sol` (section 3) | keccak256 has no collisions (Halmos's model). The token is fixed: the commitment ID hashes it as a hex string, which Halmos cannot follow for an unknown address |
| Arithmetic on price, fee and deadlines cannot wrap | **Proved** | Halmos: `check_paymentInfo_isExact`, `check_paymentInfo_fundByFits`, and the amount assertions of every per-function check | None beyond the harness: the contract's own bytecode runs |
| A seller's standing-offer contract approves only what its key signed or its template implies | **Proved for the model** | TLC: `formal/StandingSeller.tla`, every property (section 2) | The model, not the bytecode. The model shows that its guards are enough for the properties in every order of the steps; that the Solidity has those guards was checked by reading and by tests. Three of the seven properties are true by construction and add nothing to the definitions they restate (`BlobSignsOnlyItsOwn`, `OnlyTheKeyWrites`, `FundsOnce`; `formal/README.md` marks them). It takes "the take's terms are the template's" as given. Tests check the bytes (`contracts/test/unit/StandingOfferVectors.t.sol`, `contracts/test/attack/ReviewStandingSeller.t.sol`) |

## 2. Model checking (TLC)

TLC searches every reachable state of a finite model. A passing config is a proof about the model for the stated constants. The models are specs: the contracts are checked against them by reading and by tests, as [`formal/README.md`](../../formal/README.md) maps.

| Model and config | Result | States | Command |
| --- | --- | --- | --- |
| `formal/StandingSeller.tla`, `standing/safety.cfg`: `BlobSignsOnlyItsOwn`, `TakeNeedsAnOpenTemplate`, `OnlyTheKeyGoesBeyondTheTemplate`, `FundedTakeKeepsItsDelivery`, `OnlyTheKeyWrites`, `OneWay`, `FundsOnce` | proved for two templates and two fills [measured] | 214,208 distinct | `formal/check.sh standing` |
| The same model, 26 broken variants (`broken/standing/`): one for each guard of the two blob approvals, each of the key's four steps taken by someone else, each way of undoing a write, and a second funding | each fails as its config says [measured] | — | the same command |
| The same model, 7 reach witnesses (`standing/reach/`) | each reached [measured] | — | the same command |
| `formal/Holdback.tla`, phase-one and full profiles: 8 safety configs, 39 reach witnesses, 50 broken variants | every config meets its expectation: the safety configs pass, each witness is reached, each broken variant fails as its config says [measured] | 64,225 distinct states per phase-one safety config, 644,257 with a halting actor; 72,221 and 745,123 in the full profile | `formal/check.sh safety`, `formal/check.sh broken/` |
| `formal/Holdback.tla`: the 16 liveness configs (every funded deal ends when anyone may trigger the timeouts, even when one named actor halts: the buyer, the seller, each adjudicator, the operator, the beacon, the payment address) | proved for the model, 16 of 16 [measured] | 105,985 to 169,090 distinct states each | `formal/check.sh live-` (27 minutes of TLC time on a loaded machine) |

`formal/Holdback.tla` on `main` did not change in this review. The overlap property of crow#1414 is in the next contracts' copy of the model, where the cancel, the return for cure and the grace period are (crow-direct/crow#1446).

## 3. Symbolic tests (Halmos)

Halmos runs the compiled bytecode on symbolic inputs: one run stands for every value of each argument. The tests are in `contracts/symbolic/` and compile under their own Foundry profile, so the test suites never compile them.

How to read a result:

- **The start is any stored state.** Each test writes any stage, attempt, `t1`, seed tag, reason, decider and posted delivery hash for one deal, reachable or not, at any block time, and then makes one call with any arguments. A property that holds from any state holds after any sequence of calls.
- **Signatures are free.** The search may pick any signature that passes the check. That covers every call a signer could ever authorize, and says nothing on who can forge one.
- **The escrow is a recorder** that refuses nothing and counts what each call asked for.
- **Byte strings and arrays are bounded:** each `bytes` and `string` argument has length 0, 65 or 1,024 bytes, and each array has 0, 1 or 2 elements (Halmos's defaults). The static arguments (the terms, the delivery, the stored state, the time) are unbounded.
- **The token is the deployment's.** Terms with another token never fund (`contracts/test/unit/SingleToken.t.sol`).
- **The later steps assume terms that could have funded:** the deadlines in order, `fallbackBy` no later than the last RFC 3339 instant, each window within 32 bits. `check_agreeAndFund` shows that funding lands with no other terms, and a stored deal is always found by the ID of the terms that funded it.

| Check | Result | What it shows, when the call lands | Reach |
| --- | --- | --- | --- |
| `check_closed_agreeAndFund` | pass | A deal in any stage but None never funds again | bounded: signatures of 0, 65 or 1,024 bytes |
| `check_closed_deliver`, `check_closed_decide`, `check_closed_earlyAccept`, `check_closed_mutualSettle` | pass | A deal that is Released, Refunded or Settled takes none of these calls, whatever the arguments | bounded: byte strings and lists as above |
| `check_closed_timeouts` | pass | A closed deal takes no `reclaim`, `triggerFallback` or `triggerDefault`, and the escrow sees no call | every input |
| `check_agreeAndFund` | pass | Funding lands only from stage None, before the offer's and both messages' expiry, with the five deadlines in order, the windows and the dispute fields as the terms must have them, a deadline no later than the last RFC 3339 instant, and no bond. It asks the escrow for exactly one authorization of price + fee through the ERC-3009 collector | bounded: signatures |
| `check_deliver` | pass | A delivery lands only in Held, before `deliverBy`, with attempt 1, and the escrow sees no call | bounded: the signature |
| `check_decide` | pass | A decision lands only on the turn of its stage and before that turn's deadline. An escalation asks the escrow for nothing. An accept asks for one capture of price + fee with the fee to the adjudicator of the turn. A reject asks for a capture of the fee alone and a void. No other outcome exists | bounded: the two key strings, the beacon proof and two signatures; 33 minutes of search |
| `check_earlyAccept_envelopeFirst`, `check_earlyAccept_envelopeSecond` | pass | The buyer's accept lands only in Held before `deliverBy` or in Delivered, and asks for one capture of the price with no fee and a void of the fee | bounded: the key list has at most two entries and the buyer's envelope is the first or the second |
| `check_mutualSettle_envelopeFirst`, `check_mutualSettle_envelopeSecond` | **open, timed out**: the search of every path finished, after 148 and 73 minutes, and found no counterexample; the solver did not settle every query within its limit of 120 s each. Not proved and not refuted [measured, 2026-12-23] | A settlement lands only in the four open stages, captures at most the price with no fee, and voids exactly when something is left | bounded: at most two payouts, two key entries |
| `check_reclaim` | pass | The reclaim lands only in Held from `deliverBy`, closes the deal as Refunded and Reclaimed, and asks for at most one void and no capture | every input |
| `check_triggerFallback` | pass | The fallback's takeover lands only in Delivered from `judgeBy`, and the escrow sees no call | every input |
| `check_triggerDefault` | pass | The default lands only in FallbackJudging from `fallbackBy` or in Escalated from the escalation's deadline, closes the deal as Refunded and Defaulted, and asks for at most one void and no capture | every input |
| `check_paymentInfo_isExact`, `check_paymentInfo_fundByFits` | pass | The payment's amount is price + fee and its expiry is `fallbackBy + appealDecideSec + EXPIRY_MARGIN`, as exact sums, or the call reverts; for terms that fund, the pre-approval expiry is `fundBy` without truncation | every input |
| `check_agree_bindsDealAndBuyer`, `check_earlyAccept_bindsDealBuyerAndDelivery`, `check_delivery_bindsDealAndEveryField` | pass | Two messages of one type with the same struct hash have the same deal, signer and fields | every input, given keccak256 has no collisions |
| `check_commitmentId_bindsPartiesMoneyAndDeadlines` | pass | Two sets of terms with the same commitment ID have the same parties, money addresses, price, fee, adjudicators, policy and registry hashes, deadlines, nonce and creation time | the same; both terms name one fixed token |
| `check_typesDiffer_offerAgainstTheRest`, `check_typesDiffer_agreeEarlyAcceptDelivery`, `check_typesDiffer_acceptanceAgainstTheRest` | pass | The offer, the agree, the early accept, the delivery and the primary's acceptance never share a struct hash, so a signature of one is never a signature of another | the same |
| `check_digest_bindsTheDeployment`, `check_digest_bindsTheStructHash` | pass | Two deployments never give one digest, and one deployment gives two digests for two struct hashes | the same |
| `check_digest_bindsTheChain` | pass | One struct hash gives different digests on two chains | the same; neither chain is the chain of deployment, where Halmos reports a false equality (it does not tie the separator stored at deployment to the hash of an unknown chain ID). `contracts/test/crosscheck/TokenAndDomain.t.sol` covers that case |

Every row is [measured, 2026-12-22 and 23]. Three results needed a change to a check before they passed, and none was a fault in the contract: the later-step checks now assume terms that could have funded (the first run found terms with a `fundBy` above 48 bits, which never fund); the key proof's index is fixed per check (Halmos cannot follow an unknown index into calldata); and the two-chains check leaves out the chain of deployment.

Tool and versions [measured]: Halmos 0.3.3 with z3-solver 4.12.6.0, on the build of solc 0.8.28 with the IR pipeline, as `foundry.toml` sets. Command, from `contracts/`:

```bash
FOUNDRY_PROFILE=symbolic halmos --forge-build-out out-symbolic --solver-timeout-assertion 120000
```

Halmos is not pinned in the repository. Install it from PyPI at that version (`pip install halmos==0.3.3`, Python 3.11 or later).

## 4. What no tool settled

- **The bytecode of the escrow.** Commerce Payments' `AuthCaptureEscrow` is relied on unchanged. The invariant campaigns and the unit tests run the real escrow; the symbolic tests do not.
- **The drand verifier.** Its field arithmetic and pairing check are not put to a solver. The review re-derived its constants independently and found one accepted encoding per round by reading; the tests run nine real rounds ([`known-issues.md`](known-issues.md), section 1a; `contracts/test/unit/DrandBeacon.t.sol`).
- **Sequences as such.** No tool ran symbolic sequences of two or more calls. The single-call results reach every sequence by the argument in section 3; the invariant campaigns run random sequences against the real escrow ([`invariants.md`](invariants.md)).
- **Liveness of the bytecode.** That every funded deal ends is proved for the model only.
- **The seller contract's bytes.** The model takes the blob's decoding and the template's field-by-field copy as given. Tests and mutation testing cover them ([`test-quality.md`](test-quality.md)).
- **solc's SMTChecker** was not run: the contracts compile only through the IR pipeline, and the checker's engines do not finish on `HoldbackRules` in useful time [inferred from its size; not measured].
