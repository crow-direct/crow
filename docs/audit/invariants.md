# Invariants

The phase-one contracts are checked against the stateful-fuzzing invariants of `RulesInvariants.t.sol`, the commitment state machine, and the properties of a TLA+ model in two profiles. This page lists each property in plain words, the test or model property that checks it, and the contract functions it constrains. A property that a mutant breaks must make its check fail; that is how each invariant was shown to bite (T-203) [documented: the NatSpec of `RulesInvariants.t.sol`]. Where this page names the formal model's full profile it says so; SimChain runs no party appeal and no bond (crow-spec ADR-0072, D133).

Labels: **measured** (read from the named file at the frozen commit, or produced by the named command), **documented** (stated in the doc cited), **inferred** (concluded from reading). The frozen commit is the annotated tag `contracts-phase-one-1`, whose `contracts/src` equals the deployment record's `commit` ([`scope.md`](scope.md)). Contract code is cited by function name in `HoldbackRules.sol` at that commit; test code by file and function name.

**Recorded runs at the tag** (T-499, 2026-11-17):
- `forge test --match-path 'test/invariant/*'` at `27ab44e8`, the tag's commit, passed: `RulesInvariants` 11 of 11, `StateOracleTest` 9 of 9, `HandlerSmokeTest` 21 of 21. Each invariant ran 256 runs and 25,600 calls; about 86% of the calls reverted, which is the handler trying refused calls on purpose. `HandlerSmoke.t.sol` shows the campaign still reaches every stage [measured].
- `formal/check.sh`, every config of both profiles (safety, liveness, the reach witnesses and the planted faults), passed in CI's `formal (TLC)` job on the push of `27ab44e8` to `main` on 2026-11-13: run `43382656927`, job `131743848452` in `rafaeldavid/holdback`'s Actions [measured: the job log]. CI runs the safety configs and the planted faults again on every pull request.

**Recorded runs on the next contracts** (the review of 2026-12-22, at `667f3bab` with the tests of crow-direct/crow#1453):
- `FOUNDRY_FUZZ_SEED=<seed> forge test --match-path 'test/invariant/*'` with the seeds `0x1414` to `0x1417`: 5 suites, 49 tests passed on each seed. One seed is 256 runs and 25,600 calls for each of the 11 rules invariants, with the seller's cancel among the handler's actions, and 128,000 calls for each of `invariant_cure` and `invariant_rejectGrace` [measured].
- `invariant_rejectGrace` alone at 2,000 runs of depth 200: passed, 400,000 calls [measured].
- The formal checks and the symbolic tests: [`formal.md`](formal.md).

**Recorded runs on `main`** (the review of 2026-12-22, at `e562f1c4`, whose `contracts/src` holds the tag's five files unchanged and the seller contract):
- `FOUNDRY_FUZZ_SEED=<seed> forge test --match-path 'test/invariant/RulesInvariants.t.sol'` with the seeds `0x1414`, `0x1415`, `0x1416` and `0x1417`: 11 of 11 invariants passed on each. One seed is 256 runs and 25,600 calls per invariant, so the four are 102,400 calls per invariant; about 86% of the calls revert, as before [measured].
- The suite pins its runs and depth in the test file. Neither `FOUNDRY_INVARIANT_RUNS` nor another Foundry profile changes them [measured: both were tried and the suite still reported 256 runs]. A deeper campaign is more seeds, or an edit of the file.
- The fuzz suites (`test/fuzz/*`) with the fuzz runs set to 10,000 (`FOUNDRY_FUZZ_RUNS=10000`) and the seed `0x1414`: 17 tests passed, the 11 fuzz tests with 10,000 runs each [measured].
- `formal/check.sh`, every config of both models, `Holdback.tla` and the new `StandingSeller.tla`: 137 of 137 met expectations on 2026-12-22, the 16 liveness configs included; the seller model gained ten broken variants the next day and its 34 configs met expectations again [measured; [`formal.md`](formal.md)].
- Halmos on `contracts/symbolic/`: 26 of 28 checks pass: 16 of the 18 of the rules contract and the 10 of the signed digests. The two settlement checks timed out: the search of every path finished with no counterexample, and the solver did not settle every query within 120 s each [measured; [`formal.md`](formal.md)].

## The invariant suite

`contracts/test/invariant/RulesInvariants.t.sol` drives `contracts/test/handlers/RulesHandler.sol`. The campaign targets the handler's offer, funding, delivery, decisions (the primary's and the fallback's, and an escalation's), early accept, settlement, reclaim, fallback trigger and default. It also targets the buyer's own reclaim on the escrow, calls to the escrow's guarded functions from strangers, and time warps that land on, one second before or one second after each deadline. It runs seven actors (buyer, seller, three adjudicators, an operator and an unrelated address), at most `MAX_DEALS` commitments over two tokens, with fuzzed price, fee, adjudicator roles (one address may hold two) and timing: strictly ordered, or out of order in one offer in 32, which funding refuses. In one deal in four the money addresses are apart from the signing addresses. Each invariant runs 256 runs of depth 100 [measured: `setUp` and the `forge-config` lines of `RulesInvariants.t.sol`; the NatSpec of `RulesHandler`].

The handler checks each call's outcome against what the rules allow and counts violations in ghost variables. The invariants read those counters and the real balances.

No invariant counts a refused funding. The handler's out-of-order offers, unrepresentable values and third-party payouts are read only by the side-by-side harness (`differential/SideBySide.t.sol`); the unit tests `StrictTerms.t.sol`, `Unrepresentable.t.sol` and `PartiesOnlyPayout.t.sol` check that funding refuses them [measured: T-499 read the handler's counters].

| Test (exact name) | The property | What it reads | Contract functions it constrains | Model property |
| --- | --- | --- | --- | --- |
| `invariant_conservation` | No token unit is created or destroyed, and none leaves the known actors, the escrow and its token store | Total supply and every known holder's balance, per token | `agreeAndFund`, `decide`, `earlyAccept`, `mutualSettle`, `reclaim`, `triggerDefault` | `Conservation` |
| `invariant_escrowMatchesState` | CPP's token store holds exactly the sum of open holds (price + fee for each commitment in Held, Delivered, FallbackJudging or Escalated), each hold's capturable amount matches its stage, and no call that must not move held money moves it | The store's balance, `capturable` per deal, the handler's count of unexpected movements | `agreeAndFund`, `_settleDecision`, `earlyAccept`, `_payOut`, `_refundAll`; and the calls that must leave the hold alone: `deliver`, `triggerFallback` and an escalation | `EscrowMatchesState` |
| `invariant_settleOnce` | Each commitment closes (Released, Refunded or Settled) at most once and never reopens | the handler's closings per deal | `_firstInstance`, `_escalationDecision`, `earlyAccept`, `mutualSettle`, `reclaim`, `triggerDefault` (`_refundAll`) | `SettleOnce`, `FirstDecisionFinal` |
| `invariant_timeoutsExactlyWhenDue` | A timeout never succeeds before its deadline and always succeeds from it, for any caller, when the stage allows, including after the buyer reclaimed on CPP; no delivery lands at or after `deliverBy`, whichever call carries it | the handler's timeout mismatches | `reclaim`, `triggerFallback`, `triggerDefault`, `_refundAll`'s escrow-reclaim branch, `_acceptDelivery` | `AuthorizedMoves`, `AuthorizedSteps`; `FundedSettles` (liveness) |
| `invariant_noMovementWithoutAuthority` | No call signed by a wrong key succeeds, and nobody but the rules contract reaches CPP's operator functions (`capture`, `void`, `refund`) | the handler's unauthorised and stranger successes | `_requireSigned` in every signed entry point | `AuthorizedMoves` |
| `invariant_signingAddressesMoveNoMoney` | On a deal whose money addresses are apart, no call moves the signing addresses' money: the payment address funds and is refunded, the payout address is paid, and `buyer` and `seller` only sign | the signing and money addresses' balances | `_paymentInfo`, `_payOut` | `SignersHoldNothing`, `SignersOnlyStake`, `PaymentAddressFunds` |
| `invariant_keyOnlyWithPayment`, second half (next contracts) | Every `KeyReleased` carries the key the delivery commits to the buyer (ADR-0046). The handler also signs accepts and early accepts with another key, which must be refused. The model's `ReleasedKeyIsCommitted` (`formal/KeyRelease.tla`) says the same under either release rule | the key in each `KeyReleased` against the delivery the handler posted | `_requireCommittedKey` |
| `invariant_keyOnlyWithPayment` | Every `KeyReleased` leaves its deal Released or Settled. It checks one direction only: that every Released deal carries the key is checked by the model's `KeyOnlyWithPayment` and by unit tests (`Decide.t.sol`, `Settle.t.sol`, `LateWorkKey.t.sol`) | the handler's count of keys without payment | `decide` (a key only with an accept), `_settleDecision` | `KeyOnlyWithPayment`, `RefundedNeverReleasedKey` |
| `invariant_deliveryHashStored` (T-336, PR #325) | A delivery-hash liveness counter: every delivery that lands stores exactly the posted hash, and a deal with no delivery stores none (known issue G-5). A mutant of `_acceptDelivery` that stores no hash fails it [measured, T-336] | the handler's delivery counter and each deal's expected hash | `_acceptDelivery`, and the posted-delivery checks in `decide`, `earlyAccept` and `mutualSettle` | none |
| `invariant_timelyDecisionsLand` | Every authorised, timely decision lands, and no other decision the handler relays does | the handler's record of each decision it relayed | `decide` | none |
| `invariant_legalDealStates` | After every step every deal matches one row of `state-model.md` section 9.3, keeps the row's time bounds, and the escrow holds the row's amounts (`StateOracle`) | the word, `deliveryHashOf`, the escrow's record, the handler's record of how each deal closed | every write to the word | `ReasonRules`, in part |
| `invariant_noAdminPath` | Deployed code never changes (no self-destruct, no upgrade), and the rules contract never holds tokens or ether | The code hashes of the rules contract, the escrow and the token; the rules contract's balances | The whole ABI; no `receive` or `fallback` | none (`NoAdmin.fuzz.t.sol` covers the ABI) |

Three invariants of the vault and the party appeal are not in phase one: T-346 removed them with the vault, and its task file says why.

What the suite does not check [inferred]:
- Party appeals and bonds: not in phase one, nor on SimChain. The formal model has neither, in either profile (crow-spec ADR-0072, D133).
- Tokens with transfer fees or callbacks: the handler uses mock ERC-3009 tokens. A phase-one deployment's token must be a plain ERC-20 with ERC-3009 ([`scope.md`](scope.md)).
- The beacon: the handler runs the local-chain test beacon from `Base.sol`, not drand. The drand verifier has its own unit and cross-check tests, and the margin's tests are `BeaconMargin.t.sol`.

## The state machine

The contract keeps one word per commitment: the stage, where the money is, and the closing reason and decider, why it closed (`struct Deal`, enums `Stage`, `Reason`, `Decider`). It collapses `docs/architecture.md`'s pre-funding states and the default into fewer calls [measured: the enums; documented: review §5]:
- `Offered`, `AcceptedByAdjudicator` and `Agreed` are signatures checked at `agreeAndFund`; nothing is stored before funding, so the stage stays `None`.
- `Defaulted` is not a stored stage: `triggerDefault` applies the default in the same call and leaves the deal `Refunded`.
- No stage records an unfunded offer's expiry: the operators record it by their own clock. A reclaim leaves the deal `Refunded` and emits `JobExpired`.

### Stage transitions

| From | To | Function | Who | Guard |
| --- | --- | --- | --- | --- |
| `None` | `Held` | `agreeAndFund` | anyone, with the seller's terms signature, the primary's acceptance, the buyer's `Agree` and the payment address's ERC-3009 authorization | before `offerExpiresAt` and `fundBy`; both messages unexpired; `bondReserved = 0`; the deployment's token; the deadlines strictly in order, one attempt, an escalation window of at least 1 s, an appeal window of 0; values core can represent |
| `Held` | `Delivered` | `deliver`, through `_acceptDelivery` | anyone, with the seller's `Delivery` | before `deliverBy`; attempt 1 |
| `Held` | `Refunded` | `reclaim` | anyone | from `deliverBy` |
| `Held` or `Delivered` | `Released`, `Refunded`, `Escalated` | `decide`, role primary (`_turn`, `_firstInstance`); in Held the call carries the delivery | anyone, with the primary's `Decision` | before `judgeBy`; the seed hashes, with the ID, to the stored tag; names the stored attempt and delivery hash |
| `Delivered` | `FallbackJudging` | `triggerFallback` | anyone | from `judgeBy` |
| `FallbackJudging` | `Released`, `Refunded`, `Escalated` | `decide`, role fallback (`_turn`, `_firstInstance`) | anyone, with the fallback's `Decision` | before `fallbackBy`; the first beacon round after `judgeBy − 1 + BEACON_MARGIN` |
| `FallbackJudging` | `Refunded` | `triggerDefault` | anyone | from `fallbackBy` |
| `Escalated` | `Released`, `Refunded` | `decide`, role appeal (`_turn`, `_escalationDecision`) | anyone, with the appeal adjudicator's `Decision` | before `t1 + appealDecideSec`; the first beacon round after `t1 + BEACON_MARGIN`; accept or reject only |
| `Escalated` | `Refunded` | `triggerDefault` | anyone | from `t1 + appealDecideSec` |
| `Held`, `Delivered` | `Released` | `earlyAccept` | anyone, with the buyer's `EarlyAccept` | the message unexpired; names the posted delivery; in Held, before `deliverBy` and carrying the seller's delivery (`_acceptDelivery`); a key proof for the buyer's envelope |
| `Held`, `Delivered`, `FallbackJudging`, `Escalated` | `Settled` | `mutualSettle` | anyone, with `Mutual` signed by both parties | the message unexpired; the payouts name the two money addresses and sum to the price; after a delivery it names the posted one |

### Closing reason

Each closing call writes the reason and the decider in the same storage write that closes the deal; an escalation leaves both open.

| Closing call | Stage | `reason` | `decider` |
| --- | --- | --- | --- |
| The primary's or the fallback's accept or reject (`_firstInstance`) | Released or Refunded | `Decided` | `Primary` or `Fallback` |
| The appeal adjudicator's decision after an escalation (`_escalationDecision`) | Released or Refunded | `Decided` | `Appeal` |
| `earlyAccept` | Released | `AcceptedEarly` | `None` |
| `mutualSettle` | Settled | `Settled` | `None` |
| `reclaim` (`_refundAll`) | Refunded | `Reclaimed` | `None` |
| `triggerDefault` (`_refundAll`) | Refunded | `Defaulted` | `None` |

The contract refuses at funding terms whose deadlines are not strictly ordered `offerExpiresAt < fundBy < deliverBy < judgeBy < fallbackBy`, as core does (`agreeAndFund`; `packages/core/src/timing.ts`). Phase one has no appeal deadlines.

## The formal model

`formal/Holdback.tla` models the state machine of `packages/core/src/state.ts` in two profiles: full, which SimChain runs, and phase one, which the contracts run; neither has party appeals or bonds (crow-spec ADR-0072, D133) [documented: `formal/README.md`, "The two profiles"]. `formal/check.sh` runs TLC on the safety configs `phase-one/safety-*.cfg` and `full/safety-*.cfg`, the liveness configs `phase-one/live-<actor>.cfg` and `full/live-<actor>.cfg`, the reach witnesses of `formal/reach.list`, and the planted faults `broken/phase-one/<name>.cfg` and `broken/full/<name>.cfg`, each of which must fail.

| Property | Kind | Profile | In plain words | Contract counterpart |
| --- | --- | --- | --- | --- |
| `TypeOK` | invariant | both | Every variable stays in its domain | none needed (Solidity types) |
| `Conservation` | invariant | both | No posting creates or destroys a unit | `invariant_conservation` |
| `NonNegative` | invariant | both | No account goes negative | `invariant_conservation` [inferred] |
| `SettleOnce` | invariant | both | Each escrow is debited in at most one step | `invariant_settleOnce` |
| `EscrowMatchesState` | invariant | both | The escrow holds price + fee exactly while funded and undecided, and nothing otherwise; after the payment address's own reclaim it holds nothing | `invariant_escrowMatchesState` |
| `ExpiryAfterCaptures` | invariant | both | The escrow's expiry passes only once no decision is on time | model only; no invariant. `_escrowExpiry`, and the unit tests `test_regression_L6_deadlinesAfterExpiry_refusedAtFunding` and `test_deliverByAfterExpiry_refusedAtFunding` (`AfterCppReclaim.t.sol`) |
| `EscrowLedger` | invariant | both | Whatever left an escrow reached the payment address, the payout address or a fee account | `invariant_conservation`, `invariant_signingAddressesMoveNoMoney` [inferred] |
| `PaidAsClosed` | invariant | both | The money matches how the deal closed | `invariant_legalDealStates` (the escrow's amounts per row) |
| `ReasonRules` | invariant | both | The stored reason and decider keep the rules of `state-model.md` section 9.2 | `invariant_legalDealStates` |
| `ReasonMatchesMoney` | invariant | both | The stored reason matches the money that moved | `invariant_legalDealStates` [inferred] |
| `DefaultRefundsBuyer` | invariant | both | After a default the payment address has the whole hold back | `invariant_legalDealStates` [inferred] |
| `KeyOnlyWithPayment` | invariant | both | The buyer holds the key only in Released, or in Settled when the settlement released it, and always in Released | `invariant_keyOnlyWithPayment` |
| `RefundedNeverReleasedKey` | invariant | both | A Refunded deal's buyer does not hold the key | `invariant_keyOnlyWithPayment` |
| `AuthorizedMoves` | action property | both | Every debit follows from the state before the step and who signed it | `invariant_noMovementWithoutAuthority`, `invariant_timeoutsExactlyWhenDue` |
| `AuthorizedSteps` | action property | both | Every step that changes a deal's stage is justified, whether or not it moves money | `invariant_timeoutsExactlyWhenDue`, `invariant_timelyDecisionsLand` [inferred] |
| `PaymentAddressFunds` | action property | both | Whatever enters an escrow leaves the payment address in the same step | `invariant_signingAddressesMoveNoMoney` |
| `SignersOnlyStake` | action property | both | A signing address apart from its money address never pays or receives deal money | `invariant_signingAddressesMoveNoMoney` |
| `FirstDecisionFinal` | action property | both | Once an escrow is paid out, nothing about the deal changes | `invariant_settleOnce` |
| `LapsedOfferNeverFunds` | action property | both | An unfunded offer whose funding deadline has passed never funds | `agreeAndFund`; `NoOfferExpiry.t.sol` |
| `AtomicKey` | action property | both | The key moves only in a step that pays out the escrow, every step into Released carries it, and it is never taken back | model only; no invariant. `_settleDecision` emits `KeyReleased` in the capture's transaction [inferred]; unit tests check the event (`Decide.t.sol`, `Settle.t.sol`, `LateWorkKey.t.sol`) but not that it shares the capture's transaction |
| `NoCaptureAfterExpiry` | action property | both | After the escrow's expiry, whatever leaves it goes to the payment address in full | model only; no invariant. The escrow enforces it (`E:277`) [inferred]; `PhaseOneRedTeam.t.sol` warps to `authorizationExpiry` |
| `FundedSettles` | liveness | both | Every funded commitment reaches Released, Refunded or Settled | `invariant_timeoutsExactlyWhenDue` (a due timeout always succeeds) [inferred] |
| `PhaseOneCuts` | invariant | phase one | No `Expired` and no `Defaulted` state | the phase-one ABI (`Stage` has neither; `NoOfferExpiry.t.sol` for `Expired`) |
| `SignersHoldNothing` | invariant | both | A signing address apart from its money address holds nothing | `invariant_signingAddressesMoveNoMoney` |
| `OfferEnds` | liveness | full; SimChain only | Every offer ends, expired or paid out | none: not in phase one |
| `OnlyKnownOverlaps` (next contracts; pull request crow#1446, not merged on 2026-12-22) | invariant | both | Two calls overlap when both are valid in one state and the first to land decides the payout, a key at risk or the fee differently. Two calls of one single signer do not count; two calls that the same two parties signed do. Every overlap the model reaches is a pair `KnownOverlaps` names: 49 pairs on 2026-12-23, each with a reach witness `W_Overlap_…` in `formal/reach.list` that TLC must reach | model only; no invariant. [`known-issues.md`](known-issues.md) records the pairs that are limits: the "H-2 limit" row, CX-1 with its settlement variant, CX-2, TP-1, OS-1's rest and NV-10. It does not find CX-3, a decision signed and held back. The others are by design, and the table in `formal/README.md` on that branch says where each is recorded. The review's attack tests, `contracts/test/attack/Review*.t.sol` (a separate pull request), show some of them on the contract (`test_issue_stg1_…`, `test_issue_stg3_…`) |
| `BlocksAsListed` (next contracts; pull request crow#1446) | action property | both | When a step by someone else leaves a signed message with the key unable to land, the step closed the deal or the model's table of stage-changing calls lists it (`StageBlocks`). It found the two pairs of CX-2 | model only; no invariant. Known issue CX-2 |

On `contracts-next` the model also has the return for cure and the grace period after a reject, with four more properties: `DeliveryFitsStage`, `GraceOnlyByTerms`, `RejectStands` and `MessageFits` (`formal/README.md`, "Properties"). It has the seller's cancel (ADR-0073) too, with `CancelRefundsBuyer`. Pull request crow#1446 adds the overlap property of crow#1414 to it: `OnlyKnownOverlaps`, `BlocksAsListed` and the `W_Overlap_` witnesses, the last two rows above (`formal/README.md` on that branch, "One outcome at a time"). It shows that the model reaches no overlap outside the list, and none of the pairs D142 and the grace period mean to exclude [measured: `formal/check.sh overlap` and `formal/check.sh Overlap`, 2026-12-22]. It does not show anything about the bytecode, and the model never signs a decision ahead. The deployed contracts have none of these; a deal with no grace period and no cure is the machine described here.

`formal/README.md` lists each planted fault with the property it must fail ("Configs") and maps each phase-one action and variable to a contract line ("Model to code: phase one"), and the full profile to SimChain ("Model to code: full profile"). Its citations are pinned at the lane's commit `74fa299`, before the freeze, and are not yet pinned at the tag `contracts-phase-one-1`. Not in phase one: the model's `Expire` and `ApplyDefault` steps, which the phase-one profile disables.

### Where the model and the contract differ

An auditor comparing the phase-one profile with the contract will find these [documented: `formal/README.md`, "Not modelled"]:

| The phase-one profile | The contract |
| --- | --- |
| Treats a signature as "the named actor took the step", except an early accept or a settlement signed ahead: no message expiry, no replay | Checks EIP-712 signatures and every message's expiry |
| Knows whether a message names the posted delivery, not its hash | Every decision, early accept and settlement after a delivery names the posted one |
| Has no `attempt`, `t1` or posted delivery hash | Stores all three in the word and `deliveryHashOf` |
| Has no beacon round or margin | Fixes each panel's round with `BEACON_MARGIN` (`BeaconMargin.t.sol`) |
| Uses fixed amounts | Takes other branches for a zero price or fee (`ZeroPrice.t.sol`) |
| Never lets an address coincide with an adjudicator | Allows it |
| Has no contract signer that changes its answer | Calls ERC-1271 signers in every check |
| Makes the offer, the acceptance and the agreement three steps | Checks all three in one call (`agreeAndFund`) |

The appeal fee, default compensation from bonds and bond coverage are in none of the model, the phase-one contracts and SimChain (crow-spec ADR-0072, D133).

## The seller's standing-offer contract

`HoldbackStandingSeller` holds no deal state and no money: its properties are about what it takes its key to have signed. `formal/StandingSeller.tla` states them for a model, and the tests check the bytes. The model's result is in [`formal.md`](formal.md): every property holds for two templates and two fills, 26 planted faults each fail, and 7 witnesses are reached [measured: `formal/check.sh standing`, 2026-12-23, 34 of 34 configs]. The model shows that its guards are enough; that the contract has them is what the tests in the table show. `BlobSignsOnlyItsOwn`, `OnlyTheKeyWrites` and `FundsOnce` are true by construction in the model.

| Property, in plain words | Model property | Tests (`contracts/test/`) |
| --- | --- | --- |
| A take or a standing-delivery blob approves one digest only: its own take's offer, or the standing delivery on its own take, under the rules deployment the template names, on this chain | `BlobSignsOnlyItsOwn` | `unit/StandingSeller.t.sol`: `test_isValidSignature_onlyTheDigest`, `test_rulesDigest_isTheRulesContractsOwn`; `attack/StandingSeller.t.sol`: `test_attack_takeUnderAnotherDeployment`, `test_attack_templateNamesAHostileRulesAddress`, `test_attack_standingDeliveryOtherFile`, `test_attack_standingDeliveryCrossesTemplates`, `test_attack_templateReplayedToAnotherContract`; `attack/ReviewStandingSeller.t.sol` |
| A take funds only while the key has signed its template, the template is not revoked or expired, the contract is not retired, and the take is not dated ahead | `TakeNeedsAnOpenTemplate` | `unit/StandingSeller.t.sol`: `test_template_expiresAt`, `test_templateSignedByAnotherKey_refused`, `test_revokedTemplate_noNewTake_fundedDealStillDelivers`, `test_retire_byKey_relayed_andRefusedForOthers`; `attack/StandingSeller.t.sol`: `test_attack_takeDatedAhead`, `test_attack_revokedTemplateVariant` |
| The take's terms are the template's, but for the buyer's five fields and the deadlines counted from `createdAt` | taken as given by the model | `unit/StandingSeller.t.sol`: `test_termsOf_fillsTheTemplate`; `attack/StandingSeller.t.sol`: `test_attack_takeChangesAFixedField`, `test_attack_takeBackdated`, `test_attack_takeOffsetsOverflow`; `unit/StandingOfferVectors.t.sol`: `test_takeTerms_matchCore`, `test_templateHash_and_digest_matchCore` (the same hashes as `packages/core`) |
| Anything the seller is taken to have signed beyond a template carries the key's own signature of that digest | `OnlyTheKeyGoesBeyondTheTemplate` | `unit/StandingSeller.t.sol`: `test_workOffer_keyDeliversPerBuyer`, `test_keyPath_mutualSettlementForATake`, `test_keyWithCode_stillAnswersByEcdsa` |
| A funded take of a file template keeps the seller contract's approval of its standing delivery, through revocation, retirement and expiry | `FundedTakeKeepsItsDelivery` | `unit/StandingSeller.t.sol`: `test_twoTakes_oneStandingDelivery_bothPaid`, `test_revokedTemplate_noNewTake_fundedDealStillDelivers`, `test_retire_fundedDealsStillSettle`; `attack/StandingSeller.t.sol`: `test_attack_standingDeliveryFromRevokedTemplate`. It ends at `deliverBy`, like every delivery, and at a change of chain ID ([`known-issues.md`](known-issues.md), SIG-2) |
| Only the key revokes and retires, and neither is undone | `OnlyTheKeyWrites`, `OneWay` | `unit/StandingSeller.t.sol`: `test_revoke_byKey_direct`, `test_revoke_relayedWithKeySignature_onceOnly`, `test_revoke_withoutKeySignature_refused`. Code at the key's address is the exception the model leaves out ([`known-issues.md`](known-issues.md), STD-4) |
| A replayed take funds nothing | `FundsOnce` (the rules contract's stage check) | `attack/StandingSeller.t.sol`: `test_attack_takeReplayed` |
| No owner, pause, upgrade or way for the deployer back in | not in the model | `fuzz/StandingSellerNoAdmin.fuzz.t.sol`: `test_abi_isTheReviewedAllowlist`, `test_bytecode_noSelfdestruct_callcode_delegatecall`, `testFuzz_unknownSelector_reverts`, `testFuzz_etherRefused`; `attack/StandingSeller.t.sol`: `test_attack_deployerKeepsABackDoor`, `unit/StandingSeller.t.sol`: `test_anyPayerDeploysTheSameAddress` |
| A malformed blob never reads as a yes | not in the model | `attack/StandingSeller.t.sol`: `testFuzz_attack_standingBlobMalformed` and its three siblings |

The model is small on purpose. What it leaves out is in `formal/README.md`, "The seller's standing-offer contract".

## Symbolic tests

`contracts/symbolic/` holds tests that Halmos runs on symbolic inputs: one deal from any stored state, one call with any arguments. They restate five of this page's properties for every input at once: a closed deal takes no call; every call that touches the escrow closes the deal; every payment named is the terms'; a timeout and the step it ends never land at one block time; and the payment's amount and expiry are exact sums. [`formal.md`](formal.md) gives each check's result and what it assumes. They complement the campaign above, which runs random sequences against the real escrow, and do not replace it.

## Other property tests

These are not invariants but check properties an auditor will look for [measured: the files exist; scope from their names and the review]:
- `contracts/test/fuzz/NoAdmin.fuzz.t.sol`: an ABI allowlist per contract, forbidden selectors, refusal of ether and unknown selectors, and an opcode walk for `SELFDESTRUCT` and `DELEGATECALL`.
- `contracts/test/fuzz/Postings.fuzz.t.sol`: the postings per path. Phase one has no rate arithmetic on chain (`Money` in `HoldbackTypes.sol`).
- `contracts/test/unit/Vectors.t.sol`: the EIP-712 hashes, byte for byte against `packages/core`.
- One regression file per fixed finding: `EscalationAttempt.t.sol` (H-1), `EscalationKey.t.sol` (H-2), `AfterCppReclaim.t.sol` (M-1, L-6), `LateCarriedDelivery.t.sol` (M-2), `DeliveryBinding.t.sol` (L-1), `SeedTag.t.sol` (L-4), `crosscheck/KnownSeedFallback.t.sol` (L-8). The tests of M-3, I-8 and L-7 left with the vault and the party appeal (T-346's appendix).
