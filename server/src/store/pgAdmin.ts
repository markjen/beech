// Postgres admin commands (plan §3, #330 wave 5, bounded subset): SQL
// moved verbatim from adminApp.ts (user search/detail incl. ledger,
// audit append, note suspension toggle). HTTP, validation, and JSON
// shaping stay in adminApp.ts. Suspension is privacy-authoritative
// (§2.7): PG-served until cutover, and its audit line commits in the
// same transaction as the toggle, as today.

import type { Db } from '../db.js';
import type { AdminLedgerRow, AdminPurchaseRow, AdminQueries, AdminUserRow } from './store.js';
import { stubArea } from './stubs.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function pgAdmin(db: Db): AdminQueries {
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
  } as AdminQueries;
}
