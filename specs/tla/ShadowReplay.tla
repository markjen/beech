-------------------------- MODULE ShadowReplay --------------------------
(***************************************************************************)
(* Shadow write-replay stream (Firestore migration plan S6/S7.1,          *)
(* markjen/beech#330). Models before mechanisms: this spec pins the      *)
(* ordering/receipt/snapshot guarantees the shadow worker must provide    *)
(* before any replay code exists.                                          *)
(*                                                                         *)
(* Three primary commands over two users: "a" touches u1, "b" touches     *)
(* u2, "gift" touches BOTH aggregates (the multi-user case that breaks    *)
(* per-aggregate queues). Each command creates an entity in the primary;  *)
(* the source entity can later be deleted (DeleteSource). The shadow is   *)
(* seeded by a snapshot/backfill, then a worker replays later commands.   *)
(* The worker can crash and restart at any point.                          *)
(*                                                                         *)
(* Fixed = FALSE: the naive design, three independent holes.              *)
(*  (1) Sequence allocated BEFORE commit (Begin reserves seq, like a      *)
(*      Postgres sequence in an outbox row) + snapshot watermark = max    *)
(*      committed seq. A reserves 41 and stalls, B commits 42, snapshot   *)
(*      records watermark 42, A commits -- replay only applies seq > 42,  *)
(*      so A is skipped forever (NoSkippedCommand, SameHistoryAtVersion). *)
(*  (2) Per-aggregate queues: gift is enqueued for both u1 and u2 and     *)
(*      each queue applies it independently -- no receipt, so the effect  *)
(*      lands twice (OneEffectPerCommand). Independent queues also apply  *)
(*      out of commit order (SameHistoryAtVersion).                       *)
(*  (3) Worker progress is volatile: crash loses it, restart replays the  *)
(*      queue from the watermark. A create whose entity was deleted and   *)
(*      whose deletion already reached the shadow is re-applied,          *)
(*      resurrecting the row (NoResurrected). Deletes themselves are      *)
(*      only observed by polling (ApplyDeleteNaive); nothing journals     *)
(*      them.                                                             *)
(*                                                                         *)
(* Fixed = TRUE: the S7.1 design.                                         *)
(*  (1) ONE commit-ordered stream. ASSUMPTION (named, abstracted): seq    *)
(*      is assigned atomically at commit in commit order -- either a      *)
(*      transactional counter locked first by every participating         *)
(*      command, or a proven commit-ordered change stream (logical        *)
(*      decoding). The model takes the ordering guarantee as given;       *)
(*      which mechanism provides it is a Stage 1/3 measurement, and a     *)
(*      bare sequence or sampled WAL position does NOT provide it.        *)
(*      Deletions are journaled into the same stream as tombstones.       *)
(*  (2) Snapshot boundary by writer pause + drain: Pause stops new        *)
(*      commands and source deletions (the writer fence covers both; a   *)
(*      real backfill copy is not atomic), in-flight ones commit, only   *)
(*      then Snapshot backfills                                           *)
(*      and records watermark = stream head. Nothing can commit later     *)
(*      with seq <= watermark.                                            *)
(*  (3) Replay applies exactly seq = shadowVersion + 1 (stop at a         *)
(*      missing predecessor, never skip ahead), with target mutation +    *)
(*      receipt + version advance atomic. Receipts/version are durable,   *)
(*      so crash/restart resumes without re-applying; a source deletion   *)
(*      during restart is just the next tombstone in the stream.          *)
(*  (4) Compare only at matching versions: SameHistoryAtVersion states    *)
(*      the shadow equals the primary state as of shadowVersion, which    *)
(*      is what makes a read-shadow comparison meaningful.                *)
(*                                                                         *)
(* Liveness (Fixed cfg, FairSpec): if all commands commit, the shadow     *)
(* eventually catches up to the stream head. Fairness assumptions,        *)
(* explicit: writers eventually pause for the snapshot and resume after   *)
(* it (WF Pause/Snapshot/Resume), the worker eventually restarts          *)
(* (WF Restart) and stays up long enough to make progress infinitely      *)
(* often (SF ApplyFixedNext --                                            *)
(* a worker that crashes before every apply makes no progress in any      *)
(* design).                                                               *)
(***************************************************************************)
EXTENDS Integers, FiniteSets

CONSTANTS Fixed

Commands == {"a", "b", "gift"}
Users == {"u1", "u2"}
\* aggregates each command touches; gift belongs to both queues
Agg == [c \in Commands |-> CASE c = "a" -> {"u1"}
                             [] c = "b" -> {"u2"}
                             [] OTHER -> {"u1", "u2"}]

VARIABLES
    phase,          \* [Commands -> idle | inflight | committed]
    seq,            \* [Commands -> Nat]: stream sequence, 0 = unassigned
    nextSeq,        \* next sequence value to assign
    paused,         \* writer pause for the snapshot boundary (Fixed)
    snapshotTaken,
    watermark,      \* snapshot boundary: replay applies seq > watermark
    shadowApplied,  \* commands whose mutation is in the shadow
    shadowEnt,      \* entities present in the shadow
    shadowVersion,  \* stream version the shadow represents
    receipts,       \* durable receipts (Fixed; atomic with mutation)
    effect,         \* [Commands -> Nat] ghost: times effect applied
    progress,       \* [Users -> SUBSET Commands]: naive per-queue progress (volatile)
    workerUp,
    sourceDeleted,  \* [Commands -> BOOLEAN]: entity deleted in primary
    delSeq,         \* [Commands -> Nat]: tombstone seq (Fixed journal)
    removed         \* [Commands -> BOOLEAN] ghost: entity removed from shadow

vars == <<phase, seq, nextSeq, paused, snapshotTaken, watermark,
          shadowApplied, shadowEnt, shadowVersion, receipts, effect,
          progress, workerUp, sourceDeleted, delSeq, removed>>

Committed == {c \in Commands : phase[c] = "committed"}

Init ==
    /\ phase = [c \in Commands |-> "idle"]
    /\ seq = [c \in Commands |-> 0]
    /\ nextSeq = 1
    /\ paused = FALSE
    /\ snapshotTaken = FALSE
    /\ watermark = 0
    /\ shadowApplied = {}
    /\ shadowEnt = {}
    /\ shadowVersion = 0
    /\ receipts = {}
    /\ effect = [c \in Commands |-> 0]
    /\ progress = [u \in Users |-> {}]
    /\ workerUp = TRUE
    /\ sourceDeleted = [c \in Commands |-> FALSE]
    /\ delSeq = [c \in Commands |-> 0]
    /\ removed = [c \in Commands |-> FALSE]

(* A primary command starts. Naive: reserves its sequence NOW, before
   commit -- the 41/42 hole. Fixed: no sequence until commit; the writer
   pause blocks new commands while the snapshot boundary is established. *)
Begin(c) ==
    /\ phase[c] = "idle"
    /\ ~paused
    /\ phase' = [phase EXCEPT ![c] = "inflight"]
    /\ IF Fixed
         THEN UNCHANGED <<seq, nextSeq>>
         ELSE /\ seq' = [seq EXCEPT ![c] = nextSeq]
              /\ nextSeq' = nextSeq + 1
    /\ UNCHANGED <<paused, snapshotTaken, watermark, shadowApplied,
                   shadowEnt, shadowVersion, receipts, effect, progress,
                   workerUp, sourceDeleted, delSeq, removed>>

(* Primary commit. Fixed: sequence assigned atomically here, in commit
   order (the named assumption in the header). *)
Commit(c) ==
    /\ phase[c] = "inflight"
    /\ phase' = [phase EXCEPT ![c] = "committed"]
    /\ IF Fixed
         THEN /\ seq' = [seq EXCEPT ![c] = nextSeq]
              /\ nextSeq' = nextSeq + 1
         ELSE UNCHANGED <<seq, nextSeq>>
    /\ UNCHANGED <<paused, snapshotTaken, watermark, shadowApplied,
                   shadowEnt, shadowVersion, receipts, effect, progress,
                   workerUp, sourceDeleted, delSeq, removed>>

(* Writer pause + drain (Fixed): no new Begin while paused; in-flight
   commands still Commit; Snapshot requires none left in flight. *)
Pause ==
    /\ Fixed /\ ~paused /\ ~snapshotTaken
    /\ paused' = TRUE
    /\ UNCHANGED <<phase, seq, nextSeq, snapshotTaken, watermark,
                   shadowApplied, shadowEnt, shadowVersion, receipts,
                   effect, progress, workerUp, sourceDeleted, delSeq,
                   removed>>

Resume ==
    /\ paused /\ snapshotTaken
    /\ paused' = FALSE
    /\ UNCHANGED <<phase, seq, nextSeq, snapshotTaken, watermark,
                   shadowApplied, shadowEnt, shadowVersion, receipts,
                   effect, progress, workerUp, sourceDeleted, delSeq,
                   removed>>

MaxCommittedSeq ==
    LET S == {seq[c] : c \in Committed}
    IN IF S = {} THEN 0 ELSE CHOOSE m \in S : \A n \in S : n <= m

(* Snapshot/backfill seeds the shadow from the primary. Naive: taken any
   time, watermark = max committed seq -- a reserved-but-uncommitted
   command below the watermark is stranded. Fixed: only after pause+drain,
   watermark = stream head, so nothing can commit below it later. *)
Snapshot ==
    /\ ~snapshotTaken
    /\ Fixed => (paused /\ \A c \in Commands : phase[c] # "inflight")
    /\ snapshotTaken' = TRUE
    /\ watermark' = IF Fixed THEN nextSeq - 1 ELSE MaxCommittedSeq
    /\ shadowVersion' = watermark'
    /\ shadowApplied' = Committed
    /\ shadowEnt' = {c \in Committed : ~sourceDeleted[c]}
    /\ removed' = [c \in Commands |-> c \in Committed /\ sourceDeleted[c]]
    /\ receipts' = IF Fixed THEN Committed ELSE receipts
    /\ effect' = [c \in Commands |-> IF c \in Committed THEN 1 ELSE 0]
    /\ UNCHANGED <<phase, seq, nextSeq, paused, progress, workerUp,
                   sourceDeleted, delSeq>>

(* Source entity deleted in the primary (e.g. inbox prune, account
   deletion cascade). Fixed: journaled as a tombstone in the same stream.
   Naive: nothing journals it; the worker may notice by polling.
   The writer fence covers deletions too (~paused): a real backfill copy
   is not atomic, so a delete landing during pause/drain could be
   journaled before the watermark is recorded yet missed by the copy and
   skipped by replay. Deletes are finite and proceed after Resume, so
   liveness is unaffected. (Naive never pauses, so it is unchanged.) *)
DeleteSource(c) ==
    /\ phase[c] = "committed"
    /\ ~sourceDeleted[c]
    /\ ~paused
    /\ sourceDeleted' = [sourceDeleted EXCEPT ![c] = TRUE]
    /\ IF Fixed
         THEN /\ delSeq' = [delSeq EXCEPT ![c] = nextSeq]
              /\ nextSeq' = nextSeq + 1
         ELSE UNCHANGED <<delSeq, nextSeq>>
    /\ UNCHANGED <<phase, seq, paused, snapshotTaken, watermark,
                   shadowApplied, shadowEnt, shadowVersion, receipts,
                   effect, progress, workerUp, removed>>

(* Naive replay: per-aggregate queue, seq > watermark, progress only in
   worker memory, no receipt. Gift applies once per queue; after a crash
   everything above the watermark applies again. *)
ApplyNaive(c, u) ==
    /\ ~Fixed
    /\ snapshotTaken /\ workerUp
    /\ phase[c] = "committed"
    /\ seq[c] > watermark
    /\ u \in Agg[c]
    /\ c \notin progress[u]
    /\ progress' = [progress EXCEPT ![u] = @ \cup {c}]
    /\ shadowApplied' = shadowApplied \cup {c}
    /\ shadowEnt' = shadowEnt \cup {c}
    /\ effect' = [effect EXCEPT ![c] = @ + 1]
    /\ shadowVersion' = IF seq[c] > shadowVersion THEN seq[c]
                        ELSE shadowVersion
    /\ UNCHANGED <<phase, seq, nextSeq, paused, snapshotTaken, watermark,
                   receipts, workerUp, sourceDeleted, delSeq, removed>>

(* Naive delete propagation by polling: works only while the worker is
   up and notices; the removal is not receipted anywhere. *)
ApplyDeleteNaive(c) ==
    /\ ~Fixed
    /\ workerUp
    /\ sourceDeleted[c]
    /\ c \in shadowEnt
    /\ shadowEnt' = shadowEnt \ {c}
    /\ removed' = [removed EXCEPT ![c] = TRUE]
    /\ UNCHANGED <<phase, seq, nextSeq, paused, snapshotTaken, watermark,
                   shadowApplied, shadowVersion, receipts, effect,
                   progress, workerUp, sourceDeleted, delSeq>>

(* Fixed replay: exactly the next stream item -- a command or a tombstone
   -- applied atomically with its receipt and the version advance. If the
   predecessor has not committed, its seq is unassigned and the worker
   simply waits (stop-at-missing-predecessor). *)
ApplyFixedNext ==
    /\ Fixed
    /\ snapshotTaken /\ workerUp
    /\ \/ \E c \in Commands :
            /\ phase[c] = "committed"
            /\ seq[c] = shadowVersion + 1
            /\ c \notin receipts
            /\ shadowApplied' = shadowApplied \cup {c}
            /\ shadowEnt' = shadowEnt \cup {c}
            /\ receipts' = receipts \cup {c}
            /\ effect' = [effect EXCEPT ![c] = @ + 1]
            /\ shadowVersion' = shadowVersion + 1
            /\ UNCHANGED removed
       \/ \E c \in Commands :
            /\ delSeq[c] = shadowVersion + 1
            /\ shadowEnt' = shadowEnt \ {c}
            /\ removed' = [removed EXCEPT ![c] = TRUE]
            /\ shadowVersion' = shadowVersion + 1
            /\ UNCHANGED <<shadowApplied, receipts, effect>>
    /\ UNCHANGED <<phase, seq, nextSeq, paused, snapshotTaken, watermark,
                   progress, workerUp, sourceDeleted, delSeq>>

Crash ==
    /\ workerUp
    /\ workerUp' = FALSE
    /\ UNCHANGED <<phase, seq, nextSeq, paused, snapshotTaken, watermark,
                   shadowApplied, shadowEnt, shadowVersion, receipts,
                   effect, progress, sourceDeleted, delSeq, removed>>

(* Restart: naive progress was volatile and is lost (replay from the
   watermark, re-applying); fixed receipts/version are durable. *)
Restart ==
    /\ ~workerUp
    /\ workerUp' = TRUE
    /\ progress' = IF Fixed THEN progress
                   ELSE [u \in Users |-> {}]
    /\ UNCHANGED <<phase, seq, nextSeq, paused, snapshotTaken, watermark,
                   shadowApplied, shadowEnt, shadowVersion, receipts,
                   effect, sourceDeleted, delSeq, removed>>

Next ==
    \/ \E c \in Commands : Begin(c) \/ Commit(c) \/ DeleteSource(c)
                           \/ ApplyDeleteNaive(c)
    \/ \E c \in Commands, u \in Users : ApplyNaive(c, u)
    \/ Pause \/ Resume \/ Snapshot \/ ApplyFixedNext \/ Crash \/ Restart

Spec == Init /\ [][Next]_vars

(* Liveness fairness (see header): pause/snapshot eventually happen, the
   worker eventually restarts and stays up long enough to progress. *)
FairSpec == Spec
    /\ WF_vars(Pause)
    /\ WF_vars(Snapshot)
    /\ WF_vars(Resume)
    /\ WF_vars(Restart)
    /\ SF_vars(ApplyFixedNext)

\* keep the state space finite: naive re-application is capped at 2
Bound == \A c \in Commands : effect[c] <= 2

-----------------------------------------------------------------------------
TypeOK ==
    /\ \A c \in Commands : phase[c] \in {"idle", "inflight", "committed"}
    /\ seq \in [Commands -> Nat]
    /\ delSeq \in [Commands -> Nat]
    /\ effect \in [Commands -> Nat]
    /\ nextSeq \in Nat
    /\ watermark \in Nat
    /\ shadowVersion \in Nat
    /\ paused \in BOOLEAN
    /\ snapshotTaken \in BOOLEAN
    /\ workerUp \in BOOLEAN
    /\ sourceDeleted \in [Commands -> BOOLEAN]
    /\ removed \in [Commands -> BOOLEAN]
    /\ progress \in [Users -> SUBSET Commands]
    /\ shadowApplied \subseteq Commands
    /\ shadowEnt \subseteq Commands
    /\ receipts \subseteq Commands

\* No committed command at or below the snapshot watermark is missing from
\* the shadow: the 41/42 hole strands exactly such a command forever.
NoSkippedCommand ==
    snapshotTaken =>
        \A c \in Committed : seq[c] <= watermark => c \in shadowApplied

\* The shadow is exactly the primary state as of shadowVersion -- both
\* the applied-command history and the entity/tombstone state. This is
\* the precondition for comparing read-shadow results at matching
\* versions. Per-aggregate queues applying out of commit order break it,
\* as do a skipped command below the watermark and (naive) polling
\* deletes that remove entities without journaling a tombstone: in the
\* naive form delSeq stays 0, so any polled removal or snapshot-time
\* deletion makes shadowEnt differ from the entity set at shadowVersion.
SameHistoryAtVersion ==
    snapshotTaken =>
        /\ shadowApplied = {c \in Committed : seq[c] <= shadowVersion}
        /\ shadowEnt = {c \in Committed :
                            /\ seq[c] <= shadowVersion
                            /\ (delSeq[c] = 0 \/ delSeq[c] > shadowVersion)}

\* One applied effect per command, however many queues it belongs to and
\* however often the worker crashes.
OneEffectPerCommand == \A c \in Commands : effect[c] <= 1

\* An entity removed from the shadow never reappears: replay after a
\* crash must not resurrect a deleted row.
NoResurrected ==
    \A c \in Commands : removed[c] => c \notin shadowEnt

\* When commands stop (all committed), the shadow eventually reaches the
\* stream head with entities matching the primary. Fixed cfg only.
EventuallyCaughtUp ==
    (\A c \in Commands : phase[c] = "committed") ~>
        /\ shadowApplied = Commands
        /\ shadowVersion = nextSeq - 1
        /\ shadowEnt = {c \in Commands : ~sourceDeleted[c]}
=============================================================================
