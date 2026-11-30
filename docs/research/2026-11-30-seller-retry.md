# A seller's retry after a failed judgment

- **For:** T-638 and the proposed ADR-0054. **Date:** 2026-11-30.
- **Read at:** commit `15076f9a`, branch `t-638-protocol-spec`. The branch moved to `55209cb5` meanwhile; that changed `spec/` and docs only, no contract, schema or package file [measured, `git diff --stat`]. `spec/protocol.md` there lists the redelivery as proposed. Nothing was run.
- **Labels:** measured (I read it at the cited line; a figure another record measured is cited as that record's), inferred, guessed.

## Answer

**Honour `timing.maxSubmissions` inside ADR-0048's `Rejected` stage.** After a reject, while the grace period runs and an attempt is left, the seller may post a new delivery. The deal goes back to `Delivered`, and the same three adjudicators judge it in the same order, under a fresh seed, with windows counted from the redelivery. The retry is a right the terms give: settlement must honour any count, Crow's tools write 2 on rubric deals, and terms may still say 1. It adds no signed field and no message type, keeps the hold at price plus one fee, and ships in the next contract version with ADR-0046 and ADR-0048.

**Confidence:** high (about 85%) on that shape. Medium (about 60%) on two details: one fee per deal, and the primary's seed rule.

## Facts today

1. **The contract takes one delivery** [measured]. `agreeAndFund` refuses `maxSubmissions` other than 1 (`contracts/src/HoldbackRules.sol:47`, `:176`). `deliver` needs stage `Held` (`:210`). `_acceptDelivery` needs attempt 1 before `deliverBy` (`:544-545`).
2. **A reject empties the hold in its own transaction** [measured]: the fee to the decider, the price back to the buyer (`:303`, `:332-333`). ADR-0007 (line 19) and ADR-0031 section 6 (line 136) give that as the reason resubmission waits for `settle_after_window`.
3. **ADR-0048 removes that reason** [measured in ADR-0048 section 2]. With `rejectGraceSec` above 0, a reject pays the fee and holds the price in `Rejected`.
4. **The signed types already carry the count and the attempt** [measured]. `Timing` has `uint8 maxSubmissions` (`contracts/src/HoldbackTypes.sol:208-209`). `Delivery`, `Decision` and `EarlyAccept` have `uint8 attempt` (`:101`, `:118`, `:140`). ADR-0029 (line 62) says a later attempt overwrites the stored delivery hash.
5. **The schema allows 1 to 3** [measured]: `spec/schemas/commitment.schema.json:326-330`, `club.schema.json:109-113`, `delivery.schema.json:21-25`.
6. **Core refuses more than 1 on every profile** [measured]: `packages/core/src/parse.ts:132-134`, `state.ts:274` and `:381`, `types.ts:174`. `prepare/offer` always writes 1 (`apps/operator/src/terms.ts:149`).
7. **The primary has one seed per deal, and its first decision publishes it** [measured]. The contract checks the preimage of one `seedCommitment` (`HoldbackRules.sol:252`) and emits the seed (`:265`). The reference primary derives it from the commitment ID alone (`apps/adjudicator/src/service.ts:437-438`). The seed fixes the seats and each judge's data boundary and canary (`packages/judgment/src/panel.ts:22`, `:84-89`). Only the fallback's and the appeal adjudicator's seeds hash the attempt (`HoldbackTypes.sol:470-473`). A second attempt under the same seed would let the seller read the boundary before it writes the work [inferred].
8. **The adjudicator service already keys a panel by attempt** [measured]: `service.ts:271`.
9. **One fee per deal** [measured]. An accept or a reject pays it to the decider; an escalation pays nothing (`HoldbackRules.sol:327`, `:332`). ADR-0014 section 3 (lines 67 and 95) planned a per-attempt fee that the seller forfeits. No seller money sits in the hold.
10. **The escrow's expiry is fixed at funding** [measured]. It is `fallbackBy + appealDecideSec + EXPIRY_MARGIN` (`HoldbackRules.sol:495-497`), and the escrow refuses captures from it (`contracts/lib/commerce-payments/src/AuthCaptureEscrow.sol:277-278`).
11. **Room** [measured in `docs/audit/README.md:156`]: `HoldbackRules` is 20,839 bytes of 24,576. ADR-0046, ADR-0048, D85's two fixes and this share the 3,737 bytes left.

## Options compared

| Option | Neutrality (ADR-0001) | The hold (ADR-0002) | Defended judgment (ADR-0006) | D26, D28, D31, D32 | Verdict |
| --- | --- | --- | --- | --- | --- |
| **(a) A settlement both sign in the grace period, then a new deal.** No change beyond ADR-0048 | Passes | Passes | Unchanged | The buyer can refuse, so the seller has no right. Six signatures and a second funding of about 572,704 gas [measured in ADR-0048, Context] | The answer on the frozen contracts. It does not meet Rafa's request |
| **(b) `maxSubmissions` honoured in `Rejected`** | Passes. A redelivery needs only the seller's signature, and every stage keeps a timeout anyone triggers | Passes. The price stays locked, and the expiry is a sum fixed at funding | Passes if every attempt gets a fresh seed (fact 7). Each attempt is one more draw for the same work | D31 and ADR-0015: the count is a term. D28: the buyer agreed to it. D26: the loss stays within the price and the signed windows | **Recommended** |
| **(c) A reopen message the buyer signs each time** | Passes | Passes | As (b) | A new signed type, and a veto over a right the terms gave (D28). It adds nothing to (a) | Rejected |
| **(d) Wait for `settle_after_window`** | No change now | No change now | No change now | That mode is Phase 4 and needs its own key-release design (ADR-0012). ADR-0048 already holds the price | Rejected. Amend ADR-0031 section 6 and ADR-0007 |
| **(e) A minimum of two attempts on every deal** | Passes | Passes. Every reject waits | Every buyer takes the second draw | Against D31. It cannot bind: a pair that wants no retry signs a 1 s window. A retry needs a window, so the grace period becomes mandatory too | Rejected. Open point 1 |

Why (b) and ADR-0048 together: both of ADR-0048's moves need the buyer's signature. The retry is the one move a wrongly rejected seller can make alone [inferred].

## Recommended design

**1. The term.** `timing.maxSubmissions` is the count of deliveries the seller may post, 1 to 255 (the `uint8` the signed type carries; D31). The name stays, because it is signed today.

- Settlement refuses 0. It refuses a count above 1 with `rejectGraceSec` 0: those terms promise a retry that cannot happen, the reason ADR-0031 section 6 gave for today's refusal.
- Silent terms get 1. Crow's tools write 2 with the one-day grace period on rubric deals, and 1 on deals decided by checks alone, as ADR-0048 open point 4 settled the grace default.
- A club may narrow the count. An adjudicator that will not judge retries posts no acceptance (D29).

**2. The stages.** ADR-0048's `Rejected` gains one move. No stage and no entry point is new.

| Move | Who signs | When | Result |
| --- | --- | --- | --- |
| Redeliver, through `deliver` | The seller; anyone relays | `Rejected`, before the grace period ends, with an attempt left; the delivery's `attempt` is the last one plus 1 | `Delivered`; the new delivery's hash replaces the stored one |

- From `Delivered` every move works as on the first attempt: decide, early accept, settle, fallback, escalate, default.
- A reject of a later attempt returns to `Rejected` and starts a full grace period. After the last attempt, `Rejected` is ADR-0048 as written.
- A default and a reclaim still refund at once. Nobody rejected, so no period and no retry follow (ADR-0048 section 8).
- A buyer's early close of the period (ADR-0048 open point 5) stays out: it would cancel the retry.

**3. Deadlines.** The seller redelivers before the reject's block time plus `rejectGraceSec`. The retry window is the grace period: one number.

- A later attempt's judging windows are the terms' own, counted from the redelivery's block time `x`. The primary decides before `x + (judgeBy − deliverBy)`. The fallback takes over from then and decides before `x + (fallbackBy − deliverBy)`. An escalation keeps `appealDecideSec`.
- The contract stores `x` in the deal's word, which has 40 spare bits (`contracts/src/IHoldbackRules.sol:113-120`) [inferred from the field widths].
- **The escrow's expiry** becomes `fallbackBy + appealDecideSec + N × rejectGraceSec + (N − 1) × (fallbackBy − deliverBy + appealDecideSec) + EXPIRY_MARGIN`, with N the count. It uses integers only. A sum above 48 bits is refused as unrepresentable, as today.
- Example with `prepare/offer`'s windows of 300 s each (`terms.ts:30-37`) and a grace period of 86,400 s: one attempt gives `fallbackBy` plus 86,700 s, and two give `fallbackBy` plus 174,000 s. The retry adds 87,300 s, about one day, to the longest possible hold [inferred, computed from the formula].

**4. The fee.** One fee per deal, as today. The first accept or reject pays it to its decider (ADR-0048 section 2). Later attempts move the price only.

- The hold stays price plus fee. The rule adds no arithmetic and no rate, so ADR-0022 has nothing new to check.
- The adjudicator consents through its acceptance. It signs the commitment ID, which hashes the count (`HoldbackTypes.sol:326`, `:343`) [measured], and it prices a deal of N attempts as a whole.
- Not chosen: a hold of price plus fee times N from the buyer. A seller could burn the buyer's extra fees with junk, and an adjudicator would earn more by rejecting first. After a panel fault it would pay the adjudicator twice for its own fault [inferred].
- The cost: a later attempt's decider earns nothing, so a retry's judging rests on the adjudicator that took the fee. If every adjudicator stays silent, the deal defaults and the buyer gets the price back.
- ADR-0014's fee that the seller forfeits needs seller money in the protocol, so it waits for party bonds.

**5. Who judges, and the seed.** The turn order starts again: the primary, then the fallback, with the appeal adjudicator on an escalation. A retry is judged as a first delivery is, under the same bound policy and registry.

- **Fallback and appeal adjudicator:** `panelSeed(id, role, attempt, beacon value)`, as today. The fallback's round follows the shifted primary deadline.
- **Primary:** its acceptance commits to one seed per attempt, as a hash chain. The seed of attempt k hashes k times to `seedCommitment`, so revealing the first seed tells nobody the second. The contract hashes `attempt` times before the check at `HoldbackRules.sol:252`. It stores nothing new, and no signed type changes.
- **Not chosen for the primary: a beacon round after the redelivery.** It adds about 136,500 gas [measured in ADR-0018, line 118] and the beacon margin, 29 s on Sepolia (`contracts/deployments/sepolia.json:20`) [measured]. A seller that colludes with a validator holding three slots in a row could choose its redelivery after reading the seed [inferred from ADR-0032 section 6, residual 1].
- **No re-roll.** Each commitment, role and attempt has one seed, fixed before the delivery lands, and one panel. Identical work posted again is a second draw, so the count stays the buyer's choice.

**6. Keys and the delivery.** Each attempt is its own signed `Delivery`, with its own ciphertext, key commitment and hash.

- Every decision, early accept and settlement names the posted delivery, which is the latest. One that names an earlier attempt is refused (`HoldbackRules.sol:237`, `:359`, `:390`) [measured].
- In `Rejected` the buyer's accept names the rejected delivery (ADR-0048 section 3). If a redelivery lands first, that accept is refused and the buyer loses nothing.
- An accept releases the key the accepted delivery committed (ADR-0046). A rejected attempt's key is never released.
- No decision carries a later attempt, which keeps D85's fix simple.

**7. Abuse and its bounds.**

- **A seller stalling with junk** delays the refund by at most the expiry sum above. It takes no money, because the fee is fixed.
- **A seller searching for a pass** gets N draws. A buyer's chance of paying for bad work rises about N-fold [inferred]. The buyer signs N (D28, D32).
- **A buyer** cannot force a reject or block a redelivery: judgment needs nothing from it.
- **An adjudicator** gains no fee by rejecting. One that skips the retry leaves the fallback and the default.
- **An operator** that refuses a redelivery is bypassed: the seller submits it directly.

## What changes where

- **Contract, next version** (the frozen phase-one contracts do not change): the term check in `agreeAndFund`; `deliver` and `_acceptDelivery` take `Rejected`; `_turn`, `triggerFallback` and `triggerDefault` read the shifted deadlines; the primary's seed check hashes `attempt` times; `_escrowExpiry`; one stored time; the fee counts as held only before the first accept or reject (`earlyAccept`, `_payOut`, `_refundAll`). It adds no entry point and removes no event. Size is the risk: 500 to 900 bytes [guessed] of the 3,737 left.
- **Signed types:** none changes for the retry. The domain moves to 0.9 anyway, for ADR-0046's and ADR-0048's fields.
- **Schema:** the same version bump as ADR-0048. If open point 5 is yes, the maximum of 3 becomes 255 in five places: `maxSubmissions` in the terms and the rulebook, and `attempt` in the delivery, the judgment record and the state read. The state read gains the redelivery deadline and the current attempt's deadlines.
- **Core:** a profile for the next version; the parser and `types.ts` take the count; `deliver` from `Rejected`; per-attempt deadlines, the seed chain, the fee rule and the expiry. The `phase_one` profile keeps 1.
- **SimChain:** the same, through core. The full profile keeps 1 until appeals return to a chain.
- **EVM adapter and operator API:** `POST /v1/commitments/{id}/deliveries` takes `Rejected`; `prepare/delivery` fills the next attempt; `prepare/offer` takes a count; the timeout relays use the shifted deadlines. No route is new.
- **Adjudicator service:** the seed chain and the decline rule. Its per-attempt keys exist.
- **Formal model and fixtures:** an attempt counter, a fee paid at most once, and liveness with each actor halted. Fixtures: `retry-accepted`, `retry-rejected-refunds`, `neutrality.retry-seller-offline`, `neutrality.retry-primary-offline`, `neutrality.retry-operator-offline`, `attack.redeliver-after-grace`, `attack.redeliver-beyond-count`, `attack.retry-seed-from-first-reveal`, `attack.decision-names-old-attempt`.
- **Records to amend when accepted:** ADR-0031 section 6 and ADR-0007 line 19, and the T6 row of `docs/judgment-and-defenses.md`, which says "a fee per attempt".

## Open points for Rafa

1. **May a deal's terms still say one attempt?** Recommended: yes. How to put it to him: "Your sentence reads two ways: every deal must allow a retry, or the protocol must honour a retry whenever the terms give one. I recommend the second, with Crow's tools writing two attempts by default." Three reasons. A minimum cannot bind, because a pair that wants no retry signs a 1 s window. A retry needs a window, so a mandatory retry makes the grace period mandatory, which the same sentence leaves optional. On 2026-11-25 he settled the grace default the same way (ADR-0048 open point 4).
2. **Do Crow's tools write two attempts on every rubric deal?** Recommended: yes, with the one-day grace period.
3. **Is the retry window the grace period itself?** Recommended: yes, one number.
4. **Is a retry judged with no second fee?** Recommended: yes. The alternative holds price plus fee times N from the buyer.
5. **Does the cap of 3 attempts give way to the 255 the encoding holds?** Recommended: yes (D31). An operator may warn.
6. **Does the primary judge each retry first, under a seed it committed per attempt?** Recommended: yes. The alternative is a beacon seed.
7. **Do ADR-0031 section 6 and ADR-0007 change to say resubmission returns with the grace period?** Recommended: yes.
