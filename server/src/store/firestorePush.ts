// Firestore push shapes (plan §4/§5.3, #330 wave 7): subscriptions,
// notify prefs, and the claim/recheck/complete claim-token steps +
// tick candidates. Dispatch stays in push.ts, outside any
// transaction; D1 semantics match Postgres: no dispatch is initiated
// on a recheck observing a block/mute/unsubscribe, an in-flight
// dispatch may complete, ambiguous outcomes are lost/never
// resubmitted (EffectOutbox loss policy).
//
// Shapes (registry.ts targets):
// - pushSubscriptions/{hash(endpoint)}: { userId, sessionHash,
//   platform, endpoint, p256dh, auth, tz, createdAt, generation } —
//   endpoint uniqueness is the doc ID; every rebind bumps generation
//   so a stale 410 deletes only the generation dispatched to.
//   Endpoint/keys are secrets, never logged.
// - users/{id}/private/pushState: { lastPushAt, claimId, claimedAt }
//   — the push lock doc: claim/recheck/complete and block/setPrefs
//   read it in-tx, so they serialize exactly as PG's push_state row
//   lock. Created by claim/setPrefs; block reads it (absent included)
//   so a concurrent claim creation conflicts and retries.
// - users/{id}/private/notifyPrefs: { gifts, neighbors, invites,
//   beach, news }; absent reads as all on.
// - users/{id}/pushClaims/{claimId}: { claimedAt, state, inboxIds
//   (per-recipient seqs), dispatchStartedAt, completedAt, targets,
//   submitted, gone, failed, unknown }. Targets carry endpoint
//   snapshots only while dispatching; cleared on every terminal
//   transition. Field-presence obligation: lifecycle stamps are
//   explicit nulls, never omitted.
// - Inbox due rows are pushedAt == null (explicit null on every
//   entry — the migrator and inbox writers must never omit it, or
//   the collection-group candidate scan and the claim query silently
//   miss the entry).
//
// Indexes: pushSubscriptions(userId, createdAt), CG inbox(pushedAt,
// kind), CG private(claimId) for stale-claim candidates (single-field
// inequality; claimedAt is filtered in app — Firestore rejects
// inequalities on two fields in one query),
// inbox(pushedAt, seq) for the recheck row re-read. Emulator/fake
// tests do not enforce indexes — fresh indexed staging DB proves
// them (plan §10).

import type { DocumentReference, Firestore, Transaction } from '@google-cloud/firestore';
import {
  PUSH_CLAIM_STALE_MS, PUSH_EVERY_MS, PUSHED_KINDS, isQuiet, visiblePushRows,
} from '../pushRules.js';
import type {
  ClaimPushResult, Comms, NotifyPrefs, PushTarget, RecheckPushResult,
} from './store.js';
import { StoreError } from './types.js';

export interface FirestorePushDeps {
  ambientTx?: Transaction;
  runTx: <T>(what: string, apply: (tx: Transaction) => Promise<T>) => Promise<T>;
  get: (ref: DocumentReference) => Promise<{ exists: boolean; data: () => unknown }>;
  userRef: (userId: string) => DocumentReference;
  sha256: (s: string) => string;
  blockedSet: (userId: string, tx?: Transaction) => Promise<Set<string>>;
  inboxCol: (userId: string) => ReturnType<DocumentReference['collection']>;
  validId: (id: string) => boolean;
}

type Doc = Record<string, unknown>;
type PushCommands = Pick<
  Comms,
  'subscribePush' | 'unsubscribePush' | 'notifyPrefs' | 'setNotifyPrefs' |
  'claimPush' | 'recheckPush' | 'completePush' | 'pushCandidates'
>;

interface SubDoc {
  ref: DocumentReference;
  id: string;
  data: Doc;
  target: PushTarget & { tz: string };
  sessionHash: string;
}

export function firestorePush(db: Firestore, deps: FirestorePushDeps): PushCommands {
  const { ambientTx, runTx, get, userRef, sha256, blockedSet, inboxCol, validId } = deps;
  const pushStateRef = (userId: string) => userRef(userId).collection('private').doc('pushState');
  const notifyPrefsRef = (userId: string) => userRef(userId).collection('private').doc('notifyPrefs');
  const pushClaimsCol = (userId: string) => userRef(userId).collection('pushClaims');
  const subsCol = () => db.collection('pushSubscriptions');
  const subRef = (endpoint: string) => subsCol().doc(sha256(endpoint));

  const prefsOf = (d: Doc | undefined): NotifyPrefs => ({
    gifts: (d?.gifts as boolean | undefined) ?? true,
    neighbors: (d?.neighbors as boolean | undefined) ?? true,
    invites: (d?.invites as boolean | undefined) ?? true,
    beach: (d?.beach as boolean | undefined) ?? true,
    news: (d?.news as boolean | undefined) ?? true,
  });

  const subOf = (id: string, ref: DocumentReference, d: Doc): SubDoc => ({
    ref,
    id,
    data: d,
    sessionHash: String(d.sessionHash ?? ''),
    target: {
      id,
      platform: String(d.platform) as PushTarget['platform'],
      endpoint: String(d.endpoint),
      p256dh: (d.p256dh as string | null) ?? null,
      auth: (d.auth as string | null) ?? null,
      generation: Number(d.generation ?? 0),
      createdAt: Number(d.createdAt ?? 0),
      tz: String(d.tz ?? 'UTC'),
    },
  });

  /** The player's subscriptions with a live session, oldest first
      (PG ORDER BY p.id; createdAt + doc id is the Firestore order —
      migrated rows keep createdAt, so same-ms ties may order
      differently than PG's row ids). Session generation is not
      checked, matching PG's join. */
  const liveSubs = async (userId: string, now: number, tx?: Transaction): Promise<SubDoc[]> => {
    const q = subsCol().where('userId', '==', userId);
    const snap = tx ? await tx.get(q) : ambientTx ? await ambientTx.get(q) : await q.get();
    const subs = snap.docs
      .map((d) => subOf(d.id, d.ref, d.data() as Doc))
      .sort((x, y) =>
        Number(x.data.createdAt ?? 0) - Number(y.data.createdAt ?? 0) ||
        (x.id < y.id ? -1 : x.id > y.id ? 1 : 0));
    if (!subs.length) return [];
    const refs = subs.map((s) => db.collection('sessions').doc(s.sessionHash));
    const sessions = tx ? await tx.getAll(...refs) : ambientTx ? await ambientTx.getAll(...refs) : await db.getAll(...refs);
    return subs.filter((s, i) => {
      const sess = sessions[i];
      if (!sess.exists) return false;
      const d = sess.data() as Doc;
      return d.userId === userId && Number(d.expiresAt ?? 0) > now;
    });
  };

  interface DueRow {
    ref: DocumentReference;
    seq: number;
    kind: string;
    actorId: string | null;
    readAt: number | null;
    createdAt: number;
  }
  const dueRows = async (userId: string, tx?: Transaction): Promise<DueRow[]> => {
    const q = inboxCol(userId).where('pushedAt', '==', null).orderBy('seq', 'asc');
    const snap = tx ? await tx.get(q) : ambientTx ? await ambientTx.get(q) : await q.get();
    return snap.docs
      .map((d) => {
        const v = d.data() as Doc;
        return {
          ref: d.ref,
          seq: Number(v.seq),
          kind: String(v.kind),
          actorId: (v.actorId as string | null) ?? null,
          readAt: (v.readAt as number | null) ?? null,
          createdAt: Number(v.createdAt),
        };
      })
      .filter((r) => PUSHED_KINDS.includes(r.kind));
  };

  const prefsInTx = async (userId: string, tx: Transaction): Promise<NotifyPrefs> =>
    prefsOf((await tx.get(notifyPrefsRef(userId))).data() as Doc | undefined);

  return {
    // One doc per endpoint; rebind bumps generation; oldest past the
    // cap go (createdAt desc, doc id desc — PG's id tiebreak).
    subscribePush: async (ctx, a) => {
      if (!validId(a.userId)) return;
      await runTx('comms.subscribePush', async (tx) => {
        const ref = subRef(a.endpoint);
        const [user, existing, mine] = await Promise.all([
          tx.get(userRef(a.userId)),
          tx.get(ref),
          tx.get(subsCol().where('userId', '==', a.userId)),
        ]);
        // PG FK-fails for a nonexistent user; never create an orphan
        // subscription doc (caller validated the session, so this is
        // the deleted-mid-request race only).
        if (!user.exists) return;
        tx.set(ref, {
          userId: a.userId,
          sessionHash: a.sessionHash,
          platform: a.platform,
          endpoint: a.endpoint,
          p256dh: a.p256dh,
          auth: a.auth,
          tz: a.tz,
          createdAt: ctx.now,
          // PG parity: a fresh subscription starts at generation 0
          // (column default); only a rebind bumps it.
          generation: existing.exists ? Number((existing.data() as Doc).generation ?? 0) + 1 : 0,
        });
        const others = mine.docs
          .filter((d) => d.id !== ref.id)
          .map((d) => ({ id: d.id, ref: d.ref, createdAt: Number((d.data() as Doc).createdAt ?? 0) }))
          .sort((x, y) => y.createdAt - x.createdAt || (x.id < y.id ? 1 : x.id > y.id ? -1 : 0));
        // maxDevices 0 keeps nothing — PG's LIMIT 0 prune deletes the
        // new row too, not just the excess.
        if (a.maxDevices <= 0) tx.delete(ref);
        for (const extra of others.slice(Math.max(0, a.maxDevices - 1))) tx.delete(extra.ref);
      });
    },
    unsubscribePush: async (_ctx, { userId, endpoint }) => {
      if (!validId(userId)) return;
      await runTx('comms.unsubscribePush', async (tx) => {
        const ref = subRef(endpoint);
        const existing = await tx.get(ref);
        // Only the owner's own subscription goes (PG WHERE user_id).
        if (existing.exists && (existing.data() as Doc).userId === userId) tx.delete(ref);
      });
    },
    notifyPrefs: async (_ctx, { userId }) => {
      if (!validId(userId)) return prefsOf(undefined);
      return prefsOf((await get(notifyPrefsRef(userId))).data() as Doc | undefined);
    },
    // Under the push lock doc, serializing against claim/recheck.
    setNotifyPrefs: async (_ctx, { userId, patch }) => {
      if (!validId(userId)) return { ...prefsOf(undefined), ...patch };
      return runTx('comms.setNotifyPrefs', async (tx) => {
        const [user, state, prefsDoc] = await Promise.all([
          tx.get(userRef(userId)),
          tx.get(pushStateRef(userId)),
          tx.get(notifyPrefsRef(userId)),
        ]);
        const prefs = { ...prefsOf(prefsDoc.data() as Doc | undefined), ...patch };
        // PG FK-fails for a nonexistent user; write no orphan
        // pushState/notifyPrefs docs under a missing user.
        if (!user.exists) return prefs;
        if (!state.exists) {
          tx.set(pushStateRef(userId), { lastPushAt: 0, claimId: null, claimedAt: null });
        }
        tx.set(notifyPrefsRef(userId), { ...prefs });
        return prefs;
      });
    },
    claimPush: async (ctx, { userId, claimId: minted }): Promise<ClaimPushResult> => {
      if (!validId(userId)) return { claim: null, recoveredClaimId: null, lost: 0 };
      // Drain-mark a backlog past the claim tx's write bound before
      // claiming (non-ambient only): Firestore caps a transaction at
      // 500 writes and the claim marks every due row. Only drain when
      // the gates pass on a peek, as PG marks nothing in quiet hours
      // / inside the hour; drained rows are lost (never shown), and
      // if the gates close before the claim tx commits, that loss is
      // the named leak vs PG's atomic mark+claim. Inbox keep-500
      // pruning makes this reachable only before the first prune.
      if (!ambientTx) {
        const peekAt = ctx.nowAfterLock?.() ?? ctx.now;
        const [userDoc, stateDoc] = await Promise.all([get(userRef(userId)), get(pushStateRef(userId))]);
        const state = stateDoc.data() as Doc | undefined;
        // Claim doc + pushState take 2 of the 500 writes; a prior
        // claim that may transition to lost takes a third.
        const MARK_LIMIT = state?.claimId ? 497 : 498;
        if (userDoc.exists && peekAt - Number(state?.lastPushAt ?? 0) >= PUSH_EVERY_MS) {
          const subs = await liveSubs(userId, peekAt);
          const newest = subs.at(-1);
          if (newest && !isQuiet(newest.target.tz, peekAt)) {
            let due = await dueRows(userId);
            while (due.length > MARK_LIMIT) {
              const batch = due.slice(0, Math.min(499, due.length - MARK_LIMIT));
              await runTx('comms.claimPush.drain', async (tx) => {
                for (const r of batch) tx.update(r.ref, { pushedAt: peekAt });
              });
              due = await dueRows(userId);
            }
          }
        }
      }
      return runTx('comms.claimPush', async (tx) => {
        const [userDoc, stateDoc] = await Promise.all([
          tx.get(userRef(userId)),
          tx.get(pushStateRef(userId)),
        ]);
        if (!userDoc.exists) return { claim: null, recoveredClaimId: null, lost: 0 };
        const at = ctx.nowAfterLock?.() ?? ctx.now;
        const state = stateDoc.data() as Doc | undefined;
        const lastPushAt = Number(state?.lastPushAt ?? 0);
        const priorClaimId = (state?.claimId as string | null) ?? null;
        const priorClaimedAt = (state?.claimedAt as number | null) ?? null;
        // Stale recovery before every gate, as PG.
        const staleClaim =
          priorClaimId && priorClaimedAt !== null && at - priorClaimedAt >= PUSH_CLAIM_STALE_MS
            ? priorClaimId
            : null;
        const [subs, due, prefs, blocked, staleDoc] = await Promise.all([
          liveSubs(userId, at, tx),
          dueRows(userId, tx),
          prefsInTx(userId, tx),
          blockedSet(userId, tx),
          staleClaim ? tx.get(pushClaimsCol(userId).doc(staleClaim)) : Promise.resolve(null),
        ]);
        let claimId: string | null = null;
        let mark: DueRow[] = [];
        let shown: DueRow[] = [];
        if (at - lastPushAt >= PUSH_EVERY_MS) {
          const newest = subs.at(-1);
          if (newest && !isQuiet(newest.target.tz, at) && due.length) {
            shown = visiblePushRows(due, prefs, blocked, at);
            claimId = shown.length ? minted : null;
            mark = due;
          }
        }
        if (!staleClaim && !mark.length) return { claim: null, recoveredClaimId: null, lost: 0 };
        // Ambient composition cannot drain in separate transactions;
        // fail explicitly instead of blowing the 500-write cap.
        const markLimit = priorClaimId ? 497 : 498;
        if (ambientTx && mark.length > markLimit) {
          throw new StoreError(
            'retryable',
            `comms.claimPush ambient composition cannot mark ${mark.length} due rows (limit ${markLimit}); run claimPush outside transact so it can drain`,
          );
        }
        let lost = 0;
        let recoveredClaimId: string | null = null;
        if (staleClaim && staleDoc?.exists) {
          const sd = staleDoc.data() as Doc;
          if (sd.state === 'claimed' || sd.state === 'dispatching') {
            tx.update(staleDoc.ref, { state: 'lost', completedAt: at, targets: [] });
            lost = 1;
            recoveredClaimId = staleClaim;
          }
        }
        for (const r of mark) tx.update(r.ref, { pushedAt: at });
        if (claimId) {
          tx.set(pushClaimsCol(userId).doc(claimId), {
            claimedAt: at,
            state: 'claimed',
            inboxIds: shown.map((r) => r.seq),
            dispatchStartedAt: null,
            completedAt: null,
            targets: [],
            submitted: 0,
            gone: 0,
            failed: 0,
            unknown: 0,
          });
        }
        tx.set(pushStateRef(userId), {
          lastPushAt: claimId ? at : lastPushAt,
          claimId: claimId ?? (staleClaim ? null : priorClaimId),
          claimedAt: claimId ? at : staleClaim ? null : priorClaimedAt,
        });
        return {
          claim: claimId ? { id: claimId, at, ids: shown.map((r) => String(r.seq)) } : null,
          recoveredClaimId,
          lost,
        };
      });
    },
    recheckPush: async (ctx, { userId, claimId, claimAt, ids }): Promise<RecheckPushResult> => {
      if (!validId(userId) || !validId(claimId)) return { status: 'abandoned', transitioned: false };
      return runTx('comms.recheckPush', async (tx) => {
        const [stateDoc, claimDoc] = await Promise.all([
          tx.get(pushStateRef(userId)),
          tx.get(pushClaimsCol(userId).doc(claimId)),
        ]);
        const now = ctx.nowAfterLock?.() ?? ctx.now;
        const state = stateDoc.data() as Doc | undefined;
        // Shown rows were marked pushedAt = claimAt; re-read by that
        // stamp and keep the claimed seqs, in seq order (PG id order).
        const markedQ = inboxCol(userId).where('pushedAt', '==', claimAt).orderBy('seq', 'asc');
        const [subs, marked, prefs, blocked] = await Promise.all([
          liveSubs(userId, now, tx),
          tx.get(markedQ),
          prefsInTx(userId, tx),
          blockedSet(userId, tx),
        ]);
        const wanted = new Set(ids.map(Number));
        const rows = marked.docs
          .map((d) => {
            const v = d.data() as Doc;
            return {
              seq: Number(v.seq),
              kind: String(v.kind),
              actorId: (v.actorId as string | null) ?? null,
              readAt: (v.readAt as number | null) ?? null,
              createdAt: Number(v.createdAt),
            };
          })
          .filter((r) => wanted.has(r.seq));
        const shown = visiblePushRows(rows, prefs, blocked, now);
        // Actor names are part of the read phase: real Firestore
        // transactions require every read before the first write.
        const actorIds = [...new Set(shown.map((r) => r.actorId).filter((x): x is string => !!x && validId(x)))];
        const actors = actorIds.length ? await tx.getAll(...actorIds.map((id) => userRef(id))) : [];
        const newest = subs.at(-1);
        const eligible =
          state?.claimId === claimId && shown.length > 0 && !!newest &&
          !isQuiet(newest.target.tz, now) && now - claimAt < PUSH_EVERY_MS;
        const claimData = claimDoc.data() as Doc | undefined;
        let transitioned = false;
        if (claimDoc.exists && claimData?.state === 'claimed') {
          transitioned = true;
          tx.update(claimDoc.ref, eligible
            ? {
                state: 'dispatching',
                dispatchStartedAt: now,
                targets: subs.map((s) => ({
                  id: s.id, generation: s.target.generation,
                  createdAt: s.target.createdAt, endpoint: s.target.endpoint,
                })),
              }
            : { state: 'abandoned', completedAt: now, targets: [] });
        }
        if (!eligible && state?.claimId === claimId) {
          tx.set(pushStateRef(userId), {
            lastPushAt: Number(state?.lastPushAt ?? 0),
            claimId: null,
            claimedAt: null,
          });
        }
        if (!eligible) return { status: 'abandoned' as const, transitioned };
        const names = new Map(actorIds.map((id, i) =>
          [id, actors[i].exists ? String((actors[i].data() as Doc).name ?? '') : null]));
        return {
          status: 'dispatch' as const,
          targets: subs.map((s) => {
            const { tz: _tz, ...t } = s.target;
            return t;
          }),
          rows: shown.map((r) => ({ kind: r.kind, name: r.actorId ? (names.get(r.actorId) ?? null) : null })),
        };
      });
    },
    completePush: async (ctx, { userId, claimId, counts, goneTargets }) => {
      if (!validId(userId) || !validId(claimId)) return;
      await runTx('comms.completePush', async (tx) => {
        const [stateDoc, claimDoc, goneDocs] = await Promise.all([
          tx.get(pushStateRef(userId)),
          tx.get(pushClaimsCol(userId).doc(claimId)),
          goneTargets.length
            ? tx.getAll(...goneTargets.map((g) => subsCol().doc(g.id)))
            : Promise.resolve([]),
        ]);
        const now = ctx.nowAfterLock?.() ?? ctx.now;
        // Generation+incarnation-bound gone cleanup even if
        // superseded/deleted: createdAt distinguishes a subscription
        // deleted and recreated at generation 0 (same doc id) from
        // the one dispatched to.
        goneTargets.forEach((g, i) => {
          const doc = goneDocs[i];
          if (!doc?.exists) return;
          const d = doc.data() as Doc;
          if (
            Number(d.generation ?? 0) === g.generation &&
            Number(d.createdAt ?? 0) === g.createdAt &&
            d.endpoint === g.endpoint
          ) {
            tx.delete(doc.ref);
          }
        });
        if (claimDoc.exists && (claimDoc.data() as Doc).state === 'dispatching') {
          tx.update(claimDoc.ref, {
            state: counts.unknown > 0 ? 'lost' : 'done',
            completedAt: now,
            submitted: counts.submitted,
            gone: counts.gone,
            failed: counts.failed,
            unknown: counts.unknown,
            targets: [],
          });
        }
        const state = stateDoc.data() as Doc | undefined;
        if (stateDoc.exists && state?.claimId === claimId) {
          tx.set(pushStateRef(userId), {
            lastPushAt: Number(state?.lastPushAt ?? 0),
            claimId: null,
            claimedAt: null,
          });
        }
      });
    },
    pushCandidates: async (ctx, { limit }) => {
      const now = ctx.now;
      // Stale claims first (CG over private/pushState docs), so the
      // limit cannot starve recovery.
      // Single-field inequality only: Firestore rejects inequalities
      // on two fields in one query, so claimedAt is filtered in app
      // over the (small) set of pushState docs holding a claim.
      const staleQ = db.collectionGroup('private').where('claimId', '!=', null);
      const staleSnap = ambientTx ? await ambientTx.get(staleQ) : await staleQ.get();
      const stale: string[] = [];
      for (const d of staleSnap.docs) {
        if (d.id !== 'pushState') continue;
        const claimedAt = (d.data() as Doc).claimedAt;
        if (typeof claimedAt !== 'number' || claimedAt > now - PUSH_CLAIM_STALE_MS) continue;
        const userId = d.ref.path.split('/')[1];
        if (userId && !stale.includes(userId)) stale.push(userId);
      }
      if (stale.length >= limit) return stale.slice(0, limit);
      // Due users from the CG inbox scan (plan §4.6), then PG's
      // live-session + hourly filters per candidate.
      const dueQ = db.collectionGroup('inbox')
        .where('pushedAt', '==', null)
        .where('kind', 'in', [...PUSHED_KINDS]);
      const dueSnap = ambientTx ? await ambientTx.get(dueQ) : await dueQ.get();
      const dueUsers: string[] = [];
      for (const d of dueSnap.docs) {
        const userId = d.ref.path.split('/')[1];
        if (userId && !stale.includes(userId) && !dueUsers.includes(userId)) dueUsers.push(userId);
      }
      const out = [...stale];
      for (const userId of dueUsers) {
        if (out.length >= limit) break;
        if (!validId(userId)) continue;
        const stateDoc = await get(pushStateRef(userId));
        const lastPushAt = Number((stateDoc.data() as Doc | undefined)?.lastPushAt ?? 0);
        if (lastPushAt > now - PUSH_EVERY_MS) continue;
        if ((await liveSubs(userId, now)).length) out.push(userId);
      }
      return out;
    },
  };
}
