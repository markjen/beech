// Postgres beach save/editor + inventory reads (plan §3.2, tracking
// issue #330): method bodies are the existing SQL moved verbatim from
// app.ts (sendBeach/saveBeach/overBag/ownedItems/itemsElsewhere/
// pierCounts/sectionCounts/sections PUT/inventory) and liveBeach.ts
// (takeLease/giveUpLease), executed on the same Db/tx the handler used
// — a pure refactor when call sites migrate, behavior-identical by
// construction. fail()s become outcome values the handler maps back to
// the same statuses/messages. pg.ts wires these into createPgStore;
// liveBeach delegates its lease helpers here so there is one copy.

import { nothingGrew, saveShort, type Short } from '../checkpoints.js';
import { toBytes, type Db } from '../db.js';
import type {
  CommandContext, InventoryRow, SandSave, SaveSandResult, SaveSectionsResult,
} from './store.js';

const jsonMap = (v: Record<string, number> | string | null | undefined): Record<string, number> =>
  !v ? {} : typeof v === 'string' ? (JSON.parse(v) as Record<string, number>) : v;

// Verbatim from sendBeach's load (app.ts), minus `AND sand IS NOT NULL`:
// a never-saved beach now returns sand: null instead of no row, and the
// handler 404s on either — the save probes (epoch/grid) need the row
// either way, exactly as their own selects read it today.
export async function pgLoadSand(db: Db, beachId: string, includeSand = true): Promise<SandSave | null> {
  const row = (
    await db.query<{
      location: string | null;
      nx: number;
      ny: number;
      version: number;
      updated_at: string | null;
      epoch: number;
      simulated_until: string | null;
      items: Record<string, number> | string | null;
      sand: unknown;
    }>(
      // Light probe (includeSand false): epoch/grid only, no blob read.
      `SELECT location, nx, ny, version, updated_at, epoch, simulated_until, items${includeSand ? ', sand' : ''} FROM beach WHERE id = $1`,
      [beachId],
      'beach.load',
    )
  )[0];
  if (!row) return null;
  return {
    location: row.location,
    nx: Number(row.nx),
    ny: Number(row.ny),
    version: Number(row.version),
    updatedAt: row.updated_at === null ? null : Number(row.updated_at),
    epoch: Number(row.epoch),
    simulatedUntil: row.simulated_until === null ? null : Number(row.simulated_until),
    items: jsonMap(row.items),
    sand: row.sand === null || row.sand === undefined ? null : toBytes(row.sand),
  };
}

// Verbatim from ownedItems (app.ts); `now` is the caller's clock()
// reading for item expiry.
async function ownedCountsDb(db: Db, userId: string, now: number): Promise<Record<string, number>> {
  const rows = await db.query<{ item_id: string; n: string }>(
    `SELECT item_id, SUM(quantity) AS n FROM inventory WHERE user_id = $1 AND quantity > 0 AND (expires_at IS NULL OR expires_at > $2) GROUP BY item_id`,
    [userId, now],
    'economy.ownedCounts',
  );
  return Object.fromEntries(rows.map((r) => [r.item_id, Number(r.n)]));
}

export function pgOwnedCounts(db: Db, ctx: CommandContext, userId: string): Promise<Record<string, number>> {
  return ownedCountsDb(db, userId, ctx.now);
}

// Verbatim from itemsElsewhere (app.ts), incl. the pier/section counts
// spanning ALL the owner's beaches, target included.
async function itemsElsewhereDb(db: Db, userId: string, exceptBeachId: string): Promise<Record<string, number>> {
  const rows = await db.query<{ items: Record<string, number> | string }>(
    'SELECT items FROM beach WHERE owner_id = $1 AND id <> $2',
    [userId, exceptBeachId],
    'economy.itemsElsewhere',
  );
  const out: Record<string, number> = {};
  for (const r of rows) for (const [k, v] of Object.entries(jsonMap(r.items))) out[k] = (out[k] ?? 0) + Number(v);
  // piers aren't in any save: they're placed by beach_piers rows (docs/PIERS.md)
  const piers = Number(
    (await db.query<{ n: string }>('SELECT COUNT(*) AS n FROM beach_piers WHERE owner_id = $1', [userId], 'economy.itemsElsewhere'))[0]?.n ?? 0,
  );
  if (piers) out.pier = (out.pier ?? 0) + piers;
  // nor are inland sections: beach_sections rows (docs/INLAND_SECTIONS.md)
  const secs = await db.query<{ item_id: string; n: string }>(
    'SELECT item_id, COUNT(*) AS n FROM beach_sections WHERE owner_id = $1 GROUP BY item_id',
    [userId],
    'economy.itemsElsewhere',
  );
  for (const r of secs) out[r.item_id] = (out[r.item_id] ?? 0) + Number(r.n);
  return out;
}

export function pgItemsElsewhere(
  db: Db,
  a: { userId: string; exceptBeachId: string },
): Promise<Record<string, number>> {
  return itemsElsewhereDb(db, a.userId, a.exceptBeachId);
}

// Verbatim from overBag (app.ts): only counts that go up are checked.
async function placedShortDb(
  db: Db,
  userId: string,
  beachId: string,
  placed: Record<string, number>,
  now: number,
): Promise<Short[]> {
  const row = (await db.query<{ items: Record<string, number> | string | null }>(
    'SELECT items FROM beach WHERE id = $1',
    [beachId],
    'economy.placedShort',
  ))[0];
  const stored = jsonMap(row?.items);
  if (nothingGrew(placed, stored)) return [];
  const owned = await ownedCountsDb(db, userId, now);
  const elsewhere = await itemsElsewhereDb(db, userId, beachId);
  return saveShort(placed, stored, owned, elsewhere);
}

export function pgPlacedShort(
  db: Db,
  ctx: CommandContext,
  a: { userId: string; beachId: string; placed: Record<string, number> },
): Promise<Short[]> {
  return placedShortDb(db, a.userId, a.beachId, a.placed, ctx.now);
}

// Verbatim from GET /inventory (app.ts), mapping included; ctx.now
// replaces its Date.now() expiry reading (the app clock, as elsewhere).
export async function pgInventory(db: Db, ctx: CommandContext, userId: string): Promise<InventoryRow[]> {
  const rows = await db.query<{
    item_id: string;
    quantity: number;
    source: string;
    acquired_at: string;
    expires_at: string | null;
    found_by: string | null;
    found_at: string | null;
  }>(
    `SELECT i.item_id, i.quantity, i.source, i.acquired_at, i.expires_at, u.found_by, u.found_at
       FROM inventory i LEFT JOIN unique_items u ON u.item_id = i.item_id
      WHERE i.user_id = $1 AND i.quantity > 0 AND (i.expires_at IS NULL OR i.expires_at > $2)
      ORDER BY i.acquired_at`,
    [userId, ctx.now],
    'economy.inventory',
  );
  return rows.map((r) => ({
    item: r.item_id,
    quantity: Number(r.quantity),
    source: r.source,
    acquiredAt: Number(r.acquired_at),
    expiresAt: r.expires_at === null ? null : Number(r.expires_at),
    // one of a kind: who found it first
    ...(r.found_by !== null ? { foundBy: r.found_by, foundAt: Number(r.found_at) } : {}),
  }));
}

// Verbatim from pierCounts (app.ts).
export async function pgPierCounts(
  db: Db,
  ctx: CommandContext,
  userId: string,
): Promise<{ owned: number; placed: number }> {
  const r = (
    await db.query<{ owned: string | null; placed: string }>(
      `SELECT (SELECT SUM(quantity) FROM inventory WHERE user_id = $1 AND item_id = 'pier' AND quantity > 0 AND (expires_at IS NULL OR expires_at > $2)) AS owned,
              (SELECT COUNT(*) FROM beach_piers WHERE owner_id = $1) AS placed`,
      [userId, ctx.now],
      'beaches.pierCounts',
    )
  )[0];
  return { owned: Number(r?.owned ?? 0), placed: Number(r?.placed ?? 0) };
}

// Verbatim from sectionCounts (app.ts).
async function sectionCountsDb(
  db: Db,
  userId: string,
  sectionIds: readonly string[],
  now: number,
): Promise<{ owned: Record<string, number>; placed: Record<string, number> }> {
  // one after the other: `db` may be a transaction's single connection
  const owned = await db.query<{ item_id: string; n: string }>(
    `SELECT item_id, SUM(quantity) AS n FROM inventory
      WHERE user_id = $1 AND item_id = ANY($2) AND quantity > 0 AND (expires_at IS NULL OR expires_at > $3) GROUP BY item_id`,
    [userId, sectionIds, now],
    'beaches.sectionCounts',
  );
  const placed = await db.query<{ item_id: string; n: string }>(
    'SELECT item_id, COUNT(*) AS n FROM beach_sections WHERE owner_id = $1 GROUP BY item_id',
    [userId],
    'beaches.sectionCounts',
  );
  const map = (rows: { item_id: string; n: string }[]) => Object.fromEntries(rows.map((r) => [r.item_id, Number(r.n)]));
  return { owned: map(owned), placed: map(placed) };
}

export function pgSectionCounts(
  db: Db,
  ctx: CommandContext,
  a: { userId: string; sectionIds: readonly string[] },
): Promise<{ owned: Record<string, number>; placed: Record<string, number> }> {
  return sectionCountsDb(db, a.userId, a.sectionIds, ctx.now);
}

// Verbatim from takeLease (liveBeach.ts): one statement, so two takes
// at once cannot both win. `now`/`ttlMs` are the caller's clock/TTL.
async function takeLeaseDb(
  db: Db,
  beachId: string,
  holder: string,
  force: boolean,
  now: number,
  ttlMs: number,
): Promise<{ ok: true; expiresAt: number } | { ok: false }> {
  const rows = await db.query<{ expires_at: string }>(
    `INSERT INTO sim_lease (beach_id, holder, expires_at) VALUES ($1, $2, $3)
     ON CONFLICT (beach_id) DO UPDATE SET holder = EXCLUDED.holder, expires_at = EXCLUDED.expires_at
     WHERE sim_lease.holder = $2 OR sim_lease.expires_at <= $4 OR $5::boolean
     RETURNING expires_at`,
    [beachId, holder, now + ttlMs, now, force],
    'beaches.takeLease',
  );
  if (!rows[0]) return { ok: false };
  return { ok: true, expiresAt: Number(rows[0].expires_at) };
}

export function pgTakeLease(
  db: Db,
  ctx: CommandContext,
  a: { beachId: string; holder: string; force: boolean; ttlMs: number },
): Promise<{ ok: true; expiresAt: number } | { ok: false }> {
  return takeLeaseDb(db, a.beachId, a.holder, a.force, ctx.now, a.ttlMs);
}

// Verbatim from giveUpLease (liveBeach.ts).
export async function pgGiveUpLease(db: Db, a: { beachId: string; holder: string }): Promise<void> {
  await db.query('DELETE FROM sim_lease WHERE beach_id = $1 AND holder = $2', [a.beachId, a.holder], 'beaches.giveUpLease');
}

// Verbatim from saveBeach's lease fast-refusal read (app.ts).
export async function pgLeaseState(
  db: Db,
  beachId: string,
): Promise<{ holder: string; expiresAt: number } | null> {
  const row = (
    await db.query<{ holder: string; expires_at: string }>(
      'SELECT holder, expires_at FROM sim_lease WHERE beach_id = $1',
      [beachId],
      'beaches.leaseState',
    )
  )[0];
  return row ? { holder: row.holder, expiresAt: Number(row.expires_at) } : null;
}

/** The edit-session fencing read (pgAccounts.pgCheckEditSession's
    statement), inside the save transaction. */
async function editActiveDb(db: Db, userId: string, token: string | null): Promise<boolean> {
  if (!token) return false;
  const rows = await db.query<{ token: string }>(
    'SELECT token FROM edit_sessions WHERE user_id = $1',
    [userId],
    'accounts.checkEditSession',
  );
  return !!rows[0] && rows[0].token === token;
}

/**
 * Verbatim from saveBeach's write phase (app.ts): the player's lock
 * (withPlayerWriteLock), then lease claim or edit-token check
 * (asEditor), then writeSave's overBag re-check and epoch-CAS UPDATE.
 * The lease claim commits even when the save then refuses (over-bag /
 * restored), as today. ctx.now is updated_at (the handler's save
 * timestamp); lease/expiry readings and simulated_until sample
 * ctx.nowAfterLock inside the lock, as liveClock()/clock() did there.
 */
export async function pgSaveSand(
  db: Db,
  ctx: CommandContext,
  a: {
    beachId: string; userId: string;
    editToken: string | null; leaseHolder: string | null; leaseTtlMs: number;
    location: string; nx: number; ny: number;
    sand: Uint8Array; items: Record<string, number>;
    epoch: number | null;
  },
): Promise<SaveSandResult> {
  return db.withTransaction(async (tx) => {
    await tx.query('SELECT id FROM users WHERE id = $1 FOR NO KEY UPDATE', [a.userId], 'beaches.saveSand');
    const insideNow = ctx.nowAfterLock?.() ?? ctx.now;
    if (a.leaseHolder) {
      const claimed = await takeLeaseDb(tx, a.beachId, a.leaseHolder, false, insideNow, a.leaseTtlMs);
      if (!claimed.ok) return { status: 'leased' } as const;
    } else if (!(await editActiveDb(tx, a.userId, a.editToken))) {
      return { status: 'fenced' } as const;
    }
    const short = await placedShortDb(tx, a.userId, a.beachId, a.items, insideNow);
    if (short.length) return { status: 'over-bag', short } as const;
    const rows = await tx.query<{ version: number; epoch: number }>(
      `UPDATE beach SET location = $2, nx = $3, ny = $4, version = version + 1, updated_at = $5, sand = $6, items = $7, simulated_until = $9
        WHERE id = $1 AND ($8::int IS NULL OR epoch <= $8::int) RETURNING version, epoch`,
      [a.beachId, a.location, a.nx, a.ny, ctx.now, a.sand, JSON.stringify(a.items), a.epoch, insideNow],
      'beach.save',
    );
    if (rows[0]) return { status: 'saved', version: Number(rows[0].version), epoch: Number(rows[0].epoch) } as const;
    const exists = await tx.query('SELECT 1 FROM beach WHERE id = $1', [a.beachId], 'beaches.saveSand');
    return exists.length ? ({ status: 'restored' } as const) : ({ status: 'not-found' } as const);
  });
}

/**
 * Verbatim from PUT /beaches/mine/:id/sections' transaction (app.ts):
 * asEditor (player lock + edit token), beach row lock, sections_rev
 * check, placed-vs-owned validation, rows replaced, revision bumped.
 * Refusals return outcomes; they precede every write, so committing
 * the (empty) transaction matches today's rollback.
 */
export async function pgSaveSections(
  db: Db,
  ctx: CommandContext,
  a: { beachId: string; userId: string; editToken: string; rows: string[]; rev: number; sectionIds: readonly string[] },
): Promise<SaveSectionsResult> {
  return db.withTransaction(async (tx) => {
    await tx.query('SELECT id FROM users WHERE id = $1 FOR NO KEY UPDATE', [a.userId], 'beaches.saveSections');
    if (!(await editActiveDb(tx, a.userId, a.editToken))) return { status: 'fenced' } as const;
    const [b] = await tx.query<{ sections_rev: number }>(
      'SELECT sections_rev FROM beach WHERE id = $1 FOR NO KEY UPDATE',
      [a.beachId],
      'beaches.saveSections',
    );
    if (!b) return { status: 'not-found' } as const;
    if (Number(b.sections_rev) !== a.rev) return { status: 'stale-rev' } as const;
    const here = await tx.query<{ item_id: string }>(
      'SELECT item_id FROM beach_sections WHERE beach_id = $1',
      [a.beachId],
      'beaches.saveSections',
    );
    const { owned, placed } = await sectionCountsDb(tx, a.userId, a.sectionIds, ctx.nowAfterLock?.() ?? ctx.now);
    const count = (list: string[], t: string) => list.filter((x) => x === t).length;
    const mineHere = here.map((r) => r.item_id);
    for (const t of new Set(a.rows)) {
      if ((placed[t] ?? 0) - count(mineHere, t) + count(a.rows, t) > (owned[t] ?? 0)) {
        return { status: 'over-bag' } as const;
      }
    }
    const now = ctx.nowAfterLock?.() ?? ctx.now;
    await tx.query('DELETE FROM beach_sections WHERE beach_id = $1', [a.beachId], 'beaches.saveSections');
    for (let i = 0; i < a.rows.length; i++) {
      await tx.query(
        'INSERT INTO beach_sections (beach_id, row, owner_id, item_id, placed_at) VALUES ($1, $2, $3, $4, $5)',
        [a.beachId, i, a.userId, a.rows[i], now],
        'beaches.saveSections',
      );
    }
    const [next] = await tx.query<{ sections_rev: number }>(
      'UPDATE beach SET sections_rev = sections_rev + 1 WHERE id = $1 RETURNING sections_rev',
      [a.beachId],
      'beaches.saveSections',
    );
    return { status: 'saved', rev: Number(next.sections_rev) } as const;
  });
}

// Verbatim from GET /bag's reads (app.ts): lots newest first (the
// order a trade-in takes them) + my one-of-a-kind items.
export async function pgTradeBag(
  db: Db,
  ctx: CommandContext,
  userId: string,
): Promise<{ lots: { item: string; quantity: number; unitCents: number | null }[]; uniqueItems: string[] }> {
  const rows = await db.query<{ item_id: string; quantity: number; unit_cents: number | null }>(
    `SELECT item_id, quantity, unit_cents FROM inventory
      WHERE user_id = $1 AND quantity > 0 AND (expires_at IS NULL OR expires_at > $2)
      ORDER BY acquired_at DESC, id DESC`,
    [userId, ctx.now],
    'economy.tradeBag',
  );
  const uniques = await db.query<{ item_id: string }>(
    'SELECT item_id FROM unique_items WHERE owner_id = $1',
    [userId],
    'economy.tradeBag',
  );
  return {
    lots: rows.map((r) => ({
      item: r.item_id,
      quantity: Number(r.quantity),
      unitCents: r.unit_cents === null ? null : Number(r.unit_cents),
    })),
    uniqueItems: uniques.map((u) => u.item_id),
  };
}
