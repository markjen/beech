// Independent verifier (plan §8.3). Reads the source through its own
// queries and the target through a plain path->data map, and imports
// nothing from registry.ts/manifest.ts/transform.ts/write.ts: a mapper
// bug must not be able to certify its own output. Expected paths, counts,
// counters, and sentinel owners below are derived here, from the plan's
// Appendix A/B shapes, not from the code that produced the target.
//
// Money rules encoded here (plan §8.3):
// - Per account, compare credit, debt, individual ledger entries, and
//   references independently. NEVER balance-vs-ledger-sum: merge moves the
//   absorbed ledger history and adds a merge entry, and debt movements do
//   not always produce ledger rows, so a valid 300c balance can carry 600c
//   of signed entries. Pre-existing discrepancies are preserved, not fixed.
// - Promo lifetime counter (promo_codes.uses) and surviving promo_uses rows
//   are separate facts: deleting a user cascades their use row away while
//   the counter correctly stays incremented. Rebuilding the counter from
//   surviving rows would reopen an exhausted promo.
// - Sentinels are compared by actual owner, not count: counts can match
//   with two owners swapped.
// - Orphan scan is a named SUBSET of FK-turned-references (parent
//   subcollections, beach owner, favorites/starFirst/blocks/inbox refs,
//   identities/sessions/link-code userId, notes/gifts/referrals/tradeIns
//   parties, merch order user, purchases/royalties/submissions parties,
//   code sentinel owners) — not every FK in the catalog; collection
//   counts + sentinel owners cover the rest only in aggregate. Do not
//   read it as full referential proof.
//
// Coverage (PARTIAL §8.3 — a green report is NOT a §8.3 pass):
// per-account money components, promo lifetime vs surviving uses (by
// identity), all 15 Appendix B sentinel collections by owner,
// per-top-level-collection doc counts vs source row/sentinel/subdoc
// counts, derived counters (beachCount, inboxSeq, unreadInboxCount,
// bagTotals, petBagNextId, beach stars / eligibility / rating denorms,
// submission sales counters, checkpoint counters, submission-rate
// window), named runtime-shape fields (commentId, hasPreview,
// meta seq seeds), FK-turned-reference orphan scan (subset, above),
// and per-doc blob attachment (path+field -> sha256/bytes/canonical
// ref; with a blob store supplied, object existence and generation
// too — blob wave).
// NOT yet checked (BACKLOG follow-up): the §8.3 canonical per-doc
// hash -> per-collection rollup / field-level comparison against
// target docs (field corruption or a wrong field name outside the
// enumerated checks passes) and FK references outside the orphan
// subset. Applier-owned
// collections (shadowMeta, shadowReceipts, meta) are excluded from
// count reconciliation: the migrator never copies over them, and
// their contents are the applier's/runtime's to verify.
// The redacted report artifact carries counts by mismatch kind and hashed
// sample subjects only — no row values, no secrets.
import { createHash } from 'node:crypto';
import type { Db } from '../db.js';
import type { BlobStore } from '../store/blobStore.js';

export type TargetDocs = Map<string, Record<string, unknown>>;

export interface Mismatch {
  kind:
    | 'credit'
    | 'debt'
    | 'ledger-entry-missing'
    | 'ledger-entry-extra'
    | 'ledger-entry-field'
    | 'ledger-entry-duplicate'
    | 'promo-lifetime-counter'
    | 'promo-surviving-uses'
    | 'sentinel-owner'
    | 'sentinel-missing'
    | 'sentinel-extra'
    | 'user-missing'
    | 'collection-count'
    | 'counter'
    | 'orphan-reference'
    | 'runtime-shape'
    | 'blob-missing'
    | 'blob-extra';
  /** doc path or account/code subject; internal report, handle as prod data */
  subject: string;
  detail: string;
}

export interface VerifyReport {
  ok: boolean;
  accountsChecked: number;
  ledgerEntriesChecked: number;
  promosChecked: number;
  sentinelsChecked: number;
  collectionsChecked: number;
  countersChecked: number;
  referencesChecked: number;
  blobsChecked: number;
  mismatches: Mismatch[];
  /** mismatches beyond the cap, counted but not listed */
  mismatchesTruncated: number;
}

const MISMATCH_CAP = 500;

function num(v: unknown): number {
  return typeof v === 'bigint' ? Number(v) : Number(v ?? 0);
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

class MismatchSink {
  list: Mismatch[] = [];
  truncated = 0;
  push(m: Mismatch): void {
    if (this.list.length < MISMATCH_CAP) this.list.push(m);
    else this.truncated++;
  }
}

/**
 * Target ledger docs indexed ONCE for all users:
 * userId -> legacyId -> doc. (Per-user rescans of the whole target made
 * verification O(users x docs).)
 */
function targetLedgerIndex(
  target: TargetDocs,
  sink: MismatchSink,
): Map<string, Map<string, Record<string, unknown>>> {
  const out = new Map<string, Map<string, Record<string, unknown>>>();
  for (const [path, data] of target) {
    const m = /^users\/([^/]+)\/creditLedger\//.exec(path);
    if (!m) continue;
    const legacyId = String(data.legacyId ?? data.id);
    const byLegacy = out.get(m[1]) ?? new Map();
    if (byLegacy.has(legacyId)) {
      sink.push({
        kind: 'ledger-entry-duplicate',
        subject: path,
        detail: `duplicate target ledger doc for legacy id ${legacyId}`,
      });
    }
    byLegacy.set(legacyId, data);
    out.set(m[1], byLegacy);
  }
  return out;
}

export async function verifyMoneyAndSentinels(
  db: Db,
  target: TargetDocs,
): Promise<VerifyReport> {
  const sink = new MismatchSink();
  const report = await verifyMoney(db, target, sink);
  const sentinelsChecked = await verifySentinels(db, target, sink);
  return {
    ok: sink.list.length === 0 && sink.truncated === 0,
    ...report,
    sentinelsChecked,
    collectionsChecked: 0,
    countersChecked: 0,
    referencesChecked: 0,
    blobsChecked: 0,
    mismatches: sink.list,
    mismatchesTruncated: sink.truncated,
  };
}

async function verifyMoney(
  db: Db,
  target: TargetDocs,
  sink: MismatchSink,
): Promise<{ accountsChecked: number; ledgerEntriesChecked: number; promosChecked: number }> {
  const users = await db.query<{ id: string; credit_cents: number; creator_credit_debt_cents: number }>(
    `SELECT id, credit_cents, creator_credit_debt_cents FROM users ORDER BY id`,
    [],
    'migrate.verify',
  );
  const ledger = await db.query<{
    id: string;
    user_id: string;
    kind: string;
    amount_cents: number;
    ref: string | null;
    created_at: string;
  }>(
    `SELECT id, user_id, kind, amount_cents, ref, created_at FROM credit_ledger ORDER BY user_id, id`,
    [],
    'migrate.verify',
  );
  const ledgerByUser = new Map<string, typeof ledger>();
  for (const e of ledger) {
    const list = ledgerByUser.get(e.user_id) ?? [];
    list.push(e);
    ledgerByUser.set(e.user_id, list);
  }

  const ledgerIndex = targetLedgerIndex(target, sink);
  for (const user of users) {
    const doc = target.get(`users/${user.id}`);
    if (!doc) {
      sink.push({ kind: 'user-missing', subject: `users/${user.id}`, detail: 'no target user doc' });
      continue;
    }
    if (num(doc.creditCents) !== num(user.credit_cents)) {
      sink.push({
        kind: 'credit',
        subject: `users/${user.id}`,
        detail: `source credit ${num(user.credit_cents)} != target ${num(doc.creditCents)}`,
      });
    }
    if (num(doc.debtCents) !== num(user.creator_credit_debt_cents)) {
      sink.push({
        kind: 'debt',
        subject: `users/${user.id}`,
        detail: `source debt ${num(user.creator_credit_debt_cents)} != target ${num(doc.debtCents)}`,
      });
    }
    const sourceEntries = ledgerByUser.get(user.id) ?? [];
    const targetEntries = ledgerIndex.get(user.id) ?? new Map();
    for (const e of sourceEntries) {
      const t = targetEntries.get(String(e.id));
      if (!t) {
        sink.push({
          kind: 'ledger-entry-missing',
          subject: `users/${user.id}/creditLedger/${e.id}`,
          detail: 'source ledger entry has no target doc',
        });
        continue;
      }
      // Field-by-field, including the reference. No sum is ever computed:
      // the ledger is history, not a proof of balance (see header).
      const fields: [string, unknown, unknown][] = [
        ['kind', e.kind, t.kind],
        ['amountCents', num(e.amount_cents), num(t.amountCents)],
        ['ref', e.ref, t.ref ?? null],
        ['createdAt', num(e.created_at), num(t.createdAt)],
      ];
      for (const [field, sourceVal, targetVal] of fields) {
        if (sourceVal !== targetVal) {
          sink.push({
            kind: 'ledger-entry-field',
            subject: `users/${user.id}/creditLedger/${e.id}`,
            detail: `${field}: source ${String(sourceVal)} != target ${String(targetVal)}`,
          });
        }
      }
    }
    const sourceIds = new Set(sourceEntries.map((e) => String(e.id)));
    for (const legacyId of targetEntries.keys()) {
      if (!sourceIds.has(legacyId)) {
        sink.push({
          kind: 'ledger-entry-extra',
          subject: `users/${user.id}/creditLedger/${legacyId}`,
          detail: 'target ledger doc has no source entry',
        });
      }
    }
  }

  // --- promo lifetime counter vs surviving uses: two separate facts ---
  const promos = await db.query<{ code: string; uses: number }>(
    `SELECT code, uses FROM promo_codes ORDER BY code`,
    [],
    'migrate.verify',
  );
  const surviving = await db.query<{ id: string; code: string; user_id: string }>(
    `SELECT id, code, user_id FROM promo_uses ORDER BY id`,
    [],
    'migrate.verify',
  );
  const targetUsesById = new Map<string, Record<string, unknown>>();
  for (const [path, data] of target) {
    if (path.startsWith('promoUses/')) targetUsesById.set(String(data.legacyId ?? data.id), data);
  }
  for (const promo of promos) {
    const doc = target.get(`promoCodes/${promo.code}`);
    if (!doc || num(doc.uses) !== num(promo.uses)) {
      sink.push({
        kind: 'promo-lifetime-counter',
        subject: `promoCodes/${promo.code}`,
        detail: `source lifetime uses ${num(promo.uses)} != target ${doc ? num(doc.uses) : 'missing'}`,
      });
    }
  }
  // Surviving uses by identity, not count: a swapped user/code pair must
  // not pass on matching totals.
  for (const use of surviving) {
    const t = targetUsesById.get(String(use.id));
    if (!t || t.code !== use.code || t.userId !== use.user_id) {
      sink.push({
        kind: 'promo-surviving-uses',
        subject: `promoUses/${use.id}`,
        detail: 'surviving promo use missing or identity differs in target',
      });
    }
  }
  const survivingIds = new Set(surviving.map((u) => String(u.id)));
  for (const legacyId of targetUsesById.keys()) {
    if (!survivingIds.has(legacyId)) {
      sink.push({
        kind: 'promo-surviving-uses',
        subject: `promoUses/${legacyId}`,
        detail: 'target promo use has no surviving source row',
      });
    }
  }

  return {
    accountsChecked: users.length,
    ledgerEntriesChecked: ledger.length,
    promosChecked: promos.length,
  };
}

const SENTINEL_COLLECTIONS = [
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

async function verifySentinels(db: Db, target: TargetDocs, sink: MismatchSink): Promise<number> {
  // Independent derivation of every Appendix B sentinel (path -> owner).
  const expected = new Map<string, string>();
  const add = async (sql: string, path: (r: Record<string, unknown>) => string, owner: (r: Record<string, unknown>) => string) => {
    const rows = await db.query<Record<string, unknown>>(sql, [], 'migrate.verify');
    for (const r of rows) expected.set(path(r), owner(r));
  };
  await add('SELECT neighbor_code, id FROM users',
    (r) => `neighborCodes/${r.neighbor_code}`, (r) => String(r.id));
  await add('SELECT code, id FROM beach',
    (r) => `beachCodes/${r.code}`, (r) => String(r.id));
  await add('SELECT beach_id, side, neighbor_beach_id FROM neighbors',
    (r) => `neighborSlots/${r.neighbor_beach_id}_${r.side}`, (r) => String(r.beach_id));
  await add(`SELECT id, origin_beach_id, kind FROM checkpoints
              WHERE origin_beach_id IS NOT NULL AND kind IN ('auto', 'tide')`,
    (r) => `checkpointSlots/${r.origin_beach_id}_${r.kind}`, (r) => String(r.id));
  await add('SELECT invitee_id, inviter_id, reward_rank FROM referrals WHERE reward_rank IS NOT NULL',
    (r) => `referralRanks/${r.inviter_id}_${r.reward_rank}`, (r) => String(r.invitee_id));
  await add('SELECT code, user_id, id FROM promo_uses',
    (r) => `promoUseClaims/${r.code}_${r.user_id}`, (r) => String(r.id));
  await add('SELECT code_hash, id FROM gift_cards',
    (r) => `giftCardHashes/${r.code_hash}`, (r) => String(r.id));
  await add('SELECT store_purchase_id, id FROM creator_royalties WHERE store_purchase_id IS NOT NULL',
    (r) => `royaltyStorePurchases/${r.store_purchase_id}`, (r) => String(r.id));
  await add('SELECT id, provider, provider_order_id FROM web_orders WHERE provider_order_id IS NOT NULL',
    (r) => `webOrderProviderIds/${r.provider}_${sha256(String(r.provider_order_id))}`, (r) => String(r.id));
  await add('SELECT order_id, trans_id FROM steam_orders WHERE trans_id IS NOT NULL',
    (r) => `steamTransIds/${sha256(String(r.trans_id))}`, (r) => String(r.order_id));
  await add('SELECT id, product_id FROM item_submissions WHERE product_id IS NOT NULL',
    (r) => `submissionProductIds/${r.product_id}`, (r) => String(r.id));
  await add('SELECT id, stripe_session FROM merch_orders WHERE stripe_session IS NOT NULL',
    (r) => `merchStripeSessions/${sha256(String(r.stripe_session))}`, (r) => String(r.id));
  await add('SELECT id, payment_intent FROM merch_orders WHERE payment_intent IS NOT NULL',
    (r) => `merchPaymentIntents/${sha256(String(r.payment_intent))}`, (r) => String(r.id));
  await add('SELECT id, print_key FROM merch_lines WHERE print_key IS NOT NULL',
    (r) => `printKeys/${sha256(String(r.print_key))}`, (r) => String(r.id));
  await add('SELECT day, request_id FROM system_messages',
    (r) => `systemMessageRequests/${r.request_id}`, (r) => String(r.day));

  for (const [path, owner] of expected) {
    const doc = target.get(path);
    if (!doc) {
      sink.push({ kind: 'sentinel-missing', subject: path, detail: 'expected sentinel absent' });
    } else {
      const actual = String(doc.owner ?? doc.userId ?? doc.beachId ?? doc.orderId);
      if (actual !== owner) {
        sink.push({
          kind: 'sentinel-owner',
          subject: path,
          detail: `source owner ${owner} != target owner ${actual}`,
        });
      }
    }
  }
  for (const path of target.keys()) {
    if (SENTINEL_COLLECTIONS.some((c) => path.startsWith(`${c}/`)) && !expected.has(path)) {
      sink.push({ kind: 'sentinel-extra', subject: path, detail: 'target sentinel has no source claim' });
    }
  }
  return expected.size;
}

/**
 * Expected top-level collection counts, derived here from source row
 * counts (main docs + sentinels + sand subdocs per Appendix A). Written
 * independently of the registry; a mapper that drops or invents a
 * collection fails here even if every individual doc looks plausible.
 */
async function expectedCollectionCounts(db: Db): Promise<Map<string, number>> {
  const counts = new Map<string, number>();
  const add = (collection: string, n: number) =>
    counts.set(collection, (counts.get(collection) ?? 0) + n);
  const count = async (sql: string): Promise<number> =>
    num((await db.query<{ n: number }>(sql, [], 'migrate.verify'))[0].n);
  const table = (t: string) => count(`SELECT count(*)::int AS n FROM ${t}`);

  add('users', await table('users'));
  add('users', await table('favorites'));
  add('users', await table('star_first'));
  add('users', await table('blocks'));
  add('users', await table('inventory'));
  add('users', await table('credit_ledger'));
  add('users', await table('credit_shop_orders'));
  add('users', await table('command_receipts'));
  add('users', await table('pulls'));
  add('users', await table('pull_state'));
  add('users', await table('guide_steps'));
  add('users', await table('pet_bag'));
  add('users', await table('checkpoints'));
  add('users', await count('SELECT count(*)::int AS n FROM checkpoints WHERE sand IS NOT NULL'));
  add('users', await table('castle_designs'));
  add('users', await table('inbox'));
  add('users', await table('edit_sessions'));
  add('users', await table('dig_state'));
  add('users', await table('push_state'));
  add('users', await table('notify_prefs'));
  add('users', await table('push_claims'));

  add('beaches', await table('beach'));
  add('beaches', await count('SELECT count(*)::int AS n FROM beach WHERE sand IS NOT NULL'));
  add('beaches', await table('neighbors'));
  add('beaches', await table('ratings'));
  add('beaches', await table('beach_copies'));
  add('beaches', await table('beach_sections'));
  add('beaches', await table('beach_piers'));
  add('beaches', await table('beach_snacks'));
  add('beaches', await table('beach_pets'));
  add('beaches', await table('wild_feed_progress'));
  add('beaches', await table('pet_feed_log'));
  add('beaches', await table('sim_lease'));
  add('beaches', await table('beach_events'));

  add('sessions', await table('sessions'));
  add('adminSessions', await table('admin_sessions'));
  add('identities', await table('user_identities'));
  add('accountLinkCodes', await table('account_link_codes'));
  add('neighborRequests', await table('neighbor_requests'));
  add('notes', await table('notes'));
  add('reports', await table('reports'));
  add('gifts', await table('gifts'));
  add('tradeIns', await table('trade_ins'));
  add('referrals', await table('referrals'));
  add('purchases', await table('purchases'));
  add('storeRefunds', await table('store_refunds'));
  add('webOrders', await table('web_orders'));
  add('steamOrders', await table('steam_orders'));
  add('giftCards', await table('gift_cards'));
  add('promoCodes', await table('promo_codes'));
  add('promoUses', await table('promo_uses'));
  add('refundObligations', await table('refund_obligations'));
  add('accountMerges', await table('account_merges'));
  add('deletionJobs', await table('deletion_jobs'));
  add('creatorRoyalties', await table('creator_royalties'));
  add('itemSubmissions', await table('item_submissions'));
  add('itemSubmissions', await table('creator_price_history'));
  add('itemSubmissionSessions', await table('item_submission_sessions'));
  add('items', await table('item_votes'));
  add('items', await table('item_comments'));
  add('uniqueItems', await table('unique_items'));
  add('merchOrders', await table('merch_orders'));
  add('merchOrders', await table('merch_lines'));
  add('pushSubscriptions', await table('push_subscriptions'));
  add('systemMessages', await table('system_messages'));
  add('adminAudit', await table('admin_audit'));

  // Sentinels (Appendix B), counted from their source claims.
  add('neighborCodes', await table('users'));
  add('beachCodes', await table('beach'));
  add('neighborSlots', await table('neighbors'));
  add('checkpointSlots', await count(
    `SELECT count(*)::int AS n FROM checkpoints WHERE origin_beach_id IS NOT NULL AND kind IN ('auto', 'tide')`));
  add('referralRanks', await count('SELECT count(*)::int AS n FROM referrals WHERE reward_rank IS NOT NULL'));
  add('promoUseClaims', await table('promo_uses'));
  add('giftCardHashes', await table('gift_cards'));
  add('royaltyStorePurchases', await count(
    'SELECT count(*)::int AS n FROM creator_royalties WHERE store_purchase_id IS NOT NULL'));
  add('webOrderProviderIds', await count(
    'SELECT count(*)::int AS n FROM web_orders WHERE provider_order_id IS NOT NULL'));
  add('steamTransIds', await count('SELECT count(*)::int AS n FROM steam_orders WHERE trans_id IS NOT NULL'));
  add('submissionProductIds', await count(
    'SELECT count(*)::int AS n FROM item_submissions WHERE product_id IS NOT NULL'));
  add('merchStripeSessions', await count(
    'SELECT count(*)::int AS n FROM merch_orders WHERE stripe_session IS NOT NULL'));
  add('merchPaymentIntents', await count(
    'SELECT count(*)::int AS n FROM merch_orders WHERE payment_intent IS NOT NULL'));
  add('printKeys', await count('SELECT count(*)::int AS n FROM merch_lines WHERE print_key IS NOT NULL'));
  add('systemMessageRequests', await table('system_messages'));

  return counts;
}

async function verifyCounters(db: Db, target: TargetDocs, sink: MismatchSink): Promise<number> {
  let checked = 0;
  const expect = (subject: string, field: string, source: unknown, actual: unknown) => {
    checked++;
    if (source !== actual) {
      sink.push({
        kind: 'counter',
        subject,
        detail: `${field}: source ${String(source)} != target ${String(actual)}`,
      });
    }
  };

  const users = await db.query<{
    id: string; beach_count: number; inbox_seq: number; unread: number; pet_bag_next: number;
    cp_named: number; cp_bytes: number; cp_tide_bytes: number;
  }>(
    `SELECT u.id,
            (SELECT count(*)::int FROM checkpoints c WHERE c.owner_id = u.id AND c.kind = 'named') AS cp_named,
            (SELECT coalesce(sum(c.bytes), 0)::bigint FROM checkpoints c WHERE c.owner_id = u.id AND c.kind <> 'tide') AS cp_bytes,
            (SELECT coalesce(sum(c.bytes), 0)::bigint FROM checkpoints c WHERE c.owner_id = u.id AND c.kind = 'tide') AS cp_tide_bytes,
            (SELECT count(*)::int FROM beach b WHERE b.owner_id = u.id) AS beach_count,
            (SELECT coalesce(max(i.id), 0)::bigint FROM inbox i WHERE i.user_id = u.id) AS inbox_seq,
            (SELECT count(*)::int FROM inbox i WHERE i.user_id = u.id AND i.read_at IS NULL
               AND (i.actor_id IS NULL OR NOT EXISTS (
                 SELECT 1 FROM blocks bl WHERE bl.blocker_id = u.id AND bl.blocked_id = i.actor_id))) AS unread,
            (SELECT coalesce(max(p.id), 0)::bigint + 1 FROM pet_bag p WHERE p.user_id = u.id) AS pet_bag_next
       FROM users u ORDER BY u.id`,
    [],
    'migrate.verify',
  );
  const bagRows = await db.query<{ user_id: string; item_id: string; qty: number }>(
    `SELECT user_id, item_id, sum(quantity)::int AS qty FROM inventory
      WHERE quantity > 0 GROUP BY user_id, item_id`,
    [],
    'migrate.verify',
  );
  const bagTotals = new Map<string, Record<string, number>>();
  for (const r of bagRows) {
    const totals = bagTotals.get(r.user_id) ?? {};
    totals[r.item_id] = Number(r.qty);
    bagTotals.set(r.user_id, totals);
  }
  for (const u of users) {
    const doc = target.get(`users/${u.id}`);
    if (!doc) continue; // user-missing already reported by verifyMoney
    expect(`users/${u.id}`, 'beachCount', Number(u.beach_count), num(doc.beachCount));
    expect(`users/${u.id}`, 'inboxSeq', Number(u.inbox_seq), num(doc.inboxSeq));
    expect(`users/${u.id}`, 'unreadInboxCount', Number(u.unread), num(doc.unreadInboxCount));
    expect(`users/${u.id}`, 'petBagNextId', Number(u.pet_bag_next), num(doc.petBagNextId));
    expect(`users/${u.id}`, 'checkpointNamedCount', Number(u.cp_named), num(doc.checkpointNamedCount));
    expect(`users/${u.id}`, 'checkpointBytesUsed', Number(u.cp_bytes), num(doc.checkpointBytesUsed));
    expect(`users/${u.id}`, 'checkpointTideBytes', Number(u.cp_tide_bytes), num(doc.checkpointTideBytes));
    const expectedBag = bagTotals.get(u.id) ?? {};
    const actualBag = (doc.bagTotals ?? {}) as Record<string, number>;
    const bagKeys = new Set([...Object.keys(expectedBag), ...Object.keys(actualBag)]);
    for (const item of bagKeys) {
      expect(`users/${u.id}`, `bagTotals.${item}`, expectedBag[item] ?? 0, num(actualBag[item]));
    }
  }

  const verifyNow = Date.now();
  const beaches = await db.query<{
    id: string; stars: number; leader_stars: number; recent_stars: number; velocity: number;
    public_eligible: boolean; stretch_end: boolean;
    rating_count: number; rating_avg: number | null;
    owner_name: string; created_at: number;
    pier_attached: boolean; pier_site: boolean; sections: string | null;
  }>(
    `SELECT b.id, (SELECT u.name FROM users u WHERE u.id = b.owner_id) AS owner_name,
            b.created_at,
            EXISTS (SELECT 1 FROM beach_piers p WHERE p.beach_id = b.id) AS pier_attached,
            (EXISTS (SELECT 1 FROM neighbors n JOIN beach nb ON nb.id = n.neighbor_beach_id
                      WHERE n.beach_id = b.id AND n.side = 'left' AND nb.owner_id = b.owner_id)
             AND EXISTS (SELECT 1 FROM neighbors n JOIN beach nb ON nb.id = n.neighbor_beach_id
                      WHERE n.beach_id = b.id AND n.side = 'right' AND nb.owner_id = b.owner_id)) AS pier_site,
            (SELECT string_agg(bs.item_id, ',' ORDER BY bs.row) FROM beach_sections bs WHERE bs.beach_id = b.id) AS sections,
            (SELECT count(*)::int FROM favorites f WHERE f.beach_id = b.id) AS stars,
            (SELECT count(*)::int FROM favorites f WHERE f.beach_id = b.id AND f.user_id <> b.owner_id) AS leader_stars,
            (SELECT count(*)::int FROM favorites f JOIN star_first sf ON sf.user_id = f.user_id AND sf.beach_id = f.beach_id
              WHERE f.beach_id = b.id AND f.user_id <> b.owner_id AND sf.at > $1::bigint - 604800000) AS recent_stars,
            (SELECT coalesce(sum(power(0.5, greatest(0, $1::bigint - sf.at)::float8 / 172800000)), 0)::float8
               FROM favorites f JOIN star_first sf ON sf.user_id = f.user_id AND sf.beach_id = f.beach_id
              WHERE f.beach_id = b.id AND f.user_id <> b.owner_id AND sf.at > $1::bigint - 604800000) AS velocity,
            (b.on_shore AND b.sand IS NOT NULL) AS public_eligible,
            (b.on_shore
             AND NOT EXISTS (SELECT 1 FROM neighbors n WHERE n.beach_id = b.id AND n.side = 'right')
             AND (b.sand IS NOT NULL OR EXISTS (SELECT 1 FROM neighbors n WHERE n.beach_id = b.id))) AS stretch_end,
            (SELECT count(*)::int FROM ratings r WHERE r.beach_id = b.id) AS rating_count,
            (SELECT avg(r.shells)::float8 FROM ratings r WHERE r.beach_id = b.id) AS rating_avg
       FROM beach b ORDER BY b.id`,
    [verifyNow],
    'migrate.verify',
  );
  for (const b of beaches) {
    const doc = target.get(`beaches/${b.id}`);
    if (!doc) {
      sink.push({ kind: 'orphan-reference', subject: `beaches/${b.id}`, detail: 'source beach has no target doc' });
      continue;
    }
    expect(`beaches/${b.id}`, 'stars', Number(b.stars), num(doc.stars));
    expect(`beaches/${b.id}`, 'leaderStars', Number(b.leader_stars), num(doc.leaderStars));
    expect(`beaches/${b.id}`, 'recentStars', Number(b.recent_stars), num(doc.recentStars));
    // Velocity decays from velocityAt: decay target to verifyNow and
    // compare with source aggregate at verifyNow (tolerance for the
    // derived-pass/verify clock gap).
    const targetVelocity = num(doc.velocity) *
      Math.pow(0.5, Math.max(0, verifyNow - num(doc.velocityAt)) / 172800000);
    if (Math.abs(targetVelocity - Number(b.velocity)) > 1e-6) {
      checked++;
      sink.push({ kind: 'counter', subject: `beaches/${b.id}`, detail: `velocity expected ${b.velocity} got ${targetVelocity}` });
    }
    expect(`beaches/${b.id}`, 'publicEligible', Boolean(b.public_eligible), Boolean(doc.publicEligible));
    expect(`beaches/${b.id}`, 'stretchEndEligible', Boolean(b.stretch_end), Boolean(doc.stretchEndEligible));
    expect(`beaches/${b.id}`, 'rating_count', Number(b.rating_count), num(doc.rating_count));
    const sourceAvg = b.rating_avg === null ? null : Number(b.rating_avg);
    const targetAvg = doc.rating_avg === null || doc.rating_avg === undefined ? null : Number(doc.rating_avg);
    expect(`beaches/${b.id}`, 'rating_avg', sourceAvg, targetAvg);
    expect(`beaches/${b.id}`, 'name(owner)', b.owner_name, doc.name);
    expect(
      `beaches/${b.id}`,
      'stretchKey',
      `${String(Number(b.created_at)).padStart(15, '0')}_${b.id}`,
      doc.stretchKey,
    );
    expect(`beaches/${b.id}`, 'pier_attached', Boolean(b.pier_attached), Boolean(doc.pier_attached));
    expect(`beaches/${b.id}`, 'pier_site', Boolean(b.pier_site), Boolean(doc.pier_site));
    expect(`beaches/${b.id}`, 'sections', b.sections, doc.sections ?? null);
  }

  // Derived denorms beyond counters: starFirst.active, neighbor-request
  // owner denorms, trade-in purchaseId.
  const starFirst = await db.query<{ user_id: string; beach_id: string; active: boolean; counted: boolean }>(
    `SELECT s.user_id, s.beach_id,
            EXISTS (SELECT 1 FROM favorites f WHERE f.user_id = s.user_id AND f.beach_id = s.beach_id) AS active,
            (EXISTS (SELECT 1 FROM favorites f WHERE f.user_id = s.user_id AND f.beach_id = s.beach_id)
             AND EXISTS (SELECT 1 FROM beach b WHERE b.id = s.beach_id AND b.owner_id <> s.user_id)
             AND s.at > $1::bigint - 604800000) AS counted
       FROM star_first s ORDER BY s.user_id, s.beach_id`,
    [verifyNow],
    'migrate.verify',
  );
  for (const r of starFirst) {
    const doc = target.get(`users/${r.user_id}/starFirst/${r.beach_id}`);
    expect(`users/${r.user_id}/starFirst/${r.beach_id}`, 'active', Boolean(r.active), Boolean(doc?.active));
    expect(`users/${r.user_id}/starFirst/${r.beach_id}`, 'velocityCounted', Boolean(r.counted), Boolean(doc?.velocityCounted));
  }
  const voteCounts = await db.query<{ item_id: string; n: number }>(
    'SELECT item_id, count(*)::int AS n FROM item_votes GROUP BY item_id ORDER BY item_id',
    [],
    'migrate.verify',
  );
  for (const v of voteCounts) {
    expect(`items/${v.item_id}`, 'voteCount', Number(v.n), num(target.get(`items/${v.item_id}`)?.voteCount));
  }
  const neighborReqs = await db.query<{
    from_beach: string; side: string; from_owner: string; to_owner: string;
  }>(
    `SELECT r.from_beach, r.side, fb.owner_id AS from_owner, tb.owner_id AS to_owner
       FROM neighbor_requests r
       JOIN beach fb ON fb.id = r.from_beach
       JOIN beach tb ON tb.id = r.to_beach
      ORDER BY r.from_beach, r.side`,
    [],
    'migrate.verify',
  );
  for (const r of neighborReqs) {
    const doc = target.get(`neighborRequests/${r.from_beach}_${r.side}`);
    expect(`neighborRequests/${r.from_beach}_${r.side}`, 'fromOwnerId', r.from_owner, doc?.fromOwnerId);
    expect(`neighborRequests/${r.from_beach}_${r.side}`, 'toOwnerId', r.to_owner, doc?.toOwnerId);
  }
  const trades = await db.query<{ id: number; created_at: number; purchase_id: number | null }>(
    `SELECT t.id, t.created_at, i.purchase_id
       FROM trade_ins t LEFT JOIN inventory i ON i.id = t.inventory_id ORDER BY t.id`,
    [],
    'migrate.verify',
  );
  for (const t of trades) {
    const docId = `${String(Number(t.created_at)).padStart(15, '0')}_${t.id}`;
    const doc = target.get(`tradeIns/${docId}`);
    expect(
      `tradeIns/${docId}`,
      'purchaseId',
      t.purchase_id === null ? null : Number(t.purchase_id),
      doc?.purchaseId === null || doc?.purchaseId === undefined ? null : Number(doc.purchaseId),
    );
  }

  const submissions = await db.query<{
    id: string; sales_count: number; total_credit_earned_cents: number; has_preview: boolean;
  }>(
    `SELECT id, sales_count, total_credit_earned_cents,
            (preview_bytes IS NOT NULL) AS has_preview
       FROM item_submissions ORDER BY id`,
    [],
    'migrate.verify',
  );
  for (const s of submissions) {
    const doc = target.get(`itemSubmissions/${s.id}`);
    if (!doc) continue;
    expect(`itemSubmissions/${s.id}`, 'salesCount', Number(s.sales_count), num(doc.salesCount));
    expect(
      `itemSubmissions/${s.id}`,
      'totalCreditEarnedCents',
      Number(s.total_credit_earned_cents),
      num(doc.totalCreditEarnedCents),
    );
    // Runtime shape: reader does Boolean(d.hasPreview); absent reads as
    // preview-less even when preview bytes migrated.
    checked++;
    if (Boolean(doc.hasPreview) !== Boolean(s.has_preview)) {
      sink.push({
        kind: 'runtime-shape',
        subject: `itemSubmissions/${s.id}`,
        detail: `hasPreview: source preview_bytes ${s.has_preview ? 'present' : 'absent'} != target ${String(doc.hasPreview)}`,
      });
    }
  }

  // Runtime shape: comment docs must carry commentId (list orderBy +
  // delete where-clause key on it; a doc with only `id` is invisible).
  const comments = await db.query<{ id: string; item_id: string; created_at: number }>(
    'SELECT id, item_id, created_at FROM item_comments ORDER BY id',
    [],
    'migrate.verify',
  );
  for (const c of comments) {
    const path = `items/${c.item_id}/comments/${String(Number(c.created_at)).padStart(15, '0')}_${c.id}`;
    const doc = target.get(path);
    checked++;
    if (!doc || String(doc.commentId ?? '') !== String(c.id)) {
      sink.push({
        kind: 'runtime-shape',
        subject: path,
        detail: `commentId: source ${c.id} != target ${doc ? String(doc.commentId) : 'missing doc'}`,
      });
    }
  }

  // Runtime shape: meta/steamOrderSeq must be seeded past the largest
  // migrated order_id (firestorePayments header), else the first
  // post-migration createSteamOrder collides. next may legitimately be
  // higher on a live target that minted orders since the copy.
  const steamMax = num(
    (await db.query<{ n: number }>(
      'SELECT coalesce(max(order_id), 0)::bigint AS n FROM steam_orders',
      [],
      'migrate.verify',
    ))[0].n,
  );
  checked++;
  const seqDoc = target.get('meta/steamOrderSeq');
  if (!seqDoc || num(seqDoc.next) <= steamMax) {
    sink.push({
      kind: 'runtime-shape',
      subject: 'meta/steamOrderSeq',
      detail: `next must exceed largest migrated order_id ${steamMax}, target ${seqDoc ? num(seqDoc.next) : 'missing'}`,
    });
  }
  // Same seed rule for the blob-wave legacy-id counters (merch line
  // order, price-history tie-break): next past the largest migrated id.
  for (const [path, table] of [
    ['meta/merchLineSeq', 'merch_lines'],
    ['meta/creatorPriceHistorySeq', 'creator_price_history'],
  ] as const) {
    const max = num(
      (await db.query<{ n: number }>(
        `SELECT coalesce(max(id), 0)::bigint AS n FROM ${table}`, [], 'migrate.verify',
      ))[0].n,
    );
    checked++;
    const doc = target.get(path);
    if (!doc || num(doc.next) <= max) {
      sink.push({
        kind: 'runtime-shape',
        subject: path,
        detail: `next must exceed largest migrated id ${max}, target ${doc ? num(doc.next) : 'missing'}`,
      });
    }
  }
  // Submission-rate window: target timestamps inside the rolling 24h
  // window must equal the source's latest 10 in-window stamps. Older
  // stamps still on the doc are tolerated (runtime prunes on write;
  // the derived pass may have run earlier than this verify).
  const rateRows = await db.query<{ submitter_user_id: string; stamps: number[] }>(
    `SELECT submitter_user_id, array_agg(created_at ORDER BY created_at) AS stamps
       FROM item_submissions WHERE created_at > $1::bigint - 86400000
      GROUP BY submitter_user_id`,
    [verifyNow],
    'migrate.verify',
  );
  const rateExpected = new Map<string, number[]>();
  for (const r of rateRows) {
    rateExpected.set(r.submitter_user_id, (r.stamps as unknown[]).map(Number).slice(-10));
  }
  const rateUsers = new Set<string>(rateExpected.keys());
  for (const path of target.keys()) {
    const m = /^users\/([^/]+)\/private\/submissionRate$/.exec(path);
    if (m) rateUsers.add(m[1]);
  }
  for (const userId of rateUsers) {
    checked++;
    const doc = target.get(`users/${userId}/private/submissionRate`);
    const actual = ((doc?.timestamps as number[] | undefined) ?? [])
      .map(Number)
      .filter((t) => t > verifyNow - 86400000)
      .sort((x, y) => x - y)
      .slice(-10);
    const expected = rateExpected.get(userId) ?? [];
    if (JSON.stringify(actual) !== JSON.stringify(expected)) {
      sink.push({
        kind: 'counter',
        subject: `users/${userId}/private/submissionRate`,
        detail: `in-window timestamps: source ${JSON.stringify(expected)} != target ${JSON.stringify(actual)}`,
      });
    }
  }
  return checked;
}

function verifyOrphans(target: TargetDocs, sink: MismatchSink): number {
  let checked = 0;
  const userIds = new Set<string>();
  const beachIds = new Set<string>();
  const submissionIds = new Set<string>();
  for (const path of target.keys()) {
    const parts = path.split('/');
    if (parts[0] === 'users' && parts.length === 2) userIds.add(parts[1]);
    if (parts[0] === 'beaches' && parts.length === 2) beachIds.add(parts[1]);
    if (parts[0] === 'itemSubmissions' && parts.length === 2) submissionIds.add(parts[1]);
  }
  // Call sites increment `checked` once per reference examined; orphan()
  // must not increment again (it did, inflating referencesChecked by
  // the number of orphans found).
  const orphan = (path: string, ref: string) => {
    sink.push({ kind: 'orphan-reference', subject: path, detail: `reference ${ref} does not resolve` });
  };
  for (const [path, data] of target) {
    const parts = path.split('/');
    if (parts[0] === 'users' && parts.length > 2) {
      checked++;
      if (!userIds.has(parts[1])) orphan(path, `users/${parts[1]}`);
    }
    if (parts[0] === 'beaches' && parts.length > 2) {
      checked++;
      if (!beachIds.has(parts[1])) orphan(path, `beaches/${parts[1]}`);
    }
    if (parts[0] === 'beaches' && parts.length === 2) {
      checked++;
      const owner = String(data.owner_id ?? data.ownerId ?? '');
      if (!userIds.has(owner)) orphan(path, `users/${owner}`);
    }
    if (path.includes('/favorites/') || path.includes('/starFirst/')) {
      checked++;
      if (!beachIds.has(parts[parts.length - 1])) orphan(path, `beaches/${parts[parts.length - 1]}`);
    }
    if (path.includes('/blocks/')) {
      checked++;
      if (!userIds.has(parts[parts.length - 1])) orphan(path, `users/${parts[parts.length - 1]}`);
    }
    if (path.includes('/inbox/')) {
      if (data.actorId) {
        checked++;
        if (!userIds.has(String(data.actorId))) orphan(path, `users/${String(data.actorId)}`);
      }
      if (data.beachId) {
        checked++;
        if (!beachIds.has(String(data.beachId))) orphan(path, `beaches/${String(data.beachId)}`);
      }
    }
    if (parts[0] === 'merchOrders' && parts.length === 2 && data.userId) {
      checked++;
      if (!userIds.has(String(data.userId))) orphan(path, `users/${String(data.userId)}`);
    }
    if (parts[0] === 'neighborCodes') {
      checked++;
      if (!userIds.has(String(data.userId ?? data.owner))) orphan(path, 'neighbor code owner');
    }
    if (parts[0] === 'beachCodes') {
      checked++;
      if (!beachIds.has(String(data.beachId ?? data.owner))) orphan(path, 'beach code owner');
    }
    // Named-subset party references (see header): identity/session/link
    // userId, notes/gifts/referrals/tradeIns parties.
    const userRefFields: Record<string, string[]> = {
      identities: ['userId'],
      sessions: ['userId'],
      accountLinkCodes: ['userId'],
      notes: ['fromId', 'toId'],
      gifts: ['fromId', 'toId'],
      referrals: ['inviterId', 'inviteeId'],
      tradeIns: ['userId'],
      purchases: ['userId'],
      creatorRoyalties: ['creatorUserId', 'buyerUserId'],
      itemSubmissions: ['submitterUserId'],
    };
    for (const field of userRefFields[parts[0]] ?? []) {
      const v = data[field];
      if (v !== null && v !== undefined) {
        checked++;
        if (!userIds.has(String(v))) orphan(path, `users/${String(v)} (${field})`);
      }
    }
    if (parts[0] === 'creatorRoyalties' && parts.length === 2 && data.submissionId) {
      checked++;
      if (!submissionIds.has(String(data.submissionId))) {
        orphan(path, `itemSubmissions/${String(data.submissionId)} (submissionId)`);
      }
    }
    if (parts[0] === 'notes' && data.beachId) {
      checked++;
      if (!beachIds.has(String(data.beachId))) orphan(path, `beaches/${String(data.beachId)}`);
    }
    if (parts[0] === 'neighborRequests') {
      for (const field of ['fromOwnerId', 'toOwnerId']) {
        const v = data[field];
        if (v) {
          checked++;
          if (!userIds.has(String(v))) orphan(path, `users/${String(v)} (${field})`);
        }
      }
    }
  }
  return checked;
}

async function verifyBlobs(
  db: Db, target: TargetDocs, sink: MismatchSink, blobStore?: BlobStore,
): Promise<number> {
  // Per-doc attachment (blob wave): expected path+field -> sha/bytes/
  // canonical ref, derived here from source BYTEA. A reference on the
  // wrong doc, a wrong namespace, or a missing/extra ref fails; with a
  // blob store, object existence + generation are checked too.
  interface Expected { sha: string; bytes: number; ref: string | null }
  const expected = new Map<string, Expected>();
  const addSand = async (sql: string, pathOf: (r: Record<string, unknown>) => string) => {
    const rows = await db.query<Record<string, unknown>>(sql, [], 'migrate.verify');
    for (const r of rows) {
      expected.set(pathOf(r), { sha: String(r.sha), bytes: Number(r.bytes), ref: null });
    }
  };
  await addSand(
    `SELECT id, encode(sha256(sand), 'hex') AS sha, octet_length(sand)::int AS bytes
       FROM beach WHERE sand IS NOT NULL`,
    (r) => `beaches/${String(r.id)}/sand/current`,
  );
  await addSand(
    `SELECT id, owner_id, encode(sha256(sand), 'hex') AS sha, octet_length(sand)::int AS bytes
       FROM checkpoints WHERE sand IS NOT NULL`,
    (r) => `users/${String(r.owner_id)}/checkpoints/${String(r.id)}/sand/current`,
  );
  const subRows = await db.query<Record<string, unknown>>(
    `SELECT id,
            encode(sha256(asset_bytes), 'hex') AS asset_sha, octet_length(asset_bytes)::int AS asset_bytes_n,
            encode(sha256(preview_bytes), 'hex') AS preview_sha, octet_length(preview_bytes)::int AS preview_bytes_n,
            encode(sha256(replacement_bytes), 'hex') AS replacement_sha, octet_length(replacement_bytes)::int AS replacement_bytes_n
       FROM item_submissions`,
    [], 'migrate.verify',
  );
  for (const r of subRows) {
    for (const [field, shaCol, bytesCol] of [
      ['assetBytes', 'asset_sha', 'asset_bytes_n'],
      ['previewBytes', 'preview_sha', 'preview_bytes_n'],
      ['replacementBytes', 'replacement_sha', 'replacement_bytes_n'],
    ] as const) {
      if (r[shaCol] === null || r[shaCol] === undefined) continue;
      const sha = String(r[shaCol]);
      expected.set(`itemSubmissions/${String(r.id)}#${field}`, {
        sha, bytes: Number(r[bytesCol]), ref: `submission-assets/sha256/${sha}`,
      });
    }
  }
  const lineRows = await db.query<Record<string, unknown>>(
    `SELECT id, order_id, encode(sha256(design), 'hex') AS sha, octet_length(design)::int AS bytes
       FROM merch_lines WHERE design IS NOT NULL`,
    [], 'migrate.verify',
  );
  for (const r of lineRows) {
    const sha = String(r.sha);
    expected.set(`merchOrders/${String(r.order_id)}/lines/${String(r.id)}#design`, {
      sha, bytes: Number(r.bytes), ref: `merch-designs/sha256/${sha}`,
    });
  }

  // Actual attachment from the target docs.
  const actual = new Map<string, { sha: unknown; bytes: unknown; ref: unknown; generation: unknown }>();
  for (const [path, data] of target) {
    if (path.endsWith('/sand/current')) {
      actual.set(path, {
        sha: data.blobSha256, bytes: data.bytes, ref: null, generation: null,
      });
    }
    const fields = path.startsWith('itemSubmissions/')
      ? ['assetBytes', 'previewBytes', 'replacementBytes']
      : /\/lines\/[^/]+$/.test(path)
        ? ['design']
        : [];
    for (const field of fields) {
      const v = data[field] as Record<string, unknown> | null | undefined;
      if (v === null || v === undefined) continue;
      actual.set(`${path}#${field}`, {
        sha: v.blobSha256, bytes: v.bytes, ref: v.blobRef, generation: v.generation ?? null,
      });
    }
  }

  let checked = 0;
  const objectChecks = new Map<string, { sha: string; bytes: number; generation: unknown }>();
  for (const [key, want] of expected) {
    checked++;
    const got = actual.get(key);
    if (!got) {
      sink.push({ kind: 'blob-missing', subject: key, detail: 'expected blob attachment absent' });
      continue;
    }
    if (got.sha !== want.sha || got.bytes !== want.bytes) {
      sink.push({
        kind: 'blob-missing', subject: key,
        detail: `sha/bytes: source ${want.sha}:${want.bytes} != target ${String(got.sha)}:${String(got.bytes)}`,
      });
      continue;
    }
    if (want.ref !== null) {
      if (got.ref !== want.ref) {
        sink.push({
          kind: 'blob-missing', subject: key,
          detail: `blobRef: expected ${want.ref}, target ${String(got.ref)}`,
        });
        continue;
      }
      if (got.generation !== null && typeof got.generation !== 'string') {
        sink.push({
          kind: 'blob-missing', subject: key,
          detail: `generation is not a string: ${String(got.generation)}`,
        });
        continue;
      }
      objectChecks.set(want.ref, { sha: want.sha, bytes: want.bytes, generation: got.generation });
    }
  }
  for (const key of actual.keys()) {
    if (!expected.has(key)) {
      sink.push({ kind: 'blob-extra', subject: key, detail: 'target blob attachment has no source blob' });
    }
  }
  if (blobStore) {
    for (const [ref, want] of objectChecks) {
      checked++;
      let generation: string | null = null;
      try {
        generation = await blobStore.head({
          blobRef: ref, blobSha256: want.sha, bytes: want.bytes,
          generation: typeof want.generation === 'string' ? want.generation : null,
        });
      } catch (e) {
        sink.push({
          kind: 'blob-missing', subject: ref,
          detail: `blob object check failed: ${e instanceof Error ? e.message : String(e)}`,
        });
        continue;
      }
      if (generation === null) {
        sink.push({ kind: 'blob-missing', subject: ref, detail: 'blob object absent from store' });
      }
    }
  }
  return checked;
}

/** Partial-§8.3 reconciliation of a copied target against its source (see header for what is NOT checked). */
export async function verifyMigration(
  db: Db, target: TargetDocs, opts: { blobStore?: BlobStore } = {},
): Promise<VerifyReport> {
  const sink = new MismatchSink();
  const money = await verifyMoney(db, target, sink);
  const sentinelsChecked = await verifySentinels(db, target, sink);

  const expectedCounts = await expectedCollectionCounts(db);
  const actualCounts = new Map<string, number>();
  for (const path of target.keys()) {
    if (path.startsWith('_migration/') || path.startsWith('_migration_runs/')) continue;
    const top = path.split('/')[0];
    // Applier/runtime-owned collections are not copy output: shadow
    // progress/receipts and meta counters (steamOrderSeq is shape-
    // checked in verifyCounters) must not flag as count mismatches on
    // a target the shadow applier has already written into.
    if (top === 'shadowMeta' || top === 'shadowReceipts' || top === 'meta') continue;
    // submissionRate is a time-windowed derived doc (present only for
    // submitters inside 24h at copy time); content-checked in
    // verifyCounters, excluded from counts like meta.
    if (/^users\/[^/]+\/private\/submissionRate$/.test(path)) continue;
    actualCounts.set(top, (actualCounts.get(top) ?? 0) + 1);
  }
  const collections = new Set([...expectedCounts.keys(), ...actualCounts.keys()]);
  for (const collection of collections) {
    const expected = expectedCounts.get(collection) ?? 0;
    const actual = actualCounts.get(collection) ?? 0;
    if (expected !== actual) {
      sink.push({
        kind: 'collection-count',
        subject: collection,
        detail: `source expects ${expected} doc(s), target has ${actual}`,
      });
    }
  }

  const countersChecked = await verifyCounters(db, target, sink);
  const referencesChecked = verifyOrphans(target, sink);
  const blobsChecked = await verifyBlobs(db, target, sink, opts.blobStore);

  return {
    ok: sink.list.length === 0 && sink.truncated === 0,
    ...money,
    sentinelsChecked,
    collectionsChecked: collections.size,
    countersChecked,
    referencesChecked,
    blobsChecked,
    mismatches: sink.list,
    mismatchesTruncated: sink.truncated,
  };
}

/**
 * Redacted report artifact (plan §8.3): counts and hashed sample subjects
 * only. Safe to print, share, and link from a PR — no ids, amounts, or
 * secret values.
 */
export function redactedReport(report: VerifyReport): Record<string, unknown> {
  const byKind: Record<string, number> = {};
  for (const m of report.mismatches) byKind[m.kind] = (byKind[m.kind] ?? 0) + 1;
  return {
    ok: report.ok,
    accountsChecked: report.accountsChecked,
    ledgerEntriesChecked: report.ledgerEntriesChecked,
    promosChecked: report.promosChecked,
    sentinelsChecked: report.sentinelsChecked,
    collectionsChecked: report.collectionsChecked,
    countersChecked: report.countersChecked,
    referencesChecked: report.referencesChecked,
    blobsChecked: report.blobsChecked,
    mismatchKinds: byKind,
    mismatchesTruncated: report.mismatchesTruncated,
    sampleSubjectsHashed: report.mismatches.slice(0, 20).map((m) => sha256(m.subject).slice(0, 16)),
  };
}
