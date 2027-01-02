//@ backend dafny
import type { Db } from './db.js';
import type { Product } from './products.js';

interface Offer {
  id: string;
  submitter_user_id: string;
  product_id: string;
  item_id: string;
  approved_price_cents: number | null;
  for_sale: boolean;
  status: 'approved' | 'pending' | 'rejected';
}

/** A binding is for one catalog item, even when a SKU grants several copies of it. */
function matches(offer: Offer, product: Product) {
  return product.grants.length === 1 && product.grants[0].item !== 'beach' &&
    offer.product_id === product.id && offer.item_id === product.grants[0].item;
}

const OFFER_FIELDS = 'id, submitter_user_id, product_id, item_id, approved_price_cents, for_sale, status';
/**
 * What a product sells for in USD cents, or null when it isn't for sale. A
 * creator item sells only once approved and marked for sale, at its
 * approved price; 0 means free (claimed with no payment, through
 * /store/credit-purchase).
 */
export function salePriceCents(product: Product, offer?: Offer): number | null {
  //@ verify
  //@ ensures offer !== undefined && \result !== null ==> offer.status === 'approved' && offer.for_sale && \result === offer.approved_price_cents
  if (!offer) return Math.round(product.usd * 100);
  return offer.status === 'approved' && offer.for_sale && offer.approved_price_cents !== null ? offer.approved_price_cents : null;
}

export async function creatorOffers(db: Db) {
  const offers = await db.query<Offer>(`SELECT ${OFFER_FIELDS} FROM item_submissions WHERE product_id IS NOT NULL`);
  const byProduct = new Map(offers.map((offer) => [offer.product_id, offer]));
  return (product: Product) => {
    const offer = byProduct.get(product.id);
    return salePriceCents(product, offer && matches(offer, product) ? offer : undefined);
  };
}

export async function creatorOffer(db: Db, product: Product, lock = false) {
  if (product.grants.length !== 1 || product.grants[0].item === 'beach') return undefined;
  const [offer] = await db.query<Offer>(
    `SELECT ${OFFER_FIELDS} FROM item_submissions
      WHERE product_id = $1 AND item_id = $2${lock ? ' FOR NO KEY UPDATE' : ''}`,
    [product.id, product.grants[0].item],
  );
  return offer;
}

/** Apple and Google receipts can be delivered after an admin changes the price. */
export async function nativeSalePrice(db: Db, submissionId: string, purchasedAt: number) {
  const [revision] = await db.query<{ price_cents: number | null }>(
    `SELECT price_cents FROM creator_price_history WHERE submission_id = $1 AND changed_at <= $2
      ORDER BY changed_at DESC, id DESC LIMIT 1`, [submissionId, purchasedAt],
  );
  return revision?.price_cents ?? 0;
}

/** Checkout providers hold the offer and USD price at order creation. */
export async function awardCheckoutCreatorCredit(db: Db, args: {
  submissionId: string; product: Product; storePurchaseId: string; buyer: string; paidCents: number; now: number;
}) {
  const [offer] = await db.query<Offer>(
    `SELECT ${OFFER_FIELDS} FROM item_submissions WHERE id = $1 FOR NO KEY UPDATE`, [args.submissionId],
  );
  if (offer && matches(offer, args.product)) {
    await awardCreatorCredit(db, { ...args, offer, purchaseRef: `store:${args.storePurchaseId}` });
  }
}

export async function lockCreditUsers(db: Db, buyer: string, offer: Offer) {
  await db.query('SELECT id FROM users WHERE id IN ($1, $2) ORDER BY id FOR NO KEY UPDATE', [buyer, offer.submitter_user_id]);
}

/** One unit's royalty: 30% of what was paid for it, rounded to the buck. */
export function royaltyCentsForUnit(paidCents: number): number {
  return Math.round((paidCents * 0.3) / 10) * 10;
}

export async function awardCreatorCredit(db: Db, args: {
  offer: Offer; buyer: string; purchaseRef: string; storePurchaseId?: string;
  paidCents: number; now: number;
  /** Aggregated credit-shop purchase (migration 57): units bought and the
   *  exact sum of their per-unit royalties. Rounding stays per unit, so the
   *  aggregate total equals what per-unit royalty rows paid. Defaults are
   *  the single-purchase store shape: 1 unit, royalty on the whole price. */
  units?: number; creditCents?: number;
}) {
  const { offer, buyer, purchaseRef, storePurchaseId, paidCents, now } = args;
  const units = args.units ?? 1;
  if (paidCents <= 0) return;
  // Only an approved item earns credit, and never on the creator's own
  // purchase. A rejected submission keeps its product link (rejection only
  // changes the status), so a still-listed store receipt would otherwise
  // keep paying out; and a creator buying their own item would get 30%
  // back on every purchase, including ones paid for with credit.
  if (offer.status !== 'approved' || buyer === offer.submitter_user_id) return;
  // 30%, as whole beech bucks (docs/BEECH_BUCKS.md)
  const cents = args.creditCents ?? royaltyCentsForUnit(paidCents);
  const [royalty] = await db.query<{ id: string }>(
    `INSERT INTO creator_royalties
       (submission_id, creator_user_id, buyer_user_id, product_id, purchase_ref, store_purchase_id, sale_price_cents, credit_cents, units, created_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT DO NOTHING RETURNING id`,
    [offer.id, offer.submitter_user_id, buyer, offer.product_id, purchaseRef, storePurchaseId ?? null, paidCents, cents, units, now],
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
  );
  await db.query(
    `UPDATE item_submissions SET sales_count = sales_count + $3, total_credit_earned_cents = total_credit_earned_cents + $2 WHERE id = $1`,
    [offer.id, cents, units],
  );
}

export async function reverseCreatorCredit(db: Db, purchaseId: string, now: number) {
  return reverseRoyalty(db, 'store_purchase_id = $1', purchaseId, now);
}

/** A traded-in legacy unit (docs/BEECH_BUCKS.md): its royalty, keyed
 *  `credit:<inventory id>`, goes back in full. On an aggregated royalty
 *  this reverses whatever component remains. */
export async function reverseCreatorCreditByRef(db: Db, purchaseRef: string, now: number) {
  return reverseRoyalty(db, 'purchase_ref = $1', purchaseRef, now);
}

/**
 * Component-keyed partial reversal of an aggregated royalty (migration 57):
 * `units` traded-in units give back exactly their per-unit royalties
 * (`amountCents`, summed by the caller from each unit's stamped value).
 * Timing is unchanged from per-unit rows — each unit's royalty goes back
 * when that unit trades in, gift units included — only the record is one
 * row with reversed_units/reversed_cents counters. A component that would
 * over-reverse an existing royalty throws, rolling back the trade-in,
 * rather than silently drifting; no royalty row at all (free item, creator
 * self-purchase) is a no-op, as before.
 */
export async function reverseCreatorCreditUnits(
  db: Db, purchaseRef: string, units: number, amountCents: number, now: number,
) {
  return reverseRoyalty(db, 'purchase_ref = $1', purchaseRef, now, { units, amountCents });
}

async function reverseRoyalty(
  db: Db, where: string, key: string, now: number,
  component?: { units: number; amountCents: number },
) {
  // Lock the target row before computing any delta. The MATERIALIZED
  // locking select waits out a concurrent reversal and, under READ
  // COMMITTED, returns the newest committed row version — so a full
  // reversal's delta (units - reversed_units) is the remainder actually
  // left after an intervening partial, not a stale pre-partial snapshot,
  // and a concurrent duplicate full reversal sees refunded_at set and
  // no-ops below instead of throwing. Without the lock, the UPDATE would
  // apply to the live row while RETURNING reported the snapshot delta,
  // over-clawing the creator. (PGlite is single-connection; the concurrent
  // case is covered against real Postgres in royaltyAggregation.test.ts.)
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
  );
  if (!row) return; // no royalty for this purchase (free / self-purchase)
  if (!row.id) {
    if (row.refunded_at !== null) return; // already fully reversed: duplicate is a no-op
    throw new Error(`royalty component over-reverses ${key}`);
  }
  const royalty = {
    id: row.id, submission_id: row.submission_id!, creator_user_id: row.creator_user_id!,
    units: Number(row.rev_units), credit_cents: Number(row.rev_cents),
  };
  // Use the same submission-then-user lock order as purchase grants.
  await db.query(
    `UPDATE item_submissions SET sales_count = sales_count - $3, total_credit_earned_cents = total_credit_earned_cents - $2 WHERE id = $1`,
    [royalty.submission_id, royalty.credit_cents, royalty.units],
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
  );
}
