// Firestore pets shapes (plan §4.2, #330 wave 6 gameplay): resident
// pet, wild bond, bag pets, snack toss/return, visitor feeding, and
// the treat inventory-lot consume/grant they compose.
//
// Shapes (migrate/registry.ts targets):
// - beaches/{id}/pet/current: { species, name, variant, appearance
//   (JSON text | null, as the PG column), source, lastFedAt, lastFedBy,
//   fedCount, createdAt, homeX, homeZ } — doc ID is the one-pet-per-
//   beach uniqueness (PG beach_pets PK).
// - beaches/{id}/wildFeed/{species}: { feedCount, updatedAt }.
// - beaches/{id}/petFeedLog/{paddedFedAt}_{feederId}: { feederId,
//   feederName, fedAt, legacyId } append log. Same feeder + same ms
//   collides on the doc ID (registry note; PG has no uniqueness there
//   either) — the second write overwrites the first log entry, never
//   the pet feed itself. legacyId (migrated serial, else fedAt) breaks
//   fedAt ties newest-first as PG's id DESC.
// - users/{id}/petBag/{legacyId}: { legacyId, species, name, variant,
//   appearance, source, fedCount, hungerMs, createdAt }; new ids mint
//   from users/{id}.petBagNextId in the stow tx (migrator seeds it
//   past the largest migrated id, as steamOrderSeq).
// - beaches/{id}/snack/current: { userId, inventoryLotId, tossedAt,
//   wildSpecies, petPrevFedAt } — one snack out per beach (PG PK).
// - Treat lots are users/{id}/inventory/{lotId} (wave 5 shape):
//   consume decrements the oldest live lot in-tx; a predicate-eligible
//   grant (migration 56 LOT_PREDICATE) consolidates into the identical-
//   provenance lot or creates a deterministic lot doc, while an
//   ineligible grant (shop with null unit value — the return-snack
//   fallback) gets its own fresh lot doc, as PG plain-inserts it.
//   bagTotals on the user doc is maintained by
//   delta only when the migrator populated it — a partial map would
//   lie, so absent stays absent until gift/trade/buy land their
//   writers (stubs.ts).
//
// Transaction contract (store.ts): reads all precede writes; the beach
// doc / pet doc / user doc read sets are the serialization points the
// PG beach/player row locks were (Pets.tla, Snacks.tla).

import type { CollectionReference, DocumentReference, Firestore, Transaction } from '@google-cloud/firestore';
import {
  appearanceText, befriendThreshold, cleanHome, petMood, SNACK_OUT_MS,
  TREAT_ITEM_ID, PET_CRAB_ITEM_ID, utcDayStart,
} from '../animals.js';
import { petSpec } from '../petCatalog.js';
import { parseAppearance } from '../petAppearance.js';
import type {
  AdoptPetResult, BagPetDto, BondDto, PetDto, Pets, PlacePetResult,
  TossSnackResult, VisitorFeedResult,
} from './store.js';
import { StoreError } from './types.js';

type Doc = Record<string, unknown>;

export interface FirestorePetsDeps {
  runTx: <T>(what: string, apply: (tx: Transaction) => Promise<T>) => Promise<T>;
  get: (ref: DocumentReference) => Promise<{ exists: boolean; data: () => unknown }>;
  queryGet: (q: { get: () => Promise<{ docs: { id: string; ref: DocumentReference; data: () => unknown }[] }> }) =>
    Promise<{ docs: { id: string; ref: DocumentReference; data: () => unknown }[] }>;
  userRef: (userId: string) => DocumentReference;
  beachRef: (beachId: string) => DocumentReference;
  validId: (id: string) => boolean;
  sha256: (s: string) => string;
  /** Plan an inbox entry write inside a tx whose reads are done
      (firestore.ts planInboxWrite; visitor-feed owner notice). */
  planInboxWrite: (a: {
    userId: string; userData: Doc; existing: Doc | null;
    ref: DocumentReference; fields: Doc; actorId: string | null;
    blocked: Set<string>; now: number;
  }) => { seq: number; apply: (tx: Transaction) => void };
  blockedSet: (userId: string, tx?: Transaction) => Promise<Set<string>>;
  inboxCol: (userId: string) => CollectionReference;
}

export function firestorePets(db: Firestore, deps: FirestorePetsDeps): Pets {
  const { runTx, get, queryGet, userRef, beachRef, validId, sha256 } = deps;
  const petRef = (beachId: string) => beachRef(beachId).collection('pet').doc('current');
  const wildRef = (beachId: string, species: string) => beachRef(beachId).collection('wildFeed').doc(species);
  const feedLogCol = (beachId: string) => beachRef(beachId).collection('petFeedLog');
  const snackRef = (beachId: string) => beachRef(beachId).collection('snack').doc('current');
  const bagCol = (userId: string) => userRef(userId).collection('petBag');
  const inventoryCol = (userId: string) => userRef(userId).collection('inventory');

  const toPet = (beachId: string, d: Doc, now: number): PetDto => {
    const lastFedAt = Number(d.lastFedAt ?? 0);
    return {
      beachId,
      species: String(d.species ?? ''),
      name: String(d.name ?? ''),
      variant: Number(d.variant ?? 0),
      appearance: parseAppearance(String(d.species ?? ''), (d.appearance as string | null) ?? null),
      source: d.source as PetDto['source'],
      lastFedAt,
      fedCount: Number(d.fedCount ?? 0),
      mood: petMood(lastFedAt, now),
      home: d.homeX == null || d.homeZ == null ? null : { x: Number(d.homeX), z: Number(d.homeZ) },
    };
  };
  const toBag = (d: Doc): BagPetDto => ({
    id: Number(d.legacyId),
    species: String(d.species ?? ''),
    name: String(d.name ?? ''),
    variant: Number(d.variant ?? 0),
    appearance: parseAppearance(String(d.species ?? ''), (d.appearance as string | null) ?? null),
    source: d.source as BagPetDto['source'],
    fedCount: Number(d.fedCount ?? 0),
  });
  const bondOf = (species: string, feedCount: number): BondDto => {
    const threshold = befriendThreshold(species);
    return { species, feedCount, threshold, ready: feedCount >= threshold };
  };
  const feedLogId = (fedAt: number, feederId: string) =>
    `${String(fedAt).padStart(15, '0')}_${feederId}`;

  type Lot = { id: string; data: Doc };
  const lotsTx = async (tx: Transaction, userId: string): Promise<Lot[]> => {
    const snap = await tx.get(inventoryCol(userId));
    return snap.docs.map((d) => ({ id: d.id, data: d.data() as Doc }));
  };
  // PG orders consume by acquired_at ASC, id ASC: migrated lots carry
  // numeric ids, lots minted here carry lot_… ids and are always the
  // newer rows, so at equal acquiredAt numeric ids sort first (by
  // value) and non-numeric ids after them.
  const numericId = (id: string): number | null =>
    /^-?\d+$/.test(id) ? Number(id) : null;
  const liveLots = (lots: Lot[], itemId: string, now: number): Lot[] =>
    lots
      .filter((l) => l.data.itemId === itemId && Number(l.data.quantity ?? 0) > 0 &&
        (l.data.expiresAt == null || Number(l.data.expiresAt) > now))
      .sort((x, y) => {
        const byAcquired = Number(x.data.acquiredAt ?? 0) - Number(y.data.acquiredAt ?? 0);
        if (byAcquired) return byAcquired;
        const nx = numericId(x.id);
        const ny = numericId(y.id);
        if (nx !== null && ny !== null) return nx - ny || x.id.localeCompare(y.id);
        if (nx !== null) return -1;
        if (ny !== null) return 1;
        return x.id.localeCompare(y.id);
      });
  const countOf = (lots: Lot[], itemId: string, now: number): number =>
    liveLots(lots, itemId, now).reduce((n, l) => n + Number(l.data.quantity), 0);

  /** bagTotals delta, only when the migrator populated the map. The
      caller read the user doc in this tx. */
  const bagTotalsWrite = (tx: Transaction, userId: string, userData: Doc | null, itemId: string, delta: number) => {
    const totals = userData?.bagTotals as Record<string, number> | undefined;
    if (!totals) return;
    tx.update(userRef(userId), { bagTotals: { ...totals, [itemId]: Number(totals[itemId] ?? 0) + delta } });
  };

  /** Consume one unit inside a tx whose lot/user reads are done.
      Returns the lot id consumed (snack return repoints at it), or
      null when none live. Writes are applied immediately. */
  const consumeWrite = (
    tx: Transaction, userId: string, lots: Lot[], userData: Doc | null,
    itemId: string, now: number,
  ): { lotId: string; remaining: number } | null => {
    const live = liveLots(lots, itemId, now);
    const lot = live[0];
    if (!lot) return null;
    tx.update(inventoryCol(userId).doc(lot.id), { quantity: Number(lot.data.quantity) - 1 });
    bagTotalsWrite(tx, userId, userData, itemId, -1);
    return { lotId: lot.id, remaining: countOf(lots, itemId, now) - 1 };
  };

  /** Grant one unit inside a tx whose lot/user reads are done.
      Only predicate-eligible grants consolidate into the identical-
      provenance lot (migration 56 LOT_PREDICATE / LOT_UPSERT key:
      item, source, expiry, purchase, unit value, royalty ref); a
      spent-to-zero lot revives with a fresh acquiredAt, and a new
      eligible lot gets a deterministic id from the key. Grants here
      carry null purchase/unit value/royalty, so eligibility is
      pull/reward/event (shop would need a unit value): the shop
      return-snack fallback is outside the predicate and PG plain-
      inserts it, so it gets its own fresh lot doc with a fresh
      acquiredAt, never merged into an existing shop/null lot. */
  const grantWrite = (
    tx: Transaction, userId: string, lots: Lot[], userData: Doc | null,
    itemId: string, source: string, now: number,
  ): void => {
    const eligible = itemId !== 'nautilus' &&
      (source === 'pull' || source === 'reward' || source === 'event');
    const match = eligible ? lots.find((l) =>
      l.data.itemId === itemId && l.data.source === source &&
      (l.data.expiresAt ?? null) === null && (l.data.purchaseId ?? null) === null &&
      (l.data.unitCents ?? null) === null && (l.data.royaltyRef ?? null) === null) : undefined;
    if (match) {
      const q = Number(match.data.quantity ?? 0);
      tx.update(inventoryCol(userId).doc(match.id), {
        quantity: q + 1,
        ...(q === 0 ? { acquiredAt: now } : {}),
      });
    } else {
      // Eligible: deterministic from the key, so the next grant finds
      // and consolidates into this lot. Ineligible: unique per grant
      // (now + how many identical lots already exist, read in this tx,
      // so a same-ms repeat still mints a distinct doc).
      const identical = lots.filter((l) =>
        l.data.itemId === itemId && l.data.source === source &&
        (l.data.expiresAt ?? null) === null && (l.data.purchaseId ?? null) === null &&
        (l.data.unitCents ?? null) === null && (l.data.royaltyRef ?? null) === null).length;
      const key = eligible
        ? `${userId}|${itemId}|${source}`
        : `${userId}|${itemId}|${source}|${now}|${identical}`;
      const id = `lot_${sha256(key).slice(0, 32)}`;
      tx.set(inventoryCol(userId).doc(id), {
        itemId, quantity: 1, source, acquiredAt: now, expiresAt: null,
        purchaseId: null, unitCents: null, royaltyRef: null,
      });
    }
    bagTotalsWrite(tx, userId, userData, itemId, 1);
  };

  const feedWrites = (
    tx: Transaction, beachId: string, pet: Doc,
    feederId: string, feederName: string, now: number,
  ): PetDto => {
    const next = { ...pet, lastFedAt: now, lastFedBy: feederId, fedCount: Number(pet.fedCount ?? 0) + 1 };
    tx.update(petRef(beachId), { lastFedAt: now, lastFedBy: feederId, fedCount: next.fedCount });
    tx.set(feedLogCol(beachId).doc(feedLogId(now, feederId)), {
      feederId, feederName, fedAt: now, legacyId: now,
    });
    return toPet(beachId, next, now);
  };

  const beachPetRead = async (beachId: string, now: number): Promise<PetDto | null> => {
    if (!validId(beachId)) return null;
    const doc = await get(petRef(beachId));
    return doc.exists ? toPet(beachId, doc.data() as Doc, now) : null;
  };

  return {
    beachPet: (ctx, { beachId }) => beachPetRead(beachId, ctx.now),

    bondProgress: async (_ctx, { beachId, species }) => {
      if (!validId(beachId) || !validId(species)) return bondOf(species, 0);
      const doc = await get(wildRef(beachId, species));
      return bondOf(species, doc.exists ? Number((doc.data() as Doc).feedCount ?? 0) : 0);
    },

    recordWildFeed: (ctx, { beachId, species }) =>
      runTx('pets.recordWildFeed', async (tx) => {
        const doc = await tx.get(wildRef(beachId, species));
        const feedCount = (doc.exists ? Number((doc.data() as Doc).feedCount ?? 0) : 0) + 1;
        tx.set(wildRef(beachId, species), { feedCount, updatedAt: ctx.now });
        return bondOf(species, feedCount);
      }),

    feed: (ctx, { beachId, userId, userName }) =>
      runTx('pets.feed', async (tx) => {
        const doc = await tx.get(petRef(beachId));
        if (!doc.exists) return null;
        return feedWrites(tx, beachId, doc.data() as Doc, userId, userName, ctx.now);
      }),

    tossSnack: (ctx, { beachId, userId, userName, species }) =>
      runTx('pets.tossSnack', async (tx): Promise<TossSnackResult> => {
        // Reads all precede writes: beach (lock parity), pet, wild
        // bond, lots, user (bagTotals).
        const [, petDoc, wildDoc, lots, userDoc] = await Promise.all([
          tx.get(beachRef(beachId)),
          tx.get(petRef(beachId)),
          tx.get(wildRef(beachId, species)),
          lotsTx(tx, userId),
          tx.get(userRef(userId)),
        ]);
        const now = ctx.nowAfterLock?.() ?? ctx.now;
        const consumed = consumeWrite(tx, userId, lots, userDoc.exists ? (userDoc.data() as Doc) : null, TREAT_ITEM_ID, now);
        if (!consumed) return null;
        const lotId = Number(consumed.lotId);
        if (petDoc.exists) {
          const petData = petDoc.data() as Doc;
          const pet = feedWrites(tx, beachId, petData, userId, userName, now);
          tx.set(snackRef(beachId), {
            userId, inventoryLotId: Number.isSafeInteger(lotId) ? lotId : consumed.lotId,
            tossedAt: now, wildSpecies: null, petPrevFedAt: Number(petData.lastFedAt ?? 0),
          });
          return { remaining: consumed.remaining, pet };
        }
        const feedCount = (wildDoc.exists ? Number((wildDoc.data() as Doc).feedCount ?? 0) : 0) + 1;
        tx.set(wildRef(beachId, species), { feedCount, updatedAt: now });
        tx.set(snackRef(beachId), {
          userId, inventoryLotId: Number.isSafeInteger(lotId) ? lotId : consumed.lotId,
          tossedAt: now, wildSpecies: species, petPrevFedAt: null,
        });
        return { remaining: consumed.remaining, bond: bondOf(species, feedCount) };
      }),

    returnSnack: (ctx, { beachId, userId }) =>
      runTx('pets.returnSnack', async (tx) => {
        const [snackDoc, petDoc, lots, userDoc] = await Promise.all([
          tx.get(snackRef(beachId)),
          tx.get(petRef(beachId)),
          lotsTx(tx, userId),
          tx.get(userRef(userId)),
        ]);
        const now = ctx.nowAfterLock?.() ?? ctx.now;
        if (!snackDoc.exists) return null;
        const snack = snackDoc.data() as Doc;
        if (snack.userId !== userId || Number(snack.tossedAt ?? 0) <= now - SNACK_OUT_MS) return null;
        const wildSpecies = (snack.wildSpecies as string | null) ?? null;
        const wildDoc = await tx.get(wildRef(beachId, wildSpecies ?? 'crab'));
        const userData = userDoc.exists ? (userDoc.data() as Doc) : null;

        tx.delete(snackRef(beachId));
        // Treat back into its lot if that lot is still the user's,
        // else a fresh shop lot (PG returnSnack verbatim outcomes).
        const lotId = snack.inventoryLotId == null ? null : String(snack.inventoryLotId);
        const lot = lotId ? lots.find((l) => l.id === lotId) : undefined;
        if (lot) {
          tx.update(inventoryCol(userId).doc(lot.id), { quantity: Number(lot.data.quantity ?? 0) + 1 });
          bagTotalsWrite(tx, userId, userData, TREAT_ITEM_ID, 1);
        } else {
          grantWrite(tx, userId, lots, userData, TREAT_ITEM_ID, 'shop', now);
        }
        let bondCount = wildDoc.exists ? Number((wildDoc.data() as Doc).feedCount ?? 0) : 0;
        if (wildSpecies) {
          bondCount = Math.max(0, bondCount - 1);
          if (wildDoc.exists) tx.update(wildRef(beachId, wildSpecies), { feedCount: bondCount, updatedAt: now });
        }
        let pet: PetDto | null = petDoc.exists ? toPet(beachId, petDoc.data() as Doc, now) : null;
        if (snack.petPrevFedAt != null && petDoc.exists) {
          const petData = petDoc.data() as Doc;
          // only if nobody fed the pet since
          if (Number(petData.lastFedAt ?? 0) === Number(snack.tossedAt)) {
            const fedCount = Math.max(0, Number(petData.fedCount ?? 0) - 1);
            tx.update(petRef(beachId), { lastFedAt: Number(snack.petPrevFedAt), fedCount });
            pet = toPet(beachId, { ...petData, lastFedAt: Number(snack.petPrevFedAt), fedCount }, now);
          }
          tx.delete(feedLogCol(beachId).doc(feedLogId(Number(snack.tossedAt), userId)));
        }
        // PG recounts unexpired treats after the return: a returned
        // unit in an expired lot does not count, a fresh shop lot does.
        const returnedLive = !lot || lot.data.expiresAt == null || Number(lot.data.expiresAt) > now;
        return {
          remaining: countOf(lots, TREAT_ITEM_ID, now) + (returnedLive ? 1 : 0),
          pet,
          bond: bondOf(wildSpecies ?? 'crab', bondCount),
        };
      }),

    adopt: (ctx, a) =>
      runTx('pets.adopt', async (tx): Promise<AdoptPetResult> => {
        const [, petDoc, wildDoc, lots, userDoc] = await Promise.all([
          tx.get(beachRef(a.beachId)),
          tx.get(petRef(a.beachId)),
          tx.get(wildRef(a.beachId, a.species)),
          lotsTx(tx, a.userId),
          tx.get(userRef(a.userId)),
        ]);
        if (petDoc.exists) return { ok: false, status: 409, error: 'this beach already has a pet' };
        const userData = userDoc.exists ? (userDoc.data() as Doc) : null;
        if (a.mode === 'befriend') {
          const bond = bondOf(a.species, wildDoc.exists ? Number((wildDoc.data() as Doc).feedCount ?? 0) : 0);
          if (!bond.ready) {
            return {
              ok: false, status: 409,
              error: `feed wild visitors ${bond.threshold - bond.feedCount} more time(s) to befriend one`,
            };
          }
          const pet: Doc = {
            species: a.species, name: a.name, variant: 0,
            appearance: appearanceText(a.species, a.appearance),
            source: 'befriended', lastFedAt: ctx.now, lastFedBy: a.userId,
            fedCount: 1, createdAt: ctx.now, homeX: null, homeZ: null,
          };
          tx.set(petRef(a.beachId), pet);
          tx.delete(wildRef(a.beachId, a.species));
          // the befriended crab ate the snack that's out
          tx.delete(snackRef(a.beachId));
          return { ok: true, pet: toPet(a.beachId, pet, ctx.now) };
        }
        const spec = petSpec(a.species);
        const itemId = spec?.item ?? PET_CRAB_ITEM_ID;
        const consumed = consumeWrite(tx, a.userId, lots, userData, itemId, ctx.now);
        if (!consumed) {
          return { ok: false, status: 409, error: `no pet ${(spec?.name ?? 'sand crab').toLowerCase()} in your bag` };
        }
        const pet: Doc = {
          species: a.species, name: a.name, variant: 0,
          appearance: appearanceText(a.species, a.appearance),
          source: 'shop', lastFedAt: ctx.now, lastFedBy: a.userId,
          fedCount: 1, createdAt: ctx.now,
          homeX: a.home?.x ?? null, homeZ: a.home?.z ?? null,
        };
        tx.set(petRef(a.beachId), pet);
        return { ok: true, pet: toPet(a.beachId, pet, ctx.now) };
      }),

    stow: (ctx, { beachId, userId }) =>
      runTx('pets.stow', async (tx) => {
        const [, petDoc, snackDoc, userDoc, bagSnap] = await Promise.all([
          tx.get(beachRef(beachId)),
          tx.get(petRef(beachId)),
          tx.get(snackRef(beachId)),
          tx.get(userRef(userId)),
          tx.get(bagCol(userId)),
        ]);
        if (!petDoc.exists) return null;
        // Postgres' pet_bag FK rejects a bag pet for a deleted user;
        // without this guard the counter would default to 1 on every
        // stow and repeat stows would overwrite petBag/1 under a
        // nonexistent user doc (same guard as issueLinkCode).
        if (!userDoc.exists) throw new StoreError('not-found', 'pets.stow user does not exist');
        const pet = petDoc.data() as Doc;
        const userData = userDoc.data() as Doc;
        // Mint past every existing bag pet: the counter is authoritative
        // when seeded (it also skips ids of pets since placed), but if
        // it is absent/stale, deriving from the bag read here keeps a
        // stow from reusing an id and overwriting a bag pet.
        const maxBagId = bagSnap.docs.reduce((max, d) => {
          const data = d.data() as Doc;
          return Math.max(max, Number(data.legacyId ?? 0) || 0, numericId(d.id) ?? 0);
        }, 0);
        const id = Math.max(Number(userData.petBagNextId ?? 0) || 0, maxBagId + 1);
        const bag: Doc = {
          legacyId: id, species: pet.species, name: pet.name,
          variant: Number(pet.variant ?? 0), appearance: pet.appearance ?? null,
          source: pet.source, fedCount: Number(pet.fedCount ?? 0),
          hungerMs: Math.max(0, ctx.now - Number(pet.lastFedAt ?? 0)),
          createdAt: ctx.now,
        };
        tx.delete(petRef(beachId));
        tx.set(bagCol(userId).doc(String(id)), bag);
        tx.update(userRef(userId), { petBagNextId: id + 1 });
        // a snack out for this pet can't be taken back from a pet that's gone
        if (snackDoc.exists && (snackDoc.data() as Doc).petPrevFedAt != null) {
          tx.delete(snackRef(beachId));
        }
        return toBag(bag);
      }),

    place: (ctx, a) =>
      runTx('pets.place', async (tx): Promise<PlacePetResult> => {
        const [, , petDoc, bagDoc] = await Promise.all([
          tx.get(userRef(a.userId)),
          tx.get(beachRef(a.beachId)),
          tx.get(petRef(a.beachId)),
          tx.get(bagCol(a.userId).doc(String(a.petId))),
        ]);
        if (petDoc.exists) return { ok: false, status: 409, error: 'this beach already has a pet' };
        if (!bagDoc.exists) return { ok: false, status: 404, error: 'that pet isn’t in your bag' };
        const bag = bagDoc.data() as Doc;
        const home = cleanHome(a.home);
        const pet: Doc = {
          species: bag.species, name: bag.name, variant: Number(bag.variant ?? 0),
          appearance: bag.appearance ?? null, source: bag.source,
          lastFedAt: ctx.now - Number(bag.hungerMs ?? 0), lastFedBy: null,
          fedCount: Number(bag.fedCount ?? 0), createdAt: ctx.now,
          homeX: home?.x ?? null, homeZ: home?.z ?? null,
        };
        tx.delete(bagCol(a.userId).doc(String(a.petId)));
        tx.set(petRef(a.beachId), pet);
        return { ok: true, pet: toPet(a.beachId, pet, ctx.now) };
      }),

    bag: async (_ctx, { userId }) => {
      if (!validId(userId)) return [];
      const snap = await queryGet(bagCol(userId));
      return snap.docs
        .map((d) => d.data() as Doc)
        .sort((x, y) => Number(x.createdAt ?? 0) - Number(y.createdAt ?? 0) || Number(x.legacyId) - Number(y.legacyId))
        .map(toBag);
    },

    visitorFeed: (ctx, a) =>
      runTx('pets.visitorFeed', async (tx): Promise<VisitorFeedResult> => {
        const beachDoc = await tx.get(beachRef(a.beachId));
        const ownerId = beachDoc.exists ? String((beachDoc.data() as Doc).owner_id ?? '') || null : null;
        const [petDoc, logSnap, lots, visitorDoc, ownerDoc, blocked] = await Promise.all([
          tx.get(petRef(a.beachId)),
          tx.get(feedLogCol(a.beachId).where('feederId', '==', a.visitorId).where('fedAt', '>=', utcDayStart(ctx.now)).limit(1)),
          lotsTx(tx, a.visitorId),
          tx.get(userRef(a.visitorId)),
          ownerId ? tx.get(userRef(ownerId)) : Promise.resolve(null),
          ownerId && ownerId !== a.visitorId ? deps.blockedSet(ownerId, tx) : Promise.resolve(new Set<string>()),
        ]);
        if (!petDoc.exists) return { ok: false, status: 404, error: 'no pet on this beach' };
        const petData = petDoc.data() as Doc;
        const tellOwner = (pet: PetDto) => {
          if (!ownerId || ownerId === a.visitorId || !ownerDoc?.exists) return;
          const userData = ownerDoc.data() as Doc;
          const seq = Number(userData.inboxSeq ?? 0) + 1;
          deps.planInboxWrite({
            userId: ownerId, userData, existing: null,
            ref: deps.inboxCol(ownerId).doc(`seq_${String(seq).padStart(12, '0')}`),
            fields: {
              kind: 'pet_fed', beachId: a.beachId, day: null, itemId: null,
              shells: null, noteId: null, payload: { pet: pet.name },
            },
            actorId: a.visitorId, blocked, now: ctx.now,
          }).apply(tx);
        };
        const alreadyFree = logSnap.docs.length > 0;
        if (!alreadyFree && !a.useFood) {
          const pet = feedWrites(tx, a.beachId, petData, a.visitorId, a.visitorName, ctx.now);
          tellOwner(pet);
          return { ok: true, pet, usedFood: false, freeUsedToday: true };
        }
        const consumed = consumeWrite(
          tx, a.visitorId, lots,
          visitorDoc.exists ? (visitorDoc.data() as Doc) : null,
          TREAT_ITEM_ID, ctx.now,
        );
        if (!consumed) {
          return {
            ok: false, status: 409,
            error: 'already gave your free snack today — bring beach snacks to feed again',
            freeUsedToday: true,
          };
        }
        const pet = feedWrites(tx, a.beachId, petData, a.visitorId, a.visitorName, ctx.now);
        tellOwner(pet);
        return { ok: true, pet, usedFood: true, remaining: consumed.remaining, freeUsedToday: true };
      }),

    renameBeachPet: (ctx, { beachId, name }) =>
      runTx('pets.renameBeachPet', async (tx) => {
        const doc = await tx.get(petRef(beachId));
        if (!doc.exists) return null;
        tx.update(petRef(beachId), { name });
        return toPet(beachId, { ...(doc.data() as Doc), name }, ctx.now);
      }),

    renameBagPet: (_ctx, { petId, userId, name }) =>
      runTx('pets.renameBagPet', async (tx) => {
        const ref = bagCol(userId).doc(String(petId));
        const doc = await tx.get(ref);
        if (!doc.exists) return null;
        tx.update(ref, { name });
        return toBag({ ...(doc.data() as Doc), name });
      }),

    updateBeachAppearance: (ctx, { beachId, appearance }) =>
      runTx('pets.updateBeachAppearance', async (tx) => {
        const [, doc] = await Promise.all([tx.get(beachRef(beachId)), tx.get(petRef(beachId))]);
        if (!doc.exists) return null;
        const pet = doc.data() as Doc;
        const text = appearanceText(String(pet.species), appearance as Parameters<typeof appearanceText>[1]);
        tx.update(petRef(beachId), { appearance: text });
        return toPet(beachId, { ...pet, appearance: text }, ctx.now);
      }),

    updateBagAppearance: (_ctx, { petId, userId, appearance }) =>
      runTx('pets.updateBagAppearance', async (tx) => {
        const ref = bagCol(userId).doc(String(petId));
        const doc = await tx.get(ref);
        if (!doc.exists) return null;
        const bag = doc.data() as Doc;
        const text = appearanceText(String(bag.species), appearance as Parameters<typeof appearanceText>[1]);
        tx.update(ref, { appearance: text });
        return toBag({ ...bag, appearance: text });
      }),

    setHome: (ctx, { beachId, home }) =>
      runTx('pets.setHome', async (tx) => {
        const doc = await tx.get(petRef(beachId));
        if (!doc.exists) return null;
        tx.update(petRef(beachId), { homeX: home?.x ?? null, homeZ: home?.z ?? null });
        return toPet(beachId, { ...(doc.data() as Doc), homeX: home?.x ?? null, homeZ: home?.z ?? null }, ctx.now);
      }),

    recentFeeders: async (_ctx, { beachId, ownerId }) => {
      if (!validId(beachId)) return [];
      // Filter before the cap, as PG does: page past the owner's own
      // feeds until 5 non-owner entries or the log ends.
      const out: { name: string; at: number }[] = [];
      let q = feedLogCol(beachId).orderBy('fedAt', 'desc').orderBy('legacyId', 'desc').limit(20);
      for (;;) {
        const snap = await queryGet(q);
        if (!snap.docs.length) break;
        for (const d of snap.docs) {
          const v = d.data() as Doc;
          if (ownerId && v.feederId != null && v.feederId === ownerId) continue;
          out.push({ name: String(v.feederName ?? '') || 'A visitor', at: Number(v.fedAt ?? 0) });
          if (out.length >= 5) return out;
        }
        if (snap.docs.length < 20) break;
        const last = snap.docs[snap.docs.length - 1] as unknown as { id: string };
        q = feedLogCol(beachId).orderBy('fedAt', 'desc').orderBy('legacyId', 'desc')
          .startAfter(last as never).limit(20);
      }
      return out;
    },

    hasVisitorFedToday: async (ctx, { beachId, visitorId }) => {
      if (!validId(beachId) || !validId(visitorId)) return false;
      const snap = await queryGet(
        feedLogCol(beachId).where('feederId', '==', visitorId)
          .where('fedAt', '>=', utcDayStart(ctx.now)).limit(1),
      );
      return snap.docs.length > 0;
    },

    countConsumable: async (ctx, { userId, itemId }) => {
      if (!validId(userId)) return 0;
      const snap = await queryGet(inventoryCol(userId));
      const lots = snap.docs.map((d) => ({ id: d.id, data: d.data() as Doc }));
      return countOf(lots, itemId, ctx.now);
    },

    consumeItem: (ctx, { userId, itemId }) =>
      runTx('pets.consumeItem', async (tx) => {
        const [lots, userDoc] = await Promise.all([lotsTx(tx, userId), tx.get(userRef(userId))]);
        const consumed = consumeWrite(
          tx, userId, lots, userDoc.exists ? (userDoc.data() as Doc) : null, itemId, ctx.now,
        );
        if (!consumed) return { ok: false, remaining: countOf(lots, itemId, ctx.now) };
        const rowId = Number(consumed.lotId);
        return {
          ok: true, remaining: consumed.remaining,
          ...(Number.isSafeInteger(rowId) ? { rowId } : {}),
        };
      }),

    grantBonusTreat: (ctx, { userId }) =>
      runTx('pets.grantBonusTreat', async (tx) => {
        const [lots, userDoc] = await Promise.all([lotsTx(tx, userId), tx.get(userRef(userId))]);
        grantWrite(
          tx, userId, lots, userDoc.exists ? (userDoc.data() as Doc) : null,
          TREAT_ITEM_ID, 'pull', ctx.now,
        );
      }),
  };
}
