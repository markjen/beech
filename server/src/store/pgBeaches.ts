// Postgres beaches CRUD + shoreWalk + visit (plan §3.2/§4.6, tracking
// issue #330): method bodies are the existing SQL moved verbatim from
// app.ts / shore.ts, executed on the same Db/tx the handler used — a
// pure refactor when call sites migrate, behavior-identical by
// construction. pg.ts wires these into createPgStore.

import { pgStowLocked } from './pgPets.js';
import type { Db } from '../db.js';
import { beachAllowance } from '../limits.js';
import { BEACH, NODE, PIER_SITE, beachJson, ratingShown, type NodeRow, type Side } from '../shore.js';
import { endOfWalk, shoreWalk, type ShoreWalkPrimitives } from './shoreWalk.js';
import {
  LEADERBOARD_RISING_HALF_LIFE, LEADERBOARD_RISING_WINDOW,
  type CommandContext, type LeaderboardEntry, type MyBeach, type VisitBeachResult,
} from './store.js';

// Verbatim from shoreGraph().linked (shore.ts).
export async function pgLinkedNeighbor(db: Db, beachId: string, side: Side): Promise<NodeRow | null> {
  return (
    await db.query<NodeRow>(
      `SELECT ${NODE} FROM neighbors n JOIN ${BEACH} ON b.id = n.neighbor_beach_id WHERE n.beach_id = $1 AND n.side = $2`,
      [beachId, side],
      'shore.linked',
    )
  )[0] ?? null;
}

// Verbatim from shoreGraph().nextStretch (shore.ts): the right-hand ends
// of stretches worth visiting (someone with a beach, or linked to someone),
// keyset by (created_at, id), wrapping round; coming back to the stretch
// we started in means that's everyone.
function pgShorePrimitives(db: Db): ShoreWalkPrimitives {
  const linked = (id: string, side: Side) => pgLinkedNeighbor(db, id, side);
  const endOf = (a: NodeRow, side: Side) => endOfWalk(linked, a, side);
  const ENDS = `FROM ${BEACH}
     WHERE b.on_shore
       AND NOT EXISTS (SELECT 1 FROM neighbors n WHERE n.beach_id = b.id AND n.side = 'right')
       AND (b.sand IS NOT NULL OR EXISTS (SELECT 1 FROM neighbors n WHERE n.beach_id = b.id))`;
  const nextStretch = async (at: NodeRow, dir: Side): Promise<NodeRow | null> => {
    const r = await endOf(at, 'right');
    const key = [r.created_at, r.id];
    // came all the way round to the stretch we started in: that's everyone
    const same = (n: NodeRow | undefined) => !!n && n.id === r.id;
    if (dir === 'left') {
      const rows =
        (await db.query<NodeRow>(`SELECT ${NODE} ${ENDS} AND (b.created_at, b.id) > ($1::bigint, $2::uuid) ORDER BY b.created_at, b.id LIMIT 1`, key, 'shore.nextStretch')).concat(
          await db.query<NodeRow>(`SELECT ${NODE} ${ENDS} ORDER BY b.created_at, b.id LIMIT 1`, [], 'shore.nextStretch'),
        );
      return rows[0] && !same(rows[0]) ? rows[0] : null; // enter it at its right-hand end, walking left
    }
    const rows =
      (await db.query<NodeRow>(`SELECT ${NODE} ${ENDS} AND (b.created_at, b.id) < ($1::bigint, $2::uuid) ORDER BY b.created_at DESC, b.id DESC LIMIT 1`, key, 'shore.nextStretch')).concat(
        await db.query<NodeRow>(`SELECT ${NODE} ${ENDS} ORDER BY b.created_at DESC, b.id DESC LIMIT 1`, [], 'shore.nextStretch'),
      );
    return rows[0] && !same(rows[0]) ? endOf(rows[0], 'left') : null; // enter it at its left-hand end, walking right
  };
  return { linked, endOf, nextStretch };
}

export function pgShoreWalk(
  db: Db,
  a: { from: NodeRow; dirs: readonly Side[]; count: number; seen?: readonly string[]; publicOnly?: boolean },
) {
  return shoreWalk(pgShorePrimitives(db), a.from, a.dirs, a.count, a.seen ?? [a.from.id], a.publicOnly ?? false);
}

// Verbatim from GET /public/shore's anchor query (app.ts): most-starred
// public beach, ties by latest update then id.
export async function pgPublicAnchor(db: Db): Promise<NodeRow | null> {
  return (
    await db.query<NodeRow>(
      `SELECT ${NODE}
         FROM ${BEACH}
         LEFT JOIN (SELECT beach_id, COUNT(*)::int AS stars FROM favorites GROUP BY beach_id) sc ON sc.beach_id = b.id
        WHERE b.on_shore AND b.sand IS NOT NULL
        ORDER BY COALESCE(sc.stars, 0) DESC, b.updated_at DESC NULLS LAST, b.id
        LIMIT 1`,
      [],
      'readModels.publicAnchor',
    )
  )[0] ?? null;
}

// Verbatim from myBeaches (app.ts), incl. the per-beach linked lookups.
export async function pgListMine(db: Db, userId: string): Promise<MyBeach[]> {
  const rows = await db.query<NodeRow & { home: boolean; on_shore: boolean; items: Record<string, number> | string; pier_attached: boolean; pier_site: boolean; sections_rev: number }>(
    `SELECT ${NODE}, b.home, b.on_shore, b.items, b.sections_rev,
            EXISTS (SELECT 1 FROM beach_piers ap WHERE ap.beach_id = b.id) AS pier_attached, ${PIER_SITE} AS pier_site
       FROM ${BEACH} WHERE b.owner_id = $1 ORDER BY b.home DESC, b.created_at`,
    [userId],
    'beaches.listMine',
  );
  return Promise.all(
    rows.map(async (r) => {
      const [left, right] = await Promise.all([pgLinkedNeighbor(db, r.id, 'left'), pgLinkedNeighbor(db, r.id, 'right')]);
      return {
        id: r.id,
        code: r.code,
        name: r.beach_name,
        home: r.home,
        onShore: r.on_shore,
        location: r.location,
        updatedAt: r.updated_at === null ? null : Number(r.updated_at),
        items: typeof r.items === 'string' ? (JSON.parse(r.items) as Record<string, number>) : r.items,
        left: left ? { ...beachJson(left), yours: left.owner_id === userId } : null,
        right: right ? { ...beachJson(right), yours: right.owner_id === userId } : null,
        // docs/PIERS.md: a site sits between two of your beaches; an
        // attached pier shows there ('active') or waits for the site to
        // come back ('paused')
        pierSite: !!r.pier_site,
        pier: r.pier_attached ? (r.pier_site ? ('active' as const) : ('paused' as const)) : null,
        // docs/INLAND_SECTIONS.md: the rows behind it, front first, and the
        // revision a layout change has to be made from
        sections: r.sections ? r.sections.split(',') : [],
        sectionsRev: Number(r.sections_rev),
      };
    }),
  );
}

// Verbatim from POST /beaches/mine's insert (app.ts): one statement,
// only if you're under your allowance. A code collision throws the
// unique violation for the caller's retry loop, as today.
export async function pgCreateBeach(
  db: Db,
  ctx: CommandContext,
  a: { id: string; ownerId: string; code: string; name: string; location: string; allowance: number },
): Promise<'created' | 'no-room'> {
  const rows = await db.query<{ id: string }>(
    `INSERT INTO beach (id, owner_id, code, name, home, location, created_at)
     SELECT $1, $2, $3, $4, false, NULLIF($5, ''), $6
      WHERE (SELECT COUNT(*) FROM beach WHERE owner_id = $2) < $7
     RETURNING id`,
    [a.id, a.ownerId, a.code, a.name, a.location, ctx.now, a.allowance],
    'beaches.create',
  );
  return rows[0] ? 'created' : 'no-room';
}

// Verbatim from PATCH /beaches/mine/:id (app.ts): name, location, home
// as separate statements in the same order; home is one statement, so
// there's always exactly one home. Caller resolved ownership.
export async function pgUpdateMine(
  db: Db,
  a: { userId: string; beachId: string; name?: string; location?: string; home?: boolean },
): Promise<void> {
  if (a.name !== undefined) await db.query('UPDATE beach SET name = $1 WHERE id = $2', [a.name, a.beachId], 'beaches.updateMine');
  if (a.location !== undefined) await db.query('UPDATE beach SET location = $1 WHERE id = $2', [a.location, a.beachId], 'beaches.updateMine');
  if (a.home === true) {
    await db.query('UPDATE beach SET home = (id = $1) WHERE owner_id = $2', [a.beachId, a.userId], 'beaches.updateMine');
  }
}

// Verbatim from DELETE /beaches/mine/:id (app.ts): links, requests and
// favorites go with it (ON DELETE CASCADE); its pet goes in the bag.
export async function pgDeleteMine(
  db: Db,
  ctx: CommandContext,
  a: { userId: string; beachId: string },
): Promise<'deleted' | 'home'> {
  const rows = await db.withTransaction(async (tx) => {
    await tx.query('SELECT id FROM beach WHERE id = $1 FOR NO KEY UPDATE', [a.beachId], 'beaches.deleteMine');
    const del = await tx.query<{ id: string }>('SELECT id FROM beach WHERE id = $1 AND NOT home', [a.beachId], 'beaches.deleteMine');
    if (del.length) await pgStowLocked(tx, a.beachId, a.userId, ctx.now);
    return del.length ? tx.query('DELETE FROM beach WHERE id = $1 AND NOT home RETURNING id', [a.beachId], 'beaches.deleteMine') : [];
  });
  return rows.length ? 'deleted' : 'home';
}

// Verbatim from allowance (app.ts): one, plus each extra beach you own.
// ctx.now replaces the Date.now() the helper read (callers pass it).
export async function pgAllowance(db: Db, ctx: CommandContext, userId: string): Promise<number> {
  const rows = await db.query<{ n: string | null }>(
    `SELECT SUM(quantity) AS n FROM inventory WHERE user_id = $1 AND item_id = 'beach' AND (expires_at IS NULL OR expires_at > $2)`,
    [userId, ctx.now],
    'beaches.allowance',
  );
  return beachAllowance(Number(rows[0]?.n ?? 0));
}

// Verbatim from beachCount (app.ts).
export async function pgBeachCount(db: Db, userId: string): Promise<number> {
  return Number(
    (await db.query<{ n: string }>('SELECT COUNT(*) AS n FROM beach WHERE owner_id = $1', [userId], 'beaches.count'))[0]?.n ?? 0,
  );
}

// Verbatim from homeOf + mine's ownership check (app.ts).
export async function pgResolveMine(
  db: Db,
  a: { userId: string; beachId?: string },
): Promise<string | null> {
  if (!a.beachId) {
    return (
      (await db.query<{ id: string }>('SELECT id FROM beach WHERE owner_id = $1 ORDER BY home DESC, created_at LIMIT 1', [a.userId], 'beaches.resolveMine'))[0]?.id ?? a.userId
    );
  }
  const rows = await db.query('SELECT 1 FROM beach WHERE id = $1 AND owner_id = $2', [a.beachId, a.userId], 'beaches.resolveMine');
  return rows.length ? a.beachId : null;
}

// Verbatim from ratingOf + the rater's own row (app.ts GET rating).
export async function pgBeachRating(
  db: Db,
  a: { beachId: string; raterId?: string },
): Promise<{ count: number; average: number | null; mine: number | null }> {
  const r = (await db.query<{ n: string; avg: string | null }>('SELECT COUNT(*) AS n, AVG(shells) AS avg FROM ratings WHERE beach_id = $1', [a.beachId], 'readModels.beachRating'))[0];
  const count = Number(r?.n ?? 0);
  let mine: number | null = null;
  if (a.raterId) {
    const mineRow = (await db.query<{ shells: number }>('SELECT shells FROM ratings WHERE rater_id = $1 AND beach_id = $2', [a.raterId, a.beachId], 'readModels.beachRating'))[0];
    mine = mineRow ? Number(mineRow.shells) : null;
  }
  return { count, average: ratingShown(count, r?.avg)?.average ?? null, mine };
}

// Verbatim from isNewAccount (app.ts); ctx.now replaces its `now` arg.
export async function pgIsNewAccount(
  db: Db,
  ctx: CommandContext,
  a: { userId: string; freeTextAfterMs: number },
): Promise<boolean> {
  return (
    ctx.now - Number((await db.query<{ created_at: string }>('SELECT created_at FROM users WHERE id = $1', [a.userId], 'accounts.isNewAccount'))[0]?.created_at ?? 0) <
    a.freeTextAfterMs
  );
}

/**
 * Verbatim from POST /beaches/:code/visit's transaction (app.ts), with
 * its fail()s returned as outcomes. Non-visited outcomes throw inside
 * the transaction (as fail did) so everything rolls back, and map to
 * the outcome outside. The outcome error is caught here, so a composed
 * ambient tx stays healthy on every outcome — safe only because no
 * writes precede the non-visited outcomes (suspension/rate-limit
 * checks are reads, and a non-sent gift writes nothing); keep that
 * ordering if this grows. `compose` builds the tx-bound store for the
 * gift/fold commands, as the handler did.
 */
export async function pgVisitBeach(
  db: Db,
  ctx: CommandContext,
  a: {
    userId: string; ownerId: string; beachId: string;
    shells: number | null; note: string | null; quick: boolean; item: string | null;
    day: string; notesPerHour: number; notesPerBeachDay: number;
    ratingEveryMs: number; giftPerHourLimit: number;
  },
  compose: (tx: Db) => {
    economy: { giftItem: (c: CommandContext, g: { from: string; to: string; toBeach: string; item: string; perHourLimit: number }) => Promise<{ status: string; inboxId?: string }> };
    comms: { foldDay: (c: CommandContext, f: { userId: string; kind: string; actorId: string; beachId: string; day: string }) => Promise<void> };
  },
): Promise<VisitBeachResult> {
  const now = ctx.now;
  const me = a.userId;
  const outcome = (o: VisitBeachResult) => Object.assign(new Error(o.status), { outcome: o });
  try {
    await db.withTransaction(async (tx) => {
      // Serialize a sender’s limits and commit the gift, note, rating and inbox together.
      // The note suspension is read here, under the same row lock the admin's
      // suspension takes (specs/tla/NoteSuspension.tla: checked before the
      // transaction, a suspension could land between the check and the note).
      // Sender AND owner are locked in id order: the merge fence (§5.1)
      // below is lock serialization (on PG 'frozen' never commits), so an
      // unlocked owner read would let a note/rating land mid-merge and be
      // cascade-deleted with the absorbed account; id order also matches
      // giftItem's and the merge freeze's lock order, so a visit-with-gift
      // between the two merge parties can't deadlock against either.
      const parties = await tx.query<{ id: string; until: string | null; merge_state: string | null; deletion_state: string | null }>(
        'SELECT id, notes_suspended_until AS until, merge_state, deletion_state FROM users WHERE id IN ($1, $2) ORDER BY id FOR NO KEY UPDATE',
        [me, a.ownerId],
        'comms.visitBeach',
      );
      const sender = parties.find((r) => r.id === me);
      // Merge fence (§5.1): no note/rating/gift lands on (or from) an
      // account frozen for merge; masked as gift-not-owned like blocked.
      const owner = parties.find((r) => r.id === a.ownerId);
      // A missing row (owner absorbed/deleted under us) masks the same
      // way instead of FK-aborting the note/inbox insert below.
      if (!sender || !owner || sender.merge_state != null || owner.merge_state != null || sender.deletion_state != null || owner.deletion_state != null) throw outcome({ status: 'gift-not-owned' });
      if (a.note !== null && sender?.until !== null && sender?.until !== undefined && Number(sender.until) > now) {
        throw outcome({ status: 'notes-suspended', until: Number(sender.until) });
      }
      if (a.note !== null) {
        const n = (
          await tx.query<{ hour: string; here: string }>(
            `SELECT COUNT(*) FILTER (WHERE created_at > $2) AS hour,
                    COUNT(*) FILTER (WHERE created_at > $3 AND beach_id = $4) AS here
               FROM notes WHERE from_id = $1 AND created_at > LEAST($2, $3)`,
            [me, now - 3600000, now - 86400000, a.beachId],
            'comms.visitBeach',
          )
        )[0];
        if (Number(n.hour) >= a.notesPerHour) throw outcome({ status: 'note-rate-limited', scope: 'hour' });
        if (Number(n.here) >= a.notesPerBeachDay) throw outcome({ status: 'note-rate-limited', scope: 'beach-day' });
      }
      let changedRating = a.shells;
      if (a.shells !== null) {
        const prev = (await tx.query<{ shells: number; updated_at: string }>('SELECT shells, updated_at FROM ratings WHERE rater_id = $1 AND beach_id = $2', [me, a.beachId], 'comms.visitBeach'))[0];
        if (prev) {
          if (Number(prev.shells) === a.shells) changedRating = null;
          else if (now - Number(prev.updated_at) < a.ratingEveryMs) throw outcome({ status: 'rating-rate-limited' });
        }
      }
      // the gift first: it moves (with its own inbox row) or nothing happens at all
      let giftRow: string | null = null;
      if (a.item !== null) {
        const gift = await compose(tx).economy.giftItem(
          { now, actorId: me },
          { from: me, to: a.ownerId, toBeach: a.beachId, item: a.item, perHourLimit: a.giftPerHourLimit },
        );
        if (gift.status === 'rate-limited') throw outcome({ status: 'gift-rate-limited' });
        // 'blocked' is deliberately masked as not-owned here (unlike
        // /gifts' 403): a visit must not reveal that the beach owner
        // blocked the visitor.
        if (gift.status !== 'sent') throw outcome({ status: 'gift-not-owned' });
        giftRow = gift.inboxId ?? null;
      }
      // the note, the rating and the inbox row together. With a gift its row
      // becomes the visit; a rating alone folds into the day's "ratings" row.
      const alone = a.note === null && giftRow === null;
      await tx.query(
        `WITH n AS (
           INSERT INTO notes (from_id, to_id, beach_id, body, quick, created_at)
           SELECT $1, $2, $3, $4, $5, $7 WHERE $4::text IS NOT NULL
           RETURNING id
         ), r AS (
           INSERT INTO ratings (rater_id, beach_id, shells, updated_at)
           SELECT $1, $3, $10, $7 WHERE $10::int IS NOT NULL
           ON CONFLICT (rater_id, beach_id) DO UPDATE SET shells = EXCLUDED.shells, updated_at = EXCLUDED.updated_at
           RETURNING 1
         ), upd AS (
           UPDATE inbox SET kind = 'visit', shells = $6, note_id = (SELECT id FROM n)
            WHERE id = $8::bigint
           RETURNING 1
         ), visit AS (
           INSERT INTO inbox (user_id, kind, actor_id, beach_id, shells, note_id, created_at)
           SELECT $2, 'visit', $1, $3, $6, (SELECT id FROM n), $7
            WHERE $8::bigint IS NULL AND NOT $9::boolean
           RETURNING 1
         )
         SELECT (SELECT COUNT(*) FROM n) AS noted`,
        [me, a.ownerId, a.beachId, a.note, a.quick, a.shells, now, giftRow, alone, changedRating],
        'comms.visitBeach',
      );
      // a rating alone folds into the day's "ratings" row (same tx, so
      // note/rating/fold still commit together; comms.foldDay)
      if (alone && changedRating !== null) {
        await compose(tx).comms.foldDay(
          { now },
          { userId: a.ownerId, kind: 'rating', actorId: me, beachId: a.beachId, day: a.day },
        );
      }
    });
    return { status: 'visited' };
  } catch (e) {
    const o = (e as { outcome?: VisitBeachResult }).outcome;
    if (o) return o;
    throw e;
  }
}

// Verbatim from GET /leaderboard (app.ts): most-starred public beaches.
// 'all': stars right now. 'rising': star velocity, each star made in the
// last LEADERBOARD_RISING_WINDOW weighing 1/2 per
// LEADERBOARD_RISING_HALF_LIFE of age (a star
// today counts 1, two days ago 0.5, six days ago 0.125), counted from
// when that person first starred the beach (star_first), so re-starring
// isn't new. Only stars that still stand count, one per person per
// beach, never the owner's own. Beaches off the shore, or never saved,
// aren't listed. The Firestore form is the event-driven counter shape
// in store.ts (tracked gap, stubs.ts) — this aggregate is its spec.
// Window/half-life are the shared LEADERBOARD_RISING_* constants in
// store.ts, so the API's advertised values match this query's.

export async function pgLeaderboard(
  db: Db,
  ctx: CommandContext,
  a: { board: 'all' | 'rising'; limit: number; viewerId: string },
): Promise<LeaderboardEntry[]> {
  const since = ctx.now - LEADERBOARD_RISING_WINDOW;
  const rows = await db.query<NodeRow & {
    stars: string; recent: string; velocity: string | number | null; starred: boolean;
  }>(
    `SELECT ${NODE},
            COUNT(*) AS stars,
            COUNT(*) FILTER (WHERE s.at > $2) AS recent,
            COALESCE(SUM(POWER(0.5, GREATEST(0, $3::bigint - s.at)::float8 / $4)) FILTER (WHERE s.at > $2), 0) AS velocity,
            BOOL_OR(f.user_id = $1) AS starred
       FROM favorites f
       JOIN ${BEACH} ON b.id = f.beach_id
       JOIN star_first s ON s.user_id = f.user_id AND s.beach_id = f.beach_id
      WHERE b.on_shore AND b.sand IS NOT NULL AND f.user_id <> b.owner_id
      GROUP BY b.id, u.name
     ${a.board === 'rising' ? 'HAVING COUNT(*) FILTER (WHERE s.at > $2) > 0' : ''}
      ORDER BY ${a.board === 'rising' ? 'velocity DESC, stars DESC' : 'stars DESC, velocity DESC'}, b.created_at, b.id
      LIMIT $5`,
    [a.viewerId, since, ctx.now, LEADERBOARD_RISING_HALF_LIFE, a.limit],
    'readModels.leaderboard',
  );
  return rows.map((r) => ({
    node: r,
    stars: Number(r.stars),
    recent: Number(r.recent),
    velocity: Math.round(Number(r.velocity) * 100) / 100,
    starred: !!r.starred,
  }));
}
