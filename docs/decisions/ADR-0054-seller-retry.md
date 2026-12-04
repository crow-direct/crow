# ADR-0054: A seller may redeliver during the grace period, as the terms allow

- **Status:** Proposed, 2026-11-30. Open point 1 answered by Rafa the same day: "the protocol must honour a retry whenever the terms allow one, and the terms may still allow none. -- agree". Points 2 to 7 wait for his answers; nothing is built. Ships with the next contract version, with ADR-0048.
- **Date:** 2026-11-30
- **Raised by:** Rafa, 2026-11-30: "the protocol must accept at least one retry from seller if initial judgement failed and users have the option of agreeing a grace period." The grace period is ADR-0048 (accepted); this record is the retry.
- **Research:** `docs/research/2026-11-30-seller-retry.md`, an independent pass at the highest effort (Fable), read at the code of this branch.
- **Builds on:** ADR-0001, ADR-0006, ADR-0018, ADR-0022, ADR-0029, ADR-0036, ADR-0046, ADR-0048; D26, D28, D29, D31, D32.
- **Amends when accepted:** ADR-0031 section 6 and ADR-0007 (resubmission returns with the grace period, not with `settle_after_window`); the fee-per-attempt line in `docs/judgment-and-defenses.md`.

## Context

- **Today a seller has one delivery** [measured]. The phase-one contract refuses `maxSubmissions` other than 1 (`HoldbackRules.agreeAndFund`, `ONLY_ATTEMPT`). ADR-0007 gives the reason: a reject refunds at once, so nothing stays held for a second attempt.
- **ADR-0048 changes that** [measured]. With a grace period above 0, a reject holds the price in a `Rejected` stage. The buyer may accept, or both may settle, before a timeout refunds.
- **The primary has one seed per deal, and its first decision publishes it** [measured, `HoldbackRules.sol:252`, `:265`; `apps/adjudicator/src/service.ts:437-438`]. A second attempt judged under that seed would be judged by a panel anyone could compute in advance.

## Decision

1. **The term.** `timing.maxSubmissions` counts the deliveries the seller may post, 1 to 255 (the signed `uint8`; D31). Settlement refuses 0, and refuses a count above 1 with `rejectGraceSec` 0, since those terms promise a retry that cannot happen. Silent terms get 1.
2. **The move.** In `Rejected`, before the grace period ends, with an attempt left, the seller posts a new signed delivery whose `attempt` is the last plus 1. Anyone may relay it. The deal returns to `Delivered`, and the new delivery's hash replaces the stored one.
3. **Judging the retry.** Every move from `Delivered` works as on the first attempt: decide, early accept, settle, fallback, escalate, default. The same three adjudicators judge in the same order, under the bound policy and registry. A reject of a later attempt returns to `Rejected` with a full grace period. After the last attempt, `Rejected` is ADR-0048 as written.
4. **Deadlines.** The retry window is the grace period. A later attempt's judging windows are the terms' own, counted from the redelivery's time `x`: the primary decides before `x + (judgeBy − deliverBy)`, the fallback before `x + (fallbackBy − deliverBy)`; an escalation keeps `appealDecideSec`. The escrow's expiry grows by the extra attempts' windows and grace periods; a sum the binding cannot represent is refused.
5. **The fee.** One adjudicator's fee per deal. The first accept or reject pays it to its decider; later attempts move the price only. The hold does not grow with the count, so a seller cannot burn the buyer's fees with junk, and an adjudicator earns nothing more by rejecting.
6. **The primary's seed.** The acceptance's `seedCommitment` becomes the end of a hash chain: the seed of attempt k hashes k times to it, so revealing one attempt's seed reveals nothing about the next. Settlement hashes `attempt` times before the check. The fallback's and appeal adjudicator's beacon seeds already include the attempt. Each commitment, role and attempt has one seed, fixed before its delivery lands; no panel is drawn twice.
7. **Keys.** Each attempt is its own delivery with its own key commitment. Every decision, early accept and settlement names the latest posted delivery. A rejected attempt's key is never released.
8. **Defaults in Crow's tools.** Rubric deals get 2 attempts with the one-day grace period; deals decided by checks alone get 1.

## What changes

- **Next contract version** (the frozen phase-one contracts do not change): the term check; `deliver` takes `Rejected`; shifted deadlines in the turn and timeout logic; the seed chain; the expiry; one stored time; the fee paid at most once. No new entry point, no event removed. Estimated 500 to 900 bytes of contract size [guessed].
- **Signed types:** none for the retry. The domain moves anyway for ADR-0046's and ADR-0048's fields.
- **Schema:** with ADR-0048's version bump. If open point 5 is yes, the cap of 3 becomes 255 for `maxSubmissions` and `attempt`. The state read gains the redelivery deadline.
- **Core, SimChain, EVM adapter, operator API, adjudicator, formal model, fixtures:** listed in the research note, "What changes where". No new API route.
- **The seed (`protocol.md` in the spec repository, pinned in `spec/protocol.pin.json`):** section 7 states these rules marked "(proposed)" until Rafa accepts.

## Open points for Rafa

Each has the research's recommended answer.

1. **May a deal's terms still say one attempt?** **Answered yes by Rafa, 2026-11-30.** Recommended: yes. Rafa's sentence reads two ways: every deal must allow a retry, or the protocol must honour a retry whenever the terms give one. The research recommends the second, with Crow's tools writing 2 by default. A mandatory minimum cannot bind (a pair that wants none signs a 1 s grace period), and it would make the grace period mandatory too (D31, D28).
2. **Do Crow's tools write 2 attempts on rubric deals?** Recommended: yes.
3. **Is the retry window the grace period itself?** Recommended: yes, one number.
4. **Is a retry judged with no second fee?** Recommended: yes.
5. **Does the cap of 3 attempts become 255?** Recommended: yes (D31); an operator may warn.
6. **Does the primary judge each retry first, under a seed committed per attempt (the hash chain)?** Recommended: yes. The alternative, a beacon seed for the primary's retry, costs about 136,500 gas and the beacon margin.
7. **Do ADR-0031 section 6 and ADR-0007 change to say resubmission returns with the grace period?** Recommended: yes.

## Alternatives considered

- **A negotiated retry only, through a settlement both parties sign in the grace window.** No protocol change; the seller has no right to cure.
- **A buyer-consented reopen message.** A new signed type, and the buyer can block every retry.
- **The hold grows to price plus a fee per attempt.** Pays judges for every attempt; lets a seller burn the buyer's fees and rewards rejects.
- **Wait for `settle_after_window`.** Ties the retry to a mode with no key-release design.

## Litmus tests

- **Neutrality:** passes. A seller offline ends at the grace timeout; an adjudicator offline leaves the fallback and the default; an operator that refuses a redelivery is bypassed by direct submission.
- **The hold:** passes. The hold does not grow; every path ends at a timeout anyone can trigger; settle-once holds.
- **Defended judgment:** passes. Each attempt gets its own seed fixed before its delivery, so no panel is re-rolled; a seller gets N draws, which the buyer chose by signing N (D28, D32).
