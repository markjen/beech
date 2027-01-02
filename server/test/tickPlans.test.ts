// EXPLAIN regression tests for the per-minute tick queries: at prod-shaped
// sizes (thousands of accumulated sessions, tens of subscriptions, hundreds
// of merch orders) the push candidate query must probe sessions by PK per
// subscription and each merch queue query must use its partial index —
// never a seq scan of sessions/merch_orders, which is what the ticks did
// every minute (~3.9M tuples/day examined returning ~0 rows).
import { describe, expect, it } from 'vitest';
import { PUSH_KINDS, PUSH_TICK_CANDIDATES_SQL } from '../src/push.js';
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
    // Explain with the exact production kind array, not a stand-in.
    const kinds = Object.keys(PUSH_KINDS);
    const plan = await explain(db, PUSH_TICK_CANDIDATES_SQL, [kinds, NOW, NOW - 3600_000, 500, NOW - 600_000]);
    expect(plan).not.toMatch(/Seq Scan on sessions/);
    expect(plan).toMatch(/Index Scan.*sessions_pkey|Index Only Scan.*sessions_pkey/);
    // Semantics spot-check: all 40 subscribed users are candidates.
    const rows = await db.query<{ user_id: string }>(PUSH_TICK_CANDIDATES_SQL, [kinds, NOW, NOW - 3600_000, 500, NOW - 600_000]);
    expect(rows).toHaveLength(40);
  });

  it('push candidates exclude ineligible users, matching the old plain-join query', async () => {
    const db = await openTestDb();
    // Seven otherwise-eligible users; only 1 (control) and 7 (duplicate
    // subscriptions, must appear once) qualify. 2: expired-only session.
    // 3: subscription pointing at user 1's session. 4: pushed recently
    // (push_state inside the window). 5: inbox already pushed. 6: only a
    // non-push kind ('star') unpushed.
    await db.exec(`
      INSERT INTO users (id, provider, provider_sub, neighbor_code, created_at)
      SELECT md5('neg' || i)::uuid, 'dev', 'neg' || i, 'neg' || i, ${NOW} FROM generate_series(1, 7) i;
      INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES
        ('s1', md5('neg1')::uuid, ${NOW}, ${NOW + 60_000}),
        ('s2', md5('neg2')::uuid, ${NOW}, ${NOW - 1}),
        ('s3', md5('neg3')::uuid, ${NOW}, ${NOW + 60_000}),
        ('s4', md5('neg4')::uuid, ${NOW}, ${NOW + 60_000}),
        ('s5', md5('neg5')::uuid, ${NOW}, ${NOW + 60_000}),
        ('s6', md5('neg6')::uuid, ${NOW}, ${NOW + 60_000}),
        ('s7', md5('neg7')::uuid, ${NOW}, ${NOW + 60_000}),
        ('s7b', md5('neg7')::uuid, ${NOW}, ${NOW + 60_000});
      INSERT INTO push_subscriptions (user_id, session_hash, platform, endpoint, created_at) VALUES
        (md5('neg1')::uuid, 's1', 'web', 'https://push.example/neg1', ${NOW}),
        (md5('neg2')::uuid, 's2', 'web', 'https://push.example/neg2', ${NOW}),
        (md5('neg3')::uuid, 's1', 'web', 'https://push.example/neg3', ${NOW}),
        (md5('neg4')::uuid, 's4', 'web', 'https://push.example/neg4', ${NOW}),
        (md5('neg5')::uuid, 's5', 'web', 'https://push.example/neg5', ${NOW}),
        (md5('neg6')::uuid, 's6', 'web', 'https://push.example/neg6', ${NOW}),
        (md5('neg7')::uuid, 's7', 'web', 'https://push.example/neg7a', ${NOW}),
        (md5('neg7')::uuid, 's7', 'web', 'https://push.example/neg7b', ${NOW}),
        (md5('neg7')::uuid, 's7b', 'web', 'https://push.example/neg7c', ${NOW});
      INSERT INTO inbox (user_id, kind, created_at, pushed_at) VALUES
        (md5('neg1')::uuid, 'gift', ${NOW}, NULL),
        (md5('neg2')::uuid, 'gift', ${NOW}, NULL),
        (md5('neg3')::uuid, 'gift', ${NOW}, NULL),
        (md5('neg4')::uuid, 'gift', ${NOW}, NULL),
        (md5('neg5')::uuid, 'gift', ${NOW}, ${NOW}),
        (md5('neg6')::uuid, 'star', ${NOW}, NULL),
        (md5('neg7')::uuid, 'gift', ${NOW}, NULL);
      INSERT INTO push_state (user_id, last_push_at) VALUES (md5('neg4')::uuid, ${NOW});
    `);
    const params = [Object.keys(PUSH_KINDS), NOW, NOW - 3600_000, 500, NOW - 600_000];
    const rows = await db.query<{ user_id: string }>(PUSH_TICK_CANDIDATES_SQL, params);
    const got = rows.map((r) => r.user_id).sort();
    const want = await db.query<{ id: string }>(
      `SELECT id FROM users WHERE provider_sub IN ('neg1', 'neg7') ORDER BY id`,
    );
    expect(got).toEqual(want.map((r) => r.id));
    // Equivalence with the pre-#336 plain-join formulation on the same data.
    const OLD_SQL = `
      SELECT DISTINCT p.user_id
        FROM push_subscriptions p
        JOIN sessions s ON s.token_hash = p.session_hash AND s.user_id = p.user_id AND s.expires_at > $2
       WHERE EXISTS (SELECT 1 FROM inbox i WHERE i.user_id = p.user_id AND i.pushed_at IS NULL AND i.kind = ANY($1::text[]))
         AND NOT EXISTS (SELECT 1 FROM push_state ps WHERE ps.user_id = p.user_id AND ps.last_push_at > $3)
       LIMIT $4`;
    const old = await db.query<{ user_id: string }>(OLD_SQL, params.slice(0, 4));
    expect(old.map((r) => r.user_id).sort()).toEqual(got);
    // A stale claim makes its owner a candidate even when they are not
    // push-eligible (neg2's session is expired, neg4 pushed inside the
    // hour), stale first so the limit cannot starve recovery; a fresh
    // claim does not.
    await db.exec(`
      INSERT INTO push_state (user_id, last_push_at, claim_id, claimed_at) VALUES
        (md5('neg2')::uuid, ${NOW}, 'stale-claim', ${NOW - 600_000}),
        (md5('neg5')::uuid, ${NOW}, 'fresh-claim', ${NOW - 599_999});
      UPDATE push_state SET claim_id = 'stale-claim-4', claimed_at = ${NOW - 600_001}
       WHERE user_id = md5('neg4')::uuid;
    `);
    const withStale = await db.query<{ user_id: string }>(PUSH_TICK_CANDIDATES_SQL, params);
    const ids = await db.query<{ id: string; provider_sub: string }>(
      `SELECT id, provider_sub FROM users WHERE provider_sub LIKE 'neg%'`,
    );
    const name = new Map(ids.map((r) => [r.id, r.provider_sub]));
    expect(withStale.map((r) => name.get(r.user_id)).sort()).toEqual(['neg1', 'neg2', 'neg4', 'neg7']);
    expect(withStale.slice(0, 2).map((r) => name.get(r.user_id)).sort()).toEqual(['neg2', 'neg4']);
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
