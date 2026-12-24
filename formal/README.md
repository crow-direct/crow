# Formal model of the commitment state machine (T-204, T-337, T-357, T-376, crow#982)

`Holdback.tla` is a TLA+ model of the commitment state machine in `packages/core/src/state.ts`, in
`guaranteed_on_decision` mode. TLC, the TLA+ model checker, checks it in two profiles:

- **Full:** what SimChain runs. It has a recorded offer expiry, agreeing and funding as two steps, and a default
  in two steps.
- **Phase one:** what `contracts/src/HoldbackRules.sol` runs (ADR-0031, ADR-0033).

Both profiles have the return for cure (ADR-0062) and the grace period after a reject (ADR-0048, D140), which the
next contracts (signing domain 0.9) add, and the seller's cancel (ADR-0073), which they add too. `Grace` names the deals whose terms set a grace period. Most configs check
one deal with it and one without. The deployed contracts (0.8) have none of the three.

Neither profile has a party appeal or an adjudicator bond, and in both the first decision is final (crow-spec
ADR-0072, D133). The model at `fbeb908976fdb51d1d7431f0de195e45331901c1` still has both, in the full profile.

For each profile it checks what `docs/neutrality.md` promises:

- **Liveness:** every funded commitment reaches a terminal state when anyone may trigger timeouts, even when a
  named actor halts.
- **Safety:** no step moves funds without a valid signature, decision or expired timeout; each escrow pays out at
  most once; and the money lands on the two addresses the terms name.

The model is a spec. The rules contract and SimChain are checked against it by reading (the mapping below). It is
not code that runs anywhere.

## Run it

```
formal/check.sh              # every config and every witness; exits 0 iff all meet expectations
formal/check.sh safety       # the safety configs of both profiles, and the reach witnesses (seconds)
formal/check.sh broken/      # every deliberately broken variant: each must still fail (seconds)
formal/check.sh live-        # the liveness configs of both profiles (tens of minutes: run it in the background)
formal/check.sh phase-one/   # everything of the phase-one profile, liveness included; full/ likewise
formal/check.sh reach/       # the reach witnesses alone
formal/check.sh key/         # which key a payment releases (seconds)
formal/check.sh standing     # the seller's standing-offer contract (StandingSeller.tla): about 4 minutes
```

The argument is a filter on the config's name. CI runs `safety` and `broken/` on every pull request, and
everything on a push to `main`.

The script needs Java 11 or later and `tla2tools.jar`. It downloads the pinned TLA+ tools release (sha256-checked)
into `formal/.tools/`. If no working `java` is on `PATH` or in `JAVA_HOME`, it also downloads a pinned Eclipse
Temurin JRE from its official GitHub release into the same directory. Nothing is installed system-wide, and
`formal/.tools/` is gitignored. TLC logs go to `reports/formal/`. The script prints distinct states, search depth
and wall time for each config.

## The two profiles

The constant `Profile` is `"full"` or `"phase_one"`, the same two names as core's `SettlementProfile`
(`packages/core/src/state.ts:188`). `P1` is true in the phase-one profile, and it gates every difference:

| | Full (SimChain) | Phase one (the contracts) |
| --- | --- | --- |
| An unfunded offer's expiry | the `Expire` step records it | no step; a lapsed offer can never fund (`LapsedOfferNeverFunds`) |
| Funding deadline | `fundBy`: agreeing and funding are two steps | `offerExpiresAt`: they are one call |
| Default | `TriggerDefault`, then `ApplyDefault`, which refunds the buyer | `TriggerDefault` refunds in the same step |
| A delivery carried by another message | no: the delivery is its own step | an early accept, or the primary's accept or cure, in `Held` lands the delivery it carries, before `deliverBy` |

Both profiles share the rest: the offer, the acceptance, the agreement, the delivery, the three kinds of
decision, the escalation, early accept after a delivery, the mutual settlement, the return for cure, the grace
period, the timeouts, the escrow's expiry and the two money addresses.

**Why a constant, and not a second file.** A copied specification drifts: a fix to a shared action would have to
land twice, and nothing would show when it did not. With the constant, each shared action is written once, a
search for `P1` lists every difference, and the invariant `PhaseOneCuts` states what the phase-one profile never
reaches. The reach witnesses (below) show the full profile still reaches all of it, so the gate removes what it
says and no more. Two alternatives were set aside. Choosing a different `Next` per config cannot express a
difference inside an action, such as a default that refunds in the same step. Two modules that extend a common base cannot remove
a step from the base's `Next`.

## What is modelled

| Element | In the model |
| --- | --- |
| Commitments | `C = {c1, c2}`. The two commitments share the same parties, addresses and adjudicators, so they share accounts. |
| Actors | buyer, seller, primary, fallback and appeal adjudicators, operator, beacon, the buyer's payment address when it is apart from the buyer, and "anyone", the permissionless trigger. |
| The two money addresses (ADR-0033) | `PayAddr` is the terms' `buyerPaymentAddress`: it funds the hold and receives every refund. `PayoutAddr` is `sellerPayoutAddress`: it receives every payment to the seller. The constant `Apart` names the parties whose money address differs from their signing address; for the others the two are one account. The payment address signs the funding and its own reclaim on the escrow, so it can halt like any actor. The payout address signs nothing. |
| Escrow states | Every `EscrowState.kind`, plus `None` for "not yet offered". On the contract `None`, `Offered`, `AcceptedByAdjudicator` and `Agreed` are all `Stage.None`: it stores nothing before funding. Phase one never reaches `Expired` or `Defaulted`. |
| Money | Abstract units in the holders' wallets, `escrow[c]` and the adjudicators' fee accounts. Postings follow `docs/architecture.md`, "Hold and settlement postings". Values: price 2, fee 1. |
| The ledger | `out[c]` records what `escrow[c]` paid to the payment address, to the payout address and to each fee account. It is an observer: in each step that debits the escrow it adds what that step itself credited to those accounts. The properties compare it with how the deal closed. |
| The closing reason and the decider | `reason[c]` and `decider[c]` are the two fields the contract stores in the deal's word when it closes a deal (`docs/audit/state-model.md`, section 9.2). The model writes them in the closing step, in both profiles. SimChain stores no such fields: its state keeps the same fact as `via`. |
| Time | The absolute deadlines are strictly ordered, so `clk[c]` counts how many have passed (1 offerExpiresAt, 2 fundBy, 3 deliverBy, 4 judgeBy, 5 fallbackBy). Core refuses any other order (`packages/core/src/timing.ts:35-49`), and so does the contract at funding (`HoldbackRules.sol:222-228`). The escalation's appealDecideBy, a relative deadline, gets its own counter, `escClk`. Each tick is its own step, so TLC explores every interleaving of deadlines across commitments and actions. An action is on time iff its deadline has not passed. A timeout fires iff it has. |
| Cure (ADR-0062) | `Cure` returns a delivery before `deliverBy` and puts the deal back in Held, any number of times. `posted[c]` says which delivery the deal has: none, a live one, or one the primary returned. A returned delivery never lands again. |
| Cancel (ADR-0073) | `Cancel` is the seller's signature alone, in Held, before `deliverBy`, while `posted[c]` is none. The whole hold goes back to the payment address and no adjudicator is paid. The terms of 0.9 name one fee, the adjudicator's, which a cancel never pays, so the model has no fee that names the cancel as its end. SimChain does not have the step yet (crow#1159). |
| The grace period (ADR-0048) | A reject in a `Grace` deal pays the fee and leaves the deal in `Rejected`, with the price still in the escrow. `escClk[c]` counts that deadline too, because the contract's `Deal.t1` starts both. Then the buyer accepts, both parties settle, or `TriggerRefund`, open to anyone, returns the price. |
| Messages | An early accept and a settlement are messages. Each says whether it is for after a reject (`afterReject`, D140), which delivery it names, the seller's share and whether it releases the key. With `Presign` a message may be signed at one step and land at a later one, even after its signer stopped. The signer may fill `afterReject` either way. |
| Halting | `Halted` names one actor, or `"any"` to let the check choose it. A weakly fair `Crash` step stops that actor at some point, which may be any point, and it never acts after that. |
| Signatures | A signature is "the named actor took the step". A step that needs an actor's signature needs that actor not crashed, and each step records its signers. `Signed` holds every step to that record. It can fail only where an actor halts, so the `safety-halting` and `live-*` configs are the ones that check it. |
| Fairness | Weak fairness applies only to the "anyone" timeouts, the clock and `Crash`. No named actor is ever required to act, so every config also covers any actor stopping at any time. |
| Operator | Relays signed messages or is bypassed (ADR-0005). It has no action that authors a message. |
| Beacon | Fallback and escalation decisions need it (ADR-0018: no beacon fact, no decision). The primary does not. |
| The escrow's hold (T-337) | `escrow[c]` is the hold in Commerce Payments' `AuthCaptureEscrow` (CPP). `cppExp[c]` says its `authorizationExpiry` has passed. From then on no capture succeeds, a void still does, and the payer alone, which is the payment address, may reclaim the hold on the escrow directly (`CppReclaim`, `cppRec[c]`). The rules contract's timeouts then close the deal and move no money. With ordered deadlines the expiry comes after every deadline a capture could meet. |

## Which key a payment releases

`KeyRelease.tla` is a second, small model for ADR-0046, on the contract: one deal, with no money and no halted actor. `Holdback.tla` says when the buyer gets a key. This model says which key, and keeping it apart keeps that file cheap to check. The seller's delivery commits a key that opens the work, a wrong one, or none. Each adjudicator either runs the key check or signs what it likes.

| Property | What it says |
| --- | --- |
| `ReleasedKeyIsCommitted` | A key the delivery commits is the only one a payment releases, under either release rule |
| `NoKeyMeansNoRelease` | Under `on_decision_and_key`, a delivery that commits no key releases none |
| `OnlyADeciderMakesAKey` | Where the delivery commits none, only an adjudicator's accept releases a key, under `on_decision` |
| `DecidedKeyOpens` | An adjudicator that runs the check never pays for a key that does not open the work |
| `AcceptCarriesAKey`, `RefundKeepsTheKey` | An accept always hands over a key, and a refund never does |
| `EveryDealEnds` | The timeouts end every deal, whatever the delivery commits |

`broken/key/` plants five faults, one for each guard: each must fail. `key/reach/` shows the cases the rule does not cover are in the model: a buyer that accepts early can still pay for a wrong key, and so can a deal whose adjudicator skips the check.

## Overlapping calls: the known list (crow#1414)

**State:** the model reaches 49 pairs of calls that are valid in one state and decide something differently, and TLC
prints a trace to each. The property is an allow-list of those pairs. It does not show that the contract has one
outcome at a time: it shows which pairs exist in the model, and that no other pair does. No pair the design means to
exclude is reached [measured: the commands below, 2026-12-23].

Two calls **overlap** when both are valid in the same state and the one that lands first decides something the other
would have decided differently. The model tells three kinds apart:

- **payout:** one call pays the price to the seller's payout address and the other returns it to the buyer's payment
  address.
- **key:** one call carries the buyer's key in its calldata, and the other, landed first, leaves it unable to land. The
  key is then public and that call pays nobody.
- **fee:** both calls close the deal; one returns the fee to the buyer's payment address and the other pays it to an
  adjudicator. The calls that return the fee are the buyer's accept, a settlement, the seller's cancel, the reclaim,
  the default and the payment address's own reclaim on the escrow.

**Which pairs count.**

- **Two calls that need the same single signer do not count.** An adjudicator that may accept or reject, or a seller
  that may deliver or cancel, has a choice, and no one else can land either call unless that signer signs again. With
  the rule lifted TLC reaches two such pairs, an adjudicator's own accept against its own reject, as a payout pair and
  as a key pair [measured by the review of crow-direct/crow#1446]; they are left out on purpose.
- **Two calls that need the same two signers count.** Once the buyer and the seller have both signed two messages,
  either of them, or anyone who holds both, picks which one lands. Six pairs are of this kind.
- **Two calls with different signers count.**

How it is checked:

- **`Overlaps(c)`** asks each call of the model's own actions through `ENABLED`, so a guard that changes in an action
  changes in the property with it.
- **`OnlyKnownOverlaps`** (an invariant) fails on any pair that `KnownOverlaps` does not name.
- **`formal/reach.list`** has one witness per named pair, `W_Overlap_...`. TLC must reach each, so a pair that a later
  contract closes fails its witness and leaves both lists.
- **`BlocksAsListed`** (an action property) checks the table of calls that change the stage without closing the deal
  (`StageBlocks`): if a step by someone else leaves a signed accept or settlement with the key unable to land, the step
  closed the deal or the table lists it. It found the two CX-2 pairs. Two rows of the table are about an adjudicator's
  own call and are asserted by hand, because the model never signs a decision ahead.
- **Nine broken variants** (`broken/*/overlap-*.cfg`). Eight drop one guard that keeps a pair apart; TLC then reports
  a violation of `OnlyKnownOverlaps` with a trace. Each config's `expect:` line pins the property, not the pair, so the
  pair is read from the trace: the buyer's accept of returned work against the reclaim (D142), an accept or the refund
  on the wrong side of the grace period's end, the fallback's takeover before `judgeBy`, a carried accept from
  `deliverBy`, and a capture after the escrow's expiry. The ninth removes a row from `StageBlocks`, and
  `BlocksAsListed` fails.

Pairs that are **not** reached, in either profile: the buyer's accept against the reclaim; an accept or a settlement
against the refund after the grace period; a decision against its own timeout (the fallback's takeover or the default);
any paying call against the payment address's reclaim on the escrow.

| Kind | The call that loses | The call that lands first | Profiles | Recorded as |
| --- | --- | --- | --- | --- |
| payout | the buyer's accept that carries the delivery (pays) | the seller's cancel (refunds) | phase one | CX-1 |
| payout | the primary's accept that carries the delivery (pays) | the seller's cancel (refunds) | phase one | CX-1 |
| payout | a settlement that pays the seller (pays) | the seller's cancel (refunds) | both | CX-1, the settlement variant (crow#1356) |
| payout | the buyer's accept of the posted delivery (pays) | a settlement that only refunds (refunds) | both | by design (ADR-0019): both parties signed the settlement |
| payout | an adjudicator's accept (pays) | a settlement that only refunds (refunds) | both | by design (ADR-0019): both parties signed the settlement |
| payout | the primary's accept that carries the delivery (pays) | a settlement that only refunds (refunds) | phase one | by design (ADR-0019): both parties signed the settlement |
| payout | a settlement that pays the seller (pays) | an adjudicator's reject (refunds) | both | by design (ADR-0019): both parties signed the settlement |
| payout | the buyer's accept of the posted delivery (pays) | an adjudicator's reject (refunds) | both | the "H-2 limit" row |
| payout | a settlement that pays the seller (pays) | the default (anyone, once due) (refunds) | both | the "H-2 limit" row; late work (NV-2) |
| payout | a settlement that pays the seller (pays) | the reclaim (anyone, from `deliverBy`) (refunds) | both | the "H-2 limit" row; late work (NV-2) |
| payout | the buyer's accept that carries the delivery (pays) | a settlement that only refunds (refunds) | phase one | two messages both parties signed (the review of crow#1446); `docs/audit/known-issues.md`, TP-1 |
| payout | a settlement that pays the seller (pays) | a settlement that only refunds (refunds) | both | two messages both parties signed (the review of crow#1446); `docs/audit/known-issues.md`, TP-1 |
| key | the buyer's accept that carries the delivery | the seller's cancel | phase one | CX-1 |
| key | the primary's accept that carries the delivery | the seller's cancel | phase one | CX-1 |
| key | a settlement with the key | the seller's cancel | both | CX-1, the settlement variant (crow#1356) |
| key | the buyer's accept of the posted delivery | the primary's return for cure that carries another delivery | phase one | CX-2 |
| key | a settlement with the key | the primary's return for cure that carries another delivery | phase one | CX-2 |
| key | the buyer's accept of the posted delivery | the seller's (other) delivery | both | OS-1's rest and NV-10 |
| key | the buyer's accept that carries the delivery | the seller's (other) delivery | phase one | OS-1's rest and NV-10 |
| key | the primary's accept that carries the delivery | the seller's (other) delivery | phase one | OS-1's rest and NV-10 |
| key | a settlement with the key | the seller's (other) delivery | both | OS-1's rest and NV-10 |
| key | the buyer's accept of the posted delivery | a settlement that pays the seller | both | by design (ADR-0019): both parties signed the settlement |
| key | the buyer's accept of the posted delivery | a settlement that only refunds | both | by design (ADR-0019): both parties signed the settlement |
| key | an adjudicator's accept | a settlement that pays the seller | both | by design (ADR-0019): both parties signed the settlement |
| key | an adjudicator's accept | a settlement that only refunds | both | by design (ADR-0019): both parties signed the settlement |
| key | the primary's accept that carries the delivery | a settlement that pays the seller | phase one | by design (ADR-0019): both parties signed the settlement |
| key | the primary's accept that carries the delivery | a settlement that only refunds | phase one | by design (ADR-0019): both parties signed the settlement |
| key | a settlement with the key | an adjudicator's reject | both | by design (ADR-0019): both parties signed the settlement |
| key | a settlement with the key | the payment address's own reclaim on the escrow | both | harmless: the payment address has the whole hold either way |
| key | the buyer's accept of the posted delivery | an escalation | both | the "H-2 limit" row |
| key | the buyer's accept of the posted delivery | an adjudicator's reject | both | the "H-2 limit" row |
| key | a settlement with the key | the default (anyone, once due) | both | the "H-2 limit" row; late work (NV-2) |
| key | a settlement with the key | the reclaim (anyone, from `deliverBy`) | both | the "H-2 limit" row; late work (NV-2) |
| key | the buyer's accept of the posted delivery | the fallback's takeover (anyone, from `judgeBy`) | both | the late accept, crow#1251; known issue "H-2 limit" |
| key | the buyer's accept that carries the delivery | a settlement that pays the seller | phase one | two messages both parties signed (the review of crow#1446); `docs/audit/known-issues.md`, TP-1 |
| key | the buyer's accept that carries the delivery | a settlement that only refunds | phase one | two messages both parties signed (the review of crow#1446); `docs/audit/known-issues.md`, TP-1 |
| key | a settlement with the key | a settlement that pays the seller | both | two messages both parties signed (the review of crow#1446); `docs/audit/known-issues.md`, TP-1 |
| key | a settlement with the key | a settlement that only refunds | both | two messages both parties signed (the review of crow#1446); `docs/audit/known-issues.md`, TP-1 |
| fee | the primary's accept that carries the delivery (fee to the adjudicator) | the seller's cancel (fee back to the buyer) | phase one | CX-1, seen from the fee |
| fee | an adjudicator's accept (fee to the adjudicator) | the buyer's accept of the posted delivery (fee back to the buyer) | both | by design: `docs/audit/threat-model.md`, the buyer's row |
| fee | the primary's accept that carries the delivery (fee to the adjudicator) | the buyer's accept of the posted delivery (fee back to the buyer) | phase one | by design: `docs/audit/threat-model.md`, the buyer's row |
| fee | an adjudicator's reject (fee to the adjudicator) | the buyer's accept of the posted delivery (fee back to the buyer) | both | by design: `docs/audit/threat-model.md`, the buyer's row |
| fee | the primary's accept that carries the delivery (fee to the adjudicator) | the buyer's accept that carries the delivery (fee back to the buyer) | phase one | by design: `docs/audit/threat-model.md`, the buyer's row |
| fee | an adjudicator's accept (fee to the adjudicator) | a settlement that pays the seller (fee back to the buyer) | both | by design: `docs/audit/threat-model.md`, the buyer's row |
| fee | the primary's accept that carries the delivery (fee to the adjudicator) | a settlement that pays the seller (fee back to the buyer) | phase one | by design: `docs/audit/threat-model.md`, the buyer's row |
| fee | an adjudicator's reject (fee to the adjudicator) | a settlement that pays the seller (fee back to the buyer) | both | by design: `docs/audit/threat-model.md`, the buyer's row |
| fee | an adjudicator's accept (fee to the adjudicator) | a settlement that only refunds (fee back to the buyer) | both | by design: `docs/audit/threat-model.md`, the buyer's row |
| fee | the primary's accept that carries the delivery (fee to the adjudicator) | a settlement that only refunds (fee back to the buyer) | phase one | by design: `docs/audit/threat-model.md`, the buyer's row |
| fee | an adjudicator's reject (fee to the adjudicator) | a settlement that only refunds (fee back to the buyer) | both | by design: `docs/audit/threat-model.md`, the buyer's row |

Limits of this check [inferred]:

- **It is a property of the model, not of the bytecode.**
- **Only pairs valid in the same state are found.** A call that becomes valid in the tick another stops being valid is
  a deadline split, not an overlap; `AuthorizedMoves` and the boundary tests cover those.
- **"Valid" means some actor that has not halted can sign the call now, or signed it ahead.** A decision is never
  signed ahead in the model. So it does not find a pair between two decisions of one adjudicator that a relayer holds,
  nor a return for cure that was signed and held back ahead of a later decision (`docs/audit/known-issues.md`, CX-3).
- **A delivery needs its seller live in the model.** On the contract anyone who holds a seller-signed delivery can
  land it, so the pairs with a delivery or a carried call are open to more actors than a trace shows.
- **The buyer's accept has no committed-key condition here.** `KeyRelease.tla` has it.
- **The fee pairs after a reject are out,** because the fee is paid by then.
- **The design half of crow#1414,** a rule that separates paying from revealing the key, is not in the model.

```
formal/check.sh overlap      # the four overlaps configs and the nine broken variants (about 2 minutes)
formal/check.sh Overlap      # the 49 reach witnesses (about 3 minutes)
```

## The seller's standing-offer contract

`StandingSeller.tla` is a third, small model, for `contracts/src/HoldbackStandingSeller.sol` (ADR-0040): the
contract that is a seller's address and answers the rules contract, through ERC-1271, whether the seller signed a
digest. `Holdback.tla` treats a signature as "the named actor took the step"; this model opens that step for one
seller contract. It has two templates (one for work done after funding, one with a standing delivery for a fixed
file), two fills, the key's steps (sign a template, sign one digest directly, revoke, retire), the template's expiry,
a fill whose `createdAt` is still ahead, and an abstract rules contract that funds a commitment ID once and lands one
delivery when the seller contract says yes.

**What the model is evidence of.** It shows that the guards, as the model writes them, are enough for the properties,
in every order of the steps. It does not show that the Solidity has those guards: that link was made by reading (the
table below) and by the forge tests. Three properties are true by construction and say nothing more than the
definitions they restate; the table marks them.

| Property | What it says | What kind of evidence |
| --- | --- | --- |
| `TakeNeedsAnOpenTemplate` | A deal funds without the key's own signature of its offer only while the key has signed its template, the template is not revoked or expired, the contract is not retired, and the fill's `createdAt` is not ahead. It covers every way of funding but the key path, so a blob of another kind that funded would be caught | Follows from the guards over every order of signing, revoking, retiring, expiry and funding |
| `OnlyTheKeyGoesBeyondTheTemplate` | A deal funded on the key path, and any delivery but the standing one, carries the key's own signature of that digest; a standing delivery lands only on a take of a signed template that carries one | Follows from the guards over every order |
| `FundedTakeKeepsItsDelivery` | Once a take of a file template has funded, the seller contract keeps approving its standing delivery, through revocation, retirement and expiry. It is about the approval only: the delivery itself lands only before `deliverBy`, and only if no other delivery landed first | Follows from the guards and from `OneWay` |
| `OneWay` | A revocation, the retirement and a template's signature are never undone | Follows from the steps the model has; the contract has no step that would undo them [measured by reading: `revoked` and `retired` are only ever set to true, `:103`, `:112`] |
| `BlobSignsOnlyItsOwn` | A take or a standing-delivery blob approves one digest only: the offer of its own take, or the standing delivery on its own take, under the rules deployment the template names, on this chain | **True by construction:** it restates the two approval definitions. Its broken variants fail in the first states |
| `OnlyTheKeyWrites` | Only the key signs, revokes and retires | **True by construction:** each step's guard disables every sender but the key |
| `FundsOnce` | The rules contract funds one commitment ID once, so a replayed take lands nothing | **True by construction, and an assumption about the rules contract:** it is the guard of the model's `Fund` step (`HoldbackRules.sol:162`) |

**Model to code** (`S` is `HoldbackStandingSeller.sol`, `R` is `HoldbackRules.sol`, both on `main`):

| In the model | In the code |
| --- | --- |
| `KeyApproves`: the key's own signature of the digest | `S:78-80` |
| `TakeApproves`: the take blob | `S:84-87` (not retired, not revoked, not expired, not dated ahead) and `S:91-94` (the key signed the template; the digest is the offer of this take under the named rules deployment) |
| `StandingApproves`: the standing-delivery blob | `S:88` (the template carries a delivery) and `S:91-94` |
| `Revoke` | `S:100-106` |
| `Retire` | `S:109-115` |
| `Fund` | `R:162` (stage None) and `R:190` (the seller's signature of the offer) |
| `Deliver` | `R:540-550` (`_acceptDelivery`) |

`broken/standing/` plants 26 faults: one for each guard of the two blob approvals, each of the key's four steps taken
by someone else, each way of undoing a write, and a second funding. Each must fail. Two guards have no planted fault:
that a delivery needs a funded deal, and that a deal takes one delivery. They are the rules contract's, and
`Holdback.tla` covers them.
`standing/reach/` has seven witnesses, among them a standing delivery that lands after the contract is retired and
after its template is revoked.

**What the model leaves out** [inferred unless a test is named]:

- **The bytes.** A blob's encoding and its decoding; a blob that does not decode; the template's fields one by one (the
  model takes "the take's terms are the template's" as given, and `contracts/test/unit/StandingOfferVectors.t.sol`
  checks it); the refusals `PaysThisContract`, `TooManyDeliveries` and `Unrepresentable`.
- **Key signatures that last.** The model's key holds one directly signed digest at a time and withdraws it when it
  signs another. In the contract every signature the key ever made stays valid, and neither `revoke` nor `retire`
  touches the key path.
- **Replay across contracts and chains.** A template replayed to another seller contract of the same key, or to the
  same address on another chain; a signed `Revoke` or `Retire` replayed or relayed late. The tests cover them
  (`contracts/test/attack/StandingSeller.t.sol`, `test_attack_templateReplayedToAnotherContract`).
- **Other deployments and chains in the steps.** The digests of another rules deployment or chain are checked on the
  approval function only (`BlobSignsOnlyItsOwn`): no step of the model asks for them.
- **Limits a template does not have.** One template takes any number of buyers, with no cap on takes that are open at
  once. A buyer can date a take back by up to the offer window. Anyone who holds a take's fill can fund it, and anyone
  can land the standing delivery, also ahead of a delivery the key signed for that take.
- **Reentrancy.** Every step is atomic. The contract makes only static calls to itself [measured by reading].
- **A chain-ID change under a deployed contract, and code at the key's address.**
- **The next contracts' additions:** the release rule, and a return for cure of a standing delivery.

```
formal/check.sh standing     # the safety config, the 26 broken variants and the 7 witnesses (about 4 minutes)
```

## Not modelled

- **Most signatures ahead of their step.** A signature is "the named actor took the step", with one exception: in
  the `safety-signed-ahead` configs an early accept, a settlement or a cancel may be signed ahead. Decisions, cures,
  deliveries and the funding are signed at the step that uses them. The model has no message expiry and no replay.
- **The delivery's hash.** The model knows whether a message names the posted delivery, one nobody posted, or one
  that another delivery has replaced. It does not know the hash, nor which of several returned deliveries a message
  names. It does not check that a decision names the posted delivery (ADR-0029), nor that a late-work settlement
  releases the key of the delivery it names. Forge tests cover these
  (`contracts/test/unit/MutualSettleNamedDelivery.t.sol`).
- **The number of returns.** The contract counts them (`curesOf`) and sets no limit. The model sets no limit and
  keeps no count.
- **The rest of the stored word.** The contract also stores the delivery attempt, a time (`t1`) and the posted
  delivery's hash. The model has none of them, so `ReasonRules` does not state the ties
  `docs/audit/state-model.md`, section 9.3, makes between them and the closing reason.
- **The beacon round and its margin.** The model knows only whether the beacon answers. Which round fixes a
  seed, and the margin after an escalation, are tested in forge (ADR-0032).
- **Amounts other than the fixed ones.** A zero price or a zero fee takes other branches in the contract
  (`HoldbackRules.sol:356`, `:361-362`, `:395-396`). Forge tests cover them.
- **A payment address equal to the payout address,** or to the other party's signing address. The contract
  compares no two addresses. The model checks each money address equal to its own party's signing address, or
  apart from every other address.
- **Terms out of order.** A `deliverBy` or a `judgeBy` after the escrow's expiry cannot be signed into a deal:
  both profiles refuse the terms. The `late-judge-by` variants show what the refusal prevents.
- **A token that refuses a transfer.** Every void and capture in the model succeeds. On the contract a transfer
  the token refuses makes `reclaim`, `triggerDefault` and the escrow's own `reclaim` revert, so `FundedSettles`
  rests on the token letting transfers through. Token-issuer risk is out of the audit's scope
  (`docs/audit/scope.md`); `docs/audit/state-model.md`, section 5.3, states the assumption.
- **The funding's amount.** It is fixed, so the model cannot tell a funding that differs from the signed one.
- **Addresses that coincide with an adjudicator,** and one adjudicator in two roles. The contract allows both.
- **A contract signer whose answer changes** between two steps (ADR-0031 section 5).
- **A third-party payout in a settlement,** and a share of the fee for the sitting adjudicator. The full protocol
  allows both where the rulebook does (D23). The model splits the price between the two money addresses and
  returns the whole fee, in both profiles.
- **Party appeals and adjudicator bonds.** Neither profile has them (crow-spec ADR-0072, D133).
- **The rest:** `settle_after_window` and the `settle` timeout, scopes and mandates, rulebook checks, more than
  one delivery attempt, the operator fee, and dispute clauses beyond core's default rules.

## Properties

"Both" means the property is checked in both profiles.

| Property | Kind | Profile | Meaning |
| --- | --- | --- | --- |
| `TypeOK` | invariant | both | Variables stay in their domains. |
| `Conservation` | invariant | both | The total over all accounts is constant: no posting creates or destroys a unit. |
| `NonNegative` | invariant | both | No account goes negative. |
| `SettleOnce` | invariant | both | Each escrow is debited in at most one step. After a reject with a grace period it is debited twice: the fee at the reject, and the price once, later. |
| `EscrowMatchesState` | invariant | both | The escrow holds price + fee exactly while funded and undecided, the price alone in Rejected, and nothing otherwise. After the payment address's own reclaim it holds nothing although the stage is still funded. |
| `ExpiryAfterCaptures` | invariant | both | The escrow's expiry passes only once no decision is on time and, in Held, deliverBy has passed and, in Rejected, the grace period has ended. |
| `DeliveryFitsStage` | invariant | both | A deal under judgment, or in Rejected, has a live delivery: work the primary returned is never judged again. A deal in Held has none, or a returned one. |
| `GraceOnlyByTerms` | invariant | both | Only a deal whose terms set a grace period stands in Rejected, with its decider recorded and no key released. |
| `PhaseOneCuts` | invariant | phase one | No `Expired` and no `Defaulted` state. |
| `EscrowLedger` | invariant | both | Whatever left an escrow reached the payment address, the payout address or a fee account. A unit paid anywhere else leaves the sum short. |
| `PaidAsClosed` | invariant | both | The money matches how the deal closed. A decision's accept paid the price to the payout address, a reject paid it to the payment address, and either paid the fee to the adjudicator that decided and to no other. An early accept paid the price to the payout address and returned the fee. A reclaim, a default or a cancel returned the whole hold to the payment address. A settlement split the price between the two and returned the fee. After a reject with a grace period the decider keeps the fee, however the price then moves. After the payment address's reclaim on the escrow, that address has the whole hold and nobody else has anything. |
| `ReasonRules` | invariant | both | The stored closing reason and decider keep the rules of `docs/audit/state-model.md`, section 9.2: the reason is `open` exactly while the deal is not closed; a decider is named when the reason is `decided`, and from a reject with a grace period on; the reason fixes the stage. |
| `ReasonMatchesMoney` | invariant | both | The stored reason matches the money that moved, read from the ledger and not from `via`. Decided: the price went to the payout address on a release and to the payment address on a refund, and the fee went to the stored decider and to no other adjudicator. Accepted early: the price to the payout address, the fee back. Settled: the price split between the two addresses, the fee back. Reclaimed, defaulted or cancelled: the whole hold back to the payment address. After the payment address's own reclaim on the escrow the reason is `open`, `reclaimed` or `defaulted`, and that address has the whole hold. |
| `DefaultRefundsBuyer` | invariant | both | After a default the payment address has the whole hold back, and the escrow paid nothing to the payout address or to any adjudicator. |
| `CancelRefundsBuyer` | invariant | both | A deal closed by a cancel never had a delivery posted, released no key and names no decider, and the payment address has the whole hold back. |
| `SignersHoldNothing` | invariant | both | A signing address that is apart from its money address holds nothing, at any step. |
| `KeyOnlyWithPayment` | invariant | both | The buyer holds the content key only in Released, or in Settled when the settlement released it, and always holds it in Released. |
| `RefundedNeverReleasedKey` | invariant | both | A Refunded deal's buyer does not hold the key. With `AtomicKey`, which says a key is never taken back, it never held it. |
| `AuthorizedMoves` | action property | both | Every debit is justified by the state before the step and by who signed it. An escrow debit needs: the decision of the adjudicator whose turn it is, on time, with a beacon for the fallback and the appeal adjudicator; or the buyer's early accept after a delivery; or both parties' settlement; or the seller's cancel before deliverBy and before any delivery; or reclaim after deliverBy; or the default outcome after its deadline; or the payment address's own reclaim after the escrow's expiry. In phase one an accept by the primary or an early accept in Held also qualifies, with the seller's signature on the delivery it carries, before deliverBy. A wallet debit needs the payment address's own funding before the funding deadline. Fee accounts are never debited. Every signer the step names was able to act (`Signed`). |
| `AuthorizedSteps` | action property | both | Every step that changes a deal's stage is justified, whether or not it moves money: by the stage before it, the step's name and signers, and the deadline. A delivery needs the seller, before deliverBy. The fallback takes over only from judgeBy. Only the adjudicator whose turn it is escalates. The record of how a deal closed is the step that closed it, and so are the stored reason and decider: a default is stored as a default and a reclaim as a reclaim, although the money is the same. So the adjudicator `PaidAsClosed` and `ReasonMatchesMoney` find paid is the one whose turn it was. |
| `PaymentAddressFunds` | action property | both | Whatever enters an escrow leaves the payment address in the same step, a funding that address signed, and no other holder's balance changes. |
| `SignersOnlyStake` | action property | both | A signing address apart from its money address never pays or receives deal money: no step changes its balance. The name dates from the appeal stake, which the model no longer has. |
| `FirstDecisionFinal` | action property | both | Once an escrow is paid out, the deal's outcome, key, escrow, ledger, stored reason and decider never change, and no later step that names it moves money. |
| `RejectStands` | action property | both | In Rejected only the price can still move: the decider and what each adjudicator was paid never change, and no adjudicator decides or returns the work. |
| `MessageFits` | action property | both | An early accept and a settlement do what their signers signed. The message lands only on the side of a reject it names (D140). It names the deal's own delivery, or in Held none or work nobody posted, and never a delivery another one has replaced. After a cure, late work settles only with its key and from deliverBy (ADR-0062). A settlement pays the share it names and releases the key only if it says so. |
| `LapsedOfferNeverFunds` | action property | both | An unfunded offer whose funding deadline has passed never funds. |
| `AtomicKey` | action property | both | The key moves only in a step that pays out the escrow, every transition into Released carries it, and it is never taken back (ADR-0012). |
| `NoCaptureAfterExpiry` | action property | both | After the escrow's expiry, whatever leaves it goes to the payment address in full and no fee is paid. |
| `FundedSettles` | liveness | both | `Held ~> Released, Refunded or Settled`, for each commitment: every funded deal ends. |
| `OfferEnds` | liveness | full | Every offer ends, expired or paid out. Phase one records no expiry. |

Some properties follow from others and are kept for their plain names. `DefaultRefundsBuyer` is the default row
of `PaidAsClosed`. `RefundedNeverReleasedKey` follows from `KeyOnlyWithPayment`. `SignersOnlyStake` says what
`SignersHoldNothing` says, as a step property. `PaymentAddressFunds` adds to `AuthorizedMoves` that the debit and the credit are the same amount and that
no other balance moves.

The five properties the phase-one contracts must keep, and where each is checked:

| The promise | Property | Config |
| --- | --- | --- |
| No money moves without a signature, a decision or a passed deadline | `AuthorizedMoves`, `AuthorizedSteps`, `PaymentAddressFunds` | `phase-one/safety-*`; the signatures in `phase-one/safety-halting` and `phase-one/live-*` |
| Each escrow pays once | `SettleOnce`, `FirstDecisionFinal` | `phase-one/safety-*` |
| Every funded deal ends | `FundedSettles` | `phase-one/live-*` |
| A deal that ends Refunded never released its key | `RefundedNeverReleasedKey`, `AtomicKey` | `phase-one/safety-*` |
| A default refunds the buyer | `DefaultRefundsBuyer`, `PaidAsClosed` | `phase-one/safety-*` |

## Configs

| Config | Halted | Checks |
| --- | --- | --- |
| `full/safety-equal.cfg`, `full/safety-apart.cfg` | none | every invariant and action property of the full profile, with each money address equal to its signing address, and with both apart |
| `phase-one/safety-equal.cfg`, `safety-apart.cfg`, `safety-buyer-apart.cfg`, `safety-seller-apart.cfg` | none | every invariant and action property of the phase-one profile, for each choice of which money addresses are apart |
| `full/safety-halting.cfg`, `phase-one/safety-halting.cfg` | any one actor, addresses apart | the same invariants and action properties while one actor halts at some point; TLC covers each choice of actor. This is where a missing signature shows |
| `full/safety-signed-ahead.cfg`, `phase-one/safety-signed-ahead.cfg` | any one actor, addresses apart, one commitment with a grace period | the same invariants and action properties while an accept or a settlement may be signed ahead and land later (`Presign`) |
| `full/overlaps-grace.cfg`, `full/overlaps-nograce.cfg`, `phase-one/overlaps-grace.cfg`, `phase-one/overlaps-nograce.cfg` | any one actor, addresses apart, one commitment, with and without a grace period, messages signed ahead | `OnlyKnownOverlaps` and `BlocksAsListed` (crow#1414, above) |
| `full/live-<actor>.cfg` | buyer, seller, primary, fallback, appeal, operator, beacon (addresses equal), payer (addresses apart) | `FundedSettles`, `OfferEnds` and every action property, plus `TypeOK`, `Conservation` and `SettleOnce` |
| `phase-one/live-<actor>.cfg` | the same eight actors, addresses apart | `FundedSettles` and every action property, plus `TypeOK`, `Conservation`, `SettleOnce` and `PhaseOneCuts` |

**How the checks stay affordable.** Two settings cut the states without cutting what is checked:

- **The safety configs leave out the history.** `act` records the last step, so two paths to one state used to count as two states. The configs use `VIEW NoHistory`, the state without `act`. No invariant reads `act`, and the action properties read only `act'`, the step being taken, which TLC checks on every step it generates. The broken configs of invariants and action properties use the same view, so every planted fault is shown to fail under it. A liveness check cannot use a view.
- **The liveness configs take one split of the price** (`OneSplit`), with and without the key. Any settlement ends the deal, whatever its shares. The safety configs check every share.

The liveness verdict does not depend on which actor halts: no fair step needs a named actor, so a halt only
removes optional steps. Each `live-<actor>` config is the record for that actor that `docs/neutrality.md` asks
for, and it also checks that the halted actor signs nothing after it stops. The operator's halt changes nothing
the model can see, because a signed message always has the direct route.

Each broken config sets `Bug` to one planted fault and names the property that must fail. Its `\* expect:` line is
what TLC must print; `check.sh` requires that TLC fails on that config and that its output matches the line.

| Broken config | The fault | Must fail |
| --- | --- | --- |
| `broken/phase-one/refund-to-signer.cfg` | a reclaim refunds the buyer's signing address | `SignersHoldNothing` |
| `broken/phase-one/pay-signer.cfg`, `pay-signer-ledger.cfg` | an accept pays the seller's signing address | `SignersOnlyStake`, `EscrowLedger` |
| `broken/phase-one/fund-from-signer.cfg` | funding pulls the hold from the buyer's signing address | `PaymentAddressFunds` |
| `broken/phase-one/early-accept-keeps-fee.cfg` | an early accept pays the fee to the primary | `PaidAsClosed` |
| `broken/*/default-pays-fee.cfg` | a default pays the fee to the fallback adjudicator: in phase one in the one call, in the full profile at its second step | `DefaultRefundsBuyer` |
| `broken/phase-one/reject-releases-key.cfg` | a reject hands the buyer the key | `RefundedNeverReleasedKey` |
| `broken/phase-one/reject-refunds-fee.cfg` | a reject pays the fee and also returns it | `Conservation` |
| `broken/phase-one/default-recorded-decided.cfg` | a default is stored as the fallback's decision | `ReasonMatchesMoney` |
| `broken/phase-one/fee-to-other.cfg` | a decision pays the fee to an adjudicator other than the stored decider | `ReasonMatchesMoney` |
| `broken/phase-one/reason-not-written.cfg` | a settlement closes the deal and leaves its stored reason open | `ReasonRules` |
| `broken/phase-one/default-recorded-reclaimed.cfg` | a default is stored as a reclaim | `AuthorizedSteps` |
| `broken/phase-one/second-capture.cfg` | the primary decides again after the close | `FirstDecisionFinal` |
| `broken/phase-one/fund-after-expiry.cfg` | funding lands after `offerExpiresAt` | `LapsedOfferNeverFunds` |
| `broken/phase-one/expire-recorded.cfg` | the contract records an offer's expiry | `PhaseOneCuts` |
| `broken/phase-one/late-early-accept.cfg` | an early accept in Held lands its delivery after `deliverBy` | `AuthorizedMoves` |
| `broken/phase-one/fund-from-signer-negative.cfg`, `double-refund-escrow.cfg`, `reject-releases-key-payment.cfg` | three of the faults above, against a second property | `NonNegative`, `EscrowMatchesState`, `KeyOnlyWithPayment` |
| `broken/*/settle-alone.cfg` | a settlement needs the buyer's signature only, and the seller has halted | `AuthorizedMoves` |
| `broken/*/fund-without-payer.cfg` | the buyer's signing key alone funds the hold, and the payment address has halted | `AuthorizedMoves` |
| `broken/*/early-fallback.cfg` | the fallback takes over at deliverBy, while the primary is on time | `AuthorizedSteps` |
| `broken/*/late-delivery.cfg` | a delivery lands after deliverBy | `AuthorizedSteps` |
| `broken/*/wrong-decider.cfg` | the fallback's decision pays the primary and is recorded as the primary's | `AuthorizedSteps` |
| `broken/*/late-judge-by.cfg` | terms whose `judgeBy` falls after the escrow's expiry are taken | `ExpiryAfterCaptures` |
| `broken/*/operator-authors.cfg` | the operator submits an early accept the buyer never signed | `AuthorizedMoves` |
| `broken/*/early-reclaim.cfg` | reclaim fires at fundBy instead of deliverBy | `AuthorizedMoves` |
| `broken/*/key-separate.cfg` | an accept pays the seller and the key follows in a later step | `AtomicKey` |
| `broken/*/double-refund.cfg` | after the payment address's reclaim on the escrow, the timeout refunds again | `SettleOnce` |
| `broken/*/capture-after-expiry.cfg` | an early accept captures after the escrow's expiry | `NoCaptureAfterExpiry` |
| `broken/*/buyer-only-timeout.cfg` | timeouts are callable by the buyer only, and the buyer halts | `FundedSettles` |
| `broken/*/late-cure.cfg` | the primary returns a delivery after deliverBy | `AuthorizedSteps` |
| `broken/*/late-returned-accept.cfg` | the buyer may still accept a returned delivery from deliverBy, when the hold can be reclaimed (D142) | `AuthorizedMoves` |
| `broken/phase-one/carried-reject.cfg` | a reject or an escalation carries the delivery from Held (D85) | `AuthorizedSteps` |
| `broken/phase-one/fallback-cures.cfg` | the fallback returns a delivery | `AuthorizedSteps` |
| `broken/phase-one/cure-pays-fee.cfg` | a cure pays the primary | `AuthorizedMoves` |
| `broken/*/cancel-unsigned.cfg` | a cancel lands that the seller did not sign | `AuthorizedMoves` |
| `broken/*/late-cancel.cfg` | a cancel lands from deliverBy, when anyone may reclaim | `AuthorizedSteps` |
| `broken/*/cancel-after-return.cfg` | a cancel lands after a return for cure, when the buyer may still accept | `AuthorizedSteps` |
| `broken/*/cancel-in-delivered.cfg` | a cancel lands while the primary judges | `AuthorizedSteps` |
| `broken/*/cancel-twice.cfg` | a cancel lands again and refunds again | `SettleOnce` |
| `broken/*/cancel-pays-fee.cfg` | a cancel pays the primary | `CancelRefundsBuyer` |
| `broken/*/cancel-to-signer.cfg` | a cancel refunds the buyer's signing address | `SignersHoldNothing` |
| `broken/*/cancel-releases-key.cfg` | a cancel releases the buyer's key | `RefundedNeverReleasedKey` |
| `broken/*/cancel-recorded-reclaimed.cfg` | a cancel is stored as a reclaim | `AuthorizedSteps` |
| `broken/*/returned-relands.cfg` | a returned delivery lands again | `DeliveryFitsStage` |
| `broken/phase-one/late-work-early.cfg` | after a cure, late work settles before deliverBy | `MessageFits` |
| `broken/*/reject-keeps-older.cfg` | an accept or a settlement signed for before a reject lands after it | `MessageFits` |
| `broken/phase-one/older-lands.cfg` | a message that names one delivery lands on the one that replaced it | `MessageFits` |
| `broken/phase-one/early-refund.cfg` | the price goes back while the grace period is open | `AuthorizedMoves` |
| `broken/phase-one/late-after-grace.cfg` | an accept or a settlement lands after the grace period | `AuthorizedMoves` |
| `broken/phase-one/expiry-ignores-grace.cfg` | the escrow's expiry leaves out `rejectGraceSec` | `ExpiryAfterCaptures` |
| `broken/*/grace-never-ends.cfg` | nobody can return the price after the grace period | `FundedSettles` |
| `broken/full/second-capture.cfg` | the primary decides again after the close | `SettleOnce` |
| `broken/full/pay-signer.cfg`, `refund-to-signer.cfg`, `fund-from-signer.cfg`, `early-accept-keeps-fee.cfg` | the phase-one faults of the same names, in the full profile | `EscrowLedger`, `SignersOnlyStake`, `PaymentAddressFunds`, `PaidAsClosed` |
| `broken/full/buyer-only-timeout-offer.cfg` | the buyer-only timeout above, against the full profile's other liveness property | `OfferEnds` |

`broken/*/` means the variant runs in both profiles, one config each. `TypeOK` has no broken config.

**Reach witnesses.** `reach.list` names states the model must reach, one per line. Each is an operator `W_...`
that says "this state is never reached"; `check.sh` runs it as an invariant and requires TLC to violate it. A
witness reads the model's record of the last step, so it names the step that reached the state and the stage the
deal was in before it: a decision after a posted delivery is a different witness from a decision that carried
the delivery. A safety config that passes because the model lost one of these steps loses its witness.

- **Phase one:** every closing row of `docs/audit/state-model.md`, section 9.3 (P06 to P17), by the step that
  closes it; the steps between (an escalation by the primary and by the fallback, the fallback's takeover on time
  and late); the steps phase one adds (an early accept, an accept and a cure that carry the delivery, a
  late-work settlement with its key); the payment address's reclaim on the escrow and the close after it; and a
  close after an actor halted. Also a cure and each way a deal closes after one; a reject that holds the price, by
  each adjudicator, and each way the price then moves; the seller's cancel (P29); and messages that land after their signer halted.
- **Full:** what phase one cuts (an offer's recorded expiry, the default applied in its second step), and some
  shared rows.

The witnesses cover steps, not every interleaving: a step the list does not name can still go missing unseen.

**What became of `broken/late-judge-by.cfg`.** It moved, and it changed meaning. T-337 wrote it as the record of
an open issue (L-6): the 2026-11-04 contract (domain 0.7) took terms whose `judgeBy` falls after the escrow's
expiry. The phase-one contract refuses such terms at funding (`HoldbackRules.sol:222-228` at `74fa299`, ADR-0031
section 6), and core refuses them for
SimChain, so no code this model describes can reach that trace. The variant is now a planted fault like the
others, one config per profile: it removes the refusal and shows that `ExpiryAfterCaptures` would catch its loss.

## Model to code: phase one

`R:` is `contracts/src/HoldbackRules.sol` and `E:` is
`contracts/lib/commerce-payments/src/AuthCaptureEscrow.sol` (the pinned commit `6b0a5ef`). Lines are at the lane's
commit `74fa299`. The mapping was read, not checked by a tool [inferred]. Later refactors on the lane change no
behaviour the model describes and move these lines: RF-2 took the turn, its deadline and its round out of `decide`
into `_turn`, and RF-3 gave each deadline one function. Read the cited lines with
`git show 74fa299:contracts/src/HoldbackRules.sol`. The lane froze on 2026-11-13 at the annotated tag
`contracts-phase-one-1`, whose `contracts/src` equals the deployment record's `commit`. These citations are not yet
pinned at the tag, and `HoldbackRules.sol` differs between the two commits
(`git diff --stat 74fa299 contracts-phase-one-1 -- contracts/src`) [measured, 2026-11-13].

| Model action | Contract function and line |
| --- | --- |
| `Offer` | `agreeAndFund` (`R:202`): the seller's signature over the commitment ID, checked at funding (`R:229`). Nothing is stored before funding |
| `AdjAccept` | `agreeAndFund`: the primary's `Acceptance` signature (`R:230`), unexpired (`R:213`), with `bondReserved` of 0 (`R:216`) |
| `Agree` | `agreeAndFund`: the buyer's `Agree` signature (`R:231`), unexpired (`R:213`) |
| `Fund` | `agreeAndFund`: stage None (`R:211`); before `offerExpiresAt` and `fundBy` (`R:212`); the deadlines strictly in order, one delivery attempt, an escalation window above 0 and an appeal window of 0 (`R:222-228`); `stage = Held` (`R:234`); `ESCROW.authorize` (`R:239`) pulls price + fee from the escrow's payer, `buyerPaymentAddress` (`R:183`), on that address's ERC-3009 signature |
| `Deliver` | `deliver` (`R:247`): stage Held (`R:250`); `_acceptDelivery` (`R:529`): before `deliverBy` (`R:536`), attempt 1 (`R:537`), the seller's signature (`R:539`); `stage = Delivered` (`R:252`) |
| `DecidePrimary` | `decide` (`R:259`): role by stage (`R:276-278`), before `judgeBy` (`R:300`), the seed reveal (`R:303`), the primary's signature (`R:315`); `_firstInstance` (`R:324`). In Held the call first lands the delivery it carries (`R:265-269`), under `_acceptDelivery`'s checks; on `contracts-next` only an accept or a cure may (D85) |
| `DecideFallback` | `decide`: role and deadline `fallbackBy` (`R:279-282`, `R:300`), the beacon round and the seed (`R:304-311`); `_firstInstance` |
| `FirstInstance` with `escalate` | `_firstInstance` (`R:328-333`): `stage = Escalated`, `t1` = now; no money moves |
| `FirstInstance` with accept or reject | `_firstInstance` (`R:334-338`): `stage = Released` or `Refunded`, final when written, with the reason `Decided` and the decider by the decision's role (`R:336`); `_settleDecision` |
| `DecideEscalated` | `decide`: role and deadline `t1 + appealDecideSec` (`R:283-286`, `R:300`), accept or reject only (`R:294`); `_escalationDecision` (`R:342`), which stores the reason `Decided` and the decider `Appeal` (`R:344`) |
| `Settle` | `_settleDecision` (`R:352`). Accept: one capture of the hold with the fee to the decider (`R:356`); the rest goes to the escrow's receiver, `sellerPayoutAddress` (`R:184`, `E:468-471`); the key is released (`R:359`). Reject: a fee-only capture to the decider (`R:361`), then a void (`R:362`), which pays the payer (`E:315`). A key on a reject reverts (`R:299`) |
| `EarlyAccept` | `earlyAccept` (`R:375`): stage Held or Delivered (`R:385`); the buyer's signature (`R:387`); in Held `_acceptDelivery` lands the carried delivery (`R:388`); the price captured to the payout address (`R:395`), the fee voided to the payment address (`R:396`), the key released (`R:400`) |
| `MutualSettle` | `mutualSettle` (`R:409`): the four funded stages (`R:415-417`); no key without a named delivery (`R:419-421`); both signatures (`R:426-427`); `stage = Settled` (`R:433`); `_payOut` (`R:443`): a payout names the payout address or the payment address and nothing else (`R:449`), the payouts sum to the price (`R:453`), the seller's share is a capture (`R:455`), the rest and the whole fee a void (`R:460-462`); the key (`R:436`) |
| `Reclaim` | `reclaim` (`R:473`): stage Held (`R:476`), from `deliverBy` (`R:477`); `_refundAll` |
| `Cancel` | not at `74fa299`; on `contracts-next`, `cancel`: stage Held, before the message's `expiresAt` and `deliverBy`, `deliveryHashOf` zero, the seller's signature; `_refundAll` in the same call |
| `TriggerFallback` | `triggerFallback` (`R:483`): stage Delivered (`R:486`), from `judgeBy` (`R:487`) |
| `TriggerDefault` | `triggerDefault` (`R:496`): from `fallbackBy` (`R:501`) or from `t1 + appealDecideSec` after an escalation (`R:503`); `_refundAll` in the same call (`R:508`) |
| the refund in `Reclaim` and `TriggerDefault` | `_refundAll` (`R:513`): `stage = Refunded` (`R:514`); the void (`R:522`) pays the payer; skipped when the escrow holds nothing after its expiry (`R:518-520`) |
| `Cure` | not at `74fa299`; on `contracts-next`, `decide` with the outcome `OUTCOME_CURE`: `_requireCure` (before `deliverBy`), `H.isValidOutcome` (the primary only), `_returnForCure` (`stage = Held`, `returnedOf`). In Held the call first lands the delivery it carries. `_acceptDelivery` refuses a returned one |
| `Decided` into `Rejected` | on `contracts-next`: `_decidedStage` and `_settleDecision`, which pays the fee and leaves the price held |
| `EarlyAccept` and `MutualSettle` in `Rejected`, `RightSide` | on `contracts-next`: `earlyAccept` and `mutualSettle`, before `_graceEnd`, with `m.afterReject` equal to "the stage is Rejected" |
| `TriggerRefund` | on `contracts-next`: `triggerRefund`, from `_graceEnd`, through `_refundAll` |
| `TickExpiry` | `authorizationExpiry = fallbackBy + appealDecideSec + EXPIRY_MARGIN` (`R:177`, `R:188`); on `contracts-next`, `_escrowExpiry` adds `rejectGraceSec`. A capture reverts from it (`E:277-278`); a void does not check it (`E:304-316`) |
| `CppReclaim` | the escrow's `reclaim` (`E:323`): only the payer may call it, from `authorizationExpiry` (`E:325-326`), and it pays the payer (`E:339`). Outside the rules contract |
| `TickAbs`, `TickEsc` | `block.timestamp` against `Terms.timing` and `Deal.t1` |
| `Crash` | (environment) an actor stops |
| `Expire`, `ApplyDefault` | not in phase one: `~P1` disables each, and the contract has no such function (`R:469-470` says so for the offer's expiry) |
| `OperatorEarlyAccept`, `ReleaseKeyLate` and the other `Bug` branches | none: they exist only in the broken variants |

| Model variable | Contract storage or event |
| --- | --- |
| `esc` | `Deal.stage` (`R:58-65`; `Stage`, `R:23-32`). The model's None, Offered, AcceptedByAdjudicator and Agreed are all `Stage.None` |
| `reason` | `Deal.reason` (`R:63`; `Reason`, `R:38-45`), written in the storage write that closes the deal: a decision (`R:336`, `R:344`), an early accept (`R:393`), a settlement (`R:433`), a reclaim (`R:478`) and a default (`R:508`), the last two through `_refundAll` (`R:514`) |
| `decider` | `Deal.decider` (`R:64`; `Decider`, `R:49-54`): the primary or the fallback by the decision's role (`R:336`), the appeal adjudicator after an escalation (`R:344`); `None` otherwise |
| `via` | none stored: the model's own record of how a deal closed, core's `ReleaseVia` and `RefundVia`. `reason` and `decider` carry the same fact on the contract; the events `Decided`, `JobCompleted`, `Refunded`, `Defaulted` and `MutuallySettled` report it |
| `clk`, `escClk` | `block.timestamp` against `Terms.timing`; `Deal.t1` starts the escalation's window |
| `key` | the `KeyReleased` event (`R:121`, `_releaseKey` `R:558`), always to `t.buyer` |
| `wallet[PayAddr]`, `wallet[PayoutAddr]` | the token balances of `t.buyerPaymentAddress` and `t.sellerPayoutAddress`, the escrow's payer and receiver (`R:183-184`); the `SettlementAddresses` event names both (`R:127`) |
| `wallet` of a signing address that is apart | the token balances of `t.buyer` and `t.seller`, which no step of the contract moves |
| `escrow` | the escrow's `paymentState(hash).capturableAmount` for the deal's `PaymentInfo` (`_paymentInfo`, `R:171`) |
| `fees` | the deciding adjudicator's token balance (the fee capture, `R:356`, `R:361`) |
| `cppExp` | `block.timestamp >= authorizationExpiry` (`R:188`) |
| `cppRec` | the escrow's `paymentState` after the payer's `reclaim`: nothing capturable, read in `_refundAll` (`R:519-520`) |
| `moves`, `out`, `down`, `act` | none: a counter, the ledger, the crashed actor and history |

**Where the model's shape differs from the contract's.** The model takes the offer, the acceptance and the
agreement as three steps before `Fund`; the contract checks the three signatures in the one call that funds. The
model's absolute clock stops at the deadline the current state can use.

## Model to code: full profile

`S:` is `packages/core/src/state.ts` and `Sim:` is `packages/settlement/sim/simchain.ts`, at `74fa299`; both files
have changed since, so the lines are those of that commit. SimChain steps core's `step` and then posts the money.

| Model action | Core and SimChain |
| --- | --- |
| `Offer` | `offer()` (`S:216`) |
| `AdjAccept` | `step` `adjudicator_accept` → `adjudicatorAccept` (`S:262`) |
| `Agree` | `step` `agree` → `agree` (`S:293`) |
| `Fund` | `step` `fund` → `fund` (`S:312`): the authorization comes from the payment address (`S:320`); SimChain posts the hold (`Sim:803`) |
| `Deliver` | `step` `deliver` → `deliver` (`S:345`) |
| `DecidePrimary`, `DecideFallback` | `step` `decide` in Delivered or FallbackJudging → `firstInstance` (`S:438`); SimChain's `decide` pays the payout or the payment address and the fee (`Sim:841`) |
| `DecideEscalated` | `step` `decide` in Escalated → `escalationDecision` (`S:486`) |
| `EarlyAccept` | `step` `early_accept` in Delivered (`S:673`); SimChain posts the price to the payout address and the fee back to the payment address (`Sim:747`) |
| `MutualSettle` | `step` `mutual_settle` → `mutualSettle` (`S:608`), `lateDelivery` in Held (`S:596`); SimChain's `mutualSettle` (`Sim:918`) |
| `Cure` | `step` `decide` in Delivered with the outcome `cure` → `cureProblem`, `returnForCure` (by name: newer than `74fa299`) |
| `EarlyAccept` in Held and in Rejected | `earlyAcceptOf`, with `sideOfReject` (by name) |
| `TriggerRefund` | `step` in Rejected, from `graceEndsAt` (by name) |
| `Expire` | `step` `expire` (`S:659`, `S:715`); TimeoutKind `expire_offer`, which on a chain is the operators' clock record with no transaction (the on-chain record is not in phase one) |
| `Reclaim` | `step` `reclaim` (`S:666`); SimChain refunds the payment address (`Sim:975`) |
| `TriggerFallback` | `step` `trigger_fallback` (`S:683`) |
| `TriggerDefault`, `ApplyDefault` | `step` `trigger_default` (`S:690`, `S:697`) and `apply_default_outcome` (`S:704`); SimChain refunds the payment address (`Sim:988`). At that commit SimChain also paid the seller from the liable bonds; the model has no bonds |
| `TickExpiry`, the `~cppExp` guards | SimChain's `beforeCaptureExpiry` (`Sim:602`), which refuses a payment to the seller from `authorizationExpiry` as the escrow does |
| `CppReclaim` | none on SimChain, which has no escrow contract beside it. The full profile keeps the step so that its properties cover the reclaim too |

SimChain's phase-one profile (genesis `profile: 'phase_one'`) follows the phase-one column above (crow#1010):

- **Default:** the `default` trigger steps `trigger_default` and `apply_default_outcome` in one submission and
  posts no bond compensation, as `HoldbackRules.triggerDefault` does. `Defaulted` is never stored. A later
  `apply_default` changes nothing, as on `EvmSettlement`.
- **Funding:** refused from `offerExpiresAt`, as `agreeAndFund` refuses.
- **Expiry:** the on-chain record is not in phase one. `expire_offer` marks an unfunded offer `Expired` as the
  operators' clock record, as on `EvmSettlement`; the contract stores nothing for that deal (`Stage.None`), so
  `PhaseOneCuts` still holds for the contract's stage. A funded deal never reaches `Expired`.

`packages/settlement/sim/properties.test.ts` checks these on random interleavings.

Core's own `phase_one` profile keeps core's shape: a default in two steps, a delivery as its own step, funding
until `fundBy`. The EVM adapter maps the contract's single calls onto those steps. The model's phase-one profile
follows the contract.

## Run times

A dated measurement, not a standing figure [measured on 2026-12-12, one run each of `safety`, `broken/` and `live-`].
Machine: Apple silicon, 8 cores, 16 GB; TLC 2.19 from tla2tools v1.7.4 with 8 workers, on the pinned Temurin 21 JRE.
All 152 configs met expectations, in about 9 minutes together.

| What | Full profile | Phase-one profile |
| --- | --- | --- |
| Safety, no actor halted | 4 s and 5 s (2 configs); 71,928 distinct states each, depth 30 | 3 s or 4 s (4 configs); 64,999 distinct states each, depth 29 |
| Safety, any one actor halting | 25 s; 647,352 distinct states, depth 31 | 22 s; 584,991 distinct states, depth 30 |
| Safety, messages signed ahead, any one actor halting | 5 s; 146,700 distinct states, depth 20 | 4 s; 141,723 distinct states, depth 19 |
| Liveness, one config per halted actor | 21 s to 24 s each; 129,391 to 158,957 distinct states, depth 31 | 11 s to 15 s each; 116,248 to 143,708 distinct states, depth 30 |

The 66 broken variants took 77 s together, and the 60 reach witnesses about 1 s each.
