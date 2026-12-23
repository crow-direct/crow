# Events

Every state change emits at least one event. Two emit two: a charge with a fee (`FeeOwed`, then `Charged`) and a key moved to a new grant (`Closed`, then `Granted`). A change a principal or a controller makes carries its `note`, as given, and who made it, with two exceptions: `Withdrawn` and `ModuleSet` name no caller, since only the top principal can make them. This page lists each event, where it is emitted, and what a reader of the log can and cannot rebuild from it.

Labels: **measured** (produced by the named command or test), **documented** (stated in the file cited), **inferred** (concluded from reading). Where no label is given, the row is inferred from `src/` at the tree in [`scope.md`](scope.md).

## Who reads the events

- **The thin client** (`client/`, out of scope) decodes `VaultCreated`, `Granted` and `ChildCreated` from the receipts of its own setup transactions [measured: `grep` over `client/`]. It decides nothing on chain.
- **A principal's own tools** rebuild a vault's tree and its spend.
- **No contract reads an event.** Nothing on chain depends on a log.

## The vault's events

| Event | Emitted by | Indexed | Carries |
| --- | --- | --- | --- |
| `Initialized` | `initialize` | `principal`, `token`, `parent` | `parentGrant` |
| `PrincipalProposed` | `proposePrincipal` | `principal`, `proposed` | `note` |
| `PrincipalChanged` | `acceptPrincipal` | `previous`, `principal` | `note` |
| `ModuleSet` | `setModule` | `module`, `payee` | `note`. A payee of 0 is a switch-off |
| `Withdrawn` | `withdraw` | `to` | `amount`, `note` |
| `Granted` | `initialize` (the root, with `by` the factory), `grant`, `grantBySig` | `id`, `parent`, `controller` | `caps`, `by`, `note`. For a slip, `by` is its signer, not its submitter |
| `CapsSet` | `setCaps` | `id`, `by` | `previous`, `caps`, `note` |
| `PausedSet` | `setPaused` | `id`, `by` | `paused`, `note` |
| `Closed` | `close`; `cancelSignedGrant`; `grant` and `grantBySig` when a key is moved; `acceptPrincipal` for a grant the new principal held | `id`, `by` | `note` |
| `Charged` | `charge` | `grant`, `commitment`, `module` | `amount` without the fee, `counterparty` |
| `CommitmentEnded` | `endCommitment` | `grant`, `commitment` | `amount` |
| `ChildCreated` | `createChild`, on first creation only | `child`, `grant`, `principal` | `by`, `note` |
| `ChildFunded` | `fundChild` | `child`, `grant`, `by` | `amount`, `note` |
| `ChildTakenBack` | `takeBackFromChild`, in the parent | `child`, `grant`, `by` | `amount`, `note` |
| `ReturnedToParent` | `returnToParent`, in the child | `parent`, `by` | `amount`, `note` |
| `Reclaimed` | `reclaim` | `module`, `escrow` | `amount`: the rise in the vault's balance across the escrow's call |
| `FeeOwed` | `charge`, when the fee is above 0 | `grant` | `fee` |
| `FeeCollected` | `collectFee`, when something is owed | `sweeper`, `by` | `amount` |

## The other contracts' events

| Event | Emitted by | Carries |
| --- | --- | --- |
| `VaultCreated` | `CrestFactory.create`, on first creation only | `vault`, `principal`, `token`, `salt` |
| `ChildVaultCreated` | `CrestFactory.createChild`, on first creation only | `child`, `parent`, `principal`, `parentGrant` |
| `Swept` | `CrestFeeSweeper.sweep` | `vault`, `token`, `by`, and `amount`: what this call collected from the vault, not what it forwarded |
| `Allowed` | `CrestAllowList.set` | `vault`, `grant`, `counterparty`, `allowed`, `by`, `note` |

The Holdback module emits nothing. A funding shows as the vault's `Charged` and the rules contract's own events.

## What a reader should know

1. **`Closed` has four sources.** A closed record written by `cancelSignedGrant` emits `Closed` with no `Granted` before it (RT-O3). An indexer must accept a `Closed` for an ID it has never seen.
2. **A moved key emits `Closed` then `Granted`**, both carrying the new grant's note.
3. **`Charged.amount` leaves out the fee.** The fee is in `FeeOwed`, emitted just before it in the same call. The counters rise by both.
4. **A charge is not a pull.** `Charged` says the vault approved a payment. The token's own `Transfer` says it left. The Holdback module does both in one call. A module that charges and does not pull leaves a `Charged` with no transfer (K-21).
5. **A token transfer straight to a vault emits nothing here.** A deposit, a refund from a hold and a child's return all raise the balance; only the last has a vault event, in the child.
6. **`Reclaimed.amount` is a balance difference.** It is what arrived during the escrow's call.
7. **A take-back emits twice:** `ChildTakenBack` in the parent and `ReturnedToParent` in the child, with `by` the parent vault.
8. **`Swept` can name a vault that is none.** `CrestFeeSweeper.sweep` takes any address as its vault and asks it for a token, so anyone can have the sweeper emit `Swept` for a contract of their own and a token of their own. Money in the sweeper still goes only to `DESTINATION`. A reader checks the vault against the factory's `isVault` before it counts a sweep.
9. **A note is public and untrusted.** It is carried byte for byte, hidden Unicode characters included (RT-O4). A tool that shows notes to a model must treat them as untrusted text.
10. **`createChild` for an existing child emits nothing** and returns its address.

## Gaps

[inferred]

- **No event when the period window restarts.** A reader rebuilds a grant's `inPeriod` from `Charged`, `FeeOwed`, `ChildFunded` and `CapsSet` with block times.
- **No event names the key that signed a buyer message.** `isValidSignature` is a view. The venue's own events show the message, not which of the vault's keys signed it.
- **`FeeCollected` does not say which payments it covers.** It pays everything owed.

## Tests

`test/Events.t.sol` (4 tests) asserts each event's fields for the main flows. `test/Selectors.t.sol` fixes the ABI. The mutants V117 and V118 of [`test-quality.md`](test-quality.md) remove two events.
