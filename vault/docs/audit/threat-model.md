# Threat model

## Summary

A vault holds one token for a principal and pays for the principal's agents inside limits the principal set. The asset is the vault's balance, and after a payment the hold a venue keeps for it. The attacker this model takes most seriously is a hijacked agent key: it has a grant, it signs whatever it is told, and it wants money past its limits, outside a deal's terms, out of a hold, or at an address the principal did not allow.

Labels: **measured** (produced by the named command or test), **documented** (stated in the file cited), **inferred** (concluded from reading). A table row or a bullet with no label is inferred from `src/` at the tree in [`scope.md`](scope.md); where a row names a test, the test measures it.

## 1. Assets

| Asset | Where it is | What protects it |
| --- | --- | --- |
| A vault's balance | The token's ledger, under the vault's address | Only five routes move it (invariant V1) |
| A child vault's balance | The token's ledger, under the child's address | The same five routes; a child sends money only to its parent or to a pinned payee |
| A hold | Commerce Payments' escrow, for a deal the vault funded | Holdback's rules: it pays only the terms' payout address or the payment address, which is the vault |
| The fee owed | Part of the vault's balance, counted in `feeOwed` | No withdrawal, fill or return may take the balance below it (V13) |
| The limits themselves | The vault's storage: each grant's `Caps` and counters | Only authority strictly above a grant changes its limits or lifts its pause (V12) |
| The vault's signature as a buyer | Its ERC-1271 answer to a venue | Only live authority over the grant that paid a deal signs for it (V8) |

## 2. Actors

| Role | Who | Can | Cannot | Trusted for |
| --- | --- | --- | --- | --- |
| Top principal | The key named at creation, or the key it handed over to | Withdraw anything not in a hold; enable modules and pin their payees; act on every grant; hand the vault over in two steps; sign for the vault on any deal it paid | Reach money in a hold | Everything in its own vault: it is the owner's wallet |
| Controller (agent) | The key of one grant | Pay through an enabled module within its path's limits; pause or close its own grant; when its path may delegate, grant sub-agents, land slips, create and fill child vaults; cancel a slip under its grant, which needs only authority over the parent grant, whatever its state; manage grants below it, even while its own grant is paused or expired (section 6); sign for the vault on deals its grant paid while its path is live | Widen, resume or reopen its own grant; withdraw; enable a module; write its own grant's list | Nothing |
| Previous principal | A key that was the top principal before a handover | Whatever grants it holds or made that the new principal has not closed. In particular a grant, and a vault under it, that it took below an agent's child vault before the handover (VA-1) | Withdraw, enable a module, act on the top vault's grants, sign above them, or land a slip it signed | Nothing. A new principal reviews every grant, and pauses each agent it has not reviewed |
| Controller above | The key of a grant higher on the path | What a controller can do, on every grant below it | The same as a controller, for its own grant | Nothing |
| Child vault principal | The controller of the parent grant when the child was created | Manage grants inside the child; return money to the parent | Withdraw; enable modules; hand the child over; widen the child's root | Nothing |
| Enabled module | A contract the top principal enabled, with its pinned payee | Ask the vault to charge a named controller's grant; end commitments it opened; rebuild buyer messages | Move money anywhere but its pinned payee | Naming the right controller, pulling in the same call as its charge, and rebuilding buyer messages truthfully |
| Merchant list | A contract a grant names | Say yes or no for that grant, read-only, within 30,000 gas | Write anything during the call | Whom that grant pays, within every list above it |
| Token | The vault's token | Hold the balances; ask the vault through ERC-1271 | Be approved for anything but the one digest `charge` approved | Being a plain ERC-20 with ERC-3009 and an honest `balanceOf` |
| Factory, deployer | The factory contract and whoever deployed it | Create vaults and child vaults; fix the fee rate and sweeper at deployment | Keep any role in a vault; change the fee | Nothing after deployment |
| Fee sweeper | A contract fixed in the factory | Collect a vault's fee owed and forward it to its fixed destination | Take more than the fee owed; block a payment | Forwarding the fee |
| Anyone | Any address | Create a vault for anyone; relay a signed grant; fund a deal an agent signed; end a commitment whose deal ended; reclaim a hold after the escrow's expiry, only to the vault; collect a fee to the sweeper | Anything that moves money elsewhere | Nothing |
| Holdback | The rules contract and its escrow, out of scope | Hold, release and refund holds by the deal's signed terms; ask the vault as the buyer through ERC-1271 | Take money from a vault without a charge | Its own package's claims |
| Seller, adjudicators | Named in a deal's terms | Act in the deal as Holdback allows | Reach the vault | Nothing: the principal lists them as one counterparty |

## 3. Trust boundaries

1. **Vault and token.** The vault calls `transfer`, `balanceOf`, `DOMAIN_SEPARATOR` and `authorizationState`. The token calls the vault's `isValidSignature`. The vault answers the token only for a digest `charge` approved in the same transaction.
2. **Vault and module.** A module calls `charge` and `endCommitment`. The vault calls a module's `escrow()` and `buyerMessage()`, both read-only. A module the principal did not enable gets `ModuleNotEnabled`.
3. **Vault and venue.** The vault's only call into a venue is the escrow's payer-only `reclaim`. A venue calls the vault's `isValidSignature` for buyer messages.
4. **Vault and list.** One read-only call with 30,000 gas and 32 bytes of answer read.
5. **Vault and vault.** A child asks its parent `checkPath`, `checkDelegable`, `isAbove`, `signsAbove`, `pathLive` and `payeeOf`, all read-only. A parent calls its child's `returnToParent`. Both are clones of one implementation, made by one factory.
6. **Vault and factory.** A vault calls `childAddressOf` and `createChild`. The factory calls `initialize` once, in the transaction that creates the clone.
7. **Signatures made off chain.** A signed grant under the vault's EIP-712 domain, and a key's signature of a venue's buyer digest inside the vault's buyer signature.

## 4. Assumptions

- **A1. The token is plain.** No fee on transfer, no rebasing, no hooks, an honest `balanceOf`, ERC-3009 with ERC-1271 for contract payers. A token outside this is the principal's risk (K-13).
- **A2. An enabled module is reviewed.** The principal enables only modules whose rules it accepts. A hostile enabled module can charge any grant within its limits to the module's pinned payee, and with a fee can leave charges unpulled (K-21).
- **A3. Holdback's rules hold.** A hold pays only the terms' payout address or the payment address, and a commitment funds once.
- **A4. A list is the risk of whoever names it.** Whoever controls a list contract decides whom its grant pays, within every list and limit above.
- **A5. Keys.** A principal's key is not compromised. An agent's key may be.
- **A6. Hashes.** keccak256 has no practical collisions or preimages. The symbolic properties state where they lean on this ([`formal.md`](formal.md)).
- **A7. The clock.** Limits and expiries read `block.timestamp`. A block producer can move it by seconds.

## 5. Attack classes and where each is handled

| Class | Handled by | Evidence |
| --- | --- | --- |
| A payment past a per-payment, period, lifetime or open limit of a grant in the vault that pays | `_chargeOne` on every grant of the path | V2; symbolic S0, S1 |
| A child vault's payment past the state, per-payment limit or list of a grant above it in an ancestor vault | `checkPath` in every ancestor vault. It checks those three only: an ancestor's period, lifetime and open limits counted the fill, not the payment (K-5, K-19) | V2; symbolic S4 |
| A payment to an address no list allows | `_listAllows` on every grant that names a list, here and in ancestor vaults | V2; `redteam/ListRedTeam.t.sol` |
| Money out by a sixth route | Four `safeTransfer` call sites and one approval; no `approve`, no `transferFrom`, and no `delegatecall` but the clone's own to its fixed implementation | V1; symbolic S2, S5 to S9, as far as they ran |
| An approval reused, widened or read by another vault | A transient slot per digest, under a tag; the digest names the vault, the payee, the amount, the deadline and the nonce | V8, V9; symbolic S2, S3 |
| A replayed or forged signed grant | EIP-712 domain of the clone; one ID per slip; a fresh key; low `s`; a deadline | V8; `SignedGrant.t.sol`, `redteam/SignedGrant.t.sol` |
| The vault signing for a deal it did not pay, or for a stopped agent | `_signedAsBuyer`: the paying module, `signsFor` the paying grant | V5, V8; `redteam/VaultBuyer.t.sol` |
| An agent escaping a stop | `setPaused`, `close` and `setCaps` need only the caller's authority; no function reopens a grant | V5, V12; `redteam/FrontRun.t.sol` |
| Reentrancy | Every external call during `charge`, `fundChild` and `isValidSignature` is a `STATICCALL` to a view function; state is written before each token transfer. Four functions make a call that can run other code. `collectFee` zeroes the fee owed before it transfers. `createChild` records the child before it calls its factory, which is fixed at initialization. `takeBackFromChild` calls a child this vault recorded, a clone of the same implementation. `reclaim` calls the escrow an enabled module names and writes nothing after it; VA-7 shows a stranger's token can run inside that call, and that it reaches nothing. No function has a reentrancy lock: each relies on its order | V9; `test_attack_aHostileSweeperTakesMoreOrTwice_orReenters`; `test_finding_VA7_aStrangersOwnPaymentRecord_makesTheVaultCallItsToken_andEmitReclaimed_forAHoldItNeverPaid` |
| Gas starvation turning a no into a yes | `ListGasTooLow`, with room for two cold addresses since the fix for VA-11; only the exact magic answer is a yes | V9; `redteam/ListGasDelegated.t.sol` |
| Taking or dodging the fee | `_requireAboveFee`, `_requireNoUnspentApproval`; the fee counts against every limit | V13; fuzz and the campaign at 1% |
| Taking a vault by creating it | A vault's address follows from its principal, its token and a salt; the creator gets no role; `initialize` runs once | V7 |
| Moving or shrinking a hold | The vault has no call into a venue but `reclaim` | V11; symbolic S10 |
| A replayed buyer message | The venue's own nonce, stage and end time; the vault adds that the commitment is open here through the module named, or, before funding, that the signing key's grant passes a dry run. After a commitment ends the vault answers no to an early accept and a settlement, and yes again to the terms and the agreement, which fund nothing twice (RT-O2) | V8; `test_attack_anEndedDealsTermsSignedAgainByASibling_fundNothing_refused` |
| Spending through a child vault what the parent grant would not allow | Not handled, by design: a child's payments are not counted against the parent grant's period, lifetime or open limits (K-5, K-19). The fill is, so what is outside the tree never passes what was filled. A narrowing after a fill does not reach it | `test_observe_K19_aChildPaysSavedFillsInOneDay_andPaysRefundsAgain_neverPastWhatWasFilled`; `test_observe_SF3_aChildSpendsAFillMadeBeforeANarrowing_untilAPauseOrATakeBack` |
| Escaping a stop on a child vault's root through a second child | Not handled (VA-2). What holds: the agent's delegation off, then a pause on each child that holds money; or a stop on the agent's own grant | `test_finding_VA2_aPauseOnAChildRoot_isSidesteppedThroughASecondChild` |
| A foothold kept through a handover | Not handled for a grant or a vault below an agent's child vault (VA-1). Every payment from it still passes the agent's path in the top vault | `test_finding_VA1_theHandoverLeavesThePreviousPrincipalAGrantAndAVaultBelowAnAgentsChild` |
| A paused or expired controller acting below itself | Partly handled. `_above` skips only a closed grant's controller, so a paused or expired controller still sets limits, lifts pauses, closes and writes list entries on the grants below it. Nothing pays, fills, delegates or signs while its own grant is stopped, but what it wrote takes effect when authority above lifts the stop. Close a grant to end its controller's authority | `test_held_aStoppedControllerWidensAndResumesBelow_andNothingPaysOrDelegates` |
| Twice a period's limit in a short span | Not handled, by design: a period is a fixed window, so a grant can spend its limit at the end of one window and again at the start of the next. The lifetime limit and every grant above bound it | `test_dayBoundary_oneSecondBeforeRefused_atTheBoundaryFunds` |
| An account with delegated code (EIP-7702) in a role | A principal or a controller is known by its address and its ECDSA signature. Code its key delegates to can call the vault as that key, like any contract controller (K-14), and its signature is still its key's; the vault never asks a principal or a controller through ERC-1271 (K-10). A list that is such an account is VA-11 and K-11. A module or a payee that is such an account is the next row |
| A module or a payee whose code can change | Not handled: the principal pins two addresses, not their code. A module behind a proxy, or one that is an account with delegated code, can be given new rules after it was reviewed, and then names any key's grant and any terms (A2). A payee whose code can change does as it likes with money already paid to it. Enable only a module with fixed code and no owner; the Holdback module and the escrow's collector are such | `script/Deploy.s.sol` deploys the module from this source; `test_defense_noSelfdestructCallcodeOrDelegatecall_inTheVaultFactoryOrModule` |
| Two enabled modules and one commitment ID | The vault keys an open commitment by its ID alone. A second module cannot open, end or sign for an ID the first holds, so a hostile enabled module can only block the other's funding of an ID it opens first, and only while it holds it | `test_attack_aSecondRulesDeployment_sharesNoSlotNoEndAndNoSignature_refused`; `test_attack_releaseByAnotherModule_refused` |
| Griefing and loss of liveness, with no money moved | Gathered here; each is bounded and none is prevented in code. A principal closes its own root for good (VA-3). An agent's terms keep a hold out for as long as they say (VA-4). An agent that named itself seller blocks a cancel after a stop (VA-5). A sibling burns another agent's slip (VA-10). A fill and return loop spends the limits above (RT-O1). A slip's holder lands it before a cancel (K-15). A module switched off shuts the vault's own reclaim through it (K-18) | The tests named for each in [`known-issues.md`](known-issues.md) |

## 6. What the contracts do not defend against

Each is a known limit with its bound in [`known-issues.md`](known-issues.md).

- **A grant with no merchant list pays any counterparty its agent's terms name**, the agent's own key included (K-17).
- **An agent that paid a deal decides that deal's early accept and its settlement by agreement**, within Holdback's rules: the money goes to the listed payout address or back to the vault (VA-8).
- **An agent with a grant can fund terms another agent of the same vault negotiated**, charged to its own grant (K-9).
- **A hostile or broken token, list or module** that the principal chose (K-11, K-13, K-21).
- **Off-chain parts.** The thin client, the operators and the runner are out of scope. A guard that exists only in them is not a limit.
- **Spending through child vaults** beyond what the parent grant's period and open limits would allow, within what was filled (K-5, K-19, VA-2), and a previous principal's foothold below an agent's child vault (VA-1).
- **A paused or expired controller's changes below itself**, which wait for the stop to be lifted; and twice a period's limit across a window's boundary.
- **A module or a payee whose code can change** after the principal enabled it.
- **A principal's own mistakes.** Wide limits, a wrong payee, a handover to a wrong key. Closing its own root (VA-3).

## Where this page did not look

It does not model Holdback's own actors beyond what the vault relies on (Holdback's `docs/audit/threat-model.md` does). It does not cover the thin client or key storage.
