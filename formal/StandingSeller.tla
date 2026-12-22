--------------------------- MODULE StandingSeller ---------------------------
(***************************************************************************)
(* What a seller's standing-offer contract takes its key to have signed    *)
(* (contracts/src/HoldbackStandingSeller.sol; ADR-0040). Holdback.tla       *)
(* treats a signature as "the named actor took the step". This model opens  *)
(* that step for one seller contract: the rules contract asks it, through   *)
(* ERC-1271, whether the seller signed a digest, and the contract answers   *)
(* from one key, two flags and the template in the signature.               *)
(*                                                                          *)
(* A template is "work" (delivered after funding) or "file" (one fixed      *)
(* file, with a standing delivery). A take is a template filled by a buyer. *)
(* An ask is the digest the rules contract checks: the offer of a take, a   *)
(* delivery on a take (the template's standing one or another), or any      *)
(* other message of that deal (a settlement), under the domain of the rules *)
(* deployment the template names or of another one, on this chain or        *)
(* another. A signature is the key's own over that digest, or a blob: a     *)
(* take or a standing delivery, which carries the template and the fill.    *)
(*                                                                          *)
(* The rules contract is abstract: it funds a commitment ID once, and lands *)
(* one delivery on a funded deal, each only when the seller contract says   *)
(* yes. Money, deadlines and the other parties are Holdback.tla's.          *)
(*                                                                          *)
(* Bug selects a deliberately broken variant for formal/broken/standing/    *)
(* ("none" is the model itself).                                            *)
(***************************************************************************)
EXTENDS Naturals, FiniteSets

CONSTANTS Bug

Bugs == {"none", "take_after_revoke", "take_after_retire", "take_after_expiry", "future_take", "unsigned_template",
         "any_rules", "any_chain", "blob_signs_other", "standing_without_delivery", "cross_take_delivery",
         "retire_stops_delivery", "revoke_stops_delivery", "revoke_by_anyone", "retire_by_anyone", "unrevoke",
         "fund_twice", "standing_funds", "standing_unsigned", "standing_any_rules", "standing_other_delivery",
         "standing_cross_template", "take_cross", "unretire", "unsign", "sign_by_anyone", "digest_by_anyone"}
ASSUME Bug \in Bugs

Templates == {"work", "file"}
HasDelivery(t) == t = "file"
Fills == {"a", "b"}
Takes == Templates \X Fills

\* The digest the rules contract asks about. An offer names no delivery, so its dlv is fixed.
Asks == {a \in [kind : {"offer", "delivery", "other"}, t : Templates, f : Fills, dlv : {"standing", "another"},
                rules : {"named", "elsewhere"}, chain : {"this", "another"}] :
           a.kind # "delivery" => a.dlv = "standing"}
Here(a) == a.rules = "named" /\ a.chain = "this"
OfferAsk(t, f) == [kind |-> "offer", t |-> t, f |-> f, dlv |-> "standing", rules |-> "named", chain |-> "this"]
DeliveryAsk(t, f, d) == [kind |-> "delivery", t |-> t, f |-> f, dlv |-> d, rules |-> "named", chain |-> "this"]

Blobs == [kind : {"take", "standing"}, t : Templates, f : Fills]
NoAsk == [kind |-> "none", t |-> "work", f |-> "a", dlv |-> "standing", rules |-> "named", chain |-> "this"]
\* The key's own signature names no template and no fill.
KeySig == [kind |-> "key", t |-> "work", f |-> "a"]

VARIABLES
  signed,     \* the templates the key signed under this contract's domain
  revoked,    \* revoked[templateHash]
  retired,    \* the one-way flag
  expired,    \* the templates whose expiresAt has passed
  future,     \* the fills whose createdAt is still ahead of the block time
  keySigned,  \* one digest the key signed directly (case 1), or NoAsk
  funded,     \* per take on the named deployment: "no", or how its offer was approved ("take" or "key")
  funds,      \* how often each take funded
  delivered,  \* per take: "no", or the delivery that landed ("standing" or "another")
  act         \* history: the last step, who took it and how the seller's signature was given

vars == <<signed, revoked, retired, expired, future, keySigned, funded, funds, delivered, act>>
NoHistory == <<signed, revoked, retired, expired, future, keySigned, funded, funds, delivered>>

Init ==
  /\ signed = {} /\ revoked = {} /\ retired = FALSE /\ expired = {}
  /\ future \in SUBSET Fills
  /\ keySigned = NoAsk
  /\ funded = [x \in Takes |-> "no"] /\ funds = [x \in Takes |-> 0] /\ delivered = [x \in Takes |-> "no"]
  /\ act = [name |-> "init", by |-> "nobody", how |-> "none"]

-----------------------------------------------------------------------------
(* isValidSignature: the three cases. *)

\* Case 1: the key's own ECDSA signature over the digest. Whatever the key signs, on any deployment or chain.
KeyApproves(a) == keySigned = a

\* Case 2: a take. The key signed the template; it is not revoked, the contract is not retired, the template has not
\* expired, the fill's createdAt is not ahead; and the digest is the offer of this very take under the domain of the
\* rules deployment the template names, on this chain.
TakeApproves(b, a) ==
  /\ b.kind = "take"
  /\ b.t \in signed \/ Bug = "unsigned_template"
  /\ ~retired \/ Bug = "take_after_retire"
  /\ b.t \notin revoked \/ Bug = "take_after_revoke"
  /\ b.t \notin expired \/ Bug = "take_after_expiry"
  /\ b.f \notin future \/ Bug = "future_take"
  /\ a.kind = "offer" \/ (Bug = "blob_signs_other" /\ a.kind = "other")
  /\ (a.t = b.t /\ a.f = b.f) \/ Bug = "take_cross"
  /\ a.rules = "named" \/ Bug = "any_rules"
  /\ a.chain = "this" \/ Bug = "any_chain"

\* Case 3: a standing delivery. The key signed the template, the template carries one, and the digest is that delivery
\* on this very take. Revocation, retirement and expiry do not end it.
StandingApproves(b, a) ==
  /\ b.kind = "standing"
  /\ b.t \in signed \/ Bug = "standing_unsigned"
  /\ HasDelivery(b.t) \/ Bug = "standing_without_delivery"
  /\ ~retired \/ Bug # "retire_stops_delivery"
  /\ b.t \notin revoked \/ Bug # "revoke_stops_delivery"
  /\ \/ a.kind = "delivery" /\ (a.dlv = "standing" \/ Bug = "standing_other_delivery")
     \/ Bug = "standing_funds" /\ a.kind = "offer"
  /\ a.t = b.t \/ Bug = "standing_cross_template"
  /\ a.f = b.f \/ Bug = "cross_take_delivery"
  /\ Here(a) \/ Bug = "standing_any_rules"

Approves(sig, a) == IF sig.kind = "key" THEN KeyApproves(a) ELSE TakeApproves(sig, a) \/ StandingApproves(sig, a)

Sigs == {KeySig} \cup Blobs
How(sig) == sig.kind

-----------------------------------------------------------------------------
(* The key's steps. A relayed revoke or retire carries the key's signature, so it is the key's step. *)

SignTemplate(t, who) ==
  /\ who = "key" \/ Bug = "sign_by_anyone"
  /\ t \notin signed
  /\ signed' = signed \cup {t}
  /\ act' = [name |-> "sign_template", by |-> who, how |-> "none"]
  /\ UNCHANGED <<revoked, retired, expired, future, keySigned, funded, funds, delivered>>

\* The key signs one digest directly: a per-buyer offer, a per-buyer delivery, a settlement. One digest at a time, and
\* for one fill on the named deployment, is enough to show the key path beside the blobs and keeps the check small.
KeyAsks == {a \in Asks : a.f = "a" /\ Here(a)}
SignDigest(a, who) ==
  /\ who = "key" \/ Bug = "digest_by_anyone"
  /\ keySigned # a
  /\ keySigned' = a
  /\ act' = [name |-> "sign_digest", by |-> who, how |-> "none"]
  /\ UNCHANGED <<signed, revoked, retired, expired, future, funded, funds, delivered>>

Revoke(t, who) ==
  /\ who = "key" \/ Bug = "revoke_by_anyone"
  /\ t \notin revoked
  /\ revoked' = revoked \cup {t}
  /\ act' = [name |-> "revoke", by |-> who, how |-> "none"]
  /\ UNCHANGED <<signed, retired, expired, future, keySigned, funded, funds, delivered>>

Unrevoke(t) ==
  /\ Bug = "unrevoke" /\ t \in revoked
  /\ revoked' = revoked \ {t}
  /\ act' = [name |-> "unrevoke", by |-> "key", how |-> "none"]
  /\ UNCHANGED <<signed, retired, expired, future, keySigned, funded, funds, delivered>>

Unsign(t) ==
  /\ Bug = "unsign" /\ t \in signed
  /\ signed' = signed \ {t}
  /\ act' = [name |-> "unsign", by |-> "key", how |-> "none"]
  /\ UNCHANGED <<revoked, retired, expired, future, keySigned, funded, funds, delivered>>

Unretire ==
  /\ Bug = "unretire" /\ retired
  /\ retired' = FALSE
  /\ act' = [name |-> "unretire", by |-> "key", how |-> "none"]
  /\ UNCHANGED <<signed, revoked, expired, future, keySigned, funded, funds, delivered>>

Retire(who) ==
  /\ who = "key" \/ Bug = "retire_by_anyone"
  /\ ~retired
  /\ retired' = TRUE
  /\ act' = [name |-> "retire", by |-> who, how |-> "none"]
  /\ UNCHANGED <<signed, revoked, expired, future, keySigned, funded, funds, delivered>>

-----------------------------------------------------------------------------
(* Time. *)

Expire(t) ==
  /\ t \notin expired
  /\ expired' = expired \cup {t}
  /\ act' = [name |-> "tick", by |-> "nobody", how |-> "none"]
  /\ UNCHANGED <<signed, revoked, retired, future, keySigned, funded, funds, delivered>>

Arrive(f) ==
  /\ f \in future
  /\ future' = future \ {f}
  /\ act' = [name |-> "tick", by |-> "nobody", how |-> "none"]
  /\ UNCHANGED <<signed, revoked, retired, expired, keySigned, funded, funds, delivered>>

-----------------------------------------------------------------------------
(* The rules contract, on the named deployment: anyone relays. *)

\* agreeAndFund: a commitment ID funds once (stage None), with the seller's signature over the offer.
Fund(x, sig) ==
  /\ funded[x] = "no" \/ Bug = "fund_twice"
  /\ Approves(sig, OfferAsk(x[1], x[2]))
  /\ funded' = [funded EXCEPT ![x] = How(sig)]
  /\ funds' = [funds EXCEPT ![x] = IF @ < 2 THEN @ + 1 ELSE @]
  /\ act' = [name |-> "fund", by |-> "anyone", how |-> How(sig)]
  /\ UNCHANGED <<signed, revoked, retired, expired, future, keySigned, delivered>>

\* deliver: one delivery on a funded deal, with the seller's signature over it.
Deliver(x, d, sig) ==
  /\ funded[x] # "no" /\ delivered[x] = "no"
  /\ Approves(sig, DeliveryAsk(x[1], x[2], d))
  /\ delivered' = [delivered EXCEPT ![x] = d]
  /\ act' = [name |-> "deliver", by |-> "anyone", how |-> How(sig)]
  /\ UNCHANGED <<signed, revoked, retired, expired, future, keySigned, funded, funds>>

Next ==
  \/ \E t \in Templates :
       \/ Unrevoke(t) \/ Unsign(t) \/ Expire(t)
       \/ \E who \in {"key", "anyone"} : SignTemplate(t, who) \/ Revoke(t, who)
  \/ Unretire
  \/ \E who \in {"key", "anyone"} : Retire(who)
  \/ \E a \in KeyAsks, who \in {"key", "anyone"} : SignDigest(a, who)
  \/ \E f \in Fills : Arrive(f)
  \/ \E x \in Takes, sig \in Sigs : Fund(x, sig) \/ \E d \in {"standing", "another"} : Deliver(x, d, sig)

Spec == Init /\ [][Next]_vars

-----------------------------------------------------------------------------
(* Safety *)

TypeOK ==
  /\ signed \subseteq Templates /\ revoked \subseteq Templates /\ expired \subseteq Templates
  /\ retired \in BOOLEAN /\ future \subseteq Fills
  /\ keySigned \in Asks \cup {NoAsk}
  /\ funded \in [Takes -> {"no", "take", "key"}] /\ funds \in [Takes -> 0..2]
  /\ delivered \in [Takes -> {"no", "standing", "another"}]

\* A blob approves one digest and nothing else: the offer of its own take, or the standing delivery on its own take,
\* under the named deployment on this chain. Never a settlement, another delivery, another take, another deployment
\* or another chain, whatever the key has signed and whatever the flags say.
BlobSignsOnlyItsOwn ==
  \A b \in Blobs, a \in Asks :
    (TakeApproves(b, a) \/ StandingApproves(b, a))
      => /\ Here(a) /\ a.t = b.t /\ a.f = b.f /\ b.t \in signed
         /\ \/ b.kind = "take" /\ a.kind = "offer"
            \/ b.kind = "standing" /\ a.kind = "delivery" /\ a.dlv = "standing" /\ HasDelivery(b.t)

\* A deal funds without the key's own signature of its offer only while its template is open: signed by the key, not
\* revoked, the contract not retired, the template not expired, and the fill's createdAt not ahead. Judged on the
\* state before the step, and for every way of funding but the key path, so a blob of another kind that funded would
\* be caught here too.
TakeNeedsAnOpenTemplate ==
  [][\A x \in Takes :
       (funded[x] = "no" /\ funded'[x] \notin {"no", "key"})
         => /\ x[1] \in signed /\ x[1] \notin revoked /\ ~retired /\ x[1] \notin expired /\ x[2] \notin future]_vars

\* Anything the seller is taken to have signed outside a template came from the key itself: a deal funded on the key
\* path, a delivery that is not the standing one.
OnlyTheKeyGoesBeyondTheTemplate ==
  [][/\ \A x \in Takes : (funded[x] = "no" /\ funded'[x] = "key") => keySigned = OfferAsk(x[1], x[2])
     /\ \A x \in Takes : (delivered[x] = "no" /\ delivered'[x] = "another")
          => keySigned = DeliveryAsk(x[1], x[2], "another")
     /\ \A x \in Takes : (delivered[x] = "no" /\ delivered'[x] = "standing")
          => \/ keySigned = DeliveryAsk(x[1], x[2], "standing")
             \/ x[1] \in signed /\ HasDelivery(x[1])]_vars

\* A funded take of a file template keeps the approval of its standing delivery, through revocation, retirement and
\* expiry. The property is about the seller contract's answer. Whether the delivery then lands is the rules
\* contract's matter: it lands only before deliverBy, and only if no other delivery landed first.
FundedTakeKeepsItsDelivery ==
  \A x \in Takes :
    (funded[x] = "take" /\ HasDelivery(x[1]))
      => StandingApproves([kind |-> "standing", t |-> x[1], f |-> x[2]], DeliveryAsk(x[1], x[2], "standing"))

\* Only the key writes: a template signed, a digest signed, a revocation, the retirement.
OnlyTheKeyWrites ==
  [][(signed' # signed \/ keySigned' # keySigned \/ revoked' # revoked \/ retired' # retired) => act'.by = "key"]_vars

\* Revocation and retirement are for good, and so is a template's signature.
OneWay == [][revoked \subseteq revoked' /\ (retired => retired') /\ signed \subseteq signed']_vars

\* The rules contract funds one commitment ID once: a take replayed funds nothing.
FundsOnce == \A x \in Takes : funds[x] <= 1

-----------------------------------------------------------------------------
(* Reach witnesses: each names a state the model must reach, so no property passes for want of behaviour. *)

W_TakeFunded == ~(\E x \in Takes : funded[x] = "take")
W_TakeOfAWorkTemplateDeliveredByTheKey == ~(funded[<<"work", "a">>] = "take" /\ delivered[<<"work", "a">>] = "another")
W_StandingDelivered == ~(\E x \in Takes : funded[x] = "take" /\ delivered[x] = "standing")
W_StandingDeliveredAfterRetire == ~(\E x \in Takes : delivered[x] = "standing" /\ retired /\ act.name = "deliver")
W_StandingDeliveredAfterRevoke ==
  ~(\E x \in Takes : delivered[x] = "standing" /\ x[1] \in revoked /\ act.name = "deliver")
W_FundedOnTheKeyPathAfterRetire == ~(\E x \in Takes : funded[x] = "key" /\ retired /\ act.name = "fund")
W_BothFillsTookOneTemplate == ~(funded[<<"file", "a">>] = "take" /\ funded[<<"file", "b">>] = "take")

=============================================================================
