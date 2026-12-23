# The Holdback pin

**State, 2026-12-23.** The figures below compare `main` at `e562f1c4`, the commit this analysis started from, with the lane `contracts-next` at `667f3bab`, unless a line names other commits. On `main` the Vault builds and tests against Holdback at `978aa38d`, its tag `contracts-phase-one-2`, the rules contract deployed on Sepolia. Two moves are possible, and nobody has made either on `main`:

1. **To the escrow contracts on `main`.** It changes nothing the Vault compiles. `main` only adds a standing-seller contract.
2. **To the 0.9 rules on the lane `contracts-next`.** It needs a new Holdback module. That module is already built on the lane, with its tests, and is not deployed. Two review passes of this analysis checked it. Their page, `module-0-9.md`, and their tests are in an open pull request against the lane, [crow-direct/crow#1457](https://github.com/crow-direct/crow/pull/1457), and are not on the lane until it merges.

The factory, the sweeper and the default list are the same files in every case. So was the vault until the fix for VA-11 merged into `main` on 2026-12-23: since then `main`'s `CrestVault.sol` has the wider gas margin and the lane's does not, until `main` is merged into the lane.

Labels: **measured** (produced by the named command), **documented** (stated in the file cited), **inferred** (concluded from reading). A row or a bullet with no label is inferred from the sources named in its section.

## What the Vault takes from Holdback

| Used by | Files | For |
| --- | --- | --- |
| `src/modules/holdback/HoldbackModule.sol` | `HoldbackRules.sol`, `IHoldbackRules.sol`, `HoldbackTypes.sol` | The types of the terms and the buyer's messages, their hashes, `typedDataHash`, `dealOf`, the stage names, and four immutables: `ESCROW`, `ERC3009_COLLECTOR`, `TOKEN`, `EXPIRY_MARGIN` |
| `test/` | The same three, and `test/unit/Base.sol` | Holdback's own test world: its rules contract, the escrow, the collector and a token |
| `script/Deploy.s.sol` | `contracts/deployments/` | The rules contract's address on Sepolia |

`CrestVault`, `CrestFactory`, `CrestFeeSweeper` and `CrestAllowList` import nothing from Holdback. The vault knows a venue only through `ICrestEscrowModule` and `ICrestBuyerModule`. `ICrestVault.sol` and `CrestVault.sol` import one contract type, the escrow, from Commerce Payments.

[measured: `grep -rhoE 'from "holdback[^"]+"' src test script`]

## Part 1. The standing seller on `main`

`main` (`e562f1c4`) differs from the pin in `contracts/src/` by two new files, `HoldbackStandingSeller.sol` and `IHoldbackStandingSeller.sol`. The rules contract, its types, its interface, the beacon, `test/unit/Base.sol`, the build configuration and the deployment records are byte for byte the pin's, and so is the Commerce Payments submodule (`6b0a5ef3`) [measured: `git diff --quiet 978aa38d e562f1c4` over those paths].

- **What moving the pin takes:** the submodule's commit, and nothing else. The module's bytecode cannot change, since no file it compiles changes [inferred].
- **What a standing seller is to a vault.** A seller whose address in the terms is a contract. It answers ERC-1271 for its one key, and for a "take" of a standing offer it rebuilds the terms itself. The rules contract asks it, read-only, during `agreeAndFund`, after the vault's charge.
- **What it changes for a vault as the buyer: nothing in the vault's checks.**
  - The vault's approval cannot be used from a read-only call, and only the collector can pull it [inferred; `test_aContractSeller_isAskedReadOnlyDuringFunding` funds from a vault with a contract seller, and refuses one that writes].
  - A merchant list keys a counterparty by its payout address and three adjudicators, not by the seller's address (VA-5). A standing seller's payout address is listed like any other. The seller contract refuses an offer that pays the contract itself.
  - A take's deadlines are offsets the seller fixed in its offer, so the agent does not choose them. VA-4 needs an agent that writes its own terms.
  - The agent still signs the terms and the agreement for the vault, and the vault's dry run and charge are unchanged.
- **Worth adding with the move:** one test that funds a take of a standing offer from a vault, through the real seller contract.

## Part 2. The 0.9 rules on `contracts-next`

### What the lane changes in the escrow contracts

The lane (`667f3bab`, 2026-12-17) is the next escrow version: the seller's right to cure, the grace period after a reject, the seller's cancel, and the sealed key. It changes all three files the Vault imports [measured: `git diff --stat e562f1c4...667f3bab -- contracts/src`: 5 files, 470 lines added, 190 removed]. It is a new rules deployment under EIP-712 domain version 0.9.

| Change | What it means for a module |
| --- | --- |
| The escrow's expiry adds `rejectGraceSec` | The module must derive the same expiry. The 0.8 module leaves the grace period out: its nonce then differs from the collector's, the token refuses the pull, and the funding reverts. It fails closed: against the new rules it funds only terms with no grace period |
| A new stage, `Rejected`, open until the grace period ends | `close` ends a commitment on Released, Refunded or Settled, or at the escrow's expiry. `Rejected` is none of them, so a slot stays taken through the grace period |
| `EarlyAccept` and `Mutual` gain a signed `afterReject` field; an accept after a reject pays the seller | Two more ways a buyer's signature can pay the seller |
| `cancel`: the seller alone ends a deal before any delivery, as a refund | No buyer signature. The hold returns to the vault |
| `Terms` gains `releaseHash`; `Timing` gains `rejectGraceSec`; `KeyProof` becomes `SealedKey`; domain version 0.9 | New commitment IDs and digests. The module hashes with Holdback's own library and asks the rules contract for every digest |

The 0.8 module's source compiles against the lane's contracts with no edit [measured: `forge build` of `main`'s `vault/src` against the lane's `contracts/src` in a scratch copy, 2026-12-22]. So the first row would not show as a compiler error.

### What is already built

An earlier piece of work moved the Vault to 0.9 on the lane [documented: the lane's `vault/docs/design.md`, sections 21 and 22, and `vault/docs/switch-to-0-9.md`; measured: `git diff --stat e562f1c4 667f3bab -- vault`: 43 files, 1,679 lines added, 272 removed].

| What | Where on the lane |
| --- | --- |
| The Holdback module for 0.9: the expiry with the grace period; `close` refusing in `Rejected` | `vault/src/modules/holdback/` (`9042f5c0`). `HoldbackModule.sol` grows from 176 to 273 lines, its interface from 105 to 186 |
| crow#1167 refused: an agent's key, or any grant above it, signs only a settlement that returns the whole price to the vault, and an accept before any reject. Anything else needs the principal at the top of the vault's tree | `mutualMessage`, `earlyAcceptMessage`, `principalMutualMessage`, `principalAcceptMessage` |
| The owner approves by transaction: a principal that is a contract, such as a passkey wallet, records one approval per deal and can withdraw it | `approveAccept`, `approveMutual`, `withdrawApproval`, `approvalOf` (`85f63688`, `5db13ee9`). The module now has storage and three functions that write it |
| A vault asks to read its own private deal | `readMessage` (`f112bd8c`) |
| The pin | `vault/lib/holdback` at `bfe9352b`, the lane's tip on 2026-12-12 |
| Tests | `test/redteam/PrincipalOnly.t.sol`, `test/redteam/OwnerApproval.t.sol`; the Holdback campaign's handler rejects with a grace period and tries to pay the seller with every key; 23 test files follow the new types |
| The deploy for Base Sepolia, and the fork suite for it | `script/Deploy.s.sol`, `test/fork/BaseSepoliaFork.t.sol` |
| The client | `client/vault-buy.ts`, `vault-buyer.ts`, `vault-rejected.ts` |
| Known limits K-28 to K-33, and the maintainer's decisions of 2026-12-16 | The lane's `docs/audit/readiness.md` and `docs/design.md`, section 21 |
| A rehearsal on a local copy of the new network: 28 of 28 steps | `docs/switch-to-0-9.md` [documented there as measured on 2026-12-16] |

`CrestVault.sol`, `ICrestVault.sol`, the factory, the sweeper and the default list were identical on the lane and on `main` at those two commits [measured: `git diff --stat e562f1c4 667f3bab` over those five files is empty]. Since crow-direct/crow#1452 merged, `main`'s `CrestVault.sol` differs from the lane's by the fix for VA-11: the lane still has the margin of 4,000 [measured: `git diff --stat origin/main origin/contracts-next -- vault/src` on 2026-12-23 lists `CrestVault.sol`, 5 lines].

### What is left before the lane's Vault is ready for an audit

1. **The lane's own pin trails its contracts, and the move must come before any deploy.** Since `bfe9352b` the lane's `contracts/src` changed in three files, 67 lines added and 10 removed: the seller's `cancel` (crow#1159) [measured: `git diff --stat bfe9352b 667f3bab -- contracts/src`]. A review pass moved the pin to the lane's head in a scratch copy:
   - no file of the Vault needs an edit, and all 615 existing test results are the same before and after [measured];
   - the module's source does not change, and its bytecode changes by one byte, the bound on the closing reason in the decoder of the deal record;
   - that byte matters: a module built against the older rules cannot `close` a deal the seller cancelled, so that deal's open slot is never freed (finding VB-7 of `module-0-9.md`). No money moves, and the deploy script refuses the pairing by code size;
   - 88 tests wait for the move, since they use the new `Cancel` type. The campaign's handler never cancels a deal, and should.
2. **The 0.9 module's findings.** The rule it adds, that only the principal at the top of the vault's tree pays the seller without an adjudicator's accept, holds in every case the passes tried. They found eight differences between the code and its documentation, VB-1 to VB-8, none above Low. None is changed in the source. The module still has no symbolic property and no mutant list of its own.
3. **Findings of this analysis that the 0.9 module inherits** [inferred, from the lane's source]: VA-4 (the lane records it as K-30), VA-5 and VA-6. VA-8 is fixed there for settlements; the agent's early accept stays by the maintainer's decision (the lane's K-28). VA-1 to VA-3, VA-7 and VA-9 to VA-13 are in the vault, the deploy script or the client, which are the same files; VA-11's fix reaches the lane by merging `main`.
4. **A third line exists.** The branch `vault-next-version` (`c91b05d4`, 2026-12-05) changes the vault itself for contract signers: 102 lines added and 44 removed in four source files, a new buyer-signature shape, and limits K-22 to K-27. The lane's design record calls it unreviewed. It is not part of either move.

### What the move changes for the invariants

- **V11, the hold.** The list of ways a funded hold ends grows: the seller's cancel, a refund when a reject's grace period ends, an accept after a reject, and a cure. Each still pays only the terms' payout address, the deciding adjudicator or the vault [measured in the scratch copy with the pin moved: 35 tests, one for each ending, in `module-0-9.md`, section 7]. The lane's campaign handler drives the grace period and not the cancel.
- **V8, what the vault signs.** The buyer answer gains a rule per message: who may sign depends on the message's payouts and on `afterReject`, not only on the paying grant. The top principal is found by the module, not by the vault's `signsFor`. A grant above the agent's loses the power to sign a settlement that pays the seller (the lane's K-32).
- **V3, open slots.** A rejected deal holds its slot for the grace period the terms set, and the agent agrees to that period (the lane's K-30).
- **A new property.** The module's stored approvals: one per deal, written and withdrawn only by the top principal, counted only while that principal is the vault's. Nothing on `main` corresponds to it.
- **V1, V2, V4 to V7, V9, V10, V12, V13** are in the vault, which does not change. The symbolic properties of [`formal.md`](formal.md) are about the vault alone, so they carry over unchanged.

### What the move takes on chain

A new module deployment naming the new rules contract. The lane's plan deploys it on a new network with a new factory, so every vault there is new. On Sepolia, where vaults exist, a principal would enable the new module with `setModule`; vaults and the factory stay.

## Order

Freeze the escrow lane first, then move the Vault's pin on it, then review the 0.9 module. A module reviewed against a moving lane is a module to review twice.
