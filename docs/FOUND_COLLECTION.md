# Found collection

The bag's "Found" section is a collection: every item the sea can bring in
or digging can turn up, with how many of each you've kept — and the rare
finds called out. It is the home for found things: a new find source adds
rows here without touching the panel, because the rows come from the data
(what washes in, what this week's set can bury, what you've already dug up).

## What counts

Two halves, two sources of truth:

- **Kept from the sea.** A stray the sea washed in — driftwood, shell, sea
  glass, trash, seaweed, or a rare cowrie (`WASH_ASHORE` in
  `src/world/items.ts`; the sim's list is `washIn` in
  `src/sim/objects.ts`, the server's mirror is `WASH_IN` in
  `server/src/itemCatalog.ts`) — that you picked up and put down. The sim
  marks it `found` (`src/sim/beachSim.ts`), and the count is the kept
  strays on the beach you're standing on. Free items are never
  inventoried, so there is no server count for these; vacuum one back up
  and the count drops, like any placed thing.
- **Dug up.** Drawn server-side from the current vending set
  (`server/src/digFinds.ts`, docs/DIGGING_FINDS.md) and logged in `pulls`
  (pool `'dig'`). `GET /api/dig-finds` returns per-item `counts` with no
  cap, so the totals stay right past 200 finds, plus `diggable` — what
  this week's set can still bury. Items from past sets stay listed once
  you've dug one up, even after their week ends.

## How it shows

- One tile per findable item (`src/ui/foundCollection.ts` builds the
  rows; `src/ui/inventory.ts` renders them in the bag): the item's icon
  and name, `× n` kept, and where it came from ("from the sea", "dug
  up", or both). Items you haven't found yet show dimmed, "not found
  yet". Tiles are display only — placing still happens in the bag grid
  above.
- **Rare finds** — rare, legendary, and unique — sort first in the grid
  (unique, legendary, rare, uncommon, common, then name) and get their
  own "★ Rare finds" line at the top of the section. Uncommon finds get
  their green ring in the grid but are not called rare.
- The summary line totals it: how many kept from the sea on this beach,
  how many dug up all time, and how many distinct items found out of
  how many findable.

## Where it lives

- `src/ui/foundCollection.ts` — the rows: union of wash-ashore, this
  week's diggable, and anything dug up; counts; rare subset; sorting.
- `src/ui/inventory.ts` — `setFound(keptFromSea, dugUp, diggable)` and
  the section at the bottom of the bag. Sea counts refresh with the
  beach roster; dug counts load with the bag (`loadOwned` in
  `src/main.ts`).
- `src/net/account.ts` — `DigFindApi.list()`: `{ finds, counts, diggable }`.
- `server/src/app.ts` — `GET /api/dig-finds`.
- `tests/foundCollection.test.ts`, `tests/items.test.ts` (wash-ashore
  items are free and unlimited), `server/test/itemCatalog.test.ts` (the
  wash-ashore list in step with the server), `server/test/digFinds.test.ts`.
