---------------------------- MODULE VerdictDesk ----------------------------
(* The signed-verdict desk of apps/adjudicator/src/verdict-desk.ts, for one set of signed terms the desk
   has accepted. It models what is kept durably (the store), what lives only in the process (lost in a
   crash), the judging in flight, a store that fails or succeeds without saying so, and readers.

   It checks that the verdicts a reader is ever shown are at most one per attempt and one per piece of
   work, that nothing follows an accept, that no more attempts are decided than the terms allow, and that
   a reader is shown only what the store holds.

   It does not model signatures, the seed chain, the work's encryption, limits, or the judges themselves:
   the judges answer any outcome, differently each time they are asked.

   Bug = "none" is the desk as written. Every other value removes one guard or adds one outside event, and
   a config under broken/ shows the property that then fails. *)
EXTENDS Naturals, Sequences, FiniteSets

CONSTANTS Works, Attempts, MaxCrashes, Bug

(* "reject" stands for every outcome that is not an accept: the desk treats a reject and an inconclusive
   verdict alike. *)
Outcomes == {"accept", "reject"}

VARIABLES
  stored,    \* durable: the decided work in order, each [work, outcome, attempt]
  unsaved,   \* in the process: a row the store has not confirmed, <<>> or <<row>>
  running,   \* in the process: the judgings in flight, each [work, from]
  released,  \* every verdict a reader was shown, each [attempt, work, outcome]
  signed,    \* every verdict the key signed, shown or not
  panels,    \* how often the judges were asked, per <<attempt, work>>, counted to 2
  late,      \* TRUE once workBy has passed
  crashes    \* crashes so far (bounds the search)

vars == <<stored, unsaved, running, released, signed, panels, late, crashes>>

Verdict(a, w, o) == [attempt |-> a, work |-> w, outcome |-> o]
Entry(a, w, o) == [work |-> w, outcome |-> o, attempt |-> a]
Shown(row) == {Verdict(row[i].attempt, row[i].work, row[i].outcome) : i \in 1..Len(row)}
WorksIn(row) == {row[i].work : i \in 1..Len(row)}

Accepted(row) == Len(row) > 0 /\ row[Len(row)].outcome = "accept"
Ended(row) == (Bug # "work_after_accept" /\ Accepted(row)) \/ Len(row) >= Attempts \/ late

Init ==
  /\ stored = <<>>
  /\ unsaved = <<>>
  /\ running = {}
  /\ released = {}
  /\ signed = {}
  /\ panels = [k \in (1..Attempts) \X Works |-> 0]
  /\ late = FALSE
  /\ crashes = 0

(* #row: a request first writes any unconfirmed row. The write succeeds, or fails and the request is
   refused (no change), or succeeds while the process is told it failed. *)
Flush ==
  /\ unsaved # <<>>
  /\ stored' = unsaved[1]
  /\ unsaved' \in {<<>>, unsaved}
  /\ UNCHANGED <<running, released, signed, panels, late, crashes>>

(* post with work, under the per-terms lock: the desk starts a judging. *)
PostWork(w) ==
  /\ unsaved = <<>>
  /\ Bug = "rejudge_decided" \/ w \notin WorksIn(stored)
  /\ Bug = "blind_keep" \/ running = {}
  /\ \A r \in running : r.work # w
  /\ ~Ended(stored)
  /\ running' = running \cup {[work |-> w, from |-> stored]}
  /\ panels' = [panels EXCEPT ![<<Len(stored) + 1, w>>] = IF @ < 2 THEN @ + 1 ELSE @]
  /\ UNCHANGED <<stored, unsaved, released, signed, late, crashes>>

(* The judges answered and the desk signed. #keep then reads the row again (base); the read may fail,
   and the desk then goes on from the row the judging started from. A row that grew meanwhile drops the
   new verdict. *)
JudgeDone(r, o) ==
  /\ r \in running
  /\ LET a == Len(r.from) + 1 IN
     /\ signed' = signed \cup {Verdict(a, r.work, o)}
     /\ \E base \in (IF unsaved = <<>> THEN {stored, r.from} ELSE {unsaved[1], r.from}) :
          IF Bug # "blind_keep" /\ Len(base) # Len(r.from)
            THEN unsaved' = unsaved
            ELSE unsaved' = <<Append(base, Entry(a, r.work, o))>>
  /\ running' = running \ {r}
  /\ UNCHANGED <<stored, released, panels, late, crashes>>

(* The judging stopped with an error: no attempt is used. *)
JudgeStops(r) ==
  /\ r \in running
  /\ running' = running \ {r}
  /\ UNCHANGED <<stored, unsaved, released, signed, panels, late, crashes>>

(* read: a party is shown the verdicts of the row, after any unconfirmed row is written. *)
Read ==
  /\ IF Bug = "serve_unsaved" /\ unsaved # <<>>
       THEN released' = released \cup Shown(unsaved[1])
       ELSE unsaved = <<>> /\ released' = released \cup Shown(stored)
  /\ UNCHANGED <<stored, unsaved, running, signed, panels, late, crashes>>

(* The process restarts: everything not in the store is gone. *)
Crash ==
  /\ crashes < MaxCrashes
  /\ crashes' = crashes + 1
  /\ unsaved' = <<>>
  /\ running' = {}
  /\ UNCHANGED <<stored, released, signed, panels, late>>

Deadline ==
  /\ ~late
  /\ late' = TRUE
  /\ UNCHANGED <<stored, unsaved, running, released, signed, panels, crashes>>

(* Outside the desk: the store is set back to an earlier moment (known issue KJ-1). *)
Restore ==
  /\ Bug = "restore"
  /\ crashes < MaxCrashes
  /\ crashes' = crashes + 1
  /\ \E n \in 0..Len(stored) : stored' = SubSeq(stored, 1, n)
  /\ unsaved' = <<>>
  /\ running' = {}
  /\ UNCHANGED <<released, signed, panels, late>>

Next ==
  \/ Flush
  \/ \E w \in Works : PostWork(w)
  \/ \E r \in running, o \in Outcomes : JudgeDone(r, o)
  \/ \E r \in running : JudgeStops(r)
  \/ Read
  \/ Crash
  \/ Deadline
  \/ Restore

Spec == Init /\ [][Next]_vars

----------------------------------------------------------------------------
TypeOK ==
  /\ stored \in Seq([work : Works, outcome : Outcomes, attempt : 1..Attempts + 1])
  /\ Len(unsaved) <= 1
  /\ released \subseteq [attempt : 1..Attempts + 1, work : Works, outcome : Outcomes]
  /\ signed \subseteq [attempt : 1..Attempts + 1, work : Works, outcome : Outcomes]
  /\ late \in BOOLEAN

(* A reader never sees two verdicts for one attempt. *)
OnePerAttempt == \A v1, v2 \in released : v1.attempt = v2.attempt => v1 = v2

(* A reader never sees two verdicts for one piece of work, so never both outcomes for it. *)
OnePerWork == \A v1, v2 \in released : v1.work = v2.work => v1 = v2

(* Nothing a reader sees follows an accept. *)
AcceptIsLast == \A v1, v2 \in released : v1.outcome = "accept" => v2.attempt <= v1.attempt

(* No more attempts are decided than the terms allow. *)
AttemptsBound == \A v \in released : v.attempt <= Attempts

(* A reader is shown only what the store holds. *)
ShownIsStored == released \subseteq Shown(stored)

(* Once a verdict for an attempt is in the store, the judges are not asked about that attempt again. *)
NoPanelAfterStored ==
  [][\A r \in running' \ running : Len(r.from) = Len(stored) /\ r.work \notin WorksIn(stored)]_vars

----------------------------------------------------------------------------
(* Witnesses: each is an invariant that says "this never happens", and TLC must refute it. They show the
   limits the desk has today, and that the model has the behaviour the properties are about. *)

(* Known issue KJ-2 (crow#1365): the judges are asked twice about one attempt and one piece of work. *)
NeverAskedTwice == \A k \in DOMAIN panels : panels[k] <= 1

(* The key can sign two outcomes for one attempt; only one is ever stored and shown. *)
NeverTwoSigned == \A v1, v2 \in signed : v1.attempt = v2.attempt /\ v1.work = v2.work => v1 = v2

NeverAcceptShown == \A v \in released : v.outcome # "accept"
NeverAllAttemptsShown == Cardinality(released) < Attempts
=============================================================================
