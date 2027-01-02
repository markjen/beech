// Firestore wave 9a shapes (plan §4.2, #330): checkpoint metadata,
// castle designs, pull/dig state, guide reads, unique-item claim,
// referral list, and item-submission sessions. Grant-bearing
// commands (claimPull/claimPaidPull/claimDigFind/guideStep/
// settleReferral/claimReferral) wait in stubs.ts: inventory-lot
// grants land with gift/trade/buy. Checkpoint sand bytes landed in
// the blob wave (firestoreBlobs.ts).
//
// Shapes (migrate/registry.ts targets):
// - users/{id}/checkpoints/{uuid}: { id, name, kind, source,
//   fromBeachId, originBeachId, fromName, location, nx, ny, bytes,
//   items, objects, createdAt } metadata; sand in the sand/current
//   subdoc { sand, blobSha256, bytes } (plan §4.5: Firestore, not
//   GCS, for atomicity with metadata). checkpointSlots sentinel:
//   { owner: checkpointId, ownerId, createdAt } — createdAt rides
//   the sentinel so lastAutoCheckpointAt is a point read; putCheckpoint
//   and the tide writer must maintain all three fields in-tx.
// - users/{id}/castleDesigns/{sha256(name)}: { id (legacy uuid),
//   name, design (canonical JSON string), createdAt, updatedAt }.
// - users/{id}/pullState/{pool}: { count, nextAt };
//   users/{id}/pulls/{logId}: { pool, day, itemId, rarity, createdAt }
//   (digFinds needs index pulls(pool, createdAt desc) for the page;
//   per-item totals scan the player's dig set until a maintained
//   counter replaces it).
// - users/{id}/private/digState: { day, finds, meterM, lastBankAt }.
// - users/{id}/guideSteps/{step}: { doneAt }.
// - uniqueItems/{itemId}: { ownerId (explicit null unowned),
//   foundBy, foundAt } — authoritative ownership (wave 7 note).
// - referrals/{inviteeId}: { inviterId, code, createdAt,
//   qualifiedAt, rewardRank, rewardItem, bonusBucks } (list needs
//   index referrals(inviterId, createdAt)).
// - itemSubmissionSessions/{tokenHash}: { sessionHash, expiresAt,
//   expireAt (TTL) }; sessions/{tokenHash} is the wave 4 shape.
//
// Transaction contract (store.ts): reads all precede writes; the
// user doc / uniqueItems doc / digState doc read sets are the
// serialization points the PG row locks were.

import type { DocumentReference, Firestore, Transaction } from '@google-cloud/firestore';
import type {
  Beaches, CastleDesign, Catalog, CheckpointSummary, Economy,
} from './store.js';
import { StoreError } from './types.js';

type Doc = Record<string, unknown>;

export interface FirestoreGameplayDeps {
  runTx: <T>(what: string, apply: (tx: Transaction) => Promise<T>) => Promise<T>;
  get: (ref: DocumentReference) => Promise<{ exists: boolean; data: () => unknown }>;
  queryGet: (q: { get: () => Promise<{ docs: { id: string; ref: DocumentReference; data: () => unknown }[] }> }) =>
    Promise<{ docs: { id: string; ref: DocumentReference; data: () => unknown }[] }>;
  userRef: (userId: string) => DocumentReference;
  beachRef: (beachId: string) => DocumentReference;
  validId: (id: string) => boolean;
  sha256: (s: string) => string;
  ambientTx?: Transaction;
}

export function firestoreGameplay(db: Firestore, deps: FirestoreGameplayDeps): {
  beaches: Pick<Beaches, 'checkpoints' | 'checkpointUse' | 'renameCheckpoint' |
    'deleteCheckpoint' | 'lastAutoCheckpointAt' | 'stars' | 'castleDesigns' |
    'castleDesign' | 'putCastleDesign' | 'deleteCastleDesign'>;
  economy: Pick<Economy, 'pullState' | 'pullHistory' | 'claimUnique' |
    'releaseUnique' | 'digFinds' | 'digState' | 'bankDig' | 'guideDone' |
    'guideProbe' | 'referrals'>;
  catalog: Pick<Catalog, 'issueSubmissionSession' | 'submissionSessionUser'>;
} {
  const { runTx, get, queryGet, userRef, beachRef, validId, sha256, ambientTx } = deps;
  // PG FKs reject writes for a deleted/never-existent user; without
  // this guard Firestore would mint subdocs under a ghost user (or
  // claim a unique item for one). Read in the tx's read phase.
  const checkUser = (what: string, user: { exists: boolean }) => {
    if (!user.exists) throw new StoreError('not-found', `${what} user does not exist`);
  };
  const checkpointsCol = (userId: string) => userRef(userId).collection('checkpoints');
  const designsCol = (userId: string) => userRef(userId).collection('castleDesigns');
  const pullsCol = (userId: string) => userRef(userId).collection('pulls');

  const summaryOf = async (id: string, d: Doc): Promise<CheckpointSummary> => {
    const fromBeachId = (d.fromBeachId as string | null) ?? (d.fromBeach as string | null) ?? null;
    let beachName: string | null = null;
    if (fromBeachId && validId(fromBeachId)) {
      const beach = await get(beachRef(fromBeachId));
      if (beach.exists) beachName = String((beach.data() as Doc).beach_name ?? '');
    }
    return {
      id,
      name: String(d.name ?? ''),
      kind: d.kind as CheckpointSummary['kind'],
      source: d.source as CheckpointSummary['source'],
      fromBeach: fromBeachId ? { id: fromBeachId, name: beachName ?? String(d.fromName ?? '') } : null,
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

  const designOf = (d: Doc): CastleDesign => ({
    id: String(d.id ?? ''),
    name: String(d.name ?? ''),
    design: JSON.parse(String(d.design ?? 'null')) as unknown,
    createdAt: Number(d.createdAt ?? 0),
    updatedAt: Number(d.updatedAt ?? 0),
  });

  return {
    beaches: {
      checkpoints: async (_ctx, { userId }) => {
        if (!validId(userId)) return [];
        const snap = await queryGet(checkpointsCol(userId));
        const rows = snap.docs
          .map((d) => ({ id: d.id, data: d.data() as Doc }))
          .sort((x, y) =>
            Number(y.data.createdAt ?? 0) - Number(x.data.createdAt ?? 0) ||
            String(x.data.name ?? '').localeCompare(String(y.data.name ?? '')));
        return Promise.all(rows.map((r) => summaryOf(r.id, r.data)));
      },
      checkpointUse: async (_ctx, { userId }) => {
        if (!validId(userId)) return { named: 0, bytes: 0 };
        // Tx-maintained counters when stamped (blob wave §4.4);
        // absent = unmigrated, scan the metadata docs.
        const user = await get(userRef(userId));
        const ud = (user.data() ?? {}) as Doc;
        if (typeof ud.checkpointNamedCount === 'number' &&
            typeof ud.checkpointBytesUsed === 'number') {
          return { named: ud.checkpointNamedCount, bytes: ud.checkpointBytesUsed };
        }
        const snap = await queryGet(checkpointsCol(userId));
        let named = 0;
        let bytes = 0;
        for (const d of snap.docs) {
          const v = d.data() as Doc;
          if (v.kind === 'named') named++;
          if (v.kind !== 'tide') bytes += Number(v.bytes ?? 0);
        }
        return { named, bytes };
      },
      renameCheckpoint: async (_ctx, { userId, id, name }) => {
        if (!validId(userId) || !validId(id)) return;
        await runTx('beaches.renameCheckpoint', async (tx) => {
          const ref = checkpointsCol(userId).doc(id);
          const doc = await tx.get(ref);
          if (doc.exists) tx.update(ref, { name });
        });
      },
      deleteCheckpoint: async (_ctx, { userId, id }) => {
        if (!validId(userId) || !validId(id)) return;
        await runTx('beaches.deleteCheckpoint', async (tx) => {
          const ref = checkpointsCol(userId).doc(id);
          const [doc, user] = await Promise.all([tx.get(ref), tx.get(userRef(userId))]);
          if (!doc.exists) return;
          const d = doc.data() as Doc;
          // Counter maintenance (§4.4): stamped counters decrement;
          // absent counters derive by scanning in the read phase and
          // stamp the post-delete absolutes.
          const ud = (user.data() ?? {}) as Doc;
          let counters: { named: number; bytes: number; tideBytes: number } | null = null;
          if (user.exists) {
            if (typeof ud.checkpointNamedCount === 'number' &&
                typeof ud.checkpointBytesUsed === 'number' &&
                typeof ud.checkpointTideBytes === 'number') {
              counters = {
                named: ud.checkpointNamedCount,
                bytes: ud.checkpointBytesUsed,
                tideBytes: ud.checkpointTideBytes,
              };
            } else {
              const all = await tx.get(checkpointsCol(userId));
              counters = { named: 0, bytes: 0, tideBytes: 0 };
              for (const doc2 of all.docs) {
                const v = doc2.data() as Doc;
                if (v.kind === 'named') counters.named++;
                if (v.kind === 'tide') counters.tideBytes += Number(v.bytes ?? 0);
                else counters.bytes += Number(v.bytes ?? 0);
              }
            }
            if (d.kind === 'named') counters.named--;
            if (d.kind === 'tide') counters.tideBytes -= Number(d.bytes ?? 0);
            else counters.bytes -= Number(d.bytes ?? 0);
          }
          // The auto/tide slot sentinel goes with its checkpoint, or
          // lastAutoCheckpointAt would name a deleted snapshot.
          const origin = (d.originBeachId as string | null) ?? (d.fromBeachId as string | null) ?? (d.fromBeach as string | null);
          let slotRef: DocumentReference | null = null;
          if (origin && (d.kind === 'auto' || d.kind === 'tide') && validId(origin)) {
            slotRef = db.collection('checkpointSlots').doc(`${origin}_${String(d.kind)}`);
            const slot = await tx.get(slotRef);
            if (!slot.exists || (slot.data() as Doc).owner !== id) slotRef = null;
          }
          tx.delete(ref.collection('sand').doc('current'));
          tx.delete(ref);
          if (slotRef) tx.delete(slotRef);
          if (counters) {
            tx.update(userRef(userId), {
              checkpointNamedCount: counters.named,
              checkpointBytesUsed: counters.bytes,
              checkpointTideBytes: counters.tideBytes,
            });
          }
        });
      },
      lastAutoCheckpointAt: async (_ctx, { beachId }) => {
        if (!validId(beachId)) return null;
        const slot = await get(db.collection('checkpointSlots').doc(`${beachId}_auto`));
        if (!slot.exists) return null;
        const at = (slot.data() as Doc).createdAt;
        return at == null ? null : Number(at);
      },
      stars: async (_ctx, { beachId }) => {
        if (!validId(beachId)) return 0;
        const doc = await get(beachRef(beachId));
        return doc.exists ? Number((doc.data() as Doc).stars ?? 0) : 0;
      },
      castleDesigns: async (_ctx, { userId }) => {
        if (!validId(userId)) return [];
        const snap = await queryGet(designsCol(userId));
        return snap.docs
          .map((d) => designOf(d.data() as Doc))
          .sort((x, y) => y.updatedAt - x.updatedAt || x.name.localeCompare(y.name));
      },
      castleDesign: async (_ctx, { userId, id }) => {
        if (!validId(userId)) return null;
        const snap = await queryGet(designsCol(userId).where('id', '==', id).limit(1));
        return snap.docs[0] ? designOf(snap.docs[0].data() as Doc) : null;
      },
      putCastleDesign: async (ctx, a) => {
        if (!validId(a.userId)) return { status: 'limit' as const };
        return runTx('beaches.putCastleDesign', async (tx) => {
          const col = designsCol(a.userId);
          const ref = col.doc(sha256(a.name));
          const [user, existing, all] = await Promise.all([tx.get(userRef(a.userId)), tx.get(ref), tx.get(col)]);
          checkUser('beaches.putCastleDesign', user);
          if (!existing.exists && all.docs.length >= a.max) return { status: 'limit' as const };
          const createdAt = existing.exists ? Number((existing.data() as Doc).createdAt ?? ctx.now) : ctx.now;
          const id = existing.exists ? String((existing.data() as Doc).id ?? a.id) : a.id;
          tx.set(ref, { id, name: a.name, design: a.design, createdAt, updatedAt: ctx.now });
          return {
            status: 'stored' as const,
            created: !existing.exists,
            design: {
              id, name: a.name, design: JSON.parse(a.design) as unknown,
              createdAt, updatedAt: ctx.now,
            },
          };
        });
      },
      deleteCastleDesign: async (_ctx, { userId, id }) => {
        if (!validId(userId)) return;
        await runTx('beaches.deleteCastleDesign', async (tx) => {
          const snap = await tx.get(designsCol(userId).where('id', '==', id).limit(1));
          if (snap.docs[0]) tx.delete(snap.docs[0].ref);
        });
      },
    },
    economy: {
      pullState: async (_ctx, { userId }) => {
        if (!validId(userId)) return {};
        const snap = await queryGet(userRef(userId).collection('pullState'));
        return Object.fromEntries(snap.docs.map((d) => {
          const v = d.data() as Doc;
          return [d.id, { at: Number(v.nextAt ?? 0), count: Number(v.count ?? 0) }];
        }));
      },
      pullHistory: async (_ctx, { userId, pool, starterItem }) => {
        if (!validId(userId) || !validId(pool)) return { count: 0, firstAt: null, gotBeachStarter: false };
        return runTx('economy.pullHistory', async (tx) => {
          const stateRef = userRef(userId).collection('pullState').doc(pool);
          const [user, state] = await Promise.all([tx.get(userRef(userId)), tx.get(stateRef)]);
          checkUser('economy.pullHistory', user);
          const pulls = starterItem === null
            ? null
            : await tx.get(pullsCol(userId).where('pool', '==', pool));
          if (!state.exists) tx.set(stateRef, { count: 0, nextAt: 0 });
          let firstAt: number | null = null;
          let gotBeachStarter = false;
          for (const d of pulls?.docs ?? []) {
            const v = d.data() as Doc;
            const at = Number(v.createdAt ?? 0);
            if (firstAt === null || at < firstAt) firstAt = at;
            if (v.itemId === starterItem) gotBeachStarter = true;
          }
          return {
            count: state.exists ? Number((state.data() as Doc).count ?? 0) : 0,
            firstAt,
            gotBeachStarter,
          };
        });
      },
      claimUnique: async (ctx, { userId, item }) => {
        if (!validId(userId) || !validId(item)) return false;
        return runTx('economy.claimUnique', async (tx) => {
          const ref = db.collection('uniqueItems').doc(item);
          const [user, existing] = await Promise.all([tx.get(userRef(userId)), tx.get(ref)]);
          checkUser('economy.claimUnique', user);
          if (existing.exists && (existing.data() as Doc).ownerId != null) return false;
          tx.set(ref, {
            ownerId: userId,
            foundBy: String((user.data() as Doc).name ?? ''),
            foundAt: ctx.now,
          });
          return true;
        });
      },
      releaseUnique: async (ctx, { userId, item }) => {
        if (!validId(userId) || !validId(item)) return;
        await runTx('economy.releaseUnique', async (tx) => {
          const ref = db.collection('uniqueItems').doc(item);
          const doc = await tx.get(ref);
          if (!doc.exists) return;
          const d = doc.data() as Doc;
          if (d.ownerId === userId && Number(d.foundAt ?? -1) === ctx.now) {
            tx.update(ref, { ownerId: null });
          }
        });
      },
      digFinds: async (_ctx, { userId }) => {
        if (!validId(userId)) return { finds: [], counts: [] };
        const snap = await queryGet(pullsCol(userId).where('pool', '==', 'dig'));
        const rows = snap.docs
          .map((d) => d.data() as Doc)
          .sort((x, y) => Number(y.createdAt ?? 0) - Number(x.createdAt ?? 0));
        const totals = new Map<string, number>();
        for (const r of rows) totals.set(String(r.itemId ?? ''), (totals.get(String(r.itemId ?? '')) ?? 0) + 1);
        return {
          finds: rows.slice(0, 200).map((r) => ({
            item: String(r.itemId ?? ''), rarity: String(r.rarity ?? ''), at: Number(r.createdAt ?? 0),
          })),
          counts: [...totals.entries()]
            .map(([item, count]) => ({ item, count }))
            .sort((x, y) => y.count - x.count || x.item.localeCompare(y.item)),
        };
      },
      digState: async (_ctx, { userId }) => {
        if (!validId(userId)) return null;
        const doc = await get(userRef(userId).collection('private').doc('digState'));
        if (!doc.exists) return null;
        const d = doc.data() as Doc;
        return { day: String(d.day ?? ''), finds: Number(d.finds ?? 0), meterM: Number(d.meterM ?? 0) };
      },
      bankDig: async (ctx, a) => {
        if (!validId(a.userId)) return 0;
        return runTx('economy.bankDig', async (tx) => {
          const ref = userRef(a.userId).collection('private').doc('digState');
          const [user, doc] = await Promise.all([tx.get(userRef(a.userId)), tx.get(ref)]);
          checkUser('economy.bankDig', user);
          const d = doc.exists ? (doc.data() as Doc) : null;
          // PG's upsert formula verbatim: day rollover resets finds,
          // the bank is capped by real time since the last bank, and
          // the sum rounds to the millimetre.
          const meterM = !d
            ? a.dugM
            : Math.round((Number(d.meterM ?? 0) + (d.lastBankAt == null
                ? a.dugM
                : Math.min(a.dugM, Math.max(0, ((ctx.now - Number(d.lastBankAt)) / 1000.0) * a.rateMPerS)))) * 1000) / 1000;
          tx.set(ref, {
            day: a.day,
            finds: d && d.day === a.day ? Number(d.finds ?? 0) : 0,
            meterM,
            lastBankAt: ctx.now,
          });
          return meterM;
        });
      },
      guideDone: async (_ctx, { userId }) => {
        if (!validId(userId)) return [];
        const snap = await queryGet(userRef(userId).collection('guideSteps'));
        return snap.docs
          .map((d) => ({ step: d.id, at: Number((d.data() as Doc).doneAt ?? 0) }))
          .sort((x, y) => x.at - y.at);
      },
      guideProbe: async (_ctx, { userId, probe }) => {
        if (!validId(userId)) return false;
        switch (probe) {
          case 'claw':
          case 'vending': {
            const snap = await queryGet(pullsCol(userId).where('pool', '==', probe === 'claw' ? 'daily' : 'vending').limit(1));
            return snap.docs.length > 0;
          }
          case 'checkpoint': {
            const snap = await queryGet(checkpointsCol(userId).where('kind', '==', 'named'));
            return snap.docs.some((d) => {
              const source = (d.data() as Doc).source;
              return source === 'beach' || source === 'import';
            });
          }
          case 'star': {
            const snap = await queryGet(userRef(userId).collection('starFirst').limit(1));
            return snap.docs.length > 0;
          }
          case 'invite': {
            const snap = await queryGet(db.collection('referrals').where('inviterId', '==', userId).limit(1));
            return snap.docs.length > 0;
          }
        }
      },
      referrals: async (_ctx, { userId, homeBeachId }) => {
        if (!validId(userId)) return { code: '', friends: [] };
        const [home, snap] = await Promise.all([
          validId(homeBeachId) ? get(beachRef(homeBeachId)) : Promise.resolve(null),
          queryGet(db.collection('referrals').where('inviterId', '==', userId)),
        ]);
        const rows = snap.docs
          .map((d) => ({ inviteeId: d.id, data: d.data() as Doc }))
          .sort((x, y) => Number(x.data.createdAt ?? 0) - Number(y.data.createdAt ?? 0));
        const names = new Map<string, string | null>();
        for (const r of rows) {
          if (!validId(r.inviteeId) || names.has(r.inviteeId)) continue;
          const user = await get(userRef(r.inviteeId));
          names.set(r.inviteeId, user.exists ? String((user.data() as Doc).name ?? '') : null);
        }
        return {
          code: home?.exists ? String((home.data() as Doc).code ?? '') : '',
          friends: rows
            .filter((r) => names.get(r.inviteeId) != null)
            .map((r) => ({
              name: names.get(r.inviteeId)?.trim() || 'Someone',
              joinedAt: Number(r.data.createdAt ?? 0),
              settled: r.data.qualifiedAt != null,
              reward: (r.data.rewardItem as string | null) ?? null,
              bucks: r.data.bonusBucks != null && r.data.rewardRank != null ? Number(r.data.bonusBucks) : 0,
            })),
        };
      },
    },
    catalog: {
      issueSubmissionSession: async (ctx, { tokenHash, sessionHash, ttlMs }) => {
        if (!validId(tokenHash) || !validId(sessionHash)) return false;
        return runTx('catalog.issueSubmissionSession', async (tx) => {
          const col = db.collection('itemSubmissionSessions');
          // Reads before writes: the expired sweep set (bounded; TTL
          // is the backstop) and the session being bound. Composed
          // into an ambient transact the sweep is deferred (it is
          // opportunistic cleanup — expiry is rechecked on every
          // read, and TTL collects the docs), so the command's only
          // ambient read is the session; like every command it must
          // still run in the composition's read phase, before the
          // caller's writes, or Firestore rejects the read.
          const [expired, session] = await Promise.all([
            ambientTx
              ? Promise.resolve({ docs: [] as { ref: DocumentReference }[] })
              : tx.get(col.where('expiresAt', '<=', ctx.now).limit(499)),
            tx.get(db.collection('sessions').doc(sessionHash)),
          ]);
          for (const d of expired.docs) tx.delete(d.ref);
          if (!session.exists) return false;
          const expiresAt = Number((session.data() as Doc).expiresAt ?? 0);
          if (expiresAt <= ctx.now) return false;
          tx.set(col.doc(tokenHash), {
            sessionHash,
            expiresAt: Math.min(expiresAt, ctx.now + ttlMs),
            expireAt: new Date(Math.min(expiresAt, ctx.now + ttlMs)),
          });
          return true;
        });
      },
      submissionSessionUser: async (ctx, { tokenHash }) => {
        if (!validId(tokenHash)) return null;
        const sub = await get(db.collection('itemSubmissionSessions').doc(tokenHash));
        if (!sub.exists) return null;
        const d = sub.data() as Doc;
        if (Number(d.expiresAt ?? 0) <= ctx.now) return null;
        const sessionHash = String(d.sessionHash ?? '');
        if (!validId(sessionHash)) return null;
        const session = await get(db.collection('sessions').doc(sessionHash));
        if (!session.exists || Number((session.data() as Doc).expiresAt ?? 0) <= ctx.now) return null;
        const userId = String((session.data() as Doc).userId ?? '');
        if (!validId(userId)) return null;
        const user = await get(userRef(userId));
        return user.exists ? { id: userId, name: String((user.data() as Doc).name ?? '') } : null;
      },
    },
  };
}
