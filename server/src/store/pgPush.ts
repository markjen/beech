// Postgres push commands (plan §3/§5.3, #330 wave 6): SQL moved
// verbatim from push.ts (claim/recheck/complete, tick candidates) and
// app.ts (subscribe/unsubscribe, notify prefs). Provider dispatch,
// message building, and tick orchestration stay in push.ts; only the
// database statements live here, executed on the same Db/tx the caller
// used. The claim-token design (migration 58, EffectOutbox loss
// policy): claim commits under the push lock, recheck re-reads
// eligibility immediately before dispatch and commits 'dispatching'
// (the point of no return), dispatch runs outside any transaction,
// complete records outcomes and generation-bound gone cleanup. D1:
// no dispatch is initiated on a recheck observing a block/mute/
// unsubscribe; an in-flight dispatch may still complete.

import type { Db } from '../db.js';
import {
  PUSH_CLAIM_STALE_MS, PUSH_EVERY_MS, PUSHED_KINDS, isQuiet, visiblePushRows,
  type NotifyPref,
} from '../pushRules.js';
import type { ClaimPushResult, Comms, NotifyPrefs, PushTarget, RecheckPushResult } from './store.js';

export type PgPush = Pick<
  Comms,
  'subscribePush' | 'unsubscribePush' | 'notifyPrefs' | 'setNotifyPrefs' |
  'claimPush' | 'recheckPush' | 'completePush' | 'pushCandidates'
>;

/**
 * Lock a player's push state (Push.tla's lock): their push_state row,
 * made if it isn't there. Block/mute take it, so they serialize
 * against a claim and against the pre-dispatch recheck — but no
 * longer against the send itself, which happens outside any
 * transaction (claim tokens, migration 58).
 */
export async function lockPush(
  tx: Db,
  user: string,
  create = true,
): Promise<{ last_push_at: number; claim_id: string | null; claimed_at: number | null } | null> {
  // create=false (recheck/complete): the claim tx already made the row, so
  // a missing row means the user was deleted mid-dispatch (push_state
  // cascades) — answer null instead of FK-throwing on the insert and
  // aborting the whole tick for the remaining players.
  if (create)
    await tx.query(
      'INSERT INTO push_state (user_id) SELECT $1 WHERE EXISTS (SELECT 1 FROM users WHERE id = $1) ON CONFLICT (user_id) DO NOTHING',
      [user],
      'comms.pushLock',
    );
  const r = (
    await tx.query<{ last_push_at: string; claim_id: string | null; claimed_at: string | null }>(
      'SELECT last_push_at, claim_id, claimed_at FROM push_state WHERE user_id = $1 FOR UPDATE',
      [user],
      'comms.pushLock',
    )
  )[0];
  if (!r) return null;
  return {
    last_push_at: Number(r.last_push_at),
    claim_id: r.claim_id ?? null,
    claimed_at: r.claimed_at === null ? null : Number(r.claimed_at),
  };
}

interface InboxPushRow {
  id: string;
  kind: string;
  name: string | null;
  actor_id: string | null;
  read_at: string | null;
  created_at: string;
}

type SubRow = PushTarget & { tz: string; expires_at: string };

function pushSubscriptions(tx: Db, user: string, now: number) {
  return tx.query<SubRow & { generation: string }>(
    `SELECT p.id::text AS id, p.platform, p.endpoint, p.p256dh, p.auth, p.tz, p.generation, p.created_at AS "createdAt", s.expires_at
       FROM push_subscriptions p JOIN sessions s ON s.token_hash = p.session_hash AND s.user_id = p.user_id
      WHERE p.user_id = $1 AND s.expires_at > $2
      ORDER BY p.id FOR NO KEY UPDATE OF p`,
    [user, now],
    'comms.pushSubscriptions',
  ).then((rows) => rows.map((r) => ({
    ...r, generation: Number(r.generation), createdAt: Number(r.createdAt),
  })));
}

function pushRows(tx: Db, user: string, ids?: string[]): Promise<InboxPushRow[]> {
  const rows = ids ? 'i.id = ANY($2::bigint[])' : 'i.pushed_at IS NULL AND i.kind = ANY($2::text[])';
  return tx.query<InboxPushRow>(
    `SELECT i.id, i.kind, u.name, i.actor_id, i.read_at, i.created_at, CASE WHEN i.kind = 'system' THEN i.payload->>'text' END AS text
       FROM inbox i LEFT JOIN users u ON u.id = i.actor_id
      WHERE i.user_id = $1 AND ${rows}
      ORDER BY i.id FOR UPDATE OF i`,
    [user, ids ?? PUSHED_KINDS],
    'comms.pushRows',
  );
}

async function visibleRows(tx: Db, user: string, rows: InboxPushRow[], now: number): Promise<InboxPushRow[]> {
  const prefs = (await tx.query<Record<NotifyPref, boolean>>(
    'SELECT gifts, neighbors, invites, beach, news FROM notify_prefs WHERE user_id = $1', [user], 'comms.notifyPrefs',
  ))[0];
  const blockedIds = new Set(
    (await tx.query<{ blocked_id: string }>('SELECT blocked_id FROM blocks WHERE blocker_id = $1', [user], 'comms.pushBlocked'))
      .map((r) => r.blocked_id),
  );
  return visiblePushRows(
    rows.map((r) => ({
      ...r,
      actorId: r.actor_id,
      readAt: r.read_at === null ? null : Number(r.read_at),
      createdAt: Number(r.created_at),
    })),
    prefs,
    blockedIds,
    now,
  );
}

/**
 * Tick candidates, driven from the (small) subscription set: one sessions
 * PK probe per deduped subscription instead of a hash join seq-scanning
 * every accumulated session each minute. The MATERIALIZED CTE and the
 * OFFSET 0 barrier keep the planner from flattening this back into a join
 * over sessions; do not add a sessions(expires_at) index — it is not
 * selective (most sessions are unexpired). Push candidates are the plain
 * join's result set: distinct users with a live session, an unpushed inbox
 * row of a pushed kind, and no push inside PUSH_EVERY_MS. Users with a
 * stale claim (claimed_at at or before $5) are candidates too, stale first
 * so the limit cannot starve recovery — recovery must fire around
 * PUSH_CLAIM_STALE_MS even with no subscription, nothing due, or a push
 * inside the hour. Exported for the EXPLAIN regression test
 * (test/tickPlans.test.ts, re-exported by push.ts).
 */
export const PUSH_TICK_CANDIDATES_SQL = `
  WITH subs AS MATERIALIZED (
    SELECT DISTINCT user_id, session_hash FROM push_subscriptions
  ), candidates AS (
    SELECT DISTINCT p.user_id, false AS stale
      FROM subs p
      JOIN LATERAL (
        SELECT 1 FROM sessions s
         WHERE s.token_hash = p.session_hash AND s.user_id = p.user_id AND s.expires_at > $2
         OFFSET 0
      ) live ON true
     WHERE EXISTS (SELECT 1 FROM inbox i WHERE i.user_id = p.user_id AND i.pushed_at IS NULL AND i.kind = ANY($1::text[]))
       AND NOT EXISTS (SELECT 1 FROM push_state ps WHERE ps.user_id = p.user_id AND ps.last_push_at > $3)
    UNION ALL
    SELECT ps.user_id, true AS stale
      FROM push_state ps
     WHERE ps.claim_id IS NOT NULL AND ps.claimed_at <= $5
  )
  SELECT user_id FROM candidates
   GROUP BY user_id
   ORDER BY bool_or(stale) DESC
   LIMIT $4`;

const prefsOf = (r: Record<NotifyPref, boolean> | undefined): NotifyPrefs => ({
  gifts: r?.gifts ?? true,
  neighbors: r?.neighbors ?? true,
  invites: r?.invites ?? true,
  beach: r?.beach ?? true,
  news: r?.news ?? true,
});

export function pgPush(db: Db): PgPush {
  return {
    // Verbatim from POST /push/subscribe (app.ts): one row per
    // endpoint, rebind bumps generation, oldest past the cap go.
    subscribePush: async (ctx, a) => {
      await db.query(
        `INSERT INTO push_subscriptions (user_id, session_hash, platform, endpoint, p256dh, auth, tz, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         ON CONFLICT (endpoint) DO UPDATE SET user_id = EXCLUDED.user_id, session_hash = EXCLUDED.session_hash,
           platform = EXCLUDED.platform, p256dh = EXCLUDED.p256dh, auth = EXCLUDED.auth, tz = EXCLUDED.tz, created_at = EXCLUDED.created_at,
           generation = push_subscriptions.generation + 1`,
        [a.userId, a.sessionHash, a.platform, a.endpoint, a.p256dh, a.auth, a.tz, ctx.now],
        'comms.subscribePush',
      );
      await db.query(
        `DELETE FROM push_subscriptions WHERE user_id = $1 AND id NOT IN (SELECT id FROM push_subscriptions WHERE user_id = $1 ORDER BY created_at DESC, id DESC LIMIT $2)`,
        [a.userId, a.maxDevices],
        'comms.subscribePush',
      );
    },
    // Verbatim from DELETE /push/subscribe (app.ts).
    unsubscribePush: async (_ctx, { userId, endpoint }) => {
      await db.query(
        'DELETE FROM push_subscriptions WHERE user_id = $1 AND endpoint = $2',
        [userId, endpoint],
        'comms.unsubscribePush',
      );
    },
    // Verbatim from prefsOf (app.ts).
    notifyPrefs: async (_ctx, { userId }) => {
      const r = (await db.query<Record<NotifyPref, boolean>>(
        'SELECT gifts, neighbors, invites, beach, news FROM notify_prefs WHERE user_id = $1',
        [userId],
        'comms.notifyPrefs',
      ))[0];
      return prefsOf(r);
    },
    // Verbatim from PUT /notify-prefs (app.ts): under the push lock,
    // serializing against claim/recheck (in-flight may complete).
    setNotifyPrefs: async (_ctx, { userId, patch }) =>
      db.withTransaction(async (tx) => {
        await lockPush(tx, userId);
        const r = (await tx.query<Record<NotifyPref, boolean>>(
          'SELECT gifts, neighbors, invites, beach, news FROM notify_prefs WHERE user_id = $1',
          [userId],
          'comms.notifyPrefs',
        ))[0];
        const prefs = { ...prefsOf(r), ...patch };
        await tx.query(
          `INSERT INTO notify_prefs (user_id, gifts, neighbors, invites, beach, news) VALUES ($1, $2, $3, $4, $5, $6)
           ON CONFLICT (user_id) DO UPDATE SET gifts = EXCLUDED.gifts, neighbors = EXCLUDED.neighbors, invites = EXCLUDED.invites, beach = EXCLUDED.beach, news = EXCLUDED.news`,
          [userId, prefs.gifts, prefs.neighbors, prefs.invites, prefs.beach, prefs.news],
          'comms.setNotifyPrefs',
        );
        return prefs;
      }),
    // Claim tx verbatim from pushPlayer (push.ts): stale recovery
    // before every gate, due rows marked, claim committed if showable.
    claimPush: async (ctx, { userId: user, claimId: minted }): Promise<ClaimPushResult> => {
      let recovered: string | null = null;
      let lost = 0;
      const claim = await db.withTransaction(async (tx) => {
        const state = await lockPush(tx, user);
        if (!state) return null; // user deleted after candidate selection
        const at = ctx.nowAfterLock?.() ?? ctx.now;
        // Stale-claim recovery runs before every gate (hourly, quiet
        // hours, no subscriptions, nothing due): a crashed claim is
        // recovered as lost around PUSH_CLAIM_STALE_MS, not at the
        // next eligible push an hour later. Fencing a merely slow
        // worker is correct — its recheck then observes the pointer
        // gone and abandons without dispatching.
        const staleClaim =
          state.claim_id && state.claimed_at !== null && at - state.claimed_at >= PUSH_CLAIM_STALE_MS ? state.claim_id : null;
        let claimId: string | null = null;
        let markIds: string[] = [];
        let shownIds: string[] = [];
        if (at - state.last_push_at >= PUSH_EVERY_MS) {
          const subs = await pushSubscriptions(tx, user, at);
          const newest = subs.filter((sub) => Number(sub.expires_at) > at).at(-1);
          if (newest && !isQuiet(newest.tz, at)) {
            const due = await pushRows(tx, user);
            if (due.length) {
              const shown = await visibleRows(tx, user, due, at);
              claimId = shown.length ? minted : null;
              // Mark skipped rows too. A later tick must never replay a claim.
              markIds = due.map((r) => r.id);
              shownIds = shown.map((r) => r.id);
            }
          }
        }
        if (!staleClaim && !markIds.length) return null;
        const [row] = await tx.query<{ recovered: number }>(
          `WITH marked AS (
             UPDATE inbox SET pushed_at = $2 WHERE id = ANY($1::bigint[]) RETURNING id
           ), lost AS (
             UPDATE push_claims SET state = 'lost', completed_at = $2, targets = '[]'::jsonb
              WHERE id = $5::text AND state IN ('claimed', 'dispatching') RETURNING id
           ), claimed AS (
             INSERT INTO push_claims (id, user_id, claimed_at, state, inbox_ids)
             SELECT $3::text, $4::uuid, $2::bigint, 'claimed', $6::bigint[] WHERE $3::text IS NOT NULL RETURNING id
           ), state AS (
             UPDATE push_state
                SET last_push_at = CASE WHEN $3::text IS NULL THEN last_push_at ELSE $2::bigint END,
                    claim_id = CASE WHEN $3::text IS NOT NULL THEN $3::text WHEN $5::text IS NOT NULL THEN NULL ELSE claim_id END,
                    claimed_at = CASE WHEN $3::text IS NOT NULL THEN $2::bigint WHEN $5::text IS NOT NULL THEN NULL ELSE claimed_at END
              WHERE user_id = $4 RETURNING user_id
           )
           SELECT (SELECT count(*) FROM lost)::int AS recovered`,
          [markIds, at, claimId, user, staleClaim, shownIds],
          'comms.claimPush',
        );
        // Count recovery only when a claimed/dispatching row actually
        // transitioned — a pointer left at an already-terminal claim
        // (counted when it terminated) is just cleared, not counted a
        // second time.
        if (row?.recovered) {
          lost += row.recovered;
          recovered = staleClaim;
        }
        if (!claimId) return null;
        return { id: claimId, at, ids: shownIds };
      });
      return { claim, recoveredClaimId: recovered, lost };
    },
    // Recheck tx verbatim from pushPlayer: committing 'dispatching'
    // is the point of no return.
    recheckPush: async (ctx, { userId: user, claimId, claimAt, ids }): Promise<RecheckPushResult> =>
      db.withTransaction(async (tx) => {
        const state = await lockPush(tx, user, false);
        const now = ctx.nowAfterLock?.() ?? ctx.now;
        const subs = await pushSubscriptions(tx, user, now);
        const rows = await pushRows(tx, user, ids);
        const shown = await visibleRows(tx, user, rows, now);
        const active = subs.filter((sub) => Number(sub.expires_at) > now);
        const newest = active.at(-1);
        const eligible =
          state?.claim_id === claimId && shown.length > 0 && newest && !isQuiet(newest.tz, now) && now - claimAt < PUSH_EVERY_MS;
        const [row] = await tx.query<{ transitioned: boolean }>(
          `WITH upd AS (
             UPDATE push_claims
                SET state = CASE WHEN $2 THEN 'dispatching' ELSE 'abandoned' END,
                    dispatch_started_at = CASE WHEN $2 THEN $3 ELSE dispatch_started_at END,
                    completed_at = CASE WHEN $2 THEN completed_at ELSE $3 END,
                    targets = CASE WHEN $2 THEN $4::jsonb ELSE '[]'::jsonb END
              WHERE id = $1 AND state = 'claimed' RETURNING id
           ), cleared AS (
             -- An abandoned claim must not leave the pointer at itself, or a
             -- later stale recovery would count it lost a second time. Only
             -- clear when the pointer still names this claim (a superseding
             -- claim's pointer is not ours to clear).
             UPDATE push_state SET claim_id = NULL, claimed_at = NULL
              WHERE user_id = $5::uuid AND claim_id = $1::text AND NOT $2 RETURNING user_id
           )
           SELECT EXISTS (SELECT 1 FROM upd) AS transitioned`,
          [
            claimId,
            !!eligible,
            now,
            JSON.stringify(eligible ? active.map((sub) => ({
              id: sub.id, generation: Number(sub.generation),
              createdAt: Number(sub.createdAt), endpoint: sub.endpoint,
            })) : []),
            user,
          ],
          'comms.recheckPush',
        );
        if (!eligible) return { status: 'abandoned' as const, transitioned: !!row?.transitioned };
        return {
          status: 'dispatch' as const,
          targets: active.map(({ tz: _tz, expires_at: _exp, ...t }) => t),
          rows: shown.map((r) => ({ kind: r.kind, name: r.name })),
        };
      }),
    // Complete tx verbatim from pushPlayer.
    completePush: async (ctx, { userId: user, claimId, counts, goneTargets }) => {
      await db.withTransaction(async (tx) => {
        const state = await lockPush(tx, user, false);
        const now = ctx.nowAfterLock?.() ?? ctx.now;
        // Gone cleanup is generation+incarnation-bound even if this
        // claim was superseded: it may only delete the exact
        // subscription generation dispatched to.
        await tx.query(
          `WITH gone AS (
             DELETE FROM push_subscriptions p
              USING jsonb_to_recordset($5::jsonb) AS g(id bigint, generation bigint, "createdAt" bigint, endpoint text)
              WHERE p.id = g.id AND p.generation = g.generation
                AND p.created_at = g."createdAt" AND p.endpoint = g.endpoint
             RETURNING p.id
           ), done AS (
             UPDATE push_claims
                SET state = CASE WHEN $6 > 0 THEN 'lost' ELSE 'done' END,
                    completed_at = $2, submitted = $7, gone = $8, failed = $9, unknown = $6,
                    targets = '[]'::jsonb
              WHERE id = $1 AND state = 'dispatching' RETURNING id
           )
           UPDATE push_state SET claim_id = NULL, claimed_at = NULL
            WHERE user_id = $3::uuid AND claim_id = $4::text`,
          [
            claimId,
            now,
            user,
            state?.claim_id === claimId ? claimId : null,
            JSON.stringify(goneTargets.map((sub) => ({
              id: Number(sub.id), generation: Number(sub.generation),
              createdAt: Number(sub.createdAt), endpoint: sub.endpoint,
            }))),
            counts.unknown,
            counts.submitted,
            counts.gone,
            counts.failed,
          ],
          'comms.completePush',
        );
      });
    },
    pushCandidates: async (ctx, { limit }) => {
      const now = ctx.now;
      const players = await db.query<{ user_id: string }>(
        PUSH_TICK_CANDIDATES_SQL,
        [PUSHED_KINDS, now, now - PUSH_EVERY_MS, limit, now - PUSH_CLAIM_STALE_MS],
        'push.tick',
      );
      return players.map((p) => p.user_id);
    },
  };
}
