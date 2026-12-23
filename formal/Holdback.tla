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
(*               or the primary's accept or cure may carry in Held.        *)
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
(* authorizationExpiry (fallbackBy + appealDecideSec + rejectGraceSec +     *)
(* EXPIRY_MARGIN, HoldbackRules._escrowExpiry) no                           *)
(* capture succeeds, a void still does, and the payer alone (PayAddr) may  *)
(* reclaim the hold on CPP directly, outside the rules contract. The rules *)
(* contract's timeouts then close the deal and move no money.              *)
(*                                                                          *)
(* Cure (ADR-0062): before deliverBy the primary may return a delivery; the *)
(* deal goes back to Held and the seller may deliver again, any number of   *)
(* times. posted[c] says which delivery the deal has: none, a live one, or  *)
(* one the primary returned. A returned delivery never lands again.         *)
(*                                                                          *)
(* Grace (ADR-0048): Grace names the deals whose terms hold the price for a *)
(* while after a reject. There a reject pays the fee and stops in Rejected; *)
(* the buyer may still accept, and both may still settle, until the grace   *)
(* period ends; then anyone returns the price to PayAddr.                   *)
(*                                                                          *)
(* Cancel (ADR-0073): in Held, before deliverBy and before any delivery was *)
(* posted, the seller alone may give up its claim. The whole hold goes back *)
(* to PayAddr and no adjudicator is paid.                                   *)
(*                                                                          *)
(* Messages (D140): an early accept and a settlement are messages. Each     *)
(* names a delivery and says whether it is for after a reject. A cancel is a *)
(* message too, and names no delivery. With Presign                         *)
(* a message may be signed at one step and land at a later one, even after  *)
(* its signer stopped.                                                      *)
(*                                                                          *)
(* Bug selects a deliberately broken variant for formal/broken/ ("none" is *)
(* the model itself).                                                      *)
(***************************************************************************)
EXTENDS Integers, FiniteSets, TLC

CONSTANTS C,        \* commitment ids (model values)
          Halted,   \* "none" or the one named actor that halts
          Bug,      \* "none" or the broken variant to check
          Profile,  \* "full" or "phase_one"
          Apart,    \* the parties whose money address is apart from their signing address
          Grace,    \* the commitments whose terms set a grace period after a reject (rejectGraceSec above 0)
          Presign   \* TRUE: an accept or a settlement may be signed ahead and land later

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
               "fee_to_other", "reason_not_written", "default_pays_fee",
               "late_cure", "late_returned_accept", "fallback_cures", "cure_pays_fee", "returned_relands", "late_work_early",
               "reject_keeps_older", "older_lands", "early_refund", "late_after_grace", "expiry_ignores_grace",
               "grace_never_ends",
               "cancel_unsigned", "late_cancel", "cancel_after_return", "cancel_in_delivered", "cancel_twice",
               "cancel_pays_fee", "cancel_to_signer", "cancel_releases_key", "cancel_recorded_reclaimed",
               "unlisted_block"}
P1Bugs == {"carried_reject", "late_early_accept", "fund_after_expiry", "expire_recorded",
           "default_recorded_decided", "default_recorded_reclaimed"}

ASSUME Profile \in {"full", "phase_one"}
ASSUME Apart \subseteq Parties
ASSUME Grace \subseteq C
ASSUME Presign \in BOOLEAN
\* Halted: "none", one named actor, or "any": one actor stops, and the check covers each choice of which.
ASSUME Halted \in Named \cup {"none", "any"}
ASSUME Bug \in SharedBugs \cup (IF P1 THEN P1Bugs ELSE {})
\* A fault that pays or debits a signing address shows only where that address is apart from the money address.
ASSUME Bug \in {"refund_to_signer", "fund_from_signer", "cancel_to_signer"} => "buyer" \in Apart
ASSUME Bug = "pay_signer" => "seller" \in Apart

EscStates == {"None", "Offered", "AcceptedByAdjudicator", "Agreed", "Held", "Delivered",
              "FallbackJudging", "Escalated", "Rejected", "Defaulted", "Released", "Refunded", "Expired", "Settled"}
PreFunded == {"None", "Offered", "AcceptedByAdjudicator", "Agreed"}
Funded == {"Held", "Delivered", "FallbackJudging", "Escalated", "Rejected", "Defaulted"}
Settleable == {"Held", "Delivered", "FallbackJudging", "Escalated", "Rejected"}   \* mutual settlement (ADR-0019)
MoneyDone == {"Released", "Refunded", "Settled"}
\* via: how the escrow was settled. primary / fallback = first instance.
Vias == {"na", "primary", "fallback", "early", "after_reject", "escalation", "reclaim", "default_fb", "default_esc",
         "mutual", "cancel"}
\* Deal.reason in HoldbackRules.sol (docs/audit/state-model.md, section 9.2): why a deal closed.
Reasons == {"open", "decided", "accepted_early", "accepted_after_reject", "settled", "reclaimed", "defaulted", "cancelled"}

\* A buyer's early accept, or a settlement both parties sign. after is the signed afterReject. names is the delivery
\* it names, seen from the deal: the posted one, one nobody posted, none, or one that another delivery has replaced.
\* A seller's cancel names no delivery, pays the seller nothing and releases no key.
Msg == [kind : {"accept", "split", "cancel"}, after : BOOLEAN, names : {"nothing", "posted", "unposted", "older"},
        share : 0..Price, key : BOOLEAN]
NoMsg == [kind |-> "none", after |-> FALSE, names |-> "nothing", share |-> 0, key |-> FALSE]
Accepts == {m \in Msg : m.kind = "accept" /\ m.names # "nothing" /\ m.share = Price /\ m.key}
Splits == {m \in Msg : m.kind = "split"}
\* For the liveness configs: one split, with and without the key. Any settlement ends the deal, whatever its shares; the
\* safety configs check every share. It names Msg, not Splits, which those configs replace with it.
OneSplit == {m \in Msg : m.kind = "split" /\ m.share = 1}
CancelMsg == [kind |-> "cancel", after |-> FALSE, names |-> "nothing", share |-> 0, key |-> FALSE]
MsgSigners(m) == CASE m.kind = "accept" -> {"buyer"} [] m.kind = "cancel" -> {"seller"} [] OTHER -> Parties

VARIABLES
  esc,        \* escrow state per commitment (state.ts EscrowState.kind; "None" = not yet offered)
  via,        \* ReleaseVia / RefundVia, and Defaulted.from
  clk,        \* absolute deadlines passed: 1 offerExpiresAt .. 5 fallbackBy
  escClk,     \* 1 = the deadline that Deal.t1 starts passed: the escalation's appealDecideBy, or the grace period's end
  key,       \* the buyer can read the delivery (content key released to it)
  moves,      \* steps that debited escrow[c]
  out,        \* the ledger: what escrow[c] paid to PayAddr, to PayoutAddr and to each fee account (an observer)
  reason,     \* the contract's stored closing reason (Deal.reason): "open" until the deal closes
  decider,    \* the contract's stored decider (Deal.decider): the adjudicator whose decision closed the deal, or "none"
  down,       \* the actor that has crashed, or "none"
  wallet, escrow, fees,  \* accounts
  cppExp,     \* CPP's authorizationExpiry has passed (tracked while the commitment is funded)
  cppRec,     \* the payment address reclaimed the hold on CPP directly
  posted,     \* the deal's delivery: "none", "live", or "returned" (the primary returned it and no other has landed)
  msg,        \* the message signed ahead and not yet landed, or NoMsg (Presign only)
  act        \* history: the last step's name, signers, commitment and message, and that commitment's state before it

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
dlv == <<posted, msg>>
vars == <<esc, via, clk, escClk, key, led, down, money, cppv, dlv, act>>
\* The state without its history. The safety configs use it as TLC's VIEW: no invariant they check reads act, and TLC
\* checks an action property on every step it generates, whether or not the state after it is new.
NoHistory == <<esc, via, clk, escClk, key, led, down, money, cppv, dlv>>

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

ActMsg(name, signers, c, m) ==
  act' = [name |-> name, signers |-> signers, c |-> c, from |-> esc[c], was |-> posted[c], msg |-> m]
Act(name, signers, c) == ActMsg(name, signers, c, NoMsg)

\* The message m lands at this step: its signers sign it now, or it was signed ahead.
SignedBy(c, m) == msg[c] = m \/ (m.names # "older" /\ \A a \in MsgSigners(m) : Can(a))

\* afterReject (D140): the message names the side of a reject it was signed for. The reject_keeps_older bug lets one
\* signed for before a reject land after it.
RightSide(c, m) == m.after = (esc[c] = "Rejected") \/ (Bug = "reject_keeps_older" /\ esc[c] = "Rejected")

\* The grace period is open: the price may still go to the seller.
GraceOpen(c) == escClk[c] < 1 \/ Bug = "late_after_grace"

\* A delivery lands, live, or returned in the same call. A message that named the posted delivery now names an older
\* one. A message that named an unposted delivery may have named this one.
LandsAs(c, how) ==
  /\ posted' = [posted EXCEPT ![c] = how]
  /\ \E n \in (CASE msg[c].names = "posted" -> {"older"}
                  [] msg[c].names = "unposted" -> {"posted", "unposted"}
                  [] OTHER -> {msg[c].names}) : msg' = [msg EXCEPT ![c].names = n]
Lands(c) == LandsAs(c, "live")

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
HeldNow(c) == IF esc[c] = "Rejected" THEN Price ELSE Hold
Refunds(c) == IF cppRec[c] /\ Bug # "double_refund" THEN 0 ELSE HeldNow(c)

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
  /\ posted = [c \in C |-> "none"]
  /\ msg = [c \in C |-> NoMsg]
  /\ act = [name |-> "init", signers |-> {}, c |-> CHOOSE c \in C : TRUE, from |-> "None", was |-> "none",
            msg |-> NoMsg]

-----------------------------------------------------------------------------
(* Signed messages *)

\* offer (state.ts offer): the seller's signed terms, before offerExpiresAt. On the contract nothing is stored
\* before funding: this step, AdjAccept and Agree are the three signatures agreeAndFund checks.
Offer(c) ==
  /\ Can("seller") /\ \E r \in Relays : TRUE
  /\ esc[c] = "None"
  /\ esc' = [esc EXCEPT ![c] = "Offered"]
  /\ Act("offer", {"seller"}, c)
  /\ UNCHANGED <<via, clk, escClk, key, led, down, money, cppv, dlv>>

\* adjudicator_accept: the primary accepts (seed commitment) before offerExpiresAt.
AdjAccept(c) ==
  /\ Can("primary")
  /\ esc[c] = "Offered" /\ clk[c] < 1
  /\ esc' = [esc EXCEPT ![c] = "AcceptedByAdjudicator"]
  /\ Act("adjudicator_accept", {"primary"}, c)
  /\ UNCHANGED <<via, clk, escClk, key, led, down, money, cppv, dlv>>

\* agree: the buyer signs the same terms hash before offerExpiresAt.
Agree(c) ==
  /\ Can("buyer") /\ \E r \in Relays : TRUE
  /\ esc[c] = "AcceptedByAdjudicator" /\ clk[c] < 1
  /\ esc' = [esc EXCEPT ![c] = "Agreed"]
  /\ Act("agree", {"buyer"}, c)
  /\ UNCHANGED <<via, clk, escClk, key, led, down, money, cppv, dlv>>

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
  /\ UNCHANGED <<via, clk, escClk, key, led, down, fees, cppv, dlv>>

\* deliver: the seller's delivery, before deliverBy: the first, or another one after a cure. The late_delivery bug
\* drops the deadline; returned_relands lands the delivery the primary returned.
Deliver(c) ==
  /\ Can("seller") /\ \E r \in Relays : TRUE
  /\ esc[c] = "Held" /\ (clk[c] < 3 \/ Bug = "late_delivery")
  /\ esc' = [esc EXCEPT ![c] = "Delivered"]
  /\ \/ Lands(c)
     \/ Bug = "returned_relands" /\ posted[c] = "returned" /\ UNCHANGED dlv
  /\ Act("deliver", {"seller"}, c)
  /\ UNCHANGED <<via, clk, escClk, key, led, down, money, cppv>>

\* A decision's release or refund of the escrow in one step; on accept the buyer's key moves in the same step
\* (ADR-0012), except under the key_separate bug. Accept: escrow -> PayoutAddr (price). Reject: escrow -> PayAddr
\* (price). Either way escrow -> the deciding adjudicator (fee). The pay_signer bug pays the seller's signing
\* address; reject_refunds_fee returns the fee to the buyer as well as paying it; reject_releases_key hands the
\* buyer the key of a refunded deal; fee_to_other pays the fee to an adjudicator other than the one recorded as the
\* decider. The closing write records the decision and the role that made it. Where the terms set a grace period a
\* reject pays the fee and the escrow keeps the price: the contract stores the decider and leaves the deal open.
HoldsPrice(c, accept) == ~accept /\ c \in Grace
Settle(c, accept, adj) ==
  /\ wallet' = IF HoldsPrice(c, accept) THEN wallet
               ELSE [wallet EXCEPT ![IF accept THEN (IF Bug = "pay_signer" THEN "seller" ELSE PayoutAddr) ELSE PayAddr]
                                 = @ + Price + (IF ~accept /\ Bug = "reject_refunds_fee" THEN Fee ELSE 0)]
  /\ fees' = [fees EXCEPT ![IF Bug = "fee_to_other" THEN (IF adj = "primary" THEN "fallback" ELSE "primary") ELSE adj] = @ + Fee]
  /\ Debit(c, IF HoldsPrice(c, accept) THEN Fee ELSE Hold)
  /\ Close(c, IF HoldsPrice(c, accept) THEN "open" ELSE "decided", adj)
  /\ key' = [key EXCEPT ![c] = @ \/ (accept /\ Bug # "key_separate") \/ (~accept /\ Bug = "reject_releases_key")]

\* Where a final decision leaves the deal. A grace period starts the relative clock.
Decided(c, accept, how) ==
  /\ esc' = [esc EXCEPT ![c] = IF accept THEN "Released" ELSE IF c \in Grace THEN "Rejected" ELSE "Refunded"]
  /\ via' = IF HoldsPrice(c, accept) THEN via ELSE [via EXCEPT ![c] = how]
  /\ escClk' = IF HoldsPrice(c, accept) THEN [escClk EXCEPT ![c] = 0] ELSE escClk

\* A first-instance decision (state.ts firstInstance): accept, reject or escalate.
\* Escalate moves no money (ADR-0016 section 1). Accept and reject capture on CPP, so they need the authorization
\* unexpired, and the decision is final at once.
FirstInstance(c, role, o) ==
  /\ IF o = "escalate"
       THEN /\ esc' = [esc EXCEPT ![c] = "Escalated"]
            /\ escClk' = [escClk EXCEPT ![c] = 0]
            /\ UNCHANGED <<via, key, led, money>>
       ELSE /\ ~cppExp[c]
            /\ Decided(c, o = "accept", role)
            /\ Settle(c, o = "accept", role)
  /\ UNCHANGED <<clk, down, cppv>>

\* decide by the primary, before judgeBy. Its seed is its own commit-reveal: no beacon. In Delivered in both
\* profiles. Phase one also takes an accept in Held: HoldbackRules.decide lands the seller-signed delivery it carries,
\* which must come before deliverBy, and pays in the same call. A reject and an escalation may not carry it (D85): their
\* seed is public once sent, and the seller could post another delivery. The carried_reject bug lets them. Under second_capture the primary may
\* also decide again after the commitment settled.
DecidePrimary(c, o) ==
  /\ Can("primary")
  /\ \/ /\ esc[c] \in (IF Bug = "second_capture" THEN {"Delivered", "Released", "Refunded"} ELSE {"Delivered"})
        /\ clk[c] < 4
        /\ Act("decide", {"primary"}, c)
        /\ UNCHANGED dlv
     \/ /\ P1 /\ esc[c] = "Held" /\ clk[c] < 3 /\ Can("seller")
        /\ o = "accept" \/ Bug = "carried_reject"
        /\ Act("decide", {"primary", "seller"}, c)
        /\ Lands(c)
  /\ FirstInstance(c, "primary", o)

\* cure (ADR-0062): the primary returns the delivery before deliverBy. No money and no key move; the deal is back in
\* Held and the seller may deliver again. Phase one also takes it in Held, with the delivery it carries: that
\* delivery lands and goes back in one call. The late_cure bug lets it run to judgeBy; fallback_cures lets the
\* fallback return a delivery on its turn; cure_pays_fee pays the primary for it.
Cure(c) ==
  /\ \/ /\ Can("primary") /\ esc[c] = "Delivered" /\ clk[c] < (IF Bug = "late_cure" THEN 4 ELSE 3)
        /\ posted' = [posted EXCEPT ![c] = "returned"]
        /\ UNCHANGED msg
        /\ Act("cure", {"primary"}, c)
     \/ /\ P1 /\ Can("primary") /\ Can("seller") /\ esc[c] = "Held" /\ clk[c] < 3
        /\ LandsAs(c, "returned")
        /\ Act("cure", {"primary", "seller"}, c)
     \/ /\ Bug = "fallback_cures" /\ Can("fallback") /\ esc[c] = "FallbackJudging" /\ clk[c] < 5
        /\ posted' = [posted EXCEPT ![c] = "returned"]
        /\ UNCHANGED msg
        /\ Act("cure", {"fallback"}, c)
  /\ esc' = [esc EXCEPT ![c] = "Held"]
  /\ IF Bug = "cure_pays_fee"
       THEN /\ fees' = [fees EXCEPT !["primary"] = @ + Fee]
            /\ UNCHANGED <<wallet, reason, decider>>
            /\ Debit(c, Fee)
       ELSE UNCHANGED <<led, money>>
  /\ UNCHANGED <<via, clk, escClk, key, down, cppv>>

\* decide by the fallback in FallbackJudging, before fallbackBy; needs the beacon round at judgeBy. Under the
\* wrong_decider bug its decision pays the fee to the primary and is recorded as the primary's.
DecideFallback(c, o) ==
  /\ Can("fallback") /\ Can("beacon")
  /\ esc[c] = "FallbackJudging" /\ clk[c] < 5
  /\ FirstInstance(c, IF Bug = "wrong_decider" THEN "primary" ELSE "fallback", o)
  /\ Act("decide", {"fallback"}, c)
  /\ UNCHANGED dlv

\* decide by the appeal adjudicator in Escalated, before its appealDecideBy (state.ts escalationDecision).
\* Final in both profiles; cannot escalate. The fee goes to the appeal adjudicator.
DecideEscalated(c, o) ==
  /\ Can("appeal") /\ Can("beacon")
  /\ esc[c] = "Escalated" /\ escClk[c] < 1
  /\ o \in {"accept", "reject"}
  /\ ~cppExp[c]
  /\ Decided(c, o = "accept", "escalation")
  /\ Settle(c, o = "accept", "appeal")
  /\ Act("decide", {"appeal"}, c)
  /\ UNCHANGED <<clk, down, cppv, dlv>>

\* Escrow effect of early acceptance: escrow -> PayoutAddr (price); escrow -> PayAddr (fee: no adjudicator judged);
\* key released. After a reject the adjudicator has its fee already, so only the price moves and the stored decider
\* stays. The early_accept_keeps_fee bug pays the fee to the primary instead of returning it.
EarlyAcceptEffect(c) ==
  LET rejected == esc[c] = "Rejected" IN
  /\ ~cppExp[c] \/ Bug = "capture_after_expiry"
  /\ esc' = [esc EXCEPT ![c] = "Released"]
  /\ via' = [via EXCEPT ![c] = IF rejected THEN "after_reject" ELSE "early"]
  /\ IF rejected \/ Bug = "early_accept_keeps_fee"
       THEN /\ wallet' = [wallet EXCEPT ![PayoutAddr] = @ + Price]
            /\ fees' = IF rejected THEN fees ELSE [fees EXCEPT !["primary"] = @ + Fee]
       ELSE /\ wallet' = [wallet EXCEPT ![PayoutAddr] = @ + Price, ![PayAddr] = @ + Fee]
            /\ UNCHANGED fees
  /\ Debit(c, HeldNow(c))
  /\ Close(c, IF rejected THEN "accepted_after_reject" ELSE "accepted_early", decider[c])
  /\ key' = [key EXCEPT ![c] = TRUE]
  /\ UNCHANGED <<clk, escClk, down, cppv>>

\* early_accept: the buyer's signature, with no deadline beyond the message's own expiry. It names the delivery the
\* buyer opened: the posted one in Delivered, in Rejected until the grace period ends, and in Held when the primary
\* returned it and the buyer takes it as it is, until deliverBy: from then on the hold can be reclaimed, and the accept
\* would show a key that a reclaim then makes free (D142). The late_returned_accept bug drops that deadline. Phase one also takes it in Held for a delivery nobody posted
\* (T-376): HoldbackRules.earlyAccept lands the seller-signed delivery the call carries, before deliverBy, and pays
\* in the same call. The late_early_accept bug drops that deadline.
EarlyAccept(c, m) ==
  /\ SignedBy(c, m) /\ RightSide(c, m) /\ \E r \in Relays : TRUE
  /\ \/ /\ m.names = "posted" \/ (Bug = "older_lands" /\ m.names = "older")
        /\ \/ esc[c] = "Delivered"
           \/ esc[c] = "Held" /\ posted[c] = "returned" /\ (clk[c] < 3 \/ Bug = "late_returned_accept")
           \/ esc[c] = "Rejected" /\ GraceOpen(c)
        /\ ActMsg("early_accept", {"buyer"}, c, m)
        /\ UNCHANGED dlv
     \/ /\ P1 /\ m.names = "unposted" /\ esc[c] = "Held" /\ Can("seller")
        /\ clk[c] < 3 \/ Bug = "late_early_accept"
        /\ ActMsg("early_accept", {"buyer", "seller"}, c, m)
        /\ Lands(c)
  /\ EarlyAcceptEffect(c)

\* Bug operator_authors: the operator submits an early acceptance it signed itself.
OperatorEarlyAccept(c) ==
  /\ Bug = "operator_authors" /\ Can("operator")
  /\ esc[c] = "Delivered"
  /\ EarlyAcceptEffect(c)
  /\ Act("early_accept", {"operator"}, c)
  /\ UNCHANGED dlv

\* Bug key_separate: the key for an accepted decision is released in a later step.
ReleaseKeyLate(c) ==
  /\ Bug = "key_separate"
  /\ esc[c] = "Released" /\ ~key[c]
  /\ key' = [key EXCEPT ![c] = TRUE]
  /\ Act("release_key", {}, c)
  /\ UNCHANGED <<esc, via, clk, escClk, led, down, money, cppv, dlv>>

\* mutual_settle (ADR-0019): both parties sign a split of the price; the fee returns to the buyer, unless a reject has
\* paid it. The seller's share goes to PayoutAddr and the rest to PayAddr: phase one refuses any other payee, a signing
\* address that differs from them included (HoldbackRules._payOut, ADR-0033 section 2). What it may name:
\*   nothing     in Held before any delivery, and then it releases no key;
\*   posted      the deal's delivery, in every stage, a returned one included;
\*   unposted    in Held, late work nobody posted. After a cure it needs its key and deliverBy passed (ADR-0062), so
\*               a settlement does not replace a delivery the seller may still make. The late_work_early bug drops
\*               that deadline.
\* A seller share is a CPP capture (authorization unexpired); an all-buyer split is a void only, which works after the
\* expiry while anything is still held. Under the settle_alone bug the buyer's signature is enough.
MutualSettle(c, m) ==
  /\ SignedBy(c, m) \/ (Bug = "settle_alone" /\ Can("buyer") /\ m.names # "older")
  /\ RightSide(c, m) /\ \E r \in Relays : TRUE
  /\ esc[c] \in Settleable
  /\ esc[c] = "Rejected" => GraceOpen(c)
  /\ CASE m.names = "nothing" -> esc[c] = "Held" /\ posted[c] = "none" /\ ~m.key
       [] m.names = "posted" -> posted[c] # "none"
       [] m.names = "unposted" -> /\ esc[c] = "Held"
                                  /\ posted[c] = "none" \/ (m.key /\ (clk[c] >= 3 \/ Bug = "late_work_early"))
       [] OTHER -> Bug = "older_lands"
  /\ IF m.share > 0 THEN ~cppExp[c] ELSE ~cppRec[c]
  /\ esc' = [esc EXCEPT ![c] = "Settled"]
  /\ via' = [via EXCEPT ![c] = "mutual"]
  /\ wallet' = [wallet EXCEPT ![PayoutAddr] = @ + m.share, ![PayAddr] = @ + HeldNow(c) - m.share]
  /\ UNCHANGED fees
  /\ Debit(c, HeldNow(c))
  /\ Close(c, IF Bug = "reason_not_written" THEN "open" ELSE "settled", decider[c])
  /\ key' = [key EXCEPT ![c] = m.key]
  /\ ActMsg("mutual_settle", Parties, c, m)
  /\ UNCHANGED <<clk, escClk, down, cppv, dlv>>

\* cancel (ADR-0073): the seller's signature alone, in Held, before deliverBy and before any delivery was posted: exactly
\* while the seller could still make its first delivery. escrow -> PayAddr (price + fee). One bug for each guard:
\* cancel_unsigned lets one land that the seller did not sign; late_cancel drops deliverBy, so it races the reclaim;
\* cancel_after_return drops the posted-delivery check, so it takes away the buyer's accept of returned work;
\* cancel_in_delivered and cancel_twice drop the stage check, before a decision and after the cancel itself. And one for
\* each effect: the fee paid to the primary, the hold paid to the buyer's signing address, the key released, the close
\* recorded as a reclaim.
Cancel(c) ==
  /\ SignedBy(c, CancelMsg) \/ Bug = "cancel_unsigned"
  /\ \E r \in Relays : TRUE
  /\ \/ esc[c] = "Held"
     \/ Bug = "cancel_in_delivered" /\ esc[c] = "Delivered"
     \/ Bug = "cancel_twice" /\ via[c] = "cancel" /\ moves[c] < 2
  /\ clk[c] < 3 \/ Bug = "late_cancel"
  /\ posted[c] = "none" \/ Bug \in {"cancel_after_return", "cancel_in_delivered"}
  /\ esc' = [esc EXCEPT ![c] = "Refunded"]
  /\ via' = [via EXCEPT ![c] = "cancel"]
  /\ LET toAdj == IF Bug = "cancel_pays_fee" THEN Fee ELSE 0
     IN /\ wallet' = [wallet EXCEPT ![IF Bug = "cancel_to_signer" THEN "buyer" ELSE PayAddr] = @ + Refunds(c) - toAdj]
        /\ fees' = [fees EXCEPT !["primary"] = @ + toAdj]
        /\ Debit(c, Refunds(c))
  /\ Close(c, IF Bug = "cancel_recorded_reclaimed" THEN "reclaimed" ELSE "cancelled", "none")
  /\ key' = [key EXCEPT ![c] = @ \/ Bug = "cancel_releases_key"]
  /\ ActMsg("cancel", {"seller"}, c, CancelMsg)
  /\ UNCHANGED <<clk, escClk, down, cppv, dlv>>

\* Presign: the signers sign a message now, and it lands at a later step or never. They may fill afterReject either
\* way: Crow's prepare call fills it from the deal's state, and nothing forces another client to. One message per deal
\* is enough: whichever message lands closes the deal, so any other that was signed changes nothing.
SignAhead(c, m) ==
  /\ Presign /\ esc[c] \in Settleable /\ msg[c] = NoMsg
  /\ \A a \in MsgSigners(m) : Can(a)
  /\ m.names # "older" /\ (m.names = "posted" => posted[c] # "none")
  /\ msg' = [msg EXCEPT ![c] = m]
  /\ Act("sign", MsgSigners(m), c)
  /\ UNCHANGED <<esc, via, clk, escClk, key, led, down, money, cppv, posted>>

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
  /\ UNCHANGED <<via, clk, escClk, key, led, down, money, cppv, dlv>>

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
  /\ UNCHANGED <<clk, escClk, key, down, cppv, dlv>>

\* fallback: Delivered after judgeBy. The early_fallback bug fires it at deliverBy, while the primary is on time.
TriggerFallback(c) ==
  /\ Trig
  /\ esc[c] = "Delivered" /\ clk[c] >= (IF Bug = "early_fallback" THEN 3 ELSE 4)
  /\ esc' = [esc EXCEPT ![c] = "FallbackJudging"]
  /\ Act("trigger_fallback", TrigSigners, c)
  /\ UNCHANGED <<via, clk, escClk, key, led, down, money, cppv, dlv>>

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
  /\ UNCHANGED <<clk, escClk, key, down, cppv, dlv>>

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
  /\ UNCHANGED <<via, clk, escClk, key, down, cppv, dlv>>

\* refund (ADR-0048): Rejected after the grace period; escrow -> PayAddr (price), or nothing after a CPP reclaim. The
\* adjudicator's reject closes the deal, so the reason is "decided" and its decider stays. The early_refund bug fires
\* it while the grace period is open; grace_never_ends leaves the step out.
ViaOfDecider(d) == IF d = "appeal" THEN "escalation" ELSE d
TriggerRefund(c) ==
  /\ Trig
  /\ Bug # "grace_never_ends"
  /\ esc[c] = "Rejected" /\ (escClk[c] >= 1 \/ Bug = "early_refund")
  /\ esc' = [esc EXCEPT ![c] = "Refunded"]
  /\ via' = [via EXCEPT ![c] = ViaOfDecider(decider[c])]
  /\ wallet' = [wallet EXCEPT ![PayAddr] = @ + Refunds(c)]
  /\ UNCHANGED fees
  /\ Debit(c, Refunds(c))
  /\ Close(c, "decided", decider[c])
  /\ Act("trigger_refund", TrigSigners, c)
  /\ UNCHANGED <<clk, escClk, key, down, cppv, dlv>>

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
  /\ UNCHANGED <<esc, via, escClk, key, led, down, money, cppv, dlv>>

TickEsc(c) ==
  /\ esc[c] \in {"Escalated", "Rejected"} /\ escClk[c] < 1
  /\ escClk' = [escClk EXCEPT ![c] = 1]
  /\ Act("tick", {}, c)
  /\ UNCHANGED <<esc, via, clk, key, led, down, money, cppv, dlv>>

\* CPP's authorizationExpiry passes. It is fallbackBy + appealDecideSec + rejectGraceSec + EXPIRY_MARGIN
\* (HoldbackRules._escrowExpiry), so with ordered deadlines it comes after every deadline a capture could
\* still meet: deliverBy in Held, judgeBy and fallbackBy in Delivered and FallbackJudging (the clock jumps to
\* fallbackBy), the escalation's appealDecideBy in Escalated, the grace period's end in Rejected (the
\* expiry_ignores_grace bug leaves rejectGraceSec out of the sum). Both profiles refuse terms out of order: core's
\* validateTiming for SimChain, agreeAndFund on the contract (ADR-0031 section 6, SC-5). The late_judge_by bug
\* drops that refusal: a judgeBy after the expiry lets it pass while the primary is still on time.
\* Only funded commitments track it: after the payout nothing is held. Not fair: time may never get there.
ExpiryDue(c) ==
  \/ esc[c] = "Held" /\ clk[c] >= 3
  \/ esc[c] \in Funded \ {"Held", "Rejected"} /\ ~OnTime(c)
  \/ esc[c] = "Rejected" /\ (escClk[c] >= 1 \/ Bug = "expiry_ignores_grace")
  \/ Bug = "late_judge_by" /\ esc[c] = "Delivered"

TickExpiry(c) ==
  /\ esc[c] \in Funded /\ ~cppExp[c] /\ ExpiryDue(c)
  /\ cppExp' = [cppExp EXCEPT ![c] = TRUE]
  /\ clk' = IF OnTime(c) THEN clk ELSE [clk EXCEPT ![c] = 5]
  /\ Act("tick", {}, c)
  /\ UNCHANGED <<esc, via, escClk, key, led, down, money, cppRec, dlv>>

\* The payer's reclaim on CPP (AuthCaptureEscrow.reclaim, the payer only, from authorizationExpiry), outside the
\* rules contract: the whole hold goes back to the payment address, which is the only address that can call it
\* (ADR-0033). The deal's stage is untouched; its timeouts close it.
CppReclaim(c) ==
  /\ Can(PayAddr)
  /\ esc[c] \in Funded /\ cppExp[c] /\ ~cppRec[c]
  /\ cppRec' = [cppRec EXCEPT ![c] = TRUE]
  /\ wallet' = [wallet EXCEPT ![PayAddr] = @ + HeldNow(c)]
  /\ UNCHANGED fees
  /\ Debit(c, HeldNow(c))
  /\ UNCHANGED <<reason, decider>>
  /\ Act("cpp_reclaim", {PayAddr}, c)
  /\ UNCHANGED <<esc, via, clk, escClk, key, down, cppExp, dlv>>

Crash ==
  /\ Halted # "none" /\ down = "none"
  /\ \E a \in (IF Halted = "any" THEN Named ELSE {Halted}) : down' = a
  /\ Act("crash", {}, CHOOSE c \in C : TRUE)
  /\ UNCHANGED <<esc, via, clk, escClk, key, led, money, cppv, dlv>>

Outcomes == {"accept", "reject", "escalate"}

Next ==
  \/ Crash
  \/ \E c \in C :
       \/ Offer(c) \/ AdjAccept(c) \/ Agree(c) \/ Fund(c) \/ Deliver(c)
       \/ Cure(c)
       \/ \E m \in Accepts : EarlyAccept(c, m) \/ SignAhead(c, m)
       \/ \E m \in Splits : MutualSettle(c, m) \/ SignAhead(c, m)
       \/ Cancel(c) \/ SignAhead(c, CancelMsg)
       \/ OperatorEarlyAccept(c) \/ ReleaseKeyLate(c)
       \/ \E o \in Outcomes : DecidePrimary(c, o) \/ DecideFallback(c, o) \/ DecideEscalated(c, o)
       \/ Expire(c) \/ Reclaim(c) \/ TriggerFallback(c) \/ TriggerDefault(c) \/ ApplyDefault(c)
       \/ TriggerRefund(c)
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
       /\ WF_vars(TriggerDefault(c)) /\ WF_vars(ApplyDefault(c)) /\ WF_vars(TriggerRefund(c))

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
  /\ posted \in [C -> {"none", "live", "returned"}] /\ msg \in [C -> Msg \cup {NoMsg}]

\* No posting creates or destroys a unit.
Conservation == Total = InitialTotal

NonNegative ==
  /\ \A h \in Holders : wallet[h] >= 0
  /\ \A a \in Adjs : fees[a] >= 0
  /\ \A c \in C : escrow[c] >= 0

\* A reject under a grace period decided the deal: the fee went to the decider then, and the price moves apart from it.
RejectedWithGrace(c) ==
  c \in Grace /\ decider[c] # "none" /\ ~(esc[c] = "Released" /\ reason[c] = "decided")

\* Each escrow is paid out at most once. After a reject with a grace period it pays twice: the fee at the reject, and
\* the price once, later.
SettleOnce ==
  \A c \in C : moves[c] <= IF RejectedWithGrace(c) /\ (esc[c] # "Rejected" \/ cppRec[c]) THEN 2 ELSE 1

\* The escrow holds price + fee exactly while funded and undecided, the price alone during a grace period, and nothing
\* otherwise. After the payer's CPP reclaim (T-337) it holds nothing although the stage is still funded, until a
\* timeout closes the deal.
EscrowMatchesState == \A c \in C : escrow[c] = IF esc[c] \in Funded /\ ~cppRec[c] THEN HeldNow(c) ELSE 0

\* CPP's expiry comes only after every deadline a capture could still meet (EXPIRY_MARGIN's purpose). It rests on
\* the refusal of out-of-order deadlines, and fails under late_judge_by.
ExpiryAfterCaptures ==
  \A c \in C : cppExp[c] => /\ ~OnTime(c)
                           /\ (esc[c] = "Held" => clk[c] >= 3)
                           /\ (esc[c] = "Rejected" => escClk[c] >= 1)

\* What the phase-one profile never reaches (ADR-0031): no recorded offer expiry, and no Defaulted state between
\* the default's trigger and its refund.
PhaseOneCuts ==
  P1 => \A c \in C : esc[c] \notin {"Expired", "Defaulted"}

\* The delivery fits the stage (ADR-0062). A deal under judgment, or with a rejected price held, has a live delivery:
\* work the primary returned is never judged again. In Held nothing is live: no delivery, or a returned one.
DeliveryFitsStage ==
  \A c \in C : /\ esc[c] \in {"Delivered", "FallbackJudging", "Escalated", "Rejected"} => posted[c] = "live"
               /\ esc[c] = "Held" => posted[c] # "live"
               /\ esc[c] \in PreFunded => posted[c] = "none"

\* A price is held after a reject only where the terms say so, with the decider recorded and no key released.
GraceOnlyByTerms ==
  \A c \in C : esc[c] = "Rejected" => c \in Grace /\ decider[c] # "none" /\ reason[c] = "open" /\ ~key[c]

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
\* After a reject with a grace period the decider keeps its fee however the price then moves.
JudgeFee(c) == IF decider[c] = "none" THEN NoFees ELSE OnlyFee(decider[c])
PaidAsClosed ==
  \A c \in C :
    LET o == out[c]
        decided == via[c] \in {"primary", "fallback", "escalation"}
        refundedWhole == via[c] \in {"reclaim", "default_fb", "default_esc", "cancel"}
        late == RejectedWithGrace(c)
    IN IF cppRec[c]
         THEN o = [pay |-> IF late THEN Price ELSE Hold, payout |-> 0, fee |-> JudgeFee(c)]
         ELSE /\ esc[c] \notin MoneyDone \cup {"Rejected"} => o = [pay |-> 0, payout |-> 0, fee |-> NoFees]
              /\ esc[c] = "Rejected" => o = [pay |-> 0, payout |-> 0, fee |-> JudgeFee(c)]
              /\ esc[c] = "Released" =>
                   \/ decided /\ o = [pay |-> 0, payout |-> Price, fee |-> OnlyFee(Decider(c))]
                   \/ via[c] = "early" /\ o = [pay |-> Fee, payout |-> Price, fee |-> NoFees]
                   \/ via[c] = "after_reject" /\ late /\ o = [pay |-> 0, payout |-> Price, fee |-> JudgeFee(c)]
              /\ esc[c] = "Refunded" => \/ decided /\ o = [pay |-> Price, payout |-> 0, fee |-> OnlyFee(Decider(c))]
                                        \/ refundedWhole /\ o = [pay |-> Hold, payout |-> 0, fee |-> NoFees]
              /\ esc[c] = "Settled" => /\ via[c] = "mutual" /\ o.fee = JudgeFee(c)
                                       /\ o.payout \in 0..Price
                                       /\ o.pay = (IF late THEN Price ELSE Hold) - o.payout

\* A default refunds the buyer: the payment address has the whole hold back, the seller's payout address and the
\* adjudicators got nothing from the escrow.
DefaultRefundsBuyer ==
  \A c \in C : (esc[c] = "Refunded" /\ via[c] \in {"default_fb", "default_esc"})
                 => out[c] = [pay |-> Hold, payout |-> 0, fee |-> NoFees]

\* A cancel gives the buyer's payment address the whole hold back, and only a deal with no delivery ends by one: the
\* buyer never loses work it could accept, and no adjudicator is paid (ADR-0073).
CancelRefundsBuyer ==
  \A c \in C : reason[c] = "cancelled" =>
    /\ esc[c] = "Refunded" /\ posted[c] = "none" /\ decider[c] = "none" /\ ~key[c]
    /\ out[c] = [pay |-> Hold, payout |-> 0, fee |-> NoFees]

\* The stored closing reason and decider keep the rules of the state model (section 9.2). The reason is "open"
\* exactly while the deal is not closed. A decider is named when the reason is "decided", and from a reject with a
\* grace period on, however the deal then closes. The reason fixes the stage: a decision gives Released or Refunded,
\* an early accept and an accept after a reject Released, a settlement Settled, a reclaim, a default and a
\* cancel Refunded.
ReasonRules ==
  \A c \in C :
    /\ reason[c] = "open" <=> esc[c] \notin MoneyDone
    /\ (reason[c] \in {"decided", "accepted_after_reject"} \/ esc[c] = "Rejected") => decider[c] # "none"
    /\ decider[c] # "none" => \/ reason[c] = "decided"
                              \/ /\ c \in Grace
                                 /\ reason[c] \in {"accepted_after_reject", "settled"} \/ esc[c] = "Rejected"
    /\ reason[c] = "decided" => esc[c] \in {"Released", "Refunded"}
    /\ reason[c] \in {"accepted_early", "accepted_after_reject"} => esc[c] = "Released"
    /\ reason[c] = "settled" => esc[c] = "Settled"
    /\ reason[c] \in {"reclaimed", "defaulted", "cancelled"} => esc[c] = "Refunded"

\* The stored reason matches the money that moved, read from the ledger and not from via. Decided: the price went
\* to the payout address on a release and to the payment address on a refund, and the fee went to the stored
\* decider's account and to no other. Accepted early: the price to the payout address, the fee back to the payment
\* address. Settled: the price split between the two, the fee back, no fee account paid. Reclaimed, defaulted or cancelled: the
\* whole hold back to the payment address. Accepted after a reject, or settled after one: the price as above, and the fee
\* stays with the stored decider. A deal whose hold the payment address reclaimed on the escrow is open, or
\* closed by a timeout, and that address has the whole hold, or the price where a reject paid the fee first.
ReasonMatchesMoney ==
  \A c \in C :
    LET o == out[c]
        r == reason[c]
        d == decider[c]
    IN IF cppRec[c]
         THEN \/ d = "none" /\ r \in {"open", "reclaimed", "defaulted"} /\ o = [pay |-> Hold, payout |-> 0, fee |-> NoFees]
              \/ d # "none" /\ r \in {"open", "decided"} /\ o = [pay |-> Price, payout |-> 0, fee |-> OnlyFee(d)]
         ELSE /\ r = "open" => o = [pay |-> 0, payout |-> 0, fee |-> JudgeFee(c)]
              /\ r = "decided" => /\ d \in Adjs
                                  /\ o = IF esc[c] = "Released"
                                           THEN [pay |-> 0, payout |-> Price, fee |-> OnlyFee(d)]
                                           ELSE [pay |-> Price, payout |-> 0, fee |-> OnlyFee(d)]
              /\ r = "accepted_early" => o = [pay |-> Fee, payout |-> Price, fee |-> NoFees]
              /\ r = "accepted_after_reject" => d \in Adjs /\ o = [pay |-> 0, payout |-> Price, fee |-> OnlyFee(d)]
              /\ r = "settled" => /\ o.fee = JudgeFee(c) /\ o.payout \in 0..Price
                                  /\ o.pay = (IF d = "none" THEN Hold ELSE Price) - o.payout
              /\ r \in {"reclaimed", "defaulted", "cancelled"} => o = [pay |-> Hold, payout |-> 0, fee |-> NoFees]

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
\* A message signed ahead counts for its own signers: they signed it while they could act.
Signed ==
  \A a \in act'.signers :
    Can(a) \/ (act'.msg # NoMsg /\ msg[act'.c] = act'.msg /\ a \in MsgSigners(act'.msg))

\* A decision by the adjudicator whose turn it is, on time, with the beacon for the fallback and the appeal
\* adjudicator. Phase one: also the primary's accept in Held, with the seller's signature on the delivery it carries,
\* before deliverBy.
DecisionOK(c) ==
  /\ act'.name = "decide"
  /\ \/ /\ act'.signers = {Turn(c)} /\ OnTime(c)
        /\ Turn(c) # "primary" => Can("beacon")
     \/ P1 /\ act'.signers = {"primary", "seller"} /\ esc[c] = "Held" /\ clk[c] < 3 /\ esc'[c] = "Released"

\* A cancel: the seller's signature alone, while its first delivery could still land.
CancelOK(c) ==
  /\ act'.name = "cancel" /\ act'.signers = {"seller"}
  /\ esc[c] = "Held" /\ clk[c] < 3 /\ posted[c] = "none"

EscrowDebitOK(c) ==
  /\ act'.c = c
  /\ \/ DecisionOK(c)
     \/ /\ act'.name = "early_accept" /\ act'.signers = {"buyer"}
        /\ \/ esc[c] = "Delivered"
           \/ esc[c] = "Held" /\ posted[c] = "returned" /\ clk[c] < 3
           \/ esc[c] = "Rejected" /\ escClk[c] < 1
     \* Phase one: an early accept that carries the seller-signed delivery, before deliverBy.
     \/ P1 /\ act'.name = "early_accept" /\ act'.signers = {"buyer", "seller"} /\ esc[c] = "Held" /\ clk[c] < 3
     \/ /\ act'.name = "mutual_settle" /\ act'.signers = Parties /\ esc[c] \in Settleable
        /\ esc[c] = "Rejected" => escClk[c] < 1
     \/ CancelOK(c)
     \/ act'.name = "trigger_refund" /\ esc[c] = "Rejected" /\ escClk[c] >= 1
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

\* A cure: the primary alone, on its own turn, before deliverBy. Phase one: also in Held, with the seller's signature
\* on the delivery it carries.
CureOK(c) ==
  /\ act'.name = "cure" /\ clk[c] < 3
  /\ \/ esc[c] = "Delivered" /\ act'.signers = {"primary"}
     \/ P1 /\ esc[c] = "Held" /\ act'.signers = {"primary", "seller"}

\* The deal's delivery changes only when the seller's lands before deliverBy, or when the primary returns it.
DeliveryChangeOK(c) ==
  /\ act'.c = c
  /\ \/ /\ posted'[c] = "live" /\ esc[c] = "Held" /\ clk[c] < 3 /\ "seller" \in act'.signers
        /\ act'.name \in {"deliver", "decide", "early_accept"}
     \/ posted'[c] = "returned" /\ CureOK(c)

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
        \/ a = "Delivered" /\ b = "Held" /\ CureOK(c) /\ via'[c] = via[c]
        \/ b = "Released" /\ DecisionOK(c) /\ via'[c] = DecidedVia(c)
        \/ b = "Refunded" /\ DecisionOK(c) /\ c \notin Grace /\ via'[c] = DecidedVia(c)
        \/ b = "Rejected" /\ DecisionOK(c) /\ c \in Grace /\ via'[c] = via[c] /\ escClk'[c] = 0
        \/ /\ a = "Rejected" /\ b = "Released" /\ n = "early_accept" /\ s = {"buyer"} /\ escClk[c] < 1
           /\ via'[c] = "after_reject"
        \/ /\ a = "Rejected" /\ b = "Refunded" /\ n = "trigger_refund" /\ escClk[c] >= 1
           /\ via'[c] = ViaOfDecider(decider[c])
        \/ /\ b = "Released" /\ n = "early_accept" /\ via'[c] = "early"
           /\ \/ a = "Delivered" /\ s = {"buyer"}
              \/ a = "Held" /\ posted[c] = "returned" /\ s = {"buyer"}
              \/ P1 /\ a = "Held" /\ s = {"buyer", "seller"} /\ clk[c] < 3
        \/ /\ a \in Settleable /\ b = "Settled" /\ n = "mutual_settle" /\ s = Parties /\ via'[c] = "mutual"
           /\ a = "Rejected" => escClk[c] < 1
        \/ b = "Refunded" /\ CancelOK(c) /\ via'[c] = "cancel"
        \/ a = "Held" /\ b = "Refunded" /\ n = "reclaim" /\ clk[c] >= 3 /\ via'[c] = "reclaim"
        \/ a = "Delivered" /\ b = "FallbackJudging" /\ n = "trigger_fallback" /\ clk[c] >= 4 /\ via'[c] = via[c]
        \/ /\ DefaultDue(c) /\ n = "trigger_default" /\ b = (IF P1 THEN "Refunded" ELSE "Defaulted")
           /\ via'[c] = (IF a = "FallbackJudging" THEN "default_fb" ELSE "default_esc")
        \/ ~P1 /\ a = "Defaulted" /\ b = "Refunded" /\ n = "apply_default" /\ via'[c] = via[c]
        \/ /\ ~P1 /\ b = "Expired" /\ n = "expire" /\ via'[c] = via[c]
           /\ (a \in {"Offered", "AcceptedByAdjudicator"} /\ clk[c] >= 1) \/ (a = "Agreed" /\ clk[c] >= 2)
     \* The stored reason and decider are written by the step that closes the deal, and say which step it was.
     /\ b \notin MoneyDone => reason'[c] = "open" /\ decider'[c] = (IF b = "Rejected" THEN DeciderOfTurn(c) ELSE "none")
     /\ b \in MoneyDone =>
          \/ n = "decide" /\ reason'[c] = "decided" /\ decider'[c] = DeciderOfTurn(c)
          \/ n = "early_accept" /\ a # "Rejected" /\ reason'[c] = "accepted_early" /\ decider'[c] = "none"
          \/ n = "early_accept" /\ a = "Rejected" /\ reason'[c] = "accepted_after_reject" /\ decider'[c] = decider[c]
          \/ n = "mutual_settle" /\ reason'[c] = "settled" /\ decider'[c] = (IF a = "Rejected" THEN decider[c] ELSE "none")
          \/ n = "trigger_refund" /\ reason'[c] = "decided" /\ decider'[c] = decider[c]
          \/ n = "reclaim" /\ reason'[c] = "reclaimed" /\ decider'[c] = "none"
          \/ n = "cancel" /\ reason'[c] = "cancelled" /\ decider'[c] = "none"
          \/ n \in {"trigger_default", "apply_default"} /\ reason'[c] = "defaulted" /\ decider'[c] = "none"

AuthorizedSteps ==
  [][/\ Signed
     /\ act'.name = "cure" => CureOK(act'.c)
     /\ \A c \in C : /\ esc'[c] # esc[c] => StageChangeOK(c)
                     /\ posted'[c] # posted[c] => DeliveryChangeOK(c)
                     /\ via'[c] # via[c] => esc'[c] # esc[c]
                     /\ (reason'[c] # reason[c] \/ decider'[c] # decider[c]) => esc'[c] # esc[c]]_vars

\* A message does what its signers signed, and nothing else (D140, ADR-0029, ADR-0062). It lands on the side of a
\* reject it names. It names the deal's own delivery, or in Held none or late work nobody posted, and never a delivery
\* that another one has replaced. After a cure, late work settles only with its key and from deliverBy. A settlement
\* pays the seller the share it names and releases the key only if it says so.
MessageFits ==
  [][act'.name \in {"early_accept", "mutual_settle"} =>
       LET c == act'.c
           m == act'.msg
       IN /\ m.after = (esc[c] = "Rejected")
          /\ CASE m.names = "posted" -> posted[c] # "none"
               [] m.names = "nothing" -> m.kind = "split" /\ esc[c] = "Held" /\ posted[c] = "none" /\ ~m.key
               [] m.names = "unposted" /\ m.kind = "accept" -> P1 /\ esc[c] = "Held" /\ clk[c] < 3
               [] m.names = "unposted" /\ m.kind = "split" ->
                    esc[c] = "Held" /\ (posted[c] = "none" \/ (m.key /\ clk[c] >= 3))
               [] OTHER -> FALSE
          /\ wallet'[PayoutAddr] - wallet[PayoutAddr] = m.share
          /\ key'[c] = m.key]_vars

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

\* A reject is the last decision (ADR-0048). During its grace period only the price can still move: the decider and
\* what each adjudicator was paid never change again, and no adjudicator decides or returns the work.
RejectStands ==
  [][\A c \in C :
       esc[c] = "Rejected"
         => /\ decider'[c] = decider[c] /\ out'[c].fee = out[c].fee
            /\ esc'[c] \in {"Rejected"} \cup MoneyDone
            /\ (act'.c = c) => act'.name \notin {"decide", "cure"}]_vars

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
(* Overlapping calls: the list of the known ones (crow#1414).                                                       *)
(* Two calls overlap when both are valid in ONE state and the one that lands first decides something the other     *)
(* would have decided differently. Three kinds are told apart:                                                      *)
(*   payout  one call pays the price to PayoutAddr and the other returns it to PayAddr;                             *)
(*   key     one call carries the buyer's key in its calldata, and the other, landed first, leaves it unable to     *)
(*           land, so the key is public and that call pays nobody;                                                  *)
(*   fee     both calls close the deal, one returns the fee to PayAddr and the other pays it to an adjudicator.     *)
(* The property is an allow-list, not a proof that no pair exists: KnownOverlaps names every pair the model         *)
(* reaches, OnlyKnownOverlaps fails on any other pair, and formal/reach.list has TLC reach each named pair, with a  *)
(* trace. A pair closes when its two guards no longer meet: its witness then fails and the row leaves both lists.   *)
(* Each call is asked of the model's own action through ENABLED, so a guard that changes in an action changes here. *)
(*                                                                                                                  *)
(* Which pairs count. Two calls that need the same single signer do not: an adjudicator that may accept or reject,  *)
(* a seller that may deliver or cancel, has a choice, and no one else can land either call without it signing       *)
(* again. Two calls that need the same TWO signers do count: once both have signed two messages, either of them,    *)
(* or anyone who holds both, picks which one lands. So do two calls with different signers.                         *)
(*                                                                                                                  *)
(* What the model over- and under-states here:                                                                      *)
(*   - A delivery needs its seller live in the model (Can("seller")). On the contract anyone who holds a           *)
(*     seller-signed delivery can land it (HoldbackRules._acceptDelivery), so a pair with "deliver" or a carried    *)
(*     call is reachable for more actors than the model's trace shows.                                              *)
(*   - A decision is never signed ahead in the model, so pairs between two decisions of one adjudicator that a      *)
(*     relayer holds, and a held-back return for cure ahead of a later decision, are not found here.                *)
(*   - The buyer's accept has no committed-key condition here; KeyRelease.tla has it.                               *)
(*   - Only pairs valid in the same state are found. A call that becomes valid in the tick another stops being      *)
(*     valid is a deadline split, which AuthorizedMoves and the boundary tests cover.                               *)

Calls == {"accept", "accept_carrying", "settle_paying", "settle_refunding", "settle_with_key", "cancel", "deliver",
          "judge_accept", "judge_accept_carrying", "judge_reject", "judge_escalate", "cure", "cure_carrying",
          "reclaim", "fallback", "default", "refund", "escrow_reclaim"}

\* The call is valid now: someone can send it and it lands.
On(c, n) ==
  CASE n = "accept" -> \E m \in Accepts : m.names = "posted" /\ ENABLED EarlyAccept(c, m)
    [] n = "accept_carrying" -> \E m \in Accepts : m.names = "unposted" /\ ENABLED EarlyAccept(c, m)
    [] n = "settle_paying" -> \E m \in Splits : m.share > 0 /\ ENABLED MutualSettle(c, m)
    [] n = "settle_refunding" -> \E m \in Splits : m.share = 0 /\ ENABLED MutualSettle(c, m)
    [] n = "settle_with_key" -> \E m \in Splits : m.key /\ ENABLED MutualSettle(c, m)
    [] n = "cancel" -> ENABLED Cancel(c)
    [] n = "deliver" -> ENABLED Deliver(c)
    [] n = "judge_accept" ->
         /\ esc[c] # "Held"
         /\ ENABLED DecidePrimary(c, "accept") \/ ENABLED DecideFallback(c, "accept") \/ ENABLED DecideEscalated(c, "accept")
    [] n = "judge_accept_carrying" -> esc[c] = "Held" /\ ENABLED DecidePrimary(c, "accept")
    [] n = "judge_reject" ->
         ENABLED DecidePrimary(c, "reject") \/ ENABLED DecideFallback(c, "reject") \/ ENABLED DecideEscalated(c, "reject")
    [] n = "judge_escalate" -> ENABLED DecidePrimary(c, "escalate") \/ ENABLED DecideFallback(c, "escalate")
    [] n = "cure" -> esc[c] # "Held" /\ ENABLED Cure(c)
    [] n = "cure_carrying" -> esc[c] = "Held" /\ ENABLED Cure(c)
    [] n = "reclaim" -> ENABLED Reclaim(c)
    [] n = "fallback" -> ENABLED TriggerFallback(c)
    [] n = "default" -> ENABLED TriggerDefault(c)
    [] n = "refund" -> ENABLED TriggerRefund(c)
    [] n = "escrow_reclaim" -> ENABLED CppReclaim(c)

\* Whose signatures the call needs. "adjudicator" is the one whose turn it is; a timeout needs none.
Who(n) ==
  CASE n = "accept" -> {"buyer"}
    [] n \in {"accept_carrying", "settle_paying", "settle_refunding", "settle_with_key"} -> Parties
    [] n \in {"cancel", "deliver"} -> {"seller"}
    [] n \in {"judge_accept", "judge_reject", "judge_escalate", "cure"} -> {"adjudicator"}
    [] n \in {"judge_accept_carrying", "cure_carrying"} -> {"adjudicator", "seller"}
    [] n = "escrow_reclaim" -> {"payer"}
    [] OTHER -> {}

\* What the call does to the price: pays it out, returns it, or leaves it held and changes the stage.
Paying == {"accept", "accept_carrying", "settle_paying", "judge_accept", "judge_accept_carrying"}
Refunding(c) == {"settle_refunding", "cancel", "reclaim", "default", "refund", "escrow_reclaim"}
                  \cup (IF c \in Grace THEN {} ELSE {"judge_reject"})
\* The calls whose calldata shows the buyer's key (ADR-0012): an accept, an adjudicator's accept, a settlement with it.
Keyed == {"accept", "accept_carrying", "settle_with_key", "judge_accept", "judge_accept_carrying"}
\* The closing calls that return the fee to PayAddr, and the ones that pay it to the deciding adjudicator. After a
\* reject the fee is paid already, and no adjudicator has a turn.
FeeBack == {"accept", "accept_carrying", "settle_paying", "settle_refunding", "cancel", "reclaim", "default",
            "escrow_reclaim"}
FeePaid == {"judge_accept", "judge_accept_carrying", "judge_reject"}

\* Landing b first leaves a unable to land. A call that closes the deal blocks every other. A call that only changes
\* the stage blocks the ones listed: the fallback's takeover, an escalation and a reject under a grace period end the
\* buyer's accept signed before them (the reject also ends a settlement signed before it, D140); another delivery by
\* the seller replaces the one a message named or carried; a return for cure that carries another delivery does the
\* same. BlocksAsListed checks the rows about an accept or a settlement against the actions, step by step. The two
\* rows about an adjudicator's own call (the fallback's takeover against a decision, another delivery against a
\* carried decision) are asserted by hand: the model never signs a decision ahead, so no step can test them.
StageBlocks(c) ==
  {<<"fallback", "accept">>, <<"fallback", "judge_accept">>, <<"judge_escalate", "accept">>,
   <<"deliver", "accept">>, <<"deliver", "accept_carrying">>, <<"deliver", "judge_accept_carrying">>,
   <<"deliver", "settle_with_key">>, <<"cure_carrying", "settle_with_key">>}
    \cup (IF Bug = "unlisted_block" THEN {} ELSE {<<"cure_carrying", "accept">>})
    \cup (IF c \in Grace THEN {<<"judge_reject", "accept">>, <<"judge_reject", "settle_with_key">>} ELSE {})
Closing(c) == Paying \cup Refunding(c)
Blocks(c, b, a) == b \in Closing(c) \/ <<b, a>> \in StageBlocks(c)

Overlaps(c) ==
  LET on == {n \in Calls : On(c, n)}
      apart(a, b) == a # b /\ (Who(a) # Who(b) \/ Cardinality(Who(a)) > 1)
  IN {<<"payout", a, b>> : <<a, b>> \in {x \in (on \cap Paying) \X (on \cap Refunding(c)) : apart(x[1], x[2])}}
     \cup {<<"key", a, b>> : <<a, b>> \in {x \in (on \cap Keyed) \X (on \ Keyed) : apart(x[1], x[2]) /\ Blocks(c, x[2], x[1])}}
     \cup {<<"fee", a, b>> : <<a, b>> \in {x \in (on \cap FeeBack) \X (on \cap FeePaid) : apart(x[1], x[2])}}

\* Every overlap the model reaches, in both profiles, with where it is recorded (docs/audit/known-issues.md unless
\* another file is named). "accept" is the buyer's accept of a posted delivery; "_carrying" calls land the seller's
\* delivery themselves, in Held (phase one only).
KnownOverlaps == {
  \* The late accept (crow#1251; the H-2 limit): in Delivered from judgeBy, the buyer's accept and the fallback's
  \* takeover. The key is public and the accept pays nobody.
  <<"key", "accept", "fallback">>,
  \* The H-2 limit, before judgeBy: the buyer's accept against the primary's reject or escalation. A return for cure
  \* does not end the accept, so no such pair exists.
  <<"payout", "accept", "judge_reject">>, <<"key", "accept", "judge_reject">>, <<"key", "accept", "judge_escalate">>,
  \* CX-1: the seller's cancel ahead of a call that carries its unposted delivery.
  <<"payout", "accept_carrying", "cancel">>, <<"key", "accept_carrying", "cancel">>,
  <<"payout", "judge_accept_carrying", "cancel">>, <<"key", "judge_accept_carrying", "cancel">>,
  \* CX-1, the settlement variant (crow#1356): the seller signed both.
  <<"payout", "settle_paying", "cancel">>, <<"key", "settle_with_key", "cancel">>,
  \* OS-1's rest: the seller posts another delivery ahead of a call that carries or names one.
  <<"key", "accept_carrying", "deliver">>, <<"key", "judge_accept_carrying", "deliver">>,
  <<"key", "accept", "deliver">>, <<"key", "settle_with_key", "deliver">>,
  \* After a return for cure: the primary returns another delivery, carried in its own call, ahead of the buyer's accept
  \* of the first returned work or of a settlement that names it (known-issues CX-2).
  <<"key", "accept", "cure_carrying">>, <<"key", "settle_with_key", "cure_carrying">>,
  \* A settlement beside an adjudicator's turn or the buyer's accept, by design (ADR-0019): both parties signed it, and
  \* whichever lands first stands.
  <<"payout", "settle_paying", "judge_reject">>, <<"payout", "judge_accept", "settle_refunding">>,
  <<"payout", "judge_accept_carrying", "settle_refunding">>, <<"payout", "accept", "settle_refunding">>,
  <<"key", "settle_with_key", "judge_reject">>, <<"key", "judge_accept", "settle_refunding">>,
  <<"key", "judge_accept", "settle_paying">>, <<"key", "judge_accept_carrying", "settle_refunding">>,
  <<"key", "judge_accept_carrying", "settle_paying">>, <<"key", "accept", "settle_refunding">>,
  <<"key", "accept", "settle_paying">>,
  \* After the escrow's expiry: a settlement that only refunds and names the key, against the payer's own reclaim on
  \* the escrow. Either way the payment address has the whole hold.
  <<"key", "settle_with_key", "escrow_reclaim">>,
  \* A settlement against a timeout that is due (the H-2 limit; late work, NV-2).
  <<"payout", "settle_paying", "reclaim">>, <<"key", "settle_with_key", "reclaim">>,
  <<"payout", "settle_paying", "default">>, <<"key", "settle_with_key", "default">>,
  \* Two messages that the buyer and the seller both signed, for one deal: a refund settlement beside a paying one,
  \* a settlement beside one that carries the key, or a settlement beside the buyer's accept that carries the
  \* seller's delivery. Either party, or anyone who holds both, picks the one that lands (the review of crow#1446).
  <<"payout", "settle_paying", "settle_refunding">>, <<"payout", "accept_carrying", "settle_refunding">>,
  <<"key", "settle_with_key", "settle_paying">>, <<"key", "settle_with_key", "settle_refunding">>,
  <<"key", "accept_carrying", "settle_paying">>, <<"key", "accept_carrying", "settle_refunding">>,
  \* The fee, in Held: the seller's cancel returns it, and the primary's accept that carries the delivery earns it
  \* (CX-1 again, seen from the fee).
  <<"fee", "cancel", "judge_accept_carrying">>,
  \* The fee: the buyer's accept, or a settlement, ahead of the adjudicator's decision. The adjudicator judged and
  \* is not paid; by design (docs/audit/threat-model.md, the buyer's row and "what the model leaves out").
  <<"fee", "accept", "judge_accept">>, <<"fee", "accept", "judge_reject">>,
  <<"fee", "accept_carrying", "judge_accept_carrying">>, <<"fee", "accept", "judge_accept_carrying">>,
  <<"fee", "settle_paying", "judge_accept">>, <<"fee", "settle_paying", "judge_reject">>,
  <<"fee", "settle_refunding", "judge_accept">>, <<"fee", "settle_refunding", "judge_reject">>,
  <<"fee", "settle_paying", "judge_accept_carrying">>, <<"fee", "settle_refunding", "judge_accept_carrying">>}

OnlyKnownOverlaps == \A c \in C : Overlaps(c) \subseteq KnownOverlaps

\* StageBlocks, checked against the actions. Take a message with the key that was signed ahead and can land. If a step
\* by someone else leaves it unable to land, that step closed the deal or is listed as blocking that kind of message.
\* Time passing and a signer halting are not calls.
CanLand(c, m) == CASE m.kind = "accept" -> ENABLED EarlyAccept(c, m)
                   [] m.kind = "split" -> ENABLED MutualSettle(c, m)
                   [] OTHER -> FALSE
MsgCall(m) == IF m.kind = "split" THEN "settle_with_key"
              ELSE IF m.names = "unposted" THEN "accept_carrying" ELSE "accept"
StepCall(c) == CASE esc'[c] \in MoneyDone \/ act'.name = "cpp_reclaim" -> "closing"
                 [] act'.name = "deliver" -> "deliver"
                 [] act'.name = "trigger_fallback" -> "fallback"
                 [] act'.name = "trigger_default" -> "default"
                 [] act'.name = "cure" /\ esc[c] = "Held" -> "cure_carrying"
                 [] act'.name = "decide" /\ esc'[c] = "Escalated" -> "judge_escalate"
                 [] act'.name = "decide" /\ esc'[c] = "Rejected" -> "judge_reject"
                 [] OTHER -> act'.name
BlocksAsListed ==
  [][\A c \in C :
       (/\ act'.c = c /\ act'.name \notin {"tick", "crash", "sign"}
        /\ msg[c].kind \in {"accept", "split"} /\ msg[c].key
        /\ CanLand(c, msg[c]) /\ ~CanLand(c, msg[c])')
         => StepCall(c) = "closing" \/ Blocks(c, StepCall(c), MsgCall(msg[c]))]_vars

\* For the first run of a changed model: prints every overlap a state has, so the list above can be compared.
PrintOverlaps == \A c \in C : \A l \in Overlaps(c) : PrintT(l)

Overlapping(l) == \E c \in C : l \in Overlaps(c)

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
\* Phase one: the primary's accept carries the delivery from Held.
W_ReleasedCarryingDelivery == ~Some(LAMBDA c : Did("decide", "Held", c) /\ esc[c] = "Released")
\* Timeouts.
W_Reclaimed == ~Some(LAMBDA c : Did("reclaim", "Held", c))
\* A cancel, and one signed ahead that lands after its seller halted.
W_Cancelled == ~Some(LAMBDA c : Did("cancel", "Held", c))
W_CancelledAfterSellerHalted == ~Some(LAMBDA c : Did("cancel", "Held", c) /\ down = "seller")
\* A cancel signed ahead and never submitted: the seller's delivery landed first.
W_DeliveredOverASignedCancel == ~Some(LAMBDA c : msg[c] = CancelMsg /\ esc[c] = "Delivered")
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
\* Cure (ADR-0062): a delivery returned, posted or carried by the cure; another delivered after it; and each way a deal
\* closes on returned work.
W_ReturnedForCure == ~Some(LAMBDA c : Did("cure", "Delivered", c))
W_ReturnedCarryingDelivery == ~Some(LAMBDA c : Did("cure", "Held", c))
W_DeliveredAgain == ~Some(LAMBDA c : Did("deliver", "Held", c) /\ act.was = "returned")
W_ReclaimedAfterReturn == ~Some(LAMBDA c : Did("reclaim", "Held", c) /\ act.was = "returned")
W_AcceptedReturnedWork == ~Some(LAMBDA c : Did("early_accept", "Held", c) /\ act.was = "returned" /\ act.msg.names = "posted")
W_SettledOnReturnedWork == ~Some(LAMBDA c : Did("mutual_settle", "Held", c) /\ act.was = "returned" /\ act.msg.names = "posted")
W_SettledLateWorkAfterReturn ==
  ~Some(LAMBDA c : Did("mutual_settle", "Held", c) /\ act.was = "returned" /\ act.msg.names = "unposted" /\ key[c])
\* Grace (ADR-0048): a reject by each adjudicator that holds the price, and each way the price then moves.
W_HeldByPrimary == ~Some(LAMBDA c : Did("decide", "Delivered", c) /\ esc[c] = "Rejected")
W_HeldByFallback == ~Some(LAMBDA c : Did("decide", "FallbackJudging", c) /\ esc[c] = "Rejected")
W_HeldOnEscalation == ~Some(LAMBDA c : Did("decide", "Escalated", c) /\ esc[c] = "Rejected")
W_AcceptedAfterReject == ~Some(LAMBDA c : Did("early_accept", "Rejected", c))
W_SettledAfterReject == ~Some(LAMBDA c : Did("mutual_settle", "Rejected", c))
W_RefundedAfterGrace == ~Some(LAMBDA c : Did("trigger_refund", "Rejected", c) /\ ~cppRec[c])
W_ReclaimedOnEscrowAfterReject == ~Some(LAMBDA c : Did("cpp_reclaim", "Rejected", c))
\* Messages signed ahead (Presign): one lands after its signer halted, before and after a reject; one is left naming
\* work that another delivery has replaced.
W_LandedAfterSignerHalted == ~Some(LAMBDA c : Did("early_accept", "Delivered", c) /\ down = "buyer")
W_LandedInGraceAfterSignerHalted == ~Some(LAMBDA c : Did("early_accept", "Rejected", c) /\ down = "buyer")
W_OlderMessageLeftOver == ~Some(LAMBDA c : msg[c].names = "older" /\ esc[c] = "Delivered")
W_EarlierMessageAfterReject == ~Some(LAMBDA c : esc[c] = "Rejected" /\ msg[c] # NoMsg /\ ~msg[c].after)
\* Full profile only: what phase one cuts is still reached here.
W_OfferExpired == ~Some(LAMBDA c : esc[c] = "Expired")
W_DefaultApplied == ~Some(LAMBDA c : Did("apply_default", "Defaulted", c))

\* Every pair KnownOverlaps names is reached (crow#1414): TLC prints the trace to a state where both calls are valid.
W_Overlap_Key_Accept_Vs_Fallback == ~Overlapping(<<"key", "accept", "fallback">>)
W_Overlap_Payout_Accept_Vs_JudgeReject == ~Overlapping(<<"payout", "accept", "judge_reject">>)
W_Overlap_Key_Accept_Vs_JudgeReject == ~Overlapping(<<"key", "accept", "judge_reject">>)
W_Overlap_Key_Accept_Vs_JudgeEscalate == ~Overlapping(<<"key", "accept", "judge_escalate">>)
W_Overlap_Payout_AcceptCarrying_Vs_Cancel == ~Overlapping(<<"payout", "accept_carrying", "cancel">>)
W_Overlap_Key_AcceptCarrying_Vs_Cancel == ~Overlapping(<<"key", "accept_carrying", "cancel">>)
W_Overlap_Payout_JudgeAcceptCarrying_Vs_Cancel == ~Overlapping(<<"payout", "judge_accept_carrying", "cancel">>)
W_Overlap_Key_JudgeAcceptCarrying_Vs_Cancel == ~Overlapping(<<"key", "judge_accept_carrying", "cancel">>)
W_Overlap_Payout_SettlePaying_Vs_Cancel == ~Overlapping(<<"payout", "settle_paying", "cancel">>)
W_Overlap_Key_SettleWithKey_Vs_Cancel == ~Overlapping(<<"key", "settle_with_key", "cancel">>)
W_Overlap_Key_AcceptCarrying_Vs_Deliver == ~Overlapping(<<"key", "accept_carrying", "deliver">>)
W_Overlap_Key_JudgeAcceptCarrying_Vs_Deliver == ~Overlapping(<<"key", "judge_accept_carrying", "deliver">>)
W_Overlap_Key_Accept_Vs_Deliver == ~Overlapping(<<"key", "accept", "deliver">>)
W_Overlap_Key_SettleWithKey_Vs_Deliver == ~Overlapping(<<"key", "settle_with_key", "deliver">>)
W_Overlap_Key_Accept_Vs_CureCarrying == ~Overlapping(<<"key", "accept", "cure_carrying">>)
W_Overlap_Key_SettleWithKey_Vs_CureCarrying == ~Overlapping(<<"key", "settle_with_key", "cure_carrying">>)
W_Overlap_Payout_SettlePaying_Vs_JudgeReject == ~Overlapping(<<"payout", "settle_paying", "judge_reject">>)
W_Overlap_Payout_JudgeAccept_Vs_SettleRefunding == ~Overlapping(<<"payout", "judge_accept", "settle_refunding">>)
W_Overlap_Payout_JudgeAcceptCarrying_Vs_SettleRefunding == ~Overlapping(<<"payout", "judge_accept_carrying", "settle_refunding">>)
W_Overlap_Payout_Accept_Vs_SettleRefunding == ~Overlapping(<<"payout", "accept", "settle_refunding">>)
W_Overlap_Key_SettleWithKey_Vs_JudgeReject == ~Overlapping(<<"key", "settle_with_key", "judge_reject">>)
W_Overlap_Key_JudgeAccept_Vs_SettleRefunding == ~Overlapping(<<"key", "judge_accept", "settle_refunding">>)
W_Overlap_Key_JudgeAccept_Vs_SettlePaying == ~Overlapping(<<"key", "judge_accept", "settle_paying">>)
W_Overlap_Key_JudgeAcceptCarrying_Vs_SettleRefunding == ~Overlapping(<<"key", "judge_accept_carrying", "settle_refunding">>)
W_Overlap_Key_JudgeAcceptCarrying_Vs_SettlePaying == ~Overlapping(<<"key", "judge_accept_carrying", "settle_paying">>)
W_Overlap_Key_Accept_Vs_SettleRefunding == ~Overlapping(<<"key", "accept", "settle_refunding">>)
W_Overlap_Key_Accept_Vs_SettlePaying == ~Overlapping(<<"key", "accept", "settle_paying">>)
W_Overlap_Key_SettleWithKey_Vs_EscrowReclaim == ~Overlapping(<<"key", "settle_with_key", "escrow_reclaim">>)
W_Overlap_Payout_SettlePaying_Vs_Reclaim == ~Overlapping(<<"payout", "settle_paying", "reclaim">>)
W_Overlap_Key_SettleWithKey_Vs_Reclaim == ~Overlapping(<<"key", "settle_with_key", "reclaim">>)
W_Overlap_Payout_SettlePaying_Vs_Default == ~Overlapping(<<"payout", "settle_paying", "default">>)
W_Overlap_Key_SettleWithKey_Vs_Default == ~Overlapping(<<"key", "settle_with_key", "default">>)
W_Overlap_Payout_SettlePaying_Vs_SettleRefunding == ~Overlapping(<<"payout", "settle_paying", "settle_refunding">>)
W_Overlap_Payout_AcceptCarrying_Vs_SettleRefunding == ~Overlapping(<<"payout", "accept_carrying", "settle_refunding">>)
W_Overlap_Key_SettleWithKey_Vs_SettlePaying == ~Overlapping(<<"key", "settle_with_key", "settle_paying">>)
W_Overlap_Key_SettleWithKey_Vs_SettleRefunding == ~Overlapping(<<"key", "settle_with_key", "settle_refunding">>)
W_Overlap_Key_AcceptCarrying_Vs_SettlePaying == ~Overlapping(<<"key", "accept_carrying", "settle_paying">>)
W_Overlap_Key_AcceptCarrying_Vs_SettleRefunding == ~Overlapping(<<"key", "accept_carrying", "settle_refunding">>)
W_Overlap_Fee_Cancel_Vs_JudgeAcceptCarrying == ~Overlapping(<<"fee", "cancel", "judge_accept_carrying">>)
W_Overlap_Fee_Accept_Vs_JudgeAccept == ~Overlapping(<<"fee", "accept", "judge_accept">>)
W_Overlap_Fee_Accept_Vs_JudgeReject == ~Overlapping(<<"fee", "accept", "judge_reject">>)
W_Overlap_Fee_AcceptCarrying_Vs_JudgeAcceptCarrying == ~Overlapping(<<"fee", "accept_carrying", "judge_accept_carrying">>)
W_Overlap_Fee_Accept_Vs_JudgeAcceptCarrying == ~Overlapping(<<"fee", "accept", "judge_accept_carrying">>)
W_Overlap_Fee_SettlePaying_Vs_JudgeAccept == ~Overlapping(<<"fee", "settle_paying", "judge_accept">>)
W_Overlap_Fee_SettlePaying_Vs_JudgeReject == ~Overlapping(<<"fee", "settle_paying", "judge_reject">>)
W_Overlap_Fee_SettleRefunding_Vs_JudgeAccept == ~Overlapping(<<"fee", "settle_refunding", "judge_accept">>)
W_Overlap_Fee_SettleRefunding_Vs_JudgeReject == ~Overlapping(<<"fee", "settle_refunding", "judge_reject">>)
W_Overlap_Fee_SettlePaying_Vs_JudgeAcceptCarrying == ~Overlapping(<<"fee", "settle_paying", "judge_accept_carrying">>)
W_Overlap_Fee_SettleRefunding_Vs_JudgeAcceptCarrying == ~Overlapping(<<"fee", "settle_refunding", "judge_accept_carrying">>)
=============================================================================
