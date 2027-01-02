// Postgres pets commands (plan §3, #330 wave 6 gameplay): SQL moved
// verbatim from animals.ts (food & feeding, resident pets, bag pets,
// snack toss/return) and the two app.ts pet-route transactions
// (POST /animals/feed, POST /animals/feed/return). Pure rules
// (mood, thresholds, name/home cleaning) stay in animals.ts; only the
// database statements live here, executed on the same Db/tx the
// caller used. Transaction boundaries are today's: adopt/stow/place/
// visitor-feed/appearance/toss/return each hold the beach (and for
// place, player) lock in one transaction (specs/tla/Pets.tla,
// Snacks.tla); nested transact joins the ambient transaction.

import type { Db } from '../db.js';
import {
  appearanceText, befriendThreshold, cleanHome, petMood, SNACK_OUT_MS, TREAT_ITEM_ID,
  PET_CRAB_ITEM_ID, utcDayStart,
} from '../animals.js';
import { LOT_UPSERT } from '../inventoryLots.js';
import { petSpec } from '../petCatalog.js';
import { parseAppearance } from '../petAppearance.js';
import type {
  AdoptPetResult, BagPetDto, BondDto, CommandContext, PetDto, Pets,
  PlacePetResult, TossSnackResult, VisitorFeedResult,
} from './store.js';

interface PetRow {
  beach_id: string;
  species: string;
  name: string;
  variant: number;
  appearance: string | null;
  source: 'befriended' | 'shop';
  last_fed_at: string;
  fed_count: number;
  home_x: number | null;
  home_z: number | null;
}

const PET_COLS = 'beach_id, species, name, variant, appearance, source, last_fed_at, fed_count, home_x, home_z';

function toPetDto(r: PetRow, now: number): PetDto {
  const lastFedAt = Number(r.last_fed_at);
  return {
    beachId: r.beach_id,
    species: r.species,
    name: r.name,
    variant: Number(r.variant),
    appearance: parseAppearance(r.species, r.appearance),
    source: r.source,
    lastFedAt,
    fedCount: Number(r.fed_count),
    mood: petMood(lastFedAt, now),
    home: r.home_x === null || r.home_x === undefined || r.home_z === null ? null : { x: Number(r.home_x), z: Number(r.home_z) },
  };
}

type BagRow = {
  id: string; species: string; name: string; variant: number;
  appearance: string | null; source: 'befriended' | 'shop'; fed_count: number;
};

const toBagPetDto = (r: BagRow): BagPetDto => ({
  id: Number(r.id),
  species: r.species,
  name: r.name,
  variant: Number(r.variant),
  appearance: parseAppearance(r.species, r.appearance),
  source: r.source,
  fedCount: Number(r.fed_count),
});

/** Count how many unexpired instances of a consumable item a user owns. */
async function countConsumable(db: Db, userId: string, itemId: string, now: number): Promise<number> {
  const rows = await db.query<{ n: string | null }>(
    `SELECT COALESCE(SUM(quantity), 0) AS n FROM inventory
      WHERE user_id = $1 AND item_id = $2 AND quantity > 0
        AND (expires_at IS NULL OR expires_at > $3)`,
    [userId, itemId, now],
    'pets.countConsumable',
  );
  return Number(rows[0]?.n ?? 0);
}

/** Atomically consume 1 unexpired consumable item from inventory. */
async function consumeItem(
  db: Db,
  userId: string,
  itemId: string,
  now: number,
): Promise<{ ok: boolean; remaining: number; rowId?: number }> {
  const rows = await db.query<{ id: number }>(
    `UPDATE inventory
        SET quantity = quantity - 1
      WHERE id = (
        SELECT id FROM inventory
         WHERE user_id = $1 AND item_id = $2 AND quantity > 0
           AND (expires_at IS NULL OR expires_at > $3)
         ORDER BY acquired_at ASC, id ASC
         LIMIT 1
         FOR UPDATE SKIP LOCKED
      )
      RETURNING id`,
    [userId, itemId, now],
    'pets.consumeItem',
  );
  const remaining = await countConsumable(db, userId, itemId, now);
  return { ok: rows.length > 0, remaining, ...(rows[0] ? { rowId: Number(rows[0].id) } : {}) };
}

const countTreats = (db: Db, userId: string, now: number) => countConsumable(db, userId, TREAT_ITEM_ID, now);
const consumeTreat = (db: Db, userId: string, now: number) => consumeItem(db, userId, TREAT_ITEM_ID, now);

async function getBeachPet(db: Db, beachId: string, now: number): Promise<PetDto | null> {
  const rows = await db.query<PetRow>(
    `SELECT ${PET_COLS} FROM beach_pets WHERE beach_id = $1`,
    [beachId],
    'pets.beachPet',
  );
  return rows[0] ? toPetDto(rows[0], now) : null;
}

async function getBondProgress(db: Db, beachId: string, species = 'crab'): Promise<BondDto> {
  const rows = await db.query<{ feed_count: number }>(
    `SELECT feed_count FROM wild_feed_progress WHERE beach_id = $1 AND species = $2`,
    [beachId, species],
    'pets.bondProgress',
  );
  const feedCount = Number(rows[0]?.feed_count ?? 0);
  const threshold = befriendThreshold(species);
  return { species, feedCount, threshold, ready: feedCount >= threshold };
}

async function recordWildFeed(db: Db, beachId: string, species: string, now: number): Promise<BondDto> {
  const rows = await db.query<{ feed_count: number }>(
    `INSERT INTO wild_feed_progress (beach_id, species, feed_count, updated_at)
     VALUES ($1, $2, 1, $3)
     ON CONFLICT (beach_id, species) DO UPDATE
       SET feed_count = wild_feed_progress.feed_count + 1,
           updated_at = EXCLUDED.updated_at
     RETURNING feed_count`,
    [beachId, species, now],
    'pets.recordWildFeed',
  );
  const feedCount = Number(rows[0]?.feed_count ?? 1);
  const threshold = befriendThreshold(species);
  return { species, feedCount, threshold, ready: feedCount >= threshold };
}

async function feedBeachPet(
  db: Db,
  beachId: string,
  feederId: string,
  feederName: string,
  now: number,
): Promise<PetDto | null> {
  const rows = await db.query<PetRow>(
    `UPDATE beach_pets
        SET last_fed_at = $2, last_fed_by = $3, fed_count = fed_count + 1
      WHERE beach_id = $1
      RETURNING ${PET_COLS}`,
    [beachId, now, feederId],
    'pets.feed',
  );
  if (!rows[0]) return null;
  await db.query(
    `INSERT INTO pet_feed_log (beach_id, feeder_id, feeder_name, fed_at)
     VALUES ($1, $2, $3, $4)`,
    [beachId, feederId, feederName, now],
    'pets.feed',
  );
  return toPetDto(rows[0], now);
}

/** Remember the snack just tossed on a beach (replacing any earlier one: the client keeps one at a time). */
async function recordSnackOut(
  db: Db,
  s: { beachId: string; userId: string; inventoryId?: number; now: number; wildSpecies?: string; petPrevFedAt?: number },
): Promise<void> {
  await db.query(
    `INSERT INTO beach_snacks (beach_id, user_id, inventory_id, tossed_at, wild_species, pet_prev_fed_at)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (beach_id) DO UPDATE
       SET user_id = EXCLUDED.user_id, inventory_id = EXCLUDED.inventory_id, tossed_at = EXCLUDED.tossed_at,
           wild_species = EXCLUDED.wild_species, pet_prev_fed_at = EXCLUDED.pet_prev_fed_at`,
    [s.beachId, s.userId, s.inventoryId ?? null, s.now, s.wildSpecies ?? null, s.petPrevFedAt ?? null],
    'pets.tossSnack',
  );
}

type AdoptOpts = Parameters<Pets['adopt']>[1] & { now: number };

async function adoptLocked(db: Db, opts: AdoptOpts): Promise<AdoptPetResult> {
  const existing = await getBeachPet(db, opts.beachId, opts.now);
  if (existing) return { ok: false, status: 409, error: 'this beach already has a pet' };

  if (opts.mode === 'befriend') {
    const bond = await getBondProgress(db, opts.beachId, opts.species);
    if (!bond.ready) {
      return {
        ok: false,
        status: 409,
        error: `feed wild visitors ${bond.threshold - bond.feedCount} more time(s) to befriend one`,
      };
    }
    const rows = await db.query<PetRow>(
      `INSERT INTO beach_pets (beach_id, species, name, variant, appearance, source, last_fed_at, last_fed_by, fed_count, created_at)
       VALUES ($1, $2, $3, 0, $6, 'befriended', $4, $5, 1, $4)
       ON CONFLICT (beach_id) DO NOTHING
       RETURNING ${PET_COLS}`,
      [opts.beachId, opts.species, opts.name, opts.now, opts.userId, appearanceText(opts.species, opts.appearance)],
      'pets.adopt',
    );
    if (!rows[0]) return { ok: false, status: 409, error: 'this beach already has a pet' };
    await db.query(`DELETE FROM wild_feed_progress WHERE beach_id = $1 AND species = $2`, [opts.beachId, opts.species], 'pets.adopt');
    // the befriended crab ate the snack that's out: it can't be picked back up
    await db.query(`DELETE FROM beach_snacks WHERE beach_id = $1`, [opts.beachId], 'pets.adopt');
    return { ok: true, pet: toPetDto(rows[0], opts.now) };
  }

  // Shop path: consume 1 pet-<species> atomically
  const spec = petSpec(opts.species);
  const itemId = spec?.item ?? PET_CRAB_ITEM_ID;
  const consumed = await consumeItem(db, opts.userId, itemId, opts.now);
  if (!consumed.ok) return { ok: false, status: 409, error: `no pet ${(spec?.name ?? 'sand crab').toLowerCase()} in your bag` };

  const rows = await db.query<PetRow>(
    `INSERT INTO beach_pets (beach_id, species, name, variant, appearance, source, last_fed_at, last_fed_by, fed_count, created_at, home_x, home_z)
     VALUES ($1, $2, $3, 0, $8, 'shop', $4, $5, 1, $4, $6, $7)
     ON CONFLICT (beach_id) DO NOTHING
     RETURNING ${PET_COLS}`,
    [opts.beachId, opts.species, opts.name, opts.now, opts.userId, opts.home?.x ?? null, opts.home?.z ?? null, appearanceText(opts.species, opts.appearance)],
    'pets.adopt',
  );
  if (!rows[0]) {
    // Refund the consumed item if a concurrent adopt won the race
    await db.query(
      `INSERT INTO inventory (user_id, item_id, quantity, source, acquired_at, expires_at)
       VALUES ($1, $2, 1, 'shop', $3, NULL)`,
      [opts.userId, itemId, opts.now],
      'pets.adopt',
    );
    return { ok: false, status: 409, error: 'this beach already has a pet' };
  }
  return { ok: true, pet: toPetDto(rows[0], opts.now) };
}

/** Has this visitor already fed this beach's pet today (UTC)? */
async function hasVisitorFedToday(db: Db, beachId: string, visitorId: string, now: number): Promise<boolean> {
  const rows = await db.query<{ id: string }>(
    `SELECT id FROM pet_feed_log
      WHERE beach_id = $1 AND feeder_id = $2 AND fed_at >= $3
      LIMIT 1`,
    [beachId, visitorId, utcDayStart(now)],
    'pets.hasVisitorFedToday',
  );
  return rows.length > 0;
}

type VisitOpts = Parameters<Pets['visitorFeed']>[1] & { now: number };

async function visitLocked(db: Db, opts: VisitOpts): Promise<VisitorFeedResult> {
  const existing = await getBeachPet(db, opts.beachId, opts.now);
  if (!existing) return { ok: false, status: 404, error: 'no pet on this beach' };

  // the owner's inbox row for the feed, in the same transaction as the feed
  // itself: a row exists exactly when a visitor fed the pet. The owner
  // feeding their own pet writes none. The row is the owner's notice (and
  // push) instead of a toast when they next open the beach.
  const ownerId = (await db.query<{ owner_id: string }>('SELECT owner_id FROM beach WHERE id = $1', [opts.beachId], 'pets.visitorFeed'))[0]?.owner_id ?? null;
  const tellOwner = async (pet: PetDto) => {
    if (!ownerId || ownerId === opts.visitorId) return;
    await db.query(
      `INSERT INTO inbox (user_id, kind, actor_id, beach_id, payload, created_at) VALUES ($1, 'pet_fed', $2, $3, $4::jsonb, $5)`,
      [ownerId, opts.visitorId, opts.beachId, JSON.stringify({ pet: pet.name }), opts.now],
      'pets.visitorFeed',
    );
  };

  const alreadyFree = await hasVisitorFedToday(db, opts.beachId, opts.visitorId, opts.now);
  if (!alreadyFree && !opts.useFood) {
    const pet = await feedBeachPet(db, opts.beachId, opts.visitorId, opts.visitorName, opts.now);
    if (!pet) return { ok: false, status: 404, error: 'no pet on this beach' };
    await tellOwner(pet);
    return { ok: true, pet, usedFood: false, freeUsedToday: true };
  }

  // Free daily feed already used (or visitor explicitly chose to spend own food)
  const consumed = await consumeTreat(db, opts.visitorId, opts.now);
  if (!consumed.ok) {
    return {
      ok: false,
      status: 409,
      error: 'already gave your free snack today — bring beach snacks to feed again',
      freeUsedToday: true,
    };
  }
  const pet = await feedBeachPet(db, opts.beachId, opts.visitorId, opts.visitorName, opts.now);
  if (!pet) return { ok: false, status: 404, error: 'no pet on this beach' };
  await tellOwner(pet);
  return { ok: true, pet, usedFood: true, remaining: consumed.remaining, freeUsedToday: true };
}

/**
 * Put a beach's pet in its owner's bag (the caller holds the beach lock).
 * It keeps its name and feeds, and how hungry it was: it doesn't get
 * hungrier in the bag. Exported for beaches.deleteMine (pgBeaches),
 * which stows inside its delete transaction.
 */
export async function pgStowLocked(db: Db, beachId: string, userId: string, now: number): Promise<BagPetDto | null> {
  const rows = await db.query<PetRow & { created_at: string }>(
    `DELETE FROM beach_pets WHERE beach_id = $1 RETURNING ${PET_COLS}, created_at`,
    [beachId],
    'pets.stow',
  );
  const r = rows[0];
  if (!r) return null;
  const hunger = Math.max(0, now - Number(r.last_fed_at));
  const bag = await db.query<{ id: string }>(
    `INSERT INTO pet_bag (user_id, species, name, variant, appearance, source, fed_count, hunger_ms, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id`,
    [userId, r.species, r.name, r.variant, r.appearance, r.source, r.fed_count, hunger, now],
    'pets.stow',
  );
  // a snack out for this pet can't be taken back from a pet that's gone
  await db.query(`DELETE FROM beach_snacks WHERE beach_id = $1 AND pet_prev_fed_at IS NOT NULL`, [beachId], 'pets.stow');
  return {
    id: Number(bag[0].id),
    species: r.species,
    name: r.name,
    variant: Number(r.variant),
    appearance: parseAppearance(r.species, r.appearance),
    source: r.source,
    fedCount: Number(r.fed_count),
  };
}

export function pgPets(db: Db): Pets {
  return {
    beachPet: (ctx, { beachId }) => getBeachPet(db, beachId, ctx.now),
    bondProgress: (_ctx, { beachId, species }) => getBondProgress(db, beachId, species),
    recordWildFeed: (ctx, { beachId, species }) => recordWildFeed(db, beachId, species, ctx.now),
    feed: (ctx, { beachId, userId, userName }) => feedBeachPet(db, beachId, userId, userName, ctx.now),

    // Verbatim from POST /animals/feed (app.ts): a toss and a pickup
    // take the same beach lock before touching inventory or the snack
    // row. ctx.now is sampled inside the lock, as clock() was.
    tossSnack: async (ctx, { beachId, userId, userName, species }): Promise<TossSnackResult> =>
      db.withTransaction(async (tx) => {
        await tx.query('SELECT id FROM beach WHERE id = $1 FOR NO KEY UPDATE', [beachId], 'pets.tossSnack');
        const now = ctx.nowAfterLock?.() ?? ctx.now;
        const res = await consumeTreat(tx, userId, now);
        if (!res.ok) return null;

        const existingPet = await getBeachPet(tx, beachId, now);
        if (existingPet) {
          const pet = await feedBeachPet(tx, beachId, userId, userName, now);
          await recordSnackOut(tx, { beachId, userId, inventoryId: res.rowId, now, petPrevFedAt: existingPet.lastFedAt });
          return { remaining: res.remaining, pet: pet! };
        }
        const bond = await recordWildFeed(tx, beachId, species, now);
        await recordSnackOut(tx, { beachId, userId, inventoryId: res.rowId, now, wildSpecies: species });
        return { remaining: res.remaining, bond };
      }, 'pets.tossSnack'),

    // Verbatim from POST /animals/feed/return (app.ts) + returnSnack
    // (animals.ts): pick the snack that's out back up — it goes back
    // in the bag, and what tossing it did is undone (one less wild
    // feed toward befriending, or the pet's feed taken back).
    returnSnack: async (ctx, { beachId, userId }) =>
      db.withTransaction(async (tx) => {
        await tx.query('SELECT id FROM beach WHERE id = $1 FOR NO KEY UPDATE', [beachId], 'pets.returnSnack');
        const now = ctx.nowAfterLock?.() ?? ctx.now;
        const rows = await tx.query<{ inventory_id: string | null; tossed_at: string; wild_species: string | null; pet_prev_fed_at: string | null }>(
          `DELETE FROM beach_snacks WHERE beach_id = $1 AND user_id = $2 AND tossed_at > $3
           RETURNING inventory_id, tossed_at, wild_species, pet_prev_fed_at`,
          [beachId, userId, now - SNACK_OUT_MS],
          'pets.returnSnack',
        );
        const r = rows[0];
        if (!r) return null;
        const back = r.inventory_id
          ? await tx.query<{ id: number }>(`UPDATE inventory SET quantity = quantity + 1 WHERE id = $1 AND user_id = $2 RETURNING id`, [r.inventory_id, userId], 'pets.returnSnack')
          : [];
        if (!back.length) {
          await tx.query(
            `INSERT INTO inventory (user_id, item_id, quantity, source, acquired_at, expires_at)
             VALUES ($1, $2, 1, 'shop', $3, NULL)`,
            [userId, TREAT_ITEM_ID, now],
            'pets.returnSnack',
          );
        }
        const tossedAt = Number(r.tossed_at);
        if (r.wild_species) {
          await tx.query(
            `UPDATE wild_feed_progress SET feed_count = GREATEST(0, feed_count - 1), updated_at = $3
              WHERE beach_id = $1 AND species = $2`,
            [beachId, r.wild_species, now],
            'pets.returnSnack',
          );
        }
        if (r.pet_prev_fed_at !== null) {
          // only if nobody fed the pet since
          await tx.query(
            `UPDATE beach_pets SET last_fed_at = $3, fed_count = GREATEST(0, fed_count - 1)
              WHERE beach_id = $1 AND last_fed_at = $2`,
            [beachId, tossedAt, Number(r.pet_prev_fed_at)],
            'pets.returnSnack',
          );
          await tx.query(`DELETE FROM pet_feed_log WHERE beach_id = $1 AND feeder_id = $2 AND fed_at = $3`, [beachId, userId, tossedAt], 'pets.returnSnack');
        }
        return {
          remaining: await countTreats(tx, userId, now),
          pet: await getBeachPet(tx, beachId, now),
          bond: await getBondProgress(tx, beachId, r.wild_species ?? 'crab'),
        };
      }, 'pets.returnSnack'),

    // One transaction holding the beach lock, like a toss and a pickup:
    // otherwise a snack picked up between reading the bond and
    // inserting the pet would leave a crab befriended for one feed
    // less, with the snack back in the bag (Snacks.tla).
    adopt: (ctx, a) =>
      db.withTransaction(async (tx) => {
        await tx.query('SELECT id FROM beach WHERE id = $1 FOR NO KEY UPDATE', [a.beachId], 'pets.adopt');
        return adoptLocked(tx, { ...a, now: ctx.now });
      }, 'pets.adopt'),

    // POST /pet/stow: one transaction holding the beach lock (Pets.tla, Stow).
    stow: (ctx, { beachId, userId }) =>
      db.withTransaction(async (tx) => {
        await tx.query('SELECT id FROM beach WHERE id = $1 FOR NO KEY UPDATE', [beachId], 'pets.stow');
        return pgStowLocked(tx, beachId, userId, ctx.now);
      }, 'pets.stow'),

    // One transaction holding the player lock and the beach lock: in
    // steps, two devices could put one pet on two beaches, or lose it
    // when another pet got there first (Pets.tla NeverTwice/NeverLost).
    place: async (ctx, a): Promise<PlacePetResult> =>
      db.withTransaction(async (tx) => {
        await tx.query('SELECT id FROM users WHERE id = $1 FOR NO KEY UPDATE', [a.userId], 'pets.place');
        await tx.query('SELECT id FROM beach WHERE id = $1 FOR NO KEY UPDATE', [a.beachId], 'pets.place');
        if (await getBeachPet(tx, a.beachId, ctx.now)) return { ok: false, status: 409, error: 'this beach already has a pet' };
        const rows = await tx.query<{ species: string; name: string; variant: number; appearance: string | null; source: string; fed_count: number; hunger_ms: string }>(
          `DELETE FROM pet_bag WHERE id = $1 AND user_id = $2
           RETURNING species, name, variant, appearance, source, fed_count, hunger_ms`,
          [a.petId, a.userId],
          'pets.place',
        );
        const b = rows[0];
        if (!b) return { ok: false, status: 404, error: 'that pet isn’t in your bag' };
        const home = cleanHome(a.home);
        const ins = await tx.query<PetRow>(
          `INSERT INTO beach_pets (beach_id, species, name, variant, appearance, source, last_fed_at, last_fed_by, fed_count, created_at, home_x, home_z)
           VALUES ($1, $2, $3, $4, $11, $5, $6, NULL, $7, $8, $9, $10)
           RETURNING ${PET_COLS}`,
          [a.beachId, b.species, b.name, b.variant, b.source, ctx.now - Number(b.hunger_ms), b.fed_count, ctx.now, home?.x ?? null, home?.z ?? null, b.appearance],
          'pets.place',
        );
        return { ok: true, pet: toPetDto(ins[0], ctx.now) };
      }, 'pets.place'),

    // Your pets in the bag, oldest first.
    bag: async (_ctx, { userId }) => {
      const rows = await db.query<BagRow>(
        `SELECT id, species, name, variant, appearance, source, fed_count FROM pet_bag WHERE user_id = $1 ORDER BY created_at, id`,
        [userId],
        'pets.bag',
      );
      return rows.map(toBagPetDto);
    },

    // One transaction holding the beach lock: two requests at once
    // must not both see "not fed today" (Snacks.tla, OneFreeFeedADay).
    visitorFeed: (ctx, a) =>
      db.withTransaction(async (tx) => {
        await tx.query('SELECT id FROM beach WHERE id = $1 FOR NO KEY UPDATE', [a.beachId], 'pets.visitorFeed');
        return visitLocked(tx, { ...a, now: ctx.now });
      }, 'pets.visitorFeed'),

    renameBeachPet: async (ctx, { beachId, name }) => {
      const rows = await db.query<PetRow>(
        `UPDATE beach_pets SET name = $2 WHERE beach_id = $1
         RETURNING ${PET_COLS}`,
        [beachId, name],
        'pets.renameBeachPet',
      );
      return rows[0] ? toPetDto(rows[0], ctx.now) : null;
    },

    // Rename a pet in the bag (Pet Builder name field). Owner-only.
    renameBagPet: async (_ctx, { petId, userId, name }) => {
      const rows = await db.query<BagRow>(
        `UPDATE pet_bag SET name = $3 WHERE id = $1 AND user_id = $2
         RETURNING id, species, name, variant, appearance, source, fed_count`,
        [petId, userId, name],
        'pets.renameBagPet',
      );
      return rows[0] ? toBagPetDto(rows[0]) : null;
    },

    // One transaction holding the beach lock (Pets.tla, CustomiseRead):
    // the look is checked against the species of the pet it is written
    // to. In two statements, a stow and a place in between would put a
    // look made for one species on another pet.
    updateBeachAppearance: (ctx, { beachId, appearance }) =>
      db.withTransaction(async (tx) => {
        await tx.query('SELECT id FROM beach WHERE id = $1 FOR NO KEY UPDATE', [beachId], 'pets.updateBeachAppearance');
        const current = await getBeachPet(tx, beachId, ctx.now);
        if (!current) return null;
        const rows = await tx.query<PetRow>(
          `UPDATE beach_pets SET appearance = $2 WHERE beach_id = $1
           RETURNING ${PET_COLS}`,
          [beachId, appearanceText(current.species, appearance as Parameters<typeof appearanceText>[1])],
          'pets.updateBeachAppearance',
        );
        return rows[0] ? toPetDto(rows[0], ctx.now) : null;
      }, 'pets.updateBeachAppearance'),

    // Customise a pet in the bag (Pet Builder). Owner-only.
    updateBagAppearance: async (_ctx, { petId, userId, appearance }) => {
      const current = await db.query<{ species: string }>(`SELECT species FROM pet_bag WHERE id = $1 AND user_id = $2`, [petId, userId], 'pets.updateBagAppearance');
      if (!current[0]) return null;
      const rows = await db.query<BagRow>(
        `UPDATE pet_bag SET appearance = $3 WHERE id = $1 AND user_id = $2
         RETURNING id, species, name, variant, appearance, source, fed_count`,
        [petId, userId, appearanceText(current[0].species, appearance as Parameters<typeof appearanceText>[1])],
        'pets.updateBagAppearance',
      );
      return rows[0] ? toBagPetDto(rows[0]) : null;
    },

    // Move a pet to a new spot on its beach (picked up and set down).
    setHome: async (ctx, { beachId, home }) => {
      const rows = await db.query<PetRow>(
        `UPDATE beach_pets SET home_x = $2, home_z = $3 WHERE beach_id = $1 RETURNING ${PET_COLS}`,
        [beachId, home?.x ?? null, home?.z ?? null],
        'pets.setHome',
      );
      return rows[0] ? toPetDto(rows[0], ctx.now) : null;
    },

    // Recent non-owner feeds for a beach's pet (newest first, up to 5).
    recentFeeders: async (_ctx, { beachId, ownerId }) => {
      const rows = ownerId
        ? await db.query<{ feeder_name: string; fed_at: string }>(
            `SELECT feeder_name, fed_at FROM pet_feed_log
              WHERE beach_id = $1 AND (feeder_id IS NULL OR feeder_id <> $2)
              ORDER BY fed_at DESC, id DESC LIMIT 5`,
            [beachId, ownerId],
            'pets.recentFeeders',
          )
        : await db.query<{ feeder_name: string; fed_at: string }>(
            `SELECT feeder_name, fed_at FROM pet_feed_log
              WHERE beach_id = $1
              ORDER BY fed_at DESC, id DESC LIMIT 5`,
            [beachId],
            'pets.recentFeeders',
          );
      return rows.map((r) => ({ name: r.feeder_name || 'A visitor', at: Number(r.fed_at) }));
    },

    hasVisitorFedToday: (ctx, { beachId, visitorId }) => hasVisitorFedToday(db, beachId, visitorId, ctx.now),
    countConsumable: (ctx, { userId, itemId }) => countConsumable(db, userId, itemId, ctx.now),
    consumeItem: (ctx, { userId, itemId }) => consumeItem(db, userId, itemId, ctx.now),

    // Grant the bonus beach snack the caller rolled for (dig find).
    grantBonusTreat: async (ctx, { userId }) => {
      await db.query(
        `INSERT INTO inventory (user_id, item_id, quantity, source, acquired_at, expires_at)
         VALUES ($1, $2, 1, 'pull', $3, NULL) ${LOT_UPSERT}`,
        [userId, TREAT_ITEM_ID, ctx.now],
        'pets.grantBonusTreat',
      );
    },
  };
}

// CommandContext is part of the Pets signatures; re-exported for callers
// composing pet commands inside transact.
export type { CommandContext };
