------------------------- MODULE BeachEditing -------------------------
(***************************************************************************)
(* One player's beaches, edited from several devices (docs/STATE_MACHINES.md). *)
(*                                                                         *)
(* A device claims the edit session (POST /edit-session); only the holder  *)
(* of the current token may restore a checkpoint (POST                    *)
(* /beaches/mine/:id/restore). Saves (PUT /beaches/mine/:id/sand) are     *)
(* gated instead by a per-beach lease (docs/LIVE_SIM.md): one saving      *)
(* device per beach, so two devices can each save a different beach at    *)
(* the same time. A device takes the beach's lease (POST                   *)
(* /beaches/mine/:id/lease), renews it with the /here heartbeat, and      *)
(* gives it up when it leaves the beach; the lease lapses LeaseTTL after  *)
(* the last renewal, and a save from a device that does not hold a live   *)
(* lease for that beach is refused. A save also takes (or renews) the     *)
(* lease when it is free, so a device whose lease lapsed while it was     *)
(* away resumes by saving. A forced take steals a live lease; the old     *)
(* holder learns on its next heartbeat (or its next save, which is        *)
(* refused) and drops to viewing.                                         *)
(*                                                                         *)
(* Time is abstracted away: a lease lapses by a LeaseLapse step, not by   *)
(* a clock — what the model has to show is that a lease can stop being    *)
(* held without its holder acting, and that no save lands from a device   *)
(* that does not hold it then. The 60 s TTL and the heartbeat renewal     *)
(* are server timing, covered by the server tests (editing.test.ts:       *)
(* expiry and renewal), not by this model.                                *)
(*                                                                         *)
(* The save route checks the lease, then the bag, then writes: separate   *)
(* steps here, as they are separate statements in server/src/app.ts, so   *)
(* TLC can put a forced takeover between them. Fixed = TRUE models the    *)
(* save doing the lease check, the bag check and the write in one          *)
(* transaction holding the player's lock. An old app sends no lease       *)
(* holder at all: its saves still go through the edit token, exactly as   *)
(* before — that fallback is server compatibility, not part of this       *)
(* machine, and is not modelled (every device here sends a holder).       *)
(***************************************************************************)
EXTENDS Integers, FiniteSets

CONSTANTS Devices, Beaches, Owned, MaxN, MaxEpoch, Fixed

None == "none"

VARIABLES
    tok,        \* the device whose token is current (edit_sessions.token)
    claimed,    \* devices that hold a token (current or not)
    epoch,      \* [Beaches -> Nat]: beach.epoch
    stored,     \* [Beaches -> Nat]: how many of the one bag item each beach holds
    seen,       \* [Devices -> [Beaches -> Nat]]: the epoch each device loaded
    pc,         \* [Devices -> [Beaches -> step]] for saves in flight
    want,       \* [Devices -> [Beaches -> Nat]]: what that save puts on the beach
    rpc,        \* [Devices -> step] for a restore in flight
    rbeach, rn, \* the restore's beach and how many it puts there
    lease,      \* [Beaches -> Devices \cup {None}]: the save-lease holder (sim_lease.holder)
    \* ghosts
    badWrite,   \* a restore landed from a device whose token was no longer current
    badLeaseWrite, \* a save landed from a device that did not hold the beach's lease
    overRestore \* a save from before a restore landed after it

vars == <<tok, claimed, epoch, stored, seen, pc, want, rpc, rbeach, rn, lease, badWrite, badLeaseWrite, overRestore>>

RECURSIVE SumOver(_, _)
SumOver(f, S) == IF S = {} THEN 0 ELSE LET x == CHOOSE y \in S : TRUE IN f[x] + SumOver(f, S \ {x})

Elsewhere(b) == SumOver(stored, Beaches \ {b})
\* overBag / saveShort: an item may stay at what the beach held; past that,
\* owned minus what's on the other beaches must cover it.
SaveFits(b, n) == n <= stored[b] \/ n <= Owned - Elsewhere(b)
\* fitOf / shortfall for a restore: the beach's own things don't count.
RestoreFits(b, n) == n <= Owned - Elsewhere(b)

\* A lease is live while it is held: it lapses by a LeaseLapse step
\* (the clock passing its expiry, abstracted), not by a clock.
LeaseHeld(b) == lease[b] # None
LeaseFree(b) == lease[b] = None
LeaseMine(d, b) == lease[b] = d

Init ==
    /\ tok = None
    /\ claimed = {}
    /\ epoch = [b \in Beaches |-> 0]
    /\ stored = [b \in Beaches |-> 0]
    /\ seen = [d \in Devices |-> [b \in Beaches |-> 0]]
    /\ pc = [d \in Devices |-> [b \in Beaches |-> "idle"]]
    /\ want = [d \in Devices |-> [b \in Beaches |-> 0]]
    /\ rpc = [d \in Devices |-> "idle"]
    /\ rbeach = [d \in Devices |-> CHOOSE b \in Beaches : TRUE]
    /\ rn = [d \in Devices |-> 0]
    /\ lease = [b \in Beaches |-> None]
    /\ badWrite = FALSE
    /\ badLeaseWrite = FALSE
    /\ overRestore = FALSE

(* POST /edit-session: claim takes the same player lock as SaveAtomic and
   RestoreAtomic before it replaces the token. *)
Claim(d) ==
    /\ tok' = d
    /\ claimed' = claimed \cup {d}
    /\ UNCHANGED <<epoch, stored, seen, pc, want, rpc, rbeach, rn, lease, badWrite, badLeaseWrite, overRestore>>

(* GET /beaches/mine/:id/sand: the device learns the beach's epoch. *)
Load(d, b) ==
    /\ pc[d][b] = "idle"
    /\ seen' = [seen EXCEPT ![d][b] = epoch[b]]
    /\ UNCHANGED <<tok, claimed, epoch, stored, pc, want, rpc, rbeach, rn, lease, badWrite, badLeaseWrite, overRestore>>

(* The lease lapses on its own: the clock passing its expiry, abstracted.
   The holder learns it has lost the lease on its next heartbeat or save. *)
LeaseLapse(b) ==
    /\ LeaseHeld(b)
    /\ lease' = [lease EXCEPT ![b] = None]
    /\ UNCHANGED <<tok, claimed, epoch, stored, seen, pc, want, rpc, rbeach, rn, badWrite, badLeaseWrite, overRestore>>

(* POST /beaches/mine/:id/lease: take the lease when it is free, expired or
   already mine; a forced take steals a live one. The take runs under the
   same player lock as saves, so it cannot land between a save's lease
   check and its write. *)
LeaseTake(d, b, force) ==
    /\ force \/ LeaseFree(b) \/ LeaseMine(d, b)
    /\ lease' = [lease EXCEPT ![b] = d]
    /\ UNCHANGED <<tok, claimed, epoch, stored, seen, pc, want, rpc, rbeach, rn, badWrite, badLeaseWrite, overRestore>>

(* DELETE /beaches/mine/:id/lease: give the lease up (leaving the beach). *)
LeaseGiveUp(d, b) ==
    /\ lease[b] = d
    /\ lease' = [lease EXCEPT ![b] = None]
    /\ UNCHANGED <<tok, claimed, epoch, stored, seen, pc, want, rpc, rbeach, rn, badWrite, badLeaseWrite, overRestore>>

Write(d, b, n) ==
    /\ stored' = [stored EXCEPT ![b] = n]
    /\ badWrite' = (badWrite \/ tok # d)

(* A save's write: it lands only when the writer holds the beach's lease,
   or the lease is free (the save takes it). It keeps (or takes) the lease,
   renewed, so saving is itself a renewal. *)
SaveWrite(d, b, n) ==
    /\ stored' = [stored EXCEPT ![b] = n]
    /\ badLeaseWrite' = (badLeaseWrite \/ (LeaseHeld(b) /\ lease[b] # d))
    /\ lease' = [lease EXCEPT ![b] = d]

(* PUT /beaches/mine/:id/sand *)
SaveStart(d, b, n) ==
    /\ d \in claimed /\ pc[d][b] = "idle"
    /\ pc' = [pc EXCEPT ![d][b] = "tok"]
    /\ want' = [want EXCEPT ![d][b] = n]
    /\ UNCHANGED <<tok, claimed, epoch, stored, seen, rpc, rbeach, rn, lease, badWrite, badLeaseWrite, overRestore>>

SaveTok(d, b) ==                       \* the lease check
    /\ pc[d][b] = "tok" /\ ~Fixed
    /\ pc' = [pc EXCEPT ![d][b] = IF LeaseMine(d, b) \/ LeaseFree(b) THEN "bag" ELSE "idle"]
    /\ UNCHANGED <<tok, claimed, epoch, stored, seen, want, rpc, rbeach, rn, lease, badWrite, badLeaseWrite, overRestore>>

SaveBag(d, b) ==                       \* overBag
    /\ pc[d][b] = "bag"
    /\ pc' = [pc EXCEPT ![d][b] = IF SaveFits(b, want[d][b]) THEN "upd" ELSE "idle"]
    /\ UNCHANGED <<tok, claimed, epoch, stored, seen, want, rpc, rbeach, rn, lease, badWrite, badLeaseWrite, overRestore>>

SaveUpd(d, b) ==                       \* UPDATE beach ... WHERE epoch <= $seen
    /\ pc[d][b] = "upd"
    /\ pc' = [pc EXCEPT ![d][b] = "idle"]
    /\ IF epoch[b] <= seen[d][b]
         THEN /\ SaveWrite(d, b, want[d][b])
              /\ overRestore' = (overRestore \/ seen[d][b] < epoch[b])
         ELSE UNCHANGED <<stored, lease, badLeaseWrite, overRestore>>
    /\ UNCHANGED <<tok, claimed, epoch, seen, want, rpc, rbeach, rn, badWrite>>

SaveAtomic(d, b) ==                    \* the fix: lease, bag and write in one transaction
    /\ pc[d][b] = "tok" /\ Fixed
    /\ pc' = [pc EXCEPT ![d][b] = "idle"]
    /\ IF (LeaseMine(d, b) \/ LeaseFree(b)) /\ SaveFits(b, want[d][b]) /\ epoch[b] <= seen[d][b]
         THEN /\ SaveWrite(d, b, want[d][b])
              /\ overRestore' = (overRestore \/ seen[d][b] < epoch[b])
         ELSE UNCHANGED <<stored, lease, badLeaseWrite, overRestore>>
    /\ UNCHANGED <<tok, claimed, epoch, seen, want, rpc, rbeach, rn, badWrite>>

(* POST /beaches/mine/:id/restore: token, then (one at a time per player) fit and write. *)
RestoreStart(d, b, n) ==
    /\ d \in claimed /\ rpc[d] = "idle"
    /\ rpc' = [rpc EXCEPT ![d] = "tok"]
    /\ rbeach' = [rbeach EXCEPT ![d] = b]
    /\ rn' = [rn EXCEPT ![d] = n]
    /\ UNCHANGED <<tok, claimed, epoch, stored, seen, pc, want, lease, badWrite, badLeaseWrite, overRestore>>

OtherRestoreBusy(d) == \E e \in Devices \ {d} : rpc[e] = "fit"

RestoreTok(d) ==
    /\ rpc[d] = "tok" /\ ~Fixed
    /\ rpc' = [rpc EXCEPT ![d] = IF tok = d THEN "lock" ELSE "idle"]
    /\ UNCHANGED <<tok, claimed, epoch, stored, seen, pc, want, rbeach, rn, lease, badWrite, badLeaseWrite, overRestore>>

RestoreLock(d) ==                      \* oneAtATime(me, ...)
    /\ rpc[d] = "lock" /\ ~OtherRestoreBusy(d)
    /\ rpc' = [rpc EXCEPT ![d] = "fit"]
    /\ UNCHANGED <<tok, claimed, epoch, stored, seen, pc, want, rbeach, rn, lease, badWrite, badLeaseWrite, overRestore>>

RestoreFitWrite(d) ==                  \* fitOf, then the UPDATE (epoch + 1)
    /\ rpc[d] = "fit" /\ epoch[rbeach[d]] < MaxEpoch
    /\ rpc' = [rpc EXCEPT ![d] = "idle"]
    /\ IF RestoreFits(rbeach[d], rn[d])
         THEN /\ Write(d, rbeach[d], rn[d])
              /\ epoch' = [epoch EXCEPT ![rbeach[d]] = @ + 1]
         ELSE UNCHANGED <<stored, epoch, badWrite>>
    /\ UNCHANGED <<tok, claimed, seen, pc, want, rbeach, rn, lease, badLeaseWrite, overRestore>>

RestoreAtomic(d) ==                    \* the fix
    /\ rpc[d] = "tok" /\ Fixed /\ epoch[rbeach[d]] < MaxEpoch
    /\ rpc' = [rpc EXCEPT ![d] = "idle"]
    /\ IF tok = d /\ RestoreFits(rbeach[d], rn[d])
         THEN /\ Write(d, rbeach[d], rn[d])
              /\ epoch' = [epoch EXCEPT ![rbeach[d]] = @ + 1]
         ELSE UNCHANGED <<stored, epoch, badWrite>>
    /\ UNCHANGED <<tok, claimed, seen, pc, want, rbeach, rn, lease, badLeaseWrite, overRestore>>

Next ==
    \/ \E b \in Beaches : LeaseLapse(b)
    \/ \E d \in Devices :
        \/ Claim(d)
        \/ RestoreTok(d) \/ RestoreLock(d) \/ RestoreFitWrite(d) \/ RestoreAtomic(d)
        \/ \E b \in Beaches :
              \/ Load(d, b)
              \/ SaveTok(d, b) \/ SaveBag(d, b) \/ SaveUpd(d, b) \/ SaveAtomic(d, b)
              \/ LeaseGiveUp(d, b)
              \/ \E force \in BOOLEAN : LeaseTake(d, b, force)
              \/ \E n \in 0..MaxN : SaveStart(d, b, n) \/ RestoreStart(d, b, n)

Spec == Init /\ [][Next]_vars

-----------------------------------------------------------------------------
TypeOK ==
    /\ tok \in Devices \cup {None}
    /\ stored \in [Beaches -> 0..MaxN]
    /\ epoch \in [Beaches -> 0..MaxEpoch]
    /\ lease \in [Beaches -> Devices \cup {None}]

\* Never more placed, across all beaches, than the player owns.
WithinBag == SumOver(stored, Beaches) <= Owned

\* Only the device holding the current token restores a beach.
OnlyEditorWrites == ~badWrite

\* Only the device holding a beach's live lease saves it (a save may take
\* a free lease, but never one another device holds).
OnlyLeaseHolderWrites == ~badLeaseWrite

\* A save made before a restore never overwrites it.
RestoreKept == ~overRestore
=============================================================================
