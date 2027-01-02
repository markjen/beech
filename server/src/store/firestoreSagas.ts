// Firestore saga forms (plan §5.1/§5.4, #330): account merge,
// account/beach deletion, and system-message fan-out.
//
// These are the flows whose Postgres forms are atomic or FK-cascade
// drains and whose Firestore forms therefore span transactions. The
// shared discipline is the plan's: a committed freeze/tombstone first
// (job doc + fence fields, privacy hide where deletion is concerned),
// then idempotent steps whose writes are packed into <=499-write
// transactions, each step re-scanning current state so a crash or a
// duplicate call resumes from what is actually there rather than
// from a remembered plan. Job docs carry the step cursor and the
// decisions that cannot be recomputed after partial progress
// (merge preview + referral re-ranks + home-beach re-id, deletion
// restore detail + attempt token, system-message cursor).
//
// Deterministic ids throughout: accountMerges/{linkCodeHash},
// deletionJobs/{kind}_{targetId}, systemMessages/{day} +
// systemMessageRequests/{requestId}, inbox system_{day}, and the
// merge home beach's re-id derived from the link-code hash, so a
// resumed step re-derives the same destinations instead of minting
// new ones. Money moves in one bounded transaction (both user docs
// + deterministic ledger doc + absorbed zeroed), never split.
//
// Ambient transact composition: a saga cannot commit in batches
// inside the caller's transaction, so composed calls run every phase
// in the one ambient transaction and throw retryable before writing
// if the write set would exceed the 500-write cap (the
// linkNeighbors precedent). Uncomposed calls drain to completion
// in-call, as the Postgres forms do; 'in-progress' is returned only
// where the contract has it (merge/deleteAccount fence conflicts).
//
// Shape obligations this module relies on (registry.ts notes):
// favorites/starFirst docs carry userId+beachId, blocks carry
// blockerId+blockedId, votes carry userId+itemId (runtime writers
// stamp them beside the migrated fields) so the collection-group
// sweeps below can find references by field, not by doc id alone.
// Indexes: CG favorites(beachId), starFirst(beachId),
// blocks(blockedId), inbox(beachId), inbox(actorId), votes(userId),
// comments(userId), ratings(raterId), checkpoints(fromBeachId),
// checkpoints(originBeachId), copies(copier) — rehearsal manifest.

import { randomUUID } from 'node:crypto';
import {
  FieldPath,
  type CollectionReference,
  type DocumentReference,
  type Firestore,
  type Query,
  type Transaction,
} from '@google-cloud/firestore';
import type {
  Accounts, AdminQueries, Beaches, MergePreview,
} from './store.js';
import { StoreError } from './types.js';

type Doc = Record<string, unknown>;

/** Saga step write bound (plan §3.4): <=499 writes per transaction,
    reserving headroom under Firestore's 500 cap for the job update. */
export const SAGA_BATCH = 499;

export interface FirestoreSagasDeps {
  ambientTx?: Transaction;
  runTx: <T>(what: string, apply: (tx: Transaction) => Promise<T>) => Promise<T>;
  get: (ref: DocumentReference) => Promise<{ exists: boolean; data: () => unknown }>;
  queryGet: (q: { get: () => Promise<{ docs: { id: string; ref: DocumentReference; data: () => unknown }[] }> }) =>
    Promise<{ docs: { id: string; ref: DocumentReference; data: () => unknown }[] }>;
  userRef: (userId: string) => DocumentReference;
  beachRef: (beachId: string) => DocumentReference;
  validId: (id: string) => boolean;
  sha256: (s: string) => string;
  /** Beach-doc patch for a favorite appearing/vanishing, shared with
      star/unstar so counters move identically (firestore.ts). */
  starCounterPatch: (
    d: Doc, userId: string, at: number, now: number, delta: 1 | -1,
    countedOverride?: boolean,
  ) => { patch: Doc; counted: boolean };
}

interface Snap {
  id: string;
  path: string;
  ref: DocumentReference;
  exists: boolean;
  data: Doc;
}

type Write =
  | { kind: 'set'; path: string; data: Doc }
  /** Field patch merged onto the doc's current data at apply time,
      so several bundles patching disjoint fields of one doc in a
      batch compose instead of overwriting each other with stale
      full-doc snapshots. */
  | { kind: 'patch'; path: string; patch: Doc }
  | { kind: 'delete'; path: string };

/** One atomic unit of saga progress: writes that must land together
    (a move + its counter, a delete + its scrub) so a resume that
    re-scans never double-applies half of it. Bundles are packed
    into <=SAGA_BATCH-write transactions without splitting. */
interface Guard {
  path: string;
  /** Canonical JSON of the data the bundle was decided from, or
      null when the doc was absent. A batch whose guards no longer
      match replans instead of overwriting a concurrent change. */
  expect: string | null | undefined;
}

interface Bundle {
  writes: Write[];
  guards: Guard[];
  /** Counter increments applied to the doc's current value in the
      batch transaction, so many bundles touching one counter in a
      step (unread counts, vote counts) compose without the planner
      serializing them, and a resume replans only the remainder. */
  deltas?: { path: string; field: string; delta: number }[];
}

/** Thrown when a planned batch's guards moved under it; the saga
    loop replans the step from current state. */
class ReplanError extends Error {}

export function firestoreSagas(db: Firestore, deps: FirestoreSagasDeps): {
  accounts: Pick<Accounts, 'planMerge' | 'executeMerge' | 'deleteAccount'>;
  beaches: Pick<Beaches, 'deleteMine'>;
  admin: Pick<AdminQueries, 'deleteBeach' | 'sendSystemMessage'>;
} {
  const { ambientTx, runTx, get, queryGet, userRef, validId, sha256 } = deps;

  const refAt = (path: string): DocumentReference => {
    const parts = path.split('/');
    let ref: DocumentReference | CollectionReference = db.collection(parts[0]);
    for (let i = 1; i < parts.length; i++) {
      ref = i % 2 === 1
        ? (ref as CollectionReference).doc(parts[i])
        : (ref as DocumentReference).collection(parts[i]);
    }
    return ref as DocumentReference;
  };
  const snapOf = (path: string, doc: { exists: boolean; data: () => unknown }): Snap => ({
    id: path.split('/').pop()!,
    path,
    ref: refAt(path),
    exists: doc.exists,
    data: doc.exists ? (doc.data() as Doc) : {},
  });
  const readDoc = async (path: string, tx?: Transaction): Promise<Snap> =>
    snapOf(path, tx ? await tx.get(refAt(path)) : ambientTx ? await ambientTx.get(refAt(path)) : await get(refAt(path)));
  const readDocs = async (paths: string[], tx?: Transaction): Promise<Snap[]> => {
    const unique = [...new Set(paths)];
    if (!unique.length) return [];
    const refs = unique.map(refAt);
    const docs = tx
      ? await tx.getAll(...refs)
      : ambientTx
        ? await ambientTx.getAll(...refs)
        : await db.getAll(...refs);
    return unique.map((p, i) => snapOf(p, docs[i]));
  };
  const readQuery = async (q: Query, tx?: Transaction): Promise<Snap[]> => {
    const snap = tx ? await tx.get(q) : await queryGet(q as never);
    return snap.docs.map((d) => ({
      id: d.id,
      path: d.ref.path,
      ref: d.ref,
      exists: true,
      data: d.data() as Doc,
    }));
  };
  /** Every doc in a collection/query, paged by document id so a
      large category never loads in one unbounded read. */
  const readAll = async (
    make: () => Query, tx?: Transaction, group = false,
  ): Promise<Snap[]> => {
    const out: Snap[] = [];
    let cursor: string | null = null;
    for (;;) {
      let q = make().orderBy(FieldPath.documentId(), 'asc').limit(500);
      if (cursor !== null) q = q.where(FieldPath.documentId(), '>', cursor);
      const page = await readQuery(q, tx);
      out.push(...page);
      if (page.length < 500) return out;
      // Collection-group documentId order is by full path; a plain
      // collection's is by doc id. The cursor must match.
      const last = page[page.length - 1];
      cursor = group ? last.path : last.id;
    }
  };
  const col = (path: string): CollectionReference => {
    const parts = path.split('/');
    let ref: CollectionReference | DocumentReference = db.collection(parts[0]);
    for (let i = 1; i < parts.length; i++) {
      ref = i % 2 === 1
        ? (ref as CollectionReference).doc(parts[i])
        : (ref as DocumentReference).collection(parts[i]);
    }
    return ref as CollectionReference;
  };
  const whereEq = (path: string, field: string, value: unknown): Query =>
    col(path).where(field, '==', value) as Query;
  const groupEq = (name: string, field: string, value: unknown): Query =>
    db.collectionGroup(name).where(field, '==', value) as Query;

  const num = (v: unknown): number => Number(v ?? 0);
  const str = (v: unknown): string => (v === null || v === undefined ? '' : String(v));
  const optStr = (v: unknown): string | null => (v === null || v === undefined ? null : String(v));
  const canonical = (v: unknown): string => {
    if (v === null || typeof v !== 'object') return JSON.stringify(v) ?? 'null';
    if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
    const entries = Object.entries(v as Doc)
      .filter(([, x]) => x !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : 1));
    return `{${entries.map(([k, x]) => `${JSON.stringify(k)}:${canonical(x)}`).join(',')}}`;
  };
  const guard = (snap: Snap): Guard => ({
    path: snap.path,
    expect: snap.exists ? canonical(snap.data) : null,
  });
  const absentGuard = (path: string): Guard => ({ path, expect: null });

  /** Coalesce a batch's writes per path: set+set shallow-merges
      (planners emit full-doc sets carrying disjoint patches of the
      same snapshot), delete wins over an earlier set, a set after
      a delete resurrects. Counter deltas then apply on top. */
  const coalesce = (bundles: Bundle[]): Map<string, Write> => {
    const out = new Map<string, Write>();
    for (const b of bundles) {
      for (const w of b.writes) {
        const prev = out.get(w.path);
        if (prev?.kind === 'delete') {
          // Delete wins over any set of the same path in the batch:
          // cascade categories overlap (a favorite on a deleted
          // beach is planned by both sweeps), and a patch must
          // never resurrect a doc another bundle deletes.
        } else if (w.kind === 'patch' && prev?.kind === 'set') {
          out.set(w.path, { kind: 'set', path: w.path, data: { ...prev.data, ...w.patch } });
        } else if (w.kind === 'patch' && prev?.kind === 'patch') {
          out.set(w.path, { kind: 'patch', path: w.path, patch: { ...prev.patch, ...w.patch } });
        } else if (w.kind === 'set' && prev?.kind === 'patch') {
          out.set(w.path, { kind: 'set', path: w.path, data: { ...w.data, ...prev.patch } });
        } else if (w.kind === 'set' && prev?.kind === 'set') {
          out.set(w.path, { kind: 'set', path: w.path, data: { ...prev.data, ...w.data } });
        } else {
          out.set(w.path, w);
        }
      }
    }
    return out;
  };
  const batchDeltas = (bundles: Bundle[]): Map<string, Map<string, number>> => {
    const out = new Map<string, Map<string, number>>();
    for (const b of bundles) {
      for (const d of b.deltas ?? []) {
        const fields = out.get(d.path) ?? new Map<string, number>();
        fields.set(d.field, (fields.get(d.field) ?? 0) + d.delta);
        out.set(d.path, fields);
      }
    }
    return out;
  };

  /** Apply bundles in <=SAGA_BATCH-write transactions. Each batch
      re-reads its guard paths inside the transaction and verifies
      they still match what the planner saw (a mismatch replans the
      step); the job progress stamps in the same commit. Ambient:
      all bundles join the caller's tx, and an over-cap write set
      throws retryable before any write. */
  const applyBundles = async (
    what: string,
    bundles: Bundle[],
    jobPath: string | null,
    jobPatch: (batch: number, total: number) => Doc | null,
    now: number,
  ): Promise<void> => {
    const writesOf = (bs: Bundle[]): number =>
      coalesce(bs).size + batchDeltas(bs).size + (jobPath ? 1 : 0);
    if (ambientTx) {
      if (writesOf(bundles) > 500) {
        throw new StoreError('retryable', `${what} exceeds ambient tx write cap; retry uncomposed`);
      }
      const writes = coalesce(bundles);
      const deltas = batchDeltas(bundles);
      const readPaths = [...new Set([
        ...(jobPath ? [jobPath] : []),
        ...[...writes.values()].filter((w) => w.kind === 'patch').map((w) => w.path),
        ...[...deltas.keys()].filter((path) => writes.get(path)?.kind !== 'set'),
      ])];
      const snaps = readPaths.length ? await readDocs(readPaths, ambientTx) : [];
      const byPath = new Map(snaps.map((snap) => [snap.path, snap]));
      for (const [path, w] of writes) {
        if (w.kind === 'patch') {
          const snap = byPath.get(path);
          if (!snap?.exists) { writes.delete(path); continue; }
          writes.set(path, { kind: 'set', path, data: { ...snap.data, ...w.patch } });
        }
      }
      for (const [path, fields] of deltas) {
        const base = writes.get(path);
        if (base?.kind === 'delete') continue;
        const data: Doc = base?.kind === 'set' ? { ...base.data } : { ...(byPath.get(path)?.data ?? {}) };
        for (const [field, delta] of fields) data[field] = num(data[field]) + delta;
        writes.set(path, { kind: 'set', path, data });
      }
      for (const w of writes.values()) {
        if (w.kind === 'set') ambientTx.set(refAt(w.path), w.data);
        else if (w.kind === 'delete') ambientTx.delete(refAt(w.path));
      }
      if (jobPath) {
        const patch = jobPatch(1, 1);
        if (patch) {
          ambientTx.set(refAt(jobPath), { ...(byPath.get(jobPath)?.data ?? {}), ...patch, updatedAt: now });
        }
      }
      return;
    }
    const batches: Bundle[][] = [];
    let current: Bundle[] = [];
    for (const b of bundles) {
      if (writesOf([b]) > SAGA_BATCH) {
        throw new Error(`${what}: saga bundle exceeds step bound`);
      }
      if (current.length && writesOf([...current, b]) > SAGA_BATCH) {
        batches.push(current);
        current = [];
      }
      current.push(b);
    }
    if (current.length) batches.push(current);
    for (let i = 0; i < batches.length; i++) {
      const batch = batches[i];
      await runTx(what, async (tx) => {
        const guardMap = new Map<string, Guard>();
        for (const b of batch) for (const g of b.guards) guardMap.set(g.path, g);
        const writes = coalesce(batch);
        const deltas = batchDeltas(batch);
        const readPaths = [...new Set([
          ...guardMap.keys(),
          ...(jobPath ? [jobPath] : []),
          ...[...writes.values()].filter((w) => w.kind === 'patch').map((w) => w.path),
          ...[...deltas.keys()].filter((path) => writes.get(path)?.kind !== 'set'),
        ])];
        const snaps = readPaths.length ? await readDocs(readPaths, tx) : [];
        const byPath = new Map(snaps.map((snap) => [snap.path, snap]));
        for (const g of guardMap.values()) {
          if (g.expect === undefined) continue;
          const snap = byPath.get(g.path)!;
          const actual = snap.exists ? canonical(snap.data) : null;
          if (actual !== g.expect) throw new ReplanError(`${what}: guard ${g.path} moved`);
        }
        for (const [path, w] of writes) {
          if (w.kind === 'patch') {
            const snap = byPath.get(path);
            if (!snap?.exists) { writes.delete(path); continue; }
            writes.set(path, { kind: 'set', path, data: { ...snap.data, ...w.patch } });
          }
        }
        for (const [path, fields] of deltas) {
          const base = writes.get(path);
          if (base?.kind === 'delete') continue;
          const snap = byPath.get(path);
          if (!snap?.exists && base?.kind !== 'set') continue;
          const data: Doc = base?.kind === 'set' ? { ...base.data } : { ...snap!.data };
          for (const [field, delta] of fields) data[field] = num(data[field]) + delta;
          writes.set(path, { kind: 'set', path, data });
        }
        for (const w of writes.values()) {
          if (w.kind === 'set') tx.set(refAt(w.path), w.data);
          else if (w.kind === 'delete') tx.delete(refAt(w.path));
        }
        if (jobPath) {
          const patch = jobPatch(i + 1, batches.length);
          if (patch) {
            tx.set(refAt(jobPath), { ...(byPath.get(jobPath)?.data ?? {}), ...patch, updatedAt: now });
          }
        }
      });
    }
  };

  /** Run one saga step: plan bundles from current state, apply
      them, and replan when a guard moved under the plan. The step
      is done when a fresh plan finds nothing left to do, which is
      what makes every step idempotent and resumable. */
  const runStep = async (
    what: string,
    plan: () => Promise<Bundle[]>,
    jobPath: string | null,
    jobPatch: (batch: number, total: number) => Doc | null,
    now: number,
  ): Promise<void> => {
    for (let attempt = 0; ; attempt++) {
      const bundles = await plan();
      if (!bundles.length) return;
      try {
        await applyBundles(what, bundles, jobPath, jobPatch, now);
        // Ambient applied everything in the caller's tx; a replan
        // would re-read pre-write state and loop. Uncomposed, loop
        // until the plan is empty (bounded batches, crash resume).
        if (ambientTx) return;
      } catch (e) {
        if (e instanceof ReplanError && attempt < 8) continue;
        throw e;
      }
    }
  };


  // Ambient composition collects every phase's bundles and applies
  // them once at the end (planners read the pre-saga snapshot and
  // map ids themselves; final coalescing dedupes overlapping
  // deletes and drops counter deltas aimed at deleted docs). An
  // over-cap ambient saga throws before writing anything.
  interface AmbientPlan {
    bundles: Bundle[];
    jobPath: string | null;
    jobPatch: Doc | null;
  }
  const newAmbientPlan = (): AmbientPlan | null =>
    ambientTx ? { bundles: [], jobPath: null, jobPatch: null } : null;
  const step = async (
    ambient: AmbientPlan | null,
    what: string,
    plan: () => Promise<Bundle[]>,
    jobPath: string | null,
    jobPatch: (batch: number, total: number) => Doc | null,
    now: number,
    once = false,
  ): Promise<void> => {
    if (ambient) {
      ambient.bundles.push(...await plan());
      ambient.jobPath = jobPath;
      const patch = jobPatch(1, 1);
      if (patch) ambient.jobPatch = { ...(ambient.jobPatch ?? {}), ...patch };
      return;
    }
    if (once) {
      const bundles = await plan();
      if (bundles.length) await applyBundles(what, bundles, jobPath, jobPatch, now);
      return;
    }
    await runStep(what, plan, jobPath, jobPatch, now);
  };
  const finishAmbient = async (ambient: AmbientPlan | null, what: string, now: number): Promise<void> => {
    if (ambient) {
      await applyBundles(what, ambient.bundles, ambient.jobPath, () => ambient.jobPatch, now);
    }
  };

  // Graph loaders. Every category scan is paged by document id;
  // equality fields are the registry shapes (single-field indexes,
  // collection-group indexes in the rehearsal manifest).
  const subDocs = (parentPath: string, name: string): Promise<Snap[]> =>
    readAll(() => col(`${parentPath}/${name}`) as Query);
  const userSub = (userId: string, name: string): Promise<Snap[]> =>
    subDocs(`users/${userId}`, name);
  const beachSub = (beachId: string, name: string): Promise<Snap[]> =>
    subDocs(`beaches/${beachId}`, name);
  const topEq = (collection: string, field: string, value: unknown): Promise<Snap[]> =>
    readAll(() => whereEq(collection, field, value));
  const groupEqAll = (name: string, field: string, value: unknown): Promise<Snap[]> =>
    readAll(() => groupEq(name, field, value), undefined, true);
  const ownedBeaches = (userId: string): Promise<Snap[]> => topEq('beaches', 'owner_id', userId);

  const setBundle = (path: string, data: Doc, guards: Guard[] = []): Bundle => ({
    writes: [{ kind: 'set', path, data }],
    guards,
  });
  const deleteBundle = (snap: Snap, extra: Partial<Bundle> = {}): Bundle => ({
    writes: [{ kind: 'delete', path: snap.path }, ...(extra.writes ?? [])],
    guards: [guard(snap), ...(extra.guards ?? [])],
    deltas: extra.deltas,
  });
  /** Move a doc to a new path (subcollection owner change). A dest
      that already exists is a partial prior batch: delete the
      source only. Callers handle true collisions (dedupe rules)
      before planning a move. */
  const moveBundle = async (
    src: Snap,
    destPath: string,
    data: Doc,
    extra: Partial<Bundle> = {},
  ): Promise<Bundle> => {
    const dest = await readDoc(destPath);
    if (dest.exists) {
      return {
        writes: [{ kind: 'delete', path: src.path }, ...(extra.writes ?? [])],
        guards: [guard(src), guard(dest), ...(extra.guards ?? [])],
        deltas: extra.deltas,
      };
    }
    return {
      writes: [
        { kind: 'set', path: destPath, data },
        { kind: 'delete', path: src.path },
        ...(extra.writes ?? []),
      ],
      guards: [guard(src), absentGuard(destPath), ...(extra.guards ?? [])],
      deltas: extra.deltas,
    };
  };
  /** Patch fields on an existing doc (full-doc set from its
      snapshot, guarded so a concurrent change replans). */
  const patchBundle = (snap: Snap, patch: Doc, extra: Partial<Bundle> = {}): Bundle => ({
    writes: [{ kind: 'patch', path: snap.path, patch }, ...(extra.writes ?? [])],
    guards: [guard(snap), ...(extra.guards ?? [])],
    deltas: extra.deltas,
  });
  const beachIdOfSub = (path: string): string => path.split('/')[1];
  const userIdOfSub = (path: string): string => path.split('/')[1];


  // ----------------------------------------------------------------
  // Deletion cascade planners (§5.4). Each returns bundles for
  // everything that still references the target; applying them in
  // <=499 batches and replanning until empty is the drain. The
  // target doc deletes last, so a crash always leaves a tombstoned
  // target plus a job to resume from.
  // ----------------------------------------------------------------
  const stretchEligible = (d: Doc, neighbors: Doc): boolean =>
    Boolean(d.on_shore) && !neighbors.right && (Boolean(d.saved) || Boolean(neighbors.left));

  /** Star-counter patch as a bundle delta set on the beach doc. */
  const starDelta = (
    beach: Snap, userId: string, at: number, now: number, counted: boolean | undefined,
    totalStars: boolean,
  ): { writes: Write[]; guards: Guard[] } => {
    const { patch } = deps.starCounterPatch(beach.data, userId, at, now, -1, counted);
    if (!totalStars) delete patch.stars;
    return {
      writes: [{ kind: 'patch', path: beach.path, patch }],
      guards: [guard(beach)],
    };
  };

  const planBeachCascade = async (
    beach: Snap,
    opts: { now: number; stowUserId: string | null },
  ): Promise<Bundle[]> => {
    const beachId = beach.id;
    const bundles: Bundle[] = [];
    const beachGuard = guard(beach);
    const push = (b: Bundle): void => {
      b.guards.push(beachGuard);
      bundles.push(b);
    };

    // Neighbor denorms on other beaches (both directions, plus
    // drift where only one side names the link).
    const neighborIds = new Set<string>();
    const denorm = (beach.data.neighbors as Doc | undefined) ?? {};
    for (const side of ['left', 'right']) {
      if (denorm[side]) neighborIds.add(String(denorm[side]));
    }
    const [leftRefs, rightRefs] = await Promise.all([
      topEq('beaches', 'neighbors.left', beachId),
      topEq('beaches', 'neighbors.right', beachId),
    ]);
    for (const ref of [...leftRefs, ...rightRefs]) neighborIds.add(ref.id);
    neighborIds.delete(beachId);
    const neighborDocs = await readDocs([...neighborIds].map((id) => `beaches/${id}`));
    for (const nd of neighborDocs) {
      if (!nd.exists) continue;
      const n = { ...(((nd.data.neighbors as Doc | undefined) ?? {}) as Doc) };
      let changed = false;
      for (const side of ['left', 'right']) {
        if (n[side] === beachId) { n[side] = null; changed = true; }
      }
      if (changed) {
        push(patchBundle(nd, { neighbors: n, stretchEndEligible: stretchEligible(nd.data, n) }));
      }
    }
    // Neighbor link docs + slot sentinels, both ends.
    const [ownLinks, otherLinks, ownSlots] = await Promise.all([
      beachSub(beachId, 'neighbors'),
      groupEqAll('neighbors', 'neighborBeachId', beachId),
      topEq('neighborSlots', 'owner', beachId),
    ]);
    for (const link of [...ownLinks, ...otherLinks]) push(deleteBundle(link));
    for (const slot of ownSlots) push(deleteBundle(slot));
    for (const side of ['left', 'right']) {
      const slot = await readDoc(`neighborSlots/${beachId}_${side}`);
      if (slot.exists) push(deleteBundle(slot));
    }
    // Requests either end.
    const [reqFrom, reqTo] = await Promise.all([
      topEq('neighborRequests', 'fromBeach', beachId),
      topEq('neighborRequests', 'toBeach', beachId),
    ]);
    for (const req of [...reqFrom, ...reqTo]) push(deleteBundle(req));
    // Favorites/starFirst by beach; star counter decrements ride
    // along (the beach doc deletes last, so a home-flip restore
    // after a partial drain still sees a consistent counter).
    const [favs, firsts] = await Promise.all([
      groupEqAll('favorites', 'beachId', beachId),
      groupEqAll('starFirst', 'beachId', beachId),
    ]);
    const firstByUser = new Map(firsts.map((f) => [userIdOfSub(f.path), f]));
    for (const fav of favs) {
      const userId = userIdOfSub(fav.path);
      const first = firstByUser.get(userId);
      const counted = first ? Boolean(first.data.velocityCounted) : undefined;
      const at = first ? num(first.data.at) : num(fav.data.createdAt);
      push(deleteBundle(fav, starDelta(beach, userId, at, opts.now, counted, true)));
    }
    for (const first of firsts) push(deleteBundle(first));
    // SET NULL scrubs: notes, checkpoints, copied-from, merch lines.
    const [notes, ckFrom, ckFromLegacy, ckOrigin, copiedFrom, merchLines] = await Promise.all([
      topEq('notes', 'beachId', beachId),
      groupEqAll('checkpoints', 'fromBeachId', beachId),
      groupEqAll('checkpoints', 'fromBeach', beachId),
      groupEqAll('checkpoints', 'originBeachId', beachId),
      topEq('beaches', 'copied_from', beachId),
      groupEqAll('lines', 'beachId', beachId),
    ]);
    for (const note of notes) push(patchBundle(note, { beachId: null }));
    for (const ck of ckFrom) push(patchBundle(ck, { fromBeachId: null, fromBeach: null }));
    for (const ck of ckFromLegacy) push(patchBundle(ck, { fromBeachId: null, fromBeach: null }));
    for (const ck of ckOrigin) push(patchBundle(ck, { originBeachId: null }));
    for (const b of copiedFrom) {
      if (b.id !== beachId) push(patchBundle(b, { copied_from: null }));
    }
    for (const line of merchLines) push(patchBundle(line, { beachId: null }));
    for (const kind of ['auto', 'tide']) {
      const slot = await readDoc(`checkpointSlots/${beachId}_${kind}`);
      if (slot.exists) push(deleteBundle(slot));
    }
    // Inbox entries naming the beach cascade (PG FK), with the
    // recipient's unread counter adjusted in the same bundle.
    const inboxRefs = await groupEqAll('inbox', 'beachId', beachId);
    for (const entry of inboxRefs) {
      const recipient = userIdOfSub(entry.path);
      let unreadDelta = 0;
      if (entry.data.readAt === null || entry.data.readAt === undefined) {
        const actorId = optStr(entry.data.actorId);
        const blocked = actorId
          ? (await readDoc(`users/${recipient}/blocks/${actorId}`)).exists
          : false;
        if (!blocked) unreadDelta = -1;
      }
      push(deleteBundle(entry, unreadDelta
        ? { deltas: [{ path: `users/${recipient}`, field: 'unreadInboxCount', delta: unreadDelta }] }
        : {}));
    }
    // Pet stow (deleteMine only): bag doc + counter + pet delete in
    // one bundle, so a resume never stows twice. Admin/account
    // deletion cascades the pet away with the beach, as on PG.
    const pet = await readDoc(`beaches/${beachId}/pet/current`);
    if (opts.stowUserId && pet.exists) {
      const user = await readDoc(`users/${opts.stowUserId}`);
      if (!user.exists) throw new StoreError('conflict', 'beaches.deleteMine stow target account is missing');
      const bag = await userSub(opts.stowUserId, 'petBag');
      const maxBag = bag.reduce((m, d) => Math.max(m, num(d.data.legacyId ?? d.id)), 0);
      const next = Math.max(num(user.data.petBagNextId) || 1, maxBag + 1);
      push({
        writes: [
          {
            kind: 'set',
            path: `users/${opts.stowUserId}/petBag/${next}`,
            data: {
              legacyId: next,
              species: pet.data.species, name: pet.data.name ?? null,
              variant: pet.data.variant ?? null, appearance: pet.data.appearance ?? null,
              source: pet.data.source, fedCount: num(pet.data.fedCount),
              hungerMs: Math.max(0, opts.now - num(pet.data.lastFedAt)),
              createdAt: opts.now,
            },
          },
          { kind: 'patch', path: user.path, patch: { petBagNextId: next + 1 } },
          { kind: 'delete', path: pet.path },
        ],
        guards: [guard(pet), guard(user), absentGuard(`users/${opts.stowUserId}/petBag/${next}`)],
      });
    }
    // Every beach subcollection.
    for (const name of [
      'sand', 'lease', 'sections', 'pier', 'snack', 'pet', 'wildFeed',
      'petFeedLog', 'events', 'ratings', 'copies',
    ]) {
      for (const doc of await beachSub(beachId, name)) push(deleteBundle(doc));
    }
    // Code sentinel(s).
    const code = optStr(beach.data.code);
    if (code) {
      const sentinel = await readDoc(`beachCodes/${code}`);
      if (sentinel.exists && str(sentinel.data.owner) === beachId) push(deleteBundle(sentinel));
    }
    for (const sentinel of await topEq('beachCodes', 'owner', beachId)) {
      push(deleteBundle(sentinel));
    }
    // Owner beachCount, then the beach doc itself last.
    const ownerId = str(beach.data.owner_id);
    if (ownerId) {
      push({
        writes: [],
        guards: [],
        deltas: [{ path: `users/${ownerId}`, field: 'beachCount', delta: -1 }],
      });
    }
    push(deleteBundle(beach));
    return bundles;
  };


  const planUserCascade = async (user: Snap, now: number): Promise<Bundle[]> => {
    const userId = user.id;
    const bundles: Bundle[] = [];
    const userGuard = guard(user);
    const push = (b: Bundle): void => {
      b.guards.push(userGuard);
      bundles.push(b);
    };
    const beaches = await ownedBeaches(userId);
    const ownBeachIds = new Set(beaches.map((b) => b.id));
    for (const beach of beaches) {
      bundles.push(...await planBeachCascade(beach, { now, stowUserId: null }));
    }
    // User subcollections. Favorites/starFirst/inbox naming an owned
    // beach are the beach cascade's bundles (same docs, same counter
    // adjustments); planning them twice would double-count.
    const [favs, firsts] = await Promise.all([
      userSub(userId, 'favorites'),
      userSub(userId, 'starFirst'),
    ]);
    const firstByBeach = new Map(firsts.map((f) => [f.id, f]));
    for (const fav of favs) {
      if (ownBeachIds.has(fav.id)) continue;
      const beach = await readDoc(`beaches/${fav.id}`);
      if (!beach.exists) { push(deleteBundle(fav)); continue; }
      const first = firstByBeach.get(fav.id);
      const counted = first ? Boolean(first.data.velocityCounted) : undefined;
      const at = first ? num(first.data.at) : num(fav.data.createdAt);
      push(deleteBundle(fav, starDelta(beach, userId, at, now, counted, true)));
    }
    for (const first of firsts) {
      if (!ownBeachIds.has(first.id)) push(deleteBundle(first));
    }
    // Ratings on other beaches: counter recompute in the bundle.
    for (const rating of await groupEqAll('ratings', 'raterId', userId)) {
      const beachId = beachIdOfSub(rating.path);
      if (ownBeachIds.has(beachId)) continue;
      const beach = await readDoc(`beaches/${beachId}`);
      if (!beach.exists) { push(deleteBundle(rating)); continue; }
      const count = num(beach.data.rating_count);
      const avg = num(beach.data.rating_avg);
      const shells = num(rating.data.shells);
      const nextCount = Math.max(0, count - 1);
      const nextAvg = nextCount > 0 ? (avg * count - shells) / nextCount : 0;
      push(deleteBundle(rating, {
        writes: [{
          kind: 'patch', path: beach.path,
          patch: { rating_count: nextCount, rating_avg: nextAvg },
        }],
        guards: [guard(beach)],
      }));
    }
    for (const name of [
      'private', 'castleDesigns', 'inventory', 'pulls', 'pullState',
      'guideSteps', 'creditLedger', 'creditShopOrders', 'receipts',
      'petBag', 'pushClaims',
    ]) {
      for (const doc of await userSub(userId, name)) push(deleteBundle(doc));
    }
    for (const doc of await userSub(userId, 'blocks')) push(deleteBundle(doc));
    for (const doc of await groupEqAll('blocks', 'blockedId', userId)) push(deleteBundle(doc));
    const inbox = await userSub(userId, 'inbox');
    for (const entry of inbox) {
      const beachId = optStr(entry.data.beachId);
      if (beachId && ownBeachIds.has(beachId)) continue;
      push(deleteBundle(entry));
    }
    // Checkpoints + sand + slots.
    for (const ck of await userSub(userId, 'checkpoints')) {
      for (const sand of await subDocs(ck.path, 'sand')) push(deleteBundle(sand));
      const origin = optStr(ck.data.originBeachId ?? ck.data.fromBeachId ?? ck.data.fromBeach);
      const kind = str(ck.data.kind);
      if (origin && (kind === 'auto' || kind === 'tide')) {
        const slot = await readDoc(`checkpointSlots/${origin}_${kind}`);
        if (slot.exists && str(slot.data.owner) === ck.id) push(deleteBundle(slot));
      }
      push(deleteBundle(ck));
    }
    // Top-level cascade deletes.
    const sessions = await topEq('sessions', 'userId', userId);
    for (const session of sessions) {
      for (const sub of await topEq('itemSubmissionSessions', 'sessionHash', session.id)) {
        push(deleteBundle(sub));
      }
      push(deleteBundle(session));
    }
    for (const [collection, field] of [
      ['identities', 'userId'],
      ['accountLinkCodes', 'userId'],
      ['gifts', 'fromId'],
      ['gifts', 'toId'],
      ['tradeIns', 'userId'],
      ['purchases', 'userId'],
      ['pushSubscriptions', 'userId'],
    ] as const) {
      for (const doc of await topEq(collection, field, userId)) push(deleteBundle(doc));
    }
    for (const collection of ['webOrders', 'steamOrders'] as const) {
      for (const order of await topEq(collection, 'userId', userId)) {
        const sentinelCol = collection === 'webOrders' ? 'webOrderProviderIds' : 'steamTransIds';
        for (const sentinel of await topEq(sentinelCol, 'owner', order.id)) {
          push(deleteBundle(sentinel));
        }
        push(deleteBundle(order));
      }
    }
    // Notes to the user cascade (and their reports + inbox note
    // refs scrub); notes from the user survive with fromId null.
    const notesTo = await topEq('notes', 'toId', userId);
    for (const note of notesTo) {
      const legacyId = num(note.data.legacyId ?? note.id.split('_').pop());
      for (const report of await topEq('reports', 'noteId', legacyId)) {
        push(deleteBundle(report));
      }
      for (const entry of await groupEqAll('inbox', 'noteId', legacyId)) {
        if (userIdOfSub(entry.path) !== userId) push(patchBundle(entry, { noteId: null }));
      }
      push(deleteBundle(note));
    }
    for (const note of await topEq('notes', 'fromId', userId)) {
      if (str(note.data.toId) !== userId) push(patchBundle(note, { fromId: null }));
    }
    for (const report of await topEq('reports', 'reporterId', userId)) {
      push(patchBundle(report, { reporterId: null }));
    }
    // Referrals both ends + rank sentinels. Promo lifetime uses is
    // a counter on the code doc and deliberately never decrements.
    for (const ref of await topEq('referrals', 'inviteeId', userId)) {
      const rank = ref.data.rewardRank;
      if (rank !== null && rank !== undefined) {
        const slot = await readDoc(`referralRanks/${str(ref.data.inviterId)}_${rank}`);
        if (slot.exists && str(slot.data.owner) === userId) push(deleteBundle(slot));
      }
      push(deleteBundle(ref));
    }
    for (const ref of await topEq('referrals', 'inviterId', userId)) {
      const rank = ref.data.rewardRank;
      if (rank !== null && rank !== undefined) {
        const slot = await readDoc(`referralRanks/${userId}_${rank}`);
        if (slot.exists && str(slot.data.owner) === ref.id) push(deleteBundle(slot));
      }
      push(deleteBundle(ref));
    }
    for (const use of await topEq('promoUses', 'userId', userId)) {
      const claim = await readDoc(`promoUseClaims/${str(use.data.code)}_${userId}`);
      if (claim.exists) push(deleteBundle(claim));
      push(deleteBundle(use));
    }
    for (const royalty of await topEq('creatorRoyalties', 'creatorUserId', userId)) {
      const sp = optStr(royalty.data.storePurchaseId);
      if (sp) {
        const sentinel = await readDoc(`royaltyStorePurchases/${sp}`);
        if (sentinel.exists) push(deleteBundle(sentinel));
      }
      push(deleteBundle(royalty));
    }
    for (const sub of await topEq('itemSubmissions', 'submitterUserId', userId)) {
      for (const price of await subDocs(sub.path, 'priceHistory')) push(deleteBundle(price));
      const pid = optStr(sub.data.productId);
      if (pid) {
        const sentinel = await readDoc(`submissionProductIds/${pid}`);
        if (sentinel.exists && str(sentinel.data.owner) === sub.id) push(deleteBundle(sentinel));
      }
      push(deleteBundle(sub));
    }
    for (const vote of await groupEqAll('votes', 'userId', userId)) {
      const itemId = vote.path.split('/')[1];
      push(deleteBundle(vote, {
        deltas: [{ path: `items/${itemId}`, field: 'voteCount', delta: -1 }],
      }));
    }
    for (const comment of await groupEqAll('comments', 'userId', userId)) {
      push(deleteBundle(comment));
    }
    for (const copy of await groupEqAll('copies', 'copier', userId)) {
      if (!ownBeachIds.has(beachIdOfSub(copy.path))) push(deleteBundle(copy));
    }
    // Beach-attached rows the user placed on other beaches cascade;
    // pier/section denorms on those beaches are repaired in-bundle.
    for (const snack of await groupEqAll('snack', 'userId', userId)) {
      if (!ownBeachIds.has(beachIdOfSub(snack.path))) push(deleteBundle(snack));
    }
    for (const pier of await groupEqAll('pier', 'ownerId', userId)) {
      const beachId = beachIdOfSub(pier.path);
      if (ownBeachIds.has(beachId)) continue;
      const beach = await readDoc(`beaches/${beachId}`);
      push(deleteBundle(pier, beach.exists
        ? {
            writes: [{
              kind: 'patch', path: beach.path,
              patch: { pier_attached: false, pier_site: false },
            }],
            guards: [guard(beach)],
          }
        : {}));
    }
    const sectionsByBeach = new Map<string, Snap[]>();
    for (const section of await groupEqAll('sections', 'ownerId', userId)) {
      const beachId = beachIdOfSub(section.path);
      if (ownBeachIds.has(beachId)) continue;
      const list = sectionsByBeach.get(beachId) ?? [];
      list.push(section);
      sectionsByBeach.set(beachId, list);
    }
    for (const [beachId, sections] of sectionsByBeach) {
      const beach = await readDoc(`beaches/${beachId}`);
      const remaining = (await beachSub(beachId, 'sections'))
        .filter((doc) => !sections.some((s) => s.path === doc.path));
      const sectionItems = remaining
        .sort((x, y) => num(x.id) - num(y.id))
        .map((doc) => str(doc.data.itemId));
      const sectionsStr = sectionItems.length ? sectionItems.join(',') : null;
      push({
        writes: [
          ...sections.map((doc): Write => ({ kind: 'delete', path: doc.path })),
          ...(beach.exists
            ? [{
                kind: 'patch' as const, path: beach.path,
                patch: { sections: sectionsStr, sections_rev: num(beach.data.sections_rev) + 1 },
              }]
            : []),
        ],
        guards: [...sections.map(guard), ...(beach.exists ? [guard(beach)] : [])],
      });
    }
    // SET NULL scrubs.
    for (const [collection, field] of [
      ['giftCards', 'issuedBy'],
      ['giftCards', 'redeemedBy'],
      ['promoCodes', 'createdBy'],
      ['uniqueItems', 'ownerId'],
      ['creatorRoyalties', 'buyerUserId'],
      ['merchOrders', 'userId'],
    ] as const) {
      for (const doc of await topEq(collection, field, userId)) {
        push(patchBundle(doc, { [field]: null }));
      }
    }
    for (const pet of await groupEqAll('pet', 'lastFedBy', userId)) {
      if (!ownBeachIds.has(beachIdOfSub(pet.path))) push(patchBundle(pet, { lastFedBy: null }));
    }
    for (const log of await groupEqAll('petFeedLog', 'feederId', userId)) {
      if (!ownBeachIds.has(beachIdOfSub(log.path))) push(patchBundle(log, { feederId: null }));
    }
    // Inbox actor scrub: entries become visible to recipients who
    // had blocked the deleted user, so unread counters adjust.
    for (const entry of await groupEqAll('inbox', 'actorId', userId)) {
      const recipient = userIdOfSub(entry.path);
      if (recipient === userId) continue;
      const beachId = optStr(entry.data.beachId);
      if (beachId && ownBeachIds.has(beachId)) continue;
      let delta = 0;
      if (entry.data.readAt === null || entry.data.readAt === undefined) {
        const blocked = (await readDoc(`users/${recipient}/blocks/${userId}`)).exists;
        if (blocked) delta = 1;
      }
      push(patchBundle(entry, { actorId: null }, delta
        ? { deltas: [{ path: `users/${recipient}`, field: 'unreadInboxCount', delta }] }
        : {}));
    }
    // Neighbor-code sentinel, then the user doc last.
    const neighborCode = optStr(user.data.neighborCode);
    if (neighborCode) {
      const sentinel = await readDoc(`neighborCodes/${neighborCode}`);
      if (sentinel.exists && str(sentinel.data.owner ?? sentinel.data.userId) === userId) {
        push(deleteBundle(sentinel));
      }
    }
    for (const sentinel of await topEq('neighborCodes', 'owner', userId)) {
      push(deleteBundle(sentinel));
    }
    push(deleteBundle(user));
    return bundles;
  };


  // ----------------------------------------------------------------
  // Deletion commands: tombstone, drain, restore-on-live-failure.
  // ----------------------------------------------------------------
  interface DeletionJob {
    snap: Snap;
    state: string;
    detail: Doc;
    batches: number;
  }
  const readJob = async (path: string): Promise<DeletionJob | null> => {
    const snap = await readDoc(path);
    if (!snap.exists) return null;
    return {
      snap,
      state: str(snap.data.state),
      detail: (snap.data.detail as Doc | undefined) ?? {},
      batches: num(snap.data.batches),
    };
  };
  const jobDoc = (
    kind: 'user' | 'beach', targetId: string, state: string, stepName: string,
    detail: Doc, batches: number, now: number, createdAt: number,
    completedAt: number | null,
  ): Doc => ({
    id: `${kind}:${targetId}`, kind, targetId, state, step: stepName,
    detail, batches, createdAt, updatedAt: now, completedAt,
  });
  const hideBeach = (beach: Snap): Bundle => patchBundle(beach, {
    on_shore: false, publicEligible: false, stretchEndEligible: false,
    deletionState: 'tombstoned',
  });
  const restoreBeach = (beach: Snap, wasOnShore: boolean): Bundle => {
    const neighbors = ((beach.data.neighbors as Doc | undefined) ?? {}) as Doc;
    const patch: Doc = {
      on_shore: wasOnShore,
      publicEligible: wasOnShore && Boolean(beach.data.saved),
      deletionState: null,
    };
    patch.stretchEndEligible = stretchEligible({ ...beach.data, ...patch }, neighbors);
    return { writes: [{ kind: 'patch', path: beach.path, patch }], guards: [guard(beach)] };
  };

  const deleteAccount: Accounts['deleteAccount'] = async (ctx, a) => {
    if (!validId(a.userId)) return { result: { deleted: false }, effects: [] };
    const jobPath = `deletionJobs/user_${a.userId}`;
    const attempt = randomUUID();
    const ambient = newAmbientPlan();
    const user = await readDoc(`users/${a.userId}`);
    const job = await readJob(jobPath);
    if (!user.exists) {
      if (!job) return { result: { deleted: false }, effects: [] };
      if (job.state === 'done') return { result: { deleted: true }, effects: [] };
      // Orphan sweep: the user doc deletes last, so a missing user
      // with an unfinished job means the cascade finished (or a
      // concurrent writer left references); sweep from job detail.
      const ghost: Snap = {
        id: a.userId, path: `users/${a.userId}`, ref: refAt(`users/${a.userId}`),
        exists: true, data: { neighborCode: job.detail.neighborCode ?? null, deletionState: 'tombstoned' },
      };
      await step(ambient, 'accounts.deleteAccount.drain',
        () => planUserCascade(ghost, ctx.now), jobPath,
        (batch) => ({ state: 'draining', step: 'drain', batches: job.batches + batch }), ctx.now);
      await step(ambient, 'accounts.deleteAccount.finish', async () => [
        setBundle(jobPath, jobDoc('user', a.userId, 'done', 'done', job.detail,
          job.batches + 1, ctx.now, num(job.snap.data.createdAt) || ctx.now, ctx.now)),
      ], null, () => null, ctx.now, true);
      await finishAmbient(ambient, 'accounts.deleteAccount', ctx.now);
      return { result: { deleted: true }, effects: [] };
    }
    if (user.data.mergeState) return 'in-progress';
    const beaches = await ownedBeaches(a.userId);
    const priorShore = Array.isArray(job?.detail.shoreBeachIds)
      ? (job!.detail.shoreBeachIds as string[]) : [];
    const shoreBeachIds = [...new Set([
      ...(user.data.deletionState ? priorShore : []),
      ...beaches.filter((b) => b.data.on_shore).map((b) => b.id),
    ])];
    const detail: Doc = {
      shoreBeachIds, attempt, neighborCode: optStr(user.data.neighborCode),
    };
    const createdAt = job ? num(job.snap.data.createdAt) || ctx.now : ctx.now;
    const batches = job?.batches ?? 0;
    try {
      // Tombstone: job + fence + session generation + beach hide.
      // Public beaches hide first; any remainder hides in the next
      // step batches before the cascade drain starts.
      const sorted = [...beaches].sort((x, y) =>
        Number(Boolean(y.data.publicEligible)) - Number(Boolean(x.data.publicEligible)));
      await step(ambient, 'accounts.deleteAccount.tombstone', async () => [
        setBundle(jobPath, jobDoc('user', a.userId, 'tombstoned', 'tombstoned',
          detail, batches, ctx.now, createdAt, null)),
        patchBundle(user, {
          deletionState: 'tombstoned',
          sessionGeneration: num(user.data.sessionGeneration) + 1,
        }),
        ...sorted.slice(0, SAGA_BATCH - 2).map(hideBeach),
      ], null, () => null, ctx.now, true);
      await step(ambient, 'accounts.deleteAccount.hide', async () => {
        const current = await ownedBeaches(a.userId);
        return current
          .filter((b) => b.data.on_shore || b.data.publicEligible || !b.data.deletionState)
          .map(hideBeach);
      }, jobPath, () => ({ state: 'tombstoned', step: 'hide' }), ctx.now);
      await step(ambient, 'accounts.deleteAccount.drain', async () => {
        const current = await readDoc(`users/${a.userId}`);
        if (!current.exists) return [];
        return planUserCascade(current, ctx.now);
      }, jobPath,
      (batch) => ({ state: 'draining', step: 'drain', batches: batches + batch }), ctx.now);
      await step(ambient, 'accounts.deleteAccount.finish', async () => [
        setBundle(jobPath, jobDoc('user', a.userId, 'done', 'done', detail,
          batches + 1, ctx.now, createdAt, ctx.now)),
      ], null, () => null, ctx.now, true);
      await finishAmbient(ambient, 'accounts.deleteAccount', ctx.now);
    } catch (e) {
      if (!ambient) {
        // Live failure: attempt-guarded restore, as on PG. A
        // concurrent duplicate that re-tombstoned owns the outcome.
        await runTx('accounts.deleteAccount.restore', async (tx) => {
          const [currentUser, currentJob] = await readDocs([`users/${a.userId}`, jobPath], tx);
          if (!currentUser.exists || !currentUser.data.deletionState) return;
          const currentDetail = (currentJob.data.detail as Doc | undefined) ?? {};
          if (!currentJob.exists || currentJob.data.state === 'done'
            || currentDetail.attempt !== attempt) return;
          const shore = Array.isArray(currentDetail.shoreBeachIds)
            ? (currentDetail.shoreBeachIds as string[]) : [];
          const beachDocs = await readDocs(shore.map((id) => `beaches/${id}`), tx);
          tx.set(refAt(`users/${a.userId}`), { ...currentUser.data, deletionState: null });
          for (const beach of beachDocs) {
            if (!beach.exists) continue;
            const restored = restoreBeach(beach, true);
            for (const w of restored.writes) {
              if (w.kind === 'set') tx.set(refAt(w.path), w.data);
            }
          }
          tx.set(refAt(jobPath), {
            ...currentJob.data, state: 'failed-retryable', step: 'drain', updatedAt: ctx.now,
          });
        }).catch(() => { /* tombstone + job remain resumable */ });
      }
      throw e;
    }
    return { result: { deleted: true }, effects: [] };
  };

  const deleteBeachSaga = async (
    ctx: { now: number },
    beachId: string,
    mode: 'admin' | 'mine',
    stowUserId: string | null,
  ): Promise<'deleted' | 'home' | 'not-found'> => {
    if (!validId(beachId)) return mode === 'admin' ? 'not-found' : 'home';
    const jobPath = `deletionJobs/beach_${beachId}`;
    const attempt = randomUUID();
    const ambient = newAmbientPlan();
    const beach = await readDoc(`beaches/${beachId}`);
    const job = await readJob(jobPath);
    if (!beach.exists) {
      if (!job) return mode === 'admin' ? 'not-found' : 'home';
      if (job.state === 'done') return mode === 'admin' ? 'deleted' : 'home';
      const ghost: Snap = {
        id: beachId, path: `beaches/${beachId}`, ref: refAt(`beaches/${beachId}`),
        exists: true,
        data: {
          code: job.detail.code ?? null, owner_id: job.detail.ownerId ?? null,
          neighbors: {}, deletionState: 'tombstoned',
        },
      };
      const stow = job.detail.mode === 'mine' ? optStr(job.detail.stowUserId) : null;
      await step(ambient, 'admin.deleteBeach.drain',
        () => planBeachCascade(ghost, { now: ctx.now, stowUserId: stow }), jobPath,
        (batch) => ({ state: 'draining', step: 'drain', batches: job.batches + batch }), ctx.now);
      await step(ambient, 'admin.deleteBeach.finish', async () => [
        setBundle(jobPath, jobDoc('beach', beachId, 'done', 'done', job.detail,
          job.batches + 1, ctx.now, num(job.snap.data.createdAt) || ctx.now, ctx.now)),
      ], null, () => null, ctx.now, true);
      await finishAmbient(ambient, 'admin.deleteBeach', ctx.now);
      return 'deleted';
    }
    if (beach.data.home) {
      if (!beach.data.deletionState) return 'home';
      // Home flip after tombstone: restore, never report deleted.
      await step(ambient, 'admin.deleteBeach.restore', async () => {
        const bundles = [restoreBeach(beach, Boolean(job?.detail.wasOnShore))];
        if (job && job.state !== 'done') {
          bundles.push(setBundle(jobPath, {
            ...job.snap.data, state: 'failed-retryable', step: 'drain', updatedAt: ctx.now,
          }));
        }
        return bundles;
      }, null, () => null, ctx.now, true);
      await finishAmbient(ambient, 'admin.deleteBeach', ctx.now);
      return 'home';
    }
    const ownerId = str(beach.data.owner_id);
    if (ownerId && !job) {
      const owner = await readDoc(`users/${ownerId}`);
      if (owner.exists && owner.data.mergeState) {
        throw new StoreError('retryable', 'beach owner account merge is in progress; retry after it finishes');
      }
      if (owner.exists && owner.data.deletionState) {
        throw new StoreError('retryable', 'beach owner account deletion is in progress; retry after it finishes');
      }
    }
    const wasOnShore = beach.data.deletionState
      ? Boolean(job?.detail.wasOnShore ?? beach.data.on_shore)
      : Boolean(beach.data.on_shore);
    const priorMode = job ? str(job.detail.mode) : '';
    const effectiveStow = priorMode === 'mine'
      ? optStr(job!.detail.stowUserId)
      : priorMode === 'admin' ? null : stowUserId;
    const detail: Doc = {
      wasOnShore, attempt,
      mode: priorMode || mode,
      stowUserId: effectiveStow,
      code: optStr(beach.data.code), ownerId: ownerId || null,
    };
    const createdAt = job ? num(job.snap.data.createdAt) || ctx.now : ctx.now;
    const batches = job?.batches ?? 0;
    try {
      await step(ambient, 'admin.deleteBeach.tombstone', async () => [
        setBundle(jobPath, jobDoc('beach', beachId, 'tombstoned', 'tombstoned',
          detail, batches, ctx.now, createdAt, null)),
        hideBeach(beach),
      ], null, () => null, ctx.now, true);
      // Drain with a home re-check before every plan: a flip
      // mid-drain restores visibility and answers 'home'.
      let flipped = false;
      await step(ambient, 'admin.deleteBeach.drain', async () => {
        const current = await readDoc(`beaches/${beachId}`);
        if (!current.exists) return [];
        if (current.data.home) { flipped = true; return []; }
        return planBeachCascade(current, { now: ctx.now, stowUserId: effectiveStow });
      }, jobPath,
      (batch) => ({ state: 'draining', step: 'drain', batches: batches + batch }), ctx.now);
      if (flipped && !ambient) {
        const current = await readDoc(`beaches/${beachId}`);
        const currentJob = await readJob(jobPath);
        if (current.exists && current.data.deletionState
          && currentJob?.detail.attempt === attempt) {
          await applyBundles('admin.deleteBeach.restore', [
            restoreBeach(current, wasOnShore),
            setBundle(jobPath, {
              ...currentJob.snap.data, state: 'failed-retryable', step: 'drain', updatedAt: ctx.now,
            }),
          ], null, () => null, ctx.now);
        }
        return 'home';
      }
      await step(ambient, 'admin.deleteBeach.finish', async () => [
        setBundle(jobPath, jobDoc('beach', beachId, 'done', 'done', detail,
          batches + 1, ctx.now, createdAt, ctx.now)),
      ], null, () => null, ctx.now, true);
      await finishAmbient(ambient, 'admin.deleteBeach', ctx.now);
    } catch (e) {
      if (!ambient) {
        await runTx('admin.deleteBeach.restore', async (tx) => {
          const [current, currentJob] = await readDocs([`beaches/${beachId}`, jobPath], tx);
          if (!current.exists || !current.data.deletionState) return;
          const currentDetail = (currentJob.data.detail as Doc | undefined) ?? {};
          if (!currentJob.exists || currentJob.data.state === 'done'
            || currentDetail.attempt !== attempt) return;
          const restored = restoreBeach(current, Boolean(currentDetail.wasOnShore));
          for (const w of restored.writes) {
            if (w.kind === 'set') tx.set(refAt(w.path), w.data);
          }
          tx.set(refAt(jobPath), {
            ...currentJob.data, state: 'failed-retryable', step: 'drain', updatedAt: ctx.now,
          });
        }).catch(() => { /* tombstone + job remain resumable */ });
      }
      throw e;
    }
    return 'deleted';
  };


  // ----------------------------------------------------------------
  // Account merge (§5.1): preview parity with pgMerge.ts, then the
  // freeze + step machine. Ambient composition throws retryable:
  // the steps re-scan state between phases, so they cannot join a
  // caller's transaction (the named saga leak, store.ts).
  // ----------------------------------------------------------------
  interface MergeInternal {
    preview: MergePreview;
    homeBeachId: string | null;
    homeBeachCode: string | null;
    newHomeBeachId: string | null;
    survivorBeachIds: string[];
    absorbedBeachIds: string[];
    referralReranks: { inviteeId: string; newRank: number }[];
    takeName: boolean;
    takeEmail: boolean;
    moveDigState: boolean;
    absorbedName: string;
    absorbedNameChosen: boolean;
    absorbedEmail: string | null;
    survivorName: string;
    inboxSeqAfter: number;
    absorbedNeighborCode: string | null;
  }
  const uuidFromHash = (hash: string): string => {
    const h = hash.replace(/-/g, '').padEnd(32, '0').slice(0, 32);
    return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
  };
  const invKey = (d: Doc): string => [
    str(d.itemId), str(d.source), d.expiresAt ?? '', d.purchaseId ?? '',
    d.unitCents ?? '', d.royaltyRef ?? '',
  ].join('|');

  const computeMerge = async (
    survivorId: string, absorbedId: string, beachCap: number, now: number,
    newHomeBeachId: string | null,
  ): Promise<MergeInternal> => {
    const [survivor, absorbed] = await readDocs([`users/${survivorId}`, `users/${absorbedId}`]);
    if (!survivor.exists || !absorbed.exists) throw new Error('account not found');
    const [survivorBeaches, absorbedBeaches] = await Promise.all([
      ownedBeaches(survivorId), ownedBeaches(absorbedId),
    ]);
    const homeBeach = absorbedBeaches.find((b) => b.data.home) ?? null;
    const mapBeach = (id: string): string =>
      homeBeach && newHomeBeachId && id === homeBeach.id ? newHomeBeachId : id;
    const survivorBeachIds = survivorBeaches.map((b) => b.id);
    const absorbedBeachIds = absorbedBeaches.map((b) => mapBeach(b.id));
    const [survivorInv, absorbedInv] = await Promise.all([
      userSub(survivorId, 'inventory'), userSub(absorbedId, 'inventory'),
    ]);
    const beachItems = [...survivorInv, ...absorbedInv]
      .filter((lot) => str(lot.data.itemId) === 'beach'
        && (lot.data.expiresAt === null || lot.data.expiresAt === undefined
          || num(lot.data.expiresAt) > now))
      .reduce((sum, lot) => sum + num(lot.data.quantity), 0);
    const allowanceAfter = Math.min(beachCap, 1 + beachItems);
    const beachesMoved = absorbedBeaches.length;
    const overAllowance = survivorBeaches.length + beachesMoved > allowanceAfter;
    const survivorInvKeys = new Set(survivorInv.map((lot) => invKey(lot.data)));
    let rowsMerged = 0;
    let rowsMoved = 0;
    let quantitySummed = 0;
    const absorbedGroups = new Map<string, Snap[]>();
    for (const lot of absorbedInv) {
      const group = absorbedGroups.get(invKey(lot.data)) ?? [];
      group.push(lot);
      absorbedGroups.set(invKey(lot.data), group);
    }
    for (const [key, group] of absorbedGroups) {
      if (survivorInvKeys.has(key)) {
        rowsMerged += group.length;
        quantitySummed += group.reduce((sum, lot) => sum + num(lot.data.quantity), 0);
      } else {
        rowsMoved += group.length;
      }
    }
    const [absorbedPurchases, survivorPurchases] = await Promise.all([
      topEq('purchases', 'userId', absorbedId),
      topEq('purchases', 'userId', survivorId),
    ]);
    const survivorPurchaseKeys = new Set(survivorPurchases.map(
      (doc) => `${str(doc.data.store)}|${str(doc.data.transactionId)}`,
    ));
    const purchaseCollision = absorbedPurchases.find(
      (doc) => survivorPurchaseKeys.has(`${str(doc.data.store)}|${str(doc.data.transactionId)}`),
    );
    const [absorbedShop, survivorShop, absorbedReceipts, survivorReceipts] = await Promise.all([
      userSub(absorbedId, 'creditShopOrders'), userSub(survivorId, 'creditShopOrders'),
      userSub(absorbedId, 'receipts'), userSub(survivorId, 'receipts'),
    ]);
    const survivorShopIds = new Set(survivorShop.map((d) => d.id));
    const survivorReceiptIds = new Set(survivorReceipts.map((d) => d.id));
    const shopCollisions = absorbedShop.filter((d) => survivorShopIds.has(d.id)).length
      + absorbedReceipts.filter((d) => survivorReceiptIds.has(d.id)).length;
    const blocks: string[] = [];
    if (purchaseCollision) {
      blocks.push(
        `both accounts hold store transaction ${str(purchaseCollision.data.transactionId)}; that purchase cannot belong to two accounts`,
      );
    }
    if (shopCollisions) {
      blocks.push('both accounts hold the same credit-shop order id; that order cannot belong to two accounts');
    }
    const dedupe3 = async (
      load: (userId: string) => Promise<{ beachId: string }[]>,
      ratings: boolean,
    ): Promise<{ moved: number; deduped: number; discarded: number }> => {
      const [absorbedRows, survivorRows] = await Promise.all([load(absorbedId), load(survivorId)]);
      const survivorSet = new Set(survivorRows.map((r) => r.beachId));
      let moved = 0;
      let dup = 0;
      let discarded = 0;
      for (const row of absorbedRows) {
        const beach = mapBeach(row.beachId);
        if (!ratings && beach === survivorId) discarded++;
        else if (survivorSet.has(beach)) dup++;
        else moved++;
      }
      return ratings
        ? { moved, deduped: 0, discarded: dup }
        : { moved, deduped: dup, discarded };
    };
    const favorites = await dedupe3(
      async (userId) => (await userSub(userId, 'favorites')).map((d) => ({ beachId: d.id })), false,
    );
    const stars = await dedupe3(
      async (userId) => (await userSub(userId, 'starFirst')).map((d) => ({ beachId: d.id })), false,
    );
    const ratings = await dedupe3(
      async (userId) => (await groupEqAll('ratings', 'raterId', userId))
        .map((d) => ({ beachId: beachIdOfSub(d.path) })), true,
    );
    const unionIds = new Set([...survivorBeachIds, ...absorbedBeaches.map((b) => b.id)]);
    const absorbedIds = new Set(absorbedBeaches.map((b) => b.id));
    let linksRetired = 0;
    for (const beach of [...survivorBeaches, ...absorbedBeaches]) {
      const neighbors = ((beach.data.neighbors as Doc | undefined) ?? {}) as Doc;
      for (const side of ['left', 'right']) {
        const other = optStr(neighbors[side]);
        if (other && unionIds.has(other)
          && (absorbedIds.has(beach.id) || absorbedIds.has(other))) linksRetired++;
      }
    }
    const [reqFrom, reqTo] = await Promise.all([
      Promise.all(absorbedBeaches.map((b) => topEq('neighborRequests', 'fromBeach', b.id))),
      Promise.all(absorbedBeaches.map((b) => topEq('neighborRequests', 'toBeach', b.id))),
    ]);
    const requests = [...reqFrom.flat(), ...reqTo.flat()];
    const seenRequests = new Set<string>();
    let requestsRetired = 0;
    for (const req of requests) {
      if (seenRequests.has(req.path)) continue;
      seenRequests.add(req.path);
      const from = str(req.data.fromBeach);
      const to = str(req.data.toBeach);
      if (unionIds.has(from) && unionIds.has(to)
        && (absorbedIds.has(from) || absorbedIds.has(to))) requestsRetired++;
    }
    const [absorbedBlocksOut, absorbedBlocksIn, survivorBlocksOut, survivorBlocksIn] =
      await Promise.all([
        userSub(absorbedId, 'blocks'), groupEqAll('blocks', 'blockedId', absorbedId),
        userSub(survivorId, 'blocks'), groupEqAll('blocks', 'blockedId', survivorId),
      ]);
    const survivorOut = new Set(survivorBlocksOut.map((d) => d.id));
    const survivorIn = new Set(survivorBlocksIn.map((d) => userIdOfSub(d.path)));
    let blocksMoved = 0;
    for (const doc of absorbedBlocksOut) {
      if (doc.id !== survivorId && !survivorOut.has(doc.id)) blocksMoved++;
    }
    for (const doc of absorbedBlocksIn) {
      const blocker = userIdOfSub(doc.path);
      if (blocker !== survivorId && !survivorIn.has(blocker)) blocksMoved++;
    }
    const [absorbedInvitee, absorbedInviter, survivorInvitee, survivorInviter] =
      await Promise.all([
        topEq('referrals', 'inviteeId', absorbedId),
        topEq('referrals', 'inviterId', absorbedId),
        topEq('referrals', 'inviteeId', survivorId),
        topEq('referrals', 'inviterId', survivorId),
      ]);
    const survivorMaxRank = survivorInviter
      .filter((r) => r.id !== absorbedId)
      .reduce((m, r) => Math.max(m, num(r.data.rewardRank)), 0);
    const referralReranks: { inviteeId: string; newRank: number }[] = [];
    {
      let next = survivorMaxRank;
      const ranked = absorbedInviter
        .filter((r) => r.id !== survivorId && r.data.rewardRank !== null && r.data.rewardRank !== undefined)
        .sort((x, y) => num(x.data.rewardRank) - num(y.data.rewardRank));
      for (const row of ranked) referralReranks.push({ inviteeId: row.id, newRank: ++next });
    }
    let referralsMoved = 0;
    let referralsDropped = 0;
    for (const row of absorbedInvitee) {
      if (str(row.data.inviterId) === survivorId || survivorInvitee.length) referralsDropped++;
      else referralsMoved++;
    }
    for (const row of absorbedInviter) {
      if (row.id === survivorId) referralsDropped++;
      else referralsMoved++;
    }
    const [absorbedInbox, survivorInbox] = await Promise.all([
      userSub(absorbedId, 'inbox'), userSub(survivorId, 'inbox'),
    ]);
    const survivorFoldKeys = new Set(survivorInbox
      .filter((d) => d.data.day && d.data.beachId)
      .map((d) => `${str(d.data.kind)}|${str(d.data.beachId)}|${str(d.data.day)}`));
    let inboxMoved = 0;
    let inboxFolded = 0;
    for (const entry of absorbedInbox) {
      const beachId = optStr(entry.data.beachId);
      if (entry.data.day && beachId
        && survivorFoldKeys.has(`${str(entry.data.kind)}|${mapBeach(beachId)}|${str(entry.data.day)}`)) {
        inboxFolded++;
      } else {
        inboxMoved++;
      }
    }
    const [absorbedGuide, survivorGuide, absorbedVotes, survivorVotes,
      absorbedPullState, survivorPullState] = await Promise.all([
      userSub(absorbedId, 'guideSteps'), userSub(survivorId, 'guideSteps'),
      groupEqAll('votes', 'userId', absorbedId), groupEqAll('votes', 'userId', survivorId),
      userSub(absorbedId, 'pullState'), userSub(survivorId, 'pullState'),
    ]);
    const survivorSteps = new Set(survivorGuide.map((d) => d.id));
    const survivorVoteItems = new Set(survivorVotes.map((d) => d.path.split('/')[1]));
    const survivorPools = new Set(survivorPullState.map((d) => d.id));
    const guideDeduped = absorbedGuide.filter((d) => survivorSteps.has(d.id)).length;
    const votesDeduped = absorbedVotes
      .filter((d) => survivorVoteItems.has(d.path.split('/')[1])).length;
    const pullStateDiscarded = absorbedPullState
      .filter((d) => survivorPools.has(d.id)).length;
    const [survivorDig, absorbedDig] = await Promise.all([
      readDoc(`users/${survivorId}/private/digState`),
      readDoc(`users/${absorbedId}/private/digState`),
    ]);
    const checkpoints = (await userSub(absorbedId, 'checkpoints')).length;
    const submissions = (await topEq('itemSubmissions', 'submitterUserId', absorbedId)).length;
    const sessionsInvalidated = (await topEq('sessions', 'userId', absorbedId)).length;
    const countTop = async (collection: string, field: string): Promise<number> =>
      (await topEq(collection, field, absorbedId)).length;
    const beachEvents = (await Promise.all(
      absorbedBeaches.map((b) => beachSub(b.id, 'events')),
    )).reduce((sum, docs) => sum + docs.length, 0);
    const other = {
      gifts: await countTop('gifts', 'fromId') + await countTop('gifts', 'toId')
        - (await topEq('gifts', 'fromId', absorbedId))
          .filter((d) => str(d.data.toId) === absorbedId).length,
      guideSteps: absorbedGuide.length - guideDeduped,
      itemVotes: absorbedVotes.length - votesDeduped,
      itemComments: (await groupEqAll('comments', 'userId', absorbedId)).length,
      pulls: (await userSub(absorbedId, 'pulls')).length,
      pullState: absorbedPullState.length - pullStateDiscarded,
      notesTo: await countTop('notes', 'toId'),
      blocks: blocksMoved,
      webOrders: await countTop('webOrders', 'userId'),
      steamOrders: await countTop('steamOrders', 'userId'),
      tradeIns: await countTop('tradeIns', 'userId'),
      promoUses: await countTop('promoUses', 'userId'),
      creditShopOrders: absorbedShop.length,
      creditLedger: (await userSub(absorbedId, 'creditLedger')).length,
      beachEvents,
      beachCopies: (await groupEqAll('copies', 'copier', absorbedId)).length,
      giftCards: await countTop('giftCards', 'issuedBy') + await countTop('giftCards', 'redeemedBy'),
      promoCodes: await countTop('promoCodes', 'createdBy'),
      uniqueItems: await countTop('uniqueItems', 'ownerId'),
      royalties: await countTop('creatorRoyalties', 'creatorUserId')
        + await countTop('creatorRoyalties', 'buyerUserId'),
      baggedPets: (await userSub(absorbedId, 'petBag')).length,
    };
    const absorbedCredit = num(absorbed.data.creditCents);
    const absorbedDebt = num(absorbed.data.debtCents);
    const empty =
      beachesMoved === 1 && homeBeach !== null && !homeBeach.data.saved
      && rowsMerged === 0 && rowsMoved === 0 && absorbedPurchases.length === 0
      && checkpoints === 0
      && favorites.moved === 0 && favorites.deduped === 0 && favorites.discarded === 0
      && stars.moved === 0 && stars.deduped === 0 && stars.discarded === 0
      && ratings.moved === 0 && ratings.discarded === 0
      && linksRetired === 0 && requestsRetired === 0
      && referralsMoved === 0 && referralsDropped === 0
      && submissions === 0 && inboxMoved === 0 && inboxFolded === 0
      && absorbedCredit === 0 && absorbedDebt === 0
      && Object.values(other).every((n) => n === 0)
      && guideDeduped === 0 && votesDeduped === 0 && pullStateDiscarded === 0
      && !absorbedDig.exists;
    const survivorName = str(survivor.data.name);
    const absorbedName = str(absorbed.data.name);
    const notes: string[] = [];
    notes.push(
      `${beachesMoved} beach${beachesMoved === 1 ? '' : 'es'} move to ${survivorName || 'the kept account'}${homeBeach ? '; its home beach becomes a regular beach (your home stays home)' : ''}.`,
    );
    if (rowsMerged || rowsMoved) notes.push(`${rowsMerged + rowsMoved} bag rows move (${rowsMerged} folded into matching rows, ${quantitySummed} items summed).`);
    if (absorbedCredit) notes.push(`${absorbedCredit} cents of beech-buck credit move over.`);
    if (absorbedDebt) notes.push(`${absorbedDebt} cents of creator-credit debt move over.`);
    if (absorbedPurchases.length) notes.push(`${absorbedPurchases.length} purchase${absorbedPurchases.length === 1 ? '' : 's'} move over.`);
    if (checkpoints) notes.push(`${checkpoints} checkpoint${checkpoints === 1 ? '' : 's'} move over.`);
    if (favorites.moved || favorites.deduped || favorites.discarded) {
      notes.push(`${favorites.moved} favorite${favorites.moved === 1 ? '' : 's'} move (${favorites.deduped} already favorited, ${favorites.discarded} dropped: your own home beach).`);
    }
    if (stars.moved || stars.deduped || stars.discarded) {
      notes.push(`${stars.moved} stars move (${stars.deduped} already starred, ${stars.discarded} dropped: your own home beach).`);
    }
    if (ratings.moved || ratings.discarded) notes.push(`${ratings.moved} ratings move (${ratings.discarded} dropped: you had already rated that beach).`);
    if (linksRetired || requestsRetired) notes.push(`${linksRetired} neighbor link${linksRetired === 1 ? '' : 's'} and ${requestsRetired} request${requestsRetired === 1 ? '' : 's'} between your two accounts retire (you can't be your own neighbor).`);
    if (referralsMoved || referralsDropped || referralReranks.length) {
      notes.push(`${referralsMoved} invite referral${referralsMoved === 1 ? '' : 's'} move (${referralsDropped} dropped: they named your other account; ${referralReranks.length} re-ranked under your kept account).`);
    }
    if (submissions) notes.push(`${submissions} item submission${submissions === 1 ? '' : 's'} move over, with their sales and royalties.`);
    if (inboxMoved || inboxFolded) notes.push(`${inboxMoved} inbox rows move (${inboxFolded} folded into matching rows).`);
    if (other.gifts) notes.push(`${other.gifts} gift record${other.gifts === 1 ? '' : 's'} move over.`);
    if (other.uniqueItems) notes.push(`${other.uniqueItems} unique item${other.uniqueItems === 1 ? '' : 's'} move over.`);
    if (other.baggedPets) notes.push(`${other.baggedPets} pet${other.baggedPets === 1 ? '' : 's'} in the bag move${other.baggedPets === 1 ? 's' : ''} over.`);
    if (other.guideSteps || other.itemVotes || other.itemComments) {
      notes.push(`${other.guideSteps} guide steps, ${other.itemVotes} item votes and ${other.itemComments} comments move over.`);
    }
    if (other.pulls || other.pullState) notes.push(`claw history moves over (${other.pulls} draws).`);
    if (sessionsInvalidated) notes.push(`${sessionsInvalidated} sign-in session${sessionsInvalidated === 1 ? '' : 's'} on the absorbed account stop working; sign in with it again and you land on the kept account.`);
    if (overAllowance) {
      notes.push(
        `after the merge you hold ${survivorBeaches.length + beachesMoved} beaches against an allowance of ${allowanceAfter}; nothing is deleted, but you can't make a new beach until you're back under it.`,
      );
    }
    if (survivorName === '' && absorbedName !== '') notes.push(`your kept account takes the name ${absorbedName} (it had none).`);
    if (survivor.data.email == null && absorbed.data.email != null) {
      notes.push(`your kept account takes the email ${str(absorbed.data.email)} (it had none).`);
    }
    notes.push(`the absorbed account's neighbor code ${str(absorbed.data.neighborCode)} retires; its beaches keep their share codes.`);
    if (empty) notes.push('nothing else to move: this is the empty-account link.');
    const preview: MergePreview = {
      survivor: { id: survivorId, name: survivorName },
      absorbed: { id: absorbedId, name: absorbedName },
      empty,
      blocks,
      beaches: {
        moved: beachesMoved, survivorHas: survivorBeaches.length,
        allowanceAfter, overAllowance,
      },
      inventory: { rowsMerged, rowsMoved, quantitySummed },
      creditCents: absorbedCredit,
      debtCents: absorbedDebt,
      purchases: absorbedPurchases.length,
      checkpoints,
      favorites,
      stars,
      ratings,
      neighbors: { linksRetired, requestsRetired },
      referrals: {
        moved: referralsMoved, dropped: referralsDropped, reranked: referralReranks.length,
      },
      submissions,
      inbox: { moved: inboxMoved, folded: inboxFolded },
      sessionsInvalidated,
      notes,
    };
    return {
      preview,
      homeBeachId: homeBeach?.id ?? null,
      homeBeachCode: homeBeach ? optStr(homeBeach.data.code) : null,
      newHomeBeachId: homeBeach ? newHomeBeachId : null,
      survivorBeachIds,
      absorbedBeachIds,
      referralReranks,
      takeName: (survivorName === '' && absorbedName !== '')
        || (!survivor.data.nameChosen && Boolean(absorbed.data.nameChosen) && absorbedName !== ''),
      takeEmail: survivor.data.email == null && absorbed.data.email != null,
      moveDigState: absorbedDig.exists && !survivorDig.exists,
      absorbedName,
      absorbedNameChosen: Boolean(absorbed.data.nameChosen),
      absorbedEmail: optStr(absorbed.data.email),
      survivorName,
      inboxSeqAfter: Math.max(
        num(survivor.data.inboxSeq), num(absorbed.data.inboxSeq),
        ...absorbedInbox.map((d) => num(d.data.seq)),
        ...survivorInbox.map((d) => num(d.data.seq)),
      ),
      absorbedNeighborCode: optStr(absorbed.data.neighborCode),
    };
  };

  const planMerge: Accounts['planMerge'] = async (ctx, a) => {
    if (a.survivorId === a.absorbedId) {
      const who = await readDoc(`users/${a.survivorId}`);
      if (!who.exists) throw new Error('account not found');
      const block = 'cannot merge an account into itself';
      return {
        survivor: { id: a.survivorId, name: str(who.data.name) },
        absorbed: { id: a.absorbedId, name: str(who.data.name) },
        empty: false,
        blocks: [block],
        beaches: { moved: 0, survivorHas: 0, allowanceAfter: 0, overAllowance: false },
        inventory: { rowsMerged: 0, rowsMoved: 0, quantitySummed: 0 },
        creditCents: 0, debtCents: 0, purchases: 0, checkpoints: 0,
        favorites: { moved: 0, deduped: 0, discarded: 0 },
        stars: { moved: 0, deduped: 0, discarded: 0 },
        ratings: { moved: 0, discarded: 0 },
        neighbors: { linksRetired: 0, requestsRetired: 0 },
        referrals: { moved: 0, dropped: 0, reranked: 0 },
        submissions: 0,
        inbox: { moved: 0, folded: 0 },
        sessionsInvalidated: 0,
        notes: [block],
      };
    }
    const internal = await computeMerge(
      a.survivorId, a.absorbedId, a.beachCap, ctx.now,
      uuidFromHash(sha256(`merge-preview:${a.survivorId}:${a.absorbedId}`)),
    );
    return internal.preview;
  };


  interface MergeCtx {
    survivorId: string;
    absorbedId: string;
    linkCodeHash: string;
    now: number;
    internal: MergeInternal;
    mapBeach: (id: string) => string;
  }

  const planHomeBeachReid = async (m: MergeCtx): Promise<Bundle[]> => {
    const { internal } = m;
    if (!internal.homeBeachId || !internal.newHomeBeachId) return [];
    const oldId = internal.homeBeachId;
    const newId = internal.newHomeBeachId;
    const old = await readDoc(`beaches/${oldId}`);
    if (!old.exists) return [];
    const bundles: Bundle[] = [];
    const newBeach = await readDoc(`beaches/${newId}`);
    if (!newBeach.exists) {
      bundles.push(setBundle(`beaches/${newId}`, {
        ...old.data,
        id: newId,
        owner_id: m.survivorId,
        home: false,
        name: internal.survivorName,
        deletionState: null,
      }, [guard(old), absentGuard(`beaches/${newId}`)]));
    }
    // Subcollections copy to the new id; owner fields that named the
    // absorbed account move to the survivor in the same bundle.
    for (const name of [
      'sand', 'lease', 'sections', 'pier', 'snack', 'pet', 'wildFeed',
      'petFeedLog', 'events', 'ratings', 'copies', 'neighbors',
    ]) {
      for (const doc of await beachSub(oldId, name)) {
        const data: Doc = { ...doc.data };
        if (data.ownerId === m.absorbedId) data.ownerId = m.survivorId;
        if (data.userId === m.absorbedId) data.userId = m.survivorId;
        if (name === 'neighbors' && data.beachId === oldId) data.beachId = newId;
        bundles.push(await moveBundle(doc, `beaches/${newId}/${name}/${doc.id}`, data));
      }
    }
    // Code sentinel always resolves: it flips to the new beach only
    // in a batch where the copy already exists or is created.
    if (internal.homeBeachCode) {
      const sentinel = await readDoc(`beachCodes/${internal.homeBeachCode}`);
      if (sentinel.exists && str(sentinel.data.owner ?? sentinel.data.beachId) === oldId) {
        bundles.push(patchBundle(sentinel, { owner: newId, beachId: newId }));
      }
    }
    // References to the old id.
    for (const beach of await topEq('beaches', 'copied_from', oldId)) {
      if (beach.id !== oldId && beach.id !== newId) {
        bundles.push(patchBundle(beach, { copied_from: newId }));
      }
    }
    for (const field of ['neighbors.left', 'neighbors.right'] as const) {
      const side = field.split('.')[1];
      for (const beach of await topEq('beaches', field, oldId)) {
        if (beach.id === oldId) continue;
        const neighbors = { ...(((beach.data.neighbors as Doc | undefined) ?? {}) as Doc), [side]: newId };
        bundles.push(patchBundle(beach, {
          neighbors, stretchEndEligible: stretchEligible(beach.data, neighbors),
        }));
      }
    }
    for (const link of await groupEqAll('neighbors', 'neighborBeachId', oldId)) {
      if (beachIdOfSub(link.path) === oldId) continue;
      bundles.push(patchBundle(link, { neighborBeachId: newId }));
    }
    for (const slot of await topEq('neighborSlots', 'owner', oldId)) {
      bundles.push(patchBundle(slot, { owner: newId }));
    }
    for (const side of ['left', 'right']) {
      const slot = await readDoc(`neighborSlots/${oldId}_${side}`);
      if (slot.exists) {
        bundles.push(await moveBundle(slot, `neighborSlots/${newId}_${side}`, { ...slot.data }));
      }
    }
    for (const req of await topEq('neighborRequests', 'fromBeach', oldId)) {
      const side = str(req.data.side);
      bundles.push(await moveBundle(
        req, `neighborRequests/${newId}_${side}`,
        { ...req.data, fromBeach: newId, fromOwnerId: m.survivorId },
      ));
    }
    for (const req of await topEq('neighborRequests', 'toBeach', oldId)) {
      bundles.push(patchBundle(req, { toBeach: newId, toOwnerId: m.survivorId }));
    }
    for (const name of ['favorites', 'starFirst'] as const) {
      for (const doc of await groupEqAll(name, 'beachId', oldId)) {
        const userId = userIdOfSub(doc.path);
        bundles.push(await moveBundle(
          doc, `users/${userId}/${name}/${newId}`,
          { ...doc.data, userId, beachId: newId },
        ));
      }
    }
    for (const note of await topEq('notes', 'beachId', oldId)) {
      bundles.push(patchBundle(note, { beachId: newId }));
    }
    for (const entry of await groupEqAll('inbox', 'beachId', oldId)) {
      const userId = userIdOfSub(entry.path);
      const data: Doc = { ...entry.data, beachId: newId };
      if (entry.data.day) {
        const destId = `fold_${str(entry.data.kind)}_${newId}_${str(entry.data.day)}`;
        bundles.push(await moveBundle(entry, `users/${userId}/inbox/${destId}`, data));
      } else {
        bundles.push(patchBundle(entry, { beachId: newId }));
      }
    }
    for (const field of ['fromBeachId', 'fromBeach', 'originBeachId'] as const) {
      for (const ck of await groupEqAll('checkpoints', field, oldId)) {
        bundles.push(patchBundle(ck, { [field]: newId }));
      }
    }
    for (const kind of ['auto', 'tide']) {
      const slot = await readDoc(`checkpointSlots/${oldId}_${kind}`);
      if (slot.exists) {
        bundles.push(await moveBundle(slot, `checkpointSlots/${newId}_${kind}`, { ...slot.data }));
      }
    }
    for (const line of await groupEqAll('lines', 'beachId', oldId)) {
      bundles.push(patchBundle(line, { beachId: newId }));
    }
    bundles.push(deleteBundle(old));
    return bundles;
  };

  const planBeachesMoved = async (m: MergeCtx): Promise<Bundle[]> => {
    const bundles: Bundle[] = [];
    const absorbedBeaches = await ownedBeaches(m.absorbedId);
    for (const beach of absorbedBeaches) {
      bundles.push(patchBundle(beach, {
        owner_id: m.survivorId, name: m.internal.survivorName,
      }, {
        deltas: [{ path: `users/${m.survivorId}`, field: 'beachCount', delta: 1 }],
      }));
    }
    // Neighbor links/requests with both ends in the union retire.
    const union = new Set([...m.internal.survivorBeachIds, ...m.internal.absorbedBeachIds]);
    const absorbedSet = new Set(m.internal.absorbedBeachIds);
    const beaches = await readDocs([...union].map((id) => `beaches/${id}`));
    for (const beach of beaches) {
      if (!beach.exists) continue;
      const neighbors = { ...(((beach.data.neighbors as Doc | undefined) ?? {}) as Doc) };
      let changed = false;
      for (const side of ['left', 'right']) {
        const other = optStr(neighbors[side]);
        if (other && union.has(other)
          && (absorbedSet.has(beach.id) || absorbedSet.has(other))) {
          neighbors[side] = null;
          changed = true;
          const link = await readDoc(`beaches/${beach.id}/neighbors/${side}`);
          if (link.exists) bundles.push(deleteBundle(link));
          const slot = await readDoc(`neighborSlots/${other}_${side}`);
          if (slot.exists && str(slot.data.owner) === beach.id) bundles.push(deleteBundle(slot));
        }
      }
      if (changed) {
        bundles.push(patchBundle(beach, {
          neighbors, stretchEndEligible: stretchEligible(beach.data, neighbors),
        }));
      }
    }
    const requestPaths = new Set<string>();
    for (const beachId of m.internal.absorbedBeachIds) {
      for (const field of ['fromBeach', 'toBeach'] as const) {
        for (const req of await topEq('neighborRequests', field, beachId)) {
          if (requestPaths.has(req.path)) continue;
          requestPaths.add(req.path);
          const from = str(req.data.fromBeach);
          const to = str(req.data.toBeach);
          if (union.has(from) && union.has(to)
            && (absorbedSet.has(from) || absorbedSet.has(to))) {
            bundles.push(deleteBundle(req));
          }
        }
      }
    }
    return bundles;
  };

  const planInventory = async (m: MergeCtx): Promise<Bundle[]> => {
    const bundles: Bundle[] = [];
    const [survivorLots, absorbedLots] = await Promise.all([
      userSub(m.survivorId, 'inventory'), userSub(m.absorbedId, 'inventory'),
    ]);
    const survivorByKey = new Map<string, Snap>();
    for (const lot of survivorLots) {
      if (!survivorByKey.has(invKey(lot.data))) survivorByKey.set(invKey(lot.data), lot);
    }
    const groups = new Map<string, Snap[]>();
    for (const lot of absorbedLots) {
      const group = groups.get(invKey(lot.data)) ?? [];
      group.push(lot);
      groups.set(invKey(lot.data), group);
    }
    const repointRefs = async (
      fromLotId: string, toLotId: string, writes: Write[], guards: Guard[],
    ): Promise<void> => {
      for (const trade of await topEq('tradeIns', 'inventoryId', fromLotId)) {
        writes.push({
          kind: 'patch', path: trade.path, patch: { inventoryId: toLotId },
        });
        guards.push(guard(trade));
      }
      for (const field of ['inventoryLotId', 'inventoryId'] as const) {
        for (const snack of await groupEqAll('snack', field, fromLotId)) {
          writes.push({
            kind: 'patch', path: snack.path, patch: { [field]: toLotId },
          });
          guards.push(guard(snack));
        }
      }
    };
    for (const [key, group] of groups) {
      const match = survivorByKey.get(key);
      if (match) {
        // One bundle per absorbed lot: quantity delta + repoint +
        // delete atomically, so a resume never double-adds and a
        // large fold group still packs into bounded batches.
        for (const lot of group) {
          const writes: Write[] = [{ kind: 'delete', path: lot.path }];
          const guards: Guard[] = [guard(lot)];
          await repointRefs(lot.id, match.id, writes, guards);
          bundles.push({
            writes,
            guards,
            deltas: [{
              path: match.path, field: 'quantity', delta: num(lot.data.quantity),
            }],
          });
        }
      } else {
        for (const lot of group) {
          const dest = await readDoc(`users/${m.survivorId}/inventory/${lot.id}`);
          const destId = dest.exists
            ? `${lot.id}_m_${sha256(`${m.absorbedId}:${lot.id}`).slice(0, 8)}`
            : lot.id;
          const writes: Write[] = [];
          const guards: Guard[] = [];
          if (destId !== lot.id) await repointRefs(lot.id, destId, writes, guards);
          bundles.push(await moveBundle(
            lot, `users/${m.survivorId}/inventory/${destId}`,
            { ...lot.data, userId: m.survivorId },
            { writes, guards },
          ));
        }
      }
    }
    return bundles;
  };

  const planMoney = async (m: MergeCtx): Promise<Bundle[]> => {
    const [survivor, absorbed] = await readDocs([
      `users/${m.survivorId}`, `users/${m.absorbedId}`,
    ]);
    if (!survivor.exists || !absorbed.exists) return [];
    const credit = num(absorbed.data.creditCents);
    const debt = num(absorbed.data.debtCents);
    if (credit === 0 && debt === 0) return [];
    const ledgerPath = `users/${m.survivorId}/creditLedger/merge:${m.linkCodeHash}:credit`;
    const ledger = await readDoc(ledgerPath);
    const writes: Write[] = [
      {
        kind: 'patch', path: survivor.path,
        patch: {
          creditCents: num(survivor.data.creditCents) + credit,
          debtCents: num(survivor.data.debtCents) + debt,
        },
      },
      {
        kind: 'patch', path: absorbed.path,
        patch: { creditCents: 0, debtCents: 0 },
      },
    ];
    if (credit > 0 && !ledger.exists) {
      writes.push({
        kind: 'set', path: ledgerPath,
        data: {
          kind: 'merge', amountCents: credit,
          ref: `merge:${m.absorbedId}`, createdAt: m.now,
        },
      });
    }
    return [{
      writes,
      guards: [guard(survivor), guard(absorbed), guard(ledger)],
    }];
  };


  const planSocial = async (m: MergeCtx): Promise<Bundle[]> => {
    const bundles: Bundle[] = [];
    const [absorbedFavs, survivorFavs, absorbedFirsts, survivorFirsts] = await Promise.all([
      userSub(m.absorbedId, 'favorites'), userSub(m.survivorId, 'favorites'),
      userSub(m.absorbedId, 'starFirst'), userSub(m.survivorId, 'starFirst'),
    ]);
    const survivorFavBeaches = new Set(survivorFavs.map((d) => d.id));
    const survivorFirstBeaches = new Set(survivorFirsts.map((d) => d.id));
    const firstByBeach = new Map(absorbedFirsts.map((d) => [d.id, d]));
    for (const fav of absorbedFavs) {
      const beachId = m.mapBeach(fav.id);
      const beach = await readDoc(`beaches/${beachId}`);
      const first = firstByBeach.get(fav.id) ?? firstByBeach.get(beachId);
      const counted = first ? Boolean(first.data.velocityCounted) : undefined;
      const at = first ? num(first.data.at) : num(fav.data.createdAt);
      if (beachId === m.survivorId || survivorFavBeaches.has(beachId)) {
        bundles.push(deleteBundle(fav, beach.exists
          ? starDelta(beach, m.absorbedId, at, m.now, counted, true)
          : {}));
      } else {
        // Moved star: total unchanged; owner-exclusion may flip when
        // the beach is the survivor's own.
        const ownerFlip = beach.exists && str(beach.data.owner_id) === m.survivorId;
        bundles.push(await moveBundle(
          fav, `users/${m.survivorId}/favorites/${beachId}`,
          { ...fav.data, userId: m.survivorId, beachId },
          ownerFlip ? starDelta(beach, m.absorbedId, at, m.now, counted, false) : {},
        ));
      }
    }
    for (const first of absorbedFirsts) {
      const beachId = m.mapBeach(first.id);
      if (beachId === m.survivorId || survivorFirstBeaches.has(beachId)) {
        bundles.push(deleteBundle(first));
      } else {
        const beach = await readDoc(`beaches/${beachId}`);
        const ownerFlip = beach.exists && str(beach.data.owner_id) === m.survivorId;
        bundles.push(await moveBundle(
          first, `users/${m.survivorId}/starFirst/${beachId}`,
          {
            ...first.data, userId: m.survivorId, beachId,
            velocityCounted: ownerFlip ? false : Boolean(first.data.velocityCounted),
          },
        ));
      }
    }
    const [absorbedRatings, survivorRatings] = await Promise.all([
      groupEqAll('ratings', 'raterId', m.absorbedId),
      groupEqAll('ratings', 'raterId', m.survivorId),
    ]);
    const survivorRated = new Set(survivorRatings.map((d) => beachIdOfSub(d.path)));
    for (const rating of absorbedRatings) {
      const beachId = m.mapBeach(beachIdOfSub(rating.path));
      if (survivorRated.has(beachId)) {
        bundles.push(deleteBundle(rating));
      } else {
        bundles.push(await moveBundle(
          rating, `beaches/${beachId}/ratings/${m.survivorId}`,
          { ...rating.data, raterId: m.survivorId, beachId },
        ));
      }
    }
    const [absorbedOut, absorbedIn, survivorOutDocs, survivorInDocs] = await Promise.all([
      userSub(m.absorbedId, 'blocks'), groupEqAll('blocks', 'blockedId', m.absorbedId),
      userSub(m.survivorId, 'blocks'), groupEqAll('blocks', 'blockedId', m.survivorId),
    ]);
    const survivorOut = new Set(survivorOutDocs.map((d) => d.id));
    const survivorIn = new Set(survivorInDocs.map((d) => userIdOfSub(d.path)));
    for (const doc of absorbedOut) {
      if (doc.id === m.survivorId || survivorOut.has(doc.id)) {
        bundles.push(deleteBundle(doc));
      } else {
        bundles.push(await moveBundle(
          doc, `users/${m.survivorId}/blocks/${doc.id}`,
          { ...doc.data, blockerId: m.survivorId, blockedId: doc.id },
        ));
      }
    }
    for (const doc of absorbedIn) {
      const blocker = userIdOfSub(doc.path);
      if (blocker === m.survivorId || survivorIn.has(blocker)) {
        bundles.push(deleteBundle(doc));
      } else {
        bundles.push(await moveBundle(
          doc, `users/${blocker}/blocks/${m.survivorId}`,
          { ...doc.data, blockerId: blocker, blockedId: m.survivorId },
        ));
      }
    }
    const dedupeSub = async (name: string): Promise<void> => {
      const [absorbedDocs, survivorDocs] = await Promise.all([
        userSub(m.absorbedId, name), userSub(m.survivorId, name),
      ]);
      const survivorIds = new Set(survivorDocs.map((d) => d.id));
      for (const doc of absorbedDocs) {
        if (survivorIds.has(doc.id)) bundles.push(deleteBundle(doc));
        else {
          bundles.push(await moveBundle(
            doc, `users/${m.survivorId}/${name}/${doc.id}`,
            { ...doc.data, userId: m.survivorId },
          ));
        }
      }
    };
    await dedupeSub('guideSteps');
    await dedupeSub('pullState');
    const [absorbedVotes, survivorVotes] = await Promise.all([
      groupEqAll('votes', 'userId', m.absorbedId),
      groupEqAll('votes', 'userId', m.survivorId),
    ]);
    const survivorVoteItems = new Set(survivorVotes.map((d) => d.path.split('/')[1]));
    for (const vote of absorbedVotes) {
      const itemId = vote.path.split('/')[1];
      if (survivorVoteItems.has(itemId)) {
        bundles.push(deleteBundle(vote, {
          deltas: [{ path: `items/${itemId}`, field: 'voteCount', delta: -1 }],
        }));
      } else {
        bundles.push(await moveBundle(
          vote, `items/${itemId}/votes/${m.survivorId}`,
          { ...vote.data, userId: m.survivorId, itemId },
        ));
      }
    }
    const [absorbedCopies, survivorCopies] = await Promise.all([
      groupEqAll('copies', 'copier', m.absorbedId),
      groupEqAll('copies', 'copier', m.survivorId),
    ]);
    const survivorCopySources = new Set(survivorCopies.map((d) => beachIdOfSub(d.path)));
    for (const copy of absorbedCopies) {
      const source = m.mapBeach(beachIdOfSub(copy.path));
      if (survivorCopySources.has(source)) {
        bundles.push(deleteBundle(copy));
      } else {
        bundles.push(await moveBundle(
          copy, `beaches/${source}/copies/${m.survivorId}`,
          { ...copy.data, copier: m.survivorId },
        ));
      }
    }
    const absorbedDig = await readDoc(`users/${m.absorbedId}/private/digState`);
    if (absorbedDig.exists) {
      const survivorDig = await readDoc(`users/${m.survivorId}/private/digState`);
      if (m.internal.moveDigState && !survivorDig.exists) {
        bundles.push(await moveBundle(
          absorbedDig, `users/${m.survivorId}/private/digState`, { ...absorbedDig.data },
        ));
      } else {
        bundles.push(deleteBundle(absorbedDig));
      }
    }
    // Castle designs cascade away with the absorbed account on PG
    // (no move in pgMerge); mirror that rather than inventing a
    // name-collision rule the preview never promised.
    for (const doc of await userSub(m.absorbedId, 'castleDesigns')) {
      bundles.push(deleteBundle(doc));
    }
    return bundles;
  };

  const planReferrals = async (m: MergeCtx): Promise<Bundle[]> => {
    const bundles: Bundle[] = [];
    const rerankOf = new Map(m.internal.referralReranks.map((r) => [r.inviteeId, r.newRank]));
    const survivorInvitee = await topEq('referrals', 'inviteeId', m.survivorId);
    for (const row of await topEq('referrals', 'inviteeId', m.absorbedId)) {
      const rank = row.data.rewardRank;
      const slotPath = rank !== null && rank !== undefined
        ? `referralRanks/${str(row.data.inviterId)}_${rank}` : null;
      const slot = slotPath ? await readDoc(slotPath) : null;
      if (str(row.data.inviterId) === m.survivorId || survivorInvitee.length) {
        bundles.push(deleteBundle(row, slot?.exists
          ? { writes: [{ kind: 'delete', path: slot.path }], guards: [guard(slot)] }
          : {}));
      } else {
        bundles.push(await moveBundle(
          row, `referrals/${m.survivorId}`,
          { ...row.data, inviteeId: m.survivorId },
          slot?.exists
            ? {
                writes: [{ kind: 'patch', path: slot.path, patch: { owner: m.survivorId } }],
                guards: [guard(slot)],
              }
            : {},
        ));
      }
    }
    for (const row of await topEq('referrals', 'inviterId', m.absorbedId)) {
      const oldRank = row.data.rewardRank;
      const oldSlotPath = oldRank !== null && oldRank !== undefined
        ? `referralRanks/${m.absorbedId}_${oldRank}` : null;
      const oldSlot = oldSlotPath ? await readDoc(oldSlotPath) : null;
      const extraWrites: Write[] = [];
      const extraGuards: Guard[] = [];
      if (oldSlot?.exists) {
        extraWrites.push({ kind: 'delete', path: oldSlot.path });
        extraGuards.push(guard(oldSlot));
      }
      if (row.id === m.survivorId) {
        bundles.push(deleteBundle(row, { writes: extraWrites, guards: extraGuards }));
        continue;
      }
      const newRank = rerankOf.get(row.id) ?? null;
      if (newRank !== null) {
        extraWrites.push({
          kind: 'set',
          path: `referralRanks/${m.survivorId}_${newRank}`,
          data: { owner: row.id },
        });
      }
      bundles.push(patchBundle(row, {
        inviterId: m.survivorId, rewardRank: newRank,
      }, { writes: extraWrites, guards: extraGuards }));
    }
    return bundles;
  };

  const planInbox = async (m: MergeCtx): Promise<Bundle[]> => {
    const bundles: Bundle[] = [];
    const [absorbedInbox, survivorInbox, survivorBlocks, absorbedBlocks] = await Promise.all([
      userSub(m.absorbedId, 'inbox'), userSub(m.survivorId, 'inbox'),
      userSub(m.survivorId, 'blocks'), userSub(m.absorbedId, 'blocks'),
    ]);
    const finalBlocked = new Set<string>([
      ...survivorBlocks.map((d) => d.id),
      ...absorbedBlocks.map((d) => (d.id === m.survivorId ? m.absorbedId : d.id)),
    ]);
    finalBlocked.delete(m.survivorId);
    finalBlocked.delete(m.absorbedId);
    const survivorById = new Map(survivorInbox.map((d) => [d.id, d]));
    for (const entry of absorbedInbox) {
      const beachId = optStr(entry.data.beachId);
      const mappedBeach = beachId ? m.mapBeach(beachId) : null;
      const actorId = optStr(entry.data.actorId);
      const data: Doc = {
        ...entry.data,
        beachId: mappedBeach,
        actorId: actorId === m.absorbedId ? null : actorId,
      };
      if ('userId' in data) data.userId = m.survivorId;
      if (entry.data.day && mappedBeach) {
        const foldId = `fold_${str(entry.data.kind)}_${mappedBeach}_${str(entry.data.day)}`;
        const fold = survivorById.get(foldId);
        if (fold) {
          bundles.push(deleteBundle(entry, {
            guards: [guard(fold)],
            deltas: [{ path: fold.path, field: 'count', delta: num(entry.data.count) }],
          }));
          continue;
        }
        bundles.push(await moveBundle(entry, `users/${m.survivorId}/inbox/${foldId}`, data));
        continue;
      }
      const destExists = survivorById.has(entry.id);
      const destId = destExists
        ? `${entry.id}_m_${sha256(`${m.absorbedId}:${entry.id}`).slice(0, 8)}`
        : entry.id;
      const unread = (entry.data.readAt === null || entry.data.readAt === undefined)
        && !(actorId && actorId !== m.absorbedId && finalBlocked.has(actorId));
      bundles.push(await moveBundle(
        entry, `users/${m.survivorId}/inbox/${destId}`, data,
        unread
          ? { deltas: [{ path: `users/${m.survivorId}`, field: 'unreadInboxCount', delta: 1 }] }
          : {},
      ));
    }
    // Survivor entries naming the absorbed actor scrub to null
    // (PG SET NULL); visibility flips for a blocked absorbed actor.
    for (const entry of await groupEqAll('inbox', 'actorId', m.absorbedId)) {
      const recipient = userIdOfSub(entry.path);
      if (recipient === m.absorbedId) continue;
      let delta = 0;
      if (recipient === m.survivorId
        && (entry.data.readAt === null || entry.data.readAt === undefined)
        && survivorBlocks.some((d) => d.id === m.absorbedId)) {
        delta = 1;
      }
      bundles.push(patchBundle(entry, { actorId: null }, delta
        ? { deltas: [{ path: `users/${m.survivorId}`, field: 'unreadInboxCount', delta }] }
        : {}));
    }
    return bundles;
  };

  const planPlainMoves = async (m: MergeCtx): Promise<Bundle[]> => {
    const bundles: Bundle[] = [];
    const patchTop = async (
      collection: string, field: string, value: unknown, extra?: (doc: Snap) => Doc,
    ): Promise<void> => {
      for (const doc of await topEq(collection, field, m.absorbedId)) {
        bundles.push(patchBundle(doc, { [field]: value, ...(extra ? extra(doc) : {}) }));
      }
    };
    await patchTop('purchases', 'userId', m.survivorId);
    await patchTop('tradeIns', 'userId', m.survivorId);
    await patchTop('webOrders', 'userId', m.survivorId);
    await patchTop('steamOrders', 'userId', m.survivorId);
    await patchTop('gifts', 'fromId', m.survivorId);
    await patchTop('gifts', 'toId', m.survivorId);
    await patchTop('giftCards', 'issuedBy', m.survivorId);
    await patchTop('giftCards', 'redeemedBy', m.survivorId);
    await patchTop('promoCodes', 'createdBy', m.survivorId);
    await patchTop('uniqueItems', 'ownerId', m.survivorId);
    await patchTop('creatorRoyalties', 'creatorUserId', m.survivorId);
    await patchTop('creatorRoyalties', 'buyerUserId', m.survivorId);
    await patchTop('itemSubmissions', 'submitterUserId', m.survivorId);
    // SET NULL on absorbed deletion, not moves (pgMerge parity).
    await patchTop('merchOrders', 'userId', null);
    await patchTop('reports', 'reporterId', null);
    const notesByPath = new Map<string, Snap>();
    for (const note of await topEq('notes', 'toId', m.absorbedId)) notesByPath.set(note.path, note);
    for (const note of await topEq('notes', 'fromId', m.absorbedId)) notesByPath.set(note.path, note);
    for (const note of notesByPath.values()) {
      const patch: Doc = {};
      if (str(note.data.toId) === m.absorbedId) patch.toId = m.survivorId;
      if (str(note.data.fromId) === m.absorbedId) patch.fromId = null;
      const beachId = optStr(note.data.beachId);
      if (beachId) patch.beachId = m.mapBeach(beachId);
      bundles.push(patchBundle(note, patch));
    }
    for (const use of await topEq('promoUses', 'userId', m.absorbedId)) {
      const code = str(use.data.code);
      const absorbedClaim = await readDoc(`promoUseClaims/${code}_${m.absorbedId}`);
      const survivorClaim = await readDoc(`promoUseClaims/${code}_${m.survivorId}`);
      const writes: Write[] = [];
      const guards: Guard[] = [];
      if (absorbedClaim.exists) {
        writes.push({ kind: 'delete', path: absorbedClaim.path });
        guards.push(guard(absorbedClaim));
      }
      if (!survivorClaim.exists) {
        writes.push({
          kind: 'set', path: survivorClaim.path, data: { owner: use.id },
        });
        guards.push(absentGuard(survivorClaim.path));
      }
      bundles.push(patchBundle(use, { userId: m.survivorId }, { writes, guards }));
    }
    for (const obligation of await topEq('refundObligations', 'beneficiaryId', m.absorbedId)) {
      const destId = `${str(obligation.data.store)}_${sha256(str(obligation.data.transactionId))}`
        + `_${m.survivorId}_${str(obligation.data.component)}`
        + `_${sha256(str(obligation.data.sourceRef))}`;
      bundles.push(await moveBundle(
        obligation, `refundObligations/${destId}`,
        { ...obligation.data, beneficiaryId: m.survivorId },
      ));
    }
    for (const pet of await groupEqAll('pet', 'lastFedBy', m.absorbedId)) {
      bundles.push(patchBundle(pet, { lastFedBy: null }));
    }
    for (const log of await groupEqAll('petFeedLog', 'feederId', m.absorbedId)) {
      bundles.push(patchBundle(log, { feederId: null }));
    }
    for (const snack of await groupEqAll('snack', 'userId', m.absorbedId)) {
      bundles.push(patchBundle(snack, { userId: m.survivorId }));
    }
    for (const pier of await groupEqAll('pier', 'ownerId', m.absorbedId)) {
      bundles.push(patchBundle(pier, { ownerId: m.survivorId }));
    }
    for (const section of await groupEqAll('sections', 'ownerId', m.absorbedId)) {
      bundles.push(patchBundle(section, { ownerId: m.survivorId }));
    }
    // Subcollection plain moves.
    for (const name of ['pulls', 'creditLedger', 'creditShopOrders', 'receipts'] as const) {
      for (const doc of await userSub(m.absorbedId, name)) {
        const dest = await readDoc(`users/${m.survivorId}/${name}/${doc.id}`);
        const destId = dest.exists
          ? `${doc.id}_m_${sha256(`${m.absorbedId}:${doc.id}`).slice(0, 8)}`
          : doc.id;
        bundles.push(await moveBundle(
          doc, `users/${m.survivorId}/${name}/${destId}`,
          { ...doc.data, userId: m.survivorId },
        ));
      }
    }
    for (const ck of await userSub(m.absorbedId, 'checkpoints')) {
      const data: Doc = { ...ck.data, ownerId: m.survivorId };
      for (const field of ['fromBeachId', 'fromBeach', 'originBeachId']) {
        const beachId = optStr(data[field]);
        if (beachId) data[field] = m.mapBeach(beachId);
      }
      bundles.push(await moveBundle(ck, `users/${m.survivorId}/checkpoints/${ck.id}`, data));
      for (const sand of await subDocs(ck.path, 'sand')) {
        bundles.push(await moveBundle(
          sand, `users/${m.survivorId}/checkpoints/${ck.id}/sand/${sand.id}`, { ...sand.data },
        ));
      }
    }
    const survivorBag = await userSub(m.survivorId, 'petBag');
    const survivorBagIds = new Set(survivorBag.map((d) => d.id));
    let nextBag = Math.max(
      survivorBag.reduce((mx, d) => Math.max(mx, num(d.data.legacyId ?? d.id)), 0),
    ) + 1;
    for (const pet of await userSub(m.absorbedId, 'petBag')) {
      if (survivorBagIds.has(pet.id)) {
        const destId = String(nextBag++);
        bundles.push(await moveBundle(
          pet, `users/${m.survivorId}/petBag/${destId}`,
          { ...pet.data, legacyId: num(destId), userId: m.survivorId },
        ));
      } else {
        bundles.push(await moveBundle(
          pet, `users/${m.survivorId}/petBag/${pet.id}`,
          { ...pet.data, userId: m.survivorId },
        ));
      }
    }
    return bundles;
  };

  const planIdentities = async (m: MergeCtx): Promise<Bundle[]> => {
    const bundles: Bundle[] = [];
    for (const identity of await topEq('identities', 'userId', m.absorbedId)) {
      bundles.push(patchBundle(identity, { userId: m.survivorId }));
    }
    return bundles;
  };

  const planAbsorbedCleanup = async (m: MergeCtx): Promise<Bundle[]> => {
    const bundles: Bundle[] = [];
    for (const session of await topEq('sessions', 'userId', m.absorbedId)) {
      for (const sub of await topEq('itemSubmissionSessions', 'sessionHash', session.id)) {
        bundles.push(deleteBundle(sub));
      }
      bundles.push(deleteBundle(session));
    }
    for (const doc of await topEq('pushSubscriptions', 'userId', m.absorbedId)) {
      bundles.push(deleteBundle(doc));
    }
    for (const doc of await topEq('accountLinkCodes', 'userId', m.absorbedId)) {
      bundles.push(deleteBundle(doc));
    }
    for (const name of [
      'private', 'castleDesigns', 'inventory', 'pulls', 'pullState',
      'guideSteps', 'creditLedger', 'creditShopOrders', 'receipts',
      'petBag', 'inbox', 'favorites', 'starFirst', 'blocks', 'pushClaims',
    ]) {
      for (const doc of await userSub(m.absorbedId, name)) bundles.push(deleteBundle(doc));
    }
    for (const ck of await userSub(m.absorbedId, 'checkpoints')) {
      for (const sand of await subDocs(ck.path, 'sand')) bundles.push(deleteBundle(sand));
      bundles.push(deleteBundle(ck));
    }
    if (m.internal.absorbedNeighborCode) {
      const sentinel = await readDoc(`neighborCodes/${m.internal.absorbedNeighborCode}`);
      if (sentinel.exists
        && str(sentinel.data.owner ?? sentinel.data.userId) === m.absorbedId) {
        bundles.push(deleteBundle(sentinel));
      }
    }
    for (const sentinel of await topEq('neighborCodes', 'owner', m.absorbedId)) {
      bundles.push(deleteBundle(sentinel));
    }
    const absorbed = await readDoc(`users/${m.absorbedId}`);
    if (absorbed.exists) bundles.push(deleteBundle(absorbed));
    return bundles;
  };


  const executeMerge: Accounts['executeMerge'] = async (ctx, a) => {
    if (ambientTx) {
      throw new StoreError('retryable', 'accounts.executeMerge is a multi-transaction saga; retry uncomposed');
    }
    if (a.survivorId === a.absorbedId) return { status: 'code-gone' } as const;
    if (!validId(a.linkCodeHash)) return { status: 'code-gone' } as const;
    const jobPath = `accountMerges/${a.linkCodeHash}`;
    const job = await readJob(jobPath);
    let internal: MergeInternal;
    let createdAt = ctx.now;
    if (job) {
      if (str(job.snap.data.survivorId) !== a.survivorId
        || str(job.snap.data.absorbedId) !== a.absorbedId) {
        return { status: 'code-gone' } as const;
      }
      internal = job.detail as unknown as MergeInternal;
      createdAt = num(job.snap.data.createdAt) || ctx.now;
      if (job.state === 'done') {
        return { status: 'merged', preview: internal.preview } as const;
      }
      // Resume: the freeze already committed and the code is spent;
      // steps re-scan current state from the stored decisions.
    } else {
      const [survivor, absorbed] = await readDocs([
        `users/${a.survivorId}`, `users/${a.absorbedId}`,
      ]);
      if (!survivor.exists || !absorbed.exists) return { status: 'code-gone' } as const;
      if (survivor.data.mergeState || absorbed.data.mergeState
        || survivor.data.deletionState || absorbed.data.deletionState) {
        return { status: 'in-progress' } as const;
      }
      const partyBeaches = [
        ...await ownedBeaches(a.survivorId), ...await ownedBeaches(a.absorbedId),
      ];
      if (partyBeaches.some((b) => b.data.deletionState)) {
        return { status: 'in-progress' } as const;
      }
      internal = await computeMerge(
        a.survivorId, a.absorbedId, a.beachCap, ctx.now,
        uuidFromHash(sha256(`merge-home:${a.linkCodeHash}`)),
      );
      if (internal.preview.blocks.length) {
        return { status: 'blocked', preview: internal.preview } as const;
      }
      if (!internal.preview.empty && !a.confirmed) {
        return { status: 'needs-confirm', preview: internal.preview } as const;
      }
      const code = await readDoc(`accountLinkCodes/${a.linkCodeHash}`);
      if (!code.exists || str(code.data.userId) !== a.survivorId
        || num(code.data.expiresAt) <= ctx.now) {
        return { status: 'code-gone' } as const;
      }
      // Freeze: job + fences + absorbed session generation + code
      // consumption + identity alias, one transaction. Sign-in with
      // an absorbed identity lands on the survivor from here on.
      const identities = await topEq('identities', 'userId', a.absorbedId);
      const freezeBundles: Bundle[] = [
        setBundle(jobPath, {
          id: a.linkCodeHash, survivorId: a.survivorId, absorbedId: a.absorbedId,
          state: 'frozen', step: 'frozen', detail: internal as unknown as Doc,
          createdAt: ctx.now, updatedAt: ctx.now, completedAt: null,
        }, [absentGuard(jobPath)]),
        patchBundle(survivor, { mergeState: 'frozen' }),
        patchBundle(absorbed, {
          mergeState: 'frozen',
          sessionGeneration: num(absorbed.data.sessionGeneration) + 1,
        }),
        deleteBundle(code),
        ...identities.map((identity) => patchBundle(identity, { userId: a.survivorId })),
      ];
      try {
        await applyBundles('accounts.executeMerge.freeze', freezeBundles, null, () => null, ctx.now);
      } catch (e) {
        if (e instanceof ReplanError) return { status: 'in-progress' } as const;
        throw e;
      }
    }
    const m: MergeCtx = {
      survivorId: a.survivorId,
      absorbedId: a.absorbedId,
      linkCodeHash: a.linkCodeHash,
      now: ctx.now,
      internal,
      mapBeach: (id) => (internal.homeBeachId && internal.newHomeBeachId
        && id === internal.homeBeachId ? internal.newHomeBeachId : id),
    };
    const steps: [string, (m: MergeCtx) => Promise<Bundle[]>][] = [
      ['home-beach-reidentified', planHomeBeachReid],
      ['beaches-moved', planBeachesMoved],
      ['inventory-folded', planInventory],
      ['money-moved', planMoney],
      ['social-deduped', planSocial],
      ['referrals-reranked', planReferrals],
      ['inbox-folded', planInbox],
      ['plain-moves', planPlainMoves],
      ['identities-moved', planIdentities],
      ['absorbed-deleted', planAbsorbedCleanup],
    ];
    try {
      for (const [stepName, plan] of steps) {
        await runStep(
          `accounts.executeMerge.${stepName}`,
          () => plan(m),
          jobPath,
          () => ({ state: 'frozen', step: stepName }),
          ctx.now,
        );
      }
      // Finalize: survivor unfrozen with name/email fills and
      // recomputed counters; job done. One transaction.
      await step(null, 'accounts.executeMerge.finish', async () => {
        const survivor = await readDoc(`users/${a.survivorId}`);
        if (!survivor.exists) return [];
        const [beaches, lots, bag] = await Promise.all([
          ownedBeaches(a.survivorId),
          userSub(a.survivorId, 'inventory'),
          userSub(a.survivorId, 'petBag'),
        ]);
        const patch: Doc = {
          mergeState: null,
          beachCount: beaches.length,
          inboxSeq: Math.max(num(survivor.data.inboxSeq), internal.inboxSeqAfter),
          petBagNextId: Math.max(
            num(survivor.data.petBagNextId) || 1,
            bag.reduce((mx, d) => Math.max(mx, num(d.data.legacyId ?? d.id)), 0) + 1,
          ),
        };
        if (internal.takeName) {
          patch.name = internal.absorbedName;
          patch.nameChosen = internal.absorbedNameChosen;
        }
        if (internal.takeEmail) patch.email = internal.absorbedEmail;
        if (survivor.data.bagTotals !== undefined) {
          const totals: Record<string, number> = {};
          for (const lot of lots) {
            const qty = num(lot.data.quantity);
            if (qty > 0) totals[str(lot.data.itemId)] = (totals[str(lot.data.itemId)] ?? 0) + qty;
          }
          patch.bagTotals = totals;
        }
        return [
          patchBundle(survivor, patch),
          setBundle(jobPath, {
            id: a.linkCodeHash, survivorId: a.survivorId, absorbedId: a.absorbedId,
            state: 'done', step: 'done', detail: internal as unknown as Doc,
            createdAt, updatedAt: ctx.now, completedAt: ctx.now,
          }),
        ];
      }, null, () => null, ctx.now, true);
    } catch (e) {
      if (e instanceof ReplanError) {
        // A guard kept moving; the job stays frozen and resumable.
        await applyBundles('accounts.executeMerge.failed', [
          setBundle(jobPath, {
            id: a.linkCodeHash, survivorId: a.survivorId, absorbedId: a.absorbedId,
            state: 'failed-retryable', step: 'drain',
            detail: internal as unknown as Doc,
            createdAt, updatedAt: ctx.now, completedAt: null,
          }),
        ], null, () => null, ctx.now).catch(() => { /* job remains frozen */ });
        return { status: 'in-progress' } as const;
      }
      throw e;
    }
    return { status: 'merged', preview: internal.preview } as const;
  };

  // ----------------------------------------------------------------
  // admin.sendSystemMessage (§5.4 fan-out)
  // ----------------------------------------------------------------
  const SYSTEM_SCAN = 249; // 2 writes/recipient + 1 cursor update <= 499
  const sendSystemMessage: AdminQueries['sendSystemMessage'] = async (ctx, a) => {
    if (!validId(a.day) || !validId(a.requestId)) {
      throw new StoreError('conflict', 'admin.sendSystemMessage day/requestId is not a document id');
    }
    const dayRef = db.collection('systemMessages').doc(a.day);
    const sentinelRef = db.collection('systemMessageRequests').doc(a.requestId);
    const counterRef = db.collection('meta').doc('systemMessageSeq');

    interface Accepted {
      day: string;
      legacyId: number;
      requestId: string;
      createdBy: string;
      text: string;
      createdAt: number;
      state: string;
      cursorUserId: string | null;
      recipients: number;
    }
    const acceptedOf = (day: string, d: Doc): Accepted => {
      const legacyId = Number(d.legacyId ?? d.id);
      if (!Number.isSafeInteger(legacyId) || legacyId <= 0) {
        throw new StoreError('retryable', 'admin.sendSystemMessage stored message has no legacyId; refusing to invent one mid-drain');
      }
      return {
        day,
        legacyId,
        requestId: str(d.requestId),
        createdBy: str(d.createdBy),
        text: str(d.text),
        createdAt: num(d.createdAt),
        state: str(d.state) || 'done',
        cursorUserId: optStr(d.cursorUserId),
        recipients: num(d.recipients),
      };
    };

    // Acceptance: exactly-once on (day, requestId). The sentinel
    // names the day a requestId accepted, even when a retry arrives
    // on a later day; a taken day writes nothing (the requestId
    // stays usable tomorrow, as on Postgres).
    const accept = async (tx: Transaction): Promise<Accepted | 'already' | 'day-taken'> => {
      const [sentinel, dayDoc, counter] = await tx.getAll(sentinelRef, dayRef, counterRef);
      if (sentinel.exists) {
        const ownerDay = str((sentinel.data() as Doc).owner);
        if (!validId(ownerDay)) {
          throw new StoreError('retryable', 'admin.sendSystemMessage request sentinel names no day');
        }
        const owner = ownerDay === a.day ? dayDoc : await tx.get(db.collection('systemMessages').doc(ownerDay));
        if (!owner.exists) {
          throw new StoreError('retryable', 'admin.sendSystemMessage request sentinel day doc is missing');
        }
        const msg = acceptedOf(ownerDay, owner.data() as Doc);
        return msg.state === 'done' ? 'already' : msg;
      }
      if (dayDoc.exists) {
        const d = dayDoc.data() as Doc;
        if (str(d.requestId) === a.requestId) {
          // Sentinel lost to drift; heal it and resume the stored day.
          tx.set(sentinelRef, { owner: a.day });
          const msg = acceptedOf(a.day, d);
          return msg.state === 'done' ? 'already' : msg;
        }
        return 'day-taken';
      }
      // Mint the legacy id from the meta counter (steamOrderSeq
      // precedent). A counter behind migrated docs fails rather
      // than reusing an id payloads already carry.
      let next = num((counter.data() as Doc | undefined)?.next);
      if (!counter.exists || next <= 0) {
        const top = await tx.get(
          db.collection('systemMessages').orderBy('legacyId', 'desc').limit(1),
        );
        next = (top.docs.length ? num((top.docs[0].data() as Doc).legacyId) : 0) + 1;
      } else {
        const clash = await tx.get(
          db.collection('systemMessages').where('legacyId', '==', next).limit(1),
        );
        if (clash.docs.length) {
          throw new StoreError('retryable', 'admin.sendSystemMessage legacyId counter is behind stored messages');
        }
      }
      const msg: Accepted = {
        day: a.day,
        legacyId: next,
        requestId: a.requestId,
        createdBy: a.actor,
        text: a.text,
        createdAt: ctx.now,
        state: 'accepted',
        cursorUserId: null,
        recipients: 0,
      };
      tx.set(counterRef, { next: next + 1 });
      tx.set(dayRef, {
        id: next, legacyId: next, day: a.day, requestId: a.requestId,
        text: a.text, createdBy: a.actor, createdAt: ctx.now,
        state: 'accepted', cursorUserId: null, recipients: 0,
      });
      tx.set(sentinelRef, { owner: a.day });
      return msg;
    };

    if (ambientTx) {
      // Composed: acceptance + the whole fan-out in the caller's tx,
      // or retryable before writing when it cannot fit. Reads all
      // precede writes: acceptance decision, user scan, and inbox
      // existence are read before accept() writes — so decide the
      // outcome from reads first, then write.
      const [sentinel, dayDoc] = await ambientTx.getAll(sentinelRef, dayRef);
      let existing: Accepted | null = null;
      if (sentinel.exists) {
        const ownerDay = str((sentinel.data() as Doc).owner);
        const owner = ownerDay === a.day ? dayDoc : await ambientTx.get(db.collection('systemMessages').doc(ownerDay));
        if (!owner.exists) throw new StoreError('retryable', 'admin.sendSystemMessage request sentinel day doc is missing');
        existing = acceptedOf(ownerDay, owner.data() as Doc);
        if (existing.state === 'done') return 'already';
      } else if (dayDoc.exists && str((dayDoc.data() as Doc).requestId) !== a.requestId) {
        return 'day-taken';
      } else if (dayDoc.exists) {
        existing = acceptedOf(a.day, dayDoc.data() as Doc);
        if (existing.state === 'done') return 'already';
      }
      const cutoff = existing ? existing.createdAt : ctx.now;
      const users = await readAll(() => db.collection('users') as Query, ambientTx);
      const eligible = users.filter(
        (u) => num(u.data.createdAt ?? u.data.created_at) <= cutoff
          && (!existing?.cursorUserId || u.id > existing.cursorUserId),
      );
      const day = existing?.day ?? a.day;
      const inboxRefs = eligible.map((u) => `users/${u.id}/inbox/system_${day}`);
      const inboxDocs = await readDocs(inboxRefs, ambientTx);
      const fresh = eligible.filter((_, i) => !inboxDocs[i].exists);
      const acceptanceWrites = existing ? (sentinel.exists ? 0 : 1) : 3;
      if (acceptanceWrites + fresh.length * 2 + 1 > 500) {
        throw new StoreError('retryable', 'admin.sendSystemMessage fan-out exceeds ambient tx write cap; retry uncomposed');
      }
      const msg = existing ?? (await accept(ambientTx)) as Accepted;
      if (existing && !sentinel.exists) ambientTx.set(sentinelRef, { owner: day });
      let recipients = msg.recipients;
      for (const u of fresh) {
        const seq = num(u.data.inboxSeq) + 1;
        ambientTx.update(userRef(u.id), {
          inboxSeq: seq,
          unreadInboxCount: num(u.data.unreadInboxCount) + 1,
        });
        ambientTx.set(refAt(`users/${u.id}/inbox/system_${day}`), {
          seq, kind: 'system', actorId: null, beachId: null, day: null,
          itemId: null, shells: null, noteId: null, count: 1,
          payload: { text: msg.text, message: msg.legacyId },
          createdAt: ctx.now, readAt: null, pushedAt: null,
        });
        recipients++;
      }
      const lastScanned = users.length ? users[users.length - 1].id : msg.cursorUserId;
      // Full set, not update: accept() may have created the day doc
      // earlier in this same transaction.
      ambientTx.set(db.collection('systemMessages').doc(day), {
        id: msg.legacyId, legacyId: msg.legacyId, day,
        requestId: msg.requestId, text: msg.text, createdBy: msg.createdBy,
        createdAt: msg.createdAt, state: 'done',
        cursorUserId: lastScanned, recipients,
      });
      return { status: 'sent', id: msg.legacyId, day, recipients, text: msg.text };
    }

    const accepted = await runTx('admin.sendSystemMessage.accept', accept);
    if (accepted === 'already' || accepted === 'day-taken') return accepted;
    // Drain: scan users in id order past the cursor, eligibility by
    // createdAt <= acceptance. Each batch re-reads the day doc, so
    // a concurrent drainer serializes on it and the loser resumes
    // from the advanced cursor (or answers from the done state).
    for (;;) {
      const batch = await runTx('admin.sendSystemMessage.drain', async (tx) => {
        const dayDoc = await tx.get(db.collection('systemMessages').doc(accepted.day));
        if (!dayDoc.exists) {
          throw new StoreError('retryable', 'admin.sendSystemMessage day doc vanished mid-drain');
        }
        const msg = acceptedOf(accepted.day, dayDoc.data() as Doc);
        if (msg.state === 'done') return { done: true, recipients: msg.recipients, msg };
        let q = db.collection('users').orderBy(FieldPath.documentId(), 'asc').limit(SYSTEM_SCAN);
        if (msg.cursorUserId) q = q.where(FieldPath.documentId(), '>', msg.cursorUserId);
        const users = await readQuery(q as Query, tx);
        const eligible = users.filter(
          (u) => num(u.data.createdAt ?? u.data.created_at) <= msg.createdAt,
        );
        const inboxDocs = await readDocs(
          eligible.map((u) => `users/${u.id}/inbox/system_${accepted.day}`), tx,
        );
        let inserted = 0;
        eligible.forEach((u, i) => {
          if (inboxDocs[i].exists) return; // delivered; never double-count
          const seq = num(u.data.inboxSeq) + 1;
          tx.update(userRef(u.id), {
            inboxSeq: seq,
            unreadInboxCount: num(u.data.unreadInboxCount) + 1,
          });
          tx.set(refAt(`users/${u.id}/inbox/system_${accepted.day}`), {
            seq, kind: 'system', actorId: null, beachId: null, day: null,
            itemId: null, shells: null, noteId: null, count: 1,
            payload: { text: msg.text, message: msg.legacyId },
            createdAt: ctx.now, readAt: null, pushedAt: null,
          });
          inserted++;
        });
        const done = users.length < SYSTEM_SCAN;
        const recipients = msg.recipients + inserted;
        tx.update(db.collection('systemMessages').doc(accepted.day), {
          state: done ? 'done' : 'draining',
          cursorUserId: users.length ? users[users.length - 1].id : msg.cursorUserId,
          recipients,
        });
        return { done, recipients, msg };
      });
      if (batch.done) {
        return {
          status: 'sent', id: batch.msg.legacyId, day: accepted.day,
          recipients: batch.recipients, text: batch.msg.text,
        };
      }
    }
  };

  return {
    accounts: { planMerge, executeMerge, deleteAccount },
    beaches: {
      deleteMine: async (ctx, a) => {
        const outcome = await deleteBeachSaga(ctx, a.beachId, 'mine', a.userId);
        return outcome === 'not-found' ? 'home' : outcome;
      },
    },
    admin: {
      deleteBeach: async (ctx, a) => deleteBeachSaga(ctx, a.beachId, 'admin', null),
      sendSystemMessage,
    },
  };
}
