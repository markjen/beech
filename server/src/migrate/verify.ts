// Independent verifier skeleton (plan §8.3). Reads the source through its
// own queries and the target through a plain path->data map, and imports
// nothing from registry.ts/manifest.ts: a mapper bug must not be able to
// certify its own output. In production the target map comes from a
// Firestore scan; in tests it is a synthetic fixture.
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
//
// COVERAGE IS PARTIAL — this is not the complete plan §8.3 verifier.
// Covered: per-account credit/debt/ledger entries/references, promo
// lifetime counter vs surviving uses, and 5 of the 15 Appendix B sentinel
// collections (neighborCodes, beachCodes, giftCardHashes, promoUseClaims,
// royaltyStorePurchases). NOT yet covered: the other 10 sentinel
// collections, per-collection doc counts and canonical hash rollups
// against the target, FK-turned-reference orphan scans, blob
// count/bytes/sha256 (incl. object generations), and the redacted report
// artifact. Also note: promo surviving uses are compared count-only, not
// by identity, and duplicate legacy ledger ids in the target would
// collapse in the per-user map. Do not treat a green report here as
// §8.3-complete.
import type { Db } from '../db.js';

export type TargetDocs = Map<string, Record<string, unknown>>;

export interface Mismatch {
  kind:
    | 'credit'
    | 'debt'
    | 'ledger-entry-missing'
    | 'ledger-entry-extra'
    | 'ledger-entry-field'
    | 'promo-lifetime-counter'
    | 'promo-surviving-uses'
    | 'sentinel-owner'
    | 'sentinel-missing'
    | 'sentinel-extra'
    | 'user-missing';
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
  mismatches: Mismatch[];
}

function num(v: unknown): number {
  return typeof v === 'bigint' ? Number(v) : Number(v ?? 0);
}

/** target ledger docs for one user, keyed by legacy source id */
function targetLedger(target: TargetDocs, userId: string): Map<string, Record<string, unknown>> {
  const prefix = `users/${userId}/creditLedger/`;
  const out = new Map<string, Record<string, unknown>>();
  for (const [path, data] of target) {
    if (path.startsWith(prefix)) out.set(String(data.legacy_id ?? data.id), data);
  }
  return out;
}

export async function verifyMoneyAndSentinels(
  db: Db,
  target: TargetDocs,
): Promise<VerifyReport> {
  // Unqualified table names: the connection search_path selects the schema
  // (public in production, per-worker schema in parallel tests).
  const mismatches: Mismatch[] = [];

  // --- per-account credit / debt / ledger entries / references ---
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

  for (const user of users) {
    const doc = target.get(`users/${user.id}`);
    if (!doc) {
      mismatches.push({ kind: 'user-missing', subject: `users/${user.id}`, detail: 'no target user doc' });
      continue;
    }
    if (num(doc.credit_cents) !== num(user.credit_cents)) {
      mismatches.push({
        kind: 'credit',
        subject: `users/${user.id}`,
        detail: `source credit ${num(user.credit_cents)} != target ${num(doc.credit_cents)}`,
      });
    }
    if (num(doc.creator_credit_debt_cents) !== num(user.creator_credit_debt_cents)) {
      mismatches.push({
        kind: 'debt',
        subject: `users/${user.id}`,
        detail: `source debt ${num(user.creator_credit_debt_cents)} != target ${num(doc.creator_credit_debt_cents)}`,
      });
    }
    const sourceEntries = ledgerByUser.get(user.id) ?? [];
    const targetEntries = targetLedger(target, user.id);
    for (const e of sourceEntries) {
      const t = targetEntries.get(String(e.id));
      if (!t) {
        mismatches.push({
          kind: 'ledger-entry-missing',
          subject: `users/${user.id}/creditLedger/${e.id}`,
          detail: 'source ledger entry has no target doc',
        });
        continue;
      }
      // Field-by-field, including the reference. No sum is ever computed:
      // the ledger is history, not a proof of balance (see header).
      for (const field of ['kind', 'amount_cents', 'ref', 'created_at'] as const) {
        const sourceVal = field === 'amount_cents' || field === 'created_at' ? num(e[field]) : e[field];
        const targetVal = field === 'amount_cents' || field === 'created_at' ? num(t[field]) : (t[field] ?? null);
        if (sourceVal !== targetVal) {
          mismatches.push({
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
        mismatches.push({
          kind: 'ledger-entry-extra',
          subject: `users/${user.id}/creditLedger/${legacyId}`,
          detail: 'target ledger doc has no source entry',
        });
      }
    }
  }

  // --- promo lifetime counter vs surviving uses: two separate facts ---
  const promos = await db.query<{ code: string; uses: number; surviving: number }>(
    `SELECT p.code, p.uses,
            (SELECT count(*)::int FROM promo_uses u WHERE u.code = p.code) AS surviving
       FROM promo_codes p ORDER BY p.code`,
    [],
    'migrate.verify',
  );
  for (const promo of promos) {
    const doc = target.get(`promoCodes/${promo.code}`);
    if (!doc || num(doc.uses) !== num(promo.uses)) {
      mismatches.push({
        kind: 'promo-lifetime-counter',
        subject: `promoCodes/${promo.code}`,
        detail: `source lifetime uses ${num(promo.uses)} != target ${doc ? num(doc.uses) : 'missing'}`,
      });
    }
    let targetUses = 0;
    for (const [path, data] of target) {
      if (path.startsWith('promoUses/') && data.code === promo.code) targetUses++;
    }
    if (targetUses !== num(promo.surviving)) {
      mismatches.push({
        kind: 'promo-surviving-uses',
        subject: `promoCodes/${promo.code}`,
        detail: `source surviving promo_uses ${num(promo.surviving)} != target promoUses ${targetUses}`,
      });
    }
  }

  // --- sentinels by actual owner (independent derivation, not the registry) ---
  const expected = new Map<string, string>();
  const neighborCodes = await db.query<{ neighbor_code: string; id: string }>(
    `SELECT neighbor_code, id FROM users`,
    [],
    'migrate.verify',
  );
  for (const r of neighborCodes) expected.set(`neighborCodes/${r.neighbor_code}`, r.id);
  const beachCodes = await db.query<{ code: string; id: string }>(
    `SELECT code, id FROM beach`,
    [],
    'migrate.verify',
  );
  for (const r of beachCodes) expected.set(`beachCodes/${r.code}`, r.id);
  const giftCards = await db.query<{ code_hash: string; id: string }>(
    `SELECT code_hash, id FROM gift_cards`,
    [],
    'migrate.verify',
  );
  for (const r of giftCards) expected.set(`giftCardHashes/${r.code_hash}`, r.id);
  const promoClaims = await db.query<{ code: string; user_id: string; id: string }>(
    `SELECT code, user_id, id FROM promo_uses`,
    [],
    'migrate.verify',
  );
  for (const r of promoClaims) expected.set(`promoUseClaims/${r.code}_${r.user_id}`, String(r.id));
  const royaltyPurchases = await db.query<{ store_purchase_id: string; id: string }>(
    `SELECT store_purchase_id, id FROM creator_royalties WHERE store_purchase_id IS NOT NULL`,
    [],
    'migrate.verify',
  );
  for (const r of royaltyPurchases) {
    expected.set(`royaltyStorePurchases/${r.store_purchase_id}`, String(r.id));
  }

  const sentinelCollections = [
    'neighborCodes',
    'beachCodes',
    'giftCardHashes',
    'promoUseClaims',
    'royaltyStorePurchases',
  ];
  for (const [path, owner] of expected) {
    const doc = target.get(path);
    if (!doc) {
      mismatches.push({ kind: 'sentinel-missing', subject: path, detail: 'expected sentinel absent' });
    } else if (String(doc.owner) !== owner) {
      mismatches.push({
        kind: 'sentinel-owner',
        subject: path,
        detail: `source owner ${owner} != target owner ${String(doc.owner)}`,
      });
    }
  }
  for (const path of target.keys()) {
    if (sentinelCollections.some((c) => path.startsWith(`${c}/`)) && !expected.has(path)) {
      mismatches.push({ kind: 'sentinel-extra', subject: path, detail: 'target sentinel has no source claim' });
    }
  }

  return {
    ok: mismatches.length === 0,
    accountsChecked: users.length,
    ledgerEntriesChecked: ledger.length,
    promosChecked: promos.length,
    sentinelsChecked: expected.size,
    mismatches,
  };
}
