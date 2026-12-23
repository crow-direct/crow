# vault.md rules mapped to the code

This file maps each numbered rule of the Vault protocol spec to the code that enforces it in Crow's `vault/`. It also explains the EVM test vectors in `test/vectors/evm.json`, which a second implementation can run to check it matches Crow's.

- **Spec:** crow-spec `vault.md`, tag `vault-v0.10003`.
- **Code:** `src/CrestVault.sol`, `src/CrestFactory.sol`, `src/CrestAllowList.sol` and `src/modules/holdback/HoldbackModule.sol`, as of the commit that adds this file. Line numbers are for that commit. The fix for finding VA-11 (`docs/audit/known-issues.md`) added one line at `CrestVault.sol:601`, so the references past line 600 were moved by one on 2026-12-23.
- **Labels:** a row is *enforced* when contract code refuses or does what the rule says. It is a *gap* when the code does less than the rule. It is *off chain* when the rule binds software outside the contracts. Every row comes from reading the code [measured]. A row also marked [inferred] has no test behind it yet.

## Summary

The deployed vault meets most single-asset rules. It falls short of v0.10003 in four places:

1. **One asset, not a set** (5.1, 5.4, 6.1, 7.2 Asset, 8.3.9, 11.1 Asset). A vault holds one `token`, fixed at creation. There is no asset set, no `addAsset`, and no per-asset caps. `charge` takes no asset argument. `withdraw` moves only that token, so another token sent to the vault cannot be taken out (5.4 says the principal withdraws any balance, in an asset of its set or not).
2. **The deployed slip type is older than 11.1's** (8.3.8, 8.3.9, 11.1 Slip type). It has no `signer` field and no `AssetCaps[]`. The test vectors cover both types; only the deployed one is checked against the contract.
3. **Signatures** (8.2, 8.4.1). Slips and buyer signatures take only a 65-byte ECDSA signature, so a contract account cannot sign a slip or a buyer message. The buyer path also accepts a high-`s` signature.
4. **Asset admission** (11.1 Asset). `initialize` refuses only the zero address. It does not refuse the ERC-7528 native-coin address or an address with no code.

Two more findings need a spec reading:

5. **A child vault may grant to the top principal** (6.2.4) [inferred]. `_grant` refuses a controller that holds the vault's own root. In a child vault the top principal holds no grant, so nothing refuses it.
6. **A child vault fills its own child** (6.6.5). The code lets a child vault fill a grandchild with `fundChild`. Rule 1 lists fills as a route. But 6.6.5 says a child sends money only back to its parent, and the second-review text (crow-spec PR 23) lists only a charge, a fee or a return. One of the two needs to change.

## 3. Seed rules

Each seed rule is met through the sections that follow; this table names where.

| Rule | Enforced by | Status |
| --- | --- | --- |
| 3.1 Money leaves only by its routes | `withdraw` (CrestVault.sol:129), `charge` approval (:292-312), `fundChild` (:233), `returnToParent` (:258), `collectFee` (:338). No other function transfers the token | Enforced |
| 3.2 A grant never widens its parent | `charge` walks every grant of the path (:286-288 into `_chargeOne` :500) and the ancestor path (:290 into `_walk` :530) | Enforced for one asset |
| 3.3 No one widens, resumes or reopens their own grant | `setCaps` needs `_above` (:183); resume needs `_above` (:197); no function clears `closed` | Enforced |
| 3.4 A stop by authority always lands | `setPaused`, `close` and `setCaps` check only the caller's authority (:183, :197, :206) | Enforced |
| 3.5 Checks and money move in one atomic step | `charge` reverts the whole call on any refusal; the approval is transient (:309-312) | Enforced |
| 3.6 Every signed grant is bound and used once | 8.3 rows below | Enforced, but the signer is not signed (8.3.8) |
| 3.7 A signature counts only for its signer | 8.4.2 row below | Enforced in effect: the recovered key is the signer |
| 3.8 Root powers belong to the principal, by transaction | `_requireTopPrincipal` (:495-498) | Enforced; no `addAsset` exists |
| 3.9 No admin | No owner or role in `CrestVault` or `CrestFactory`; minimal clones (CrestFactory.sol:28, :41) | Enforced |
| 3.10 Committed money is out of the vault's reach | The only call into a venue is `reclaim` (:328-335) | Enforced |
| 3.11 Money is exact | `uint128` amounts (:620-623), integer fee (:555) | Enforced |

## 4. Primitives

Section 4 names what a platform provides; 11.1 maps them for the EVM. See the 11.1 table.

## 5. The vault and its principal

| Rule | Enforced by | Status |
| --- | --- | --- |
| 5.1 One or more assets, one principal | `token` set once in `initialize` (:72-75) | Gap: one asset only; no set, no `addAsset` |
| 5.1 Refuse an asset the binding does not admit | `initialize` refuses the zero address (:74) | Gap: ERC-7528 address and codeless addresses are accepted |
| 5.2 Creation in one step, never twice, creator gets no role | `CrestFactory.create` clones and initializes in one call (CrestFactory.sol:28-29); `AlreadyInitialized` (:73); the implementation is locked by `principal = address(1)` (:66); root goes to the principal with no limits (:76-90) | Enforced |
| 5.3 Handover | `proposePrincipal` (:96-100), `acceptPrincipal` (:103-119): a grant the new principal held closes (:108-111), the previous principal is retired (:113-114) | Enforced |
| 5.4 Root powers by the top principal only | `withdraw` (:129), `setModule` (:122), `proposePrincipal` (:96), `setCaps`/`setPaused` on the root need `_above`, which only the top principal has for the root (:458-465) | Enforced; gap: `withdraw` moves only `token` |
| 5.5 No signature for root powers | Every root power reads `msg.sender` | Enforced |
| 5.6 No reach into a venue | `reclaim` calls the escrow's payer-only reclaim (:328-335); nothing else calls a venue | Enforced |
| 5.7 A public record | Every state change emits an event (ICrestVault.sol:132-153); `test/Events.t.sol`. Each event either names the account (`by`) or comes from a call only one role can make, such as `Withdrawn` (principal) or `CommitmentEnded` (module) | Enforced |

## 6. Grants

| Rule | Enforced by | Status |
| --- | --- | --- |
| 6.1 Caps name each asset | `Caps` has no asset field (ICrestVault.sol:84-93) | Gap: single asset |
| 6.1 Largest value means no limit | Plain `>` comparisons against the cap (:505-513) | Enforced |
| 6.1 Refuse only malformed caps (period 0) | `_requireValid` (:616-618) | Enforced |
| 6.1 Grant identifier unique, never reused | `keccak256(parent, controller, salt)` (:440); a closed grant keeps its controller, so the ID stays taken (:442) | Enforced |
| 6.1 One open grant per account; only authority strictly above re-grants | `_grant` (:441-447) | Enforced |
| 6.2.1 Authority over a parent grants | `authorityOver` (:435) | Enforced |
| 6.2.2 Refused under a closed, paused, expired or non-delegating path, except the top principal | `_requireDelegable` (:436) walks the path and the ancestor path (:530-544); top principal needs an open parent (:437) | Enforced |
| 6.2.3 No cap comparison at grant time | `_grant` compares no caps | Enforced |
| 6.2.4 No grant to the top principal | `held == ROOT` refused (:442) | Enforced in a top vault; gap in a child vault [inferred] |
| 6.3 Delegation switch | `_grant` (:436), `createChild` (:223), `fundChild` (:237); slips go through `_grant` (:165) | Enforced |
| 6.4.1 Caps change only from strictly above | `setCaps` (:183) | Enforced |
| 6.4.2 A new period gives no fresh window | `setCaps` clamps `windowEnd` (:187-188); `_chargeOne` counts `inPeriod` while `windowEnd` is after the window start (:510-511) | Enforced |
| 6.4.3 Pause by self or above; resume from above | `setPaused` (:197) | Enforced |
| 6.4.4 Close by self or above; permanent; root close frees nothing | `close` (:203-213); the root is not freed (:208) | Enforced |
| 6.4.5 Stops land | No state check on the target in `setPaused`, `close`, `setCaps` | Enforced |
| 6.5.1 Every list on the path is asked | `_chargeOne` (:506) and `_walk` (:537) | Enforced |
| 6.5.2 Read-only, fixed budget, exact yes only | `_listAllows` (:602-610) | Enforced |
| 6.5.3 Refuse a charge that cannot give the list its budget | `ListGasTooLow` (:603) | Enforced |
| 6.5.4 A slip fixes the list's identity | `list` is a caps field signed in the slip | Enforced |
| 6.5.5 Default list entries only from strictly above | `CrestAllowList.set` (CrestAllowList.sol:14) | Enforced |
| 6.6.1 Child creation | `createChild` (:218-230); root creates none (:219) | Enforced; also requires unpaused, which PR 23 adds to the spec |
| 6.6.2 Fill and return by authority over the creating grant | `fundChild` (:236-237), `takeBackFromChild` (:252) | Enforced |
| 6.6.3 A fill counts period and total on the path | `fundChild` calls `_chargeOne` with `payment = false` (:241-243) | Enforced for one asset |
| 6.6.4 Child charges check the ancestor path | `checkPath` into the parent (:290, :542) | Enforced |
| 6.6.5 A child sends money only to its parent | `returnToParent` pays only `parent` (:265); `withdraw` is top-only (:496) | Enforced, but `fundChild` lets a child fill a grandchild (finding 6) |
| 6.6.6 Child uses the top vault's modules; no handover, asset or withdrawal | `payeeOf` (:408-410), `NotTopVault` (:496, :104) | Enforced |

## 7. The charge

| Rule | Enforced by | Revert | Status |
| --- | --- | --- | --- |
| 7.1 Inputs | `charge(controller, amount, counterparty, commitment, validBefore, nonce)` (:271-278) | | Gap: no asset input |
| 7.2 Module | :279-280 | `ModuleNotEnabled()` | Enforced |
| 7.2 Standing | :281-282 | `NoGrant()` (also for a closed grant, whose key is freed at :208-211) | Enforced |
| 7.2 Asset | | | Gap: single asset; nothing to check |
| 7.2 Commitment | :283 | `CommitmentOpen()` | Enforced |
| 7.2 Amount | :284 (`_amount` :620-623); with a fee :554-556 | `AmountTooLarge()`; with a fee, `OverPerSpend(leaf)` | Enforced; the fee overflow reuses `OverPerSpend` |
| 7.2 State | `_requireState` (:518-522) per grant; ancestors via `_walk` (:534) | `GrantClosed(id)`, `Paused(id)`, `Expired(id)` | Enforced |
| 7.2 Per payment | :505; ancestors :536 | `OverPerSpend(id)` | Enforced |
| 7.2 List | :506; ancestors :537 | `CounterpartyNotAllowed(id)`, `ListGasTooLow()` | Enforced |
| 7.2 Open | :507 (this vault only) | `TooManyOpen(id)` | Enforced |
| 7.2 Period | :510-512 (this vault only) | `OverPerPeriod(id)` | Enforced |
| 7.2 Total | :513 (this vault only) | `OverLifetime(id)` | Enforced |
| 7.2 Pending | `_withFee` into `_requireNoPendingApproval` (:557, :572-595) | `ApprovalPending()` | Enforced |
| 7.2 Fee cover | `_owe` into `_requireAboveFee` (:291, :562-568, :547-551) | `BalanceBelowFee()` | Enforced, except when the fee rounds to 0 and nothing is owed: `_requireAboveFee` returns early (:549-550), the charge lands, and the token pull fails instead [inferred] |
| 7.3.1 Count on every grant of the path | `_chargeOne` (:508, :514-515) | | Enforced |
| 7.3.2 Record the commitment | :289 | | Enforced; no asset recorded |
| 7.3.3 Authorize exactly one payment | ERC-3009 digest (:292-308) stored in transient storage (:309-312) | | Enforced |
| 7.3.4 Event | `Charged` (:313) | | Enforced |
| 7.3 Answer yes only for that payment | `isValidSignature` for the token (:348-355) | | Enforced |
| 7.4.1 Only the opening module ends it, once | `endCommitment` (:319-320) | `NotOpen()` | Enforced |
| 7.4.2 Free one open slot per level | :321-323 | | Enforced |
| 7.4.3 Spend stays counted | `endCommitment` touches only `open` | | Enforced |
| 7.5.1 Rate and recipient fixed at creation | Immutables `FEE_BPS`, `FEE_SWEEPER` (:42-43, :62-65); every clone of a factory runs one implementation (CrestFactory.sol:18) | | Enforced |
| 7.5.2 Fee is the floor, counts against limits | :555; the charged total goes through `_chargeOne` (:285-288) | | Enforced |
| 7.5.3 No fee on deposits, withdrawals, fills, returns | Only `charge` calls `_owe` | | Enforced |
| 7.5.4 No move below the fee owed; pay only the recipient | `_requireAboveFee` in `withdraw` (:132), `fundChild` (:239), `returnToParent` (:263); `collectFee` pays `FEE_SWEEPER` (:343) | `BalanceBelowFee()` | Enforced |

## 8. Approvals

| Rule | Enforced by | Status |
| --- | --- | --- |
| 8.1 Only slips and buyer messages by signature | All other functions read `msg.sender` | Enforced |
| 8.2.1 Canonical key signature | 65 bytes, `s <= n/2` (:150), recovery (:162) | Enforced for slips. Gap for buyer signatures: `_signedAsBuyer` checks the length (:471) and calls solady's `tryRecover` (:474), which does not check malleability, so a high-`s` signature is a yes (C14) |
| 8.2.2 Program-account authorization | | Gap: no ERC-1271 path for slips or buyer signatures |
| 8.3.1 Domain | EIP-712 `Crest`/`1`, chain ID, the vault (:454-456, solady `EIP712`) | Enforced |
| 8.3.2 Checked as a grant by the signer | `_grant(signer, …)` (:165) | Enforced |
| 8.3.3 Anyone submits | `grantBySig` has no caller check | Enforced |
| 8.3.4 Once | Grant ID from parent, controller, salt (:440), stays taken (:442) | Enforced |
| 8.3.5 Deadline | :149 (`now > deadline` refused; the deadline instant itself lands) | Enforced |
| 8.3.6 Fresh controller only | :164; `_retired` set on close (:210) and for a previous principal (:114) | Enforced |
| 8.3.7 Cancel | `cancelSignedGrant` (:169-178), no state check on the parent | Enforced |
| 8.3.8 The signer is signed | | Gap: the deployed type has no `signer` field |
| 8.3.9 Assets are signed | | Gap: single asset; the type has no `AssetCaps[]` |
| 8.4.1 Program-account signers accepted | | Gap (see 8.2.2) |
| 8.4.2 A key's signature counts only for that key | The recovered key is the only signer considered (:474-479) | Enforced in effect; the buyer signature names no signer |
| 8.4.3 Check standing before asking a program | | Not applicable: no program is asked |
| 8.4.4 Onboarding admits only self-binding program accounts | | Off chain: binds the onboarding service; moot while the vault accepts no program-account signer |
| 8.4.5 Relays simulate | | Off chain: relays |
| 8.5.1 Buyer signature names module, message, signer, signature | `abi.decode(signature, (address, bytes, bytes))` (:470) | Gap: the deployed encoding has no signer field (11.1 asks for `abi.encode(module, message, signer, signature)`) |
| 8.5.2 Module enabled and rebuilds the message | :471-473; `HoldbackModule.buyerMessage` (HoldbackModule.sol:87) | Enforced; no asset rebuilt |
| 8.5.3 Yes only for live authority or a passing unpaid deal | :476-484 (`signsFor` :382, `checkPath` :372) | Enforced, except 8.2.1 (a high `s` passes) |
| 8.5.4 A yes moves no money | `isValidSignature` is a view (:347) | Enforced |
| 8.5.5 A stop silences the grant and everyone below | `signsFor` and `signsAbove` (:382-394) | Enforced |
| 8.6 Approval surface | | Off chain: the approval surfaces (vault client and the Slack app); not mapped here |

## 9. Venue modules

| Rule | Enforced by | Status |
| --- | --- | --- |
| 9.1 Only the top principal enables, pinning a payee | `setModule` (:122-126); a disabled module has payee 0 (:280) | Enforced |
| 9.2 Charges pay only the payee | The ERC-3009 digest names `payee` (:300) | Enforced |
| 9.3 Module duties | `HoldbackModule.agreeAndFund` (HoldbackModule.sol:34-55), `close` (:58-65), `counterpartyOf` (:68-74) | Enforced by the module, which the principal chooses to trust (9.5) |
| 9.4 Refuse a deal whose buyer is not the vault | `VAULT_IS_BUYER` (HoldbackModule.sol:45) | Optional per deployment, as the SHOULD allows |
| 9.5 Trust | | Off chain: the principal's choice |

## 10. No admin keys and invariants

| Rule | Enforced by | Status |
| --- | --- | --- |
| 10.1.1-4 No owner, upgrade, pause by others, deployer role | No such state or function; minimal clones; no `delegatecall` or `selfdestruct` in `src/` | Enforced |
| 10.1.5 Fee fixed | Immutables (:42-43) | Enforced |
| 10.1.6 No signature moves money outside a charge | `isValidSignature` answers the token only for a charge's digest (:348-355) | Enforced |
| 10.1.7 Nothing reaches venue money | 5.6 row | Enforced |
| 10.1.8 No floating point | Solidity has none | Enforced |
| 10.2 I1-I3, I5, I7 | Named invariants in `test/invariant/SystemInvariants.t.sol` (conservation, routes, every level counts, closed is forever), `TreeInvariants.t.sol` and `HoldbackInvariants.t.sol` | Fuzzed |
| 10.2 I4, I6, I8 | No named invariant; unit and attack tests in `test/DelegationSwitch.t.sol`, `test/SignedGrant.t.sol`, `test/redteam/SignedGrant.t.sol` and `test/Hierarchy.t.sol`; `invariant_noRefusedCallLanded` may cover them through the handler's model [inferred] | Tested, not fuzzed by name |
| 10.2 I9 | | Not applicable to one asset |

## 11.1 The EVM binding

| Primitive | Enforced by | Status |
| --- | --- | --- |
| Account | 20-byte `address` throughout | Enforced |
| Key signature | :150, :162; buyer path :474 | Enforced for slips; buyer path accepts a high `s` (8.2.1) |
| Program-account authorization | | Gap (8.2.2) |
| Typed signature and domain | :454-456 | Enforced |
| Slip type | `SIGNED_GRANT_TYPEHASH` (:26-28) | Gap: the deployed type differs from 11.1 |
| Grant identifier, root 1 | :440, `ROOT = 1` (:20) | Enforced |
| Payment authorization | `RECEIVE_WITH_AUTHORIZATION_TYPEHASH` (:21-22), digest with `validAfter` 0 (:292-308), answer to the token only (:348) | Enforced |
| Transaction scope | `_approvalSlot(digest)` in transient storage (:487-489, :309-312) | Enforced |
| Read-only call with a budget | `LIST_GAS = 30_000` (:30), `_listAllows` (:602-610) | Enforced |
| Clock and widths | `block.timestamp`; `Caps` widths (ICrestVault.sol:84-93) | Enforced |
| The vault's buyer signature | :470 | Gap (8.5.1) |
| Immutability | ERC-1167 clones (CrestFactory.sol:28, :41) | Enforced |
| Asset | :74 | Gap: native-coin and codeless addresses accepted |
| Holdback counterparty | `counterpartyOf` (HoldbackModule.sol:68-74) | Enforced for v0.10003; PR 23 adds fee recipients |

## Test vectors

`test/vectors/evm.json` holds the vectors; `test/Vectors.t.sol` replays them on every `forge test`. `test/vectors/generate.mjs` writes the file with viem 2.57.13 (`node generate.mjs > evm.json`, with `viem` resolvable from the script's folder), so the Solidity test checks every hash and signature with a second, independent encoder.

**What a second implementation must match.** The result (`ok` or `revert`), the `check` that refuses, and the counters after a charge. The revert data and error names are Crow's ABI; an implementation with its own errors matches the check, not the bytes. Crow's order of checks decides which error a charge that breaks two rules gets; each vector breaks one rule only.

### Slips (`slips`)

- `domain`: the EIP-712 domain every slip vector uses. `verifyingContract` is a fixed address; the test places a vault there.
- `deployed`: the slip type Crow's `CrestVault` checks today. It gives the type string, one message, the caps hash, struct hash, domain separator, digest and grant ID, then cases. Each case has a signature, a submission time and the expected result: `ok` with the grant ID, or `revert` with the exact revert data. The test lands each case on the contract.
- `spec`: the slip type of vault.md 11.1, with `AssetCaps[]` and `signer`. Five cases: one asset, two ascending, two descending, a duplicate, and none. Each gives the caps hash, struct hash, digest and signature, and what a conforming vault does (`land` or `refuse`, with the rule). The contract does not implement this type, so the test checks the hashes against an encoder written from the spec text, and checks each signature recovers the signer.

### Charges (`charges`)

`world` fixes the chain, the clock (`now`), the principal and the agent (keys included), and the agent's grant ID under the root. The module is the caller of every charge and its own pinned payee; it takes each payment with ERC-3009 `receiveWithAuthorization`, using the charge's `nonce` and `validBefore`. Each charge vector then states:

- `feeBps` and `balance`: the vault's fee rate and its token balance.
- `moduleEnabled`: false means the module was enabled, then disabled.
- `rootCaps`, `agentCaps`: every cap in base units; `expiresAt` is absolute. `list` names a list's behaviour: `none` (no list), `yes` (answers the selector), `no` (answers 0), `revert`, `noCode` (an address with no code), `longAnswer` (the selector in a 64-byte answer) or `burn` (spends all its gas).
- `rootState`, `agentState`: `open`, `paused` or `closed`, applied by the principal after granting.
- `before`: earlier charges by the agent in the same transaction, in order. Each has the amount, counterparty, commitment, ERC-3009 `nonce` and `validBefore`, whether the payee then takes the payment (`pull`), whether the module ends the commitment (`end`), and seconds to advance the clock afterwards (`warpAfter`).
- `charge`: the charge under test. `caller` is the enabled module or a stranger; `controller` is the agent or a stranger. `gas`, when not 0, is the gas sent with the call (EVM-specific: with this build `ListGasTooLow` fires from 30,000 to 40,000 gas).
- `expect`: `ok` with every counter of the agent and root grants and the fee owed afterwards, or `revert` with the error and its exact revert data. A refused charge must leave every counter as it was.

`check`, `rule` and `conformance` name the row of 7.2, the spec rule and the section 12 test each vector covers. The vector "controller's grant is closed" is a `Standing` refusal in Crow, which frees the key when a grant closes (:208-211); another implementation may refuse it under State.

**Not covered yet:** child-vault charges (`test/ChildVault.t.sol` covers them), a root `maxOpen`, the `ReceiveWithAuthorization` digest the vault approves, the buyer-signature encoding, and the slip refusals for a replay (`GrantExists`), a key that is not fresh (`KeyNotFresh`) and another vault. 11.1 asks a binding to publish vectors for all its typed messages and signatures, so these are next.
