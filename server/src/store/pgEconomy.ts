// Postgres economy/money commands (plan §3/§5, #330, Stage 3 wave 3):
// SQL moved verbatim from app.ts (trade-in, gift, credit-shop claim),
// bucksDb.ts (credit/clawback), giftCards.ts (claimCreditPurchase
// statement) and creatorCredit.ts (royalty award/reverse/lock), plus the
// command_receipts binding (migration 59): ctx.requestId is bound to
// actor + operation + payload digest with the result stored in the same
// transaction, so a replay returns the first receipt and a payload
// mismatch is a conflict, never a second application (plan §3.1).
//
// Lock order (plan §3.1): player/sender row first, then inventory lots /
// royalty rows / creator rows in id order where the old code did. Every
// command runs in db.withTransaction, which joins an ambient transaction
// when composed (visitor gift, buy pricing), matching the old handlers.

import { createHash } from 'node:crypto';
import type { Db } from '../db.js';
import { LOT_UPSERT } from '../inventoryLots.js';
import { beachAllowance } from '../limits.js';
import { SECTION_IDS, isSection } from '../sections.js';
import { StoreError } from './types.js';
import type {
  CommandContext, CreditPurchaseResult, GiftItemResult, TradeInLine, TradeInResult,
} from './store.js';

const sha256 = (s: string): string => createHash('sha256').update(s).digest('hex');

/** Canonical payload digest: actor + operation + full payload (plan §3.1). */
export function payloadDigest(op: string, actorId: string | null, payload: unknown): string {
  return sha256(JSON.stringify({ op, actorId, payload }));
}

type ReceiptClaim =
  | { state: 'claimed' }
  | { state: 'replay'; result: Record<string, unknown> }
  | { state: 'conflict' };

/** Claim (user, requestId) for `op` inside the caller's transaction. A
    concurrent duplicate blocks on the PK until the first commits, then
    sees its stored result; if the first rolls back, the claim succeeds. */
async function claimReceipt(
  tx: Db, userId: string, requestId: string, op: string, digest: string, now: number,
): Promise<ReceiptClaim> {
  const claimed = await tx.query(
    `INSERT INTO command_receipts (user_id, request_id, op, payload_digest, created_at)
     VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING RETURNING 1`,
    [userId, requestId, op, digest, now],
    'receipts.claim',
  );
  if (claimed.length) return { state: 'claimed' };
  const [row] = await tx.query<{ op: string; payload_digest: string; result: Record<string, unknown> | null }>(
    'SELECT op, payload_digest, result FROM command_receipts WHERE user_id = $1 AND request_id = $2',
    [userId, requestId],
    'receipts.claim',
  );
  if (!row || row.op !== op || row.payload_digest !== digest || row.result === null) return { state: 'conflict' };
  return { state: 'replay', result: row.result };
}

/** A definite no (short line, not owned, blocked) releases the claim so
    a retry with the same requestId re-evaluates instead of conflicting
    against a receipt with no result. */
async function releaseReceipt(tx: Db, userId: string, requestId: string): Promise<void> {
  await tx.query('DELETE FROM command_receipts WHERE user_id = $1 AND request_id = $2 AND result IS NULL',
    [userId, requestId], 'receipts.release');
}

async function completeReceipt(tx: Db, userId: string, requestId: string, result: unknown): Promise<void> {
  await tx.query(
    'UPDATE command_receipts SET result = $3::jsonb WHERE user_id = $1 AND request_id = $2',
    [userId, requestId, JSON.stringify(result)],
    'receipts.complete',
  );
}

// ------------------------------------------------------------------ bucks
// Verbatim from bucksDb.creditBalance / clawBack.

export async function pgCredit(
  db: Db, user: string, cents: number, kind: string, ref: string, now: number,
): Promise<number> {
  if (cents <= 0) return 0;
  const rows = await db.query<{ delta: number }>(
    `WITH balance AS (
       SELECT id, LEAST(creator_credit_debt_cents, $2) AS recovered FROM users WHERE id = $1 FOR NO KEY UPDATE
     ), credited AS (
       UPDATE users u SET credit_cents = credit_cents + $2 - balance.recovered,
                          creator_credit_debt_cents = creator_credit_debt_cents - balance.recovered
        FROM balance WHERE u.id = balance.id RETURNING u.id, $2 - balance.recovered AS delta
     ), logged AS (
       INSERT INTO credit_ledger (user_id, kind, amount_cents, ref, created_at)
       SELECT id, $3, delta, $4, $5 FROM credited WHERE delta > 0
       RETURNING 1
     )
     SELECT delta FROM credited`,
    [user, cents, kind, ref, now],
    'money.credit',
  );
  return Number(rows[0]?.delta ?? 0);
}

export async function pgClawBack(
  db: Db, user: string, cents: number, kind: string, ref: string, now: number,
): Promise<void> {
  if (cents <= 0) return;
  await db.query(
    `WITH balance AS (
       SELECT id, LEAST(credit_cents, $2) AS taken FROM users WHERE id = $1 FOR NO KEY UPDATE
     ), debited AS (
       UPDATE users u SET credit_cents = credit_cents - balance.taken,
                          creator_credit_debt_cents = creator_credit_debt_cents + $2 - balance.taken
        FROM balance WHERE u.id = balance.id RETURNING u.id, balance.taken
     )
     INSERT INTO credit_ledger (user_id, kind, amount_cents, ref, created_at)
     SELECT id, $3, -taken, $4, $5 FROM debited WHERE taken > 0`,
    [user, cents, kind, ref, now],
    'money.clawBack',
  );
}

// Store-command forms of credit/clawBack: bind ctx.requestId through
// command_receipts exactly as the Firestore forms bind their receipt
// doc (same op, same digest shape, so a migrated receipt replays
// identically after cutover) — replay returns the stored delta /
// no-ops, a different payload under the same id is a conflict, and a
// missing user writes nothing, receipt included, so a later real
// credit/clawBack with the same requestId is not suppressed. Without a
// requestId these are the verbatim statements above (bucksDb's
// refund paths call those directly; no caller sends a requestId yet).
// Lock order: user row first, then the receipt — as gift/trade/buy.

export async function pgMoneyCredit(
  db: Db, ctx: CommandContext, a: { userId: string; cents: number; kind: string; ref: string },
): Promise<number> {
  if (a.cents <= 0) return 0;
  if (!Number.isInteger(a.cents)) {
    throw new StoreError('conflict', `money.credit cents must be integer cents, got ${a.cents}`);
  }
  if (!ctx.requestId) return pgCredit(db, a.userId, a.cents, a.kind, a.ref, ctx.now);
  const requestId = ctx.requestId;
  return db.withTransaction(async (tx) => {
    const [user] = await tx.query('SELECT id FROM users WHERE id = $1 FOR NO KEY UPDATE', [a.userId], 'money.credit');
    if (!user) return 0;
    const digest = sha256(JSON.stringify({
      op: 'money.credit', actorId: ctx.actorId ?? null, userId: a.userId, cents: a.cents, kind: a.kind, ref: a.ref,
    }));
    const receipt = await claimReceipt(tx, a.userId, requestId, 'money.credit', digest, ctx.now);
    if (receipt.state === 'conflict') {
      throw new StoreError('conflict', 'money.credit requestId replayed with a different payload');
    }
    if (receipt.state === 'replay') return Number(receipt.result.delta ?? 0);
    const delta = await pgCredit(tx, a.userId, a.cents, a.kind, a.ref, ctx.now);
    await completeReceipt(tx, a.userId, requestId, { delta });
    return delta;
  });
}

export async function pgMoneyClawBack(
  db: Db, ctx: CommandContext, a: { userId: string; cents: number; kind: string; ref: string },
): Promise<void> {
  if (a.cents <= 0) return;
  if (!Number.isInteger(a.cents)) {
    throw new StoreError('conflict', `money.clawBack cents must be integer cents, got ${a.cents}`);
  }
  if (!ctx.requestId) return pgClawBack(db, a.userId, a.cents, a.kind, a.ref, ctx.now);
  const requestId = ctx.requestId;
  await db.withTransaction(async (tx) => {
    const [user] = await tx.query('SELECT id FROM users WHERE id = $1 FOR NO KEY UPDATE', [a.userId], 'money.clawBack');
    if (!user) return;
    const digest = sha256(JSON.stringify({
      op: 'money.clawBack', actorId: ctx.actorId ?? null, userId: a.userId, cents: a.cents, kind: a.kind, ref: a.ref,
    }));
    const receipt = await claimReceipt(tx, a.userId, requestId, 'money.clawBack', digest, ctx.now);
    if (receipt.state === 'conflict') {
      throw new StoreError('conflict', 'money.clawBack requestId replayed with a different payload');
    }
    if (receipt.state === 'replay') return;
    await pgClawBack(tx, a.userId, a.cents, a.kind, a.ref, ctx.now);
    await completeReceipt(tx, a.userId, requestId, {});
  });
}

// --------------------------------------------------------------- royalties
// Verbatim from creatorCredit.ts (award/reverse/lock + per-unit rounding).

export interface RoyaltyOffer {
  id: string;
  submitter_user_id: string;
  product_id: string;
  status: string;
}

/** One unit's royalty: 30% of what was paid for it, rounded to the buck. */
export function royaltyCentsForUnit(paidCents: number): number {
  return Math.round((paidCents * 0.3) / 10) * 10;
}

export async function lockCreditUsers(db: Db, buyer: string, offer: { submitter_user_id: string }) {
  await db.query('SELECT id FROM users WHERE id IN ($1, $2) ORDER BY id FOR NO KEY UPDATE', [buyer, offer.submitter_user_id], 'money.lockCreditUsers');
}

export async function awardCreatorCredit(db: Db, args: {
  offer: RoyaltyOffer; buyer: string; purchaseRef: string; storePurchaseId?: string;
  paidCents: number; now: number; units?: number; creditCents?: number;
}) {
  const { offer, buyer, purchaseRef, storePurchaseId, paidCents, now } = args;
  const units = args.units ?? 1;
  if (paidCents <= 0) return;
  if (offer.status !== 'approved' || buyer === offer.submitter_user_id) return;
  const cents = args.creditCents ?? royaltyCentsForUnit(paidCents);
  const [royalty] = await db.query<{ id: string }>(
    `INSERT INTO creator_royalties
       (submission_id, creator_user_id, buyer_user_id, product_id, purchase_ref, store_purchase_id, sale_price_cents, credit_cents, units, created_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT DO NOTHING RETURNING id`,
    [offer.id, offer.submitter_user_id, buyer, offer.product_id, purchaseRef, storePurchaseId ?? null, paidCents, cents, units, now],
    'money.awardRoyalty',
  );
  if (!royalty) return;
  await db.query(
    `WITH balance AS (
       SELECT id, LEAST(creator_credit_debt_cents, $2) AS recovered FROM users WHERE id = $1 FOR NO KEY UPDATE
     ), credited AS (
       UPDATE users u SET credit_cents = credit_cents + $2 - balance.recovered,
                          creator_credit_debt_cents = creator_credit_debt_cents - balance.recovered
        FROM balance WHERE u.id = balance.id RETURNING u.id, $2 - balance.recovered AS delta
     )
     INSERT INTO credit_ledger (user_id, kind, amount_cents, ref, created_at)
     SELECT id, 'creator_royalty', delta, $3, $4 FROM credited WHERE delta > 0`,
    [offer.submitter_user_id, cents, String(royalty.id), now],
    'money.awardRoyalty',
  );
  await db.query(
    `UPDATE item_submissions SET sales_count = sales_count + $3, total_credit_earned_cents = total_credit_earned_cents + $2 WHERE id = $1`,
    [offer.id, cents, units],
    'money.awardRoyalty',
  );
}

export async function reverseCreatorCredit(db: Db, purchaseId: string, now: number) {
  return reverseRoyalty(db, 'store_purchase_id = $1', purchaseId, now);
}

export async function reverseCreatorCreditByRef(db: Db, purchaseRef: string, now: number) {
  return reverseRoyalty(db, 'purchase_ref = $1', purchaseRef, now);
}

export async function reverseCreatorCreditUnits(
  db: Db, purchaseRef: string, units: number, amountCents: number, now: number,
) {
  return reverseRoyalty(db, 'purchase_ref = $1', purchaseRef, now, { units, amountCents });
}

async function reverseRoyalty(
  db: Db, where: string, key: string, now: number,
  component?: { units: number; amountCents: number },
) {
  // Locking rationale verbatim from creatorCredit.ts: the MATERIALIZED
  // locking select waits out a concurrent reversal and returns the newest
  // committed row, so deltas are remainders actually left, and a duplicate
  // full reversal no-ops instead of over-clawing.
  const [row] = await db.query<{
    target_id: string; refunded_at: number | null;
    id: string | null; submission_id: string | null; creator_user_id: string | null;
    rev_units: number | null; rev_cents: number | null;
  }>(
    `WITH target AS MATERIALIZED (
       SELECT id, refunded_at, units, reversed_units, credit_cents, reversed_cents
         FROM creator_royalties WHERE ${where} FOR UPDATE
     ), updated AS (
       UPDATE creator_royalties r SET
         reversed_units = r.reversed_units + COALESCE($3::int, r.units - r.reversed_units),
         reversed_cents = r.reversed_cents + COALESCE($4::int, r.credit_cents - r.reversed_cents),
         refunded_at = CASE
           WHEN r.reversed_units + COALESCE($3::int, r.units - r.reversed_units) >= r.units THEN $2
           ELSE r.refunded_at END
        FROM target
       WHERE r.id = target.id AND r.refunded_at IS NULL
         AND COALESCE($3::int, r.units - r.reversed_units) <= r.units - r.reversed_units
         AND COALESCE($4::int, r.credit_cents - r.reversed_cents) <= r.credit_cents - r.reversed_cents
       RETURNING r.id, r.submission_id, r.creator_user_id,
                 COALESCE($3::int, target.units - target.reversed_units) AS rev_units,
                 COALESCE($4::int, target.credit_cents - target.reversed_cents) AS rev_cents
     )
     SELECT t.id AS target_id, t.refunded_at, u.id, u.submission_id,
            u.creator_user_id, u.rev_units, u.rev_cents
       FROM target t LEFT JOIN updated u ON u.id = t.id`,
    [key, now, component?.units ?? null, component?.amountCents ?? null],
    'money.reverseRoyalty',
  );
  if (!row) return;
  if (!row.id) {
    if (row.refunded_at !== null) return;
    throw new Error(`royalty component over-reverses ${key}`);
  }
  const royalty = {
    id: row.id, submission_id: row.submission_id!, creator_user_id: row.creator_user_id!,
    units: Number(row.rev_units), credit_cents: Number(row.rev_cents),
  };
  await db.query(
    `UPDATE item_submissions SET sales_count = sales_count - $3, total_credit_earned_cents = total_credit_earned_cents - $2 WHERE id = $1`,
    [royalty.submission_id, royalty.credit_cents, royalty.units],
    'money.reverseRoyalty',
  );
  await db.query(
    `WITH balance AS (
       SELECT id, LEAST(credit_cents, $2) AS reversed FROM users WHERE id = $1 FOR NO KEY UPDATE
     ), debited AS (
       UPDATE users u SET credit_cents = credit_cents - balance.reversed,
                          creator_credit_debt_cents = creator_credit_debt_cents + $2 - balance.reversed
        FROM balance WHERE u.id = balance.id RETURNING u.id, balance.reversed
     )
     INSERT INTO credit_ledger (user_id, kind, amount_cents, ref, created_at)
     SELECT id, 'creator_royalty_refund', -reversed, $3, $4 FROM debited WHERE reversed > 0`,
    [royalty.creator_user_id, royalty.credit_cents, String(royalty.id), now],
    'money.reverseRoyalty',
  );
}

// ------------------------------------------------------- credit-shop claim
// The debit+ledger+grant statement verbatim from giftCards.ts.

export async function claimCreditPurchaseStatement(
  db: Db,
  args: {
    userId: string; productId: string; finalCents: number;
    items: string[]; quantities: number[]; unitCents: number[];
    mergeable: boolean[]; royaltyRefs?: (string | null)[]; now: number;
  },
): Promise<{ id: string; item_id: string }[]> {
  const rows = await db.query<{ id: string; item_id: string }>(
    `WITH paid AS (
       UPDATE users SET credit_cents = credit_cents - $4
        WHERE id = $1 AND credit_cents >= $4
        RETURNING credit_cents
     ), logged AS (
       INSERT INTO credit_ledger (user_id, kind, amount_cents, ref, created_at)
       SELECT $1, 'spend', -$4, $2, $3 FROM paid
       RETURNING 1
     ), lots AS (
       INSERT INTO inventory (user_id, item_id, quantity, source, acquired_at, purchase_id, unit_cents)
       SELECT $1, g.item, g.qty, 'shop', $3, NULL, g.unit
         FROM paid, unnest($5::text[], $6::int[], $7::int[], $8::bool[]) AS g(item, qty, unit, mergeable)
        WHERE g.mergeable
       ${LOT_UPSERT}
       RETURNING id, item_id
     ), creator AS (
       INSERT INTO inventory (id, user_id, item_id, quantity, source, acquired_at, purchase_id, unit_cents, royalty_ref)
       SELECT g.id, $1, g.item, g.qty, 'shop', $3, NULL, g.unit, COALESCE(g.ref, 'credit:' || g.id)
         FROM paid, (SELECT u.item, u.qty, u.unit, u.mergeable, u.ref, nextval('inventory_id_seq') AS id
                       FROM unnest($5::text[], $6::int[], $7::int[], $8::bool[], $9::text[])
                         WITH ORDINALITY AS u(item, qty, unit, mergeable, ref, ord)
                      ORDER BY u.ord
                      OFFSET 0) g
        WHERE NOT g.mergeable
       RETURNING id, item_id
     )
     SELECT id, item_id FROM lots
     UNION ALL
     SELECT id, item_id FROM creator ORDER BY id`,
    [args.userId, args.productId, args.now, args.finalCents, args.items, args.quantities, args.unitCents, args.mergeable,
     args.items.map((_, i) => args.royaltyRefs?.[i] ?? null)],
    'money.claimCreditPurchase',
  );
  return rows.map((r) => ({ id: String(r.id), item_id: r.item_id }));
}

async function balanceCents(tx: Db, userId: string): Promise<number> {
  const rows = await tx.query<{ credit_cents: number }>(
    'SELECT credit_cents FROM users WHERE id = $1', [userId], 'money.balance',
  );
  return Number(rows[0]?.credit_cents ?? 0);
}

export async function pgCreditPurchaseReceipt(
  db: Db, ctx: CommandContext,
  a: { userId: string; ref: string; freeOnly: boolean; payload: unknown },
): Promise<CreditPurchaseResult | null> {
  if (!ctx.requestId) throw new StoreError('conflict', 'money.claimCreditPurchase requires ctx.requestId');
  const digest = payloadDigest('money.claimCreditPurchase', ctx.actorId ?? null, a.payload);
  const [receipt] = await db.query<{ op: string; payload_digest: string; result: Record<string, unknown> | null }>(
    'SELECT op, payload_digest, result FROM command_receipts WHERE user_id = $1 AND request_id = $2',
    [a.userId, ctx.requestId],
    'money.creditPurchaseReceipt',
  );
  if (receipt) {
    if (receipt.op !== 'money.claimCreditPurchase' || receipt.payload_digest !== digest || receipt.result === null) {
      return { status: 'request-conflict' };
    }
    return {
      status: 'already',
      paidCents: Number(receipt.result.paidCents),
      discountCents: Number(receipt.result.discountCents ?? 0),
      creditCents: await balanceCents(db, a.userId),
    };
  }
  // Legacy order claimed before receipts existed: the ref label is the
  // only binding those rows have (plan §3.1 — new claims bind the digest).
  const [order] = await db.query<{ product_id: string; promo_code: string | null; paid_cents: number; discount_cents: number }>(
    'SELECT product_id, promo_code, paid_cents, discount_cents FROM credit_shop_orders WHERE user_id = $1 AND request_id = $2',
    [a.userId, ctx.requestId],
    'money.creditPurchaseReceipt',
  );
  if (!order) return null;
  if (order.product_id !== a.ref || order.promo_code !== null) return { status: 'request-conflict' };
  if (a.freeOnly && order.paid_cents !== 0) return { status: 'request-conflict' };
  return {
    status: 'already', paidCents: order.paid_cents,
    discountCents: order.discount_cents, creditCents: await balanceCents(db, a.userId),
  };
}

export async function pgClaimCreditPurchase(
  db: Db, ctx: CommandContext,
  a: {
    userId: string; ref: string; paidCents: number; freeOnly: boolean; payload: unknown;
    grant: { item: string; quantity: number; unitCents: number; mergeable: boolean; royaltyRef: string | null }[];
    royalties: { offerId: string; creatorId: string; productId: string; offerStatus: string; ref: string; paidCents: number; units: number; creditCents: number }[];
  },
): Promise<CreditPurchaseResult> {
  if (!ctx.requestId) throw new StoreError('conflict', 'money.claimCreditPurchase requires ctx.requestId');
  const requestId = ctx.requestId;
  const digest = payloadDigest('money.claimCreditPurchase', ctx.actorId ?? null, a.payload);
  return db.withTransaction(async (tx) => {
    // Lock buyer + creators in id order first: duplicates for this user
    // serialize here, and an insufficient result claims no receipt, so a
    // retry after top-up with the same requestId can succeed (the old
    // 402 throw rolled the order claim back the same way). Throwing to
    // roll back is not an option: composed under the pricing transaction,
    // a caught throw would let the outer tx commit the claims.
    const lockIds = [...new Set([a.userId, ...a.royalties.map((r) => r.creatorId)])].sort();
    await tx.query('SELECT id FROM users WHERE id = ANY($1) ORDER BY id FOR NO KEY UPDATE', [lockIds], 'money.claimCreditPurchase');
    const prior = await pgCreditPurchaseReceipt(tx, ctx, a);
    if (prior) {
      if (prior.status === 'already') {
        // Bind a legacy order to the digest now; a receipted replay
        // already has its row.
        const receipt = await claimReceipt(tx, a.userId, requestId, 'money.claimCreditPurchase', digest, ctx.now);
        if (receipt.state === 'claimed') {
          await completeReceipt(tx, a.userId, requestId, { paidCents: prior.paidCents, discountCents: prior.discountCents });
        }
      }
      return prior;
    }
    const available = await balanceCents(tx, a.userId);
    if (available < a.paidCents) {
      return { status: 'insufficient' as const, neededCents: a.paidCents, availableCents: available };
    }
    const receipt = await claimReceipt(tx, a.userId, requestId, 'money.claimCreditPurchase', digest, ctx.now);
    if (receipt.state !== 'claimed') return { status: 'request-conflict' } as const;
    await tx.query(
      `INSERT INTO credit_shop_orders (user_id, request_id, product_id, promo_code, paid_cents, discount_cents)
       VALUES ($1, $2, $3, NULL, 0, 0)`,
      [a.userId, requestId, a.ref],
      'money.claimCreditPurchase',
    );
    const granted = await claimCreditPurchaseStatement(tx, {
      userId: a.userId, productId: a.ref, finalCents: a.paidCents,
      items: a.grant.map((g) => g.item), quantities: a.grant.map((g) => g.quantity),
      unitCents: a.grant.map((g) => g.unitCents), mergeable: a.grant.map((g) => g.mergeable),
      royaltyRefs: a.grant.map((g) => g.royaltyRef), now: ctx.now,
    });
    if (!granted.length) throw new StoreError('conflict', 'credit purchase did not go through');
    for (const r of a.royalties) {
      await awardCreatorCredit(tx, {
        offer: { id: r.offerId, submitter_user_id: r.creatorId, product_id: r.productId, status: r.offerStatus },
        buyer: a.userId, purchaseRef: r.ref, now: ctx.now,
        paidCents: r.paidCents, units: r.units, creditCents: r.creditCents,
      });
    }
    await tx.query(
      'UPDATE credit_shop_orders SET paid_cents = $3, discount_cents = 0 WHERE user_id = $1 AND request_id = $2',
      [a.userId, requestId, a.paidCents],
      'money.claimCreditPurchase',
    );
    const result = { paidCents: a.paidCents, discountCents: 0 };
    await completeReceipt(tx, a.userId, requestId, result);
    return { status: 'granted' as const, ...result, creditCents: await balanceCents(tx, a.userId) };
  });
}

// -------------------------------------------------------------------- gift
// Verbatim from app.ts giveOne/giftsThisHour/sendGift core.

async function pierCounts(tx: Db, user: string, now: number): Promise<{ owned: number; placed: number }> {
  const r = (
    await tx.query<{ owned: string | null; placed: string }>(
      `SELECT (SELECT SUM(quantity) FROM inventory WHERE user_id = $1 AND item_id = 'pier' AND quantity > 0 AND (expires_at IS NULL OR expires_at > $2)) AS owned,
              (SELECT COUNT(*) FROM beach_piers WHERE owner_id = $1) AS placed`,
      [user, now],
      'economy.giftItem',
    )
  )[0];
  return { owned: Number(r?.owned ?? 0), placed: Number(r?.placed ?? 0) };
}

async function sectionCounts(tx: Db, user: string, now: number): Promise<{ owned: Record<string, number>; placed: Record<string, number> }> {
  const owned = await tx.query<{ item_id: string; n: string }>(
    `SELECT item_id, SUM(quantity) AS n FROM inventory
      WHERE user_id = $1 AND item_id = ANY($2) AND quantity > 0 AND (expires_at IS NULL OR expires_at > $3) GROUP BY item_id`,
    [user, SECTION_IDS, now],
    'economy.giftItem',
  );
  const placed = await tx.query<{ item_id: string; n: string }>(
    'SELECT item_id, COUNT(*) AS n FROM beach_sections WHERE owner_id = $1 GROUP BY item_id',
    [user],
    'economy.giftItem',
  );
  const map = (rows: { item_id: string; n: string }[]) => Object.fromEntries(rows.map((r) => [r.item_id, Number(r.n)]));
  return { owned: map(owned), placed: map(placed) };
}

export async function pgGiftItem(
  db: Db, ctx: CommandContext,
  a: { from: string; to: string; toBeach: string; item: string; perHourLimit: number },
): Promise<GiftItemResult> {
  const digest = payloadDigest('economy.giftItem', ctx.actorId ?? a.from, { from: a.from, to: a.to, toBeach: a.toBeach, item: a.item });
  return db.withTransaction(async (tx) => {
    // Merge fence (§5.1): lock both accounts in id order (the merge
    // freeze takes the same locks) and refuse while either is frozen,
    // so a gift can't land on an account being folded away.
    const parties = await tx.query<{ id: string; merge_state: string | null; deletion_state: string | null }>(
      'SELECT id, merge_state, deletion_state FROM users WHERE id IN ($1, $2) ORDER BY id FOR NO KEY UPDATE',
      [a.from, a.to],
      'economy.giftItem',
    );
    if (parties.some((r) => r.merge_state !== null || r.deletion_state !== null)) return { status: 'blocked' } as const;
    if (ctx.requestId) {
      const receipt = await claimReceipt(tx, a.from, ctx.requestId, 'economy.giftItem', digest, ctx.now);
      if (receipt.state === 'conflict') return { status: 'request-conflict' } as const;
      if (receipt.state === 'replay') {
        return { status: 'sent' as const, inboxId: String(receipt.result.inboxId), replayed: true };
      }
    }
    const blocked = await tx.query(
      'SELECT 1 FROM blocks WHERE blocker_id = $1 AND blocked_id = $2', [a.to, a.from], 'economy.giftItem',
    );
    if (blocked.length) { if (ctx.requestId) await releaseReceipt(tx, a.from, ctx.requestId); return { status: 'blocked' } as const; }
    const hour = Number((await tx.query<{ n: string }>(
      'SELECT COUNT(*) AS n FROM gifts WHERE from_id = $1 AND created_at > $2',
      [a.from, ctx.now - 3600000],
      'economy.giftItem',
    ))[0].n);
    if (hour >= a.perHourLimit) { if (ctx.requestId) await releaseReceipt(tx, a.from, ctx.requestId); return { status: 'rate-limited' } as const; }
    if (a.item === 'pier') {
      const { owned, placed } = await pierCounts(tx, a.from, ctx.now);
      if (owned <= placed) { if (ctx.requestId) await releaseReceipt(tx, a.from, ctx.requestId); return { status: 'not-owned' } as const; }
    }
    if (isSection(a.item)) {
      const { owned, placed } = await sectionCounts(tx, a.from, ctx.now);
      if ((owned[a.item] ?? 0) <= (placed[a.item] ?? 0)) { if (ctx.requestId) await releaseReceipt(tx, a.from, ctx.requestId); return { status: 'not-owned' } as const; }
    }
    const rows = await tx.query<{ inbox: string | null }>(
      `WITH giver AS (
         UPDATE inventory SET quantity = quantity - 1
          WHERE id = (
            SELECT id FROM inventory
             WHERE user_id = $1 AND item_id = $2 AND quantity > 0
               AND (expires_at IS NULL OR expires_at > $3)
             ORDER BY acquired_at ASC LIMIT 1
          ) AND quantity > 0
         RETURNING id, item_id, expires_at, purchase_id, unit_cents, royalty_ref
       ), given AS (
         INSERT INTO inventory (user_id, item_id, quantity, source, acquired_at, expires_at, purchase_id, unit_cents, royalty_ref)
         SELECT $4, item_id, 1, 'gift', $3, expires_at, purchase_id, unit_cents,
                COALESCE(royalty_ref, CASE WHEN purchase_id IS NOT NULL THEN 'store:' || purchase_id ELSE 'credit:' || id END)
           FROM giver
         RETURNING item_id
       ), logged AS (
         INSERT INTO gifts (from_id, to_id, item_id, created_at)
         SELECT $1, $4, item_id, $3 FROM giver
         RETURNING item_id
       ), passed_on AS (
         UPDATE unique_items SET owner_id = $4 WHERE item_id = $2 AND owner_id = $1 AND EXISTS (SELECT 1 FROM giver)
         RETURNING item_id
       ), told AS (
         INSERT INTO inbox (user_id, kind, actor_id, beach_id, item_id, created_at)
         SELECT $4, 'gift', $1, $5, item_id, $3 FROM giver
         RETURNING id
       )
       SELECT (SELECT id FROM told) AS inbox`,
      [a.from, a.item, ctx.now, a.to, a.toBeach],
      'economy.giftItem',
    );
    const inboxId = rows[0]?.inbox ?? null;
    if (inboxId === null) { if (ctx.requestId) await releaseReceipt(tx, a.from, ctx.requestId); return { status: 'not-owned' } as const; }
    if (ctx.requestId) await completeReceipt(tx, a.from, ctx.requestId, { inboxId: String(inboxId) });
    return { status: 'sent' as const, inboxId: String(inboxId), replayed: false };
  });
}

// ---------------------------------------------------------------- trade-in
// Verbatim from app.ts POST /bag/trade-in core (itemsElsewhere/allowance/
// beachCount helpers included; allowance clock is ctx.now, was Date.now).

const NO_BEACH = '00000000-0000-0000-0000-000000000000';

function jsonMap(v: Record<string, number> | string | null | undefined): Record<string, number> {
  if (!v) return {};
  if (typeof v === 'string') {
    try { return JSON.parse(v) as Record<string, number>; } catch { return {}; }
  }
  return v;
}

async function itemsElsewhere(tx: Db, user: string, except: string): Promise<Record<string, number>> {
  const rows = await tx.query<{ items: Record<string, number> | string }>(
    'SELECT items FROM beach WHERE owner_id = $1 AND id <> $2', [user, except], 'economy.tradeIn',
  );
  const out: Record<string, number> = {};
  for (const r of rows) for (const [k, v] of Object.entries(jsonMap(r.items))) out[k] = (out[k] ?? 0) + Number(v);
  const piers = Number((await tx.query<{ n: string }>(
    'SELECT COUNT(*) AS n FROM beach_piers WHERE owner_id = $1', [user], 'economy.tradeIn',
  ))[0]?.n ?? 0);
  if (piers) out.pier = (out.pier ?? 0) + piers;
  const secs = await tx.query<{ item_id: string; n: string }>(
    'SELECT item_id, COUNT(*) AS n FROM beach_sections WHERE owner_id = $1 GROUP BY item_id', [user], 'economy.tradeIn',
  );
  for (const r of secs) out[r.item_id] = (out[r.item_id] ?? 0) + Number(r.n);
  return out;
}

export async function pgTradeIn(
  db: Db, ctx: CommandContext, a: { userId: string; lines: TradeInLine[] },
): Promise<TradeInResult> {
  const digest = payloadDigest('economy.tradeIn', ctx.actorId ?? a.userId, {
    userId: a.userId, lines: a.lines.map((l) => ({ item: l.item, quantity: l.quantity })),
  });
  return db.withTransaction(async (tx) => {
    await tx.query('SELECT id FROM users WHERE id = $1 FOR NO KEY UPDATE', [a.userId], 'economy.tradeIn');
    if (ctx.requestId) {
      const receipt = await claimReceipt(tx, a.userId, ctx.requestId, 'economy.tradeIn', digest, ctx.now);
      if (receipt.state === 'conflict') return { status: 'request-conflict' } as const;
      if (receipt.state === 'replay') {
        return {
          status: 'traded' as const,
          lines: receipt.result.lines as { item: string; quantity: number; cents: number }[],
          balanceCents: Number(receipt.result.balanceCents),
          replayed: true,
        };
      }
    }
    for (const l of a.lines) {
      const unique = await tx.query('SELECT 1 FROM unique_items WHERE item_id = $1', [l.item], 'economy.tradeIn');
      if (unique.length) { if (ctx.requestId) await releaseReceipt(tx, a.userId, ctx.requestId); return { status: 'not-tradeable' as const, item: l.item }; }
    }
    const placedNow = await itemsElsewhere(tx, a.userId, NO_BEACH);
    for (const { item, quantity } of a.lines) {
      const [{ n: ownedN }] = await tx.query<{ n: string | null }>(
        `SELECT SUM(quantity) AS n FROM inventory WHERE user_id = $1 AND item_id = $2 AND quantity > 0 AND (expires_at IS NULL OR expires_at > $3)`,
        [a.userId, item, ctx.now],
        'economy.tradeIn',
      );
      const owned = Number(ownedN ?? 0);
      let free: number;
      if (item === 'beach') {
        const allowRows = await tx.query<{ n: string | null }>(
          `SELECT SUM(quantity) AS n FROM inventory WHERE user_id = $1 AND item_id = 'beach' AND (expires_at IS NULL OR expires_at > $2)`,
          [a.userId, ctx.now],
          'economy.tradeIn',
        );
        const allowed = beachAllowance(Number(allowRows[0]?.n ?? 0));
        const count = Number((await tx.query<{ n: string }>(
          'SELECT COUNT(*) AS n FROM beach WHERE owner_id = $1', [a.userId], 'economy.tradeIn',
        ))[0]?.n ?? 0);
        free = Math.min(owned, allowed - count);
      } else {
        free = owned - (placedNow[item] ?? 0);
      }
      if (free < quantity) {
        if (ctx.requestId) await releaseReceipt(tx, a.userId, ctx.requestId);
        return {
          status: 'short' as const, item, free: Math.max(0, free),
          reason: free > 0 ? 'only' as const : item === 'beach' ? 'beach-in-use' as const : 'placed' as const,
        };
      }
    }
    const lines: { item: string; quantity: number; cents: number }[] = [];
    for (const { item, quantity, listCents } of a.lines) {
      const rows = await tx.query<{ id: string; quantity: number; unit_cents: number | null; royalty_ref: string }>(
        `SELECT id, quantity, unit_cents,
                COALESCE(royalty_ref, CASE WHEN purchase_id IS NOT NULL THEN 'store:' || purchase_id ELSE 'credit:' || id END) AS royalty_ref
           FROM inventory
          WHERE user_id = $1 AND item_id = $2 AND quantity > 0 AND (expires_at IS NULL OR expires_at > $3)
          ORDER BY acquired_at DESC, id DESC FOR UPDATE`,
        [a.userId, item, ctx.now],
        'economy.tradeIn',
      );
      let left = quantity;
      let cents = 0;
      for (const r of rows) {
        if (left <= 0) break;
        const take = Math.min(left, Number(r.quantity));
        const unit = r.unit_cents === null ? listCents : Number(r.unit_cents);
        await tx.query('UPDATE inventory SET quantity = quantity - $2 WHERE id = $1 AND quantity >= $2', [r.id, take], 'economy.tradeIn');
        await tx.query(
          'INSERT INTO trade_ins (user_id, inventory_id, item_id, quantity, value_cents, created_at) VALUES ($1, $2, $3, $4, $5, $6)',
          [a.userId, r.id, item, take, unit * take, ctx.now],
          'economy.tradeIn',
        );
        if (r.royalty_ref.startsWith('credit-agg:')) {
          if (r.unit_cents !== null && Number(r.unit_cents) > 0) {
            await reverseCreatorCreditUnits(tx, r.royalty_ref, take, take * royaltyCentsForUnit(Number(r.unit_cents)), ctx.now);
          }
        } else if (take === Number(r.quantity)) await reverseCreatorCreditByRef(tx, r.royalty_ref, ctx.now);
        cents += unit * take;
        left -= take;
      }
      await pgCredit(tx, a.userId, cents, 'trade_in', item, ctx.now);
      lines.push({ item, quantity, cents });
    }
    const balance = await balanceCents(tx, a.userId);
    if (ctx.requestId) await completeReceipt(tx, a.userId, ctx.requestId, { lines, balanceCents: balance });
    return { status: 'traded' as const, lines, balanceCents: balance, replayed: false };
  });
}
