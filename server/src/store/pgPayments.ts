// Postgres payments/webhooks commands (plan §3/§5.2, #330 wave 5): SQL
// moved verbatim from app.ts (store purchase settle, web-order
// grant/cancel/create/lookup, Steam order lifecycle, promo claim/preview,
// gift-card state/redeem), store.ts (refund tombstone + revoke effects)
// and bucksDb.ts (pack grant / refund components). Provider verification
// and provider calls stay with the callers, outside every transaction;
// only the database statements live here, on the same Db/tx the caller
// used. bucksDb/store.ts keep delegating exports so existing callers
// (Steam refund sync, admin refunds) stay on the one copy.
//
// Refund obligations (migration 60): revoke records one marker per
// (store, transaction, beneficiary, component, source) in the same tx as
// the clawback it guards, and only claws back components whose marker
// was newly inserted — pack and promo bonus owed to the same buyer are
// separate components, so neither suppresses the other (plan §5.2).

import type { Db } from '../db.js';
import { BUCK } from '../bucks.js';
import { promoBlockedFor, promoBonusCents, type Promo } from '../giftCards.js';
import { bucksIn, storeProductById, type Product } from '../products.js';
import { awardCheckoutCreatorCredit, awardCreatorCredit, creatorOffer, nativeSalePrice } from '../creatorCredit.js';
import { pgClawBack, pgCredit, reverseCreatorCredit } from './pgEconomy.js';
import type { BeechStore, CommandContext, SteamOrder, WebOrder } from './store.js';

type StoreFactory = (tx: Db) => BeechStore;

/** What a recorded real-money purchase grants (verbatim from
    bucksDb.grantPurchase): pack bucks to the balance; an old offer's
    things to the bag. Same tx that recorded the purchase row. */
export async function pgGrantPurchase(db: Db, args: { userId: string; purchaseId: string; product: Product; now: number }): Promise<void> {
  const { userId, purchaseId, product, now } = args;
  const bucks = bucksIn(product);
  if (bucks > 0) await pgCredit(db, userId, bucks * BUCK, 'pack', `purchase:${purchaseId}`, now);
  const things = product.grants.filter((g) => g.item !== 'bucks');
  if (!things.length) return;
  await db.query(
    `INSERT INTO inventory (user_id, item_id, quantity, source, acquired_at, purchase_id)
     SELECT $1, g.item, g.qty, 'shop', $2, $3 FROM unnest($4::text[], $5::int[]) AS g(item, qty)`,
    [userId, now, purchaseId, things.map((g) => g.item), things.map((g) => g.quantity)],
    'money.settleStorePurchase',
  );
}

export interface RefundComponent {
  beneficiaryId: string;
  component: 'pack' | 'trade_in' | 'promo_bonus';
  sourceRef: string;
  cents: number;
  kind: string;
}

/** The clawback components a refund owes (verbatim queries from
    bucksDb.revokeGrant): pack bucks to the buyer, traded-in things'
    bucks per beneficiary, promo bonus per use. */
export async function pgRefundComponents(
  db: Db,
  args: { purchaseId: string; userId: string; product: Product | undefined },
): Promise<RefundComponent[]> {
  const { purchaseId, userId, product } = args;
  const out: RefundComponent[] = [];
  const bucks = product ? bucksIn(product) : 0;
  if (bucks > 0) {
    out.push({ beneficiaryId: userId, component: 'pack', sourceRef: `purchase:${purchaseId}`, cents: bucks * BUCK, kind: 'pack_refund' });
  }
  const traded = await db.query<{ user_id: string; cents: string }>(
    `SELECT t.user_id, SUM(t.value_cents) AS cents FROM trade_ins t JOIN inventory i ON i.id = t.inventory_id
      WHERE i.purchase_id = $1 GROUP BY t.user_id ORDER BY t.user_id`,
    [purchaseId],
    'money.revokePurchase',
  );
  for (const t of traded) {
    out.push({ beneficiaryId: t.user_id, component: 'trade_in', sourceRef: `purchase:${purchaseId}`, cents: Number(t.cents), kind: 'trade_in_refund' });
  }
  const bonus = await db.query<{ id: string; user_id: string; bonus_cents: number }>(
    'SELECT id, user_id, bonus_cents FROM promo_uses WHERE purchase_id = $1 AND bonus_cents IS NOT NULL ORDER BY id',
    [purchaseId],
    'money.revokePurchase',
  );
  for (const b of bonus) {
    // Key by promo use, not purchase: two bonus rows for the same
    // beneficiary+purchase must not share one obligation marker.
    out.push({ beneficiaryId: b.user_id, component: 'promo_bonus', sourceRef: `promo_use:${b.id}`, cents: Number(b.bonus_cents), kind: 'promo_bonus_refund' });
  }
  return out;
}

/** Claw back each component exactly once: the obligation marker insert
    is the claim; a component whose marker already exists is skipped. */
async function clawBackComponents(
  tx: Db,
  store: string,
  transactionId: string,
  purchaseId: string,
  components: RefundComponent[],
  now: number,
): Promise<void> {
  for (const c of components) {
    const inserted = await tx.query(
      `INSERT INTO refund_obligations (store, transaction_id, beneficiary_id, component, source_ref, cents, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT DO NOTHING RETURNING component`,
      [store, transactionId, c.beneficiaryId, c.component, c.sourceRef, c.cents, now],
      'money.revokePurchase',
    );
    if (inserted.length) await pgClawBack(tx, c.beneficiaryId, c.cents, c.kind, `purchase:${purchaseId}`, now);
  }
}

/** Revoke effects for a marked purchase (verbatim from
    store.revokePurchaseEffects + bucksDb.revokeGrant, component-keyed). */
async function revokeEffects(
  tx: Db,
  store: string,
  transactionId: string,
  purchase: { id: string; user_id: string; product_id: string },
  now: number,
): Promise<void> {
  await tx.query('UPDATE inventory SET expires_at = $2 WHERE purchase_id = $1', [purchase.id, now], 'money.revokePurchase');
  await reverseCreatorCredit(tx, purchase.id, now);
  const components = await pgRefundComponents(tx, {
    purchaseId: purchase.id,
    userId: purchase.user_id,
    product: storeProductById(purchase.product_id),
  });
  await clawBackComponents(tx, store, transactionId, purchase.id, components, now);
}

/** One store transaction at a time (verbatim from
    store.lockStoreTransaction): recording a purchase and its refund
    notification both take this lock (specs/tla/ShopOrders.tla). */
export async function pgLockStoreTransaction(tx: Db, store: string, transactionId: string): Promise<void> {
  await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`store:${store}:${transactionId}`], 'money.settleStorePurchase');
}

export async function pgStoreRefunded(tx: Db, store: string, transactionId: string): Promise<boolean> {
  return (await tx.query('SELECT 1 FROM store_refunds WHERE store = $1 AND transaction_id = $2', [store, transactionId], 'money.settleStorePurchase')).length > 0;
}

/** money.revokePurchase; also store.revokeStorePurchase's delegate.
    Joins an ambient transaction when db is one (Steam sync, web-order
    cancel), as before. */
export async function pgRevokePurchase(
  db: Db,
  store: string,
  transactionId: string,
  now: number,
): Promise<'revoked' | 'already' | 'unknown'> {
  return db.withTransaction(async (tx) => {
    await pgLockStoreTransaction(tx, store, transactionId);
    await tx.query(
      'INSERT INTO store_refunds (store, transaction_id, refunded_at) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING',
      [store, transactionId, now],
      'money.revokePurchase',
    );
    const [purchase] = await tx.query<{ id: string; user_id: string; product_id: string }>(
      `UPDATE purchases SET refunded_at = $3 WHERE store = $1 AND transaction_id = $2 AND refunded_at IS NULL RETURNING id, user_id, product_id`,
      [store, transactionId, now],
      'money.revokePurchase',
    );
    if (!purchase) {
      const known = await tx.query('SELECT 1 FROM purchases WHERE store = $1 AND transaction_id = $2', [store, transactionId], 'money.revokePurchase');
      return known.length ? ('already' as const) : ('unknown' as const);
    }
    await revokeEffects(tx, store, transactionId, purchase, now);
    return 'revoked' as const;
  });
}

/** Admin refund by internal purchases.id (verbatim from
    store.revokePurchaseById); run inside a transaction. */
export async function pgRevokePurchaseById(
  tx: Db,
  purchaseId: string,
  now: number,
): Promise<{ id: string; user_id: string; store: string; transaction_id: string; product_id: string } | null> {
  const [purchase] = await tx.query<{ id: string; user_id: string; store: string; transaction_id: string; product_id: string }>(
    `UPDATE purchases SET refunded_at = $2 WHERE id = $1 AND refunded_at IS NULL
     RETURNING id, user_id, store, transaction_id, product_id`,
    [purchaseId, now],
    'money.revokePurchase',
  );
  if (!purchase) return null;
  if (purchase.store === 'xsolla' || purchase.store === 'stripe') {
    await tx.query(`UPDATE web_orders SET status = 'refunded' WHERE provider_order_id = $1 AND status = 'paid'`, [purchase.transaction_id], 'money.revokePurchase');
  } else if (purchase.store === 'steam') {
    await tx.query(`UPDATE steam_orders SET status = 'refunded' WHERE trans_id = $1 AND status = 'paid'`, [purchase.transaction_id], 'money.revokePurchase');
  }
  await revokeEffects(tx, purchase.store, purchase.transaction_id, purchase, now);
  return purchase;
}

// ---------------------------------------------------------------- promo

async function loadPromo(conn: Db, code: string, lock = false): Promise<Promo | null> {
  const rows = await conn.query<{
    code: string; kind: string; value: number; applies_to: string | null;
    max_uses: number | null; uses: number; active: boolean; expires_at: string | null;
  }>(`SELECT code, kind, value, applies_to, max_uses, uses, active, expires_at FROM promo_codes WHERE code = $1${lock ? ' FOR UPDATE' : ''}`, [code], 'money.claimPromo');
  const r = rows[0];
  if (!r) return null;
  return {
    code: r.code,
    kind: r.kind as 'bucks' | 'percent',
    value: Number(r.value),
    appliesTo: r.applies_to,
    maxUses: r.max_uses === null ? null : Number(r.max_uses),
    uses: Number(r.uses),
    active: r.active,
    expiresAt: r.expires_at === null ? null : Number(r.expires_at),
  };
}

/** money.claimPromo on an existing tx (web-order settlement composes
    it); verbatim from app.ts claimPromo. */
export async function pgClaimPromoTx(
  tx: Db,
  me: string,
  code: string,
  pack: { productId: string; purchaseId: string; packBucks: number } | null,
  now: number,
): Promise<{ bonusCents: number } | { status: 404 | 409; error: string }> {
  const promo = await loadPromo(tx, code, true);
  if (!promo) return { status: 404, error: "that code isn't valid" };
  const why = promoBlockedFor(promo, pack ? pack.productId : null, now);
  if (why) return { status: 409, error: why };
  const used = await tx.query('SELECT 1 FROM promo_uses WHERE code = $1 AND user_id = $2 AND bonus_cents IS NOT NULL', [code, me], 'money.claimPromo');
  if (used.length) return { status: 409, error: 'you’ve already used that code' };
  const bonus = promoBonusCents(promo, pack ? pack.packBucks : 0);
  if (bonus <= 0) return { status: 409, error: 'that code has nothing to give here' };
  await tx.query(
    `INSERT INTO promo_uses (code, user_id, product_id, discount_cents, bonus_cents, purchase_id, created_at) VALUES ($1, $2, $3, 0, $4, $5, $6)`,
    [code, me, pack?.productId ?? null, bonus, pack?.purchaseId ?? null, now],
    'money.claimPromo',
  );
  await tx.query('UPDATE promo_codes SET uses = uses + 1 WHERE code = $1', [code], 'money.claimPromo');
  await pgCredit(tx, me, bonus, 'promo_bonus', `promo:${code}`, now);
  return { bonusCents: bonus };
}

// ---------------------------------------------------------------- orders

interface WebOrderRow {
  id: string; user_id: string; product_id: string; amount_cents: number;
  creator_submission_id: string | null; provider: string;
  provider_order_id: string | null; sandbox: boolean; status: string;
  created_at: string | number; paid_at: string | number | null; promo_code: string | null;
}

const toWebOrder = (r: WebOrderRow): WebOrder => ({
  id: r.id,
  userId: r.user_id,
  productId: r.product_id,
  amountCents: Number(r.amount_cents),
  creatorSubmissionId: r.creator_submission_id,
  provider: r.provider,
  providerOrderId: r.provider_order_id,
  sandbox: r.sandbox,
  status: r.status,
  createdAt: Number(r.created_at),
  paidAt: r.paid_at === null ? null : Number(r.paid_at),
  promoCode: r.promo_code,
});

export function pgPayments(db: Db, storeFactory: StoreFactory): Partial<BeechStore['money']> {
  return {
    // Verbatim from POST /store/purchase's transaction (app.ts).
    settleStorePurchase: async (ctx, a) => {
      const product = storeProductById(a.productId)!;
      const now = ctx.now;
      return db.withTransaction(async (tx) => {
        await pgLockStoreTransaction(tx, a.store, a.transactionId);
        // Merge fence (§5.1): a webhook settling onto a frozen account
        // fails retryably (provider redelivers) rather than granting
        // onto an account being folded away. A buyer already absorbed
        // (row gone, merge committed) redirects to the survivor via
        // account_merges — following the chain if the survivor was
        // itself absorbed — instead of FK-failing every redelivery.
        let buyerId = a.userId;
        for (let hop = 0; ; hop++) {
          const buyer = await tx.query<{ merge_state: string | null }>(
            'SELECT merge_state FROM users WHERE id = $1 FOR NO KEY UPDATE', [buyerId], 'money.settleStorePurchase',
          );
          if (buyer[0]) {
            if (buyer[0].merge_state != null) throw new Error('account merge in progress');
            break;
          }
          const redirect = hop < 10
            ? await tx.query<{ survivor_id: string }>(
                `SELECT survivor_id FROM account_merges
                  WHERE absorbed_id = $1 AND state = 'done'
                  ORDER BY completed_at DESC NULLS LAST, created_at DESC LIMIT 1`,
                [buyerId],
                'money.settleStorePurchase',
              )
            : [];
          if (!redirect[0]) throw new Error('account no longer exists');
          buyerId = redirect[0].survivor_id;
        }
        const known = await tx.query<{ user_id: string }>(
          'SELECT user_id FROM purchases WHERE store = $1 AND transaction_id = $2',
          [a.store, a.transactionId],
          'money.settleStorePurchase',
        );
        if (!known.length && (await pgStoreRefunded(tx, a.store, a.transactionId))) {
          return { status: 'refunded' as const, purchaseId: null, ownerId: null };
        }
        const granted = await tx.query<{ purchase_id: string }>(
          `INSERT INTO purchases (user_id, store, transaction_id, product_id, environment, purchased_at, granted_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT (store, transaction_id) DO NOTHING
           RETURNING id AS purchase_id`,
          [buyerId, a.store, a.transactionId, product.id, a.environment, a.purchasedAt, now],
          'money.settleStorePurchase',
        );
        if (!granted.length) {
          return { status: 'already' as const, purchaseId: null, ownerId: known[0]?.user_id ?? null };
        }
        await pgGrantPurchase(tx, { userId: buyerId, purchaseId: granted[0].purchase_id, product, now });
        if (a.awardCreator) {
          const offer = await creatorOffer(storeFactory(tx), now, product, true);
          if (offer) {
            const purchaseId = granted[0].purchase_id;
            await awardCreatorCredit(tx, {
              offer, buyer: buyerId, purchaseRef: `store:${purchaseId}`, storePurchaseId: purchaseId,
              paidCents: await nativeSalePrice(storeFactory(tx), now, offer.id, a.purchasedAt), now,
            });
          }
        }
        return { status: 'granted' as const, purchaseId: granted[0].purchase_id, ownerId: buyerId };
      });
    },
    // Verbatim from grantWebOrder (app.ts).
    settleWebOrder: async (ctx, a) => {
      const now = ctx.now;
      let promoResult: string | null = null;
      const granted = await db.withTransaction(async (tx) => {
        // Merge fence (§5.1), as settleStorePurchase: lock the buyer
        // BEFORE the order — the merge freeze locks users, then updates
        // web_orders, so order-then-buyer would deadlock against it.
        // The unlocked peek only learns who the buyer is; status and
        // owner are re-checked under both locks. A frozen or vanished
        // buyer (absorbed: the merge moved the order to the survivor)
        // or an owner change under us throws retryably, so the
        // provider redelivers and the grant lands on the survivor.
        const [peek] = await tx.query<{ user_id: string; status: string }>(
          'SELECT user_id, status FROM web_orders WHERE id = $1', [a.orderId], 'money.settleWebOrder',
        );
        if (!peek || peek.status !== 'created') return [];
        const buyer = await tx.query<{ merge_state: string | null }>(
          'SELECT merge_state FROM users WHERE id = $1 FOR NO KEY UPDATE', [peek.user_id], 'money.settleWebOrder',
        );
        if (!buyer[0] || buyer[0].merge_state != null) throw new Error('account merge in progress');
        const [order] = await tx.query<WebOrderRow>('SELECT * FROM web_orders WHERE id = $1 FOR NO KEY UPDATE', [a.orderId], 'money.settleWebOrder');
        if (!order || order.status !== 'created') return [];
        if (order.user_id !== peek.user_id) throw new Error('account merge in progress');
        const o = toWebOrder(order);
        const product = storeProductById(o.productId)!;
        if (o.promoCode) await tx.query('SELECT 1 FROM promo_codes WHERE code = $1 FOR UPDATE', [o.promoCode], 'money.settleWebOrder');
        const rows = await tx.query<{ purchase_id: string }>(
          `WITH p AS (
             INSERT INTO purchases (user_id, store, transaction_id, product_id, environment, purchased_at, granted_at)
             VALUES ($1, $2, $3, $4, $5, $6, $6)
             ON CONFLICT (store, transaction_id) DO NOTHING
             RETURNING id, user_id
           ), o AS (
             UPDATE web_orders SET status = 'paid', paid_at = $6 WHERE id = $7 AND status = 'created' AND EXISTS (SELECT 1 FROM p)
             RETURNING id
           )
           SELECT p.id AS purchase_id FROM p`,
          [o.userId, a.provider, a.providerOrderId, product.id, a.testPayment ? 'Sandbox' : 'Production', now, o.id],
          'money.settleWebOrder',
        );
        if (rows.length) await pgGrantPurchase(tx, { userId: o.userId, purchaseId: rows[0].purchase_id, product, now });
        if (rows.length && o.promoCode) {
          const got = await pgClaimPromoTx(tx, o.userId, o.promoCode, { productId: product.id, purchaseId: rows[0].purchase_id, packBucks: bucksIn(product) }, now);
          promoResult = 'bonusCents' in got ? `bonus:${got.bonusCents}` : `no_bonus:${got.error}`;
        }
        if (rows.length && o.creatorSubmissionId && !a.testPayment && !o.sandbox) {
          await awardCheckoutCreatorCredit(storeFactory(tx), tx, {
            submissionId: o.creatorSubmissionId, product, buyer: o.userId, storePurchaseId: rows[0].purchase_id,
            paidCents: o.amountCents, now,
          });
        }
        return rows;
      });
      return { status: granted.length ? ('granted' as const) : ('already' as const), promo: promoResult };
    },
    // Verbatim from cancelWebOrder (app.ts).
    cancelWebOrder: async (ctx, a) => {
      await db.withTransaction(async (tx) => {
        const [order] = await tx.query<WebOrderRow>(
          `UPDATE web_orders SET status = CASE WHEN status = 'paid' THEN 'refunded' ELSE 'canceled' END
            WHERE id = $1 AND status IN ('created', 'paid') RETURNING *`,
          [a.orderId],
          'money.cancelWebOrder',
        );
        if (order?.provider_order_id) {
          await pgRevokePurchase(tx, order.provider, order.provider_order_id, ctx.now);
        }
      });
    },
    revokePurchase: (ctx, a) => pgRevokePurchase(db, a.store, a.transactionId, ctx.now),
    createWebOrder: async (ctx, a) => {
      await db.query(
        `INSERT INTO web_orders (id, user_id, product_id, amount_cents, sandbox, created_at, creator_submission_id, promo_code, provider)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [a.id, a.userId, a.productId, a.amountCents, a.sandbox, ctx.now, a.creatorSubmissionId, a.promoCode, a.provider],
        'money.createWebOrder',
      );
    },
    attachWebOrderProvider: async (_ctx, a) => {
      await db.query('UPDATE web_orders SET provider_order_id = $2 WHERE id = $1', [a.orderId, a.providerOrderId], 'money.attachWebOrderProvider');
    },
    dropWebOrder: async (_ctx, a) => {
      await db.query('DELETE FROM web_orders WHERE id = $1', [a.orderId], 'money.dropWebOrder');
    },
    webOrder: async (_ctx, a) => {
      const rows = a.userId
        ? await db.query<WebOrderRow>('SELECT * FROM web_orders WHERE id = $1 AND user_id = $2', [a.orderId, a.userId], 'money.webOrder')
        : await db.query<WebOrderRow>('SELECT * FROM web_orders WHERE id = $1', [a.orderId], 'money.webOrder');
      return rows[0] ? toWebOrder(rows[0]) : null;
    },
    findWebOrder: async (_ctx, a) => {
      if (a.providerOrderId) {
        const r = await db.query<WebOrderRow>('SELECT * FROM web_orders WHERE provider_order_id = $1', [a.providerOrderId], 'money.findWebOrder');
        if (r[0]) return toWebOrder(r[0]);
      }
      if (a.orderId) {
        const r = await db.query<WebOrderRow>('SELECT * FROM web_orders WHERE id = $1', [a.orderId], 'money.findWebOrder');
        if (r[0]) return toWebOrder(r[0]);
      }
      return null;
    },
    createSteamOrder: async (ctx, a) => {
      const inserted = await db.query<{ order_id: string }>(
        `INSERT INTO steam_orders (user_id, steam_id, product_id, amount_cents, sandbox, created_at, creator_submission_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING order_id::text AS order_id`,
        [a.userId, a.steamId, a.productId, a.amountCents, a.sandbox, ctx.now, a.creatorSubmissionId],
        'money.createSteamOrder',
      );
      return { orderId: inserted[0]!.order_id };
    },
    attachSteamOrderTrans: async (_ctx, a) => {
      await db.query('UPDATE steam_orders SET trans_id = $2 WHERE order_id = $1', [a.orderId, a.transId], 'money.attachSteamOrderTrans');
    },
    dropSteamOrder: async (_ctx, a) => {
      await db.query('DELETE FROM steam_orders WHERE order_id = $1', [a.orderId], 'money.dropSteamOrder');
    },
    steamOrder: async (_ctx, a) => {
      const rows = await db.query<{ product_id: string; amount_cents: number; creator_submission_id: string | null; sandbox: boolean; status: string }>(
        'SELECT product_id, amount_cents, creator_submission_id, sandbox, status FROM steam_orders WHERE order_id = $1 AND user_id = $2',
        [a.orderId, a.userId],
        'money.steamOrder',
      );
      const o = rows[0];
      if (!o) return null;
      const out: SteamOrder = {
        orderId: a.orderId, userId: a.userId, productId: o.product_id,
        amountCents: Number(o.amount_cents), creatorSubmissionId: o.creator_submission_id,
        sandbox: o.sandbox, status: o.status,
      };
      return out;
    },
    // Verbatim from POST /store/steam/finalize's transaction (app.ts);
    // the handler's pre-checks and FinalizeTxn call stay outside.
    settleSteamOrder: async (ctx, a) => {
      const now = ctx.now;
      return db.withTransaction(async (tx) => {
        // Merge fence (§5.1), as settleWebOrder: peek unlocked, lock
        // the buyer before the order (the merge locks users, then
        // updates steam_orders), recheck under both locks. A frozen or
        // just-absorbed buyer throws retryably; the client finalizes
        // again as the survivor, whose order this now is.
        const [peek] = await tx.query<{ status: string }>(
          'SELECT status FROM steam_orders WHERE order_id = $1 AND user_id = $2',
          [a.orderId, a.userId],
          'money.settleSteamOrder',
        );
        if (!peek) return { status: 'closed' as const };
        if (peek.status === 'paid') return { status: 'already' as const };
        if (peek.status !== 'created' && peek.status !== 'canceled') return { status: 'closed' as const };
        const buyer = await tx.query<{ merge_state: string | null }>(
          'SELECT merge_state FROM users WHERE id = $1 FOR NO KEY UPDATE', [a.userId], 'money.settleSteamOrder',
        );
        if (!buyer[0] || buyer[0].merge_state != null) throw new Error('account merge in progress');
        const [order] = await tx.query<{ status: string; product_id: string; amount_cents: number; creator_submission_id: string | null; sandbox: boolean }>(
          'SELECT status, product_id, amount_cents, creator_submission_id, sandbox FROM steam_orders WHERE order_id = $1 AND user_id = $2 FOR NO KEY UPDATE',
          [a.orderId, a.userId],
          'money.settleSteamOrder',
        );
        if (!order) throw new Error('account merge in progress');
        if (order.status === 'paid') return { status: 'already' as const };
        if (order.status !== 'created' && order.status !== 'canceled') return { status: 'closed' as const };
        const product = storeProductById(order.product_id)!;
        const rows = await tx.query<{ purchase_id: string }>(
          `WITH p AS (
             INSERT INTO purchases (user_id, store, transaction_id, product_id, environment, purchased_at, granted_at)
             VALUES ($1, 'steam', $2, $3, $4, $5, $5)
             ON CONFLICT (store, transaction_id) DO NOTHING
             RETURNING id, user_id
           ), o AS (
             UPDATE steam_orders SET status = 'paid', trans_id = $2, paid_at = $5
              WHERE order_id = $6 AND status IN ('created', 'canceled') AND EXISTS (SELECT 1 FROM p)
             RETURNING order_id
           )
           SELECT p.id AS purchase_id FROM p`,
          [a.userId, a.transId, product.id, order.sandbox ? 'Sandbox' : 'Production', now, a.orderId],
          'money.settleSteamOrder',
        );
        if (rows.length) await pgGrantPurchase(tx, { userId: a.userId, purchaseId: rows[0].purchase_id, product, now });
        if (rows.length && order.creator_submission_id && !order.sandbox) {
          await awardCheckoutCreatorCredit(storeFactory(tx), tx, {
            submissionId: order.creator_submission_id, product, buyer: a.userId, storePurchaseId: rows[0].purchase_id,
            paidCents: Number(order.amount_cents), now,
          });
        }
        return { status: rows.length ? ('granted' as const) : ('already' as const) };
      });
    },
    cancelSteamOrder: async (_ctx, a) => {
      await db.query(
        "UPDATE steam_orders SET status = 'canceled' WHERE order_id = $1 AND user_id = $2 AND status = 'created'",
        [a.orderId, a.userId],
        'money.cancelSteamOrder',
      );
    },
    markSteamOrderRefunded: async (_ctx, a) => {
      const rows = await db.query<{ id: string }>(
        `UPDATE steam_orders SET status = 'refunded'
          WHERE trans_id = $1 AND status IN ('created', 'paid', 'canceled')
         RETURNING order_id::text AS id`,
        [a.transId],
        'money.markSteamOrderRefunded',
      );
      return rows.length;
    },
    claimPromo: (ctx, a) => db.withTransaction((tx) => pgClaimPromoTx(tx, a.userId, a.code, a.pack, ctx.now)),
    // Verbatim from promoPreview (app.ts), outcomes as results.
    promoPreview: async (ctx, a) => {
      const promo = await loadPromo(db, a.code);
      if (!promo) return { status: 404 as const, error: "that code isn't valid" };
      const why = promoBlockedFor(promo, a.productId, ctx.now);
      if (why) return { status: 400 as const, error: why };
      if ((await db.query('SELECT 1 FROM promo_uses WHERE code = $1 AND user_id = $2 AND bonus_cents IS NOT NULL', [a.code, a.userId], 'money.promoPreview')).length) {
        return { status: 400 as const, error: 'you’ve already used that code' };
      }
      return { bonusCents: promoBonusCents(promo, a.packBucks) };
    },
    giftCardState: async (_ctx, a) => {
      const rows = await db.query<{ status: string; expires_at: string | null }>(
        'SELECT status, expires_at FROM gift_cards WHERE code_hash = $1',
        [a.codeHash],
        'money.giftCardState',
      );
      return rows[0] ? { status: rows[0].status, expiresAt: rows[0].expires_at === null ? null : Number(rows[0].expires_at) } : null;
    },
    // Verbatim claim tx from redeemGiftCard (app.ts).
    redeemGiftCard: async (ctx, a) => {
      const now = ctx.now;
      const result = await db.withTransaction(async (tx) => {
        const [claimed] = await tx.query<{ id: string; amount_cents: number }>(
          `UPDATE gift_cards SET status = 'redeemed', redeemed_by = $2, redeemed_at = $3
            WHERE code_hash = $1 AND status = 'active' AND (expires_at IS NULL OR expires_at > $3)
            RETURNING id, amount_cents`,
          [a.codeHash, a.userId, now],
          'money.redeemGiftCard',
        );
        if (!claimed) return null;
        const cents = Math.ceil(Number(claimed.amount_cents) / BUCK) * BUCK;
        await pgCredit(tx, a.userId, cents, 'gift_card', String(claimed.id), now);
        const [u] = await tx.query<{ credit_cents: number }>('SELECT credit_cents FROM users WHERE id = $1', [a.userId], 'money.redeemGiftCard');
        return { creditedCents: cents, creditCents: Number(u?.credit_cents ?? 0) };
      });
      if (result) return result;
      const state = await thisGiftState(db, a.codeHash);
      if (!state) return 'invalid' as const;
      if (state.status === 'redeemed') return 'spent' as const;
      if (state.status !== 'active') return 'disabled' as const;
      if (state.expiresAt !== null && state.expiresAt <= now) return 'expired' as const;
      return 'just-used' as const;
    },
    issueGiftCard: async (ctx, a) => {
      try {
        await db.query(
          'INSERT INTO gift_cards (id, code_hash, amount_cents, status, issued_at, expires_at, note) VALUES ($1, $2, $3, $4, $5, $6, $7)',
          [a.id, a.codeHash, a.amountCents, 'active', ctx.now, a.expiresAt, a.note],
          'money.issueGiftCard',
        );
        return 'issued' as const;
      } catch (e) {
        if ((e as { code?: string }).code === '23505') return 'hash-collision' as const;
        throw e;
      }
    },
  };
}

async function thisGiftState(db: Db, codeHash: string): Promise<{ status: string; expiresAt: number | null } | null> {
  const rows = await db.query<{ status: string; expires_at: string | null }>(
    'SELECT status, expires_at FROM gift_cards WHERE code_hash = $1',
    [codeHash],
    'money.giftCardState',
  );
  return rows[0] ? { status: rows[0].status, expiresAt: rows[0].expires_at === null ? null : Number(rows[0].expires_at) } : null;
}

export type { CommandContext };
