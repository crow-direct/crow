# Functions: the basics by name

Every external and public function of the five contracts, with who may call it, what it checks, what it emits and what it calls. Then the rules that hold across them: no admin, the order of effects and calls, replay, integer bounds, and the static-analysis triage.

Labels: **measured** (produced by the named command or test), **documented** (stated in the file cited), **inferred** (concluded from reading). Where no label is given, the row is inferred from `src/` at the tree in [`scope.md`](scope.md).

## CrestVault: functions that change state

| Function | Caller | Checks, in order | Event | External calls |
| --- | --- | --- | --- | --- |
| `initialize(principal, token, parent, parentGrant)` | Anyone, once | Not initialized; principal and token not 0 | `Initialized`, `Granted` (the root) | None |
| `proposePrincipal(proposed, note)` | Top principal | Top vault; caller is the principal | `PrincipalProposed` | None |
| `acceptPrincipal(note)` | The proposed key | Top vault; a proposal exists; caller is the proposed key | `Closed` (a grant the key held), `PrincipalChanged` | None |
| `setModule(module, payee, note)` | Top principal | Top vault; caller is the principal | `ModuleSet` | None |
| `withdraw(to, amount, note)` | Top principal | Top vault; caller is the principal; no unspent approval; balance covers the amount and the fee owed | `Withdrawn` | `token.authorizationState`, `token.balanceOf` (rate above 0 only), then `token.transfer` |
| `grant(parentId, controller, caps, salt, note)` | Authority over the parent grant | The parent exists; authority; the path may delegate, unless the caller is the top principal; the parent is open; the controller is not 0; the period is not 0; the ID is free; the key does not hold the root; a grant the key holds is closed only if the caller is above it | `Closed` (a moved key's old grant), `Granted` | `parent.checkDelegable`, `parent.isAbove` in a child vault |
| `grantBySig(signed, signature)` | Anyone | Before the deadline; 65 bytes and a low `s`; a signer recovers; the key is fresh; then `grant`'s checks for the signer | As `grant` | As `grant` |
| `cancelSignedGrant(parentId, controller, salt, note)` | Authority over the parent grant | The parent exists; authority; the controller is not 0; the ID is free | `Closed` | `parent.isAbove` in a child vault |
| `setCaps(id, caps, note)` | Authority strictly above the grant | The grant exists; above; the period is not 0 | `CapsSet` | `parent.isAbove` in a child vault |
| `setPaused(id, paused, note)` | Pause: controller or above. Resume: above | The grant exists; authority | `PausedSet` | `parent.isAbove` in a child vault |
| `close(id, note)` | Controller or above | The grant exists; authority | `Closed` | `parent.isAbove` in a child vault |
| `createChild(grantId, salt, note)` | Authority over the grant | Not a top vault's root; the grant exists; authority; the path may delegate | `ChildCreated`, on first creation | `factory.childAddressOf`, `factory.createChild`; `parent.checkDelegable`, `parent.isAbove` in a child vault |
| `fundChild(child, amount, note)` | Authority over the child's creating grant | A recorded child; authority; the path may delegate; no unspent approval; the fee owed is covered; the amount fits 128 bits; the state, period and lifetime limits of every grant on the path | `ChildFunded` | As `withdraw`, then `token.transfer` to the child |
| `takeBackFromChild(child, amount, note)` | Authority over the child's creating grant | A recorded child; authority | `ChildTakenBack` | `child.returnToParent` |
| `returnToParent(amount, note)` | In a child: the parent vault, the child's principal, or authority above its root | A child vault; authority; no unspent approval; the fee owed is covered | `ReturnedToParent` | As `withdraw`, then `token.transfer` to the parent |
| `charge(controller, amount, counterparty, commitment, validBefore, nonce)` | An enabled module | The module has a payee; the key holds a grant; the commitment is not open; the amount fits 128 bits; with a fee, the total fits 128 bits and no approval is unspent; on every grant of the path: open, unpaused, unexpired, the per-payment limit, the list, the open limit, the period limit, the lifetime limit; in a child, the parent's `checkPath`; with a fee, the balance covers the amount and the fee owed | `FeeOwed`, `Charged` | Read-only: each list's `allows`, `parent.payeeOf`, `parent.checkPath`, `token.authorizationState`, `token.balanceOf`, `token.DOMAIN_SEPARATOR` |
| `endCommitment(commitment)` | The module that opened it | The commitment is open and the caller opened it | `CommitmentEnded` | None |
| `reclaim(module, paymentInfo)` | Anyone | The module is enabled; the payment's payer is this vault | `Reclaimed` | `module.escrow`, `token.balanceOf`, `escrow.reclaim` |
| `collectFee()` | Anyone | None; returns 0 when nothing is owed | `FeeCollected` | `token.transfer` to the sweeper |

## CrestVault: views

`isValidSignature` (the two ERC-1271 answers, [`state-model.md`](state-model.md), section 6), `authorityOver`, `isAbove`, `checkPath`, `checkDelegable`, `signsFor`, `signsAbove`, `pathLive`, `payeeOf`, `getGrant`, `getOpen`, and the getters `principal`, `pendingPrincipal`, `token`, `factory`, `parent`, `parentGrant`, `grantOf`, `grantOfChild`, `feeOwed`, `FEE_BPS`, `FEE_SWEEPER`, `ROOT`, `eip712Domain`.

`isValidSignature` is a view that calls out: to the module's `buyerMessage`, and to this vault's own `checkPath` inside a `try`. A signature of 65 bytes or fewer is a no. One that does not decode, or a message the module refuses, reverts, which a caller reads as a no.

## HoldbackModule

| Function | Caller | Checks | External calls |
| --- | --- | --- | --- |
| `agreeAndFund(t, sellerSignature, acc, ag, f)` | Anyone | The funding signature is 65 bytes. When the terms name the payment address as buyer: the agreement signature is longer than 65 bytes, decodes, and holds a 65-byte signature a key recovers from. Otherwise, with `VAULT_IS_BUYER`: refused | `vault.charge` for the recovered key, then `RULES.agreeAndFund` with the same arguments |
| `close(t)` | Anyone | The deal's stage is Released, Refunded or Settled, or the escrow's expiry has passed | `RULES.dealOf`, `vault.endCommitment` |
| `buyerMessage(message)` | Anyone (the vault) | The selector is one of the four message views | A `staticcall` to itself |
| `termsMessage`, `agreeMessage` | Anyone | The seller is not the buyer | `RULES.typedDataHash` |
| `earlyAcceptMessage`, `mutualMessage` | Anyone | None | `RULES.typedDataHash` |
| `counterpartyOf`, `payee`, `escrow`, `RULES`, `VAULT_IS_BUYER` | Anyone | Views | None |

The module holds no tokens and no storage. Its immutables are read from the rules contract in its constructor.

## CrestFactory, CrestFeeSweeper, CrestAllowList

| Function | Caller | Checks | Event | External calls |
| --- | --- | --- | --- | --- |
| `CrestFactory.create(principal, token, salt)` | Anyone | Returns the vault when it exists | `VaultCreated` | Creates the clone; `vault.initialize` |
| `CrestFactory.createChild(principal, parentGrant, salt)` | A vault this factory made | `isVault[caller]`; returns the child when it exists | `ChildVaultCreated` | `caller.token`; creates the clone; `child.initialize` |
| `CrestFactory.addressOf`, `childAddressOf`, `isVault`, `IMPLEMENTATION` | Anyone | Views | | None |
| `CrestFeeSweeper.sweep(vault)` | Anyone | None | `Swept` | `vault.token`, `token.balanceOf`, `vault.collectFee`, `token.transfer` to `DESTINATION` |
| `CrestAllowList.set(vault, grant, counterparty, ok, note)` | Whoever `vault` says is above `grant` | `vault.isAbove(caller, grant)` | `Allowed` | `vault.isAbove` |
| `CrestAllowList.allows`, `allowed` | Anyone | Views | | None |

## Authorization and access control

Authority comes from four places only:

1. **The top principal:** `_requireTopPrincipal` (`proposePrincipal`, `setModule`, `withdraw`) and `_isTopPrincipal` inside `_above`.
2. **A grant's controller and the controllers above it:** `authorityOver` and `_above`, which continue into every ancestor vault through `isAbove`.
3. **An enabled module:** `payeeOf(msg.sender)` in `charge`, and the stored module in `endCommitment`.
4. **A signature:** a slip's signer in `grantBySig`, and a key's signature inside the vault's buyer signature in `_signedAsBuyer`.

`_above` skips a closed grant's controller. `authorityOver` does not, so a closed grant's controller can still pause or close that closed grant, write a closed record under it, and in a child vault it made manage grants that cannot pay. None of that pays, grants or signs [measured: `test_attack_aKeyNamedInATombstone_gainsNoPowerToPayDelegateOrSign_refused`].

## Hard rule: no admin

No contract has an owner, a role for its deployer, a pause of its own, an upgrade path or `selfdestruct`, and no contract's own code holds a `delegatecall`. Every vault is a minimal clone: a short fixed stub that `delegatecall`s one fixed implementation and does nothing else. The test below scans the code of the implementation, the factory and the module for the three opcodes; `test_defense_aVaultIsExactlyTheMinimalProxyForTheImplementation` checks that a vault is exactly that clone. A clone's code is fixed. The factory's only state is `isVault`. The sweeper's destination and the fee are immutable [measured: `test_defense_noSelfdestructCallcodeOrDelegatecall_inTheVaultFactoryOrModule`; `test/Selectors.t.sol` allowlists every selector of the vault, the factory and the module, so a new function fails CI until it is listed].

## The order of effects and calls

| Function | Order | Why it is safe |
| --- | --- | --- |
| `charge` | Counters, the commitment and the fee are written while only read-only calls are made (lists, the parent, the token's views). The approval is written last. No token moves | Every call compiles to `STATICCALL`; a refusal reverts the whole call |
| `withdraw`, `fundChild`, `returnToParent` | Checks, counters, the event, then one `transfer` | The token is assumed to have no hooks (A1); nothing is written after the transfer |
| `collectFee` | `feeOwed` is zeroed, the event is emitted, then one `transfer` | A sweeper that re-enters finds nothing owed [measured: `test_attack_aHostileSweeperTakesMoreOrTwice_orReenters`] |
| `createChild` | `grantOfChild` is written and the event emitted before the factory is called | A second creation returns the child and writes nothing |
| `reclaim` | The balance is read, the escrow is called, the event is emitted | No vault state follows the call |
| `takeBackFromChild` | The event, then the child's `returnToParent` | The child is a clone of the same implementation |

## Signature replay

| Signature | Bound to | Used once because |
| --- | --- | --- |
| A slip | This vault and chain (EIP-712 domain of the clone), the parent, the key, the limits, the salt, the deadline, the note | Its ID is taken when it lands or is cancelled; the key must be fresh |
| The ERC-3009 approval | This vault, the payee, the amount, the deadline, the nonce, the token's domain | The approval lives for one transaction, and the token spends the nonce |
| A key's signature in a buyer message | The venue's digest: for Holdback, the rules deployment, the commitment and the message | The venue's own nonces and stages; the vault adds that the commitment is one it paid, or passes its dry run |

A high-`s` twin of a key's signature in a buyer message is also a yes (K-6). A slip refuses it.

## Integer bounds

| Value | Type | Bound |
| --- | --- | --- |
| A payment or a fill | `uint128` | A larger amount is refused: `AmountTooLarge` |
| A payment with its fee | `uint128` | A larger total is refused: `OverPerSpend` for the paying grant |
| `spent`, `inPeriod` | `uint128` | Each is checked against a `uint128` limit before it is written |
| `open` | `uint32` | Checked against `maxOpen`, a `uint32` |
| `windowEnd` | `uint40` | Wraps near the year 36,812 (V-I1) |
| `period` | `uint32` | Not 0 |
| `feeOwed` | `uint256` | Sums of `uint128` fees |
| The module's hold | `uint120` in the escrow's payment record | The module's cast cuts a larger hold; the rules contract refuses it (`Unrepresentable`), so the funding fails [measured: `test_attack_termsWhoseHoldTheModuleTruncates_failClosed`] |

## Static analysis: every result on in-scope files

Both tools ran on `src/` on a copy of the repository, with the dependencies, `test/` and `script/` filtered out [measured, 2026-12-22]. The results are the ones [`readiness.md`](readiness.md), section 6, triaged at `821f5f7`, plus one: the RT-2 and SF-4 fix added one assembly block. No result holds on reading: each is intended or unreachable [inferred, reading each location].

### Slither 0.11.6

```sh
slither . --filter-paths "lib/|test/|script/"
```

51 results, none of High impact.

| Detector | Impact | Count | Reading |
| --- | --- | --- | --- |
| `divide-before-multiply` | Medium | 1 | `_chargeOne`'s `block.timestamp / c.period * c.period` is the window's start, a floor by design (V6) |
| `unused-return` | Medium | 1 | `CrestFeeSweeper.sweep` ignores `collectFee()`'s return on purpose and reads its own balance, so it forwards what it holds |
| `timestamp` | Low | 17 | Expiries and windows are time by design; no comparison is used as randomness |
| `shadowing-local` | Low | 4 | Interface parameter names `principal`, `token` and `parent` shadow getters; no effect |
| `missing-zero-check` | Low | 3 | `feeSweeper` may be 0 at a rate of 0; `parent_` is 0 for a top vault; a zero `proposed` principal can never accept |
| `calls-loop` | Low | 1 | `pathLive` asks the parent vault, a clone of the same implementation |
| `reentrancy-events` | Low | 2 | `reclaim` and `sweep` emit after a call to the escrow or the vault; no state follows the call |
| `assembly` | Info | 5 | Transient storage (4 functions) and the gas-capped list call |
| `low-level-calls` | Info | 1 | The module's `staticcall` to itself in `buyerMessage` |
| `naming-convention` | Info | 16 | Immutables in capitals |

### Aderyn 0.6.8

```sh
aderyn .
```

1 High and 7 Low detectors.

| Detector | Locations | Reading |
| --- | --- | --- |
| H-1, state change after an external call | `CrestAllowList.set`; `CrestFactory.createChild`; `CrestVault.createChild`; the module's constructor | False positives. `set` writes only under the vault it asked. The factory reads `token()` from a vault it made (`isVault` is checked first). `createChild` calls only its factory. A constructor cannot be re-entered |
| L-1, L-5: costly operations and reverts in loops | The path walks | By design: every level is charged and checked |
| L-2: division before multiplication | The window's start | As Slither's |
| L-3, L-4: literals | Constants inline | Style |
| L-6: address set without a check | `initialize`, `proposePrincipal` | As Slither's `missing-zero-check` |
| L-7: unchecked return | `sweep` | As Slither's `unused-return` |
