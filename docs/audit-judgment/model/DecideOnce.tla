----------------------------- MODULE DecideOnce -----------------------------
(* One deal and stage (commitment, role, attempt) in the adjudicator service, apps/adjudicator/src/
   service.ts, decideTask: the panel's result, the judgment record, the durable store of judged results,
   the published record and the signed Decision.

   It checks that at most one record is ever published and at most one Decision signed for the stage,
   whatever the judges would answer if asked again, across crashes and a store that fails; that a record
   is in the store before it is published; and that a held reject is not signed before its hold ends.

   It does not model the chain, the delivery, the keys or the panel's seed. The service refuses a stage
   whose delivery or seed differs from the one it judged; that rule is tested, not modelled.

   Bug = "none" is the service as written. *)
EXTENDS Naturals, FiniteSets

CONSTANTS MaxCrashes, Bug

Decisions == {"accept", "reject", "escalate"}
None == "none"

VARIABLES
  memDraft,   \* in the process: the panel's result before the record is built
  durDraft,   \* durable: the panel's result, kept only when the record could not be built
  memJudged,  \* in the process: NoJ or [decision, published]
  durJudged,  \* durable: NoJ or [decision, published]
  published,  \* decisions whose record was published
  signed,     \* decisions signed as a Decision message
  panels,     \* how often the judges were asked
  holdOver,   \* TRUE once a reject's hold has ended
  crashes

vars == <<memDraft, durDraft, memJudged, durJudged, published, signed, panels, holdOver, crashes>>

J(d, p) == [decision |-> d, published |-> p]
NoJ == J(None, FALSE)

Init ==
  /\ memDraft = None /\ durDraft = None
  /\ memJudged = NoJ /\ durJudged = NoJ
  /\ published = {} /\ signed = {}
  /\ panels = 0 /\ holdOver = FALSE /\ crashes = 0

(* #restore: a kept result is read back before anything is judged. *)
RestoreKept ==
  /\ memJudged = NoJ /\ durJudged # NoJ
  /\ memJudged' = durJudged
  /\ UNCHANGED <<memDraft, durDraft, durJudged, published, signed, panels, holdOver, crashes>>

(* #heldDraft: a kept panel result is read back before the judges are asked. *)
LoadDraft ==
  /\ memJudged = NoJ /\ durJudged = NoJ
  /\ memDraft = None /\ durDraft # None
  /\ memDraft' = durDraft
  /\ UNCHANGED <<durDraft, memJudged, durJudged, published, signed, panels, holdOver, crashes>>

(* runPipeline: the judges answer; asked again they may answer otherwise. *)
RunPanel ==
  /\ memJudged = NoJ
  /\ Bug = "no_restore" \/ durJudged = NoJ
  /\ memDraft = None
  /\ Bug = "no_restore" \/ durDraft = None
  /\ panels' = panels + 1
  /\ memDraft' \in Decisions
  /\ UNCHANGED <<durDraft, memJudged, durJudged, published, signed, holdOver, crashes>>

(* #record builds the judgment record. When it cannot, the panel's result is kept, if the store takes it. *)
BuildRecord ==
  /\ memJudged = NoJ /\ memDraft # None
  /\ \/ /\ memJudged' = J(memDraft, FALSE)
        /\ memDraft' = None
        /\ UNCHANGED durDraft
     \/ /\ durDraft' \in {durDraft, memDraft}
        /\ UNCHANGED <<memDraft, memJudged>>
  /\ UNCHANGED <<durJudged, published, signed, panels, holdOver, crashes>>

(* #keep: the judged result goes to the store. A failed write changes nothing and the pass stops. *)
Keep ==
  /\ memJudged # NoJ
  /\ durJudged' = memJudged
  /\ UNCHANGED <<memDraft, durDraft, memJudged, published, signed, panels, holdOver, crashes>>

(* publishRecord, only after the result is in the store. The second write of the flag may fail. *)
Publish ==
  /\ memJudged # NoJ /\ ~memJudged.published
  /\ Bug = "publish_before_keep" \/ (durJudged # NoJ /\ durJudged.decision = memJudged.decision)
  /\ published' = published \cup {memJudged.decision}
  /\ memJudged' = J(memJudged.decision, TRUE)
  /\ durJudged' \in {durJudged, J(memJudged.decision, TRUE)}
  /\ UNCHANGED <<memDraft, durDraft, signed, panels, holdOver, crashes>>

(* #sign: a Decision leaves the process. A reject waits for its hold. *)
Sign ==
  /\ memJudged # NoJ /\ memJudged.published
  /\ Bug = "sign_held_reject" \/ memJudged.decision # "reject" \/ holdOver
  /\ signed' = signed \cup {memJudged.decision}
  /\ UNCHANGED <<memDraft, durDraft, memJudged, durJudged, published, panels, holdOver, crashes>>

HoldEnds ==
  /\ ~holdOver
  /\ holdOver' = TRUE
  /\ UNCHANGED <<memDraft, durDraft, memJudged, durJudged, published, signed, panels, crashes>>

Crash ==
  /\ crashes < MaxCrashes
  /\ crashes' = crashes + 1
  /\ memDraft' = None /\ memJudged' = NoJ
  /\ UNCHANGED <<durDraft, durJudged, published, signed, panels, holdOver>>

(* Outside the service: the store is set back to before the stage was judged (known issue KJ-1). *)
Rollback ==
  /\ Bug = "restore"
  /\ crashes < MaxCrashes
  /\ crashes' = crashes + 1
  /\ memDraft' = None /\ memJudged' = NoJ
  /\ durDraft' = None /\ durJudged' = NoJ
  /\ UNCHANGED <<published, signed, panels, holdOver>>

Next == RestoreKept \/ LoadDraft \/ RunPanel \/ BuildRecord \/ Keep \/ Publish \/ Sign \/ HoldEnds \/ Crash \/ Rollback

Spec == Init /\ [][Next]_vars

----------------------------------------------------------------------------
TypeOK ==
  /\ memDraft \in Decisions \cup {None} /\ durDraft \in Decisions \cup {None}
  /\ published \subseteq Decisions /\ signed \subseteq Decisions
  /\ holdOver \in BOOLEAN

(* At most one record is published for the stage. *)
OneRecord == Cardinality(published) <= 1

(* At most one decision is signed for the stage: never an accept and a reject. *)
OneDecision == Cardinality(signed) <= 1

(* A Decision is signed only for the published record. *)
SignedIsPublished == signed \subseteq published

(* A published record is in the store. *)
PublishedIsKept == published # {} => (durJudged # NoJ /\ durJudged.decision \in published)

(* A reject is not signed before its hold ends. *)
HeldRejectWaits == "reject" \in signed => holdOver

(* The judges are not asked again once a result or a panel result is in the store. *)
NoPanelAfterKept == [][panels' > panels => (durJudged = NoJ /\ durDraft = None)]_vars

----------------------------------------------------------------------------
(* Witnesses, each refuted by TLC. *)

(* The judges can be asked twice: a crash after they answer and before the result is in the store. *)
NeverAskedTwice == panels <= 1
NeverSigned == signed = {}
NeverHeld == ~("reject" \in published /\ signed = {} /\ ~holdOver)
=============================================================================
