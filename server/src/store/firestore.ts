// Firestore BeechStore exemplars (plan §12 Stage 1, tracking issue #330):
// beaches.byCode/byId (shore reads), money.balance, money.credit
// (debt-first credit + ledger), plus wave 2 beaches.unstar/listFavorites
// and readModels.myVote where shapes are committed — implemented
// against real Firestore document shapes from plan §4, everything else a
// tracked NotImplemented. No call sites use this yet; it exists to prove
// feasibility (parity, worst-case fan-out, contention, latency) on the
// disposable staging database before any aggregate is extracted.
//
// Document shapes (plan §4.1/§4.2):
// - beaches/{beachId}: the NodeRow projection fields, owner name
//   denormalized (`name`), sand never on this doc. Lookup by shore code
//   goes through the sentinel beachCodes/{code} -> { beachId }, so code
//   uniqueness is a doc ID, not a query.
// - users/{userId}: { creditCents, debtCents } — the money mutex doc.
// - users/{userId}/creditLedger/{createdAtMs padded}_{hash}: append log,
//   ID-ordered scans chronological (plan §4.1).
// - users/{userId}/favorites/{beachId}: { createdAt }; starFirst/{beachId}:
//   { at, active } (active=false after unstar; at never moves, plan §4.6).
//   beaches/{beachId}.stars is the tx-maintained counter (§4.4).
// - items/{itemId}/votes/{userId}: deterministic vote doc (Appendix A).
// - users/{userId}/receipts/{sha256(requestId)}: idempotency receipt,
//   written in the same transaction as the balance/ledger mutation when
//   the caller supplies ctx.requestId, bound to actor + operation +
//   payload digest (plan §3.1; actor is ctx.actorId, null when the
//   caller is the subject user themselves). Replay returns the stored delta without re-applying;
//   same requestId with a different payload is a conflict. Without a
//   requestId, credit has exactly Postgres' semantics today: no
//   idempotency beyond the transaction itself.
//
// Transaction contract (store.ts): command bodies are pure given
// CommandContext — the one generated value (ledger doc id when no
// requestId) is minted before runTransaction, so a callback re-run
// rewrites the same doc instead of duplicating it. Reads all precede
// writes. `transact` composes exemplars in one runTransaction; nested
// transact joins the ambient transaction, matching pg.ts.

import { createHash, randomUUID } from 'node:crypto';
import type { DocumentReference, Firestore, Transaction } from '@google-cloud/firestore';
import { normalizeCode, type NodeRow } from '../shore.js';
import { FIRESTORE_NOT_IMPLEMENTED_COMMANDS, stubArea } from './stubs.js';
import { StoreError } from './types.js';
import type { BeechStore, CommandContext, UnitOfWork } from './store.js';

const sha256 = (s: string): string => createHash('sha256').update(s).digest('hex');

/** Append-log doc id: zero-padded epoch ms so ID order is chronological. */
const logId = (now: number, unique: string): string =>
  `${String(now).padStart(15, '0')}_${sha256(unique).slice(0, 32)}`;

interface UserMoney {
  creditCents?: number;
  debtCents?: number;
}

/** Contention exhaustion is retryable, never a domain conflict
    (types.ts). Firestore ABORTED = gRPC code 10. Non-ABORTED errors
    pass through unchanged. */
function mapAborted(e: unknown, what: string): unknown {
  if ((e as { code?: number }).code === 10) {
    return new StoreError('retryable', `${what} aborted under contention; safe to retry with the same requestId`);
  }
  return e;
}

export function createFirestoreStore(db: Firestore, ambientTx?: Transaction): BeechStore {
  const userRef = (userId: string): DocumentReference => db.collection('users').doc(userId);

  const get = async (ref: DocumentReference) => (ambientTx ? ambientTx.get(ref) : ref.get());

  const beachRow = (id: string, d: Record<string, unknown>, codeFallback = ''): NodeRow => ({
    id,
    name: String(d.name ?? ''),
    beach_name: String(d.beach_name ?? ''),
    owner_id: String(d.owner_id ?? ''),
    code: String(d.code ?? codeFallback),
    created_at: String(d.created_at ?? ''),
    location: (d.location as string | null) ?? null,
    updated_at: (d.updated_at as string | null) ?? null,
    version: (d.version as string | number) ?? 0,
    on_shore: Boolean(d.on_shore),
    saved: Boolean(d.saved),
    pier: Boolean(d.pier),
    sections: (d.sections as string | null) ?? null,
    rating_count: (d.rating_count as string | number) ?? 0,
    rating_avg: (d.rating_avg as string | number | null) ?? null,
  });

  const store: BeechStore = {
    accounts: stubArea('accounts', FIRESTORE_NOT_IMPLEMENTED_COMMANDS) as unknown as BeechStore['accounts'],
    beaches: {
      ...stubArea('beaches', FIRESTORE_NOT_IMPLEMENTED_COMMANDS),
      // Sentinel beachCodes/{code} -> beaches/{beachId}; two point reads
      // in ONE read-only transaction (or the ambient tx), so a rename/
      // re-code between the reads cannot pair a stale sentinel with a
      // beach that no longer carries the code — same snapshot, matching
      // PG's single-statement JOIN. No query, no composite index.
      // Missing sentinel or dangling sentinel (beach deleted) reads as
      // null, matching PG.
      byCode: async (_ctx, { code: raw }) => {
        const code = normalizeCode(raw ?? '');
        if (code.length !== 6) return null;
        const readBoth = async (txGet: typeof get) => {
          const sentinel = await txGet(db.collection('beachCodes').doc(code));
          const beachId = sentinel.data()?.beachId as string | undefined;
          if (!beachId) return null;
          return txGet(db.collection('beaches').doc(beachId));
        };
        const doc = ambientTx
          ? await readBoth(get)
          : await db.runTransaction((tx) => readBoth((ref) => tx.get(ref)), { readOnly: true });
        if (!doc || !doc.exists) return null;
        return beachRow(doc.id, doc.data() as Record<string, unknown>, code);
      },
      // Point read of beaches/{beachId}; same projection as byCode.
      // Empty/slash ids read as null, matching PG's no-row result —
      // Firestore doc() would throw on '' and treat 'a/b' as a path.
      byId: async (_ctx, { beachId }) => {
        if (!beachId || beachId.includes('/')) return null;
        const doc = await get(db.collection('beaches').doc(beachId));
        if (!doc.exists) return null;
        return beachRow(doc.id, doc.data() as Record<string, unknown>);
      },
      // Delete the favorite, flip starFirst.active off (at preserved),
      // decrement the beach stars counter — one tx, reads first. Counter
      // moves only when a favorite actually existed, so a repeat unstar
      // is a no-op exactly as on Postgres. Write set: <=3 docs.
      unstar: async (_ctx, { userId, beachId }) => {
        if (!userId || userId.includes('/') || !beachId || beachId.includes('/')) return;
        const favRef = userRef(userId).collection('favorites').doc(beachId);
        const firstRef = userRef(userId).collection('starFirst').doc(beachId);
        const beachRef = db.collection('beaches').doc(beachId);
        const apply = async (tx: Transaction): Promise<void> => {
          const [fav, first, beach] = await tx.getAll(favRef, firstRef, beachRef);
          if (fav.exists) tx.delete(favRef);
          if (first.exists && (first.data() as { active?: boolean }).active !== false) {
            tx.update(firstRef, { active: false });
          }
          if (fav.exists && beach.exists) {
            // No clamp at 0: the counter is exact, and a negative value
            // is drift reconciliation must see, not silently mask.
            const stars = Number((beach.data() as { stars?: number }).stars ?? 0);
            tx.update(beachRef, { stars: stars - 1 });
          }
        };
        if (ambientTx) return apply(ambientTx);
        try {
          await db.runTransaction(apply);
        } catch (e) {
          throw mapAborted(e, 'beaches.unstar');
        }
      },
      // Favorites newest-first (cap 200, as PG), beach docs batch-read in
      // favorite order; a favorite whose beach is gone is skipped (PG's
      // JOIN drops it the same way). PG applies LIMIT 200 after the JOIN,
      // so page through favorites until 200 existing beaches are
      // collected or favorites run out — capping the favorites read at
      // 200 first would return fewer than PG when a gone beach sits in
      // the newest 200.
      listFavorites: async (_ctx, { userId }) => {
        if (!userId || userId.includes('/')) return [];
        const rows: NodeRow[] = [];
        let q = userRef(userId).collection('favorites').orderBy('createdAt', 'desc').limit(200);
        for (;;) {
          const snap = ambientTx ? await ambientTx.get(q) : await q.get();
          if (!snap.docs.length) break;
          const refs = snap.docs.map((d) => db.collection('beaches').doc(d.id));
          const docs = ambientTx ? await ambientTx.getAll(...refs) : await db.getAll(...refs);
          for (const d of docs) {
            if (d.exists && rows.length < 200) rows.push(beachRow(d.id, d.data() as Record<string, unknown>));
          }
          if (rows.length >= 200 || snap.docs.length < 200) break;
          q = userRef(userId)
            .collection('favorites')
            .orderBy('createdAt', 'desc')
            .startAfter(snap.docs[snap.docs.length - 1])
            .limit(200);
        }
        return rows;
      },
    } as BeechStore['beaches'],
    economy: stubArea('economy') as unknown as BeechStore['economy'],
    money: {
      ...stubArea('money'),
      // Missing user -> {0, 0}: deliberate contract, see store.ts.
      balance: async (_ctx, { userId }) => {
        const doc = await get(userRef(userId));
        const d = (doc.data() ?? {}) as UserMoney;
        return { creditCents: Number(d.creditCents ?? 0), debtCents: Number(d.debtCents ?? 0) };
      },
      // Debt first, credit the rest, log the credited delta — the
      // bucksDb.creditBalance semantics. Write set: user doc + <=1 ledger
      // doc + <=1 receipt doc. Missing user -> 0, no writes (receipt
      // included, so a later real credit with the same requestId is not
      // suppressed). Non-positive cents -> 0, no writes.
      credit: async (ctx, { userId, cents, kind, ref }) => {
        if (cents <= 0) return 0;
        if (!Number.isInteger(cents)) {
          throw new StoreError('conflict', `money.credit cents must be integer cents, got ${cents}`);
        }
        const payloadDigest = sha256(
          JSON.stringify({ op: 'money.credit', actorId: ctx.actorId ?? null, userId, cents, kind, ref }),
        );
        const receiptRef = ctx.requestId
          ? userRef(userId).collection('receipts').doc(sha256(ctx.requestId))
          : null;
        // Minted before the transaction so callback re-runs are stable.
        const ledgerRef = userRef(userId)
          .collection('creditLedger')
          .doc(logId(ctx.now, ctx.requestId ?? randomUUID()));

        const apply = async (tx: Transaction): Promise<number> => {
          const [userDoc, receiptDoc] = receiptRef
            ? await tx.getAll(userRef(userId), receiptRef)
            : [await tx.get(userRef(userId)), null];
          if (receiptDoc?.exists) {
            const r = receiptDoc.data() as { payloadDigest?: string; delta?: number };
            if (r.payloadDigest !== payloadDigest) {
              throw new StoreError('conflict', 'money.credit requestId replayed with a different payload');
            }
            return Number(r.delta ?? 0);
          }
          if (!userDoc.exists) return 0;
          const d = userDoc.data() as UserMoney;
          const creditCents = Number(d.creditCents ?? 0);
          const debtCents = Number(d.debtCents ?? 0);
          const recovered = Math.min(debtCents, cents);
          const delta = cents - recovered;
          tx.update(userRef(userId), {
            creditCents: creditCents + delta,
            debtCents: debtCents - recovered,
          });
          if (delta > 0) {
            tx.set(ledgerRef, { kind, amountCents: delta, ref, createdAt: ctx.now });
          }
          if (receiptRef) {
            tx.set(receiptRef, {
              op: 'money.credit',
              actorId: ctx.actorId ?? null,
              payloadDigest,
              delta,
              cents,
              kind,
              ref,
              createdAt: ctx.now,
            });
          }
          return delta;
        };
        if (ambientTx) return apply(ambientTx);
        try {
          return await db.runTransaction(apply);
        } catch (e) {
          throw mapAborted(e, 'money.credit');
        }
      },
    } as BeechStore['money'],
    merch: stubArea('merch') as unknown as BeechStore['merch'],
    pets: stubArea('pets') as unknown as BeechStore['pets'],
    comms: stubArea('comms') as unknown as BeechStore['comms'],
    readModels: {
      ...stubArea('readModels', FIRESTORE_NOT_IMPLEMENTED_COMMANDS),
      // Point read of the deterministic vote doc; slash/empty ids read
      // as no vote, matching PG's no-row result.
      myVote: async (_ctx: CommandContext, { itemId, userId }: { itemId: string; userId: string }) => {
        if (!itemId || itemId.includes('/') || !userId || userId.includes('/')) return false;
        const doc = await get(db.collection('items').doc(itemId).collection('votes').doc(userId));
        return doc.exists;
      },
    } as unknown as BeechStore['readModels'],
    admin: stubArea('admin') as unknown as BeechStore['admin'],
    // One runTransaction; the callback may re-run under contention, so it
    // obeys the purity contract in store.ts. Nested transact joins the
    // ambient transaction (pg.ts semantics).
    // Composition caveat (unlike PG): two money.credit calls for the
    // SAME user inside one transact fail on Firestore — the second
    // credit reads the user doc after the first wrote it, and Firestore
    // transactions require all reads before all writes. Combine them
    // into one credit, or read everything first; sequential same-doc
    // commands do not compose here the way they do on Postgres.
    transact: async <T>(fn: (uow: UnitOfWork) => Promise<T>): Promise<T> => {
      if (ambientTx) return fn(store);
      try {
        return await db.runTransaction((tx) => fn(createFirestoreStore(db, tx)));
      } catch (e) {
        throw mapAborted(e, 'transact');
      }
    },
    close: () => db.terminate(),
  };
  return store;
}

/** Open a Firestore client from explicit env. Only called when
    DATA_BACKEND=firestore (factory.ts lazy-imports this module), so the
    Postgres boot path never loads the Firestore/gRPC stack. */
export async function openFirestoreFromEnv(env: NodeJS.ProcessEnv): Promise<Firestore> {
  // Explicit only: no GOOGLE_CLOUD_PROJECT fallback — ambient project
  // env must never silently select the database (prod-safety).
  const projectId = env.FIRESTORE_PROJECT_ID;
  const databaseId = env.FIRESTORE_DATABASE_ID;
  if (!projectId || !databaseId) {
    throw new Error('DATA_BACKEND=firestore requires explicit FIRESTORE_PROJECT_ID and FIRESTORE_DATABASE_ID');
  }
  // Defense in depth, mirroring the Stage 1 proof script: production
  // has no Firestore database until the Stage 5 cutover decision, so
  // refuse beech-prod outright even when explicitly configured.
  // Removing this guard is part of that decision.
  if (projectId === 'beech-prod') {
    throw new Error('refusing to open Firestore against beech-prod until the Stage 5 cutover decision');
  }
  const { Firestore } = await import('@google-cloud/firestore');
  return new Firestore({ projectId, databaseId });
}
