-------------------------- MODULE RefundSaga --------------------------
(***************************************************************************)
(* Refund clawback as a saga (Firestore migration plan S5.2/S6, #330).    *)
(* One purchase, two clawback components owed by the same buyer: "pack"  *)
(* (the bucks/items granted) and "promo" (the bonus reversal). The       *)
(* refund event can be delivered more than once, can arrive BEFORE the   *)
(* purchase grant lands, and the buyer can merge accounts mid-refund.    *)
(* The buyer can try to spend/gift/trade the value at any moment.        *)
(*                                                                         *)
(* Fixed = TRUE (S5.2): tombstone + component-keyed obligations          *)
(* (refund, beneficiary, component, source line) created idempotently;   *)
(* holds land with the tombstone and every gift/trade/spend checks       *)
(* them; obligations follow the buyer through a merge; each component    *)
(* applies exactly once; done means every component applied.             *)
(*                                                                         *)
(* Fixed = FALSE (naive): a single per-user clawback marker suppresses   *)
(* the second component; redelivery re-creates an applied obligation     *)
(* (no component dedupe) so one component claws twice; the hold is a UI  *)
(* warning only, so held value stays spendable; obligations strand on    *)
(* the absorbed account when the buyer merges.                           *)
(*                                                                         *)
(* NOT YET MODELED (plan S6 names): TombstoneWins as an atomicity       *)
(* claim (tombstone-before-grant is modeled, the grant-vs-tombstone     *)
(* race inside one transaction is not), ValueConserved (amounts, debt   *)
(* overflow, partial balances -- components are abstract), the fast     *)
(* path as a degenerate schedule of this saga, and crash DURING Apply   *)
(* (Apply is atomic here). This model alone does not discharge the      *)
(* Stage 2 gate for refunds.                                            *)
(*                                                                      *)
(* Liveness (Fixed, FairSpec): a tombstoned refund eventually completes. *)
(* Assumptions: at most 2 worker crashes, at most 3 deliveries; resume/  *)
(* apply/finish weakly fair.                                             *)
(***************************************************************************)
EXTENDS Integers, FiniteSets
CONSTANTS Fixed
Components == {"pack", "promo"}
VARIABLES
    purchase,     \* none | granted
    tombstone,    \* refund recorded (may precede the grant)
    deliveries,   \* refund event deliveries seen
    oblig,        \* [Components -> none | pending | applied]
    applied,      \* [Components -> times clawed]
    userMarker,   \* naive per-user clawback marker
    held,         \* [Components -> BOOLEAN] spend holds
    spentHeld,    \* ghost: held value was spent/gifted/traded
    merged,       \* buyer merged into a survivor mid-refund
    refundDone, workerUp, crashes
vars == <<purchase, tombstone, deliveries, oblig, applied, userMarker,
          held, spentHeld, merged, refundDone, workerUp, crashes>>
Init ==
    /\ purchase = "none" /\ tombstone = FALSE /\ deliveries = 0
    /\ oblig = [c \in Components |-> "none"]
    /\ applied = [c \in Components |-> 0]
    /\ userMarker = FALSE
    /\ held = [c \in Components |-> FALSE]
    /\ spentHeld = FALSE /\ merged = FALSE /\ refundDone = FALSE
    /\ workerUp = TRUE /\ crashes = 0
GrantPurchase ==
    /\ purchase = "none"
    /\ purchase' = "granted"
    /\ IF tombstone /\ Fixed
         THEN held' = [c \in Components |-> oblig[c] = "pending"]
              \* refund arrived first: value born held -- but only for
              \* components not yet applied; if the saga already finished
              \* before the grant landed, nothing is held (a blanket TRUE
              \* here stranded the hold forever: Apply can never re-run)
         ELSE UNCHANGED held  \* naive: granted spendable despite tombstone
    /\ UNCHANGED <<tombstone, deliveries, oblig, applied, userMarker, spentHeld, merged, refundDone, crashes, workerUp>>

DeliverRefund ==
    /\ deliveries < 3
    /\ deliveries' = deliveries + 1 /\ tombstone' = TRUE
    /\ IF Fixed
         THEN /\ oblig' = [c \in Components |-> IF oblig[c] = "applied" THEN "applied" ELSE "pending"]
              /\ held' = [c \in Components |-> oblig[c] # "applied"]
              \* redelivery re-holds only unapplied components; re-holding
              \* an applied one would strand it (Apply cannot re-run)
         ELSE /\ oblig' = [c \in Components |->
                  IF deliveries = 0 THEN "pending"
                  ELSE IF oblig[c] = "applied" THEN "pending" ELSE oblig[c]]
              /\ UNCHANGED held
    /\ UNCHANGED <<purchase, applied, userMarker, spentHeld, merged, refundDone, crashes, workerUp>>

Spend(c) ==
    /\ purchase = "granted"
    /\ Fixed => ~held[c]  \* fixed: every spend path checks the hold
    /\ spentHeld' = (spentHeld \/ (tombstone /\ oblig[c] # "applied"))
    /\ UNCHANGED <<purchase, tombstone, deliveries, oblig, applied, userMarker, held, merged, refundDone, crashes, workerUp>>

Gift(c) ==
    /\ purchase = "granted"
    /\ Fixed => ~held[c]  \* fixed: every spend path checks the hold
    /\ spentHeld' = (spentHeld \/ (tombstone /\ oblig[c] # "applied"))
    /\ UNCHANGED <<purchase, tombstone, deliveries, oblig, applied, userMarker, held, merged, refundDone, crashes, workerUp>>

Trade(c) ==
    /\ purchase = "granted"
    /\ Fixed => ~held[c]  \* fixed: every spend path checks the hold
    /\ spentHeld' = (spentHeld \/ (tombstone /\ oblig[c] # "applied"))
    /\ UNCHANGED <<purchase, tombstone, deliveries, oblig, applied, userMarker, held, merged, refundDone, crashes, workerUp>>

Apply(c) ==
    /\ oblig[c] = "pending" /\ workerUp
    /\ Fixed \/ ~merged  \* naive: obligation stranded on absorbed account after merge
    /\ Fixed \/ ~userMarker \/ applied[c] > 0
       \* naive per-user marker: once any component applied, the OTHER
       \* component is suppressed (redelivery of the same one is not)
    /\ oblig' = [oblig EXCEPT ![c] = "applied"]
    /\ applied' = [applied EXCEPT ![c] = applied[c] + 1]
    /\ userMarker' = TRUE
    /\ held' = [held EXCEPT ![c] = FALSE]
    /\ UNCHANGED <<purchase, tombstone, deliveries, spentHeld, merged, refundDone, crashes, workerUp>>

MergeBuyer ==
    /\ ~merged /\ merged' = TRUE
       \* fixed: obligations/holds follow to the survivor (Apply still
       \* enabled); naive: they stay on the deleted absorbed account
    /\ UNCHANGED <<purchase, tombstone, deliveries, oblig, applied, userMarker, held, spentHeld, refundDone, crashes, workerUp>>

Crash ==
    /\ workerUp /\ crashes < 2
    /\ workerUp' = FALSE
    /\ crashes' = crashes + 1
    /\ UNCHANGED <<purchase, tombstone, deliveries, oblig, applied, userMarker, held, spentHeld, merged, refundDone>>

Resume ==
    /\ ~workerUp /\ workerUp' = TRUE
    /\ UNCHANGED <<purchase, tombstone, deliveries, oblig, applied, userMarker, held, spentHeld, merged, refundDone, crashes>>

FinishRefund ==
    /\ tombstone /\ workerUp /\ ~refundDone
    /\ IF Fixed THEN \A c \in Components : oblig[c] = "applied"
                 ELSE userMarker \/ merged  \* naive: marker (or merge) looks like done
    /\ refundDone' = TRUE
    /\ UNCHANGED <<purchase, tombstone, deliveries, oblig, applied, userMarker, held, spentHeld, merged, crashes, workerUp>>


Next ==
    \/ GrantPurchase \/ DeliverRefund \/ MergeBuyer
    \/ Crash \/ Resume \/ FinishRefund
    \/ \E c \in Components : Spend(c) \/ Gift(c) \/ Trade(c) \/ Apply(c)
Spec == Init /\ [][Next]_vars
FairSpec == Spec
    /\ WF_vars(Resume)
    /\ WF_vars(\E c \in Components : Apply(c))
    /\ WF_vars(FinishRefund)
Bound == \A c \in Components : applied[c] <= 2
-----------------------------------------------------------------------------
TypeOK ==
    /\ purchase \in {"none","granted"} /\ tombstone \in BOOLEAN
    /\ deliveries \in Nat /\ crashes \in Nat
    /\ oblig \in [Components -> {"none","pending","applied"}]
    /\ applied \in [Components -> Nat]
    /\ held \in [Components -> BOOLEAN]
    /\ userMarker \in BOOLEAN /\ spentHeld \in BOOLEAN
    /\ merged \in BOOLEAN /\ refundDone \in BOOLEAN
    /\ workerUp \in BOOLEAN
\* Done means EVERY component was clawed -- pack and promo alike.
AllComponentsClawed ==
    refundDone => \A c \in Components : applied[c] >= 1
\* Each component claws at most once, however often the refund event
\* is redelivered.
ExactlyOncePerComponent == \A c \in Components : applied[c] <= 1
\* Value under a refund hold cannot be spent, gifted, or traded --
\* a UI warning is not a hold.
NoSpendOfHeldValue == ~spentHeld
\* Once the refund is done and the purchase has landed, no hold may
\* remain: a stranded hold blocks spend/gift/trade forever with no
\* action able to clear it. (Fixed-only invariant: the naive form
\* never sets holds at all, so it cannot break this -- its failure is
\* NoSpendOfHeldValue. Listed only in RefundSagaFixed.cfg, like
\* EffectOutbox's LossPolicyOneAttempt.)
NoStrandedHold ==
    (refundDone /\ purchase = "granted") => \A c \in Components : ~held[c]
EventuallyDone == tombstone ~> refundDone
=============================================================================
