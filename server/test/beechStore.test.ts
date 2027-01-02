// BeechStore contract tests (Firestore migration #330): implemented
// commands (Stage 1 exemplars + Stage 3 waves 1-3) behave exactly as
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
    // declared-but-untracked command fails this test. 101 declared - 48
    // implemented = 53 tracked; update the exact count as extraction lands.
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
      'beaches.star', 'beaches.unstar', 'beaches.listFavorites',
      'beaches.linkNeighbors', 'readModels.voteCount', 'readModels.myVote',
      'readModels.toggleVote',
      'comms.inbox', 'comms.inboxSummary', 'comms.markRead',
      'comms.appendInbox', 'comms.foldDay', 'comms.reportNote',
      'comms.block', 'comms.unblock', 'comms.listBlocks', 'comms.isBlocked',
      'economy.giftItem', 'economy.tradeIn', 'money.clawBack',
      'money.claimCreditPurchase', 'money.creditPurchaseReceipt',
      'accounts.findByIdentity', 'accounts.createAccount',
      'accounts.ensureHomeBeach', 'accounts.refreshProviderName',
      'accounts.refreshVerifiedEmail', 'accounts.startSession',
      'accounts.pruneExpiredSessions', 'accounts.listSessions',
      'accounts.endSession', 'accounts.getProfile', 'accounts.updateProfile',
      'accounts.attachIdentity', 'accounts.listIdentities',
      'accounts.storeAppleRefreshToken', 'accounts.appleRevocationTokens',
      'accounts.issueLinkCode', 'accounts.lookupLinkCode',
      'accounts.consumeLinkCode', 'accounts.claimEditSession',
      'accounts.checkEditSession',
    ];
    expect(declared.length).toBe(101);
    expect(NOT_IMPLEMENTED_COMMANDS.length).toBe(53);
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

describe('BeechStore wave 2 beaches/social (Postgres)', () => {
  async function seedBeach(owner: string, code: string): Promise<string> {
    const id = randomUUID();
    await db.query(
      'INSERT INTO beach (id, owner_id, code, name, home, created_at) VALUES ($1, $2, $3, $4, false, $5)',
      [id, owner, code, `Beach ${code}`, ctx.now],
    );
    return id;
  }

  it('star folds one owner inbox row on first-ever star only; unstar/re-star never re-notifies', async () => {
    const store = createPgStore(db);
    const owner = await seedUser();
    const starrer = await seedUser();
    const beach = await seedBeach(owner, 'STAR01');
    const star = (now: number) =>
      store.beaches.star({ now }, { userId: starrer, beachId: beach, ownerId: owner, day: '2027-01-01' });

    await star(ctx.now);
    await star(ctx.now + 1000); // re-star while starred: no-op
    let inbox = await db.query<{ count: number; actor_id: string }>(
      "SELECT count, actor_id FROM inbox WHERE user_id = $1 AND kind = 'star' AND beach_id = $2",
      [owner, beach],
    );
    expect(inbox).toEqual([{ count: 1, actor_id: starrer }]);
    expect((await store.beaches.listFavorites(ctx, { userId: starrer })).map((r) => r.id)).toEqual([beach]);

    await store.beaches.unstar(ctx, { userId: starrer, beachId: beach });
    expect(await store.beaches.listFavorites(ctx, { userId: starrer })).toEqual([]);
    // star_first survives unstar, so starring again is not a new star.
    await star(ctx.now + 2000);
    inbox = await db.query("SELECT count, actor_id FROM inbox WHERE user_id = $1 AND kind = 'star' AND beach_id = $2", [owner, beach]);
    expect(inbox).toEqual([{ count: 1, actor_id: starrer }]);
    const first = await db.query<{ at: string }>('SELECT at FROM star_first WHERE user_id = $1 AND beach_id = $2', [starrer, beach]);
    expect(Number(first[0].at)).toBe(ctx.now);
  });

  it('star from a blocked user writes the favorite but no inbox row', async () => {
    const store = createPgStore(db);
    const owner = await seedUser();
    const starrer = await seedUser();
    const beach = await seedBeach(owner, 'STAR02');
    await db.query('INSERT INTO blocks (blocker_id, blocked_id, created_at) VALUES ($1, $2, $3)', [owner, starrer, ctx.now]);
    await store.beaches.star(ctx, { userId: starrer, beachId: beach, ownerId: owner, day: '2027-01-01' });
    expect((await store.beaches.listFavorites(ctx, { userId: starrer })).map((r) => r.id)).toEqual([beach]);
    expect(await db.query('SELECT 1 FROM inbox WHERE user_id = $1', [owner])).toEqual([]);
  });

  it('listFavorites is newest-star first', async () => {
    const store = createPgStore(db);
    const owner = await seedUser();
    const starrer = await seedUser();
    const older = await seedBeach(owner, 'FAV001');
    const newer = await seedBeach(owner, 'FAV002');
    await store.beaches.star({ now: ctx.now }, { userId: starrer, beachId: older, ownerId: owner, day: '2027-01-01' });
    await store.beaches.star({ now: ctx.now + 1000 }, { userId: starrer, beachId: newer, ownerId: owner, day: '2027-01-01' });
    expect((await store.beaches.listFavorites(ctx, { userId: starrer })).map((r) => r.id)).toEqual([newer, older]);
  });

  it('linkNeighbors links both ends, clears obsolete requests, reports already/taken', async () => {
    const store = createPgStore(db);
    const owner = await seedUser();
    const a = await seedBeach(owner, 'LINK0A');
    const b = await seedBeach(owner, 'LINK0B');
    const c = await seedBeach(owner, 'LINK0C');
    // Request side = where to_beach would sit on from_beach. The link
    // (b on a's left) kills: a asking b, and c asking a onto c's right
    // (c would sit on a's left). c asking a onto c's left survives —
    // c would sit on a's right, still free.
    await db.query(
      `INSERT INTO neighbor_requests (from_beach, to_beach, side, created_at) VALUES
       ($1, $2, 'left', $4), ($3, $1, 'left', $4), ($3, $1, 'right', $4)`,
      [a, b, c, ctx.now],
    );
    expect(await store.beaches.linkNeighbors(ctx, { a, side: 'left', b })).toBe('linked');
    const links = await db.query<{ beach_id: string; side: string; neighbor_beach_id: string }>(
      'SELECT beach_id, side, neighbor_beach_id FROM neighbors WHERE beach_id IN ($1, $2) ORDER BY beach_id, side',
      [a, b],
    );
    expect(links).toHaveLength(2);
    expect(links).toContainEqual({ beach_id: a, side: 'left', neighbor_beach_id: b });
    expect(links).toContainEqual({ beach_id: b, side: 'right', neighbor_beach_id: a });
    const reqs = await db.query<{ from_beach: string; to_beach: string; side: string }>(
      'SELECT from_beach, to_beach, side FROM neighbor_requests WHERE from_beach IN ($1, $2, $3) OR to_beach IN ($1, $2, $3)',
      [a, b, c],
    );
    expect(reqs).toEqual([{ from_beach: c, to_beach: a, side: 'left' }]);

    // Already neighbors (either direction) and side-taken are outcomes,
    // not throws, and write nothing.
    expect(await store.beaches.linkNeighbors(ctx, { a, side: 'right', b })).toBe('already');
    // b's right is taken by a, so d cannot take b on d's left.
    const d = await seedBeach(owner, 'LINK0D');
    expect(await store.beaches.linkNeighbors(ctx, { a: d, side: 'left', b })).toBe('taken');
    const after = await db.query('SELECT 1 FROM neighbors WHERE beach_id = $1 OR neighbor_beach_id = $1', [d]);
    expect(after).toEqual([]);
  });

  it('linkNeighbors taken under transact returns the outcome and outer writes survive', async () => {
    const store = createPgStore(db);
    const owner = await seedUser();
    const a = await seedBeach(owner, 'LINK1A');
    const b = await seedBeach(owner, 'LINK1B');
    const d = await seedBeach(owner, 'LINK1D');
    expect(await store.beaches.linkNeighbors(ctx, { a, side: 'left', b })).toBe('linked');
    // b's right is taken by a. Composed under transact, the unique
    // violation must not poison the ambient transaction: the outcome
    // returns, a write before it and a write after it both commit.
    const outcome = await store.transact(async (uow) => {
      await uow.money.credit(ctx, { userId: owner, cents: 100, kind: 'pack', ref: 'before-taken' });
      const o = await uow.beaches.linkNeighbors(ctx, { a: d, side: 'left', b });
      await uow.money.credit(ctx, { userId: owner, cents: 50, kind: 'pack', ref: 'after-taken' });
      return o;
    });
    expect(outcome).toBe('taken');
    expect(await store.money.balance(ctx, { userId: owner })).toEqual({ creditCents: 150, debtCents: 0 });
    expect(await db.query('SELECT 1 FROM neighbors WHERE beach_id = $1 OR neighbor_beach_id = $1', [d])).toEqual([]);
  });

  it('vote toggle/count/myVote round-trip', async () => {
    const store = createPgStore(db);
    const user = await seedUser();
    const other = await seedUser();
    expect(await store.readModels.myVote(ctx, { itemId: 'wave2-shell', userId: user })).toBe(false);
    expect(await store.readModels.toggleVote(ctx, { itemId: 'wave2-shell', userId: user })).toBe(true);
    expect(await store.readModels.toggleVote(ctx, { itemId: 'wave2-shell', userId: other })).toBe(true);
    expect(await store.readModels.voteCount(ctx, { itemId: 'wave2-shell' })).toBe(2);
    expect(await store.readModels.myVote(ctx, { itemId: 'wave2-shell', userId: user })).toBe(true);
    expect(await store.readModels.toggleVote(ctx, { itemId: 'wave2-shell', userId: user })).toBe(false);
    expect(await store.readModels.voteCount(ctx, { itemId: 'wave2-shell' })).toBe(1);
    expect(await store.readModels.myVote(ctx, { itemId: 'wave2-shell', userId: user })).toBe(false);
  });
});

describe('BeechStore wave 3 comms (Postgres)', () => {
  async function seedBeach(owner: string, code: string): Promise<string> {
    const id = randomUUID();
    await db.query(
      'INSERT INTO beach (id, owner_id, code, name, home, created_at) VALUES ($1, $2, $3, $4, false, $5)',
      [id, owner, code, `Beach ${code}`, ctx.now],
    );
    return id;
  }

  it('old-client ack does not cover a fold that lands after its page', async () => {
    const store = createPgStore(db);
    const owner = await seedUser();
    const actor = await seedUser();
    const beach = await seedBeach(owner, 'COMMS1');
    const fold = (now: number) =>
      store.comms.foldDay({ now }, { userId: owner, kind: 'rating', actorId: actor, beachId: beach, day: '2027-01-01' });

    await fold(ctx.now);
    const page = await store.comms.inbox(ctx, { userId: owner });
    expect(page.unread).toBe(1);
    expect(page.entries).toHaveLength(1);
    expect(page.entries[0]).toMatchObject({ kind: 'rating', count: 1, read: false });
    const ackedUpTo = page.entries[0].id;

    // A new fold for the same (kind, beach, day) lands after the page:
    // it takes a fresh seq, so acking the old page leaves it unread.
    await fold(ctx.now + 1000);
    const afterAck = await store.comms.markRead({ now: ctx.now + 2000 }, { userId: owner, upToSeq: ackedUpTo });
    expect(afterAck.unread).toBe(1);
    const refreshed = await store.comms.inbox(ctx, { userId: owner });
    expect(refreshed.entries).toHaveLength(1);
    expect(refreshed.entries[0].id).toBeGreaterThan(ackedUpTo);
    expect(refreshed.entries[0]).toMatchObject({ count: 2, read: false });

    // Acking the refreshed page clears it; paging before it is empty.
    expect((await store.comms.markRead(ctx, { userId: owner, upToSeq: refreshed.entries[0].id })).unread).toBe(0);
    expect((await store.comms.inbox(ctx, { userId: owner, beforeSeq: refreshed.entries[0].id })).entries).toEqual([]);
  });

  it('block hides entries and unread immediately; unblock restores both', async () => {
    const store = createPgStore(db);
    const owner = await seedUser();
    const actor = await seedUser();
    const other = await seedUser();
    await store.comms.appendInbox(ctx, { userId: owner, kind: 'visit', actorId: actor, beachId: null });
    await store.comms.appendInbox(ctx, { userId: owner, kind: 'visit', actorId: other, beachId: null });
    expect((await store.comms.inboxSummary(ctx, { userId: owner })).unread).toBe(2);

    // created_at is sampled after the push lock (nowAfterLock), not at
    // call time — listBlocks orders by it.
    await store.comms.block(
      { now: ctx.now, nowAfterLock: () => ctx.now + 5000 },
      { userId: owner, blockedId: actor },
    );
    expect(await store.comms.isBlocked(ctx, { userId: owner, actorId: actor })).toBe(true);
    const [blockRow] = await db.query<{ created_at: string }>(
      'SELECT created_at FROM blocks WHERE blocker_id = $1 AND blocked_id = $2',
      [owner, actor],
    );
    expect(Number(blockRow.created_at)).toBe(ctx.now + 5000);
    const blockedPage = await store.comms.inbox(ctx, { userId: owner });
    expect(blockedPage.unread).toBe(1);
    expect(blockedPage.entries.map((e) => e.from?.name)).toEqual(['Store Tester']);
    expect(blockedPage.latest?.id).toBe(blockedPage.entries[0].id);
    expect(await store.comms.listBlocks(ctx, { userId: owner })).toHaveLength(1);

    // Filter before paginate: with limit 1 the visible entry still fills
    // the page even though the blocked entry is newer.
    await store.comms.appendInbox({ now: ctx.now + 1000 }, { userId: owner, kind: 'visit', actorId: actor, beachId: null });
    const one = await store.comms.inbox(ctx, { userId: owner, limit: 1 });
    expect(one.entries).toHaveLength(1);
    expect(one.unread).toBe(1);

    await store.comms.unblock(ctx, { userId: owner, blockedId: actor });
    expect(await store.comms.isBlocked(ctx, { userId: owner, actorId: actor })).toBe(false);
    expect((await store.comms.inboxSummary(ctx, { userId: owner })).unread).toBe(3);
    expect(await store.comms.listBlocks(ctx, { userId: owner })).toEqual([]);
  });

  it('foldDay respectBlock suppresses a blocked actor entirely (star semantics)', async () => {
    const store = createPgStore(db);
    const owner = await seedUser();
    const actor = await seedUser();
    const beach = await seedBeach(owner, 'COMMS2');
    await store.comms.block(ctx, { userId: owner, blockedId: actor });
    await store.comms.foldDay(ctx, {
      userId: owner, kind: 'star', actorId: actor, beachId: beach, day: '2027-01-01', respectBlock: true,
    });
    expect(await db.query('SELECT 1 FROM inbox WHERE user_id = $1', [owner])).toEqual([]);
  });

  it('reportNote is recipient-only and idempotent', async () => {
    const store = createPgStore(db);
    const owner = await seedUser();
    const sender = await seedUser();
    const beach = await seedBeach(owner, 'COMMS3');
    const [note] = await db.query<{ id: string }>(
      'INSERT INTO notes (from_id, to_id, beach_id, body, quick, created_at) VALUES ($1, $2, $3, $4, false, $5) RETURNING id',
      [sender, owner, beach, 'Lovely beach!', ctx.now],
    );
    const noteId = Number(note.id);
    expect(await store.comms.reportNote(ctx, { userId: sender, noteId, reason: 'mine' })).toBe('not-found');
    expect(await store.comms.reportNote(ctx, { userId: owner, noteId, reason: 'spam' })).toBe('reported');
    expect(await store.comms.reportNote(ctx, { userId: owner, noteId, reason: 'spam again' })).toBe('reported');
    expect(await db.query('SELECT 1 FROM reports WHERE reporter_id = $1 AND note_id = $2', [owner, noteId])).toHaveLength(1);
    expect(await store.comms.reportNote(ctx, { userId: owner, noteId: noteId + 999999, reason: 'ghost' })).toBe('not-found');
  });
});

describe('BeechStore wave 3 economy/money (Postgres)', () => {
  async function seedBeach(owner: string, code: string): Promise<string> {
    const id = randomUUID();
    await db.query(
      'INSERT INTO beach (id, owner_id, code, name, home, created_at) VALUES ($1, $2, $3, $4, false, $5)',
      [id, owner, code, `Beach ${code}`, ctx.now],
    );
    return id;
  }
  const grant = async (user: string, item: string, qty: number, unitCents: number | null = null) => {
    await db.query(
      "INSERT INTO inventory (user_id, item_id, quantity, source, acquired_at, unit_cents) VALUES ($1, $2, $3, 'shop', $4, $5)",
      [user, item, qty, ctx.now, unitCents],
    );
  };
  const owned = async (user: string, item: string) =>
    Number((await db.query<{ n: string | null }>(
      'SELECT SUM(quantity) AS n FROM inventory WHERE user_id = $1 AND item_id = $2', [user, item],
    ))[0].n ?? 0);

  it('money.clawBack takes what is there, remainder becomes debt, ledger logs taken', async () => {
    const store = createPgStore(db);
    const user = await seedUser();
    await store.money.credit(ctx, { userId: user, cents: 200, kind: 'pack', ref: 'cb' });
    await store.money.clawBack(ctx, { userId: user, cents: 350, kind: 'pack_refund', ref: 'cb' });
    expect(await store.money.balance(ctx, { userId: user })).toEqual({ creditCents: 0, debtCents: 150 });
    const ledger = await db.query<{ amount_cents: number; kind: string }>(
      'SELECT amount_cents, kind FROM credit_ledger WHERE user_id = $1 ORDER BY id', [user],
    );
    expect(ledger).toEqual([
      { amount_cents: 200, kind: 'pack' },
      { amount_cents: -200, kind: 'pack_refund' },
    ]);
    await store.money.clawBack(ctx, { userId: user, cents: 0, kind: 'pack_refund', ref: 'cb' });
    expect(await store.money.balance(ctx, { userId: user })).toEqual({ creditCents: 0, debtCents: 150 });
  });

  it('money.credit/clawBack bind ctx.requestId on PG as on Firestore: replay, conflict, missing user', async () => {
    const store = createPgStore(db);
    const user = await seedUser();
    const c = { ...ctx, requestId: randomUUID(), actorId: user };
    expect(await store.money.credit(c, { userId: user, cents: 200, kind: 'pack', ref: 'bind' })).toBe(200);
    // Replay returns the stored delta, applies nothing twice.
    expect(await store.money.credit(c, { userId: user, cents: 200, kind: 'pack', ref: 'bind' })).toBe(200);
    expect(await store.money.balance(ctx, { userId: user })).toEqual({ creditCents: 200, debtCents: 0 });
    // Same id, different payload (or different op): conflict.
    await expect(store.money.credit(c, { userId: user, cents: 300, kind: 'pack', ref: 'bind' }))
      .rejects.toThrow(/different payload/);
    await expect(store.money.clawBack(c, { userId: user, cents: 200, kind: 'pack', ref: 'bind' }))
      .rejects.toThrow(/different payload/);
    const c2 = { ...ctx, requestId: randomUUID(), actorId: user };
    await store.money.clawBack(c2, { userId: user, cents: 250, kind: 'pack_refund', ref: 'bind' });
    await store.money.clawBack(c2, { userId: user, cents: 250, kind: 'pack_refund', ref: 'bind' });
    expect(await store.money.balance(ctx, { userId: user })).toEqual({ creditCents: 0, debtCents: 50 });
    // Missing user writes no receipt, so the id stays usable.
    const ghost = randomUUID();
    const c3 = { ...ctx, requestId: randomUUID(), actorId: ghost };
    expect(await store.money.credit(c3, { userId: ghost, cents: 100, kind: 'pack', ref: 'bind' })).toBe(0);
    await store.money.clawBack(c3, { userId: ghost, cents: 100, kind: 'pack_refund', ref: 'bind' });
    const receipts = await db.query('SELECT 1 FROM command_receipts WHERE user_id = $1', [ghost]);
    expect(receipts).toEqual([]);
  });

  it('economy.giftItem moves one unit + log + inbox; requestId replay/conflict', async () => {
    const store = createPgStore(db);
    const from = await seedUser();
    const to = await seedUser();
    const beach = await seedBeach(to, 'GIFT01');
    await grant(from, 'shell', 2, 30);
    const c = { ...ctx, requestId: randomUUID(), actorId: from };
    const args = { from, to, toBeach: beach, item: 'shell', perHourLimit: 20 };
    const sent = await store.economy.giftItem(c, args);
    expect(sent.status).toBe('sent');
    expect(await owned(from, 'shell')).toBe(1);
    expect(await owned(to, 'shell')).toBe(1);
    // Replay: same receipt, no second unit moves.
    const replay = await store.economy.giftItem(c, args);
    expect(replay).toEqual({ status: 'sent', inboxId: (sent as { inboxId: string }).inboxId, replayed: true });
    expect(await owned(from, 'shell')).toBe(1);
    expect(await owned(to, 'shell')).toBe(1);
    // Same requestId, different payload: conflict, nothing moves.
    expect(await store.economy.giftItem(c, { ...args, item: 'rock' })).toEqual({ status: 'request-conflict' });
    expect(await owned(to, 'rock')).toBe(0);
    // Blocked and not-owned are outcomes; a definite no releases the
    // receipt so the same requestId can succeed later.
    await db.query('INSERT INTO blocks (blocker_id, blocked_id, created_at) VALUES ($1, $2, $3)', [to, from, ctx.now]);
    const c2 = { ...ctx, requestId: randomUUID(), actorId: from };
    expect(await store.economy.giftItem(c2, args)).toEqual({ status: 'blocked' });
    await db.query('DELETE FROM blocks WHERE blocker_id = $1 AND blocked_id = $2', [to, from]);
    expect((await store.economy.giftItem(c2, args)).status).toBe('sent');
    expect(await store.economy.giftItem(ctx, { ...args, item: 'rock' })).toEqual({ status: 'not-owned' });
  });

  it('economy.tradeIn credits lines atomically; short line takes nothing; replay/conflict', async () => {
    const store = createPgStore(db);
    const user = await seedUser();
    await grant(user, 'shell', 3, 30);
    await grant(user, 'rock', 1, null);
    const c = { ...ctx, requestId: randomUUID(), actorId: user };
    const lines = [
      { item: 'shell', quantity: 2, listCents: 50 },
      { item: 'rock', quantity: 1, listCents: 40 },
    ];
    const out = await store.economy.tradeIn(c, { userId: user, lines });
    expect(out).toEqual({
      status: 'traded', replayed: false, balanceCents: 100,
      lines: [{ item: 'shell', quantity: 2, cents: 60 }, { item: 'rock', quantity: 1, cents: 40 }],
    });
    expect(await owned(user, 'shell')).toBe(1);
    // Replay returns the first receipt; no second credit.
    const replay = await store.economy.tradeIn(c, { userId: user, lines });
    expect(replay.status).toBe('traded');
    expect((replay as { replayed: boolean }).replayed).toBe(true);
    expect((await store.money.balance(ctx, { userId: user })).creditCents).toBe(100);
    expect(await store.economy.tradeIn(c, { userId: user, lines: [lines[0]] })).toEqual({ status: 'request-conflict' });
    // Short line: nothing taken, receipt released for a corrected retry.
    const c2 = { ...ctx, requestId: randomUUID(), actorId: user };
    const short = await store.economy.tradeIn(c2, { userId: user, lines: [{ item: 'shell', quantity: 5, listCents: 50 }] });
    expect(short).toEqual({ status: 'short', item: 'shell', free: 1, reason: 'only' });
    expect(await owned(user, 'shell')).toBe(1);
    const retry = await store.economy.tradeIn(c2, { userId: user, lines: [{ item: 'shell', quantity: 1, listCents: 50 }] });
    expect(retry.status).toBe('traded');
  });

  it('money.claimCreditPurchase debits+grants+royalty once; mandatory requestId, replay/conflict, insufficient claims nothing', async () => {
    const store = createPgStore(db);
    const buyer = await seedUser();
    const creator = await seedUser();
    await store.money.credit(ctx, { userId: buyer, cents: 500, kind: 'pack', ref: 'buy' });
    const subId = randomUUID();
    await db.query(
      `INSERT INTO item_submissions (id, submitter_user_id, submitter_beach_code, name, slug, behavior,
         size_min, size_max, proposed_price_cents, proposed_frequency, asset_format, asset_filename,
         asset_mime, asset_bytes, asset_size, terms_accepted, terms_version, terms_accepted_at,
         status, approved_price_cents, product_id, item_id, for_sale, created_at, updated_at)
       VALUES ($1, $2, 'CREA01', 'Shell', 'wave3-shell', 'fixed', 1, 1, 100, 'shop',
         'beech-json', 's.json', 'application/json', '\\x7b7d', 2, true, '1', 1,
         'approved', 100, 'item_shell', 'shell', true, $3, $3)`,
      [subId, creator, ctx.now],
    );
    const payload = { ref: 'item_shell', freeOnly: false, lines: [{ product: 'item_shell', quantity: 2 }] };
    const args = {
      userId: buyer, ref: 'item_shell', paidCents: 200, freeOnly: false, payload,
      grant: [{ item: 'shell', quantity: 2, unitCents: 100, mergeable: false, royaltyRef: 'credit-agg:test-1' }],
      royalties: [{
        offerId: subId, creatorId: creator, productId: 'item_shell', offerStatus: 'approved',
        ref: 'credit-agg:test-1', paidCents: 200, units: 2, creditCents: 60,
      }],
    };
    // Mandatory: no requestId is a conflict error, nothing debited.
    await expect(store.money.claimCreditPurchase(ctx, args)).rejects.toThrow(/requestId/);
    expect((await store.money.balance(ctx, { userId: buyer })).creditCents).toBe(500);

    const c = { ...ctx, requestId: randomUUID(), actorId: buyer };
    expect(await store.money.creditPurchaseReceipt(c, { userId: buyer, ref: 'item_shell', freeOnly: false, payload })).toBeNull();
    const granted = await store.money.claimCreditPurchase(c, args);
    expect(granted).toEqual({ status: 'granted', paidCents: 200, discountCents: 0, creditCents: 300 });
    expect(await owned(buyer, 'shell')).toBe(2);
    expect((await store.money.balance(ctx, { userId: creator })).creditCents).toBe(60);
    // Replay via receipt check and via claim: already, no double debit/grant/royalty.
    expect(await store.money.creditPurchaseReceipt(c, { userId: buyer, ref: 'item_shell', freeOnly: false, payload }))
      .toEqual({ status: 'already', paidCents: 200, discountCents: 0, creditCents: 300 });
    expect((await store.money.claimCreditPurchase(c, args)).status).toBe('already');
    expect(await owned(buyer, 'shell')).toBe(2);
    expect((await store.money.balance(ctx, { userId: creator })).creditCents).toBe(60);
    // Same requestId, different basket payload: conflict even though the
    // truncated ref label matches.
    const otherPayload = { ref: 'item_shell', freeOnly: false, lines: [{ product: 'item_shell', quantity: 3 }] };
    expect(await store.money.creditPurchaseReceipt(c, { userId: buyer, ref: 'item_shell', freeOnly: false, payload: otherPayload }))
      .toEqual({ status: 'request-conflict' });
    // Insufficient claims no receipt: top up, same requestId succeeds.
    const poor = await seedUser();
    const c2 = { ...ctx, requestId: randomUUID(), actorId: poor };
    const poorArgs = { ...args, userId: poor, royalties: [] };
    expect(await store.money.claimCreditPurchase(c2, poorArgs))
      .toEqual({ status: 'insufficient', neededCents: 200, availableCents: 0 });
    await store.money.credit(ctx, { userId: poor, cents: 200, kind: 'pack', ref: 'buy' });
    expect((await store.money.claimCreditPurchase(c2, poorArgs)).status).toBe('granted');
  });
});

describe('BeechStore wave 4 accounts/auth (Postgres)', () => {
  it('identity resolution, creation collision, home beach, profile refresh', async () => {
    const store = createPgStore(db);
    const id = randomUUID();
    const created = await store.accounts.createAccount(ctx, {
      id, provider: 'google', sub: 'wave4-sub', name: 'Wave', neighborCode: 'WAVE41', email: 'w@example.com',
    });
    expect(created).toEqual({ status: 'created', profile: { id, name: 'Wave', nameChosen: false } });
    expect(await store.accounts.findByIdentity(ctx, { provider: 'google', sub: 'wave4-sub' }))
      .toEqual({ id, name: 'Wave', nameChosen: false });
    expect(await store.accounts.findByIdentity(ctx, { provider: 'google', sub: 'nobody' })).toBeNull();
    // Neighbor-code collision throws for the handler's retry, as today.
    await expect(store.accounts.createAccount(ctx, {
      id: randomUUID(), provider: 'apple', sub: 'wave4-other', name: 'Other', neighborCode: 'WAVE41', email: null,
    })).rejects.toThrow();
    await store.accounts.ensureHomeBeach(ctx, { userId: id });
    await store.accounts.ensureHomeBeach(ctx, { userId: id }); // idempotent
    const beaches = await db.query<{ code: string; home: boolean }>('SELECT code, home FROM beach WHERE id = $1', [id]);
    expect(beaches).toEqual([{ code: 'WAVE41', home: true }]);
    // Provider rename applies until a screen name is chosen.
    expect(await store.accounts.refreshProviderName(ctx, { userId: id, name: 'Waverly' })).toBe('Waverly');
    expect(await store.accounts.updateProfile(ctx, { userId: id, name: 'Chosen' })).toEqual({ id, name: 'Chosen' });
    expect(await store.accounts.refreshProviderName(ctx, { userId: id, name: 'Provider' })).toBe('Chosen');
    expect(await store.accounts.getProfile(ctx, { userId: id })).toEqual({ id, name: 'Chosen' });
    expect(await store.accounts.getProfile(ctx, { userId: randomUUID() })).toBeNull();
    expect(await store.accounts.updateProfile(ctx, { userId: randomUUID(), name: 'Ghost' })).toBeNull();
    await store.accounts.refreshVerifiedEmail(ctx, { userId: id, email: 'new@example.com' });
    const emails = await db.query<{ email: string }>('SELECT email FROM users WHERE id = $1', [id]);
    expect(emails).toEqual([{ email: 'new@example.com' }]);
  });

  it('sessions: start/list/prune/end, expiry passthrough', async () => {
    const store = createPgStore(db);
    const user = await seedUser();
    await store.accounts.startSession(ctx, { userId: user, tokenHash: 'wave4-old', ttlMs: -1000 });
    await store.accounts.startSession({ now: ctx.now + 1000 }, { userId: user, tokenHash: 'wave4-new', ttlMs: 86_400_000 });
    expect((await store.accounts.listSessions(ctx, { userId: user })).map((s) => s.tokenHash))
      .toEqual(['wave4-new', 'wave4-old']);
    await store.accounts.pruneExpiredSessions(ctx, { userId: user });
    expect((await store.accounts.listSessions(ctx, { userId: user })).map((s) => s.tokenHash)).toEqual(['wave4-new']);
    expect(await store.accounts.sessionUser(ctx, { tokenHash: 'wave4-new' }))
      .toMatchObject({ id: user, expiresAt: ctx.now + 1000 + 86_400_000 });
    await store.accounts.endSession(ctx, { tokenHash: 'wave4-new' });
    await store.accounts.endSession(ctx, { tokenHash: 'wave4-new' }); // repeat is a no-op
    expect(await store.accounts.sessionUser(ctx, { tokenHash: 'wave4-new' })).toBeNull();
    expect(await store.accounts.listSessions(ctx, { userId: user })).toEqual([]);
  });

  it('attach/list identities and Apple token storage/revocation read', async () => {
    const store = createPgStore(db);
    const a = await seedUser();
    const b = await seedUser();
    expect(await store.accounts.attachIdentity(ctx, { userId: a, provider: 'apple', sub: 'wave4-apple' })).toBe('attached');
    expect(await store.accounts.attachIdentity(ctx, { userId: a, provider: 'apple', sub: 'wave4-apple' })).toBe('already-mine');
    expect(await store.accounts.attachIdentity(ctx, { userId: b, provider: 'apple', sub: 'wave4-apple' })).toBe('owned-by-other');
    expect(await store.accounts.listIdentities(ctx, { userId: a })).toEqual(['apple']);
    expect(await store.accounts.appleRevocationTokens(ctx, { userId: a })).toEqual([]);
    await store.accounts.storeAppleRefreshToken(ctx, { sub: 'wave4-apple', clientId: 'com.example', refreshToken: 'secret-token' });
    expect(await store.accounts.appleRevocationTokens(ctx, { userId: a }))
      .toEqual([{ refreshToken: 'secret-token', clientId: 'com.example' }]);
    // Missing identity: storage is a no-op, as the UPDATE was.
    await store.accounts.storeAppleRefreshToken(ctx, { sub: 'nobody', clientId: 'x', refreshToken: 'y' });
  });

  it('link codes: issue replaces, lookup, consume exactly once, expiry', async () => {
    const store = createPgStore(db);
    const user = await seedUser();
    const first = await store.accounts.issueLinkCode(ctx, { userId: user, codeHash: 'wave4-code-1', ttlMs: 600_000 });
    expect(first.expiresAt).toBe(ctx.now + 600_000);
    await store.accounts.issueLinkCode(ctx, { userId: user, codeHash: 'wave4-code-2', ttlMs: 600_000 });
    expect(await store.accounts.lookupLinkCode(ctx, { codeHash: 'wave4-code-1' })).toBeNull();
    expect(await store.accounts.lookupLinkCode(ctx, { codeHash: 'wave4-code-2' }))
      .toEqual({ userId: user, expiresAt: ctx.now + 600_000 });
    expect(await store.accounts.consumeLinkCode(ctx, { codeHash: 'wave4-code-2' })).toBe(user);
    expect(await store.accounts.consumeLinkCode(ctx, { codeHash: 'wave4-code-2' })).toBeNull();
    await store.accounts.issueLinkCode(ctx, { userId: user, codeHash: 'wave4-code-3', ttlMs: 1000 });
    expect(await store.accounts.consumeLinkCode({ now: ctx.now + 1000 }, { codeHash: 'wave4-code-3' })).toBeNull();
  });

  it('edit session claim fences the previous holder; heartbeat touches only the holder', async () => {
    const store = createPgStore(db);
    const user = await seedUser();
    expect(await store.accounts.claimEditSession(ctx, { userId: user, token: 'edit-1' })).toEqual({ wasEditing: false });
    expect(await store.accounts.checkEditSession(ctx, { userId: user, token: 'edit-1', touch: false })).toBe(true);
    expect(await store.accounts.claimEditSession({ now: ctx.now + 1000 }, { userId: user, token: 'edit-2' }))
      .toEqual({ wasEditing: true });
    expect(await store.accounts.checkEditSession(ctx, { userId: user, token: 'edit-1', touch: true })).toBe(false);
    expect(await store.accounts.checkEditSession({ now: ctx.now + 2000 }, { userId: user, token: 'edit-2', touch: true })).toBe(true);
    const rows = await db.query<{ last_seen_at: string }>('SELECT last_seen_at FROM edit_sessions WHERE user_id = $1', [user]);
    expect(Number(rows[0].last_seen_at)).toBe(ctx.now + 2000);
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
