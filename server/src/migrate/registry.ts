// Mapper registry (plan §8.1, Appendix A/B): one entry per live table —
// deterministic document path from PK/natural key, sentinel docs emitted
// alongside, and the field policy (secrets land raw in their docs — live
// credentials the cutover target needs — and are hashed in every
// manifest/report; blobs content-addressed).
// Same source row -> same doc path, so re-runs overwrite in place and a
// dry-run manifest is byte-stable. The independent verifier (verify.ts)
// deliberately does NOT read this registry, so a mapper bug cannot certify
// its own output (plan §8.3).
import { createHash } from 'node:crypto';

export type Row = Record<string, unknown>;

export interface PlannedSentinel {
  /** full doc path, e.g. neighborCodes/ABC123 */
  path: string;
  /** entity the sentinel claims uniqueness for (compared by the verifier) */
  owner: string;
}

export interface TableMapper {
  table: string;
  /** Appendix A target, human-readable */
  target: string;
  /** deterministic Firestore doc path for one source row */
  docPath(row: Row): string;
  /** sentinel docs this row also creates (Appendix B), if any */
  sentinels?(row: Row): PlannedSentinel[];
  /**
   * columns carrying live credentials: written RAW into their target
   * docs (transform.ts), hashed in canonicalDoc so manifests/reports
   * never carry the value (plan §2.7)
   */
  secretColumns?: string[];
  /** BYTEA columns -> content-addressed blob reference, never inline bytes */
  blobColumns?: string[];
  /**
   * false = catalogued for completeness but never copied as data
   * (shadow_stream/shadow_commands: the counter/journal stay in Postgres;
   * the target-side shadowMeta/shadowReceipts are written by the applier,
   * and copying source rows over them would corrupt progress/receipts).
   * Manifest/write count rows with plannedDocs 0.
   */
  copy?: boolean;
  notes?: string;
}

export function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function str(row: Row, col: string): string {
  const v = row[col];
  if (v === null || v === undefined) throw new Error(`missing ${col} for doc id`);
  return String(v);
}

function opt(row: Row, col: string): string | null {
  const v = row[col];
  return v === null || v === undefined ? null : String(v);
}

/** epoch-ms padded so ID-ordered scans are chronological (plan §4.1) */
function padTs(row: Row, col = 'created_at'): string {
  return String(Number(row[col] ?? 0)).padStart(15, '0');
}

/** append-log doc id: <padded ts>_<legacy id>, deterministic (no new uuid) */
function logId(row: Row, tsCol = 'created_at'): string {
  return `${padTs(row, tsCol)}_${str(row, 'id')}`;
}

const M = (m: TableMapper): TableMapper => m;

export const MAPPERS: TableMapper[] = [
  M({
    table: 'users',
    target: 'users/{uuid} + neighborCodes sentinel',
    docPath: (r) => `users/${str(r, 'id')}`,
    sentinels: (r) => [{ path: `neighborCodes/${str(r, 'neighbor_code')}`, owner: str(r, 'id') }],
    notes:
      'balance+debt hot doc; counters/searchTokens derived at write time; ' +
      'shape commitment (wave 4): beachCount counter + created_at epoch-ms on the user doc, ' +
      'populated by the migrator and maintained in-tx by beach create/delete/merge',
  }),
  M({ table: 'sessions', target: 'sessions/{tokenHash} + TTL', docPath: (r) => `sessions/${str(r, 'token_hash')}` }),
  M({
    table: 'admin_sessions',
    target: 'adminSessions/{tokenHash} + TTL',
    docPath: (r) => `adminSessions/${str(r, 'token_hash')}`,
  }),
  M({
    table: 'user_identities',
    target: 'identities/{provider}_{hash(sub)}',
    docPath: (r) => `identities/${str(r, 'provider')}_${sha256(str(r, 'provider_sub'))}`,
    secretColumns: ['apple_refresh_token'],
    notes: 'raw sub kept as field; refresh token never in manifest/journal (plan §2.7)',
  }),
  M({
    table: 'account_link_codes',
    target: 'accountLinkCodes/{codeHash} + TTL',
    docPath: (r) => `accountLinkCodes/${str(r, 'code_hash')}`,
  }),
  M({
    table: 'edit_sessions',
    target: 'users/{id}/private/editSession (no TTL)',
    docPath: (r) => `users/${str(r, 'user_id')}/private/editSession`,
    // token is a live lease/bearer credential (migrations.ts edit_sessions)
    secretColumns: ['token'],
  }),
  M({
    table: 'beach',
    target: 'beaches/{uuid} + beaches/{id}/sand/current + beachCodes sentinel',
    docPath: (r) => `beaches/${str(r, 'id')}`,
    sentinels: (r) => [{ path: `beachCodes/${str(r, 'code')}`, owner: str(r, 'id') }],
    blobColumns: ['sand'],
    notes:
      'sand split to subdoc so shore lists never fetch it (plan §4.1); ' +
      'shape commitment (wave 4 beaches CRUD/shoreWalk): beach doc carries home, items, ' +
      'sections_rev, pier_attached/pier_site, neighbors {left,right} id denorms, ' +
      'stretchEndEligible + stretchKey (padded created_at + id), publicEligible, stars, ' +
      'updated_at (null allowed; publicAnchor orderBy excludes docs missing stars/updated_at) — ' +
      'migrator populates all; link/unlink/delete maintain neighbor denorms in-tx, and ' +
      'save (sand null -> saved) + on-shore toggle writers must also maintain ' +
      'stretchEndEligible/publicEligible in-tx, not just link/unlink/delete; ' +
      'shape commitment (wave 5 save): beach doc also carries nx, ny, epoch, ' +
      'simulated_until, saved and the items count map (distinct ids bounded by ' +
      'the 2,000-object save cap), sand bytes in beaches/{id}/sand/current ' +
      '(<=768 KiB) written in the same tx as the metadata by beaches.saveSand; ' +
      'shape commitment (wave 7 live/shore): beach doc also carries here_until, ' +
      'viewed_until, owner_seen_at, copied_from (all explicit nulls) — liveState/' +
      'here/viewed/liveStatus and copyInfo read them; shore pier is ' +
      'pier_attached && pier_site (PIER_SHOWN parity)',
  }),
  M({
    table: 'neighbors',
    target: 'beaches/{id}/neighbors/{side} + neighborSlots sentinel',
    docPath: (r) => `beaches/${str(r, 'beach_id')}/neighbors/${str(r, 'side')}`,
    sentinels: (r) => [
      { path: `neighborSlots/${str(r, 'neighbor_beach_id')}_${str(r, 'side')}`, owner: str(r, 'beach_id') },
    ],
    notes:
      'shape commitment (wave 4 shoreWalk): each link also denormalizes onto both beach docs ' +
      '(neighbors {left,right} ids + stretchEndEligible); migrator populates, link/unlink maintain ' +
      'both in-tx — and save (sand null -> saved) / on-shore toggle writers must also maintain ' +
      'stretchEndEligible, since ENDS eligibility flips on saved/on_shore too, not just links',
  }),
  M({
    table: 'neighbor_requests',
    target: 'neighborRequests/{from}_{side}',
    docPath: (r) => `neighborRequests/${str(r, 'from_beach')}_${str(r, 'side')}`,
    notes:
      'shape commitment (comms.block, store/firestore.ts): each doc carries fromOwnerId/toOwnerId ' +
      'denormalized owner ids of the from/to beaches, indexed neighborRequests(toOwnerId, fromOwnerId); ' +
      'the migrator must populate them (join beach.owner_id) and request creation must write them, ' +
      'else block cleanup silently no-ops on Firestore; createdAt must be numeric on every doc ' +
      '(migrator from PG created_at, askNeighbor writes it) or the incoming orderBy(createdAt desc) ' +
      'list silently drops the request',
  }),
  M({
    table: 'favorites',
    target: 'users/{id}/favorites/{beachId}',
    docPath: (r) => `users/${str(r, 'user_id')}/favorites/${str(r, 'beach_id')}`,
    notes: 'shape commitment (saga wave): doc carries userId+beachId beside createdAt (runtime star stamps them) so deletion/merge collection-group sweeps find favorites by beachId; CG favorites(beachId) index',
  }),
  M({
    table: 'star_first',
    target: 'users/{id}/starFirst/{beachId}',
    docPath: (r) => `users/${str(r, 'user_id')}/starFirst/${str(r, 'beach_id')}`,
    notes: 'shape commitment: {at, active, velocityCounted, userId, beachId}; active mirrors favorite existence, velocityCounted = active non-owner star inside rising window at migration (derived pass stamps it; star/unstar/expireRisingStars maintain it) — shore scoring scans CG starFirst(active), saga sweeps CG starFirst(beachId)',
  }),
  M({
    table: 'ratings',
    target: 'beaches/{id}/ratings/{raterId}',
    docPath: (r) => `beaches/${str(r, 'beach_id')}/ratings/${str(r, 'rater_id')}`,
  }),
  M({
    table: 'blocks',
    target: 'users/{id}/blocks/{blockedId}',
    docPath: (r) => `users/${str(r, 'blocker_id')}/blocks/${str(r, 'blocked_id')}`,
    notes: 'shape commitment (saga wave): doc carries blockerId+blockedId beside createdAt (runtime block stamps them) so deletion/merge sweeps find blocks by blockedId; CG blocks(blockedId) index',
  }),
  M({
    table: 'notes',
    target: 'notes/{ts_id}',
    docPath: (r) => `notes/${logId(r)}`,
    notes: 'explicit hiddenAt: null for visible notes: suspension hide sweep queries hiddenAt == null, which excludes docs missing the field (wave 5 admin)',
  }),
  M({
    table: 'reports',
    target: 'reports/{hash(reporter_note)} (null reporter: hash(deleted_id_note))',
    // reporter_id is ON DELETE SET NULL and the unique index permits
    // multiple NULL-reporter rows per note, so the fallback must carry the
    // legacy id to stay unique; 'null-reporter:' cannot collide with a
    // reporter UUID in the hashed input.
    docPath: (r) => {
      const reporter = opt(r, 'reporter_id');
      return reporter
        ? `reports/${sha256(`${reporter}_${str(r, 'note_id')}`)}`
        : `reports/${sha256(`null-reporter:${str(r, 'id')}:${str(r, 'note_id')}`)}`;
    },
  }),
  M({
    table: 'beach_copies',
    target: 'beaches/{src}/copies/{copierId}',
    docPath: (r) => `beaches/${str(r, 'source_beach')}/copies/${str(r, 'copier')}`,
    notes: 'wave 7 copyInfo counts this subcollection; beach doc copied_from denorm (explicit null) names the source beach',
  }),
  M({
    table: 'checkpoints',
    target: 'users/{id}/checkpoints/{uuid} + sand subdoc + checkpointSlots sentinel',
    docPath: (r) => `users/${str(r, 'owner_id')}/checkpoints/${str(r, 'id')}`,
    sentinels: (r) => {
      const origin = opt(r, 'origin_beach_id');
      return origin && (r.kind === 'auto' || r.kind === 'tide')
        ? [{ path: `checkpointSlots/${origin}_${str(r, 'kind')}`, owner: str(r, 'id') }]
        : [];
    },
    blobColumns: ['sand'],
  }),
  M({
    table: 'beach_sections',
    target: 'beaches/{id}/sections/{row}',
    docPath: (r) => `beaches/${str(r, 'beach_id')}/sections/${str(r, 'row')}`,
    notes:
      'shape commitment (wave 5 saveSections): row docs {itemId, ownerId, placedAt} ' +
      '(<=4 rows) plus the beach-doc sections comma-string + sections_rev denorm; ' +
      'migrator populates both, saveSections maintains both in one tx under the ' +
      'sections_rev compare-and-set, else placed counts silently miss rows',
  }),
  M({
    table: 'beach_piers',
    target: 'beaches/{id}/pier/current',
    docPath: (r) => `beaches/${str(r, 'beach_id')}/pier/current`,
    notes:
      'shape commitment (wave 5 counts): placed-pier counts read the beach-doc ' +
      'pier_attached denorm, so pier land/lift/delete writers must maintain it ' +
      'in-tx and the migrator must populate it; the beaches/{id}/pier/current ' +
      'doc (the beach_piers row itself: owner/placed_at) must be maintained ' +
      'in the same tx alongside the denorm — land sets both, lift/delete ' +
      'removes both — never left as a migrator-only copy, or it silently ' +
      'goes stale (a lifted pier still on record) once a writer lands',
  }),
  M({
    table: 'beach_snacks',
    target: 'beaches/{id}/snack/current',
    docPath: (r) => `beaches/${str(r, 'beach_id')}/snack/current`,
    notes: 'shape commitment (wave 6 pets): { userId, inventoryLotId, tossedAt, wildSpecies, petPrevFedAt } with explicit nulls',
  }),
  M({
    table: 'castle_designs',
    target: 'users/{id}/castleDesigns/{hash(name)}',
    docPath: (r) => `users/${str(r, 'owner_id')}/castleDesigns/${sha256(str(r, 'name'))}`,
  }),
  M({
    table: 'sim_lease',
    target: 'beaches/{id}/lease/sim',
    docPath: (r) => `beaches/${str(r, 'beach_id')}/lease/sim`,
    notes: 'shape commitment (wave 5 lease): {holder, expiresAt}; take/save claim it in-tx, expiry is logical (no TTL delete)',
  }),
  M({
    table: 'beach_events',
    target: 'beaches/{id}/events/{ts_id} + TTL 30d',
    docPath: (r) => `beaches/${str(r, 'beach_id')}/events/${logId(r)}`,
    notes: 'shape commitment (wave 7 live): {fromAt, toAt, tides, sandMoved, lost, brought, checkpoint, createdAt}; applyCatchUp prunes createdAt past 30d, TTL is the backstop; createdAt must be numeric on every doc (migrator from PG created_at, applyCatchUp writes it) or awaySummary range query and the prune miss it; that 30d window bounds awaySummary exact scan',
  }),
  M({
    table: 'inventory',
    target: 'users/{id}/inventory/{id} + bagTotals',
    docPath: (r) => `users/${str(r, 'user_id')}/inventory/${str(r, 'id')}`,
    notes:
      'one-live-unique-item partial index has no equivalent; uniqueItems doc is authoritative (plan §4.2); ' +
      'shape commitment (wave 5 inventory reads): lot docs carry itemId, quantity, source, ' +
      'acquiredAt, expiresAt, unitCents (bag/validation reads), uniqueItems carries ' +
      'foundBy/foundAt/ownerId; gift/trade/buy writers must maintain these + bagTotals; ' +
      'wave 6 pet treat consume/grant/return maintain lots + bagTotals-by-delta when the ' +
      'migrator populated bagTotals (absent stays absent until gift/trade/buy land)',
  }),
  M({
    table: 'unique_items',
    target: 'uniqueItems/{itemId} (authoritative ownership)',
    docPath: (r) => `uniqueItems/${str(r, 'item_id')}`,
    notes: 'shape commitment (wave 7 guide): {ownerId, foundBy, foundAt}; ownerId explicit null when unowned or uniqueFinders (ownerId != null) misses owned docs lacking the field',
  }),
  M({
    table: 'pulls',
    target: 'users/{id}/pulls/{ts_id}',
    docPath: (r) => `users/${str(r, 'user_id')}/pulls/${logId(r)}`,
  }),
  M({
    table: 'pull_state',
    target: 'users/{id}/pullState/{pool}',
    docPath: (r) => `users/${str(r, 'user_id')}/pullState/${str(r, 'pool')}`,
  }),
  M({ table: 'dig_state', target: 'users/{id}/private/digState', docPath: (r) => `users/${str(r, 'user_id')}/private/digState` }),
  M({ table: 'gifts', target: 'gifts/{ts_id}', docPath: (r) => `gifts/${logId(r)}` }),
  M({
    table: 'trade_ins',
    target: 'tradeIns/{ts_id} + denorm purchaseId',
    docPath: (r) => `tradeIns/${logId(r)}`,
    notes: 'purchaseId denormalized from inventory at copy time for clawback without join',
  }),
  M({
    table: 'guide_steps',
    target: 'users/{id}/guideSteps/{step}',
    docPath: (r) => `users/${str(r, 'user_id')}/guideSteps/${str(r, 'step')}`,
  }),
  M({
    table: 'referrals',
    target: 'referrals/{inviteeId} + referralRanks sentinel',
    docPath: (r) => `referrals/${str(r, 'invitee_id')}`,
    sentinels: (r) =>
      r.reward_rank === null || r.reward_rank === undefined
        ? []
        : [{ path: `referralRanks/${str(r, 'inviter_id')}_${str(r, 'reward_rank')}`, owner: str(r, 'invitee_id') }],
  }),
  M({
    table: 'purchases',
    target: 'purchases/{store}_{hash(txn)} (replay guard)',
    docPath: (r) => `purchases/${str(r, 'store')}_${sha256(str(r, 'transaction_id'))}`,
  }),
  M({
    table: 'store_refunds',
    target: 'storeRefunds/{store}_{hash(txn)} (tombstone)',
    docPath: (r) => `storeRefunds/${str(r, 'store')}_${sha256(str(r, 'transaction_id'))}`,
  }),
  M({
    table: 'web_orders',
    target: 'webOrders/{uuid} + webOrderProviderIds sentinel',
    docPath: (r) => `webOrders/${str(r, 'id')}`,
    sentinels: (r) => {
      const pid = opt(r, 'provider_order_id');
      return pid ? [{ path: `webOrderProviderIds/${str(r, 'provider')}_${sha256(pid)}`, owner: str(r, 'id') }] : [];
    },
  }),
  M({
    table: 'steam_orders',
    target: 'steamOrders/{orderId} + steamTransIds sentinel',
    docPath: (r) => `steamOrders/${str(r, 'order_id')}`,
    sentinels: (r) => {
      const tid = opt(r, 'trans_id');
      return tid ? [{ path: `steamTransIds/${sha256(tid)}`, owner: str(r, 'order_id') }] : [];
    },
  }),
  M({
    table: 'gift_cards',
    target: 'giftCards/{uuid} + giftCardHashes sentinel (no TTL)',
    docPath: (r) => `giftCards/${str(r, 'id')}`,
    sentinels: (r) => [{ path: `giftCardHashes/${str(r, 'code_hash')}`, owner: str(r, 'id') }],
    notes: 'issuedAt always written (value or explicit null): admin listGiftCards orderBy(issuedAt desc) excludes docs missing the field (wave 8 admin)',
  }),
  M({
    table: 'promo_codes',
    target: 'promoCodes/{CODE} (hot doc, exact cap)',
    docPath: (r) => `promoCodes/${str(r, 'code')}`,
    notes: 'uses is a lifetime counter: never rebuilt from surviving promo_uses (plan §8.3); createdAt always written (value or explicit null): admin listPromos orderBy(createdAt desc) excludes docs missing the field (wave 8 admin)',
  }),
  M({
    table: 'promo_uses',
    target: 'promoUses/{ts_id} + promoUseClaims sentinel',
    docPath: (r) => `promoUses/${logId(r)}`,
    sentinels: (r) => [{ path: `promoUseClaims/${str(r, 'code')}_${str(r, 'user_id')}`, owner: str(r, 'id') }],
  }),
  M({
    table: 'credit_ledger',
    target: 'users/{id}/creditLedger/{paddedTs}_{id}',
    docPath: (r) => `users/${str(r, 'user_id')}/creditLedger/${logId(r)}`,
  }),
  M({
    table: 'credit_shop_orders',
    target: 'users/{id}/creditShopOrders/{requestId}',
    docPath: (r) => `users/${str(r, 'user_id')}/creditShopOrders/${str(r, 'request_id')}`,
  }),
  M({
    table: 'command_receipts',
    target: 'users/{id}/receipts/{sha256(requestId)}',
    docPath: (r) => `users/${str(r, 'user_id')}/receipts/${sha256(str(r, 'request_id'))}`,
    notes: 'idempotency receipt bound to actor+op+payload digest (migration 59)',
  }),
  M({
    table: 'refund_obligations',
    target: 'refundObligations/{store}_{hash(txn)}_{beneficiary}_{component}_{hash(source)}',
    docPath: (r) =>
      `refundObligations/${str(r, 'store')}_${sha256(str(r, 'transaction_id'))}_${str(r, 'beneficiary_id')}_${str(r, 'component')}_${sha256(str(r, 'source_ref'))}`,
    notes: 'component-keyed clawback marker (migration 60, plan §5.2); insert is the exactly-once claim',
  }),
  M({
    table: 'account_merges',
    target: 'accountMerges/{linkCodeHash}',
    docPath: (r) => `accountMerges/${str(r, 'id')}`,
    notes: 'merge job/progress record (migration 61, plan §5.1); id is the link-code hash, state/step are the saga cursor; no FKs, survives absorbed deletion. users.mergeState + sessionGeneration are the freeze fence',
  }),
  M({
    table: 'shadow_stream',
    copy: false,
    target: 'shadowMeta/stream (target-side progress; source counter not copied)',
    docPath: () => 'shadowMeta/stream',
    notes: 'transactional commit-order counter + snapshot boundary/pause (migration 62, plan §7.1); dark until SHADOW_STREAM enablement; backfill seeds target appliedSeq at boundary_seq',
  }),
  M({
    table: 'shadow_commands',
    copy: false,
    target: 'shadowReceipts/{paddedSeq} (receipts only; journal stays in Postgres)',
    docPath: (r) => `shadowReceipts/${String(r.seq).padStart(12, '0')}`,
    notes: 'command journal recorded in the primary tx (migration 62, plan §7.1); canonical redacted inputs + digests; redacted shadow is validation-only, never promoted (§9)',
  }),
  M({
    table: 'deletion_jobs',
    target: 'deletionJobs/{kind}_{targetId}',
    docPath: (r) => `deletionJobs/${str(r, 'id').replace(':', '_')}`,
    notes: 'deletion job/progress record (migration 63, plan §5.4); deterministic id, state/step are the saga cursor, detail carries pre-tombstone on_shore ids for restore; no FKs, survives target cascade. users/beach.deletionState is the tombstone fence',
  }),
  M({
    table: 'creator_royalties',
    target: 'creatorRoyalties/{hash(purchaseRef)} + royaltyStorePurchases sentinel',
    docPath: (r) => `creatorRoyalties/${sha256(str(r, 'purchase_ref'))}`,
    sentinels: (r) => {
      const sp = opt(r, 'store_purchase_id');
      return sp ? [{ path: `royaltyStorePurchases/${sp}`, owner: str(r, 'id') }] : [];
    },
    notes: 'both unique keys preserved, incl. non-null store_purchase_id (plan §4.2); aggregated rows carry units/reversed_units/reversed_cents, reversal component-keyed (migration 57)',
  }),
  M({
    table: 'creator_price_history',
    target: 'itemSubmissions/{id}/priceHistory/{ts_id}',
    docPath: (r) => `itemSubmissions/${str(r, 'submission_id')}/priceHistory/${logId(r, 'changed_at')}`,
    notes: 'doc fields { changedAt, legacyId (numeric id, tie-break), priceCents }; catalog.priceAt reads newest at/before purchase (wave 4)',
  }),
  M({
    table: 'item_submissions',
    target: 'itemSubmissions/{uuid} + GCS blobs + submissionProductIds sentinel',
    docPath: (r) => `itemSubmissions/${str(r, 'id')}`,
    sentinels: (r) => {
      const pid = opt(r, 'product_id');
      return pid ? [{ path: `submissionProductIds/${pid}`, owner: str(r, 'id') }] : [];
    },
    blobColumns: ['asset_bytes', 'preview_bytes', 'replacement_bytes'],
    notes: 'camelCase doc incl. denormalized id, salesCount/totalCreditEarnedCents counters, hasPreview; sentinel doc is { owner: submissionId } (catalog.offers/offerForProduct, wave 4)',
  }),
  M({
    table: 'item_submission_sessions',
    target: 'itemSubmissionSessions/{tokenHash} + TTL',
    docPath: (r) => `itemSubmissionSessions/${str(r, 'token_hash')}`,
  }),
  M({
    table: 'item_votes',
    target: 'items/{itemId}/votes/{userId}',
    docPath: (r) => `items/${str(r, 'item_id')}/votes/${str(r, 'user_id')}`,
    notes: 'derived pass stamps items/{itemId}.voteCount (toggleVote maintains it); shape commitment (saga wave): vote doc carries userId+itemId beside createdAt (runtime toggle stamps them) so deletion/merge sweeps find votes by userId and decrement voteCount; CG votes(userId) index',
  }),
  M({
    table: 'item_comments',
    target: 'items/{itemId}/comments/{ts_uuid}',
    docPath: (r) => `items/${str(r, 'item_id')}/comments/${padTs(r)}_${str(r, 'id')}`,
    notes: 'doc fields { commentId, userId, body, createdAt }; catalog.*Comment* (wave 4)',
  }),
  M({
    table: 'beach_pets', target: 'beaches/{id}/pet/current',
    docPath: (r) => `beaches/${str(r, 'beach_id')}/pet/current`,
    notes: 'shape commitment (wave 6 pets): { species, name, variant, appearance (JSON text|null), source, lastFedAt, lastFedBy, fedCount, createdAt, homeX, homeZ } with explicit nulls',
  }),
  M({
    table: 'wild_feed_progress',
    target: 'beaches/{id}/wildFeed/{species}',
    docPath: (r) => `beaches/${str(r, 'beach_id')}/wildFeed/${str(r, 'species')}`,
    notes: 'shape commitment (wave 6 pets): { feedCount, updatedAt }',
  }),
  M({
    table: 'pet_feed_log',
    target: 'beaches/{id}/petFeedLog/{paddedFedAt}_{feederId|deleted_id}',
    // feeder_id is ON DELETE SET NULL; null rows fall back to the legacy
    // id so each preserved row keeps a deterministic, unique path. (Same
    // feeder + same fed_at ms is not unique-backed; dryRun duplicate-path
    // detection fails loudly on that collision instead of overwriting.)
    docPath: (r) => {
      const feeder = opt(r, 'feeder_id');
      return `beaches/${str(r, 'beach_id')}/petFeedLog/${padTs(r, 'fed_at')}_${feeder ?? `deleted_${str(r, 'id')}`}`;
    },
    notes: 'shape commitment (wave 6 pets): { feederId (explicit null when deleted), feederName, fedAt, legacyId }; index (fedAt desc, legacyId desc) for recentFeeders, (feederId, fedAt) for the daily-free-feed check',
  }),
  M({
    table: 'pet_bag',
    target: 'users/{id}/petBag/{id}',
    docPath: (r) => `users/${str(r, 'user_id')}/petBag/${str(r, 'id')}`,
    notes: 'shape commitment (wave 6 pets): { legacyId, species, name, variant, appearance, source, fedCount, hungerMs, createdAt }; migrator seeds users/{id}.petBagNextId past the largest migrated id',
  }),
  M({
    table: 'merch_orders',
    target: 'merchOrders/{uuid} + stripe session/intent sentinels',
    docPath: (r) => `merchOrders/${str(r, 'id')}`,
    notes: 'explicit nulls for unset lifecycle stamps (paidAt/confirmedAt/sentAt/shippedAt/refundedAt/claimedAt): tick queries confirmedAt == null and orderBy(paidAt) exclude docs missing the field (wave 5 merch)',
    sentinels: (r) => {
      const out: PlannedSentinel[] = [];
      const sess = opt(r, 'stripe_session');
      const intent = opt(r, 'payment_intent');
      if (sess) out.push({ path: `merchStripeSessions/${sha256(sess)}`, owner: str(r, 'id') });
      if (intent) out.push({ path: `merchPaymentIntents/${sha256(intent)}`, owner: str(r, 'id') });
      return out;
    },
  }),
  M({
    table: 'merch_lines',
    target: 'merchOrders/{id}/lines/{id} + GCS design + printKeys sentinel',
    docPath: (r) => `merchOrders/${str(r, 'order_id')}/lines/${str(r, 'id')}`,
    sentinels: (r) => {
      const key = opt(r, 'print_key');
      return key ? [{ path: `printKeys/${sha256(key)}`, owner: str(r, 'id') }] : [];
    },
    blobColumns: ['design'],
  }),
  M({
    table: 'inbox',
    target: 'users/{id}/inbox/{fold_kind_beach_day | seq_padded}',
    // Runtime identity (wave 3 comms): fold rows (day set) are addressed by
    // fold identity, everything else by its per-recipient sequence. The PG
    // bigserial id IS the sequence (fold bumps the row id in PG, plan §3.3),
    // so seq = legacy id and an old client's markRead(upToSeq) ack keeps
    // its exact meaning across the copy.
    docPath: (r) => {
      const day = opt(r, 'day');
      const beach = opt(r, 'beach_id');
      return day && beach
        ? `users/${str(r, 'user_id')}/inbox/fold_${str(r, 'kind')}_${beach}_${day}`
        : `users/${str(r, 'user_id')}/inbox/seq_${String(Number(r.id)).padStart(12, '0')}`;
    },
    notes: 'seq = legacy PG id; users/{id}.inboxSeq seeded to max(id), unreadInboxCount excludes blocked actors; pushedAt explicit null when unpushed or push due/candidate queries miss the entry (wave 7)',
  }),
  M({
    table: 'push_subscriptions',
    target: 'pushSubscriptions/{hash(endpoint)}',
    docPath: (r) => `pushSubscriptions/${sha256(str(r, 'endpoint'))}`,
    // endpoint is a device token on iOS/Android (push URL on web)
    secretColumns: ['endpoint', 'p256dh', 'auth'],
    notes: 'shape commitment (wave 7 push): {userId, sessionHash, platform, endpoint, p256dh, auth, tz, createdAt, generation}; generation preserved verbatim (fresh subs start 0, rebind bumps) for generation-bound gone cleanup',
  }),
  M({
    table: 'push_state',
    target: 'users/{id}/private/pushState',
    docPath: (r) => `users/${str(r, 'user_id')}/private/pushState`,
    notes: 'shape commitment (wave 7 push): {lastPushAt, claimId, claimedAt} explicit nulls; the push lock doc claim/recheck/block/setPrefs serialize on',
  }),
  M({
    table: 'push_claims',
    target: 'users/{id}/pushClaims/{claimId}',
    docPath: (r) => `users/${str(r, 'user_id')}/pushClaims/${str(r, 'id')}`,
    // targets carry endpoint snapshots (device tokens / push URLs) only
    // while dispatching; cleared on every terminal transition
    secretColumns: ['targets'],
    notes: 'claim-token dispatch record (migration 58); terminal claims are history with targets cleared, in-flight claims must not be promoted as dispatchable',
  }),
  M({
    table: 'notify_prefs',
    target: 'users/{id}/private/notifyPrefs',
    docPath: (r) => `users/${str(r, 'user_id')}/private/notifyPrefs`,
  }),
  M({
    table: 'system_messages',
    target: 'systemMessages/{day} + systemMessageRequests sentinel',
    docPath: (r) => `systemMessages/${str(r, 'day')}`,
    sentinels: (r) => [{ path: `systemMessageRequests/${str(r, 'request_id')}`, owner: str(r, 'day') }],
    notes: 'createdAt always written (value or explicit null): admin listSystemMessages orderBy(createdAt desc) excludes docs missing the field (wave 8 admin); state/cursorUserId/recipients are the §5.4 fan-out job columns (migration 63), inbox docs are deterministic system_{day} per user; legacyId mints from meta/systemMessageSeq (derived pass seeds it past max migrated id, verifier shape-checks it)',
  }),
  M({
    table: 'admin_audit',
    target: 'adminAudit/{ts_id}',
    docPath: (r) => `adminAudit/${logId(r)}`,
    notes: 'createdAt always written (value or explicit null): admin listAudit orderBy(createdAt desc, __name__ desc) excludes docs missing the field (wave 8 admin)',
  }),
];

export const MAPPER_BY_TABLE = new Map(MAPPERS.map((m) => [m.table, m]));

/**
 * Every subcollection name a mapper target uses, derived from the target
 * templates (`users/{id}/inbox/...` -> `inbox`) so the target scan's
 * collection-group orphan sweep can never drift from the registry when a
 * mapper is added. `sand` is included via the beach target; checkpoint
 * sand subdocs reuse the same name.
 */
export function targetSubcollections(): string[] {
  const names = new Set<string>();
  for (const m of MAPPERS) {
    for (const match of m.target.matchAll(/\/\{[^}]+\}\/([a-zA-Z][a-zA-Z0-9]*)\//g)) {
      names.add(match[1]);
    }
  }
  return [...names].sort();
}

/**
 * Appendix B sentinel collections. Deterministic-ID uniqueness (identities,
 * purchases, favorites, …) needs no separate sentinel doc and is not listed.
 */
export const SENTINEL_COLLECTIONS = [
  'neighborCodes',
  'beachCodes',
  'neighborSlots',
  'checkpointSlots',
  'referralRanks',
  'promoUseClaims',
  'giftCardHashes',
  'royaltyStorePurchases',
  'webOrderProviderIds',
  'steamTransIds',
  'submissionProductIds',
  'merchStripeSessions',
  'merchPaymentIntents',
  'printKeys',
  'systemMessageRequests',
] as const;

/**
 * Content bytes of a blob value, whatever form the driver returned:
 * Buffer/Uint8Array, Postgres hex bytea text (`\xdeadbeef` — decoded, so
 * the hash is over content bytes, never over the text representation), or
 * the JSON Buffer form ({type:'Buffer',data:[...]}). Any other string form
 * throws: silently hashing its text would make the same content hash
 * differently depending on the driver.
 */
export function blobBytes(value: unknown): Buffer {
  if (Buffer.isBuffer(value)) return value;
  if (value instanceof Uint8Array) {
    return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  }
  if (typeof value === 'string') {
    if (/^\\x(?:[0-9a-fA-F]{2})*$/.test(value)) return Buffer.from(value.slice(2), 'hex');
    throw new Error('blob column returned as non-hex string; refusing to hash text form');
  }
  if (
    value !== null &&
    typeof value === 'object' &&
    (value as { type?: unknown }).type === 'Buffer' &&
    Array.isArray((value as { data?: unknown }).data)
  ) {
    return Buffer.from((value as { data: number[] }).data);
  }
  throw new Error(`blob column has unsupported value form: ${typeof value}`);
}

function blobRef(value: unknown): { blobSha256: string; bytes: number } {
  const buf = blobBytes(value);
  return { blobSha256: createHash('sha256').update(buf).digest('hex'), bytes: buf.length };
}

/**
 * Recursive canonical form: object keys sorted at every depth (JSONB key
 * order is not meaningful and must not change the hash), arrays keep order,
 * bigint/Date/binary normalized the same way at any depth.
 */
export function canonicalValue(value: unknown): unknown {
  if (value === null || value === undefined) return null;
  if (typeof value === 'bigint') return value.toString();
  if (value instanceof Date) return value.toISOString();
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) return blobRef(value);
  if (Array.isArray(value)) return value.map(canonicalValue);
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Row).sort()) {
      out[key] = canonicalValue((value as Row)[key]);
    }
    return out;
  }
  return value;
}

/**
 * Canonical planned-doc form used for hashing: sorted keys (recursively —
 * nested JSONB included), secrets replaced by their sha256
 * (change-detectable, not recoverable for high-entropy tokens), blobs
 * replaced by content hash + byte count. Raw secret/blob values never
 * appear in a manifest (plan §2.7).
 */
export function canonicalDoc(mapper: TableMapper, row: Row): Record<string, unknown> {
  const secrets = new Set(mapper.secretColumns ?? []);
  const blobs = new Set(mapper.blobColumns ?? []);
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(row).sort()) {
    const v = row[key];
    if (v === null || v === undefined) {
      out[key] = null;
    } else if (secrets.has(key)) {
      // Hash the canonical form, not String(v): object-valued secrets
      // (push_claims.targets) would otherwise all hash as the constant
      // "[object Object]" and changes would be undetectable.
      out[key] = { secretSha256: sha256(JSON.stringify(canonicalValue(v))) };
    } else if (blobs.has(key)) {
      out[key] = blobRef(v);
    } else {
      out[key] = canonicalValue(v);
    }
  }
  return out;
}

export function docHash(mapper: TableMapper, row: Row): string {
  return sha256(JSON.stringify(canonicalDoc(mapper, row)));
}
