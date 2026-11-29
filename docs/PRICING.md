# Pricing plan

beech is free to play, forever: digging, the waves, the real tides and sun,
rocks, driftwood, shells, sea glass, flags, neighbors, the shore and the
claw machine. The shop sells **space** (more beaches) and **centrepieces**
(things that make a beach yours). Everything is a one-off purchase that's
yours on every device. There are no subscriptions, no timers to pay past, no
ads and no paid random draws.

## Beech bucks (2026-11-26)

Everything below is now sold for **beech bucks** at **10¢ a buck**, the same
prices rounded to the buck ($2.99 → 30). Real money only buys beech-buck
packs: 10 for $0.99, 33 for $2.99, 60 for $4.99, 130 for $9.99, 280 for
$19.99 (`bucks_10` … `bucks_200` in `server/src/products.ts`) — the bigger
packs carry a bonus (+10% / +20% / +30% / +40%), so the price per buck falls
as the pack grows. Anything in the
bag can be traded back in at what it cost, so trying things is free. This
replaces "no in-app currency" (owner decision); the design, the trade-in
rules and the store tasks are in [BEECH_BUCKS.md](BEECH_BUCKS.md). The table
below keeps the US prices the old app versions still sell at, and the
reasoning for each price.

## Paid extra tries on the machines (2026-11-26)

When the free go is gone, one more try costs beech bucks: an extra ball
from the vending machine is **10 beech bucks**, an extra go on the claw
machine is **10**. Both prices sit above the expected value of one try —
so a try can never be farmed for trade-ins: the price is above what a try
is worth on average, so buying tries to trade the prizes back in loses
beech bucks. (Mark's call, Nov 26, 2026: 10 on both, a thinner edge on the
vending machine than the 1.5× EV the code first proposed.) A won item is
valued at its trade-in value (`RARITY_BUCKS` in `server/src/bucks.ts`), except the
vending machine's unique item — a one-of-a-kind item with no trade-in
value — where the EV assumes 40, one step above legendary's 30. The
derivation lives in `server/src/paidPulls.ts` and is covered by tests, so
the numbers below can't drift from the code.

| Machine | Expected value of one try | Price | House edge |
|---|---|---|---|
| Vending machine | **8.5** — 60% common (5) + 25% uncommon (10) + 12% rare (15) + 3% unique (40) | **10** | ~18% |
| Claw machine | **5.84** — 70% common × 80% held (5) + 25% rare × 65% held (15) + 5% legendary × 40% held (30); about 1 go in 4 comes up empty | **10** | ~71% |

A paid try is exactly one draw, same as a free one: the vending ball never
slips, the claw can still drop the ball (the go is spent), and a paid try
never takes a starter gift and never touches the free go — the free cadence
and the first-go gifts are for free play. The price is deducted server-side
in one statement with the grant (`claimPaidPull` in
`server/src/paidPulls.ts`); a player without enough beech bucks gets a 402
and nothing is deducted or granted. The odds are shown in the machine and
in the guide before the player buys.

## Paid random items: the country check (2026-11-29)

A paid try is a paid random item (a loot box): the player pays — in beech
bucks, which are bought with real money — for a random prize. The stores
treat that as a purchase, not as free play, and one country bans it
outright. Researched 2026-11-29; this is a summary, not legal advice.

### What the stores require

- **Apple, App Store Review Guidelines §3.1.1** (in force since Dec 2017,
  unchanged since): "Apps offering 'loot boxes' or other mechanisms that
  provide randomized virtual items for purchase must disclose the odds of
  receiving each type of item to customers prior to purchase."
  (https://developer.apple.com/app-store/review/guidelines/). Apple bans
  paid random items nowhere itself — guideline §5.2 puts local-law
  compliance on the developer: "it is your responsibility to understand
  and make sure your app conforms with all local laws."
- **Google Play, Payments policy** (since May 2019, wording unchanged):
  apps "offering mechanisms to receive randomized virtual items from a
  purchase including, but not limited to, 'loot boxes' must clearly
  disclose the odds of receiving those items in advance of, and in close
  and timely proximity to, that purchase."
  (https://support.google.com/googleplay/android-developer/answer/9858738).
  Google's "close and timely proximity" is stricter than Apple's: the odds
  belong on the machine, next to the price — not only behind a link to the
  guide. That is why the claw and vending machines now print the odds
  (`src/ui/pullOdds.ts`, from the server's published pool odds) under the
  paid button. Google does not geo-block loot boxes itself either.

### Where paid random items are restricted

- **Belgium — banned, and blocked here.** The Gaming Commission's April
  2018 report held paid loot boxes to be games of chance under the
  Gambling Act of 7 May 1999 (Belgian law does not require the prize to
  have real-world value), so selling them is unlicensed gambling, a
  criminal offence. On 16 January 2025 the Enterprise Court of Antwerp
  (*LS v Apple*) confirmed it, holding paid loot boxes in a mobile game
  illegal games of chance. Enforcement against small developers is rare —
  the Commission itself has said the ban is hard to enforce — but the
  legal position is stronger now than in 2018, not weaker.
- **The Netherlands — not blocked.** The Kansspelautoriteit fined EA in
  2019–2020 for FIFA packs, but on 9 March 2022 the Council of State
  (the highest administrative court) overturned the fine: loot boxes that
  are part of a larger skill-based game are not a standalone game of
  chance and generally need no licence. That is Beech's design, and the
  prizes are non-transferable — nothing can be traded or cashed out —
  which was the regulator's own test. Revisit if trading or cash-out is
  ever added.
- **Elsewhere — disclosure or ratings, not blocks.** China (odds
  disclosure since 2017) and South Korea (statutory odds disclosure since
  22 March 2024, actively enforced) require the odds, which the machines
  now show. Australia rates games with paid random items M (not
  recommended under 15) since 22 September 2024. PEGI gives new games
  with paid random items a minimum PEGI 16 from June 2026, and the UK
  Advertising Standards Authority requires store listings to disclose
  loot-box presence (enforcement notice 26 February 2026, monitoring from
  26 May 2026). Brazil's Law 15.211/2025, in force 17 March 2026, bans
  loot boxes in games aimed at or likely accessed by under-18s — Beech
  has no reliable age signal, so this is an open question for the owner
  (see below), not a block today.
- **Watch, don't comply yet:** the European Commission proposed the
  Digital Fairness Act on 11 November 2026, which would ban paid loot
  boxes for under-18s EU-wide and require an off-switch. It is a proposal
  only; rules would apply roughly a year after entry into force
  (realistically 2028–2029).

### The rule as built

- **Blocked: `BE` only** (`PAID_RANDOM_BLOCKED_COUNTRIES` in
  `server/src/paidRandomCountries.ts`). The server refuses a paid try
  that declares a blocked country with a 403, before anything is drawn or
  charged — no bucks move, no prize is granted, no pull is logged — and
  `GET /pulls?country=BE` offers no paid try, so the machines hide the
  button and say paid tries aren't available in your country. Free pulls
  are unaffected everywhere: the ban is on *paid* random items.
- **The country signal is the client's locale region**
  (`navigator.language`, `src/net/country.ts`) — the same signal the web
  checkout already sends to Xsolla. The client sends it with `GET /pulls`
  and in the paid-pull body; the server validates it as a two-letter code
  (400 when malformed) and enforces the block server-side, so an old or
  tampered client can't buy past the gate by hiding the button.
- **Known gaps, deliberately left open.** There is no server-verified
  country source today: the server sees only the client's declaration
  (a locale can be spoofed) and the request IP, with no geo-IP lookup.
  A request that declares no country — an old app version, which sends no
  body — is allowed through, so the gate never breaks a working install;
  the day a geo-IP source lands (e.g. a country header from the edge, or
  a MaxMind lookup on `x-forwarded-for`), the unknown case can flip to
  refused. Two harder signals exist for later: Google Play's purchase
  verification returns a `countryCode` for native pack purchases (Apple's
  signed transactions carry none), and the stores' own storefront country
  could be recorded at pack-purchase time. Neither covers web buyers, so
  neither replaces the declared country yet.
- **Open for the owner:** Brazil's under-18 ban needs an age signal Beech
  doesn't have; the store ratings (PEGI 16, Australia M) need declaring
  in the listings, which is a store-listing step, not a code step; and
  the EU Digital Fairness Act proposal is worth re-checking if it becomes
  law.
- **No model change.** The gate is a request-level guard before the claw
  machine is entered — the same class as auth or a 404 for an unknown
  pool, which `specs/tla/Claw.tla` doesn't model either. It adds no
  persisted state and changes no transition: a refused try never draws,
  never charges, and never claims a unique item, so the model's
  invariants (a paid try is charged exactly its price, a unique item is
  never stranded) still hold. The behavior is covered by server tests in
  `server/test/stateMachines/claw.test.ts` instead.

## The price list

Real money buys beech-bucks packs only (`bucks_10` … `bucks_200`,
$0.99–$19.99; the packs are the live price list in
`server/src/products.ts`). The table below is the **retired** per-item
store pricing: the old apps sold these items and beaches one at a time
for real money, and those prices are kept here for the record — and for
the prices old receipts were verified against. Nothing below is for
sale any more; in the shop the same items cost beech bucks instead.

| Product id | What you get | US price | Why this price |
|---|---|---|---|
| `pack_founder` | 2 extra beaches, lighthouse, beach hut, parasol, 2 tiki torches | **$9.99** | The best value (about $15.90 if bought separately) and the one to feature. A launch-era bundle for the most engaged players. |
| `beach_1` | 1 extra beach | **$2.99** | The core purchase. It sits at a common "meaningful but impulse" point, a little above a single centrepiece because a beach is a whole new canvas. |
| `beach_3` | 3 extra beaches | **$6.99** | About $2.33 each (save 22%), for people building their own stretch of shore. |
| `item_lighthouse` | Lighthouse | $2.99 | A legendary centrepiece that shines at night. |
| `item_palmtree` | Palm tree | $2.99 | A legendary centrepiece, the tallest of the new set. |
| `item_lifeguardtower` | Lifeguard tower | $2.99 | A legendary centrepiece. |
| `item_beachhut` | Beach hut | $2.99 | A legendary centrepiece. |
| `item_sandcastle` | Sandcastle | $1.99 | Legendary, but smaller. |
| `item_bonfire` | Bonfire | $1.49 | Rare, with a flame that flickers. |
| `item_hammock` | Hammock | $1.49 | Rare. |
| `item_surfboard` | Surfboard | $1.49 | Rare. |
| `item_tikitorch` | 2 tiki torches | $1.49 | Rare, sold as a pair (they frame a path). |
| `item_parasol` | Parasol | $0.99 | Rare, and the entry point. |
| `item_towel` | Beach towel | $0.99 | Rare. |
| `item_deckchair` | Deckchair | $0.99 | Rare. Also everyone's second claw-machine gift, a taste of the shop. |
| `pet_crab` … `pet_dolphin` | A pet: crab 20, sandpiper 28, octopus 40, seal 48, turtle 60, dolphin 80 bucks | beech bucks only (the crab was $1.99 in old apps) | Befriending one in snacks costs a quarter; bigger, rarer animals that do more cost more. No store items: [PETS.md](PETS.md). |

What you buy counts toward "N of M left": you can put down as many of an
item as you own, across all your beaches. Buying another adds one.

## How the free side feeds the shop

- **Claw machine:** the first go is a rare find. The second is a shop
  item (the deckchair), so everyone owns one paid thing and sees the glow and
  sparkles. A day after the first go comes a free **extra beach**, so people
  try a second beach before ever paying. After that, free goes at a growing
  rest (5 min doubling up to a day) keep people coming back.
- **Rare, legendary and shop things glow on the beach** (blue / gold, with
  sparkles). Neighbors walking past see them, and that is the advertising.
- **Leaderboard:** starred beaches get seen, and beaches with centrepieces
  get starred.

## Gift cards and promo codes

The shop also takes **gift cards and promo codes** (docs/GIFT_CARDS_PROMOS.md).
A gift card is prepaid credit, issued by Mark from the admin console
(the `beech-admin` service) or the CLI (`scripts/beech-admin.mjs`); redeeming it in the shop
adds the credit to your account, and credit buys products in the shop.
Promo codes never discount a credit purchase: they add bonus beech bucks
to bb pack purchases, applied automatically from the account
(docs/GIFT_CARDS_PROMOS.md). Nothing here touches Apple or Google: the
store prices can't be discounted from our side, so credit purchases are
entirely server-side.

## Things we don't do, on purpose

- **No paid random draws (loot boxes) — with one exception.** The claw
  machine stays free, and the paid *extra* tries on the claw and vending
  machines are the exception: they are priced from expected value (see
  above), the odds are shown in the machine and in the guide before buying,
  and a paid try is refused in Belgium, where paid random items are banned
  (see "Paid random items: the country check" above for the policy review,
  the Netherlands' position, and the gaps left open). There are no separate mystery
  boxes: the vending machine's paid balls are the mystery box (Mark,
  2026-11-27).
- **No subscriptions** for now. A later "Beach club" ($2.99/month: a monthly
  legendary item, a gold name tag, an extra claw go a day) is possible once
  there's enough to give each month.
- **No selling advantages over other people.** Stars, neighbors and the shore
  can't be bought.
- **Web payments through a merchant of record only.** In the apps,
  purchases go through Apple and Google. On the web they go through Xsolla
  (docs/WEB_PAYMENTS.md), which handles payment, tax, refunds and receipts;
  we never see card details. Same USD prices, converted at checkout. Until
  the Xsolla account is set up, the web shop sends people to the app.

## Store costs

Apple and Google take 15% (Small Business Program / the first $1M a year on
Google Play) or 30%. On a $2.99 pack that's about $2.54 to us at 15%.
Prices include sales tax / VAT in most countries, so the take-home varies a
little by country.

## When to revisit

- **After the first month:** if the $0.99 pack far outsells the bigger
  packs, try featuring the $2.99 pack. If the $9.99 pack sells well, keep
  it as the featured pack.
- **Time-limited items** (the catalog supports `available.from/until`): a
  summer item, or a winter "beach bonfire". They should be a little special,
  never needed.
- **Regional pricing:** the stores' automatic conversions are fine to start
  with. Adjust later only if a market clearly under-buys.
