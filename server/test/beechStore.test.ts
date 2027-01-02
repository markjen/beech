// BeechStore contract tests (Firestore migration #330): implemented
// commands (Stage 1 exemplars + Stage 3 wave 1 reads) behave exactly as
// the code they were lifted from, everything else is a tracked
// NotImplemented, DATA_BACKEND parsing fails fast, and the raw-SQL
// ratchet holds its baseline.
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Db } from '../src/db.js';
import { creditBalance } from '../src/bucksDb.js';
import { shoreGraph } from '../src/shore.js';
import { createPgStore, NOT_IMPLEMENTED_COMMANDS } from '../src/store/pg.js';
import { NotImplementedError } from '../src/store/types.js';
import { assertBackendImplemented, parseDataBackend } from '../src/store/backend.js';
import { openTestDb } from './testDb.js';
// @ts-expect-error plain .mjs script, no types
import { BASELINE, countRawSqlSites } from '../scripts/rawSqlRatchet.mjs';

let db: Db;
beforeAll(async () => {
  db = await openTestDb();
});
afterAll(async () => {
  await db.close();
});

const ctx = { now: 1_700_000_000_000 };

async function seedUser(debtCents = 0): Promise<string> {
  const id = randomUUID();
  const code = id.replace(/[^a-z0-9]/gi, '').slice(0, 6).toUpperCase();
  await db.query(
    'INSERT INTO users (id, provider, provider_sub, name, neighbor_code, created_at, creator_credit_debt_cents) VALUES ($1, $2, $3, $4, $5, $6, $7)',
    [id, 'dev', id, 'Store Tester', code, ctx.now, debtCents],
  );
  return id;
}

describe('BeechStore exemplars (Postgres)', () => {
  it('beaches.byCode matches shoreGraph().nodeByCode, incl. normalization', async () => {
    const owner = await seedUser();
    const beachId = randomUUID();
    await db.query(
      "INSERT INTO beach (id, owner_id, code, name, home, created_at) VALUES ($1, $2, 'K7F2QX', 'Exemplar', true, $3)",
      [beachId, owner, ctx.now],
    );
    const store = createPgStore(db);
    const viaStore = await store.beaches.byCode(ctx, { code: 'k7f 2qx' });
    const viaShore = await shoreGraph(db, store.beaches).nodeByCode('k7f 2qx');
    expect(viaStore).toEqual(viaShore);
    expect(viaStore?.id).toBe(beachId);
    expect(await store.beaches.byCode(ctx, { code: 'short' })).toBeNull();
    expect(await store.beaches.byCode(ctx, { code: 'ZZZZZZ' })).toBeNull();
    // byId: same projection, parity with the shoreGraph delegate.
    expect(await store.beaches.byId(ctx, { beachId })).toEqual(viaStore);
    expect(await shoreGraph(db, store.beaches).nodeById(beachId)).toEqual(viaStore);
    expect(await store.beaches.byId(ctx, { beachId: randomUUID() })).toBeNull();
  });

  it('accounts.sessionUser matches the requireUser lookup, incl. expiry passthrough', async () => {
    const store = createPgStore(db);
    const user = await seedUser();
    const expires = ctx.now + 86_400_000;
    await db.query('INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES ($1, $2, $3, $4)', [
      'hash-wave1', user, ctx.now, expires,
    ]);
    expect(await store.accounts.sessionUser(ctx, { tokenHash: 'hash-wave1' })).toEqual({
      id: user, name: 'Store Tester', expiresAt: expires,
    });
    expect(await store.accounts.sessionUser(ctx, { tokenHash: 'no-such-hash' })).toBeNull();
    // Expired row: the command still returns it — expiry is the caller's
    // call against its clock (requireUser rejects expiresAt < now), so
    // the command must not filter it out or the caller can't tell an
    // expired session from an unknown token.
    const expiredAt = ctx.now - 1;
    await db.query('INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES ($1, $2, $3, $4)', [
      'hash-expired', user, ctx.now - 86_400_000, expiredAt,
    ]);
    const expired = await store.accounts.sessionUser(ctx, { tokenHash: 'hash-expired' });
    expect(expired).toEqual({ id: user, name: 'Store Tester', expiresAt: expiredAt });
    expect(expired!.expiresAt < ctx.now).toBe(true); // caller decides: reject
  });

  it('readModels.voteCounts aggregates item_votes exactly as itemCatalog did', async () => {
    const store = createPgStore(db);
    const a = await seedUser();
    const b = await seedUser();
    await db.query(
      'INSERT INTO item_votes (item_id, user_id, created_at) VALUES ($1, $2, $3), ($1, $4, $3), ($5, $2, $3)',
      ['wave1-shell', a, ctx.now, b, 'wave1-star'],
    );
    const counts = await store.readModels.voteCounts(ctx);
    expect(counts['wave1-shell']).toBe(2);
    expect(counts['wave1-star']).toBe(1);
    // Parity with the verbatim aggregate run directly.
    const rows = await db.query<{ item_id: string; n: string }>('SELECT item_id, COUNT(*) AS n FROM item_votes GROUP BY item_id');
    const direct: Record<string, number> = {};
    for (const r of rows) direct[r.item_id] = Number(r.n);
    expect(counts).toEqual(direct);
  });

  it('money.credit + money.balance: debt paid first, ledger written, parity with creditBalance', async () => {
    const store = createPgStore(db);
    const user = await seedUser(300);
    expect(await store.money.balance(ctx, { userId: user })).toEqual({ creditCents: 0, debtCents: 300 });

    // 500 in against 300 debt: 300 recovered, 200 credited + logged.
    expect(await store.money.credit(ctx, { userId: user, cents: 500, kind: 'pack', ref: 'store-test' })).toBe(200);
    expect(await store.money.balance(ctx, { userId: user })).toEqual({ creditCents: 200, debtCents: 0 });
    const ledger = await db.query<{ amount_cents: number; kind: string }>(
      'SELECT amount_cents, kind FROM credit_ledger WHERE user_id = $1',
      [user],
    );
    expect(ledger).toEqual([{ amount_cents: 200, kind: 'pack' }]);

    // Non-positive credit is a no-op, same as creditBalance.
    expect(await store.money.credit(ctx, { userId: user, cents: 0, kind: 'pack', ref: 'store-test' })).toBe(0);

    // Parity: same starting state through the original function, same result.
    const twin = await seedUser(300);
    expect(await creditBalance(db, twin, 500, 'pack', 'store-test', ctx.now)).toBe(200);
    expect(await store.money.balance(ctx, { userId: twin })).toEqual({ creditCents: 200, debtCents: 0 });
  });

  it('missing user: balance reads 0/0 and credit is a no-op (deliberate contract)', async () => {
    const store = createPgStore(db);
    const ghost = randomUUID();
    expect(await store.money.balance(ctx, { userId: ghost })).toEqual({ creditCents: 0, debtCents: 0 });
    expect(await store.money.credit(ctx, { userId: ghost, cents: 500, kind: 'pack', ref: 'ghost' })).toBe(0);
    expect(await store.money.balance(ctx, { userId: ghost })).toEqual({ creditCents: 0, debtCents: 0 });
    const ledger = await db.query('SELECT 1 FROM credit_ledger WHERE user_id = $1', [ghost]);
    expect(ledger).toEqual([]);
  });

  it('transact composes exemplars atomically and rolls back on throw', async () => {
    const store = createPgStore(db);
    const user = await seedUser();
    const credited = await store.transact(async (uow) => {
      const n = await uow.money.credit(ctx, { userId: user, cents: 100, kind: 'pack', ref: 'tx-test' });
      const bal = await uow.money.balance(ctx, { userId: user });
      expect(bal.creditCents).toBe(100);
      return n;
    });
    expect(credited).toBe(100);

    await expect(
      store.transact(async (uow) => {
        await uow.money.credit(ctx, { userId: user, cents: 100, kind: 'pack', ref: 'tx-test' });
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    expect((await store.money.balance(ctx, { userId: user })).creditCents).toBe(100);
  });

  it('every tracked command throws NotImplementedError; exemplars are not tracked', async () => {
    const store = createPgStore(db) as unknown as Record<string, Record<string, () => Promise<unknown>>>;
    // Completeness derived from the interface itself: every command declared
    // in store.ts is either implemented or tracked here, so a
    // declared-but-untracked command fails this test. 77 declared - 6
    // implemented = 71 tracked; update the exact count as extraction lands.
    const areaOf: Record<string, string> = {
      Accounts: 'accounts', Beaches: 'beaches', Economy: 'economy', Money: 'money',
      MerchStore: 'merch', Pets: 'pets', Comms: 'comms', ReadModels: 'readModels',
      AdminQueries: 'admin',
    };
    const src = readFileSync(new URL('../src/store/store.ts', import.meta.url), 'utf8');
    const declared: string[] = [];
    for (const [iface, area] of Object.entries(areaOf)) {
      const block = src.match(new RegExp(`export interface ${iface} \\{([\\s\\S]*?)\\n\\}`))?.[1] ?? '';
      for (const m of block.matchAll(/^ {2}(\w+)\(/gm)) declared.push(`${area}.${m[1]}`);
    }
    const implemented = [
      'beaches.byCode', 'beaches.byId', 'money.balance', 'money.credit',
      'accounts.sessionUser', 'readModels.voteCounts',
    ];
    expect(declared.length).toBe(77);
    expect(NOT_IMPLEMENTED_COMMANDS.length).toBe(71);
    expect([...NOT_IMPLEMENTED_COMMANDS].sort()).toEqual(
      declared.filter((c) => !implemented.includes(c)).sort(),
    );
    for (const cmd of NOT_IMPLEMENTED_COMMANDS) {
      const [area, name] = cmd.split('.');
      await expect(store[area][name](), cmd).rejects.toBeInstanceOf(NotImplementedError);
    }
    for (const cmd of implemented) {
      expect(NOT_IMPLEMENTED_COMMANDS).not.toContain(cmd);
    }
  });
});

describe('DATA_BACKEND parsing', () => {
  it('defaults to postgres, recognizes firestore, rejects anything else', () => {
    expect(parseDataBackend({})).toBe('postgres');
    expect(parseDataBackend({ DATA_BACKEND: '' })).toBe('postgres');
    expect(parseDataBackend({ DATA_BACKEND: 'postgres' })).toBe('postgres');
    expect(parseDataBackend({ DATA_BACKEND: ' Firestore ' })).toBe('firestore');
    expect(() => parseDataBackend({ DATA_BACKEND: 'mysql' })).toThrow(/DATA_BACKEND/);
  });

  it('firestore requires explicit project/database; postgres passes through', () => {
    expect(assertBackendImplemented({})).toBe('postgres');
    expect(() => assertBackendImplemented({ DATA_BACKEND: 'firestore' })).toThrow(/FIRESTORE_DATABASE_ID/);
    expect(
      assertBackendImplemented({
        DATA_BACKEND: 'firestore',
        FIRESTORE_PROJECT_ID: 'beech-staging',
        FIRESTORE_DATABASE_ID: 'fs-stage1-20270101',
      }),
    ).toBe('firestore');
  });
});

describe('raw-SQL ratchet', () => {
  it('count outside db.ts + store/ equals the baseline exactly', () => {
    // Exact, not <=: below baseline means extraction landed without lowering
    // BASELINE in the same PR, leaving room for regrowth.
    const { total } = countRawSqlSites() as { total: number };
    expect(total).toBe(BASELINE);
  });
});
