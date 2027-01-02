// Postgres live-sim + public-shore commands (plan §3, #330 wave 7):
// SQL moved verbatim from liveBeach.ts (catch-up read/CAS/apply,
// here/viewed/status), shoreSite.ts (lists/search/one/counts/image
// sand/code-exists/random/sitemap/copy info), shareMeta.ts, and
// guide.ts (unique finders). Simulation, rendering, and page
// orchestration stay in those files; only the statements live here.
// Public = on shore + saved, everywhere below (privacy-authoritative,
// plan §2.7: PG-served until cutover).

import type { Db } from '../db.js';
import { toBytes } from '../db.js';
import { BEACH, NODE, PIER_SHOWN, normalizeCode, type NodeRow } from '../shore.js';
import { pgTakeLease } from './pgSave.js';
import type { Beaches, ReadModels, ShoreListRow } from './store.js';

export type PgLiveShore = Pick<
  Beaches,
  'liveState' | 'markSimulated' | 'applyCatchUp' | 'here' | 'viewed' |
  'liveStatus' | 'codeExists' | 'copyInfo' | 'shareMeta'
>;
export type PgShoreReads = Pick<
  ReadModels,
  'shoreList' | 'searchBeaches' | 'shoreBeach' | 'shoreCounts' |
  'publicBeachSand' | 'randomPublicCode' | 'sitemapBeaches' | 'uniqueFinders'
>;

const PUBLIC = `b.on_shore AND b.sand IS NOT NULL`;
// Star score (shoreSite.ts verbatim): favorites joined to their
// first-star time, owner's own star excluded.
const SCORE = `
    LEFT JOIN (
      SELECT f.beach_id,
             COUNT(*) AS stars,
             COUNT(*) FILTER (WHERE s.at > $1) AS recent,
             COALESCE(SUM(POWER(0.5, GREATEST(0, $2::bigint - s.at)::float8 / $3)) FILTER (WHERE s.at > $1), 0) AS velocity
        FROM favorites f
        JOIN beach fb ON fb.id = f.beach_id
        JOIN star_first s ON s.user_id = f.user_id AND s.beach_id = f.beach_id
       WHERE f.user_id <> fb.owner_id
       GROUP BY f.beach_id
    ) sc ON sc.beach_id = b.id`;
const COLS = `${NODE}, COALESCE(sc.stars, 0) AS stars, COALESCE(sc.recent, 0) AS recent, COALESCE(sc.velocity, 0) AS velocity`;

type ListRow = NodeRow & { stars: string | number; recent: string | number; velocity: string | number };
const toRow = (r: ListRow): ShoreListRow => ({
  ...r,
  stars: Number(r.stars),
  recent: Number(r.recent),
  velocity: Number(r.velocity),
});
const scoreArgs = (now: number, windowMs: number, halfLifeMs: number) => [now - windowMs, now, halfLifeMs];

export function pgLiveShore(db: Db): PgLiveShore {
  return {
    // Verbatim from liveBeach run() read.
    liveState: async (_ctx, { beachId }) => {
      const row = (
        await db.query<{
          owner_id: string; name: string; location: string | null; version: number;
          updated_at: string | null; simulated_until: string | null;
          here_until: string | null; owner_seen_at: string | null; sand: unknown;
        }>(
          'SELECT owner_id, name, location, version, updated_at, simulated_until, here_until, owner_seen_at, sand FROM beach WHERE id = $1 AND sand IS NOT NULL',
          [beachId],
          'beaches.liveState',
        )
      )[0];
      if (!row) return null;
      return {
        ownerId: row.owner_id,
        name: row.name,
        location: row.location,
        version: Number(row.version),
        updatedAt: row.updated_at === null ? null : Number(row.updated_at),
        simulatedUntil: row.simulated_until === null ? null : Number(row.simulated_until),
        hereUntil: row.here_until === null ? null : Number(row.here_until),
        ownerSeenAt: row.owner_seen_at === null ? null : Number(row.owner_seen_at),
        sand: toBytes(row.sand),
      };
    },
    // Verbatim CAS stamp (failed/unchanged catch-up).
    markSimulated: async (_ctx, { beachId, version, until }) => {
      await db.query(
        'UPDATE beach SET simulated_until = $2 WHERE id = $1 AND version = $3',
        [beachId, until, version],
        'beaches.markSimulated',
      );
    },
    // Verbatim one-statement apply from liveBeach run(): beach +
    // "Before the tide" checkpoint + event + owner tide inbox fold,
    // only if nobody changed the beach meanwhile; then the event
    // prune. Don't overwrite a "Before the tide" kept earlier during
    // this same away period (created after owner_seen_at), or
    // repeated visitor reads would replace the owner's original
    // pre-away beach with an already-eroded one.
    applyCatchUp: async (_ctx, a) => {
      const cp = a.checkpoint;
      const rows = await db.query<{ version: number }>(
        `WITH upd AS (
           UPDATE beach SET sand = $3, nx = $4, ny = $5, items = $6, version = version + 1, epoch = epoch + 1, simulated_until = $7
            WHERE id = $1 AND version = $2
           RETURNING id, version
         ),
         snap AS (
           INSERT INTO checkpoints (id, owner_id, name, kind, source, from_beach, from_name, location, nx, ny, sand, bytes, items, objects, created_at, origin_beach_id)
           SELECT $8, $9, $10, 'tide', 'beach', $1, $11, $12, $13, $14, $15, $16, $17, $18, $7, $1
            WHERE $19::boolean AND EXISTS (SELECT 1 FROM upd)
           ON CONFLICT (from_beach) WHERE kind = 'tide' DO UPDATE SET
             name = EXCLUDED.name, from_name = EXCLUDED.from_name, location = EXCLUDED.location, nx = EXCLUDED.nx, ny = EXCLUDED.ny,
             sand = EXCLUDED.sand, bytes = EXCLUDED.bytes, items = EXCLUDED.items, objects = EXCLUDED.objects, created_at = EXCLUDED.created_at,
             origin_beach_id = EXCLUDED.origin_beach_id
             WHERE checkpoints.created_at <= $25
           RETURNING id
         ),
         ev AS (
           INSERT INTO beach_events (beach_id, from_at, to_at, tides, sand_moved, lost, brought, checkpoint, created_at)
           SELECT $1, $20, $7, $21, $22, $23, $24, (SELECT id FROM snap), $7
            WHERE EXISTS (SELECT 1 FROM upd)
           RETURNING id
         ),
         inb AS (
           INSERT INTO inbox (user_id, kind, actor_id, beach_id, day, payload, created_at)
           SELECT $9, 'tide', NULL, $1, $26, jsonb_build_object('tides', $21, 'lost', $23, 'brought', $24, 'checkpoint', (SELECT id FROM snap)), $7
            WHERE EXISTS (SELECT 1 FROM upd)
           ON CONFLICT (user_id, kind, beach_id, day) WHERE day IS NOT NULL
           DO UPDATE SET id = EXCLUDED.id, count = inbox.count + 1, created_at = EXCLUDED.created_at, read_at = NULL,
             payload = jsonb_build_object(
               'tides', COALESCE((inbox.payload->>'tides')::int, 0) + COALESCE((EXCLUDED.payload->>'tides')::int, 0),
               'lost', COALESCE((inbox.payload->>'lost')::int, 0) + COALESCE((EXCLUDED.payload->>'lost')::int, 0),
               'brought', COALESCE((inbox.payload->>'brought')::int, 0) + COALESCE((EXCLUDED.payload->>'brought')::int, 0),
               'checkpoint', COALESCE(EXCLUDED.payload->>'checkpoint', inbox.payload->>'checkpoint'))
           RETURNING id
         )
         SELECT version, (SELECT COUNT(*) FROM ev) AS ev FROM upd`,
        [
          a.beachId,
          a.version,
          a.sand,
          a.nx,
          a.ny,
          JSON.stringify(a.items),
          a.until,
          cp.id,
          cp.ownerId,
          cp.name,
          cp.beachName,
          cp.location,
          cp.nx,
          cp.ny,
          cp.sand,
          cp.sand.byteLength,
          JSON.stringify(cp.items),
          cp.objects,
          a.keepBefore,
          a.event.from,
          a.event.tides,
          a.event.sandMoved,
          a.event.lost,
          a.event.brought,
          a.ownerSeenAt,
          a.day,
        ],
        'beaches.applyCatchUp',
      );
      if (!rows[0]) return null;
      await db.query(
        'DELETE FROM beach_events WHERE beach_id = $1 AND created_at < $2',
        [a.beachId, a.pruneEventsBefore],
        'beaches.applyCatchUp',
      );
      return { version: Number(rows[0].version) };
    },
    // Verbatim from liveBeach here(): stamp, then lease renew-or-take.
    here: async (ctx, { beachId, holder, hereMs, leaseTtlMs }) => {
      const t = ctx.now;
      const rows = await db.query<{ epoch: number; viewed_until: string | null }>(
        'UPDATE beach SET here_until = $2 WHERE id = $1 RETURNING epoch, viewed_until',
        [beachId, t + hereMs],
        'beaches.here',
      );
      if (!rows[0]) return null;
      let leased: boolean | undefined;
      if (holder) {
        const renewed = await db.query(
          'UPDATE sim_lease SET expires_at = $3 WHERE beach_id = $1 AND holder = $2 AND expires_at > $4 RETURNING expires_at',
          [beachId, holder, t + leaseTtlMs, t],
          'beaches.here',
        );
        leased = renewed.length > 0 ||
          (await pgTakeLease(db, ctx, { beachId, holder, force: false, ttlMs: leaseTtlMs })).ok;
      }
      return {
        epoch: Number(rows[0].epoch),
        watched: rows[0].viewed_until !== null && Number(rows[0].viewed_until) > t,
        ...(leased === undefined ? {} : { leased }),
      };
    },
    viewed: async (ctx, { beachId, viewMs }) => {
      await db.query(
        'UPDATE beach SET viewed_until = $2 WHERE id = $1',
        [beachId, ctx.now + viewMs],
        'beaches.viewed',
      );
    },
    liveStatus: async (_ctx, { beachId }) => {
      const rows = await db.query<{ version: number; updated_at: string | null; here_until: string | null }>(
        'SELECT version, updated_at, here_until FROM beach WHERE id = $1 AND sand IS NOT NULL',
        [beachId],
        'beaches.liveStatus',
      );
      const r = rows[0];
      if (!r) return null;
      return {
        version: Number(r.version),
        updatedAt: r.updated_at === null ? null : Number(r.updated_at),
        hereUntil: r.here_until === null ? null : Number(r.here_until),
      };
    },
    codeExists: async (_ctx, { code }) =>
      (await db.query('SELECT 1 FROM beach WHERE code = $1', [code], 'beaches.codeExists')).length > 0,
    // Verbatim from the shore beach page copy provenance.
    copyInfo: async (_ctx, { beachId }) => {
      const [row] = await db.query<{ copies: string; from_code: string | null; from_name: string | null }>(
        `SELECT (SELECT COUNT(*) FROM beach_copies WHERE source_beach = b.id) AS copies,
                f.code AS from_code, COALESCE(NULLIF(f.name, ''), fu.name) AS from_name
           FROM beach b LEFT JOIN beach f ON f.id = b.copied_from AND f.on_shore AND f.sand IS NOT NULL
           LEFT JOIN users fu ON fu.id = f.owner_id
          WHERE b.id = $1`,
        [beachId],
        'beaches.copyInfo',
      );
      return {
        copies: Number(row?.copies ?? 0),
        fromCode: row?.from_code ?? null,
        fromName: row?.from_name ?? null,
      };
    },
    // Verbatim from shareMeta: only a beach with a save gets tags.
    shareMeta: async (_ctx, { code }) => {
      const rows = await db.query<{
        name: string; beach_name: string; location: string | null;
        on_shore: boolean; updated_at: string | null; version: number; pier: boolean;
      }>(
        `SELECT u.name, b.name AS beach_name, b.location, b.on_shore, b.updated_at, b.version, ${PIER_SHOWN} AS pier FROM beach b JOIN users u ON u.id = b.owner_id WHERE b.code = $1 AND b.sand IS NOT NULL`,
        [code],
        'beaches.shareMeta',
      );
      const r = rows[0];
      if (!r) return null;
      return {
        name: r.name,
        beachName: r.beach_name,
        location: r.location,
        onShore: r.on_shore,
        updatedAt: r.updated_at === null ? null : Number(r.updated_at),
        version: Number(r.version),
        pier: !!r.pier,
      };
    },
  };
}

export function pgShoreReads(db: Db): PgShoreReads {
  return {
    // Verbatim from shoreSite list().
    shoreList: async (ctx, a) => {
      const args: unknown[] = scoreArgs(ctx.now, a.risingWindowMs, a.risingHalfLifeMs);
      let where = PUBLIC;
      if (a.place) {
        args.push(a.place);
        where += ` AND b.location = $${args.length}`;
      }
      if (a.sort === 'rising') where += ' AND COALESCE(sc.recent, 0) > 0';
      const order =
        a.sort === 'top'
          ? 'stars DESC, velocity DESC, b.updated_at DESC'
          : a.sort === 'rising'
            ? 'velocity DESC, stars DESC'
            : 'b.updated_at DESC';
      args.push(a.limit, a.offset);
      const rows = await db.query<ListRow>(
        `SELECT ${COLS} FROM ${BEACH} ${SCORE} WHERE ${where} ORDER BY ${order}, b.id LIMIT $${args.length - 1} OFFSET $${args.length}`,
        args,
        'readModels.shoreList',
      );
      return rows.map(toRow);
    },
    // Verbatim from shoreSite search().
    searchBeaches: async (ctx, a) => {
      const escaped = a.query.replace(/[\\%_]/g, '\\$&').toLowerCase();
      const args: unknown[] = [
        ...scoreArgs(ctx.now, a.risingWindowMs, a.risingHalfLifeMs),
        `%${escaped}%`,
        a.limit,
      ];
      const rows = await db.query<ListRow>(
        `SELECT ${COLS} FROM ${BEACH} ${SCORE}
          WHERE ${PUBLIC}
            AND (LOWER(b.name) LIKE $4 ESCAPE '\\' OR LOWER(u.name) LIKE $4 ESCAPE '\\')
          ORDER BY stars DESC, b.updated_at DESC, b.id
          LIMIT $5`,
        args,
        'readModels.searchBeaches',
      );
      return rows.map(toRow);
    },
    // Verbatim from shoreSite one().
    shoreBeach: async (ctx, a) => {
      const c = normalizeCode(a.code);
      if (c.length !== 6) return null;
      const rows = await db.query<ListRow>(
        `SELECT ${COLS} FROM ${BEACH} ${SCORE} WHERE b.code = $4 AND ${PUBLIC}`,
        [...scoreArgs(ctx.now, a.risingWindowMs, a.risingHalfLifeMs), c],
        'readModels.shoreBeach',
      );
      return rows[0] ? toRow(rows[0]) : null;
    },
    // Verbatim from shoreSite counts().
    shoreCounts: async () => {
      const rows = await db.query<{ location: string | null; n: string }>(
        `SELECT b.location, COUNT(*) AS n FROM beach b WHERE ${PUBLIC} GROUP BY b.location`,
        [],
        'readModels.shoreCounts',
      );
      const places: Record<string, number> = {};
      let beaches = 0;
      for (const r of rows) {
        beaches += Number(r.n);
        if (r.location) places[r.location] = Number(r.n);
      }
      return { beaches, places };
    },
    // Verbatim from shoreSite image() read.
    publicBeachSand: async (_ctx, { code }) => {
      const rows = await db.query<NodeRow & { sand: unknown }>(
        `SELECT ${NODE}, b.sand FROM ${BEACH} WHERE b.code = $1 AND ${PUBLIC}`,
        [code],
        'readModels.publicBeachSand',
      );
      return rows[0] ? { ...rows[0], sand: toBytes(rows[0].sand) } : null;
    },
    randomPublicCode: async () => {
      const rows = await db.query<{ code: string }>(
        `SELECT b.code FROM beach b WHERE ${PUBLIC} ORDER BY random() LIMIT 1`,
        [],
        'readModels.randomPublicCode',
      );
      return rows[0]?.code ?? null;
    },
    sitemapBeaches: async (_ctx, { limit }) => {
      const rows = await db.query<{ code: string; updated_at: string | null }>(
        `SELECT b.code, b.updated_at FROM beach b WHERE ${PUBLIC} ORDER BY b.updated_at DESC NULLS LAST LIMIT $1`,
        [limit],
        'readModels.sitemapBeaches',
      );
      return rows.map((r) => ({
        code: r.code,
        updatedAt: r.updated_at === null ? null : Number(r.updated_at),
      }));
    },
    // Verbatim from guide uniqueFinders().
    uniqueFinders: async () => {
      const rows = await db.query<{ item_id: string; found_by: string }>(
        'SELECT item_id, found_by FROM unique_items WHERE owner_id IS NOT NULL',
        [],
        'readModels.uniqueFinders',
      );
      return Object.fromEntries(rows.map((r) => [r.item_id, r.found_by]));
    },
  };
}
