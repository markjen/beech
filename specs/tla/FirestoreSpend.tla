-------------------------- MODULE FirestoreSpend --------------------------
(***************************************************************************)
(* Example money transaction on the Firestore primitives (FirestoreTx):   *)
(* spend 1 credit, writing balance + ledger entry + receipt. Two         *)
(* clients race for a balance of 1; either may abort on contention,      *)
(* retry its callback, or lose the commit acknowledgement and retry      *)
(* the whole request. Pause points are the phase boundaries: after       *)
(* reads ("read"), before commit ("computed"), after commit before      *)
(* ack ("unknown"). Other clients act freely in every gap.               *)
(*                                                                         *)
(* Fixed = FALSE: naive port -- balance checked from the callback's      *)
(* read, then decremented with no read-set validation and no receipt.    *)
(* Both clients can pass the check against the same credit, and a        *)
(* lost-ack retry spends again.                                          *)
(*                                                                         *)
(* Fixed = TRUE: balance doc and deterministic receipt doc are read      *)
(* inside the transaction; commit aborts if the balance version          *)
(* changed since the read; receipt + ledger entry (deterministic ID     *)
(* per request) + new balance commit atomically; a retry that finds      *)
(* the receipt acknowledges without spending again.                      *)
(***************************************************************************)
EXTENDS Integers, FiniteSets

CONSTANTS Clients, Fixed

InitBal == 1

VARIABLES
    bal,       \* users.credit_cents (1 credit here)
    ver,       \* balance document version
    receipts,  \* deterministic receipt IDs committed (Fixed only)
    ledger,    \* number of ledger entries written
    topups,    \* pack purchases credited (at most one, to keep it tiny)
    pc,        \* [Clients -> phase]
    readBal,   \* [Clients -> Int]: balance the callback read
    readVer,   \* [Clients -> Nat]: version the callback read
    attempts,  \* [Clients -> Nat]
    \* ghosts
    applies    \* [Clients -> Nat]: times this request debited the balance

vars == <<bal, ver, receipts, ledger, topups, pc, readBal, readVer, attempts, applies>>

Init ==
    /\ bal = InitBal /\ ver = 0 /\ receipts = {} /\ ledger = 0 /\ topups = 0
    /\ pc = [c \in Clients |-> "idle"]
    /\ readBal = [c \in Clients |-> 0]
    /\ readVer = [c \in Clients |-> 0]
    /\ attempts = [c \in Clients |-> 0]
    /\ applies = [c \in Clients |-> 0]

(* Callback starts / retries: reads balance (and, Fixed, the receipt)
   inside the transaction. *)
Begin(c) ==
    /\ pc[c] \in {"idle", "aborted", "unknown"}
    /\ attempts' = [attempts EXCEPT ![c] = @ + 1]
    /\ IF Fixed /\ c \in receipts
         THEN /\ pc' = [pc EXCEPT ![c] = "done"]
              /\ UNCHANGED <<readBal, readVer>>
         ELSE /\ pc' = [pc EXCEPT ![c] = "read"]
              /\ readBal' = [readBal EXCEPT ![c] = bal]
              /\ readVer' = [readVer EXCEPT ![c] = ver]
    /\ UNCHANGED <<bal, ver, receipts, ledger, topups, applies>>

(* Callback computes the spend from its read; refusal is decided here
   only when the read itself shows insufficient balance. *)
Callback(c) ==
    /\ pc[c] = "read"
    /\ pc' = [pc EXCEPT ![c] = IF readBal[c] >= 1 THEN "computed" ELSE "refused"]
    /\ UNCHANGED <<bal, ver, receipts, ledger, topups, readBal, readVer, attempts, applies>>

(* Commit: Fixed aborts on a changed read set; otherwise balance, ledger
   entry and receipt land atomically. Naive debits on the stale check.
   Either way the ack may be lost. *)
Commit(c, ackLost) ==
    /\ pc[c] = "computed"
    /\ IF Fixed /\ ver # readVer[c]
         THEN /\ pc' = [pc EXCEPT ![c] = "aborted"]
              /\ UNCHANGED <<bal, ver, receipts, ledger, topups, applies>>
         ELSE /\ bal' = bal - 1
              /\ ver' = ver + 1
              /\ ledger' = ledger + 1
              /\ receipts' = IF Fixed THEN receipts \cup {c} ELSE receipts
              /\ applies' = [applies EXCEPT ![c] = @ + 1]
              /\ pc' = [pc EXCEPT ![c] = IF ackLost THEN "unknown" ELSE "done"]
    /\ UNCHANGED <<topups, readBal, readVer, attempts>>

(* A pack purchase credits 1: another writer of the balance document.
   This is what makes a lost-ack retry dangerous in the naive form --
   the balance it re-reads is no longer 0. *)
TopUp ==
    /\ topups < 1
    /\ topups' = topups + 1
    /\ bal' = bal + 1
    /\ ver' = ver + 1
    /\ UNCHANGED <<receipts, ledger, pc, readBal, readVer, attempts, applies>>

Next ==
    \/ TopUp
    \/ \E c \in Clients : Begin(c) \/ Callback(c)
    \/ \E c \in Clients, ackLost \in BOOLEAN : Commit(c, ackLost)

Spec == Init /\ [][Next]_vars

Bound == \A c \in Clients : attempts[c] <= 3

-----------------------------------------------------------------------------
TypeOK ==
    /\ ver \in Nat /\ ledger \in Nat /\ topups \in 0..1
    /\ receipts \subseteq Clients
    /\ \A c \in Clients : pc[c] \in {"idle", "read", "computed", "aborted", "unknown", "done", "refused"}

\* The balance never goes negative: two spends cannot both take the
\* last credit.
NoNegative == bal >= 0

\* One logical spend debits at most once, lost ack or not.
NoDoubleSpend == \A c \in Clients : applies[c] <= 1

\* Balance and ledger agree: every debit has exactly one ledger entry.
LedgerMatches == bal = InitBal + topups - ledger

\* Every ledger entry is backed by exactly one receipt (deterministic
\* ID), so reconciliation can pair them one-to-one.
ReceiptPerEntry == ledger = Cardinality(receipts)
=============================================================================
