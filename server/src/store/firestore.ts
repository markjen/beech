// Firestore BeechStore exemplars (plan §12 Stage 1, tracking issue #330):
// beaches.byCode/byId (shore reads), money.balance, money.credit/clawBack
// (debt-first credit + ledger), wave 2 beaches.unstar/listFavorites and
// readModels.myVote, wave 3 comms (inbox/inboxSummary/markRead/
// appendInbox/foldDay/block/unblock/listBlocks/isBlocked/reportNote)
// and beaches.star, wave 4 accounts/auth (identity/session/profile/
// link-code/edit-session), wave 4 beaches CRUD + shoreWalk (beaches.create/
// updateMine/listMine/count/resolveMine/linkedNeighbor,
// readModels.shoreWalk/publicAnchor/beachRating, accounts.isNewAccount;
// deleteMine/allowance/visitBeach tracked gaps in stubs.ts), wave 5
// payments (web/Steam orders, promo claim, gift cards —
// firestorePayments.ts; settle/revoke tracked gaps) and wave 5
// save/editor + inventory reads (loadSand/saveSand/saveSections/lease/
// section+pier counts, inventory/tradeBag/ownedCounts/itemsElsewhere/placedShort)
// — implemented
// merch queue (claim/complete/fail + tick sweep) and admin audit/note
// suspension — implemented; wave 6 gameplay adds the pets aggregate
// (firestorePets.ts); gaps wave closes leaderboard velocity writers +
// expiry, vote counter, link/unlink denorms, allowance (stubs.ts)
// against real Firestore document shapes from plan §4, everything else a
// tracked NotImplemented. No call sites use this yet; it exists to prove
// feasibility (parity, worst-case fan-out, contention, latency) on the
// disposable staging database before any aggregate is extracted.
//
// Document shapes (plan §4.1/§4.2):
// - beaches/{beachId}: the NodeRow projection fields, owner name
//   denormalized (`name`), sand never on this doc. Lookup by shore code
//   goes through the sentinel beachCodes/{code} -> { beachId }, so code
//   uniqueness is a doc ID, not a query. Wave 4 shape commitments on
//   this doc: home, items, sections_rev, pier_attached/pier_site (the
//   listMine projection), neighbors {left, right} beach-id denorms
//   (shoreWalk point-gets, plan §4.6; link/unlink/delete maintain them
//   in-tx), stretchEndEligible + stretchKey (padded created_at + id,
//   immutable; stretch-end keyset; eligibility is the PG ENDS predicate
//   — on_shore, no right neighbor, saved-or-linked — so besides
//   link/unlink/delete, a save (sand null -> saved) and an on-shore
//   toggle also flip it and those writers must maintain it in-tx),
//   publicEligible (on_shore + saved, maintained by save/on-shore
//   writers), stars counter (all favorites), leaderStars/recentStars/
//   velocity/velocityAt (non-owner favorites only, PG leaderboard
//   parity: star/unstar maintain in-tx, expireRisingStars removes
//   window-crossed contributions; velocity is the decayed sum as of
//   velocityAt, decayed again at display). The migrator
//   must populate all of them (registry.ts beach/neighbors notes), else
//   walk/listMine silently miss beaches. Every beach doc must also
//   carry stars + updated_at (null allowed): publicAnchor's orderBy
//   silently excludes docs missing either.
// - users/{userId}.beachCount: tx-maintained counter (§4.4), the
//   create-allowance check and beaches.count read it; create/delete/
//   merge maintain it in-tx and the migrator populates it. Absent reads
//   as 0 — a doc without it is unmigrated, not a user with no beaches.
//   users/{userId}.created_at (epoch ms) backs accounts.isNewAccount.
// - users/{userId}: { creditCents, debtCents } — the money mutex doc.
// - users/{userId}/creditLedger/{createdAtMs padded}_{hash}: append log,
//   ID-ordered scans chronological (plan §4.1).
// - users/{userId}/favorites/{beachId}: { createdAt }; starFirst/{beachId}:
//   { at, active, velocityCounted } (active=false after unstar; at never
//   moves, plan §4.6; velocityCounted = this star's contribution is in
//   the beach recentStars/velocity counters — expiry job key).
//   beaches/{beachId}.stars is the tx-maintained counter (§4.4).
// - items/{itemId}/votes/{userId}: deterministic vote doc (Appendix A);
//   items/{itemId}.voteCount tx-maintained by toggleVote (§4.4).
// - items/{itemId}/comments/{pad15(createdAt)}_{commentId}: { commentId,
//   userId, body, createdAt } (registry docPath; wave 4 catalog). List is
//   createdAt desc, commentId desc, cap 100; author names batch-read from
//   users, a deleted author drops the comment (PG JOIN parity).
// - itemSubmissions/{id}: camelCase submission doc incl. denormalized
//   `id`, salesCount/totalCreditEarnedCents creator counters (§4.4 —
//   maintained by royalty award/reverse, whose Firestore form is still
//   tracked), approvedItem/assetSummary objects, hasPreview; asset/
//   preview/replacement bytes are content-addressed GCS blobs, the doc
//   carries BlobRefs (blob wave, firestoreBlobs.ts header).
//   submissionProductIds/{productId} -> { owner: submissionId } sentinel
//   is the offer lookup (product uniqueness is a doc ID); offers reads
//   scan the sentinel collection (bounded by linked products) and
//   batch-read submissions, skipping stale sentinels.
// - itemSubmissions/{id}/priceHistory/{pad15(changedAt)}_{legacyId}:
//   { changedAt, legacyId, priceCents } append log; priceAt is the
//   newest revision at/before purchasedAt (legacyId breaks ties, as
//   PG's id DESC).
// - users/{userId}.inboxSeq / .unreadInboxCount: per-recipient monotonic
//   sequence + unread counter (plan §3.3/§4.4). The counter EXCLUDES
//   blocked actors' entries, matching Postgres' summary query; block/
//   unblock adjust it in the same tx by that actor's unread count, and
//   every inbox writer maintains it by visible-unread delta (a fold
//   whose actor changes to/from a blocked actor moves it too).
// - users/{userId}/inbox/{fold_{kind}_{beachId}_{day} | seq_{padded}}:
//   { seq, kind, actorId, beachId, day, itemId, shells, noteId, count,
//     payload, createdAt, readAt, pushedAt }. Fold identity is the doc
//   ID (deterministic, plan §4.2); a repeat fold takes a fresh seq, so
//   ordering and markRead(upToSeq) keep Postgres' id-bump semantics and
//   an old client's ack never covers a fold that landed after its page.
//   List order is seq desc (index inbox(seq desc), Appendix C); blocked
//   actors are filtered before the page limit (§2.7) by paging past
//   them. Trim (read+180d / newest 500) is a prune job, not list-time;
//   the prune job must drop unreadInboxCount by the visible
//   (non-blocked) share of any unread entries it deletes, in the same
//   step, or the summary overstates unread after the first prune.
// - users/{userId}/blocks/{blockedId}: { createdAt } (sampled after the
//   serializing read-set, ctx.nowAfterLock — listBlocks orders by it);
//   block also reads users/{userId}/private/pushState in-tx so it
//   serializes against a push claim/recheck (the PG push lock), and
//   deletes the blocked owner's pending neighborRequests.
// - neighborRequests/{fromBeach}_{side}: shape commitment — each doc
//   carries fromOwnerId/toOwnerId, the denormalized owner ids of the
//   from/to beaches. Request creation must write them and the migrator
//   must populate them (registry.ts neighbor_requests note), else
//   block's cleanup query matches nothing and silently no-ops. Docs
//   must also carry numeric createdAt (askNeighbor writes it, migrator
//   populates from PG created_at): the incoming list orderBys it, and
//   Firestore orderBy excludes docs missing the field.
// - notes/{noteId}: { fromId, toId, beachId, body, quick, createdAt,
//   hiddenAt, legacyId }; reports/{hash(reporterId_noteId)}.
// Composite indexes these queries need (Appendix C, generated from the
// query inventory): inbox(readAt, seq) for markRead, inbox(actorId,
// readAt) for block/unblock counter adjustment,
// neighborRequests(toOwnerId, fromOwnerId) for block cleanup,
// sessions(userId, expiresAt) for prune only (listSessions queries
// userId == alone — single-field — and sorts in memory, unbounded),
// identities(userId) for
// list/revocation, identities(userId, provider) for identitySub,
// accountLinkCodes(userId) for issue;
// beaches(stretchEndEligible, stretchKey) for shoreWalk stretch ends,
// beaches(publicEligible, stars desc, updated_at desc, __name__ asc)
// for publicAnchor (explicit __name__ asc, not the implicit desc),
// beaches(owner_id) single-field for listMine/resolveMine/home flip,
// comments(createdAt desc, commentId desc), comments(userId) is
// single-field, itemSubmissions(submitterUserId, createdAt desc, id
// desc), itemSubmissions(status, createdAt desc, id desc),
// itemSubmissions(itemId, status), priceHistory(changedAt desc,
// legacyId desc), merchOrders(status, paidAt) for the paid queue,
// merchOrders(status, claimedAt) for stale-claim recovery,
// merchOrders(status, confirmedAt, sentAt) for unconfirmed sends,
// notes(fromId, hiddenAt) for suspension hide,
// pushSubscriptions(userId, createdAt), CG inbox(pushedAt, kind),
// CG private(claimId) single-field, inbox(pushedAt, seq) for push
// claim/recheck/candidates; inbox(seq desc) and
// notes(legacyId) are single-field,
// CG starFirst(velocityCounted, at) for expireRisingStars. Emulator/fake
// tests do not enforce indexes — fresh indexed staging DB proves them
// (plan §10).
// - identities/{provider}_{hash(sub)}: { provider, sub, userId,
//   createdAt, appleRefreshToken, appleClientId } — deterministic ID is
//   the uniqueness (Appendix A/B); the Apple token is a secret field,
//   never logged or journaled (§2.7). neighborCodes/{code} -> { userId }
//   sentinel for the neighbor-code unique key.
// - users/{userId} account fields: { name, nameChosen, neighborCode,
//   email, provider, providerSub, createdAt, sessionGeneration } beside
//   the money fields. sessions/{tokenHash}: { userId, createdAt,
//   expiresAt, sessionGeneration, expireAt (TTL Timestamp) } — a
//   generation bump invalidates without deleting (§5.1).
// - accountLinkCodes/{codeHash}: { userId, createdAt, expiresAt,
//   expireAt (TTL) }; consume is tx read+delete, exactly once.
// - users/{userId}/private/editSession: { token, createdAt, lastSeenAt }
//   fencing doc, no TTL (§4.7); beach saves must read it when they
//   extract, so a claim fences in-flight editors.
// - beaches/{id}/sand/current: { sand: bytes } (<=768 KiB, plan §4.5
//   gate <900 KiB with overhead); save metadata (location, nx, ny,
//   version, updated_at, epoch, simulated_until, items map, saved)
//   lives on the beach doc and saveSand writes both in one tx, so
//   version/epoch/items never pair with another save's bytes. The
//   items map's distinct ids are bounded by the save object cap
//   (2,000; catalog-sized in practice). The migrator must populate
//   nx/ny/epoch/simulated_until/items/saved + the sand subdoc
//   (registry.ts beach note). beaches/{id}/lease/sim: { holder,
//   expiresAt } save lease (registry sim_lease). beaches/{id}/
//   sections/{row}: { itemId, ownerId, placedAt } rows (<=4,
//   SECTION_ROWS), denormalized onto the beach doc as the `sections`
//   comma string + sections_rev the shore/listMine projections read;
//   saveSections maintains both in one tx (rev compare-and-set), the
//   migrator populates both (registry beach_sections note).
// - users/{id}/inventory/{lotId}: { itemId, quantity, source,
//   acquiredAt, expiresAt, ...provenance } lots (migration 56 shape;
//   gift/trade/buy writers still tracked and must maintain these
//   fields + bagTotals when they land). Wave 5 reads them for the bag
//   and placed-item validation; uniqueItems/{itemId} { foundBy,
//   foundAt } joins in by point read. Placed counts come from beach
//   docs (items map, pier_attached, sections string), so pier/section
//   writers must maintain those denorms in-tx (registry notes).
// - merchOrders/{orderId}: camelCase order doc { status, userId,
//   stripeSession, paymentIntent, subtotalCents, shippingCents,
//   totalCents, taxCents, email, recipient, claim, claimedAt,
//   printfulId, tracking, createdAt, paidAt, sentAt, confirmedAt,
//   shippedAt, refundedAt } (registry target; wave 5 queue). The claim
//   lease is claim+claimedAt on the doc: claimForSend stamps both in
//   the tx that flips paid->sending, markSent must present the claim,
//   recoverStaleClaims clears it once stale. Lines are
//   merchOrders/{id}/lines/{legacyId} { legacyId, product, label,
//   choice, parts, quantity, unitCents, beachName, printKey } —
//   design bytes are a GCS blob (registry blobColumns), which is why
//   createOrder/ownBeaches/printDesign wait (stubs.ts).
//   merchPaymentIntents/{sha256(paymentIntent)} -> { orderId } sentinel
//   (written by markPaid in the same tx) is the refund lookup;
//   merchStripeSessions/printKeys sentinels land with createOrder.
//   Field-presence obligation: unconfirmedSends queries
//   confirmedAt == null and paidQueue orderBy(paidAt) — Firestore
//   equality/orderBy exclude docs missing the field, so the migrator
//   (and createOrder when it lands) must write explicit nulls for
//   unset paidAt/confirmedAt (and the other lifecycle stamps), never
//   omit them, or paid/unconfirmed orders silently vanish from ticks.
// - adminAudit/{logId}: append log { actor, action, targetType,
//   targetId, detail, createdAt } (registry target; wave 5 admin).
//   Wave 8 admin remainder: adminSessions/{tokenHash} { email,
//   createdAt, expiresAt, expireAt TTL } (registry target; prune is
//   batched <=499/tx, TTL backstop), giftCards/promoCodes admin
//   list/disable/create on the wave 5 shapes, beach admin
//   read/update/new-code on the beach doc (on_shore maintains
//   publicEligible/stretchEndEligible in-tx; code rotation swaps
//   beachCodes + neighborCodes sentinels), ledger adjustment/debt
//   forgiveness on the user money doc + creditLedger append +
//   audit in one tx, systemMessages orderBy(createdAt desc) list
//   (fan-out write stays saga-blocked). Field-presence obligation:
//   the admin lists orderBy giftCards.issuedAt, promoCodes.createdAt,
//   systemMessages.createdAt, and adminAudit.createdAt (with explicit
//   __name__ desc tiebreak) — Firestore orderBy excludes docs missing
//   the field, so the migrator and every writer must always write
//   those stamps (a value, or explicit null), never omit them, or
//   rows silently vanish from the lists. systemMessages docs must
//   also carry legacyId, the numeric PG id listSystemMessages
//   returns and the handler Number()s — without it the day-string
//   doc id surfaces as NaN, so the migrator and the fan-out writer
//   must stamp it. Stats/redemptions/
//   referrals/bucks/search/detail/unlink/clear/refund/reports and
//   money.ledger wait (stubs.ts).
//   users/{userId}.notesSuspendedUntil (epoch ms | null) is the note
//   suspension flag — privacy-authoritative, maintained in-tx with its
//   audit line; notes/{noteId}.hiddenAt is the hide stamp. The hide
//   sweep queries hiddenAt == null, which excludes docs missing the
//   field — the migrator and every note writer must write explicit
//   hiddenAt: null for visible notes, never omit it.
// - beaches/{id}/pet/current, wildFeed/{species}, petFeedLog/{paddedFedAt}_
//   {feederId}, snack/current; users/{id}/petBag/{legacyId} +
//   users/{id}.petBagNextId counter (wave 6 pets; firestorePets.ts
//   header has the full shape + bagTotals maintenance rule).
// - pushSubscriptions/{hash(endpoint)} { userId, sessionHash,
//   platform, endpoint, p256dh, auth, tz, createdAt, generation },
//   users/{id}/private/pushState { lastPushAt, claimId, claimedAt }
//   (the push lock doc claim/recheck/block/setPrefs serialize on),
//   users/{id}/private/notifyPrefs, users/{id}/pushClaims/{claimId}
//   (claim-token record; targets cleared on terminal transitions) —
//   wave 7, shapes in firestorePush.ts. Inbox pushedAt must be an
//   explicit null on every entry or due/candidate queries miss it.
// - Wave 7 live + shore: beach doc here_until/viewed_until/
//   owner_seen_at/copied_from (explicit nulls), events subcollection
//   beaches/{id}/events/{logId} { fromAt, toAt, tides, sandMoved,
//   lost, brought, checkpoint, createdAt } (30d prune in applyCatchUp,
//   TTL backstop; createdAt always numeric — applyCatchUp writes it,
//   migrator populates from PG created_at — or awaySummary's range
//   query and the prune both miss the doc; awaySummary's exact scan
//   is bounded by that 30d window, firestoreFinal.ts header), tide
//   checkpoint via checkpointSlots/{beachId}_tide
//   sentinel -> users/{owner}/checkpoints/{id} + sand subdoc. Shore
//   reads scan publicEligible beaches + collection-group starFirst
//   where active == true (owner self-star subtracted in app; index
//   CG starFirst(active, at)); uniqueItems.ownerId explicit null
//   when unowned or the guide finder query misses the doc.
// - Wave 9b final remainder (firestoreFinal.ts header has the full
//   shapes): neighborRequests docs, pier/current + pier_attached,
//   away events aggregate, code sentinel rotation, dev grant lots.
// - Blob wave (firestoreBlobs.ts header has the full shapes):
//   content-addressed GCS BlobRefs for submission/merch bytes, sand in
//   sand/current { sand, blobSha256, bytes }, checkpoint counters on
//   the user doc, submissionRate window doc, meta legacy-id seqs.
//   writeOnto/copyBeach/checkpoint/putCheckpoint landed there.
// - Wave 9a gameplay part 1 (firestoreGameplay.ts header has the
//   full shapes): checkpoint metadata + checkpointSlots sentinel
//   { owner, ownerId, createdAt }, castleDesigns/{hash(name)},
//   pullState/{pool}, pulls log, private/digState, guideSteps/{step},
//   referrals/{inviteeId}, itemSubmissionSessions/{tokenHash}.
//   Indexes: pulls(pool, createdAt desc), referrals(inviterId,
//   createdAt), itemSubmissionSessions(expiresAt) for the sweep.
// - users/{userId}/receipts/{sha256(requestId)}: idempotency receipt,
//   written in the same transaction as the balance/ledger mutation when
//   the caller supplies ctx.requestId, bound to actor + operation +
//   payload digest (plan §3.1; actor is ctx.actorId, null when the
//   caller is the subject user themselves). Replay returns the stored delta without re-applying;
//   same requestId with a different payload is a conflict. Without a
//   requestId, credit has exactly Postgres' semantics today: no
//   idempotency beyond the transaction itself.
//
// Transaction contract (store.ts): command bodies are pure given
// CommandContext — the one generated value (ledger doc id when no
// requestId) is minted before runTransaction, so a callback re-run
// rewrites the same doc instead of duplicating it. Reads all precede
// writes. `transact` composes exemplars in one runTransaction; nested
// transact joins the ambient transaction, matching pg.ts.

import { createHash, randomUUID } from 'node:crypto';
import { FieldPath, type DocumentReference, type Firestore, type Transaction } from '@google-cloud/firestore';
import { BUCK, centsToBucks } from '../bucks.js';
import { beachAllowance } from '../limits.js';
import { beachJson, normalizeCode, ratingShown, type NodeRow, type Side } from '../shore.js';
import { endOfWalk, shoreWalk } from './shoreWalk.js';
import { FIRESTORE_NOT_IMPLEMENTED_COMMANDS, stubArea } from './stubs.js';
import { firestorePayments } from './firestorePayments.js';
import { firestorePets } from './firestorePets.js';
import { firestoreGameplay } from './firestoreGameplay.js';
import { firestoreFinal } from './firestoreFinal.js';
import { firestorePush } from './firestorePush.js';
import { firestoreBlobs } from './firestoreBlobs.js';
import { blobSha256, type BlobStore } from './blobStore.js';
import { StoreError } from './types.js';
import { nothingGrew, saveShort, type Short } from '../checkpoints.js';
import { SECTION_ROWS } from '../sections.js';
import { LEADERBOARD_RISING_HALF_LIFE, LEADERBOARD_RISING_WINDOW, type AdminSubmissionDetail, type BeechStore, type Catalog, type CommandContext, type CreatorOffer, type InboxEntry, type InboxSummary, type InventoryRow, type LeaderboardEntry, type MerchLineRow, type MerchOrderRow, type MerchStatus, type MyBeach, type SandSave, type ShoreListRow, type UnitOfWork } from './store.js';

const sha256 = (s: string): string => createHash('sha256').update(s).digest('hex');

/** Append-log doc id: zero-padded epoch ms so ID order is chronological. */
const logId = (now: number, unique: string): string =>
  `${String(now).padStart(15, '0')}_${sha256(unique).slice(0, 32)}`;

interface UserMoney {
  creditCents?: number;
  debtCents?: number;
}

/** Contention exhaustion is retryable, never a domain conflict
    (types.ts). Firestore ABORTED = gRPC code 10. Non-ABORTED errors
    pass through unchanged. */
function mapAborted(e: unknown, what: string): unknown {
  if ((e as { code?: number }).code === 10) {
    return new StoreError('retryable', `${what} aborted under contention; safe to retry with the same requestId`);
  }
  return e;
}

export function createFirestoreStore(
  db: Firestore, ambientTx?: Transaction, opts: { blobStore?: BlobStore } = {},
): BeechStore {
  const userRef = (userId: string): DocumentReference => db.collection('users').doc(userId);

  const get = async (ref: DocumentReference) => (ambientTx ? ambientTx.get(ref) : ref.get());

  const beachRow = (id: string, d: Record<string, unknown>, codeFallback = ''): NodeRow => ({
    id,
    name: String(d.name ?? ''),
    beach_name: String(d.beach_name ?? ''),
    owner_id: String(d.owner_id ?? ''),
    code: String(d.code ?? codeFallback),
    created_at: String(d.created_at ?? ''),
    location: (d.location as string | null) ?? null,
    updated_at: (d.updated_at as string | null) ?? null,
    version: (d.version as string | number) ?? 0,
    on_shore: Boolean(d.on_shore),
    saved: Boolean(d.saved),
    pier: Boolean(d.pier),
    sections: (d.sections as string | null) ?? null,
    rating_count: (d.rating_count as string | number) ?? 0,
    rating_avg: (d.rating_avg as string | number | null) ?? null,
  });

  // --- beaches CRUD + shoreWalk helpers (wave 4) ---
  const beachRef = (beachId: string) => db.collection('beaches').doc(beachId);
  /** Stretch-end keyset key: (created_at, id) as one sortable string.
      Both parts are immutable, so writers never maintain it after create. */
  const stretchKeyOf = (createdAt: string | number, id: string) =>
    `${String(Number(createdAt)).padStart(15, '0')}_${id}`;
  const queryGet = async (
    q: { get: () => Promise<{ docs: { id: string; ref: DocumentReference; data: () => unknown }[] }> },
  ): Promise<{ docs: { id: string; ref: DocumentReference; data: () => unknown }[] }> =>
    ambientTx ? (ambientTx.get(q as never) as Promise<{ docs: { id: string; ref: DocumentReference; data: () => unknown }[] }>) : q.get();

  /** Neighbor point-get via the beach doc's denorm (plan §4.6). A
      dangling denorm (neighbor deleted, saga not yet swept) reads as
      no neighbor, matching PG's JOIN. */
  const linkedFs = async (beachId: string, side: Side): Promise<NodeRow | null> => {
    if (!validId(beachId)) return null;
    const doc = await get(beachRef(beachId));
    if (!doc.exists) return null;
    const neighborId = ((doc.data() as Doc).neighbors as Doc | undefined)?.[side] as string | null | undefined;
    if (!neighborId || !validId(neighborId)) return null;
    const neighbor = await get(beachRef(neighborId));
    return neighbor.exists ? beachRow(neighbor.id, neighbor.data() as Doc) : null;
  };

  /** Stretch-end keyset over stretchEndEligible (plan §4.6): the PG
      ENDS predicate as a maintained boolean, (created_at, id) order as
      stretchKey. Same wrap/enter-at-end semantics as pgBeaches. */
  const nextStretchFs = async (at: NodeRow, dir: Side): Promise<NodeRow | null> => {
    const r = await endOfWalk(linkedFs, at, 'right');
    const key = stretchKeyOf(r.created_at, r.id);
    const ends = () => db.collection('beaches').where('stretchEndEligible', '==', true);
    if (dir === 'left') {
      const after = await queryGet(ends().where('stretchKey', '>', key).orderBy('stretchKey', 'asc').limit(1));
      const wrap = after.docs.length ? after : await queryGet(ends().orderBy('stretchKey', 'asc').limit(1));
      const doc = wrap.docs[0];
      return doc && doc.id !== r.id ? beachRow(doc.id, doc.data() as Doc) : null;
    }
    const before = await queryGet(ends().where('stretchKey', '<', key).orderBy('stretchKey', 'desc').limit(1));
    const wrap = before.docs.length ? before : await queryGet(ends().orderBy('stretchKey', 'desc').limit(1));
    const doc = wrap.docs[0];
    return doc && doc.id !== r.id ? endOfWalk(linkedFs, beachRow(doc.id, doc.data() as Doc), 'left') : null;
  };

  /** Owner's beach docs, home first then oldest (PG ORDER BY home DESC,
      created_at; sorted here — the set is allowance-bounded, merged
      accounts aside, and no composite index is needed). */
  const ownerBeaches = async (userId: string): Promise<{ id: string; data: Doc }[]> => {
    const snap = await queryGet(db.collection('beaches').where('owner_id', '==', userId));
    return snap.docs
      .map((d) => ({ id: d.id, data: d.data() as Doc }))
      .sort((x, y) => {
        const home = Number(Boolean(y.data.home)) - Number(Boolean(x.data.home));
        return home !== 0 ? home : Number(x.data.created_at ?? 0) - Number(y.data.created_at ?? 0);
      });
  };

  const myBeachOf = async (id: string, d: Doc, userId: string): Promise<MyBeach> => {
    const [left, right] = await Promise.all([linkedFs(id, 'left'), linkedFs(id, 'right')]);
    return {
      id,
      code: String(d.code ?? ''),
      name: String(d.beach_name ?? ''),
      home: Boolean(d.home),
      onShore: Boolean(d.on_shore),
      location: (d.location as string | null) ?? null,
      updatedAt: d.updated_at === null || d.updated_at === undefined ? null : Number(d.updated_at),
      items: (d.items as Record<string, number>) ?? {},
      left: left ? { ...beachJson(left), yours: left.owner_id === userId } : null,
      right: right ? { ...beachJson(right), yours: right.owner_id === userId } : null,
      pierSite: Boolean(d.pier_site),
      pier: d.pier_attached ? (d.pier_site ? ('active' as const) : ('paused' as const)) : null,
      sections: d.sections ? String(d.sections).split(',') : [],
      sectionsRev: Number(d.sections_rev ?? 0),
    };
  };

  // --- comms helpers (wave 3) ---
  type Doc = Record<string, unknown>;
  const inboxCol = (userId: string) => userRef(userId).collection('inbox');
  const blocksCol = (userId: string) => userRef(userId).collection('blocks');
  const foldId = (kind: string, beachId: string, day: string) => `fold_${kind}_${beachId}_${day}`;
  const validId = (id: string) => !!id && !id.includes('/');

  /** Drop undefined fields (recursively) from a payload: JSON.stringify
      drops them on Postgres, but the Firestore client rejects undefined
      values (no ignoreUndefinedProperties) — e.g. neighbor_linked's
      { code: undefined } when the actor's beach is gone. */
  const stripUndefined = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map((el) => (el === undefined ? null : stripUndefined(el))); // JSON parity
    if (v !== null && typeof v === 'object') {
      const out: Doc = {};
      for (const [k, val] of Object.entries(v as Doc)) {
        if (val !== undefined) out[k] = stripUndefined(val);
      }
      return out;
    }
    return v;
  };

  /** Blocked actor ids for a recipient, read through tx when composing. */
  const blockedSet = async (userId: string, tx?: Transaction): Promise<Set<string>> => {
    const snap = tx ? await tx.get(blocksCol(userId)) : ambientTx ? await ambientTx.get(blocksCol(userId)) : await blocksCol(userId).get();
    return new Set(snap.docs.map((d) => d.id));
  };

  /** Newest visible entry (blocked filtered before limit, §2.7): page
      seq-desc past blocked actors until one visible entry or the end. */
  const latestVisible = async (
    userId: string,
    blocked: Set<string>,
    tx?: Transaction,
  ): Promise<{ id: number; kind: string; actorId: string | null } | null> => {
    let q = inboxCol(userId).orderBy('seq', 'desc').limit(30);
    for (;;) {
      const snap = tx ? await tx.get(q) : ambientTx ? await ambientTx.get(q) : await q.get();
      if (!snap.docs.length) return null;
      for (const d of snap.docs) {
        const v = d.data() as Doc;
        const actorId = (v.actorId as string | null) ?? null;
        if (actorId && blocked.has(actorId)) continue;
        return { id: Number(v.seq), kind: String(v.kind), actorId };
      }
      if (snap.docs.length < 30) return null;
      q = inboxCol(userId).orderBy('seq', 'desc').startAfter(snap.docs[snap.docs.length - 1]).limit(30);
    }
  };

  const summaryOf = async (userId: string): Promise<InboxSummary> => {
    if (!validId(userId)) return { unread: 0, latest: null };
    const [userDoc, blocked] = await Promise.all([get(userRef(userId)), blockedSet(userId)]);
    const unread = Number((userDoc.data() as Doc | undefined)?.unreadInboxCount ?? 0);
    const latest = await latestVisible(userId, blocked);
    let name: string | null = null;
    if (latest?.actorId && validId(latest.actorId)) {
      const actor = await get(userRef(latest.actorId));
      name = actor.exists ? String((actor.data() as Doc).name ?? '').trim() || null : null;
    }
    return { unread, latest: latest ? { id: latest.id, kind: latest.kind, name } : null };
  };

  /** Plan an inbox write inside a tx whose reads are already done:
      allocate the next seq, compute the visible-unread delta, and
      return the writes. `existing` is the fold doc being updated, or
      null for a fresh entry. Counter/seq live on the recipient doc,
      so concurrent inbox writers to one recipient serialize there —
      the same doc money.credit contends on (plan §4.4 shape). */
  const planInboxWrite = (a: {
    userId: string;
    userData: Doc;
    existing: Doc | null;
    ref: DocumentReference;
    fields: Doc;
    actorId: string | null;
    blocked: Set<string>;
    now: number;
    /** Extra fields for the recipient user doc, merged into the same
        update (one write to the doc per tx). */
    userPatch?: Doc;
  }): { seq: number; apply: (tx: Transaction) => void } => {
    const seq = Number(a.userData.inboxSeq ?? 0) + 1;
    const wasVisibleUnread =
      a.existing !== null &&
      (a.existing.readAt ?? null) === null &&
      !((a.existing.actorId as string | null) && a.blocked.has(a.existing.actorId as string));
    const isVisibleUnread = !(a.actorId && a.blocked.has(a.actorId));
    const unread = Number(a.userData.unreadInboxCount ?? 0) + (isVisibleUnread ? 1 : 0) - (wasVisibleUnread ? 1 : 0);
    return {
      seq,
      apply: (tx) => {
        tx.update(userRef(a.userId), { inboxSeq: seq, unreadInboxCount: unread, ...(a.userPatch ?? {}) });
        tx.set(a.ref, {
          payload: {},
          ...(a.existing ?? {}),
          ...a.fields,
          seq,
          actorId: a.actorId,
          count: a.existing ? Number(a.existing.count ?? 1) + 1 : 1,
          createdAt: a.now,
          readAt: null,
          pushedAt: a.existing ? ((a.existing.pushedAt as number | null) ?? null) : null,
        });
      },
    };
  };

  const runTx = async <T>(what: string, apply: (tx: Transaction) => Promise<T>): Promise<T> => {
    if (ambientTx) return apply(ambientTx);
    try {
      return await db.runTransaction(apply);
    } catch (e) {
      throw mapAborted(e, what);
    }
  };

  // --- live + shore helpers (wave 7) ---
  /** Public beaches (publicEligible denorm = on_shore AND saved).
      Privacy-authoritative: PG-served until cutover; this scan is the
      shape proof; read cost is this public set plus every active
      starFirst doc in starScores below (plan §4.6). */
  const publicBeaches = async (): Promise<{ id: string; data: Doc }[]> => {
    const snap = await queryGet(db.collection('beaches').where('publicEligible', '==', true));
    return snap.docs.map((d) => ({ id: d.id, data: d.data() as Doc }));
  };
  /** Star scores from active starFirst docs (collection group;
      Appendix C index starFirst(active, at)): owner self-stars
      excluded, recent/velocity decayed at read time. The beach doc
      `stars` counter is not used — it includes self-stars and cannot
      derive recent/velocity. */
  const starScores = async (
    now: number, windowMs: number, halfLifeMs: number,
  ): Promise<Map<string, { stars: number; recent: number; velocity: number; perUser: Map<string, number> }>> => {
    const snap = await queryGet(db.collectionGroup('starFirst').where('active', '==', true));
    const byBeach = new Map<string, { stars: number; recent: number; velocity: number; perUser: Map<string, number> }>();
    for (const d of snap.docs) {
      const parts = d.ref.path.split('/');
      const userId = parts[1];
      const beachId = d.id;
      const at = Number((d.data() as Doc).at ?? 0);
      let entry = byBeach.get(beachId);
      if (!entry) {
        entry = { stars: 0, recent: 0, velocity: 0, perUser: new Map() };
        byBeach.set(beachId, entry);
      }
      // Owner exclusion needs the beach's owner; record per-user
      // contributions and subtract the owner's in shoreRowOf.
      entry.perUser.set(userId, at);
      entry.stars += 1;
      if (at > now - windowMs) {
        entry.recent += 1;
        entry.velocity += Math.pow(0.5, Math.max(0, now - at) / halfLifeMs);
      }
    }
    return byBeach;
  };
  const shoreRowOf = (
    id: string, d: Doc,
    scores: Map<string, { stars: number; recent: number; velocity: number; perUser: Map<string, number> }>,
    now: number, windowMs: number, halfLifeMs: number,
  ): ShoreListRow => {
    const entry = scores.get(id);
    let { stars, recent, velocity } = entry ?? { stars: 0, recent: 0, velocity: 0 };
    const ownerAt = entry?.perUser?.get(String(d.owner_id ?? ''));
    if (ownerAt !== undefined) {
      stars -= 1;
      if (ownerAt > now - windowMs) {
        recent -= 1;
        velocity -= Math.pow(0.5, Math.max(0, now - ownerAt) / halfLifeMs);
      }
    }
    return {
      ...beachRow(id, d),
      // PIER_SHOWN parity: attached and on a pier site.
      pier: Boolean(d.pier_attached) && Boolean(d.pier_site),
      stars, recent, velocity,
    };
  };
  // --- leaderboard velocity counters (gaps wave) ---
  const decayedVelocity = (d: Doc, now: number): number =>
    Number(d.velocity ?? 0) *
    Math.pow(0.5, Math.max(0, now - Number(d.velocityAt ?? now)) / LEADERBOARD_RISING_HALF_LIFE);
  const velocityContribution = (at: number, now: number): number =>
    Math.pow(0.5, Math.max(0, now - at) / LEADERBOARD_RISING_HALF_LIFE);
  /** Beach-doc patch for a favorite appearing (+1) or vanishing (-1):
      stars counts every favorite; leaderStars/recentStars/velocity
      exclude the owner's own star (PG leaderboard parity). Recent/
      velocity move only when the contribution is counted: on star,
      when the first-star time is inside the rising window; on unstar,
      when the stored velocityCounted flag says the contribution is
      still in the counters (a star can cross the window before
      expireRisingStars runs — recomputing from `at` there would leak
      recentStars/velocity permanently). velocityCounted on starFirst
      records that for expiry. */
  const starCounterPatch = (
    d: Doc, userId: string, at: number, now: number, delta: 1 | -1,
    countedOverride?: boolean,
  ): { patch: Doc; counted: boolean } => {
    const patch: Doc = { stars: Number(d.stars ?? 0) + delta };
    const counted = userId !== String(d.owner_id ?? '')
      && (countedOverride ?? at > now - LEADERBOARD_RISING_WINDOW);
    if (userId !== String(d.owner_id ?? '')) {
      patch.leaderStars = Number(d.leaderStars ?? 0) + delta;
      if (counted) {
        patch.recentStars = Number(d.recentStars ?? 0) + delta;
        patch.velocity = decayedVelocity(d, now) + delta * velocityContribution(at, now);
        patch.velocityAt = now;
      }
    }
    return { patch, counted };
  };
  const stretchEligibleOf = (d: Doc, neighbors: Doc): boolean =>
    Boolean(d.on_shore) && !neighbors.right && (Boolean(d.saved) || Boolean(neighbors.left));
  /** Clear both neighbor denorm ends + stretch eligibility in a tx
      whose reads are done. Returns whether a link stood on `side`. */
  const unlinkDenorm = (
    tx: Transaction,
    beachId: string,
    side: Side,
    beach: { exists: boolean; data: () => unknown },
    neighbor: { exists: boolean; data: () => unknown } | null,
    neighborId: string | null,
  ): boolean => {
    if (!beach.exists || !neighborId) return false;
    const d = beach.data() as Doc;
    const neighbors = { ...(((d.neighbors as Doc | undefined) ?? {}) as Doc), [side]: null };
    tx.update(beachRef(beachId), {
      neighbors, stretchEndEligible: stretchEligibleOf(d, neighbors),
    });
    if (neighbor?.exists) {
      const nd = neighbor.data() as Doc;
      const nNeighbors = ((nd.neighbors as Doc | undefined) ?? {}) as Doc;
      const opposite = side === 'left' ? 'right' : 'left';
      if (nNeighbors[opposite] === beachId) {
        const cleared = { ...nNeighbors, [opposite]: null };
        tx.update(beachRef(neighborId), {
          neighbors: cleared, stretchEndEligible: stretchEligibleOf(nd, cleared),
        });
      }
    }
    return true;
  };
  const byIdAsc = (x: { id: string }, y: { id: string }) => (x.id < y.id ? -1 : x.id > y.id ? 1 : 0);
  // PG `ORDER BY b.updated_at DESC` (shoreList/search) puts nulls
  // FIRST; only sitemap says NULLS LAST (handled there, not here).
  const updatedDesc = (x: ShoreListRow, y: ShoreListRow) => {
    if (x.updated_at === null) return y.updated_at === null ? 0 : -1;
    if (y.updated_at === null) return 1;
    return Number(y.updated_at) - Number(x.updated_at);
  };


  // --- catalog helpers (wave 4): submission doc -> snake_case row DTOs ---
  // An unlinked submission (no product/item) is not an offer, so offerOf
  // returns null where PG's offerById returns the row with null
  // product_id/item_id (CreatorOffer's non-null fields are a type lie on
  // that PG path — see store.ts). Harmless: the sole offerById caller
  // rejects an unlinked row in matches() either way, and offers/
  // offerForProduct only ever surface linked rows on both backends.
  const offerOf = (d: Doc): CreatorOffer | null =>
    d.productId && d.itemId
      ? {
          id: String(d.id), submitter_user_id: String(d.submitterUserId),
          product_id: String(d.productId), item_id: String(d.itemId),
          approved_price_cents: (d.approvedPriceCents as number | null) ?? null,
          for_sale: Boolean(d.forSale),
          status: d.status as CreatorOffer['status'],
        }
      : null;
  const creatorSubmissionRow = (d: Doc) => ({
    id: String(d.id), name: String(d.name), status: String(d.status),
    approved_name: ((d.approvedItem as Doc | null)?.name as string | undefined) ?? null,
    approved_price_cents: (d.approvedPriceCents as number | null) ?? null,
    for_sale: Boolean(d.forSale),
    approved_frequency: (d.approvedFrequency as string | null) ?? null,
    sales_count: Number(d.salesCount ?? 0),
    total_credit_earned_cents: Number(d.totalCreditEarnedCents ?? 0),
    created_at: String(d.createdAt),
  });
  const adminSubmissionRow = (d: Doc) => ({
    id: String(d.id), name: String(d.name), status: String(d.status),
    submitter_beach_code: String(d.submitterBeachCode),
    proposed_price_cents: Number(d.proposedPriceCents),
    proposed_frequency: String(d.proposedFrequency),
    created_at: String(d.createdAt),
  });
  const adminSubmissionDetail = (d: Doc): AdminSubmissionDetail => ({
    ...adminSubmissionRow(d),
    slug: String(d.slug), description: String(d.description ?? ''),
    behavior: String(d.behavior), size_min: Number(d.sizeMin), size_max: Number(d.sizeMax),
    fixed_size: Boolean(d.fixedSize), frequency_note: String(d.frequencyNote ?? ''),
    asset_format: String(d.assetFormat), asset_filename: String(d.assetFilename),
    asset_size: Number(d.assetSize),
    asset_summary: (d.assetSummary as Record<string, unknown>) ?? {},
    has_preview: Boolean(d.hasPreview), terms_version: String(d.termsVersion),
    terms_accepted_at: String(d.termsAcceptedAt),
    approved_price_cents: (d.approvedPriceCents as number | null) ?? null,
    for_sale: Boolean(d.forSale),
    approved_frequency: (d.approvedFrequency as string | null) ?? null,
    approved_item: (d.approvedItem as Record<string, unknown> | null) ?? null,
    product_id: (d.productId as string | null) ?? null,
    item_id: (d.itemId as string | null) ?? null,
    replacement_filename: (d.replacementFilename as string | null) ?? null,
    admin_note: (d.adminNote as string | null) ?? null,
    sales_count: Number(d.salesCount ?? 0),
    total_credit_earned_cents: Number(d.totalCreditEarnedCents ?? 0),
    reviewed_by: (d.reviewedBy as string | null) ?? null,
    reviewed_at: d.reviewedAt == null ? null : String(d.reviewedAt),
  });

  // --- save/editor + inventory helpers (wave 5) ---
  const sandRef = (beachId: string) => beachRef(beachId).collection('sand').doc('current');
  /** sand/current doc: bytes + hash/size so the migrator/verifier
      blob reconciliation sees runtime writes too (plan §4.5). */
  const sandDoc = (bytes: Uint8Array): Doc => ({
    sand: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength),
    blobSha256: blobSha256(bytes),
    bytes: bytes.byteLength,
  });
  const leaseRef = (beachId: string) => beachRef(beachId).collection('lease').doc('sim');
  const editSessionRef = (userId: string) => userRef(userId).collection('private').doc('editSession');
  const inventoryCol = (userId: string) => userRef(userId).collection('inventory');

  /** Sand bytes off a doc field: Buffer/Uint8Array as written here, or
      a Firestore Bytes value (toUint8Array) as read back from real
      Firestore. */
  const sandBytes = (v: unknown): Uint8Array | null => {
    if (v instanceof Uint8Array) return new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
    const to = (v as { toUint8Array?: () => Uint8Array } | null)?.toUint8Array;
    return typeof to === 'function' ? to.call(v) : null;
  };

  type Lot = { id: string; data: Doc };
  const lotsOf = async (userId: string, tx?: Transaction): Promise<Lot[]> => {
    if (!validId(userId)) return [];
    const snap = tx ? await tx.get(inventoryCol(userId)) : await queryGet(inventoryCol(userId));
    return snap.docs.map((d) => ({ id: d.id, data: d.data() as Doc }));
  };
  const liveLots = (lots: Lot[], now: number): Lot[] =>
    lots.filter(
      (l) => Number(l.data.quantity ?? 0) > 0 && (l.data.expiresAt == null || Number(l.data.expiresAt) > now),
    );
  const ownedCountsOf = (lots: Lot[], now: number): Record<string, number> => {
    const out: Record<string, number> = {};
    for (const l of liveLots(lots, now)) {
      const item = String(l.data.itemId ?? '');
      if (item) out[item] = (out[item] ?? 0) + Number(l.data.quantity);
    }
    return out;
  };
  const sectionsOf = (d: Doc): string[] => (d.sections ? String(d.sections).split(',') : []);
  /** itemsElsewhere over beach docs: other beaches' items maps, plus
      pier/section placed counts across ALL beaches (target included —
      PG's quirk, preserved). */
  const itemsElsewhereOf = (
    beaches: { id: string; data: Doc }[],
    exceptBeachId: string,
  ): Record<string, number> => {
    const out: Record<string, number> = {};
    let piers = 0;
    for (const b of beaches) {
      if (b.id !== exceptBeachId) {
        for (const [k, v] of Object.entries((b.data.items as Record<string, number>) ?? {})) {
          out[k] = (out[k] ?? 0) + Number(v);
        }
      }
      if (b.data.pier_attached) piers++;
      for (const t of sectionsOf(b.data)) out[t] = (out[t] ?? 0) + 1;
    }
    if (piers) out.pier = (out.pier ?? 0) + piers;
    return out;
  };
  const ownerBeachesTx = async (
    userId: string,
    tx?: Transaction,
  ): Promise<{ id: string; data: Doc }[]> => {
    if (!validId(userId)) return [];
    const q = db.collection('beaches').where('owner_id', '==', userId);
    const snap = tx ? await tx.get(q) : await queryGet(q);
    return snap.docs.map((d) => ({ id: d.id, data: d.data() as Doc }));
  };
  const placedShortOf = (
    stored: Record<string, number>,
    placed: Record<string, number>,
    lots: Lot[],
    beaches: { id: string; data: Doc }[],
    beachId: string,
    now: number,
  ): Short[] => {
    if (nothingGrew(placed, stored)) return [];
    return saveShort(placed, stored, ownedCountsOf(lots, now), itemsElsewhereOf(beaches, beachId));
  };
  const sectionCountsOf = (
    lots: Lot[],
    beaches: { id: string; data: Doc }[],
    sectionIds: readonly string[],
    now: number,
  ): { owned: Record<string, number>; placed: Record<string, number> } => {
    const ownedAll = ownedCountsOf(lots, now);
    const owned: Record<string, number> = {};
    for (const id of sectionIds) if (ownedAll[id]) owned[id] = ownedAll[id];
    const placed: Record<string, number> = {};
    for (const b of beaches) for (const t of sectionsOf(b.data)) placed[t] = (placed[t] ?? 0) + 1;
    return { owned, placed };
  };
  const pierCountsOf = (
    lots: Lot[],
    beaches: { id: string; data: Doc }[],
    now: number,
  ): { owned: number; placed: number } => ({
    owned: ownedCountsOf(lots, now).pier ?? 0,
    placed: beaches.filter((b) => b.data.pier_attached).length,
  });

  // --- merch helpers (wave 5): order doc -> snake_case row DTO ---
  const merchOrderRef = (orderId: string) => db.collection('merchOrders').doc(orderId);
  const merchOrderRow = (id: string, d: Doc): MerchOrderRow => ({
    id,
    status: d.status as MerchStatus,
    stripe_session: String(d.stripeSession ?? ''),
    payment_intent: (d.paymentIntent as string | null) ?? null,
    subtotal_cents: Number(d.subtotalCents ?? 0),
    shipping_cents: Number(d.shippingCents ?? 0),
    total_cents: (d.totalCents as number | null) ?? null,
    email: (d.email as string | null) ?? null,
    recipient: (d.recipient as Record<string, unknown> | null) ?? null,
    claim: (d.claim as string | null) ?? null,
    tracking: (d.tracking as MerchOrderRow['tracking']) ?? null,
    created_at: String(d.createdAt ?? ''),
  });
  const merchLineRow = (d: Doc): MerchLineRow => ({
    id: String(d.legacyId ?? ''),
    product: String(d.product ?? ''),
    label: String(d.label ?? ''),
    choice: (d.choice as Record<string, unknown>) ?? {},
    parts: (d.parts as Record<string, Record<string, unknown>> | null) ?? null,
    quantity: Number(d.quantity ?? 0),
    unit_cents: Number(d.unitCents ?? 0),
    beach_name: (d.beachName as string | null) ?? null,
    print_key: (d.printKey as string | null) ?? null,
  });
  const merchLinesOf = async (orderId: string): Promise<MerchLineRow[]> => {
    const snap = await queryGet(merchOrderRef(orderId).collection('lines').orderBy('legacyId', 'asc'));
    return snap.docs.map((d) => merchLineRow(d.data() as Doc));
  };
  /** Conditional order transition in one tx (the PG UPDATE ... WHERE
      status ... RETURNING shape): read the doc, decide, write — a
      racing transition serializes on the doc and the loser re-reads
      the winner's status and no-ops, exactly the PG row lock. */
  const merchTransition = async (
    what: string,
    orderId: string,
    decide: (d: Doc) => { patch: Doc; extra?: (tx: Transaction) => void } | null,
  ): Promise<boolean> => {
    if (!validId(orderId)) return false;
    return runTx(what, async (tx) => {
      const doc = await tx.get(merchOrderRef(orderId));
      if (!doc.exists) return false;
      const step = decide(doc.data() as Doc);
      if (!step) return false;
      tx.update(merchOrderRef(orderId), step.patch);
      step.extra?.(tx);
      return true;
    });
  };

  const gameplay = firestoreGameplay(db, { runTx, get, queryGet, userRef, beachRef, validId, sha256, ambientTx });
  const blobs = firestoreBlobs(db, {
    blobStore: opts.blobStore, ambientTx, runTx, get, userRef, beachRef,
    validId, sha256, sandBytes, ownerBeachesTx, lotsOf, liveLots, ownedCountsOf,
    itemsElsewhereOf, blockedSet, planInboxWrite, stretchKeyOf,
  });
  const final = firestoreFinal(db, {
    runTx, get, queryGet, userRef, beachRef, validId, sha256, beachRow,
    planInboxWrite, blockedSet, inboxCol, ownerBeachesTx, lotsOf, pierCountsOf,
    stripUndefined,
  });

  const store: BeechStore = {
    accounts: {
      ...stubArea('accounts', FIRESTORE_NOT_IMPLEMENTED_COMMANDS),
      // Identity sentinel + user doc in one read-only snapshot, matching
      // PG's JOIN: a dangling identity (user deleted) reads as null.
      findByIdentity: async (_ctx, { provider, sub }) => {
        if (!validId(provider) || !sub) return null;
        const readBoth = async (txGet: typeof get) => {
          const identity = await txGet(db.collection('identities').doc(`${provider}_${sha256(sub)}`));
          const userId = identity.data()?.userId as string | undefined;
          if (!userId || !validId(userId)) return null;
          return txGet(userRef(userId));
        };
        const doc = ambientTx
          ? await readBoth(get)
          : await db.runTransaction((tx) => readBoth((ref) => tx.get(ref)), { readOnly: true });
        if (!doc || !doc.exists) return null;
        const d = doc.data() as Doc;
        return { id: doc.id, name: String(d.name ?? ''), nameChosen: Boolean(d.nameChosen) };
      },
      // Atomic attempt: identity + neighbor-code + beach-code sentinels
      // and the user doc are one read set, so a collision returns its
      // outcome with no partial writes (PG throws for the same retry).
      createAccount: async (ctx, a) => {
        if (!validId(a.id) || !validId(a.provider) || !a.sub || !validId(a.neighborCode)) {
          throw new StoreError('conflict', 'accounts.createAccount id/provider/code is not a document id');
        }
        const identityRef = db.collection('identities').doc(`${a.provider}_${sha256(a.sub)}`);
        const neighborRef = db.collection('neighborCodes').doc(a.neighborCode);
        const beachCodeRef = db.collection('beachCodes').doc(a.neighborCode);
        return runTx('accounts.createAccount', async (tx) => {
          const [identity, neighbor, beachCode, user] = await tx.getAll(identityRef, neighborRef, beachCodeRef, userRef(a.id));
          if (identity.exists) return { status: 'identity-taken' as const };
          if (neighbor.exists || beachCode.exists || user.exists) return { status: 'code-taken' as const };
          tx.set(userRef(a.id), {
            name: a.name, nameChosen: false, neighborCode: a.neighborCode, email: a.email,
            provider: a.provider, providerSub: a.sub, createdAt: ctx.now, sessionGeneration: 0,
            creditCents: 0, debtCents: 0,
          });
          tx.set(identityRef, {
            provider: a.provider, sub: a.sub, userId: a.id, createdAt: ctx.now,
            appleRefreshToken: null, appleClientId: null,
          });
          tx.set(neighborRef, { userId: a.id });
          return { status: 'created' as const, profile: { id: a.id, name: a.name, nameChosen: false } };
        });
      },
      // Home beach doc + beachCodes sentinel, created only when the
      // beach doc is missing (PG ON CONFLICT DO NOTHING on the PK).
      // A sentinel naming another beach is that same conflict: succeed
      // silently without a home beach, never fail the sign-in. When
      // the beach doc exists but its sentinel is missing (migration
      // gap), repair the sentinel so byCode heals on the next sign-in.
      ensureHomeBeach: async (_ctx, { userId }) => {
        if (!validId(userId)) return;
        const beachRef = db.collection('beaches').doc(userId);
        await runTx('accounts.ensureHomeBeach', async (tx) => {
          const [beach, user] = await tx.getAll(beachRef, userRef(userId));
          if (!user.exists) return;
          const u = user.data() as Doc;
          const code = String((beach.exists ? (beach.data() as Doc).code : u.neighborCode) ?? '');
          if (!validId(code)) return;
          const sentinelRef = db.collection('beachCodes').doc(code);
          const sentinel = await tx.get(sentinelRef);
          if (sentinel.exists && (sentinel.data() as Doc).beachId !== userId) return;
          if (!beach.exists) {
            tx.set(beachRef, {
              name: String(u.name ?? ''), beach_name: '', owner_id: userId, code,
              created_at: String(u.createdAt ?? ''), location: null, updated_at: null,
              version: 0, on_shore: true, saved: false, pier: false, sections: null,
              rating_count: 0, rating_avg: null, home: true,
            });
          }
          if (!sentinel.exists) tx.set(sentinelRef, { beachId: userId });
        });
      },
      refreshProviderName: async (_ctx, { userId, name }) => {
        if (!validId(userId)) return null;
        return runTx('accounts.refreshProviderName', async (tx) => {
          const user = await tx.get(userRef(userId));
          if (!user.exists) return null;
          const d = user.data() as Doc;
          if (name && !d.nameChosen) {
            tx.update(userRef(userId), { name });
            return name;
          }
          return String(d.name ?? '');
        });
      },
      refreshVerifiedEmail: async (_ctx, { userId, email }) => {
        if (!validId(userId)) return;
        await runTx('accounts.refreshVerifiedEmail', async (tx) => {
          const user = await tx.get(userRef(userId));
          if (user.exists && (user.data() as Doc).email !== email) tx.update(userRef(userId), { email });
        });
      },
      // Session + user in one snapshot; a generation mismatch (merge
      // freeze bumped the user) reads as no session. Expiry is the
      // caller's call, as on PG.
      sessionUser: async (_ctx, { tokenHash }) => {
        if (!validId(tokenHash)) return null;
        const readBoth = async (txGet: typeof get) => {
          const session = await txGet(db.collection('sessions').doc(tokenHash));
          if (!session.exists) return null;
          const s = session.data() as Doc;
          const userId = s.userId as string | undefined;
          if (!userId || !validId(userId)) return null;
          const user = await txGet(userRef(userId));
          return { s, user };
        };
        const found = ambientTx
          ? await readBoth(get)
          : await db.runTransaction((tx) => readBoth((ref) => tx.get(ref)), { readOnly: true });
        if (!found || !found.user.exists) return null;
        const u = found.user.data() as Doc;
        if (Number(found.s.sessionGeneration ?? 0) !== Number(u.sessionGeneration ?? 0)) return null;
        return { id: found.user.id, name: String(u.name ?? ''), expiresAt: Number(found.s.expiresAt) };
      },
      startSession: async (ctx, { userId, tokenHash, ttlMs }) => {
        if (!validId(userId) || !validId(tokenHash)) {
          throw new StoreError('conflict', 'accounts.startSession id/tokenHash is not a document id');
        }
        const expiresAt = ctx.now + ttlMs;
        const sessionRef = db.collection('sessions').doc(tokenHash);
        await runTx('accounts.startSession', async (tx) => {
          const [user, existing] = await tx.getAll(userRef(userId), sessionRef);
          if (!user.exists) throw new StoreError('not-found', 'accounts.startSession user does not exist');
          // PG's PK insert throws on a duplicate token hash; never
          // silently reassign an existing session to another user.
          if (existing.exists) throw new StoreError('conflict', 'accounts.startSession token hash already exists');
          tx.set(sessionRef, {
            userId, createdAt: ctx.now, expiresAt,
            sessionGeneration: Number((user.data() as Doc).sessionGeneration ?? 0),
            expireAt: new Date(expiresAt),
          });
        });
      },
      pruneExpiredSessions: async (ctx, { userId }) => {
        if (!validId(userId)) return;
        const expired = () =>
          db.collection('sessions').where('userId', '==', userId).where('expiresAt', '<', ctx.now);
        // Ambient: batches cannot commit separately, so the deletes join
        // the caller's transaction — write set bounded by that
        // composition (the user's expired sessions), as markRead's is.
        if (ambientTx) {
          const snap = await ambientTx.get(expired());
          for (const d of snap.docs) ambientTx.delete(d.ref);
          return;
        }
        for (;;) {
          const deleted = await runTx('accounts.pruneExpiredSessions', async (tx) => {
            const snap = await tx.get(expired().limit(500));
            for (const d of snap.docs) tx.delete(d.ref);
            return snap.docs.length;
          });
          if (deleted < 500) break;
        }
      },
      listSessions: async (_ctx, { userId }) => {
        if (!validId(userId)) return [];
        const q = db.collection('sessions').where('userId', '==', userId);
        const snap = ambientTx ? await ambientTx.get(q) : await q.get();
        return snap.docs
          .map((d) => {
            const v = d.data() as Doc;
            return { tokenHash: d.id, createdAt: Number(v.createdAt), expiresAt: Number(v.expiresAt) };
          })
          .sort((x, y) => y.createdAt - x.createdAt || x.tokenHash.localeCompare(y.tokenHash));
      },
      endSession: async (_ctx, { tokenHash }) => {
        if (!validId(tokenHash)) return;
        const ref = db.collection('sessions').doc(tokenHash);
        if (ambientTx) ambientTx.delete(ref);
        else await runTx('accounts.endSession', async (tx) => tx.delete(ref));
      },
      getProfile: async (_ctx, { userId }) => {
        if (!validId(userId)) return null;
        const doc = await get(userRef(userId));
        return doc.exists ? { id: doc.id, name: String((doc.data() as Doc).name ?? '') } : null;
      },
      updateProfile: async (_ctx, { userId, name }) => {
        if (!validId(userId)) return null;
        return runTx('accounts.updateProfile', async (tx) => {
          const user = await tx.get(userRef(userId));
          if (!user.exists) return null;
          tx.update(userRef(userId), { name, nameChosen: true });
          return { id: userId, name };
        });
      },
      attachIdentity: async (ctx, { userId, provider, sub }) => {
        if (!validId(userId) || !validId(provider) || !sub) {
          throw new StoreError('conflict', 'accounts.attachIdentity id/provider is not a document id');
        }
        const ref = db.collection('identities').doc(`${provider}_${sha256(sub)}`);
        return runTx('accounts.attachIdentity', async (tx) => {
          const [existing, user] = await tx.getAll(ref, userRef(userId));
          if (existing.exists) {
            return (existing.data() as Doc).userId === userId ? ('already-mine' as const) : ('owned-by-other' as const);
          }
          // PG's FK rejects a dangling identity; one left behind would
          // block a later legitimate attach as owned-by-other.
          if (!user.exists) throw new StoreError('not-found', 'accounts.attachIdentity user does not exist');
          tx.set(ref, {
            provider, sub, userId, createdAt: ctx.now,
            appleRefreshToken: null, appleClientId: null,
          });
          return 'attached' as const;
        });
      },
      listIdentities: async (_ctx, { userId }) => {
        if (!validId(userId)) return [];
        const q = db.collection('identities').where('userId', '==', userId);
        const snap = ambientTx ? await ambientTx.get(q) : await q.get();
        return snap.docs.map((d) => String((d.data() as Doc).provider)).sort();
      },
      identitySub: async (_ctx, { userId, provider }) => {
        if (!validId(userId)) return null;
        const q = db.collection('identities').where('userId', '==', userId).where('provider', '==', provider);
        const snap = ambientTx ? await ambientTx.get(q) : await q.get();
        return snap.docs[0] ? String((snap.docs[0].data() as Doc).sub) : null;
      },
      storeAppleRefreshToken: async (_ctx, { sub, clientId, refreshToken }) => {
        if (!sub) return;
        const ref = db.collection('identities').doc(`apple_${sha256(sub)}`);
        await runTx('accounts.storeAppleRefreshToken', async (tx) => {
          const existing = await tx.get(ref);
          if (existing.exists) tx.update(ref, { appleRefreshToken: refreshToken, appleClientId: clientId });
        });
      },
      appleRevocationTokens: async (_ctx, { userId }) => {
        if (!validId(userId)) return [];
        const q = db.collection('identities').where('userId', '==', userId).where('provider', '==', 'apple');
        const snap = ambientTx ? await ambientTx.get(q) : await q.get();
        return snap.docs.flatMap((d) => {
          const v = d.data() as Doc;
          return v.appleRefreshToken && v.appleClientId
            ? [{ refreshToken: String(v.appleRefreshToken), clientId: String(v.appleClientId) }]
            : [];
        });
      },
      // Own prior codes replaced; expired codes elsewhere are TTL's job
      // (PG sweeps them here — lookup/consume check expiry either way,
      // so the difference is unobservable). Write set ≤500/tx: priors
      // beyond 499 (only reachable via migration/concurrent issue —
      // steady state is ≤1) drain in 499-delete batches before the
      // final tx deletes the rest and sets the new code. Composed into
      // an ambient transact, batches cannot commit separately, so all
      // priors are read before any write in the one tx (write set then
      // bounded by the caller's composition, as markRead's is).
      issueLinkCode: async (ctx, { userId, codeHash, ttlMs }) => {
        if (!validId(userId) || !validId(codeHash)) {
          throw new StoreError('conflict', 'accounts.issueLinkCode id/codeHash is not a document id');
        }
        const expiresAt = ctx.now + ttlMs;
        const ref = db.collection('accountLinkCodes').doc(codeHash);
        const ownQuery = () => db.collection('accountLinkCodes').where('userId', '==', userId);
        const checkExisting = (existing: { exists: boolean; data: () => unknown }) => {
          if (!existing.exists) return;
          const v = existing.data() as Doc;
          if (v.userId !== userId && Number(v.expiresAt) > ctx.now) {
            throw new StoreError('conflict', 'accounts.issueLinkCode code hash already issued');
          }
        };
        // PG's FK rejects a code for a deleted user; a dangling code
        // would consume to a ghost userId in the merge.
        const checkUser = (user: { exists: boolean }) => {
          if (!user.exists) throw new StoreError('not-found', 'accounts.issueLinkCode user does not exist');
        };
        if (ambientTx) {
          await runTx('accounts.issueLinkCode', async (tx) => {
            const [own, existing, user] = await Promise.all([tx.get(ownQuery()), tx.get(ref), tx.get(userRef(userId))]);
            checkUser(user);
            checkExisting(existing);
            for (const d of own.docs) tx.delete(d.ref);
            tx.set(ref, { userId, createdAt: ctx.now, expiresAt, expireAt: new Date(expiresAt) });
          });
          return { expiresAt };
        }
        for (;;) {
          const done = await runTx('accounts.issueLinkCode', async (tx) => {
            const [own, existing, user] = await Promise.all([
              tx.get(ownQuery().limit(500)), tx.get(ref), tx.get(userRef(userId)),
            ]);
            checkUser(user);
            checkExisting(existing);
            if (own.docs.length === 500) {
              for (const d of own.docs.slice(0, 499)) tx.delete(d.ref);
              return false;
            }
            for (const d of own.docs) tx.delete(d.ref);
            tx.set(ref, { userId, createdAt: ctx.now, expiresAt, expireAt: new Date(expiresAt) });
            return true;
          });
          if (done) break;
        }
        return { expiresAt };
      },
      lookupLinkCode: async (_ctx, { codeHash }) => {
        if (!validId(codeHash)) return null;
        const doc = await get(db.collection('accountLinkCodes').doc(codeHash));
        if (!doc.exists) return null;
        const v = doc.data() as Doc;
        return { userId: String(v.userId), expiresAt: Number(v.expiresAt) };
      },
      consumeLinkCode: async (ctx, { codeHash }) => {
        if (!validId(codeHash)) return null;
        const ref = db.collection('accountLinkCodes').doc(codeHash);
        return runTx('accounts.consumeLinkCode', async (tx) => {
          const doc = await tx.get(ref);
          if (!doc.exists) return null;
          const v = doc.data() as Doc;
          if (Number(v.expiresAt) <= ctx.now) return null;
          tx.delete(ref);
          return String(v.userId);
        });
      },
      claimEditSession: async (ctx, { userId, token }) => {
        if (!validId(userId)) throw new StoreError('conflict', 'accounts.claimEditSession user id is not a document id');
        const ref = userRef(userId).collection('private').doc('editSession');
        return runTx('accounts.claimEditSession', async (tx) => {
          const [user, prev] = await tx.getAll(userRef(userId), ref);
          if (!user.exists) throw new StoreError('not-found', 'accounts.claimEditSession user does not exist');
          // Sampled after the serializing read-set, not at handler time,
          // so lock contention does not stale the timestamps.
          const now = ctx.nowAfterLock?.() ?? ctx.now;
          tx.set(ref, { token, createdAt: now, lastSeenAt: now });
          return { wasEditing: prev.exists };
        });
      },
      checkEditSession: async (ctx, { userId, token, touch }) => {
        if (!validId(userId)) return false;
        const ref = userRef(userId).collection('private').doc('editSession');
        if (!touch) {
          const doc = await get(ref);
          return doc.exists && (doc.data() as Doc).token === token;
        }
        return runTx('accounts.checkEditSession', async (tx) => {
          const doc = await tx.get(ref);
          const active = doc.exists && (doc.data() as Doc).token === token;
          if (active) tx.update(ref, { lastSeenAt: ctx.nowAfterLock?.() ?? ctx.now });
          return active;
        });
      },
      isNewAccount: async (ctx, { userId, freeTextAfterMs }) => {
        // Missing/invalid reads as NOT new, matching PG's created_at ?? 0.
        if (!validId(userId)) return false;
        const doc = await get(userRef(userId));
        return ctx.now - Number((doc.data() as Doc | undefined)?.created_at ?? 0) < freeTextAfterMs;
      },
      ...final.accounts,
    } as BeechStore['accounts'],
    beaches: {
      ...stubArea('beaches', FIRESTORE_NOT_IMPLEMENTED_COMMANDS),
      ...gameplay.beaches,
      ...final.beaches,
      ...blobs.beaches,
      // Sentinel beachCodes/{code} -> beaches/{beachId}; two point reads
      // in ONE read-only transaction (or the ambient tx), so a rename/
      // re-code between the reads cannot pair a stale sentinel with a
      // beach that no longer carries the code — same snapshot, matching
      // PG's single-statement JOIN. No query, no composite index.
      // Missing sentinel or dangling sentinel (beach deleted) reads as
      // null, matching PG.
      byCode: async (_ctx, { code: raw }) => {
        const code = normalizeCode(raw ?? '');
        if (code.length !== 6) return null;
        const readBoth = async (txGet: typeof get) => {
          const sentinel = await txGet(db.collection('beachCodes').doc(code));
          const beachId = sentinel.data()?.beachId as string | undefined;
          if (!beachId) return null;
          return txGet(db.collection('beaches').doc(beachId));
        };
        const doc = ambientTx
          ? await readBoth(get)
          : await db.runTransaction((tx) => readBoth((ref) => tx.get(ref)), { readOnly: true });
        if (!doc || !doc.exists) return null;
        return beachRow(doc.id, doc.data() as Record<string, unknown>, code);
      },
      // Point read of beaches/{beachId}; same projection as byCode.
      // Empty/slash ids read as null, matching PG's no-row result —
      // Firestore doc() would throw on '' and treat 'a/b' as a path.
      byId: async (_ctx, { beachId }) => {
        if (!beachId || beachId.includes('/')) return null;
        const doc = await get(db.collection('beaches').doc(beachId));
        if (!doc.exists) return null;
        return beachRow(doc.id, doc.data() as Record<string, unknown>);
      },
      // Star: favorite + starFirst + beach stars counter + folded owner
      // inbox row, one tx (PG: one statement). Fold only on first-ever
      // star, suppressed when the owner blocked the starrer; re-star
      // after unstar restores favorite/counter/active but never
      // re-notifies. Write set: <=5 docs.
      star: async (ctx, { userId, beachId, ownerId, day }) => {
        if (!validId(userId) || !validId(beachId) || !validId(ownerId)) return;
        const favRef = userRef(userId).collection('favorites').doc(beachId);
        const firstRef = userRef(userId).collection('starFirst').doc(beachId);
        const beachRef = db.collection('beaches').doc(beachId);
        const foldRef = inboxCol(ownerId).doc(foldId('star', beachId, day));
        await runTx('beaches.star', async (tx) => {
          const [fav, first, beach, owner, blocked, fold] = await Promise.all([
            tx.get(favRef),
            tx.get(firstRef),
            tx.get(beachRef),
            tx.get(userRef(ownerId)),
            blockedSet(ownerId, tx),
            tx.get(foldRef),
          ]);
          const at = first.exists ? Number((first.data() as Doc).at ?? ctx.now) : ctx.now;
          const counter = !fav.exists && beach.exists
            ? starCounterPatch(beach.data() as Doc, userId, at, ctx.now, 1)
            : null;
          if (!fav.exists) tx.set(favRef, { createdAt: ctx.now });
          if (!first.exists) {
            tx.set(firstRef, { at: ctx.now, active: true, velocityCounted: counter?.counted ?? false });
          } else if ((first.data() as Doc).active === false || !fav.exists) {
            tx.update(firstRef, { active: true, velocityCounted: counter?.counted ?? false });
          }
          if (counter) tx.update(beachRef, counter.patch);
          if (!first.exists && owner.exists && !blocked.has(userId)) {
            planInboxWrite({
              userId: ownerId,
              userData: owner.data() as Doc,
              existing: fold.exists ? (fold.data() as Doc) : null,
              ref: foldRef,
              fields: { kind: 'star', beachId, day, itemId: null, shells: null, noteId: null },
              actorId: userId,
              blocked,
              now: ctx.now,
            }).apply(tx);
          }
        });
      },
      // Delete the favorite, flip starFirst.active off (at preserved),
      // decrement the beach stars counter — one tx, reads first. Counter
      // moves only when a favorite actually existed, so a repeat unstar
      // is a no-op exactly as on Postgres. Write set: <=3 docs.
      unstar: async (ctx, { userId, beachId }) => {
        if (!userId || userId.includes('/') || !beachId || beachId.includes('/')) return;
        const favRef = userRef(userId).collection('favorites').doc(beachId);
        const firstRef = userRef(userId).collection('starFirst').doc(beachId);
        const beachRef = db.collection('beaches').doc(beachId);
        const apply = async (tx: Transaction): Promise<void> => {
          const [fav, first, beach] = await tx.getAll(favRef, firstRef, beachRef);
          if (fav.exists) tx.delete(favRef);
          if (first.exists && ((first.data() as Doc).active !== false || fav.exists)) {
            tx.update(firstRef, { active: false, velocityCounted: false });
          }
          if (fav.exists && beach.exists) {
            // No clamp at 0: counters are exact, and a negative value
            // is drift reconciliation must see, not silently mask.
            // A legacy/migrated starFirst without velocityCounted is
            // treated as counted iff its at is inside the window (the
            // migrator stamps the flag; this covers pre-flag docs).
            const at = first.exists ? Number((first.data() as Doc).at ?? ctx.now) : ctx.now;
            const counted = first.exists
              ? ((first.data() as Doc).velocityCounted as boolean | undefined)
                ?? (at > ctx.now - LEADERBOARD_RISING_WINDOW)
              : false;
            const { patch } = starCounterPatch(beach.data() as Doc, userId, at, ctx.now, -1, counted);
            tx.update(beachRef, patch);
          }
        };
        if (ambientTx) return apply(ambientTx);
        try {
          await db.runTransaction(apply);
        } catch (e) {
          throw mapAborted(e, 'beaches.unstar');
        }
      },
      // Favorites newest-first (cap 200, as PG), beach docs batch-read in
      // favorite order; a favorite whose beach is gone is skipped (PG's
      // JOIN drops it the same way). PG applies LIMIT 200 after the JOIN,
      // so page through favorites until 200 existing beaches are
      // collected or favorites run out — capping the favorites read at
      // 200 first would return fewer than PG when a gone beach sits in
      // the newest 200.
      listFavorites: async (_ctx, { userId }) => {
        if (!userId || userId.includes('/')) return [];
        const rows: NodeRow[] = [];
        let q = userRef(userId).collection('favorites').orderBy('createdAt', 'desc').limit(200);
        for (;;) {
          const snap = ambientTx ? await ambientTx.get(q) : await q.get();
          if (!snap.docs.length) break;
          const refs = snap.docs.map((d) => db.collection('beaches').doc(d.id));
          const docs = ambientTx ? await ambientTx.getAll(...refs) : await db.getAll(...refs);
          for (const d of docs) {
            if (d.exists && rows.length < 200) rows.push(beachRow(d.id, d.data() as Record<string, unknown>));
          }
          if (rows.length >= 200 || snap.docs.length < 200) break;
          q = userRef(userId)
            .collection('favorites')
            .orderBy('createdAt', 'desc')
            .startAfter(snap.docs[snap.docs.length - 1])
            .limit(200);
        }
        return rows;
      },
      // Create iff beachCount < allowance, one tx: beach doc + beachCodes
      // sentinel + counter. Sentinel/beach already present throws
      // conflict so the caller retries with a fresh code (PG unique
      // violation parity). Merged over-allowance: count >= allowance
      // is 'no-room', exactly as PG's count check. Write set: 3 docs.
      create: async (ctx, { id, ownerId, code, name, location, allowance }) => {
        const sentinelRef = db.collection('beachCodes').doc(code);
        return runTx('beaches.create', async (tx) => {
          const [userDoc, sentinel, existing] = await tx.getAll(userRef(ownerId), sentinelRef, beachRef(id));
          if (!userDoc.exists) throw new StoreError('not-found', 'beaches.create owner does not exist');
          const userData = userDoc.data() as Doc;
          if (Number(userData.beachCount ?? 0) >= allowance) return 'no-room' as const;
          if (sentinel.exists || existing.exists) {
            throw new StoreError('conflict', 'beaches.create code already taken');
          }
          tx.set(beachRef(id), {
            name: String(userData.name ?? ''),
            beach_name: name,
            owner_id: ownerId,
            code,
            created_at: ctx.now,
            location: location === '' ? null : location,
            updated_at: null,
            version: 0,
            on_shore: true,
            saved: false,
            pier: false,
            sections: null,
            rating_count: 0,
            rating_avg: null,
            stars: 0,
            leaderStars: 0,
            recentStars: 0,
            velocity: 0,
            velocityAt: ctx.now,
            home: false,
            items: {},
            sections_rev: 0,
            pier_attached: false,
            pier_site: false,
            neighbors: { left: null, right: null },
            stretchEndEligible: false,
            stretchKey: stretchKeyOf(ctx.now, id),
            publicEligible: false,
          });
          tx.set(sentinelRef, { beachId: id });
          tx.update(userRef(ownerId), { beachCount: Number(userData.beachCount ?? 0) + 1 });
          return 'created' as const;
        });
      },
      // Name/location on the beach doc; home flip rewrites the owner's
      // beach docs' home flags in the same tx (only differing docs are
      // written; PG updates every row, same resulting state). Caller
      // resolved ownership; a beach that isn't the caller's is a no-op.
      updateMine: async (_ctx, { userId, beachId, name, location, home }) => {
        if (!validId(userId) || !validId(beachId)) return;
        await runTx('beaches.updateMine', async (tx) => {
          const doc = await tx.get(beachRef(beachId));
          if (!doc.exists || (doc.data() as Doc).owner_id !== userId) return;
          const mine = home === true ? await tx.get(db.collection('beaches').where('owner_id', '==', userId)) : null;
          const patch: Doc = {};
          if (name !== undefined) patch.beach_name = name;
          if (location !== undefined) patch.location = location;
          if (home === true) patch.home = true;
          if (Object.keys(patch).length) tx.update(beachRef(beachId), patch);
          if (mine) {
            for (const d of mine.docs) {
              if (d.id !== beachId && (d.data() as Doc).home === true) tx.update(d.ref, { home: false });
            }
          }
        });
      },
      listMine: async (_ctx, { userId }) => {
        if (!validId(userId)) return [];
        return Promise.all((await ownerBeaches(userId)).map(({ id, data }) => myBeachOf(id, data, userId)));
      },
      count: async (_ctx, { userId }) => {
        if (!validId(userId)) return 0;
        const doc = await get(userRef(userId));
        return Number((doc.data() as Doc | undefined)?.beachCount ?? 0);
      },
      // Allowance from live extra-beach lots (PG SUM over inventory
      // item 'beach', unexpired), capped by limits.beachAllowance.
      allowance: async (ctx, { userId }) => {
        if (!validId(userId)) return beachAllowance(0);
        const lots = await lotsOf(userId);
        const extra = liveLots(lots, ctx.now)
          .filter((l) => l.data.itemId === 'beach')
          .reduce((n, l) => n + Number(l.data.quantity ?? 0), 0);
        return beachAllowance(extra);
      },
      // Atomic mutual link: both beach docs in the tx read set are
      // the serialization point (PG row locks); denorms +
      // stretchEndEligible move together, obsolete requests (PG
      // cleanup predicate) delete in the same tx up to the 500-write
      // cap, remainder drains after commit in <=499 batches by the
      // captured ids only (later asks are the ask handler's check).
      // Ambient composition over the cap throws retryable rather
      // than silently leaving requests PG would have deleted.
      linkNeighbors: async (_ctx, { a, side, b }) => {
        if (!validId(a) || !validId(b) || a === b) return 'taken' as const;
        const opposite = side === 'left' ? 'right' : 'left';
        const requestsCol = db.collection('neighborRequests');
        const obsolete = (r: Doc): boolean =>
          (r.fromBeach === a && (r.side === side || r.toBeach === b)) ||
          (r.fromBeach === b && (r.side === opposite || r.toBeach === a)) ||
          (r.toBeach === a && r.side === opposite) ||
          (r.toBeach === b && r.side === side);
        let remainder: string[] = [];
        const outcome = await runTx('beaches.linkNeighbors', async (tx) => {
          const [docA, docB, fromA, fromB, toA, toB] = await Promise.all([
            tx.get(beachRef(a)),
            tx.get(beachRef(b)),
            tx.get(requestsCol.where('fromBeach', '==', a)),
            tx.get(requestsCol.where('fromBeach', '==', b)),
            tx.get(requestsCol.where('toBeach', '==', a)),
            tx.get(requestsCol.where('toBeach', '==', b)),
          ]);
          if (!docA.exists || !docB.exists) return 'taken' as const;
          const dA = docA.data() as Doc;
          const dB = docB.data() as Doc;
          const nA = ((dA.neighbors as Doc | undefined) ?? {}) as Doc;
          const nB = ((dB.neighbors as Doc | undefined) ?? {}) as Doc;
          // Already neighbors on either side (PG paired check is
          // side-agnostic): a.left=b / b.right=a asked as a.right->b
          // is 'already', not a second link on the free sides.
          if (nA.left === b || nA.right === b || nB.left === a || nB.right === a) {
            return 'already' as const;
          }
          if (nA[side] || nB[opposite]) return 'taken' as const;
          const seen = new Set<string>();
          const doomed: { id: string; ref: DocumentReference }[] = [];
          for (const snap of [fromA, fromB, toA, toB]) {
            for (const d of snap.docs) {
              if (seen.has(d.id) || !obsolete(d.data() as Doc)) continue;
              seen.add(d.id);
              doomed.push({ id: d.id, ref: d.ref });
            }
          }
          if (ambientTx && doomed.length > 498) {
            throw new StoreError('retryable', 'beaches.linkNeighbors request cleanup exceeds ambient tx write cap; retry uncomposed');
          }
          const neighborsA = { ...nA, [side]: b };
          const neighborsB = { ...nB, [opposite]: a };
          tx.update(beachRef(a), {
            neighbors: neighborsA, stretchEndEligible: stretchEligibleOf(dA, neighborsA),
          });
          tx.update(beachRef(b), {
            neighbors: neighborsB, stretchEndEligible: stretchEligibleOf(dB, neighborsB),
          });
          for (const d of doomed.slice(0, 498)) tx.delete(d.ref);
          remainder = doomed.slice(498).map((d) => d.id);
          return 'linked' as const;
        });
        // Drain captured remainder (non-ambient only; ambient threw
        // above). Each batch re-reads by id so a request re-asked
        // after the link (same deterministic id, new toBeach) is not
        // deleted unless it still matches the obsolete predicate.
        while (remainder.length) {
          const batch = remainder.splice(0, 499);
          await runTx('beaches.linkNeighbors.cleanup', async (tx) => {
            const docs = await tx.getAll(...batch.map((id) => requestsCol.doc(id)));
            for (const d of docs) {
              if (d.exists && obsolete(d.data() as Doc)) tx.delete(d.ref);
            }
          });
        }
        return outcome;
      },
      // Both denorm ends + stretch eligibility + my request, one tx
      // (PG: two DELETEs; a missing beach/neighbor is a no-op there
      // too — the request delete still runs).
      unlinkNeighbor: async (_ctx, { beachId, side }) => {
        if (!validId(beachId)) return;
        await runTx('beaches.unlinkNeighbor', async (tx) => {
          const beach = await tx.get(beachRef(beachId));
          const neighborId = beach.exists
            ? (((beach.data() as Doc).neighbors as Doc | undefined)?.[side] as string | null | undefined) ?? null
            : null;
          const [neighbor, request] = await Promise.all([
            neighborId && validId(neighborId) ? tx.get(beachRef(neighborId)) : Promise.resolve(null),
            tx.get(db.collection('neighborRequests').doc(`${beachId}_${side}`)),
          ]);
          unlinkDenorm(tx, beachId, side, beach, neighbor, neighborId);
          if (request.exists) tx.delete(request.ref);
        });
      },
      resolveMine: async (_ctx, { userId, beachId }) => {
        if (!validId(userId)) return null;
        if (beachId) {
          if (!validId(beachId)) return null;
          const doc = await get(beachRef(beachId));
          return doc.exists && (doc.data() as Doc).owner_id === userId ? beachId : null;
        }
        const mine = await ownerBeaches(userId);
        return mine[0]?.id ?? userId;
      },
      // Beach doc + sand/current in one snapshot (read-only tx or the
      // ambient tx): metadata and bytes from the same save.
      loadSand: async (_ctx, { beachId, includeSand }) => {
        if (!validId(beachId)) return null;
        const readBoth = async (txGet: typeof get) => {
          const beach = await txGet(beachRef(beachId));
          // Light probe: metadata only, skip the sand/current blob read.
          const sand = beach.exists && includeSand !== false ? await txGet(sandRef(beachId)) : null;
          return { beach, sand };
        };
        const { beach, sand } = ambientTx
          ? await readBoth(get)
          : await db.runTransaction((tx) => readBoth((ref) => tx.get(ref)), { readOnly: true });
        if (!beach.exists) return null;
        const d = beach.data() as Doc;
        const out: SandSave = {
          location: (d.location as string | null) ?? null,
          nx: Number(d.nx ?? 0),
          ny: Number(d.ny ?? 0),
          version: Number(d.version ?? 0),
          updatedAt: d.updated_at == null ? null : Number(d.updated_at),
          epoch: Number(d.epoch ?? 0),
          simulatedUntil: d.simulated_until == null ? null : Number(d.simulated_until),
          items: (d.items as Record<string, number>) ?? {},
          sand: sand?.exists ? sandBytes((sand.data() as Doc).sand) : null,
        };
        return out;
      },
      // One tx, reads first: beach doc, fencing doc (lease or edit
      // session — the serializing read set, so a claim/takeover aborts
      // and retries this save rather than landing between check and
      // write), owner's beaches + inventory lots for within-bag
      // validation. Lease renewal commits even on over-bag/restored,
      // as on Postgres. A missing beach reads not-found before any
      // lease write, so no dangling lease/sim subdoc (Postgres' lease
      // INSERT would FK-throw in that race; the handler resolved
      // ownership first, so this is the deleted-mid-save corner).
      // Write set: beach doc + sand/current + <=1 lease doc.
      saveSand: async (ctx, a) => {
        if (!validId(a.beachId) || !validId(a.userId)) return { status: 'not-found' as const };
        return runTx('beaches.saveSand', async (tx) => {
          const insideNow = ctx.nowAfterLock?.() ?? ctx.now;
          const [beach, fence, beaches, lots] = await Promise.all([
            tx.get(beachRef(a.beachId)),
            tx.get(a.leaseHolder ? leaseRef(a.beachId) : editSessionRef(a.userId)),
            ownerBeachesTx(a.userId, tx),
            lotsOf(a.userId, tx),
          ]);
          if (a.leaseHolder) {
            const cur = fence.exists ? (fence.data() as Doc) : null;
            if (cur && cur.holder !== a.leaseHolder && Number(cur.expiresAt ?? 0) > insideNow) {
              return { status: 'leased' as const };
            }
            if (!beach.exists) return { status: 'not-found' as const };
            tx.set(leaseRef(a.beachId), { holder: a.leaseHolder, expiresAt: insideNow + a.leaseTtlMs });
          } else if (!fence.exists || (fence.data() as Doc).token !== a.editToken) {
            return { status: 'fenced' as const };
          }
          const d = beach.exists ? (beach.data() as Doc) : null;
          const short = placedShortOf(
            (d?.items as Record<string, number>) ?? {}, a.items, lots, beaches, a.beachId, insideNow,
          );
          if (short.length) return { status: 'over-bag' as const, short };
          if (!d) return { status: 'not-found' as const };
          if (a.epoch !== null && Number(d.epoch ?? 0) > a.epoch) return { status: 'restored' as const };
          const version = Number(d.version ?? 0) + 1;
          const neighbors = (d.neighbors as Doc | undefined) ?? {};
          tx.update(beachRef(a.beachId), {
            location: a.location,
            nx: a.nx,
            ny: a.ny,
            version,
            updated_at: ctx.now,
            items: a.items,
            simulated_until: insideNow,
            saved: true,
            // ENDS/public eligibility flip on saved (wave 4 obligation):
            // after a save, saved is true, so both reduce to on_shore
            // (stretch end also needs no right neighbor).
            publicEligible: Boolean(d.on_shore),
            stretchEndEligible: Boolean(d.on_shore) && !neighbors.right,
          });
          tx.set(sandRef(a.beachId), sandDoc(a.sand));
          return { status: 'saved' as const, version, epoch: Number(d.epoch ?? 0) };
        });
      },
      // One tx: edit-session fencing doc + beach doc (sections_rev
      // compare-and-set) + owner's beaches/lots for placed-vs-owned.
      // Writes the sections denorm (comma string + rev) and the
      // sections/{row} docs together; every unused slot up to
      // SECTION_ROWS is deleted, not just slots past the denorm's
      // length, so a drifted row doc cannot survive (Postgres'
      // DELETE-all). Write set: beach doc + <=4 row sets + <=4 stale
      // row deletes.
      saveSections: async (ctx, a) => {
        if (!validId(a.beachId) || !validId(a.userId)) return { status: 'not-found' as const };
        return runTx('beaches.saveSections', async (tx) => {
          const [fence, beach, beaches, lots] = await Promise.all([
            tx.get(editSessionRef(a.userId)),
            tx.get(beachRef(a.beachId)),
            ownerBeachesTx(a.userId, tx),
            lotsOf(a.userId, tx),
          ]);
          if (!fence.exists || (fence.data() as Doc).token !== a.editToken) {
            return { status: 'fenced' as const };
          }
          if (!beach.exists) return { status: 'not-found' as const };
          const d = beach.data() as Doc;
          if (Number(d.sections_rev ?? 0) !== a.rev) return { status: 'stale-rev' as const };
          const { owned, placed } = sectionCountsOf(lots, beaches, a.sectionIds, ctx.nowAfterLock?.() ?? ctx.now);
          const mineHere = sectionsOf(d);
          const count = (list: string[], t: string) => list.filter((x) => x === t).length;
          for (const t of new Set(a.rows)) {
            if ((placed[t] ?? 0) - count(mineHere, t) + count(a.rows, t) > (owned[t] ?? 0)) {
              return { status: 'over-bag' as const };
            }
          }
          const now = ctx.nowAfterLock?.() ?? ctx.now;
          const rev = Number(d.sections_rev ?? 0) + 1;
          tx.update(beachRef(a.beachId), {
            sections: a.rows.length ? a.rows.join(',') : null,
            sections_rev: rev,
          });
          const sectionsCol = beachRef(a.beachId).collection('sections');
          a.rows.forEach((itemId, row) => {
            tx.set(sectionsCol.doc(String(row)), { itemId, ownerId: a.userId, placedAt: now });
          });
          for (let row = a.rows.length; row < SECTION_ROWS; row++) {
            tx.delete(sectionsCol.doc(String(row)));
          }
          return { status: 'saved' as const, rev };
        });
      },
      sectionCounts: async (ctx, { userId, sectionIds }) => {
        const [beaches, lots] = await Promise.all([ownerBeachesTx(userId), lotsOf(userId)]);
        return sectionCountsOf(lots, beaches, sectionIds, ctx.now);
      },
      pierCounts: async (ctx, { userId }) => {
        const [beaches, lots] = await Promise.all([ownerBeachesTx(userId), lotsOf(userId)]);
        return pierCountsOf(lots, beaches, ctx.now);
      },
      // Lease doc read+write in one tx; a missing beach throws
      // not-found (Postgres' sim_lease FK), never a dangling lease.
      takeLease: async (ctx, { beachId, holder, force, ttlMs }) => {
        if (!validId(beachId)) throw new StoreError('not-found', 'beaches.takeLease beach does not exist');
        return runTx('beaches.takeLease', async (tx) => {
          const [beach, lease] = await tx.getAll(beachRef(beachId), leaseRef(beachId));
          if (!beach.exists) throw new StoreError('not-found', 'beaches.takeLease beach does not exist');
          const cur = lease.exists ? (lease.data() as Doc) : null;
          if (cur && cur.holder !== holder && Number(cur.expiresAt ?? 0) > ctx.now && !force) {
            return { ok: false as const };
          }
          const expiresAt = ctx.now + ttlMs;
          tx.set(leaseRef(beachId), { holder, expiresAt });
          return { ok: true as const, expiresAt };
        });
      },
      giveUpLease: async (_ctx, { beachId, holder }) => {
        if (!validId(beachId)) return;
        await runTx('beaches.giveUpLease', async (tx) => {
          const lease = await tx.get(leaseRef(beachId));
          if (lease.exists && (lease.data() as Doc).holder === holder) tx.delete(leaseRef(beachId));
        });
      },
      leaseState: async (_ctx, { beachId }) => {
        if (!validId(beachId)) return null;
        const doc = await get(leaseRef(beachId));
        if (!doc.exists) return null;
        const d = doc.data() as Doc;
        return { holder: String(d.holder ?? ''), expiresAt: Number(d.expiresAt ?? 0) };
      },
      linkedNeighbor: async (_ctx, { beachId, side }) => linkedFs(beachId, side),
      // Beach doc + sand/current, saved only (live-sim catch-up input).
      liveState: async (_ctx, { beachId }) => {
        if (!validId(beachId)) return null;
        const readBoth = async (txGet: typeof get) => {
          const beach = await txGet(beachRef(beachId));
          const sand = beach.exists ? await txGet(sandRef(beachId)) : null;
          return { beach, sand };
        };
        const { beach, sand } = ambientTx
          ? await readBoth(get)
          : await db.runTransaction((tx) => readBoth((ref) => tx.get(ref)), { readOnly: true });
        if (!beach.exists) return null;
        const d = beach.data() as Doc;
        if (!d.saved || !sand?.exists) return null;
        const bytes = sandBytes((sand.data() as Doc).sand);
        if (!bytes) return null;
        return {
          ownerId: String(d.owner_id ?? ''),
          name: String(d.beach_name ?? ''),
          location: (d.location as string | null) ?? null,
          version: Number(d.version ?? 0),
          updatedAt: d.updated_at == null ? null : Number(d.updated_at),
          simulatedUntil: d.simulated_until == null ? null : Number(d.simulated_until),
          hereUntil: d.here_until == null ? null : Number(d.here_until),
          ownerSeenAt: d.owner_seen_at == null ? null : Number(d.owner_seen_at),
          sand: bytes,
        };
      },
      markSimulated: async (_ctx, { beachId, version, until }) => {
        if (!validId(beachId)) return;
        await runTx('beaches.markSimulated', async (tx) => {
          const beach = await tx.get(beachRef(beachId));
          if (beach.exists && Number((beach.data() as Doc).version ?? 0) === version) {
            tx.update(beachRef(beachId), { simulated_until: until });
          }
        });
      },
      // One tx under the version CAS: beach + sand/current, the tide
      // checkpoint slot (checkpointSlots/{beachId}_tide sentinel ->
      // users/{owner}/checkpoints/{id} + sand subdoc; never overwrite
      // one kept after ownerSeenAt), the beach event
      // (beaches/{id}/events/{logId}), and the owner's day-folded
      // tide inbox row (accumulated payload, pushedAt preserved by
      // planInboxWrite). The expired-event prune set is pre-read
      // (<=490) in the same tx; non-ambient remainder loops <=499.
      applyCatchUp: async (_ctx, a) => {
        if (!validId(a.beachId) || !validId(a.checkpoint.ownerId)) return null;
        const cp = a.checkpoint;
        const slotRef = db.collection('checkpointSlots').doc(`${a.beachId}_tide`);
        const eventsCol = beachRef(a.beachId).collection('events');
        const applied = await runTx('beaches.applyCatchUp', async (tx) => {
          // Prune set pre-read in the read phase (real Firestore:
          // reads before writes), capped so prune deletes + the
          // apply writes stay within the 500-write tx bound.
          const [beach, slot, owner, expired] = await Promise.all([
            tx.get(beachRef(a.beachId)),
            tx.get(slotRef),
            tx.get(userRef(cp.ownerId)),
            tx.get(eventsCol.where('createdAt', '<', a.pruneEventsBefore).limit(490)),
          ]);
          if (!beach.exists) return null;
          const d = beach.data() as Doc;
          if (!d.saved || Number(d.version ?? 0) !== a.version) return null;
          const slotOwner = slot.exists ? String((slot.data() as Doc).owner ?? '') : '';
          const existingCp = slotOwner && validId(slotOwner)
            ? await tx.get(userRef(cp.ownerId).collection('checkpoints').doc(slotOwner))
            : null;
          const foldRef = inboxCol(cp.ownerId).doc(foldId('tide', a.beachId, a.day));
          const [fold, blocked] = await Promise.all([tx.get(foldRef), blockedSet(cp.ownerId, tx)]);
          // Checkpoint counters (§4.4): tide bytes move on the owner
          // doc with the checkpoint write; absent counters derive by
          // scanning the checkpoints collection in the read phase.
          const ownerData = (owner.data() ?? {}) as Doc;
          let cpCounters: { named: number; bytes: number; tideBytes: number } | null = null;
          if (typeof ownerData.checkpointNamedCount === 'number' &&
              typeof ownerData.checkpointBytesUsed === 'number' &&
              typeof ownerData.checkpointTideBytes === 'number') {
            cpCounters = {
              named: ownerData.checkpointNamedCount,
              bytes: ownerData.checkpointBytesUsed,
              tideBytes: ownerData.checkpointTideBytes,
            };
          } else if (owner.exists) {
            const all = await tx.get(userRef(cp.ownerId).collection('checkpoints'));
            cpCounters = { named: 0, bytes: 0, tideBytes: 0 };
            for (const doc of all.docs) {
              const v = doc.data() as Doc;
              if (v.kind === 'named') cpCounters.named++;
              if (v.kind === 'tide') cpCounters.tideBytes += Number(v.bytes ?? 0);
              else cpCounters.bytes += Number(v.bytes ?? 0);
            }
          }
          const keepCheckpoint =
            a.keepBefore &&
            !(existingCp?.exists && Number((existingCp.data() as Doc).createdAt ?? 0) > a.ownerSeenAt);
          const checkpointId = keepCheckpoint ? cp.id : null;
          const version = a.version + 1;
          tx.update(beachRef(a.beachId), {
            nx: a.nx, ny: a.ny, items: a.items, version,
            epoch: Number(d.epoch ?? 0) + 1, simulated_until: a.until,
          });
          tx.set(sandRef(a.beachId), sandDoc(a.sand));
          if (keepCheckpoint) {
            const cpRef = userRef(cp.ownerId).collection('checkpoints').doc(cp.id);
            tx.set(cpRef, {
              id: cp.id, name: cp.name, kind: 'tide', source: 'beach',
              fromBeachId: a.beachId, fromName: cp.beachName, location: cp.location,
              nx: cp.nx, ny: cp.ny, bytes: cp.sand.byteLength,
              items: cp.items, objects: cp.objects, createdAt: a.until,
              originBeachId: a.beachId,
            });
            tx.set(cpRef.collection('sand').doc('current'), sandDoc(cp.sand));
            tx.set(slotRef, { owner: cp.id, ownerId: cp.ownerId, createdAt: a.until });
            // Delete the superseded checkpoint doc + sand in the same
            // tx (PG updates its single tide row in place; leaving the
            // old doc orphans a "Before the tide" + sand bytes per
            // kept catch-up). Only on replacement: when the
            // after-ownerSeenAt guard keeps the old checkpoint,
            // keepCheckpoint is false and nothing here runs. The two
            // deletes fit the write bound: 490 prune + ~9 apply.
            if (slotOwner && validId(slotOwner) && slotOwner !== cp.id) {
              const oldRef = userRef(cp.ownerId).collection('checkpoints').doc(slotOwner);
              tx.delete(oldRef.collection('sand').doc('current'));
              tx.delete(oldRef);
            }
          }
          tx.set(beachRef(a.beachId).collection('events').doc(logId(a.until, randomUUID())), {
            fromAt: a.event.from, toAt: a.until, tides: a.event.tides,
            sandMoved: a.event.sandMoved, lost: a.event.lost, brought: a.event.brought,
            checkpoint: checkpointId, createdAt: a.until,
          });
          const foldData = fold.exists ? (fold.data() as Doc) : null;
          const prev = (foldData?.payload as Doc | undefined) ?? {};
          planInboxWrite({
            userId: cp.ownerId,
            userData: (owner.data() ?? {}) as Doc,
            existing: foldData,
            ref: foldRef,
            fields: {
              kind: 'tide', beachId: a.beachId, day: a.day,
              payload: {
                tides: Number(prev.tides ?? 0) + a.event.tides,
                lost: Number(prev.lost ?? 0) + a.event.lost,
                brought: Number(prev.brought ?? 0) + a.event.brought,
                checkpoint: checkpointId ?? ((prev.checkpoint as string | null) ?? null),
              },
            },
            actorId: null,
            blocked,
            now: a.until,
            userPatch: keepCheckpoint && cpCounters
              ? {
                  checkpointNamedCount: cpCounters.named,
                  checkpointBytesUsed: cpCounters.bytes,
                  checkpointTideBytes: cpCounters.tideBytes +
                    cp.sand.byteLength -
                    (existingCp?.exists ? Number((existingCp.data() as Doc).bytes ?? 0) : 0),
                }
              : undefined,
          }).apply(tx);
          for (const doc of expired.docs) tx.delete(doc.ref);
          return { version, pruned: expired.docs.length };
        });
        if (!applied) return null;
        // Event prune remainder (30d; registry TTL is the backstop).
        // Ambient composition already pruned its one bounded batch
        // inside the apply tx; only non-ambient calls loop.
        if (!ambientTx && applied.pruned >= 490) {
          for (;;) {
            const n = await runTx('beaches.applyCatchUp', async (tx) => {
              const snap = await tx.get(eventsCol.where('createdAt', '<', a.pruneEventsBefore).limit(499));
              for (const doc of snap.docs) tx.delete(doc.ref);
              return snap.docs.length;
            });
            if (n < 499) break;
          }
        }
        return { version: applied.version };
      },
      // here_until stamp + lease renew-or-take in one tx.
      here: async (ctx, { beachId, holder, hereMs, leaseTtlMs }) => {
        if (!validId(beachId)) return null;
        return runTx('beaches.here', async (tx) => {
          const [beach, lease] = await tx.getAll(beachRef(beachId), leaseRef(beachId));
          if (!beach.exists) return null;
          const d = beach.data() as Doc;
          tx.update(beachRef(beachId), { here_until: ctx.now + hereMs });
          let leased: boolean | undefined;
          if (holder) {
            const cur = lease.exists ? (lease.data() as Doc) : null;
            const mine = cur?.holder === holder && Number(cur.expiresAt ?? 0) > ctx.now;
            const free = !cur || Number(cur.expiresAt ?? 0) <= ctx.now || cur.holder === holder;
            leased = mine || free;
            if (leased) tx.set(leaseRef(beachId), { holder, expiresAt: ctx.now + leaseTtlMs });
          }
          return {
            epoch: Number(d.epoch ?? 0),
            watched: d.viewed_until != null && Number(d.viewed_until) > ctx.now,
            ...(leased === undefined ? {} : { leased }),
          };
        });
      },
      viewed: async (ctx, { beachId, viewMs }) => {
        if (!validId(beachId)) return;
        await runTx('beaches.viewed', async (tx) => {
          const beach = await tx.get(beachRef(beachId));
          if (beach.exists) tx.update(beachRef(beachId), { viewed_until: ctx.now + viewMs });
        });
      },
      liveStatus: async (_ctx, { beachId }) => {
        if (!validId(beachId)) return null;
        const doc = await get(beachRef(beachId));
        if (!doc.exists) return null;
        const d = doc.data() as Doc;
        if (!d.saved) return null;
        return {
          version: Number(d.version ?? 0),
          updatedAt: d.updated_at == null ? null : Number(d.updated_at),
          hereUntil: d.here_until == null ? null : Number(d.here_until),
        };
      },
      codeExists: async (_ctx, { code }) => {
        const c = normalizeCode(code);
        if (!validId(c)) return false;
        const sentinel = await get(db.collection('beachCodes').doc(c));
        if (!sentinel.exists) return false;
        const beachId = String((sentinel.data() as Doc).beachId ?? '');
        if (!validId(beachId)) return false;
        return (await get(beachRef(beachId))).exists;
      },
      copyInfo: async (_ctx, { beachId }) => {
        if (!validId(beachId)) return { copies: 0, fromCode: null, fromName: null };
        const [beach, copiesSnap] = await Promise.all([
          get(beachRef(beachId)),
          queryGet(beachRef(beachId).collection('copies')),
        ]);
        const copiedFrom = beach.exists ? ((beach.data() as Doc).copied_from as string | null) : null;
        let fromCode: string | null = null;
        let fromName: string | null = null;
        if (copiedFrom && validId(copiedFrom)) {
          const src = await get(beachRef(copiedFrom));
          if (src.exists) {
            const sd = src.data() as Doc;
            if (sd.publicEligible) {
              fromCode = String(sd.code ?? '');
              fromName = String(sd.beach_name ?? '') || String(sd.name ?? '');
            }
          }
        }
        return { copies: copiesSnap.docs.length, fromCode, fromName };
      },
      shareMeta: async (_ctx, { code }) => {
        const c = normalizeCode(code);
        if (!validId(c)) return null;
        const sentinel = await get(db.collection('beachCodes').doc(c));
        if (!sentinel.exists) return null;
        const beachId = String((sentinel.data() as Doc).beachId ?? '');
        if (!validId(beachId)) return null;
        const doc = await get(beachRef(beachId));
        if (!doc.exists) return null;
        const d = doc.data() as Doc;
        if (!d.saved) return null;
        return {
          name: String(d.name ?? ''),
          beachName: String(d.beach_name ?? ''),
          location: (d.location as string | null) ?? null,
          onShore: Boolean(d.on_shore),
          updatedAt: d.updated_at == null ? null : Number(d.updated_at),
          version: Number(d.version ?? 0),
          pier: Boolean(d.pier_attached) && Boolean(d.pier_site),
        };
      },
    } as BeechStore['beaches'],
    economy: {
      ...stubArea('economy', FIRESTORE_NOT_IMPLEMENTED_COMMANDS),
      ...gameplay.economy,
      ...final.economy,
      // Bag lots oldest first; unique-item provenance point-read and
      // joined in (PG's LEFT JOIN). Expired/zero lots drop out.
      inventory: async (ctx, { userId }) => {
        const lots = liveLots(await lotsOf(userId), ctx.now).sort(
          (x, y) => Number(x.data.acquiredAt ?? 0) - Number(y.data.acquiredAt ?? 0),
        );
        const itemIds = [...new Set(lots.map((l) => String(l.data.itemId ?? '')).filter(validId))];
        const uniques = itemIds.length
          ? ambientTx
            ? await ambientTx.getAll(...itemIds.map((id) => db.collection('uniqueItems').doc(id)))
            : await db.getAll(...itemIds.map((id) => db.collection('uniqueItems').doc(id)))
          : [];
        const byItem = new Map(uniques.filter((d) => d.exists).map((d) => [d.id, d.data() as Doc]));
        const rows: InventoryRow[] = lots.map((l) => {
          const u = byItem.get(String(l.data.itemId ?? ''));
          return {
            item: String(l.data.itemId ?? ''),
            quantity: Number(l.data.quantity ?? 0),
            source: String(l.data.source ?? ''),
            acquiredAt: Number(l.data.acquiredAt ?? 0),
            expiresAt: l.data.expiresAt == null ? null : Number(l.data.expiresAt),
            ...(u && u.foundBy != null
              ? { foundBy: String(u.foundBy), foundAt: Number(u.foundAt ?? 0) }
              : {}),
          };
        });
        return rows;
      },
      // Lots newest first (acquiredAt desc, lot id desc — PG's
      // acquired_at DESC, id DESC; lot ids are the legacy row ids) +
      // my unique items (uniqueItems(ownerId) index).
      tradeBag: async (ctx, { userId }) => {
        const lots = liveLots(await lotsOf(userId), ctx.now).sort((x, y) => {
          const at = Number(y.data.acquiredAt ?? 0) - Number(x.data.acquiredAt ?? 0);
          return at !== 0 ? at : Number(y.id) - Number(x.id) || (y.id < x.id ? -1 : 1);
        });
        const uniques = validId(userId)
          ? await queryGet(db.collection('uniqueItems').where('ownerId', '==', userId))
          : { docs: [] };
        return {
          lots: lots.map((l) => ({
            item: String(l.data.itemId ?? ''),
            quantity: Number(l.data.quantity ?? 0),
            unitCents: l.data.unitCents == null ? null : Number(l.data.unitCents),
          })),
          uniqueItems: uniques.docs.map((d) => d.id),
        };
      },
      ownedCounts: async (ctx, { userId }) => ownedCountsOf(await lotsOf(userId), ctx.now),
      itemsElsewhere: async (_ctx, { userId, exceptBeachId }) =>
        itemsElsewhereOf(await ownerBeachesTx(userId), exceptBeachId),
      placedShort: async (ctx, { userId, beachId, placed }) => {
        const [beach, beaches, lots] = await Promise.all([
          validId(beachId) ? get(beachRef(beachId)) : Promise.resolve(null),
          ownerBeachesTx(userId),
          lotsOf(userId),
        ]);
        const stored =
          beach?.exists ? ((beach.data() as Doc).items as Record<string, number>) ?? {} : {};
        return placedShortOf(stored, placed, lots, beaches, beachId, ctx.now);
      },
    } as BeechStore['economy'],
    money: {
      ...stubArea('money', FIRESTORE_NOT_IMPLEMENTED_COMMANDS),
      // Missing user -> {0, 0}: deliberate contract, see store.ts.
      balance: async (_ctx, { userId }) => {
        const doc = await get(userRef(userId));
        const d = (doc.data() ?? {}) as UserMoney;
        return { creditCents: Number(d.creditCents ?? 0), debtCents: Number(d.debtCents ?? 0) };
      },
      // Debt first, credit the rest, log the credited delta — the
      // bucksDb.creditBalance semantics. Write set: user doc + <=1 ledger
      // doc + <=1 receipt doc. Missing user -> 0, no writes (receipt
      // included, so a later real credit with the same requestId is not
      // suppressed). Non-positive cents -> 0, no writes.
      credit: async (ctx, { userId, cents, kind, ref }) => {
        if (cents <= 0) return 0;
        if (!Number.isInteger(cents)) {
          throw new StoreError('conflict', `money.credit cents must be integer cents, got ${cents}`);
        }
        const payloadDigest = sha256(
          JSON.stringify({ op: 'money.credit', actorId: ctx.actorId ?? null, userId, cents, kind, ref }),
        );
        const receiptRef = ctx.requestId
          ? userRef(userId).collection('receipts').doc(sha256(ctx.requestId))
          : null;
        // Minted before the transaction so callback re-runs are stable.
        const ledgerRef = userRef(userId)
          .collection('creditLedger')
          .doc(logId(ctx.now, ctx.requestId ?? randomUUID()));

        const apply = async (tx: Transaction): Promise<number> => {
          const [userDoc, receiptDoc] = receiptRef
            ? await tx.getAll(userRef(userId), receiptRef)
            : [await tx.get(userRef(userId)), null];
          if (receiptDoc?.exists) {
            const r = receiptDoc.data() as { payloadDigest?: string; delta?: number };
            if (r.payloadDigest !== payloadDigest) {
              throw new StoreError('conflict', 'money.credit requestId replayed with a different payload');
            }
            return Number(r.delta ?? 0);
          }
          if (!userDoc.exists) return 0;
          const d = userDoc.data() as UserMoney;
          const creditCents = Number(d.creditCents ?? 0);
          const debtCents = Number(d.debtCents ?? 0);
          const recovered = Math.min(debtCents, cents);
          const delta = cents - recovered;
          tx.update(userRef(userId), {
            creditCents: creditCents + delta,
            debtCents: debtCents - recovered,
          });
          if (delta > 0) {
            tx.set(ledgerRef, { kind, amountCents: delta, ref, createdAt: ctx.now });
          }
          if (receiptRef) {
            tx.set(receiptRef, {
              op: 'money.credit',
              actorId: ctx.actorId ?? null,
              payloadDigest,
              delta,
              cents,
              kind,
              ref,
              createdAt: ctx.now,
            });
          }
          return delta;
        };
        if (ambientTx) return apply(ambientTx);
        try {
          return await db.runTransaction(apply);
        } catch (e) {
          throw mapAborted(e, 'money.credit');
        }
      },
      // Bucks back out: take what's there, remainder becomes debt, log
      // the taken part — pgClawBack semantics. Write set: user doc + <=1
      // ledger doc + <=1 receipt doc. Missing user: no writes (PG's
      // statement matches no row), receipt included.
      clawBack: async (ctx, { userId, cents, kind, ref }) => {
        if (cents <= 0) return;
        if (!Number.isInteger(cents)) {
          throw new StoreError('conflict', `money.clawBack cents must be integer cents, got ${cents}`);
        }
        const payloadDigest = sha256(
          JSON.stringify({ op: 'money.clawBack', actorId: ctx.actorId ?? null, userId, cents, kind, ref }),
        );
        const receiptRef = ctx.requestId
          ? userRef(userId).collection('receipts').doc(sha256(ctx.requestId))
          : null;
        const ledgerRef = userRef(userId)
          .collection('creditLedger')
          .doc(logId(ctx.now, ctx.requestId ?? randomUUID()));
        const apply = async (tx: Transaction): Promise<void> => {
          const [userDoc, receiptDoc] = receiptRef
            ? await tx.getAll(userRef(userId), receiptRef)
            : [await tx.get(userRef(userId)), null];
          if (receiptDoc?.exists) {
            const r = receiptDoc.data() as { payloadDigest?: string };
            if (r.payloadDigest !== payloadDigest) {
              throw new StoreError('conflict', 'money.clawBack requestId replayed with a different payload');
            }
            return;
          }
          if (!userDoc.exists) return;
          const d = userDoc.data() as UserMoney;
          const creditCents = Number(d.creditCents ?? 0);
          const debtCents = Number(d.debtCents ?? 0);
          const taken = Math.min(creditCents, cents);
          tx.update(userRef(userId), {
            creditCents: creditCents - taken,
            debtCents: debtCents + cents - taken,
          });
          if (taken > 0) {
            tx.set(ledgerRef, { kind, amountCents: -taken, ref, createdAt: ctx.now });
          }
          if (receiptRef) {
            tx.set(receiptRef, {
              op: 'money.clawBack', actorId: ctx.actorId ?? null,
              payloadDigest, cents, kind, ref, createdAt: ctx.now,
            });
          }
        };
        if (ambientTx) return apply(ambientTx);
        try {
          await db.runTransaction(apply);
        } catch (e) {
          throw mapAborted(e, 'money.clawBack');
        }
      },
      // Wave 5 payments shapes (firestorePayments.ts): orders, promo,
      // gift cards. Settle/revoke are tracked gaps (stubs.ts).
      ...firestorePayments(db, { ambientTx, runTx, get, userRef, sha256, logId }),
    } as BeechStore['money'],
    merch: {
      ...stubArea('merch', FIRESTORE_NOT_IMPLEMENTED_COMMANDS),
      ...blobs.merch,
      // Shore token -> item-submission session -> account session ->
      // user, both unexpired; a dangling link reads as null (PG JOIN).
      shoreUser: async (ctx: CommandContext, { tokenHash }: Parameters<BeechStore['merch']['shoreUser']>[1]) => {
        if (!validId(tokenHash)) return null;
        const link = await get(db.collection('itemSubmissionSessions').doc(tokenHash));
        if (!link.exists) return null;
        const l = link.data() as Doc;
        if (Number(l.expiresAt ?? 0) <= ctx.now || !validId(String(l.sessionHash ?? ''))) return null;
        const session = await get(db.collection('sessions').doc(String(l.sessionHash)));
        if (!session.exists) return null;
        const sess = session.data() as Doc;
        if (Number(sess.expiresAt ?? 0) <= ctx.now || !validId(String(sess.userId ?? ''))) return null;
        const user = await get(userRef(String(sess.userId)));
        if (!user.exists) return null;
        // Session generation, as accounts.sessionUser: a bumped
        // generation (merge freeze) invalidates without deleting.
        if (Number(sess.sessionGeneration ?? 0) !== Number((user.data() as Doc).sessionGeneration ?? 0)) return null;
        return { id: String(sess.userId), name: String((user.data() as Doc).name ?? '') };
      },
      // Open/expired -> paid, session must match; the payment-intent
      // sentinel lands in the same tx so a refund lookup never sees a
      // paid order it cannot find.
      markPaid: async (ctx: CommandContext, a: Parameters<BeechStore['merch']['markPaid']>[1]) =>
        merchTransition('merch.markPaid', a.orderId, (d) => {
          if (d.stripeSession !== a.stripeSession) return null;
          if (d.status !== 'open' && d.status !== 'expired') return null;
          return {
            patch: {
              status: 'paid', paidAt: ctx.now, paymentIntent: a.paymentIntent,
              totalCents: a.totalCents, taxCents: a.taxCents,
              email: a.email ?? (d.email as string | null) ?? null,
              recipient: a.recipient,
            },
            extra: (tx) => {
              if (a.paymentIntent) {
                tx.set(db.collection('merchPaymentIntents').doc(sha256(a.paymentIntent)), { orderId: a.orderId });
              }
            },
          };
        }),
      markExpired: async (_ctx: CommandContext, { orderId, stripeSession }: Parameters<BeechStore['merch']['markExpired']>[1]) => {
        await merchTransition('merch.markExpired', orderId, (d) =>
          d.stripeSession === stripeSession && d.status === 'open' ? { patch: { status: 'expired' } } : null,
        );
      },
      markRefunded: async (ctx: CommandContext, { orderId }: Parameters<BeechStore['merch']['markRefunded']>[1]) => {
        let next: MerchStatus | null = null;
        const ok = await merchTransition('merch.markRefunded', orderId, (d) => {
          if (d.status === 'canceled' || d.status === 'refunded') return null;
          next = d.status === 'sent' || d.status === 'shipped' ? 'refunded' : 'canceled';
          return { patch: { status: next, refundedAt: ctx.now } };
        });
        // Gate on the transition: a contention re-run may no-op (or
        // find the doc gone) after an earlier attempt set `next`.
        return ok ? next : null;
      },
      orderIdForPaymentIntent: async (_ctx: CommandContext, { paymentIntent }: Parameters<BeechStore['merch']['orderIdForPaymentIntent']>[1]) => {
        const doc = await get(db.collection('merchPaymentIntents').doc(sha256(paymentIntent)));
        return doc.exists ? String((doc.data() as Doc).orderId) : null;
      },
      order: async (_ctx: CommandContext, { orderId }: Parameters<BeechStore['merch']['order']>[1]) => {
        if (!validId(orderId)) return null;
        const doc = await get(merchOrderRef(orderId));
        if (!doc.exists) return null;
        return { order: merchOrderRow(orderId, doc.data() as Doc), lines: await merchLinesOf(orderId) };
      },
      // Claim lease: paid -> sending stamping claim + claimedAt in the
      // tx that read paid; a second claim re-reads sending and no-ops.
      claimForSend: async (ctx: CommandContext, { orderId, claimToken }: Parameters<BeechStore['merch']['claimForSend']>[1]) => {
        let claimed: MerchOrderRow | null = null;
        const ok = await merchTransition('merch.claimForSend', orderId, (d) => {
          if (d.status !== 'paid') return null;
          claimed = merchOrderRow(orderId, { ...d, status: 'sending', claim: claimToken });
          return { patch: { status: 'sending', claim: claimToken, claimedAt: ctx.now } };
        });
        // Gate on the transition: a contention re-run may no-op (or
        // find the doc gone) after an earlier attempt set `claimed` —
        // returning it would hand out a claim this caller doesn't hold.
        return ok ? claimed : null;
      },
      orderLines: async (_ctx: CommandContext, { orderId }: Parameters<BeechStore['merch']['orderLines']>[1]) => (validId(orderId) ? merchLinesOf(orderId) : []),
      markSent: async (ctx: CommandContext, { orderId, claimToken, printfulId }: Parameters<BeechStore['merch']['markSent']>[1]) =>
        merchTransition('merch.markSent', orderId, (d) =>
          d.status === 'sending' && d.claim === claimToken
            ? { patch: { status: 'sent', sentAt: ctx.now, printfulId } }
            : null,
        ),
      markConfirmed: async (ctx: CommandContext, { orderId }: Parameters<BeechStore['merch']['markConfirmed']>[1]) => {
        await merchTransition('merch.markConfirmed', orderId, (d) =>
          d.status === 'sent' || d.status === 'shipped' ? { patch: { confirmedAt: ctx.now } } : null,
        );
      },
      markShipped: async (ctx: CommandContext, { orderId, tracking }: Parameters<BeechStore['merch']['markShipped']>[1]) => {
        await merchTransition('merch.markShipped', orderId, (d) =>
          d.status === 'sent' ? { patch: { status: 'shipped', shippedAt: ctx.now, tracking } } : null,
        );
      },
      // Stale sending claims back to paid, claim cleared. Batched
      // <=500 writes/tx; ambient transact takes one batch (the caller's
      // composition bounds it), as the markRead/prune shapes do.
      recoverStaleClaims: async (_ctx: CommandContext, { staleBefore }: Parameters<BeechStore['merch']['recoverStaleClaims']>[1]) => {
        const recovered: string[] = [];
        for (;;) {
          const batch = await runTx('merch.recoverStaleClaims', async (tx) => {
            const q = db.collection('merchOrders')
              .where('status', '==', 'sending').where('claimedAt', '<', staleBefore).limit(499);
            const snap = await tx.get(q);
            for (const doc of snap.docs) tx.update(doc.ref, { status: 'paid', claim: null });
            return snap.docs.map((d) => d.id);
          });
          recovered.push(...batch);
          if (ambientTx || batch.length < 499) return recovered;
        }
      },
      unconfirmedSends: async (_ctx: CommandContext, { staleBefore }: Parameters<BeechStore['merch']['unconfirmedSends']>[1]) => {
        const snap = await queryGet(
          db.collection('merchOrders')
            .where('status', '==', 'sent').where('confirmedAt', '==', null)
            .where('sentAt', '<', staleBefore).limit(20),
        );
        return snap.docs.map((d) => d.id);
      },
      paidQueue: async () => {
        const snap = await queryGet(
          db.collection('merchOrders').where('status', '==', 'paid').orderBy('paidAt', 'asc').limit(20),
        );
        return snap.docs.map((d) => d.id);
      },
    } as unknown as BeechStore['merch'],
    pets: firestorePets(db, {
      runTx, get, queryGet, userRef, beachRef, validId, sha256,
      planInboxWrite, blockedSet, inboxCol,
    }),
    comms: {
      ...stubArea('comms', FIRESTORE_NOT_IMPLEMENTED_COMMANDS),
      // Seq-desc page, blocked filtered before the limit by paging past
      // them (§2.7); actor/beach/note names batch-read (plan §4.3: names
      // not denormalized). No trim here — prune job (plan §4.6).
      inbox: async (_ctx, { userId, beforeSeq = 0, limit = 30 }) => {
        if (!validId(userId)) return { unread: 0, latest: null, entries: [] };
        const blocked = await blockedSet(userId);
        const docs: { id: string; data: Doc }[] = [];
        let q = inboxCol(userId).orderBy('seq', 'desc').limit(60);
        if (beforeSeq > 0) q = inboxCol(userId).where('seq', '<', beforeSeq).orderBy('seq', 'desc').limit(60);
        for (;;) {
          const snap = ambientTx ? await ambientTx.get(q) : await q.get();
          if (!snap.docs.length) break;
          for (const d of snap.docs) {
            const v = d.data() as Doc;
            const actorId = (v.actorId as string | null) ?? null;
            if (actorId && blocked.has(actorId)) continue;
            if (docs.length < limit) docs.push({ id: d.id, data: v });
          }
          if (docs.length >= limit || snap.docs.length < 60) break;
          q = inboxCol(userId).orderBy('seq', 'desc').startAfter(snap.docs[snap.docs.length - 1]).limit(60);
          if (beforeSeq > 0) q = inboxCol(userId).where('seq', '<', beforeSeq).orderBy('seq', 'desc').startAfter(snap.docs[snap.docs.length - 1]).limit(60);
        }
        const refs = new Map<string, DocumentReference>();
        const want = (path: string, ref: DocumentReference) => refs.set(path, ref);
        for (const { data: v } of docs) {
          const actorId = v.actorId as string | null;
          const beachId = v.beachId as string | null;
          const noteId = v.noteId as string | null;
          if (actorId && validId(actorId)) {
            want(`users/${actorId}`, userRef(actorId));
            want(`beaches/${actorId}`, db.collection('beaches').doc(actorId));
          }
          if (beachId && validId(beachId)) want(`beaches/${beachId}`, db.collection('beaches').doc(beachId));
          if (noteId && validId(noteId)) want(`notes/${noteId}`, db.collection('notes').doc(noteId));
        }
        const refList = [...refs.entries()];
        const snaps = refList.length
          ? ambientTx
            ? await ambientTx.getAll(...refList.map(([, r]) => r))
            : await db.getAll(...refList.map(([, r]) => r))
          : [];
        const byPath = new Map(refList.map(([path], i) => [path, snaps[i]]));
        const entries: InboxEntry[] = docs.map(({ data: v }) => {
          const actorId = (v.actorId as string | null) ?? null;
          const beachId = (v.beachId as string | null) ?? null;
          const noteId = (v.noteId as string | null) ?? null;
          const actor = actorId ? byPath.get(`users/${actorId}`) : undefined;
          const home = actorId ? byPath.get(`beaches/${actorId}`) : undefined;
          const beach = beachId ? byPath.get(`beaches/${beachId}`) : undefined;
          const note = noteId ? byPath.get(`notes/${noteId}`) : undefined;
          const noteData = note?.exists ? (note.data() as Doc) : null;
          return {
            id: Number(v.seq),
            kind: String(v.kind),
            from: actorId
              ? {
                  name: actor?.exists ? String((actor.data() as Doc).name ?? '').trim() || 'Someone' : 'Someone',
                  code: home?.exists ? String((home.data() as Doc).code ?? '') || null : null,
                }
              : null,
            beach: beach?.exists
              ? { code: String((beach.data() as Doc).code ?? ''), name: String((beach.data() as Doc).beach_name ?? '') || null }
              : null,
            beachId,
            item: (v.itemId as string | null) ?? null,
            shells: v.shells === null || v.shells === undefined ? null : Number(v.shells),
            // A deleted note doc reads as note: null, matching PG's
            // ON DELETE SET NULL (the entry's noteId dangles here).
            note:
              noteId && noteData && noteData.legacyId !== undefined && noteData.legacyId !== null
                ? noteData.hiddenAt
                  ? { id: Number(noteData.legacyId), removed: true as const }
                  : { id: Number(noteData.legacyId), text: (noteData.body as string | null) ?? null }
                : null,
            count: Number(v.count ?? 1),
            payload: (v.payload as Record<string, unknown>) ?? {},
            at: Number(v.createdAt),
            read: (v.readAt ?? null) !== null,
          };
        });
        return { ...(await summaryOf(userId)), entries };
      },
      inboxSummary: async (_ctx, { userId }) => summaryOf(userId),
      // Mark every unread entry with seq <= upToSeq read and drop the
      // counter by the visible (non-blocked) share. A fold that landed
      // after the client's page has a higher seq and is not touched.
      // Batches of <=499 marks + counter (<=500 writes per tx), looping
      // until done: keep-500 bounds the inbox only once the prune job
      // has run, so >500 unread is reachable and a single capped batch
      // would silently leave the remainder unread (PG marks all). The
      // loop is capped at the inboxSeq observed at start, so a
      // future-dated ack cannot swallow arrivals after the call began
      // (they take seqs above the cap; a fold of an acked entry also
      // moves above it). Block/unblock between batches stays exact:
      // each batch recomputes the visible share against the current
      // blocked set, and the counter write serializes on the user doc.
      // Composed into an ambient transact, batches cannot commit
      // separately, so all pages are read before any write in the one
      // tx (write set then bounded by the caller's composition).
      markRead: async (ctx, { userId, upToSeq }) => {
        if (!validId(userId)) return { unread: 0, latest: null };
        const MARK_BATCH = 499;
        const unreadQuery = (cap: number) =>
          inboxCol(userId).where('readAt', '==', null).where('seq', '<=', cap).orderBy('seq', 'asc');
        if (ambientTx) {
          return runTx('comms.markRead', async (tx) => {
            const [userDoc, blocked] = await Promise.all([tx.get(userRef(userId)), blockedSet(userId, tx)]);
            const seqAtStart = (userDoc.data() as Doc | undefined)?.inboxSeq;
            const cap = seqAtStart === undefined ? upToSeq : Math.min(upToSeq, Number(seqAtStart));
            const docs: { ref: DocumentReference; data: Doc }[] = [];
            let q = unreadQuery(cap).limit(MARK_BATCH);
            for (;;) {
              const snap = await tx.get(q);
              for (const d of snap.docs) docs.push({ ref: d.ref, data: d.data() as Doc });
              if (snap.docs.length < MARK_BATCH) break;
              q = unreadQuery(cap).startAfter(snap.docs[snap.docs.length - 1]).limit(MARK_BATCH);
            }
            const latest = await latestVisible(userId, blocked, tx);
            let name: string | null = null;
            if (latest?.actorId && validId(latest.actorId)) {
              const actor = await tx.get(userRef(latest.actorId));
              name = actor.exists ? String((actor.data() as Doc).name ?? '').trim() || null : null;
            }
            let visible = 0;
            for (const d of docs) {
              const actorId = d.data.actorId as string | null;
              if (!(actorId && blocked.has(actorId))) visible++;
              tx.update(d.ref, { readAt: ctx.now });
            }
            const unread = Number((userDoc.data() as Doc | undefined)?.unreadInboxCount ?? 0) - visible;
            if (userDoc.exists && visible > 0) tx.update(userRef(userId), { unreadInboxCount: unread });
            return { unread, latest: latest ? { id: latest.id, kind: latest.kind, name } : null };
          });
        }
        const userAtStart = await get(userRef(userId));
        const seqAtStart = (userAtStart.data() as Doc | undefined)?.inboxSeq;
        const cap = seqAtStart === undefined ? upToSeq : Math.min(upToSeq, Number(seqAtStart));
        for (;;) {
          const marked = await runTx('comms.markRead', async (tx) => {
            const [userDoc, blocked, unreadSnap] = await Promise.all([
              tx.get(userRef(userId)),
              blockedSet(userId, tx),
              tx.get(unreadQuery(cap).limit(MARK_BATCH)),
            ]);
            let visible = 0;
            for (const d of unreadSnap.docs) {
              const actorId = (d.data() as Doc).actorId as string | null;
              if (!(actorId && blocked.has(actorId))) visible++;
              tx.update(d.ref, { readAt: ctx.now });
            }
            if (userDoc.exists && visible > 0) {
              const unread = Number((userDoc.data() as Doc).unreadInboxCount ?? 0) - visible;
              tx.update(userRef(userId), { unreadInboxCount: unread });
            }
            return unreadSnap.docs.length;
          });
          if (marked < MARK_BATCH) break;
        }
        return summaryOf(userId);
      },
      appendInbox: async (ctx, { userId, kind, actorId, beachId, payload = {} }) => {
        if (!validId(userId)) throw new StoreError('conflict', 'comms.appendInbox recipient id is not a document id');
        await runTx('comms.appendInbox', async (tx) => {
          const [userDoc, blocked] = await Promise.all([tx.get(userRef(userId)), blockedSet(userId, tx)]);
          if (!userDoc.exists) throw new StoreError('not-found', 'comms.appendInbox recipient does not exist');
          const userData = userDoc.data() as Doc;
          const seq = Number(userData.inboxSeq ?? 0) + 1;
          planInboxWrite({
            userId,
            userData,
            existing: null,
            ref: inboxCol(userId).doc(`seq_${String(seq).padStart(12, '0')}`),
            fields: { kind, beachId, day: null, itemId: null, shells: null, noteId: null, payload: stripUndefined(payload) },
            actorId,
            blocked,
            now: ctx.now,
          }).apply(tx);
        });
      },
      foldDay: async (ctx, { userId, kind, actorId, beachId, day, respectBlock = false }) => {
        if (!validId(userId) || !validId(beachId)) return;
        const ref = inboxCol(userId).doc(foldId(kind, beachId, day));
        await runTx('comms.foldDay', async (tx) => {
          const [userDoc, blocked, existing] = await Promise.all([
            tx.get(userRef(userId)),
            blockedSet(userId, tx),
            tx.get(ref),
          ]);
          if (!userDoc.exists) throw new StoreError('not-found', 'comms.foldDay recipient does not exist');
          if (respectBlock && actorId && blocked.has(actorId)) return;
          planInboxWrite({
            userId,
            userData: userDoc.data() as Doc,
            existing: existing.exists ? (existing.data() as Doc) : null,
            ref,
            fields: { kind, beachId, day, itemId: null, shells: null, noteId: null },
            actorId,
            blocked,
            now: ctx.now,
          }).apply(tx);
        });
      },
      reportNote: async (ctx, { userId, noteId, reason }) => {
        // PG note ids are numeric; the Firestore note doc carries the
        // same value as legacyId and is found by it until clients carry
        // doc ids (plan §3.3 numeric compat).
        const snap = ambientTx
          ? await ambientTx.get(db.collection('notes').where('legacyId', '==', noteId).limit(1))
          : await db.collection('notes').where('legacyId', '==', noteId).limit(1).get();
        const note = snap.docs[0];
        if (!note || (note.data() as Doc).toId !== userId) return 'not-found' as const;
        const ref = db.collection('reports').doc(sha256(`${userId}_${note.id}`));
        await runTx('comms.reportNote', async (tx) => {
          const existing = await tx.get(ref);
          if (!existing.exists) {
            tx.set(ref, { reporterId: userId, noteId: note.id, reason: reason.slice(0, 200), createdAt: ctx.now });
          }
        });
        return 'reported' as const;
      },
      // Block doc + unread counter drop + pending neighbor requests
      // deleted, one tx; pushState read serializes against push claim/
      // recheck (PG push lock). Repeat block is a no-op for the counter
      // (already excluded) but still sweeps requests, as PG does.
      block: async (ctx, { userId, blockedId }) => {
        if (!validId(userId) || !validId(blockedId)) return;
        const ref = blocksCol(userId).doc(blockedId);
        await runTx('comms.block', async (tx) => {
          const [existing, userDoc, unreadSnap, requests] = await Promise.all([
            tx.get(ref),
            tx.get(userRef(userId)),
            tx.get(inboxCol(userId).where('actorId', '==', blockedId).where('readAt', '==', null)),
            tx.get(db.collection('neighborRequests').where('toOwnerId', '==', userId).where('fromOwnerId', '==', blockedId)),
            tx.get(userRef(userId).collection('private').doc('pushState')),
          ]);
          for (const r of requests.docs) tx.delete(r.ref);
          if (existing.exists) return;
          // Sampled after the serializing read-set (pushState), as PG
          // sampled clock() after the push lock: listBlocks orders by
          // createdAt, so it reflects lock acquisition, not call time.
          tx.set(ref, { createdAt: ctx.nowAfterLock?.() ?? ctx.now });
          if (userDoc.exists && unreadSnap.docs.length) {
            const unread = Number((userDoc.data() as Doc).unreadInboxCount ?? 0) - unreadSnap.docs.length;
            tx.update(userRef(userId), { unreadInboxCount: unread });
          }
        });
      },
      unblock: async (_ctx, { userId, blockedId }) => {
        if (!validId(userId) || !validId(blockedId)) return;
        const ref = blocksCol(userId).doc(blockedId);
        await runTx('comms.unblock', async (tx) => {
          const [existing, userDoc, unreadSnap] = await Promise.all([
            tx.get(ref),
            tx.get(userRef(userId)),
            tx.get(inboxCol(userId).where('actorId', '==', blockedId).where('readAt', '==', null)),
          ]);
          if (!existing.exists) return;
          tx.delete(ref);
          if (userDoc.exists && unreadSnap.docs.length) {
            const unread = Number((userDoc.data() as Doc).unreadInboxCount ?? 0) + unreadSnap.docs.length;
            tx.update(userRef(userId), { unreadInboxCount: unread });
          }
        });
      },
      listBlocks: async (_ctx, { userId }) => {
        if (!validId(userId)) return [];
        const snap = ambientTx
          ? await ambientTx.get(blocksCol(userId).orderBy('createdAt', 'desc'))
          : await blocksCol(userId).orderBy('createdAt', 'desc').get();
        const ids = snap.docs.map((d) => d.id);
        if (!ids.length) return [];
        const refs = ids.flatMap((id) => [userRef(id), db.collection('beaches').doc(id)]);
        const docs = ambientTx ? await ambientTx.getAll(...refs) : await db.getAll(...refs);
        // A deleted blocked user drops out, matching PG's JOIN (and the
        // FK cascade that removes the block row there).
        return ids.flatMap((id, i) => {
          const user = docs[i * 2];
          if (!user.exists) return [];
          const home = docs[i * 2 + 1];
          return [
            {
              name: String((user.data() as Doc).name ?? '').trim() || 'Someone',
              code: home.exists ? String((home.data() as Doc).code ?? '') || null : null,
            },
          ];
        });
      },
      isBlocked: async (_ctx, { userId, actorId }) => {
        if (!validId(userId) || !validId(actorId)) return false;
        return (await get(blocksCol(userId).doc(actorId))).exists;
      },
      // Wave 7 push/tick (firestorePush.ts): subscriptions, prefs,
      // claim/recheck/complete, candidates.
      ...firestorePush(db, { ambientTx, runTx, get, userRef, sha256, blockedSet, inboxCol, validId }),
    } as BeechStore['comms'],

    catalog: {
      ...stubArea('catalog', FIRESTORE_NOT_IMPLEMENTED_COMMANDS),
      ...gameplay.catalog,
      ...blobs.catalog,
      listComments: async (_ctx: CommandContext, { itemId }: { itemId: string }) => {
        if (!validId(itemId)) return [];
        // PG's JOIN drops deleted-author comments before LIMIT 100, so
        // page past dropped rows until 100 visible comments or the end
        // (same paging shape as comms.inbox past blocked actors).
        // Author existence/name is cached across pages: one batch read
        // per page for authors not seen yet.
        const names = new Map<string, string | null>();
        const out: { id: string; userId: string; name: string; body: string; createdAt: number }[] = [];
        const base = () => db.collection('items').doc(itemId).collection('comments')
          .orderBy('createdAt', 'desc').orderBy('commentId', 'desc');
        let q = base().limit(100);
        for (;;) {
          const snap = ambientTx ? await ambientTx.get(q) : await q.get();
          if (!snap.docs.length) break;
          const rows = snap.docs.map((d) => d.data() as Doc);
          const unseen = [...new Set(rows.map((r) => String(r.userId)).filter((id) => validId(id) && !names.has(id)))];
          if (unseen.length) {
            const authors = ambientTx
              ? await ambientTx.getAll(...unseen.map((id) => userRef(id)))
              : await db.getAll(...unseen.map((id) => userRef(id)));
            // Deleted author: PG's JOIN drops the comment; match it.
            authors.forEach((d, i) => names.set(unseen[i], d.exists ? String((d.data() as Doc).name ?? '') : null));
          }
          for (const r of rows) {
            const name = names.get(String(r.userId));
            if (name == null) continue;
            out.push({
              id: String(r.commentId), userId: String(r.userId),
              name: name || 'Someone',
              body: String(r.body), createdAt: Number(r.createdAt),
            });
            if (out.length >= 100) return out;
          }
          if (snap.docs.length < 100) break;
          q = base().startAfter(snap.docs[snap.docs.length - 1]).limit(100);
        }
        return out;
      },
      addComment: async (ctx: CommandContext, { itemId, commentId, userId, userName, body }: { itemId: string; commentId: string; userId: string; userName: string; body: string }) => {
        if (!validId(itemId)) throw new StoreError('conflict', 'catalog.addComment item id is not a document id');
        const ref = db.collection('items').doc(itemId).collection('comments')
          .doc(`${String(ctx.now).padStart(15, '0')}_${commentId}`);
        const data = { commentId, userId, body, createdAt: ctx.now };
        if (ambientTx) ambientTx.set(ref, data); else await ref.set(data);
        return { id: commentId, userId, name: userName || 'Someone', body, createdAt: ctx.now };
      },
      myCommentIds: async (_ctx: CommandContext, { itemId, userId }: { itemId: string; userId: string }) => {
        if (!validId(itemId)) return [];
        const q = db.collection('items').doc(itemId).collection('comments').where('userId', '==', userId);
        const snap = ambientTx ? await ambientTx.get(q) : await q.get();
        return snap.docs.map((d) => String((d.data() as Doc).commentId));
      },
      deleteComment: async (_ctx: CommandContext, { itemId, commentId, userId }: { itemId: string; commentId: string; userId: string }) => {
        if (!validId(itemId)) return false;
        return runTx('catalog.deleteComment', async (tx) => {
          const q = db.collection('items').doc(itemId).collection('comments').where('commentId', '==', commentId).limit(1);
          const snap = await tx.get(q);
          const doc = snap.docs[0];
          if (!doc || (doc.data() as Doc).userId !== userId) return false;
          tx.delete(doc.ref);
          return true;
        });
      },
      creatorForItem: async (_ctx: CommandContext, { itemId }: { itemId: string }) => {
        const q = db.collection('itemSubmissions').where('itemId', '==', itemId).where('status', '==', 'approved');
        const snap = ambientTx ? await ambientTx.get(q) : await q.get();
        // Bounded by submissions naming this item; PG ordering
        // (reviewed_at DESC NULLS LAST, created_at DESC) in memory —
        // Firestore orderBy would exclude null reviewedAt docs.
        const rows = snap.docs.map((d) => d.data() as Doc).sort((x, y) => {
          const rx = (x.reviewedAt as number | null) ?? null;
          const ry = (y.reviewedAt as number | null) ?? null;
          if (rx === null && ry !== null) return 1;
          if (rx !== null && ry === null) return -1;
          if (rx !== null && ry !== null && rx !== ry) return ry - rx;
          return Number(y.createdAt) - Number(x.createdAt);
        });
        if (!rows.length) return null;
        // PG's JOIN drops deleted creators before LIMIT 1, so fall
        // through the sorted rows to the first whose creator still
        // exists (batch-read the distinct submitters, as listComments
        // batch-reads authors).
        const submitterIds = [...new Set(rows.map((r) => String(r.submitterUserId)).filter(validId))];
        const creators = submitterIds.length
          ? ambientTx
            ? await ambientTx.getAll(...submitterIds.map((id) => userRef(id)))
            : await db.getAll(...submitterIds.map((id) => userRef(id)))
          : [];
        const names = new Map(creators.filter((d) => d.exists).map((d) => [d.id, String((d.data() as Doc).name ?? '')]));
        for (const row of rows) {
          const name = names.get(String(row.submitterUserId));
          if (name === undefined) continue; // deleted creator
          return {
            name: name || 'Someone',
            priceCents: (row.approvedPriceCents as number | null) ?? null,
          };
        }
        return null;
      },
      creatorSubmissions: async (_ctx: CommandContext, { userId }: { userId: string }) => {
        const q = db.collection('itemSubmissions').where('submitterUserId', '==', userId)
          .orderBy('createdAt', 'desc').orderBy('id', 'desc').limit(50);
        const snap = ambientTx ? await ambientTx.get(q) : await q.get();
        return snap.docs.map((d) => creatorSubmissionRow(d.data() as Doc));
      },
      adminSubmissions: async (_ctx: CommandContext, { status, offset }: { status: string; offset: number }) => {
        // Firestore has no cheap OFFSET: limit(offset + 26) reads (and
        // bills) every skipped doc, and offset is admin-supplied, so cap
        // the scan at 1000 skipped docs (40 admin pages). Past the cap
        // the queue reads as ended — a divergence from PG's LIMIT 26
        // OFFSET, accepted until the command takes a cursor instead.
        if (!Number.isSafeInteger(offset) || offset < 0 || offset > 1000) return [];
        const q = db.collection('itemSubmissions').where('status', '==', status)
          .orderBy('createdAt', 'desc').orderBy('id', 'desc').limit(offset + 26);
        const snap = ambientTx ? await ambientTx.get(q) : await q.get();
        return snap.docs.slice(offset).map((d) => adminSubmissionRow(d.data() as Doc));
      },
      adminSubmission: async (_ctx: CommandContext, { id }: { id: string }) => {
        if (!validId(id)) return null;
        const doc = await get(db.collection('itemSubmissions').doc(id));
        return doc.exists ? adminSubmissionDetail(doc.data() as Doc) : null;
      },
      submissionLink: async (_ctx: CommandContext, { id }: { id: string }) => {
        if (!validId(id)) return null;
        // In an ambient tx this read is the lock (contention serializes
        // the review); standalone it matches PG's autocommit FOR UPDATE.
        const doc = await get(db.collection('itemSubmissions').doc(id));
        if (!doc.exists) return null;
        const d = doc.data() as Doc;
        return { product_id: (d.productId as string | null) ?? null, item_id: (d.itemId as string | null) ?? null };
      },
      offers: async () => {
        const sentinels = ambientTx
          ? await ambientTx.get(db.collection('submissionProductIds'))
          : await db.collection('submissionProductIds').get();
        if (!sentinels.docs.length) return [];
        const refs = sentinels.docs.map((d) => db.collection('itemSubmissions').doc(String((d.data() as Doc).owner)));
        const docs = ambientTx ? await ambientTx.getAll(...refs) : await db.getAll(...refs);
        const out: CreatorOffer[] = [];
        docs.forEach((doc, i) => {
          if (!doc.exists) return; // stale sentinel
          const offer = offerOf(doc.data() as Doc);
          if (offer && offer.product_id === sentinels.docs[i].id) out.push(offer);
        });
        return out;
      },
      offerForProduct: async (_ctx: CommandContext, { productId, itemId }: { productId: string; itemId: string }) => {
        if (!validId(productId)) return null;
        const sentinel = await get(db.collection('submissionProductIds').doc(productId));
        const owner = sentinel.data()?.owner as string | undefined;
        if (!owner) return null;
        const doc = await get(db.collection('itemSubmissions').doc(owner));
        if (!doc.exists) return null;
        const offer = offerOf(doc.data() as Doc);
        return offer && offer.product_id === productId && offer.item_id === itemId ? offer : null;
      },
      offerById: async (_ctx: CommandContext, { submissionId }: { submissionId: string }) => {
        if (!validId(submissionId)) return null;
        const doc = await get(db.collection('itemSubmissions').doc(submissionId));
        return doc.exists ? offerOf(doc.data() as Doc) : null;
      },
      priceAt: async (_ctx: CommandContext, { submissionId, purchasedAt }: { submissionId: string; purchasedAt: number }) => {
        if (!validId(submissionId)) return 0;
        const q = db.collection('itemSubmissions').doc(submissionId).collection('priceHistory')
          .where('changedAt', '<=', purchasedAt).orderBy('changedAt', 'desc').orderBy('legacyId', 'desc').limit(1);
        const snap = ambientTx ? await ambientTx.get(q) : await q.get();
        return (snap.docs[0]?.data() as Doc | undefined)?.priceCents as number | null ?? 0;
      },
    } as unknown as Catalog,
    readModels: {
      ...stubArea('readModels', FIRESTORE_NOT_IMPLEMENTED_COMMANDS),
      // Point read of the deterministic vote doc; slash/empty ids read
      // as no vote, matching PG's no-row result.
      myVote: async (_ctx: CommandContext, { itemId, userId }: { itemId: string; userId: string }) => {
        if (!itemId || itemId.includes('/') || !userId || userId.includes('/')) return false;
        const doc = await get(db.collection('items').doc(itemId).collection('votes').doc(userId));
        return doc.exists;
      },
      // Leaderboard from maintained counters (star/unstar writers +
      // expireRisingStars): public beaches with leaderStars > 0
      // (non-owner favorites, PG GROUP BY parity), velocity decayed
      // at display from velocityAt, rounded 2dp as PG serves it.
      // Viewer starred from their favorites set. Privacy-authoritative
      // visibility: PG-served until cutover; shape proof here.
      leaderboard: async (ctx: CommandContext, a: Parameters<BeechStore['readModels']['leaderboard']>[1]): Promise<LeaderboardEntry[]> => {
        const [beaches, favSnap] = await Promise.all([
          publicBeaches(),
          validId(a.viewerId)
            ? queryGet(userRef(a.viewerId).collection('favorites'))
            : Promise.resolve({ docs: [] as { id: string }[] }),
        ]);
        const starred = new Set(favSnap.docs.map((d) => d.id));
        const rows = beaches
          .map((b) => ({
            node: beachRow(b.id, b.data),
            stars: Number(b.data.leaderStars ?? 0),
            recent: Number(b.data.recentStars ?? 0),
            velocity: decayedVelocity(b.data, ctx.now),
            // PG BOOL_OR runs over non-owner favorites only: an
            // owner viewing their own listed beach is not starred.
            starred: starred.has(b.id) && a.viewerId !== String(b.data.owner_id ?? ''),
          }))
          .filter((r) => r.stars > 0 && (a.board !== 'rising' || r.recent > 0));
        rows.sort((x, y) => {
          const primary = a.board === 'rising'
            ? y.velocity - x.velocity || y.stars - x.stars
            : y.stars - x.stars || y.velocity - x.velocity;
          return primary
            || Number(x.node.created_at) - Number(y.node.created_at)
            || byIdAsc(x.node, y.node);
        });
        return rows.slice(0, a.limit).map((r) => ({
          ...r, velocity: Math.round(r.velocity * 100) / 100,
        }));
      },
      // Expiry job: active first-stars past the rising window whose
      // contribution is still counted. One tx: starFirst docs +
      // their beach docs read first, then flag clears + counter
      // decrements (velocity contribution at expiry age). Bounded
      // by limit, clamped to 250 so writes stay under the 500 cap:
      // each expired star writes its flag and up to one beach patch
      // per distinct beach — worst case 250 + 250 = 500. A larger
      // backlog drains over successive calls.
      expireRisingStars: async (ctx: CommandContext, a: { limit: number }): Promise<number> => {
        const limit = Math.max(0, Math.min(250, Math.floor(a.limit)));
        if (!limit) return 0;
        const cutoff = ctx.now - LEADERBOARD_RISING_WINDOW;
        return runTx('readModels.expireRisingStars', async (tx) => {
          const snap = await tx.get(
            db.collectionGroup('starFirst')
              .where('velocityCounted', '==', true)
              .where('at', '<=', cutoff)
              .limit(limit),
          );
          const due = snap.docs.filter((d) => (d.data() as Doc).active === true);
          if (!due.length) return 0;
          const beachIds = [...new Set(due.map((d) => d.id))].filter(validId);
          const beachDocs = beachIds.length
            ? await tx.getAll(...beachIds.map((id) => beachRef(id)))
            : [];
          const byBeach = new Map(beachDocs.map((d) => [d.id, d]));
          const perBeach = new Map<string, { n: number; velocity: number }>();
          for (const d of due) {
            const at = Number((d.data() as Doc).at ?? 0);
            const agg = perBeach.get(d.id) ?? { n: 0, velocity: 0 };
            agg.n += 1;
            agg.velocity += velocityContribution(at, ctx.now);
            perBeach.set(d.id, agg);
            tx.update(d.ref, { velocityCounted: false });
          }
          for (const [beachId, agg] of perBeach) {
            const doc = byBeach.get(beachId);
            if (!doc?.exists) continue;
            const d = doc.data() as Doc;
            tx.update(beachRef(beachId), {
              recentStars: Number(d.recentStars ?? 0) - agg.n,
              velocity: decayedVelocity(d, ctx.now) - agg.velocity,
              velocityAt: ctx.now,
            });
          }
          return due.length;
        });
      },
      // Vote counter reads: items/{id}.voteCount (toggleVote writer).
      voteCounts: async () => {
        const snap = await queryGet(db.collection('items').where('voteCount', '!=', 0));
        return Object.fromEntries(
          snap.docs.map((d) => [d.id, Number((d.data() as Doc).voteCount ?? 0)]),
        );
      },
      voteCount: async (_ctx: CommandContext, { itemId }: { itemId: string }) => {
        if (!validId(itemId)) return 0;
        const doc = await get(db.collection('items').doc(itemId));
        return Number((doc.data() as Doc | undefined)?.voteCount ?? 0);
      },
      // Toggle vote doc + counter in one tx. Serialized toggles each
      // flip (D12 note in store.ts); counter never clamps, drift
      // stays visible to reconciliation.
      toggleVote: async (ctx: CommandContext, { itemId, userId }: { itemId: string; userId: string }) => {
        if (!validId(itemId) || !validId(userId)) return false;
        const voteRef = db.collection('items').doc(itemId).collection('votes').doc(userId);
        const itemRef = db.collection('items').doc(itemId);
        return runTx('readModels.toggleVote', async (tx) => {
          const [vote, item] = await tx.getAll(voteRef, itemRef);
          const count = Number((item.data() as Doc | undefined)?.voteCount ?? 0);
          if (vote.exists) {
            tx.delete(voteRef);
            tx.set(itemRef, { ...((item.data() as Doc | undefined) ?? {}), voteCount: count - 1 });
            return false;
          }
          tx.set(voteRef, { createdAt: ctx.now });
          tx.set(itemRef, { ...((item.data() as Doc | undefined) ?? {}), voteCount: count + 1 });
          return true;
        });
      },
      shoreWalk: async (_ctx: CommandContext, { from, dirs, count, seen, publicOnly }: Parameters<BeechStore['readModels']['shoreWalk']>[1]) =>
        shoreWalk(
          { linked: linkedFs, endOf: (a, side) => endOfWalk(linkedFs, a, side), nextStretch: nextStretchFs },
          from,
          dirs,
          count,
          seen ?? [from.id],
          publicOnly ?? false,
        ),
      // Most-starred public beach via the publicEligible denorm +
      // stars counter (Appendix C index); updated_at desc tie-break
      // matches PG's NULLS LAST (Firestore null sorts smallest), and
      // the explicit __name__ asc is PG's final b.id tie-break (the
      // implicit __name__ order would follow updated_at desc and pick
      // the opposite beach on a full tie). orderBy excludes docs
      // missing stars/updated_at, so every beach doc must carry both
      // (updated_at may be null) — create writes them, the migrator
      // must populate them (header/registry obligation).
      publicAnchor: async () => {
        const snap = await queryGet(
          db.collection('beaches').where('publicEligible', '==', true)
            .orderBy('stars', 'desc').orderBy('updated_at', 'desc').orderBy(FieldPath.documentId(), 'asc').limit(1),
        );
        const doc = snap.docs[0];
        return doc ? beachRow(doc.id, doc.data() as Doc) : null;
      },
      beachRating: async (_ctx: CommandContext, { beachId, raterId }: { beachId: string; raterId?: string }) => {
        if (!validId(beachId)) return { count: 0, average: null, mine: null };
        const doc = await get(beachRef(beachId));
        const d = (doc.data() ?? {}) as Doc;
        const count = Number(d.rating_count ?? 0);
        let mine: number | null = null;
        if (raterId && validId(raterId)) {
          const rating = await get(beachRef(beachId).collection('ratings').doc(raterId));
          mine = rating.exists ? Number((rating.data() as Doc).shells) : null;
        }
        return { count, average: ratingShown(count, (d.rating_avg as number | null) ?? null)?.average ?? null, mine };
      },
      // Public-shore reads (wave 7): publicEligible scan + active
      // starFirst scores, sorted/filtered in app. Bounded by the
      // public set + active stars (plan §4.6); PG-served until
      // cutover (privacy-authoritative visibility).
      shoreList: async (ctx: CommandContext, a: Parameters<BeechStore['readModels']['shoreList']>[1]) => {
        const [beaches, scores] = await Promise.all([
          publicBeaches(), starScores(ctx.now, a.risingWindowMs, a.risingHalfLifeMs),
        ]);
        let rows = beaches
          .filter((b) => !a.place || b.data.location === a.place)
          .map((b) => shoreRowOf(b.id, b.data, scores, ctx.now, a.risingWindowMs, a.risingHalfLifeMs));
        if (a.sort === 'rising') rows = rows.filter((r) => r.recent > 0);
        rows.sort((x, y) => {
          const primary =
            a.sort === 'top'
              ? y.stars - x.stars || y.velocity - x.velocity || updatedDesc(x, y)
              : a.sort === 'rising'
                ? y.velocity - x.velocity || y.stars - x.stars
                : updatedDesc(x, y);
          return primary || byIdAsc(x, y);
        });
        return rows.slice(a.offset, a.offset + a.limit);
      },
      searchBeaches: async (ctx: CommandContext, a: Parameters<BeechStore['readModels']['searchBeaches']>[1]) => {
        const [beaches, scores] = await Promise.all([
          publicBeaches(), starScores(ctx.now, a.risingWindowMs, a.risingHalfLifeMs),
        ]);
        const q = a.query.toLowerCase();
        return beaches
          .filter((b) =>
            String(b.data.beach_name ?? '').toLowerCase().includes(q) ||
            String(b.data.name ?? '').toLowerCase().includes(q))
          .map((b) => shoreRowOf(b.id, b.data, scores, ctx.now, a.risingWindowMs, a.risingHalfLifeMs))
          .sort((x, y) => y.stars - x.stars || updatedDesc(x, y) || byIdAsc(x, y))
          .slice(0, a.limit);
      },
      shoreBeach: async (ctx: CommandContext, a: Parameters<BeechStore['readModels']['shoreBeach']>[1]) => {
        const c = normalizeCode(a.code);
        if (c.length !== 6) return null;
        const sentinel = await get(db.collection('beachCodes').doc(c));
        const beachId = sentinel.data()?.beachId as string | undefined;
        if (!beachId || !validId(beachId)) return null;
        const [doc, scores] = await Promise.all([
          get(beachRef(beachId)), starScores(ctx.now, a.risingWindowMs, a.risingHalfLifeMs),
        ]);
        if (!doc.exists) return null;
        const d = doc.data() as Doc;
        if (!d.publicEligible) return null;
        return shoreRowOf(doc.id, d, scores, ctx.now, a.risingWindowMs, a.risingHalfLifeMs);
      },
      shoreCounts: async () => {
        const beaches = await publicBeaches();
        const places: Record<string, number> = {};
        for (const b of beaches) {
          const loc = b.data.location as string | null;
          if (loc) places[loc] = (places[loc] ?? 0) + 1;
        }
        return { beaches: beaches.length, places };
      },
      publicBeachSand: async (_ctx: CommandContext, { code }: { code: string }) => {
        const c = normalizeCode(code);
        if (!validId(c)) return null;
        const sentinel = await get(db.collection('beachCodes').doc(c));
        const beachId = sentinel.data()?.beachId as string | undefined;
        if (!beachId || !validId(beachId)) return null;
        const [doc, sand] = await Promise.all([get(beachRef(beachId)), get(sandRef(beachId))]);
        if (!doc.exists || !sand.exists) return null;
        const d = doc.data() as Doc;
        if (!d.publicEligible) return null;
        const bytes = sandBytes((sand.data() as Doc).sand);
        if (!bytes) return null;
        return {
          ...beachRow(doc.id, d, c),
          pier: Boolean(d.pier_attached) && Boolean(d.pier_site),
          sand: bytes,
        };
      },
      randomPublicCode: async (_ctx: CommandContext, { pick }: { pick: number }) => {
        const beaches = await publicBeaches();
        if (!beaches.length) return null;
        const codes = beaches.map((b) => String(b.data.code ?? '')).filter(Boolean).sort();
        if (!codes.length) return null;
        return codes[Math.min(codes.length - 1, Math.floor(pick * codes.length))];
      },
      sitemapBeaches: async (_ctx: CommandContext, { limit }: { limit: number }) => {
        const beaches = await publicBeaches();
        return beaches
          .map((b) => ({
            code: String(b.data.code ?? ''),
            updatedAt: b.data.updated_at == null ? null : Number(b.data.updated_at),
          }))
          .sort((x, y) => (y.updatedAt ?? -Infinity) - (x.updatedAt ?? -Infinity))
          .slice(0, limit);
      },
      uniqueFinders: async () => {
        const snap = await queryGet(db.collection('uniqueItems').where('ownerId', '!=', null));
        return Object.fromEntries(
          snap.docs.map((d) => [d.id, String((d.data() as Doc).foundBy ?? '')]),
        );
      },
    } as unknown as BeechStore['readModels'],
    admin: {
      ...stubArea('admin', FIRESTORE_NOT_IMPLEMENTED_COMMANDS),
      ...blobs.admin,
      // Append log. Non-ambient there is no tx (a plain set); ambient
      // callback re-runs are safe because uncommitted writes are
      // discarded, so only the final attempt's line lands.
      audit: async (ctx: CommandContext, { actor, action, targetType, targetId, detail }: { actor: string; action: string; targetType: string; targetId: string; detail: Record<string, unknown> }) => {
        const ref = db.collection('adminAudit').doc(logId(ctx.now, randomUUID()));
        const line = { actor, action, targetType, targetId, detail: stripUndefined(detail), createdAt: ctx.now };
        if (ambientTx) ambientTx.set(ref, line);
        else await ref.set(line);
      },
      // Suspension + hide + audit. The user doc is the serializing
      // read set (a visit's Firestore form must read
      // notesSuspendedUntil in its tx — shape commitment, as the PG
      // visit checks under the user row lock). Hide drains in
      // <=499-write batches after the suspension commits, then the
      // audit appends with the exact total; a crash between leaves
      // the suspension standing without its audit line — the PG form
      // is atomic, this is the named Firestore leak until hide is
      // bounded by a maintained counter. Ambient transact takes one
      // hide batch and audits in the same tx (composition bounds it).
      suspendNotes: async (ctx: CommandContext, { userId, until, hide, actor, days }: { userId: string; until: number; hide: boolean; actor: string; days: number }) => {
        if (!validId(userId)) return 'not-found' as const;
        const auditRef = db.collection('adminAudit').doc(logId(ctx.now, randomUUID()));
        const auditLine = (hidden: number) => ({
          actor, action: 'notes.suspend', targetType: 'user', targetId: userId,
          detail: { days, until, hidden }, createdAt: ctx.now,
        });
        const first = await runTx('admin.suspendNotes', async (tx) => {
          // Reads all precede writes (Firestore tx rule).
          const user = await tx.get(userRef(userId));
          if (!user.exists) return null;
          const snap = hide
            ? await tx.get(db.collection('notes')
                .where('fromId', '==', userId).where('hiddenAt', '==', null).limit(498))
            : null;
          tx.update(userRef(userId), { notesSuspendedUntil: until });
          if (!hide) {
            tx.set(auditRef, auditLine(0));
            return 0;
          }
          for (const doc of snap!.docs) tx.update(doc.ref, { hiddenAt: ctx.now });
          if (ambientTx) tx.set(auditRef, auditLine(snap!.docs.length));
          return snap!.docs.length;
        });
        if (first === null) return 'not-found' as const;
        let hidden = first;
        if (hide && !ambientTx) {
          for (;;) {
            const batch = await runTx('admin.suspendNotes', async (tx) => {
              const snap = await tx.get(db.collection('notes')
                .where('fromId', '==', userId).where('hiddenAt', '==', null).limit(499));
              for (const doc of snap.docs) tx.update(doc.ref, { hiddenAt: ctx.now });
              return snap.docs.length;
            });
            hidden += batch;
            if (batch < 499) break;
          }
          await auditRef.set(auditLine(hidden));
        }
        return { hidden };
      },
      liftNotes: async (ctx: CommandContext, { userId, actor }: { userId: string; actor: string }) => {
        if (!validId(userId)) return 'not-found' as const;
        const auditRef = db.collection('adminAudit').doc(logId(ctx.now, randomUUID()));
        const lifted = await runTx('admin.liftNotes', async (tx) => {
          const user = await tx.get(userRef(userId));
          if (!user.exists) return false;
          tx.update(userRef(userId), { notesSuspendedUntil: null });
          tx.set(auditRef, {
            actor, action: 'notes.lift', targetType: 'user', targetId: userId,
            detail: {}, createdAt: ctx.now,
          });
          return true;
        });
        return lifted ? ('lifted' as const) : ('not-found' as const);
      },

      // ---- wave 8: admin remainder ----
      sessionByTokenHash: async (_ctx: CommandContext, { tokenHash }: { tokenHash: string }) => {
        if (!validId(tokenHash)) return null;
        const doc = await get(db.collection('adminSessions').doc(tokenHash));
        if (!doc.exists) return null;
        const d = doc.data() as Doc;
        return { email: String(d.email ?? ''), expires_at: String(d.expiresAt ?? 0) };
      },
      startSession: async (_ctx: CommandContext, { tokenHash, email, createdAt, expiresAt }: { tokenHash: string; email: string; createdAt: number; expiresAt: number }) => {
        const ref = db.collection('adminSessions').doc(tokenHash);
        const line = { email, createdAt, expiresAt, expireAt: new Date(expiresAt) };
        // Reads all precede writes (Firestore tx rule), so this
        // composes under an ambient transaction: the duplicate check
        // and the expired-prune batch are read before the session
        // set, never after it. PG's PK insert throws on a duplicate
        // token hash; never silently overwrite an existing session
        // (accounts.startSession guards the same way). Prune expired
        // as PG's DELETE does, batched (first batch <=498 deletes
        // beside the set, then <=499/tx; TTL backstop); ambient
        // composition prunes one bounded batch. A session already
        // expired at createdAt is pruned by PG's insert-then-delete,
        // so it is not written here either.
        let limit = 498;
        for (let first = true; ; first = false) {
          const batch = await runTx('admin.startSession', async (tx) => {
            if (first) {
              const existing = await tx.get(ref);
              if (existing.exists) {
                throw new StoreError('conflict', 'admin.startSession token hash already exists');
              }
            }
            const snap = await tx.get(db.collection('adminSessions').where('expiresAt', '<', createdAt).limit(limit));
            if (first && expiresAt >= createdAt) tx.set(ref, line);
            for (const doc of snap.docs) tx.delete(doc.ref);
            return snap.docs.length;
          });
          if (batch < limit || ambientTx) break;
          limit = 499;
        }
      },
      endSession: async (_ctx: CommandContext, { tokenHash }: { tokenHash: string }) => {
        if (!validId(tokenHash)) return;
        const ref = db.collection('adminSessions').doc(tokenHash);
        if (ambientTx) ambientTx.delete(ref);
        else await ref.delete();
      },
      listGiftCards: async () => {
        // Shape obligation (header): issuedAt on every giftCards
        // doc (issuer stamps it; migrator must too), or orderBy
        // silently excludes the card from this list.
        const snap = await queryGet(db.collection('giftCards').orderBy('issuedAt', 'desc').limit(100));
        const cards = snap.docs.map((d) => ({ id: d.id, data: d.data() as Doc }));
        const redeemers = [...new Set(cards.map((c) => c.data.redeemedBy as string | null).filter((v): v is string => Boolean(v) && validId(v as string)))];
        const names = new Map<string, string>();
        await Promise.all(redeemers.map(async (id) => {
          const u = await get(userRef(id));
          if (u.exists) names.set(id, String((u.data() as Doc).name ?? ''));
        }));
        return cards.map(({ id, data: d }) => ({
          id,
          amount_cents: Number(d.amountCents ?? 0),
          status: String(d.status ?? ''),
          issued_at: String(d.issuedAt ?? 0),
          expires_at: d.expiresAt === null || d.expiresAt === undefined ? null : String(d.expiresAt),
          redeemed_at: d.redeemedAt === null || d.redeemedAt === undefined ? null : String(d.redeemedAt),
          note: String(d.note ?? ''),
          // PG LEFT JOIN: a deleted redeemer reads null, as here.
          redeemed_name: d.redeemedBy ? (names.get(String(d.redeemedBy)) ?? null) : null,
        }));
      },
      disableGiftCard: async (_ctx: CommandContext, { id }: { id: string }) => {
        if (!validId(id)) return false;
        return runTx('admin.disableGiftCard', async (tx) => {
          const ref = db.collection('giftCards').doc(id);
          const doc = await tx.get(ref);
          if (!doc.exists || (doc.data() as Doc).status !== 'active') return false;
          tx.update(ref, { status: 'disabled' });
          return true;
        });
      },
      createPromo: async (ctx: CommandContext, a: { code: string; kind: string; value: number; appliesTo: string | null; maxUses: number | null; expiresAt: number | null }) => {
        await runTx('admin.createPromo', async (tx) => {
          const ref = db.collection('promoCodes').doc(a.code);
          const doc = await tx.get(ref);
          if (doc.exists) {
            // PG unique violation shape: the handler maps 23505 to 409.
            throw Object.assign(new Error('promo code already exists'), { code: '23505' });
          }
          tx.set(ref, {
            kind: a.kind, value: a.value, appliesTo: a.appliesTo,
            maxUses: a.maxUses, uses: 0, active: true,
            createdAt: ctx.now, expiresAt: a.expiresAt,
          });
        });
      },
      listPromos: async () => {
        const snap = await queryGet(db.collection('promoCodes').orderBy('createdAt', 'desc').limit(100));
        return snap.docs.map((d) => {
          const v = d.data() as Doc;
          return {
            code: d.id,
            kind: String(v.kind ?? ''),
            value: Number(v.value ?? 0),
            applies_to: (v.appliesTo as string | null) ?? null,
            max_uses: v.maxUses === null || v.maxUses === undefined ? null : Number(v.maxUses),
            uses: Number(v.uses ?? 0),
            active: Boolean(v.active),
            created_at: String(v.createdAt ?? 0),
            expires_at: v.expiresAt === null || v.expiresAt === undefined ? null : String(v.expiresAt),
          };
        });
      },
      disablePromo: async (_ctx: CommandContext, { code }: { code: string }) => {
        if (!validId(code)) return false;
        return runTx('admin.disablePromo', async (tx) => {
          const ref = db.collection('promoCodes').doc(code);
          const doc = await tx.get(ref);
          if (!doc.exists || !(doc.data() as Doc).active) return false;
          tx.update(ref, { active: false });
          return true;
        });
      },
      beach: async (_ctx: CommandContext, { beachId }: { beachId: string }) => {
        if (!validId(beachId)) return null;
        const doc = await get(beachRef(beachId));
        if (!doc.exists) return null;
        const d = doc.data() as Doc;
        const ownerId = String(d.owner_id ?? '');
        if (!validId(ownerId)) return null; // PG JOIN parity
        const neighbors = (d.neighbors as Doc | undefined) ?? {};
        const [owner, left, right, sand] = await Promise.all([
          get(userRef(ownerId)),
          neighbors.left && validId(String(neighbors.left)) ? get(beachRef(String(neighbors.left))) : null,
          neighbors.right && validId(String(neighbors.right)) ? get(beachRef(String(neighbors.right))) : null,
          get(beachRef(beachId).collection('sand').doc('current')),
        ]);
        if (!owner.exists) return null;
        const o = owner.data() as Doc;
        const sandBytes = sand.exists ? (sand.data() as Doc).sand : null;
        return {
          id: beachId,
          code: String(d.code ?? ''),
          name: String(d.beach_name ?? ''),
          home: Boolean(d.home),
          on_shore: Boolean(d.on_shore),
          location: (d.location as string | null) ?? null,
          nx: d.nx === null || d.nx === undefined ? null : Number(d.nx),
          ny: d.ny === null || d.ny === undefined ? null : Number(d.ny),
          version: Number(d.version ?? 0),
          epoch: Number(d.epoch ?? 0),
          updated_at: d.updated_at === null || d.updated_at === undefined ? null : String(d.updated_at),
          created_at: String(d.created_at ?? 0),
          bytes: sandBytes === null || sandBytes === undefined
            ? null
            : ((sandBytes as { length?: number }).length ?? null),
          items: (d.items as Record<string, number>) ?? {},
          owner_id: ownerId,
          owner_name: String(o.name ?? ''),
          owner_email: (o.email as string | null) ?? null,
          owner_provider: String(o.provider ?? ''),
          left_code: left?.exists ? String((left.data() as Doc).code ?? '') : null,
          right_code: right?.exists ? String((right.data() as Doc).code ?? '') : null,
        };
      },
      updateBeach: async (_ctx: CommandContext, { beachId, name, onShore }: { beachId: string; name?: string; onShore?: boolean }) => {
        if (!validId(beachId)) return;
        await runTx('admin.updateBeach', async (tx) => {
          const doc = await tx.get(beachRef(beachId));
          if (!doc.exists) return; // PG UPDATE of a gone beach is a no-op
          const d = doc.data() as Doc;
          const patch: Doc = {};
          if (name !== undefined) patch.beach_name = name;
          if (onShore !== undefined) {
            patch.on_shore = onShore;
            // Eligibility denorms flip with on_shore (wave 4
            // obligation): public = on_shore+saved, stretch-end =
            // on_shore + no right neighbor + saved-or-linked.
            const neighbors = (d.neighbors as Doc | undefined) ?? {};
            patch.publicEligible = onShore && Boolean(d.saved);
            patch.stretchEndEligible = onShore && !neighbors.right && (Boolean(d.saved) || Boolean(neighbors.left));
          }
          if (Object.keys(patch).length) tx.update(beachRef(beachId), patch);
        });
      },
      setBeachCode: async (_ctx: CommandContext, { beachId, code, home, ownerId }: { beachId: string; code: string; home: boolean; ownerId: string }) => {
        await runTx('admin.setBeachCode', async (tx) => {
          const doc = await tx.get(beachRef(beachId));
          if (!doc.exists) return; // PG UPDATE no-op; handler read it first
          const d = doc.data() as Doc;
          const oldCode = String(d.code ?? '');
          const [taken, owner] = await tx.getAll(
            db.collection('beachCodes').doc(code),
            userRef(ownerId),
          );
          if (taken.exists && String((taken.data() as Doc).beachId ?? '') !== beachId) {
            throw Object.assign(new Error('beach code already exists'), { code: '23505' });
          }
          const followsOwner = home && beachId === ownerId && owner.exists;
          const oldNeighbor = followsOwner
            ? String((owner.data() as Doc).neighborCode ?? '')
            : '';
          // Old sentinels are deleted only if they still point at this
          // beach/owner — a drifted or reclaimed sentinel is another
          // beach's live lookup, not this rotation's to remove. Read
          // them before any write (reads-before-writes).
          const oldBeachRef = oldCode && oldCode !== code && validId(oldCode)
            ? db.collection('beachCodes').doc(oldCode) : null;
          const oldNeighborRef = oldNeighbor && oldNeighbor !== code && validId(oldNeighbor)
            ? db.collection('neighborCodes').doc(oldNeighbor) : null;
          const oldRefs = [oldBeachRef, oldNeighborRef].filter(
            (r): r is NonNullable<typeof r> => r !== null);
          const oldDocs = oldRefs.length ? await tx.getAll(...oldRefs) : [];
          const oldBeachSentinel = oldBeachRef ? oldDocs[0] : undefined;
          const oldNeighborSentinel = oldNeighborRef
            ? oldDocs[oldBeachRef ? 1 : 0] : undefined;
          tx.update(beachRef(beachId), { code });
          if (oldBeachRef && oldBeachSentinel?.exists
            && String((oldBeachSentinel.data() as Doc).beachId ?? '') === beachId) {
            tx.delete(oldBeachRef);
          }
          tx.set(db.collection('beachCodes').doc(code), { beachId });
          // Owner neighbor_code follows best-effort on PG (failure
          // swallowed); here it is the same tx when the owner exists.
          if (followsOwner) {
            tx.update(userRef(ownerId), { neighborCode: code });
            if (oldNeighborRef && oldNeighborSentinel?.exists
              && String((oldNeighborSentinel.data() as Doc).userId ?? '') === ownerId) {
              tx.delete(oldNeighborRef);
            }
            tx.set(db.collection('neighborCodes').doc(code), { userId: ownerId });
          }
        });
      },
      // Part two neighbors: clear both denorm ends + stretch
      // eligibility in one tx; false = no neighbor on that side
      // (PG DELETE ... RETURNING parity; no request delete here —
      // admin form never took back requests).
      unlinkBeach: async (_ctx: CommandContext, { beachId, side }: { beachId: string; side: Side }) => {
        if (!validId(beachId)) return false;
        return runTx('admin.unlinkBeach', async (tx) => {
          const beach = await tx.get(beachRef(beachId));
          const neighborId = beach.exists
            ? (((beach.data() as Doc).neighbors as Doc | undefined)?.[side] as string | null | undefined) ?? null
            : null;
          const neighbor = neighborId && validId(neighborId)
            ? await tx.get(beachRef(neighborId)) : null;
          return unlinkDenorm(tx, beachId, side, beach, neighbor, neighborId);
        });
      },
      beachSand: async (_ctx: CommandContext, { beachId }: { beachId: string }) => {
        if (!validId(beachId)) return null;
        const [doc, sand] = await Promise.all([
          get(beachRef(beachId)),
          get(beachRef(beachId).collection('sand').doc('current')),
        ]);
        if (!doc.exists) return null;
        return { sand: sand.exists ? ((sand.data() as Doc).sand ?? null) : null };
      },
      // Ledger correction on the user money doc: same debt-first /
      // take-then-debt formulas as money.credit/clawBack, ledger
      // append + audit in the same tx (PG atomicity preserved).
      adjustLedger: async (ctx: CommandContext, { userId, bucks, kind, reason, actor }: { userId: string; bucks: number; kind: string; reason: string; actor: string }) => {
        if (!validId(userId)) return 'not-found' as const;
        const auditRef = db.collection('adminAudit').doc(logId(ctx.now, randomUUID()));
        const ledgerRef = userRef(userId).collection('creditLedger').doc(logId(ctx.now, randomUUID()));
        return runTx('admin.adjustLedger', async (tx) => {
          const doc = await tx.get(userRef(userId));
          if (!doc.exists) return 'not-found' as const;
          const d = doc.data() as Doc;
          const creditCents = Number(d.creditCents ?? 0);
          const debtCents = Number(d.debtCents ?? 0);
          const cents = Math.abs(bucks) * BUCK;
          let afterCredit = creditCents;
          let afterDebt = debtCents;
          let ledgerDelta = 0;
          if (bucks > 0) {
            const recovered = Math.min(debtCents, cents);
            ledgerDelta = cents - recovered;
            afterCredit = creditCents + ledgerDelta;
            afterDebt = debtCents - recovered;
          } else {
            const taken = Math.min(creditCents, cents);
            ledgerDelta = -taken;
            afterCredit = creditCents - taken;
            afterDebt = debtCents + cents - taken;
          }
          const out = {
            before: { bucks: centsToBucks(creditCents), debt: centsToBucks(debtCents) },
            after: { bucks: centsToBucks(afterCredit), debt: centsToBucks(afterDebt) },
          };
          tx.update(userRef(userId), { creditCents: afterCredit, debtCents: afterDebt });
          if (ledgerDelta !== 0) {
            tx.set(ledgerRef, { kind, amountCents: ledgerDelta, ref: reason, createdAt: ctx.now });
          }
          tx.set(auditRef, {
            actor,
            action: kind === 'admin_refund' ? 'user.bb_refund' : 'user.ledger_adjustment',
            targetType: 'user', targetId: userId,
            detail: { bucks, kind, reason, ...out }, createdAt: ctx.now,
          });
          return out;
        });
      },
      forgiveDebt: async (ctx: CommandContext, { userId, requestedBucks, reason, actor }: { userId: string; requestedBucks: number | null; reason: string; actor: string }) => {
        if (!validId(userId)) return 'not-found' as const;
        const auditRef = db.collection('adminAudit').doc(logId(ctx.now, randomUUID()));
        return runTx('admin.forgiveDebt', async (tx) => {
          const doc = await tx.get(userRef(userId));
          if (!doc.exists) return 'not-found' as const;
          const d = doc.data() as Doc;
          const creditCents = Number(d.creditCents ?? 0);
          const debtCents = Number(d.debtCents ?? 0);
          if (debtCents <= 0) return 'no-debt' as const;
          const forgiveCents = requestedBucks === null ? debtCents : Math.min(debtCents, requestedBucks * BUCK);
          const out = {
            forgiven: centsToBucks(forgiveCents),
            before: { bucks: centsToBucks(creditCents), debt: centsToBucks(debtCents) },
            after: { bucks: centsToBucks(creditCents), debt: centsToBucks(debtCents - forgiveCents) },
          };
          tx.update(userRef(userId), { debtCents: debtCents - forgiveCents });
          tx.set(auditRef, {
            actor, action: 'user.forgive_debt', targetType: 'user', targetId: userId,
            detail: { reason, ...out }, createdAt: ctx.now,
          });
          return out;
        });
      },
      listSystemMessages: async () => {
        // Shape obligation (header): every doc must carry createdAt
        // (orderBy excludes docs missing it) and legacyId, the
        // numeric PG id — without legacyId the id below falls back
        // to the day-string doc id, which the handler Number()s to
        // NaN. The migrator and the fan-out writer must stamp both.
        const snap = await queryGet(db.collection('systemMessages').orderBy('createdAt', 'desc').limit(30));
        return snap.docs.map((d) => {
          const v = d.data() as Doc;
          return {
            id: String(v.legacyId ?? d.id),
            day: String(v.day ?? d.id),
            text: String(v.text ?? ''),
            created_by: String(v.createdBy ?? ''),
            created_at: String(v.createdAt ?? 0),
          };
        });
      },
      listAudit: async () => {
        // Explicit __name__ desc secondary order: PG ties break by id
        // desc, and the limit must cut after that tiebreak, not fetch
        // an arbitrary 100 of a >100 same-createdAt set.
        const snap = await queryGet(db.collection('adminAudit')
          .orderBy('createdAt', 'desc').orderBy(FieldPath.documentId(), 'desc').limit(100));
        return snap.docs
          .map((d) => ({ id: d.id, v: d.data() as Doc }))
          .sort((a, b) => Number(b.v.createdAt ?? 0) - Number(a.v.createdAt ?? 0) || (a.id < b.id ? 1 : -1))
          .map(({ v }) => ({
            actor: String(v.actor ?? ''),
            action: String(v.action ?? ''),
            target_type: String(v.targetType ?? ''),
            target_id: String(v.targetId ?? ''),
            detail: v.detail ?? {},
            created_at: String(v.createdAt ?? 0),
          }));
      },
    } as unknown as BeechStore['admin'],
    // One runTransaction; the callback may re-run under contention, so it
    // obeys the purity contract in store.ts. Nested transact joins the
    // ambient transaction (pg.ts semantics).
    // Composition caveat (unlike PG): two money.credit calls for the
    // SAME user inside one transact fail on Firestore — the second
    // credit reads the user doc after the first wrote it, and Firestore
    // transactions require all reads before all writes. Combine them
    // into one credit, or read everything first; sequential same-doc
    // commands do not compose here the way they do on Postgres.
    transact: async <T>(fn: (uow: UnitOfWork) => Promise<T>): Promise<T> => {
      if (ambientTx) return fn(store);
      try {
        return await db.runTransaction((tx) => fn(createFirestoreStore(db, tx, opts)));
      } catch (e) {
        throw mapAborted(e, 'transact');
      }
    },
    close: () => db.terminate(),
  };
  return store;
}

/** Open a Firestore client from explicit env. Only called when
    DATA_BACKEND=firestore (factory.ts lazy-imports this module), so the
    Postgres boot path never loads the Firestore/gRPC stack. */
export async function openFirestoreFromEnv(env: NodeJS.ProcessEnv): Promise<Firestore> {
  // Explicit only: no GOOGLE_CLOUD_PROJECT fallback — ambient project
  // env must never silently select the database (prod-safety).
  const projectId = env.FIRESTORE_PROJECT_ID;
  const databaseId = env.FIRESTORE_DATABASE_ID;
  if (!projectId || !databaseId) {
    throw new Error('DATA_BACKEND=firestore requires explicit FIRESTORE_PROJECT_ID and FIRESTORE_DATABASE_ID');
  }
  // Defense in depth, mirroring the Stage 1 proof script: production
  // has no Firestore database until the Stage 5 cutover decision, so
  // refuse beech-prod outright even when explicitly configured.
  // Removing this guard is part of that decision.
  if (projectId === 'beech-prod') {
    throw new Error('refusing to open Firestore against beech-prod until the Stage 5 cutover decision');
  }
  const { Firestore } = await import('@google-cloud/firestore');
  return new Firestore({ projectId, databaseId });
}
