# State model

## Summary

A vault stores six words about itself, a tree of grants with their counters, the commitments its modules opened, the payees its principal pinned, the keys it retired and the fee it owes. Within one transaction it also keeps, in transient storage, the payment digests it approved and the last payment's nonce. This page lists what is stored, the life of each record, every function that changes it, the combinations that must never occur, and every field a signature binds.

Labels: **measured** (produced by the named command or test), **documented** (stated in the file cited), **inferred** (concluded from reading). Where no label is given, the claim is inferred from `src/CrestVault.sol` at the tree in [`scope.md`](scope.md).

## 1. What is stored

**In the code of every clone (immutable, fixed by the factory):**

| Name | Meaning |
| --- | --- |
| `FEE_BPS` | The fee rate in basis points, 0 to 10,000 |
| `FEE_SWEEPER` | Where `collectFee` pays; may be 0 only at a rate of 0 |

**In storage:**

| Name | Set by | Changes after |
| --- | --- | --- |
| `principal` | `initialize` | `acceptPrincipal`, in a top vault only |
| `pendingPrincipal` | `proposePrincipal` | `acceptPrincipal` clears it |
| `token`, `factory`, `parent`, `parentGrant` | `initialize` | Never |
| `_grants[id]`: `parent`, `controller`, `paused`, `closed`, `caps`, `inPeriod`, `spent`, `windowEnd`, `open` | `initialize` (the root, ID 1), `grant`, `grantBySig`, `cancelSignedGrant` | `parent` and `controller` never, except the root's controller on a handover. The rest: section 3 |
| `grantOf[key]` | `initialize`, `grant`, `grantBySig`, `acceptPrincipal` | Deleted by `close` and for the previous principal; overwritten when a key is moved |
| `grantOfChild[child]` | `createChild` | Never |
| `_opens[commitment]`: `grant`, `amount`, `module` | `charge` | Deleted by `endCommitment` |
| `_payees[module]` | `setModule`, in a top vault only | `setModule` |
| `_retired[key]` | `close`, `acceptPrincipal` | Never cleared |
| `feeOwed` | `charge`, at a rate above 0 | Zeroed by `collectFee` |

**In transient storage, for one transaction:**

| Slot | Written by | Read by |
| --- | --- | --- |
| `keccak256(abi.encode(APPROVAL_TAG, digest))` holds 1 | `charge` | `isValidSignature`, when the token asks |
| `PENDING_SET_SLOT` holds 1, `PENDING_NONCE_SLOT` holds the last payment's nonce | `charge`, at a rate above 0 | `charge`, `withdraw`, `fundChild`, `returnToParent`, at a rate above 0 |

The factory stores `isVault[address]`. The default list stores `allowed[vault][grant][counterparty]`. The module and the sweeper store nothing.

## 2. The life of each record

```mermaid
stateDiagram-v2
  direction LR
  [*] --> Live: grant, grantBySig
  [*] --> Closed: cancelSignedGrant (a record with no limits)
  Live --> Paused: setPaused(true) by its controller or above
  Paused --> Live: setPaused(false) by above only
  Live --> Closed: close by its controller or above, or the key is moved or becomes principal
  Paused --> Closed: close
  Closed --> [*]
```

**A grant.** Expiry is not a stored state: a grant is expired while `caps.expiresAt` is not 0 and the clock has reached it, and authority above can move the expiry with `setCaps`. Closed is permanent: no function writes `closed` back to false. A grant pays only while it and every grant above it, in this vault and every ancestor vault, are open, unpaused and unexpired.

**A key.** A key holds at most one grant per vault (`grantOf`).

| From | Event | To |
| --- | --- | --- |
| Fresh | `grant` or `grantBySig` names it | Holds a grant |
| Holds a grant | Its grant is closed | Retired: no slip names it again; a transaction may grant it again |
| Holds a grant | Someone above that grant grants it again | Holds the new grant; the old one is closed and keeps its open commitments |
| Holds a grant, or fresh | It accepts a handover | Principal: holds the root; a grant it held is closed |
| Principal | Another key accepts a handover | Retired |

**A commitment.** `charge` opens it under the venue's ID, with the paying grant, the amount and the module. Only that module ends it, once. After it ends the vault forgets it, and the same ID can open again (RT-O2); Holdback funds one commitment ID once.

**The fee owed.** It rises by `floor(amount × FEE_BPS / 10,000)` at each charge and falls to 0 at `collectFee`. It never falls any other way: a refunded or reclaimed hold keeps its fee owed (K-12).

**An approval.** It exists from `charge` to the end of the transaction. The token spends its nonce at the pull, so the approval cannot pull twice.

**A vault.** The factory creates and initializes a clone in one transaction. A top vault's principal can change by a two-step handover. A child vault's principal, parent and parent grant never change.

## 3. Entry points and what each writes

| Function | Who may call | Writes |
| --- | --- | --- |
| `initialize` | Whoever calls first; the factory calls it in the creating transaction, and the implementation's `principal` is the placeholder address 1 | `principal`, `token`, `factory`, `parent`, `parentGrant`, the root grant, `grantOf[principal]` |
| `proposePrincipal` | Top principal | `pendingPrincipal` |
| `acceptPrincipal` | The proposed key, in a top vault | `principal`, `pendingPrincipal`, the root's `controller`, `grantOf` for both keys, `_retired[previous]`, `closed` on a grant the new principal held |
| `setModule` | Top principal | `_payees[module]` |
| `withdraw` | Top principal | Nothing; transfers the token |
| `grant` | The parent grant's controller or authority above it, while the path may delegate; the top principal needs only authority | A new grant; `grantOf[controller]`; `closed` on a grant the key held, when the caller is above it |
| `grantBySig` | Anyone, with the signer's signature; checked as `grant` for the signer | As `grant`, for a fresh key |
| `cancelSignedGrant` | Authority over the parent grant | A closed record at the slip's ID |
| `setCaps` | Authority strictly above the grant | `caps`; `windowEnd`, moved back to the end of the new current window when it lies beyond it |
| `setPaused` | Pause: the grant's controller or above. Resume: above only | `paused` |
| `close` | The grant's controller or above | `closed`; deletes `grantOf[controller]` and sets `_retired[controller]` when the key still holds this grant |
| `createChild` | The grant's controller or authority above it, while the path may delegate; never a top vault's root | `grantOfChild[child]`; the factory creates the child |
| `fundChild` | As `createChild` | `inPeriod`, `windowEnd`, `spent` on every grant of the path; transfers the token to the child |
| `takeBackFromChild` | Authority over the child's creating grant | Nothing here; the child transfers to this vault |
| `returnToParent` | In a child: its parent vault, its principal, or authority above its root | Nothing; transfers the token to the parent |
| `charge` | An enabled module | On every grant of the path: `open`, `inPeriod`, `windowEnd`, `spent`. `_opens[commitment]`, `feeOwed`, and the transient slots |
| `endCommitment` | The module that opened the commitment | Deletes `_opens[commitment]`; `open` falls by 1 on every grant of the path |
| `reclaim` | Anyone | Nothing; the escrow transfers to this vault |
| `collectFee` | Anyone | `feeOwed` to 0; transfers the token to the sweeper |

Every function not in this table is a view.

## 4. Combinations that must never occur

Each is checked by a campaign or a symbolic property in [`invariants.md`](invariants.md).

1. A grant whose `closed` was true is open again.
2. The root's controller differs from `principal`, or `grantOf[principal]` is not the root.
3. `grantOf[key]` names a grant whose controller is another key.
4. A grant's `open` differs from the number of open commitments at or below it in this vault.
5. A grant's `spent` differs from the sum of the charges, fees and fills that passed through it.
6. An open commitment names a module of 0, or a grant that does not exist.
7. At a rate of 0, `feeOwed` is not 0.
8. At a rate above 0, after a transaction ends, the balance is below `feeOwed` (within assumption A1, and except K-20's and K-21's case of a module that does not pull).
9. A child vault has a parent of 0, or a top vault has a parent.

Two combinations look illegal and are not:

- **`spent` above `lifetime`, or `inPeriod` above `perPeriod`.** Authority above can narrow a grant below what it has already spent. The grant then pays nothing more.
- **A closed record whose controller never held it.** `cancelSignedGrant` writes one (RT-O3).

## 5. The window

A period is the fixed window `floor(time / period)`. `inPeriod` counts the window that ends at `windowEnd`, and counts while that end is after the current window's start.

| Event | Effect on the window |
| --- | --- |
| A charge or a fill in the window the counter belongs to | `inPeriod` rises |
| A charge or a fill after that window ended | `inPeriod` restarts from the amount; `windowEnd` is the new window's end |
| `setCaps` with a shorter period | `windowEnd` moves back to the end of the new current window, so the old sum counts until then |
| `setCaps` with a longer period | `windowEnd` stays; the sum of the last short window paid in counts in the long window when that short window ended after the long window's start. Earlier short windows are not counted (K-2) |

`windowEnd` is 40 bits and wraps within one period of 2^40 seconds, the year 36,812 (V-I1).

## 6. The signed-field register

**What a key signs for the vault to act on.**

| Message | Domain | Fields bound | Not bound |
| --- | --- | --- | --- |
| `SignedGrant` (a slip), checked by `grantBySig` | Name `Crest`, version `1`, this chain, this vault | `parent`, `controller`, every field of `caps` (the list's address included), `salt`, `deadline`, the hash of `note` | The signer: it is recovered, and its authority is checked when the slip lands. The list's answers: a slip fixes the list's address only |
| A buyer message's inner signature, checked by `_signedAsBuyer` | The venue's own domain | The venue's digest, which the enabled module rebuilds from the message | The module field of the envelope `abi.encode(module, message, ecdsa)` (K-7) |

**What the vault itself approves.**

| Approval | Asked by | Fields bound |
| --- | --- | --- |
| ERC-3009 `ReceiveWithAuthorization` | The token | `from` this vault, `to` the module's pinned payee, `value` the charged amount, `validAfter` 0, `validBefore` and `nonce` from the module, under the token's own domain separator |
| The terms and the agreement, before funding | A venue or anyone | The deal names this vault as buyer and payer; the signing key's own grant passes `checkPath` for the amount with its fee and the counterparty. A dry run: it moves nothing |
| Any of the four buyer messages, for a deal this vault paid | A venue or anyone | The commitment is open here; the module named is the one that opened it; the signing key signs for the paying grant (`signsFor`) |

**What the Holdback module reads from the terms and what it leaves alone.** It charges `price + fee` for the counterparty `keccak256(abi.encode(sellerPayoutAddress, adjudicator, fallbackAdjudicator, appealAdjudicator))`, with `fundBy` as the approval's deadline and the escrow's payment-record hash as its nonce. It reads the seller's address only to refuse terms that name one party as both buyer and seller (`_beforeFunding`); the seller's address is not part of the counterparty key (VA-5). It does not read the deadlines other than `fundBy`, `fallbackBy` and `appealDecideSec`, or the acceptance criteria. A settlement by agreement names its own payouts, which the module rebuilds into the digest and does not judge (VA-8).

## Where this page did not look

It does not restate Holdback's state machine (`docs/audit/state-model.md` at the repository's root). It gives no storage slot numbers: the layout is `forge inspect CrestVault storageLayout`.
