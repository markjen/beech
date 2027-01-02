// The merch store's orders (docs/MERCH_STORE.md), built from
// specs/tla/MerchOrders.tla. Mounted on the game API at /merch; the store
// site (store.beech.games, merchSite.ts) forwards its /api/* here.
//
// Each step of the model is one SQL statement whose WHERE carries its check:
//   Checkout   one transaction: the order and its lines, each beach print
//              snapshotted from a beach the shopper owns (the Stripe session
//              is made first, keyed by the order id)
//   Completed  UPDATE ... SET status='paid' WHERE status IN ('open','expired')
//              RETURNING: only the handler that gets the row kicks the send
//   Expired    UPDATE ... SET status='expired' WHERE status='open'
//   Refunded   UPDATE ... WHERE status IN (everything but canceled/refunded):
//              before sent → canceled, after → refunded
//   Claim      UPDATE ... SET status='sending', claim WHERE status='paid'
//   Draft      Printful POST /orders (keyed by external_id), print files from
//              the snapshot, never the beach as it is now
//   Mark       UPDATE ... SET status='sent' WHERE status='sending' AND claim
//   Confirm    Printful confirm, then confirmed_at
//   Recover    UPDATE ... SET status='paid' WHERE status='sending' AND stale
//   Ships      UPDATE ... SET status='shipped' WHERE status='sent'
// One case the model leaves out: a worker that dies between Mark and
// Confirm. The sweep confirms orders still 'sent' and unconfirmed (a refund
// meanwhile makes them 'refunded', so they are left alone).
import { Hono, type Context } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { timingSafeEqual } from 'node:crypto';

import { hashToken } from './auth.js';
import { toBytes, type Db } from './db.js';
import { MERCH, PRODUCTS, isAvailable, priceCart, priceTable, printItems, productById, type Availability, type Choice } from './merchCatalog.js';
import { beachPrintPng, type PrintCut } from './merchPrint.js';
import {
  createCheckoutSession,
  printfulConfirm,
  printfulDraft,
  retrieveCheckoutSession,
  verifyStripeSignature,
  type MerchConfig,
  type Recipient,
  type StripeSession,
} from './merchProviders.js';
import { logEvent } from './observability.js';
import { verifyGoogleOidc } from './store.js';
import { createPgStore } from './store/pg.js';
import type { MerchLineRow, MerchOrderRow, MerchStatus } from './store/store.js';

export { MERCH_TICK_PAID_QUEUE_SQL, MERCH_TICK_RECOVER_SQL, MERCH_TICK_UNCONFIRMED_SQL } from './store/pgMerch.js';
export type { MerchStatus };

export interface MerchDeps {
  cfg?: MerchConfig;
  now: () => number;
  /** tests: run the send in line instead of in the background */
  awaitSend?: boolean;
  /**
   * Cloud Scheduler's merch tick (docs/MERCH_STORE.md): who may call
   * POST /merch/tick. Unset: the endpoint 404s and server.ts ticks the
   * sweep itself with its in-process timer.
   */
  tick?: { audience: string; email: string };
}

type OrderRow = MerchOrderRow & { recipient: Recipient | null };
type LineRow = MerchLineRow & { choice: Choice; parts: Record<string, Choice> | null };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const fail = (status: 400 | 401 | 403 | 404 | 409 | 503, message: string): never => {
  throw new HTTPException(status, { message });
};
const randomKey = () => [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, '0')).join('');

/** The shopper behind a shore token (docs/SHORE_SITE.md, "Signing in on the shore"), or null. */
async function shoreUser(db: Db, c: Context, now: number): Promise<{ id: string; name: string } | null> {
  const m = /^Bearer\s+(\S+)$/.exec(c.req.header('Authorization') ?? '');
  if (!m) return null;
  return createPgStore(db).merch.shoreUser({ now }, { tokenHash: await hashToken(m[1]) });
}

/** Stripe's shipping details → Printful's recipient (newer API versions nest them under collected_information). */
export function recipientOf(s: StripeSession): Recipient | null {
  const ship = s.collected_information?.shipping_details ?? s.shipping_details;
  const a = ship?.address;
  if (!ship?.name || !a?.line1 || !a.city || !a.country || !a.postal_code) return null;
  return {
    name: ship.name,
    address1: a.line1,
    ...(a.line2 ? { address2: a.line2 } : {}),
    city: a.city,
    ...(a.state ? { state_code: a.state } : {}),
    country_code: a.country,
    zip: a.postal_code,
    ...(s.customer_details?.email ? { email: s.customer_details.email } : {}),
    ...(s.customer_details?.phone ? { phone: s.customer_details.phone } : {}),
  };
}

export function createMerch(db: Db, deps: MerchDeps) {
  const { cfg, now } = deps;
  const avail: Availability = { sunglassesVariant: cfg?.sunglassesVariant ?? null };
  const storeUrl = cfg?.storeUrl ?? 'https://store.beech.games';
  const app = new Hono();
  app.onError((err, c) => {
    if (err instanceof HTTPException) return c.json({ error: err.message }, err.status);
    logEvent('merch_error', { message: err.message }, 'ERROR');
    return c.json({ error: 'something went wrong' }, 500);
  });

  // ------------------------------------------------------------ the catalog
  app.get('/catalog', (c) =>
    c.json({
      open: !!cfg,
      shipping: { cents: MERCH.shippingCents, freeFromCents: MERCH.freeShippingFromCents, countries: MERCH.countries },
      atCostMarginCents: MERCH.atCostMarginCents,
      products: PRODUCTS.map((p) => ({
        id: p.id,
        name: p.name,
        blurb: p.blurb,
        section: p.section,
        kind: p.kind,
        colors: p.colors,
        sizes: p.sizes,
        ...priceTable(p),
        /** with the buyer's beach: which cut of it prints */
        ownCut: p.own ? p.own.prints.map((x) => ('beach' in x.art ? x.art.beach : null)).find(Boolean) ?? null : null,
        parts: p.parts ?? null,
        available: isAvailable(p, avail),
      })),
    }),
  );

  // ---------------------------------------------- your beaches, for a print
  const store = createPgStore(db);
  const ctx = () => ({ now: now() });
  const ownBeaches = (userId: string) => store.merch.ownBeaches(ctx(), { userId });
  app.get('/my-beaches', async (c) => {
    const me = await shoreUser(db, c, now());
    if (!me) fail(401, 'Sign in to print your beach.');
    const rows = await ownBeaches(me!.id);
    return c.json({ user: { name: me!.name }, beaches: rows.map((b) => ({ id: b.id, name: b.name || `${me!.name}’s beach`, code: b.code })) });
  });
  // what a print of one of their beaches looks like (the square or the flat cut, muted, small)
  app.get('/beach-preview/:id', async (c) => {
    const me = await shoreUser(db, c, now());
    if (!me) fail(401, 'Sign in to print your beach.');
    const b = (await ownBeaches(me!.id)).find((r) => r.id === c.req.param('id'));
    if (!b) fail(404, 'not your beach');
    const cut: PrintCut = c.req.query('cut') === 'flat' ? 'flat' : 'square';
    const png = beachPrintPng(toBytes(b!.sand), { location: b!.location, pier: !!b!.pier, sections: b!.sections?.split(',') ?? [] }, cut, cut === 'flat' ? 0.25 : 0.4);
    return c.body(new Uint8Array(png), 200, { 'Content-Type': 'image/png', 'Cache-Control': 'private, no-store' });
  });

  // ------------------------------------------------------------ checkout
  app.post('/checkout', async (c) => {
    if (!cfg) fail(503, 'The store isn’t open yet.');
    const body = (await c.req.json().catch(() => ({}))) as { lines?: unknown; email?: unknown };
    const priced = priceCart(body.lines, avail);
    if (!priced.ok) return fail(400, priced.error);
    const beachIds = [...new Set(priced.lines.flatMap((l) => (l.beachId ? [l.beachId] : [])))];
    let me: { id: string; name: string } | null = null;
    if (beachIds.length) {
      me = await shoreUser(db, c, now());
      if (!me) fail(401, 'Sign in to print your beach.');
      const mine = new Set((await ownBeaches(me!.id)).map((b) => b.id));
      if (beachIds.some((id) => !mine.has(id))) fail(403, 'You can only print your own beaches.');
    } else {
      me = await shoreUser(db, c, now());
    }
    const email = typeof body.email === 'string' && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(body.email) ? body.email : undefined;
    const id = crypto.randomUUID();
    const session = await createCheckoutSession(cfg!, {
      id,
      email,
      shippingCents: priced.shippingCents,
      lines: priced.lines.map((l) => ({ name: l.name, description: [l.label, l.beachId ? 'your beach' : ''].filter(Boolean).join(' · '), unitCents: l.unitCents, quantity: l.quantity })),
    });
    // Checkout (one transaction): the order, its lines, and each beach print's
    // snapshot, read from a beach the shopper still owns
    const created = await store.merch.createOrder(ctx(), {
      id,
      userId: me?.id ?? null,
      stripeSession: session.id,
      subtotalCents: priced.subtotalCents,
      shippingCents: priced.shippingCents,
      email: email ?? null,
      lines: priced.lines.map((l) => ({
        product: l.product,
        label: l.label,
        choice: l.choice as unknown as Record<string, unknown>,
        parts: (l.parts ?? null) as unknown as Record<string, Record<string, unknown>> | null,
        quantity: l.quantity,
        unitCents: l.unitCents,
        beachId: l.beachId ?? null,
        printKey: l.beachId ? randomKey() : null,
      })),
    });
    if (created === 'beach-not-yours') fail(409, 'That beach isn’t yours any more.');
    logEvent('merch_checkout', { order: id, lines: priced.lines.length, cents: priced.subtotalCents, beach_prints: beachIds.length });
    return c.json({ id, url: session.url });
  });

  // ---------------------------------------------- Stripe: paid, expired, refunded
  /** Completed (one statement): the handler that gets the row sends the order on. */
  async function markPaid(s: StripeSession, via: 'hook' | 'page'): Promise<boolean> {
    const id = s.metadata?.order_id ?? s.client_reference_id ?? '';
    if (!UUID.test(id) || s.payment_status !== 'paid') return false;
    const paid = await store.merch.markPaid(ctx(), {
      orderId: id,
      stripeSession: s.id,
      paymentIntent: s.payment_intent ?? null,
      totalCents: s.amount_total ?? null,
      taxCents: s.total_details?.amount_tax ?? null,
      email: s.customer_details?.email ?? null,
      recipient: recipientOf(s) as unknown as Record<string, unknown> | null,
    });
    if (!paid) return false;
    logEvent('merch_paid', { order: id, via, cents: s.amount_total ?? null });
    const go = send(id).catch((e) => logEvent('merch_send_error', { order: id, message: (e as Error).message }, 'WARNING'));
    if (deps.awaitSend) await go;
    return true;
  }

  async function markExpired(s: StripeSession) {
    const id = s.metadata?.order_id ?? s.client_reference_id ?? '';
    if (!UUID.test(id)) return;
    await store.merch.markExpired(ctx(), { orderId: id, stripeSession: s.id });
  }

  /** Refunded (one statement): before it was sent it's canceled and never printed; after, it's a refund after production. */
  async function markRefunded(orderId: string) {
    const status = await store.merch.markRefunded(ctx(), { orderId });
    if (status) logEvent('merch_refunded', { order: orderId, status }, status === 'refunded' ? 'WARNING' : 'INFO');
  }

  async function orderForPaymentIntent(pi: string): Promise<string | null> {
    const found = await store.merch.orderIdForPaymentIntent(ctx(), { paymentIntent: pi });
    if (found) return found;
    // the refund came before "completed": the payment intent carries our id
    const f = cfg!.fetch ?? fetch;
    const res = await f(`https://api.stripe.com/v1/payment_intents/${encodeURIComponent(pi)}`, { headers: { Authorization: `Bearer ${cfg!.stripeSecretKey}` } });
    const out = (await res.json().catch(() => ({}))) as { metadata?: { order_id?: string } };
    return res.ok && UUID.test(out.metadata?.order_id ?? '') ? out.metadata!.order_id! : null;
  }

  app.post('/stripe-webhook', async (c) => {
    if (!cfg) fail(404, 'not set up');
    const raw = await c.req.text();
    if (!verifyStripeSignature(raw, c.req.header('Stripe-Signature'), cfg!.stripeWebhookSecret, now())) {
      logEvent('merch_stripe_webhook', { outcome: 'bad_signature' }, 'WARNING');
      return c.json({ error: 'bad signature' }, 400);
    }
    const ev = JSON.parse(raw) as { type: string; data: { object: Record<string, unknown> } };
    const obj = ev.data?.object ?? {};
    switch (ev.type) {
      case 'checkout.session.completed':
      case 'checkout.session.async_payment_succeeded':
        await markPaid(obj as unknown as StripeSession, 'hook');
        break;
      case 'checkout.session.expired':
        await markExpired(obj as unknown as StripeSession);
        break;
      case 'charge.refunded': {
        // a partial refund (one item, or a goodwill credit) leaves the order alone
        if (obj.refunded !== true || typeof obj.payment_intent !== 'string') break;
        const id = await orderForPaymentIntent(obj.payment_intent);
        if (id) await markRefunded(id);
        else logEvent('merch_stripe_webhook', { type: ev.type, outcome: 'no_order' }, 'WARNING');
        break;
      }
    }
    logEvent('merch_stripe_webhook', { type: ev.type });
    return c.json({ received: true });
  });

  // ---------------------------------------------- the order page (and the return from Stripe)
  app.get('/orders/:id', async (c) => {
    const id = c.req.param('id');
    if (!UUID.test(id)) fail(404, 'no such order');
    let got = await store.merch.order(ctx(), { orderId: id });
    if (!got) fail(404, 'no such order');
    // back from Stripe before its webhook: ask Stripe (Completed, h = page)
    if (cfg && (got!.order.status === 'open' || got!.order.status === 'expired')) {
      const s = await retrieveCheckoutSession(cfg, got!.order.stripe_session).catch(() => null);
      if (s && (await markPaid(s, 'page'))) got = await store.merch.order(ctx(), { orderId: id });
    }
    const o = got!.order as OrderRow;
    const lines = got!.lines as LineRow[];
    return c.json({
      id: o.id,
      status: o.status,
      createdAt: Number(o.created_at),
      subtotalCents: o.subtotal_cents,
      shippingCents: o.shipping_cents,
      totalCents: o.total_cents,
      shipTo: o.recipient ? { name: o.recipient.name, city: o.recipient.city, country: o.recipient.country_code } : null,
      tracking: o.tracking,
      lines: lines.map((l) => ({
        product: l.product,
        name: productById(l.product)?.name ?? l.product,
        beach: l.print_key ? l.beach_name || 'your beach' : null,
        label: l.label,
        quantity: l.quantity,
        unitCents: l.unit_cents,
      })),
    });
  });

  // ---------------------------------------------- print files (Printful fetches these)
  const printCache = new Map<string, Buffer>();
  app.get('/print/:key', async (c) => {
    const key = c.req.param('key').replace(/\.png$/, '');
    if (!/^[0-9a-f]{32}$/.test(key)) fail(404, 'not found');
    let png = printCache.get(key);
    if (!png) {
      const l = await store.merch.printDesign(ctx(), { printKey: key });
      if (!l) fail(404, 'not found');
      const own = productById(l!.product)?.own?.prints.find((x) => 'beach' in x.art)?.art;
      const cut: PrintCut = own && 'beach' in own ? own.beach : 'flat';
      png = beachPrintPng(toBytes(l!.design), { location: l!.design_location, pier: !!l!.design_pier, sections: l!.design_sections?.split(',') ?? [] }, cut);
      if (printCache.size > 50) printCache.delete(printCache.keys().next().value!);
      printCache.set(key, png);
    }
    return c.body(new Uint8Array(png), 200, { 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=86400, immutable' });
  });

  // ---------------------------------------------- the send to Printful
  /** Claim → Draft → Mark → Confirm for one paid order. Returns what happened. */
  async function send(id: string): Promise<'sent' | 'not_paid' | 'lost_claim'> {
    if (!cfg) return 'not_paid';
    const token = crypto.randomUUID();
    const o = (await store.merch.claimForSend(ctx(), { orderId: id, claimToken: token })) as OrderRow | null;
    if (!o) return 'not_paid';
    if (!o.recipient) {
      // Stripe always collects the address for these sessions; this is a bug, not a retry
      logEvent('merch_send_error', { order: id, message: 'no shipping address' }, 'ERROR');
      return 'lost_claim';
    }
    const lines = (await store.merch.orderLines(ctx(), { orderId: id })) as LineRow[];
    const art = (file: string) => `${storeUrl}/merch-art/${file}`;
    const items = lines.flatMap((l) => printItems({ product: l.product, quantity: l.quantity, unitCents: l.unit_cents, choice: l.choice, parts: l.parts }, avail, art, l.print_key ? `${storeUrl}/api/print/${l.print_key}.png` : undefined));
    const pf = await printfulDraft(cfg, id, o.recipient, items, o.shipping_cents);
    // Mark: only while this claim still holds (a refund or the sweep may have taken it)
    const marked = await store.merch.markSent(ctx(), { orderId: id, claimToken: token, printfulId: pf.id });
    if (!marked) {
      logEvent('merch_send', { order: id, outcome: 'lost_claim' }, 'WARNING');
      return 'lost_claim';
    }
    await confirm(id);
    return 'sent';
  }

  async function confirm(id: string) {
    if (cfg!.printfulDraftsOnly) {
      logEvent('merch_send', { order: id, outcome: 'draft_only' });
      return;
    }
    await printfulConfirm(cfg!, id);
    await store.merch.markConfirmed(ctx(), { orderId: id });
    logEvent('merch_send', { order: id, outcome: 'confirmed' });
  }

  /** The sweep (a timer in server.ts): stale claims back, unconfirmed sends confirmed, paid orders sent. */
  async function tick(): Promise<{ recovered: number; confirmed: number; sent: number }> {
    if (!cfg) return { recovered: 0, confirmed: 0, sent: 0 };
    const t = now();
    const recovered = await store.merch.recoverStaleClaims(ctx(), { staleBefore: t - MERCH.staleClaimMs });
    let confirmed = 0;
    if (!cfg.printfulDraftsOnly) {
      const stuck = await store.merch.unconfirmedSends(ctx(), { staleBefore: t - MERCH.staleClaimMs });
      for (const id of stuck) {
        try {
          await confirm(id);
          confirmed++;
        } catch (e) {
          logEvent('merch_send_error', { order: id, message: (e as Error).message }, 'WARNING');
        }
      }
    }
    let sent = 0;
    const paid = await store.merch.paidQueue(ctx());
    for (const id of paid) {
      try {
        if ((await send(id)) === 'sent') sent++;
      } catch (e) {
        logEvent('merch_send_error', { order: id, message: (e as Error).message }, 'WARNING');
      }
    }
    return { recovered: recovered.length, confirmed, sent };
  }

  // POST /tick: Cloud Scheduler, once a minute, with an OIDC token
  app.post('/tick', async (c) => {
    if (!deps.tick) fail(404, 'not set up');
    try {
      await verifyGoogleOidc(c.req.header('Authorization'), deps.tick!);
    } catch {
      fail(401, 'not allowed');
    }
    let r: Awaited<ReturnType<typeof tick>>;
    try {
      r = await tick();
    } catch (e) {
      // the same event the server's own timer logs
      logEvent('merch_tick_error', { message: (e as Error).message }, 'WARNING');
      throw e;
    }
    if (r.recovered || r.confirmed || r.sent) logEvent('merch_tick', { ...r });
    return c.json(r);
  });

  // ---------------------------------------------- Printful: shipped
  app.post('/printful-webhook', async (c) => {
    if (!cfg) fail(404, 'not set up');
    const given = Buffer.from(c.req.query('s') ?? '');
    const want = Buffer.from(cfg!.printfulWebhookSecret);
    if (given.length !== want.length || !timingSafeEqual(given, want)) return c.json({ error: 'not found' }, 404);
    const ev = (await c.req.json().catch(() => ({}))) as {
      type?: string;
      data?: { order?: { external_id?: string }; shipment?: { carrier?: string; tracking_number?: string; tracking_url?: string }; reason?: string };
    };
    const ext = ev.data?.order?.external_id ?? '';
    if (!/^[0-9a-f]{32}$/.test(ext)) return c.json({ received: true });
    const id = `${ext.slice(0, 8)}-${ext.slice(8, 12)}-${ext.slice(12, 16)}-${ext.slice(16, 20)}-${ext.slice(20)}`;
    if (ev.type === 'package_shipped') {
      const s = ev.data?.shipment ?? {};
      await store.merch.markShipped(ctx(), {
        orderId: id,
        tracking: { carrier: s.carrier ?? null, number: s.tracking_number ?? null, url: s.tracking_url ?? null },
      });
    } else if (ev.type === 'order_failed' || ev.type === 'order_canceled' || ev.type === 'order_put_hold') {
      // a person sorts these out in Printful's dashboard (docs/MERCH_STORE.md, "When something goes wrong")
      logEvent('merch_printful_problem', { order: id, type: ev.type, reason: ev.data?.reason ?? null }, 'ERROR');
    }
    logEvent('merch_printful_webhook', { type: ev.type ?? null });
    return c.json({ received: true });
  });

  return { app, tick, send, markPaid, markRefunded };
}

export type Merch = ReturnType<typeof createMerch>;
