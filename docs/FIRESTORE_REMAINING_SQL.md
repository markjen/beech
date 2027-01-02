# Remaining raw SQL — audit at ratchet 313, ratchet 0 after §5.4 sagas

Firestore migration plan §3, tracking issue #330. Audited 2027-01-01 at
`0c42ac3` (wave 5 merch/admin, PR #363), when
`server/scripts/rawSqlRatchet.mjs` reported exactly **313** raw-SQL query
sites outside `db.ts`, `store/`, and `migrate/` (baseline 313, verified by
running `npm run ratchet:sql`). Sites were enumerated with the same AST
rule the ratchet uses (`something.query(...)`, excluding Hono `c.req.query`)
and grouped by file and enclosing function/route. This document is a
snapshot: counts move as waves land, and each extraction PR must lower the
ratchet baseline by exactly its migrated sites. Waves 6 (pets, 49 incl.
leaderboard), 7 (push+live+shore, 38), and 8 (admin remainder+ledger,
47) have since landed: ratchet 179, leaving app gameplay remainder 91 +
itemSubmissions/paidPulls 5 extractable, 82 saga-blocked, 1 offline.
Wave 9a (app gameplay part 1, PR #369, 61 sites: checkpoints/castle
designs, pulls/paid pulls, dig, guide/referrals, submission sessions)
landed at ratchet 118, and wave 9b (final extractable remainder, 35
sites: player write locks 2, dev age/grant 5, away/seen 2, neighbor
requests/unlink 8, code rotation 2, pier land/lift 5, copy source/
write-onto/copy 9, shore-account summary 2) brought the ratchet to 83,
and the merge extraction (PR #370: `accountMerge.ts` behind
`accounts.planMerge`/`executeMerge` with the §5.1 freeze/job/session-
generation hardening, migration 61; its app lock-loop site overlaps
wave 9b's player-lock count by 1) brings it to **5 with zero
extractable sites remaining**: 4 saga-blocked (admin system-message
fan-out 2, admin beach cascade delete 1, `DELETE /account` 1) + 1
offline (`migrations.ts` runner). The §5.4 deletion/system-message
sagas then extracted those 4 (migration 63, `store/pgDelete.ts`:
tombstone + deletion_jobs progress + cascade drain, fan-out
acceptance + ≤499-recipient batches with cursor resume) and the
migrations runner is explicitly ratchet-excluded as offline schema
tooling: **ratchet 0**. The Firestore merge/delete/fan-out saga
steps remain tracked gaps in `stubs.ts`.

## Classification

| Class | Sites | Meaning |
|---|---:|---|
| extractable | 230 | Bounded flow that can move behind a `BeechStore` command with Postgres SQL verbatim now. The Firestore form may still wait on a document shape, counter, blob, or search-parity decision — that is a tracked Firestore gap (see `server/src/store/stubs.ts`), not a reason to leave the SQL unextracted. |
| saga-blocked | 82 | Unbounded or multi-aggregate flow whose Postgres form relies on FK cascades / one giant transaction. Extracting it as a single command would bake in an atomicity Firestore cannot honor; it waits for the saga design (plan §5) with freeze/fence, resumable steps, and `in-progress` outcomes. |
| offline | 1 | Boot/offline tooling that never becomes a `BeechStore` command. |
| **total** | **313** | |

Saga-blocked detail: `accountMerge.ts` 78 (plan 21 incl. helpers, execute
55 incl. `retire`, `userRow`/`count` 2 — plan §5.1 merge saga; landed
behind `accounts.planMerge`/`executeMerge` in PR #370, Postgres atomic
form in `store/pgMerge.ts`, Firestore saga steps tracked in
`stubs.ts`), admin `POST /system-messages` 2 (fan-out insert
into every user's inbox, plan §5.4), admin `DELETE /beaches/:id` 1
(cascade delete, same saga as `beaches.deleteMine`), and
`DELETE /account` 1 (user cascade delete, `accounts.deleteAccount`).

Offline detail: `migrations.ts` `migrate` 1
(`SELECT MAX(version) FROM schema_migrations`) is the schema-migration
runner. It is counted by the ratchet today; when the ratchet approaches
zero it should be excluded explicitly (like `migrate/`) or moved, with the
exclusion justified in the ratchet header — not extracted.

Notes on specific extractable groups:

- `app.ts` `createApp` (5) is the inline guide-progress probe block
  (pulls/checkpoints/star_first/referrals existence checks); it belongs
  with the guide commands.
- `app.ts` dev routes (`POST /dev/grant` 4, `POST /dev/age-beach` 1) are
  extractable like any other command; they are dev-only surface, not
  offline tooling, so they stay in the count until extracted or removed.
- `push.ts` (10) is the claim-token machinery from PR #352; the
  `comms.claimPush`/`completePush`/`pushCandidates` commands are declared
  and tracked. Extraction must preserve the claim/recheck/dispatch/
  complete transaction boundaries and D1 semantics exactly.
- `shoreSite.ts` search/list (2 of 12) and `adminApp.ts` reads that use
  substring matching extract on Postgres now; their Firestore forms wait
  on the search-parity decision, as `admin.searchUsers` already does.
- `liveBeach.ts` (9) writes sand bytes; the Firestore form uses the
  `beaches/{id}/sand/current` shape committed in wave 5 save/editor.

## Proposed next three waves

Exact site counts, disjoint, in dependency-friendly order. Each wave
lowers the baseline by its count if it lands alone; parallel waves
reconcile at rebase by their deltas, as waves 3–5 did.

### Wave 6 — pets: 48 sites (313 → 265)

`animals.ts` 43 (adopt/stow/place/feed/visitor-feed/appearance/bond/
snack flows) + `app.ts` pet routes 5 (`GET /beaches/:code/pet` 2,
`POST /animals/feed` 1, `POST /animals/feed/return` 1,
`POST /beaches/:code/pet/feed` 1). Implements the declared `pets.*`
commands (`beachPet`, `feed`, `adopt`, `stow`, `place`, `bag`,
`visitorFeed`). One coherent aggregate, no saga or search dependency;
snack/inventory-lot interaction is the main shape question.

### Wave 7 — push + live + shore read models: 38 sites (265 → 227)

`push.ts` 10 + `app.ts` push/prefs 5 (`POST /push/subscribe` 2,
`DELETE /push/subscribe` 1, `prefsOf` 1, `PUT /notify-prefs` 1) +
`liveBeach.ts` 9 + `shoreSite.ts` 12 + `shareMeta.ts` 1 + `guide.ts` 1.
Implements `comms.subscribePush`/`unsubscribePush`/`notifyPrefs`/
`setNotifyPrefs`/`claimPush`/`completePush`/`pushCandidates` and
`readModels.shoreList`/`searchBeaches` (Firestore search form tracked
pending search parity). Push extraction is behavior-sensitive (claim
tokens, D1); live/shore are read-mostly and can split off if the wave
needs to shrink.

### Wave 8 — admin remainder + ledger: 47 sites (227 → 180)

`adminApp.ts` extractable 46 (all except the 3 saga-blocked sites above)
+ `ledger.ts` 1 (`money.ledger`). Includes `admin.stats`. Admin reads
that join purchases/ledger enrichment extract on Postgres; Firestore
forms wait on the purchases shape and search parity where applicable.

After wave 8, 180 sites remain: `app.ts` gameplay remainder 92
(dig/pulls/referrals/checkpoints/castle/pier/neighbors/copy/guide/dev —
the natural wave 9, implementing `economy.claimPull`/`recordDigFind`/
`guideStep`/`claimReferral` and `beaches.checkpoints`/`castleDesigns`),
`itemSubmissions.ts` 3 + `paidPulls.ts` 2 (fold into wave 9 economy),
saga-blocked 82, offline 1. Ratchet zero therefore requires the §5 saga
work (merge/delete/system-message) plus the explicit `migrations.ts`
exclusion, not just extraction waves.

## Sites by file and flow

### `app.ts` — 103

| Flow | Sites | Class |
|---|---:|---|
| `createApp > POST /beaches/mine/copy` | 6 | extractable |
| `createApp` | 5 | extractable |
| `createApp > POST /dig-finds` | 5 | extractable |
| `createApp > POST /pulls/:pool` | 5 | extractable |
| `createApp > POST /dev/grant` | 4 | extractable |
| `createApp > POST /referrals/claim` | 4 | extractable |
| `createApp > PUT /beaches/mine/:id/pier` | 4 | extractable |
| `createApp > POST /castle-designs` | 3 | extractable |
| `createApp > claimUnique` | 3 | extractable |
| `createApp > settle` | 3 | extractable |
| `createApp > writeAutoCheckpoint` | 3 | extractable |
| `createApp > DELETE /neighbors/:side` | 2 | extractable |
| `createApp > GET /beaches/:code/pet` | 2 | extractable |
| `createApp > GET /dig-finds` | 2 | extractable |
| `createApp > GET /neighbors` | 2 | extractable |
| `createApp > GET /pane` | 2 | extractable |
| `createApp > GET /shore-account/summary` | 2 | extractable |
| `createApp > POST /beaches/mine/:id/checkpoints` | 2 | extractable |
| `createApp > POST /guide/:step` | 2 | extractable |
| `createApp > POST /neighbors/code` | 2 | extractable |
| `createApp > POST /push/subscribe` | 2 | extractable |
| `createApp > PUT /neighbors/:side` | 2 | extractable |
| `createApp > referralsOf` | 2 | extractable |
| `createApp > writeOnto` | 2 | extractable |
| `createApp > DELETE /account` | 1 | saga-blocked |
| `createApp > DELETE /beaches/mine/:id/pier` | 1 | extractable |
| `createApp > DELETE /castle-designs/:id` | 1 | extractable |
| `createApp > DELETE /checkpoints/:id` | 1 | extractable |
| `createApp > DELETE /neighbors/requests/:code` | 1 | extractable |
| `createApp > DELETE /push/subscribe` | 1 | extractable |
| `createApp > GET /castle-designs` | 1 | extractable |
| `createApp > GET /checkpoints` | 1 | extractable |
| `createApp > GET /guide` | 1 | extractable |
| `createApp > GET /leaderboard` | 1 | extractable |
| `createApp > PATCH /checkpoints/:id` | 1 | extractable |
| `createApp > POST /account/link` | 1 | extractable |
| `createApp > POST /animals/feed` | 1 | extractable |
| `createApp > POST /animals/feed/return` | 1 | extractable |
| `createApp > POST /beaches/:code/pet/feed` | 1 | extractable |
| `createApp > POST /checkpoints` | 1 | extractable |
| `createApp > POST /checkpoints/copy` | 1 | extractable |
| `createApp > POST /dev/age-beach` | 1 | extractable |
| `createApp > POST /neighbors/requests/:code/accept` | 1 | extractable |
| `createApp > PUT /notify-prefs` | 1 | extractable |
| `createApp > away` | 1 | extractable |
| `createApp > checkpointUse` | 1 | extractable |
| `createApp > copySource` | 1 | extractable |
| `createApp > freeAt` | 1 | extractable |
| `createApp > maybeAutoSave` | 1 | extractable |
| `createApp > maybeLargeEditSave` | 1 | extractable |
| `createApp > myCastleDesign` | 1 | extractable |
| `createApp > myCheckpoint` | 1 | extractable |
| `createApp > prefsOf` | 1 | extractable |
| `createApp > requireShoreAccount` | 1 | extractable |
| `createApp > seen` | 1 | extractable |
| `createApp > withPlayerWriteLock` | 1 | extractable |

### `accountMerge.ts` — 78

| Flow | Sites | Class |
|---|---:|---|
| `executeAccountMerge` | 54 | saga-blocked |
| `planAccountMerge` | 19 | saga-blocked |
| `planAccountMerge > dedupe3` | 2 | saga-blocked |
| `count` | 1 | saga-blocked |
| `executeAccountMerge > retire` | 1 | saga-blocked |
| `userRow` | 1 | saga-blocked |

### `adminApp.ts` — 49

| Flow | Sites | Class |
|---|---:|---|
| `createAdminApp > GET /beaches/:id` | 4 | extractable |
| `createAdminApp > GET /bucks` | 3 | extractable |
| `createAdminApp > GET /redemptions` | 3 | extractable |
| `createAdminApp > GET /referrals` | 3 | extractable |
| `createAdminApp > POST /reports/:id/resolve` | 3 | extractable |
| `createAdminApp > POST /users/:id/forgive-debt` | 3 | extractable |
| `createAdminApp > PATCH /beaches/:id` | 2 | extractable |
| `createAdminApp > POST /auth/google` | 2 | extractable |
| `createAdminApp > POST /beaches/:id/clear` | 2 | extractable |
| `createAdminApp > POST /beaches/:id/new-code` | 2 | extractable |
| `createAdminApp > POST /purchases/:id/refund` | 2 | extractable |
| `createAdminApp > POST /system-messages` | 2 | saga-blocked |
| `createAdminApp > POST /users/:id/ledger` | 2 | extractable |
| `createAdminApp > DELETE /beaches/:id` | 1 | saga-blocked |
| `createAdminApp > GET /audit` | 1 | extractable |
| `createAdminApp > GET /beaches` | 1 | extractable |
| `createAdminApp > GET /gift-cards` | 1 | extractable |
| `createAdminApp > GET /item-submissions/:id/files/:file` | 1 | extractable |
| `createAdminApp > GET /promo-codes` | 1 | extractable |
| `createAdminApp > GET /reports` | 1 | extractable |
| `createAdminApp > GET /stats` | 1 | extractable |
| `createAdminApp > GET /system-messages` | 1 | extractable |
| `createAdminApp > POST /auth/logout` | 1 | extractable |
| `createAdminApp > POST /beaches/:id/unlink` | 1 | extractable |
| `createAdminApp > POST /gift-cards/:id/disable` | 1 | extractable |
| `createAdminApp > POST /promo-codes` | 1 | extractable |
| `createAdminApp > POST /promo-codes/:code/disable` | 1 | extractable |
| `createAdminApp > beachById` | 1 | extractable |
| `createAdminApp > sessionEmail` | 1 | extractable |

### `animals.ts` — 43

| Flow | Sites | Class |
|---|---:|---|
| `returnSnack` | 6 | extractable |
| `adoptLocked` | 5 | extractable |
| `placePet` | 4 | extractable |
| `stowLocked` | 3 | extractable |
| `feedBeachPet` | 2 | extractable |
| `recentPetFeeders` | 2 | extractable |
| `updateBagPetAppearance` | 2 | extractable |
| `updateBeachPetAppearance` | 2 | extractable |
| `adoptPet` | 1 | extractable |
| `consumeItem` | 1 | extractable |
| `countConsumable` | 1 | extractable |
| `getBeachPet` | 1 | extractable |
| `getBondProgress` | 1 | extractable |
| `hasVisitorFedToday` | 1 | extractable |
| `listBagPets` | 1 | extractable |
| `maybeGrantBonusTreat` | 1 | extractable |
| `recordSnackOut` | 1 | extractable |
| `recordWildFeed` | 1 | extractable |
| `renameBagPet` | 1 | extractable |
| `renameBeachPet` | 1 | extractable |
| `setPetHome` | 1 | extractable |
| `stowPet` | 1 | extractable |
| `visitLocked` | 1 | extractable |
| `visitLocked > tellOwner` | 1 | extractable |
| `visitorFeedPet` | 1 | extractable |

### `shoreSite.ts` — 12

| Flow | Sites | Class |
|---|---:|---|
| `createShoreSite > GET /:code{[A-Za-z0-9]{6}}` | 2 | extractable |
| `createShoreSite > GET /find` | 1 | extractable |
| `createShoreSite > GET /random` | 1 | extractable |
| `createShoreSite > GET /sitemap.xml` | 1 | extractable |
| `createShoreSite > GET /submit/items` | 1 | extractable |
| `createShoreSite > counts` | 1 | extractable |
| `createShoreSite > image > fetchOne` | 1 | extractable |
| `createShoreSite > image > read` | 1 | extractable |
| `createShoreSite > list` | 1 | extractable |
| `createShoreSite > one` | 1 | extractable |
| `createShoreSite > search` | 1 | extractable |

### `push.ts` — 10

| Flow | Sites | Class |
|---|---:|---|
| `pushPlayer` | 3 | extractable |
| `lockPush` | 2 | extractable |
| `visiblePushRows` | 2 | extractable |
| `pushRows` | 1 | extractable |
| `pushSubscriptions` | 1 | extractable |
| `pushTick` | 1 | extractable |

### `liveBeach.ts` — 9

| Flow | Sites | Class |
|---|---:|---|
| `createLiveBeaches > run` | 5 | extractable |
| `createLiveBeaches > here` | 2 | extractable |
| `createLiveBeaches > status` | 1 | extractable |
| `createLiveBeaches > viewed` | 1 | extractable |

### `itemSubmissions.ts` — 3

| Flow | Sites | Class |
|---|---:|---|
| `issueSubmissionSession` | 2 | extractable |
| `requireSubmissionSession` | 1 | extractable |

### `paidPulls.ts` — 2

| Flow | Sites | Class |
|---|---:|---|
| `claimPaidPull` | 2 | extractable |

### `shareMeta.ts` — 1

| Flow | Sites | Class |
|---|---:|---|
| `createSharePageHandler` | 1 | extractable |

### `ledger.ts` — 1

| Flow | Sites | Class |
|---|---:|---|
| `ledgerOf` | 1 | extractable |

### `migrations.ts` — 1

| Flow | Sites | Class |
|---|---:|---|
| `migrate` | 1 | offline |

### `guide.ts` — 1

| Flow | Sites | Class |
|---|---:|---|
| `uniqueFinders` | 1 | extractable |

