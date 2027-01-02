// Postgres wave 9b commands (plan §3, #330): the final extractable
// remainder — player write lock, dev age/grant, away summary/seen,
// neighbor requests + unlink, code rotation, pier land/lift, copy
// source/write-onto/copy, owned totals. SQL moved verbatim from
// app.ts; pure rules (blob inspection, shortfall, drop-missing) stay
// in checkpoints.ts and are imported, as pgGameplay does. After this
// wave the only raw SQL outside the store is the §5 saga work
// (accountMerge, delete account/beach, system-message fan-out) and
// the migrations runner. Transaction boundaries are today's: pier
// and copy compose inside the caller's asEditor transaction (player
// lock + edit token), so refusals that wrote nothing return outcomes
// and the handler's fail() rolls back exactly as before.

import { toBytes, type Db } from '../db.js';
import { dropMissing, inspectBlob, shortfall } from '../checkpoints.js';
import { BEACH, NODE, normalizeCode, type NodeRow, type Side } from '../shore.js';
import { pgAllowance, pgBeachCount } from './pgBeaches.js';
import { pgItemsElsewhere, pgOwnedCounts, pgPierCounts } from './pgSave.js';
import type {
  Accounts, AwaySummary, Beaches, CommandContext, CopyBeachResult,
  CopySource, Economy,
} from './store.js';

// Verbatim from withPlayerWriteLock + the merge handler's sorted
// two-user lock (app.ts).
export async function pgLockForWrite(db: Db, userId: string): Promise<void> {
  await db.query('SELECT id FROM users WHERE id = $1 FOR NO KEY UPDATE', [userId], 'accounts.lockForWrite');
}

export function pgFinalAccounts(db: Db): Pick<Accounts, 'lockForWrite'> {
  return { lockForWrite: (_ctx, { userId }) => pgLockForWrite(db, userId) };
}

const opposite = (s: Side): Side => (s === 'left' ? 'right' : 'left');

// Verbatim from writeOnto (app.ts): what was there becomes the auto
// "Before ..." checkpoint, epoch bumps. ctx.now is clock() sampled
// where the handler sampled it (after inspecting the current sand).
async function pgWriteOnto(
  db: Db, ctx: CommandContext,
  a: Parameters<Beaches['writeOnto']>[1],
): Promise<{ version: number; epoch: number; updatedAt: number; undo: string | null }> {
  const current = (await db.query<{ sand: unknown }>(
    'SELECT sand FROM beach WHERE id = $1 AND sand IS NOT NULL', [a.targetId], 'beaches.writeOnto',
  ))[0];
  let before: { items: Record<string, number>; objects: number } = { items: {}, objects: 0 };
  if (current) {
    try {
      before = inspectBlob(toBytes(current.sand));
    } catch {
      /* an unreadable old save: keep it, uncounted */
    }
  }
  const now = ctx.nowAfterLock?.() ?? ctx.now;
  const rows = await db.query<{ version: number; epoch: number; undo: string | null }>(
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
     UPDATE beach SET sand = $7, nx = $8, ny = $9, items = $10, version = version + 1, updated_at = $5, epoch = epoch + 1,
            simulated_until = $5,
            copied_from = CASE WHEN $11::boolean THEN $12::uuid ELSE copied_from END,
            copied_from_code = CASE WHEN $11::boolean THEN $13 ELSE copied_from_code END,
            copied_version = CASE WHEN $11::boolean THEN $14::integer ELSE copied_version END
      WHERE id = $6
     RETURNING version, epoch, (SELECT id FROM snap) AS undo`,
    [
      a.checkpointId,
      a.beforeName.slice(0, 80),
      JSON.stringify(before.items),
      before.objects,
      now,
      a.targetId,
      a.bytes,
      a.nx,
      a.ny,
      JSON.stringify(a.placed),
      !!a.copied,
      a.copied?.from ?? null,
      a.copied?.code ?? null,
      a.copied?.version ?? null,
    ],
    'beaches.writeOnto',
  );
  return { version: rows[0].version, epoch: Number(rows[0].epoch), updatedAt: now, undo: rows[0].undo };
}

interface CopySourceRow {
  id: string; owner_id: string; code: string; name: string;
  owner_name: string | null; location: string | null; version: number;
  updated_at: string | null; on_shore: boolean; sand: unknown;
}

// Verbatim from copySource (app.ts), minus its fail(404): null maps
// back to the same 404 in the handler.
async function pgCopySource(db: Db, code: string, me: string): Promise<CopySource | null> {
  const rows = await db.query<CopySourceRow>(
    `SELECT b.id, b.owner_id, b.code, b.name, u.name AS owner_name, b.location, b.version, b.updated_at, b.on_shore, b.sand
       FROM beach b JOIN users u ON u.id = b.owner_id
      WHERE b.code = $1`,
    [normalizeCode(code ?? '')],
    'beaches.copySource',
  );
  const r = rows[0];
  if (!r || r.sand === null || (r.owner_id !== me && !r.on_shore)) return null;
  return {
    id: r.id, ownerId: r.owner_id, code: r.code, name: r.name,
    ownerName: r.owner_name, location: r.location, version: Number(r.version),
    updatedAt: r.updated_at === null ? null : Number(r.updated_at),
    onShore: r.on_shore, sand: toBytes(r.sand),
  };
}

export function pgFinalBeaches(db: Db): Pick<Beaches,
  'ageBeachForDev' | 'awaySummary' | 'markAwaySeen' | 'neighborRequests' |
  'hasNeighborRequest' | 'askNeighbor' | 'neighborRequestSide' |
  'declineNeighborRequest' | 'unlinkNeighbor' | 'rotateCode' |
  'landPier' | 'liftPier' | 'copySource' | 'writeOnto' | 'copyBeach'> {
  return {
    // Verbatim from POST /dev/age-beach (app.ts).
    ageBeachForDev: async (_ctx, { beachId, simulatedUntil }) => {
      await db.query(
        'UPDATE beach SET simulated_until = $2, here_until = NULL WHERE id = $1',
        [beachId, simulatedUntil], 'beaches.ageBeachForDev',
      );
    },
    // Verbatim from away (app.ts).
    awaySummary: async (_ctx, { beachId }): Promise<AwaySummary | null> => {
      const rows = await db.query<{
        from_at: string | null; to_at: string | null; tides: string | null;
        lost: string | null; brought: string | null; n: string;
        checkpoint: string | null;
      }>(
        `SELECT MIN(e.from_at) AS from_at, MAX(e.to_at) AS to_at, SUM(e.tides) AS tides, SUM(e.lost) AS lost, SUM(e.brought) AS brought,
                COUNT(*) AS n,
                (SELECT e2.checkpoint FROM beach_events e2 JOIN checkpoints k ON k.id = e2.checkpoint
                  WHERE e2.beach_id = $1 AND e2.created_at > COALESCE(b.owner_seen_at, 0) ORDER BY e2.id DESC LIMIT 1) AS checkpoint
           FROM beach b JOIN beach_events e ON e.beach_id = b.id
          WHERE b.id = $1 AND e.created_at > COALESCE(b.owner_seen_at, 0)
          GROUP BY b.id, b.owner_seen_at`,
        [beachId],
        'beaches.awaySummary',
      );
      const r = rows[0];
      if (!r || Number(r.n) === 0) return null;
      return {
        from: Number(r.from_at), to: Number(r.to_at),
        highTides: Number(r.tides), lost: Number(r.lost),
        broughtIn: Number(r.brought), checkpoint: r.checkpoint,
      };
    },
    // Verbatim from seen (app.ts); ctx.now is liveClock().
    markAwaySeen: async (ctx, { beachId }) => {
      await db.query(
        'UPDATE beach SET owner_seen_at = $2 WHERE id = $1',
        [beachId, ctx.now], 'beaches.markAwaySeen',
      );
    },
    // Verbatim from GET /neighbors (app.ts): outgoing + incoming.
    neighborRequests: async (_ctx, { beachId }) => {
      const [outgoing, incoming] = await Promise.all([
        db.query<NodeRow & { side: Side }>(
          `SELECT r.side, ${NODE} FROM neighbor_requests r JOIN ${BEACH} ON b.id = r.to_beach WHERE r.from_beach = $1`,
          [beachId], 'beaches.neighborRequests',
        ),
        db.query<NodeRow & { side: Side }>(
          `SELECT r.side, ${NODE} FROM neighbor_requests r JOIN ${BEACH} ON b.id = r.from_beach
            WHERE r.to_beach = $1 ORDER BY r.created_at DESC LIMIT 50`,
          [beachId], 'beaches.neighborRequests',
        ),
      ]);
      return { outgoing, incoming };
    },
    // Verbatim from PUT /neighbors/:side crossing-ask check (app.ts).
    hasNeighborRequest: async (_ctx, { fromBeach, toBeach, side }) =>
      (await db.query(
        'SELECT 1 FROM neighbor_requests WHERE from_beach = $1 AND to_beach = $2 AND side = $3',
        [fromBeach, toBeach, side], 'beaches.hasNeighborRequest',
      )).length > 0,
    // Verbatim from PUT /neighbors/:side ask (app.ts): the request and
    // its inbox row in one statement. ctx.now is Date.now() as sampled
    // there; payload side/beach are the recipient-side values.
    askNeighbor: async (ctx, { fromBeach, toBeach, side, fromOwnerId, toOwnerId, code }) => {
      await db.query(
        `WITH r AS (
           INSERT INTO neighbor_requests (from_beach, to_beach, side, created_at) VALUES ($1, $2, $3, $4)
           ON CONFLICT (from_beach, side) DO UPDATE SET to_beach = EXCLUDED.to_beach, created_at = EXCLUDED.created_at
           RETURNING 1
         )
         INSERT INTO inbox (user_id, kind, actor_id, beach_id, payload, created_at)
         SELECT $5, 'neighbor_request', $6, $2, $7::jsonb, $4 FROM r`,
        [fromBeach, toBeach, side, ctx.now, toOwnerId, fromOwnerId,
          JSON.stringify({ code, side: opposite(side), beach: toBeach })],
        'beaches.askNeighbor',
      );
    },
    // Verbatim from POST /neighbors/requests/:code/accept (app.ts).
    neighborRequestSide: async (_ctx, { fromBeach, toBeach }) =>
      (await db.query<{ side: Side }>(
        'SELECT side FROM neighbor_requests WHERE from_beach = $1 AND to_beach = $2',
        [fromBeach, toBeach], 'beaches.neighborRequestSide',
      ))[0]?.side ?? null,
    // Verbatim from DELETE /neighbors/requests/:code (app.ts).
    declineNeighborRequest: async (_ctx, { fromBeach, toBeach }) => {
      await db.query(
        'DELETE FROM neighbor_requests WHERE from_beach = $1 AND to_beach = $2',
        [fromBeach, toBeach], 'beaches.declineNeighborRequest',
      );
    },
    // Verbatim from DELETE /neighbors/:side (app.ts): both ends of
    // the link go, then take back my request for that side.
    unlinkNeighbor: async (_ctx, { beachId, side }) => {
      await db.query(
        'DELETE FROM neighbors WHERE (beach_id = $1 AND side = $2) OR (neighbor_beach_id = $1 AND side = $3)',
        [beachId, side, opposite(side)], 'beaches.unlinkNeighbor',
      );
      await db.query(
        'DELETE FROM neighbor_requests WHERE from_beach = $1 AND side = $2',
        [beachId, side], 'beaches.unlinkNeighbor',
      );
    },
    // Verbatim from POST /neighbors/code (app.ts): collision throws
    // for the handler's retry; neighbor_code follows best-effort.
    rotateCode: async (_ctx, { beachId, userId, code }) => {
      await db.query('UPDATE beach SET code = $1 WHERE id = $2', [code, beachId], 'beaches.rotateCode');
      if (beachId === userId) {
        await db.query('UPDATE users SET neighbor_code = $1 WHERE id = $2', [code, beachId], 'beaches.rotateCode')
          .catch(() => {});
      }
    },
    // Verbatim from PUT /beaches/mine/:id/pier (app.ts), fail(409)s as
    // outcomes. Runs in the caller's asEditor tx (player lock + edit
    // token); refusals wrote nothing, so the handler's fail rolls
    // back exactly as before.
    landPier: async (ctx, { beachId, userId }) => {
      await db.query('SELECT id FROM beach WHERE id = $1 FOR NO KEY UPDATE', [beachId], 'beaches.landPier');
      const sides = await db.query<{ side: Side; owner_id: string }>(
        `SELECT n.side, nb.owner_id FROM neighbors n JOIN beach nb ON nb.id = n.neighbor_beach_id
          WHERE n.beach_id = $1 FOR SHARE OF n, nb`,
        [beachId], 'beaches.landPier',
      );
      const own = (s: Side) => sides.some((r) => r.side === s && r.owner_id === userId);
      if (!own('left') || !own('right')) return 'no-own-neighbors' as const;
      if ((await db.query('SELECT 1 FROM beach_piers WHERE beach_id = $1', [beachId], 'beaches.landPier')).length) {
        return 'already' as const;
      }
      const { owned, placed } = await pgPierCounts(db, ctx, userId);
      if (owned <= placed) return 'no-pier-in-bag' as const;
      await db.query(
        'INSERT INTO beach_piers (beach_id, owner_id, placed_at) VALUES ($1, $2, $3)',
        [beachId, userId, ctx.nowAfterLock?.() ?? ctx.now], 'beaches.landPier',
      );
      return 'landed' as const;
    },
    // Verbatim from DELETE /beaches/mine/:id/pier (app.ts).
    liftPier: async (_ctx, { beachId, userId }) =>
      (await db.query(
        'DELETE FROM beach_piers WHERE beach_id = $1 AND owner_id = $2 RETURNING beach_id',
        [beachId, userId], 'beaches.liftPier',
      )).length > 0,
    copySource: (_ctx, { code, userId }) => pgCopySource(db, code, userId),
    writeOnto: (ctx, a) => pgWriteOnto(db, ctx, a),
    // Verbatim from POST /beaches/mine/copy (app.ts) inside the
    // caller's asEditor tx. inspectBlob's BadBlob propagates for the
    // handler's 400 mapping, as inspect() did.
    copyBeach: async (ctx, a): Promise<CopyBeachResult> => {
      const me = a.userId;
      // Lock the two beach rows in id order before reading either:
      // the target for the update, the source shared (it can't change
      // or leave the shore until this commits). Two owners copying
      // each other's beach onto their own at once would otherwise
      // each share the row the other updates, and PostgreSQL would
      // abort one as a deadlock (PR #118 review).
      const srcId = (await db.query<{ id: string }>(
        'SELECT id FROM beach WHERE code = $1', [normalizeCode(a.fromCode ?? '')], 'beaches.copyBeach',
      ))[0]?.id;
      const rows = [...new Set([srcId, a.targetId].filter((x): x is string => !!x))].sort();
      for (const id of rows) {
        await db.query(
          `SELECT id FROM beach WHERE id = $1 ${id === a.targetId ? 'FOR NO KEY UPDATE' : 'FOR SHARE'}`,
          [id], 'beaches.copyBeach',
        );
      }
      const src = await pgCopySource(db, a.fromCode, me);
      if (!src) return { status: 'no-source' };
      if (Number(src.version) !== a.version) return { status: 'changed', version: Number(src.version) };
      let bytes = src.sand;
      const info = inspectBlob(bytes);
      let beach = a.targetId;
      if (beach === null) {
        // a new beach: only if you're under your allowance (we hold your lock)
        const allowed = await pgAllowance(db, { now: a.allowanceNow }, me);
        if ((await pgBeachCount(db, me)) >= allowed) return { status: 'room' };
        const name = (a.name ?? `${src.name || 'Beach'} (copy)`).trim().slice(0, 30);
        const location = a.location ?? src.location ?? null;
        const made = await db.query<{ id: string }>(
          `INSERT INTO beach (id, owner_id, code, name, home, location, created_at) VALUES ($1, $2, $3, $4, false, $5, $6) RETURNING id`,
          [a.newBeachId, me, a.newBeachCode, name, location, ctx.nowAfterLock?.() ?? ctx.now],
          'beaches.copyBeach',
        );
        beach = made[0].id;
      }
      if (beach === src.id) return { status: 'same' };
      const owned = await pgOwnedCounts(db, ctx, me);
      const elsewhere = await pgItemsElsewhere(db, { userId: me, exceptBeachId: beach });
      const short = shortfall(info.items, owned, elsewhere);
      let dropped = 0;
      if (short.length) {
        if (a.mode === 'strict') return { status: 'short', short };
        ({ bytes, dropped } = dropMissing(bytes, short));
      }
      const placed = dropped ? inspectBlob(bytes) : info;
      const done = await pgWriteOnto(db, ctx, {
        targetId: beach, checkpointId: a.checkpointId, bytes,
        nx: info.nx, ny: info.ny, placed: placed.items,
        beforeName: `Before copying “${src.name || src.code}”`,
        copied: { from: src.id, code: src.code, version: Number(src.version) },
      });
      if (src.ownerId !== me) {
        // counted once per person; the owner hears about it the first time
        const first = await db.query(
          'INSERT INTO beach_copies (source_beach, copier, first_at) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING RETURNING 1',
          [src.id, me, ctx.nowAfterLock?.() ?? ctx.now], 'beaches.copyBeach',
        );
        if (first.length) {
          await db.query(
            `INSERT INTO inbox (user_id, kind, actor_id, beach_id, created_at) VALUES ($1, 'copied', $2, $3, $4)`,
            [src.ownerId, me, src.id, ctx.nowAfterLock?.() ?? ctx.now], 'beaches.copyBeach',
          );
        }
      }
      const code = (await db.query<{ code: string }>(
        'SELECT code FROM beach WHERE id = $1', [beach], 'beaches.copyBeach',
      ))[0].code;
      return { status: 'copied', beach, code, ...done, dropped, own: src.ownerId === me };
    },
  };
}

export function pgFinalEconomy(db: Db): Pick<Economy, 'devGrantItem' | 'ownedTotals'> {
  return {
    // Verbatim from POST /dev/grant (app.ts): a one-of-a-kind item
    // can only be granted while nobody owns it, and the grant claims
    // it; if the inventory insert fails the claim is released.
    // ctx.now is the claim reading; the lot re-samples via
    // ctx.nowAfterLock, as the handler read cfg.now again there.
    devGrantItem: async (ctx, { userId, item, quantity, unique }) => {
      let release: (() => Promise<void>) | null = null;
      if (unique) {
        const now = ctx.now;
        const name = (await db.query<{ name: string }>(
          'SELECT name FROM users WHERE id = $1', [userId], 'economy.devGrantItem',
        ))[0]?.name ?? '';
        const won = await db.query(
          `INSERT INTO unique_items (item_id, owner_id, found_by, found_at) VALUES ($1, $2, $3, $4)
           ON CONFLICT (item_id) DO UPDATE SET owner_id = EXCLUDED.owner_id, found_by = EXCLUDED.found_by, found_at = EXCLUDED.found_at
            WHERE unique_items.owner_id IS NULL
           RETURNING item_id`,
          [item, userId, name, now], 'economy.devGrantItem',
        );
        if (!won[0]) return 'unique-owned' as const;
        release = async () => {
          await db.query(
            'UPDATE unique_items SET owner_id = NULL WHERE item_id = $1 AND owner_id = $2 AND found_at = $3',
            [item, userId, now], 'economy.devGrantItem',
          );
        };
      }
      try {
        await db.query(
          "INSERT INTO inventory (user_id, item_id, quantity, source, acquired_at) VALUES ($1, $2, $3, 'gift', $4)",
          [userId, item, release ? 1 : quantity, ctx.nowAfterLock?.() ?? ctx.now], 'economy.devGrantItem',
        );
      } catch (e) {
        await release?.();
        throw e;
      }
      return 'granted' as const;
    },
    // Verbatim from GET /shore-account/summary bag (app.ts).
    ownedTotals: async (ctx, { userId }) => {
      const rows = await db.query<{ item_id: string; n: string }>(
        `SELECT item_id, SUM(quantity) AS n FROM inventory
          WHERE user_id = $1 AND quantity > 0 AND (expires_at IS NULL OR expires_at > $2)
          GROUP BY item_id ORDER BY item_id`,
        [userId, ctx.now], 'economy.ownedTotals',
      );
      return rows.map((r) => ({ item: r.item_id, owned: Number(r.n) }));
    },
  };
}
