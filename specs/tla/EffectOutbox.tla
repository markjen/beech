-------------------------- MODULE EffectOutbox --------------------------
(***************************************************************************)
(* Effect/outbox dispatch (Firestore migration plan S2.5/S5.3/S6,         *)
(* markjen/beech#330). Models before mechanisms: this spec pins the       *)
(* guarantees the outbox worker must provide before any dispatch code     *)
(* exists. (The plan's S6 list calls this OutboxDelivery; same model.)    *)
(*                                                                         *)
(* One command, one effect (a push send is the running example; the same  *)
(* shape covers merch send, Steam, Apple revoke). The command commits     *)
(* the effect record in the SAME transaction as the domain change         *)
(* (S2.5: effects out, never inside). A worker claims the record,         *)
(* dispatches to an external provider, and marks it done. The provider   *)
(* cannot join a transaction: submission and acknowledgment are separate  *)
(* events, and an ack can be lost after the provider accepted the         *)
(* submission (ambiguous success). Workers crash at every point; a       *)
(* lease expiry lets another worker reclaim, leaving the first a zombie. *)
(* The recipient can block/mute/unsubscribe at any moment, the            *)
(* subscription can be rebound to a new generation on the same endpoint,  *)
(* and a 410 for the old generation can arrive after the rebind.          *)
(*                                                                         *)
(* Fixed = FALSE: the naive designs, four independent holes.              *)
(*  (1) Send inside the transaction callback: Firestore callbacks may     *)
(*      re-run after an abort, so the effect is submitted before the     *)
(*      command commits -- and again on retry (NoEffectWithoutCommit,    *)
(*      EffectAtMostOnceSubmitted).                                      *)
(*  (2) Mark-done-before-send (or send-then-mark with no durable          *)
(*      dispatching marker): a crash loses the effect silently           *)
(*      (NoSilentLoss), or reclaim after an ambiguous ack resubmits      *)
(*      with a fresh key and the provider accepts twice                  *)
(*      (EffectAtMostOnceSubmitted).                                     *)
(*  (3) Eligibility read at claim time, dispatch later without recheck:   *)
(*      a block/mute/unsubscribe that returns in between is ignored      *)
(*      (NoDispatchAfterBlock).                                          *)
(*  (4) Cleanup by endpoint on a 410, without the subscription            *)
(*      generation: the stale 410 deletes the newly rebound              *)
(*      subscription (NoStaleCleanup). Completion without a fencing      *)
(*      epoch lets a zombie worker terminalize a reclaimed effect         *)
(*      (ZombieCannotComplete).                                          *)
(*                                                                         *)
(* Fixed = TRUE: the S5.3 design.                                         *)
(*  (1) The effect record commits atomically with the command; nothing    *)
(*      is submitted from inside a callback.                              *)
(*  (2) Claim transaction takes a lease + fencing epoch. Before           *)
(*      dispatch, one transaction rechecks eligibility (not blocked,     *)
(*      not muted, still subscribed) and durably marks the record        *)
(*      dispatching with the subscription generation it will use;        *)
(*      submission initiation follows immediately. Ineligible at         *)
(*      recheck => suppressed (terminal), never dispatched.              *)
(*      RESTATED GUARANTEE (S5.3/D1): NoDispatchAfterBlock means no       *)
(*      dispatch is INITIATED on a recheck that observed the block; a     *)
(*      submission already in flight when block/mute/unsubscribe          *)
(*      returns may still complete at the provider. That residual        *)
(*      window is the weaker invariant D1 asks Mark to accept (the       *)
(*      alternative, lease-fencing block/mute behind dispatch, is not     *)
(*      modeled here). Provider submission is also distinguished from     *)
(*      eventual device delivery, which no server-side model controls.   *)
(*  (3) Ambiguous success is resolved by an explicit Policy parameter,    *)
(*      chosen per effect kind, with honest invariants per policy:       *)
(*      - Policy = "loss" (e.g. push): at most one submission attempt    *)
(*        ever (LossPolicyOneAttempt). Recovery that finds a record      *)
(*        dispatching marks it lost rather than resubmitting; the        *)
(*        effect may in fact have been accepted -- "lost" means          *)
(*        outcome unknown, not undelivered.                              *)
(*      - Policy = "retry" (e.g. merch/Apple revoke): resubmission       *)
(*        carries the SAME provider dedupe key (the effect ID), so       *)
(*        attempts may repeat but the provider accepts at most once      *)
(*        (EffectAtMostOnceSubmitted). Requires a provider that          *)
(*        honors idempotency keys; without one, only "loss" is honest.   *)
(*  (4) 410 cleanup is generation-bound: it removes the subscription      *)
(*      only if the current generation is the one that returned 410.     *)
(*      Generations are allocated monotonically and never reused, even   *)
(*      after unsubscribe + resubscribe, so a stale 410 can never match  *)
(*      a later subscription on the same endpoint by reuse.              *)
(*      Completion requires the current fencing epoch.                   *)
(*                                                                         *)
(* Liveness (Fixed cfgs, FairSpec): a committed effect eventually         *)
(* reaches a terminal state (done, lost, or suppressed). Explicit         *)
(* assumptions: disruptions are finite (at most MaxDisruptions crashes/   *)
(* lease expiries -- a worker eventually stays up with a valid lease),    *)
(* the provider loses at most one ack (under "retry" a dedupe-key         *)
(* resubmission eventually gets a definitive answer), and progress        *)
(* actions are weakly fair. Block/mute/unsubscribe need no fairness:      *)
(* suppression is terminal.                                               *)
(***************************************************************************)
EXTENDS Integers, FiniteSets

CONSTANTS Fixed, Policy   \* Policy \in {"loss", "retry"}: see header (3)

Workers == {"w1", "w2"}
MaxDisruptions == 2       \* crashes + lease expiries (liveness assumption)
MaxGen == 3               \* finite bound: 1 -> rebind 2 -> resubscribe 3
None == "none"

VARIABLES
    cmd,            \* idle | inflight | committed (the domain command tx)
    cmdAttempts,    \* callback executions (naive send-in-callback bound)
    effect,         \* none | pending | claimed | dispatching |
                    \* done | lost | suppressed (the outbox record)
    owner,          \* claiming worker or None
    epoch,          \* fencing epoch, bumped on every (re)claim/recovery.
                    \* THE fence: completion checks epoch, never the clock.
    lease,          \* lease currently valid. Timing only: expiry makes a
                    \* record reclaimable, it does not by itself invalidate
                    \* the old owner -- the epoch bump on reclaim does.
    wk,             \* [Workers -> [pc, epochSeen, genSeen]]
                    \* pc: idle | claimed | awaiting | acked | gone410
    blocked, muted, \* recipient eligibility inputs
    subGen,         \* current subscription generation, 0 = unsubscribed
    nextGen,        \* next generation to allocate; only ever increases,
                    \* so a generation is never reused (see Rebind/Subscribe)
    goneGen,        \* generation the provider has forgotten (410), 0 = none
    attempts,       \* submission attempts initiated
    accepted,       \* submissions the provider accepted (deduped count)
    dedupeSeen,     \* provider has seen this effect's dedupe key
    disruptions,    \* crashes + lease expiries so far
    ambAcks,        \* ambiguous (lost) provider acks so far
    submittedBeforeCommit,  \* ghost
    dispatchedIneligible,   \* ghost: initiated while blocked/muted/unsub
    staleCleanup,           \* ghost: 410 cleanup removed a newer generation
    zombieCompleted         \* ghost: completion by a fenced-out worker

vars == <<cmd, cmdAttempts, effect, owner, epoch, lease, wk, blocked,
          muted, subGen, nextGen, goneGen, attempts, accepted, dedupeSeen,
          disruptions, ambAcks, submittedBeforeCommit,
          dispatchedIneligible, staleCleanup, zombieCompleted>>

Eligible == ~blocked /\ ~muted /\ subGen > 0
Terminal == effect \in {"done", "lost", "suppressed"}
IdleWk == [pc |-> "idle", epochSeen |-> 0, genSeen |-> 0,
           outcome |-> "none"]  \* provider outcome, fixed at submission

Init ==
    /\ cmd = "idle" /\ cmdAttempts = 0
    /\ effect = "none" /\ owner = None /\ epoch = 0 /\ lease = FALSE
    /\ wk = [w \in Workers |-> IdleWk]
    /\ blocked = FALSE /\ muted = FALSE
    /\ subGen = 1 /\ nextGen = 2 /\ goneGen = 0
    /\ attempts = 0 /\ accepted = 0 /\ dedupeSeen = FALSE
    /\ disruptions = 0 /\ ambAcks = 0
    /\ submittedBeforeCommit = FALSE /\ dispatchedIneligible = FALSE
    /\ staleCleanup = FALSE /\ zombieCompleted = FALSE

-----------------------------------------------------------------------------
(* The domain command. Fixed: the effect record is written in the same
   transaction, so it exists iff the command committed. *)

CommandBegin ==
    /\ cmd = "idle" /\ cmdAttempts < 2
    /\ cmd' = "inflight" /\ cmdAttempts' = cmdAttempts + 1
    /\ UNCHANGED <<effect, owner, epoch, lease, wk, blocked, muted,
                   subGen, nextGen, goneGen, attempts, accepted, dedupeSeen,
                   disruptions, ambAcks, submittedBeforeCommit,
                   dispatchedIneligible, staleCleanup, zombieCompleted>>

(* Naive hole (1): the callback itself sends. An abort re-runs the
   callback and sends again; an abort that never commits leaves an
   effect submitted for a command that never happened. *)
CallbackSendNaive ==
    /\ ~Fixed /\ cmd = "inflight"
    /\ attempts' = attempts + 1
    /\ accepted' = accepted + 1        \* no dedupe key discipline
    /\ submittedBeforeCommit' = TRUE
    /\ UNCHANGED <<cmd, cmdAttempts, effect, owner, epoch, lease, wk,
                   blocked, muted, subGen, nextGen, goneGen, dedupeSeen,
                   disruptions, ambAcks, dispatchedIneligible,
                   staleCleanup, zombieCompleted>>

CommandAbort ==
    /\ cmd = "inflight"
    /\ cmd' = "idle"
    /\ UNCHANGED <<cmdAttempts, effect, owner, epoch, lease, wk, blocked, muted,
                   subGen, nextGen, goneGen, attempts, accepted, dedupeSeen,
                   disruptions, ambAcks, submittedBeforeCommit,
                   dispatchedIneligible, staleCleanup, zombieCompleted>>

CommandCommit ==
    /\ cmd = "inflight"
    /\ cmd' = "committed"
    /\ effect' = "pending"             \* same transaction as the domain change
    /\ UNCHANGED <<cmdAttempts, owner, epoch, lease, wk, blocked, muted,
                   subGen, nextGen, goneGen, attempts, accepted, dedupeSeen,
                   disruptions, ambAcks, submittedBeforeCommit,
                   dispatchedIneligible, staleCleanup, zombieCompleted>>

-----------------------------------------------------------------------------
(* Recipient-side races: block/mute/unsubscribe/rebind/expire, any time. *)

Block == /\ ~blocked /\ blocked' = TRUE
         /\ UNCHANGED <<cmd, cmdAttempts, effect, owner, epoch, lease, wk,
                        muted, subGen, nextGen, goneGen, attempts, accepted,
                        dedupeSeen, disruptions, ambAcks,
                        submittedBeforeCommit, dispatchedIneligible,
                        staleCleanup, zombieCompleted>>
Unblock == /\ blocked /\ blocked' = FALSE
           /\ UNCHANGED <<cmd, cmdAttempts, effect, owner, epoch, lease, wk,
                          muted, subGen, nextGen, goneGen, attempts, accepted,
                          dedupeSeen, disruptions, ambAcks,
                          submittedBeforeCommit, dispatchedIneligible,
                          staleCleanup, zombieCompleted>>
Mute == /\ ~muted /\ muted' = TRUE
        /\ UNCHANGED <<cmd, cmdAttempts, effect, owner, epoch, lease, wk,
                       blocked, subGen, nextGen, goneGen, attempts, accepted,
                       dedupeSeen, disruptions, ambAcks,
                       submittedBeforeCommit, dispatchedIneligible,
                       staleCleanup, zombieCompleted>>
Unmute == /\ muted /\ muted' = FALSE
          /\ UNCHANGED <<cmd, cmdAttempts, effect, owner, epoch, lease, wk,
                         blocked, subGen, nextGen, goneGen, attempts, accepted,
                         dedupeSeen, disruptions, ambAcks,
                         submittedBeforeCommit, dispatchedIneligible,
                         staleCleanup, zombieCompleted>>

Unsubscribe ==
    /\ subGen > 0 /\ subGen' = 0
    /\ UNCHANGED <<cmd, cmdAttempts, effect, owner, epoch, lease, wk, blocked,
                   muted, nextGen, goneGen, attempts, accepted, dedupeSeen,
                   disruptions, ambAcks, submittedBeforeCommit,
                   dispatchedIneligible, staleCleanup, zombieCompleted>>

(* Rebind the same endpoint, or resubscribe after unsubscribing: allocate
   a NEW generation from the monotonic nextGen counter, never reusing a
   previous one. (Allocating a fixed generation here would let a stale
   410 for an earlier subscription with that generation match -- and in
   the fixed form delete -- the new subscription, invisible to
   NoStaleCleanup.) A 410 still in flight for the old generation must
   not remove this one. MaxGen bounds the model, not the design. *)
Rebind ==
    /\ subGen > 0 /\ nextGen <= MaxGen
    /\ subGen' = nextGen /\ nextGen' = nextGen + 1
    /\ UNCHANGED <<cmd, cmdAttempts, effect, owner, epoch, lease, wk,
                   blocked, muted, goneGen, attempts, accepted, dedupeSeen,
                   disruptions, ambAcks, submittedBeforeCommit,
                   dispatchedIneligible, staleCleanup, zombieCompleted>>

Subscribe ==
    /\ subGen = 0 /\ nextGen <= MaxGen
    /\ subGen' = nextGen /\ nextGen' = nextGen + 1
    /\ UNCHANGED <<cmd, cmdAttempts, effect, owner, epoch, lease, wk,
                   blocked, muted, goneGen, attempts, accepted, dedupeSeen,
                   disruptions, ambAcks, submittedBeforeCommit,
                   dispatchedIneligible, staleCleanup, zombieCompleted>>

(* The provider forgets the current generation; the next dispatch to it
   gets a 410. *)
Expire ==
    /\ subGen > 0 /\ goneGen # subGen /\ goneGen' = subGen
    /\ UNCHANGED <<cmd, cmdAttempts, effect, owner, epoch, lease, wk, blocked,
                   muted, subGen, nextGen, attempts, accepted, dedupeSeen,
                   disruptions, ambAcks, submittedBeforeCommit,
                   dispatchedIneligible, staleCleanup, zombieCompleted>>

-----------------------------------------------------------------------------
(* Claim, lease, crash, reclaim. *)

Claim(w) ==
    /\ effect = "pending" /\ wk[w].pc = "idle"
    /\ effect' = "claimed" /\ owner' = w
    /\ epoch' = epoch + 1 /\ lease' = TRUE
    /\ wk' = [wk EXCEPT ![w] = [pc |-> "claimed", epochSeen |-> epoch + 1,
                                genSeen |-> 0, outcome |-> "none"]]
    /\ UNCHANGED <<cmd, cmdAttempts, blocked, muted, subGen, nextGen, goneGen,
                   attempts, accepted, dedupeSeen, disruptions, ambAcks,
                   submittedBeforeCommit, dispatchedIneligible,
                   staleCleanup, zombieCompleted>>

(* Lease expiry: the claiming worker may be dead or merely slow (zombie).
   Either way another worker may reclaim; the epoch fences the zombie. *)
(* Expiry while the owner is crashed (pc idle) is recovery, not a
   disruption, and is always allowed; expiry under a live owner is the
   bounded disruption (it creates a zombie). *)
ExpireLease ==
    /\ lease
    /\ owner # None
    /\ wk[owner].pc = "idle" \/ disruptions < MaxDisruptions
    /\ lease' = FALSE
    /\ disruptions' = IF wk[owner].pc = "idle" THEN disruptions
                       ELSE disruptions + 1
    /\ UNCHANGED <<cmd, cmdAttempts, effect, owner, epoch, wk, blocked, muted,
                   subGen, nextGen, goneGen, attempts, accepted, dedupeSeen,
                   ambAcks, submittedBeforeCommit, dispatchedIneligible,
                   staleCleanup, zombieCompleted>>

Crash(w) ==
    /\ wk[w].pc # "idle" /\ disruptions < MaxDisruptions
    /\ wk' = [wk EXCEPT ![w] = IdleWk]
    /\ disruptions' = disruptions + 1
    /\ UNCHANGED <<cmd, cmdAttempts, effect, owner, epoch, lease, blocked,
                   muted, subGen, nextGen, goneGen, attempts, accepted,
                   dedupeSeen, ambAcks, submittedBeforeCommit,
                   dispatchedIneligible, staleCleanup, zombieCompleted>>

(* Reclaim a claimed-but-not-dispatched record after lease expiry: no
   submission can have happened yet, so this is safe under both policies. *)
Reclaim(w) ==
    /\ effect = "claimed" /\ ~lease /\ wk[w].pc = "idle"
    /\ owner' = w /\ epoch' = epoch + 1 /\ lease' = TRUE
    /\ wk' = [wk EXCEPT ![w] = [pc |-> "claimed", epochSeen |-> epoch + 1,
                                genSeen |-> 0, outcome |-> "none"]]
    /\ UNCHANGED <<cmd, cmdAttempts, effect, blocked, muted, subGen, nextGen,
                   goneGen, attempts, accepted, dedupeSeen, disruptions,
                   ambAcks, submittedBeforeCommit, dispatchedIneligible,
                   staleCleanup, zombieCompleted>>

(* Recovery of a dispatching record: a submission MAY have been accepted
   (crash after dispatch, or ambiguous ack). This is where Policy bites.
   Naive has no dispatching marker, so this state is just "claimed" and
   Reclaim + redispatch resubmits blindly. *)
RecoverAmbiguous(w) ==
    /\ effect = "dispatching" /\ ~lease /\ wk[w].pc = "idle"
    /\ IF Fixed /\ Policy = "loss"
         THEN /\ effect' = "lost"      \* never resubmit; outcome unknown
              /\ epoch' = epoch + 1    \* fence the zombie dispatcher: its
              /\ owner' = None         \* late ack/410 must not overwrite
              /\ lease' = FALSE        \* the terminal "lost" (absorbing)
              /\ UNCHANGED wk
         ELSE /\ effect' = "claimed"   \* retry: same dedupe key (Fixed)
              /\ owner' = w /\ epoch' = epoch + 1 /\ lease' = TRUE
              /\ wk' = [wk EXCEPT ![w] = [pc |-> "claimed",
                                          epochSeen |-> epoch + 1,
                                          genSeen |-> 0, outcome |-> "none"]]
    /\ UNCHANGED <<cmd, cmdAttempts, blocked, muted, subGen, nextGen, goneGen,
                   attempts, accepted, dedupeSeen, disruptions, ambAcks,
                   submittedBeforeCommit, dispatchedIneligible,
                   staleCleanup, zombieCompleted>>

-----------------------------------------------------------------------------
(* Dispatch. Fixed: recheck + durable dispatching marker + submission
   initiation are one modeled step (the residual window after the
   recheck is the accepted in-flight window, header (2)). Naive: no
   recheck, no marker -- eligibility is whatever it was at claim time. *)

\* Fencing check. Deliberately no lease/clock term: a worker whose lease
\* expired but which nobody reclaimed from is still current, and a zombie
\* is fenced by the epoch bump at reclaim/recovery, not by time passing.
Current(w) == owner = w /\ wk[w].epochSeen = epoch

Dispatch(w) ==
    /\ wk[w].pc = "claimed" /\ effect = "claimed"
    /\ Fixed => Current(w)
    /\ IF Fixed /\ ~Eligible
         THEN /\ effect' = "suppressed"   \* recheck says no: terminal
              /\ wk' = [wk EXCEPT ![w] = IdleWk]
              /\ UNCHANGED <<attempts, accepted, dedupeSeen,
                             dispatchedIneligible>>
         ELSE LET gen == subGen
                  gone == gen = 0 \/ gen = goneGen
              IN /\ effect' = IF Fixed THEN "dispatching" ELSE "claimed"
                 /\ wk' = [wk EXCEPT ![w].pc = "awaiting",
                                     ![w].genSeen = gen,
                                     ![w].outcome =
                                         IF gone THEN "gone" ELSE "ack"]
                 /\ attempts' = attempts + 1
                 /\ dispatchedIneligible' =
                        (dispatchedIneligible \/ ~Eligible)
                 /\ IF gone
                      THEN UNCHANGED <<accepted, dedupeSeen>>
                      ELSE IF Fixed /\ dedupeSeen
                             THEN UNCHANGED <<accepted, dedupeSeen>>
                                   \* retry policy: provider dedupes
                             ELSE /\ accepted' = accepted + 1
                                  /\ dedupeSeen' = TRUE
    /\ UNCHANGED <<cmd, cmdAttempts, owner, epoch, lease, blocked, muted,
                   subGen, nextGen, goneGen, disruptions, ambAcks,
                   submittedBeforeCommit, staleCleanup, zombieCompleted>>

(* Naive hole (2a): mark done before sending; a crash (or just stopping)
   loses the effect with no record that it never went out. *)
MarkDoneBeforeSendNaive(w) ==
    /\ ~Fixed /\ wk[w].pc = "claimed" /\ effect = "claimed"
    /\ effect' = "done"
    /\ wk' = [wk EXCEPT ![w] = IdleWk]
    /\ UNCHANGED <<cmd, cmdAttempts, owner, epoch, lease, blocked, muted,
                   subGen, nextGen, goneGen, attempts, accepted, dedupeSeen,
                   disruptions, ambAcks, submittedBeforeCommit,
                   dispatchedIneligible, staleCleanup, zombieCompleted>>

-----------------------------------------------------------------------------
(* Provider responses. Submission already happened at Dispatch; these
   are the acknowledgment events, which can be lost. *)

ProviderAck(w) ==
    /\ wk[w].pc = "awaiting" /\ wk[w].outcome = "ack"
    /\ wk' = [wk EXCEPT ![w].pc = "acked"]
    /\ UNCHANGED <<cmd, cmdAttempts, effect, owner, epoch, lease, blocked,
                   muted, subGen, nextGen, goneGen, attempts, accepted,
                   dedupeSeen, disruptions, ambAcks, submittedBeforeCommit,
                   dispatchedIneligible, staleCleanup, zombieCompleted>>

(* Ambiguous success: accepted (maybe), ack lost. The worker gives up;
   recovery decides by Policy. At most one lost ack (liveness assumption). *)
ProviderAmbiguous(w) ==
    /\ wk[w].pc = "awaiting" /\ ambAcks < 1 /\ wk[w].outcome = "ack"
    /\ wk' = [wk EXCEPT ![w] = IdleWk]
    /\ ambAcks' = ambAcks + 1
    /\ UNCHANGED <<cmd, cmdAttempts, effect, owner, epoch, lease, blocked,
                   muted, subGen, nextGen, goneGen, attempts, accepted,
                   dedupeSeen, disruptions, submittedBeforeCommit,
                   dispatchedIneligible, staleCleanup, zombieCompleted>>

ProviderGone(w) ==
    /\ wk[w].pc = "awaiting" /\ wk[w].outcome = "gone"
    /\ wk' = [wk EXCEPT ![w].pc = "gone410"]
    /\ UNCHANGED <<cmd, cmdAttempts, effect, owner, epoch, lease, blocked,
                   muted, subGen, nextGen, goneGen, attempts, accepted,
                   dedupeSeen, disruptions, ambAcks, submittedBeforeCommit,
                   dispatchedIneligible, staleCleanup, zombieCompleted>>

(* 410 cleanup. Fixed: generation-bound -- remove only the generation
   that returned 410, and only the current epoch terminalizes the
   effect. Naive: delete by endpoint, whatever generation is current. *)
Cleanup(w) ==
    /\ wk[w].pc = "gone410"
    /\ wk' = [wk EXCEPT ![w] = IdleWk]
    /\ IF Fixed
         THEN /\ subGen' = IF subGen = wk[w].genSeen THEN 0 ELSE subGen
              /\ effect' = IF Current(w) /\ effect = "dispatching"
                              THEN "suppressed" ELSE effect
                              \* terminal states are absorbing: a late 410
                              \* may still clean its generation, never
                              \* overwrite done/lost/suppressed
              /\ UNCHANGED staleCleanup
         ELSE /\ staleCleanup' = (staleCleanup \/
                        (subGen > 0 /\ subGen # wk[w].genSeen))
              /\ subGen' = 0
              /\ effect' = "suppressed"
    /\ UNCHANGED <<cmd, cmdAttempts, owner, epoch, lease, blocked, muted,
                   nextGen, goneGen, attempts, accepted, dedupeSeen,
                   disruptions, ambAcks, submittedBeforeCommit,
                   dispatchedIneligible, zombieCompleted>>

(* Completion after a definitive ack. Fixed: fencing epoch required.
   Naive: a zombie whose lease was reclaimed can still terminalize. *)
Complete(w) ==
    /\ wk[w].pc = "acked"
    /\ Fixed => Current(w)
    /\ effect' = IF Fixed /\ effect # "dispatching" THEN effect ELSE "done"
                 \* conditional update: a late ack after loss-recovery
                 \* (or any terminal state) is a no-op, not an overwrite
    /\ zombieCompleted' = (zombieCompleted \/ ~Current(w))
    /\ wk' = [wk EXCEPT ![w] = IdleWk]
    /\ UNCHANGED <<cmd, cmdAttempts, owner, epoch, lease, blocked, muted,
                   subGen, nextGen, goneGen, attempts, accepted, dedupeSeen,
                   disruptions, ambAcks, submittedBeforeCommit,
                   dispatchedIneligible, staleCleanup>>

Next ==
    \/ CommandBegin \/ CallbackSendNaive \/ CommandAbort \/ CommandCommit
    \/ Block \/ Unblock \/ Mute \/ Unmute
    \/ Unsubscribe \/ Rebind \/ Subscribe \/ Expire
    \/ ExpireLease
    \/ \E w \in Workers :
         Claim(w) \/ Crash(w) \/ Reclaim(w) \/ RecoverAmbiguous(w)
         \/ Dispatch(w) \/ MarkDoneBeforeSendNaive(w)
         \/ ProviderAck(w) \/ ProviderAmbiguous(w) \/ ProviderGone(w)
         \/ Cleanup(w) \/ Complete(w)

Spec == Init /\ [][Next]_vars

(* Liveness fairness (header): progress actions eventually fire; lease
   expiry eventually happens so a crashed claim can be recovered. *)
FairSpec == Spec
    /\ WF_vars(ExpireLease)
    /\ WF_vars(\E w \in Workers : Claim(w) \/ Reclaim(w)
                                  \/ RecoverAmbiguous(w))
    /\ WF_vars(\E w \in Workers : Dispatch(w))
    /\ WF_vars(\E w \in Workers : ProviderAck(w) \/ ProviderGone(w))
    /\ WF_vars(\E w \in Workers : Cleanup(w) \/ Complete(w))

\* keep the state space finite
Bound == attempts <= 4 /\ epoch <= 6

-----------------------------------------------------------------------------
TypeOK ==
    /\ cmd \in {"idle", "inflight", "committed"}
    /\ effect \in {"none", "pending", "claimed", "dispatching",
                   "done", "lost", "suppressed"}
    /\ owner \in Workers \cup {None}
    /\ epoch \in Nat /\ attempts \in Nat /\ accepted \in Nat
    /\ subGen \in 0..MaxGen /\ goneGen \in 0..MaxGen
    /\ nextGen \in 2..(MaxGen + 1)
    /\ subGen < nextGen /\ goneGen < nextGen  \* allocated gens are past
    /\ lease \in BOOLEAN /\ blocked \in BOOLEAN /\ muted \in BOOLEAN
    /\ \A w \in Workers :
         wk[w].pc \in {"idle", "claimed", "awaiting", "acked", "gone410"}

\* The provider accepts the effect at most once, however often workers
\* crash, leases expire, or acks are lost. (Under "retry" attempts may
\* repeat; the dedupe key is what keeps acceptance at one.)
EffectAtMostOnceSubmitted == accepted <= 1

\* No submission for a command that had not committed -- in particular
\* none from inside a transaction callback that later aborts.
NoEffectWithoutCommit == ~submittedBeforeCommit

\* Restated S5.3 guarantee: no dispatch initiated on an eligibility
\* recheck that observed block/mute/unsubscribe. (In-flight completion
\* after the block returns is the accepted residual window.)
NoDispatchAfterBlock == ~dispatchedIneligible

\* A 410 for generation g never removes a different (newer) generation.
NoStaleCleanup == ~staleCleanup

\* "done" means the provider definitively accepted; an effect is never
\* silently dropped by marking it done before dispatch. (Under "loss",
\* unknown outcomes are "lost", not "done".)
NoSilentLoss == effect = "done" => accepted >= 1

\* Only the current fencing epoch terminalizes an effect.
ZombieCannotComplete == ~zombieCompleted

\* Loss policy honesty: at most one submission attempt, ever. Listed
\* only in the Fixed loss cfg (vacuous under "retry").
LossPolicyOneAttempt == Policy = "loss" => attempts <= 1

\* Terminal states are absorbing: once done/lost/suppressed, no late
\* ack, 410, or recovery overwrites the outcome. Fixed cfgs.
TerminalAbsorbing == [][Terminal => effect' = effect]_effect

\* A committed effect eventually reaches a terminal state. Fixed cfgs.
EventuallyTerminal ==
    cmd = "committed" ~> Terminal
=============================================================================
