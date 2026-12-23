# Threat model

## Summary

A vault holds one token for a principal and pays for the principal's agents inside limits the principal set. The asset is the vault's balance, and after a payment the hold a venue keeps for it. The attacker this model takes most seriously is a hijacked agent key: it has a grant, it signs whatever it is told, and it wants money past its limits, outside a deal's terms, out of a hold, or at an address the principal did not allow.

Labels: **measured** (produced by the named command or test), **documented** (stated in the file cited), **inferred** (concluded from reading).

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
| Controller (agent) | The key of one grant | Pay through an enabled module within its path's limits; pause or close its own grant; when its path may delegate, grant sub-agents, land and cancel slips, create and fill child vaults; manage grants below it; sign for the vault on deals its grant paid while its path is live | Widen, resume or reopen its own grant; withdraw; enable a module; write its own grant's list | Nothing |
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
| A payment past a per-payment, period, lifetime or open limit, at any level | `_chargeOne` on every grant of the path; `checkPath` in every ancestor vault | V2; symbolic S1, S4 |
| A payment to an address no list allows | `_listAllows` on every grant that names a list, here and in ancestor vaults | V2; `redteam/ListRedTeam.t.sol` |
| Money out by a sixth route | Four `safeTransfer` call sites and one approval; no `approve`, no `transferFrom`, no `delegatecall` | V1; symbolic S2, S5 to S9, as far as they ran |
| An approval reused, widened or read by another vault | A transient slot per digest, under a tag; the digest names the vault, the payee, the amount, the deadline and the nonce | V8, V9; symbolic S2, S3 |
| A replayed or forged signed grant | EIP-712 domain of the clone; one ID per slip; a fresh key; low `s`; a deadline | V8; `SignedGrant.t.sol`, `redteam/SignedGrant.t.sol` |
| The vault signing for a deal it did not pay, or for a stopped agent | `_signedAsBuyer`: the paying module, `signsFor` the paying grant | V5, V8; `redteam/VaultBuyer.t.sol` |
| An agent escaping a stop | `setPaused`, `close` and `setCaps` need only the caller's authority; no function reopens a grant | V5, V12; `redteam/FrontRun.t.sol` |
| Reentrancy | Every external call during `charge`, `fundChild` and `isValidSignature` is a `STATICCALL` to a view function; state is written before each token transfer | V9 |
| Gas starvation turning a no into a yes | `ListGasTooLow`, with room for two cold addresses since the fix for VA-11; only the exact magic answer is a yes | V9; `redteam/ListGasDelegated.t.sol` |
| Taking or dodging the fee | `_requireAboveFee`, `_requireNoUnspentApproval`; the fee counts against every limit | V13; fuzz and the campaign at 1% |
| Taking a vault by creating it | A vault's address follows from its principal, its token and a salt; the creator gets no role; `initialize` runs once | V7 |
| Moving or shrinking a hold | The vault has no call into a venue but `reclaim` | V11; symbolic S10 |

## 6. What the contracts do not defend against

Each is a known limit with its bound in [`known-issues.md`](known-issues.md).

- **A grant with no merchant list pays any counterparty its agent's terms name**, the agent's own key included (K-17).
- **An agent that paid a deal decides that deal's early accept and its settlement by agreement**, within Holdback's rules: the money goes to the listed payout address or back to the vault (VA-8).
- **An agent with a grant can fund terms another agent of the same vault negotiated**, charged to its own grant (K-9).
- **A hostile or broken token, list or module** that the principal chose (K-11, K-13, K-21).
- **Off-chain parts.** The thin client, the operators and the runner are out of scope. A guard that exists only in them is not a limit.
- **A principal's own mistakes.** Wide limits, a wrong payee, a handover to a wrong key.

## Where this page did not look

It does not model Holdback's own actors beyond what the vault relies on (Holdback's `docs/audit/threat-model.md` does). It does not cover the thin client or key storage.
