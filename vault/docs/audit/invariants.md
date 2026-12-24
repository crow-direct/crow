# Invariants

Thirteen properties, V1 to V13, each with the tests and the symbolic properties that check it, and the recorded runs. The IDs are those of [`readiness.md`](readiness.md), section 3, so a reference from either page means the same thing. The symbolic properties S1 to S12 are defined in [`formal.md`](formal.md).

Labels: **measured** (produced by the named command or test), **documented** (stated in the file cited), **inferred** (concluded from reading).

**How to read the tables.** "Symbolic" names properties Halmos checked from any state of the vault, inside the bounds [`formal.md`](formal.md) states. "Campaign" names stateful invariant tests: a handler makes random calls and decides beforehand, from the design record and not from the code, whether each must be refused. "Simulation" names seeded long runs through the same handlers. "Unit and attack" is a selection by file and name; a test named `test_attack_…` is an attempt that must fail.

## Five of the engagement's seven properties, and how far each is proved

| Property | Invariants | Proved from any state | Bounded or tested only |
| --- | --- | --- | --- |
| No payment passes any limit on its path | V2, V3, V6 | S0, the step run for each grant, for a path of any length; S1 ties it to a whole `charge` over a path of up to three grants; S4 for the walk in an ancestor vault. All at one clock time, with a period of one day and no merchant list | Longer paths, lists and several vaults in one run: campaigns and unit tests |
| Money leaves only by the five routes | V1 | S5 and S8: a withdrawal and the fee's collection go only where they say, exactly. S2: the one approval. `proposePrincipal`, `acceptPrincipal`, `setModule`, `reclaim` and `endCommitment` are proved to take no token out | S6 and S7, a fill and a return, and eight other functions passed inside Halmos's loop bound. `initialize` shows only that a second initialization is refused ([`formal.md`](formal.md)). Conservation over sequences: campaigns |
| One approved digest, for exactly the charged amount | V8, V9 | S2 and S3 | The real collector and token: `fuzz/HoldbackDigest.fuzz.t.sol`, the fork suite |
| The fee never lets a limit be passed | V13 | Nothing: no symbolic run finished at a rate above 0. At a rate of 0, S1 shows the amount counted with a fee of 0 | Fuzz at every rate from 1 to 10,000, the campaign at 1%, and the fee tests |
| A hold only returns to the vault | V11 | S10: the vault's one call into a venue | The hold itself is Holdback's: campaign through its real contracts |

## V1. Money conservation and the routes out

No token unit is created or lost. Money leaves a vault only in five ways: the principal's withdrawal, a fill of a child vault, a child's return to its parent, the one ERC-3009 approval to an enabled module's pinned payee for exactly the charged amount, and the fee to the fixed sweeper. No agent or stranger key receives the vault's money while a merchant list on the payment's path names only others. A grant with no list on its path pays whatever counterparty the agent's terms name, its own key included (K-17).

| Kind | Checks |
| --- | --- |
| Symbolic | S5 `check_withdraw_onlyThePrincipal_exactly_andNeverTheFee`; S6 `check_fundChild_onlyToARecordedChild_countedOnThePath`; S7 `check_returnToParent_onlyToTheParent_exactly`; S8 `check_collectFee_paysExactlyTheFeeOwed_toTheFixedSweeper`; S9, the nine `check_…_movesNothingOut` properties: three proved, five passed inside the loop bound, and `initialize`, which shows only that a second initialization is refused; S1 (a charge moves no token) |
| Campaign | `SystemInvariants*.invariant_conservation`, `invariant_moneyLeavesOnlyByItsRoutes`; `HoldbackInvariantsTest.invariant_conservation`; `TreeInvariantsTest.invariant_moneyGoesOnlyToThePinnedPayee` |
| Simulation | `SystemSimulation*` and `HoldbackSimulationTest`, every checkpoint |
| End to end | Every journey's `_assertConserved` after each step, and `test_journey_theWholeLifeOfABudget`'s closing ledger |
| Unit and attack | `redteam/ReadinessRedTeam.t.sol` `test_attack_aHijackedAgentRoutesThePriceToItsOwnKey_refusedAtEveryRoute`, `test_finding_RT1_anUnlistedGrant_paysTheAgentsOwnKey`; `redteam/Approval.t.sol` `test_attack_agentsOwnOperatorPaysTheAgentFromTheVaultInTheSameTransaction_refused`, `test_attack_spendTheLingeringApprovalASecondTime_refused`, `test_attack_oneVaultsApprovalAnswersForAnotherVault_refused`; `crosscheck/Coverage.t.sol` `test_defense_duringACharge_noTransferCancelOrPermitDigestIsApproved`; `HoldbackModule.t.sol` `test_attack_agentSignsARawAuthorizationForTheVaultsMoney_refused`; `ChildVault.t.sol` `test_moneyGoesBackUpOnly_byTheAgentOrThePrincipal`; `review/Coverage.t.sol` `test_attack_childReturnsToTheCaller_notTheParent_refused` |

## V2. Limits hold across the hierarchy

No payment passes a grant's per-payment, per-period, lifetime or open-commitment limit at its own level. No payment passes the state (paused, closed, expired), the per-payment limit or the merchant list of any grant above it, in this vault or in any ancestor vault. A fill counts against the period and lifetime limits at every level of the vault that fills. A child vault's payments do not count against an ancestor vault's open limit, by design (K-5), nor against its period and lifetime counters, which counted the fill (K-19).

| Kind | Checks |
| --- | --- |
| Symbolic | S0 `check_chargeOne_isInsideTheGrantsLimits_andCountsOnce`; S1 `check_charge_isInsideEveryLimitOnItsPath_andCountedOnce`; S4 `check_checkPath_returnsOnlyInsideEveryGrantOnThePath`; S6 for a fill |
| Campaign | `SystemInvariants*.invariant_noRefusedCallLanded`, `invariant_everyAllowedCallLanded`; `TreeInvariantsTest.invariant_noGrantPassesItsTotalOrItsPeriod`, `invariant_everyPaymentThatPassedWasInsideItsLimits`, `invariant_aChildNeverPassesItsParent` |
| Fuzz | `fuzz/Arithmetic.fuzz.t.sol` `testFuzz_perPaymentAndLifetime_atTheExactBoundary`; `redteam/ListRedTeam.t.sol` `testFuzz_attack_everyListOnThePathMustSayYes`; `redteam/FeeAttacks.t.sol` `testFuzz_attack_noLimitIsPassedThroughTheFee` |
| End to end | `test_journey_theWholeLifeOfABudget`; `test_journey_everyRefusedMove_countsNothing` |
| Unit and attack | `HoldbackModule.t.sol` `test_attack_overPerDeal_refused`, `test_attack_overPerDay_refused`, `test_attack_overLifetime_refused`, `test_attack_tooManyOpen_refused_untilOneCloses`, `test_attack_unlistedPayoutAddress_refused`, `test_attack_listedPayoutWithAnotherAdjudicator_refused`; `Hierarchy.t.sol` `test_attack_aWiderSubAgent_isBoundByTheAgentsPerDeal`, `test_attack_siblingsTogetherPassTheirParent_refused`; `ChildVault.t.sol` `test_attack_childPaymentOverTheParentsPerDeal_refused`, `test_aGrandchildIsBoundByTheTop`; `review/Coverage.t.sol` `test_attack_overTheAgentsLifetime_bySubAgent_refused`, `test_attack_overTheAgentsOpenCount_bySubAgent_refused`; `crosscheck/Coverage.t.sol` `test_observe_aParentGrantsOpenLimit_doesNotBoundItsChildVault` |

## V3. Every level counts exactly what passes through it

`spent` and the open count of every grant equal the sum of the charges and open commitments at or below it. Ending a commitment frees exactly its slot at every level, once, and only through the module that opened it.

| Kind | Checks |
| --- | --- |
| Symbolic | S1 (each grant on the path rises by exactly the amount and its fee, and by one open slot); S12 `check_endCommitment_onlyByItsModule_freesOneSlot_keepsTheSpend` |
| Campaign | `SystemInvariants*.invariant_everyLevelCountsWhatPassesThroughIt`; `HoldbackInvariantsTest.invariant_openCommitmentsMatchTheDeals`; `TreeInvariantsTest.invariant_everyLevelCountsWhatPassesThroughIt` |
| Unit and attack | `review/Coverage.t.sol` `test_attack_releaseTwice_refused`; `redteam/Tree.t.sol` `test_attack_closeADealTwiceOrOneTheVaultNeverOpened_refused`; `HoldbackModule.t.sol` `test_attack_releaseByAnotherModule_refused`, `test_closeBeforeTheDealEnds_refused`; `crosscheck/Verify.t.sol` `test_aMovedKeysOpenCommitments_endOnTheOldPath`; `redteam/ReadinessRedTeam.t.sol` `test_observe_aFillAndReturnLoop_burnsTheRootsLifetime_withoutPayingAnyone` |

## V4. The delegation switch

With `mayDelegate` false on any grant of a path, here or in an ancestor vault, nobody at or below it grants, creates or fills a child vault, or lands a signed grant. The one exception is the top vault's principal granting, by transaction or by a signed grant.

| Kind | Checks |
| --- | --- |
| Symbolic | S6 (a fill lands only when every grant on the path may delegate) |
| Campaign | `SystemInvariants*.invariant_noRefusedCallLanded` (every grant, slip, child creation and fill against the model) |
| Unit and attack | `DelegationSwitch.t.sol` (18 tests); `crosscheck/Gaps.t.sol` `test_attack_delegationOff_*` (3 tests); `review/Observations.t.sol` `test_attack_mayDelegateOff_stopsFillingAnExistingChild`; `review/Rereview.t.sol` `test_attack_mayDelegateOffAtTheParent_stillGrantsInsideTheChild_refused`; `crosscheck/Verify.t.sol` `test_attack_delegationOff_agentMovesItsSubAgentsKey_refused`; `review/SecondFamily.t.sol` `test_observe_SF2_theTopPrincipalsSlips_landBelowAGrantWhoseDelegationIsOff` |

## V5. Stops: pause, close, narrowing, unlisting, module switch-off

A stop by authority always lands, whatever came first. A closed grant never reopens, and a slip never gives its key fresh counters. A paused, closed or expired path silences its controller's signature for the vault. Nobody below a grant resumes, widens or reopens it.

| Kind | Checks |
| --- | --- |
| Symbolic | S11: `check_setCaps_onlyFromAbove_movesNothingOut`, `check_setPaused_resumeOnlyFromAbove_movesNothingOut`, `check_close_onlyByItsControllerOrAbove_movesNothingOut`, all three passed inside Halmos's loop bound, that is for a tree up to four grants deep; S0 and S1, proved (no charge lands on a path with a closed, paused or expired grant) |
| Campaign | `SystemInvariants*.invariant_everyAllowedCallLanded`, `invariant_closedIsForever_andThePrincipalHoldsTheRoot`, `invariant_noRefusedCallLanded`; `HoldbackInvariantsTest.invariant_onlyLiveAuthoritySignsForTheVault` |
| End to end | `test_journey_theWholeLifeOfABudget`; `test_journey_holdsEndByTheirTerms_withoutTheAgent` |
| Unit and attack | `redteam/FrontRun.t.sol` (17 tests); `HoldbackModule.t.sol` `test_attack_afterPause_refused_andTheAgentCannotResume`, `test_attack_afterClose_refusedForGood_andTheKeyIsFreed`; `VaultBuyer.t.sol` `test_afterAPause_theAgentIsRefused_andThePrincipalAcceptsEarlyInItsPlace`; `redteam/VaultBuyer.t.sol` `test_attack_theAgentSignsAfterAStopOnItsPath_refused`, `test_attack_aPauseOnAChildVaultsRoot_silencesItsPrincipal`; `redteam/SignedGrant.t.sol` `test_attack_subAgentReturnsAfterThePrincipalClosedItsGrant_refused`; `redteam/ReadinessRedTeam.t.sol` `test_attack_aMovedAgentKey_silencesItsChildVaultsSigners_andMoneyOnlyGoesUp_refused`, `test_attack_aKeyMovedInTheMiddleVault_silencesTheGrandchild_andOnlyAuthorityAboveSigns_refused`; `review/Findings.t.sol` (5 tests) |

## V6. Period accounting

A period is a fixed window, `floor(t / period)`. A payment lands exactly when its window's earlier charges plus itself fit the limit. No change of the period's length hands out a fresh window. A refund gives no period back.

| Kind | Checks |
| --- | --- |
| Symbolic | S0: after the step a charge or a fill runs for a grant, `inPeriod` is the window's earlier sum plus the amount, inside the limit, and `windowEnd` is the window's end, for any stored counter and window end. At one clock time and a period of one day: the window's own arithmetic over time is the fuzz tests' |
| Campaign | `SystemInvariants*.invariant_periodCountsItsWindow` |
| Fuzz | `fuzz/Arithmetic.fuzz.t.sol` `testFuzz_aFixedPeriodCountsExactlyItsWindow`, `testFuzz_theWindowBoundary_isExact`; `crosscheck/Verify.t.sol` `testFuzz_oneChange_neverUndercountsTheLastPaymentInTheNewWindow`, `testFuzz_twoChanges_neverUndercountTheLastPaymentInTheNewWindow`, `testFuzz_setCapsNeverOverflows` |
| Unit and attack | `HoldbackModule.t.sol` `test_dayBoundary_oneSecondBeforeRefused_atTheBoundaryFunds`, `test_refundReturnsToTheVault_andDoesNotGiveTheDayBack`; `redteam/Tree.t.sol` `test_attack_ownerChangesThePeriod_agentGetsAFreshWindowAtOnce_refused`; `crosscheck/Gaps.t.sol` `test_attack_lengthenThePeriodTheDayAfter_agentPassesTheNewWeeklyLimit_refused`, `test_observe_lengthenThePeriodAfterTwoDaysOfSpend_countsOnlyTheLastDay` (K-2); `fuzz/Arithmetic.fuzz.t.sol` `test_observe_theWindowEndWrapsOnlyNearTheYear36812` (V-I1) |

## V7. Factory and clone safety

A vault is exactly the library's minimal proxy for one implementation, at an address fixed by the principal, the token and a salt. Nobody can initialize the implementation or a vault twice. A second creation returns the existing vault. Only a vault of the factory creates a child. A child vault's parent and parent grant are fixed. Whoever creates a vault gets no power.

| Kind | Checks |
| --- | --- |
| Symbolic | S9 `check_createChild_movesNothingOut`, passed inside the loop bound. `check_initialize_movesNothingOut` shows only that an initialized vault refuses a second initialization ([`formal.md`](formal.md), "Results"). The factory itself has no symbolic property |
| Unit and attack | `CrestFactory.t.sol` (5 tests); `crosscheck/Coverage.t.sol` `test_defense_aVaultIsExactlyTheMinimalProxyForTheImplementation`, `test_defense_zeroPrincipalTokenOrControllerRefused`; `redteam/Tree.t.sol` `test_attack_anotherVaultTakesTheAgentsChildAddressFirst_refused`, `test_attack_aVaultTheFactoryDidNotMakeClaimsThePrincipalsRootAsItsParent`, `test_attack_createTheAgentsChildAgain_resetsNothing`; `ChildVault.t.sol` `test_attack_aChildMadeOutsideAVault_refused`; `redteam/ReadinessRedTeam.t.sol` `test_attack_aCloneOutsideTheFactory_movesNothingOfTheRealVault_refused`; `Selectors.t.sol` (4 tests); `Deploy.t.sol` (8 tests) |

## V8. Signatures and replay

A signed grant lands exactly where its signer's `grant` would. It lands once, for a fresh key, before its deadline, and only on this vault and chain. The vault answers the token through ERC-1271 only for the one digest `charge` approved in the same transaction. It answers anyone else only for a Holdback buyer message, rebuilt by an enabled module, for a deal this vault paid or will pay, and signed by live authority over the grant that paid. Nothing replays across deals, vaults, chains or domains.

| Kind | Checks |
| --- | --- |
| Symbolic | S2 `check_charge_approvesExactlyOneDigest_forExactlyTheAmount`; S3 `check_withoutACharge_theTokenGetsANoForEveryHash`. The slip's signature check and the buyer answer have no symbolic property |
| Campaign | `SystemInvariants*.invariant_noRefusedCallLanded` (each slip against `grant`'s rule and freshness, then replayed); `HoldbackInvariantsTest.invariant_onlyLiveAuthoritySignsForTheVault` |
| Fuzz | `redteam/SignedGrant.t.sol` `testFuzz_attack_aSlipLandsExactlyWhereItsSignersGrantWould`; `redteam/ListRedTeam.t.sol` `testFuzz_attack_aSlipPaysOnlyWhatItsSignerCouldPayNow`; `fuzz/HoldbackDigest.fuzz.t.sol` `testFuzz_theVaultsDigestMatchesTheCollectors`; `redteam/ReadinessRedTeam.t.sol` `testFuzz_attack_afterAFeePayment_theTokenGetsANoForEveryOtherHash` |
| Vectors | `Vectors.t.sol` checks the slip's type hashes, struct hashes and digests against `test/vectors/evm.json` |
| Unit and attack | `SignedGrant.t.sol` (39 tests); `redteam/SignedGrant.t.sol` (38); `VaultBuyer.t.sol` (22) and `redteam/VaultBuyer.t.sol` (27); `redteam/ReadinessRedTeam.t.sol` `test_attack_RT2_theFeesPendingFlags_getANoFromTheToken_refused`, `test_attack_aSecondRulesDeployment_sharesNoSlotNoEndAndNoSignature_refused`, `test_attack_anEndedDealsTermsSignedAgainByASibling_fundNothing_refused`; `review/Coverage.t.sol` `test_attack_anApprovedDigestAskedByANonToken_answersNo`, `test_attack_theApprovalUsedTwiceOrForMore_refused` |

## V9. External calls, reentrancy and gas

No token, list, sweeper, module, child vault or venue callback can re-enter to move money, count twice or skip a check. A transient approval cannot be reused for another payment or by another vault. Starving a call of gas cannot turn a list's answer or a buyer answer into a yes.

| Kind | Checks |
| --- | --- |
| Symbolic | None: the symbolic peers are passive. S2 covers reuse of an approval for another digest |
| Unit and attack | `Fee.t.sol` `test_attack_aHostileSweeperTakesMoreOrTwice_orReenters`; `redteam/FeeAttacks.t.sol` `test_attack_aDestinationThatReentersTheSweep_getsOnlyTheFeeOwed`, `test_attack_twoApprovalsBeforeAnyPull_leaveTheVaultShortOfItsFee`; `review/Fee.t.sol` `test_attack_twoChargesBeforeEitherPull_refused`; `redteam/ListRedTeam.t.sol` `test_attack_aListThatCallsBackIntoTheVaultAndTheDefaultList_onlyReads`, `test_attack_aReturnDataBombAboveAChild_onlyRefuses`, and the starving tests (8); `redteam/ListGasDelegated.t.sol` (8 tests: every gas value in a window, for a list that is a contract and one that is an account with delegated code, VA-11); `redteam/AuditList.t.sol` (11); `review/List.t.sol` `test_review_aListThatWrites_isRefusedByTheStaticcall`; `redteam/VaultBuyer.t.sol` `test_attack_aStarvedBuyerAnswer_isANo_andHoldbackRefuses`; `redteam/Approval.t.sol`, the ERC-6492 and Multicall3 hook attacks (3) |
| Not in a campaign | The campaigns use the default list and a plain mock token, so hostile lists and tokens are covered by the unit and attack tests only |

## V10. Token edge cases, within the stated assumption

A token that returns false or reverts, or a sweeper or destination the token refuses, blocks no payment, withdrawal or stop and moves nothing it should not.

| Kind | Checks |
| --- | --- |
| Unit and attack | `review/Fee.t.sol` `test_aForwardTheTokenAnswersFalse_leavesPaymentsUntouched`, `test_attack_aSweeperTheTokenRefuses_blocksNoPaymentWithdrawalOrStop`; `Fee.t.sol` `test_aForwardTheTokenRefuses_leavesPaymentsUntouched`; `redteam/FeeAttacks.t.sol` `test_attack_aBalanceOfThatSaysZero_blocksNoWithdrawalWhileNothingIsOwed`, `test_observe_aBalanceOfThatSaysMore_isTheTokensRisk` |
| Fork | `fork/UsdcFork.t.sol` runs through Circle's USDC on a fork of Sepolia and needs an RPC. It passed on 2026-12-22 against a public Sepolia RPC ("The recorded runs") |
| Not tested | Tokens with a fee on transfer, rebasing or hooks: outside assumption A1 |

## V11. The hold

Nothing the vault, its principal, its agents or its fee does moves or shrinks money already in a Holdback hold. Every funded hold ends by the deal's terms: a decision, an early accept, a settlement, a refund at the delivery deadline, or the escrow's own reclaim after its expiry, which returns money only to the vault. A hold receives exactly its terms at any fee.

| Kind | Checks |
| --- | --- |
| Symbolic | S10 `check_reclaim_onlyForThisVaultsPayment_takesNothingOut`: the vault's only call into a venue passes on a payment record that names this vault as payer, unchanged. Nothing symbolic runs through Holdback's contracts |
| Campaign | `HoldbackInvariantsTest.invariant_theEscrowHoldsExactlyTheOpenHolds`, `invariant_onlyLiveAuthoritySignsForTheVault` |
| Simulation | `HoldbackSimulationTest.test_simulation_fixedSeed_reachesEveryOutcome`, `testFuzz_simulation_anySeed` |
| End to end | `test_journey_theWholeLifeOfABudget`; `test_journey_holdsEndByTheirTerms_withoutTheAgent` |
| Unit and attack | `HoldbackModule.t.sol` `test_neutrality_ownerEmptiesTheVaultAfterFunding_dealStillReleased`, `test_reclaimAfterTheEscrowsExpiry_returnsTheHoldToTheVault`, `test_attack_reclaimForAnotherPayer_refused`; `redteam/Neutrality.t.sol` (5 tests); `redteam/FeeAttacks.t.sol` `testFuzz_attack_theHoldReceivesExactlyItsTerms_atAnyRate`; `redteam/ReadinessRedTeam.t.sol` `test_attack_aChildDealAtExpiry_freesItsSlotsOnce_andTheReclaimReturnsOnlyToTheChild_refused` |

## V12. Authority

Only the top principal withdraws, enables modules and hands the vault over, in two steps. A handover takes the root, and every power that came from being the top principal, from the previous key. It does not take a grant or a vault that key took below an agent's child vault before the handover (VA-1). Only authority strictly above a grant changes its limits, lifts its pause or writes its list. A grant's own controller may only pause or close it.

| Kind | Checks |
| --- | --- |
| Symbolic | S5, proved (only a top vault's principal withdraws). S11 (limits and resume only from above; close only by the controller or above) and S6 and S7 (a fill and a return only with authority) passed inside Halmos's loop bound. The principal is one fixed address in these properties, so a handover has no symbolic result |
| Campaign | `SystemInvariants*.invariant_noRefusedCallLanded`, `invariant_closedIsForever_andThePrincipalHoldsTheRoot` |
| End to end | `test_journey_signedGrantsThenAHandover`; `test_journey_everyRefusedMove_countsNothing` |
| Unit and attack | `Hierarchy.t.sol` `test_thePrincipalRoleMovesInTwoSteps_andTheOldPrincipalLosesTheRoot`; `HoldbackModule.t.sol` `test_attack_agentWithdraws_widens_listsOrEnables_refused`, `test_attack_strangerGrantsOrPauses_refused`; `review/Rereview.t.sol` `test_attack_aSelfHandoverClosesTheRoot_refused`; `redteam/Tree.t.sol` `test_attack_agentTakesTheProposedPrincipalsKeySlot_blocksTheHandover`; `List.t.sol` `test_theDefaultList_isWrittenOnlyByAuthorityAboveTheGrant` |

## V13. The fee

The rate and the sweeper are fixed in the factory. The fee is `floor(amount × rate / 10,000)`. It counts against every limit on the path, is owed and not moved at payment time, is collected exactly and only to the fixed sweeper, and can never be taken by a withdrawal, fill or return.

| Kind | Checks |
| --- | --- |
| Symbolic | At the deployed rate of 0 only: S1 (nothing is owed after a charge), S5 and S8. No run finished at a rate above 0, so the fee's own rules have no symbolic result |
| Campaign | `SystemInvariantsFeeTest.invariant_feesOwedAreCovered`, `invariant_moneyLeavesOnlyByItsRoutes` (at 1%); `SystemInvariantsNoFeeTest.invariant_feesOwedAreCovered` (at 0) |
| Fuzz | `fuzz/Arithmetic.fuzz.t.sol` `testFuzz_theFeeAtItsExactBoundary`, `testFuzz_theLargestAmounts_areRefusedByName`; `Fee.t.sol` `testFuzz_theFeeRoundsDown_andNeverPassesTheRate`; `redteam/FeeAttacks.t.sol` (5 fuzz tests) |
| End to end | `test_journey_aFactoryWithAFee` |
| Unit and attack | `Fee.t.sol` (21 tests), `redteam/FeeAttacks.t.sol` (29), `review/Fee.t.sol` (13), `review/Pr21SecondFamily.t.sol`, `redteam/Sf4RedTeam.t.sol` |

## The recorded runs

All runs but one were on Foundry's in-process chain (chain ID 31337) with no RPC and no key, on 2026-12-22 and 2026-12-23, on a laptop that three sessions shared, so the times are several times a quiet machine's [measured]. The one exception is the fork run, which read a public Sepolia RPC and sent nothing.

**The whole suite, at the tree to be tagged.** `forge test -j 3` on `main` at `4acdcf33` with this package's branch merged in, whose `vault/src` is the tree `b94ec9cb…`, passed 683 of 688 in 73 suites, with 0 failed and 5 skipped, on 2026-12-23 [measured]. The 5 skipped are the `setUp` of the 4 fork suites, which hold 7 tests and need an RPC, and one test that runs only under `--isolate`. The 688 are the 576 tests `main` had, the 104 this analysis added and the 8 that came with the fix for VA-11. Earlier runs, before the fix and the tests met on `main`: 675 of 680 on the tests' branch and 580 of 584 on the fix's branch, 0 failed in each.

**The deep campaign.** `FOUNDRY_PROFILE=deep forge test -j 3 --match-path 'test/{invariant,fuzz}/*'` passed 38 of 38 in 3,015 s, 0 failed.

| Suite | Runs | Depth | Calls per invariant | Result |
| --- | --- | --- | --- | --- |
| `SystemInvariantsNoFeeTest` (8 invariants) | 500 | 200 | 100,000 | pass |
| `SystemInvariantsFeeTest` (8 invariants) | 500 | 200 | 100,000 | pass |
| `HoldbackInvariantsTest` (4 invariants) | 250 | 100 | 25,000 | pass |
| `TreeInvariantsTest` (5 invariants) | 1,000 | 200 | 200,000 | pass |
| `SystemSimulation*.testFuzz_simulation_anySeed` | 48 seeds each | 1,500 moves | every invariant every 25 moves | pass |
| `HoldbackSimulationTest.testFuzz_simulation_anySeed` | 48 seeds | 600 moves | every check every 20 moves | pass |
| `Arithmetic.fuzz.t.sol` (5 fuzz tests), `HoldbackDigest.fuzz.t.sol` | 20,000 each | | | pass |

**One defect in a test, found by this run.** The two `SystemInvariants*` suites reported 35 to 59 reverted handler calls in each 100,000, where the run of 2026-11-25 reported none. A rerun with `FOUNDRY_INVARIANT_FAIL_ON_REVERT=true` showed the call: the handler's own `grantBySig`, which added a loop index to a fuzzed key index near 2^256 and overflowed before it called the vault. The handler now reduces the index first (`test/invariant/SystemHandler.sol`). With that, both suites and the simulations pass with fail-on-revert at CI's settings, with `reverts: 0` on every line [measured: 20 of 20]. The deep run above was not repeated after the fix; a reverted handler call is one the campaign skipped, about 1 in 2,000.

**In-file settings (CI's).** `SystemInvariants*`: 64 runs at depth 100. `HoldbackInvariantsTest`: 32 runs at depth 60. `TreeInvariantsTest`: 256 runs at depth 500. Fuzz tests: 256 runs, except where a test sets its own.

**The fork suites.** `CREST_FORK_URL=<a public Sepolia RPC> CREST_FORK_BLOCK=12391769 forge test --match-path 'test/fork/*'` passed 6 of 6, with the mainnet-refusal test skipped: it needs a local chain with chain ID 1. They run the deploy script, a funded and released deal through the live Holdback contracts, and three payments through Circle's USDC on a fork of Sepolia.

**The symbolic properties:** [`formal.md`](formal.md). **The mutation run:** [`test-quality.md`](test-quality.md).

**What the campaigns reach** is asserted by the fixed-seed simulations, which fail unless they land every kind of move: payments, fills, grants, slips, stops, handovers and changes of a period's length in `SystemSimulation*`, and fundings, releases, refunds, settlements and a stand-in signer in `HoldbackSimulationTest` [documented: [`readiness.md`](readiness.md), section 4].

