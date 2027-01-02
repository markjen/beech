// Beech bucks in the database (docs/BEECH_BUCKS.md, specs/tla/SandBucks.tla).
// The balance is users.credit_cents (10 cents a buck); what a clawback can't
// take becomes debt (users.creator_credit_debt_cents), paid off by the next
// bucks in. Every movement is logged in credit_ledger.

import type { Db } from './db.js';
import type { Product } from './products.js';
import { pgClawBack, pgCredit } from './store/pgEconomy.js';
import { pgGrantPurchase, pgRefundComponents } from './store/pgPayments.js';

/**
 * Bucks in (CreditIn): pay off debt first, credit the rest, log it. The
 * player's row is locked for the statement. Returns the cents credited.
 * SQL lives in store/pgEconomy.ts (money.credit, #330 wave 3); this
 * delegate keeps existing callers on the one copy.
 */
export async function creditBalance(db: Db, user: string, cents: number, kind: string, ref: string, now: number): Promise<number> {
  return pgCredit(db, user, cents, kind, ref, now);
}

/** Bucks back out (ClawBack): take what's there, the rest becomes debt. */
export async function clawBack(db: Db, user: string, cents: number, kind: string, ref: string, now: number): Promise<void> {
  return pgClawBack(db, user, cents, kind, ref, now);
}

/**
 * What a recorded real-money purchase grants (BuyPack): a pack's beech bucks
 * to the balance; an old app version's offer, its things to the bag (at their
 * list value for a later trade-in). Run in the same transaction that recorded
 * the purchase row.
 */
export async function grantPurchase(db: Db, args: { userId: string; purchaseId: string; product: Product; now: number }): Promise<void> {
  return pgGrantPurchase(db, args);
}

/**
 * A refund of a recorded purchase (RefundPack): a pack's bucks come back out
 * (debt for what was spent); an old offer's things expire, and the bucks of
 * any that were traded in (by the buyer, or by whoever they were gifted to)
 * come back out too. Any promo bonus on top of the pack comes back out too.
 */
export async function revokeGrant(db: Db, args: { purchaseId: string; userId: string; product: Product | undefined; now: number }): Promise<void> {
  // Component-keyed obligations + exactly-once markers live in
  // store/pgPayments.ts (money.revokePurchase, #330 wave 5); this
  // delegate is the un-keyed form for callers without a store
  // transaction id — components claw back in the same order as before.
  const components = await pgRefundComponents(db, args);
  for (const c of components) await clawBack(db, c.beneficiaryId, c.cents, c.kind, `purchase:${args.purchaseId}`, args.now);
}
