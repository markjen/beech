---------------------------- MODULE Sandcastles ----------------------------
(***************************************************************************)
(* Sandcastle designs on the server (docs/STATE_MACHINES.md): named       *)
(* castle designs a player saves so they follow them across devices. One  *)
(* player, two devices (Requests). A save names a design: saving a name   *)
(* already kept overwrites it (last write wins); saving a new name needs   *)
(* room under the limit (Limit designs a player). The design itself is    *)
(* one value: the server writes the whole validated JSON in one statement, *)
(* so a stored design is always one that was saved whole — never a mix of *)
(* two saves. Deletes are one statement keyed by the owner's row.         *)
(*                                                                         *)
(* Fixed = FALSE: the code before this model: the count check and the      *)
(* upsert are separate statements. Fixed = TRUE: both in one transaction   *)
(* holding the player row lock (withPlayerWriteLock), like checkpoints.    *)
(***************************************************************************)
EXTENDS Integers, FiniteSets

CONSTANTS Requests, Names, Limit, MaxMade, Fixed

VARIABLES
    designs,    \* [Names -> Content \cup {"None"}]: the designs kept
    pc,         \* [Requests -> "idle" | "saving"]: a request between check and write
    on,         \* [Requests -> Names]: the name an in-flight save is for
    what,       \* [Requests -> Content]: the design an in-flight save carries
    made,       \* saves made so far (bounds the model)
    submitted   \* ghost: designs ever submitted, for WholeDesign

Content == {"c1", "c2"}

vars == <<designs, pc, on, what, made, submitted>>

RECURSIVE CountIn(_)
CountIn(ns) == IF ns = {} THEN 0 ELSE LET n == CHOOSE x \in ns : TRUE IN (IF designs[n] = "None" THEN 0 ELSE 1) + CountIn(ns \ {n})
Count == CountIn(Names)

Init ==
    /\ designs = [n \in Names |-> "None"]
    /\ pc = [r \in Requests |-> "idle"]
    /\ on = [r \in Requests |-> CHOOSE n \in Names : TRUE]
    /\ what = [r \in Requests |-> "c1"]
    /\ made = 0 /\ submitted = {}

Save(r, n, d) ==
    /\ designs' = [designs EXCEPT ![n] = d]
    /\ made' = made + 1
    /\ submitted' = submitted \cup {d}

(* POST /api/castle-designs {name, design}: the count check, then the upsert *)
SaveCheck(r, n, d) ==
    /\ pc[r] = "idle" /\ made < MaxMade
    /\ IF Fixed
         THEN /\ IF designs[n] /= "None" \/ Count < Limit
                    THEN Save(r, n, d)
                    ELSE UNCHANGED <<designs, made, submitted>>   \* 409 at the limit
              /\ UNCHANGED <<pc, on, what>>
         ELSE /\ IF designs[n] /= "None" \/ Count < Limit
                    THEN /\ pc' = [pc EXCEPT ![r] = "saving"]
                         /\ on' = [on EXCEPT ![r] = n]
                         /\ what' = [what EXCEPT ![r] = d]
                    ELSE UNCHANGED <<pc, on, what>>               \* 409 at the limit
              /\ UNCHANGED <<designs, made, submitted>>
SaveWrite(r) ==
    /\ pc[r] = "saving"
    /\ pc' = [pc EXCEPT ![r] = "idle"]
    /\ Save(r, on[r], what[r])
    /\ UNCHANGED <<on, what>>

(* DELETE /api/castle-designs/:id: one statement, keyed by the owner's row *)
Delete(n) ==
    /\ designs[n] /= "None"
    /\ designs' = [designs EXCEPT ![n] = "None"]
    /\ UNCHANGED <<pc, on, what, made, submitted>>

Next ==
    \/ \E r \in Requests : \E n \in Names : \E d \in Content : SaveCheck(r, n, d) \/ SaveWrite(r)
    \/ \E n \in Names : Delete(n)

Spec == Init /\ [][Next]_vars

-----------------------------------------------------------------------------
TypeOK == designs \in [Names -> Content \cup {"None"}] /\ made \in 0..MaxMade + 2
\* (`made` is only a bound on the model: two saves checked just under it
\* may both land, so it can overshoot by the number of requests in flight.)

\* Never more named designs than the limit.
NamedWithinLimit == Count <= Limit

\* A stored design is always one that was saved whole (the upsert writes
\* the whole validated JSON in one statement; two saves of one name leave
\* the last one written, never a mix).
WholeDesign == \A n \in Names : designs[n] = "None" \/ designs[n] \in submitted
=============================================================================
