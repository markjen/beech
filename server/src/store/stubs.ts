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
  // Gaps wave closed: link/unlink neighbor denorms, allowance lots,
  // vote counter trio, leaderboard velocity writers + expiry.
  // Delete-beach is a cascade saga on Firestore (plan §5.4): neighbor
  // denorms on both sides, requests, favorites/starFirst collection-
  // group sweep, ratings, pet stow, beachCodes sentinel, beachCount.
  // Postgres form (FK cascades) landed in wave 4; Firestore waits for
  // the saga, returning 'in-progress' outcomes PG never returns.
  'beaches.deleteMine',
  // Visit commits gift + note + rating + inbox together; the gift
  // waits on inventory lots, and note-limit counts / note suspension
  // have no committed Firestore shape yet. Its Firestore form is also
  // the writer of the beaches/{id}.rating_count/rating_avg counters
  // readModels.beachRating reads (wave 4): maintain them in-tx from
  // the rating upsert delta, or beachRating silently goes stale.
  'comms.visitBeach',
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
  // Wave 4 catalog + blob wave: reads/comments/offers and
  // create/review landed (firestoreBlobs.ts: content-addressed GCS
  // refs, submissionRate window doc, sentinel + priceHistory in-tx).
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
  // Wave 5 merch + blob wave: queue and the byte-carrying
  // createOrder/ownBeaches/printDesign landed (design snapshots are
  // content-addressed GCS refs on the line doc, printKeys sentinel).
  // Wave 5 admin: audit + note suspension landed (adminAudit append
  // log, users/{id}.notesSuspendedUntil + notes hide). User search is
  // substring ILIKE over name/email, which has no Firestore form —
  // waits on the search-parity decision (searchTokens, plan §4.6).
  // User detail joins purchases + promo/trade-in/inviter ledger
  // enrichment; waits on the purchases shape (money settle gaps above).
  'admin.searchUsers',
  'admin.userDetail',
  // Wave 6 gameplay: pets landed on both backends; leaderboard
  // velocity writers + expiry landed in the gaps wave.
  // Wave 8 admin remainder + ledger: sessions, gift-card/promo admin,
  // beach read/update/new-code, ledger adjustment/forgiveness,
  // system-message/audit lists landed on Firestore shapes
  // (adminSessions, giftCards, promoCodes, beach doc, adminAudit).
  // The rest wait: stats and the
  // referrals/bucks aggregates need maintained counters (counting by
  // scan bills whole collections); redemptions/searchBeaches are
  // substring/aggregate admin reads (search parity, plan §4.6);
  // beachDetail joins requests/checkpoints/favorites with no
  // committed admin-read shape; clearBeach waits on
  // the auto-checkpoint slot shape; refundPurchase waits with
  // money.revokePurchase; reports wait on the legacy-id index +
  // sender-count shape; money.ledger waits on the creditLedger
  // enrichment (product/traded/inviter) shape.
  'admin.stats',
  'admin.redemptions',
  'admin.referrals',
  'admin.bucks',
  'admin.searchBeaches',
  'admin.beachDetail',
  'admin.clearBeach',
  'admin.refundPurchase',
  'admin.listReports',
  'admin.resolveReport',
  'money.ledger',
  // Wave 9a app gameplay part 1: checkpoints/castle/pull+dig state/
  // guide reads/unique claim/submission sessions landed on Firestore
  // shapes (firestoreGameplay.ts); checkpoint/putCheckpoint landed
  // in the blob wave (sand/current subdocs + checkpoint counters).
  // What waits: pull/dig/guide/settle grants write inventory
  // lots, whose grant shape lands with gift/trade/buy (above);
  // referral claim composes referralRanks sentinel + money credit +
  // guide step + inbox sequence in one tx and lands with that
  // composition proven.
  'economy.claimPull',
  'economy.claimPaidPull',
  'economy.claimDigFind',
  'economy.guideStep',
  'economy.settleReferral',
  'economy.claimReferral',
  // Wave 9b final remainder: lock/dev/away/neighbor-requests/code
  // rotation/pier/copy-source/owned-totals landed on Firestore
  // shapes (firestoreFinal.ts); unlink denorms landed in the gaps
  // wave; writeOnto/copyBeach landed in the blob wave.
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

