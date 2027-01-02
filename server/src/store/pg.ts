// Postgres BeechStore (plan §3.2): method bodies are the existing SQL moved
// verbatim, executed on the same Db/tx the handler used — a pure refactor
// when call sites migrate, behavior-identical by construction.
//
// Implemented: the Stage 1 exemplars (beaches.byCode, money.balance,
// money.credit — the debt-first credit CTE from bucksDb.creditBalance,
// balance+ledger in one statement), Stage 3 wave 1 reads (beaches.byId,
// accounts.sessionUser, readModels.voteCounts), and wave 2 beaches/social
// (beaches.star/unstar/listFavorites/linkNeighbors, readModels.voteCount/
// myVote/toggleVote), whose call sites are migrated. Everything else
// throws NotImplementedError;
// NOT_IMPLEMENTED_COMMANDS is the tracked list later waves shrink.

import type { Db } from '../db.js';
import { BEACH, NODE, normalizeCode, type NodeRow } from '../shore.js';
import { stubArea } from './stubs.js';
export { FIRESTORE_NOT_IMPLEMENTED_COMMANDS, NOT_IMPLEMENTED_COMMANDS } from './stubs.js';
import type { BeechStore, CommandContext, UnitOfWork } from './store.js';

export function createPgStore(db: Db): BeechStore {
  const store: BeechStore = {
    accounts: {
      ...stubArea('accounts'),
      // Verbatim from requireUser (app.ts): session row joined to its user.
      // Expiry is the caller's call against its clock, as today.
      sessionUser: async (_ctx, { tokenHash }) => {
        const rows = await db.query<{ id: string; name: string; expires_at: string }>(
          'SELECT u.id, u.name, s.expires_at FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = $1',
          [tokenHash],
          'accounts.sessionUser',
        );
        const row = rows[0];
        return row ? { id: row.id, name: row.name, expiresAt: Number(row.expires_at) } : null;
      },
    } as BeechStore['accounts'],
    beaches: {
      ...stubArea('beaches'),
      // Verbatim from shoreGraph().nodeByCode (shore.ts), incl. code
      // normalization and the 6-char guard.
      byCode: async (_ctx, { code: raw }) => {
        const code = normalizeCode(raw ?? '');
        if (code.length !== 6) return null;
        return (await db.query<NodeRow>(`SELECT ${NODE} FROM ${BEACH} WHERE b.code = $1`, [code], 'shore.nodeByCode'))[0] ?? null;
      },
      // Verbatim from shoreGraph().nodeById (shore.ts).
      byId: async (_ctx, { beachId }) =>
        (await db.query<NodeRow>(`SELECT ${NODE} FROM ${BEACH} WHERE b.id = $1`, [beachId], 'shore.nodeById'))[0] ?? null,
      // Verbatim from PUT /favorites/:code (app.ts): favorite + star_first
      // + folded owner inbox row in one statement. ctx.now is the caller's
      // clock reading (was `at`), day its UTC fold key.
      star: async (ctx, { userId, beachId, ownerId, day }) => {
        await db.query(
          `WITH f AS (INSERT INTO favorites (user_id, beach_id, created_at) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING),
                s AS (INSERT INTO star_first (user_id, beach_id, at) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING RETURNING 1)
           INSERT INTO inbox (user_id, kind, actor_id, beach_id, day, created_at)
           SELECT $4, 'star', $1, $2, $5, $3 FROM s
            WHERE NOT EXISTS (SELECT 1 FROM blocks WHERE blocker_id = $4 AND blocked_id = $1)
           ON CONFLICT (user_id, kind, beach_id, day) WHERE day IS NOT NULL
           DO UPDATE SET id = EXCLUDED.id, count = inbox.count + 1, actor_id = EXCLUDED.actor_id, created_at = EXCLUDED.created_at, read_at = NULL`,
          [userId, beachId, ctx.now, ownerId, day],
          'beaches.star',
        );
      },
      // Verbatim from DELETE /favorites/:code (app.ts).
      unstar: async (_ctx, { userId, beachId }) => {
        await db.query('DELETE FROM favorites WHERE user_id = $1 AND beach_id = $2', [userId, beachId], 'beaches.unstar');
      },
      // Verbatim from GET /favorites (app.ts).
      listFavorites: async (_ctx, { userId }) =>
        db.query<NodeRow>(
          `SELECT ${NODE}
             FROM favorites f JOIN ${BEACH} ON b.id = f.beach_id
            WHERE f.user_id = $1 ORDER BY f.created_at DESC LIMIT 200`,
          [userId],
          'beaches.listFavorites',
        ),
      // Verbatim from link() (app.ts), with its two fail(409)s returned as
      // outcomes for the handler to map back to the same messages. One
      // transaction holding both beaches' locks in id order, so an accept
      // and an ask crossing can't end up neighbors on both sides
      // (specs/tla/Neighbors.tla, LinkedOnce); the table's keys catch a
      // side taken in the meantime. Nested transact joins the ambient tx.
      linkNeighbors: async (ctx, { a, side, b }) => {
        const opposite = side === 'left' ? 'right' : 'left';
        // 'already' throws inside the tx (as fail(409) did) and maps to
        // its outcome outside; it writes nothing before the throw, so a
        // composed ambient tx is left healthy. 'taken' is handled at the
        // savepoint below.
        const outcome = (o: 'already') => Object.assign(new Error(o), { outcome: o });
        try {
          return await db.withTransaction(async (tx) => {
            for (const id of [a, b].sort()) await tx.query('SELECT id FROM beach WHERE id = $1 FOR NO KEY UPDATE', [id], 'beaches.linkNeighbors');
            const paired = await tx.query('SELECT 1 FROM neighbors WHERE beach_id = $1 AND neighbor_beach_id = $2', [a, b], 'beaches.linkNeighbors');
            if (paired.length) throw outcome('already');
            // Savepoint around the paired insert: a unique violation
            // aborts the whole transaction in Postgres, so without it a
            // 'taken' outcome swallowed under transact would leave the
            // ambient tx poisoned (25P02 on the next query, or COMMIT
            // silently rolling back the outer writes). Rolling back to
            // the savepoint un-aborts it, so 'taken' returns as an
            // outcome and outer writes survive; standalone, the tx then
            // commits having written nothing.
            await tx.query('SAVEPOINT beech_link_neighbors', [], 'beaches.linkNeighbors');
            try {
              await tx.query(
                `WITH l1 AS (INSERT INTO neighbors (beach_id, side, neighbor_beach_id, created_at) VALUES ($1, $2, $3, $5) RETURNING 1),
                      l2 AS (INSERT INTO neighbors (beach_id, side, neighbor_beach_id, created_at) VALUES ($3, $4, $1, $5) RETURNING 1)
                 SELECT (SELECT COUNT(*) FROM l1) + (SELECT COUNT(*) FROM l2) AS n`,
                [a, side, b, opposite, ctx.now],
                'beaches.linkNeighbors',
              );
            } catch (e) {
              if ((e as { code?: string }).code !== '23505') throw e;
              await tx.query('ROLLBACK TO SAVEPOINT beech_link_neighbors', [], 'beaches.linkNeighbors');
              await tx.query('RELEASE SAVEPOINT beech_link_neighbors', [], 'beaches.linkNeighbors');
              return 'taken' as const;
            }
            await tx.query('RELEASE SAVEPOINT beech_link_neighbors', [], 'beaches.linkNeighbors');
            // requests that can't happen any more: these two, and anyone else
            // asking for the sides now taken
            await tx.query(
              `DELETE FROM neighbor_requests
                WHERE (from_beach = $1 AND (side = $2 OR to_beach = $3)) OR (from_beach = $3 AND (side = $4 OR to_beach = $1))
                   OR (to_beach = $1 AND side = $4) OR (to_beach = $3 AND side = $2)`,
              [a, side, b, opposite],
              'beaches.linkNeighbors',
            );
            return 'linked' as const;
          });
        } catch (e) {
          const o = (e as { outcome?: 'already' }).outcome;
          if (o) return o;
          throw e;
        }
      },
    } as BeechStore['beaches'],
    economy: stubArea('economy') as unknown as BeechStore['economy'],
    money: {
      ...stubArea('money'),
      // Missing user -> {0, 0}: deliberate contract, see store.ts.
      balance: async (_ctx, { userId }) => {
        const rows = await db.query<{ credit_cents: number; creator_credit_debt_cents: number }>(
          'SELECT credit_cents, creator_credit_debt_cents FROM users WHERE id = $1',
          [userId],
          'money.balance',
        );
        return {
          creditCents: Number(rows[0]?.credit_cents ?? 0),
          debtCents: Number(rows[0]?.creator_credit_debt_cents ?? 0),
        };
      },
      // Verbatim from bucksDb.creditBalance (bucksDb.ts): pay debt first,
      // credit the rest, log it — one statement, player row locked.
      // Missing user -> 0, no writes: deliberate contract, see store.ts.
      credit: async (ctx, { userId, cents, kind, ref }) => {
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
          [userId, cents, kind, ref, ctx.now],
          'money.credit',
        );
        return Number(rows[0]?.delta ?? 0);
      },
    } as BeechStore['money'],
    merch: stubArea('merch') as unknown as BeechStore['merch'],
    pets: stubArea('pets') as unknown as BeechStore['pets'],
    comms: stubArea('comms') as unknown as BeechStore['comms'],
    readModels: {
      ...stubArea('readModels'),
      // Verbatim from itemCatalog.voteCounts.
      voteCounts: async () => {
        const rows = await db.query<{ item_id: string; n: string }>(
          'SELECT item_id, COUNT(*) AS n FROM item_votes GROUP BY item_id',
          [],
          'readModels.voteCounts',
        );
        const out: Record<string, number> = {};
        for (const r of rows) out[r.item_id] = Number(r.n);
        return out;
      },
      // Verbatim from itemCatalog.voteCount.
      voteCount: async (_ctx: CommandContext, { itemId }: { itemId: string }) => {
        const rows = await db.query<{ n: string }>('SELECT COUNT(*) AS n FROM item_votes WHERE item_id = $1', [itemId], 'readModels.voteCount');
        return Number(rows[0]?.n ?? 0);
      },
      // Verbatim from itemCatalog.myVote.
      myVote: async (_ctx: CommandContext, { itemId, userId }: { itemId: string; userId: string }) => {
        const rows = await db.query('SELECT 1 FROM item_votes WHERE item_id = $1 AND user_id = $2', [itemId, userId], 'readModels.myVote');
        return rows.length > 0;
      },
      // Verbatim from itemCatalog.toggleVote, incl. its transaction (and
      // today's concurrent-toggle collapse; see store.ts D12 note).
      toggleVote: async (ctx: CommandContext, { itemId, userId }: { itemId: string; userId: string }) =>
        db.withTransaction(async (tx) => {
          const [existing] = await tx.query('SELECT 1 FROM item_votes WHERE item_id = $1 AND user_id = $2', [itemId, userId], 'readModels.toggleVote');
          if (existing) {
            await tx.query('DELETE FROM item_votes WHERE item_id = $1 AND user_id = $2', [itemId, userId], 'readModels.toggleVote');
            return false;
          }
          await tx.query('INSERT INTO item_votes (item_id, user_id, created_at) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING', [itemId, userId, ctx.now], 'readModels.toggleVote');
          return true;
        }),
    } as unknown as BeechStore['readModels'],
    admin: stubArea('admin') as unknown as BeechStore['admin'],
    // One Postgres transaction; nested transact joins it (db.withTransaction
    // semantics). The callback still obeys the purity contract so the same
    // composition is legal on Firestore, where it may re-run.
    transact: <T>(fn: (uow: UnitOfWork) => Promise<T>): Promise<T> =>
      db.withTransaction((tx) => fn(createPgStore(tx))),
    close: () => db.close(),
    stats: db.stats ? () => db.stats!() : undefined,
  };
  return store;
}
