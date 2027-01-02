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
(* Concurrency abstraction: abort-on-version-change is the OPTIMISTIC    *)
(* model. Firestore Standard's server libraries default to pessimistic   *)
(* concurrency (locks block instead of aborting), which admits fewer     *)
(* interleavings and preserves the same invariants; modeling optimistic  *)
(* is the conservative superset, and the design must be correct either   *)
(* way.                                                                  *)
(*                                                                         *)
(* Fixed = FALSE: the naive port -- and note what it is naive ABOUT.     *)
(* Real Firestore transaction validation/locking already prevents a     *)
(* lost update or double-take when the guard document is read INSIDE    *)
(* the transaction. The counterexamples below therefore require the     *)
(* guard read to happen OUTSIDE the transaction (blind write-back of    *)
(* readVal + 1), plus an impure callback and no receipt. The naive form *)
(* can still abort on contention (Abort below), so EffectOnce breaks    *)
(* two ways: impure callback rerun after an abort, and lost-ack retry.  *)
(*                                                                         *)
(* Fixed = TRUE: the design rules. (1) Every document guarding the        *)
(* invariant is read inside the transaction, so validation/locking      *)
(* covers it; the model makes the requirement explicit so a future      *)
(* handler cannot read the guard outside the transaction. (2) The        *)
(* callback is pure: the side effect is RECORDED in the transaction     *)
(* (outbox/receipt), never performed inside it -- EffectOnce below      *)
(* proves recorded-at-most-once at commit, not performed-once;          *)
(* dispatch exactly-once is the later outbox model's job. (3) A          *)
(* deterministic receipt ID per logical request is checked and written  *)
(* in the same transaction, so a lost-ack retry sees the receipt and    *)
(* acknowledges without re-applying.                                    *)
(*                                                                         *)
(* Receipt-check assumption: the receipt read itself is not version-    *)
(* tracked here (one client per request ID, so concurrent duplicate     *)
(* submissions of the same ID are not modeled). They stay safe only     *)
(* because every committing request also bumps the guard document's     *)
(* version: of two concurrent duplicates that both saw no receipt, the  *)
(* second aborts on the guard version and its retry finds the receipt.  *)
(* A handler whose commit touched no guard document would need the      *)
(* receipt document itself in the validated read set instead.           *)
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
    effects    \* [Clients -> Nat]: naive: times performed in callback;
               \* fixed: times recorded at commit (dispatch is outbox's job)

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

(* Contention abort, naive form only (Fixed folds it into Commit): the
   guard was read outside the transaction, but the transaction can still
   abort and the SDK reruns the callback -- repeating any side effect the
   callback performed. This is the impure-callback path to EffectOnce,
   distinct from the lost-ack path. *)
Abort(c) ==
    /\ ~Fixed
    /\ pc[c] = "computed"
    /\ ver # readVer[c]
    /\ pc' = [pc EXCEPT ![c] = "aborted"]
    /\ UNCHANGED <<val, ver, receipts, readVal, readVer, attempts, applies, effects>>

(* Commit. Fixed: abort if the read set changed (contention), otherwise
   apply + write the receipt + record the effect, atomically. Naive:
   blindly write back readVal + 1 (guard read outside the transaction;
   had it been read inside, Firestore validation/locking would have
   prevented the lost update). Either way the ack may be lost. *)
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
    \/ \E c \in Clients : Begin(c) \/ Callback(c) \/ Abort(c)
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

\* The side effect is recorded at most once per logical request (fixed),
\* however many times the callback runs. Recorded once at commit is not
\* performed once: exactly-once dispatch belongs to the outbox model.
EffectOnce == \A c \in Clients : effects[c] <= 1
=============================================================================
