// EXPLAIN regression tests for the per-minute tick queries: at prod-shaped
// sizes (thousands of accumulated sessions, tens of subscriptions, hundreds
// of merch orders) the push candidate query must probe sessions by PK per
// subscription and each merch queue query must use its partial index —
// never a seq scan of sessions/merch_orders, which is what the ticks did
// every minute (~3.9M tuples/day examined returning ~0 rows).
import { describe, expect, it } from 'vitest';
import { PUSH_TICK_CANDIDATES_SQL } from '../src/push.js';
import {
  MERCH_TICK_PAID_QUEUE_SQL,
  MERCH_TICK_RECOVER_SQL,
  MERCH_TICK_UNCONFIRMED_SQL,
} from '../src/merch.js';
import { openTestDb } from './testDb.js';

const NOW = 1_800_000_000_000;

async function explain(db: Awaited<ReturnType<typeof openTestDb>>, sql: string, params: unknown[]): Promise<string> {
  const rows = await db.query<Record<string, string>>(`EXPLAIN (COSTS OFF) ${sql}`, params);
  return rows.map((r) => Object.values(r)[0]).join('\n');
}

describe('tick query plans', () => {
  it('push candidates probe sessions by PK, no seq scan', async () => {
    const db = await openTestDb();
    // 2,000 users with 8,000 accumulated live sessions between them (60-day
    // sessions pile up per user); only 40 subscribe to push. Session h<i>
    // belongs to user 1 + (i % 2000), so h1..h40 belong to users 2..41.
    await db.exec(`
      INSERT INTO users (id, provider, provider_sub, neighbor_code, created_at)
      SELECT md5(i::text)::uuid, 'dev', 'u' || i, 'n' || i, ${NOW} FROM generate_series(1, 2000) i;
      INSERT INTO sessions (token_hash, user_id, created_at, expires_at)
      SELECT 'h' || i, md5((1 + (i % 2000))::text)::uuid, ${NOW}, ${NOW + 60 * 24 * 3600_000} FROM generate_series(1, 8000) i;
      INSERT INTO push_subscriptions (user_id, session_hash, platform, endpoint, created_at)
      SELECT md5((i + 1)::text)::uuid, 'h' || i, 'web', 'https://push.example/' || i, ${NOW} FROM generate_series(1, 40) i;
      INSERT INTO inbox (user_id, kind, created_at)
      SELECT md5((i + 1)::text)::uuid, 'gift', ${NOW} FROM generate_series(1, 40) i;
      ANALYZE sessions; ANALYZE push_subscriptions; ANALYZE inbox; ANALYZE push_state;
    `);
    const plan = await explain(db, PUSH_TICK_CANDIDATES_SQL, [['gift'], NOW, NOW - 3600_000, 500]);
    expect(plan).not.toMatch(/Seq Scan on sessions/);
    expect(plan).toMatch(/Index Scan.*sessions_pkey|Index Only Scan.*sessions_pkey/);
    // Semantics spot-check: all 40 subscribed users are candidates.
    const rows = await db.query<{ user_id: string }>(PUSH_TICK_CANDIDATES_SQL, [['gift'], NOW, NOW - 3600_000, 500]);
    expect(rows).toHaveLength(40);
  });

  it('merch tick queues use their partial indexes, no seq scan', async () => {
    const db = await openTestDb();
    // 2,000 orders: 500 in each tick queue status, but only a handful due
    // (stale claim / stale unconfirmed); the rest shipped. The partial
    // indexes must find the due rows without scanning the table — or the
    // whole queue.
    await db.exec(`
      INSERT INTO merch_orders (id, status, stripe_session, subtotal_cents, shipping_cents, created_at, paid_at, sent_at, confirmed_at, claimed_at)
      SELECT md5('o' || i)::uuid,
             CASE WHEN i <= 500 THEN 'sending' WHEN i <= 1000 THEN 'sent' WHEN i <= 1500 THEN 'paid' ELSE 'shipped' END,
             'cs_' || i, 1000, 0, ${NOW},
             ${NOW - 10_000},
             CASE WHEN i BETWEEN 501 AND 505 THEN ${NOW - 10_000} ELSE ${NOW + 10_000} END,
             CASE WHEN i BETWEEN 501 AND 1000 THEN NULL ELSE ${NOW} END,
             CASE WHEN i <= 5 THEN ${NOW - 10_000} ELSE ${NOW + 10_000} END
        FROM generate_series(1, 2000) i;
      ANALYZE merch_orders;
    `);
    const cases: Array<[string, unknown[], string]> = [
      [MERCH_TICK_RECOVER_SQL, [NOW], 'merch_orders_sending'],
      [MERCH_TICK_UNCONFIRMED_SQL, [NOW], 'merch_orders_unconfirmed'],
      [MERCH_TICK_PAID_QUEUE_SQL, [], 'merch_orders_paid_queue'],
    ];
    for (const [sql, params, index] of cases) {
      const plan = await explain(db, sql, params);
      expect(plan, sql).not.toMatch(/Seq Scan on merch_orders/);
      expect(plan, sql).toContain(index);
    }
  });
});
