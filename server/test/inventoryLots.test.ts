// Inventory lots (docs/FIRESTORE_MIGRATION.md §3.4, #330): identical
// provenance grant rows consolidate into one lot, so trade-in writes scale
// with lots, not units — without moving purchase/royalty provenance.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPgStore } from '../src/store/pg.js';
import { createApp } from '../src/app.js';
import { listBucks, tradeable } from '../src/bucks.js';
import { revokeGrant } from '../src/bucksDb.js';
import { type Db } from '../src/db.js';
import { claimCreditPurchase } from '../src/giftCards.js';
import { CATALOG_ITEMS } from '../src/itemCatalog.js';
import { migrate } from '../src/migrations.js';
import { openEmptyTestDb, openTestDb } from './testDb.js';

let db: Db;
let app: ReturnType<typeof createApp>;

beforeAll(async () => {
  db = await openTestDb();
  app = createApp(db, { googleClientIds: ['web'], appleClientIds: [], allowedOrigins: ['capacitor://localhost'], devAuth: true });
});
afterAll(() => db.close());

async function signIn(name: string) {
  const r = await app.request('/auth/dev', {
    method: 'POST',
    body: JSON.stringify({ name }),
    headers: { 'Content-Type': 'application/json' },
  });
  expect(r.status).toBe(200);
  return (await r.json()) as { token: string; user: { id: string } };
}
const tradeIn = (token: string, body: unknown) =>
  app.request('/bag/trade-in', {
    method: 'POST',
    body: JSON.stringify(body),
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
  });
type Lot = { id: string; item_id: string; quantity: number; source: string; unit_cents: number | null; royalty_ref: string | null; purchase_id: string | null };
const lotsOf = (userId: string, item: string) =>
  db.query<Lot>('SELECT id, item_id, quantity, source, unit_cents, royalty_ref, purchase_id FROM inventory WHERE user_id = $1 AND item_id = $2 ORDER BY id', [userId, item]);
const creditOf = async (userId: string) =>
  Number((await db.query<{ credit_cents: number }>('SELECT credit_cents FROM users WHERE id = $1', [userId]))[0].credit_cents);

describe('inventory lots', () => {
  it('credit-shop grants merge into an identical lot; creator rows stay per-unit with stamped royalty refs', async () => {
    const u = await signIn('lot-grant');
    await db.query('UPDATE users SET credit_cents = 100000 WHERE id = $1', [u.user.id]);
    const buy = (items: string[], quantities: number[], unitCents: number[], mergeable: boolean[], cents: number) =>
      claimCreditPurchase(db, { userId: u.user.id, productId: 'test', finalCents: cents, items, quantities, unitCents, mergeable, now: Date.now() });
    await buy(['parasol'], [2], [50], [true], 100);
    const [lot] = await buy(['parasol'], [3], [50], [true], 150);
    const parasols = await lotsOf(u.user.id, 'parasol');
    expect(parasols).toHaveLength(1);
    expect(Number(parasols[0].quantity)).toBe(5);
    expect(lot.id).toBe(String(parasols[0].id));
    // a different unit value is a different lot (provenance differs)
    await buy(['parasol'], [1], [80], [true], 80);
    expect(await lotsOf(u.user.id, 'parasol')).toHaveLength(2);
    // creator units: one row each, royalty_ref stamped credit:<row id>
    const creator = await buy(['hammock', 'hammock'], [1, 1], [250, 250], [false, false], 500);
    const hammocks = await lotsOf(u.user.id, 'hammock');
    expect(hammocks).toHaveLength(2);
    expect(hammocks.map((h) => h.royalty_ref)).toEqual(hammocks.map((h) => `credit:${h.id}`));
    expect(creator.map((c) => c.id)).toEqual(hammocks.map((h) => String(h.id)));
  });

  it('pull grants (bonus treats) merge into one lot', async () => {
    const u = await signIn('lot-treat');
    for (let i = 0; i < 4; i++) await createPgStore(db).pets.grantBonusTreat({ now: Date.now() + i }, { userId: u.user.id });
    const treats = await lotsOf(u.user.id, 'crab-treat');
    expect(treats).toHaveLength(1);
    expect(Number(treats[0].quantity)).toBe(4);
  });

  it('trade-in consumes across lots newest-first, one trade record per lot touched', async () => {
    const u = await signIn('lot-trade');
    const now = Date.now();
    // oldest: pull lot at list value; then a shop lot at 80c; newest: a gift lot at 60c
    await db.query(
      `INSERT INTO inventory (user_id, item_id, quantity, source, acquired_at, unit_cents, royalty_ref) VALUES
       ($1, 'conch', 30, 'pull', $2, NULL, NULL),
       ($1, 'conch', 30, 'shop', $3, 80, NULL),
       ($1, 'conch', 30, 'gift', $4, 60, 'credit:999999999')`,
      [u.user.id, now - 3000, now - 2000, now - 1000],
    );
    const before = await creditOf(u.user.id);
    const r = await tradeIn(u.token, { item: 'conch', quantity: 50 });
    expect(r.status).toBe(200);
    // 30 gift units at 60c + 20 shop units at 80c, pull lot untouched
    expect(await creditOf(u.user.id)).toBe(before + 30 * 60 + 20 * 80);
    const rows = await lotsOf(u.user.id, 'conch');
    expect(rows.map((x) => [x.source, Number(x.quantity)])).toEqual([
      ['pull', 30],
      ['shop', 10],
      ['gift', 0],
    ]);
    const trades = await db.query<{ quantity: number; value_cents: number }>(
      'SELECT quantity, value_cents FROM trade_ins WHERE user_id = $1 ORDER BY id',
      [u.user.id],
    );
    expect(trades.map((t) => [Number(t.quantity), Number(t.value_cents)])).toEqual([
      [30, 1800],
      [20, 1600],
    ]);
  });

  it('refund clawback per purchase stays exact beside consolidated lots', async () => {
    const u = await signIn('lot-refund');
    await db.query('UPDATE users SET credit_cents = 10000 WHERE id = $1', [u.user.id]);
    const [purchase] = await db.query<{ id: string }>(
      `INSERT INTO purchases (user_id, store, transaction_id, product_id, environment, purchased_at, granted_at)
       VALUES ($1, 'dev', 'lot-refund-tx', 'item_parasol', 'test', 1, 1) RETURNING id`,
      [u.user.id],
    );
    // the purchase's row (never consolidated) partially traded in, plus a
    // consolidated credit lot of the same item traded in too
    const [storeRow] = await db.query<{ id: string }>(
      `INSERT INTO inventory (user_id, item_id, quantity, source, acquired_at, purchase_id)
       VALUES ($1, 'parasol', 3, 'shop', 1000, $2) RETURNING id`,
      [u.user.id, purchase.id],
    );
    await claimCreditPurchase(db, {
      userId: u.user.id, productId: 'test', finalCents: 100,
      items: ['parasol'], quantities: [2], unitCents: [50], mergeable: [true], now: 2000,
    });
    const [lot] = await lotsOf(u.user.id, 'parasol').then((r) => r.filter((x) => x.purchase_id === null));
    await db.query(
      `INSERT INTO trade_ins (user_id, inventory_id, item_id, quantity, value_cents, created_at) VALUES
       ($1, $2, 'parasol', 2, 200, 3000), ($1, $3, 'parasol', 1, 50, 3001)`,
      [u.user.id, storeRow.id, lot.id],
    );
    await revokeGrant(db, { purchaseId: String(purchase.id), userId: u.user.id, product: undefined, now: 4000 });
    // only the purchase's traded value (200c) comes back out, not the lot's 50c
    expect(await creditOf(u.user.id)).toBe(10000 - 100 - 200);
  });

  it('quantity is conserved and lot count equals distinct provenance tuples', async () => {
    const u = await signIn('lot-conserve');
    await db.query('UPDATE users SET credit_cents = 1000000 WHERE id = $1', [u.user.id]);
    // deterministic pseudo-random grant stream over items x unit values
    let seed = 42;
    const rand = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
    const granted = new Map<string, number>();
    const tuples = new Set<string>();
    for (let i = 0; i < 60; i++) {
      const item = ['parasol', 'conch', 'starfish'][Math.floor(rand() * 3)];
      const unit = [30, 50, 80][Math.floor(rand() * 3)];
      const qty = 1 + Math.floor(rand() * 4);
      await claimCreditPurchase(db, {
        userId: u.user.id, productId: 'test', finalCents: unit * qty,
        items: [item], quantities: [qty], unitCents: [unit], mergeable: [true], now: Date.now() + i,
      });
      granted.set(item, (granted.get(item) ?? 0) + qty);
      tuples.add(`${item}|${unit}`);
    }
    const rows = await db.query<{ item_id: string; quantity: number }>(
      'SELECT item_id, quantity FROM inventory WHERE user_id = $1',
      [u.user.id],
    );
    expect(rows).toHaveLength(tuples.size);
    for (const [item, qty] of granted)
      expect(rows.filter((r) => r.item_id === item).reduce((s, r) => s + Number(r.quantity), 0)).toBe(qty);
  });

  it('reviving a lot spent to zero resets acquired_at, so re-granted units sort as new', async () => {
    const u = await signIn('lot-revive');
    await db.query('UPDATE users SET credit_cents = 100000 WHERE id = $1', [u.user.id]);
    const buy = (qty: number, unit: number, now: number) =>
      claimCreditPurchase(db, {
        userId: u.user.id, productId: 'test', finalCents: qty * unit,
        items: ['parasol'], quantities: [qty], unitCents: [unit], mergeable: [true], now,
      });
    await buy(2, 50, 1000); // the lot that will be spent to zero
    await buy(1, 80, 3000); // a different-provenance lot, acquired between
    await db.query("UPDATE inventory SET quantity = 0 WHERE user_id = $1 AND item_id = 'parasol' AND unit_cents = 50", [u.user.id]);
    await buy(2, 50, 5000); // re-grant revives the zero lot
    const rows = await db.query<{ quantity: number; unit_cents: number; acquired_at: string }>(
      "SELECT quantity, unit_cents, acquired_at FROM inventory WHERE user_id = $1 AND item_id = 'parasol' ORDER BY unit_cents",
      [u.user.id],
    );
    expect(rows.map((r) => [Number(r.unit_cents), Number(r.quantity), Number(r.acquired_at)])).toEqual([
      [50, 2, 5000], // revived at the re-grant time, not the original 1000
      [80, 1, 3000],
    ]);
    // trade-in is newest-first: both revived 50c units go before the 80c lot.
    // With the stale 1000 timestamp the 80c unit would trade first (130c).
    const before = await creditOf(u.user.id);
    const r = await tradeIn(u.token, { item: 'parasol', quantity: 2 });
    expect(r.status).toBe(200);
    expect(await creditOf(u.user.id)).toBe(before + 100);
    const after = await lotsOf(u.user.id, 'parasol');
    expect(after.map((x) => [Number(x.unit_cents), Number(x.quantity)]).sort()).toEqual([
      [50, 0],
      [80, 1],
    ]);
  });

  it('creator row ids ascend in grant order, so per-unit royalty pairing holds', async () => {
    const u = await signIn('lot-creator-order');
    await db.query('UPDATE users SET credit_cents = 100000 WHERE id = $1', [u.user.id]);
    // creator units of one item with distinct per-unit values (shareOut
    // remainders), interleaved with a mergeable row: the caller pairs the
    // k-th returned creator row with the k-th unit's paid value, so ids
    // must ascend in grant order and unit values must stay paired.
    const granted = await claimCreditPurchase(db, {
      userId: u.user.id, productId: 'test', finalCents: 111 + 50 + 222 + 333,
      items: ['hammock', 'parasol', 'hammock', 'hammock'],
      quantities: [1, 1, 1, 1],
      unitCents: [111, 50, 222, 333],
      mergeable: [false, true, false, false],
      now: Date.now(),
    });
    const own = granted.filter((g) => g.item_id === 'hammock');
    expect(own).toHaveLength(3);
    const rows = await lotsOf(u.user.id, 'hammock'); // ORDER BY id
    expect(rows.map((h) => String(h.id))).toEqual(own.map((g) => g.id));
    expect(rows.map((h) => Number(h.unit_cents))).toEqual([111, 222, 333]);
    expect(rows.map((h) => h.royalty_ref)).toEqual(rows.map((h) => `credit:${h.id}`));
  });

  it('worst-case trade-in row writes: 2,000 unconsolidated vs 40 as lots (20 lines x 50)', async () => {
    const items = CATALOG_ITEMS.map((i) => i.id).filter((id) => tradeable(id) && id !== 'beach').slice(0, 20);
    expect(items).toHaveLength(20);
    const lines = items.map((item) => ({ item, quantity: 50 }));
    // before: gift-source rows never consolidate — 50 one-unit rows per item
    // is the pre-lot shape every source had
    const a = await signIn('lot-worst-before');
    for (const item of items)
      await db.query(
        `INSERT INTO inventory (user_id, item_id, quantity, source, acquired_at, unit_cents, royalty_ref)
         SELECT $1, $2, 1, 'gift', $3, $4, 'credit:' || g FROM generate_series(1, 50) g`,
        [a.user.id, item, Date.now(), (listBucks(item) ?? 1) * 10],
      );
    expect((await tradeIn(a.token, { lines })).status).toBe(200);
    const beforeTrades = Number(
      (await db.query<{ n: string }>('SELECT COUNT(*) AS n FROM trade_ins WHERE user_id = $1', [a.user.id]))[0].n,
    );
    // after: one pull lot of 50 per item
    const b = await signIn('lot-worst-after');
    for (const item of items)
      await db.query(
        `INSERT INTO inventory (user_id, item_id, quantity, source, acquired_at) VALUES ($1, $2, 50, 'pull', $3)`,
        [b.user.id, item, Date.now()],
      );
    expect((await tradeIn(b.token, { lines })).status).toBe(200);
    const afterTrades = Number(
      (await db.query<{ n: string }>('SELECT COUNT(*) AS n FROM trade_ins WHERE user_id = $1', [b.user.id]))[0].n,
    );
    // row writes = inventory updates + trade_ins inserts, one of each per row touched
    console.log(`worst-case trade-in row writes: before=${beforeTrades * 2} after=${afterTrades * 2}`);
    expect(beforeTrades).toBe(1000);
    expect(afterTrades).toBe(20);
  });
});

describe('migration 56: inventory lot backfill', () => {
  it('folds identical lots, repoints trade-ins, stamps creator royalty refs, leaves gift/store rows alone', async () => {
    const mdb = await openEmptyTestDb();
    try {
      await migrate(mdb, 55);
      const [u, creator] = ['00000000-0000-4000-8000-0000000000a1', '00000000-0000-4000-8000-0000000000a2'];
      for (const [id, code] of [[u, 'LOTAAA'], [creator, 'LOTBBB']] as const)
        await mdb.query('INSERT INTO users (id, provider, provider_sub, name, neighbor_code, created_at) VALUES ($1, $2, $3, $3, $4, 1)', [
          id, 'dev', code, code,
        ]);
      // three identical pull rows (one partly traded), two identical gift rows,
      // two identical store-purchase rows, two creator credit rows with royalties
      const pull = await mdb.query<{ id: string }>(
        `INSERT INTO inventory (user_id, item_id, quantity, source, acquired_at) VALUES
         ($1, 'conch', 2, 'pull', 10), ($1, 'conch', 3, 'pull', 20), ($1, 'conch', 4, 'pull', 30)
         RETURNING id`,
        [u],
      );
      await mdb.query(
        `INSERT INTO trade_ins (user_id, inventory_id, item_id, quantity, value_cents, created_at)
         VALUES ($1, $2, 'conch', 1, 50, 40)`,
        [u, pull[2].id],
      );
      await mdb.query(
        `INSERT INTO inventory (user_id, item_id, quantity, source, acquired_at, unit_cents, royalty_ref) VALUES
         ($1, 'starfish', 1, 'gift', 10, 60, 'credit:111'), ($1, 'starfish', 1, 'gift', 20, 60, 'credit:222')`,
        [u],
      );
      const [purchase] = await mdb.query<{ id: string }>(
        `INSERT INTO purchases (user_id, store, transaction_id, product_id, environment, purchased_at, granted_at)
         VALUES ($1, 'dev', 'lot-mig-tx', 'item_parasol', 'test', 1, 1) RETURNING id`,
        [u],
      );
      await mdb.query(
        `INSERT INTO inventory (user_id, item_id, quantity, source, acquired_at, purchase_id) VALUES
         ($1, 'parasol', 1, 'shop', 10, $2), ($1, 'parasol', 1, 'shop', 20, $2)`,
        [u, purchase.id],
      );
      const [submission] = await mdb.query<{ id: string }>(
        `INSERT INTO item_submissions (id, submitter_user_id, submitter_beach_code, name, slug, behavior,
           size_min, size_max, proposed_price_cents, proposed_frequency, asset_format, asset_filename,
           asset_mime, asset_bytes, asset_size, terms_accepted, terms_version, terms_accepted_at, created_at, updated_at)
         VALUES (gen_random_uuid(), $1, 'LOTBBB', 'Hammock', 'hammock', 'fixed', 1, 1, 250, 'shop',
           'beech-json', 'h.json', 'application/json', '\\x7b7d', 2, true, '1', 1, 1, 1) RETURNING id`,
        [creator],
      );
      const creatorRows = await mdb.query<{ id: string }>(
        `INSERT INTO inventory (user_id, item_id, quantity, source, acquired_at, unit_cents) VALUES
         ($1, 'hammock', 1, 'shop', 10, 250), ($1, 'hammock', 1, 'shop', 20, 250) RETURNING id`,
        [u],
      );
      for (const r of creatorRows)
        await mdb.query(
          `INSERT INTO creator_royalties (submission_id, creator_user_id, buyer_user_id, product_id, purchase_ref, sale_price_cents, credit_cents, created_at)
           VALUES ($1, $2, $3, 'item_hammock', $4, 250, 80, 30)`,
          [submission.id, creator, u, `credit:${r.id}`],
        );

      await migrate(mdb);

      const conch = await mdb.query<{ id: string; quantity: number; acquired_at: string }>(
        "SELECT id, quantity, acquired_at FROM inventory WHERE user_id = $1 AND item_id = 'conch'",
        [u],
      );
      expect(conch).toHaveLength(1);
      expect(Number(conch[0].quantity)).toBe(9); // 2+3+4 conserved
      expect(Number(conch[0].acquired_at)).toBe(10); // earliest survives
      const [trade] = await mdb.query<{ inventory_id: string }>('SELECT inventory_id FROM trade_ins WHERE user_id = $1', [u]);
      expect(String(trade.inventory_id)).toBe(String(conch[0].id)); // repointed, not nulled
      // gift and store-purchase duplicates untouched
      expect(await mdb.query("SELECT id FROM inventory WHERE user_id = $1 AND item_id = 'starfish'", [u])).toHaveLength(2);
      expect(await mdb.query("SELECT id FROM inventory WHERE user_id = $1 AND item_id = 'parasol'", [u])).toHaveLength(2);
      // creator rows untouched, refs stamped explicit
      const hammocks = await mdb.query<{ id: string; royalty_ref: string }>(
        "SELECT id, royalty_ref FROM inventory WHERE user_id = $1 AND item_id = 'hammock' ORDER BY id",
        [u],
      );
      expect(hammocks.map((h) => h.royalty_ref)).toEqual(hammocks.map((h) => `credit:${h.id}`));
      // the lot index now refuses a second identical lot row
      await expect(
        mdb.query("INSERT INTO inventory (user_id, item_id, quantity, source, acquired_at) VALUES ($1, 'conch', 1, 'pull', 50)", [u]),
      ).rejects.toThrow(/duplicate key value violates unique constraint/);
    } finally {
      await mdb.close();
    }
  });
});
