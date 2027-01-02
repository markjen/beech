# Firestore gaps inventory (plan §3/§4, #330)

`FIRESTORE_NOT_IMPLEMENTED_COMMANDS` (`server/src/store/stubs.ts`) is the
machine-checked list; this doc groups it by blocker. Postgres forms are
all implemented (263 declared / 263 implemented / 0 tracked on PG);
these 28 commands throw `NotImplementedError` on Firestore only.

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

- Inventory-lot wave (17): `economy.giftItem`, `economy.tradeIn`,
  `money.claimCreditPurchase`, `money.creditPurchaseReceipt`,
  `money.settleStorePurchase`, `money.settleWebOrder`,
  `money.cancelWebOrder`, `money.settleSteamOrder`,
  `money.revokePurchase`, `economy.claimPull`, `economy.claimPaidPull`,
  `economy.claimDigFind`, `economy.guideStep`, `economy.settleReferral`,
  `economy.claimReferral`, `comms.visitBeach`, `admin.refundPurchase`
  (firestoreLots.ts): predicate-eligible lots consolidate into the
  identical-provenance lot, gift/store/creator/unique lots never fold;
  bagTotals maintained by every lot writer; royalties component-keyed;
  refund obligations exactly-once; visit maintains rating counters.
  Known limits: revoke, admin refund, and tradeIn are single
  transactions whose write sets scale with lots/components touched
  (tradeIn: 2 writes per lot take plus royalty-reversal writes, up to
  20 lines), so very large purchases/trades can exceed the 500-write
  tx budget — the overflow saga (§5.2) must cover all three, not just
  revoke/refund. Every lot command also reads the user's full
  inventory subcollection in-tx, so read cost grows with total
  inventory size.

## Remaining 28, by blocker

### Saga mechanism (6) — §5 multi-transaction steps on Firestore

`accounts.planMerge`, `accounts.executeMerge`, `accounts.deleteAccount`,
`admin.deleteBeach`, `admin.sendSystemMessage`, `beaches.deleteMine`.
PG forms landed atomic/tombstoned; Firestore needs the batched
subcollection/sentinel sweep with resumable cursor and `in-progress`
outcomes PG never returns.

### GCS blob shape (10) — bytes belong in GCS, not docs

`catalog.createSubmission`, `catalog.applyReview`,
`merch.createOrder`, `merch.ownBeaches`, `merch.printDesign`,
`admin.submissionFile`, `beaches.checkpoint`,
`beaches.putCheckpoint` (+ byte-accounting counter),
`beaches.writeOnto`, `beaches.copyBeach`.

### Search parity / maintained counters / admin read shapes (12)

`admin.searchUsers`, `admin.searchBeaches`, `admin.redemptions`
(substring ILIKE — searchTokens decision, §4.6);
`admin.stats`, `admin.referrals`, `admin.bucks` (maintained
counters, not collection scans); `admin.userDetail`,
`admin.beachDetail`, `money.ledger` (join/enrichment shapes);
`admin.clearBeach` (auto-checkpoint slot, with putCheckpoint);
`admin.listReports`, `admin.resolveReport` (legacy-id index +
sender-count shape).
