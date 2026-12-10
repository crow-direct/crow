----------------------------- MODULE Holdback -----------------------------
(***************************************************************************)
(* The commitment state machine of packages/core/src/state.ts, in          *)
(* guaranteed_on_decision mode, as a spec that the rules contract and      *)
(* SimChain are checked against.                                           *)
(*                                                                          *)
(* Two profiles, one specification (T-376). Profile is core's              *)
(* SettlementProfile (state.ts):                                           *)
(*   "full"      what SimChain runs: a recorded offer expiry, agreeing and *)
(*               funding as two steps before fundBy, and a default in two  *)
(*               steps.                                                    *)
(*   "phase_one" what contracts/src/HoldbackRules.sol settles (ADR-0031,   *)
(*               ADR-0033): no Expire step, a default in one call, funding *)
(*               until offerExpiresAt, and a delivery that an early accept *)
(*               or the primary's decision may carry in Held.              *)
(* Every action both profiles share is written once. P1 gates what differs, *)
(* so a search for "P1" lists every difference. The invariant PhaseOneCuts *)
(* states what the phase-one profile never reaches.                        *)
(*                                                                          *)
(* Actors: buyer, seller, primary / fallback / appeal adjudicators, an      *)
(* operator node, the randomness beacon, the buyer's payment address when  *)
(* it is apart from the buyer, and "anyone" (the permissionless timeout    *)
(* trigger). Named actors get no fairness: each may stop at any time.      *)
(* Halted names one actor that is certain to stop at some point (Crash,    *)
(* weakly fair) and acts no more after it; "any" lets the check choose the *)
(* actor. Only the "anyone" triggers and the passage of time are weakly    *)
(* fair. A signature is "the named actor took the step": a step that needs *)
(* a signature needs that actor not crashed, and the property Signed holds *)
(* every step to the signers it records.                                   *)
(*                                                                          *)
(* Time: each commitment's absolute deadlines are strictly ordered         *)
(* (timing.ts: offerExpiresAt < fundBy < deliverBy < judgeBy < fallbackBy; *)
(* HoldbackRules.agreeAndFund refuses any other order), so clk[c] counts   *)
(* how many have passed. The relative deadline (the escalation's           *)
(* appealDecideBy) starts at the escalation and has its own counter.       *)
(* Every tick is a separate step, so every interleaving of deadlines       *)
(* across commitments and actions is explored: an action is on time iff    *)
(* its deadline has not passed (at < deadline); a timeout fires iff it     *)
(* has (at >= deadline).                                                   *)
(*                                                                          *)
(* Money (ADR-0033): the buyer and the seller sign; two addresses named in *)
(* the terms hold the money. PayAddr (buyerPaymentAddress) funds the hold  *)
(* and receives every refund. PayoutAddr (sellerPayoutAddress) receives    *)
(* every payment to the seller. Apart names the parties whose money        *)
(* address differs from their signing address; for the others the two are  *)
(* one account. Amounts are fixed small constants in abstract units.       *)
(*                                                                          *)
(* The ledger out[c] is an observer, not a rule: in each step that debits  *)
(* escrow[c] it adds what the step itself credited to PayAddr, to          *)
(* PayoutAddr and to each fee account. The properties compare it with how  *)
(* the deal closed, so a payment that lands anywhere else is caught.       *)
(*                                                                          *)
(* CPP (T-337): escrow[c] is Commerce Payments' hold. From its            *)
(* authorizationExpiry (fallbackBy + appealDecideSec + EXPIRY_MARGIN) no    *)
(* capture succeeds, a void still does, and the payer alone (PayAddr) may  *)
(* reclaim the hold on CPP directly, outside the rules contract. The rules *)
(* contract's timeouts then close the deal and move no money.              *)
(*                                                                          *)
(* Bug selects a deliberately broken variant for formal/broken/ ("none" is *)
(* the model itself).                                                      *)
(***************************************************************************)
EXTENDS Integers, FiniteSets

CONSTANTS C,        \* commitment ids (model values)
          Halted,   \* "none" or the one named actor that halts
          Bug,      \* "none" or the broken variant to check
          Profile,  \* "full" or "phase_one"
          Apart     \* the parties whose money address is apart from their signing address

P1 == Profile = "phase_one"

Price == 2
Fee == 1
Hold == Price + Fee

Parties == {"buyer", "seller"}
Adjs == {"primary", "fallback", "appeal"}

\* The two money addresses of the terms (ADR-0033). The contract compares neither with a signing address.
PayAddr == IF "buyer" \in Apart THEN "buyer_pay" ELSE "buyer"
PayoutAddr == IF "seller" \in Apart THEN "seller_payout" ELSE "seller"
Holders == Parties \cup {PayAddr, PayoutAddr}

\* The payment address signs the funding and its own reclaim on CPP, so it is an actor. The payout address signs nothing.
Named == Parties \cup Adjs \cup {"operator", "beacon", PayAddr}

SharedBugs == {"none", "second_capture", "operator_authors", "early_reclaim", "key_separate", "buyer_only_timeout",
               "double_refund", "late_judge_by", "capture_after_expiry", "refund_to_signer", "pay_signer",
               "fund_from_signer", "early_accept_keeps_fee", "reject_releases_key", "reject_refunds_fee",
               "settle_alone", "fund_without_payer", "early_fallback", "late_delivery", "wrong_decider",
               "fee_to_other", "reason_not_written", "default_pays_fee"}
P1Bugs == {"late_early_accept", "fund_after_expiry", "expire_recorded",
           "default_recorded_decided", "default_recorded_reclaimed"}

ASSUME Profile \in {"full", "phase_one"}
ASSUME Apart \subseteq Parties
\* Halted: "none", one named actor, or "any": one actor stops, and the check covers each choice of which.
ASSUME Halted \in Named \cup {"none", "any"}
ASSUME Bug \in SharedBugs \cup (IF P1 THEN P1Bugs ELSE {})
\* A fault that pays or debits a signing address shows only where that address is apart from the money address.
ASSUME Bug \in {"refund_to_signer", "fund_from_signer"} => "buyer" \in Apart
ASSUME Bug = "pay_signer" => "seller" \in Apart

EscStates == {"None", "Offered", "AcceptedByAdjudicator", "Agreed", "Held", "Delivered",
              "FallbackJudging", "Escalated", "Defaulted", "Released", "Refunded", "Expired", "Settled"}
PreFunded == {"None", "Offered", "AcceptedByAdjudicator", "Agreed"}
Funded == {"Held", "Delivered", "FallbackJudging", "Escalated", "Defaulted"}
Settleable == {"Held", "Delivered", "FallbackJudging", "Escalated"}   \* mutual settlement (ADR-0019)
MoneyDone == {"Released", "Refunded", "Settled"}
\* via: how the escrow was settled. primary / fallback = first instance.
Vias == {"na", "primary", "fallback", "early", "escalation", "reclaim", "default_fb", "default_esc", "mutual"}
\* Deal.reason in HoldbackRules.sol (docs/audit/state-model.md, section 9.2): why a deal closed.
Reasons == {"open", "decided", "accepted_early", "settled", "reclaimed", "defaulted"}

VARIABLES
  esc,        \* escrow state per commitment (state.ts EscrowState.kind; "None" = not yet offered)
  via,        \* ReleaseVia / RefundVia, and Defaulted.from
  clk,        \* absolute deadlines passed: 1 offerExpiresAt .. 5 fallbackBy
  escClk,     \* 1 = the escalation's appealDecideBy passed
  key,       \* the buyer can read the delivery (content key released to it)
  moves,      \* steps that debited escrow[c]
  out,        \* the ledger: what escrow[c] paid to PayAddr, to PayoutAddr and to each fee account (an observer)
  reason,     \* the contract's stored closing reason (Deal.reason): "open" until the deal closes
  decider,    \* the contract's stored decider (Deal.decider): the adjudicator whose decision closed the deal, or "none"
  down,       \* the actor that has crashed, or "none"
  wallet, escrow, fees,  \* accounts
  cppExp,     \* CPP's authorizationExpiry has passed (tracked while the commitment is funded)
  cppRec,     \* the payment address reclaimed the hold on CPP directly
  act        \* history: the last step's name, signers and commitment, and that commitment's state before it

(***************************************************************************)
(* The closing reason and the decider (RF-4, T-376 second pass).            *)
(* HoldbackRules.sol stores both in the deal's word and writes them in the  *)
(* storage write that closes the deal. The model writes reason[c] and      *)
(* decider[c] in the same step, in both profiles; SimChain keeps the same  *)
(* fact as the via of its Released or Refunded state. ReasonRules states   *)
(* the rules of docs/audit/state-model.md, section 9.2. ReasonMatchesMoney *)
(* states that the stored reason and decider match the money that moved,   *)
(* read from the ledger. AuthorizedSteps ties both to the step that closed *)
(* the deal, and FirstDecisionFinal says they never change after it.       *)
(***************************************************************************)

money == <<wallet, escrow, fees>>
\* What a closing step writes, beside the stage: the ledger and the contract's closing reason and decider.
led == <<moves, out, reason, decider>>
cppv == <<cppExp, cppRec>>
vars == <<esc, via, clk, escClk, key, led, down, money, cppv, act>>

RECURSIVE SumOver(_, _)
SumOver(f, S) == IF S = {} THEN 0 ELSE LET x == CHOOSE x \in S : TRUE IN f[x] + SumOver(f, S \ {x})

Total == SumOver(wallet, Holders) + SumOver(escrow, C) + SumOver(fees, Adjs)

N == Cardinality(C)
\* The payment address holds the price and the fee of each commitment, and nobody else holds anything.
InitialTotal == N * Hold

\* An actor acts only while it has not crashed. A signature is "the named actor took the step", so a step that
\* needs an actor's signature needs Can of that actor.
Can(a) == a # down

\* Who may fire a timeout: anyone (the operator and every party included), or under the
\* buyer_only_timeout bug the buyer alone.
Trig == IF Bug = "buyer_only_timeout" THEN Can("buyer") ELSE TRUE
TrigSigners == IF Bug = "buyer_only_timeout" THEN {"buyer"} ELSE {}

\* Signed party messages reach the settlement layer through an operator or directly (ADR-0005).
\* The relay changes nothing in the state: an operator relays, it never authors.
Relays == {"direct"} \cup (IF Can("operator") THEN {"operator"} ELSE {})

Act(name, signers, c) == act' = [name |-> name, signers |-> signers, c |-> c, from |-> esc[c]]

\* The deciding adjudicator's deadline has not passed (judgeBy, fallbackBy, the escalation's appealDecideBy).
OnTime(c) == CASE esc[c] = "Delivered" -> clk[c] < 4
               [] esc[c] = "FallbackJudging" -> clk[c] < 5
               [] esc[c] = "Escalated" -> escClk[c] < 1
               [] OTHER -> FALSE

\* The last deadline funding can meet: fundBy on SimChain, where agreeing and funding are two steps; offerExpiresAt
\* on the contract, where they are one call (ADR-0031 section 6, "One funding deadline").
FundBy == IF P1 THEN 1 ELSE 2
FundGuard == IF Bug = "fund_after_expiry" THEN 2 ELSE FundBy

\* HoldbackRules._refundAll: what the void returns. After the payer's CPP reclaim nothing is held, and the
\* contract skips the void (the M-1 fix). The double_refund bug pays again.
Refunds(c) == IF cppRec[c] /\ Bug # "double_refund" THEN 0 ELSE Hold

\* What leaves escrow[c] in this step, and the ledger's record of where it landed. The ledger reads the step's own
\* changes to the two money addresses and the fee accounts, so wallet' and fees' are set before this.
Debit(c, amount) ==
  /\ escrow' = [escrow EXCEPT ![c] = @ - amount]
  /\ moves' = [moves EXCEPT ![c] = @ + (IF amount > 0 THEN 1 ELSE 0)]
  /\ out' = [out EXCEPT ![c] = [pay |-> @.pay + (wallet'[PayAddr] - wallet[PayAddr]),
                                payout |-> @.payout + (wallet'[PayoutAddr] - wallet[PayoutAddr]),
                                fee |-> [a \in Adjs |-> @.fee[a] + (fees'[a] - fees[a])]]]

\* The closing write: the contract stores why the deal closed and, for a decision, whose it was.
Close(c, r, d) ==
  /\ reason' = [reason EXCEPT ![c] = r]
  /\ decider' = [decider EXCEPT ![c] = d]

NoFees == [a \in Adjs |-> 0]

Init ==
  /\ esc = [c \in C |-> "None"]
  /\ via = [c \in C |-> "na"]
  /\ clk = [c \in C |-> 0]
  /\ escClk = [c \in C |-> 0]
  /\ key = [c \in C |-> FALSE]
  /\ moves = [c \in C |-> 0]
  /\ out = [c \in C |-> [pay |-> 0, payout |-> 0, fee |-> NoFees]]
  /\ reason = [c \in C |-> "open"]
  /\ decider = [c \in C |-> "none"]
  /\ down = "none"
  /\ wallet = [h \in Holders |-> IF h = PayAddr THEN N * Hold ELSE 0]
  /\ escrow = [c \in C |-> 0]
  /\ fees = NoFees
  /\ cppExp = [c \in C |-> FALSE]
  /\ cppRec = [c \in C |-> FALSE]
  /\ act = [name |-> "init", signers |-> {}, c |-> CHOOSE c \in C : TRUE, from |-> "None"]

-----------------------------------------------------------------------------
(* Signed messages *)

\* offer (state.ts offer): the seller's signed terms, before offerExpiresAt. On the contract nothing is stored
\* before funding: this step, AdjAccept and Agree are the three signatures agreeAndFund checks.
Offer(c) ==
  /\ Can("seller") /\ \E r \in Relays : TRUE
  /\ esc[c] = "None"
  /\ esc' = [esc EXCEPT ![c] = "Offered"]
  /\ Act("offer", {"seller"}, c)
  /\ UNCHANGED <<via, clk, escClk, key, led, down, money, cppv>>

\* adjudicator_accept: the primary accepts (seed commitment) before offerExpiresAt.
AdjAccept(c) ==
  /\ Can("primary")
  /\ esc[c] = "Offered" /\ clk[c] < 1
  /\ esc' = [esc EXCEPT ![c] = "AcceptedByAdjudicator"]
  /\ Act("adjudicator_accept", {"primary"}, c)
  /\ UNCHANGED <<via, clk, escClk, key, led, down, money, cppv>>

\* agree: the buyer signs the same terms hash before offerExpiresAt.
Agree(c) ==
  /\ Can("buyer") /\ \E r \in Relays : TRUE
  /\ esc[c] = "AcceptedByAdjudicator" /\ clk[c] < 1
  /\ esc' = [esc EXCEPT ![c] = "Agreed"]
  /\ Act("agree", {"buyer"}, c)
  /\ UNCHANGED <<via, clk, escClk, key, led, down, money, cppv>>

\* fund: the payment address's funding authorization (ADR-0033), before FundBy. Posting PayAddr -> escrow
\* (price + fee). The fund_from_signer bug pulls the money from the buyer's signing address; under
\* fund_without_payer the buyer's signing key alone is enough to fund.
Fund(c) ==
  /\ Can(IF Bug = "fund_without_payer" THEN "buyer" ELSE PayAddr) /\ \E r \in Relays : TRUE
  /\ esc[c] = "Agreed" /\ clk[c] < FundGuard
  /\ esc' = [esc EXCEPT ![c] = "Held"]
  /\ wallet' = [wallet EXCEPT ![IF Bug = "fund_from_signer" THEN "buyer" ELSE PayAddr] = @ - Hold]
  /\ escrow' = [escrow EXCEPT ![c] = @ + Hold]
  /\ Act("fund", {PayAddr}, c)
  /\ UNCHANGED <<via, clk, escClk, key, led, down, fees, cppv>>

\* deliver: the seller's delivery (attempt 1), before deliverBy. The late_delivery bug drops the deadline.
Deliver(c) ==
  /\ Can("seller") /\ \E r \in Relays : TRUE
  /\ esc[c] = "Held" /\ (clk[c] < 3 \/ Bug = "late_delivery")
  /\ esc' = [esc EXCEPT ![c] = "Delivered"]
  /\ Act("deliver", {"seller"}, c)
  /\ UNCHANGED <<via, clk, escClk, key, led, down, money, cppv>>

\* A decision's release or refund of the escrow in one step; on accept the buyer's key moves in the same step
\* (ADR-0012), except under the key_separate bug. Accept: escrow -> PayoutAddr (price). Reject: escrow -> PayAddr
\* (price). Either way escrow -> the deciding adjudicator (fee). The pay_signer bug pays the seller's signing
\* address; reject_refunds_fee returns the fee to the buyer as well as paying it; reject_releases_key hands the
\* buyer the key of a refunded deal; fee_to_other pays the fee to an adjudicator other than the one recorded as the
\* decider. The closing write records the decision and the role that made it.
Settle(c, accept, adj) ==
  /\ wallet' = [wallet EXCEPT ![IF accept THEN (IF Bug = "pay_signer" THEN "seller" ELSE PayoutAddr) ELSE PayAddr]
                                 = @ + Price + (IF ~accept /\ Bug = "reject_refunds_fee" THEN Fee ELSE 0)]
  /\ fees' = [fees EXCEPT ![IF Bug = "fee_to_other" THEN (IF adj = "primary" THEN "fallback" ELSE "primary") ELSE adj] = @ + Fee]
  /\ Debit(c, Hold)
  /\ Close(c, "decided", adj)
  /\ key' = [key EXCEPT ![c] = @ \/ (accept /\ Bug # "key_separate") \/ (~accept /\ Bug = "reject_releases_key")]

\* A first-instance decision (state.ts firstInstance): accept, reject or escalate.
\* Escalate moves no money (ADR-0016 section 1). Accept and reject capture on CPP, so they need the authorization
\* unexpired, and the decision is final at once.
FirstInstance(c, role, o) ==
  /\ IF o = "escalate"
       THEN /\ esc' = [esc EXCEPT ![c] = "Escalated"]
            /\ escClk' = [escClk EXCEPT ![c] = 0]
            /\ UNCHANGED <<via, key, led, money>>
       ELSE /\ ~cppExp[c]
            /\ esc' = [esc EXCEPT ![c] = IF o = "accept" THEN "Released" ELSE "Refunded"]
            /\ via' = [via EXCEPT ![c] = role]
            /\ Settle(c, o = "accept", role)
            /\ UNCHANGED escClk
  /\ UNCHANGED <<clk, down, cppv>>

\* decide by the primary, before judgeBy. Its seed is its own commit-reveal: no beacon. In Delivered in both
\* profiles. Phase one also takes it in Held: HoldbackRules.decide lands the seller-signed delivery the decision
\* carries, which must come before deliverBy, and decides in the same call. Under second_capture the primary may
\* also decide again after the commitment settled.
DecidePrimary(c, o) ==
  /\ Can("primary")
  /\ \/ /\ esc[c] \in (IF Bug = "second_capture" THEN {"Delivered", "Released", "Refunded"} ELSE {"Delivered"})
        /\ clk[c] < 4
        /\ Act("decide", {"primary"}, c)
     \/ /\ P1 /\ esc[c] = "Held" /\ clk[c] < 3 /\ Can("seller")
        /\ Act("decide", {"primary", "seller"}, c)
  /\ FirstInstance(c, "primary", o)

\* decide by the fallback in FallbackJudging, before fallbackBy; needs the beacon round at judgeBy. Under the
\* wrong_decider bug its decision pays the fee to the primary and is recorded as the primary's.
DecideFallback(c, o) ==
  /\ Can("fallback") /\ Can("beacon")
  /\ esc[c] = "FallbackJudging" /\ clk[c] < 5
  /\ FirstInstance(c, IF Bug = "wrong_decider" THEN "primary" ELSE "fallback", o)
  /\ Act("decide", {"fallback"}, c)

\* decide by the appeal adjudicator in Escalated, before its appealDecideBy (state.ts escalationDecision).
\* Final in both profiles; cannot escalate. The fee goes to the appeal adjudicator.
DecideEscalated(c, o) ==
  /\ Can("appeal") /\ Can("beacon")
  /\ esc[c] = "Escalated" /\ escClk[c] < 1
  /\ o \in {"accept", "reject"}
  /\ ~cppExp[c]
  /\ esc' = [esc EXCEPT ![c] = IF o = "accept" THEN "Released" ELSE "Refunded"]
  /\ via' = [via EXCEPT ![c] = "escalation"]
  /\ Settle(c, o = "accept", "appeal")
  /\ Act("decide", {"appeal"}, c)
  /\ UNCHANGED <<clk, escClk, down, cppv>>

\* Escrow effect of early acceptance: escrow -> PayoutAddr (price); escrow -> PayAddr (fee: no adjudicator judged);
\* key released. The early_accept_keeps_fee bug pays the fee to the primary instead.
EarlyAcceptEffect(c) ==
  /\ ~cppExp[c] \/ Bug = "capture_after_expiry"
  /\ esc' = [esc EXCEPT ![c] = "Released"]
  /\ via' = [via EXCEPT ![c] = "early"]
  /\ IF Bug = "early_accept_keeps_fee"
       THEN /\ wallet' = [wallet EXCEPT ![PayoutAddr] = @ + Price]
            /\ fees' = [fees EXCEPT !["primary"] = @ + Fee]
       ELSE /\ wallet' = [wallet EXCEPT ![PayoutAddr] = @ + Price, ![PayAddr] = @ + Fee]
            /\ UNCHANGED fees
  /\ Debit(c, Hold)
  /\ Close(c, "accepted_early", "none")
  /\ key' = [key EXCEPT ![c] = TRUE]
  /\ UNCHANGED <<clk, escClk, down, cppv>>

\* early_accept: the buyer's signature (no deadline beyond the message's own expiry). In Delivered in both
\* profiles. Phase one also takes it in Held (T-376): HoldbackRules.earlyAccept lands the seller-signed delivery
\* the call carries, before deliverBy, and pays in the same call. The late_early_accept bug drops that deadline.
EarlyAccept(c) ==
  /\ Can("buyer") /\ \E r \in Relays : TRUE
  /\ \/ /\ esc[c] = "Delivered"
        /\ Act("early_accept", {"buyer"}, c)
     \/ /\ P1 /\ esc[c] = "Held" /\ Can("seller")
        /\ clk[c] < 3 \/ Bug = "late_early_accept"
        /\ Act("early_accept", {"buyer", "seller"}, c)
  /\ EarlyAcceptEffect(c)

\* Bug operator_authors: the operator submits an early acceptance it signed itself.
OperatorEarlyAccept(c) ==
  /\ Bug = "operator_authors" /\ Can("operator")
  /\ esc[c] = "Delivered"
  /\ EarlyAcceptEffect(c)
  /\ Act("early_accept", {"operator"}, c)

\* Bug key_separate: the key for an accepted decision is released in a later step.
ReleaseKeyLate(c) ==
  /\ Bug = "key_separate"
  /\ esc[c] = "Released" /\ ~key[c]
  /\ key' = [key EXCEPT ![c] = TRUE]
  /\ Act("release_key", {}, c)
  /\ UNCHANGED <<esc, via, clk, escClk, led, down, money, cppv>>

\* mutual_settle (ADR-0019): both parties sign a split of the price; the fee returns to the buyer. The seller's
\* share s goes to PayoutAddr and the rest to PayAddr: phase one refuses any other payee, a signing address that
\* differs from them included (HoldbackRules._payOut, ADR-0033 section 2). releaseKey in every Settleable state:
\* after a delivery it names the posted one; in Held (late work, ADR-0031 SC-5b, T-357) it names and carries a
\* delivery nobody posted, and the key released is the buyer's envelope in it. The model has no delivery identity:
\* both parties' signatures are what bind the key to that delivery, and the key still moves only with the payment.
\* A seller share is a CPP capture (authorization unexpired); an all-buyer split is a void only, which works
\* after the expiry while anything is still held. Under the settle_alone bug the buyer's signature is enough.
MutualSettle(c, s, releaseKey) ==
  /\ Can("buyer") /\ (Can("seller") \/ Bug = "settle_alone") /\ \E r \in Relays : TRUE
  /\ esc[c] \in Settleable
  /\ IF s > 0 THEN ~cppExp[c] ELSE ~cppRec[c]
  /\ esc' = [esc EXCEPT ![c] = "Settled"]
  /\ via' = [via EXCEPT ![c] = "mutual"]
  /\ wallet' = [wallet EXCEPT ![PayoutAddr] = @ + s, ![PayAddr] = @ + (Price - s) + Fee]
  /\ UNCHANGED fees
  /\ Debit(c, Hold)
  /\ Close(c, IF Bug = "reason_not_written" THEN "open" ELSE "settled", "none")
  /\ key' = [key EXCEPT ![c] = releaseKey]
  /\ Act("mutual_settle", Parties, c)
  /\ UNCHANGED <<clk, escClk, down, cppv>>

-----------------------------------------------------------------------------
(* Permissionless timeouts: anyone may trigger them (TimeoutKind in settlement/src/interface.ts). *)

\* expire_offer (full profile): Offered or AcceptedByAdjudicator after offerExpiresAt; Agreed after fundBy.
\* Phase one records no expiry (ADR-0031 section 7, SC-6): an unfunded offer stores nothing, and funding it after
\* offerExpiresAt reverts. The expire_recorded bug brings the step back.
Expire(c) ==
  /\ ~P1 \/ Bug = "expire_recorded"
  /\ Trig
  /\ \/ esc[c] \in {"Offered", "AcceptedByAdjudicator"} /\ clk[c] >= 1
     \/ esc[c] = "Agreed" /\ clk[c] >= FundBy
  /\ esc' = [esc EXCEPT ![c] = "Expired"]
  /\ Act("expire", TrigSigners, c)
  /\ UNCHANGED <<via, clk, escClk, key, led, down, money, cppv>>

\* reclaim: Held after deliverBy; escrow -> PayAddr (price + fee), or nothing after a CPP reclaim. The early_reclaim
\* bug fires it at fundBy; refund_to_signer pays the buyer's signing address.
Reclaim(c) ==
  /\ Trig
  /\ esc[c] = "Held" /\ clk[c] >= (IF Bug = "early_reclaim" THEN 2 ELSE 3)
  /\ esc' = [esc EXCEPT ![c] = "Refunded"]
  /\ via' = [via EXCEPT ![c] = "reclaim"]
  /\ wallet' = [wallet EXCEPT ![IF Bug = "refund_to_signer" THEN "buyer" ELSE PayAddr] = @ + Refunds(c)]
  /\ UNCHANGED fees
  /\ Debit(c, Refunds(c))
  /\ Close(c, "reclaimed", "none")
  /\ Act("reclaim", TrigSigners, c)
  /\ UNCHANGED <<clk, escClk, key, down, cppv>>

\* fallback: Delivered after judgeBy. The early_fallback bug fires it at deliverBy, while the primary is on time.
TriggerFallback(c) ==
  /\ Trig
  /\ esc[c] = "Delivered" /\ clk[c] >= (IF Bug = "early_fallback" THEN 3 ELSE 4)
  /\ esc' = [esc EXCEPT ![c] = "FallbackJudging"]
  /\ Act("trigger_fallback", TrigSigners, c)
  /\ UNCHANGED <<via, clk, escClk, key, led, down, money, cppv>>

\* default: FallbackJudging after fallbackBy, or Escalated after its appealDecideBy.
\* Full profile: the commitment becomes Defaulted, and ApplyDefault refunds it in a second step.
\* Phase one: HoldbackRules.triggerDefault refunds in the same call: escrow -> PayAddr (price + fee), or nothing
\* after a CPP reclaim. The default_pays_fee bug pays the fee to the fallback adjudicator, which did not decide.
TriggerDefault(c) ==
  /\ Trig
  /\ \/ esc[c] = "FallbackJudging" /\ clk[c] >= 5 /\ via' = [via EXCEPT ![c] = "default_fb"]
     \/ esc[c] = "Escalated" /\ escClk[c] >= 1 /\ via' = [via EXCEPT ![c] = "default_esc"]
  /\ IF P1
       THEN LET r == Refunds(c)
                toAdj == IF Bug = "default_pays_fee" /\ r > 0 THEN Fee ELSE 0
            IN /\ esc' = [esc EXCEPT ![c] = "Refunded"]
               /\ wallet' = [wallet EXCEPT ![PayAddr] = @ + r - toAdj]
               /\ fees' = [fees EXCEPT !["fallback"] = @ + toAdj]
               /\ Debit(c, r)
               /\ Close(c, IF Bug = "default_recorded_decided" THEN "decided"
                           ELSE IF Bug = "default_recorded_reclaimed" THEN "reclaimed" ELSE "defaulted",
                        IF Bug = "default_recorded_decided" THEN "fallback" ELSE "none")
       ELSE /\ esc' = [esc EXCEPT ![c] = "Defaulted"]
            /\ UNCHANGED <<led, money>>
  /\ Act("trigger_default", TrigSigners, c)
  /\ UNCHANGED <<clk, escClk, key, down, cppv>>

\* apply_default (full profile): Defaulted -> Refunded. escrow -> PayAddr (price + fee), or nothing after a CPP
\* reclaim. Nobody else is paid. The default_pays_fee bug pays the fee to the fallback adjudicator here too.
ApplyDefault(c) ==
  /\ ~P1
  /\ Trig
  /\ esc[c] = "Defaulted"
  /\ LET r == Refunds(c)
         toAdj == IF Bug = "default_pays_fee" /\ r > 0 THEN Fee ELSE 0
     IN /\ wallet' = [wallet EXCEPT ![PayAddr] = @ + r - toAdj]
        /\ fees' = [fees EXCEPT !["fallback"] = @ + toAdj]
        /\ Debit(c, r)
  /\ Close(c, "defaulted", "none")
  /\ esc' = [esc EXCEPT ![c] = "Refunded"]
  /\ Act("apply_default", TrigSigners, c)
  /\ UNCHANGED <<via, clk, escClk, key, down, cppv>>

-----------------------------------------------------------------------------
(* Environment: time and the halting actor. *)

\* Deadlines beyond the one the current state can use add no behaviour, so the clock stops there.
Horizon(s) == CASE s \in {"Offered", "AcceptedByAdjudicator"} -> 1
                [] s = "Agreed" -> FundGuard
                [] s = "Held" -> 3
                [] s = "Delivered" -> 4
                [] s = "FallbackJudging" -> 5
                [] OTHER -> 0

TickAbs(c) ==
  /\ clk[c] < Horizon(esc[c])
  /\ clk' = [clk EXCEPT ![c] = @ + 1]
  /\ Act("tick", {}, c)
  /\ UNCHANGED <<esc, via, escClk, key, led, down, money, cppv>>

TickEsc(c) ==
  /\ esc[c] = "Escalated" /\ escClk[c] < 1
  /\ escClk' = [escClk EXCEPT ![c] = 1]
  /\ Act("tick", {}, c)
  /\ UNCHANGED <<esc, via, clk, key, led, down, money, cppv>>

\* CPP's authorizationExpiry passes. It is fallbackBy + appealDecideSec + EXPIRY_MARGIN
\* (HoldbackRules._paymentInfo), so with ordered deadlines it comes after every deadline a capture could
\* still meet: deliverBy in Held, judgeBy and fallbackBy in Delivered and FallbackJudging (the clock jumps to
\* fallbackBy), the escalation's appealDecideBy in Escalated. Both profiles refuse terms out of order: core's
\* validateTiming for SimChain, agreeAndFund on the contract (ADR-0031 section 6, SC-5). The late_judge_by bug
\* drops that refusal: a judgeBy after the expiry lets it pass while the primary is still on time.
\* Only funded commitments track it: after the payout nothing is held. Not fair: time may never get there.
ExpiryDue(c) ==
  \/ esc[c] = "Held" /\ clk[c] >= 3
  \/ esc[c] \in Funded \ {"Held"} /\ ~OnTime(c)
  \/ Bug = "late_judge_by" /\ esc[c] = "Delivered"

TickExpiry(c) ==
  /\ esc[c] \in Funded /\ ~cppExp[c] /\ ExpiryDue(c)
  /\ cppExp' = [cppExp EXCEPT ![c] = TRUE]
  /\ clk' = IF OnTime(c) THEN clk ELSE [clk EXCEPT ![c] = 5]
  /\ Act("tick", {}, c)
  /\ UNCHANGED <<esc, via, escClk, key, led, down, money, cppRec>>

\* The payer's reclaim on CPP (AuthCaptureEscrow.reclaim, the payer only, from authorizationExpiry), outside the
\* rules contract: the whole hold goes back to the payment address, which is the only address that can call it
\* (ADR-0033). The deal's stage is untouched; its timeouts close it.
CppReclaim(c) ==
  /\ Can(PayAddr)
  /\ esc[c] \in Funded /\ cppExp[c] /\ ~cppRec[c]
  /\ cppRec' = [cppRec EXCEPT ![c] = TRUE]
  /\ wallet' = [wallet EXCEPT ![PayAddr] = @ + Hold]
  /\ UNCHANGED fees
  /\ Debit(c, Hold)
  /\ UNCHANGED <<reason, decider>>
  /\ Act("cpp_reclaim", {PayAddr}, c)
  /\ UNCHANGED <<esc, via, clk, escClk, key, down, cppExp>>

Crash ==
  /\ Halted # "none" /\ down = "none"
  /\ \E a \in (IF Halted = "any" THEN Named ELSE {Halted}) : down' = a
  /\ Act("crash", {}, CHOOSE c \in C : TRUE)
  /\ UNCHANGED <<esc, via, clk, escClk, key, led, money, cppv>>

Outcomes == {"accept", "reject", "escalate"}

Next ==
  \/ Crash
  \/ \E c \in C :
       \/ Offer(c) \/ AdjAccept(c) \/ Agree(c) \/ Fund(c) \/ Deliver(c)
       \/ EarlyAccept(c) \/ OperatorEarlyAccept(c) \/ ReleaseKeyLate(c)
       \/ \E o \in Outcomes : DecidePrimary(c, o) \/ DecideFallback(c, o) \/ DecideEscalated(c, o)
       \/ \E s \in 0..Price, k \in BOOLEAN : MutualSettle(c, s, k)
       \/ Expire(c) \/ Reclaim(c) \/ TriggerFallback(c) \/ TriggerDefault(c) \/ ApplyDefault(c)
       \/ TickAbs(c) \/ TickEsc(c)
       \/ TickExpiry(c) \/ CppReclaim(c)

\* Weak fairness only on the "anyone" triggers, the clock and the halting actor's crash.
\* No named actor (parties, adjudicators, operator, beacon, payment address) is ever required to act.
\* Expire and ApplyDefault are never enabled in phase one, so their fairness asks nothing.
Fairness ==
  /\ WF_vars(Crash)
  /\ \A c \in C :
       /\ WF_vars(TickAbs(c)) /\ WF_vars(TickEsc(c))
       /\ WF_vars(Expire(c)) /\ WF_vars(Reclaim(c)) /\ WF_vars(TriggerFallback(c))
       /\ WF_vars(TriggerDefault(c)) /\ WF_vars(ApplyDefault(c))

Spec == Init /\ [][Next]_vars /\ Fairness

-----------------------------------------------------------------------------
(* Safety *)

TypeOK ==
  /\ esc \in [C -> EscStates]
  /\ via \in [C -> Vias]
  /\ clk \in [C -> 0..5] /\ escClk \in [C -> 0..1]
  /\ key \in [C -> BOOLEAN] /\ moves \in [C -> Nat] /\ down \in Named \cup {"none"}
  /\ out \in [C -> [pay : Int, payout : Int, fee : [Adjs -> Int]]]
  /\ reason \in [C -> Reasons] /\ decider \in [C -> {"none"} \cup Adjs]
  /\ wallet \in [Holders -> Int] /\ escrow \in [C -> Int] /\ fees \in [Adjs -> Int]
  /\ cppExp \in [C -> BOOLEAN] /\ cppRec \in [C -> BOOLEAN]

\* No posting creates or destroys a unit.
Conservation == Total = InitialTotal

NonNegative ==
  /\ \A h \in Holders : wallet[h] >= 0
  /\ \A a \in Adjs : fees[a] >= 0
  /\ \A c \in C : escrow[c] >= 0

\* Each escrow is paid out at most once.
SettleOnce == \A c \in C : moves[c] <= 1

\* The escrow holds price + fee exactly while funded and undecided, and nothing otherwise. After the payer's
\* CPP reclaim (T-337) it holds nothing although the stage is still funded, until a timeout closes the deal.
EscrowMatchesState == \A c \in C : escrow[c] = IF esc[c] \in Funded /\ ~cppRec[c] THEN Hold ELSE 0

\* CPP's expiry comes only after every deadline a capture could still meet (EXPIRY_MARGIN's purpose). It rests on
\* the refusal of out-of-order deadlines, and fails under late_judge_by.
ExpiryAfterCaptures ==
  \A c \in C : cppExp[c] => ~OnTime(c) /\ (esc[c] = "Held" => clk[c] >= 3)

\* What the phase-one profile never reaches (ADR-0031): no recorded offer expiry, and no Defaulted state between
\* the default's trigger and its refund.
PhaseOneCuts ==
  P1 => \A c \in C : esc[c] \notin {"Expired", "Defaulted"}

\* The two addresses hold the money (ADR-0033). Whatever left escrow[c] reached the payment address, the payout
\* address or a fee account: the ledger counts only those, so a unit paid anywhere else leaves this sum short.
EscrowLedger ==
  \A c \in C : out[c].pay + out[c].payout + SumOver(out[c].fee, Adjs) + escrow[c]
               = IF esc[c] \in Funded \cup MoneyDone THEN Hold ELSE 0

OnlyFee(a) == [x \in Adjs |-> IF x = a THEN Fee ELSE 0]
Decider(c) == IF via[c] = "escalation" THEN "appeal" ELSE via[c]

\* The money matches how the deal closed. The payment address received every refund, the reclaim on the escrow
\* after its expiry among them; the payout address received every payment to the seller; the adjudicator that
\* decided received the fee, and no other adjudicator received anything.
PaidAsClosed ==
  \A c \in C :
    LET o == out[c]
        decided == via[c] \in {"primary", "fallback", "escalation"}
        refundedWhole == via[c] \in {"reclaim", "default_fb", "default_esc"}
    IN IF cppRec[c]
         THEN o = [pay |-> Hold, payout |-> 0, fee |-> NoFees]
         ELSE /\ esc[c] \notin MoneyDone => o = [pay |-> 0, payout |-> 0, fee |-> NoFees]
              /\ esc[c] = "Released" => \/ decided /\ o = [pay |-> 0, payout |-> Price, fee |-> OnlyFee(Decider(c))]
                                        \/ via[c] = "early" /\ o = [pay |-> Fee, payout |-> Price, fee |-> NoFees]
              /\ esc[c] = "Refunded" => \/ decided /\ o = [pay |-> Price, payout |-> 0, fee |-> OnlyFee(Decider(c))]
                                        \/ refundedWhole /\ o = [pay |-> Hold, payout |-> 0, fee |-> NoFees]
              /\ esc[c] = "Settled" => /\ via[c] = "mutual" /\ o.fee = NoFees
                                       /\ o.payout \in 0..Price /\ o.pay = Hold - o.payout

\* A default refunds the buyer: the payment address has the whole hold back, the seller's payout address and the
\* adjudicators got nothing from the escrow.
DefaultRefundsBuyer ==
  \A c \in C : (esc[c] = "Refunded" /\ via[c] \in {"default_fb", "default_esc"})
                 => out[c] = [pay |-> Hold, payout |-> 0, fee |-> NoFees]

\* The stored closing reason and decider keep the rules of the state model (section 9.2). The reason is "open"
\* exactly while the deal is not closed. A decider is named exactly when the reason is "decided". The reason fixes
\* the stage: a decision gives Released or Refunded, an early accept Released, a settlement Settled, a reclaim and a
\* default Refunded.
ReasonRules ==
  \A c \in C :
    /\ reason[c] = "open" <=> esc[c] \notin MoneyDone
    /\ decider[c] # "none" <=> reason[c] = "decided"
    /\ reason[c] = "decided" => esc[c] \in {"Released", "Refunded"}
    /\ reason[c] = "accepted_early" => esc[c] = "Released"
    /\ reason[c] = "settled" => esc[c] = "Settled"
    /\ reason[c] \in {"reclaimed", "defaulted"} => esc[c] = "Refunded"

\* The stored reason matches the money that moved, read from the ledger and not from via. Decided: the price went
\* to the payout address on a release and to the payment address on a refund, and the fee went to the stored
\* decider's account and to no other. Accepted early: the price to the payout address, the fee back to the payment
\* address. Settled: the price split between the two, the fee back, no fee account paid. Reclaimed or defaulted: the
\* whole hold back to the payment address. A deal whose hold the payment address reclaimed on the escrow is open, or
\* closed by a timeout, and that address has the whole hold.
ReasonMatchesMoney ==
  \A c \in C :
    LET o == out[c]
        r == reason[c]
        d == decider[c]
    IN IF cppRec[c]
         THEN r \in {"open", "reclaimed", "defaulted"} /\ o = [pay |-> Hold, payout |-> 0, fee |-> NoFees]
         ELSE /\ r = "open" => o = [pay |-> 0, payout |-> 0, fee |-> NoFees]
              /\ r = "decided" => /\ d \in Adjs
                                  /\ o = IF esc[c] = "Released"
                                           THEN [pay |-> 0, payout |-> Price, fee |-> OnlyFee(d)]
                                           ELSE [pay |-> Price, payout |-> 0, fee |-> OnlyFee(d)]
              /\ r = "accepted_early" => o = [pay |-> Fee, payout |-> Price, fee |-> NoFees]
              /\ r = "settled" => o.fee = NoFees /\ o.payout \in 0..Price /\ o.pay = Hold - o.payout
              /\ r \in {"reclaimed", "defaulted"} => o = [pay |-> Hold, payout |-> 0, fee |-> NoFees]

\* A signing address that is apart from its money address holds nothing, at any step.
SignersHoldNothing == \A p \in Apart : wallet[p] = 0

\* The buyer has the key only with a release (or a settlement that chose to release it), and always
\* has it once released.
KeyOnlyWithPayment ==
  \A c \in C :
    /\ key[c] => esc[c] \in {"Released", "Settled"}
    /\ esc[c] = "Released" => key[c]

\* A deal that ends Refunded never released its key. AtomicKey says a released key is never taken back, so a
\* Refunded deal without the key now never had it.
RefundedNeverReleasedKey == \A c \in C : esc[c] = "Refunded" => ~key[c]

\* Every fund movement follows a valid signature, decision or expired timeout. Judged on the state
\* before the step and the step's recorded name and signers, independently of the action guards.
Decreased(f, x) == f'[x] < f[x]

Turn(c) == CASE esc[c] = "Delivered" -> "primary"
             [] esc[c] = "FallbackJudging" -> "fallback"
             [] esc[c] = "Escalated" -> "appeal"
             [] OTHER -> "nobody"

DefaultDue(c) == (esc[c] = "FallbackJudging" /\ clk[c] >= 5) \/ (esc[c] = "Escalated" /\ escClk[c] >= 1)

\* Every signer the step names was able to act: an actor that has crashed signs nothing. The checks below read
\* the signers a step records; this ties that record to the actors. It bites only where an actor halts.
Signed == \A a \in act'.signers : Can(a)

\* A decision by the adjudicator whose turn it is, on time, with the beacon for the fallback and the appeal
\* adjudicator. Phase one: also the primary's decision in Held, with the seller's signature on the delivery it
\* carries, before deliverBy.
DecisionOK(c) ==
  /\ act'.name = "decide"
  /\ \/ /\ act'.signers = {Turn(c)} /\ OnTime(c)
        /\ Turn(c) # "primary" => Can("beacon")
     \/ P1 /\ act'.signers = {"primary", "seller"} /\ esc[c] = "Held" /\ clk[c] < 3

EscrowDebitOK(c) ==
  /\ act'.c = c
  /\ \/ DecisionOK(c)
     \/ act'.name = "early_accept" /\ act'.signers = {"buyer"} /\ esc[c] = "Delivered"
     \* Phase one: an early accept that carries the seller-signed delivery, before deliverBy.
     \/ P1 /\ act'.name = "early_accept" /\ act'.signers = {"buyer", "seller"} /\ esc[c] = "Held" /\ clk[c] < 3
     \/ act'.name = "mutual_settle" /\ act'.signers = Parties /\ esc[c] \in Settleable
     \/ act'.name = "reclaim" /\ esc[c] = "Held" /\ clk[c] >= 3
     \/ ~P1 /\ act'.name = "apply_default" /\ esc[c] = "Defaulted"
     \/ P1 /\ act'.name = "trigger_default" /\ DefaultDue(c)
     \/ act'.name = "cpp_reclaim" /\ act'.signers = {PayAddr} /\ esc[c] \in Funded /\ cppExp[c]

\* A wallet is debited only by its own signature: the payment address's funding, before the funding deadline.
WalletDebitOK(h) ==
  LET c == act'.c IN
  h = PayAddr /\ act'.name = "fund" /\ act'.signers = {PayAddr} /\ esc[c] = "Agreed" /\ clk[c] < FundBy

Authorized ==
  /\ Signed
  /\ \A c \in C : Decreased(escrow, c) => EscrowDebitOK(c)
  /\ \A h \in Holders : Decreased(wallet, h) => WalletDebitOK(h)
  /\ \A a \in Adjs : ~Decreased(fees, a)

AuthorizedMoves == [][Authorized]_vars

\* Every step that changes a deal's stage is justified too, whether or not it moves money: by the stage before
\* it, the step's name and signers, and the deadline. These steps decide who may move the money next. The record
\* of how a deal closed (via) is the step that closed it, so the adjudicator PaidAsClosed finds paid is the one
\* whose turn it was.
DeciderOfTurn(c) == CASE esc[c] \in {"Held", "Delivered"} -> "primary"
                      [] esc[c] = "FallbackJudging" -> "fallback"
                      [] esc[c] = "Escalated" -> "appeal"
                      [] OTHER -> "none"

DecidedVia(c) == CASE esc[c] \in {"Held", "Delivered"} -> "primary"
                   [] esc[c] = "FallbackJudging" -> "fallback"
                   [] esc[c] = "Escalated" -> "escalation"
                   [] OTHER -> "na"

StageChangeOK(c) ==
  LET a == esc[c]
      b == esc'[c]
      n == act'.name
      s == act'.signers
  IN /\ act'.c = c
     /\ \/ a = "None" /\ b = "Offered" /\ n = "offer" /\ s = {"seller"}
        \/ a = "Offered" /\ b = "AcceptedByAdjudicator" /\ n = "adjudicator_accept" /\ s = {"primary"} /\ clk[c] < 1
        \/ a = "AcceptedByAdjudicator" /\ b = "Agreed" /\ n = "agree" /\ s = {"buyer"} /\ clk[c] < 1
        \/ a = "Agreed" /\ b = "Held" /\ n = "fund" /\ s = {PayAddr} /\ clk[c] < FundBy
        \/ a = "Held" /\ b = "Delivered" /\ n = "deliver" /\ s = {"seller"} /\ clk[c] < 3
        \/ a # "Escalated" /\ b = "Escalated" /\ DecisionOK(c) /\ via'[c] = via[c]
        \/ b \in {"Released", "Refunded"} /\ DecisionOK(c) /\ via'[c] = DecidedVia(c)
        \/ /\ b = "Released" /\ n = "early_accept" /\ via'[c] = "early"
           /\ \/ a = "Delivered" /\ s = {"buyer"}
              \/ P1 /\ a = "Held" /\ s = {"buyer", "seller"} /\ clk[c] < 3
        \/ a \in Settleable /\ b = "Settled" /\ n = "mutual_settle" /\ s = Parties /\ via'[c] = "mutual"
        \/ a = "Held" /\ b = "Refunded" /\ n = "reclaim" /\ clk[c] >= 3 /\ via'[c] = "reclaim"
        \/ a = "Delivered" /\ b = "FallbackJudging" /\ n = "trigger_fallback" /\ clk[c] >= 4 /\ via'[c] = via[c]
        \/ /\ DefaultDue(c) /\ n = "trigger_default" /\ b = (IF P1 THEN "Refunded" ELSE "Defaulted")
           /\ via'[c] = (IF a = "FallbackJudging" THEN "default_fb" ELSE "default_esc")
        \/ ~P1 /\ a = "Defaulted" /\ b = "Refunded" /\ n = "apply_default" /\ via'[c] = via[c]
        \/ /\ ~P1 /\ b = "Expired" /\ n = "expire" /\ via'[c] = via[c]
           /\ (a \in {"Offered", "AcceptedByAdjudicator"} /\ clk[c] >= 1) \/ (a = "Agreed" /\ clk[c] >= 2)
     \* The stored reason and decider are written by the step that closes the deal, and say which step it was.
     /\ b \notin MoneyDone => reason'[c] = "open" /\ decider'[c] = "none"
     /\ b \in MoneyDone =>
          \/ n = "decide" /\ reason'[c] = "decided" /\ decider'[c] = DeciderOfTurn(c)
          \/ n = "early_accept" /\ reason'[c] = "accepted_early" /\ decider'[c] = "none"
          \/ n = "mutual_settle" /\ reason'[c] = "settled" /\ decider'[c] = "none"
          \/ n = "reclaim" /\ reason'[c] = "reclaimed" /\ decider'[c] = "none"
          \/ n \in {"trigger_default", "apply_default"} /\ reason'[c] = "defaulted" /\ decider'[c] = "none"

AuthorizedSteps ==
  [][/\ Signed
     /\ \A c \in C : /\ esc'[c] # esc[c] => StageChangeOK(c)
                     /\ via'[c] # via[c] => esc'[c] # esc[c]
                     /\ (reason'[c] # reason[c] \/ decider'[c] # decider[c]) => esc'[c] # esc[c]]_vars

\* The payment address funds the hold (ADR-0033): whatever enters an escrow leaves the payment address in the same
\* step, a funding it signed, and no other holder's balance changes.
PaymentAddressFunds ==
  [][\A c \in C :
       escrow'[c] > escrow[c]
         => /\ act'.name = "fund" /\ act'.c = c /\ PayAddr \in act'.signers
            /\ wallet[PayAddr] - wallet'[PayAddr] = escrow'[c] - escrow[c]
            /\ \A h \in Holders \ {PayAddr} : wallet'[h] = wallet[h]]_vars

\* A signing address that is apart from its money address never pays or receives deal money: no step changes its
\* balance.
SignersOnlyStake == [][\A p \in Apart : wallet'[p] = wallet[p]]_vars

\* The first decision is final. Once a deal's escrow is paid out, its outcome, its key, its escrow and its ledger
\* never change again. Nothing about the deal changes: no later step naming it moves any money.
FirstDecisionFinal ==
  [][\A c \in C :
       esc[c] \in MoneyDone
         => /\ esc'[c] = esc[c] /\ via'[c] = via[c] /\ key'[c] = key[c]
            /\ escrow'[c] = escrow[c] /\ out'[c] = out[c]
            /\ reason'[c] = reason[c] /\ decider'[c] = decider[c]
            /\ (act'.c = c) => (wallet' = wallet /\ fees' = fees)]_vars

\* An offer whose funding deadline has passed never funds: no later step revives it. In phase one this stands in
\* for the Expire step the contract no longer has.
LapsedOfferNeverFunds ==
  [][\A c \in C : (esc[c] \in PreFunded /\ clk[c] >= FundBy) => esc'[c] \in PreFunded \cup {"Expired"}]_vars

\* guaranteed_on_decision (ADR-0012): the key moves only in a step that pays out the escrow, a release
\* always carries it, and it is never taken back.
AtomicKey ==
  [][\A c \in C :
       /\ (~key[c] /\ key'[c]) => Decreased(escrow, c)
       /\ (esc[c] # "Released" /\ esc'[c] = "Released") => key'[c]
       /\ key[c] => key'[c]]_vars

\* CPP refuses every capture from authorizationExpiry (T-337): after it, whatever leaves the escrow goes to the
\* payment address in full, and no fee is paid.
NoCaptureAfterExpiry ==
  [][\A c \in C :
       (cppExp[c] /\ Decreased(escrow, c))
         => /\ fees' = fees
            /\ wallet'[PayAddr] - wallet[PayAddr] = escrow[c] - escrow'[c]]_vars

-----------------------------------------------------------------------------
(* Liveness *)

\* Every funded commitment's escrow is paid out.
FundedSettles == \A c \in C : (esc[c] = "Held") ~> (esc[c] \in MoneyDone)

\* Every offer ends: expired, or funded and then paid out. Full profile; phase one records no expiry, and
\* LapsedOfferNeverFunds is its safety counterpart.
OfferEnds == \A c \in C : (esc[c] = "Offered") ~> (esc[c] \in MoneyDone \cup {"Expired"})

-----------------------------------------------------------------------------
(* Reach witnesses. Each names a state the model must reach. formal/check.sh runs each as an invariant and        *)
(* requires TLC to violate it (formal/reach.list). They show that the safety configs do not pass for want of       *)
(* behaviour: every closing row of the phase-one state model is reached, by the step its name says, and the full   *)
(* profile still reaches what phase one cuts. Did reads act, the last step, so a witness names the step that       *)
(* reached the state and the stage the deal was in before it.                                                      *)

Did(name, from, c) == act.c = c /\ act.name = name /\ act.from = from
Some(P(_)) == \E c \in C : P(c)

\* Decisions after a posted delivery, by each adjudicator, each way.
W_ReleasedByPrimary == ~Some(LAMBDA c : Did("decide", "Delivered", c) /\ esc[c] = "Released" /\ via[c] = "primary")
W_RefundedByPrimary == ~Some(LAMBDA c : Did("decide", "Delivered", c) /\ esc[c] = "Refunded" /\ via[c] = "primary")
W_EscalatedByPrimary == ~Some(LAMBDA c : Did("decide", "Delivered", c) /\ esc[c] = "Escalated")
W_ReleasedByFallback == ~Some(LAMBDA c : Did("decide", "FallbackJudging", c) /\ esc[c] = "Released" /\ via[c] = "fallback")
W_RefundedByFallback == ~Some(LAMBDA c : Did("decide", "FallbackJudging", c) /\ esc[c] = "Refunded" /\ via[c] = "fallback")
W_EscalatedByFallback == ~Some(LAMBDA c : Did("decide", "FallbackJudging", c) /\ esc[c] = "Escalated")
W_ReleasedOnEscalation == ~Some(LAMBDA c : Did("decide", "Escalated", c) /\ esc[c] = "Released" /\ via[c] = "escalation")
W_RefundedOnEscalation == ~Some(LAMBDA c : Did("decide", "Escalated", c) /\ esc[c] = "Refunded" /\ via[c] = "escalation")
\* Phase one: the primary's decision carries the delivery from Held.
W_ReleasedCarryingDelivery == ~Some(LAMBDA c : Did("decide", "Held", c) /\ esc[c] = "Released")
W_RefundedCarryingDelivery == ~Some(LAMBDA c : Did("decide", "Held", c) /\ esc[c] = "Refunded")
W_EscalatedCarryingDelivery == ~Some(LAMBDA c : Did("decide", "Held", c) /\ esc[c] = "Escalated")
\* Timeouts.
W_Reclaimed == ~Some(LAMBDA c : Did("reclaim", "Held", c))
W_FallbackTriggered == ~Some(LAMBDA c : Did("trigger_fallback", "Delivered", c) /\ clk[c] = 4)
W_FallbackTriggeredAfterFallbackBy == ~Some(LAMBDA c : Did("trigger_fallback", "Delivered", c) /\ clk[c] = 5)
W_DefaultedAfterFallback == ~Some(LAMBDA c : Did("trigger_default", "FallbackJudging", c))
W_DefaultedAfterEscalation == ~Some(LAMBDA c : Did("trigger_default", "Escalated", c))
\* Early accept: after a delivery, after judgeBy (racing the fallback), and in Held carrying the delivery.
W_AcceptedEarlyAfterDelivery == ~Some(LAMBDA c : Did("early_accept", "Delivered", c) /\ clk[c] < 4)
W_AcceptedEarlyAfterJudgeBy == ~Some(LAMBDA c : Did("early_accept", "Delivered", c) /\ clk[c] >= 4)
W_AcceptedEarlyInHeld == ~Some(LAMBDA c : Did("early_accept", "Held", c))
\* Mutual settlement in each of its four stages; late work with its key; a refund-only split after the expiry.
W_SettledInHeld == ~Some(LAMBDA c : Did("mutual_settle", "Held", c) /\ ~key[c])
W_SettledLateWorkWithKey == ~Some(LAMBDA c : Did("mutual_settle", "Held", c) /\ key[c] /\ clk[c] = 3)
W_SettledAfterDelivery == ~Some(LAMBDA c : Did("mutual_settle", "Delivered", c))
W_SettledUnderFallback == ~Some(LAMBDA c : Did("mutual_settle", "FallbackJudging", c))
W_SettledUnderEscalation == ~Some(LAMBDA c : Did("mutual_settle", "Escalated", c))
W_SettledRefundOnlyAfterExpiry == ~Some(LAMBDA c : act.c = c /\ act.name = "mutual_settle" /\ cppExp[c])
\* The payment address's reclaim on the escrow, and the timeout that closes the deal after it.
W_ReclaimedOnEscrowInHeld == ~Some(LAMBDA c : Did("cpp_reclaim", "Held", c))
W_ReclaimedOnEscrowWhileEscalated == ~Some(LAMBDA c : Did("cpp_reclaim", "Escalated", c))
W_ClosedAfterEscrowReclaim == ~Some(LAMBDA c : cppRec[c] /\ esc[c] = "Refunded")
W_BothClosed == ~(\A c \in C : esc[c] \in MoneyDone)
\* An actor crashed and a funded deal still closed (the halting configs are not empty of crashes).
W_ClosedAfterCrash == ~(down # "none" /\ Some(LAMBDA c : esc[c] \in MoneyDone))
\* Full profile only: what phase one cuts is still reached here.
W_OfferExpired == ~Some(LAMBDA c : esc[c] = "Expired")
W_DefaultApplied == ~Some(LAMBDA c : Did("apply_default", "Defaulted", c))

=============================================================================
