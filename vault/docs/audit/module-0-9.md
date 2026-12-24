# The Holdback module for the 0.9 rules: audit page

**State, 2026-12-22.** This page prepares the next Holdback module for an outside audit. The module is built on the lane `contracts-next`, is not deployed, and replaces the module `main` carries for the 0.8 rules. Two review passes checked its documented rules with tests. Its rule on who may sign what holds in every case they tried, and every way a funded hold ends pays only the terms' payout address, the adjudicator that decided, or the vault. They found nine differences between the code and its documentation, VB-1 to VB-9: two Low, one Low to Info and six Info. None moves money outside a deal's terms. One of them, VB-7, makes moving the pin a condition of any deploy.

It adds to the Vault's audit package, which starts at `docs/audit/README.md` on `main` and covers the vault, the factory, the sweeper, the default list and the 0.8 module. Everything in that package about `CrestVault` applies here, with one difference. At the two commits this page compares, `main` at `e562f1c4` and the lane at `667f3bab`, the lane's `CrestVault.sol`, `ICrestVault.sol`, factory, sweeper and list were the same files as `main`'s [measured: `git diff --stat e562f1c4 667f3bab` over them is empty]. Since then `main` has the fix for finding VA-11 (crow-direct/crow#1452, a wider gas margin before a merchant list is asked), and **the lane lacks that fix until `main` is merged into it.**

Labels: **measured** (produced by the named command or test), **documented** (stated in the file cited), **inferred** (concluded from reading).

## 1. Scope

| File | Lines | What it is |
| --- | --- | --- |
| `src/modules/holdback/HoldbackModule.sol` | 273 | Funds a hold from a vault, rebuilds seven buyer messages, and stores the owner's approvals |
| `src/modules/holdback/IHoldbackModule.sol` | 186 | Its interface, with the descriptions |

The tree of `vault/src/modules/holdback` on the lane at `667f3bab` is `f6f63ea8bddd4f4932e10e12fcf93a1de512b695` [measured: `git rev-parse 667f3bab:vault/src/modules/holdback`].

**The rules it is built against.** The submodule `vault/lib/holdback` at `bfe9352b`, the lane's own tip on 2026-12-12. The lane's contracts have changed since: section 6.

**What changed from the 0.8 module** [measured: `git diff --stat e562f1c4 667f3bab -- vault/src`: 189 lines added, 11 removed, in these two files only]:

1. `_expiry` adds the terms' `rejectGraceSec`, as the rules contract's escrow expiry does.
2. `earlyAcceptMessage` refuses an accept after a reject, and `mutualMessage` refuses a settlement with any payout that is not to the vault.
3. `principalAcceptMessage` and `principalMutualMessage` rebuild the same digests and answer only for the principal at the top of the vault's tree.
4. `approveAccept`, `approveMutual` and `withdrawApproval` let that principal approve one exact message per deal by transaction, and take it back. The module now has storage, `approvalOf`, and two events.
5. `readMessage` rebuilds Holdback's `ReadToken` digest, so a vault can ask an operator for its own private deal.

`agreeAndFund`, `_agentOf`, `counterpartyOf` and `_nonce` are unchanged [measured: the same diff].

## 2. The rule it adds

Only the principal at the top of the vault's tree pays the seller without an adjudicator's accept, except by an early accept before any reject [documented: `docs/design.md`, section 21; decided by the maintainer on 2026-12-16].

| Message signed for the vault | The agent, or a grant above it | The principal at the top of the tree |
| --- | --- | --- |
| A settlement that returns the whole price to the vault | yes | yes |
| A settlement that pays the seller anything | no | yes |
| An accept before any reject | yes | yes |
| An accept after a reject | no | yes |

**It holds** [measured: `test/redteam/Audit09SignerMatrix.t.sol`, 8 tests]. Every cell was tried with a real call to the rules contract, in a top vault, a child vault and a grandchild vault, in the held, delivered and rejected stages, for up to eight signers: the paying agent, a controller above it, a child vault's principal, a previous principal after a handover, a proposed principal, a stopped signer and a key with no authority. A no was always the rules contract's `BadSignature`, and a yes moved exactly the row's money. Removing any one of the module's four guards in a throwaway copy made tests fail.

**Who pays for it on chain.** Two contracts share the rule. The module's views decide which message may be answered and whether the principal approved it. The vault's `_signedAsBuyer` decides whether the key beside it signs for the grant that paid (`signsFor`). An auditor should read them together.

## 3. State

| Name | Written by | Read by | Cleared by |
| --- | --- | --- | --- |
| `approvalOf[vault][commitment]`: a digest and the principal that approved it | `approveAccept`, `approveMutual`: only the principal at the top of `vault`'s tree, found by walking `parent()` | `principalAcceptMessage`, `principalMutualMessage` | `withdrawApproval`, by the present top principal. Nothing else clears it (VB-4) |

One deal has one approval; a new one replaces it. An approval counts only while the principal that gave it is the vault's principal, so it is dead under another owner and alive again if the vault is handed back [measured: `test_approval_acrossAHandover_andAHandBack`].

The immutables are as in the 0.8 module: `RULES`, `VAULT_IS_BUYER`, and the rules contract's escrow, collector, token and expiry margin.

**What the approval functions trust.** `approveAccept`, `approveMutual`, `withdrawApproval` and both principal views take `buyer` as an argument and ask it, and each address it names as its parent in turn, for `parent()` and then `principal()`. They trust whatever that address answers. This is harmless: an approval is stored under `buyer`'s own address, so a contract that lies about its parent or its principal writes only entries a real vault never reads, and naming a real vault as its parent hands the say to that vault's principal [measured: `test_approval_aVaultThatLiesAboutItsParent_writesOnlyUnderItsOwnAddress`, `test_approval_aParentLoop_onlyBurnsItsCallersGas`, `test_approval_underAnotherVaultOfTheSameTree_refused`]. A `buyer` with no code makes the call revert with no reason (VB-2).

**The module and the threat model.** The package's threat model on `main` was written for the 0.8 module, which holds no state. This module has storage and three functions that write it, and the package has no rows for them yet. Until it does, read these as its rows [inferred from the source and the tests named]:

| Attack | Handled by | Evidence |
| --- | --- | --- |
| Someone other than the top principal writes or clears an approval | `_approve` and `withdrawApproval` compare the caller with the principal at the top of `buyer`'s tree | `test_approval_onlyTheTopPrincipalWritesAndWithdraws_atEveryDepth` |
| An approval answers for another message, another deal or another vault | The entry is keyed by vault and commitment and holds one digest; the view compares the digest it rebuilds | `testFuzz_approval_answersOnlyItsOwnDigest`, `test_approval_answersNoOtherMessageAndNoOtherDeal` |
| A previous principal's approval is used after a handover | The view compares the approving principal with the present one | `test_approval_acrossAHandover_andAHandBack` |
| A stale approval pays later | Not handled in the module: an entry outlives its deal (VB-4). The rules contract pays a deal once | `test_finding_VB4_approval_outlivesItsDeal_andAnswersNothingWhenTheIdIsUsedAgain` |
| An approved payment goes out after the owner paused the agent | Not handled: any key that signs for the paying grant carries it (VB-3). `withdrawApproval` stops it | `test_finding_VB3_approval_besideAStoppedAgent_whatIsNeeded_andByWhichContract` |
| The rule is bypassed through another module | Not handled in this module (VB-1) | `test_finding_VB1_twoModules_theAgentPaysThroughThePreviousBuild_andSettlesToTheSeller` |

## 4. Functions

| Function | Caller | Checks | Writes and emits |
| --- | --- | --- | --- |
| `agreeAndFund(t, sellerSignature, acc, ag, f)` | Anyone | The funding signature is 65 bytes. When the terms name the payment address as buyer, the agreement signature is longer than 65 bytes, decodes, and holds a 65-byte signature a key recovers from. Otherwise, with `VAULT_IS_BUYER`, refused | Nothing itself. Has the vault `charge` the recovered key for `price + fee`, then forwards to the rules contract |
| `close(t)` | Anyone | The stage is Released, Refunded or Settled, or the clock has reached `fallbackBy + appealDecideSec + rejectGraceSec + EXPIRY_MARGIN` | Nothing itself. Has the vault end the commitment |
| `approveAccept(id, buyer, m)`, `approveMutual(id, buyer, m)` | The principal at the top of `buyer`'s tree | The caller. Nothing about the deal | `approvalOf[buyer][id]`; `Approved` |
| `withdrawApproval(id, buyer)` | The present top principal | The caller | Deletes the entry; `ApprovalWithdrawn` |
| `buyerMessage(message)` | Anyone (the vault) | The selector is one of the seven message views | View; calls itself read-only |
| `termsMessage`, `agreeMessage` | Anyone | The seller is not the buyer | View |
| `earlyAcceptMessage` | Anyone | Not after a reject | View |
| `mutualMessage` | Anyone | Every payout goes to `buyer`. Not the sum of the payouts (VB-6) | View |
| `principalAcceptMessage`, `principalMutualMessage` | Anyone | A stored approval of this digest by the present top principal, or that principal's 65-byte signature in the message | View |
| `readMessage` | Anyone | None (VB-5) | View |
| `counterpartyOf`, `payee`, `escrow`, `approvalOf`, `RULES`, `VAULT_IS_BUYER` | Anyone | Views | |

**Events.** `Approved(vault, id, principal, digest)` and `ApprovalWithdrawn(vault, id, principal, digest)`. A withdrawal with nothing stored emits a digest of 0.

## 5. Findings

Severity follows the usual scale. VB-1 to VB-6 each have a kept test in this change that passes while the behaviour exists. VB-7 and VB-8 have none in the repository: their tests need the new `Cancel` type, so they compile only with the pin at the lane's head, were run in a scratch copy, and are on no branch (section 6). VB-9 was found by reading. None is changed in `src/` here: each alters what the module accepts or stores, or is a sentence in the interface file, and waits for the maintainer.

| ID | Finding | Severity | Bound | Status | Test |
| --- | --- | --- | --- | --- | --- |
| VB-1 | **The principal-only rule lives in this module, so another enabled buyer module without it gives it away.** A vault answers through whichever enabled module paid a deal. If the principal has a second buyer module enabled, the previous build for example, the agent funds through that one and, with the seller, settles the whole price to the seller on its own signature | Low: the principal must have enabled, or left enabled, the other module | The deal's price, to a listed merchant, within the grant's limits, as for an early accept. A deal this module paid is untouched. An accept after a reject is not reached through the previous build, which cannot fund terms with a grace period | **Open, documentation.** Known limit K-1 names only a module without `VAULT_IS_BUYER`; widen it to any enabled buyer module without the guard, and tell owners to switch an older module off once its deals have ended. A fix in code would be in the vault: a module state that signs and closes and takes no new charge | `test_finding_VB1_twoModules_theAgentPaysThroughThePreviousBuild_andSettlesToTheSeller`, `test_known_K1_anInstanceThatTakesTheAgentsKey_givesTheAgentBothNoCells`. Shown with a stand-in that carries the previous build's views against the 0.9 rules; not run against the 0.8 rules contract |
| VB-2 | **A `buyer` that is not a vault makes the approval functions and both principal views revert with no reason**, not `OnlyThePrincipal` as the interface says | Info | Nothing is stored and nothing depends on the error | **Open, documentation** or one check in `_principalOf` | `test_finding_VB2_approval_anAddressThatIsNotAVault_revertsWithNoReason` |
| VB-3 | **The signature beside a stored approval can be any key that signs for the paying grant.** The interface, design section 22 and K-29 say the agent's, and that the agent must be active. A live controller above a stopped agent carries the approved payment | Low to Info | The exact approved message, once. An owner who pauses only the paying agent to hold back a payment it approved has not stopped it; `withdrawApproval` does | **Open, documentation:** "a key that signs for the grant that paid: the agent while its path is live, or a live controller above it. To stop an approved payment, withdraw the approval" | `test_finding_VB3_approval_besideAStoppedAgent_whatIsNeeded_andByWhichContract` |
| VB-4 | **An approval is stored with no check on the deal and is never cleared.** It can be written before the funding, or for an ID the vault never pays, and `approvalOf` still shows it after the deal ends and after `close` | Info | Only the top principal writes. The rules contract pays a deal once, and an ID funds once on one rules contract; a second rules deployment has its own module | **Open:** check in `_approve` that the vault has the deal open through this module, and clear the entry in `close`; or one line of documentation for readers of `approvalOf` | `test_finding_VB4_approval_writtenBeforeTheFunding_answersOnceTheDealIsOpen`, `test_finding_VB4_approval_outlivesItsDeal_andAnswersNothingWhenTheIdIsUsedAgain` |
| VB-5 | **`readMessage` hashes whatever it is given.** A read with `hasAudience` false and an audience that is not 0, or with an end time already past, gets the vault's yes. A read for commitment ID 0, Holdback's list scope, never does | Info | It moves nothing. An operator rebuilds the canonical form itself | **Open, documentation** (the list scope belongs in K-33), or refuse a non-zero audience without `hasAudience` | `test_finding_VB5_read_onWhoseSignature_andTheFieldsItDoesNotRead` |
| VB-6 | **"The whole price" in the rule's first row is the rules contract's check, not the module's.** `mutualMessage` checks only who is paid, so the vault says yes to an agent's settlement with no payouts. The rules contract refuses it for a priced deal; for a deal with a price of 0 it lands and pays the seller nothing | Info | Sound under the 0.9 rules, where `HoldbackRules._payOut` requires the payouts to add up to the price | **Accepted, noted for the auditor:** the module checks the recipients and the venue checks the sum | `test_finding_VB6_anEmptySettlementOfAZeroPriceDeal_paysTheSellerNothing`, `test_door_zeroMixedAndRepeatedPayouts` |
| VB-7 | **A module built against rules that predate the seller's `cancel` can never close a cancelled deal.** `close` decodes the whole deal record, and the older decoder refuses the new closing reason. The slot stays taken for good at the paying grant and every grant above it; the principal cannot end it either | Low: no money moves, and the deploy script refuses the pairing by the rules contract's code size | One open slot for each cancelled deal. The cancel itself returned the whole hold. The principal can raise the open limit | **Open: move the pin before any deploy** (section 6). The module's source needs no change; its bytecode differs by one byte. To make it robust, have `close` read only the stage, or have the deploy check compare a code hash | No test in the repository. Shown in a scratch copy with the pin moved, by `test_aModuleBuiltAgainstThePinnedRules_cannotCloseACancelledDeal_andItsSlotIsNeverFreed`, which is on no branch and waits for the pin's move (section 6) |
| VB-8 | **In `Rejected`, `close` does not follow "open until the price is back" at two instants.** At the second the grace period ends, no capture can follow and `close` still refuses until someone sends `triggerRefund`. From the escrow's expiry, `close` frees the slot of a deal still in `Rejected`, with the price still in the escrow | Info: wording | No capture is possible in either state. The price returns by `triggerRefund` or by the vault's `reclaim` | **Open, documentation:** design section 21 could read "until the refund is triggered, or the escrow's expiry"; the switch plan's "comes back to your vault by itself" depends on someone sending `triggerRefund` | No test in the repository. Shown in the same scratch copy by `test_rejected_closeRefusesThroughTheGrace_andAtItsEndUntilTheRefundIsTriggered` and `test_rejected_atTheEscrowsExpiry_closeFreesTheSlotWhileThePriceIsStillHeld`, which are on no branch |
| VB-9 | **Nothing mechanical ties the module's `ReadToken` type to the operators'.** The module hashes the type string in its own source, and the operators hash the one in `packages/core/src/eip712.ts`. The two strings are equal today. The Vault's test vectors do not carry the type, and the tests rebuild it from a string typed again in the test | Info | Fail-closed: if either side changed alone, an operator would refuse the vault's read request. It moves no money | **Open:** add the type's hash to the vectors both sides check, or one test that reads it from the operators' source | None: found by reading [measured: `grep -c ReadToken test/vectors/evm.json test/vectors/generate.mjs` gives 0 and 0] |

**Restated, with nothing larger than recorded:** the module's `uint120` and `uint48` casts cut where the rules contract refuses, and the funding then reverts with nothing counted (the package's `functions.md`, integer bounds); the agent's early accept of a posted delivery lands until one second before the escrow's expiry (K-28); a hold stays out at most until `fallbackBy + appealDecideSec + rejectGraceSec − 2` by the rules contract's own timeouts, and the rules accept a `fallbackBy` up to the year 9999 (K-30, VA-4); a cancelled deal stays counted as spent, and with a fee its fee stays owed (K-12).

**Findings of the package on `main` that this module inherits** [inferred, from the lane's source]:

- VA-4: nothing bounds a deal's deadlines. The lane records it as K-30, and the grace period adds to it.
- VA-5: the counterparty key does not bind the seller's signing key. Here the agent as its own seller can no longer settle to the payout address, and can still accept early a delivery it signed as the seller (K-28).
- VA-6: the split between price and adjudication fee is not bounded.
- VA-8 (crow#1167) is fixed here for settlements.
- VA-11 is in the vault and is fixed on `main`; the lane takes the fix by merging `main`.

The lane's own known limits K-28 to K-33 are in `docs/audit/readiness.md`, section 8.

## 6. The pin and the lane

The module is built against `bfe9352b`. The lane's contracts have since gained the seller's `cancel` (crow#1159): three files, 67 lines added and 10 removed [measured: `git diff --stat bfe9352b 667f3bab -- contracts/src`]. A review pass moved the pin to the lane's head in a scratch copy and measured the result. Nobody has moved the pin in the repository.

| Run of `forge test -j 2` in the scratch copy | Suites | Passed | Failed | Skipped |
| --- | --- | --- | --- | --- |
| The pin as it is | 63 | 611 | 0 | 4 |
| The pin at the lane's head, with the pass's new suites | 73 | 699 | 0 | 4 |

- **The move needs no edit** in `src/`, `test/` or `script/`. All 615 existing results are the same before and after [measured].
- **The module's source does not change. Its bytecode changes by one byte:** the bound on the closing reason in the decoder of `dealOf`'s answer. That byte is VB-7.
- **A cancel asks the vault for nothing** and ends as a refund, which `close` already takes.
- **88 tests are ready and wait for the move.** They use the new `Cancel` type, so they compile only against the lane's head. They are on no branch and not in this change; the maintainers hold them with the review's notes, outside the repository. They cover the cancel with a vault as the buyer, every ending in section 7, the derivation of the expiry and the nonce, and the neutrality of each ending.
- **The campaign does not reach the cancel.** `test/invariant/HoldbackHandler.sol` never cancels a deal. Add that move with the pin.
- `docs/design.md`, section 21, names the pin `bfe9352b`; it changes with the move.

## 7. How a funded hold ends under the 0.9 rules

Each row was tested in the scratch copy with the pin at the lane's head [measured: 35 tests, kept for the pin's move]. Every test reads the ledger before the funding and asserts where each unit is afterwards: the vault, the payout address, each adjudicator and the escrow. It asserts that ten other addresses are unchanged, that no capture can follow, and that the slot is freed once. P is the price.

| Ending | Who signs, or what time passes | Where the money goes |
| --- | --- | --- |
| The primary accepts | The primary and the seller's delivery, before `judgeBy` | P to the payout address; the fee to the primary |
| The primary rejects | The primary | The fee to the primary. P to the vault, at once or when the grace period ends and anyone sends `triggerRefund` |
| A cure, then a redelivery | The primary's cure and the seller's redelivery, before `deliverBy`; then a decision | A cure moves nothing |
| A cure, no redelivery | `deliverBy` passes; anyone sends `reclaim` | The whole hold to the vault |
| The fallback accepts or rejects | `judgeBy` passes and anyone triggers the fallback | As the primary's, with the fee to the fallback |
| The fallback is silent | `fallbackBy` passes; anyone sends `triggerDefault` | The whole hold to the vault |
| The appeal adjudicator accepts or rejects | After an escalation, before its window ends | As the primary's, with the fee to the appeal adjudicator |
| The appeal adjudicator is silent | Its window passes; anyone sends `triggerDefault` | The whole hold to the vault |
| An early accept | The live agent's key for the vault, and the seller's delivery | P to the payout address; the fee to the vault |
| An accept after a reject | The top principal's signature, or its stored approval beside a live key, before the grace period ends | P to the payout address; the fee stays with the adjudicator that decided |
| A settlement, in any open stage | The seller, with the agent (everything back) or the principal (any split) | The seller's share to the payout address; the rest to the vault. In `Rejected` the fee stays with the adjudicator that decided |
| The seller's cancel | The seller alone, before any delivery and before `deliverBy` | The whole hold to the vault |
| No delivery | `deliverBy` passes; anyone sends `reclaim` | The whole hold to the vault |
| The escrow's own reclaim | The escrow's expiry passes; anyone has the vault call it | Whatever is still held, to the vault |

No ending moved a unit anywhere else. The same 22 endings came out identical after the agent, a stranger and the principal did everything they can do after a funding: moved the vault's balance away, closed the grant, switched the module off, paused the root and handed the vault over.

## 8. What was run, and what was not

| What | Command | Result |
| --- | --- | --- |
| The first pass's tests, in this change | `forge test --match-path 'test/redteam/Audit09*.t.sol'` | 53 passed, 0 failed [measured, in a checkout of the lane, 2026-12-22] |
| The lane's whole Vault suite at its pin | `forge test -j 2` | 611 passed, 0 failed, 4 fork tests skipped, in a scratch copy [measured] |
| The same with the pin at the lane's head and the second pass's suites | `forge test -j 2` | 699 passed, 0 failed, 4 skipped, in a scratch copy [measured] |
| Four guards removed one at a time: the `afterReject` refusal, the payout loop, the match of the approving principal, the walk to the top vault | By hand, in a throwaway copy | Each removal failed tests |

**Not done for this module:**

- No symbolic property. The package's properties are about the vault.
- No mutation list. The review pass removed four guards by hand, and each removal failed tests.
- No static analysis run of its own; the 0.8 module's results are in the package's `functions.md`.
- The owner's approval page, the operators and the client are off chain and out of scope.
