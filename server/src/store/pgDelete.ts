// Postgres deletion & system-message sagas (plan §5.4, #330):
// accounts.deleteAccount, admin.deleteBeach, admin.sendSystemMessage.
//
// Shape, mirroring the merge saga's PG form (pgMerge.ts): a committed
// tombstone transaction first — job record (deletion_jobs, migration
// 63) + deletion_state fence + privacy hide (beaches off-shore,
// session generation bumped for accounts) — then the cascade drain.
// Postgres FK cascades delete the whole aggregate in the drain
// transaction, which is strictly stronger than Firestore's batched
// subcollection/sentinel sweep; the job's step/batches cursor is the
// progress record either way. A crash between tombstone and drain
// leaves the target tombstoned (reads/writes fail closed) with a
// resumable job: calling the command again resumes and finishes it.
// A drain that throws (not a crash) restores visibility from the
// job detail and marks the job failed-retryable before rethrowing,
// so a live request never strands a half-hidden account. Duplicate
// calls after success answer from the done job and delete nothing.
// Each attempt stamps a token into the job detail at tombstone;
// a resume preserves the pre-tombstone restore detail (the target
// is already hidden, so recomputing it would erase it), and only
// the attempt that still owns the job may restore on failure — a
// concurrent duplicate that re-tombstoned owns the outcome instead.
// Lock order everywhere is target row first, then the job row.
//
// System messages: acceptance exactly-once on (day, request_id) as
// before, then delivery drains in <=499-recipient batches, each its
// own transaction advancing system_messages.cursor_user_id. The
// recipient set is users created at or before acceptance; a retry
// with the same requestId resumes a draining fan-out and answers
// 'already' once done, preserving the handler's 409. The
// inbox_system_once unique index makes a resumed batch insert
// nothing twice (Firestore: deterministic system_{day} inbox ids).
//
// Ambient transact composition joins every phase into the caller's
// one transaction (tombstone + drain atomic, fan-out batches still
// <=499 rows per statement) — the saga bounds hold either way.

import { randomUUID } from 'node:crypto';
import type { Db } from '../db.js';
import type { AdminQueries, BeechStore } from './store.js';

/** Fan-out batch bound (plan §3.4: saga steps <=499 writes). */
export const SYSTEM_MESSAGE_BATCH = 499;

type DeleteAccount = BeechStore['accounts']['deleteAccount'];
type DeleteBeach = AdminQueries['deleteBeach'];
type SendSystemMessage = AdminQueries['sendSystemMessage'];

async function upsertJob(
  tx: Db, id: string, kind: 'user' | 'beach', targetId: string, detail: unknown, now: number, op: string,
): Promise<void> {
  await tx.query(
    `INSERT INTO deletion_jobs (id, kind, target_id, state, step, detail, created_at, updated_at)
     VALUES ($1, $2, $3, 'tombstoned', 'tombstoned', $4, $5, $5)
     ON CONFLICT (id) DO UPDATE SET state = 'tombstoned', step = 'tombstoned',
       detail = EXCLUDED.detail, updated_at = EXCLUDED.updated_at, completed_at = NULL`,
    [id, kind, targetId, JSON.stringify(detail), now], op,
  );
}

async function finishJob(tx: Db, id: string, now: number, op: string): Promise<void> {
  await tx.query(
    `UPDATE deletion_jobs SET state = 'done', step = 'done', batches = batches + 1,
       updated_at = $2, completed_at = $2 WHERE id = $1`,
    [id, now], op,
  );
}

async function jobDone(db: Db, id: string, op: string): Promise<boolean> {
  const rows = await db.query<{ state: string }>('SELECT state FROM deletion_jobs WHERE id = $1', [id], op);
  return rows[0]?.state === 'done';
}

interface JobDetail {
  attempt?: string;
  shoreBeachIds?: string[];
  wasOnShore?: boolean;
}

function parseDetail(detail: unknown): JobDetail {
  if (typeof detail === 'string') {
    try { return JSON.parse(detail) as JobDetail; } catch { return {}; }
  }
  return (detail ?? {}) as JobDetail;
}

/** Read the job row; callers hold the target row lock first (the
    lock order tombstone, drain and restore all share). */
async function readJob(
  tx: Db, id: string, op: string, lock = false,
): Promise<{ state: string; detail: JobDetail } | null> {
  const rows = await tx.query<{ state: string; detail: unknown }>(
    `SELECT state, detail FROM deletion_jobs WHERE id = $1${lock ? ' FOR UPDATE' : ''}`, [id], op,
  );
  return rows.length ? { state: rows[0].state, detail: parseDetail(rows[0].detail) } : null;
}

export const pgDeleteAccount: (db: Db) => DeleteAccount = (db) => async (ctx, { userId }) => {
  const op = 'accounts.deleteAccount';
  const jobId = `user:${userId}`;
  const attempt = randomUUID();
  // Phase 1 (tombstone): lock the user row (serializes against merge
  // freeze and gift/visit party locks), fence + hide, record the job.
  const tomb = await db.withTransaction(async (tx) => {
    const rows = await tx.query<{ merge_state: string | null; deletion_state: string | null }>(
      'SELECT merge_state, deletion_state FROM users WHERE id = $1 FOR NO KEY UPDATE', [userId], op,
    );
    if (!rows.length) return (await jobDone(tx, jobId, op)) ? 'done' as const : 'missing' as const;
    if (rows[0].merge_state !== null) return 'in-progress' as const; // never delete mid-merge
    const shore = await tx.query<{ id: string }>(
      'SELECT id FROM beach WHERE owner_id = $1 AND on_shore', [userId], op,
    );
    // Resume after a crash: the beaches are already hidden, so the
    // current on-shore set no longer describes pre-tombstone
    // visibility. Preserve the recorded detail (union, in case a
    // beach came back on shore) instead of overwriting it.
    let shoreBeachIds = shore.map((r) => r.id);
    if (rows[0].deletion_state !== null) {
      const prior = await readJob(tx, jobId, op);
      shoreBeachIds = [...new Set([...(prior?.detail.shoreBeachIds ?? []), ...shoreBeachIds])];
    }
    await upsertJob(tx, jobId, 'user', userId, { shoreBeachIds, attempt }, ctx.now, op);
    await tx.query(
      `UPDATE users SET deletion_state = 'tombstoned', session_generation = session_generation + 1 WHERE id = $1`,
      [userId], op,
    );
    await tx.query('UPDATE beach SET on_shore = false WHERE owner_id = $1', [userId], op);
    return 'tombstoned' as const;
  }, op);
  if (tomb === 'in-progress') return 'in-progress';
  if (tomb === 'done') return { result: { deleted: true }, effects: [] };
  if (tomb === 'missing') return { result: { deleted: false }, effects: [] };
  // Phase 2 (drain): FK cascades remove sessions, beaches, links and
  // every owned row; the job record (no FK) survives as 'done'.
  // Target-then-job lock order, as in tombstone and restore.
  try {
    await db.withTransaction(async (tx) => {
      const rows = await tx.query<{ id: string }>(
        'SELECT id FROM users WHERE id = $1 FOR NO KEY UPDATE', [userId], op,
      );
      const job = await readJob(tx, jobId, op, true);
      if (job?.state === 'done') return;
      if (rows.length) {
        const deleted = await tx.query<{ id: string }>(
          'DELETE FROM users WHERE id = $1 RETURNING id', [userId], op,
        );
        if (!deleted.length) throw new Error('accounts.deleteAccount drain deleted no user row');
      }
      await finishJob(tx, jobId, ctx.now, op);
    }, op);
  } catch (e) {
    // Live failure, not a crash: restore visibility so the account is
    // not stranded half-hidden; the job stays resumable by retry.
    // (Sessions stay invalidated by the generation bump — re-login.)
    // Only the attempt that still owns the job restores: a concurrent
    // duplicate that re-tombstoned (new attempt token) owns the
    // outcome, and restoring under it would unfence its drain.
    await db.withTransaction(async (tx) => {
      const rows = await tx.query<{ deletion_state: string | null }>(
        'SELECT deletion_state FROM users WHERE id = $1 FOR NO KEY UPDATE', [userId], op,
      );
      if (!rows.length || rows[0].deletion_state === null) return; // deleted, or already restored
      const job = await readJob(tx, jobId, op, true);
      if (!job || job.state === 'done' || job.detail.attempt !== attempt) return;
      await tx.query('UPDATE users SET deletion_state = NULL WHERE id = $1', [userId], op);
      if (job.detail.shoreBeachIds?.length) {
        await tx.query('UPDATE beach SET on_shore = true WHERE id = ANY($1::uuid[])', [job.detail.shoreBeachIds], op);
      }
      await tx.query(
        `UPDATE deletion_jobs SET state = 'failed-retryable', step = 'drain', updated_at = $2 WHERE id = $1`,
        [jobId, ctx.now], op,
      );
    }, op).catch(() => { /* restore is best-effort; tombstone + job remain resumable */ });
    throw e;
  }
  return { result: { deleted: true }, effects: [] };
};

export const pgDeleteBeach: (db: Db) => DeleteBeach = (db) => async (ctx, { beachId }) => {
  const op = 'admin.deleteBeach';
  const jobId = `beach:${beachId}`;
  const attempt = randomUUID();
  const tomb = await db.withTransaction(async (tx) => {
    const rows = await tx.query<{ home: boolean; on_shore: boolean; deletion_state: string | null }>(
      'SELECT home, on_shore, deletion_state FROM beach WHERE id = $1 FOR NO KEY UPDATE', [beachId], op,
    );
    if (!rows.length) return (await jobDone(tx, jobId, op)) ? 'deleted' as const : 'not-found' as const;
    if (rows[0].home) {
      // A home beach is never deleted. If an earlier attempt had
      // already tombstoned it before the home flip (crash between
      // phases), un-hide it rather than stranding the tombstone;
      // a never-tombstoned home beach writes nothing, as before.
      if (rows[0].deletion_state !== null) {
        const job = await readJob(tx, jobId, op, true);
        await tx.query(
          'UPDATE beach SET deletion_state = NULL, on_shore = $2 WHERE id = $1',
          [beachId, job?.detail.wasOnShore ?? false], op,
        );
        if (job && job.state !== 'done') {
          await tx.query(
            `UPDATE deletion_jobs SET state = 'failed-retryable', step = 'drain', updated_at = $2 WHERE id = $1`,
            [jobId, ctx.now], op,
          );
        }
      }
      return 'home' as const;
    }
    // Resume preserves the pre-tombstone visibility detail, as in
    // deleteAccount: on_shore is already false on a crashed attempt.
    let wasOnShore = rows[0].on_shore;
    if (rows[0].deletion_state !== null) {
      const prior = await readJob(tx, jobId, op);
      wasOnShore = prior?.detail.wasOnShore ?? wasOnShore;
    }
    await upsertJob(tx, jobId, 'beach', beachId, { wasOnShore, attempt }, ctx.now, op);
    await tx.query(
      `UPDATE beach SET deletion_state = 'tombstoned', on_shore = false WHERE id = $1`, [beachId], op,
    );
    return 'tombstoned' as const;
  }, op);
  if (tomb !== 'tombstoned') return tomb;
  try {
    const outcome = await db.withTransaction(async (tx) => {
      // Lock the beach first (tombstone/restore order), then the job,
      // and re-check home under the lock: a home flip between the
      // tombstone and drain phases must not report 'deleted' for a
      // beach that still exists.
      const rows = await tx.query<{ home: boolean; deletion_state: string | null }>(
        'SELECT home, deletion_state FROM beach WHERE id = $1 FOR NO KEY UPDATE', [beachId], op,
      );
      const job = await readJob(tx, jobId, op, true);
      if (job?.state === 'done') return 'deleted' as const;
      if (!rows.length) {
        await finishJob(tx, jobId, ctx.now, op);
        return 'deleted' as const;
      }
      if (rows[0].home) {
        // Restore in this transaction, but only if this attempt
        // still owns the job; a concurrent duplicate that
        // re-tombstoned will reach the same home check itself.
        if (job && job.detail.attempt === attempt && rows[0].deletion_state !== null) {
          await tx.query(
            'UPDATE beach SET deletion_state = NULL, on_shore = $2 WHERE id = $1',
            [beachId, job.detail.wasOnShore ?? false], op,
          );
          await tx.query(
            `UPDATE deletion_jobs SET state = 'failed-retryable', step = 'drain', updated_at = $2 WHERE id = $1`,
            [jobId, ctx.now], op,
          );
        }
        return 'home' as const;
      }
      // Verbatim cascade delete from adminApp.ts; links, requests and
      // favorites go with it (ON DELETE CASCADE).
      const deleted = await tx.query<{ id: string }>(
        'DELETE FROM beach WHERE id = $1 AND NOT home RETURNING id', [beachId], op,
      );
      if (!deleted.length) throw new Error('admin.deleteBeach drain deleted no beach row');
      await finishJob(tx, jobId, ctx.now, op);
      return 'deleted' as const;
    }, op);
    return outcome;
  } catch (e) {
    // Live failure: restore visibility, attempt-guarded and in
    // target-then-job lock order, as in deleteAccount.
    await db.withTransaction(async (tx) => {
      const rows = await tx.query<{ deletion_state: string | null }>(
        'SELECT deletion_state FROM beach WHERE id = $1 FOR NO KEY UPDATE', [beachId], op,
      );
      if (!rows.length || rows[0].deletion_state === null) return;
      const job = await readJob(tx, jobId, op, true);
      if (!job || job.state === 'done' || job.detail.attempt !== attempt) return;
      await tx.query(
        'UPDATE beach SET deletion_state = NULL, on_shore = $2 WHERE id = $1',
        [beachId, job.detail.wasOnShore ?? false], op,
      );
      await tx.query(
        `UPDATE deletion_jobs SET state = 'failed-retryable', step = 'drain', updated_at = $2 WHERE id = $1`,
        [jobId, ctx.now], op,
      );
    }, op).catch(() => { /* tombstone + job remain resumable */ });
    throw e;
  }
};

export const pgSendSystemMessage: (db: Db) => SendSystemMessage = (db) => async (ctx, { day, requestId, text, actor }) => {
  const op = 'admin.sendSystemMessage';
  // Acceptance: exactly-once on the unique day and request id, as the
  // old one-statement fan-out decided it; delivery is the drain below.
  const accepted = await db.withTransaction(async (tx) => {
    const ins = await tx.query<{ id: string }>(
      `INSERT INTO system_messages (day, request_id, text, created_by, created_at, state)
       VALUES ($1, $2, $3, $4, $5, 'accepted') ON CONFLICT DO NOTHING RETURNING id`,
      [day, requestId, text, actor, ctx.now], op,
    );
    if (ins.length) return { id: ins[0].id, day, state: 'accepted', text };
    const rows = await tx.query<{ id: string; day: string; state: string; recipients: number; text: string }>(
      'SELECT id, day, state, recipients, text FROM system_messages WHERE request_id = $1', [requestId], op,
    );
    return rows[0] ?? null; // null: the day is taken by another request
  }, op);
  if (!accepted) return 'day-taken';
  if (accepted.state === 'done') return 'already';
  // Drain: <=499 recipients per transaction, cursor + count committed
  // with each batch; a crash resumes from the cursor, and the unique
  // index makes re-inserting a batch a no-op.
  for (;;) {
    const batch = await db.withTransaction(async (tx) => {
      const msg = await tx.query<{ state: string; cursor_user_id: string | null; created_at: string; recipients: number }>(
        'SELECT state, cursor_user_id, created_at, recipients FROM system_messages WHERE id = $1 FOR UPDATE',
        [accepted.id], op,
      );
      const m = msg[0];
      if (!m || m.state === 'done') return { done: true, recipients: Number(m?.recipients ?? 0) };
      const users = await tx.query<{ id: string }>(
        `SELECT id FROM users WHERE created_at <= $1 AND ($2::uuid IS NULL OR id > $2::uuid)
          ORDER BY id LIMIT $3`,
        [Number(m.created_at), m.cursor_user_id, SYSTEM_MESSAGE_BATCH], op,
      );
      let inserted = 0;
      if (users.length) {
        const rows = await tx.query<{ user_id: string }>(
          `INSERT INTO inbox (user_id, kind, payload, created_at)
           SELECT u.id, 'system', jsonb_build_object('text', $2::text, 'message', $3::bigint), $4
             FROM users u WHERE u.id = ANY($1::uuid[])
           ON CONFLICT DO NOTHING RETURNING user_id`,
          [users.map((u) => u.id), accepted.text, accepted.id, ctx.now], op,
        );
        inserted = rows.length;
      }
      const done = users.length < SYSTEM_MESSAGE_BATCH;
      const recipients = Number(m.recipients) + inserted;
      await tx.query(
        `UPDATE system_messages SET state = $2, cursor_user_id = $3, recipients = $4 WHERE id = $1`,
        [accepted.id, done ? 'done' : 'draining', users.length ? users[users.length - 1].id : m.cursor_user_id, recipients],
        op,
      );
      return { done, recipients };
    }, op);
    if (batch.done) return { status: 'sent', id: Number(accepted.id), day: accepted.day, recipients: batch.recipients, text: accepted.text };
  }
};
