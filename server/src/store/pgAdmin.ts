// Postgres admin commands (plan §3, #330): SQL moved verbatim from
// adminApp.ts — wave 5 bounded subset (user search/detail incl.
// ledger, audit append, note suspension toggle) and wave 8 remainder
// (sessions, stats, gift-card/promo admin, redemptions/referrals/
// bucks, beach admin, ledger adjustment/forgiveness/refund, reports,
// system-message/audit lists). HTTP, validation, and JSON shaping
// stay in adminApp.ts; the system-message fan-out and admin beach
// delete are the §5.4 sagas in pgDelete.ts. Suspension and
// on_shore are privacy-authoritative (§2.7): PG-served until
// cutover, and audit lines commit in the same transaction as the
// action where they did before.

import { BUCK, centsToBucks } from '../bucks.js';
import type { Db } from '../db.js';
import { pgMoneyClawBack, pgMoneyCredit } from './pgEconomy.js';
import { pgRevokePurchaseById } from './pgPayments.js';
import type {
  AdminBeachRow, AdminLedgerRow, AdminPurchaseRow, AdminQueries, AdminUserRow,
} from './store.js';
import { stubArea } from './stubs.js';

// Verbatim from adminApp.ts (beach search/detail/update flows).
const BEACH_COLS = `b.id, b.code, b.name, b.home, b.on_shore, b.location, b.nx, b.ny, b.version, b.epoch, b.updated_at, b.created_at,
       octet_length(b.sand) AS bytes, b.items, b.owner_id, u.name AS owner_name, u.email AS owner_email, u.provider AS owner_provider,
       (SELECT nb.code FROM neighbors n JOIN beach nb ON nb.id = n.neighbor_beach_id WHERE n.beach_id = b.id AND n.side = 'left') AS left_code,
       (SELECT nb.code FROM neighbors n JOIN beach nb ON nb.id = n.neighbor_beach_id WHERE n.beach_id = b.id AND n.side = 'right') AS right_code`;
const BEACH_FROM = `beach b JOIN users u ON u.id = b.owner_id`;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function pgAdmin(db: Db): Omit<AdminQueries, 'deleteBeach' | 'sendSystemMessage'> {
  const audit: AdminQueries['audit'] = async (ctx, { actor, action, targetType, targetId, detail }) => {
    // Verbatim from adminApp's audit helper; detail must never hold a
    // gift card code.
    await db.query('INSERT INTO admin_audit (actor, action, target_type, target_id, detail, created_at) VALUES ($1, $2, $3, $4, $5, $6)', [
      actor,
      action,
      targetType,
      targetId,
      JSON.stringify(detail),
      ctx.now,
    ], 'admin.audit');
  };
  return {
    ...stubArea('admin'),
    // Verbatim from GET /users (adminApp.ts): substring name/email,
    // exact beach code / user id when the query has those shapes.
    // Returns limit+1 rows; the caller slices and flags `more`.
    searchUsers: async (_ctx, { query: q, limit, offset }) => {
      const where: string[] = [];
      const args: unknown[] = [];
      if (q) {
        const code = q.toUpperCase().replace(/[^A-Z0-9]/g, '');
        args.push(`%${q.replace(/[\\%_]/g, (m) => `\\${m}`)}%`);
        const like = `$${args.length}`;
        const parts = [`u.name ILIKE ${like}`, `u.email ILIKE ${like}`];
        if (code.length === 6) {
          args.push(code);
          parts.push(`EXISTS (SELECT 1 FROM beach b WHERE b.owner_id = u.id AND b.code = $${args.length})`);
        }
        if (UUID.test(q)) {
          args.push(q);
          parts.push(`u.id = $${args.length}::uuid`);
        }
        where.push(`(${parts.join(' OR ')})`);
      }
      args.push(limit + 1, offset);
      const rows = await db.query<Omit<AdminUserRow, 'beaches' | 'purchases'> & { beaches: string; purchases: string }>(
        `SELECT u.id, u.name, u.email, u.provider, u.credit_cents, u.creator_credit_debt_cents, u.created_at,
                (SELECT COUNT(*) FROM beach b WHERE b.owner_id = u.id) AS beaches,
                (SELECT COUNT(*) FROM purchases p WHERE p.user_id = u.id) AS purchases
           FROM users u
          ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
          ORDER BY u.created_at DESC, u.id
          LIMIT $${args.length - 1} OFFSET $${args.length}`,
        args,
        'admin.searchUsers',
      );
      return rows.map((u) => ({ ...u, beaches: Number(u.beaches), purchases: Number(u.purchases) }));
    },
    // Verbatim from GET /users/:id (adminApp.ts): user, then beaches /
    // ledger / purchases in parallel, as today.
    userDetail: async (_ctx, { userId: id }) => {
      const [u] = await db.query<{
        id: string;
        name: string;
        email: string | null;
        provider: string;
        credit_cents: number;
        creator_credit_debt_cents: number;
        created_at: string;
      }>('SELECT id, name, email, provider, credit_cents, creator_credit_debt_cents, created_at FROM users WHERE id = $1', [id], 'admin.userDetail');
      if (!u) return null;
      const [beaches, ledger, purchases] = await Promise.all([
        db.query<{ id: string; code: string; name: string; home: boolean; on_shore: boolean }>(
          'SELECT id, code, name, home, on_shore FROM beach WHERE owner_id = $1 ORDER BY home DESC, created_at',
          [id],
          'admin.userDetail',
        ),
        db.query<AdminLedgerRow>(
          `SELECT l.id, l.kind, l.amount_cents, l.ref, l.created_at,
                  p.product_id,
                  (SELECT SUM(t.quantity) FROM trade_ins t
                    WHERE l.kind = 'trade_in' AND t.user_id = l.user_id AND t.item_id = l.ref AND t.created_at = l.created_at) AS traded,
                  u2.name AS who
             FROM credit_ledger l
             LEFT JOIN purchases p ON l.kind IN ('pack', 'pack_refund') AND l.ref = 'purchase:' || p.id::text
             LEFT JOIN users u2 ON l.kind = 'invite_bonus'
                               AND u2.id::text = substring(l.ref FROM '^invited(?:_by)?:(.*)$')
            WHERE l.user_id = $1
            ORDER BY l.created_at DESC, l.id DESC
            LIMIT 200`,
          [id],
          'admin.userDetail',
        ),
        db.query<AdminPurchaseRow>(
          `SELECT p.id, p.store, p.transaction_id, p.product_id, p.environment, p.purchased_at, p.granted_at, p.refunded_at,
                  a.code AS promo_code, a.bonus_cents
             FROM purchases p
             LEFT JOIN promo_uses a ON a.purchase_id = p.id
            WHERE p.user_id = $1
            ORDER BY p.granted_at DESC, p.id DESC
            LIMIT 100`,
          [id],
          'admin.userDetail',
        ),
      ]);
      return { user: u, beaches, ledger, purchases };
    },
    audit,
    // Verbatim from POST /senders/:id/suspend-notes (adminApp.ts): one
    // transaction, the user row first — a visit checks the suspension
    // under that row's lock, so no note of theirs lands after this
    // commits. The audit line is part of the command so it commits
    // atomically with the toggle. 'not-found' writes nothing (the old
    // fail(404) rolled back before any write).
    suspendNotes: async (ctx, { userId: id, until, hide, actor, days }) => {
      let hidden: number | null = null;
      await db.withTransaction(async (tx) => {
        const u = await tx.query('UPDATE users SET notes_suspended_until = $2 WHERE id = $1 RETURNING id', [id, until], 'admin.suspendNotes');
        if (u.length === 0) return;
        const h = hide ? await tx.query('UPDATE notes SET hidden_at = $2 WHERE from_id = $1 AND hidden_at IS NULL RETURNING id', [id, ctx.now], 'admin.suspendNotes') : [];
        await pgAdmin(tx).audit(ctx, { actor, action: 'notes.suspend', targetType: 'user', targetId: id, detail: { days, until, hidden: h.length } });
        hidden = h.length;
      });
      return hidden === null ? ('not-found' as const) : { hidden };
    },
    // Verbatim from POST /senders/:id/lift-notes (adminApp.ts).
    liftNotes: async (ctx, { userId: id, actor }) => {
      let lifted = false;
      await db.withTransaction(async (tx) => {
        const u = await tx.query('UPDATE users SET notes_suspended_until = NULL WHERE id = $1 RETURNING id', [id], 'admin.liftNotes');
        if (u.length === 0) return;
        await pgAdmin(tx).audit(ctx, { actor, action: 'notes.lift', targetType: 'user', targetId: id, detail: {} });
        lifted = true;
      });
      return lifted ? ('lifted' as const) : ('not-found' as const);
    },

    // ---- wave 8: admin remainder (verbatim from adminApp.ts) ----
    sessionByTokenHash: async (_ctx, { tokenHash }) => {
      const rows = await db.query<{ email: string; expires_at: string }>('SELECT email, expires_at FROM admin_sessions WHERE token_hash = $1', [
        tokenHash,
      ], 'admin.sessionByTokenHash');
      return rows[0] ?? null;
    },
    startSession: async (_ctx, { tokenHash, email, createdAt, expiresAt }) => {
      await db.query('INSERT INTO admin_sessions (token_hash, email, created_at, expires_at) VALUES ($1, $2, $3, $4)', [
        tokenHash,
        email,
        createdAt,
        expiresAt,
      ], 'admin.startSession');
      await db.query('DELETE FROM admin_sessions WHERE expires_at < $1', [createdAt], 'admin.startSession');
    },
    endSession: async (_ctx, { tokenHash }) => {
      await db.query('DELETE FROM admin_sessions WHERE token_hash = $1', [tokenHash], 'admin.endSession');
    },
    submissionFile: async (_ctx, { id, file }) => {
      const [row] = await db.query<{ filename: string | null; bytes: unknown }>(
        `SELECT CASE $2 WHEN 'original' THEN asset_filename WHEN 'replacement' THEN replacement_filename
            ELSE CASE preview_mime WHEN 'image/png' THEN 'preview.png' ELSE 'preview.jpg' END END AS filename,
            CASE $2 WHEN 'original' THEN asset_bytes WHEN 'replacement' THEN replacement_bytes ELSE preview_bytes END AS bytes
         FROM item_submissions WHERE id = $1`, [id, file], 'admin.submissionFile',
      );
      return row ?? null;
    },
    stats: async (ctx) => {
      const dayAgo = ctx.now - 86400000;
      const rows = await db.query<Record<string, string>>(
        `SELECT (SELECT COUNT(*) FROM users) AS users,
                (SELECT COUNT(*) FROM beach) AS beaches,
                (SELECT COUNT(*) FROM beach WHERE sand IS NOT NULL) AS built,
                (SELECT COUNT(*) FROM beach WHERE NOT on_shore) AS hidden,
                (SELECT COUNT(*) FROM beach WHERE updated_at > $1) AS active_day,
                (SELECT COUNT(*) FROM neighbors) / 2 AS links`,
        [dayAgo],
        'admin.stats',
      );
      const r = rows[0];
      return {
        users: Number(r.users),
        beaches: Number(r.beaches),
        built: Number(r.built),
        hidden: Number(r.hidden),
        activeDay: Number(r.active_day),
        links: Number(r.links),
      };
    },
    listGiftCards: async () => {
      return db.query(
        `SELECT g.id, g.amount_cents, g.status, g.issued_at, g.expires_at, g.redeemed_at, g.note, u.name AS redeemed_name
           FROM gift_cards g LEFT JOIN users u ON u.id = g.redeemed_by ORDER BY g.issued_at DESC LIMIT 100`,
        [],
        'admin.listGiftCards',
      );
    },
    disableGiftCard: async (_ctx, { id }) => {
      const rows = await db.query<{ id: string }>("UPDATE gift_cards SET status = 'disabled' WHERE id = $1 AND status = 'active' RETURNING id", [id], 'admin.disableGiftCard');
      return Boolean(rows[0]);
    },
    createPromo: async (ctx, { code, kind, value, appliesTo, maxUses, expiresAt }) => {
      await db.query(
        'INSERT INTO promo_codes (code, kind, value, applies_to, max_uses, active, created_at, expires_at) VALUES ($1, $2, $3, $4, $5, true, $6, $7)',
        [code, kind, value, appliesTo, maxUses, ctx.now, expiresAt],
        'admin.createPromo',
      );
    },
    listPromos: async () => {
      return db.query(
        'SELECT code, kind, value, applies_to, max_uses, uses, active, created_at, expires_at FROM promo_codes ORDER BY created_at DESC LIMIT 100',
        [],
        'admin.listPromos',
      );
    },
    disablePromo: async (_ctx, { code }) => {
      const rows = await db.query<{ code: string }>('UPDATE promo_codes SET active = false WHERE code = $1 AND active RETURNING code', [code], 'admin.disablePromo');
      return Boolean(rows[0]);
    },
    redemptions: async () => {
      const cards = await db.query<{ id: string; amount_cents: number; redeemed_at: string; note: string; redeemed_name: string | null }>(
        `SELECT g.id, g.amount_cents, g.redeemed_at, g.note, u.name AS redeemed_name
           FROM gift_cards g JOIN users u ON u.id = g.redeemed_by WHERE g.status = 'redeemed' ORDER BY g.redeemed_at DESC LIMIT 50`,
        [],
        'admin.redemptions',
      );
      const promos = await db.query<{ code: string; product_id: string | null; discount_cents: number; bonus_cents: number | null; purchase_id: string | null; created_at: string; user_name: string | null }>(
        `SELECT p.code, p.product_id, p.discount_cents, p.bonus_cents, p.purchase_id, p.created_at, u.name AS user_name
           FROM promo_uses p JOIN users u ON u.id = p.user_id ORDER BY p.created_at DESC LIMIT 50`,
        [],
        'admin.redemptions',
      );
      const ledger = await db.query<{ kind: string; amount_cents: number; ref: string; created_at: string; user_name: string | null }>(
        `SELECT l.kind, l.amount_cents, l.ref, l.created_at, u.name AS user_name
           FROM credit_ledger l JOIN users u ON u.id = l.user_id ORDER BY l.created_at DESC LIMIT 50`,
        [],
        'admin.redemptions',
      );
      return { cards, promos, ledger };
    },
    referrals: async (_ctx, { query: q, offset, dayAgo }) => {
      const like = `%${q.replace(/[\\%_]/g, (m) => '\\' + m)}%`;
      const rows = await db.query<{
        created_at: string;
        qualified_at: string | null;
        reward_rank: number | null;
        reward_item: string | null;
        bonus_bucks: number | null;
        code: string;
        inviter_id: string;
        inviter_name: string;
        inviter_email: string | null;
        invitee_id: string;
        invitee_name: string;
        invitee_email: string | null;
        invitee_provider: string;
        invitee_joined: string;
      }>(
        `SELECT r.created_at, r.qualified_at, r.reward_rank, r.reward_item, r.bonus_bucks, r.code,
                a.id AS inviter_id, a.name AS inviter_name, a.email AS inviter_email,
                b.id AS invitee_id, b.name AS invitee_name, b.email AS invitee_email, b.provider AS invitee_provider, b.created_at AS invitee_joined
           FROM referrals r JOIN users a ON a.id = r.inviter_id JOIN users b ON b.id = r.invitee_id
          WHERE $1 = '' OR a.name ILIKE $2 OR a.email ILIKE $2 OR b.name ILIKE $2 OR b.email ILIKE $2 OR r.code ILIKE $2
             OR a.id::text = $1 OR b.id::text = $1
          ORDER BY r.created_at DESC, r.invitee_id
          LIMIT 51 OFFSET $3`,
        [q, like, offset],
        'admin.referrals',
      );
      const top = await db.query<{ id: string; name: string; email: string | null; n: string; settled: string; day: string; same_provider: string; rewarded: string }>(
        `SELECT a.id, a.name, a.email, COUNT(*) AS n,
                COUNT(r.qualified_at) AS settled,
                COUNT(*) FILTER (WHERE r.created_at > $1) AS day,
                COUNT(*) FILTER (WHERE b.provider = a.provider) AS same_provider,
                COUNT(r.reward_rank) AS rewarded
           FROM referrals r JOIN users a ON a.id = r.inviter_id JOIN users b ON b.id = r.invitee_id
          GROUP BY a.id, a.name, a.email
          ORDER BY COUNT(*) DESC, MAX(r.created_at) DESC
          LIMIT 20`,
        [dayAgo],
        'admin.referrals',
      );
      const totals = (
        await db.query<{ n: string; settled: string; day: string }>(
          `SELECT COUNT(*) AS n, COUNT(qualified_at) AS settled, COUNT(*) FILTER (WHERE created_at > $1) AS day FROM referrals`,
          [dayAgo],
          'admin.referrals',
        )
      )[0];
      return { rows, top, totals };
    },
    bucks: async (_ctx, { query: q, offset, now }) => {
      const like = `%${q.replace(/[\\%_]/g, (m) => '\\' + m)}%`;
      const totals = (
        await db.query<{ day_n: string; day_cents: string | null; week_n: string; week_cents: string | null; debtors: string; debt: string | null; balance: string | null }>(
          `SELECT (SELECT COUNT(*) FROM trade_ins WHERE created_at > $1) AS day_n,
                  (SELECT SUM(value_cents) FROM trade_ins WHERE created_at > $1) AS day_cents,
                  (SELECT COUNT(*) FROM trade_ins WHERE created_at > $2) AS week_n,
                  (SELECT SUM(value_cents) FROM trade_ins WHERE created_at > $2) AS week_cents,
                  (SELECT COUNT(*) FROM users WHERE creator_credit_debt_cents > 0) AS debtors,
                  (SELECT SUM(creator_credit_debt_cents) FROM users) AS debt,
                  (SELECT SUM(credit_cents) FROM users) AS balance`,
          [now - 86400000, now - 7 * 86400000],
          'admin.bucks',
        )
      )[0];
      const trades = await db.query<{ id: string; item_id: string; quantity: number; value_cents: number; created_at: string; user_id: string; name: string; email: string | null }>(
        `SELECT t.id, t.item_id, t.quantity, t.value_cents, t.created_at, u.id AS user_id, u.name, u.email
           FROM trade_ins t JOIN users u ON u.id = t.user_id
          WHERE $1 = '' OR u.name ILIKE $2 OR u.email ILIKE $2 OR t.item_id ILIKE $2 OR u.id::text = $1
          ORDER BY t.created_at DESC, t.id DESC
          LIMIT 51 OFFSET $3`,
        [q, like, offset],
        'admin.bucks',
      );
      const debts = await db.query<{ id: string; name: string; email: string | null; debt: number; balance: number; last_refund: string | null }>(
        `SELECT u.id, u.name, u.email, u.creator_credit_debt_cents AS debt, u.credit_cents AS balance,
                (SELECT MAX(l.created_at) FROM credit_ledger l WHERE l.user_id = u.id AND l.kind LIKE '%\\_refund') AS last_refund
           FROM users u WHERE u.creator_credit_debt_cents > 0
          ORDER BY u.creator_credit_debt_cents DESC, u.id
          LIMIT 50`,
        [],
        'admin.bucks',
      );
      return { totals, trades, debts };
    },
    beach: async (_ctx, { beachId }) => {
      const row = (await db.query<AdminBeachRow>(`SELECT ${BEACH_COLS} FROM ${BEACH_FROM} WHERE b.id = $1`, [beachId], 'admin.beach'))[0];
      return row ?? null;
    },
    searchBeaches: async (_ctx, { query: q, limit, offset, filter }) => {
      const where: string[] = [];
      const args: unknown[] = [];
      if (q) {
        const code = q.toUpperCase().replace(/[^A-Z0-9]/g, '');
        args.push(`%${q.replace(/[\\%_]/g, (m) => `\\${m}`)}%`);
        const like = `$${args.length}`;
        const parts = [`b.name ILIKE ${like}`, `u.name ILIKE ${like}`, `u.email ILIKE ${like}`];
        if (code.length === 6) {
          args.push(code);
          parts.push(`b.code = $${args.length}`);
        }
        if (UUID.test(q)) {
          args.push(q);
          parts.push(`b.id = $${args.length}::uuid OR b.owner_id = $${args.length}::uuid`);
        }
        where.push(`(${parts.join(' OR ')})`);
      }
      if (filter === 'hidden') where.push('NOT b.on_shore');
      if (filter === 'built') where.push('b.sand IS NOT NULL');
      args.push(limit + 1, offset);
      return db.query<AdminBeachRow>(
        `SELECT ${BEACH_COLS} FROM ${BEACH_FROM} ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
          ORDER BY b.updated_at DESC NULLS LAST, b.created_at DESC, b.id LIMIT $${args.length - 1} OFFSET $${args.length}`,
        args,
        'admin.searchBeaches',
      );
    },
    beachDetail: async (_ctx, { beachId, ownerId }) => {
      const [others, requests, checkpoints, favorites] = await Promise.all([
        db.query<{ id: string; code: string; name: string; home: boolean }>(
          'SELECT id, code, name, home FROM beach WHERE owner_id = $1 AND id <> $2 ORDER BY home DESC, created_at',
          [ownerId, beachId],
          'admin.beachDetail',
        ),
        db.query<{ dir: string; side: string; code: string; created_at: string }>(
          `SELECT 'out' AS dir, r.side, t.code, r.created_at FROM neighbor_requests r JOIN beach t ON t.id = r.to_beach WHERE r.from_beach = $1
           UNION ALL
           SELECT 'in' AS dir, r.side, f.code, r.created_at FROM neighbor_requests r JOIN beach f ON f.id = r.from_beach WHERE r.to_beach = $1
           ORDER BY created_at DESC`,
          [beachId],
          'admin.beachDetail',
        ),
        db.query<{ id: string; name: string; kind: string; created_at: string }>(
          'SELECT id, name, kind, created_at FROM checkpoints WHERE from_beach = $1 ORDER BY created_at DESC LIMIT 20',
          [beachId],
          'admin.beachDetail',
        ),
        db.query<{ n: string }>('SELECT COUNT(*) AS n FROM favorites WHERE beach_id = $1', [beachId], 'admin.beachDetail'),
      ]);
      return { others, requests, checkpoints, favoritedBy: Number(favorites[0]?.n ?? 0) };
    },
    updateBeach: async (_ctx, { beachId, name, onShore }) => {
      if (name !== undefined) {
        await db.query('UPDATE beach SET name = $1 WHERE id = $2', [name, beachId], 'admin.updateBeach');
      }
      if (onShore !== undefined) {
        await db.query('UPDATE beach SET on_shore = $1 WHERE id = $2', [onShore, beachId], 'admin.updateBeach');
      }
    },
    setBeachCode: async (_ctx, { beachId, code, home, ownerId }) => {
      await db.query('UPDATE beach SET code = $1 WHERE id = $2', [code, beachId], 'admin.setBeachCode');
      if (home && beachId === ownerId) await db.query('UPDATE users SET neighbor_code = $1 WHERE id = $2', [code, ownerId], 'admin.setBeachCode').catch(() => {});
    },
    unlinkBeach: async (_ctx, { beachId, side }) => {
      const other = side === 'left' ? 'right' : 'left';
      const rows = await db.query<{ neighbor_beach_id: string }>(
        'DELETE FROM neighbors WHERE (beach_id = $1 AND side = $2) OR (neighbor_beach_id = $1 AND side = $3) RETURNING neighbor_beach_id',
        [beachId, side, other],
        'admin.unlinkBeach',
      );
      return rows.length > 0;
    },
    beachSand: async (_ctx, { beachId }) => {
      const current = (await db.query<{ sand: unknown }>('SELECT sand FROM beach WHERE id = $1', [beachId], 'admin.beachSand'))[0];
      return current ?? null;
    },
    clearBeach: async (ctx, { beachId, checkpointId, itemsJson, objects }) => {
      const rows = await db.query<{ undo: string | null }>(
        `WITH snap AS (
           INSERT INTO checkpoints (id, owner_id, name, kind, source, from_beach, from_name, location, nx, ny, sand, bytes, items, objects, created_at, origin_beach_id)
           SELECT $1, owner_id, $2, 'auto', 'beach', id, name, location, nx, ny, sand, octet_length(sand), $3, $4, $5, id
             FROM beach WHERE id = $6 AND sand IS NOT NULL
           ON CONFLICT (from_beach) WHERE kind = 'auto' DO UPDATE SET
             name = EXCLUDED.name, from_name = EXCLUDED.from_name, location = EXCLUDED.location, nx = EXCLUDED.nx, ny = EXCLUDED.ny,
             sand = EXCLUDED.sand, bytes = EXCLUDED.bytes, items = EXCLUDED.items, objects = EXCLUDED.objects, created_at = EXCLUDED.created_at,
             origin_beach_id = EXCLUDED.origin_beach_id
           RETURNING id
         )
         UPDATE beach SET sand = NULL, items = '{}', version = version + 1, updated_at = $5, epoch = epoch + 1
          WHERE id = $6
         RETURNING (SELECT id FROM snap) AS undo`,
        [checkpointId, 'Before it was cleared', itemsJson, objects, ctx.now, beachId],
        'admin.clearBeach',
      );
      return rows[0]?.undo ?? null;
    },
    // Verbatim from POST /users/:id/ledger: user row locked first,
    // credit/clawBack through the money commands on the tx-bound
    // connection, audit in the same transaction.
    adjustLedger: async (ctx, { userId: id, bucks, kind, reason, actor }) => {
      let out: { before: { bucks: number; debt: number }; after: { bucks: number; debt: number } } | null = null;
      await db.withTransaction(async (tx) => {
        const [before] = await tx.query<{ credit_cents: number; creator_credit_debt_cents: number }>(
          'SELECT credit_cents, creator_credit_debt_cents FROM users WHERE id = $1 FOR NO KEY UPDATE',
          [id],
          'admin.adjustLedger',
        );
        if (!before) return;
        if (bucks > 0) await pgMoneyCredit(tx, { now: ctx.now, actorId: actor }, { userId: id, cents: bucks * BUCK, kind, ref: reason });
        else await pgMoneyClawBack(tx, { now: ctx.now, actorId: actor }, { userId: id, cents: Math.abs(bucks) * BUCK, kind, ref: reason });
        const [after] = await tx.query<{ credit_cents: number; creator_credit_debt_cents: number }>(
          'SELECT credit_cents, creator_credit_debt_cents FROM users WHERE id = $1',
          [id],
          'admin.adjustLedger',
        );
        out = {
          before: { bucks: centsToBucks(Number(before.credit_cents)), debt: centsToBucks(Number(before.creator_credit_debt_cents)) },
          after: { bucks: centsToBucks(Number(after.credit_cents)), debt: centsToBucks(Number(after.creator_credit_debt_cents)) },
        };
        await pgAdmin(tx).audit(ctx, {
          actor,
          action: kind === 'admin_refund' ? 'user.bb_refund' : 'user.ledger_adjustment',
          targetType: 'user',
          targetId: id,
          detail: { bucks, kind, reason, ...out },
        });
      });
      return out ?? ('not-found' as const);
    },
    // Verbatim from POST /users/:id/forgive-debt.
    forgiveDebt: async (ctx, { userId: id, requestedBucks: requested, reason, actor }) => {
      let out: { forgiven: number; before: { bucks: number; debt: number }; after: { bucks: number; debt: number } } | 'no-debt' | null = null;
      await db.withTransaction(async (tx) => {
        const [before] = await tx.query<{ credit_cents: number; creator_credit_debt_cents: number }>(
          'SELECT credit_cents, creator_credit_debt_cents FROM users WHERE id = $1 FOR NO KEY UPDATE',
          [id],
          'admin.forgiveDebt',
        );
        if (!before) return;
        const debtCents = Number(before.creator_credit_debt_cents);
        if (debtCents <= 0) {
          out = 'no-debt';
          return;
        }
        const forgiveCents = requested === null ? debtCents : Math.min(debtCents, requested * BUCK);
        await tx.query('UPDATE users SET creator_credit_debt_cents = creator_credit_debt_cents - $2 WHERE id = $1', [id, forgiveCents], 'admin.forgiveDebt');
        const [after] = await tx.query<{ credit_cents: number; creator_credit_debt_cents: number }>(
          'SELECT credit_cents, creator_credit_debt_cents FROM users WHERE id = $1',
          [id],
          'admin.forgiveDebt',
        );
        const forgiven = centsToBucks(forgiveCents);
        const result = {
          forgiven,
          before: { bucks: centsToBucks(Number(before.credit_cents)), debt: centsToBucks(debtCents) },
          after: { bucks: centsToBucks(Number(after.credit_cents)), debt: centsToBucks(Number(after.creator_credit_debt_cents)) },
        };
        await pgAdmin(tx).audit(ctx, { actor, action: 'user.forgive_debt', targetType: 'user', targetId: id, detail: { reason, ...result } });
        out = result;
      });
      return out ?? ('not-found' as const);
    },
    // Verbatim from POST /purchases/:id/refund: purchase row locked,
    // revoke through pgPayments, audit in the same transaction.
    refundPurchase: async (ctx, { purchaseId: id, reason, actor }) => {
      let out: { purchaseId: string; refundedAt: number; user: { id: string; bucks: number; debt: number } } | 'already-refunded' | null = null;
      await db.withTransaction(async (tx) => {
        const [existing] = await tx.query<{ id: string; refunded_at: string | null }>(
          'SELECT id, refunded_at FROM purchases WHERE id = $1 FOR UPDATE',
          [id],
          'admin.refundPurchase',
        );
        if (!existing) return;
        if (existing.refunded_at !== null) {
          out = 'already-refunded';
          return;
        }
        const revoked = await pgRevokePurchaseById(tx, id, ctx.now);
        if (!revoked) {
          out = 'already-refunded';
          return;
        }
        const [u] = await tx.query<{ credit_cents: number; creator_credit_debt_cents: number }>(
          'SELECT credit_cents, creator_credit_debt_cents FROM users WHERE id = $1',
          [revoked.user_id],
          'admin.refundPurchase',
        );
        const user = {
          id: revoked.user_id,
          bucks: centsToBucks(Number(u?.credit_cents ?? 0)),
          debt: centsToBucks(Number(u?.creator_credit_debt_cents ?? 0)),
        };
        await pgAdmin(tx).audit(ctx, {
          actor,
          action: 'purchase.refund',
          targetType: 'purchase',
          targetId: String(revoked.id),
          detail: {
            userId: revoked.user_id,
            store: revoked.store,
            transactionId: revoked.transaction_id,
            productId: revoked.product_id,
            reason: reason || undefined,
            after: { bucks: user.bucks, debt: user.debt },
          },
        });
        out = { purchaseId: String(revoked.id), refundedAt: ctx.now, user };
      });
      return out ?? ('not-found' as const);
    },
    listReports: async (_ctx, { open }) => {
      return db.query(
        `SELECT r.id, r.note_id, n.body, n.hidden_at, r.reason, r.created_at, r.resolved_at, r.resolution, r.resolved_by,
                f.name AS from_name, f.email AS from_email, fh.code AS from_code, t.name AS to_name, th.code AS to_code,
                f.id AS from_id, f.notes_suspended_until AS from_suspended_until,
                (SELECT COUNT(*) FROM reports r2 JOIN notes n2 ON n2.id = r2.note_id WHERE n2.from_id = n.from_id) AS sender_reports
           FROM reports r
           JOIN notes n ON n.id = r.note_id
           LEFT JOIN users f ON f.id = n.from_id
           LEFT JOIN beach fh ON fh.id = n.from_id
           JOIN users t ON t.id = n.to_id
           LEFT JOIN beach th ON th.id = n.to_id
          WHERE ($1::boolean = false OR r.resolved_at IS NULL)
          ORDER BY r.created_at DESC LIMIT 200`,
        [open],
        'admin.listReports',
      );
    },
    resolveReport: async (_ctx, { reportId: id, action, actor, now, auditNow }) => {
      const rep = (await db.query<{ note_id: string }>('SELECT note_id FROM reports WHERE id = $1', [id], 'admin.resolveReport'))[0];
      if (!rep) return null;
      if (action === 'hide') await db.query('UPDATE notes SET hidden_at = $2 WHERE id = $1 AND hidden_at IS NULL', [rep.note_id, now], 'admin.resolveReport');
      await db.query(
        `UPDATE reports SET resolved_at = $2, resolution = $3, resolved_by = $4 WHERE note_id = $1 AND resolved_at IS NULL`,
        [rep.note_id, now, action === 'hide' ? 'hidden' : 'dismissed', actor],
        'admin.resolveReport',
      );
      await audit({ now: auditNow }, { actor, action: `report.${action}`, targetType: 'note', targetId: String(rep.note_id), detail: { report: id } });
      return { noteId: String(rep.note_id) };
    },
    listSystemMessages: async () => {
      return db.query(
        'SELECT id, day, text, created_by, created_at FROM system_messages ORDER BY created_at DESC LIMIT 30',
        [],
        'admin.listSystemMessages',
      );
    },
    listAudit: async () => {
      return db.query(
        'SELECT actor, action, target_type, target_id, detail, created_at FROM admin_audit ORDER BY created_at DESC, id DESC LIMIT 100',
        [],
        'admin.listAudit',
      );
    },
  } as Omit<AdminQueries, 'deleteBeach' | 'sendSystemMessage'>;
}
