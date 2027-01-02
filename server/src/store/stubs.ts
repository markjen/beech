// Tracked not-yet-implemented BeechStore commands, shared by every backend
// (Firestore migration #330). Shrinks as aggregates are extracted; contract
// tests assert every entry really throws on each backend and no implemented
// command is listed.

import { NotImplementedError } from './types.js';

export const AREAS = ['accounts', 'beaches', 'economy', 'money', 'merch', 'pets', 'comms', 'catalog', 'readModels', 'admin'] as const;
export type Area = (typeof AREAS)[number];

/** Commands declared in store.ts but not yet implemented on any backend. */
export const NOT_IMPLEMENTED_COMMANDS: readonly string[] = [];

/** Implemented on Postgres (call sites migrated) but not yet on Firestore,
    with the reason each waits. Firestore stubs throw for these too; the
    list shrinks as their document shapes land (plan §4). */
export const FIRESTORE_NOT_IMPLEMENTED_COMMANDS: readonly string[] = [
  // Account merge is the §5.1 saga on Firestore (freeze both, consume
  // code at freeze, idempotent cursor steps, identity alias, money
  // move atomic); Postgres form landed atomic in pgMerge.ts with the
  // freeze/job/session-generation hardening. Firestore steps land
  // with the saga mechanism ('in-progress' while steps drain; PG
  // returns it only for an already-frozen account).
  'accounts.planMerge',
  'accounts.executeMerge',
  // Deletion/system-message sagas (§5.4): Postgres forms landed in
  // pgDelete.ts (tombstone + deletion_jobs progress + cascade drain;
  // fan-out acceptance + <=499 batches with cursor). Firestore forms
  // need the batched subcollection/sentinel sweep (neighbor denorms
  // on other beaches, starFirst/vote counters, GCS objects,
  // unique_items owner=null, user doc last, orphan sweep) and the
  // deterministic system_{day} inbox fan-out; they land with the
  // saga mechanism, returning 'in-progress' while steps drain.
  'accounts.deleteAccount',
  'admin.deleteBeach',
  'admin.sendSystemMessage',
  // Needs the maintained per-item counter shape (§4.6), not a scan of
  // vote docs; lands with the read-model counters.
  'readModels.voteCounts',
  // neighborSlots sentinels and the beach-doc neighbor denorm landed
  // with shoreWalk (wave 4), but the obsolete-request cleanup is an
  // unbounded fan-out (any number of requests naming the taken sides)
  // and link/unlink must maintain neighbor denorms + stretchEndEligible
  // on up to 4 beach docs in the same tx; that shape lands together.
  'beaches.linkNeighbors',
  // Delete-beach is a cascade saga on Firestore (plan §5.4): neighbor
  // denorms on both sides, requests, favorites/starFirst collection-
  // group sweep, ratings, pet stow, beachCodes sentinel, beachCount.
  // Postgres form (FK cascades) landed in wave 4; Firestore waits for
  // the saga, returning 'in-progress' outcomes PG never returns.
  'beaches.deleteMine',
  // Allowance counts unexpired extra-beach inventory lots; waits on
  // the inventory-lot document shape with gift/trade/buy.
  'beaches.allowance',
  // Visit commits gift + note + rating + inbox together; the gift
  // waits on inventory lots, and note-limit counts / note suspension
  // have no committed Firestore shape yet. Its Firestore form is also
  // the writer of the beaches/{id}.rating_count/rating_avg counters
  // readModels.beachRating reads (wave 4): maintain them in-tx from
  // the rating upsert delta, or beachRating silently goes stale.
  'comms.visitBeach',
  // items/{id}.voteCount counter (§4.4) has no writer until toggleVote's
  // Firestore form lands; reading an unmaintained counter would lie.
  'readModels.voteCount',
  // Firestore transactions serialize concurrent toggles where Postgres
  // collapses them today; that is decision D12, not yet taken.
  'readModels.toggleVote',
  // Wave 3 economy/money: PG forms landed, Firestore shapes wait on the
  // inventory-lot document shape (users/{id}/inventory lots with royalty
  // provenance); gift also writes the recipient inbox entry, whose
  // sequence shape landed with wave 3 comms.
  'economy.giftItem',
  'economy.tradeIn',
  // Needs inventory lots + creatorRoyalties/royaltyStorePurchases
  // sentinel shapes committed together (plan §4.2, Appendix B).
  'money.claimCreditPurchase',
  'money.creditPurchaseReceipt',
  // Wave 4 catalog: reads/comments/offers landed on Firestore shapes
  // (items/{id}/comments, itemSubmissions docs, submissionProductIds
  // sentinel, priceHistory append log). Create/review write asset and
  // replacement blobs, which belong in GCS (registry blobColumns), and
  // review must maintain the sentinel + priceHistory atomically with
  // the submission doc; that write shape is not committed yet. The
  // 10/day submission limit also needs its counter shape (a query
  // count inside the tx is not a serialization point on Firestore).
  'catalog.createSubmission',
  'catalog.applyReview',
  // Wave 5 payments: order/promo/gift-card shapes landed on Firestore
  // (webOrders + provider sentinel, steamOrders + trans sentinel,
  // promoCodes/promoUseClaims, giftCards + hash sentinel), but settle
  // and revoke grant/claw back inventory lots, creator royalties and
  // promo-bonus components whose document shapes land with
  // gift/trade/buy; the purchases/storeRefunds sentinels and the
  // component-keyed refundObligations shape are committed in
  // registry.ts for that wave. Cancel composes revoke, so it waits too.
  'money.settleStorePurchase',
  'money.settleWebOrder',
  'money.cancelWebOrder',
  'money.settleSteamOrder',
  'money.revokePurchase',
  // Wave 5 merch: the order queue (claim/complete/fail + tick) landed
  // on merchOrders/{id} + lines subcollection + payment-intent
  // sentinel. Checkout snapshots beach sand as the print design and
  // ownBeaches/printDesign return sand/design bytes — those belong in
  // GCS (registry blobColumns: merch-designs/{printKey}), so the three
  // byte-carrying commands wait for the blob shape.
  'merch.createOrder',
  'merch.ownBeaches',
  'merch.printDesign',
  // Wave 5 admin: audit + note suspension landed (adminAudit append
  // log, users/{id}.notesSuspendedUntil + notes hide). User search is
  // substring ILIKE over name/email, which has no Firestore form —
  // waits on the search-parity decision (searchTokens, plan §4.6).
  // User detail joins purchases + promo/trade-in/inviter ledger
  // enrichment; waits on the purchases shape (money settle gaps above).
  'admin.searchUsers',
  'admin.userDetail',
  // Wave 6 gameplay: pets landed on both backends (pgPets.ts +
  // firestorePets.ts) and leaderboard on Postgres. The Firestore
  // leaderboard reads maintained beaches/{id}.{stars,recentStars,
  // velocity,velocityAt} counters (plan §4.6 event-driven velocity +
  // decay at display): star/unstar must maintain recent/velocity in
  // their txs and a bounded expiry job must remove stars crossing the
  // 7-day window. Until those writers exist, reading the counters
  // would lie (stars alone is maintained today), so it waits.
  'readModels.leaderboard',
  // Wave 8 admin remainder + ledger: sessions, gift-card/promo admin,
  // beach read/update/new-code, ledger adjustment/forgiveness,
  // system-message/audit lists landed on Firestore shapes
  // (adminSessions, giftCards, promoCodes, beach doc, adminAudit).
  // The rest wait: submissionFile bytes are GCS blobs; stats and the
  // referrals/bucks aggregates need maintained counters (counting by
  // scan bills whole collections); redemptions/searchBeaches are
  // substring/aggregate admin reads (search parity, plan §4.6);
  // beachDetail joins requests/checkpoints/favorites with no
  // committed admin-read shape; unlink waits on the neighbor denorm
  // + neighborSlots shape with linkNeighbors; clearBeach waits on
  // the auto-checkpoint slot shape; refundPurchase waits with
  // money.revokePurchase; reports wait on the legacy-id index +
  // sender-count shape; money.ledger waits on the creditLedger
  // enrichment (product/traded/inviter) shape.
  'admin.submissionFile',
  'admin.stats',
  'admin.redemptions',
  'admin.referrals',
  'admin.bucks',
  'admin.searchBeaches',
  'admin.beachDetail',
  'admin.unlinkBeach',
  'admin.clearBeach',
  'admin.refundPurchase',
  'admin.listReports',
  'admin.resolveReport',
  'money.ledger',
  // Wave 9a app gameplay part 1: checkpoints/castle/pull+dig state/
  // guide reads/unique claim/submission sessions landed on Firestore
  // shapes (firestoreGameplay.ts). What waits: checkpoint sand bytes
  // belong in GCS (registry blobColumns) beside the metadata doc,
  // and putCheckpoint's room check needs the byte-accounting counter
  // maintained with it; pull/dig/guide/settle grants write inventory
  // lots, whose grant shape lands with gift/trade/buy (above);
  // referral claim composes referralRanks sentinel + money credit +
  // guide step + inbox sequence in one tx and lands with that
  // composition proven.
  'beaches.checkpoint',
  'beaches.putCheckpoint',
  'economy.claimPull',
  'economy.claimPaidPull',
  'economy.claimDigFind',
  'economy.guideStep',
  'economy.settleReferral',
  'economy.claimReferral',
  // Wave 9b final remainder: lock/dev/away/neighbor-requests/code
  // rotation/pier/copy-source/owned-totals landed on Firestore
  // shapes (firestoreFinal.ts). What waits: unlink maintains the
  // neighbor denorms + neighborSlots sentinels + stretchEndEligible
  // on both beaches and lands together with linkNeighbors (above);
  // writeOnto/copyBeach move sand bytes + the auto-checkpoint slot
  // and wait on the blob shape with putCheckpoint (above), plus the
  // copies/inbox composition.
  'beaches.unlinkNeighbor',
  'beaches.writeOnto',
  'beaches.copyBeach',
];

export type AnyFn = (...args: never[]) => Promise<never>;

export function stubArea(area: Area, extra: readonly string[] = []): Record<string, AnyFn> {
  const out: Record<string, AnyFn> = {};
  for (const cmd of [...NOT_IMPLEMENTED_COMMANDS, ...extra]) {
    if (cmd.startsWith(`${area}.`)) {
      out[cmd.slice(area.length + 1)] = () => Promise.reject(new NotImplementedError(cmd));
    }
  }
  return out;
}

