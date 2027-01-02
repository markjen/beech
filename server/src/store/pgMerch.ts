// Postgres merch commands (plan §3, #330 wave 5): SQL moved verbatim
// from merch.ts (checkout, Stripe paid/expired/refunded, claim/mark/
// confirm/shipped, the tick sweep). HTTP, pricing, Stripe/Printful
// calls, and event logging stay in merch.ts; only the database
// statements live here, executed on the same Db/tx the caller used.
// Each step of specs/tla/MerchOrders.tla is one statement whose WHERE
// carries its check — that shape is the claim-lease design: claim
// stamps status+claim+claimed_at, mark must present the claim, the
// sweep recovers stale claims.

import type { Db } from '../db.js';
import { PIER_SHOWN, SECTIONS_OF } from '../shore.js';
import type { MerchLineRow, MerchOrderRow, MerchStore } from './store.js';

/**
 * The merch tick's three queue queries, exported for the EXPLAIN
 * regression test (test/tickPlans.test.ts, re-exported by merch.ts).
 * Each is served by its own partial index (migration 55): the queue
 * predicate is the index predicate, so an idle tick touches only rows
 * actually in that queue.
 */
export const MERCH_TICK_RECOVER_SQL =
  `UPDATE merch_orders SET status = 'paid', claim = NULL WHERE status = 'sending' AND claimed_at < $1 RETURNING id`;
export const MERCH_TICK_UNCONFIRMED_SQL =
  `SELECT id FROM merch_orders WHERE status = 'sent' AND confirmed_at IS NULL AND sent_at < $1 LIMIT 20`;
export const MERCH_TICK_PAID_QUEUE_SQL =
  `SELECT id FROM merch_orders WHERE status = 'paid' ORDER BY paid_at LIMIT 20`;

export function pgMerch(db: Db): MerchStore {
  return {
    // Verbatim from shoreUser (merch.ts), token hashing stays caller-side.
    shoreUser: async (ctx, { tokenHash }) => {
      const [row] = await db.query<{ id: string; name: string }>(
        `SELECT u.id, u.name FROM item_submission_sessions i JOIN sessions s ON s.token_hash = i.session_hash
           JOIN users u ON u.id = s.user_id WHERE i.token_hash = $1 AND i.expires_at > $2 AND s.expires_at > $2`,
        [tokenHash, ctx.now],
        'merch.shore_user',
      );
      return row ?? null;
    },
    // Verbatim from ownBeaches (merch.ts).
    ownBeaches: (_ctx, { userId }) =>
      db.query(
        `SELECT b.id, b.name, b.code, b.location, b.sand, ${PIER_SHOWN} AS pier, ${SECTIONS_OF} AS sections, b.updated_at
           FROM beach b WHERE b.owner_id = $1 AND b.sand IS NOT NULL ORDER BY b.home DESC, b.created_at`,
        [userId],
        'merch.own_beaches',
      ),
    // Verbatim from POST /checkout's transaction (merch.ts): the order,
    // its lines, and each beach print's snapshot, read from a beach the
    // shopper still owns. A beach line that inserts nothing rolls the
    // whole order back ('beach-not-yours', the handler's 409).
    createOrder: async (ctx, a) => {
      const outcome = (o: 'beach-not-yours') => Object.assign(new Error(o), { outcome: o });
      try {
        await db.withTransaction(async (tx) => {
          await tx.query(
            `INSERT INTO merch_orders (id, status, user_id, stripe_session, subtotal_cents, shipping_cents, email, created_at)
             VALUES ($1, 'open', $2, $3, $4, $5, $6, $7)`,
            [a.id, a.userId, a.stripeSession, a.subtotalCents, a.shippingCents, a.email, ctx.now],
            'merch.checkout',
          );
          for (const l of a.lines) {
            const args = [a.id, l.product, l.label, JSON.stringify(l.choice), l.parts ? JSON.stringify(l.parts) : null, l.quantity, l.unitCents];
            if (!l.beachId) {
              await tx.query(
                `INSERT INTO merch_lines (order_id, product, label, choice, parts, quantity, unit_cents) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
                args,
                'merch.checkout_line',
              );
              continue;
            }
            const got = await tx.query(
              `INSERT INTO merch_lines (order_id, product, label, choice, parts, quantity, unit_cents, beach_id, beach_name, design, design_location, design_pier, design_sections, print_key)
               SELECT $1, $2, $3, $4, $5, $6, $7, b.id, b.name, b.sand, b.location, ${PIER_SHOWN}, ${SECTIONS_OF}, $10
                 FROM beach b WHERE b.id = $8 AND b.owner_id = $9 AND b.sand IS NOT NULL RETURNING id`,
              [...args, l.beachId, a.userId, l.printKey],
              'merch.checkout_beach',
            );
            if (!got.length) throw outcome('beach-not-yours');
          }
        });
        return 'created' as const;
      } catch (e) {
        const o = (e as { outcome?: 'beach-not-yours' }).outcome;
        if (o) return o;
        throw e;
      }
    },
    // Verbatim from markPaid (merch.ts) minus recipient shaping/logging:
    // only the handler that gets the row kicks the send.
    markPaid: async (ctx, a) => {
      const rows = await db.query<{ id: string }>(
        `UPDATE merch_orders SET status = 'paid', paid_at = $3, payment_intent = $4, total_cents = $5, tax_cents = $6,
                email = COALESCE($7, email), recipient = $8
          WHERE id = $1 AND stripe_session = $2 AND status IN ('open', 'expired') RETURNING id`,
        [a.orderId, a.stripeSession, ctx.now, a.paymentIntent, a.totalCents, a.taxCents, a.email, JSON.stringify(a.recipient)],
        'merch.paid',
      );
      return rows.length > 0;
    },
    // Verbatim from markExpired (merch.ts).
    markExpired: async (_ctx, { orderId, stripeSession }) => {
      await db.query(`UPDATE merch_orders SET status = 'expired' WHERE id = $1 AND stripe_session = $2 AND status = 'open'`, [orderId, stripeSession], 'merch.expired');
    },
    // Verbatim from markRefunded (merch.ts): before it was sent it's
    // canceled and never printed; after, it's a refund after production.
    markRefunded: async (ctx, { orderId }) => {
      const [r] = await db.query<{ status: MerchOrderRow['status'] }>(
        `UPDATE merch_orders SET status = CASE WHEN status IN ('sent', 'shipped') THEN 'refunded' ELSE 'canceled' END, refunded_at = $2
          WHERE id = $1 AND status NOT IN ('canceled', 'refunded') RETURNING status`,
        [orderId, ctx.now],
        'merch.refunded',
      );
      return r?.status ?? null;
    },
    // Verbatim from orderForPaymentIntent's lookup (merch.ts); the
    // Stripe fetch fallback stays in the handler.
    orderIdForPaymentIntent: async (_ctx, { paymentIntent }) => {
      const [r] = await db.query<{ id: string }>('SELECT id FROM merch_orders WHERE payment_intent = $1', [paymentIntent], 'merch.by_intent');
      return r?.id ?? null;
    },
    // Verbatim from GET /orders/:id (merch.ts): order row, then lines.
    order: async (_ctx, { orderId }) => {
      const [o] = await db.query<MerchOrderRow>('SELECT * FROM merch_orders WHERE id = $1', [orderId], 'merch.order');
      if (!o) return null;
      const lines = await db.query<MerchLineRow>('SELECT * FROM merch_lines WHERE order_id = $1 ORDER BY id', [orderId], 'merch.order_lines');
      return { order: o, lines };
    },
    // Verbatim from GET /print/:key (merch.ts).
    printDesign: async (_ctx, { printKey }) => {
      const [l] = await db.query<{ product: string; design: unknown; design_location: string | null; design_pier: boolean | null; design_sections: string | null }>(
        'SELECT product, design, design_location, design_pier, design_sections FROM merch_lines WHERE print_key = $1 AND design IS NOT NULL',
        [printKey],
        'merch.print',
      );
      return l ?? null;
    },
    // Verbatim from send's Claim (merch.ts): paid -> sending stamping
    // the claim lease; the handler mints the token and runs the
    // external Printful draft between claim and mark.
    claimForSend: async (ctx, { orderId, claimToken }) => {
      const [o] = await db.query<MerchOrderRow>(
        `UPDATE merch_orders SET status = 'sending', claim = $2, claimed_at = $3 WHERE id = $1 AND status = 'paid' RETURNING *`,
        [orderId, claimToken, ctx.now],
        'merch.claim',
      );
      return o ?? null;
    },
    // Verbatim from send's lines read (merch.ts).
    orderLines: (_ctx, { orderId }) =>
      db.query<MerchLineRow>('SELECT * FROM merch_lines WHERE order_id = $1 ORDER BY id', [orderId], 'merch.send_lines'),
    // Verbatim from send's Mark (merch.ts): only while this claim
    // still holds (a refund or the sweep may have taken it).
    markSent: async (ctx, { orderId, claimToken, printfulId }) => {
      const marked = await db.query(
        `UPDATE merch_orders SET status = 'sent', sent_at = $3, printful_id = $4 WHERE id = $1 AND status = 'sending' AND claim = $2 RETURNING id`,
        [orderId, claimToken, ctx.now, printfulId],
        'merch.mark',
      );
      return marked.length > 0;
    },
    // Verbatim from confirm's stamp (merch.ts).
    markConfirmed: async (ctx, { orderId }) => {
      await db.query(`UPDATE merch_orders SET confirmed_at = $2 WHERE id = $1 AND status IN ('sent', 'shipped')`, [orderId, ctx.now], 'merch.confirmed');
    },
    // Verbatim from the Printful shipped webhook (merch.ts).
    markShipped: async (ctx, { orderId, tracking }) => {
      await db.query(
        `UPDATE merch_orders SET status = 'shipped', shipped_at = $2, tracking = $3 WHERE id = $1 AND status = 'sent'`,
        [orderId, ctx.now, JSON.stringify(tracking)],
        'merch.shipped',
      );
    },
    // Tick Recover (merch.ts tick step 1).
    recoverStaleClaims: async (_ctx, { staleBefore }) => {
      const rows = await db.query<{ id: string }>(MERCH_TICK_RECOVER_SQL, [staleBefore], 'merch.recover');
      return rows.map((r) => r.id);
    },
    // Tick unconfirmed candidates (merch.ts tick step 2).
    unconfirmedSends: async (_ctx, { staleBefore }) => {
      const rows = await db.query<{ id: string }>(MERCH_TICK_UNCONFIRMED_SQL, [staleBefore], 'merch.unconfirmed');
      return rows.map((r) => r.id);
    },
    // Tick paid queue (merch.ts tick step 3).
    paidQueue: async () => {
      const rows = await db.query<{ id: string }>(MERCH_TICK_PAID_QUEUE_SQL, [], 'merch.paid_queue');
      return rows.map((r) => r.id);
    },
  };
}
