----------------------------- MODULE KeyRelease -----------------------------
(***************************************************************************)
(* Which key a payment releases (ADR-0046; hold.md 8.3 to 8.8). One deal,   *)
(* on the contract. Holdback.tla covers the money, the deadlines and the    *)
(* halted actors; its `key` says only that some key went to the buyer. This *)
(* model says which one, so that file stays cheap to check.                 *)
(*                                                                          *)
(* A key is "opens" (it opens the work for this buyer) or "wrong". The      *)
(* seller's signed delivery commits one of them, or "none". The seller may  *)
(* commit anything. rule is what the terms name: "both" is                  *)
(* on_decision_and_key, "decision" is on_decision. honest is the set of     *)
(* deciders that run the key check; any other decider signs what it likes.  *)
(***************************************************************************)
EXTENDS Naturals

CONSTANTS Bug

Keys == {"opens", "wrong"}
Adjs == {"primary", "fallback", "appeal"}
Bugs == {"none", "accept_any_key", "on_decision_replaces", "empty_falls_back", "early_any_key", "check_skipped"}
ASSUME Bug \in Bugs

VARIABLES rule, honest, stage, commits, late, released, via

vars == <<rule, honest, stage, commits, late, released, via>>

Open == {"Held", "Delivered", "FallbackJudging", "Escalated", "Rejected"}
Closed == {"Released", "Refunded", "Settled"}

Init ==
  /\ rule \in {"both", "decision"}
  /\ honest \in SUBSET Adjs
  /\ stage = "Held" /\ commits = "none" /\ late = FALSE /\ released = "none" /\ via = "open"

\* Only a key the delivery commits, when it commits one. Where it commits none, the key a decider carries, and only
\* under on_decision (HoldbackRules.decide).
DecisionReleases(k) ==
  \/ Bug = "accept_any_key"
  \/ k = commits
  \/ (rule = "decision" /\ (commits = "none" \/ Bug = "on_decision_replaces"))
  \/ (commits = "none" /\ Bug = "empty_falls_back")

\* An early accept and a settlement with the key, under either rule (_requireCommittedKey).
PartyReleases(k) == k = commits \/ Bug = "early_any_key"

\* What a decider that runs the check finds: a wrong key, or none where the terms need one.
Defect == commits = "wrong" \/ (commits = "none" /\ rule = "both")

Turn(a) == CASE a = "primary" -> stage = "Delivered"
             [] a = "fallback" -> stage = "FallbackJudging"
             [] OTHER -> stage = "Escalated"

Deliver(k) ==
  /\ stage = "Held" /\ ~late
  /\ stage' = "Delivered" /\ commits' = k
  /\ UNCHANGED <<rule, honest, late, released, via>>

DeliverByPasses ==
  /\ ~late /\ stage \in Open
  /\ late' = TRUE
  /\ UNCHANGED <<rule, honest, stage, commits, released, via>>

Accept(a, k) ==
  /\ Turn(a) /\ DecisionReleases(k)
  /\ (a \in honest /\ Bug # "check_skipped") => (~Defect /\ k = "opens")
  /\ stage' = "Released" /\ released' = k /\ via' = a
  /\ UNCHANGED <<rule, honest, commits, late>>

\* Before deliverBy an honest primary returns a defect instead of rejecting it.
Reject(a) ==
  /\ Turn(a)
  /\ ~(a = "primary" /\ a \in honest /\ Defect /\ ~late)
  /\ stage' = "Rejected"
  /\ UNCHANGED <<rule, honest, commits, late, released, via>>

Cure ==
  /\ stage = "Delivered" /\ ~late
  /\ stage' = "Held"
  /\ UNCHANGED <<rule, honest, commits, late, released, via>>

Escalate(a) ==
  /\ a # "appeal" /\ Turn(a) /\ (a \in honest => ~Defect)
  /\ stage' = "Escalated"
  /\ UNCHANGED <<rule, honest, commits, late, released, via>>

\* The buyer alone, in Delivered or in the grace period.
EarlyAccept(k) ==
  /\ stage \in {"Delivered", "Rejected"} /\ PartyReleases(k)
  /\ stage' = "Released" /\ released' = k /\ via' = "buyer"
  /\ UNCHANGED <<rule, honest, commits, late>>

SettleWithKey(k) ==
  /\ stage \in {"Delivered", "FallbackJudging", "Escalated", "Rejected"} /\ PartyReleases(k)
  /\ stage' = "Settled" /\ released' = k /\ via' = "parties"
  /\ UNCHANGED <<rule, honest, commits, late>>

SettleWithoutKey ==
  /\ stage \in Open
  /\ stage' = "Settled" /\ via' = "parties"
  /\ UNCHANGED <<rule, honest, commits, late, released>>

Takeover ==
  /\ stage = "Delivered" /\ late
  /\ stage' = "FallbackJudging"
  /\ UNCHANGED <<rule, honest, commits, late, released, via>>

\* The reclaim, the default and the refund after the grace period.
Timeout ==
  /\ (stage = "Held" /\ late) \/ stage \in {"FallbackJudging", "Escalated", "Rejected"}
  /\ stage' = "Refunded" /\ via' = "timeout"
  /\ UNCHANGED <<rule, honest, commits, late, released>>

Next ==
  \/ \E k \in Keys \cup {"none"} : Deliver(k)
  \/ DeliverByPasses \/ Cure \/ Takeover \/ Timeout \/ SettleWithoutKey
  \/ \E a \in Adjs : (Reject(a) \/ Escalate(a))
  \/ \E a \in Adjs, k \in Keys : Accept(a, k)
  \/ \E k \in Keys : (EarlyAccept(k) \/ SettleWithKey(k))

Spec == Init /\ [][Next]_vars /\ WF_vars(DeliverByPasses) /\ WF_vars(Takeover) /\ WF_vars(Timeout)

TypeOK ==
  /\ rule \in {"both", "decision"} /\ honest \subseteq Adjs /\ late \in BOOLEAN
  /\ stage \in Open \cup Closed
  /\ commits \in Keys \cup {"none"} /\ released \in Keys \cup {"none"}
  /\ via \in Adjs \cup {"open", "buyer", "parties", "timeout"}

-----------------------------------------------------------------------------
\* A key the delivery commits is the only one a payment releases, under either rule and whoever releases it.
ReleasedKeyIsCommitted == (released # "none" /\ commits # "none") => released = commits

\* Terms that say on_decision_and_key never fall back: a delivery that commits no key releases none.
NoKeyMeansNoRelease == (rule = "both" /\ commits = "none") => released = "none"

\* Where the delivery commits none, only a decider releases a key, and only under on_decision.
OnlyADeciderMakesAKey == (released # "none" /\ commits = "none") => (rule = "decision" /\ via \in Adjs)

\* A decider that runs the check never pays for a key that does not open the work.
DecidedKeyOpens == via \in honest => released = "opens"

\* An accept always hands the buyer a key.
AcceptCarriesAKey == stage = "Released" => released # "none"

\* A refund releases no key.
RefundKeepsTheKey == stage = "Refunded" => released = "none"

EveryDealEnds == <>(stage \in Closed)

\* Reach witnesses: each is false somewhere, so the properties above are about behaviour that happens.
NeverPaidForAWrongKey == ~(stage = "Released" /\ released = "wrong" /\ via = "buyer")
NeverPaidAfterADefect == ~(stage = "Released" /\ via = "primary" /\ released = "wrong" /\ "primary" \notin honest)
NeverMadeByTheDecider == ~(stage = "Released" /\ commits = "none")
NeverCuredThenPaid == ~(stage = "Released" /\ via \in honest /\ late = FALSE)
=============================================================================
