// Deletion & system-message saga contract tests (plan §5.4, #330):
// tombstone + job record + cascade drain, resumable/idempotent,
// merge-frozen refusal, fan-out acceptance exactly-once with
// <=499-recipient batches and cursor resume.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Db } from '../src/db.js';
import { createPgStore } from '../src/store/pg.js';
import { openTestDb } from './testDb.js';

let db: Db;
beforeAll(async () => {
  db = await openTestDb();
});
afterAll(async () => {
  await db.close();
});

const ctx = { now: 1_700_000_000_000 };
let seq = 0;

async function seedUser(createdAt = ctx.now): Promise<string> {
  const id = randomUUID();
  seq += 1;
  await db.query(
    'INSERT INTO users (id, provider, provider_sub, name, neighbor_code, created_at) VALUES ($1, $2, $3, $4, $5, $6)',
    [id, 'dev', id, 'Saga Tester', `SG${String(seq).padStart(4, '0')}`, createdAt],
  );
  return id;
}

async function seedBeach(owner: string, home: boolean): Promise<string> {
  const id = randomUUID();
  seq += 1;
  await db.query(
    'INSERT INTO beach (id, owner_id, code, name, home, on_shore, created_at) VALUES ($1, $2, $3, $4, $5, true, $6)',
    [id, owner, `B${String(seq).padStart(5, '0')}`, 'Saga Beach', home, ctx.now],
  );
  return id;
}

describe('deletion sagas (Postgres)', () => {
  it('deleteAccount tombstones, cascades, records a done job, and duplicates answer deleted', async () => {
    const store = createPgStore(db);
    const user = await seedUser();
    const beach = await seedBeach(user, true);
    await db.query(
      'INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES ($1, $2, $3, $4)',
      [`hash-${user}`, user, ctx.now, ctx.now + 100000],
    );
    const outcome = await store.accounts.deleteAccount(ctx, { userId: user });
    expect(outcome).toEqual({ result: { deleted: true }, effects: [] });
    expect(await db.query('SELECT id FROM users WHERE id = $1', [user])).toEqual([]);
    expect(await db.query('SELECT id FROM beach WHERE id = $1', [beach])).toEqual([]);
    expect(await db.query('SELECT token_hash FROM sessions WHERE user_id = $1', [user])).toEqual([]);
    const job = await db.query<{ state: string; step: string; batches: number }>(
      'SELECT state, step, batches FROM deletion_jobs WHERE id = $1', [`user:${user}`],
    );
    expect(job).toEqual([{ state: 'done', step: 'done', batches: 1 }]);
    // Duplicate after success: answered from the done job.
    expect(await store.accounts.deleteAccount(ctx, { userId: user }))
      .toEqual({ result: { deleted: true }, effects: [] });
    // Never existed, no job: not deleted, nothing written.
    const ghost = randomUUID();
    expect(await store.accounts.deleteAccount(ctx, { userId: ghost }))
      .toEqual({ result: { deleted: false }, effects: [] });
    expect(await db.query('SELECT id FROM deletion_jobs WHERE id = $1', [`user:${ghost}`])).toEqual([]);
  });

  it('a tombstoned account fails closed and a retry resumes the drain', async () => {
    const store = createPgStore(db);
    const user = await seedUser();
    await seedBeach(user, true);
    await db.query(
      'INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES ($1, $2, $3, $4)',
      [`hash-${user}`, user, ctx.now, ctx.now + 100000],
    );
    // Simulate a crash after the tombstone transaction committed.
    await db.query(
      `INSERT INTO deletion_jobs (id, kind, target_id, state, step, detail, created_at, updated_at)
       VALUES ($1, 'user', $2, 'tombstoned', 'tombstoned', '{}', $3, $3)`,
      [`user:${user}`, user, ctx.now],
    );
    await db.query(
      `UPDATE users SET deletion_state = 'tombstoned', session_generation = session_generation + 1 WHERE id = $1`,
      [user],
    );
    await db.query('UPDATE beach SET on_shore = false WHERE owner_id = $1', [user]);
    // Session fails closed while tombstoned.
    expect(await store.accounts.sessionUser(ctx, { tokenHash: `hash-${user}` })).toBeNull();
    // Retry resumes and finishes.
    expect(await store.accounts.deleteAccount(ctx, { userId: user }))
      .toEqual({ result: { deleted: true }, effects: [] });
    expect(await db.query('SELECT id FROM users WHERE id = $1', [user])).toEqual([]);
  });

  it('deleteAccount refuses a merge-frozen account and writes nothing', async () => {
    const store = createPgStore(db);
    const user = await seedUser();
    await db.query(`UPDATE users SET merge_state = 'frozen' WHERE id = $1`, [user]);
    expect(await store.accounts.deleteAccount(ctx, { userId: user })).toBe('in-progress');
    const rows = await db.query<{ deletion_state: string | null }>(
      'SELECT deletion_state FROM users WHERE id = $1', [user],
    );
    expect(rows).toEqual([{ deletion_state: null }]);
    expect(await db.query('SELECT id FROM deletion_jobs WHERE id = $1', [`user:${user}`])).toEqual([]);
  });

  it('deleteBeach: home writes nothing, non-home cascades, duplicate answers deleted', async () => {
    const store = createPgStore(db);
    const owner = await seedUser();
    const home = await seedBeach(owner, true);
    const extra = await seedBeach(owner, false);
    expect(await store.admin.deleteBeach(ctx, { beachId: home })).toBe('home');
    expect(await db.query('SELECT id FROM deletion_jobs WHERE id = $1', [`beach:${home}`])).toEqual([]);
    expect(await store.admin.deleteBeach(ctx, { beachId: randomUUID() })).toBe('not-found');
    expect(await store.admin.deleteBeach(ctx, { beachId: extra })).toBe('deleted');
    expect(await db.query('SELECT id FROM beach WHERE id = $1', [extra])).toEqual([]);
    expect(await store.admin.deleteBeach(ctx, { beachId: extra })).toBe('deleted');
    const job = await db.query<{ state: string }>(
      'SELECT state FROM deletion_jobs WHERE id = $1', [`beach:${extra}`],
    );
    expect(job).toEqual([{ state: 'done' }]);
  });
});

describe('system-message fan-out saga (Postgres)', () => {
  it('acceptance is exactly-once; retry answers already, another request the same day is day-taken', async () => {
    const store = createPgStore(db);
    const users = [await seedUser(), await seedUser(), await seedUser()];
    const requestId = randomUUID();
    const sent = await store.admin.sendSystemMessage(ctx, {
      day: '2027-01-02', requestId, text: 'hello shore', actor: 'admin',
    });
    expect(sent).toMatchObject({ status: 'sent', day: '2027-01-02' });
    if (typeof sent === 'string') throw new Error('unreachable');
    expect(sent.recipients).toBeGreaterThanOrEqual(3);
    for (const u of users) {
      const rows = await db.query(
        `SELECT id FROM inbox WHERE user_id = $1 AND kind = 'system' AND payload->>'message' = $2`,
        [u, String(sent.id)],
      );
      expect(rows).toHaveLength(1);
    }
    expect(await store.admin.sendSystemMessage(ctx, {
      day: '2027-01-02', requestId, text: 'hello shore', actor: 'admin',
    })).toBe('already');
    expect(await store.admin.sendSystemMessage(ctx, {
      day: '2027-01-02', requestId: randomUUID(), text: 'second', actor: 'admin',
    })).toBe('day-taken');
    // Users created after acceptance are not recipients of that day.
    const late = await seedUser(ctx.now + 1000);
    const next = await store.admin.sendSystemMessage({ now: ctx.now + 86400000 }, {
      day: '2027-01-03', requestId: randomUUID(), text: 'next day', actor: 'admin',
    });
    expect(next).toMatchObject({ status: 'sent' });
    const lateRows = await db.query(
      `SELECT id FROM inbox WHERE user_id = $1 AND kind = 'system'`, [late],
    );
    expect(lateRows).toHaveLength(1); // only the next day's message
  });

  it('drains in batches and a same-request retry resumes without duplicates', async () => {
    const store = createPgStore(db);
    // 501 fresh recipients force at least two batches at the 499 bound.
    const ids: string[] = [];
    for (let i = 0; i < 501; i += 1) ids.push(await seedUser());
    const requestId = randomUUID();
    const sent = await store.admin.sendSystemMessage(ctx, {
      day: '2027-01-04', requestId, text: 'batched', actor: 'admin',
    });
    if (typeof sent === 'string') throw new Error('unreachable');
    expect(sent.recipients).toBeGreaterThanOrEqual(501);
    const counts = await db.query<{ n: string; distinct_users: string }>(
      `SELECT COUNT(*) AS n, COUNT(DISTINCT user_id) AS distinct_users FROM inbox
        WHERE kind = 'system' AND payload->>'message' = $1`,
      [String(sent.id)],
    );
    expect(Number(counts[0].n)).toBe(sent.recipients);
    expect(Number(counts[0].distinct_users)).toBe(sent.recipients);
    const msg = await db.query<{ state: string; recipients: number }>(
      'SELECT state, recipients FROM system_messages WHERE id = $1', [sent.id],
    );
    expect(msg).toEqual([{ state: 'done', recipients: sent.recipients }]);

    // Simulate a crash mid-fan-out: accepted message, cursor parked
    // after the first recipient who already has the inbox row.
    const resumeRequest = randomUUID();
    const sorted = [...ids].sort();
    const ins = await db.query<{ id: string }>(
      `INSERT INTO system_messages (day, request_id, text, created_by, created_at, state, cursor_user_id, recipients)
       VALUES ('2027-01-05', $1, 'resumed', 'admin', $2, 'draining', $3, 1) RETURNING id`,
      [resumeRequest, ctx.now, sorted[0]],
    );
    await db.query(
      `INSERT INTO inbox (user_id, kind, payload, created_at)
       VALUES ($1, 'system', jsonb_build_object('text', 'resumed', 'message', $2::bigint), $3)`,
      [sorted[0], ins[0].id, ctx.now],
    );
    const resumed = await store.admin.sendSystemMessage(ctx, {
      day: '2027-01-05', requestId: resumeRequest, text: 'resumed', actor: 'admin',
    });
    if (typeof resumed === 'string') throw new Error('unreachable');
    const after = await db.query<{ n: string; distinct_users: string }>(
      `SELECT COUNT(*) AS n, COUNT(DISTINCT user_id) AS distinct_users FROM inbox
        WHERE kind = 'system' AND payload->>'message' = $1`,
      [String(resumed.id)],
    );
    expect(Number(after[0].n)).toBe(Number(after[0].distinct_users));
    expect(resumed.recipients).toBe(Number(after[0].n));
  });
});
