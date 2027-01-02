// The admin console: a separate app from the game (its own Cloud Run
// service, adminServer.ts), sharing the database. See
// docs/GIFT_CARDS_PROMOS.md ("Admin console").
//
// Nothing loads without a Google sign-in. GET / serves only a sign-in page
// until the browser holds an admin session; the console page and every
// /api route need one (or the CLI token). A session is made by POST
// /auth/google with a Google ID token whose *verified* email is on
// ADMIN_EMAILS; it lives in an HttpOnly, Secure, SameSite=Strict cookie, and
// the allowlist is checked again on every request.
//
//   GET    /                                -> sign-in page, or the console when signed in
//   POST   /auth/google      { credential }  -> 204 + session cookie | 403
//   POST   /auth/logout                      -> 204
//   GET    /api/me
//   GET    /api/stats
//   GET    /api/products
//   POST   /api/gift-cards   { amountCents, expiresAt?, note? }   (the code is shown once)
//   GET    /api/gift-cards
//   POST   /api/gift-cards/:id/disable
//   POST   /api/promo-codes  { code, kind, value, appliesTo?, maxUses?, expiresAt? }
//   GET    /api/promo-codes
//   POST   /api/promo-codes/:code/disable
//   GET    /api/redemptions
//   GET    /api/beaches?q=&limit=&offset=   search by code, beach name, owner name or email
//   GET    /api/beaches/:id                  one beach: owner, neighbors, requests, checkpoints
//   PATCH  /api/beaches/:id  { name?, onShore? }
//   POST   /api/beaches/:id/new-code
//   POST   /api/beaches/:id/unlink { side }
//   POST   /api/beaches/:id/clear            (what was there becomes its "before" checkpoint)
//   DELETE /api/beaches/:id                  (not a home beach)
//
// CSRF: the cookie is SameSite=Strict, and every cookie-authenticated
// request must also carry `X-Beech-Admin: 1`, a header a cross-site page
// can't send without a CORS preflight this app never answers.

import { Hono, type Context } from 'hono';
import { getCookie, setCookie, deleteCookie } from 'hono/cookie';
import { HTTPException } from 'hono/http-exception';

import { adminConsoleHtml, adminSignInHtml } from './adminPage.js';
import { hashToken, newSessionToken, verifyGoogleIdToken } from './auth.js';
import { centsToBucks } from './bucks.js';
import { createPgStore } from './store/pg.js';
import { BadBlob, inspectBlob } from './checkpoints.js';
import { toBytes, type Db } from './db.js';
import { formatCents, hashesEqual, hashGiftCode, isAdminEmail, isPromoCodeShape, newGiftCardCode, normalizePromoCode } from './giftCards.js';
import { ledgerLabel } from './ledger.js';
import { createRateLimiter, logEvent, routeLabel } from './observability.js';
import { PACKS, PRODUCTS, bucksIn, packById, storeProductById } from './products.js';
import { eligibleProduct, limitUpload, multipart, reviewSubmission, UUID_PATTERN } from './itemSubmissions.js';

export interface AdminConfig {
  /** the web OAuth client id (public): the sign-in button and the ID token's audience */
  googleClientId: string | null;
  /** verified Google emails allowed in (ADMIN_EMAILS). Empty: nobody. */
  adminEmails: string[];
  /** SHA-256 hex of ADMIN_API_TOKEN, the CLI's credential. Unset: no CLI. */
  adminTokenHash?: string;
  /** GIFT_CODE_PEPPER: must match the game server's, or issued cards won't redeem */
  codePepper?: string;
  /** the game's URL, for "open this beach" links (BEECH_APP_URL) */
  appUrl?: string;
  /** injectable for tests */
  verifyGoogle?: typeof verifyGoogleIdToken;
  now?: () => number;
}

type Env = { Variables: { actor: string; email: string | null } };

export const ADMIN_COOKIE = '__Host-beech-admin';
export const ADMIN_SESSION_HOURS = 12;
export const CSRF_HEADER = 'X-Beech-Admin';
const SIDES = ['left', 'right'] as const;
type Side = (typeof SIDES)[number];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

const fail = (status: 400 | 401 | 403 | 404 | 409 | 429 | 500, message: string): never => {
  throw new HTTPException(status, { message });
};

const newBeachCode = (): string => {
  const bytes = new Uint8Array(6);
  crypto.getRandomValues(bytes);
  return [...bytes].map((b) => CODE_ALPHABET[b % CODE_ALPHABET.length]).join('');
};

/** a per-response nonce for the Content-Security-Policy */
const newNonce = (): string => {
  const b = new Uint8Array(16);
  crypto.getRandomValues(b);
  return btoa(String.fromCharCode(...b));
};

export function createAdminApp(db: Db, cfg: AdminConfig): Hono<Env> {
  const app = new Hono<Env>();
  const clock = () => cfg.now?.() ?? Date.now();
  const verifyGoogle = cfg.verifyGoogle ?? verifyGoogleIdToken;
  const pepper = cfg.codePepper ?? '';
  const limiter = createRateLimiter(120);
  const signInLimiter = createRateLimiter(10);
  const ipOf = (c: Context) => (c.req.header('x-forwarded-for') ?? '').split(',')[0]?.trim() || 'unknown';
  const store = createPgStore(db);

  app.use('*', async (c, next) => {
    await next();
    // admin answers are never cached, framed or sent on as a referrer
    c.res.headers.set('Cache-Control', 'no-store');
    c.res.headers.set('X-Frame-Options', 'DENY');
    c.res.headers.set('X-Content-Type-Options', 'nosniff');
    c.res.headers.set('Referrer-Policy', 'no-referrer');
    c.res.headers.set('Strict-Transport-Security', 'max-age=31536000');
  });

  app.onError((err, c) => {
    if (err instanceof HTTPException) return c.json({ error: err.message }, err.status);
    logEvent('admin_error', { route: routeLabel(c), message: err.message, stack: String(err.stack ?? '').slice(0, 1000) }, 'ERROR');
    return c.json({ error: 'something went wrong' }, 500);
  });
  app.notFound((c) => c.json({ error: 'not found' }, 404));

  // ---------------------------------------------------------------- sessions
  /** the signed-in admin's email from the session cookie, or null */
  const sessionEmail = async (c: Context): Promise<{ email: string; tokenHash: string } | null> => {
    const token = getCookie(c, ADMIN_COOKIE);
    if (!token || token.length > 100) return null;
    const tokenHash = await hashToken(token);
    const row = await store.admin.sessionByTokenHash({ now: clock() }, { tokenHash });
    if (!row || Number(row.expires_at) < clock()) return null;
    // the allowlist is read on every request: taking an email off it locks them out now
    if (!isAdminEmail(row.email, cfg.adminEmails)) return null;
    return { email: row.email, tokenHash };
  };

  const csp = (nonce: string, google: boolean) =>
    [
      "default-src 'none'",
      `script-src 'nonce-${nonce}'${google ? ' https://accounts.google.com/gsi/client' : ''}`,
      `style-src 'nonce-${nonce}'${google ? " 'unsafe-inline' https://accounts.google.com/gsi/style" : ''}`,
      google ? 'frame-src https://accounts.google.com/gsi/' : '',
      `connect-src 'self'${google ? ' https://accounts.google.com/gsi/' : ''}`,
      "img-src 'self' data:",
      "base-uri 'none'",
      "form-action 'self'",
      "frame-ancestors 'none'",
    ]
      .filter(Boolean)
      .join('; ');

  app.get('/health', (c) => c.text('ok'));

  // The page: the console only for a signed-in admin. Everyone else gets the
  // sign-in page, which holds nothing but a Google button.
  app.get('/', async (c) => {
    const nonce = newNonce();
    const s = await sessionEmail(c);
    if (s) {
      c.header('Content-Security-Policy', csp(nonce, false));
      return c.html(adminConsoleHtml({ nonce, email: s.email, appUrl: cfg.appUrl ?? null }));
    }
    c.header('Content-Security-Policy', csp(nonce, true));
    return c.html(adminSignInHtml({ nonce, googleClientId: cfg.googleClientId }));
  });

  const requireCsrfHeader = (c: Context) => {
    if (c.req.header(CSRF_HEADER) !== '1') fail(403, 'not allowed');
  };

  app.post('/auth/google', async (c) => {
    requireCsrfHeader(c);
    if (!signInLimiter(ipOf(c))) fail(429, 'slow down');
    if (!cfg.googleClientId) fail(403, 'Google sign-in is not configured');
    const { credential } = await body<{ credential?: string }>(c);
    if (!credential || typeof credential !== 'string') fail(400, 'credential required');
    let email: string | undefined;
    try {
      // the audience is the web client only: a token minted for another app doesn't count
      email = (await verifyGoogle(credential!, [cfg.googleClientId!])).email;
    } catch {
      fail(401, 'Google sign-in failed');
    }
    // an unverified email never arrives here (verifyGoogleIdToken drops it)
    if (!isAdminEmail(email, cfg.adminEmails)) {
      logEvent('admin_sign_in', { ok: false }, 'WARNING');
      fail(403, 'not allowed');
    }
    const token = newSessionToken();
    const now = clock();
    await store.admin.startSession(
      { now },
      { tokenHash: await hashToken(token), email: email!.toLowerCase(), createdAt: now, expiresAt: now + ADMIN_SESSION_HOURS * 3600000 },
    );
    setCookie(c, ADMIN_COOKIE, token, { path: '/', secure: true, httpOnly: true, sameSite: 'Strict', maxAge: ADMIN_SESSION_HOURS * 3600 });
    logEvent('admin_sign_in', { ok: true });
    return c.body(null, 204);
  });

  app.post('/auth/logout', async (c) => {
    requireCsrfHeader(c);
    const token = getCookie(c, ADMIN_COOKIE);
    if (token) await store.admin.endSession({ now: clock() }, { tokenHash: await hashToken(token) });
    deleteCookie(c, ADMIN_COOKIE, { path: '/', secure: true });
    return c.body(null, 204);
  });

  // ---------------------------------------------------------------- the API gate
  // Two ways in: the CLI's bearer token (compared by hash, in constant time),
  // or a signed-in session cookie plus the CSRF header. Both are refused
  // with the same flat words, so nothing about the allowlist leaks.
  const api = new Hono<Env>();
  api.use('*', async (c, next) => {
    if (!limiter(ipOf(c))) return c.json({ error: 'slow down' }, 429);
    const m = /^Bearer\s+(\S+)$/.exec(c.req.header('Authorization') ?? '');
    if (m) {
      if (cfg.adminTokenHash && hashesEqual(await hashToken(m[1]), cfg.adminTokenHash)) {
        c.set('actor', 'cli-token');
        c.set('email', null);
        return next();
      }
      fail(401, 'sign in first');
    }
    const s = await sessionEmail(c);
    if (!s) fail(401, 'sign in first');
    requireCsrfHeader(c);
    c.set('actor', s!.email);
    c.set('email', s!.email);
    return next();
  });

  /** an admin audit line. `detail` must never hold a gift card code. */
  const audit = async (actor: string, action: string, targetType: string, targetId: string, detail: Record<string, unknown>, tx: Db = db) => {
    await createPgStore(tx).admin.audit({ now: clock() }, { actor, action, targetType, targetId, detail });
  };

  async function body<T>(c: Context): Promise<T> {
    try {
      return (await c.req.json()) as T;
    } catch {
      return fail(400, 'expected a JSON body');
    }
  }

  api.get('/me', (c) => c.json({ admin: true, via: c.get('actor') === 'cli-token' ? 'token' : 'session', email: c.get('email') }));

  api.get('/item-submissions', async (c) => {
    const status = c.req.query('status') ?? 'pending';
    const offset = Number(c.req.query('offset') ?? '0');
    if (!['pending', 'approved', 'rejected'].includes(status) || !Number.isSafeInteger(offset) || offset < 0) {
      return fail(400, 'Invalid submission filter.');
    }
    const rows = await createPgStore(db).catalog.adminSubmissions({ now: clock() }, { status, offset });
    return c.json({ submissions: rows.slice(0, 25), more: rows.length > 25 });
  });

  api.get('/item-submissions/:id', async (c) => {
    const id = c.req.param('id');
    if (!UUID_PATTERN.test(id)) return fail(404, 'No such submission.');
    const submission = await createPgStore(db).catalog.adminSubmission({ now: clock() }, { id });
    if (!submission) return fail(404, 'No such submission.');
    const products = PRODUCTS.filter((p) => eligibleProduct(p.id)).map((p) => ({ id: p.id, itemId: p.grants[0].item }));
    return c.json({ submission, products });
  });

  api.get('/item-submissions/:id/files/:file', async (c) => {
    const { id, file } = c.req.param();
    if (!UUID_PATTERN.test(id) || !['original', 'preview', 'replacement'].includes(file)) {
      return fail(404, 'No such upload.');
    }
    const row = await store.admin.submissionFile({ now: clock() }, { id, file });
    if (!row?.filename || !row.bytes) return fail(404, 'No such upload.');
    return c.body(toBytes(row.bytes).slice(), 200, {
      'Content-Type': 'application/octet-stream',
      'Content-Disposition': `attachment; filename="${row.filename}"`,
    });
  });

  api.post('/item-submissions/:id/review', limitUpload, async (c) => {
    const id = c.req.param('id');
    if (!UUID_PATTERN.test(id)) return fail(404, 'No such submission.');
    const actor = c.get('actor');
    const form = await multipart(c.req.raw);
    const decision = await db.withTransaction(async (tx) => {
      const result = await reviewSubmission(createPgStore(tx), id, form, actor, clock());
      await audit(actor, 'review', 'item_submission', id, result, tx);
      return result;
    });
    return c.json(decision);
  });

  api.get('/products', (c) =>
    c.json({
      products: PRODUCTS.map((p) => ({ id: p.id, name: p.name, usd: p.usd, bucks: p.bucks })),
      packs: PACKS.map((p) => ({ id: p.id, name: p.name, usd: p.usd, bucks: p.bucks })),
    }),
  );

  api.get('/stats', async (c) => {
    const r = await store.admin.stats({ now: clock() });
    return c.json(r);
  });

  // ---------------------------------------------------------------- gift cards
  api.post('/gift-cards', async (c) => {
    const { amountCents, expiresAt, note } = await body<{ amountCents?: number; expiresAt?: number | null; note?: string }>(c);
    const amount = Math.floor(Number(amountCents ?? NaN));
    if (!Number.isInteger(amount) || amount < 50 || amount > 100000) fail(400, 'amountCents must be 50 to 100000 ($0.50 to $1,000)');
    const exp = expiresAt == null ? null : Math.floor(Number(expiresAt));
    if (exp !== null && (!Number.isInteger(exp) || exp <= clock())) fail(400, 'expiresAt must be in the future');
    const cleanNote = String(note ?? '').trim().slice(0, 200);
    const now = clock();
    const actor = c.get('actor');
    // the code is returned once, in this response, and never again: only
    // its hash is stored, so a leaked database can't redeem the card
    for (let attempt = 0; attempt < 5; attempt++) {
      const code = newGiftCardCode();
      try {
        const id = crypto.randomUUID();
        const issued = await createPgStore(db).money.issueGiftCard(
          { now },
          { id, codeHash: hashGiftCode(code, pepper), amountCents: amount, expiresAt: exp, note: cleanNote },
        );
        if (issued === 'hash-collision') {
          if (attempt < 4) continue; // hash collision: try another code
          throw new Error('gift card hash collision');
        }
        await audit(actor, 'gift_card.issue', 'gift_card', id, { amountCents: amount, expiresAt: exp });
        return c.json({ id, code, amountCents: amount, amount: formatCents(amount), status: 'active', issuedAt: now, expiresAt: exp, note: cleanNote });
      } catch (e) {
        if ((e as { code?: string }).code === '23505' && attempt < 4) continue; // hash collision: try another code
        throw e;
      }
    }
    return fail(500, 'could not make a gift card');
  });

  api.get('/gift-cards', async (c) => {
    const rows = await store.admin.listGiftCards({ now: clock() });
    return c.json({
      giftCards: rows.map((r) => ({
        id: r.id,
        amountCents: Number(r.amount_cents),
        amount: formatCents(Number(r.amount_cents)),
        status: r.status,
        issuedAt: Number(r.issued_at),
        expiresAt: r.expires_at === null ? null : Number(r.expires_at),
        redeemedAt: r.redeemed_at === null ? null : Number(r.redeemed_at),
        redeemedBy: r.redeemed_name ?? undefined,
        note: r.note,
      })),
    });
  });

  api.post('/gift-cards/:id/disable', async (c) => {
    const id = c.req.param('id');
    if (!UUID.test(id)) fail(404, 'no active gift card with that id');
    if (!(await store.admin.disableGiftCard({ now: clock() }, { id }))) fail(404, 'no active gift card with that id');
    await audit(c.get('actor'), 'gift_card.disable', 'gift_card', id, {});
    return c.json({ id, status: 'disabled' });
  });

  // ---------------------------------------------------------------- promo codes
  api.post('/promo-codes', async (c) => {
    const { code, kind, value, appliesTo, maxUses, expiresAt } = await body<{
      code?: string;
      kind?: string;
      value?: number;
      appliesTo?: string | null;
      maxUses?: number | null;
      expiresAt?: number | null;
    }>(c);
    const clean = normalizePromoCode(code ?? '');
    if (!isPromoCodeShape(code ?? '')) fail(400, 'codes are 3-32 letters and numbers');
    // codes give bonus beech bucks, never a discount (specs/tla/PromoBucks.tla):
    // 'bucks' gives `value` bb (on its own, or with a pack); 'percent' gives
    // `value`% of a pack's bb on top of it
    if (kind !== 'bucks' && kind !== 'percent') fail(400, 'kind must be bucks or percent');
    const v = Math.floor(Number(value ?? NaN));
    if (!Number.isInteger(v) || v <= 0 || (kind === 'percent' && v > 100) || (kind === 'bucks' && v > 10000)) {
      fail(400, 'bucks is 1-10000 beech bucks; percent is 1-100 (a bonus on a pack)');
    }
    const applies = appliesTo ? String(appliesTo) : null;
    if (applies && !packById(applies)) fail(400, 'a code can be for one beech-buck pack, or any');
    const max = maxUses == null ? null : Math.floor(Number(maxUses));
    if (max !== null && (!Number.isInteger(max) || max <= 0)) fail(400, 'maxUses must be a positive number');
    const exp = expiresAt == null ? null : Math.floor(Number(expiresAt));
    if (exp !== null && (!Number.isInteger(exp) || exp <= clock())) fail(400, 'expiresAt must be in the future');
    const now = clock();
    try {
      await store.admin.createPromo({ now }, { code: clean, kind: kind!, value: v, appliesTo: applies, maxUses: max, expiresAt: exp });
    } catch (e) {
      if ((e as { code?: string }).code === '23505') fail(409, 'that code already exists');
      throw e;
    }
    await audit(c.get('actor'), 'promo.create', 'promo_code', clean, { kind, value: v, appliesTo: applies, maxUses: max, expiresAt: exp });
    return c.json({ promo: { code: clean, kind: kind!, value: v, appliesTo: applies, maxUses: max, uses: 0, active: true, createdAt: now, expiresAt: exp } });
  });

  api.get('/promo-codes', async (c) => {
    const rows = await store.admin.listPromos({ now: clock() });
    return c.json({
      promos: rows.map((r) => ({
        code: r.code,
        kind: r.kind,
        value: Number(r.value),
        appliesTo: r.applies_to,
        maxUses: r.max_uses === null ? null : Number(r.max_uses),
        uses: Number(r.uses),
        active: r.active,
        createdAt: Number(r.created_at),
        expiresAt: r.expires_at === null ? null : Number(r.expires_at),
      })),
    });
  });

  api.post('/promo-codes/:code/disable', async (c) => {
    const code = normalizePromoCode(c.req.param('code'));
    if (!(await store.admin.disablePromo({ now: clock() }, { code }))) fail(404, 'no active promo code with that code');
    await audit(c.get('actor'), 'promo.disable', 'promo_code', code, {});
    return c.json({ code, active: false });
  });

  api.get('/redemptions', async (c) => {
    const { cards, promos, ledger } = await store.admin.redemptions({ now: clock() });
    return c.json({
      giftCards: cards.map((r) => ({ id: r.id, amountCents: Number(r.amount_cents), redeemedAt: Number(r.redeemed_at), redeemedBy: r.redeemed_name, note: r.note })),
      promoUses: promos.map((r) => ({
        code: r.code,
        productId: r.product_id,
        discountCents: Number(r.discount_cents),
        /** bonus beech bucks given (null: an old discount use) */
        bonusBucks: r.bonus_cents === null ? null : Number(r.bonus_cents) / 10,
        purchaseId: r.purchase_id ? String(r.purchase_id) : null,
        usedAt: Number(r.created_at),
        user: r.user_name,
      })),
      credit: ledger.map((r) => ({
        kind: r.kind,
        amountCents: Number(r.amount_cents),
        bucks: Math.sign(Number(r.amount_cents)) * centsToBucks(Math.abs(Number(r.amount_cents))),
        ref: r.ref,
        createdAt: Number(r.created_at),
        user: r.user_name,
      })),
    });
  });

  // ---------------------------------------------------------------- referrals
  // Who invited whom (docs/INVITES_GUIDE.md), for disputes and to spot
  // farming: the latest referrals (optionally one player's, either side),
  // and the players who invited the most, with how many settled in, how many
  // came in the last day, and how many friends signed in the same way.
  api.get('/referrals', async (c) => {
    const q = (c.req.query('q') ?? '').trim().slice(0, 100);
    const offset = Number(c.req.query('offset') ?? '0');
    if (!Number.isSafeInteger(offset) || offset < 0) fail(400, 'bad offset');
    const { rows, top, totals } = await store.admin.referrals({ now: clock() }, { query: q, offset, dayAgo: clock() - 86400000 });
    const num = (v: string | number | null) => (v === null ? null : Number(v));
    return c.json({
      totals: { referrals: Number(totals.n), settled: Number(totals.settled), lastDay: Number(totals.day) },
      top: top.map((t) => ({
        id: t.id,
        name: t.name,
        email: t.email,
        invited: Number(t.n),
        settled: Number(t.settled),
        lastDay: Number(t.day),
        sameProvider: Number(t.same_provider),
        rewarded: Number(t.rewarded),
      })),
      referrals: rows.slice(0, 50).map((r) => ({
        at: Number(r.created_at),
        code: r.code,
        inviter: { id: r.inviter_id, name: r.inviter_name, email: r.inviter_email },
        invitee: { id: r.invitee_id, name: r.invitee_name, email: r.invitee_email, provider: r.invitee_provider, joinedAt: Number(r.invitee_joined) },
        settledAt: num(r.qualified_at),
        rewardRank: num(r.reward_rank),
        rewardItem: r.reward_item,
        bonusBucks: num(r.bonus_bucks),
      })),
      more: rows.length > 50,
    });
  });

  // ---------------------------------------------------------------- beech bucks
  // Trade-ins and debts (docs/BEECH_BUCKS.md), read-only: what players traded
  // in lately (searchable by player or item) and who owes bucks after a
  // refund clawed back what they'd already spent.
  api.get('/bucks', async (c) => {
    const q = (c.req.query('q') ?? '').trim().slice(0, 100);
    const offset = Number(c.req.query('offset') ?? '0');
    if (!Number.isSafeInteger(offset) || offset < 0) fail(400, 'bad offset');
    const now = clock();
    const { totals, trades, debts } = await store.admin.bucks({ now }, { query: q, offset, now });
    const bb = (cents: string | number | null) => centsToBucks(Number(cents ?? 0));
    return c.json({
      totals: {
        tradeInsDay: Number(totals.day_n),
        bucksDay: bb(totals.day_cents),
        tradeInsWeek: Number(totals.week_n),
        bucksWeek: bb(totals.week_cents),
        debtors: Number(totals.debtors),
        debtBucks: bb(totals.debt),
        balanceBucks: bb(totals.balance),
      },
      tradeIns: trades.slice(0, 50).map((t) => ({
        id: Number(t.id),
        at: Number(t.created_at),
        item: t.item_id,
        quantity: Number(t.quantity),
        bucks: bb(t.value_cents),
        player: { id: t.user_id, name: t.name, email: t.email },
      })),
      more: trades.length > 50,
      debts: debts.map((d) => ({
        player: { id: d.id, name: d.name, email: d.email },
        debtBucks: bb(d.debt),
        balanceBucks: bb(d.balance),
        lastRefundAt: d.last_refund === null ? null : Number(d.last_refund),
      })),
    });
  });

  // ---------------------------------------------------------------- beaches
  type BeachRow = Awaited<ReturnType<typeof store.admin.beach>> & object;
  const jsonMap = (v: Record<string, number> | string | null): Record<string, number> =>
    !v ? {} : typeof v === 'string' ? (JSON.parse(v) as Record<string, number>) : v;
  const appUrl = (cfg.appUrl ?? '').replace(/\/$/, '');
  const beachJson = (r: BeachRow) => ({
    id: r.id,
    code: r.code,
    name: r.name,
    home: r.home,
    onShore: r.on_shore,
    location: r.location,
    nx: r.nx === null ? null : Number(r.nx),
    ny: r.ny === null ? null : Number(r.ny),
    version: Number(r.version),
    epoch: Number(r.epoch),
    updatedAt: r.updated_at === null ? null : Number(r.updated_at),
    createdAt: Number(r.created_at),
    bytes: r.bytes === null ? null : Number(r.bytes),
    items: jsonMap(r.items),
    owner: { id: r.owner_id, name: r.owner_name, email: r.owner_email, provider: r.owner_provider },
    left: r.left_code,
    right: r.right_code,
    visitUrl: appUrl ? `${appUrl}/?visit=${r.code}` : null,
  });
  const beachById = async (id: string): Promise<BeachRow> => {
    if (!UUID.test(id)) fail(404, 'no such beach');
    const row = await store.admin.beach({ now: clock() }, { beachId: id });
    if (!row) fail(404, 'no such beach');
    return row!;
  };

  api.get('/beaches', async (c) => {
    const q = (c.req.query('q') ?? '').trim().slice(0, 80);
    const limit = Math.min(100, Math.max(1, Number(c.req.query('limit') ?? 50) | 0));
    const offset = Math.min(100000, Math.max(0, Number(c.req.query('offset') ?? 0) | 0));
    const filter = c.req.query('filter') ?? '';
    const rows = await store.admin.searchBeaches({ now: clock() }, { query: q, limit, offset, filter });
    return c.json({ beaches: rows.slice(0, limit).map(beachJson), more: rows.length > limit });
  });

  api.get('/beaches/:id', async (c) => {
    const b = await beachById(c.req.param('id'));
    const { others, requests, checkpoints, favoritedBy } = await store.admin.beachDetail(
      { now: clock() },
      { beachId: b.id, ownerId: b.owner_id },
    );
    return c.json({
      beach: beachJson(b),
      ownerBeaches: others.map((o) => ({ id: o.id, code: o.code, name: o.name, home: o.home })),
      requests: requests.map((r) => ({ dir: r.dir, side: r.side, code: r.code, createdAt: Number(r.created_at) })),
      checkpoints: checkpoints.map((k) => ({ id: k.id, name: k.name, kind: k.kind, createdAt: Number(k.created_at) })),
      favoritedBy,
    });
  });

  // rename (an unkind name) and/or take off / put back on the shore
  api.patch('/beaches/:id', async (c) => {
    const b = await beachById(c.req.param('id'));
    const p = await body<{ name?: unknown; onShore?: unknown }>(c);
    const changes: Record<string, unknown> = {};
    if (p.name !== undefined) {
      const name = String(p.name).trim().slice(0, 30);
      await store.admin.updateBeach({ now: clock() }, { beachId: b.id, name });
      changes.name = { from: b.name, to: name };
    }
    if (p.onShore !== undefined) {
      if (typeof p.onShore !== 'boolean') fail(400, 'onShore must be true or false');
      await store.admin.updateBeach({ now: clock() }, { beachId: b.id, onShore: p.onShore as boolean });
      changes.onShore = p.onShore;
    }
    if (!Object.keys(changes).length) fail(400, 'nothing to change');
    await audit(c.get('actor'), 'beach.update', 'beach', b.id, changes);
    return c.json({ beach: beachJson(await beachById(b.id)) });
  });

  // a new code: the old one stops working (a code shared somewhere it shouldn't be)
  api.post('/beaches/:id/new-code', async (c) => {
    const b = await beachById(c.req.param('id'));
    for (let attempt = 0; attempt < 5; attempt++) {
      const code = newBeachCode();
      try {
        await store.admin.setBeachCode({ now: clock() }, { beachId: b.id, code, home: b.home, ownerId: b.owner_id });
        await audit(c.get('actor'), 'beach.new_code', 'beach', b.id, { from: b.code, to: code });
        return c.json({ beach: beachJson(await beachById(b.id)) });
      } catch (e) {
        if ((e as { code?: string }).code !== '23505') throw e; // a collision: try another
      }
    }
    return fail(500, 'could not make a new code');
  });

  // part two neighbors (both ends of the link go)
  api.post('/beaches/:id/unlink', async (c) => {
    const b = await beachById(c.req.param('id'));
    const { side } = await body<{ side?: Side }>(c);
    if (!side || !SIDES.includes(side)) fail(400, 'side must be left or right');
    if (!(await store.admin.unlinkBeach({ now: clock() }, { beachId: b.id, side: side! }))) fail(404, `no neighbor on the ${side}`);
    await audit(c.get('actor'), 'beach.unlink', 'beach', b.id, { side, code: side === 'left' ? b.left_code : b.right_code });
    return c.json({ beach: beachJson(await beachById(b.id)) });
  });

  // Wipe the sand (the owner's app starts it fresh). What was there becomes
  // the beach's "before" checkpoint, so the owner can put it back. The
  // epoch goes up, so a device still showing the old sand can't save it back.
  api.post('/beaches/:id/clear', async (c) => {
    const b = await beachById(c.req.param('id'));
    if (b.bytes === null) fail(409, 'that beach has no sand yet');
    const current = await store.admin.beachSand({ now: clock() }, { beachId: b.id });
    let before: { items: Record<string, number>; objects: number } = { items: {}, objects: 0 };
    try {
      before = inspectBlob(toBytes(current!.sand));
    } catch (e) {
      if (!(e instanceof BadBlob)) throw e; // an unreadable save: keep it, uncounted
    }
    const now = clock();
    const undo = await store.admin.clearBeach(
      { now },
      { beachId: b.id, checkpointId: crypto.randomUUID(), itemsJson: JSON.stringify(before.items), objects: before.objects },
    );
    await audit(c.get('actor'), 'beach.clear', 'beach', b.id, { checkpoint: undo, bytes: b.bytes });
    return c.json({ beach: beachJson(await beachById(b.id)), checkpoint: undo });
  });

  // Remove a beach that isn't someone's home (a home beach goes only with its account).
  // Saga-blocked (plan §5.4 cascade): stays raw SQL until the delete saga.
  api.delete('/beaches/:id', async (c) => {
    const b = await beachById(c.req.param('id'));
    if (b.home) fail(409, "a home beach can't be removed");
    // links, requests and favorites go with it (ON DELETE CASCADE)
    const rows = await db.query('DELETE FROM beach WHERE id = $1 AND NOT home RETURNING id', [b.id]);
    if (!rows.length) fail(409, "a home beach can't be removed");
    await audit(c.get('actor'), 'beach.delete', 'beach', b.id, { code: b.code, name: b.name, owner: b.owner_id });
    return c.body(null, 204);
  });

  // ---------------------------------------------------------------- users, ledger corrections, refunds
  api.get('/users', async (c) => {
    const q = (c.req.query('q') ?? '').trim().slice(0, 80);
    const limit = Math.min(100, Math.max(1, Number(c.req.query('limit') ?? 50) | 0));
    const offset = Math.min(100000, Math.max(0, Number(c.req.query('offset') ?? 0) | 0));
    const rows = await createPgStore(db).admin.searchUsers({ now: clock() }, { query: q, limit, offset });
    return c.json({
      users: rows.slice(0, limit).map((u) => ({
        id: u.id,
        name: u.name,
        email: u.email,
        provider: u.provider,
        bucks: centsToBucks(Number(u.credit_cents)),
        debt: centsToBucks(Number(u.creator_credit_debt_cents)),
        beaches: u.beaches,
        purchases: u.purchases,
        createdAt: Number(u.created_at),
      })),
      more: rows.length > limit,
    });
  });

  api.get('/users/:id', async (c) => {
    const id = c.req.param('id');
    if (!UUID.test(id)) fail(404, 'no such user');
    const detail = await createPgStore(db).admin.userDetail({ now: clock() }, { userId: id });
    if (!detail) fail(404, 'no such user');
    const u = detail!.user;
    return c.json({
      user: {
        id: u!.id,
        name: u!.name,
        email: u!.email,
        provider: u!.provider,
        bucks: centsToBucks(Number(u!.credit_cents)),
        debt: centsToBucks(Number(u!.creator_credit_debt_cents)),
        createdAt: Number(u!.created_at),
      },
      beaches: detail!.beaches.map((b) => ({ id: b.id, code: b.code, name: b.name, home: b.home, onShore: b.on_shore })),
      ledger: detail!.ledger.map((r) => ({
        id: Number(r.id),
        kind: r.kind,
        bucks: Math.sign(Number(r.amount_cents)) * centsToBucks(Math.abs(Number(r.amount_cents))),
        what: ledgerLabel(r),
        ref: r.ref,
        at: Number(r.created_at),
      })),
      purchases: detail!.purchases.map((p) => {
        const prod = storeProductById(p.product_id);
        return {
          id: String(p.id),
          store: p.store,
          transactionId: p.transaction_id,
          productId: p.product_id,
          productName: prod?.name ?? p.product_id,
          bucks: prod ? bucksIn(prod) : 0,
          promoCode: p.promo_code,
          bonusBucks: p.bonus_cents === null ? 0 : centsToBucks(Number(p.bonus_cents)),
          environment: p.environment,
          purchasedAt: Number(p.purchased_at),
          grantedAt: Number(p.granted_at),
          refundedAt: p.refunded_at === null ? null : Number(p.refunded_at),
        };
      }),
      promos: [],
    });
  });

  // Make a correction to a user's ledger (+bb adds credit paying off debt
  // first; -bb debits balance with any remainder becoming debt) or issue a
  // bb refund.
  api.post('/users/:id/ledger', async (c) => {
    const id = c.req.param('id');
    if (!UUID.test(id)) fail(404, 'no such user');
    const p = await body<{ bucks?: number; kind?: string; reason?: string }>(c);
    const bucks = Math.trunc(Number(p.bucks ?? NaN));
    if (!Number.isInteger(bucks) || bucks === 0 || Math.abs(bucks) > 100000) {
      fail(400, 'bucks must be a non-zero whole number between -100000 and 100000');
    }
    const kind = p.kind === undefined ? 'admin_adjustment' : p.kind;
    if (kind !== 'admin_adjustment' && kind !== 'admin_refund') fail(400, 'kind must be admin_adjustment or admin_refund');
    if (kind === 'admin_refund' && bucks < 0) fail(400, 'a bb refund must be a positive amount');
    const reason = String(p.reason ?? '').trim().slice(0, 200);
    if (!reason) fail(400, 'reason is required');

    const now = clock();
    const actor = c.get('actor');
    const result = await store.admin.adjustLedger({ now }, { userId: id, bucks, kind, reason, actor });
    if (result === 'not-found') fail(404, 'no such user');
    return c.json({ user: { id, ...(result as { after: object }).after }, bucks, kind, reason });
  });

  // Forgive some or all of a user's refund debt without minting extra balance.
  api.post('/users/:id/forgive-debt', async (c) => {
    const id = c.req.param('id');
    if (!UUID.test(id)) fail(404, 'no such user');
    const p = await body<{ bucks?: number | null; reason?: string }>(c);
    const reason = String(p.reason ?? '').trim().slice(0, 200);
    if (!reason) fail(400, 'reason is required');
    const requested = p.bucks == null ? null : Math.trunc(Number(p.bucks));
    if (requested !== null && (!Number.isInteger(requested) || requested <= 0 || requested > 100000)) {
      fail(400, 'bucks must be a positive whole number');
    }
    const actor = c.get('actor');
    const result = await store.admin.forgiveDebt({ now: clock() }, { userId: id, requestedBucks: requested, reason, actor });
    if (result === 'not-found') fail(404, 'no such user');
    if (result === 'no-debt') fail(409, 'user has no debt');
    const done = result as { after: object; forgiven: number };
    return c.json({ user: { id, ...done.after }, forgiven: done.forgiven, reason });
  });

  // Issue a refund on a recorded real-money purchase: marks it refunded,
  // expires any granted items, reverses creator credit, and claws back the
  // pack's bb plus any promo bonus bb.
  api.post('/purchases/:id/refund', async (c) => {
    const id = c.req.param('id');
    if (!/^\d+$/.test(id)) fail(404, 'no such purchase');
    const p = (await c.req.json().catch(() => ({}))) as { reason?: string };
    const reason = String(p.reason ?? '').trim().slice(0, 200);
    const now = clock();
    const actor = c.get('actor');
    const result = await store.admin.refundPurchase({ now }, { purchaseId: id, reason, actor });
    if (result === 'not-found') fail(404, 'no such purchase');
    if (result === 'already-refunded') fail(409, 'that purchase is already refunded');
    return c.json(result);
  });

  // ---- reports: notes players reported (docs/INBOX_NOTIFICATIONS.md, "Safety")
  api.get('/reports', async (c) => {
    const open = c.req.query('all') !== '1';
    const rows = await store.admin.listReports({ now: clock() }, { open });
    return c.json({
      reports: rows.map((r) => ({
        id: Number(r.id),
        noteId: Number(r.note_id),
        note: r.body,
        hidden: r.hidden_at !== null,
        reason: r.reason,
        at: Number(r.created_at),
        resolvedAt: r.resolved_at === null ? null : Number(r.resolved_at),
        resolution: r.resolution,
        resolvedBy: r.resolved_by,
        from: r.from_name === null
          ? null
          : {
              id: r.from_id,
              name: r.from_name,
              email: r.from_email,
              code: r.from_code,
              // their notes are suspended until then (null: they aren't)
              notesSuspendedUntil: r.from_suspended_until !== null && Number(r.from_suspended_until) > clock() ? Number(r.from_suspended_until) : null,
            },
        to: { name: r.to_name, code: r.to_code },
        senderReports: Number(r.sender_reports),
      })),
    });
  });

  // hide the note (the recipient's inbox then says it was removed) or dismiss
  // the report; either way every open report on that note is closed
  // Suspend a sender's notes (specs/tla/NoteSuspension.tla): for `days`, and
  // with `hide`, every note of theirs still shown is hidden too. One
  // transaction, the user row first: a visit checks the suspension under that
  // row's lock, so no note of theirs lands after this commits.
  const SUSPEND_DAYS = [1, 7, 30, 365];
  api.post('/senders/:id/suspend-notes', async (c) => {
    const id = c.req.param('id');
    if (!UUID_PATTERN.test(id)) fail(404, 'no such player');
    const { days, hide } = await body<{ days?: number; hide?: boolean }>(c);
    if (!SUSPEND_DAYS.includes(Number(days))) fail(400, `days is one of ${SUSPEND_DAYS.join(', ')}`);
    const now = clock();
    const until = now + Number(days) * 86400000;
    const actor = c.get('actor');
    const result = await createPgStore(db).admin.suspendNotes(
      { now },
      { userId: id, until, hide: hide === true, actor, days: Number(days) },
    );
    if (result === 'not-found') fail(404, 'no such player');
    return c.json({ id, notesSuspendedUntil: until, hidden: (result as { hidden: number }).hidden });
  });
  api.post('/senders/:id/lift-notes', async (c) => {
    const id = c.req.param('id');
    if (!UUID_PATTERN.test(id)) fail(404, 'no such player');
    const actor = c.get('actor');
    const result = await createPgStore(db).admin.liftNotes({ now: clock() }, { userId: id, actor });
    if (result === 'not-found') fail(404, 'no such player');
    return c.json({ id, notesSuspendedUntil: null });
  });

  // ---------------------------------------------------------------- system messages
  // One message to every player's inbox, pushed to those with "news" on
  // (specs/tla/SystemMessages.tla). At most one a UTC day, and a retried
  // request never sends twice: one statement, whose INSERT ... ON CONFLICT
  // (Saga-blocked fan-out, plan §5.4: stays raw SQL until the saga.)
  // on the unique day and request id decides, and writes the inbox rows
  // only from what it inserted.
  api.post('/system-messages', async (c) => {
    const { text, requestId } = await body<{ text?: string; requestId?: string }>(c);
    const words = typeof text === 'string' ? text.trim().replace(/\s+/g, ' ') : '';
    if (!words || [...words].length > 140) fail(400, 'a message is 1 to 140 characters');
    if (typeof requestId !== 'string' || !UUID_PATTERN.test(requestId)) fail(400, 'a requestId (a UUID) is needed');
    const now = clock();
    const day = new Date(now).toISOString().slice(0, 10);
    const actor = c.get('actor');
    const rows = await db.query<{ id: string | null; n: string }>(
      `WITH m AS (
         INSERT INTO system_messages (day, request_id, text, created_by, created_at) VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT DO NOTHING
         RETURNING id
       ), r AS (
         INSERT INTO inbox (user_id, kind, payload, created_at)
         SELECT u.id, 'system', jsonb_build_object('text', $3::text, 'message', (SELECT id FROM m)), $5 FROM users u
          WHERE EXISTS (SELECT 1 FROM m)
         RETURNING 1
       )
       SELECT (SELECT id FROM m) AS id, (SELECT COUNT(*) FROM r) AS n`,
      [day, requestId, words, actor, now],
    );
    const id = rows[0]?.id;
    if (!id) {
      const same = (await db.query('SELECT 1 FROM system_messages WHERE request_id = $1', [requestId])).length > 0;
      fail(409, same ? 'that message was already sent' : 'one message a day: today’s has been sent');
    }
    await audit(actor, 'system.send', 'system_message', String(id), { day, recipients: Number(rows[0].n), text: words });
    return c.json({ id: Number(id), day, recipients: Number(rows[0].n) });
  });

  api.get('/system-messages', async (c) => {
    const rows = await store.admin.listSystemMessages({ now: clock() });
    return c.json({ messages: rows.map((r) => ({ id: Number(r.id), day: r.day, text: r.text, by: r.created_by, at: Number(r.created_at) })) });
  });

  api.post('/reports/:id/resolve', async (c) => {
    const id = Number(c.req.param('id'));
    if (!Number.isSafeInteger(id)) fail(404, 'no such report');
    const { action } = (await c.req.json().catch(() => ({}))) as { action?: string };
    if (action !== 'hide' && action !== 'dismiss') fail(400, 'action is hide or dismiss');
    const now = Date.now();
    const actor = c.get('actor');
    const rep = await store.admin.resolveReport(
      { now },
      { reportId: id, action: action as 'hide' | 'dismiss', actor, now, auditNow: clock() },
    );
    if (!rep) fail(404, 'no such report');
    return c.json({ id, resolution: action === 'hide' ? 'hidden' : 'dismissed' });
  });

  api.get('/audit', async (c) => {
    const rows = await store.admin.listAudit({ now: clock() });
    return c.json({
      audit: rows.map((r) => ({
        actor: r.actor,
        action: r.action,
        target: `${r.target_type}:${r.target_id}`,
        detail: typeof r.detail === 'string' ? JSON.parse(r.detail) : r.detail,
        at: Number(r.created_at),
      })),
    });
  });

  app.route('/api', api);
  return app;
}
