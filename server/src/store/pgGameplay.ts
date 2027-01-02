// Postgres wave 9a commands (plan §3, #330): checkpoints + castle
// designs (beaches.*), pulls/dig/guide/referrals (economy.*), and
// item-submission sessions (catalog.*). SQL moved verbatim from
// app.ts, paidPulls.ts, and itemSubmissions.ts; pure rules (blob
// inspection, checkpoint limits, ladder rewards, pull day) stay in
// their modules and are imported, as pgPets imports animals.ts.
// Transaction boundaries are today's: checkpoint/castle writes hold
// the player lock with their room/count check inside
// (Checkpoints.tla, Sandcastles.tla), referral claim is one
// transaction with rank-race retry (Invites.tla), pull/dig/guide
// grants are single statements. Nested transact joins the ambient
// transaction.

import { toBytes, type Db } from '../db.js';
import { inspectBlob } from '../checkpoints.js';
import { autoSlotFits, checkpointLimit, checkpointRoom } from '../limits.js';
import { LOT_UPSERT } from '../inventoryLots.js';
import { pullDay } from '../pulls.js';
import { centsToBucks } from '../bucks.js';
import { ladderReward } from '../referrals.js';
import { pgAllowance } from './pgBeaches.js';
import { pgMoneyCredit } from './pgEconomy.js';
import type {
  Beaches, CastleDesign, Catalog, CheckpointSummary, Economy,
} from './store.js';

// ---------------------------------------------------------------- checkpoints

interface CheckpointRow {
  id: string;
  name: string;
  kind: 'named' | 'auto' | 'tide';
  source: 'beach' | 'import' | 'copy';
  from_beach: string | null;
  origin_beach_id: string | null;
  from_name: string;
  beach_name: string | null;
  location: string | null;
  nx: number;
  ny: number;
  bytes: number;
  items: Record<string, number> | string;
  objects: number;
  created_at: string;
}

const jsonMap = (v: Record<string, number> | string | null | undefined): Record<string, number> =>
  !v ? {} : typeof v === 'string' ? (JSON.parse(v) as Record<string, number>) : v;

// Verbatim from checkpointJson (app.ts).
const checkpointSummary = (r: CheckpointRow): CheckpointSummary => ({
  id: r.id,
  name: r.name,
  kind: r.kind,
  source: r.source,
  // the beach it came from: its name now if it's still there, else then
  fromBeach: r.from_beach ? { id: r.from_beach, name: r.beach_name ?? r.from_name } : null,
  originBeachId: r.origin_beach_id ?? r.from_beach,
  fromName: r.from_name,
  location: r.location,
  nx: Number(r.nx),
  ny: Number(r.ny),
  items: jsonMap(r.items),
  objects: Number(r.objects),
  bytes: Number(r.bytes),
  createdAt: Number(r.created_at),
});

const CHECKPOINT_COLS = `c.id, c.name, c.kind, c.source, c.from_beach, c.origin_beach_id, c.from_name, b.name AS beach_name, c.location, c.nx, c.ny, c.bytes, c.items, c.objects, c.created_at`;

async function checkpointUsePg(db: Db, userId: string): Promise<{ named: number; bytes: number }> {
  const rows = await db.query<{ named: string; bytes: string | null }>(
    `SELECT COUNT(*) FILTER (WHERE kind = 'named') AS named, SUM(bytes) FILTER (WHERE kind <> 'tide') AS bytes FROM checkpoints WHERE owner_id = $1`,
    [userId],
    'beaches.checkpointUse',
  );
  return { named: Number(rows[0]?.named ?? 0), bytes: Number(rows[0]?.bytes ?? 0) };
}

/** The player write lock (app.ts withPlayerWriteLock): one writer per
    person for checkpoint/castle room checks. */
const withPlayerLock = <T>(db: Db, userId: string, label: string, fn: (tx: Db) => Promise<T>): Promise<T> =>
  db.withTransaction(async (tx) => {
    await tx.query('SELECT id FROM users WHERE id = $1 FOR NO KEY UPDATE', [userId], label);
    return fn(tx);
  }, label);

/** checkRoom (app.ts): is there room for another named checkpoint?
    Run inside the player lock with the INSERT. allowanceNow is the
    caller's Date.now() reading, as the allowance helper read it. */
async function checkRoomPg(
  tx: Db, userId: string, adding: number, allowanceNow: number,
): Promise<{ status: 'full-count'; limit: number } | { status: 'full-bytes' } | null> {
  const use = await checkpointUsePg(tx, userId);
  const limit = checkpointLimit(await pgAllowance(tx, { now: allowanceNow }, userId));
  const full = checkpointRoom(use.named, limit, use.bytes, adding);
  if (full === 'count') return { status: 'full-count', limit };
  if (full === 'bytes') return { status: 'full-bytes' };
  return null;
}

export function pgCheckpoints(db: Db): Pick<Beaches,
  'checkpoints' | 'checkpoint' | 'checkpointUse' | 'putCheckpoint' |
  'renameCheckpoint' | 'deleteCheckpoint' | 'lastAutoCheckpointAt' | 'stars'> {
  return {
    checkpoints: async (_ctx, { userId }) => {
      const rows = await db.query<CheckpointRow>(
        `SELECT ${CHECKPOINT_COLS} FROM checkpoints c LEFT JOIN beach b ON b.id = c.from_beach WHERE c.owner_id = $1 ORDER BY c.created_at DESC, c.name`,
        [userId],
        'beaches.checkpoints',
      );
      return rows.map(checkpointSummary);
    },
    checkpoint: async (_ctx, { userId, id }) => {
      const rows = await db.query<CheckpointRow & { sand: unknown }>(
        `SELECT ${CHECKPOINT_COLS}, c.sand FROM checkpoints c LEFT JOIN beach b ON b.id = c.from_beach WHERE c.id = $1 AND c.owner_id = $2`,
        [id, userId],
        'beaches.checkpoint',
      );
      return rows[0] ? { ...checkpointSummary(rows[0]), sand: toBytes(rows[0].sand) } : null;
    },
    checkpointUse: (_ctx, { userId }) => checkpointUsePg(db, userId),
    putCheckpoint: async (ctx, a) => {
      if (a.source === 'auto-snapshot') {
        // Verbatim from writeAutoCheckpoint (app.ts): snapshot the
        // beach as it is now into its one auto slot; nothing written
        // when there is no save yet or the replacement doesn't fit.
        const cur = (
          await db.query<{ sand: unknown }>('SELECT sand FROM beach WHERE id = $1 AND sand IS NOT NULL', [a.beachId], 'beaches.putCheckpoint')
        )[0];
        if (!cur) return { status: 'no-sand' as const }; // first save: nothing to keep
        const bytes = toBytes(cur.sand);
        let items: Record<string, number> = {};
        let objects = 0;
        try {
          ({ items, objects } = inspectBlob(bytes));
        } catch {
          /* an unreadable old save: keep the bytes, uncounted */
        }
        // the measure and the write together, under the player lock (Checkpoints.tla)
        return withPlayerLock(db, a.userId, 'beaches.putCheckpoint', async (tx) => {
          // the one auto slot's bytes already count toward the total; only
          // snapshot if the replacement still fits
          const use = (
            await tx.query<{ total: string; auto_bytes: string }>(
              `SELECT COALESCE(SUM(bytes), 0) AS total,
                      COALESCE(SUM(bytes) FILTER (WHERE kind = 'auto' AND from_beach = $2), 0) AS auto_bytes
                 FROM checkpoints WHERE owner_id = $1`,
              [a.userId, a.beachId],
              'beaches.putCheckpoint',
            )
          )[0];
          if (!autoSlotFits(Number(use.total), Number(use.auto_bytes), bytes.byteLength)) {
            return { status: 'full-bytes' as const };
          }
          await tx.query(
            `INSERT INTO checkpoints (id, owner_id, name, kind, source, from_beach, from_name, location, nx, ny, sand, bytes, items, objects, created_at, origin_beach_id)
             SELECT $1, owner_id, $2, 'auto', 'beach', id, name, location, nx, ny, sand, octet_length(sand), $3, $4, $5, id
               FROM beach WHERE id = $6 AND sand IS NOT NULL
             ON CONFLICT (from_beach) WHERE kind = 'auto' DO UPDATE SET
               name = EXCLUDED.name, from_name = EXCLUDED.from_name, location = EXCLUDED.location, nx = EXCLUDED.nx, ny = EXCLUDED.ny,
               sand = EXCLUDED.sand, bytes = EXCLUDED.bytes, items = EXCLUDED.items, objects = EXCLUDED.objects, created_at = EXCLUDED.created_at,
               origin_beach_id = EXCLUDED.origin_beach_id`,
            [a.id, a.name, JSON.stringify(items), objects, ctx.now, a.beachId],
            'beaches.putCheckpoint',
          );
          return { status: 'stored' as const, id: a.id };
        });
      }
      if (a.source === 'beach') {
        // Verbatim from POST /beaches/mine/:id/checkpoints (app.ts),
        // minus rate limiting and name validation (handler). The
        // blob inspection throws BadBlob as today; the handler maps
        // it to 400 via its inspect() wrapper around this call.
        const rows = await db.query<{ sand: unknown; location: string; nx: number; ny: number; name: string }>(
          'SELECT sand, location, nx, ny, name FROM beach WHERE id = $1 AND sand IS NOT NULL',
          [a.beachId],
          'beaches.putCheckpoint',
        );
        if (!rows[0]) return { status: 'no-sand' as const };
        const bytes = toBytes(rows[0].sand);
        const info = inspectBlob(bytes);
        // the room check and the write together, under the player lock (Checkpoints.tla)
        return withPlayerLock(db, a.userId, 'beaches.putCheckpoint', async (tx) => {
          if (a.auto) {
            const total = await checkpointUsePg(tx, a.userId);
            // counts the slot it replaces too: stricter than the save path's copy
            if (!autoSlotFits(total.bytes, 0, bytes.byteLength)) return { status: 'full-bytes' as const };
          } else {
            const full = await checkRoomPg(tx, a.userId, bytes.byteLength, a.allowanceNow);
            if (full) return full;
          }
          const r = await tx.query<{ id: string }>(
            `INSERT INTO checkpoints (id, owner_id, name, kind, source, from_beach, from_name, location, nx, ny, sand, bytes, items, objects, created_at, origin_beach_id)
             VALUES ($1, $2, $3, $14, 'beach', $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $4)
             ON CONFLICT (from_beach) WHERE kind = 'auto' DO UPDATE SET
               name = EXCLUDED.name, from_name = EXCLUDED.from_name, location = EXCLUDED.location, nx = EXCLUDED.nx, ny = EXCLUDED.ny,
               sand = EXCLUDED.sand, bytes = EXCLUDED.bytes, items = EXCLUDED.items, objects = EXCLUDED.objects, created_at = EXCLUDED.created_at,
               origin_beach_id = EXCLUDED.origin_beach_id
             RETURNING id`,
            [
              a.id, a.userId, a.name, a.beachId, rows[0].name, rows[0].location,
              rows[0].nx, rows[0].ny, bytes, bytes.byteLength,
              JSON.stringify(info.items), info.objects, ctx.now, a.auto ? 'auto' : 'named',
            ],
            'beaches.putCheckpoint',
          );
          return { status: 'stored' as const, id: r[0].id };
        });
      }
      // import (POST /checkpoints) and copy (POST /checkpoints/copy):
      // caller-inspected bytes, player lock + room check + insert,
      // verbatim per source.
      return withPlayerLock(db, a.userId, 'beaches.putCheckpoint', async (tx) => {
        const full = await checkRoomPg(tx, a.userId, a.sand.byteLength, a.allowanceNow);
        if (full) return full;
        if (a.source === 'copy') {
          await tx.query(
            `INSERT INTO checkpoints (id, owner_id, name, kind, source, from_beach, from_name, location, nx, ny, sand, bytes, items, objects, created_at)
             VALUES ($1, $2, $3, 'named', 'copy', NULL, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
            [a.id, a.userId, a.name, a.fromName, a.location, a.nx, a.ny, a.sand, a.sand.byteLength, JSON.stringify(a.items), a.objects, ctx.now],
            'beaches.putCheckpoint',
          );
        } else {
          await tx.query(
            `INSERT INTO checkpoints (id, owner_id, name, kind, source, from_beach, from_name, location, nx, ny, sand, bytes, items, objects, created_at)
             VALUES ($1, $2, $3, 'named', 'import', NULL, '', NULLIF($4, ''), $5, $6, $7, $8, $9, $10, $11)`,
            [a.id, a.userId, a.name, a.location, a.nx, a.ny, a.sand, a.sand.byteLength, JSON.stringify(a.items), a.objects, ctx.now],
            'beaches.putCheckpoint',
          );
        }
        return { status: 'stored' as const, id: a.id };
      });
    },
    renameCheckpoint: async (_ctx, { id, name }) => {
      await db.query('UPDATE checkpoints SET name = $1 WHERE id = $2', [name, id], 'beaches.renameCheckpoint');
    },
    deleteCheckpoint: async (_ctx, { id }) => {
      await db.query('DELETE FROM checkpoints WHERE id = $1', [id], 'beaches.deleteCheckpoint');
    },
    lastAutoCheckpointAt: async (_ctx, { beachId }) => {
      const last = (
        await db.query<{ created_at: string }>(
          "SELECT created_at FROM checkpoints WHERE from_beach = $1 AND kind = 'auto' ORDER BY created_at DESC LIMIT 1",
          [beachId],
          'beaches.lastAutoCheckpointAt',
        )
      )[0];
      return last ? Number(last.created_at) : null;
    },
    stars: async (_ctx, { beachId }) =>
      Number((await db.query<{ n: string }>('SELECT COUNT(*) AS n FROM favorites WHERE beach_id = $1', [beachId], 'beaches.stars'))[0].n),
  };
}

// ---------------------------------------------------------------- castle designs

interface CastleRow {
  id: string;
  name: string;
  design: string;
  created_at: number;
  updated_at: number;
}

const castleDesignOf = (r: CastleRow): CastleDesign => ({
  id: r.id,
  name: r.name,
  design: JSON.parse(r.design) as unknown,
  createdAt: Number(r.created_at),
  updatedAt: Number(r.updated_at),
});

export function pgCastleDesigns(db: Db): Pick<Beaches,
  'castleDesigns' | 'castleDesign' | 'putCastleDesign' | 'deleteCastleDesign'> {
  return {
    castleDesigns: async (_ctx, { userId }) => {
      const rows = await db.query<CastleRow>(
        'SELECT id, name, design, created_at, updated_at FROM castle_designs WHERE owner_id = $1 ORDER BY updated_at DESC, name',
        [userId],
        'beaches.castleDesigns',
      );
      return rows.map(castleDesignOf);
    },
    castleDesign: async (_ctx, { userId, id }) => {
      const rows = await db.query<CastleRow>(
        'SELECT id, name, design, created_at, updated_at FROM castle_designs WHERE id = $1 AND owner_id = $2',
        [id, userId],
        'beaches.castleDesign',
      );
      return rows[0] ? castleDesignOf(rows[0]) : null;
    },
    // Verbatim from POST /castle-designs (app.ts): count check and
    // upsert in one transaction under the player lock.
    putCastleDesign: (ctx, a) =>
      withPlayerLock(db, a.userId, 'beaches.putCastleDesign', async (tx) => {
        const existing = await tx.query<{ id: string }>(
          'SELECT id FROM castle_designs WHERE owner_id = $1 AND name = $2',
          [a.userId, a.name],
          'beaches.putCastleDesign',
        );
        if (!existing[0]) {
          const count = Number((await tx.query<{ n: string }>(
            'SELECT COUNT(*) AS n FROM castle_designs WHERE owner_id = $1', [a.userId], 'beaches.putCastleDesign',
          ))[0]?.n ?? 0);
          if (count >= a.max) return { status: 'limit' as const };
        }
        const id = existing[0]?.id ?? a.id;
        const rows = await tx.query<CastleRow>(
          `INSERT INTO castle_designs (id, owner_id, name, design, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, $5)
           ON CONFLICT (owner_id, name) DO UPDATE SET design = EXCLUDED.design, updated_at = EXCLUDED.updated_at
           RETURNING id, name, design, created_at, updated_at`,
          [id, a.userId, a.name, a.design, ctx.now],
          'beaches.putCastleDesign',
        );
        return { status: 'stored' as const, design: castleDesignOf(rows[0]), created: !existing[0] };
      }),
    deleteCastleDesign: async (_ctx, { id }) => {
      await db.query('DELETE FROM castle_designs WHERE id = $1', [id], 'beaches.deleteCastleDesign');
    },
  };
}

// ---------------------------------------------------------------- pulls / dig / guide / referrals

/** the steps that count toward the bonus and settling in (not
    `invite`, not `notify`, not `discord`, not the bonus marker) */
const COUNTED = `step NOT IN ('invite', 'discord', 'notify', 'bonus')`;
/** one reward row */
const REWARD_ROW = `INSERT INTO inventory (user_id, item_id, quantity, source, acquired_at)`;

export function pgGameplayEconomy(db: Db): Pick<Economy,
  'pullState' | 'pullHistory' | 'claimUnique' | 'releaseUnique' | 'claimPull' |
  'claimPaidPull' | 'digFinds' | 'digState' | 'bankDig' | 'claimDigFind' |
  'guideDone' | 'guideProbe' | 'guideStep' | 'settleReferral' |
  'claimReferral' | 'referrals'> {
  return {
    // Verbatim from freeAt (app.ts).
    pullState: async (_ctx, { userId }) => {
      const rows = await db.query<{ pool: string; next_at: string; count: number }>(
        'SELECT pool, next_at, count FROM pull_state WHERE user_id = $1',
        [userId],
        'economy.pullState',
      );
      return Object.fromEntries(rows.map((r) => [r.pool, { at: Number(r.next_at), count: Number(r.count) }]));
    },
    // Verbatim from POST /pulls/:pool prep (app.ts): ensure the row,
    // read the count, read the starter history (claw only).
    pullHistory: async (_ctx, { userId, pool, starterItem }) => {
      await db.query(
        'INSERT INTO pull_state (user_id, pool, count, next_at) VALUES ($1, $2, 0, 0) ON CONFLICT DO NOTHING',
        [userId, pool],
        'economy.pullHistory',
      );
      const count = Number((await db.query<{ count: number }>(
        'SELECT count FROM pull_state WHERE user_id = $1 AND pool = $2', [userId, pool], 'economy.pullHistory',
      ))[0].count);
      if (starterItem === null) return { count, firstAt: null, gotBeachStarter: false };
      const hist = (
        await db.query<{ first: string | null; beach: boolean | null }>(
          'SELECT MIN(created_at) AS first, BOOL_OR(item_id = $3) AS beach FROM pulls WHERE user_id = $1 AND pool = $2',
          [userId, pool, starterItem],
          'economy.pullHistory',
        )
      )[0];
      return {
        count,
        firstAt: hist?.first == null ? null : Number(hist.first),
        gotBeachStarter: !!hist?.beach,
      };
    },
    // Verbatim from claimUnique (app.ts): a unique item has one owner
    // in the whole game; claim it before granting.
    claimUnique: async (ctx, { userId, item }) => {
      const name = (await db.query<{ name: string }>(
        'SELECT name FROM users WHERE id = $1', [userId], 'economy.claimUnique',
      ))[0]?.name ?? '';
      const won = await db.query(
        `INSERT INTO unique_items (item_id, owner_id, found_by, found_at) VALUES ($1, $2, $3, $4)
         ON CONFLICT (item_id) DO UPDATE SET owner_id = EXCLUDED.owner_id, found_by = EXCLUDED.found_by, found_at = EXCLUDED.found_at
          WHERE unique_items.owner_id IS NULL
         RETURNING item_id`,
        [item, userId, name, ctx.now],
        'economy.claimUnique',
      );
      return !!won[0];
    },
    releaseUnique: async (ctx, { userId, item }) => {
      await db.query(
        'UPDATE unique_items SET owner_id = NULL WHERE item_id = $1 AND owner_id = $2 AND found_at = $3',
        [item, userId, ctx.now],
        'economy.releaseUnique',
      );
    },
    // Verbatim from POST /pulls/:pool claim (app.ts): one statement
    // claims the go (only if free and nobody claimed it meanwhile);
    // on a win it logs and gives the prize. The miss claim has its
    // own numbering: every parameter must be used, or Postgres can't
    // tell its type.
    claimPull: async (ctx, a) => {
      const rows = a.missed
        ? await db.query(
            `UPDATE pull_state SET count = count + 1, next_at = $3 + $4
              WHERE user_id = $1 AND pool = $2 AND next_at <= $3 AND count = $5
              RETURNING user_id`,
            [a.userId, a.pool, ctx.now, a.waitMs, a.count],
            'economy.claimPull',
          )
        : await db.query<{ item_id: string }>(
            `WITH claim AS (
               UPDATE pull_state SET count = count + 1, next_at = $6 + $7
                WHERE user_id = $1 AND pool = $2 AND next_at <= $6 AND count = $8
                RETURNING user_id
             ), logged AS (
               INSERT INTO pulls (user_id, pool, day, item_id, rarity, created_at)
               SELECT user_id, $2, $3, $4, $5, $6 FROM claim RETURNING user_id
             )
             INSERT INTO inventory (user_id, item_id, quantity, source, acquired_at, expires_at)
             SELECT user_id, $4, 1, 'pull', $6, NULL FROM logged ${LOT_UPSERT} RETURNING item_id`,
            [a.userId, a.pool, pullDay(ctx.now), a.item, a.rarity, ctx.now, a.waitMs, a.count],
            'economy.claimPull',
          );
      return !!rows[0];
    },
    // Verbatim from claimPaidPull (paidPulls.ts): debit only if the
    // balance covers it, log the spend, record the pull and grant
    // the prize — all or nothing. A miss deducts and logs, grants
    // nothing (the go is spent).
    claimPaidPull: async (ctx, a) => {
      const win = a.item !== null && a.rarity !== null;
      const rows = win
        ? await db.query<{ credit_cents: number }>(
            `WITH paid AS (
               UPDATE users SET credit_cents = credit_cents - $3
                WHERE id = $1 AND credit_cents >= $3
                RETURNING credit_cents
             ), logged AS (
               INSERT INTO credit_ledger (user_id, kind, amount_cents, ref, created_at)
               SELECT $1, 'spend', -$3, $4, $5 FROM paid
               RETURNING 1
             ), history AS (
               INSERT INTO pulls (user_id, pool, day, item_id, rarity, created_at)
               SELECT $1, $2, $6, $7, $8, $5 FROM paid
               RETURNING 1
             ), granted AS (
               INSERT INTO inventory (user_id, item_id, quantity, source, acquired_at, expires_at)
               SELECT $1, $7, 1, 'pull', $5, NULL FROM paid
               ${LOT_UPSERT}
               RETURNING 1
             )
             SELECT credit_cents FROM paid`,
            [a.userId, a.pool, a.priceCents, `pull:${a.pool}`, ctx.now, pullDay(ctx.now), a.item, a.rarity],
            'economy.claimPaidPull',
          )
        : await db.query<{ credit_cents: number }>(
            // a miss has no pool to record, so the parameters are
            // renumbered: every parameter must be used, or Postgres
            // can't tell its type
            `WITH paid AS (
               UPDATE users SET credit_cents = credit_cents - $2
                WHERE id = $1 AND credit_cents >= $2
                RETURNING credit_cents
             ), logged AS (
               INSERT INTO credit_ledger (user_id, kind, amount_cents, ref, created_at)
               SELECT $1, 'spend', -$2, $3, $4 FROM paid
               RETURNING 1
             )
             SELECT credit_cents FROM paid`,
            [a.userId, a.priceCents, `pull:${a.pool}`, ctx.now],
            'economy.claimPaidPull',
          );
      if (!rows[0]) return null;
      return { bucks: centsToBucks(Number(rows[0].credit_cents)) };
    },
    // Verbatim from GET /dig-finds (app.ts).
    digFinds: async (_ctx, { userId }) => {
      const rows = await db.query<{ item_id: string; rarity: string; created_at: string }>(
        `SELECT item_id, rarity, created_at FROM pulls WHERE user_id = $1 AND pool = 'dig' ORDER BY created_at DESC LIMIT 200`,
        [userId],
        'economy.digFinds',
      );
      // per-item totals, with no cap: the "found" collection counts
      // from these, so the totals stay right past 200 finds
      const counts = await db.query<{ item_id: string; n: string }>(
        `SELECT item_id, COUNT(*) AS n FROM pulls WHERE user_id = $1 AND pool = 'dig' GROUP BY item_id ORDER BY n DESC, item_id`,
        [userId],
        'economy.digFinds',
      );
      return {
        finds: rows.map((r) => ({ item: r.item_id, rarity: r.rarity, at: Number(r.created_at) })),
        counts: counts.map((r) => ({ item: r.item_id, count: Number(r.n) })),
      };
    },
    digState: async (_ctx, { userId }) => {
      const st = (await db.query<{ day: string; finds: number; meter_m: number }>(
        'SELECT day, finds, meter_m FROM dig_state WHERE user_id = $1', [userId], 'economy.digState',
      ))[0];
      return st ? { day: st.day, finds: Number(st.finds), meterM: Number(st.meter_m) } : null;
    },
    // Verbatim from POST /dig-finds bank (app.ts): one atomic
    // statement, capped by real time since the last bank, rounded
    // to the millimetre so banked metres stay clean numbers.
    bankDig: async (ctx, a) => {
      const banked = (
        await db.query<{ meter_m: number }>(
          `INSERT INTO dig_state (user_id, day, finds, meter_m, last_bank_at) VALUES ($1, $2, 0, $3, $4)
           ON CONFLICT (user_id) DO UPDATE SET
             day = EXCLUDED.day,
             finds = CASE WHEN dig_state.day = EXCLUDED.day THEN dig_state.finds ELSE 0 END,
             meter_m = ROUND((dig_state.meter_m +
               CASE WHEN dig_state.last_bank_at IS NULL THEN EXCLUDED.meter_m
               ELSE LEAST(EXCLUDED.meter_m, GREATEST(0, (EXCLUDED.last_bank_at - dig_state.last_bank_at) / 1000.0 * $5))
               END)::numeric, 3),
             last_bank_at = EXCLUDED.last_bank_at
           RETURNING meter_m`,
          [a.userId, a.day, a.dugM, ctx.now, a.rateMPerS],
          'economy.bankDig',
        )
      )[0];
      return Number(banked?.meter_m ?? 0);
    },
    // Verbatim from POST /dig-finds claim (app.ts): the WHERE
    // re-checks the meter as it stands, so a racing second stroke
    // that already claimed this threshold claims nothing here.
    claimDigFind: async (ctx, a) => {
      const rows = await db.query<{ item_id: string }>(
        `WITH s AS (
           UPDATE dig_state SET meter_m = meter_m - $3, finds = finds + 1
           WHERE user_id = $1 AND meter_m >= $3
           RETURNING user_id
         ), logged AS (
           INSERT INTO pulls (user_id, pool, day, item_id, rarity, created_at)
           SELECT user_id, 'dig', $2, $4, $5,
             -- keep created_at strictly increasing per player: two claims
             -- landing in the same millisecond would otherwise share a
             -- timestamp, and the bag lists finds newest-first by it. The
             -- dig_state row lock serialises racing claims, so the MAX sees
             -- the other claim's committed row. (pulls has no uniqueness on
             -- created_at since migration 47 — this is ordering, not a
             -- collision guard.)
             GREATEST($6, (SELECT COALESCE(MAX(created_at), 0) + 1 FROM pulls WHERE user_id = $1 AND pool = 'dig'))
           FROM s RETURNING user_id
         )
         INSERT INTO inventory (user_id, item_id, quantity, source, acquired_at, expires_at)
         SELECT user_id, $4, 1, 'pull', $6, NULL FROM logged ${LOT_UPSERT} RETURNING item_id`,
        [a.userId, a.day, a.thresholdM, a.item, a.rarity, ctx.now],
        'economy.claimDigFind',
      );
      return !!rows[0];
    },
    // Verbatim from GET /guide (app.ts).
    guideDone: async (_ctx, { userId }) => {
      const rows = await db.query<{ step: string; done_at: string }>(
        'SELECT step, done_at FROM guide_steps WHERE user_id = $1 ORDER BY done_at',
        [userId],
        'economy.guideDone',
      );
      return rows.map((r) => ({ step: r.step, at: Number(r.done_at) }));
    },
    // Verbatim from serverCheck (app.ts).
    guideProbe: async (_ctx, { userId, probe }) => {
      const sql = {
        claw: `SELECT 1 FROM pulls WHERE user_id = $1 AND pool = 'daily' LIMIT 1`,
        vending: `SELECT 1 FROM pulls WHERE user_id = $1 AND pool = 'vending' LIMIT 1`,
        checkpoint: `SELECT 1 FROM checkpoints WHERE owner_id = $1 AND kind = 'named' AND source IN ('beach', 'import') LIMIT 1`,
        star: 'SELECT 1 FROM star_first WHERE user_id = $1 LIMIT 1',
        invite: 'SELECT 1 FROM referrals WHERE inviter_id = $1 LIMIT 1',
      }[probe];
      return (await db.query(sql, [userId], 'economy.guideProbe')).length > 0;
    },
    // Verbatim from POST /guide/:step (app.ts): the row and its gift
    // in one statement, then the bonus marker + gift once every
    // counted step is done. Settle stays a separate command, as the
    // handler called it after the bonus.
    guideStep: async (ctx, a) => {
      const rows = await db.query<{ n: string }>(
        `WITH s AS (
           INSERT INTO guide_steps (user_id, step, done_at) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING RETURNING step
         ), g AS (
           ${REWARD_ROW} SELECT $1, $4, 1, 'reward', $3 FROM s WHERE $4::text IS NOT NULL ${LOT_UPSERT} RETURNING 1
         )
         SELECT (SELECT COUNT(*) FROM s) AS n`,
        [a.userId, a.step, ctx.now, a.gift],
        'economy.guideStep',
      );
      const fresh = Number(rows[0].n) > 0;
      let bonus: string | null = null;
      if (fresh && a.step !== 'invite') {
        // every counted step done: the bonus, once (its own marker row)
        const b = await db.query<{ n: string }>(
          `WITH have AS (
             SELECT COUNT(*) AS n FROM guide_steps WHERE user_id = $1 AND ${COUNTED}
           ), b AS (
             INSERT INTO guide_steps (user_id, step, done_at) SELECT $1, 'bonus', $2 FROM have WHERE n >= $3
             ON CONFLICT DO NOTHING RETURNING 1
           ), g AS (
             ${REWARD_ROW} SELECT $1, $4, 1, 'reward', $2 FROM b ${LOT_UPSERT} RETURNING 1
           )
           SELECT (SELECT COUNT(*) FROM b) AS n`,
          [a.userId, ctx.now, a.bonusSteps, a.bonusGift],
          'economy.guideStep',
        );
        if (Number(b[0].n) > 0) bonus = a.bonusGift;
      }
      return { isNew: fresh, gift: fresh ? a.gift : null, bonus };
    },
    // Verbatim from settle (app.ts): legacy referral, next ladder
    // rung; the rank is unique per inviter, so two friends settling
    // at the same moment can't take the same rung (the loser's
    // statement fails and it retries).
    settleReferral: async (ctx, { inviteeId, settleSteps }) => {
      const r = (
        await db.query<{ inviter_id: string; n: string }>(
          `SELECT inviter_id, (SELECT COUNT(*) FROM guide_steps WHERE user_id = $1 AND ${COUNTED}) AS n
             FROM referrals WHERE invitee_id = $1 AND qualified_at IS NULL AND bonus_bucks IS NULL`,
          [inviteeId],
          'economy.settleReferral',
        )
      )[0];
      if (!r || Number(r.n) < settleSteps) return;
      for (let attempt = 0; attempt < 5; attempt++) {
        const top = await db.query<{ m: number | null }>(
          'SELECT MAX(reward_rank) AS m FROM referrals WHERE inviter_id = $1', [r.inviter_id], 'economy.settleReferral',
        );
        const rank = Number(top[0]?.m ?? 0) + 1;
        const item = ladderReward(rank);
        try {
          await db.query(
            `WITH q AS (
               UPDATE referrals SET qualified_at = $2, reward_rank = $3, reward_item = $4
                WHERE invitee_id = $1 AND qualified_at IS NULL AND bonus_bucks IS NULL
               RETURNING inviter_id
             ), g AS (
               ${REWARD_ROW} SELECT inviter_id, $4, 1, 'reward', $2 FROM q WHERE $4::text IS NOT NULL ${LOT_UPSERT} RETURNING 1
             ), told AS (
               INSERT INTO inbox (user_id, kind, actor_id, item_id, created_at) SELECT inviter_id, 'invite_settled', $1, $4, $2 FROM q RETURNING 1
             )
             SELECT (SELECT COUNT(*) FROM q) AS n`,
            [inviteeId, ctx.now, rank, item],
            'economy.settleReferral',
          );
          return;
        } catch (e) {
          if ((e as { code?: string }).code !== '23505') throw e; // someone else took that rank: try the next
        }
      }
    },
    // Verbatim from POST /referrals/claim (app.ts): one transaction
    // writes the referral, its rank and both bonuses (ClaimAtomic,
    // specs/tla/Invites.tla).
    claimReferral: async (ctx, a) => {
      const created = Number((await db.query<{ created_at: string }>(
        'SELECT created_at FROM users WHERE id = $1', [a.inviteeId], 'economy.claimReferral',
      ))[0]?.created_at ?? 0);
      if (ctx.now - created > a.claimWindowMs) return { status: 'too-old' as const };
      let claimed: { rank: number | null } | null = null;
      for (let attempt = 0; ; attempt++) {
        try {
          claimed = await db.withTransaction(async (tx) => {
            const [r] = await tx.query<{ reward_rank: number | null }>(
              `INSERT INTO referrals (invitee_id, inviter_id, code, created_at, reward_rank, bonus_bucks)
               SELECT $1, $2, $3, $4, CASE WHEN m < $5 THEN m + 1 END, $6
                 FROM (SELECT COALESCE(MAX(reward_rank), 0) AS m FROM referrals WHERE inviter_id = $2) top
               ON CONFLICT (invitee_id) DO NOTHING RETURNING reward_rank`,
              [a.inviteeId, a.inviterId, a.code, ctx.now, a.cap, a.bonusBucks],
              'economy.claimReferral',
            );
            if (!r) return null;
            // credit in user-id order so two players claiming each other's invite at once can't deadlock
            const credits: [string, string][] = [[a.inviteeId, `invited_by:${a.inviterId}`]];
            if (r.reward_rank !== null) credits.push([a.inviterId, `invited:${a.inviteeId}`]);
            credits.sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0));
            for (const [uid, ref] of credits) {
              await pgMoneyCredit(tx, { now: ctx.now }, { userId: uid, cents: a.bonusCents, kind: 'invite_bonus', ref });
            }
            // the inviter's guide (a friend joined) and inbox
            await tx.query(
              `INSERT INTO guide_steps (user_id, step, done_at) VALUES ($1, 'invite', $2) ON CONFLICT DO NOTHING`,
              [a.inviterId, ctx.now],
              'economy.claimReferral',
            );
            await tx.query(
              `INSERT INTO inbox (user_id, kind, actor_id, created_at) VALUES ($1, 'invite_joined', $2, $3)`,
              [a.inviterId, a.inviteeId, ctx.now],
              'economy.claimReferral',
            );
            return { rank: r.reward_rank === null ? null : Number(r.reward_rank) };
          }, 'economy.claimReferral');
          break;
        } catch (e) {
          // another friend took that rank at the same moment: try the next
          if ((e as { code?: string }).code !== '23505' || attempt >= 4) throw e;
        }
      }
      if (!claimed) return { status: 'already' as const };
      return { status: 'claimed' as const, rank: claimed.rank };
    },
    // Verbatim from referralsOf (app.ts) reads; the panel constants
    // (ladder, caps) stay with the handler.
    referrals: async (_ctx, { userId, homeBeachId }) => {
      const code = (await db.query<{ code: string }>(
        'SELECT code FROM beach WHERE id = $1', [homeBeachId], 'economy.referrals',
      ))[0]?.code ?? '';
      const rows = await db.query<{ name: string; qualified_at: string | null; reward_item: string | null; reward_rank: number | null; bonus_bucks: number | null; created_at: string }>(
        `SELECT u.name, r.qualified_at, r.reward_item, r.reward_rank, r.bonus_bucks, r.created_at
           FROM referrals r JOIN users u ON u.id = r.invitee_id
          WHERE r.inviter_id = $1 ORDER BY r.created_at`,
        [userId],
        'economy.referrals',
      );
      return {
        code,
        friends: rows.map((r) => ({
          name: r.name?.trim() || 'Someone',
          joinedAt: Number(r.created_at),
          settled: r.qualified_at !== null,
          /** an old ladder reward (before the beech-buck bonus) */
          reward: r.reward_item,
          /** beech bucks this friend earned you (0 past the cap, or a legacy referral) */
          bucks: r.bonus_bucks !== null && r.reward_rank !== null ? Number(r.bonus_bucks) : 0,
        })),
      };
    },
  };
}

// ---------------------------------------------------------------- submission sessions

export function pgSubmissionSessions(db: Db): Pick<Catalog,
  'issueSubmissionSession' | 'submissionSessionUser'> {
  return {
    // Verbatim from issueSubmissionSession (itemSubmissions.ts),
    // minus token minting/hashing (caller, purity).
    issueSubmissionSession: async (ctx, { tokenHash, sessionHash, ttlMs }) => {
      await db.query('DELETE FROM item_submission_sessions WHERE expires_at <= $1', [ctx.now], 'catalog.issueSubmissionSession');
      const issued = await db.query(
        `INSERT INTO item_submission_sessions (token_hash, session_hash, expires_at)
         SELECT $1, token_hash, LEAST(expires_at, $3) FROM sessions WHERE token_hash = $2 AND expires_at > $4
         RETURNING 1`,
        [tokenHash, sessionHash, ctx.now + ttlMs, ctx.now],
        'catalog.issueSubmissionSession',
      );
      return issued.length > 0;
    },
    // Verbatim from requireSubmissionSession / requireShoreAccount
    // (itemSubmissions.ts / app.ts): the same join both used.
    submissionSessionUser: async (ctx, { tokenHash }) => {
      const [row] = await db.query<{ id: string; name: string }>(
        `SELECT u.id, u.name FROM item_submission_sessions i JOIN sessions s ON s.token_hash = i.session_hash
         JOIN users u ON u.id = s.user_id WHERE i.token_hash = $1 AND i.expires_at > $2 AND s.expires_at > $2`,
        [tokenHash, ctx.now],
        'catalog.submissionSessionUser',
      );
      return row ? { id: row.id, name: row.name } : null;
    },
  };
}
