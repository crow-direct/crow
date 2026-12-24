# Events

This page lists every event the contracts in `contracts/src` emit: the 15 of the phase-one rules contract and, on `main`, the 2 of the standing seller's contract. The beacon emits none. For each event it gives the fields, the functions that emit it, who reads it, what a reader lacks and what it reveals in public. Rafa's rule is that events are never removed, with one exception: a feature he cut takes its events with it (ADR-0031 §10). Each gap below is a requirement for the settlement spec (T-245), not a change made here.

Not in phase one (and SimChain no longer emits the appeal and bond events either; crow-spec ADR-0072, D133): the vault's `BondDeposited`, `BondWithdrawn`, `BondEncumbered`, `BondReleased`, `AppealBondHeld`, `AppealBondPaid` and `BondSlashed`; the appeal events `AppealFiled` and `AppealClosed`; and `Paid`, the event for a third-party payout. One event is new: `SettlementAddresses` (ADR-0033). The 14 kept events keep their signatures, and `Defaulted.from` carries the `Stage` enum, which lost `Expired`. `Expired` was the last value (8), so values 0 to 7 mean the same stage on both deployments, and 8 no longer occurs [measured: T-499 compared the enums at the tag and in `contracts/test/differential/old/`, 2026-11-17]. Since 2026-11-13 the phase-one contracts are the ones deployed on Sepolia (`contracts/deployments/sepolia.json`); the 2026-11-04 contracts (domain 0.7) still emit the old set for the deals opened on them.

Labels: **measured** (read from the named file at the frozen commit, or produced by the named command), **documented** (stated in the doc cited), **inferred** (concluded from reading), **unknown** (not in this repository). The frozen commit is the annotated tag `contracts-phase-one-1`, whose `contracts/src` equals the deployment record's `commit` ([`scope.md`](scope.md)). Contract code is cited by function name in `HoldbackRules.sol` at that commit. The event list comes from `git grep -n "event " contracts-phase-one-1 -- contracts/src`: the 15 events in the table below, all declared in `IHoldbackRules.sol`, and none in the beacon [measured at the tag, 2026-11-13]. On `main` at `e562f1c4` the list is 17: `git grep -n "^    event " e562f1c4 -- contracts/src` finds the same 15 names in `IHoldbackRules.sol`, a file `main` has not changed since the fixed build (the tag `contracts-phase-one-2`), and 2 in `IHoldbackStandingSeller.sol`, a file the tags do not have [measured, 2026-12-22]. `S:` is a line of `HoldbackStandingSeller.sol` at `e562f1c4`.

## Who reads the events

| Consumer | What it reads | Where |
| --- | --- | --- |
| The operators' EVM adapter (`packages/settlement/evm`), which `apps/operator` and `apps/demo-cloud` run | The rules contract's logs only: one `eth_getLogs` over the rules address, optionally filtered by commitment ID in `topics[1]`. It maps each log, per call, to a settlement event type; logs from CPP and the token map to nothing | `sync.ts`; the mapping `LOG_TYPES` in `evm-settlement.ts` [measured] |
| The same adapter, checking its own relays | `Decided`'s fields against the decision it sent; `JobCompleted`'s evaluator for an early accept; `PaymentReleased` for a mutual settlement; `JobSubmitted`'s hash for a delivery; `KeyReleased` to serve the buyer's key for a deal the operators fell behind on | `evm-settlement.ts` [measured] |
| The same adapter, following timeouts | `FallbackTriggered`, `Defaulted`, `JobExpired` and `Refunded` from the logs alone, whatever sent them (T-218, T-231) | `evm-settlement.ts`, the set `TIMEOUTS` and the sync's timeout branch [measured] |
| Bond state for the API | None: phase one has no bond vault. The adapter reports each adjudicator's pool with no bond | `evm-settlement.ts` [measured] |
| The end-to-end driver (`examples/e2e-chain.ts`) | Every log of a scenario's transactions, decoded against all ABIs, compared by the `examples/e2e-scenarios*.ts` checks | `e2e-chain.ts` [measured] |
| The signed record | The operators' hash-chained settlement log and signed receipts are built from the adapter's settlement events, so an event the adapter does not map is not in the record | `docs/architecture.md`, "Events, receipts, audit" [documented]; the consequence [inferred] |
| Readers of a seller contract's state (on `main`) | Not its two events. The operators ask the seller contract's `isValidSignature`, whose answer already follows `revoked` and `retired`; the seller's reference tells a seller to confirm a revocation by calling the getter `revoked(bytes32)` | `docs/neutrality.md`, residual 13, and `site/ref/standing.txt`, "Revoke" [documented]. `git grep -n -w -e Revoked -e Retired e562f1c4 -- apps packages examples site ':!*.test.ts'` prints nothing, so no code there reads either event [measured, 2026-12-22] |
| Crow Control | Not in this repository | [unknown] |
| Auditors | Any log, from any node. Bond backers are not in phase one (ADR-0014) | [inferred] |

No other code in `apps/`, `packages/`, `examples/` or `site/` reads chain logs: `git grep -ln "getLogs\|eth_getLogs\|decodeEventLog\|parseEventLogs"` over those paths, tests and `dist` excluded, finds only `evm-settlement.ts`, `sync.ts` and `e2e-chain.ts` [measured on the lane, 2026-11-12]. On `main` at `e562f1c4` the same search finds nine more files: six release and check scripts under `apps/demo-cloud/scripts/`, `owner.ts` and `vault-buy.mjs.txt` under `apps/test-ramp/src/`, and `examples/evidence.ts` [measured, 2026-12-22]. This page has not read what those nine consume; none names `Revoked` or `Retired`.

## The rules contract's events

Indexed fields are marked *(i)*. The first indexed field of every rules event is the commitment ID, which is how the sync filters by deal.

The first eight are shaped after the draft ERC-8183 (job ID = commitment ID, client = buyer, provider = seller, evaluator = primary adjudicator). `PaymentReleased` and `Refunded` are not in that draft, and its `ProviderSet` and `BudgetSet` are never emitted (review I-10) [documented]. `client` and `provider` name the parties, which sign. The tokens move to and from the two money addresses that `SettlementAddresses` names. A reader takes the address that received tokens from that event or from the token's `Transfer` log, never from `PaymentReleased.provider` or `Refunded.client` (ADR-0033 §2).

| Event | Fields | Emitted by | Adapter maps it to | What it reveals in public |
| --- | --- | --- | --- | --- |
| `JobCreated` | `jobId` *(i)*, `client` *(i)*, `provider` *(i)*, `evaluator`, `expiredAt` (CPP's `authorizationExpiry`) | `agreeAndFund` | nothing | The buyer's, seller's and primary's signing addresses, and the hold's expiry. Indexed parties let anyone list an address's deals (residual 9) |
| `JobFunded` | `jobId` *(i)*, `client` *(i)*, `amount` (price + fee) | `agreeAndFund` | `hold.funded` | The held total |
| `SettlementAddresses` | `id` *(i)*, `buyerPaymentAddress` *(i)*, `sellerPayoutAddress` *(i)* | `agreeAndFund`, once per deal, after `JobFunded` | nothing (it is in the adapter's ABI only, `abis.json`) [measured] | The two money addresses. Indexed, they let anyone list the deals that pay or refund an address |
| `JobSubmitted` | `jobId` *(i)*, `provider` *(i)*, `deliverable` (the delivery's EIP-712 struct hash) | `_acceptDelivery`, from `deliver`, `decide` in `Held`, or `earlyAccept` in `Held` | `delivery.submitted` | That the seller delivered, and when; a hash, not the content |
| `JobCompleted` | `jobId` *(i)*, `evaluator` *(i)*, `reason` | `_settleDecision` on accept (evaluator = the decider, reason = the judgment record hash); `earlyAccept` (evaluator = the buyer, reason 0) | nothing | Who accepted |
| `JobRejected` | `jobId` *(i)*, `rejector` *(i)*, `reason` (the judgment record hash) | `_settleDecision` on reject | nothing | Who rejected |
| `JobExpired` | `jobId` *(i)* | `reclaim` | the sync reads it for `reclaim` | That the seller missed `deliverBy` |
| `PaymentReleased` | `jobId` *(i)*, `provider` *(i)*, `amount` | `_settleDecision` on accept (the price); `earlyAccept` (the price); `_payOut` (the seller's share, when above 0). The tokens go to the seller's payout address | `settlement.released` | The seller's payment |
| `Refunded` | `jobId` *(i)*, `client` *(i)*, `amount` | `_settleDecision` on reject (the price); `earlyAccept` (the fee, when above 0); `_payOut` (the buyer's share plus the fee, when above 0); `_refundAll` (price + fee). The tokens go to the buyer's payment address | `settlement.refunded` (from `decide`, `triggerDefault`); `settlement.reclaimed` (from `reclaim`) | The buyer's refund |
| `FeePaid` | `id` *(i)*, `adjudicator` *(i)*, `amount` | `_settleDecision` when the fee is above 0, on accept and on reject. `_payOut` emits none (I-2, fixed in T-334) | nothing | The decider's fee |
| `Decided` | `id` *(i)*, `adjudicator` *(i)*, `role`, `outcome`, `judgmentRecordHash`, `seed` | `decide`, every role and outcome, before the money moves | `judgment.decided` | The decider, its role, the outcome, the judgment record hash and the panel seed (for the primary, its revealed seed) |
| `KeyReleased` | `id` *(i)*, `recipient` *(i)*, `path` (`KEY_DECISION` 0, `KEY_EARLY_ACCEPT` 1, `KEY_MUTUAL` 2), `scheme`, `ciphertext` | `_releaseKey`, from `_settleDecision`, `earlyAccept` and `mutualSettle` | `key.released` | That the work was handed over, by which path, and the content key sealed to the buyer. Only the buyer's key opens it [inferred] |
| `FallbackTriggered` | `id` *(i)*, `beaconRound` (the round that seeds the fallback's panel: the first published after `judgeBy − 1 + BEACON_MARGIN`, `_fallbackRound`) | `triggerFallback` | `fallback.triggered` | That the primary missed `judgeBy`, and the round that fixes the fallback's seed |
| `Defaulted` | `id` *(i)*, `from` (the stage) | `triggerDefault`, before the refund | `default.triggered` | That the fallback or the appeal adjudicator missed its deadline |
| `MutuallySettled` | `id` *(i)*, `keyReleased` | `mutualSettle` | `commitment.settled` | That the parties settled, and whether the key went to the buyer. A late-work settlement shows as `keyReleased` true with a `KeyReleased` path 2, on a deal with no `JobSubmitted` |

**On the next contract version** the seller's cancel (ADR-0073) emits `Cancelled`: `commitmentId` *(i)* and `cancelHash`, the struct hash of the signed Cancel, then `Refunded` with price + fee. It reveals that the seller ended the deal before any delivery. The optional reason code is in the call's data and in no event: at most 32 bytes the seller chose, which a reader treats as untrusted data.

An unfunded offer's expiry has no event. The operators record `offer.expired` by their own clock, with no transaction (ADR-0031 §7; `contracts/test/unit/NoOfferExpiry.t.sol`, `test_jobExpired_isStillEmittedByReclaim`).

CPP's `AuthCaptureEscrow` emits its own events in the same transactions (`PaymentAuthorized`, `PaymentCaptured`, `PaymentVoided`, `PaymentReclaimed`, `PaymentRefunded`, `PaymentCharged`, `TokenStoreCreated`), keyed by the `PaymentInfo` hash, not the commitment ID [measured: `contracts/lib/commerce-payments/src/AuthCaptureEscrow.sol:78-105` at `6b0a5ef`]. CPP is out of scope; the adapter maps none of them.

## The seller contract's events

New on `main`: the tags do not have this contract ([`scope.md`](scope.md), "The standing seller"). Each seller contract emits these two events from its own address, one contract per seller key. Neither carries a commitment ID, so the sync's filter by deal does not reach them. The first indexed field of `Revoked` is a template's hash, not a deal.

| Event | Fields | Emitted by | Adapter maps it to | What it reveals in public |
| --- | --- | --- | --- | --- |
| `Revoked` | `templateHash` *(i)* | `revoke`, the first time for that hash; a repeat emits nothing (`S:100-106`). The caller is the key's address, or anyone who carries the key's signature of `Revoke(bytes32 templateHash)` under the seller contract's domain | nothing: the adapter reads the rules contract's logs only | That the seller behind this contract withdrew one template, and when. The hash alone: the event carries no term of the template |
| `Retired` | none | `retire`, the first time; a repeat emits nothing (`S:109-115`). The caller is the key's address, or anyone who carries the key's signature of `Retire()` under the same domain | nothing | That the seller ended every template of this contract for good, and when |

[measured: `IHoldbackStandingSeller.sol:163-167`; `contracts/test/unit/StandingSeller.t.sol`, `test_revoke_byKey_direct`, `test_revoke_relayedWithKeySignature_onceOnly` and `test_retire_byKey_relayed_andRefusedForOthers`, read and not run.]

**What an indexer may conclude from `Revoked(templateHash)` at a seller contract:**

- From that transaction on, the contract answers no to every take of the template with that hash, at any rules deployment, so no new take of it funds (`S:85`).

It may not conclude:

- that a take funded earlier changed. Its standing delivery is still approved, and it settles by its terms (`test_revokedTemplate_noNewTake_fundedDealStillDelivers`);
- that a template with that hash was ever signed or offered. `revoke` takes any 32 bytes the key names (`S:100-106`);
- that the seller stopped selling the same work. A template that differs in one field has another hash, and the key can still sign an offer for one buyer (`contracts/test/attack/StandingSeller.t.sol`, `test_attack_revokedTemplateVariant`);
- who sent it. Any account relays the key's signature, and a call from the key's address needs none ([`known-issues.md`](known-issues.md), STD-4);
- that a template with no `Revoked` is live. A template ends at its own `expiresAt` with no event, and the retirement ends it too. A revocation sent before the contract has code writes nothing and emits nothing, although its transaction succeeds [documented: `site/ref/standing.txt`, "Revoke"].

**What an indexer may conclude from `Retired()` at a seller contract:**

- From that transaction on, the contract answers no to every take of every template, and nothing sets the flag back (`S:85`, `S:109-115`; `test_attack_leakedKeyAfterRetire`).

It may not conclude:

- that the address stopped signing. The key path still approves whatever the key signs, an offer for one buyer included, and funded takes still get their standing delivery and settle (`test_retire_fundedDealsStillSettle`, `test_attack_leakedKeyAfterRetire`);
- that the key leaked. The seller's reference tells a seller to retire after a leak [documented: `site/ref/standing.txt`, "Revoke"], so the event is a reason to look, not proof [inferred].

**What has no event on a seller contract** [measured: `S:69-95`]: its deployment, a take, a standing delivery and a template's expiry. `isValidSignature` is a view and logs nothing. A take shows only in the rules contract's events, as a deal whose `JobCreated.provider` is the seller contract; its standing delivery shows as an ordinary `JobSubmitted`.

## Gaps, as requirements for the settlement spec (T-245)

Each is a reader's gap, not a fault in the contracts [inferred unless marked]. A fix adds a field or a new event; it never removes or renames one. The 0.7 contracts' gaps E-1, E-2 and E-8 described the vault's events; they are not in phase one.

| ID | Gap | Who is short | Requirement |
| --- | --- | --- | --- |
| E-3 | `Decided` omits the attempt, the delivery hash, the beacon round and the appeal ground hash. A reader takes them from calldata or `deliveryHashOf` | Auditors checking a decision against the delivery (ADR-0029) | The spec lists the decision fields the record must carry, and whether they come from the event or calldata |
| E-4 | No event carries the price and fee split, or the fallback and appeal adjudicators. The token is the deployment's `TOKEN()`. `JobFunded.amount` is price + fee; `JobCreated.evaluator` is the primary only | Indexers that read logs alone | The spec says which terms fields are read from calldata (the settlement view) and which must be in a log |
| E-5 | `Refunded.amount` means four things (the price, the fee, a share plus the fee, or price + fee), with no path field. After the payment address reclaimed on CPP, `_refundAll` returns before it emits `Refunded`; the money moved in CPP's `PaymentReclaimed`, to the payment address | The record, accounting | The spec defines each refund's meaning by call, and how the record shows a CPP reclaim |
| E-6 | Closed in phase one: only `reclaim` emits `JobExpired` | — | None |
| E-7 | No event carries the closing reason. A reader takes it from `dealOf` (`Deal.reason`, `Deal.decider`), or from the events of the call that closed the deal: `Decided`, `JobCompleted`, `MutuallySettled`, `Defaulted` or `JobExpired`. In phase one every closing event is final | Readers computing finality (`finalAt`, D20) | The spec maps each closing call to its reason |
| E-9 | An escalation emits only `Decided` with outcome 2. The `Escalated` stage and its start time are inferred from that | Readers deriving the appeal adjudicator's deadline | The spec maps outcome 2 to the escalation and its deadline to the block time |
| E-10 | Two ERC-8183-shaped names are not in the draft, and two draft events are never emitted (I-10) | ERC-8183 indexers | Settle the names against the final EIP text before an indexer relies on them |
| E-11 | `PaymentReleased.provider` and `Refunded.client` name the parties, not the addresses that received tokens | Indexers, accounting | The spec says a reader takes the receiving address from `SettlementAddresses` or the token's `Transfer` log (ADR-0033 §2) |
| E-12 | A late-work settlement has no event of its own. A reader recognises it as `MutuallySettled(keyReleased = true)` and `KeyReleased` path 2 on a deal with no `JobSubmitted`. In the next contracts a deal that had a cure has a `JobSubmitted` for the returned delivery, and `MutuallySettled` names no delivery, so the reader takes the delivery from the settlement's calldata | Readers of the record | The spec defines the pattern; no event gains a field |
| E-13 | No event marks a deal as a take of a standing offer, or names its template. A reader recognises a take by the code at `JobCreated.provider`, and finds the template in the seller-signature argument of the funding call's calldata (new on `main`) | Indexers that read logs alone; readers of the record | The spec says how the record shows a take and its template's hash |
| E-14 | `Revoked` and `Retired` come from a seller contract, not the rules contract, and the adapter maps neither. So neither is in the operators' settlement log or receipts (new on `main`) | Readers of the record; a buyer's client that caches a card | The spec says whether the record carries a revocation and a retirement, and from which address a reader takes them |

## What the events reveal together

The events publish the deal's skeleton: the parties' addresses and the two money addresses, the primary, the held total, the outcome, and each payout and fee. That is the public skeleton of residual 9, and anyone needs it to trigger timeouts [documented: `docs/neutrality.md`]. The deliverable, the terms' body and the judgment travel as hashes or ciphertext. On `main`, a take's funding call carries the whole template and the key's signature of it in its calldata, as hashes, addresses, amounts and offsets (`S:81-82`), so anyone who reads that call can take the same template until it ends [inferred: by design, a standing offer is a public deal]. `Revoked` and `Retired` add only when a seller withdrew a template or ended them all. `KeyReleased` puts the buyer's sealed key on chain; its safety rests on the buyer's key and the sealing scheme [inferred]. At the `private` and `judgment` levels the parties sign with per-deal keys, so the indexed signing addresses are per-deal, and funding can still link them (residual 11) [documented: ADR-0024; `docs/neutrality.md`].
