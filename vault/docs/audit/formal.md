# Symbolic properties

**State, 2026-12-23.** Halmos 0.3.3 checked the 23 symbolic properties of one vault at a fee of 0, the deployed rate. 12 are proved inside the bounds below, 10 passed with Halmos's warning that its loop bound cut some paths, and none failed or timed out in the final shape. One, `initialize`, shows less than its name. No run finished at a fee above 0, so the fee's own rules have no symbolic result. Three earlier shapes of the suite timed out, and the bounds were tightened each time: the page says how. The properties sit beside the campaigns and do not replace them.

Labels: **measured** (produced by the named command), **documented** (stated in the file cited), **inferred** (concluded from reading).

## What "proved" means here

Halmos runs the contract's compiled bytecode on symbolic inputs and asks an SMT solver whether any input breaks an assertion. Each property in `test/symbolic/VaultSymbolic.t.sol`:

1. makes the storage of the vault, its token and its peers **symbolic**: any values at all, reachable by real calls or not;
2. makes **one call** to the vault with any arguments from any caller;
3. asserts what must be true afterwards whenever that call did not revert.

A property that holds from every state holds after every sequence of calls, since each call starts from some state. So a pass is a proof by induction over single calls, inside the bounds below. It is stronger than a fuzz run, which samples sequences, and narrower than the campaigns, which run the real factory, child vaults and Holdback together.

## The bounds

| Bound | Why | What covers the rest |
| --- | --- | --- |
| The contract under test is `VaultHarness`: the vault's own source with two functions added, `chargeOne` and `fixPeriod` | `chargeOne` makes the per-grant step callable. `fixPeriod` writes a known period into a grant. The harness is compiled from the same source as `CrestVault`, but it is not the same bytecode | Every other test runs the real clones |
| The clock is one fixed time, 1,800,000,000, and every grant on a counted path has a period of one day. The counters, the window's end, the limits and the amounts are any values | The solver did not finish the window's arithmetic for an unknown time or period. Solidity's overflow check on `time / period * period` divides by the unknown quotient, and three runs timed out, the last with 15 minutes for each query [measured] | `testFuzz_aFixedPeriodCountsExactlyItsWindow` and `testFuzz_theWindowBoundary_isExact` at any period and time, 20,000 runs each in the deep campaign; `crosscheck/Verify.t.sol` for changes of length |
| S0, the step `charge` and `fundChild` run for each grant, has no bound on the path's length | It is one grant, alone, from any state | |
| In every other property a path is at most three grants long in the vault under test, and visits no grant twice | Halmos unrolls each loop a fixed number of times (`--loop 4`). Every path a vault can build visits each grant once: a grant's parent exists before it. Where a property walks a tree it does not constrain, Halmos warns that paths beyond the loop bound were not explored; the results table marks those | S0 for any length; campaigns and unit tests at depths up to 4 vaults |
| The grants on a charged path name no merchant list | A list is a call to an address taken from symbolic storage | `redteam/ListRedTeam.t.sol`, `redteam/ListGasDelegated.t.sol`, `List.t.sol`, `review/List.t.sol` |
| The vault is a top vault, or the child of one passive peer | A parent's answers are symbolic values a peer contract returns. S1 asserts that a child's charge asked its parent exactly the amount with its fee and the counterparty | `ChildVault.t.sol`, `Hierarchy.t.sol`, the campaigns |
| The peers (parent, factory, module, escrow, child) are passive: they answer and never call back | A hostile peer is a different property (V9) | The reentrancy and hook attacks under V9 |
| The token is the plain ERC-20 with ERC-3009 of assumption A1 | The properties are about the vault | V10's tests; the fork suite on real USDC |
| The results are for a fee of 0, the deployed rate. The suite is written for 100 and 10,000 basis points too, and those runs did not finish | The rate is an immutable in the bytecode, so each rate is its own run | With a fee: `testFuzz_theFeeAtItsExactBoundary` at every rate from 1 to 10,000, the campaign at 1%, `Fee.t.sol`, `redteam/FeeAttacks.t.sol`, `redteam/AuditFee.t.sol` |
| A note is 32 bytes; a slip's signature is 65 bytes | Symbolic byte strings need a length | Unit tests |
| keccak256 is collision-free, and S2 leaves out a preimage of the two fixed pending slots under the approval tag | The solver treats the hash as an unknown one-to-one function | Assumption A6 |
| The top principal is the placeholder address 1 in every property | Symbolic storage keeps the slot the constructor wrote ("Results", `initialize`) | Every caller is still tried, that address included; handovers are in the campaigns |
| The vault under test is deployed directly, not as a minimal clone | A clone only delegates every call to this code | `test_defense_aVaultIsExactlyTheMinimalProxyForTheImplementation` |

## The properties

Each is written for three rates, in the contracts `VaultSymbolicNoFee`, `VaultSymbolicFee` and `VaultSymbolicLargestFee`: 23 properties. The results say which rates ran.

| ID | Property (`check_…`) | What it asserts after a call that landed |
| --- | --- | --- |
| S0 | `chargeOne_isInsideTheGrantsLimits_andCountsOnce` | For any one grant: it was open, unpaused and unexpired; for a payment, the amount is inside its per-payment limit and `open` rose by one inside the open limit; `spent` rose by exactly the amount, inside the lifetime limit; `inPeriod` is the window's earlier sum plus the amount, inside the period limit; `windowEnd` is the window's end |
| S1 | `charge_isInsideEveryLimitOnItsPath_andCountedOnce` | The whole `charge`, tying S0 to the path: the caller has a pinned payee. Every grant on the path was open, unpaused and unexpired; the amount with its fee is inside its per-payment limit; `spent` rose by exactly that and is inside the lifetime limit; `inPeriod` is the window's earlier sum plus that and is inside the period limit; `windowEnd` is the window's end; `open` rose by one and is inside the open limit. The commitment records the paying grant, the amount and the module. No token moved. The fee owed rose by exactly the fee, and with a fee the balance covers the payment and everything owed. In a child, the parent was asked for the parent grant, the amount with its fee and the counterparty |
| S2 | `charge_approvesExactlyOneDigest_forExactlyTheAmount` | The token gets a yes for the ERC-3009 digest naming this vault, the module's pinned payee, the charged amount, `validAfter` 0, the module's deadline and nonce; and a no for every other hash |
| S3 | `withoutACharge_theTokenGetsANoForEveryHash` | With no charge in the transaction, the token gets a no for any hash, whatever the storage |
| S4 | `checkPath_returnsOnlyInsideEveryGrantOnThePath` | `checkPath` returns only when every grant on the path is live and the amount is inside each per-payment limit |
| S5 | `withdraw_onlyThePrincipal_exactly_andNeverTheFee` | The vault is a top vault and the caller its principal; exactly the amount moved to the named address; the fee owed is unchanged and still held |
| S6 | `fundChild_onlyToARecordedChild_countedOnThePath` | The child is recorded; the caller has authority over its grant; every grant on the path may delegate, is live, and counted the amount against its period and lifetime limits; exactly the amount moved to the child; the fee owed is still held |
| S7 | `returnToParent_onlyToTheParent_exactly` | The caller is the parent, the child's principal or authority above its root; exactly the amount moved to the parent; the fee owed is still held |
| S8 | `collectFee_paysExactlyTheFeeOwed_toTheFixedSweeper` | Exactly the fee owed moved to the sweeper in the code, and the fee owed is 0 |
| S9 | `initialize`, `proposePrincipal`, `acceptPrincipal`, `setModule`, `grant`, `grantBySig`, `cancelSignedGrant`, `createChild`, `takeBackFromChild` `…_movesNothingOut` | The vault's balance did not fall |
| S10 | `reclaim_onlyForThisVaultsPayment_takesNothingOut` | The payment record names this vault as payer and reached the escrow unchanged, once, from the vault; the fee owed is unchanged; the balance did not fall |
| S11 | `setCaps_onlyFromAbove_…`, `setPaused_resumeOnlyFromAbove_…`, `close_onlyByItsControllerOrAbove_…` | The caller was strictly above the grant (or, to pause or close, its controller); a closed grant is closed; the balance did not fall |
| S12 | `endCommitment_onlyByItsModule_freesOneSlot_keepsTheSpend` | The caller is the module that opened the commitment; the commitment is gone; each grant on the path has one open slot fewer and the same `spent` and `inPeriod`; the balance did not fall |

## Results

One run on 2026-12-22 and 2026-12-23 [measured]. "Proved" means Halmos explored every path inside the bounds and the solver found no input that breaks an assertion.

**At a fee of 0** (`VaultSymbolicNoFee`): all 23 properties ran, in 11,816 s. 12 are proved inside the bounds, 10 passed inside Halmos's loop bound, and 1 shows less than its name.

| ID | Property | Result | Paths | Seconds |
| --- | --- | --- | --- | --- |
| S0 | `chargeOne_isInsideTheGrantsLimits_andCountsOnce` | Proved inside the bounds | 107 | 24 |
| S1 | `charge_isInsideEveryLimitOnItsPath_andCountedOnce` | Proved inside the bounds | 4,126 | 1,764 |
| S2 | `charge_approvesExactlyOneDigest_forExactlyTheAmount` | Proved inside the bounds | 1,892 | 1,356 |
| S3 | `withoutACharge_theTokenGetsANoForEveryHash` | Proved inside the bounds | 2 | 0 |
| S4 | `checkPath_returnsOnlyInsideEveryGrantOnThePath` | Proved inside the bounds | 193 | 15 |
| S5 | `withdraw_onlyThePrincipal_exactly_andNeverTheFee` | Proved inside the bounds | 9 | 0 |
| S6 | `fundChild_onlyToARecordedChild_countedOnThePath` | Passed, bounded: the loop bound cut paths in a tree deeper than 4 | 11,730 | 4,846 |
| S7 | `returnToParent_onlyToTheParent_exactly` | Passed, bounded: the loop bound cut paths in a tree deeper than 4 | 341 | 58 |
| S8 | `collectFee_paysExactlyTheFeeOwed_toTheFixedSweeper` | Proved inside the bounds | 10 | 3 |
| S9 | `initialize_movesNothingOut` | Shows less than its name: every path reverts as already initialized (see below) | 6 | 0 |
| S9 | `proposePrincipal_movesNothingOut` | Proved inside the bounds | 5 | 0 |
| S9 | `acceptPrincipal_movesNothingOut` | Proved inside the bounds | 8 | 1 |
| S9 | `setModule_movesNothingOut` | Proved inside the bounds | 6 | 0 |
| S9 | `grant_movesNothingOut` | Passed, bounded: the loop bound cut paths in a tree deeper than 4 | 20,510 | 2,280 |
| S9 | `grantBySig_movesNothingOut` | Passed, bounded: the loop bound cut paths in a tree deeper than 4 | 3,199 | 568 |
| S9 | `cancelSignedGrant_movesNothingOut` | Passed, bounded: the loop bound cut paths in a tree deeper than 4 | 327 | 27 |
| S9 | `createChild_movesNothingOut` | Passed, bounded: the loop bound cut paths in a tree deeper than 4 | 4,303 | 544 |
| S9 | `takeBackFromChild_movesNothingOut` | Passed, bounded: the loop bound cut paths in a tree deeper than 4 | 134 | 7 |
| S10 | `reclaim_onlyForThisVaultsPayment_takesNothingOut` | Proved inside the bounds | 9 | 1 |
| S11 | `setCaps_onlyFromAbove_movesNothingOut` | Passed, bounded: the loop bound cut paths in a tree deeper than 4 | 362 | 51 |
| S11 | `setPaused_resumeOnlyFromAbove_movesNothingOut` | Passed, bounded: the loop bound cut paths in a tree deeper than 4 | 480 | 65 |
| S11 | `close_onlyByItsControllerOrAbove_movesNothingOut` | Passed, bounded: the loop bound cut paths in a tree deeper than 4 | 731 | 199 |
| S12 | `endCommitment_onlyByItsModule_freesOneSlot_keepsTheSpend` | Proved inside the bounds | 39 | 6 |

**`initialize`.** Making a contract's storage symbolic leaves the slots its constructor wrote, and the vault's constructor writes the placeholder address 1 into `principal`. So in every property the top principal is that one address, with any caller, that address included, still tried; and `initialize` always reverts as already initialized [inferred from the run's trace: each of its 6 paths ends in `AlreadyInitialized`]. The property therefore shows only that an initialized vault refuses a second initialization and moves nothing. A first initialization is the factory's, in the transaction that creates the clone (`CrestFactory.t.sol`, `test_holds_theImplementationAndEveryClone_refuseASecondInitialize`).

**At a fee of 1%** (`VaultSymbolicFee`): not finished. A first run passed `acceptPrincipal_movesNothingOut` and `cancelSignedGrant_movesNothingOut` and then made no progress in over two hours, on a machine whose load average stayed between 200 and 500; a second run of the four properties where the fee matters gave no result in 80 minutes. Both were stopped.

**At a fee of 100%** (`VaultSymbolicLargestFee`): not run.

**What timed out on the way to this shape** [measured]:

| Shape | What happened |
| --- | --- |
| Any clock time, any period, a whole `charge` on a path of three | Stopped after 35 minutes with no result |
| The per-grant step alone, any time, a period assumed to be one day | Timed out: 120 s for each query |
| The same with the period written as a constant through the harness | Timed out again, with 900 s for each query. The saved queries show why: Solidity's overflow check on `time / period * period` divides the product by the quotient, an unknown |
| The clock fixed at one time as well | The per-grant step is proved in 24 s, and a whole `charge` on a path of three in 1,764 s |

## The canaries

A property that starts from too few states proves nothing. `VaultSymbolicCanary` holds four assertions that are false of some state: no state owes a fee, no grant is closed, no charge lands, no withdrawal lands. Halmos must find a counterexample for each.

Results [measured]: `check_canary_someChargeLands_mustFail`: a counterexample, as it must; `check_canary_someGrantIsClosed_mustFail`: a counterexample, as it must; `check_canary_someStateOwesAFee_mustFail`: a counterexample, as it must; `check_canary_someWithdrawalLands_mustFail`: a counterexample, as it must.

## The commands

Halmos 0.3.3, from PyPI, run with `uv` 0.10.6. It builds with the repository's Foundry and solc.

```sh
uvx --from halmos==0.3.3 halmos --match-contract '^VaultSymbolic(NoFee|Fee|LargestFee)$' --storage-layout generic --loop 4 --solver-timeout-assertion 300000
```

```sh
uvx --from halmos==0.3.3 halmos --match-contract '^VaultSymbolicCanary$' --match-test '^check_canary' --storage-layout generic --loop 4
```

`--storage-layout generic` is needed: the vault keys an approval's transient slot by a hash of the digest, which Halmos's default layout does not model.

`forge test` compiles the symbolic file and runs nothing in it, since no function in it is named `test…`. CI does not run Halmos.

## What has no symbolic property

- **The fee.** No property finished at a rate above 0, so nothing symbolic shows that the fee is counted against the limits, that it is owed exactly, or that a withdrawal, a fill or a return leaves it in the vault. Those rest on the fuzz tests and the campaign at 1%.
- **The five routes as one statement over a sequence.** S5 to S9 show each function alone; conservation over sequences is the campaigns' (`invariant_conservation`, `invariant_moneyLeavesOnlyByItsRoutes`).
- **The buyer answer** (`_signedAsBuyer`) and **the slip's signature** (`grantBySig`'s recovery and freshness): they need ECDSA recovery and a module's answer. S9 shows only that `grantBySig` moves nothing.
- **Merchant lists**, the list's gas floor, and reentrancy.
- **The factory**, the module, the sweeper and the default list.
- **The hold inside Holdback.** S10 covers the vault's one call into a venue. That a hold pays only the payout address or the vault is Holdback's property, checked here by `HoldbackInvariantsTest` through its real contracts.
- **The window when a period's length changes** (`setCaps`): fuzzed (`crosscheck/Verify.t.sol`), not proved. K-2 is its known gap.

## Other tools

solc's SMTChecker was not run. It abstracts inline assembly, and the approval the vault writes and reads is transient storage reached through assembly, so the properties that matter most would be vacuous there [inferred]. Halmos ships two solvers, Yices and Z3; the runs here used Yices, its default. A third, Bitwuzla, would have been a further download and was not used.
