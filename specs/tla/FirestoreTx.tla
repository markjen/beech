--------------------------- MODULE FirestoreTx ---------------------------
(***************************************************************************)
(* Firestore transaction primitives (Firestore migration plan S6,         *)
(* markjen/beech#330). The 19 game specs model each handler as atomic     *)
(* multi-row actions, which is what a Postgres transaction gives us.     *)
(* Firestore does not: the transaction callback may run more than once    *)
(* (contention abort + retry), and a commit can succeed while its         *)
(* acknowledgement is lost, so the client retries a request that         *)
(* already applied. This spec models those primitives directly.          *)
(*                                                                         *)
(* One document holding a counter; each client makes one logical          *)
(* request to increment it by 1. Phases per client:                       *)
(*   idle -> read (callback read the doc; pause point: after reads)       *)
(*        -> computed (callback ran; pause point: before commit)          *)
(*        -> done (commit acknowledged)                                   *)
(*        -> unknown (committed, ack lost; pause point: after commit     *)
(*           before ack) -> read (client retries the same request)        *)
(*        -> aborted (contention: read set changed under us) -> read      *)
(*                                                                         *)
(* Fixed = FALSE: the naive port. The callback writes back readVal + 1    *)
(* with no read-set validation (lost update), performs its side effect   *)
(* inside the callback (so a retry repeats it), and keeps no receipt     *)
(* (so a lost-ack retry applies the request twice).                       *)
(*                                                                         *)
(* Fixed = TRUE: the design rules. (1) Every document guarding the        *)
(* invariant is in the read set, and commit aborts if its version        *)
(* changed since the read (Firestore serializable isolation does this    *)
(* for documents read inside the transaction; the model makes the        *)
(* requirement explicit so a future handler cannot read the guard        *)
(* outside the transaction). (2) The callback is pure: the side effect   *)
(* is recorded in the transaction (outbox/receipt), never performed      *)
(* inside it. (3) A deterministic receipt ID per logical request is      *)
(* checked and written in the same transaction, so a lost-ack retry      *)
(* sees the receipt and acknowledges without re-applying.                *)
(***************************************************************************)
EXTENDS Integers, FiniteSets

CONSTANTS Clients, Fixed

VARIABLES
    val,       \* the document's counter
    ver,       \* the document's version, bumped by every committed write
    receipts,  \* deterministic receipt IDs committed (Fixed only)
    pc,        \* [Clients -> phase]
    readVal,   \* [Clients -> Nat]: value the callback read
    readVer,   \* [Clients -> Nat]: version the callback read
    attempts,  \* [Clients -> Nat]: callback executions started
    \* ghosts
    applies,   \* [Clients -> Nat]: times the request's write was applied
    effects    \* [Clients -> Nat]: times the side effect happened

vars == <<val, ver, receipts, pc, readVal, readVer, attempts, applies, effects>>

Init ==
    /\ val = 0 /\ ver = 0 /\ receipts = {}
    /\ pc = [c \in Clients |-> "idle"]
    /\ readVal = [c \in Clients |-> 0]
    /\ readVer = [c \in Clients |-> 0]
    /\ attempts = [c \in Clients |-> 0]
    /\ applies = [c \in Clients |-> 0]
    /\ effects = [c \in Clients |-> 0]

(* Callback starts (first try, or retry after abort / lost ack): reads the
   document inside the transaction. In Fixed form it also reads the
   receipt; finding it means this logical request already committed. *)
Begin(c) ==
    /\ pc[c] \in {"idle", "aborted", "unknown"}
    /\ attempts' = [attempts EXCEPT ![c] = @ + 1]
    /\ IF Fixed /\ c \in receipts
         THEN /\ pc' = [pc EXCEPT ![c] = "done"]
              /\ UNCHANGED <<readVal, readVer>>
         ELSE /\ pc' = [pc EXCEPT ![c] = "read"]
              /\ readVal' = [readVal EXCEPT ![c] = val]
              /\ readVer' = [readVer EXCEPT ![c] = ver]
    /\ UNCHANGED <<val, ver, receipts, applies, effects>>

(* The callback body runs. Naive: it performs the side effect here, so
   every retry repeats it. Fixed: pure; the effect is recorded at commit. *)
Callback(c) ==
    /\ pc[c] = "read"
    /\ pc' = [pc EXCEPT ![c] = "computed"]
    /\ effects' = IF Fixed THEN effects
                  ELSE [effects EXCEPT ![c] = @ + 1]
    /\ UNCHANGED <<val, ver, receipts, readVal, readVer, attempts, applies>>

(* Commit. Fixed: abort if the read set changed (contention), otherwise
   apply + write the receipt + record the effect, atomically. Naive:
   blindly write back readVal + 1. Either way the ack may be lost. *)
Commit(c, ackLost) ==
    /\ pc[c] = "computed"
    /\ IF Fixed /\ ver # readVer[c]
         THEN /\ pc' = [pc EXCEPT ![c] = "aborted"]
              /\ UNCHANGED <<val, ver, receipts, applies, effects>>
         ELSE /\ val' = IF Fixed THEN val + 1 ELSE readVal[c] + 1
              /\ ver' = ver + 1
              /\ receipts' = IF Fixed THEN receipts \cup {c} ELSE receipts
              /\ applies' = [applies EXCEPT ![c] = @ + 1]
              /\ effects' = IF Fixed THEN [effects EXCEPT ![c] = 1]
                            ELSE effects
              /\ pc' = [pc EXCEPT ![c] = IF ackLost THEN "unknown" ELSE "done"]
    /\ UNCHANGED <<readVal, readVer, attempts>>

Next ==
    \/ \E c \in Clients : Begin(c) \/ Callback(c)
    \/ \E c \in Clients, ackLost \in BOOLEAN : Commit(c, ackLost)

Spec == Init /\ [][Next]_vars

\* keep the state space finite: at most 3 callback executions per client
Bound == \A c \in Clients : attempts[c] <= 3

-----------------------------------------------------------------------------
TypeOK ==
    /\ val \in Nat /\ ver \in Nat
    /\ receipts \subseteq Clients
    /\ \A c \in Clients : pc[c] \in {"idle", "read", "computed", "aborted", "unknown", "done"}

\* One logical request applies at most once, even when the commit ack is
\* lost and the client retries.
NoDoubleApply == \A c \in Clients : applies[c] <= 1

\* No committed increment is overwritten by a stale read: the counter
\* always equals the number of increments actually applied.
SumApplies == LET RECURSIVE S(_) S(T) == IF T = {} THEN 0
              ELSE LET c == CHOOSE x \in T : TRUE IN applies[c] + S(T \ {c})
              IN S(Clients)
NoLostUpdate == val = SumApplies

\* The side effect happens at most once per logical request, however many
\* times the callback runs.
EffectOnce == \A c \in Clients : effects[c] <= 1
=============================================================================
