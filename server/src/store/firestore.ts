// Firestore BeechStore exemplars (plan §12 Stage 1, tracking issue #330):
// beaches.byCode/byId (shore reads), money.balance, money.credit/clawBack
// (debt-first credit + ledger), wave 2 beaches.unstar/listFavorites and
// readModels.myVote, wave 3 comms (inbox/inboxSummary/markRead/
// appendInbox/foldDay/block/unblock/listBlocks/isBlocked/reportNote)
// and beaches.star — implemented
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
// - users/{userId}.inboxSeq / .unreadInboxCount: per-recipient monotonic
//   sequence + unread counter (plan §3.3/§4.4). The counter EXCLUDES
//   blocked actors' entries, matching Postgres' summary query; block/
//   unblock adjust it in the same tx by that actor's unread count, and
//   every inbox writer maintains it by visible-unread delta (a fold
//   whose actor changes to/from a blocked actor moves it too).
// - users/{userId}/inbox/{fold_{kind}_{beachId}_{day} | seq_{padded}}:
//   { seq, kind, actorId, beachId, day, itemId, shells, noteId, count,
//     payload, createdAt, readAt, pushedAt }. Fold identity is the doc
//   ID (deterministic, plan §4.2); a repeat fold takes a fresh seq, so
//   ordering and markRead(upToSeq) keep Postgres' id-bump semantics and
//   an old client's ack never covers a fold that landed after its page.
//   List order is seq desc (index inbox(seq desc), Appendix C); blocked
//   actors are filtered before the page limit (§2.7) by paging past
//   them. Trim (read+180d / newest 500) is a prune job, not list-time;
//   the prune job must drop unreadInboxCount by the visible
//   (non-blocked) share of any unread entries it deletes, in the same
//   step, or the summary overstates unread after the first prune.
// - users/{userId}/blocks/{blockedId}: { createdAt } (sampled after the
//   serializing read-set, ctx.nowAfterLock — listBlocks orders by it);
//   block also reads users/{userId}/private/pushState in-tx so it
//   serializes against a push claim/recheck (the PG push lock), and
//   deletes the blocked owner's pending neighborRequests.
// - neighborRequests/{fromBeach}_{side}: shape commitment — each doc
//   carries fromOwnerId/toOwnerId, the denormalized owner ids of the
//   from/to beaches. Request creation must write them and the migrator
//   must populate them (registry.ts neighbor_requests note), else
//   block's cleanup query matches nothing and silently no-ops.
// - notes/{noteId}: { fromId, toId, beachId, body, quick, createdAt,
//   hiddenAt, legacyId }; reports/{hash(reporterId_noteId)}.
// Composite indexes these queries need (Appendix C, generated from the
// query inventory): inbox(readAt, seq) for markRead, inbox(actorId,
// readAt) for block/unblock counter adjustment,
// neighborRequests(toOwnerId, fromOwnerId) for block cleanup;
// inbox(seq desc) and notes(legacyId) are single-field. Emulator/fake
// tests do not enforce indexes — fresh indexed staging DB proves them
// (plan §10).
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
import type { BeechStore, CommandContext, InboxEntry, InboxSummary, UnitOfWork } from './store.js';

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

  // --- comms helpers (wave 3) ---
  type Doc = Record<string, unknown>;
  const inboxCol = (userId: string) => userRef(userId).collection('inbox');
  const blocksCol = (userId: string) => userRef(userId).collection('blocks');
  const foldId = (kind: string, beachId: string, day: string) => `fold_${kind}_${beachId}_${day}`;
  const validId = (id: string) => !!id && !id.includes('/');

  /** Drop undefined fields (recursively) from a payload: JSON.stringify
      drops them on Postgres, but the Firestore client rejects undefined
      values (no ignoreUndefinedProperties) — e.g. neighbor_linked's
      { code: undefined } when the actor's beach is gone. */
  const stripUndefined = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map((el) => (el === undefined ? null : stripUndefined(el))); // JSON parity
    if (v !== null && typeof v === 'object') {
      const out: Doc = {};
      for (const [k, val] of Object.entries(v as Doc)) {
        if (val !== undefined) out[k] = stripUndefined(val);
      }
      return out;
    }
    return v;
  };

  /** Blocked actor ids for a recipient, read through tx when composing. */
  const blockedSet = async (userId: string, tx?: Transaction): Promise<Set<string>> => {
    const snap = tx ? await tx.get(blocksCol(userId)) : ambientTx ? await ambientTx.get(blocksCol(userId)) : await blocksCol(userId).get();
    return new Set(snap.docs.map((d) => d.id));
  };

  /** Newest visible entry (blocked filtered before limit, §2.7): page
      seq-desc past blocked actors until one visible entry or the end. */
  const latestVisible = async (
    userId: string,
    blocked: Set<string>,
    tx?: Transaction,
  ): Promise<{ id: number; kind: string; actorId: string | null } | null> => {
    let q = inboxCol(userId).orderBy('seq', 'desc').limit(30);
    for (;;) {
      const snap = tx ? await tx.get(q) : ambientTx ? await ambientTx.get(q) : await q.get();
      if (!snap.docs.length) return null;
      for (const d of snap.docs) {
        const v = d.data() as Doc;
        const actorId = (v.actorId as string | null) ?? null;
        if (actorId && blocked.has(actorId)) continue;
        return { id: Number(v.seq), kind: String(v.kind), actorId };
      }
      if (snap.docs.length < 30) return null;
      q = inboxCol(userId).orderBy('seq', 'desc').startAfter(snap.docs[snap.docs.length - 1]).limit(30);
    }
  };

  const summaryOf = async (userId: string): Promise<InboxSummary> => {
    if (!validId(userId)) return { unread: 0, latest: null };
    const [userDoc, blocked] = await Promise.all([get(userRef(userId)), blockedSet(userId)]);
    const unread = Number((userDoc.data() as Doc | undefined)?.unreadInboxCount ?? 0);
    const latest = await latestVisible(userId, blocked);
    let name: string | null = null;
    if (latest?.actorId && validId(latest.actorId)) {
      const actor = await get(userRef(latest.actorId));
      name = actor.exists ? String((actor.data() as Doc).name ?? '').trim() || null : null;
    }
    return { unread, latest: latest ? { id: latest.id, kind: latest.kind, name } : null };
  };

  /** Plan an inbox write inside a tx whose reads are already done:
      allocate the next seq, compute the visible-unread delta, and
      return the writes. `existing` is the fold doc being updated, or
      null for a fresh entry. Counter/seq live on the recipient doc,
      so concurrent inbox writers to one recipient serialize there —
      the same doc money.credit contends on (plan §4.4 shape). */
  const planInboxWrite = (a: {
    userId: string;
    userData: Doc;
    existing: Doc | null;
    ref: DocumentReference;
    fields: Doc;
    actorId: string | null;
    blocked: Set<string>;
    now: number;
  }): { seq: number; apply: (tx: Transaction) => void } => {
    const seq = Number(a.userData.inboxSeq ?? 0) + 1;
    const wasVisibleUnread =
      a.existing !== null &&
      (a.existing.readAt ?? null) === null &&
      !((a.existing.actorId as string | null) && a.blocked.has(a.existing.actorId as string));
    const isVisibleUnread = !(a.actorId && a.blocked.has(a.actorId));
    const unread = Number(a.userData.unreadInboxCount ?? 0) + (isVisibleUnread ? 1 : 0) - (wasVisibleUnread ? 1 : 0);
    return {
      seq,
      apply: (tx) => {
        tx.update(userRef(a.userId), { inboxSeq: seq, unreadInboxCount: unread });
        tx.set(a.ref, {
          payload: {},
          ...(a.existing ?? {}),
          ...a.fields,
          seq,
          actorId: a.actorId,
          count: a.existing ? Number(a.existing.count ?? 1) + 1 : 1,
          createdAt: a.now,
          readAt: null,
          pushedAt: a.existing ? ((a.existing.pushedAt as number | null) ?? null) : null,
        });
      },
    };
  };

  const runTx = async <T>(what: string, apply: (tx: Transaction) => Promise<T>): Promise<T> => {
    if (ambientTx) return apply(ambientTx);
    try {
      return await db.runTransaction(apply);
    } catch (e) {
      throw mapAborted(e, what);
    }
  };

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
      // Star: favorite + starFirst + beach stars counter + folded owner
      // inbox row, one tx (PG: one statement). Fold only on first-ever
      // star, suppressed when the owner blocked the starrer; re-star
      // after unstar restores favorite/counter/active but never
      // re-notifies. Write set: <=5 docs.
      star: async (ctx, { userId, beachId, ownerId, day }) => {
        if (!validId(userId) || !validId(beachId) || !validId(ownerId)) return;
        const favRef = userRef(userId).collection('favorites').doc(beachId);
        const firstRef = userRef(userId).collection('starFirst').doc(beachId);
        const beachRef = db.collection('beaches').doc(beachId);
        const foldRef = inboxCol(ownerId).doc(foldId('star', beachId, day));
        await runTx('beaches.star', async (tx) => {
          const [fav, first, beach, owner, blocked, fold] = await Promise.all([
            tx.get(favRef),
            tx.get(firstRef),
            tx.get(beachRef),
            tx.get(userRef(ownerId)),
            blockedSet(ownerId, tx),
            tx.get(foldRef),
          ]);
          if (!fav.exists) tx.set(favRef, { createdAt: ctx.now });
          if (!first.exists) tx.set(firstRef, { at: ctx.now, active: true });
          else if ((first.data() as Doc).active === false) tx.update(firstRef, { active: true });
          if (!fav.exists && beach.exists) {
            tx.update(beachRef, { stars: Number((beach.data() as Doc).stars ?? 0) + 1 });
          }
          if (!first.exists && owner.exists && !blocked.has(userId)) {
            planInboxWrite({
              userId: ownerId,
              userData: owner.data() as Doc,
              existing: fold.exists ? (fold.data() as Doc) : null,
              ref: foldRef,
              fields: { kind: 'star', beachId, day, itemId: null, shells: null, noteId: null },
              actorId: userId,
              blocked,
              now: ctx.now,
            }).apply(tx);
          }
        });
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
    economy: stubArea('economy', FIRESTORE_NOT_IMPLEMENTED_COMMANDS) as unknown as BeechStore['economy'],
    money: {
      ...stubArea('money', FIRESTORE_NOT_IMPLEMENTED_COMMANDS),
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
      // Bucks back out: take what's there, remainder becomes debt, log
      // the taken part — pgClawBack semantics. Write set: user doc + <=1
      // ledger doc + <=1 receipt doc. Missing user: no writes (PG's
      // statement matches no row), receipt included.
      clawBack: async (ctx, { userId, cents, kind, ref }) => {
        if (cents <= 0) return;
        if (!Number.isInteger(cents)) {
          throw new StoreError('conflict', `money.clawBack cents must be integer cents, got ${cents}`);
        }
        const payloadDigest = sha256(
          JSON.stringify({ op: 'money.clawBack', actorId: ctx.actorId ?? null, userId, cents, kind, ref }),
        );
        const receiptRef = ctx.requestId
          ? userRef(userId).collection('receipts').doc(sha256(ctx.requestId))
          : null;
        const ledgerRef = userRef(userId)
          .collection('creditLedger')
          .doc(logId(ctx.now, ctx.requestId ?? randomUUID()));
        const apply = async (tx: Transaction): Promise<void> => {
          const [userDoc, receiptDoc] = receiptRef
            ? await tx.getAll(userRef(userId), receiptRef)
            : [await tx.get(userRef(userId)), null];
          if (receiptDoc?.exists) {
            const r = receiptDoc.data() as { payloadDigest?: string };
            if (r.payloadDigest !== payloadDigest) {
              throw new StoreError('conflict', 'money.clawBack requestId replayed with a different payload');
            }
            return;
          }
          if (!userDoc.exists) return;
          const d = userDoc.data() as UserMoney;
          const creditCents = Number(d.creditCents ?? 0);
          const debtCents = Number(d.debtCents ?? 0);
          const taken = Math.min(creditCents, cents);
          tx.update(userRef(userId), {
            creditCents: creditCents - taken,
            debtCents: debtCents + cents - taken,
          });
          if (taken > 0) {
            tx.set(ledgerRef, { kind, amountCents: -taken, ref, createdAt: ctx.now });
          }
          if (receiptRef) {
            tx.set(receiptRef, {
              op: 'money.clawBack', actorId: ctx.actorId ?? null,
              payloadDigest, cents, kind, ref, createdAt: ctx.now,
            });
          }
        };
        if (ambientTx) return apply(ambientTx);
        try {
          await db.runTransaction(apply);
        } catch (e) {
          throw mapAborted(e, 'money.clawBack');
        }
      },
    } as BeechStore['money'],
    merch: stubArea('merch') as unknown as BeechStore['merch'],
    pets: stubArea('pets') as unknown as BeechStore['pets'],
    comms: {
      ...stubArea('comms'),
      // Seq-desc page, blocked filtered before the limit by paging past
      // them (§2.7); actor/beach/note names batch-read (plan §4.3: names
      // not denormalized). No trim here — prune job (plan §4.6).
      inbox: async (_ctx, { userId, beforeSeq = 0, limit = 30 }) => {
        if (!validId(userId)) return { unread: 0, latest: null, entries: [] };
        const blocked = await blockedSet(userId);
        const docs: { id: string; data: Doc }[] = [];
        let q = inboxCol(userId).orderBy('seq', 'desc').limit(60);
        if (beforeSeq > 0) q = inboxCol(userId).where('seq', '<', beforeSeq).orderBy('seq', 'desc').limit(60);
        for (;;) {
          const snap = ambientTx ? await ambientTx.get(q) : await q.get();
          if (!snap.docs.length) break;
          for (const d of snap.docs) {
            const v = d.data() as Doc;
            const actorId = (v.actorId as string | null) ?? null;
            if (actorId && blocked.has(actorId)) continue;
            if (docs.length < limit) docs.push({ id: d.id, data: v });
          }
          if (docs.length >= limit || snap.docs.length < 60) break;
          q = inboxCol(userId).orderBy('seq', 'desc').startAfter(snap.docs[snap.docs.length - 1]).limit(60);
          if (beforeSeq > 0) q = inboxCol(userId).where('seq', '<', beforeSeq).orderBy('seq', 'desc').startAfter(snap.docs[snap.docs.length - 1]).limit(60);
        }
        const refs = new Map<string, DocumentReference>();
        const want = (path: string, ref: DocumentReference) => refs.set(path, ref);
        for (const { data: v } of docs) {
          const actorId = v.actorId as string | null;
          const beachId = v.beachId as string | null;
          const noteId = v.noteId as string | null;
          if (actorId && validId(actorId)) {
            want(`users/${actorId}`, userRef(actorId));
            want(`beaches/${actorId}`, db.collection('beaches').doc(actorId));
          }
          if (beachId && validId(beachId)) want(`beaches/${beachId}`, db.collection('beaches').doc(beachId));
          if (noteId && validId(noteId)) want(`notes/${noteId}`, db.collection('notes').doc(noteId));
        }
        const refList = [...refs.entries()];
        const snaps = refList.length
          ? ambientTx
            ? await ambientTx.getAll(...refList.map(([, r]) => r))
            : await db.getAll(...refList.map(([, r]) => r))
          : [];
        const byPath = new Map(refList.map(([path], i) => [path, snaps[i]]));
        const entries: InboxEntry[] = docs.map(({ data: v }) => {
          const actorId = (v.actorId as string | null) ?? null;
          const beachId = (v.beachId as string | null) ?? null;
          const noteId = (v.noteId as string | null) ?? null;
          const actor = actorId ? byPath.get(`users/${actorId}`) : undefined;
          const home = actorId ? byPath.get(`beaches/${actorId}`) : undefined;
          const beach = beachId ? byPath.get(`beaches/${beachId}`) : undefined;
          const note = noteId ? byPath.get(`notes/${noteId}`) : undefined;
          const noteData = note?.exists ? (note.data() as Doc) : null;
          return {
            id: Number(v.seq),
            kind: String(v.kind),
            from: actorId
              ? {
                  name: actor?.exists ? String((actor.data() as Doc).name ?? '').trim() || 'Someone' : 'Someone',
                  code: home?.exists ? String((home.data() as Doc).code ?? '') || null : null,
                }
              : null,
            beach: beach?.exists
              ? { code: String((beach.data() as Doc).code ?? ''), name: String((beach.data() as Doc).beach_name ?? '') || null }
              : null,
            beachId,
            item: (v.itemId as string | null) ?? null,
            shells: v.shells === null || v.shells === undefined ? null : Number(v.shells),
            // A deleted note doc reads as note: null, matching PG's
            // ON DELETE SET NULL (the entry's noteId dangles here).
            note:
              noteId && noteData && noteData.legacyId !== undefined && noteData.legacyId !== null
                ? noteData.hiddenAt
                  ? { id: Number(noteData.legacyId), removed: true as const }
                  : { id: Number(noteData.legacyId), text: (noteData.body as string | null) ?? null }
                : null,
            count: Number(v.count ?? 1),
            payload: (v.payload as Record<string, unknown>) ?? {},
            at: Number(v.createdAt),
            read: (v.readAt ?? null) !== null,
          };
        });
        return { ...(await summaryOf(userId)), entries };
      },
      inboxSummary: async (_ctx, { userId }) => summaryOf(userId),
      // Mark every unread entry with seq <= upToSeq read and drop the
      // counter by the visible (non-blocked) share. A fold that landed
      // after the client's page has a higher seq and is not touched.
      // Batches of <=499 marks + counter (<=500 writes per tx), looping
      // until done: keep-500 bounds the inbox only once the prune job
      // has run, so >500 unread is reachable and a single capped batch
      // would silently leave the remainder unread (PG marks all). The
      // loop is capped at the inboxSeq observed at start, so a
      // future-dated ack cannot swallow arrivals after the call began
      // (they take seqs above the cap; a fold of an acked entry also
      // moves above it). Block/unblock between batches stays exact:
      // each batch recomputes the visible share against the current
      // blocked set, and the counter write serializes on the user doc.
      // Composed into an ambient transact, batches cannot commit
      // separately, so all pages are read before any write in the one
      // tx (write set then bounded by the caller's composition).
      markRead: async (ctx, { userId, upToSeq }) => {
        if (!validId(userId)) return { unread: 0, latest: null };
        const MARK_BATCH = 499;
        const unreadQuery = (cap: number) =>
          inboxCol(userId).where('readAt', '==', null).where('seq', '<=', cap).orderBy('seq', 'asc');
        if (ambientTx) {
          return runTx('comms.markRead', async (tx) => {
            const [userDoc, blocked] = await Promise.all([tx.get(userRef(userId)), blockedSet(userId, tx)]);
            const seqAtStart = (userDoc.data() as Doc | undefined)?.inboxSeq;
            const cap = seqAtStart === undefined ? upToSeq : Math.min(upToSeq, Number(seqAtStart));
            const docs: { ref: DocumentReference; data: Doc }[] = [];
            let q = unreadQuery(cap).limit(MARK_BATCH);
            for (;;) {
              const snap = await tx.get(q);
              for (const d of snap.docs) docs.push({ ref: d.ref, data: d.data() as Doc });
              if (snap.docs.length < MARK_BATCH) break;
              q = unreadQuery(cap).startAfter(snap.docs[snap.docs.length - 1]).limit(MARK_BATCH);
            }
            const latest = await latestVisible(userId, blocked, tx);
            let name: string | null = null;
            if (latest?.actorId && validId(latest.actorId)) {
              const actor = await tx.get(userRef(latest.actorId));
              name = actor.exists ? String((actor.data() as Doc).name ?? '').trim() || null : null;
            }
            let visible = 0;
            for (const d of docs) {
              const actorId = d.data.actorId as string | null;
              if (!(actorId && blocked.has(actorId))) visible++;
              tx.update(d.ref, { readAt: ctx.now });
            }
            const unread = Number((userDoc.data() as Doc | undefined)?.unreadInboxCount ?? 0) - visible;
            if (userDoc.exists && visible > 0) tx.update(userRef(userId), { unreadInboxCount: unread });
            return { unread, latest: latest ? { id: latest.id, kind: latest.kind, name } : null };
          });
        }
        const userAtStart = await get(userRef(userId));
        const seqAtStart = (userAtStart.data() as Doc | undefined)?.inboxSeq;
        const cap = seqAtStart === undefined ? upToSeq : Math.min(upToSeq, Number(seqAtStart));
        for (;;) {
          const marked = await runTx('comms.markRead', async (tx) => {
            const [userDoc, blocked, unreadSnap] = await Promise.all([
              tx.get(userRef(userId)),
              blockedSet(userId, tx),
              tx.get(unreadQuery(cap).limit(MARK_BATCH)),
            ]);
            let visible = 0;
            for (const d of unreadSnap.docs) {
              const actorId = (d.data() as Doc).actorId as string | null;
              if (!(actorId && blocked.has(actorId))) visible++;
              tx.update(d.ref, { readAt: ctx.now });
            }
            if (userDoc.exists && visible > 0) {
              const unread = Number((userDoc.data() as Doc).unreadInboxCount ?? 0) - visible;
              tx.update(userRef(userId), { unreadInboxCount: unread });
            }
            return unreadSnap.docs.length;
          });
          if (marked < MARK_BATCH) break;
        }
        return summaryOf(userId);
      },
      appendInbox: async (ctx, { userId, kind, actorId, beachId, payload = {} }) => {
        if (!validId(userId)) throw new StoreError('conflict', 'comms.appendInbox recipient id is not a document id');
        await runTx('comms.appendInbox', async (tx) => {
          const [userDoc, blocked] = await Promise.all([tx.get(userRef(userId)), blockedSet(userId, tx)]);
          if (!userDoc.exists) throw new StoreError('not-found', 'comms.appendInbox recipient does not exist');
          const userData = userDoc.data() as Doc;
          const seq = Number(userData.inboxSeq ?? 0) + 1;
          planInboxWrite({
            userId,
            userData,
            existing: null,
            ref: inboxCol(userId).doc(`seq_${String(seq).padStart(12, '0')}`),
            fields: { kind, beachId, day: null, itemId: null, shells: null, noteId: null, payload: stripUndefined(payload) },
            actorId,
            blocked,
            now: ctx.now,
          }).apply(tx);
        });
      },
      foldDay: async (ctx, { userId, kind, actorId, beachId, day, respectBlock = false }) => {
        if (!validId(userId) || !validId(beachId)) return;
        const ref = inboxCol(userId).doc(foldId(kind, beachId, day));
        await runTx('comms.foldDay', async (tx) => {
          const [userDoc, blocked, existing] = await Promise.all([
            tx.get(userRef(userId)),
            blockedSet(userId, tx),
            tx.get(ref),
          ]);
          if (!userDoc.exists) throw new StoreError('not-found', 'comms.foldDay recipient does not exist');
          if (respectBlock && actorId && blocked.has(actorId)) return;
          planInboxWrite({
            userId,
            userData: userDoc.data() as Doc,
            existing: existing.exists ? (existing.data() as Doc) : null,
            ref,
            fields: { kind, beachId, day, itemId: null, shells: null, noteId: null },
            actorId,
            blocked,
            now: ctx.now,
          }).apply(tx);
        });
      },
      reportNote: async (ctx, { userId, noteId, reason }) => {
        // PG note ids are numeric; the Firestore note doc carries the
        // same value as legacyId and is found by it until clients carry
        // doc ids (plan §3.3 numeric compat).
        const snap = ambientTx
          ? await ambientTx.get(db.collection('notes').where('legacyId', '==', noteId).limit(1))
          : await db.collection('notes').where('legacyId', '==', noteId).limit(1).get();
        const note = snap.docs[0];
        if (!note || (note.data() as Doc).toId !== userId) return 'not-found' as const;
        const ref = db.collection('reports').doc(sha256(`${userId}_${note.id}`));
        await runTx('comms.reportNote', async (tx) => {
          const existing = await tx.get(ref);
          if (!existing.exists) {
            tx.set(ref, { reporterId: userId, noteId: note.id, reason: reason.slice(0, 200), createdAt: ctx.now });
          }
        });
        return 'reported' as const;
      },
      // Block doc + unread counter drop + pending neighbor requests
      // deleted, one tx; pushState read serializes against push claim/
      // recheck (PG push lock). Repeat block is a no-op for the counter
      // (already excluded) but still sweeps requests, as PG does.
      block: async (ctx, { userId, blockedId }) => {
        if (!validId(userId) || !validId(blockedId)) return;
        const ref = blocksCol(userId).doc(blockedId);
        await runTx('comms.block', async (tx) => {
          const [existing, userDoc, unreadSnap, requests] = await Promise.all([
            tx.get(ref),
            tx.get(userRef(userId)),
            tx.get(inboxCol(userId).where('actorId', '==', blockedId).where('readAt', '==', null)),
            tx.get(db.collection('neighborRequests').where('toOwnerId', '==', userId).where('fromOwnerId', '==', blockedId)),
            tx.get(userRef(userId).collection('private').doc('pushState')),
          ]);
          for (const r of requests.docs) tx.delete(r.ref);
          if (existing.exists) return;
          // Sampled after the serializing read-set (pushState), as PG
          // sampled clock() after the push lock: listBlocks orders by
          // createdAt, so it reflects lock acquisition, not call time.
          tx.set(ref, { createdAt: ctx.nowAfterLock?.() ?? ctx.now });
          if (userDoc.exists && unreadSnap.docs.length) {
            const unread = Number((userDoc.data() as Doc).unreadInboxCount ?? 0) - unreadSnap.docs.length;
            tx.update(userRef(userId), { unreadInboxCount: unread });
          }
        });
      },
      unblock: async (_ctx, { userId, blockedId }) => {
        if (!validId(userId) || !validId(blockedId)) return;
        const ref = blocksCol(userId).doc(blockedId);
        await runTx('comms.unblock', async (tx) => {
          const [existing, userDoc, unreadSnap] = await Promise.all([
            tx.get(ref),
            tx.get(userRef(userId)),
            tx.get(inboxCol(userId).where('actorId', '==', blockedId).where('readAt', '==', null)),
          ]);
          if (!existing.exists) return;
          tx.delete(ref);
          if (userDoc.exists && unreadSnap.docs.length) {
            const unread = Number((userDoc.data() as Doc).unreadInboxCount ?? 0) + unreadSnap.docs.length;
            tx.update(userRef(userId), { unreadInboxCount: unread });
          }
        });
      },
      listBlocks: async (_ctx, { userId }) => {
        if (!validId(userId)) return [];
        const snap = ambientTx
          ? await ambientTx.get(blocksCol(userId).orderBy('createdAt', 'desc'))
          : await blocksCol(userId).orderBy('createdAt', 'desc').get();
        const ids = snap.docs.map((d) => d.id);
        if (!ids.length) return [];
        const refs = ids.flatMap((id) => [userRef(id), db.collection('beaches').doc(id)]);
        const docs = ambientTx ? await ambientTx.getAll(...refs) : await db.getAll(...refs);
        // A deleted blocked user drops out, matching PG's JOIN (and the
        // FK cascade that removes the block row there).
        return ids.flatMap((id, i) => {
          const user = docs[i * 2];
          if (!user.exists) return [];
          const home = docs[i * 2 + 1];
          return [
            {
              name: String((user.data() as Doc).name ?? '').trim() || 'Someone',
              code: home.exists ? String((home.data() as Doc).code ?? '') || null : null,
            },
          ];
        });
      },
      isBlocked: async (_ctx, { userId, actorId }) => {
        if (!validId(userId) || !validId(actorId)) return false;
        return (await get(blocksCol(userId).doc(actorId))).exists;
      },
    } as BeechStore['comms'],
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
