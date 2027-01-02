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
  // Inventory-lot wave closed: gift/trade/buy, settle/revoke/cancel,
  // pull/dig/guide/referral grants, visit (note limits + suspension +
  // rating counters), admin refund (firestoreLots.ts).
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
  // Wave 5 payments + lot wave: orders, promo, gift cards, and
  // settle/revoke/cancel on purchases/storeRefunds/refundObligations
  // shapes (firestorePayments.ts + firestoreLots.ts).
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
  // enrichment shape.
  'admin.searchUsers',
  'admin.userDetail',
  // Wave 6 gameplay: pets landed on both backends; leaderboard
  // velocity writers + expiry landed in the gaps wave.
  // Wave 8 admin remainder + ledger: sessions, gift-card/promo admin,
  // beach read/update/new-code, ledger adjustment/forgiveness,
  // system-message/audit lists landed on Firestore shapes
  // (adminSessions, giftCards, promoCodes, beach doc, adminAudit).
  // The rest wait: submissionFile bytes are GCS blobs; stats and the
  // referrals/bucks aggregates need maintained counters (counting by
  // scan bills whole collections); redemptions/searchBeaches are
  // substring/aggregate admin reads (search parity, plan §4.6);
  // beachDetail joins requests/checkpoints/favorites with no
  // committed admin-read shape; clearBeach waits on
  // the auto-checkpoint slot shape; reports wait on the legacy-id index +
  // sender-count shape; money.ledger waits on the creditLedger
  // enrichment (product/traded/inviter) shape.
  'admin.submissionFile',
  'admin.stats',
  'admin.redemptions',
  'admin.referrals',
  'admin.bucks',
  'admin.searchBeaches',
  'admin.beachDetail',
  'admin.clearBeach',
  'admin.listReports',
  'admin.resolveReport',
  'money.ledger',
  // Wave 9a app gameplay part 1: checkpoints/castle/pull+dig state/
  // guide reads/unique claim/submission sessions landed on Firestore
  // shapes (firestoreGameplay.ts); pull/dig/guide/referral grants
  // landed with the lot wave (firestoreLots.ts). What waits:
  // checkpoint sand bytes belong in GCS (registry blobColumns) beside
  // the metadata doc, and putCheckpoint's room check needs the
  // byte-accounting counter maintained with it.
  'beaches.checkpoint',
  'beaches.putCheckpoint',
  // Wave 9b final remainder: lock/dev/away/neighbor-requests/code
  // rotation/pier/copy-source/owned-totals landed on Firestore
  // shapes (firestoreFinal.ts); unlink denorms landed in the gaps
  // wave. What waits: writeOnto/copyBeach move sand bytes + the
  // auto-checkpoint slot and wait on the blob shape with
  // putCheckpoint (above), plus the copies/inbox composition.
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

