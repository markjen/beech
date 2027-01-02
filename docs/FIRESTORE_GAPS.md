# Firestore gaps inventory (plan §3/§4, #330)

`FIRESTORE_NOT_IMPLEMENTED_COMMANDS` (`server/src/store/stubs.ts`) is the
machine-checked list; this doc groups it by blocker. Postgres forms are
all implemented (263 declared / 263 implemented / 0 tracked on PG);
these 35 commands throw `NotImplementedError` on Firestore only.

## Closed in the gaps wave

- `readModels.leaderboard` + new `readModels.expireRisingStars`:
  star/unstar maintain `beaches/{id}.{leaderStars,recentStars,velocity,
  velocityAt}` in-tx (owner self-star excluded, PG parity);
  `starFirst.velocityCounted` is the expiry-job key; velocity decays
  at display. Migrator derived pass + verifier cover the counters.
- `readModels.voteCounts` / `voteCount` / `toggleVote`:
  `items/{id}.voteCount` maintained in the toggle tx (serialized
  toggles each flip — D12 cutover decision still Mark's).
- `beaches.linkNeighbors` / `unlinkNeighbor`, `admin.unlinkBeach`:
  neighbor denorms + `stretchEndEligible` in one tx; obsolete-request
  cleanup deletes ≤498 in the link tx and drains the captured
  remainder in ≤499 batches (ambient over-cap throws retryable).
- `beaches.allowance`: live extra-beach inventory lots, capped.

## Closed in the blob wave

- `catalog.createSubmission` / `applyReview`, `admin.submissionFile`:
  submission asset/preview/replacement bytes are content-addressed
  GCS objects (`submission-assets/sha256/<hex>`, create-only puts,
  generation recorded on the doc ref — `server/src/store/blobStore.ts`);
  object first, then doc. The 10/day limit is the
  `users/{id}/private/submissionRate` rolling-window doc;
  `submissionProductIds` sentinel + price-history append (legacy-id
  seq in `meta/creatorPriceHistorySeq`) maintain in the review tx.
- `merch.createOrder` / `ownBeaches` / `printDesign`: design
  snapshots are `merch-designs/sha256/<hex>` refs on the line doc;
  `printKeys/{sha256(key)} -> {owner, orderId, lineId}` resolves the
  print fetch; line legacy ids mint from `meta/merchLineSeq`.
  Ownership/saved revalidated in the write tx (sand change retries).
- `beaches.checkpoint` / `putCheckpoint` / `writeOnto` / `copyBeach`:
  sand stays in Firestore `sand/current {sand, blobSha256, bytes}`
  subdocs (atomicity, plan §4.5); checkpoint named/non-tide/tide
  counters on the user doc maintain in-tx (scan-derive when
  unstamped); auto/tide slot sentinels carry `{owner, ownerId,
  createdAt}`; copy decides strict-short before writes.
- Migrator/verifier parity: canonical refs + optional blob upload
  (`--blob-bucket=beech-staging-*`, generations stamped), derived
  checkpoint counters + submission-rate window + meta seq seeds,
  verifier per-doc blob attachment (path+field -> sha/bytes/ref,
  object existence/generation with a blob store).
- Caveats: dark backend only (PG authoritative; factory requires
  explicit `BLOB_BUCKET`, prod bucket refused until D15); no real
  GCS bucket exists yet (Terraform §11) and no staging upload has run
  — the adapter is fake-fetch tested only. Orphan-object sweep is
  still a cutover job. Shadow journaling for blob/sand writers is
  still a gap (journal args carry digests; replay design first).

## Remaining 35, by blocker

### Saga mechanism (6) — §5 multi-transaction steps on Firestore

`accounts.planMerge`, `accounts.executeMerge`, `accounts.deleteAccount`,
`admin.deleteBeach`, `admin.sendSystemMessage`, `beaches.deleteMine`.
PG forms landed atomic/tombstoned; Firestore needs the batched
subcollection/sentinel sweep with resumable cursor and `in-progress`
outcomes PG never returns.

### Inventory-lot grant shape (17) — gift/trade/buy writers land together

`economy.giftItem`, `economy.tradeIn`, `money.claimCreditPurchase`,
`money.creditPurchaseReceipt`, `money.settleStorePurchase`,
`money.settleWebOrder`, `money.cancelWebOrder`,
`money.settleSteamOrder`, `money.revokePurchase`,
`economy.claimPull`, `economy.claimPaidPull`, `economy.claimDigFind`,
`economy.guideStep`, `economy.settleReferral`,
`economy.claimReferral`, `comms.visitBeach` (gift + note-limit/
suspension shapes + rating counters), `admin.refundPurchase`
(composes revoke). Lot reads and treat-lot consume/grant exist;
the general grant/royalty/receipt composition is the blocker.

### Search parity / maintained counters / admin read shapes (12)

`admin.searchUsers`, `admin.searchBeaches`, `admin.redemptions`
(substring ILIKE — searchTokens decision, §4.6);
`admin.stats`, `admin.referrals`, `admin.bucks` (maintained
counters, not collection scans); `admin.userDetail`,
`admin.beachDetail`, `money.ledger` (join/enrichment shapes);
`admin.clearBeach` (auto-checkpoint slot shape now exists; admin clear composition remains);
`admin.listReports`, `admin.resolveReport` (legacy-id index +
sender-count shape).
