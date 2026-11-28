----------------------------- MODULE Pets -----------------------------
(***************************************************************************)
(* Pets as things you own and move (docs/PETS.md).                         *)
(*                                                                         *)
(* One owner, a few beaches, a few pets. A pet is always in exactly one    *)
(* place: on one beach (beach_pets) or in the owner's bag (pet_bag). The   *)
(* owner puts a pet in the bag (Stow), puts a pet from the bag on a beach  *)
(* (Place), or puts a shop pet on a beach (ShopPlace, which spends the     *)
(* pet-<species> item). Moving a pet to another beach is Stow then Place.  *)
(* Two devices can send requests at once, so two Place requests can race. *)
(*                                                                         *)
(* Fixed = FALSE: Place reads the bag and the beach, inserts the beach_pets *)
(* row (ON CONFLICT DO NOTHING), then deletes the bag row: three steps.    *)
(* Fixed = TRUE: Place is one transaction holding the player lock and the  *)
(* beach lock (server/src/pets.ts, placePet).                              *)
(*                                                                         *)
(* Pet Builder (docs/PET_BUILDER.md): each pet row carries its look (the   *)
(* appearance column), copied from beach_pets to pet_bag on Stow and back  *)
(* on Place. A look is checked against the pet's species, so it is modelled *)
(* as <<pet, choice>>: made for that pet. CustomiseBag is one UPDATE keyed  *)
(* by the bag row. CustomiseBeach reads the pet on the beach (its species), *)
(* then updates whatever pet is there. Fixed = FALSE: two statements, so a *)
(* Stow and a Place in between put the look made for one pet on another.   *)
(* Fixed = TRUE: one transaction under the beach lock                      *)
(* (server/src/animals.ts, updateBeachPetAppearance).                      *)
(***************************************************************************)
EXTENDS Integers, FiniteSets

CONSTANTS
    Beaches,        \* the owner's beaches
    Pets,           \* pets the owner has adopted (start in the bag)
    Tokens0,        \* shop pet items in the bag at the start
    Requests,       \* concurrent Place requests (two devices)
    Customisers,    \* concurrent Pet Builder saves on a beach
    Choices,        \* looks a player can pick (0 = Classic)
    Fixed

None == "none"

VARIABLES
    onBeach,        \* [Beaches -> Pets \cup {None}]: beach_pets (one per beach: the primary key)
    bag,            \* SUBSET Pets: pet_bag rows
    tokens,         \* pet-<species> shop items in the bag
    shopPets,       \* how many pets were made from shop items (ghost: fresh ids)
    pc,             \* [Requests -> [st: {"idle","checked","inserted"}, pet, beach]]
    lost,           \* ghost: pets deleted from the bag whose insert did nothing
    beachLook,      \* [Beaches -> Looks \cup {NoLook}]: beach_pets.appearance
    bagLook,        \* [Pets -> Looks]: pet_bag.appearance (Classic while the pet has no bag row)
    chosen,         \* ghost: [Pets -> Choices], the look the owner last saved for each pet
    cpc             \* [Customisers -> [st: {"idle","read"}, pet, beach, choice]]

vars == <<onBeach, bag, tokens, shopPets, pc, lost, beachLook, bagLook, chosen, cpc>>
moveVars == <<beachLook, bagLook, chosen, cpc>>

Looks == Pets \X Choices
Classic(p) == <<p, 0>>
NoLook == <<None, 0>>    \* no beach_pets row
CIdle == [st |-> "idle", pet |-> None, beach |-> None, choice |-> 0]

Idle == [st |-> "idle", pet |-> None, beach |-> None]

TypeOK ==
    /\ onBeach \in [Beaches -> Pets \cup {None} \cup {"shop"}]
    /\ bag \subseteq Pets
    /\ tokens \in 0..Tokens0
    /\ lost \subseteq Pets
    /\ beachLook \in [Beaches -> Looks \cup {NoLook}]
    /\ bagLook \in [Pets -> Looks]
    /\ chosen \in [Pets -> Choices]

Init ==
    /\ onBeach = [b \in Beaches |-> None]
    /\ bag = Pets
    /\ tokens = Tokens0
    /\ shopPets = 0
    /\ pc = [r \in Requests |-> Idle]
    /\ lost = {}
    /\ beachLook = [b \in Beaches |-> NoLook]
    /\ bagLook = [p \in Pets |-> Classic(p)]
    /\ chosen = [p \in Pets |-> 0]
    /\ cpc = [c \in Customisers |-> CIdle]

Empty(b) == onBeach[b] = None

(* POST /pet/stow: one transaction under the beach lock. *)
Stow(b) ==
    /\ onBeach[b] \in Pets
    /\ bag' = bag \cup {onBeach[b]}
    /\ onBeach' = [onBeach EXCEPT ![b] = None]
    /\ bagLook' = [bagLook EXCEPT ![onBeach[b]] = beachLook[b]]
    /\ beachLook' = [beachLook EXCEPT ![b] = NoLook]
    /\ UNCHANGED <<tokens, shopPets, pc, lost, chosen, cpc>>

(* POST /pet/place {petId}: check, insert, delete from the bag. *)
PlaceCheck(r, p, b) ==
    /\ pc[r].st = "idle" /\ p \in bag /\ Empty(b)
    /\ IF Fixed
         THEN /\ onBeach' = [onBeach EXCEPT ![b] = p]
              /\ beachLook' = [beachLook EXCEPT ![b] = bagLook[p]]
              /\ bag' = bag \ {p}
              /\ bagLook' = [bagLook EXCEPT ![p] = Classic(p)]   \* the bag row is deleted
              /\ UNCHANGED <<pc, lost>>
         ELSE /\ pc' = [pc EXCEPT ![r] = [st |-> "checked", pet |-> p, beach |-> b]]
              /\ UNCHANGED <<onBeach, bag, lost, beachLook, bagLook>>
    /\ UNCHANGED <<tokens, shopPets, chosen, cpc>>

PlaceInsert(r) ==
    /\ pc[r].st = "checked"
    /\ LET b == pc[r].beach p == pc[r].pet IN
       IF Empty(b)                                                  \* ON CONFLICT DO NOTHING
         THEN /\ onBeach' = [onBeach EXCEPT ![b] = p]
              /\ beachLook' = [beachLook EXCEPT ![b] = bagLook[p]]
         ELSE UNCHANGED <<onBeach, beachLook>>
    /\ pc' = [pc EXCEPT ![r].st = "inserted"]
    /\ UNCHANGED <<bag, tokens, shopPets, lost, bagLook, chosen, cpc>>

PlaceDelete(r) ==
    /\ pc[r].st = "inserted"
    /\ LET b == pc[r].beach p == pc[r].pet IN
       /\ bag' = bag \ {p}
       /\ bagLook' = [bagLook EXCEPT ![p] = Classic(p)]   \* the bag row is deleted
       /\ lost' = IF onBeach[b] # p /\ \A c \in Beaches : onBeach[c] # p THEN lost \cup {p} ELSE lost
    /\ pc' = [pc EXCEPT ![r] = Idle]
    /\ UNCHANGED <<onBeach, tokens, shopPets, beachLook, chosen, cpc>>

(* POST /pet/adopt {mode: shop}: one transaction under the beach lock. *)
ShopPlace(b) ==
    /\ tokens > 0 /\ Empty(b)
    /\ tokens' = tokens - 1
    /\ onBeach' = [onBeach EXCEPT ![b] = "shop"]
    /\ shopPets' = shopPets + 1
    /\ UNCHANGED <<bag, pc, lost, moveVars>>

(* PATCH /pet/appearance {petId}: one UPDATE of the caller's bag row.     *)
CustomiseBag(p, n) ==
    /\ p \in bag
    /\ bagLook' = [bagLook EXCEPT ![p] = <<p, n>>]
    /\ chosen' = [chosen EXCEPT ![p] = n]
    /\ UNCHANGED <<onBeach, bag, tokens, shopPets, pc, lost, beachLook, cpc>>

(* PATCH /pet/appearance {beachId}: read the pet (its species), then      *)
(* update the beach's pet row.                                             *)
CustomiseRead(c, b, n) ==
    /\ cpc[c].st = "idle" /\ onBeach[b] \in Pets
    /\ IF Fixed
         THEN /\ beachLook' = [beachLook EXCEPT ![b] = <<onBeach[b], n>>]
              /\ chosen' = [chosen EXCEPT ![onBeach[b]] = n]
              /\ UNCHANGED cpc
         ELSE /\ cpc' = [cpc EXCEPT ![c] = [st |-> "read", pet |-> onBeach[b], beach |-> b, choice |-> n]]
              /\ UNCHANGED <<beachLook, chosen>>
    /\ UNCHANGED <<onBeach, bag, tokens, shopPets, pc, lost, bagLook>>

CustomiseWrite(c) ==
    /\ cpc[c].st = "read"
    /\ LET b == cpc[c].beach p == cpc[c].pet n == cpc[c].choice IN
       IF onBeach[b] \in Pets                     \* UPDATE ... WHERE beach_id = b
         THEN /\ beachLook' = [beachLook EXCEPT ![b] = <<p, n>>]
              /\ chosen' = IF onBeach[b] = p THEN [chosen EXCEPT ![p] = n] ELSE chosen
         ELSE UNCHANGED <<beachLook, chosen>>
    /\ cpc' = [cpc EXCEPT ![c] = CIdle]
    /\ UNCHANGED <<onBeach, bag, tokens, shopPets, pc, lost, bagLook>>

Next ==
    \/ \E b \in Beaches : Stow(b) \/ ShopPlace(b)
    \/ \E r \in Requests, p \in Pets, b \in Beaches : PlaceCheck(r, p, b)
    \/ \E r \in Requests : PlaceInsert(r) \/ PlaceDelete(r)
    \/ \E p \in Pets, n \in Choices : CustomiseBag(p, n)
    \/ \E c \in Customisers, b \in Beaches, n \in Choices : CustomiseRead(c, b, n)
    \/ \E c \in Customisers : CustomiseWrite(c)

Spec == Init /\ [][Next]_vars

-----------------------------------------------------------------------------
(* Invariants *)

PlacesOf(p) == {b \in Beaches : onBeach[b] = p}
InFlight(p) == {r \in Requests : pc[r].pet = p /\ pc[r].st # "idle"}

\* A pet is never on two beaches at once.
NeverTwice == \A p \in Pets : Cardinality(PlacesOf(p)) <= 1

\* A pet is never lost: it's on a beach, in the bag, or a Place is still under way.
NeverLost == \A p \in Pets : Cardinality(PlacesOf(p)) + (IF p \in bag THEN 1 ELSE 0) >= 1
                                \/ InFlight(p) # {}

\* No pet ends up both in the bag and on a beach once requests are done.
OnePlace == (\A r \in Requests : pc[r].st = "idle") =>
              \A p \in Pets : Cardinality(PlacesOf(p)) + (IF p \in bag THEN 1 ELSE 0) = 1

\* A shop pet item becomes exactly one pet.
TokensConserved == tokens + shopPets = Tokens0
                   /\ shopPets >= Cardinality({b \in Beaches : onBeach[b] = "shop"})

\* A pet only ever wears a look made for it (checked against its own species).
LookFits == /\ \A b \in Beaches : onBeach[b] \in Pets => beachLook[b][1] = onBeach[b]
            /\ \A p \in bag : bagLook[p][1] = p

\* The look the owner saved stays with the pet through Stow and Place.
LookKept == (\A r \in Requests : pc[r].st = "idle") =>
              /\ \A b \in Beaches : onBeach[b] \in Pets => beachLook[b] = <<onBeach[b], chosen[onBeach[b]]>>
              /\ \A p \in bag : bagLook[p] = <<p, chosen[p]>>

Invariants == NeverTwice /\ NeverLost /\ OnePlace /\ TokensConserved /\ LookFits /\ LookKept
=============================================================================
