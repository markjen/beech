# Firestore gaps inventory (plan §3/§4, #330)

`FIRESTORE_NOT_IMPLEMENTED_COMMANDS` (`server/src/store/stubs.ts`) is the
machine-checked list; this doc groups it by blocker. Postgres forms are
all implemented (263 declared / 263 implemented / 0 tracked on PG);
these 39 commands throw `NotImplementedError` on Firestore only.

## Closed in the saga wave

- `accounts.planMerge` / `executeMerge`: preview parity with
  pgMerge (blocks, over-allowance, notes); freeze tx (job
  `accountMerges/{linkCodeHash}` + both fences + absorbed session
  generation + code consumed once + identity alias), then
  idempotent ≤499-write steps (home-beach re-id with deterministic
  id, beaches/neighbor retire, inventory fold, atomic money move
  with deterministic ledger doc, social dedupe, referral re-rank,
  inbox fold, plain moves, identities, absorbed cleanup, finalize
  counters). Resume from the frozen job; duplicate answers
  `merged`. Ambient composition throws retryable (steps re-scan
  between phases).
- `accounts.deleteAccount` / `admin.deleteBeach` /
  `beaches.deleteMine`: tombstone + privacy hide + job
  (`deletionJobs/{kind}_{target}`) first, then batched
  subcollection/sentinel/counter cascade drain (neighbor denorms,
  star/vote/rating counters, SET NULL scrubs, promo lifetime uses
  preserved, target doc last, orphan sweep from job detail).
  deleteMine stows the pet exactly once; home/not-found/duplicate
  and home-flip restore mirror PG. Session/identity/beach reads
  fail closed on the tombstone fence.
- `admin.sendSystemMessage`: acceptance exactly-once on
  (day, requestId) with `meta/systemMessageSeq` legacy ids
  (migrator-seeded, verifier-checked), deterministic
  `system_{day}` inbox docs, ≤249 scanned users per batch
  (2 writes/recipient + cursor ≤499), cursor resume with stored
  text, `already`/`day-taken` write nothing.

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

## Remaining 39, by blocker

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
