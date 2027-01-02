// Firestore blob wave (plan §4.5, #330): the ten commands that waited
// on the GCS blob shape — catalog.createSubmission/applyReview,
// merch.ownBeaches/createOrder/printDesign, admin.submissionFile,
// beaches.checkpoint/putCheckpoint/writeOnto/copyBeach.
//
// Shapes:
// - Submission asset/preview/replacement and merch design bytes are
//   content-addressed GCS objects (blobStore.ts); docs carry BlobRefs
//   { blobRef, blobSha256, bytes, generation }. Object first, then the
//   doc referencing it: a refused/rolled-back command may orphan an
//   object (sweep), never a doc pointing at missing bytes.
// - Sand stays in Firestore sand/current subdocs { sand, blobSha256,
//   bytes } so sand/version/epoch/items commit atomically (plan §4.5).
// - users/{id}.checkpointNamedCount / .checkpointBytesUsed (non-tide)
//   / .checkpointTideBytes: tx-maintained counters (§4.4). Absent =
//   unmigrated: the first writer scans the checkpoints collection in
//   its read phase and stamps absolute values; checkpointUse reads
//   counters when present, scans when absent. The migrator populates
//   all three; the verifier reconciles them.
// - users/{id}/private/submissionRate { timestamps }: the rolling
//   24h createSubmission window (latest 10 kept — enough to decide
//   the limit and its expiry exactly). The user doc + this doc in the
//   tx read set are the serialization point PG's user-row lock was.
// - meta/merchLineSeq / meta/creatorPriceHistorySeq { next }: legacy
//   numeric id allocation (line order / price-history tie-break),
//   incremented in the same tx as the rows they number. Migrator
//   seeds max+1; absent reads as 1 (unmigrated empty target).
// - printKeys/{sha256(printKey)} -> { owner: lineLegacyId, orderId,
//   lineId }; merchStripeSessions/{sha256(session)} -> { owner:
//   orderId, orderId }; submissionProductIds/{productId} -> { owner:
//   submissionId } maintained by applyReview in-tx.
//
// Transaction contract (store.ts): all Firestore reads precede writes
// in every command, so writeOnto/copyBeach/applyReview compose under
// an ambient tx whose caller already read (fitOf/submissionLink).
// Blob puts are the one external effect: they happen before the
// Firestore tx (createSubmission/applyReview) or before the write tx
// after a validating pre-read (createOrder, revalidated in-tx; a sand
// change between pre-read and tx retries the whole command when
// non-ambient, throws retryable when ambient).

import type { DocumentReference, Firestore, Transaction } from '@google-cloud/firestore';
import { BadBlob, dropMissing, inspectBlob, shortfall } from '../checkpoints.js';
import { autoSlotFits, beachAllowance, checkpointLimit, checkpointRoom } from '../limits.js';
import { normalizeCode } from '../shore.js';
import { blobSha256, parseBlobRef, type BlobRef, type BlobStore } from './blobStore.js';
import type {
  AdminQueries, Beaches, Catalog, CheckpointSummary, MerchStore,
} from './store.js';
import { StoreError } from './types.js';

type Doc = Record<string, unknown>;
type Snap = { exists: boolean; data: () => unknown };
type Lot = { id: string; data: Doc };

export interface FirestoreBlobsDeps {
  blobStore?: BlobStore;
  ambientTx?: Transaction;
  runTx: <T>(what: string, apply: (tx: Transaction) => Promise<T>) => Promise<T>;
  get: (ref: DocumentReference) => Promise<Snap>;
  userRef: (userId: string) => DocumentReference;
  beachRef: (beachId: string) => DocumentReference;
  validId: (id: string) => boolean;
  sha256: (s: string) => string;
  sandBytes: (v: unknown) => Uint8Array | null;
  ownerBeachesTx: (userId: string, tx?: Transaction) => Promise<{ id: string; data: Doc }[]>;
  lotsOf: (userId: string, tx?: Transaction) => Promise<Lot[]>;
  liveLots: (lots: Lot[], now: number) => Lot[];
  ownedCountsOf: (lots: Lot[], now: number) => Record<string, number>;
  itemsElsewhereOf: (beaches: { id: string; data: Doc }[], exceptBeachId: string) => Record<string, number>;
  blockedSet: (userId: string, tx?: Transaction) => Promise<Set<string>>;
  planInboxWrite: (a: {
    userId: string; userData: Doc; existing: Doc | null; ref: DocumentReference;
    fields: Doc; actorId: string | null; blocked: Set<string>; now: number;
    userPatch?: Doc;
  }) => { seq: number; apply: (tx: Transaction) => void };
  stretchKeyOf: (createdAt: string | number, id: string) => string;
}

const DAY = 86400000;

export function firestoreBlobs(db: Firestore, deps: FirestoreBlobsDeps): {
  beaches: Pick<Beaches, 'checkpoint' | 'putCheckpoint' | 'writeOnto' | 'copyBeach'>;
  catalog: Pick<Catalog, 'createSubmission' | 'applyReview'>;
  merch: Pick<MerchStore, 'ownBeaches' | 'createOrder' | 'printDesign'>;
  admin: Pick<AdminQueries, 'submissionFile'>;
} {
  const {
    blobStore, ambientTx, runTx, get, userRef, beachRef, validId,
    sha256, sandBytes, ownerBeachesTx, lotsOf, liveLots, ownedCountsOf,
    itemsElsewhereOf, blockedSet, planInboxWrite, stretchKeyOf,
  } = deps;

  const blobs = (): BlobStore => {
    if (!blobStore) {
      throw new StoreError('retryable', 'blob store is not configured (BLOB_BUCKET, #330)');
    }
    return blobStore;
  };
  const sandRef = (beachId: string) => beachRef(beachId).collection('sand').doc('current');
  const checkpointsCol = (userId: string) => userRef(userId).collection('checkpoints');
  const checkpointRef = (userId: string, id: string) => checkpointsCol(userId).doc(id);
  const checkpointSandRef = (userId: string, id: string) =>
    checkpointRef(userId, id).collection('sand').doc('current');
  const slotRef = (beachId: string, kind: 'auto' | 'tide') =>
    db.collection('checkpointSlots').doc(`${beachId}_${kind}`);
  const sandDoc = (bytes: Uint8Array): Doc => ({
    sand: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength),
    blobSha256: blobSha256(bytes),
    bytes: bytes.byteLength,
  });
  const dataOf = (snap: Snap): Doc => (snap.exists ? (snap.data() as Doc) : {});

  // --- checkpoint counters (§4.4) ---
  interface CpCounters { named: number; bytes: number; tideBytes: number }
  const countersOf = (userData: Doc): CpCounters | null =>
    typeof userData.checkpointNamedCount === 'number' &&
    typeof userData.checkpointBytesUsed === 'number' &&
    typeof userData.checkpointTideBytes === 'number'
      ? {
          named: userData.checkpointNamedCount,
          bytes: userData.checkpointBytesUsed,
          tideBytes: userData.checkpointTideBytes,
        }
      : null;
  /** Counters from the user doc, or derived by scanning the
      checkpoints collection (unmigrated doc) in the read phase. */
  const readCounters = async (
    tx: Transaction, userId: string, userData: Doc,
  ): Promise<CpCounters> => {
    const stamped = countersOf(userData);
    if (stamped) return stamped;
    const snap = await tx.get(checkpointsCol(userId));
    const out: CpCounters = { named: 0, bytes: 0, tideBytes: 0 };
    for (const d of snap.docs) {
      const v = d.data() as Doc;
      if (v.kind === 'named') out.named++;
      if (v.kind === 'tide') out.tideBytes += Number(v.bytes ?? 0);
      else out.bytes += Number(v.bytes ?? 0);
    }
    return out;
  };
  const counterPatch = (c: CpCounters): Doc => ({
    checkpointNamedCount: c.named,
    checkpointBytesUsed: c.bytes,
    checkpointTideBytes: c.tideBytes,
  });
  const allowanceOf = (lots: Lot[], now: number): number =>
    beachAllowance(
      liveLots(lots, now)
        .filter((l) => l.data.itemId === 'beach')
        .reduce((n, l) => n + Number(l.data.quantity ?? 0), 0),
    );

  /** Slot occupant metadata, read in the read phase. The slot doc
      names the checkpoint; its metadata lives under the owner. */
  const readSlot = async (
    tx: Transaction, beachId: string, kind: 'auto' | 'tide',
  ): Promise<{ slot: Snap; ownerId: string | null; checkpointId: string | null; meta: Doc | null }> => {
    const slot = await tx.get(slotRef(beachId, kind));
    if (!slot.exists) return { slot, ownerId: null, checkpointId: null, meta: null };
    const sd = slot.data() as Doc;
    const checkpointId = typeof sd.owner === 'string' ? sd.owner : null;
    const ownerId = typeof sd.ownerId === 'string' ? sd.ownerId : null;
    let meta: Doc | null = null;
    if (checkpointId && ownerId && validId(checkpointId) && validId(ownerId)) {
      const doc = await tx.get(checkpointRef(ownerId, checkpointId));
      if (doc.exists) meta = doc.data() as Doc;
    }
    return { slot, ownerId, checkpointId, meta };
  };

  /** Write/replace an auto checkpoint + slot in a tx whose reads are
      done. Returns the counter delta for the owner's non-tide bytes. */
  const writeAutoCheckpoint = (
    tx: Transaction,
    a: {
      beachId: string; ownerId: string; checkpointId: string; name: string;
      fromName: string; location: string | null; nx: number; ny: number;
      sand: Uint8Array; items: Record<string, number>; objects: number; now: number;
      old: { ownerId: string | null; checkpointId: string | null; meta: Doc | null };
    },
  ): number => {
    const oldBytes = a.old.meta && a.old.ownerId === a.ownerId ? Number(a.old.meta.bytes ?? 0) : 0;
    if (
      a.old.checkpointId && a.old.ownerId && validId(a.old.checkpointId) &&
      !(a.old.ownerId === a.ownerId && a.old.checkpointId === a.checkpointId)
    ) {
      tx.delete(checkpointSandRef(a.old.ownerId, a.old.checkpointId));
      tx.delete(checkpointRef(a.old.ownerId, a.old.checkpointId));
    }
    tx.set(checkpointRef(a.ownerId, a.checkpointId), {
      id: a.checkpointId, name: a.name, kind: 'auto', source: 'beach',
      fromBeachId: a.beachId, originBeachId: a.beachId, fromName: a.fromName,
      location: a.location, nx: a.nx, ny: a.ny, bytes: a.sand.byteLength,
      items: a.items, objects: a.objects, createdAt: a.now,
    });
    tx.set(checkpointSandRef(a.ownerId, a.checkpointId), sandDoc(a.sand));
    tx.set(slotRef(a.beachId, 'auto'), {
      owner: a.checkpointId, ownerId: a.ownerId, createdAt: a.now,
    });
    return a.sand.byteLength - oldBytes;
  };

  const summaryOf = (id: string, d: Doc, beachName: string | null): CheckpointSummary => {
    const fromBeachId = (d.fromBeachId as string | null) ?? (d.fromBeach as string | null) ?? null;
    return {
      id,
      name: String(d.name ?? ''),
      kind: d.kind as CheckpointSummary['kind'],
      source: d.source as CheckpointSummary['source'],
      fromBeach: fromBeachId
        ? { id: fromBeachId, name: beachName ?? String(d.fromName ?? '') }
        : null,
      originBeachId: (d.originBeachId as string | null) ?? fromBeachId,
      fromName: String(d.fromName ?? ''),
      location: (d.location as string | null) ?? null,
      nx: Number(d.nx ?? 0),
      ny: Number(d.ny ?? 0),
      items: (d.items as Record<string, number>) ?? {},
      objects: Number(d.objects ?? 0),
      bytes: Number(d.bytes ?? 0),
      createdAt: Number(d.createdAt ?? 0),
    };
  };

  const fetchBlob = async (value: unknown): Promise<Buffer | null> => {
    if (value === null || value === undefined) return null;
    const ref = parseBlobRef(value);
    const hit = await blobs().get(ref);
    if (!hit) {
      throw new StoreError('retryable', `blob ${ref.blobRef} is missing from the blob store`);
    }
    return Buffer.from(hit.bytes.buffer, hit.bytes.byteOffset, hit.bytes.byteLength);
  };

  return {
    beaches: {
      checkpoint: async (_ctx, { userId, id }) => {
        if (!validId(userId) || !validId(id)) return null;
        const read = async (tx?: Transaction) => {
          const g = (ref: DocumentReference) => (tx ? tx.get(ref) : get(ref));
          const [meta, sand] = await Promise.all([
            g(checkpointRef(userId, id)), g(checkpointSandRef(userId, id)),
          ]);
          if (!meta.exists) return null;
          const d = meta.data() as Doc;
          const fromBeachId =
            (d.fromBeachId as string | null) ?? (d.fromBeach as string | null) ?? null;
          let beachName: string | null = null;
          if (fromBeachId && validId(fromBeachId)) {
            const beach = await g(beachRef(fromBeachId));
            if (beach.exists) beachName = String((beach.data() as Doc).beach_name ?? '');
          }
          const bytes = sand.exists ? sandBytes((sand.data() as Doc).sand) : null;
          if (!bytes) {
            throw new StoreError('retryable', `checkpoint ${id} sand subdoc is missing`);
          }
          return { ...summaryOf(id, d, beachName), sand: bytes };
        };
        // One snapshot for metadata + sand when not composing.
        return ambientTx ? read(ambientTx) : db.runTransaction((tx) => read(tx));
      },

      putCheckpoint: async (ctx, a) => {
        if (!validId(a.userId) || !validId(a.id)) {
          throw new StoreError('not-found', 'beaches.putCheckpoint user does not exist');
        }
        return runTx('beaches.putCheckpoint', async (tx) => {
          const user = await tx.get(userRef(a.userId));
          if (!user.exists) throw new StoreError('not-found', 'beaches.putCheckpoint user does not exist');
          const userData = user.data() as Doc;
          const counters = await readCounters(tx, a.userId, userData);

          if (a.source === 'copy' || a.source === 'import') {
            const [existing, lots] = await Promise.all([
              tx.get(checkpointRef(a.userId, a.id)), lotsOf(a.userId, tx),
            ]);
            const limit = checkpointLimit(allowanceOf(lots, a.allowanceNow));
            const room = checkpointRoom(counters.named, limit, counters.bytes, a.sand.byteLength);
            if (room === 'count') return { status: 'full-count' as const, limit };
            if (room === 'bytes') return { status: 'full-bytes' as const };
            if (existing.exists) {
              throw new StoreError('conflict', 'beaches.putCheckpoint checkpoint id already exists');
            }
            tx.set(checkpointRef(a.userId, a.id), {
              id: a.id, name: a.name, kind: 'named', source: a.source,
              fromBeachId: null, originBeachId: null,
              fromName: a.source === 'copy' ? a.fromName : '',
              location: a.source === 'copy' ? a.location : a.location === '' ? null : a.location,
              nx: a.nx, ny: a.ny, bytes: a.sand.byteLength,
              items: a.items, objects: a.objects, createdAt: ctx.now,
            });
            tx.set(checkpointSandRef(a.userId, a.id), sandDoc(a.sand));
            tx.update(userRef(a.userId), counterPatch({
              ...counters,
              named: counters.named + 1,
              bytes: counters.bytes + a.sand.byteLength,
            }));
            return { status: 'stored' as const, id: a.id };
          }

          // From-beach variants read beach + sand + slot together.
          if (!validId(a.beachId)) return { status: 'no-sand' as const };
          const [beach, sandSnap, slot] = await Promise.all([
            tx.get(beachRef(a.beachId)),
            tx.get(sandRef(a.beachId)),
            readSlot(tx, a.beachId, 'auto'),
          ]);
          if (!beach.exists) return { status: 'no-sand' as const };
          const bd = beach.data() as Doc;
          const sand = sandSnap.exists ? sandBytes((sandSnap.data() as Doc).sand) : null;
          if (!bd.saved || !sand) return { status: 'no-sand' as const };
          const ownerId = String(bd.owner_id ?? '');

          if (a.source === 'auto-snapshot') {
            // Unreadable old save keeps its bytes uncounted (PG parity).
            let items: Record<string, number> = {};
            let objects = 0;
            try {
              const info = inspectBlob(sand);
              items = info.items;
              objects = info.objects;
            } catch (e) {
              if (!(e instanceof BadBlob)) throw e;
            }
            // Total includes tide bytes; the slot being replaced is
            // excluded (PG autoSlotFits over the all-kinds total).
            const slotBytes =
              slot.meta && slot.ownerId === a.userId ? Number(slot.meta.bytes ?? 0) : 0;
            const total = counters.bytes + counters.tideBytes;
            if (!autoSlotFits(total, slotBytes, sand.byteLength)) {
              return { status: 'full-bytes' as const };
            }
            // The checkpoint belongs to the beach owner (PG INSERT
            // SELECT); counters move on the owner's doc.
            let ownerCounters = counters;
            let ownerData = userData;
            if (ownerId !== a.userId) {
              if (!validId(ownerId)) return { status: 'no-sand' as const };
              const owner = await tx.get(userRef(ownerId));
              if (!owner.exists) return { status: 'no-sand' as const };
              ownerData = owner.data() as Doc;
              ownerCounters = await readCounters(tx, ownerId, ownerData);
            }
            const delta = writeAutoCheckpoint(tx, {
              beachId: a.beachId, ownerId, checkpointId: a.id, name: a.name,
              fromName: String(bd.beach_name ?? ''),
              location: (bd.location as string | null) ?? null,
              nx: Number(bd.nx ?? 0), ny: Number(bd.ny ?? 0),
              sand, items, objects, now: ctx.now, old: slot,
            });
            tx.update(userRef(ownerId), counterPatch({
              ...ownerCounters, bytes: ownerCounters.bytes + delta,
            }));
            return { status: 'stored' as const, id: a.id };
          }

          // source 'beach': named, or the beach's auto slot. BadBlob
          // propagates (caller validated the route, PG parity).
          const info = inspectBlob(sand);
          if (a.auto) {
            // Stricter than auto-snapshot: the standing slot counts
            // toward the fit (PG autoSlotFits(total, 0, adding)).
            if (!autoSlotFits(counters.bytes, 0, sand.byteLength)) {
              return { status: 'full-bytes' as const };
            }
            const delta = writeAutoCheckpoint(tx, {
              beachId: a.beachId, ownerId: a.userId, checkpointId: a.id, name: a.name,
              fromName: String(bd.beach_name ?? ''),
              location: (bd.location as string | null) ?? null,
              nx: Number(bd.nx ?? 0), ny: Number(bd.ny ?? 0),
              sand, items: info.items, objects: info.objects, now: ctx.now, old: slot,
            });
            tx.update(userRef(a.userId), counterPatch({
              ...counters, bytes: counters.bytes + delta,
            }));
            return { status: 'stored' as const, id: a.id };
          }
          const [existing, lots] = await Promise.all([
            tx.get(checkpointRef(a.userId, a.id)), lotsOf(a.userId, tx),
          ]);
          const limit = checkpointLimit(allowanceOf(lots, a.allowanceNow));
          const room = checkpointRoom(counters.named, limit, counters.bytes, sand.byteLength);
          if (room === 'count') return { status: 'full-count' as const, limit };
          if (room === 'bytes') return { status: 'full-bytes' as const };
          if (existing.exists) {
            throw new StoreError('conflict', 'beaches.putCheckpoint checkpoint id already exists');
          }
          tx.set(checkpointRef(a.userId, a.id), {
            id: a.id, name: a.name, kind: 'named', source: 'beach',
            fromBeachId: a.beachId, originBeachId: a.beachId,
            fromName: String(bd.beach_name ?? ''),
            location: (bd.location as string | null) ?? null,
            nx: Number(bd.nx ?? 0), ny: Number(bd.ny ?? 0),
            bytes: sand.byteLength, items: info.items, objects: info.objects,
            createdAt: ctx.now,
          });
          tx.set(checkpointSandRef(a.userId, a.id), sandDoc(sand));
          tx.update(userRef(a.userId), counterPatch({
            ...counters,
            named: counters.named + 1,
            bytes: counters.bytes + sand.byteLength,
          }));
          return { status: 'stored' as const, id: a.id };
        });
      },

      writeOnto: async (ctx, a) => {
        if (!validId(a.targetId)) throw new StoreError('not-found', 'beaches.writeOnto target does not exist');
        return runTx('beaches.writeOnto', async (tx) => {
          const [beach, sandSnap, slot] = await Promise.all([
            tx.get(beachRef(a.targetId)),
            tx.get(sandRef(a.targetId)),
            readSlot(tx, a.targetId, 'auto'),
          ]);
          if (!beach.exists) throw new StoreError('not-found', 'beaches.writeOnto target does not exist');
          const d = beach.data() as Doc;
          const ownerId = String(d.owner_id ?? '');
          const current = d.saved && sandSnap.exists
            ? sandBytes((sandSnap.data() as Doc).sand)
            : null;
          let counters: CpCounters | null = null;
          if (current && validId(ownerId)) {
            const owner = await tx.get(userRef(ownerId));
            if (owner.exists) counters = await readCounters(tx, ownerId, owner.data() as Doc);
            const clash = await tx.get(checkpointRef(ownerId, a.checkpointId));
            if (clash.exists && !(slot.ownerId === ownerId && slot.checkpointId === a.checkpointId)) {
              throw new StoreError('conflict', 'beaches.writeOnto checkpoint id already exists');
            }
          }
          const now = ctx.nowAfterLock?.() ?? ctx.now;
          let undo: string | null = null;
          if (current && counters) {
            let items: Record<string, number> = {};
            let objects = 0;
            try {
              const info = inspectBlob(current);
              items = info.items;
              objects = info.objects;
            } catch (e) {
              if (!(e instanceof BadBlob)) throw e;
            }
            const delta = writeAutoCheckpoint(tx, {
              beachId: a.targetId, ownerId, checkpointId: a.checkpointId,
              name: a.beforeName.slice(0, 80),
              fromName: String(d.beach_name ?? ''),
              location: (d.location as string | null) ?? null,
              nx: Number(d.nx ?? 0), ny: Number(d.ny ?? 0),
              sand: current, items, objects, now, old: slot,
            });
            tx.update(userRef(ownerId), counterPatch({
              ...counters, bytes: counters.bytes + delta,
            }));
            undo = a.checkpointId;
          }
          const version = Number(d.version ?? 0) + 1;
          const epoch = Number(d.epoch ?? 0) + 1;
          const neighbors = (d.neighbors as Doc | undefined) ?? {};
          const patch: Doc = {
            nx: a.nx, ny: a.ny, items: a.placed, version, epoch,
            updated_at: now, simulated_until: now, saved: true,
            publicEligible: Boolean(d.on_shore),
            stretchEndEligible: Boolean(d.on_shore) && !neighbors.right,
          };
          if (a.copied) {
            patch.copied_from = a.copied.from;
            patch.copied_from_code = a.copied.code;
            patch.copied_version = a.copied.version;
          }
          tx.update(beachRef(a.targetId), patch);
          tx.set(sandRef(a.targetId), sandDoc(a.bytes));
          return { version, epoch, updatedAt: now, undo };
        });
      },

      copyBeach: async (ctx, a) => {
        const code = normalizeCode(a.fromCode);
        if (!validId(code) || !validId(a.userId)) return { status: 'no-source' as const };
        return runTx('beaches.copyBeach', async (tx) => {
          // Read phase: everything, before any write (ambient
          // composition: the caller's lock/token reads already ran).
          const sentinel = await tx.get(db.collection('beachCodes').doc(code));
          const sourceId = sentinel.exists ? String((sentinel.data() as Doc).beachId ?? '') : '';
          if (!validId(sourceId)) return { status: 'no-source' as const };
          const targetId = a.targetId;
          const [source, sourceSandSnap, user, lots, beaches] = await Promise.all([
            tx.get(beachRef(sourceId)),
            tx.get(sandRef(sourceId)),
            tx.get(userRef(a.userId)),
            lotsOf(a.userId, tx),
            ownerBeachesTx(a.userId, tx),
          ]);
          if (!source.exists || !user.exists) return { status: 'no-source' as const };
          const sd = source.data() as Doc;
          const own = String(sd.owner_id ?? '') === a.userId;
          const sourceSand = sd.saved && sourceSandSnap.exists
            ? sandBytes((sourceSandSnap.data() as Doc).sand)
            : null;
          if (!sourceSand || !(own || sd.on_shore)) return { status: 'no-source' as const };
          if (Number(sd.version ?? 0) !== a.version) {
            return { status: 'changed' as const, version: Number(sd.version ?? 0) };
          }
          const info = inspectBlob(sourceSand);
          if (targetId !== null && targetId === sourceId) return { status: 'same' as const };

          const userData = user.data() as Doc;
          let target: Snap | null = null;
          let targetSand: Uint8Array | null = null;
          let slot: Awaited<ReturnType<typeof readSlot>> | null = null;
          let counters: CpCounters | null = null;
          if (targetId !== null) {
            if (!validId(targetId)) return { status: 'no-source' as const };
            const [t, tSand, s] = await Promise.all([
              tx.get(beachRef(targetId)), tx.get(sandRef(targetId)), readSlot(tx, targetId, 'auto'),
            ]);
            target = t;
            slot = s;
            if (!t.exists) throw new StoreError('not-found', 'beaches.copyBeach target does not exist');
            const td = t.data() as Doc;
            targetSand = td.saved && tSand.exists ? sandBytes((tSand.data() as Doc).sand) : null;
            if (targetSand) counters = await readCounters(tx, a.userId, userData);
          } else {
            const [s, e] = await Promise.all([
              tx.get(db.collection('beachCodes').doc(a.newBeachCode)),
              tx.get(beachRef(a.newBeachId)),
            ]);
            const allowance = allowanceOf(lots, a.allowanceNow);
            const count = typeof userData.beachCount === 'number'
              ? userData.beachCount
              : beaches.length;
            if (count >= allowance) return { status: 'room' as const };
            if (s.exists || e.exists) {
              throw new StoreError('conflict', 'beaches.copyBeach new beach code already taken');
            }
          }

          // Bag fit before writes: strict-short writes nothing here
          // (PG creates then rolls back via the caller's throw; the
          // outcome is the same and no orphan beach/sentinel lands).
          const destId = targetId ?? a.newBeachId;
          const short = shortfall(
            info.items,
            ownedCountsOf(lots, a.allowanceNow),
            itemsElsewhereOf(beaches, destId),
          );
          let bytes: Uint8Array = sourceSand;
          let placed = info.items;
          let dropped = 0;
          if (short.length) {
            if (a.mode === 'strict') return { status: 'short' as const, short };
            const r = dropMissing(sourceSand, short);
            bytes = r.bytes;
            dropped = r.dropped;
            placed = inspectBlob(bytes).items;
          }

          // First-copy provenance + owner inbox reads.
          const sourceOwnerId = String(sd.owner_id ?? '');
          let copiesDoc: Snap | null = null;
          let ownerData: Doc | null = null;
          let ownerBlocked = new Set<string>();
          if (!own && validId(sourceOwnerId)) {
            const [c, o, b] = await Promise.all([
              tx.get(beachRef(sourceId).collection('copies').doc(a.userId)),
              tx.get(userRef(sourceOwnerId)),
              blockedSet(sourceOwnerId, tx),
            ]);
            copiesDoc = c;
            ownerData = o.exists ? (o.data() as Doc) : null;
            ownerBlocked = b;
          }

          // Write phase.
          const now = ctx.nowAfterLock?.() ?? ctx.now;
          let undo: string | null = null;
          if (targetId === null) {
            const name = (a.name ?? `${String(sd.beach_name ?? '') || 'Beach'} (copy)`).trim().slice(0, 30);
            tx.set(beachRef(destId), {
              name: String(userData.name ?? ''),
              beach_name: name,
              owner_id: a.userId,
              code: a.newBeachCode,
              created_at: now,
              location: a.location ?? ((sd.location as string | null) ?? null),
              updated_at: now,
              version: 1,
              epoch: 1,
              on_shore: true,
              saved: true,
              pier: false,
              sections: null,
              rating_count: 0,
              rating_avg: null,
              stars: 0,
              leaderStars: 0,
              recentStars: 0,
              velocity: 0,
              velocityAt: now,
              home: false,
              items: placed,
              sections_rev: 0,
              pier_attached: false,
              pier_site: false,
              neighbors: { left: null, right: null },
              stretchEndEligible: true,
              stretchKey: stretchKeyOf(now, destId),
              publicEligible: true,
              nx: info.nx,
              ny: info.ny,
              simulated_until: now,
              copied_from: sourceId,
              copied_from_code: String(sd.code ?? code),
              copied_version: a.version,
            });
            tx.set(db.collection('beachCodes').doc(a.newBeachCode), { beachId: destId });
            const count = typeof userData.beachCount === 'number'
              ? userData.beachCount
              : beaches.length;
            tx.update(userRef(a.userId), { beachCount: count + 1 });
          } else {
            const td = (target as Snap).data() as Doc;
            if (targetSand && counters && slot) {
              let items: Record<string, number> = {};
              let objects = 0;
              try {
                const cur = inspectBlob(targetSand);
                items = cur.items;
                objects = cur.objects;
              } catch (e) {
                if (!(e instanceof BadBlob)) throw e;
              }
              const delta = writeAutoCheckpoint(tx, {
                beachId: destId, ownerId: a.userId, checkpointId: a.checkpointId,
                name: `Before copying \u201c${String(sd.beach_name ?? '') || String(sd.code ?? code)}\u201d`.slice(0, 80),
                fromName: String(td.beach_name ?? ''),
                location: (td.location as string | null) ?? null,
                nx: Number(td.nx ?? 0), ny: Number(td.ny ?? 0),
                sand: targetSand, items, objects, now: now, old: slot,
              });
              tx.update(userRef(a.userId), counterPatch({
                ...counters, bytes: counters.bytes + delta,
              }));
              undo = a.checkpointId;
            }
            const neighbors = (td.neighbors as Doc | undefined) ?? {};
            tx.update(beachRef(destId), {
              nx: info.nx, ny: info.ny, items: placed,
              version: Number(td.version ?? 0) + 1,
              epoch: Number(td.epoch ?? 0) + 1,
              updated_at: now, simulated_until: now, saved: true,
              publicEligible: Boolean(td.on_shore),
              stretchEndEligible: Boolean(td.on_shore) && !neighbors.right,
              copied_from: sourceId,
              copied_from_code: String(sd.code ?? code),
              copied_version: a.version,
            });
            tx.set(sandRef(destId), sandDoc(bytes));
          }
          if (targetId === null) tx.set(sandRef(destId), sandDoc(bytes));

          if (!own && copiesDoc && !copiesDoc.exists && ownerData) {
            tx.set(beachRef(sourceId).collection('copies').doc(a.userId), {
              sourceBeach: sourceId, copier: a.userId, firstAt: now,
            });
            planInboxWrite({
              userId: sourceOwnerId,
              userData: ownerData,
              existing: null,
              ref: userRef(sourceOwnerId).collection('inbox').doc(`seq_${sha256(`copied:${sourceId}:${a.userId}`).slice(0, 32)}`),
              fields: { kind: 'copied', beachId: sourceId, day: null, itemId: null, shells: null, noteId: null },
              actorId: a.userId,
              blocked: ownerBlocked,
              now,
            }).apply(tx);
          }
          const version = targetId === null
            ? 1
            : Number(((target as Snap).data() as Doc).version ?? 0) + 1;
          const epoch = targetId === null
            ? 1
            : Number(((target as Snap).data() as Doc).epoch ?? 0) + 1;
          return {
            status: 'copied' as const,
            beach: destId,
            code: targetId === null ? a.newBeachCode : String(((target as Snap).data() as Doc).code ?? ''),
            version, epoch, updatedAt: now, undo, dropped, own,
          };
        });
      },
    },

    catalog: {
      createSubmission: async (ctx, a) => {
        if (!validId(a.userId) || !validId(a.id)) return 'no-user' as const;
        // Object first, then the doc (orphan-on-refusal is sweepable).
        const assetRef = await blobs().put('submission-assets', a.asset.bytes, {
          contentType: a.asset.mime,
        });
        const previewRef = a.preview
          ? await blobs().put('submission-assets', a.preview.bytes, { contentType: a.preview.mime })
          : null;
        return runTx('catalog.createSubmission', async (tx) => {
          const rateRef = userRef(a.userId).collection('private').doc('submissionRate');
          const [user, rate, existing] = await Promise.all([
            tx.get(userRef(a.userId)), tx.get(rateRef),
            tx.get(db.collection('itemSubmissions').doc(a.id)),
          ]);
          if (!user.exists) return 'no-user' as const;
          const userData = user.data() as Doc;
          const stamps = (rate.exists ? ((rate.data() as Doc).timestamps as number[]) ?? [] : [])
            .filter((t) => t > ctx.now - DAY)
            .sort((x, y) => x - y);
          if (stamps.length >= 10) return 'rate-limited' as const;
          if (existing.exists) {
            throw new StoreError('conflict', 'catalog.createSubmission submission id already exists');
          }
          const item = a.item as unknown as Doc;
          tx.set(db.collection('itemSubmissions').doc(a.id), {
            id: a.id,
            submitterUserId: a.userId,
            submitterBeachCode: String(userData.neighbor_code ?? userData.neighborCode ?? ''),
            name: item.name, slug: item.slug, description: item.description ?? '',
            behavior: item.behavior, sizeMin: item.sizeMin, sizeMax: item.sizeMax,
            fixedSize: item.fixedSize ?? true,
            proposedPriceCents: a.priceCents, proposedFrequency: a.frequency,
            frequencyNote: item.frequencyNote ?? '',
            assetFormat: a.asset.format, assetFilename: a.asset.filename,
            assetMime: a.asset.mime, assetBytes: assetRef,
            assetSize: a.asset.bytes.byteLength, assetSummary: a.asset.summary ?? {},
            previewMime: a.preview?.mime ?? null, previewBytes: previewRef,
            hasPreview: a.preview !== null,
            termsAccepted: true, termsVersion: a.termsVersion,
            termsAcceptedAt: ctx.now,
            status: 'pending', approvedItem: null, approvedPriceCents: null,
            approvedFrequency: null, forSale: true, productId: null, itemId: null,
            replacementFilename: null, replacementBytes: null, adminNote: '',
            salesCount: 0, totalCreditEarnedCents: 0,
            reviewedBy: null, reviewedAt: null,
            createdAt: ctx.now, updatedAt: ctx.now,
          });
          tx.set(rateRef, { timestamps: [...stamps, ctx.now].slice(-10) });
          return 'created' as const;
        });
      },

      applyReview: async (ctx, a) => {
        if (!validId(a.id)) return 'applied' as const;
        const replacementRef =
          a.decision.status === 'approved' && a.decision.replacement
            ? await blobs().put('submission-assets', a.decision.replacement.bytes)
            : null;
        return runTx('catalog.applyReview', async (tx) => {
          const ref = db.collection('itemSubmissions').doc(a.id);
          const doc = await tx.get(ref);
          const d = dataOf(doc);
          const oldProductId = (d.productId as string | null) ?? null;
          const newProductId = a.decision.status === 'approved' ? a.decision.productId : oldProductId;
          const [oldSentinel, newSentinel, seqDoc] = await Promise.all([
            oldProductId && validId(oldProductId)
              ? tx.get(db.collection('submissionProductIds').doc(oldProductId))
              : Promise.resolve(null),
            newProductId && newProductId !== oldProductId && validId(newProductId)
              ? tx.get(db.collection('submissionProductIds').doc(newProductId))
              : Promise.resolve(null),
            tx.get(db.collection('meta').doc('creatorPriceHistorySeq')),
          ]);
          if (!doc.exists) {
            // PG: the UPDATE touches no row; a price-history insert
            // would FK-fail. The caller 404s via submissionLink first.
            if (newProductId || (a.decision.status === 'rejected' && a.decision.hadProduct)) {
              throw new StoreError('not-found', 'catalog.applyReview submission does not exist');
            }
            return 'applied' as const;
          }
          if (
            a.decision.status === 'approved' && newProductId &&
            newSentinel?.exists &&
            String((newSentinel.data() as Doc).owner ?? '') !== a.id
          ) {
            return 'product-taken' as const;
          }
          const patch: Doc = {
            status: a.decision.status, adminNote: a.adminNote,
            reviewedBy: a.actor, reviewedAt: ctx.now, updatedAt: ctx.now,
          };
          if (a.decision.status === 'approved') {
            patch.approvedItem = a.decision.item;
            patch.approvedPriceCents = a.decision.priceCents;
            patch.approvedFrequency = a.decision.frequency;
            patch.productId = a.decision.productId;
            patch.itemId = a.decision.itemId;
            patch.forSale = a.decision.forSale;
            if (a.decision.replacement && replacementRef) {
              patch.replacementFilename = a.decision.replacement.filename;
              patch.replacementBytes = replacementRef;
            }
          }
          tx.update(ref, patch);
          // Sentinel maintenance: claim the new product, release a
          // changed-away old one (caller validation normally prevents
          // changing a standing link; the command stays correct alone).
          if (a.decision.status === 'approved') {
            if (oldProductId && oldProductId !== newProductId && oldSentinel?.exists &&
                String((oldSentinel.data() as Doc).owner ?? '') === a.id) {
              tx.delete(db.collection('submissionProductIds').doc(oldProductId));
            }
            if (newProductId && validId(newProductId)) {
              tx.set(db.collection('submissionProductIds').doc(newProductId), { owner: a.id });
            }
          }
          const appendHistory =
            a.decision.status === 'rejected'
              ? a.decision.hadProduct
              : a.decision.productId !== null;
          if (appendHistory) {
            const legacyId = Number((seqDoc.data() as Doc | undefined)?.next ?? 1);
            const priceCents =
              a.decision.status === 'approved' && a.decision.forSale &&
              a.decision.priceCents !== null && a.decision.priceCents !== 0
                ? a.decision.priceCents
                : null;
            tx.set(
              ref.collection('priceHistory').doc(`${String(ctx.now).padStart(15, '0')}_${legacyId}`),
              { changedAt: ctx.now, legacyId, priceCents },
            );
            tx.set(db.collection('meta').doc('creatorPriceHistorySeq'), { next: legacyId + 1 });
          }
          return 'applied' as const;
        });
      },
    },

    merch: {
      ownBeaches: async (_ctx, { userId }) => {
        if (!validId(userId)) return [];
        const beaches = (await ownerBeachesTx(userId)).filter((b) => b.data.saved);
        const out = [];
        for (const b of beaches) {
          const sandSnap = await get(sandRef(b.id));
          const sand = sandSnap.exists ? sandBytes((sandSnap.data() as Doc).sand) : null;
          if (!sand) continue;
          out.push({
            id: b.id,
            name: String(b.data.beach_name ?? ''),
            code: String(b.data.code ?? ''),
            location: (b.data.location as string | null) ?? null,
            sand: Buffer.from(sand.buffer, sand.byteOffset, sand.byteLength),
            pier: Boolean(b.data.pier_attached) && Boolean(b.data.pier_site),
            sections: (b.data.sections as string | null) ?? null,
            updated_at: b.data.updated_at == null ? null : String(b.data.updated_at),
          });
        }
        return out;
      },

      createOrder: async (ctx, a) => {
        // Pre-read + upload design snapshots, then revalidate in the
        // write tx. A sand change between the two retries the whole
        // command (non-ambient); ambient composition throws retryable.
        for (let attempt = 0; ; attempt++) {
          const designs = new Map<number, { ref: BlobRef; beachName: string; location: string | null; pier: boolean; sections: string | null }>();
          let preOk = true;
          for (let i = 0; i < a.lines.length; i++) {
            const line = a.lines[i];
            if (!line.beachId) continue;
            if (!validId(line.beachId) || !a.userId) { preOk = false; break; }
            const [beach, sandSnap] = await Promise.all([
              get(beachRef(line.beachId)), get(sandRef(line.beachId)),
            ]);
            const bd = dataOf(beach);
            const sand = beach.exists && bd.saved && sandSnap.exists
              ? sandBytes((sandSnap.data() as Doc).sand)
              : null;
            if (!beach.exists || String(bd.owner_id ?? '') !== a.userId || !sand) {
              preOk = false;
              break;
            }
            designs.set(i, {
              ref: await blobs().put('merch-designs', sand),
              beachName: String(bd.beach_name ?? ''),
              location: (bd.location as string | null) ?? null,
              pier: Boolean(bd.pier_attached) && Boolean(bd.pier_site),
              sections: (bd.sections as string | null) ?? null,
            });
          }
          if (!preOk) return 'beach-not-yours' as const;
          const outcome = await runTx('merch.createOrder', async (tx) => {
            const sessionRef = db.collection('merchStripeSessions').doc(sha256(a.stripeSession));
            const [existing, session, seqDoc] = await Promise.all([
              tx.get(db.collection('merchOrders').doc(a.id)),
              tx.get(sessionRef),
              tx.get(db.collection('meta').doc('merchLineSeq')),
            ]);
            const beachReads = await Promise.all(
              a.lines.map(async (line) => {
                if (!line.beachId) return null;
                const [beach, sandSnap] = await Promise.all([
                  tx.get(beachRef(line.beachId)), tx.get(sandRef(line.beachId)),
                ]);
                return { beach, sandSnap };
              }),
            );
            const printReads = await Promise.all(
              a.lines.map((line) =>
                line.printKey
                  ? tx.get(db.collection('printKeys').doc(sha256(line.printKey)))
                  : Promise.resolve(null),
              ),
            );
            for (let i = 0; i < a.lines.length; i++) {
              const line = a.lines[i];
              if (!line.beachId) continue;
              const read = beachReads[i];
              const bd = read ? dataOf(read.beach) : {};
              const sand = read?.beach.exists && bd.saved && read.sandSnap.exists
                ? sandBytes((read.sandSnap.data() as Doc).sand)
                : null;
              if (!read?.beach.exists || String(bd.owner_id ?? '') !== a.userId || !sand) {
                return 'beach-not-yours' as const;
              }
              if (blobSha256(sand) !== designs.get(i)?.ref.blobSha256) return 'sand-changed' as const;
            }
            if (existing.exists || session.exists || printReads.some((p) => p?.exists)) {
              throw new StoreError('conflict', 'merch.createOrder order/session/print key already exists');
            }
            let legacyId = Number((seqDoc.data() as Doc | undefined)?.next ?? 1);
            tx.set(db.collection('merchOrders').doc(a.id), {
              status: 'open', userId: a.userId, stripeSession: a.stripeSession,
              paymentIntent: null, subtotalCents: a.subtotalCents,
              shippingCents: a.shippingCents, totalCents: null, taxCents: null,
              email: a.email, recipient: null, claim: null, claimedAt: null,
              printfulId: null, tracking: null, createdAt: ctx.now,
              paidAt: null, sentAt: null, confirmedAt: null, shippedAt: null,
              refundedAt: null,
            });
            tx.set(sessionRef, { owner: a.id, orderId: a.id });
            a.lines.forEach((line, i) => {
              const design = designs.get(i);
              const lineId = String(legacyId);
              tx.set(
                db.collection('merchOrders').doc(a.id).collection('lines').doc(lineId),
                {
                  legacyId, orderId: a.id, product: line.product, label: line.label,
                  choice: line.choice, parts: line.parts, quantity: line.quantity,
                  unitCents: line.unitCents, beachId: line.beachId,
                  beachName: design?.beachName ?? null,
                  design: design?.ref ?? null,
                  designLocation: design?.location ?? null,
                  designPier: design ? design.pier : null,
                  designSections: design?.sections ?? null,
                  printKey: line.printKey,
                },
              );
              if (line.printKey) {
                tx.set(db.collection('printKeys').doc(sha256(line.printKey)), {
                  owner: legacyId, orderId: a.id, lineId,
                });
              }
              legacyId++;
            });
            tx.set(db.collection('meta').doc('merchLineSeq'), { next: legacyId });
            return 'created' as const;
          });
          if (outcome !== 'sand-changed') return outcome;
          if (ambientTx || attempt >= 2) {
            throw new StoreError('retryable', 'merch.createOrder beach sand changed during checkout');
          }
        }
      },

      printDesign: async (_ctx, { printKey }) => {
        const sentinel = await get(db.collection('printKeys').doc(sha256(printKey)));
        if (!sentinel.exists) return null;
        const sd = sentinel.data() as Doc;
        const orderId = typeof sd.orderId === 'string' ? sd.orderId : null;
        const lineId = typeof sd.lineId === 'string' ? sd.lineId : null;
        if (!orderId || !lineId || !validId(orderId) || !validId(lineId)) return null;
        const line = await get(
          db.collection('merchOrders').doc(orderId).collection('lines').doc(lineId),
        );
        if (!line.exists) return null;
        const d = line.data() as Doc;
        if (!d.design) return null;
        const design = await fetchBlob(d.design);
        if (!design) return null;
        return {
          product: String(d.product ?? ''),
          design,
          design_location: (d.designLocation as string | null) ?? null,
          design_pier: (d.designPier as boolean | null) ?? null,
          design_sections: (d.designSections as string | null) ?? null,
        };
      },
    },

    admin: {
      submissionFile: async (_ctx, { id, file }) => {
        if (!validId(id)) return null;
        const doc = await get(db.collection('itemSubmissions').doc(id));
        if (!doc.exists) return null;
        const d = doc.data() as Doc;
        if (file === 'original') {
          return {
            filename: (d.assetFilename as string | null) ?? null,
            bytes: await fetchBlob(d.assetBytes),
          };
        }
        if (file === 'replacement') {
          return {
            filename: (d.replacementFilename as string | null) ?? null,
            bytes: await fetchBlob(d.replacementBytes),
          };
        }
        return {
          filename: d.previewMime
            ? d.previewMime === 'image/png' ? 'preview.png' : 'preview.jpg'
            : null,
          bytes: await fetchBlob(d.previewBytes),
        };
      },
    },
  };
}
