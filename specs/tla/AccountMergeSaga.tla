----------------------- MODULE AccountMergeSaga -----------------------
(***************************************************************************)
(* Account merge as a saga (Firestore migration plan S5.1/S6, #330).      *)
(* Models before mechanisms: pins the merge contract before any saga     *)
(* code exists. Survivor holds beaches b1,b2; absorbed holds b3,b4,      *)
(* inventory i1, ledger history l1. Allowance = 2, so a correct merge    *)
(* ends with 4 beaches -- OVER allowance, by design (accountMerge.ts:    *)
(* nothing deleted to fit the cap; creation blocked until under it).     *)
(*                                                                         *)
(* Fixed = TRUE (S5.1): one small freeze transaction fences BOTH         *)
(* accounts, consumes the link code exactly once, and bumps the session  *)
(* generation (invalidating absorbed sessions without deleting them in   *)
(* the freeze tx). The fence covers incoming writes -- gifts, ratings,    *)
(* webhooks, workers check account state in their own transactions.      *)
(* Move steps (beaches/inventory/ledger) are idempotent and resumable    *)
(* after a crash from durable saga state.                                *)
(*                                                                         *)
(* Fixed = FALSE (naive): no fence (incoming writes land on the absorbed *)
(* account mid-merge and are deleted with it), link code consumed at     *)
(* the END (a second attempt can present it during the merge), sessions  *)
(* deleted inside the freeze transaction (unbounded freeze), and the     *)
(* absorbed beaches deleted at finish to fit the allowance.              *)
(*                                                                      *)
(* NOT YET MODELED (plan S6 names): MoneyConserved (amounts -- assets   *)
(* are abstract here; CodeOnce = CodeConsumedOnce and                   *)
(* NoWriteDuringMerge = NoWriteToFrozenAbsorbed ARE modeled),           *)
(* IdentityResolves and HomeCodeResolves (identity aliases from the     *)
(* freeze), NoRollbackAfterMoney, money-move atomicity, and crash       *)
(* DURING a move step (steps are atomic; only between-step crash/       *)
(* resume is modeled). This model alone does not discharge the          *)
(* Stage 2 gate for merge.                                              *)
(*                                                                         *)
(* Liveness (Fixed, FairSpec): a started merge eventually finishes.      *)
(* Assumptions: at most 2 worker crashes; resume and move/finish         *)
(* actions weakly fair. Incoming writes need no fairness: fenced out.    *)
(***************************************************************************)
EXTENDS Integers, FiniteSets
CONSTANTS Fixed
Allowance == 2
Beaches == {"b1","b2","b3","b4","b5"}  \* b5: created after the merge
VARIABLES
    phase,        \* idle | frozen | done (moving = frozen with moved # {})
    code,         \* unused | consumed (link code)
    codeUses,     \* times the code was accepted
    fenced,       \* both accounts fenced against writes incl. incoming
    sessGen,      \* absorbed account session generation
    tokenGen,     \* generation of a live absorbed session token
    sAssets, aAssets, accepted,  \* survivor / absorbed / ever-accepted
    moved,        \* completed move steps
    workerUp, crashes,
    writeDuringMerge, sessionsDeletedInFreeze,  \* ghosts
    beachesCreated, deleted  \* owner-deleted beaches after merge (not a merge loss)
vars == <<phase, code, codeUses, fenced, sessGen, tokenGen, sAssets,
          aAssets, accepted, moved, workerUp, crashes, writeDuringMerge,
          sessionsDeletedInFreeze, beachesCreated, deleted>>
Init ==
    /\ phase = "idle" /\ code = "unused" /\ codeUses = 0
    /\ fenced = FALSE /\ sessGen = 1 /\ tokenGen = 1
    /\ sAssets = {"b1","b2"} /\ aAssets = {"b3","b4","i1","l1"}
    /\ accepted = {"b1","b2","b3","b4","i1","l1"}
    /\ moved = {} /\ workerUp = TRUE /\ crashes = 0
    /\ writeDuringMerge = FALSE /\ sessionsDeletedInFreeze = FALSE
    /\ beachesCreated = 0 /\ deleted = {}
StartMerge ==
    /\ phase = "idle" /\ code = "unused"
    /\ phase' = "frozen"
    /\ IF Fixed
         THEN /\ code' = "consumed" /\ codeUses' = codeUses + 1  \* consumed at freeze, exactly once
              /\ fenced' = TRUE          \* both accounts fenced
              /\ sessGen' = sessGen + 1  \* generation bump invalidates absorbed sessions
              /\ UNCHANGED sessionsDeletedInFreeze
         ELSE /\ UNCHANGED <<code, codeUses, fenced, sessGen>>  \* naive: code consumed at end, no fence
              /\ sessionsDeletedInFreeze' = TRUE  \* naive: unbounded session deletion inside freeze tx
    /\ UNCHANGED <<tokenGen, sAssets, aAssets, accepted, moved, workerUp, crashes, writeDuringMerge, beachesCreated, deleted>>

UseCodeAgain ==
    /\ phase # "idle" /\ code = "unused" /\ codeUses < 2
    /\ codeUses' = codeUses + 1
    /\ UNCHANGED <<phase, code, fenced, sessGen, tokenGen, sAssets, aAssets, accepted, moved, workerUp, crashes, writeDuringMerge, sessionsDeletedInFreeze, beachesCreated, deleted>>

MoveBeaches ==
    /\ phase = "frozen" /\ workerUp /\ "beaches" \notin moved
    /\ moved' = moved \cup {"beaches"}
    /\ sAssets' = sAssets \cup {"b4", "b3"}
    /\ aAssets' = aAssets \ {"b4", "b3"}
    /\ UNCHANGED <<phase, code, codeUses, fenced, sessGen, tokenGen, accepted, workerUp, crashes, writeDuringMerge, sessionsDeletedInFreeze, beachesCreated, deleted>>

MoveInventory ==
    /\ phase = "frozen" /\ workerUp /\ "inventory" \notin moved
    /\ moved' = moved \cup {"inventory"}
    /\ sAssets' = sAssets \cup {"i1"}
    /\ aAssets' = aAssets \ {"i1"}
    /\ UNCHANGED <<phase, code, codeUses, fenced, sessGen, tokenGen, accepted, workerUp, crashes, writeDuringMerge, sessionsDeletedInFreeze, beachesCreated, deleted>>

MoveLedger ==
    /\ phase = "frozen" /\ workerUp /\ "ledger" \notin moved
    /\ moved' = moved \cup {"ledger"}
    /\ sAssets' = sAssets \cup {"l1"}
    /\ aAssets' = aAssets \ {"l1"}
    /\ UNCHANGED <<phase, code, codeUses, fenced, sessGen, tokenGen, accepted, workerUp, crashes, writeDuringMerge, sessionsDeletedInFreeze, beachesCreated, deleted>>

Crash ==
    /\ workerUp /\ crashes < 2
    /\ workerUp' = FALSE
    /\ crashes' = crashes + 1
    /\ UNCHANGED <<phase, code, codeUses, fenced, sessGen, tokenGen, sAssets, aAssets, accepted, moved, writeDuringMerge, sessionsDeletedInFreeze, beachesCreated, deleted>>

Resume ==
    /\ ~workerUp
    /\ workerUp' = TRUE  \* resumes from durable phase/moved state; steps are idempotent
    /\ UNCHANGED <<phase, code, codeUses, fenced, sessGen, tokenGen, sAssets, aAssets, accepted, moved, crashes, writeDuringMerge, sessionsDeletedInFreeze, beachesCreated, deleted>>

IncomingGift ==
    /\ phase = "frozen"  \* fixed: fenced, so this cannot fire; naive: no fence
    /\ ~fenced
    /\ aAssets' = aAssets \cup {"g1"} /\ accepted' = accepted \cup {"g1"}
    /\ writeDuringMerge' = TRUE
    /\ UNCHANGED <<phase, code, codeUses, fenced, sessGen, tokenGen, sAssets, moved, workerUp, crashes, sessionsDeletedInFreeze, beachesCreated, deleted>>

IncomingRating ==
    /\ phase = "frozen" /\ ~fenced
    /\ writeDuringMerge' = TRUE
    /\ UNCHANGED <<phase, code, codeUses, fenced, sessGen, tokenGen, sAssets, aAssets, accepted, moved, workerUp, crashes, sessionsDeletedInFreeze, beachesCreated, deleted>>

IncomingWebhook ==
    /\ phase = "frozen" /\ ~fenced
    /\ writeDuringMerge' = TRUE
    /\ UNCHANGED <<phase, code, codeUses, fenced, sessGen, tokenGen, sAssets, aAssets, accepted, moved, workerUp, crashes, sessionsDeletedInFreeze, beachesCreated, deleted>>

FinishMerge ==
    /\ phase = "frozen" /\ workerUp
    /\ moved = {"beaches","inventory","ledger"}
    /\ phase' = "done" /\ fenced' = FALSE
    /\ aAssets' = {}  \* absorbed account deleted; anything left on it is lost
    /\ IF Fixed
         THEN /\ UNCHANGED <<code, codeUses, sAssets>>
         ELSE /\ code' = "consumed" /\ codeUses' = codeUses + 1  \* naive: consumed at end
              /\ sAssets' = sAssets \ {"b3","b4"}  \* naive: beaches deleted to fit the allowance
    /\ UNCHANGED <<sessGen, tokenGen, accepted, moved, workerUp, crashes, writeDuringMerge, sessionsDeletedInFreeze, beachesCreated, deleted>>

\* After the merge the owner may delete beaches; once under the
\* allowance, creation works again. Without DeleteBeach, CreateBeach
\* could never fire (a correct merge ends over allowance) and
\* NoCreateOverAllowance would be vacuous.
DeleteBeach(b) ==
    /\ phase = "done" /\ b \in sAssets \cap Beaches
    /\ sAssets' = sAssets \ {b} /\ deleted' = deleted \cup {b}
    /\ UNCHANGED <<phase, code, codeUses, fenced, sessGen, tokenGen, aAssets, accepted, moved, workerUp, crashes, writeDuringMerge, sessionsDeletedInFreeze, beachesCreated>>

CreateBeach ==
    /\ phase = "done" /\ beachesCreated = 0
    /\ Cardinality(sAssets \cap Beaches) < Allowance
    /\ beachesCreated' = beachesCreated + 1
    /\ sAssets' = sAssets \cup {"b5"} /\ accepted' = accepted \cup {"b5"}
    /\ UNCHANGED <<phase, code, codeUses, fenced, sessGen, tokenGen, aAssets, moved, workerUp, crashes, writeDuringMerge, sessionsDeletedInFreeze, deleted>>


Next ==
    \/ StartMerge \/ UseCodeAgain \/ MoveBeaches \/ MoveInventory
    \/ MoveLedger \/ Crash \/ Resume \/ IncomingGift
    \/ IncomingRating \/ IncomingWebhook \/ FinishMerge \/ CreateBeach
    \/ \E b \in Beaches : DeleteBeach(b)
Spec == Init /\ [][Next]_vars
FairSpec == Spec
    /\ WF_vars(Resume)
    /\ WF_vars(MoveBeaches \/ MoveInventory \/ MoveLedger)
    /\ WF_vars(FinishMerge)
Bound == codeUses <= 2 /\ beachesCreated <= 1
-----------------------------------------------------------------------------
TypeOK ==
    /\ phase \in {"idle","frozen","done"} /\ code \in {"unused","consumed"}
    /\ codeUses \in Nat /\ sessGen \in Nat /\ tokenGen \in Nat
    /\ fenced \in BOOLEAN /\ workerUp \in BOOLEAN
    /\ writeDuringMerge \in BOOLEAN /\ sessionsDeletedInFreeze \in BOOLEAN
    /\ sAssets \subseteq Beaches \cup {"i1","l1","g1"}
    /\ aAssets \subseteq Beaches \cup {"i1","l1","g1"}
    /\ accepted \subseteq Beaches \cup {"i1","l1","g1"}
    /\ deleted \subseteq Beaches /\ beachesCreated \in Nat
    /\ crashes \in Nat
    /\ moved \subseteq {"beaches","inventory","ledger"}
\* No write (own or incoming gift/rating/webhook) lands on either
\* account between freeze and finish.
NoWriteDuringMerge == ~writeDuringMerge
\* The link code is accepted at most once, however the merge interleaves.
CodeOnce == codeUses <= 1
\* Every accepted asset ends on the survivor; none is deleted with the
\* absorbed account -- including beaches over the allowance.
NoLostAsset == phase = "done" => (accepted \ deleted) \subseteq sAssets
\* Absorbed sessions are invalidated by generation bump, never by
\* deleting session rows inside the (bounded) freeze transaction.
SessionsByGeneration ==
    phase # "idle" => (tokenGen # sessGen /\ ~sessionsDeletedInFreeze)
\* Over-allowance after merge is legal; creating another beach while
\* at/over it is not. Creation is reachable (delete under the
\* allowance first), so this is checked in states where a beach WAS
\* created: the survivor then holds at most Allowance beaches.
NoCreateOverAllowance ==
    beachesCreated > 0 => Cardinality(sAssets \cap Beaches) <= Allowance
EventuallyDone == phase = "frozen" ~> phase = "done"
=============================================================================
