// Royalty aggregation (docs/FIRESTORE_MIGRATION.md §3.4, #330, migration
// 57): one creator_royalties row per (creator, submission, purchase) with
// the exact sum of per-unit royalties; reversal component-keyed per unit
// traded in, so amounts and timing match the old per-unit rows.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import {
  awardCreatorCredit, reverseCreatorCreditByRef, reverseCreatorCreditUnits,
} from '../src/creatorCredit.js';
import { createPgDb, type Db } from '../src/db.js';
import { migrate } from '../src/migrations.js';
import { openEmptyTestDb, openTestDb } from './testDb.js';

let db: Db;
let app: ReturnType<typeof createApp>;

beforeAll(async () => {
  db = await openTestDb();
  app = createApp(db, { googleClientIds: ['web'], appleClientIds: [], allowedOrigins: [], devAuth: true });
});
afterAll(() => db.close());

async function signIn(name: string) {
  const r = await app.request('/auth/dev', {
    method: 'POST', body: JSON.stringify({ name }), headers: { 'Content-Type': 'application/json' },
  });
  expect(r.status).toBe(200);
  return (await r.json()) as { token: string; user: { id: string } };
}
const post = (token: string, path: string, body: unknown) =>
  app.request(path, {
    method: 'POST', body: JSON.stringify(body),
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
  });
const creditOf = async (userId: string) =>
  Number((await db.query<{ credit_cents: number }>('SELECT credit_cents FROM users WHERE id = $1', [userId]))[0].credit_cents);

/** An approved, for-sale community item: hammock at 180c (18 bucks). */
async function seedOffer(creatorId: string, code: string, item = 'hammock') {
  const [sub] = await db.query<{ id: string }>(
    `INSERT INTO item_submissions (id, submitter_user_id, submitter_beach_code, name, slug, behavior,
       size_min, size_max, proposed_price_cents, proposed_frequency, asset_format, asset_filename,
       asset_mime, asset_bytes, asset_size, terms_accepted, terms_version, terms_accepted_at,
       status, approved_price_cents, product_id, item_id, for_sale, created_at, updated_at)
     VALUES (gen_random_uuid(), $1, $2, 'Hammock', $3, 'fixed', 1, 1, 180, 'shop',
       'beech-json', 'h.json', 'application/json', '\\x7b7d', 2, true, '1', 1,
       'approved', 180, $4, $5, true, 1, 1) RETURNING id`,
    [creatorId, code, `hammock-${code.toLowerCase()}`, `item_${item}`, item],
  );
  return sub.id;
}

describe('royalty aggregation', () => {
  it('400-unit basket writes 1 royalty row with the exact per-unit-rounded total; partial/gift trade-in reverses exact components', async () => {
    const creator = await signIn('agg-creator');
    const buyer = await signIn('agg-buyer');
    const friend = await signIn('agg-friend');
    const submissionId = await seedOffer(creator.user.id, 'AGGAAA');
    await db.query('UPDATE users SET credit_cents = 100000 WHERE id = $1', [buyer.user.id]);

    // 20 lines x 20 = 400 units at 180c. Per-unit royalty rounds 54c -> 50c,
    // so the exact total is 400 x 50 = 20000c — NOT 30% of the 72000c total
    // (21600c), which is what aggregating before rounding would pay.
    const bought = await post(buyer.token, '/store/buy', {
      basket: Array.from({ length: 20 }, () => ({ product: 'item_hammock', quantity: 20 })),
      requestId: crypto.randomUUID(),
    });
    expect(bought.status, await bought.clone().text()).toBe(200);

    const royalties = await db.query<{
      purchase_ref: string; units: number; sale_price_cents: number; credit_cents: number;
      reversed_units: number; reversed_cents: number; refunded_at: number | null;
    }>('SELECT purchase_ref, units, sale_price_cents, credit_cents, reversed_units, reversed_cents, refunded_at FROM creator_royalties WHERE submission_id = $1', [submissionId]);
    expect(royalties).toHaveLength(1);
    expect(royalties[0]).toMatchObject({ units: 400, sale_price_cents: 72000, credit_cents: 20000, reversed_units: 0, reversed_cents: 0, refunded_at: null });
    expect(royalties[0].purchase_ref).toMatch(/^credit-agg:/);
    expect(await creditOf(creator.user.id)).toBe(20000);
    // one ledger entry and sales_count still counts units
    expect(await db.query("SELECT 1 FROM credit_ledger WHERE user_id = $1 AND kind = 'creator_royalty'", [creator.user.id])).toHaveLength(1);
    const [sub] = await db.query<{ sales_count: number; total_credit_earned_cents: number }>(
      'SELECT sales_count, total_credit_earned_cents FROM item_submissions WHERE id = $1', [submissionId]);
    expect(sub).toMatchObject({ sales_count: 400, total_credit_earned_cents: 20000 });
    // inventory groups into one row under the aggregated ref
    const inv = await db.query<{ quantity: number; unit_cents: number; royalty_ref: string }>(
      "SELECT quantity, unit_cents, royalty_ref FROM inventory WHERE user_id = $1 AND item_id = 'hammock'", [buyer.user.id]);
    expect(inv).toHaveLength(1);
    expect(inv[0]).toMatchObject({ quantity: 400, unit_cents: 180, royalty_ref: royalties[0].purchase_ref });

    // partial trade-in: exactly that unit's 50c component goes back, now
    expect((await post(buyer.token, '/bag/trade-in', { item: 'hammock', quantity: 1 })).status).toBe(200);
    expect(await creditOf(creator.user.id)).toBe(19950);
    let [r] = await db.query<{ reversed_units: number; reversed_cents: number; refunded_at: number | null }>(
      'SELECT reversed_units, reversed_cents, refunded_at FROM creator_royalties WHERE submission_id = $1', [submissionId]);
    expect(r).toMatchObject({ reversed_units: 1, reversed_cents: 50, refunded_at: null });

    // a gifted unit carries its component: friend trades it, another 50c back
    const [{ code }] = await db.query<{ code: string }>('SELECT code FROM beach WHERE id = $1', [friend.user.id]);
    expect((await post(buyer.token, '/gifts', { code, item: 'hammock' })).status).toBe(200);
    expect((await post(friend.token, '/bag/trade-in', { item: 'hammock' })).status).toBe(200);
    expect(await creditOf(creator.user.id)).toBe(19900);

    // full reversal of the remainder is exact; a duplicate is a no-op
    await reverseCreatorCreditByRef(db, royalties[0].purchase_ref, Date.now());
    expect(await creditOf(creator.user.id)).toBe(0);
    [r] = await db.query('SELECT reversed_units, reversed_cents, refunded_at FROM creator_royalties WHERE submission_id = $1', [submissionId]);
    expect(r.reversed_units).toBe(400);
    expect(r.reversed_cents).toBe(20000);
    expect(r.refunded_at).not.toBeNull();
    await reverseCreatorCreditByRef(db, royalties[0].purchase_ref, Date.now());
    expect(await creditOf(creator.user.id)).toBe(0);
    const [subAfter] = await db.query<{ sales_count: number; total_credit_earned_cents: number }>(
      'SELECT sales_count, total_credit_earned_cents FROM item_submissions WHERE id = $1', [submissionId]);
    expect(subAfter).toMatchObject({ sales_count: 0, total_credit_earned_cents: 0 });
  });

  it('duplicate purchase ref and duplicate store_purchase_id each pay one royalty', async () => {
    const creator = await signIn('dup-creator');
    const buyer = await signIn('dup-buyer');
    const submissionId = await seedOffer(creator.user.id, 'DUPAAA', 'parasol');
    const offer = {
      id: submissionId, submitter_user_id: creator.user.id, product_id: 'item_parasol',
      item_id: 'parasol', approved_price_cents: 180, for_sale: true, status: 'approved' as const,
    };
    const now = Date.now();
    // same purchase_ref twice: one row, credited once
    await awardCreatorCredit(db, { offer, buyer: buyer.user.id, purchaseRef: 'credit-agg:dup-test', paidCents: 360, units: 2, creditCents: 100, now });
    await awardCreatorCredit(db, { offer, buyer: buyer.user.id, purchaseRef: 'credit-agg:dup-test', paidCents: 360, units: 2, creditCents: 100, now });
    expect(await creditOf(creator.user.id)).toBe(100);

    // two different purchase refs naming one store purchase: only one royalty
    const [purchase] = await db.query<{ id: string }>(
      `INSERT INTO purchases (user_id, store, transaction_id, product_id, environment, purchased_at, granted_at)
       VALUES ($1, 'apple', 'agg-dup-tx', 'item_parasol', 'Production', $2, $2) RETURNING id`,
      [buyer.user.id, now],
    );
    await awardCreatorCredit(db, { offer, buyer: buyer.user.id, purchaseRef: `store:${purchase.id}`, storePurchaseId: purchase.id, paidCents: 180, now });
    await awardCreatorCredit(db, { offer, buyer: buyer.user.id, purchaseRef: 'store:other-ref', storePurchaseId: purchase.id, paidCents: 180, now });
    const rows = await db.query('SELECT id FROM creator_royalties WHERE submission_id = $1', [submissionId]);
    expect(rows).toHaveLength(2); // the aggregated credit row + one store row
    expect(await creditOf(creator.user.id)).toBe(150); // 100 + one 50c store royalty
  });

  it('over-reversing component throws and rolls back the trade-in', async () => {
    const creator = await signIn('over-creator');
    const buyer = await signIn('over-buyer');
    const submissionId = await seedOffer(creator.user.id, 'OVERAA', 'deckchair');
    await db.query('UPDATE users SET credit_cents = 10000 WHERE id = $1', [buyer.user.id]);
    const bought = await post(buyer.token, '/store/buy', {
      basket: [{ product: 'item_deckchair', quantity: 2 }], requestId: crypto.randomUUID(),
    });
    expect(bought.status, await bought.clone().text()).toBe(200);
    expect(await creditOf(creator.user.id)).toBe(100); // 2 x 50c
    const buyerBefore = await creditOf(buyer.user.id);
    // Simulate the royalty already fully component-reversed (refunded_at
    // still null): trading another unit in must fail closed, not drift.
    await db.query(
      'UPDATE creator_royalties SET reversed_units = units, reversed_cents = credit_cents WHERE submission_id = $1',
      [submissionId],
    );
    const traded = await post(buyer.token, '/bag/trade-in', { item: 'deckchair', quantity: 1 });
    expect(traded.status).toBeGreaterThanOrEqual(500);
    // whole trade-in rolled back: inventory, buyer credit, creator credit
    const inv = await db.query<{ quantity: number }>(
      "SELECT quantity FROM inventory WHERE user_id = $1 AND item_id = 'deckchair'", [buyer.user.id]);
    expect(inv).toEqual([{ quantity: 2 }]);
    expect(await creditOf(buyer.user.id)).toBe(buyerBefore);
    expect(await creditOf(creator.user.id)).toBe(100);
    expect(await db.query('SELECT 1 FROM trade_ins WHERE user_id = $1', [buyer.user.id])).toHaveLength(0);
  });

  it('trading in a self-purchased aggregated unit (ref stamped, no royalty row) is a no-op reversal', async () => {
    const creator = await signIn('self-creator');
    await seedOffer(creator.user.id, 'SELFAA', 'towel');
    await db.query('UPDATE users SET credit_cents = 10000 WHERE id = $1', [creator.user.id]);
    const bought = await post(creator.token, '/store/buy', {
      basket: [{ product: 'item_towel', quantity: 2 }], requestId: crypto.randomUUID(),
    });
    expect(bought.status, await bought.clone().text()).toBe(200);
    // no royalty on own purchase, but inventory still carries the agg ref
    expect(await db.query('SELECT 1 FROM creator_royalties WHERE creator_user_id = $1', [creator.user.id])).toHaveLength(0);
    const inv = await db.query<{ royalty_ref: string }>(
      "SELECT royalty_ref FROM inventory WHERE user_id = $1 AND item_id = 'towel'", [creator.user.id]);
    expect(inv[0].royalty_ref).toMatch(/^credit-agg:/);
    const before = await creditOf(creator.user.id);
    expect((await post(creator.token, '/bag/trade-in', { item: 'towel', quantity: 1 })).status).toBe(200);
    // only the trade-in value lands; no royalty clawback, no throw
    expect(await creditOf(creator.user.id)).toBeGreaterThan(before);
    expect(await db.query('SELECT 1 FROM creator_royalties WHERE creator_user_id = $1', [creator.user.id])).toHaveLength(0);
  });

  // The stale-snapshot race needs two connections: PGlite is
  // single-connection, so this runs only against real Postgres
  // (TEST_DATABASE_URL, as in CI). Tx A reverses and holds its transaction
  // open; tx B's full reversal must wait on the royalty row lock and then
  // act on the newest committed version.
  it.skipIf(!process.env.TEST_DATABASE_URL)(
    'concurrent partial-then-full and duplicate full reversals claw back exactly once',
    async () => {
      const url = process.env.TEST_DATABASE_URL!;
      const worker = (process.env.VITEST_POOL_ID ?? process.env.VITEST_WORKER_ID ?? '1').replace(/[^a-z0-9_]/gi, '_');
      const schema = `test_royalty_conc_${worker}`;
      const dbA = createPgDb({ url, schema, synchronousCommitOff: true, allowExitOnIdle: true });
      const dbB = createPgDb({ url, schema, synchronousCommitOff: true, allowExitOnIdle: true });
      try {
        await dbA.exec(`DROP SCHEMA IF EXISTS "${schema}" CASCADE; CREATE SCHEMA "${schema}";`);
        await migrate(dbA);
        const creator = '00000000-0000-4000-8000-0000000000c1';
        const buyer = '00000000-0000-4000-8000-0000000000c2';
        for (const [id, code] of [[creator, 'CONAAA'], [buyer, 'CONBBB']] as const)
          await dbA.query('INSERT INTO users (id, provider, provider_sub, name, neighbor_code, created_at, credit_cents) VALUES ($1, $2, $3, $3, $4, 1, $5)',
            [id, 'dev', code, code, id === creator ? 200 : 0]);
        const [sub] = await dbA.query<{ id: string }>(
          `INSERT INTO item_submissions (id, submitter_user_id, submitter_beach_code, name, slug, behavior,
             size_min, size_max, proposed_price_cents, proposed_frequency, asset_format, asset_filename,
             asset_mime, asset_bytes, asset_size, terms_accepted, terms_version, terms_accepted_at,
             status, approved_price_cents, product_id, item_id, for_sale, created_at, updated_at, sales_count, total_credit_earned_cents)
           VALUES (gen_random_uuid(), $1, 'CONAAA', 'Hammock', 'hammock-conc', 'fixed', 1, 1, 180, 'shop',
             'beech-json', 'h.json', 'application/json', '\\x7b7d', 2, true, '1', 1,
             'approved', 180, 'item_hammock', 'hammock', true, 1, 1, 4, 200) RETURNING id`,
          [creator],
        );
        await dbA.query(
          `INSERT INTO creator_royalties (submission_id, creator_user_id, buyer_user_id, product_id, purchase_ref,
             sale_price_cents, credit_cents, units, created_at)
           VALUES ($1, $2, $3, 'item_hammock', 'credit-agg:conc', 720, 200, 4, 10)`,
          [sub.id, creator, buyer],
        );

        const holdOpen = async (fn: (tx: Db) => Promise<void>) => {
          let started!: () => void;
          let release!: () => void;
          const startedP = new Promise<void>((r) => { started = r; });
          const releaseP = new Promise<void>((r) => { release = r; });
          const done = dbA.withTransaction(async (tx) => { await fn(tx); started(); await releaseP; });
          await startedP;
          return { done, release };
        };

        // Partial (1 unit / 50c) commits while the full reversal waits:
        // full must claw back only the remaining 3 units / 150c.
        const a = await holdOpen((tx) => reverseCreatorCreditUnits(tx, 'credit-agg:conc', 1, 50, 100));
        const bFull = dbB.withTransaction((tx) => reverseCreatorCreditByRef(tx, 'credit-agg:conc', 200));
        await new Promise((r) => setTimeout(r, 250)); // let B block on the row lock
        a.release();
        await Promise.all([a.done, bFull]);
        const [after] = await dbA.query<{ reversed_units: number; reversed_cents: number; refunded_at: number | null }>(
          "SELECT reversed_units, reversed_cents, refunded_at FROM creator_royalties WHERE purchase_ref = 'credit-agg:conc'");
        // refunded_at is BIGINT: pg returns it as a string
        expect(after).toMatchObject({ reversed_units: 4, reversed_cents: 200 });
        expect(Number(after.refunded_at)).toBe(200);
        const [creatorRow] = await dbA.query<{ credit_cents: number; creator_credit_debt_cents: number }>(
          'SELECT credit_cents, creator_credit_debt_cents FROM users WHERE id = $1', [creator]);
        expect(creatorRow).toMatchObject({ credit_cents: 0, creator_credit_debt_cents: 0 });
        const [subRow] = await dbA.query<{ sales_count: number; total_credit_earned_cents: number }>(
          'SELECT sales_count, total_credit_earned_cents FROM item_submissions WHERE id = $1', [sub.id]);
        expect(subRow).toMatchObject({ sales_count: 0, total_credit_earned_cents: 0 });

        // Duplicate full reversal racing the first: second is a no-op,
        // not an "over-reverses" throw.
        await dbA.query('UPDATE users SET credit_cents = 100 WHERE id = $1', [creator]);
        await dbA.query('UPDATE item_submissions SET sales_count = 2, total_credit_earned_cents = 100 WHERE id = $1', [sub.id]);
        await dbA.query(
          `INSERT INTO creator_royalties (submission_id, creator_user_id, buyer_user_id, product_id, purchase_ref,
             sale_price_cents, credit_cents, units, created_at)
           VALUES ($1, $2, $3, 'item_hammock', 'credit-agg:conc-dup', 360, 100, 2, 10)`,
          [sub.id, creator, buyer],
        );
        const a2 = await holdOpen((tx) => reverseCreatorCreditByRef(tx, 'credit-agg:conc-dup', 300));
        const bDup = dbB.withTransaction((tx) => reverseCreatorCreditByRef(tx, 'credit-agg:conc-dup', 400));
        await new Promise((r) => setTimeout(r, 250));
        a2.release();
        await Promise.all([a2.done, bDup]); // neither throws
        const [creator2] = await dbA.query<{ credit_cents: number; creator_credit_debt_cents: number }>(
          'SELECT credit_cents, creator_credit_debt_cents FROM users WHERE id = $1', [creator]);
        expect(creator2).toMatchObject({ credit_cents: 0, creator_credit_debt_cents: 0 });
        const [sub2] = await dbA.query<{ sales_count: number; total_credit_earned_cents: number }>(
          'SELECT sales_count, total_credit_earned_cents FROM item_submissions WHERE id = $1', [sub.id]);
        expect(sub2).toMatchObject({ sales_count: 0, total_credit_earned_cents: 0 });
      } finally {
        await dbA.exec(`DROP SCHEMA IF EXISTS "${schema}" CASCADE;`).catch(() => {});
        await dbA.close();
        await dbB.close();
      }
    },
  );

  it('migration 57 backfills reversed counters losslessly; legacy rows read as units=1', async () => {
    const mdb = await openEmptyTestDb();
    try {
      await migrate(mdb, 56);
      const [creator, buyer] = ['00000000-0000-4000-8000-0000000000b1', '00000000-0000-4000-8000-0000000000b2'];
      for (const [id, code] of [[creator, 'MIGAAA'], [buyer, 'MIGBBB']] as const)
        await mdb.query('INSERT INTO users (id, provider, provider_sub, name, neighbor_code, created_at) VALUES ($1, $2, $3, $3, $4, 1)', [id, 'dev', code, code]);
      const [sub] = await mdb.query<{ id: string }>(
        `INSERT INTO item_submissions (id, submitter_user_id, submitter_beach_code, name, slug, behavior,
           size_min, size_max, proposed_price_cents, proposed_frequency, asset_format, asset_filename,
           asset_mime, asset_bytes, asset_size, terms_accepted, terms_version, terms_accepted_at, created_at, updated_at)
         VALUES (gen_random_uuid(), $1, 'MIGAAA', 'Hammock', 'hammock', 'fixed', 1, 1, 250, 'shop',
           'beech-json', 'h.json', 'application/json', '\\x7b7d', 2, true, '1', 1, 1, 1) RETURNING id`,
        [creator],
      );
      await mdb.query(
        `INSERT INTO creator_royalties (submission_id, creator_user_id, buyer_user_id, product_id, purchase_ref, sale_price_cents, credit_cents, refunded_at, created_at) VALUES
         ($1, $2, $3, 'item_hammock', 'credit:1', 250, 80, 99, 10),
         ($1, $2, $3, 'item_hammock', 'credit:2', 250, 80, NULL, 20)`,
        [sub.id, creator, buyer],
      );
      await migrate(mdb);
      const rows = await mdb.query<{ purchase_ref: string; units: number; reversed_units: number; reversed_cents: number }>(
        'SELECT purchase_ref, units, reversed_units, reversed_cents FROM creator_royalties ORDER BY purchase_ref');
      expect(rows).toEqual([
        { purchase_ref: 'credit:1', units: 1, reversed_units: 1, reversed_cents: 80 },
        { purchase_ref: 'credit:2', units: 1, reversed_units: 0, reversed_cents: 0 },
      ]);
    } finally {
      await mdb.close();
    }
  });
});
