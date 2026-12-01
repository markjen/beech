----------------------------- MODULE DigFinds -----------------------------
(***************************************************************************)
(* Buried finds (POST /dig-finds, server/src/digFinds.ts,                  *)
(* docs/STATE_MACHINES.md).                                                *)
(*                                                                         *)
(* Digging fills a meter: each qualifying stroke banks the metres it dug  *)
(* (the sim's dig rate, from the stroke's travel and duration), and every *)
(* Threshold metres banked grants one find, drawn from this week's        *)
(* vending set at the vending odds. No chance roll, no cooldown, no      *)
(* daily cap — real time is the throttle: a bank is capped by the seconds *)
(* since the player's last bank × the held rate, so a scripted client    *)
(* firing as fast as it likes banks almost nothing. The spec doesn't     *)
(* model that cap: it only restricts the banked amount, which Bank       *)
(* already leaves as an arbitrary input d. One player digs on two        *)
(* devices at once (Requests); each request banks its dug amount (Bank),  *)
(* then claims a threshold (Claim): the claim is one UPDATE ... WHERE     *)
(* meter >= Threshold that subtracts the threshold, logs the pull and     *)
(* grants the item, so a racing second claim finds the meter short.       *)
(*                                                                         *)
(* Fixed = FALSE: the claim trusts the bank-time meter and grants without  *)
(* re-checking it, so two requests that both banked past the threshold    *)
(* each grant a find. Fixed = TRUE (the code): the claim re-checks        *)
(* meter >= Threshold with the meter as it stands, and subtracts it.      *)
(* Banked metres are bounded by MaxTotal, so the model stays finite; a    *)
(* request that starts once the meter is full stutters, like the old      *)
(* model's roll at the cap.                                               *)
(***************************************************************************)
EXTENDS Integers, FiniteSets

CONSTANTS Requests, Threshold, MaxDug, MaxTotal, Fixed

VARIABLES
    meter,      \* dig_state.meter_m, in whole metres
    totalDug,   \* ghost: all metres banked, ever
    granted,    \* ghost: finds granted
    pc,         \* [Requests -> "idle" | "banked"]
    dug,        \* [Requests -> Nat]: the metres this request banked
    earned      \* [Requests -> BOOLEAN]: this request's claim granted a find

vars == <<meter, totalDug, granted, pc, dug, earned>>

Init ==
    /\ meter = 0 /\ totalDug = 0 /\ granted = 0
    /\ pc = [r \in Requests |-> "idle"]
    /\ dug = [r \in Requests |-> 0]
    /\ earned = [r \in Requests |-> FALSE]

(* the request starts: it banks the metres it dug *)
Bank(r) ==
    /\ pc[r] = "idle"
    /\ IF totalDug >= MaxTotal
         THEN UNCHANGED <<pc, dug, meter, totalDug>>       \* nothing left to bank
         ELSE /\ \E d \in 1..MaxDug :
                   /\ totalDug + d <= MaxTotal
                   /\ dug' = [dug EXCEPT ![r] = d]
                   /\ meter' = meter + d
                   /\ totalDug' = totalDug + d
              /\ pc' = [pc EXCEPT ![r] = "banked"]
    /\ UNCHANGED <<granted, earned>>

(* the claim: one threshold, if the meter covers it *)
Claim(r) ==
    /\ pc[r] = "banked"
    /\ pc' = [pc EXCEPT ![r] = "idle"]
    /\ IF meter >= Threshold
         THEN /\ granted' = granted + 1
              /\ earned' = [earned EXCEPT ![r] = TRUE]
              /\ IF Fixed THEN meter' = meter - Threshold ELSE UNCHANGED meter
         ELSE /\ UNCHANGED <<meter, granted>>
              /\ earned' = [earned EXCEPT ![r] = FALSE]
    /\ UNCHANGED <<totalDug, dug>>

Next == \E r \in Requests : Bank(r) \/ Claim(r)

Spec == Init /\ [][Next]_vars

-----------------------------------------------------------------------------
TypeOK == meter \in 0..MaxTotal /\ granted \in 0..totalDug /\ totalDug \in 0..MaxTotal

\* Every Threshold metres banked grants at most one find.
GrantedBounded == granted <= totalDug \div Threshold

\* The meter holds the banked metres minus the thresholds claimed.
MeterCounted == meter = totalDug - granted * Threshold
=============================================================================
