// Firestore wave 9b shapes (plan §4.2, #330): the final extractable
// remainder. Implemented here: player write lock (user doc read
// set), dev age/grant, away summary/seen (events subcollection),
// neighbor requests (neighborRequests/{fromBeach}_{side} docs with
// fromOwnerId/toOwnerId denorms — registry shape commitment), code
// rotation (beachCodes/neighborCodes sentinel swap, as admin
// setBeachCode), pier land/lift (beaches/{id}/pier/current +
// pier_attached denorm, registry note), copy source (beachCodes ->
// beach doc + sand/current), owned totals (lot aggregate).
// unlinkNeighbor / writeOnto / copyBeach wait in stubs.ts: unlink
// maintains neighbor denorms + neighborSlots + stretchEndEligible
// together with linkNeighbors; writeOnto/copy move sand bytes +
// the auto-checkpoint slot, which wait on the blob shape with
// putCheckpoint.
//
// Indexes: neighborRequests(toBeach, createdAt desc) for incoming
// requests; neighborRequests(fromBeach) / (toBeach) single-field
// for outgoing/decline; beaches events(createdAt) single-field
// subcollection query for awaySummary.
//
// awaySummary read bound: the aggregate is exact (no cap — a capped
// scan would silently understate tides/lost/brought, where PG
// aggregates DB-side), so it reads every unseen event doc. That set
// is bounded by the 30d event retention: applyCatchUp prunes
// createdAt older than 30d on each landed catch-up and the registry
// TTL is the backstop for beaches nobody catches up, so the scan is
// at most one beach's catch-up events inside a 30d window (one event
// per catch-up that changed something). The checkpoint resolution
// then point-gets serially, newest first, only checkpoint-bearing
// events, stopping at the first still-existing checkpoint — worst
// case one get per such event in the same window.
//
// createdAt field-presence obligation: events and neighborRequests
// docs must always carry a numeric createdAt (applyCatchUp and
// askNeighbor write it; the migrator must populate it from the PG
// created_at, never omit it). Firestore range/orderBy queries
// exclude docs missing the field, so an omitted createdAt makes an
// event invisible to awaySummary (and to the 30d prune) and drops a
// request from the incoming neighborRequests list (orderBy createdAt
// desc limit 50) while outgoing/by-side reads still see it.
//
// Transaction contract (store.ts): reads all precede writes; the
// user/beach doc read sets are the serialization points the PG row
// locks were.

import type { CollectionReference, DocumentReference, Firestore, Transaction } from '@google-cloud/firestore';
import type { NodeRow, Side } from '../shore.js';
import type {
  Accounts, AwaySummary, Beaches, CopySource, Economy,
} from './store.js';
import { StoreError } from './types.js';

type Doc = Record<string, unknown>;
type Lot = { id: string; data: Doc };

export interface FirestoreFinalDeps {
  runTx: <T>(what: string, apply: (tx: Transaction) => Promise<T>) => Promise<T>;
  get: (ref: DocumentReference) => Promise<{ exists: boolean; data: () => unknown }>;
  queryGet: (q: { get: () => Promise<{ docs: { id: string; ref: DocumentReference; data: () => unknown }[] }> }) =>
    Promise<{ docs: { id: string; ref: DocumentReference; data: () => unknown }[] }>;
  userRef: (userId: string) => DocumentReference;
  beachRef: (beachId: string) => DocumentReference;
  validId: (id: string) => boolean;
  sha256: (s: string) => string;
  beachRow: (id: string, d: Doc, codeFallback?: string) => NodeRow;
  planInboxWrite: (a: {
    userId: string; userData: Doc; existing: Doc | null;
    ref: DocumentReference; fields: Doc; actorId: string | null;
    blocked: Set<string>; now: number;
  }) => { seq: number; apply: (tx: Transaction) => void };
  blockedSet: (userId: string, tx?: Transaction) => Promise<Set<string>>;
  inboxCol: (userId: string) => CollectionReference;
  ownerBeachesTx: (userId: string, tx?: Transaction) => Promise<{ id: string; data: Doc }[]>;
  lotsOf: (userId: string, tx?: Transaction) => Promise<Lot[]>;
  pierCountsOf: (lots: Lot[], beaches: { id: string; data: Doc }[], now: number) =>
    { owned: number; placed: number };
  stripUndefined: (v: unknown) => unknown;
}

const opposite = (s: Side): Side => (s === 'left' ? 'right' : 'left');

export function firestoreFinal(db: Firestore, deps: FirestoreFinalDeps): {
  accounts: Pick<Accounts, 'lockForWrite'>;
  beaches: Pick<Beaches,
    'ageBeachForDev' | 'awaySummary' | 'markAwaySeen' | 'neighborRequests' |
    'hasNeighborRequest' | 'askNeighbor' | 'neighborRequestSide' |
    'declineNeighborRequest' | 'rotateCode' | 'landPier' | 'liftPier' |
    'copySource'>;
  economy: Pick<Economy, 'devGrantItem' | 'ownedTotals'>;
} {
  const {
    runTx, get, queryGet, userRef, beachRef, validId, sha256, beachRow,
    planInboxWrite, blockedSet, inboxCol, ownerBeachesTx, lotsOf, pierCountsOf,
    stripUndefined,
  } = deps;
  const requestsCol = () => db.collection('neighborRequests');
  const requestRef = (fromBeach: string, side: Side) => requestsCol().doc(`${fromBeach}_${side}`);
  const pierRef = (beachId: string) => beachRef(beachId).collection('pier').doc('current');
  const inventoryCol = (userId: string) => userRef(userId).collection('inventory');

  const sandBytes = (v: unknown): Uint8Array | null => {
    if (v instanceof Uint8Array) return new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
    const to = (v as { toUint8Array?: () => Uint8Array } | null)?.toUint8Array;
    return typeof to === 'function' ? to.call(v) : null;
  };

  return {
    accounts: {
      // The user doc in the tx read set serializes writers, as the
      // PG row lock did. Missing user: no-op, as today.
      lockForWrite: async (_ctx, { userId }) => {
        if (validId(userId)) await get(userRef(userId));
      },
    },
    beaches: {
      ageBeachForDev: async (_ctx, { beachId, simulatedUntil }) => {
        if (!validId(beachId)) return;
        await runTx('beaches.ageBeachForDev', async (tx) => {
          const doc = await tx.get(beachRef(beachId));
          if (doc.exists) tx.update(beachRef(beachId), { simulated_until: simulatedUntil, here_until: null });
        });
      },
      awaySummary: async (_ctx, { beachId }): Promise<AwaySummary | null> => {
        if (!validId(beachId)) return null;
        const beach = await get(beachRef(beachId));
        if (!beach.exists) return null;
        const d = beach.data() as Doc;
        const seen = d.owner_seen_at == null ? 0 : Number(d.owner_seen_at);
        const snap = await queryGet(
          beachRef(beachId).collection('events').where('createdAt', '>', seen),
        );
        if (!snap.docs.length) return null;
        const events = snap.docs.map((e) => ({ id: e.id, data: e.data() as Doc }));
        const num = (v: unknown) => Number(v ?? 0);
        // Latest still-existing tide checkpoint (PG joins checkpoints
        // and orders by event id desc; event doc ids are logIds, so
        // id order is chronological).
        let checkpoint: string | null = null;
        const ownerId = String(d.owner_id ?? '');
        for (const e of [...events].sort((x, y) => (x.id < y.id ? 1 : -1))) {
          const cp = e.data.checkpoint as string | null | undefined;
          if (!cp || !validId(cp) || !validId(ownerId)) continue;
          const doc = await get(userRef(ownerId).collection('checkpoints').doc(cp));
          if (doc.exists) { checkpoint = cp; break; }
        }
        return {
          from: Math.min(...events.map((e) => num(e.data.fromAt))),
          to: Math.max(...events.map((e) => num(e.data.toAt))),
          highTides: events.reduce((t, e) => t + num(e.data.tides), 0),
          lost: events.reduce((t, e) => t + num(e.data.lost), 0),
          broughtIn: events.reduce((t, e) => t + num(e.data.brought), 0),
          checkpoint,
        };
      },
      markAwaySeen: async (ctx, { beachId }) => {
        if (!validId(beachId)) return;
        await runTx('beaches.markAwaySeen', async (tx) => {
          const doc = await tx.get(beachRef(beachId));
          if (doc.exists) tx.update(beachRef(beachId), { owner_seen_at: ctx.now });
        });
      },
      neighborRequests: async (_ctx, { beachId }) => {
        if (!validId(beachId)) return { outgoing: [], incoming: [] };
        const rows = async (
          docs: { id: string; data: () => unknown }[], other: 'toBeach' | 'fromBeach',
        ): Promise<(NodeRow & { side: Side })[]> => {
          const reqs = docs.map((r) => r.data() as Doc);
          const ids = [...new Set(reqs.map((r) => String(r[other] ?? '')).filter(validId))];
          const beaches = new Map<string, Doc>();
          for (const id of ids) {
            const doc = await get(beachRef(id));
            if (doc.exists) beaches.set(id, doc.data() as Doc);
          }
          // Dangling request (beach deleted) drops out: PG JOIN parity.
          return reqs.flatMap((r) => {
            const id = String(r[other] ?? '');
            const b = beaches.get(id);
            return b ? [{ ...beachRow(id, b), side: r.side as Side }] : [];
          });
        };
        // Incoming caps at 50 valid rows: PG JOINs, then LIMITs, so
        // page past dangling-beach requests until 50 survive the
        // drop (or the requests run out) instead of limiting first.
        const incoming = async (): Promise<(NodeRow & { side: Side })[]> => {
          const out: (NodeRow & { side: Side })[] = [];
          let q = requestsCol().where('toBeach', '==', beachId)
            .orderBy('createdAt', 'desc').limit(50);
          for (;;) {
            const snap = await queryGet(q);
            if (!snap.docs.length) break;
            out.push(...await rows(snap.docs, 'fromBeach'));
            if (out.length >= 50 || snap.docs.length < 50) break;
            const last = snap.docs[snap.docs.length - 1] as unknown as { id: string };
            q = requestsCol().where('toBeach', '==', beachId)
              .orderBy('createdAt', 'desc').startAfter(last as never).limit(50);
          }
          return out.slice(0, 50);
        };
        const [outSnap, incomingRows] = await Promise.all([
          queryGet(requestsCol().where('fromBeach', '==', beachId)),
          incoming(),
        ]);
        return {
          outgoing: await rows(outSnap.docs, 'toBeach'),
          incoming: incomingRows,
        };
      },
      hasNeighborRequest: async (_ctx, { fromBeach, toBeach, side }) => {
        if (!validId(fromBeach)) return false;
        const doc = await get(requestRef(fromBeach, side));
        return doc.exists && String((doc.data() as Doc).toBeach ?? '') === toBeach;
      },
      askNeighbor: async (ctx, { fromBeach, toBeach, side, fromOwnerId, toOwnerId, code }) => {
        await runTx('beaches.askNeighbor', async (tx) => {
          const [recipient, blocked] = await Promise.all([
            tx.get(userRef(toOwnerId)),
            blockedSet(toOwnerId, tx),
          ]);
          if (!recipient.exists) throw new StoreError('not-found', 'askNeighbor recipient does not exist');
          const userData = recipient.data() as Doc;
          const seq = Number(userData.inboxSeq ?? 0) + 1;
          const plan = planInboxWrite({
            userId: toOwnerId, userData, existing: null,
            ref: inboxCol(toOwnerId).doc(`seq_${String(seq).padStart(12, '0')}`),
            fields: {
              kind: 'neighbor_request', beachId: toBeach, day: null,
              itemId: null, shells: null, noteId: null,
              // code may be undefined (asker's beach gone): strip it
              // as PG's JSON.stringify dropped the key — Firestore
              // rejects undefined values outright.
              payload: stripUndefined({ code, side: opposite(side), beach: toBeach }),
            },
            actorId: fromOwnerId, blocked, now: ctx.now,
          });
          tx.set(requestRef(fromBeach, side), {
            fromBeach, toBeach, side, createdAt: ctx.now,
            fromOwnerId, toOwnerId,
          });
          plan.apply(tx);
        });
      },
      neighborRequestSide: async (_ctx, { fromBeach, toBeach }) => {
        if (!validId(fromBeach)) return null;
        const snap = await queryGet(requestsCol().where('fromBeach', '==', fromBeach));
        const hit = snap.docs
          .map((r) => r.data() as Doc)
          .find((r) => String(r.toBeach ?? '') === toBeach);
        return hit ? (hit.side as Side) : null;
      },
      declineNeighborRequest: async (_ctx, { fromBeach, toBeach }) => {
        if (!validId(fromBeach)) return;
        await runTx('beaches.declineNeighborRequest', async (tx) => {
          const snap = await tx.get(requestsCol().where('fromBeach', '==', fromBeach));
          for (const r of snap.docs) {
            if (String((r.data() as Doc).toBeach ?? '') === toBeach) tx.delete(r.ref);
          }
        });
      },
      // Sentinel swap as admin.setBeachCode, with the follow condition
      // this route uses (beach id == user id). A taken code throws
      // for the handler's retry, as the PG unique violation does.
      rotateCode: async (_ctx, { beachId, userId, code }) => {
        await runTx('beaches.rotateCode', async (tx) => {
          const doc = await tx.get(beachRef(beachId));
          if (!doc.exists) return; // PG UPDATE no-op; handler resolved it first
          const oldCode = String((doc.data() as Doc).code ?? '');
          const follows = beachId === userId;
          const [taken, owner, neighborTaken] = await tx.getAll(
            db.collection('beachCodes').doc(code),
            userRef(userId),
            ...(follows ? [db.collection('neighborCodes').doc(code)] : []),
          );
          if (taken.exists && String((taken.data() as Doc).beachId ?? '') !== beachId) {
            throw Object.assign(new Error('beach code already exists'), { code: '23505' });
          }
          // Another user holding neighborCodes/{code} (no matching
          // beach code — diverged state) blocks only the follow:
          // PG's users.neighbor_code unique violation is swallowed
          // and the beach rotation still lands, so never overwrite
          // their sentinel; the owner's neighborCode stays put.
          const followBlocked = !!neighborTaken?.exists
            && String((neighborTaken.data() as Doc).userId ?? '') !== userId;
          const oldNeighbor = follows && owner.exists
            ? String((owner.data() as Doc).neighborCode ?? '') : '';
          const oldBeachRef = oldCode && oldCode !== code && validId(oldCode)
            ? db.collection('beachCodes').doc(oldCode) : null;
          const oldNeighborRef = oldNeighbor && oldNeighbor !== code && validId(oldNeighbor)
            ? db.collection('neighborCodes').doc(oldNeighbor) : null;
          const oldRefs = [oldBeachRef, oldNeighborRef].filter(
            (r): r is NonNullable<typeof r> => r !== null);
          const oldDocs = oldRefs.length ? await tx.getAll(...oldRefs) : [];
          const oldBeachSentinel = oldBeachRef ? oldDocs[0] : undefined;
          const oldNeighborSentinel = oldNeighborRef ? oldDocs[oldBeachRef ? 1 : 0] : undefined;
          tx.update(beachRef(beachId), { code });
          if (oldBeachRef && oldBeachSentinel?.exists
            && String((oldBeachSentinel.data() as Doc).beachId ?? '') === beachId) {
            tx.delete(oldBeachRef);
          }
          tx.set(db.collection('beachCodes').doc(code), { beachId });
          if (follows && owner.exists && !followBlocked) {
            tx.update(userRef(userId), { neighborCode: code });
            if (oldNeighborRef && oldNeighborSentinel?.exists
              && String((oldNeighborSentinel.data() as Doc).userId ?? '') === userId) {
              tx.delete(oldNeighborRef);
            }
            tx.set(db.collection('neighborCodes').doc(code), { userId });
          }
        });
      },
      // Neighbor ownership via the beach doc's neighbor denorm; the
      // pier/current doc + pier_attached denorm move together
      // (registry beach_piers note).
      landPier: async (ctx, { beachId, userId }) => {
        return runTx('beaches.landPier', async (tx) => {
          const beach = await tx.get(beachRef(beachId));
          if (!beach.exists) return 'no-own-neighbors' as const;
          const neighbors = ((beach.data() as Doc).neighbors as Doc | undefined) ?? {};
          const leftId = neighbors.left as string | null | undefined;
          const rightId = neighbors.right as string | null | undefined;
          const [left, right, pier, lots, mine] = await Promise.all([
            leftId && validId(leftId) ? tx.get(beachRef(leftId)) : Promise.resolve(null),
            rightId && validId(rightId) ? tx.get(beachRef(rightId)) : Promise.resolve(null),
            tx.get(pierRef(beachId)),
            lotsOf(userId, tx),
            ownerBeachesTx(userId, tx),
          ]);
          const own = (doc: { exists: boolean; data: () => unknown } | null) =>
            !!doc?.exists && String((doc.data() as Doc).owner_id ?? '') === userId;
          if (!own(left) || !own(right)) return 'no-own-neighbors' as const;
          if (pier.exists) return 'already' as const;
          const { owned, placed } = pierCountsOf(lots, mine, ctx.now);
          if (owned <= placed) return 'no-pier-in-bag' as const;
          tx.set(pierRef(beachId), {
            ownerId: userId, placedAt: ctx.nowAfterLock?.() ?? ctx.now,
          });
          tx.update(beachRef(beachId), { pier_attached: true });
          return 'landed' as const;
        });
      },
      liftPier: async (_ctx, { beachId, userId }) => {
        return runTx('beaches.liftPier', async (tx) => {
          const [pier, beach] = await Promise.all([
            tx.get(pierRef(beachId)), tx.get(beachRef(beachId)),
          ]);
          if (!pier.exists || String((pier.data() as Doc).ownerId ?? '') !== userId) return false;
          tx.delete(pierRef(beachId));
          if (beach.exists) tx.update(beachRef(beachId), { pier_attached: false });
          return true;
        });
      },
      copySource: async (_ctx, { code, userId }): Promise<CopySource | null> => {
        const normalized = (code ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');
        if (normalized.length !== 6) return null;
        const sentinel = await get(db.collection('beachCodes').doc(normalized));
        const beachId = (sentinel.data() as Doc | undefined)?.beachId as string | undefined;
        if (!beachId || !validId(beachId)) return null;
        const [beach, sandDoc] = await Promise.all([
          get(beachRef(beachId)),
          get(beachRef(beachId).collection('sand').doc('current')),
        ]);
        if (!beach.exists) return null;
        const d = beach.data() as Doc;
        const sand = sandDoc.exists ? sandBytes((sandDoc.data() as Doc).sand) : null;
        if (!sand || (String(d.owner_id ?? '') !== userId && !d.on_shore)) return null;
        const owner = validId(String(d.owner_id ?? ''))
          ? await get(userRef(String(d.owner_id))) : null;
        return {
          id: beachId, ownerId: String(d.owner_id ?? ''),
          code: String(d.code ?? normalized), name: String(d.beach_name ?? ''),
          ownerName: owner?.exists ? String((owner.data() as Doc).name ?? '') : null,
          location: (d.location as string | null) ?? null,
          version: Number(d.version ?? 0),
          updatedAt: d.updated_at == null ? null : Number(d.updated_at),
          onShore: Boolean(d.on_shore), sand,
        };
      },
    },
    economy: {
      // Claim + grant in one tx (PG claims, grants, releases on
      // failure — same net outcomes, no window between).
      devGrantItem: async (ctx, { userId, item, quantity, unique }) => {
        return runTx('economy.devGrantItem', async (tx) => {
          const [user, lots, uniqueDoc] = await Promise.all([
            tx.get(userRef(userId)),
            lotsOf(userId, tx),
            unique && validId(item)
              ? tx.get(db.collection('uniqueItems').doc(item))
              : Promise.resolve(null),
          ]);
          if (!user.exists) throw new StoreError('not-found', 'devGrantItem user does not exist');
          const userData = user.data() as Doc;
          if (unique) {
            const owner = uniqueDoc?.exists
              ? ((uniqueDoc.data() as Doc).ownerId as string | null | undefined) : null;
            if (owner) return 'unique-owned' as const;
            tx.set(db.collection('uniqueItems').doc(item), {
              ownerId: userId, foundBy: String(userData.name ?? ''), foundAt: ctx.now,
            });
          }
          const qty = unique ? 1 : quantity;
          const at = ctx.nowAfterLock?.() ?? ctx.now;
          const identical = lots.filter((l) =>
            l.data.itemId === item && l.data.source === 'gift' &&
            (l.data.expiresAt ?? null) === null).length;
          const id = `lot_${sha256(`${userId}|${item}|gift|${at}|${identical}`).slice(0, 32)}`;
          tx.set(inventoryCol(userId).doc(id), {
            itemId: item, quantity: qty, source: 'gift', acquiredAt: at,
            expiresAt: null, purchaseId: null, unitCents: null, royaltyRef: null,
          });
          // bagTotals moves by delta only when the migrator populated
          // it (wave 6 rule); absent stays absent.
          const totals = userData.bagTotals as Record<string, number> | undefined;
          if (totals && typeof totals === 'object') {
            tx.update(userRef(userId), {
              bagTotals: { ...totals, [item]: Number(totals[item] ?? 0) + qty },
            });
          }
          return 'granted' as const;
        });
      },
      ownedTotals: async (ctx, { userId }) => {
        const lots = await lotsOf(userId);
        const out = new Map<string, number>();
        for (const l of lots) {
          const q = Number(l.data.quantity ?? 0);
          if (q > 0 && (l.data.expiresAt == null || Number(l.data.expiresAt) > ctx.now)) {
            const item = String(l.data.itemId ?? '');
            if (item) out.set(item, (out.get(item) ?? 0) + q);
          }
        }
        return [...out.entries()]
          .sort(([x], [y]) => (x < y ? -1 : 1))
          .map(([item, owned]) => ({ item, owned }));
      },
    },
  };
}
