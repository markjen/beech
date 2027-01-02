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
    const beach = await seedBeach(user, true);
    await db.query(
      'INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES ($1, $2, $3, $4)',
      [`hash-${user}`, user, ctx.now, ctx.now + 100000],
    );
    // Simulate a crash after the tombstone transaction committed.
    await db.query(
      `INSERT INTO deletion_jobs (id, kind, target_id, state, step, detail, created_at, updated_at)
       VALUES ($1, 'user', $2, 'tombstoned', 'tombstoned', $4, $3, $3)`,
      [`user:${user}`, user, ctx.now, JSON.stringify({ shoreBeachIds: [beach] })],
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
  it('crash-resume then a failing drain restores the pre-tombstone visibility', async () => {
    const store = createPgStore(db);
    const user = await seedUser();
    const beach = await seedBeach(user, true);
    // Crash after tombstone: fence set, beach hidden, detail recorded.
    await db.query(
      `INSERT INTO deletion_jobs (id, kind, target_id, state, step, detail, created_at, updated_at)
       VALUES ($1, 'user', $2, 'tombstoned', 'tombstoned', $4, $3, $3)`,
      [`user:${user}`, user, ctx.now, JSON.stringify({ shoreBeachIds: [beach] })],
    );
    await db.query(`UPDATE users SET deletion_state = 'tombstoned' WHERE id = $1`, [user]);
    await db.query('UPDATE beach SET on_shore = false WHERE id = $1', [beach]);
    // Force the resumed drain to throw live (not a crash).
    await db.exec(`
      CREATE OR REPLACE FUNCTION fail_delete_user() RETURNS trigger AS $$
      BEGIN RAISE EXCEPTION 'forced drain failure'; END $$ LANGUAGE plpgsql;
      CREATE TRIGGER fail_delete_user_trg BEFORE DELETE ON users
        FOR EACH ROW WHEN (OLD.id = '${user}'::uuid) EXECUTE FUNCTION fail_delete_user();
    `);
    try {
      await expect(store.accounts.deleteAccount(ctx, { userId: user }))
        .rejects.toThrow('forced drain failure');
    } finally {
      await db.exec('DROP TRIGGER IF EXISTS fail_delete_user_trg ON users; DROP FUNCTION IF EXISTS fail_delete_user();');
    }
    // Restore used the preserved detail, not the already-hidden state
    // the resume recomputed: fence cleared, beach back on shore.
    expect(await db.query('SELECT deletion_state FROM users WHERE id = $1', [user]))
      .toEqual([{ deletion_state: null }]);
    expect(await db.query('SELECT on_shore FROM beach WHERE id = $1', [beach]))
      .toEqual([{ on_shore: true }]);
    const job = await db.query<{ state: string; detail: { shoreBeachIds?: string[] } }>(
      'SELECT state, detail FROM deletion_jobs WHERE id = $1', [`user:${user}`],
    );
    expect(job[0].state).toBe('failed-retryable');
    const detail = typeof job[0].detail === 'string' ? JSON.parse(job[0].detail) : job[0].detail;
    expect(detail.shoreBeachIds).toEqual([beach]);
    // And the retry now finishes the deletion.
    expect(await store.accounts.deleteAccount(ctx, { userId: user }))
      .toEqual({ result: { deleted: true }, effects: [] });
    expect(await db.query('SELECT id FROM users WHERE id = $1', [user])).toEqual([]);
  });

  it('merge freeze refuses a deletion-tombstoned party and does not spend the code', async () => {
    const store = createPgStore(db);
    const survivor = await seedUser();
    const absorbed = await seedUser();
    await db.query(
      'INSERT INTO account_link_codes (code_hash, user_id, created_at, expires_at) VALUES ($1, $2, $3, $4)',
      ['delete-fence-code', survivor, ctx.now, ctx.now + 600000],
    );
    const args = {
      survivorId: survivor, absorbedId: absorbed, beachCap: 8,
      linkCodeHash: 'delete-fence-code', confirmed: true,
    };
    for (const tombstoned of [absorbed, survivor]) {
      await db.query(`UPDATE users SET deletion_state = 'tombstoned' WHERE id = $1`, [tombstoned]);
      expect(await store.accounts.executeMerge(ctx, args)).toEqual({ status: 'in-progress' });
      // Nothing written: code unspent, no merge job, no freeze, both
      // accounts still present.
      expect(await db.query('SELECT user_id FROM account_link_codes WHERE code_hash = $1', ['delete-fence-code']))
        .toEqual([{ user_id: survivor }]);
      expect(await db.query('SELECT id FROM account_merges WHERE id = $1', ['delete-fence-code'])).toEqual([]);
      expect(await db.query(
        'SELECT merge_state FROM users WHERE id IN ($1, $2) ORDER BY id', [survivor, absorbed],
      )).toEqual([{ merge_state: null }, { merge_state: null }]);
      await db.query('UPDATE users SET deletion_state = NULL WHERE id = $1', [tombstoned]);
    }
    // The same code still merges once neither party is tombstoned.
    const merged = await store.accounts.executeMerge(ctx, args);
    expect(merged.status).toBe('merged');
    expect(await db.query('SELECT id FROM users WHERE id = $1', [absorbed])).toEqual([]);
  });

  it('deleteBeach home flip between phases restores and answers home, never deleted', async () => {
    const store = createPgStore(db);
    const owner = await seedUser();
    const extra = await seedBeach(owner, false);
    // Flip home=true as the tombstone job lands, i.e. after the
    // tombstone phase's home check, before the drain.
    await db.exec(`
      CREATE OR REPLACE FUNCTION flip_home() RETURNS trigger AS $$
      BEGIN
        UPDATE beach SET home = true WHERE id = '${extra}'::uuid;
        RETURN NEW;
      END $$ LANGUAGE plpgsql;
      CREATE TRIGGER flip_home_trg AFTER INSERT OR UPDATE ON deletion_jobs
        FOR EACH ROW WHEN (NEW.id = 'beach:${extra}') EXECUTE FUNCTION flip_home();
    `);
    try {
      expect(await store.admin.deleteBeach(ctx, { beachId: extra })).toBe('home');
    } finally {
      await db.exec('DROP TRIGGER IF EXISTS flip_home_trg ON deletion_jobs; DROP FUNCTION IF EXISTS flip_home();');
    }
    // Beach survives, un-hidden and unfenced; job failed-retryable.
    expect(await db.query(
      'SELECT home, on_shore, deletion_state FROM beach WHERE id = $1', [extra],
    )).toEqual([{ home: true, on_shore: true, deletion_state: null }]);
    expect(await db.query('SELECT state FROM deletion_jobs WHERE id = $1', [`beach:${extra}`]))
      .toEqual([{ state: 'failed-retryable' }]);
    // Once it is no longer home, the retry deletes it.
    await db.query('UPDATE beach SET home = false WHERE id = $1', [extra]);
    expect(await store.admin.deleteBeach(ctx, { beachId: extra })).toBe('deleted');
    expect(await db.query('SELECT id FROM beach WHERE id = $1', [extra])).toEqual([]);
  });

  // Concurrent duplicates need two connections: PGlite is
  // single-connection, so this runs only against real Postgres
  // (TEST_DATABASE_URL, as in CI).
  it.skipIf(!process.env.TEST_DATABASE_URL)(
    'concurrent duplicate deleteAccount/deleteBeach both answer deleted, job done once',
    async () => {
      const { createPgDb } = await import('../src/db.js');
      const { migrate } = await import('../src/migrations.js');
      const url = process.env.TEST_DATABASE_URL!;
      const worker = (process.env.VITEST_POOL_ID ?? process.env.VITEST_WORKER_ID ?? '1').replace(/[^a-z0-9_]/gi, '_');
      const schema = `test_delete_conc_${worker}`;
      const dbA = createPgDb({ url, schema, synchronousCommitOff: true, allowExitOnIdle: true });
      const dbB = createPgDb({ url, schema, synchronousCommitOff: true, allowExitOnIdle: true });
      try {
        await dbA.exec(`DROP SCHEMA IF EXISTS "${schema}" CASCADE; CREATE SCHEMA "${schema}";`);
        await migrate(dbA);
        const user = '00000000-0000-4000-8000-0000000000d1';
        const owner = '00000000-0000-4000-8000-0000000000d2';
        const extra = '00000000-0000-4000-8000-0000000000d3';
        for (const [id, code] of [[user, 'DELUSR'], [owner, 'DELOWN']] as const) {
          await dbA.query(
            'INSERT INTO users (id, provider, provider_sub, name, neighbor_code, created_at) VALUES ($1, $2, $3, $3, $4, 1)',
            [id, 'dev', code, code],
          );
          await dbA.query(
            'INSERT INTO beach (id, owner_id, code, name, home, on_shore, created_at) VALUES ($1, $1, $2, $3, true, true, 1)',
            [id, code, code],
          );
        }
        await dbA.query(
          'INSERT INTO beach (id, owner_id, code, name, home, on_shore, created_at) VALUES ($1, $2, $3, $3, false, true, 1)',
          [extra, owner, 'DELEXT'],
        );
        const [a1, a2] = await Promise.all([
          createPgStore(dbA).accounts.deleteAccount(ctx, { userId: user }),
          createPgStore(dbB).accounts.deleteAccount(ctx, { userId: user }),
        ]);
        expect([a1, a2]).toEqual([
          { result: { deleted: true }, effects: [] },
          { result: { deleted: true }, effects: [] },
        ]);
        expect(await dbA.query('SELECT id FROM users WHERE id = $1', [user])).toEqual([]);
        expect(await dbA.query('SELECT state FROM deletion_jobs WHERE id = $1', [`user:${user}`]))
          .toEqual([{ state: 'done' }]);
        const [b1, b2] = await Promise.all([
          createPgStore(dbA).admin.deleteBeach(ctx, { beachId: extra }),
          createPgStore(dbB).admin.deleteBeach(ctx, { beachId: extra }),
        ]);
        expect([b1, b2]).toEqual(['deleted', 'deleted']);
        expect(await dbA.query('SELECT id FROM beach WHERE id = $1', [extra])).toEqual([]);
        expect(await dbA.query('SELECT state FROM deletion_jobs WHERE id = $1', [`beach:${extra}`]))
          .toEqual([{ state: 'done' }]);
      } finally {
        await dbA.close();
        await dbB.close();
      }
    },
  );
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
      day: '2027-01-05', requestId: resumeRequest, text: 'retry text differs', actor: 'admin',
    });
    if (typeof resumed === 'string') throw new Error('unreachable');
    // The stored text is fanned out and returned for the audit line,
    // not the retry request's text.
    expect(resumed.text).toBe('resumed');
    const after = await db.query<{ n: string; distinct_users: string }>(
      `SELECT COUNT(*) AS n, COUNT(DISTINCT user_id) AS distinct_users FROM inbox
        WHERE kind = 'system' AND payload->>'message' = $1`,
      [String(resumed.id)],
    );
    expect(Number(after[0].n)).toBe(Number(after[0].distinct_users));
    expect(resumed.recipients).toBe(Number(after[0].n));
  });
});
