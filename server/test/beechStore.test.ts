// BeechStore contract tests (Firestore migration #330): implemented
// commands (Stage 1 exemplars + Stage 3 waves 1-3) behave exactly as
// the code they were lifted from, everything else is a tracked
// NotImplemented, DATA_BACKEND parsing fails fast, and the raw-SQL
// ratchet holds its baseline.
import { randomUUID } from 'node:crypto';
import { deflateSync } from 'node:zlib';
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
    const viaShore = await shoreGraph(store).nodeByCode('k7f 2qx');
    expect(viaStore).toEqual(viaShore);
    expect(viaStore?.id).toBe(beachId);
    expect(await store.beaches.byCode(ctx, { code: 'short' })).toBeNull();
    expect(await store.beaches.byCode(ctx, { code: 'ZZZZZZ' })).toBeNull();
    // byId: same projection, parity with the shoreGraph delegate.
    expect(await store.beaches.byId(ctx, { beachId })).toEqual(viaStore);
    expect(await shoreGraph(store).nodeById(beachId)).toEqual(viaStore);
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
    // declared-but-untracked command fails this test. 262 declared -
    // 262 implemented = 0 tracked (§5.4 deletion/system-message sagas
    // landed last: deleteAccount/deleteBeach/sendSystemMessage);
    // update the exact count as extraction lands.
    const areaOf: Record<string, string> = {
      Accounts: 'accounts', Beaches: 'beaches', Economy: 'economy', Money: 'money',
      MerchStore: 'merch', Pets: 'pets', Comms: 'comms', Catalog: 'catalog', ReadModels: 'readModels',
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
      'beaches.create', 'beaches.updateMine', 'beaches.deleteMine',
      'beaches.listMine', 'beaches.allowance', 'beaches.count',
      'beaches.resolveMine', 'beaches.linkedNeighbor',
      'readModels.shoreWalk', 'readModels.publicAnchor',
      'readModels.beachRating', 'comms.visitBeach', 'accounts.isNewAccount',
      'catalog.listComments', 'catalog.addComment', 'catalog.myCommentIds',
      'catalog.deleteComment', 'catalog.creatorForItem',
      'catalog.createSubmission', 'catalog.creatorSubmissions',
      'catalog.adminSubmissions', 'catalog.adminSubmission',
      'catalog.submissionLink', 'catalog.applyReview', 'catalog.offers',
      'catalog.offerForProduct', 'catalog.offerById', 'catalog.priceAt',
      'accounts.identitySub',
      'money.settleStorePurchase', 'money.settleWebOrder',
      'money.cancelWebOrder', 'money.revokePurchase',
      'money.createWebOrder', 'money.attachWebOrderProvider',
      'money.dropWebOrder', 'money.webOrder', 'money.findWebOrder',
      'money.createSteamOrder', 'money.attachSteamOrderTrans',
      'money.dropSteamOrder', 'money.steamOrder', 'money.settleSteamOrder',
      'money.cancelSteamOrder', 'money.markSteamOrderRefunded',
      'money.claimPromo', 'money.promoPreview', 'money.giftCardState',
      'money.redeemGiftCard', 'money.issueGiftCard',
      'beaches.loadSand', 'beaches.saveSand', 'beaches.saveSections',
      'beaches.sectionCounts', 'beaches.pierCounts', 'beaches.takeLease',
      'beaches.giveUpLease', 'beaches.leaseState', 'economy.inventory',
      'economy.tradeBag', 'economy.ownedCounts', 'economy.itemsElsewhere',
      'economy.placedShort',
      'merch.shoreUser', 'merch.ownBeaches', 'merch.createOrder',
      'merch.markPaid', 'merch.markExpired', 'merch.markRefunded',
      'merch.orderIdForPaymentIntent', 'merch.order', 'merch.printDesign',
      'merch.claimForSend', 'merch.orderLines', 'merch.markSent',
      'merch.markConfirmed', 'merch.markShipped', 'merch.recoverStaleClaims',
      'merch.unconfirmedSends', 'merch.paidQueue',
      'admin.searchUsers', 'admin.userDetail', 'admin.audit',
      'admin.suspendNotes', 'admin.liftNotes',
      'pets.beachPet', 'pets.bondProgress', 'pets.recordWildFeed',
      'pets.feed', 'pets.tossSnack', 'pets.returnSnack', 'pets.adopt',
      'pets.stow', 'pets.place', 'pets.bag', 'pets.visitorFeed',
      'pets.renameBeachPet', 'pets.renameBagPet',
      'pets.updateBeachAppearance', 'pets.updateBagAppearance',
      'pets.setHome', 'pets.recentFeeders', 'pets.hasVisitorFedToday',
      'pets.countConsumable', 'pets.consumeItem', 'pets.grantBonusTreat',
      'readModels.leaderboard',
      'comms.subscribePush', 'comms.unsubscribePush', 'comms.notifyPrefs',
      'comms.setNotifyPrefs', 'comms.claimPush', 'comms.recheckPush',
      'comms.completePush', 'comms.pushCandidates',
      'beaches.liveState', 'beaches.markSimulated', 'beaches.applyCatchUp',
      'beaches.here', 'beaches.viewed', 'beaches.liveStatus',
      'beaches.codeExists', 'beaches.copyInfo', 'beaches.shareMeta',
      'readModels.shoreList', 'readModels.searchBeaches',
      'readModels.shoreBeach', 'readModels.shoreCounts',
      'readModels.publicBeachSand', 'readModels.randomPublicCode',
      'readModels.sitemapBeaches', 'readModels.uniqueFinders',
      'money.ledger',
      'admin.sessionByTokenHash', 'admin.startSession', 'admin.endSession',
      'admin.submissionFile', 'admin.stats', 'admin.listGiftCards',
      'admin.disableGiftCard', 'admin.createPromo', 'admin.listPromos',
      'admin.disablePromo', 'admin.redemptions', 'admin.referrals',
      'admin.bucks', 'admin.beach', 'admin.searchBeaches',
      'admin.beachDetail', 'admin.updateBeach', 'admin.setBeachCode',
      'admin.unlinkBeach', 'admin.beachSand', 'admin.clearBeach',
      'admin.adjustLedger', 'admin.forgiveDebt', 'admin.refundPurchase',
      'admin.listReports', 'admin.resolveReport',
      'admin.listSystemMessages', 'admin.listAudit',
      'beaches.checkpoints', 'beaches.checkpoint', 'beaches.checkpointUse',
      'beaches.putCheckpoint', 'beaches.renameCheckpoint',
      'beaches.deleteCheckpoint', 'beaches.lastAutoCheckpointAt',
      'beaches.stars', 'beaches.castleDesigns', 'beaches.castleDesign',
      'beaches.putCastleDesign', 'beaches.deleteCastleDesign',
      'economy.pullState', 'economy.pullHistory', 'economy.claimUnique',
      'economy.releaseUnique', 'economy.claimPull', 'economy.claimPaidPull',
      'economy.digFinds', 'economy.digState', 'economy.bankDig',
      'economy.claimDigFind', 'economy.guideDone', 'economy.guideProbe',
      'economy.guideStep', 'economy.settleReferral',
      'economy.claimReferral', 'economy.referrals',
      'catalog.issueSubmissionSession', 'catalog.submissionSessionUser',
      'accounts.planMerge', 'accounts.executeMerge',
      'accounts.lockForWrite', 'beaches.ageBeachForDev',
      'beaches.awaySummary', 'beaches.markAwaySeen',
      'beaches.neighborRequests', 'beaches.hasNeighborRequest',
      'beaches.askNeighbor', 'beaches.neighborRequestSide',
      'beaches.declineNeighborRequest', 'beaches.unlinkNeighbor',
      'beaches.rotateCode', 'beaches.landPier', 'beaches.liftPier',
      'beaches.copySource', 'beaches.writeOnto', 'beaches.copyBeach',
      'economy.devGrantItem', 'economy.ownedTotals',
      'accounts.deleteAccount', 'admin.deleteBeach', 'admin.sendSystemMessage',
    ];
    expect(declared.length).toBe(262);
    expect(NOT_IMPLEMENTED_COMMANDS.length).toBe(0);    expect([...NOT_IMPLEMENTED_COMMANDS].sort()).toEqual(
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

describe('BeechStore wave 4 beaches CRUD + shoreWalk (Postgres)', () => {
  async function seedBeach(owner: string, code: string, opts: { home?: boolean; saved?: boolean; createdAt?: number } = {}): Promise<string> {
    const id = randomUUID();
    await db.query(
      'INSERT INTO beach (id, owner_id, code, name, home, sand, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7)',
      [id, owner, code, `Beach ${code}`, opts.home ?? false, opts.saved ? Buffer.from([1]) : null, opts.createdAt ?? ctx.now],
    );
    return id;
  }
  const codeOf = () => randomUUID().replace(/[^a-z0-9]/gi, '').slice(0, 6).toUpperCase();

  it('create is allowance-gated in one statement; merged over-allowance stays blocked', async () => {
    const store = createPgStore(db);
    const owner = await seedUser();
    const home = await seedBeach(owner, codeOf(), { home: true });
    expect(await store.beaches.count(ctx, { userId: owner })).toBe(1);
    expect(await store.beaches.allowance({ now: Date.now() }, { userId: owner })).toBe(1);
    // At allowance: no room, nothing written.
    const blockedId = randomUUID();
    expect(await store.beaches.create(ctx, { id: blockedId, ownerId: owner, code: codeOf(), name: 'Nope', location: '', allowance: 1 })).toBe('no-room');
    expect(await store.beaches.byId(ctx, { beachId: blockedId })).toBeNull();
    // An extra-beach item raises the allowance; create then succeeds.
    await db.query(
      "INSERT INTO inventory (user_id, item_id, quantity, source, acquired_at) VALUES ($1, 'beach', 1, 'shop', $2)",
      [owner, ctx.now],
    );
    expect(await store.beaches.allowance({ now: ctx.now }, { userId: owner })).toBe(2);
    const second = randomUUID();
    expect(await store.beaches.create(ctx, { id: second, ownerId: owner, code: codeOf(), name: 'Second', location: 'bondi', allowance: 2 })).toBe('created');
    // Merged account over allowance (9 owned, allowance 8): creation
    // blocked until it deletes down — cap is not a hard maximum.
    for (let i = 0; i < 7; i++) await seedBeach(owner, codeOf());
    expect(await store.beaches.count(ctx, { userId: owner })).toBe(9);
    expect(await store.beaches.create(ctx, { id: randomUUID(), ownerId: owner, code: codeOf(), name: 'Tenth', location: '', allowance: 8 })).toBe('no-room');
    // Code collision throws for the caller's retry loop.
    const homeRow = await store.beaches.byId(ctx, { beachId: home });
    await expect(
      store.beaches.create(ctx, { id: randomUUID(), ownerId: owner, code: homeRow!.code, name: 'Dupe', location: '', allowance: 99 }),
    ).rejects.toThrow();
  });

  it('updateMine renames/relocates/flips home; listMine/resolveMine/deleteMine agree', async () => {
    const store = createPgStore(db);
    const owner = await seedUser();
    const other = await seedUser();
    const home = await seedBeach(owner, codeOf(), { home: true, createdAt: ctx.now });
    const second = await seedBeach(owner, codeOf(), { createdAt: ctx.now + 1000 });
    await store.beaches.linkNeighbors(ctx, { a: home, side: 'right', b: second });

    await store.beaches.updateMine(ctx, { userId: owner, beachId: second, name: 'Renamed', location: 'bondi', home: true });
    const mine = await store.beaches.listMine(ctx, { userId: owner });
    expect(mine.map((b) => b.id)).toEqual([second, home]); // home first
    expect(mine[0]).toMatchObject({ name: 'Renamed', location: 'bondi', home: true, onShore: true });
    expect(mine[0].left?.id).toBe(home);
    expect(mine[0].left?.yours).toBe(true);
    expect(mine[1].home).toBe(false); // exactly one home
    expect(await store.beaches.resolveMine(ctx, { userId: owner })).toBe(second);
    expect(await store.beaches.resolveMine(ctx, { userId: owner, beachId: home })).toBe(home);
    expect(await store.beaches.resolveMine(ctx, { userId: other, beachId: home })).toBeNull();

    // Home beach can't be removed; non-home delete cascades favorites/links.
    expect(await store.beaches.deleteMine(ctx, { userId: owner, beachId: second })).toBe('home');
    await store.beaches.star(ctx, { userId: other, beachId: home, ownerId: owner, day: '2027-01-01' });
    expect(await store.beaches.deleteMine(ctx, { userId: owner, beachId: home })).toBe('deleted');
    expect(await store.beaches.byId(ctx, { beachId: home })).toBeNull();
    expect(await store.beaches.listFavorites(ctx, { userId: other })).toEqual([]);
    expect(await store.beaches.linkedNeighbor(ctx, { beachId: second, side: 'left' })).toBeNull();
    expect(await store.beaches.count(ctx, { userId: owner })).toBe(1);
  });

  it('shoreWalk follows links, skips non-public without listing, publicAnchor is public', async () => {
    const store = createPgStore(db);
    const owner = await seedUser();
    const a = await seedBeach(owner, codeOf(), { saved: true, createdAt: ctx.now + 10_000 });
    const b = await seedBeach(owner, codeOf(), { saved: false, createdAt: ctx.now + 11_000 });
    const c = await seedBeach(owner, codeOf(), { saved: true, createdAt: ctx.now + 12_000 });
    await store.beaches.linkNeighbors(ctx, { a, side: 'right', b });
    await store.beaches.linkNeighbors(ctx, { a: b, side: 'right', b: c });
    const aRow = (await store.beaches.byId(ctx, { beachId: a }))!;
    const walk = await store.readModels.shoreWalk(ctx, { from: aRow, dirs: ['right'], count: 2 });
    expect(walk.right.map((s) => s.id)).toEqual([b, c]);
    expect(walk.right.map((s) => s.linked)).toEqual([true, true]);
    // Public walk passes the unsaved beach without listing it; the
    // beach after a skipped one isn't linked.
    const pub = await store.readModels.shoreWalk(ctx, { from: aRow, dirs: ['right'], count: 1, publicOnly: true });
    expect(pub.right.map((s) => s.id)).toEqual([c]);
    expect(pub.right[0].linked).toBe(false);
    const anchor = await store.readModels.publicAnchor(ctx);
    expect(anchor).not.toBeNull();
    expect(anchor!.on_shore && anchor!.saved).toBe(true);
    // Stretch crossing: a far-future stretch d-e is the wrap target
    // (greatest stretch-end key), so a long rightward walk from a —
    // through every other seeded stretch, hence no exact sequence —
    // reaches d unlinked with e linked right after it.
    const d = await seedBeach(owner, codeOf(), { saved: true, createdAt: ctx.now + 100_000_000_000 });
    const e = await seedBeach(owner, codeOf(), { saved: true, createdAt: ctx.now + 100_000_001_000 });
    await store.beaches.linkNeighbors(ctx, { a: d, side: 'right', b: e });
    const long = await store.readModels.shoreWalk(ctx, { from: aRow, dirs: ['right'], count: 500 });
    const at = long.right.findIndex((s) => s.id === d);
    expect(at).toBeGreaterThan(1); // past b, c: crossed at least one stretch boundary
    expect(long.right[at].linked).toBe(false);
    expect(long.right[at + 1]?.id).toBe(e);
    expect(long.right[at + 1]?.linked).toBe(true);
  });

  it('visitBeach commits rating/note/gift together; outcomes roll back', async () => {
    const store = createPgStore(db);
    const owner = await seedUser();
    const visitor = await seedUser();
    const beach = await seedBeach(owner, codeOf(), { saved: true });
    const visit = (a: Partial<Parameters<typeof store.comms.visitBeach>[1]>) =>
      store.comms.visitBeach({ now: ctx.now }, {
        userId: visitor, ownerId: owner, beachId: beach, shells: null, note: null,
        quick: false, item: null, day: '2027-01-01', notesPerHour: 5,
        notesPerBeachDay: 3, ratingEveryMs: 86_400_000, giftPerHourLimit: 20, ...a,
      });

    // Rating alone folds into the day's ratings inbox row.
    expect(await visit({ shells: 5 })).toEqual({ status: 'visited' });
    expect(await store.readModels.beachRating(ctx, { beachId: beach, raterId: visitor }))
      .toEqual({ count: 1, average: null, mine: 5 });
    let inbox = await db.query<{ kind: string; count: number }>('SELECT kind, count FROM inbox WHERE user_id = $1', [owner]);
    expect(inbox).toEqual([{ kind: 'rating', count: 1 }]);
    // Changing the rating inside a day is rate-limited and writes nothing.
    expect(await visit({ shells: 1 })).toEqual({ status: 'rating-rate-limited' });
    expect((await store.readModels.beachRating(ctx, { beachId: beach, raterId: visitor })).mine).toBe(5);

    // Note + gift: gift inbox row becomes the visit row carrying the note.
    await db.query(
      "INSERT INTO inventory (user_id, item_id, quantity, source, acquired_at) VALUES ($1, 'pebble', 1, 'shop', $2)",
      [visitor, ctx.now],
    );
    expect(await visit({ note: 'lovely', item: 'pebble' })).toEqual({ status: 'visited' });
    inbox = await db.query('SELECT kind, count FROM inbox WHERE user_id = $1 ORDER BY id', [owner]);
    expect(inbox.map((r) => r.kind)).toEqual(['rating', 'visit']);
    const notes = await db.query<{ body: string }>('SELECT body FROM notes WHERE from_id = $1', [visitor]);
    expect(notes).toEqual([{ body: 'lovely' }]);

    // Gift not owned: whole visit rolls back, note included.
    expect(await visit({ note: 'again', item: 'pebble' })).toEqual({ status: 'gift-not-owned' });
    expect(await db.query('SELECT 1 FROM notes WHERE from_id = $1', [visitor])).toHaveLength(1);

    // Note rate limits: hour scope, then beach-day scope; neither
    // writes a note.
    expect(await visit({ note: 'spam', notesPerHour: 0 })).toEqual({ status: 'note-rate-limited', scope: 'hour' });
    expect(await visit({ note: 'spam', notesPerBeachDay: 0 })).toEqual({ status: 'note-rate-limited', scope: 'beach-day' });
    expect(await db.query('SELECT 1 FROM notes WHERE from_id = $1', [visitor])).toHaveLength(1);
    // Gift rate limit: masked as its own outcome, note rolls back too.
    expect(await visit({ note: 'again', item: 'pebble', giftPerHourLimit: 0 })).toEqual({ status: 'gift-rate-limited' });

    // Ambient composition: a non-visited outcome does not roll back
    // the composed transaction — later composed writes still commit.
    await store.transact(async (uow) => {
      expect(await uow.comms.visitBeach({ now: ctx.now }, {
        userId: visitor, ownerId: owner, beachId: beach, shells: null, note: 'composed',
        quick: false, item: 'no-such-item', day: '2027-01-01', notesPerHour: 5,
        notesPerBeachDay: 3, ratingEveryMs: 86_400_000, giftPerHourLimit: 20,
      })).toEqual({ status: 'gift-not-owned' });
      await uow.beaches.star(ctx, { userId: visitor, beachId: beach, ownerId: owner, day: '2027-01-01' });
    });
    expect((await store.beaches.listFavorites(ctx, { userId: visitor })).map((b) => b.id)).toEqual([beach]);
    expect(await db.query('SELECT 1 FROM notes WHERE from_id = $1', [visitor])).toHaveLength(1);

    // Note suspension is checked under the sender lock.
    await db.query('UPDATE users SET notes_suspended_until = $2 WHERE id = $1', [visitor, ctx.now + 86_400_000]);
    expect(await visit({ note: 'hello' })).toEqual({ status: 'notes-suspended', until: ctx.now + 86_400_000 });
    expect(await store.accounts.isNewAccount({ now: ctx.now + 1000 }, { userId: visitor, freeTextAfterMs: 86_400_000 })).toBe(true);
    expect(await store.accounts.isNewAccount({ now: ctx.now + 90_000_000 }, { userId: visitor, freeTextAfterMs: 86_400_000 })).toBe(false);
    // Missing account reads as NOT new (created_at ?? 0).
    expect(await store.accounts.isNewAccount({ now: ctx.now + 1000 }, { userId: randomUUID(), freeTextAfterMs: 86_400_000 })).toBe(false);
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

describe('BeechStore wave 4 catalog/submissions (Postgres)', () => {
  const item = {
    name: 'Wave Chair', slug: 'wave-chair', description: '', behavior: 'fixed',
    sizeMin: 1, sizeMax: 1, fixedSize: true, frequencyNote: '',
  };
  const create = (store: ReturnType<typeof createPgStore>, id: string, userId: string, now: number) =>
    store.catalog.createSubmission({ now }, {
      id, userId, item, priceCents: 500, frequency: 'shop',
      asset: { format: 'glb', filename: 'chair.glb', mime: 'model/gltf-binary', bytes: new Uint8Array([1, 2, 3]), summary: { parts: 1 } },
      preview: null, termsVersion: '2026-11-24',
    });

  it('comments: add/list newest-first, my ids, author-only delete', async () => {
    const store = createPgStore(db);
    const author = await seedUser();
    const other = await seedUser();
    const c1 = randomUUID();
    const c2 = randomUUID();
    await store.catalog.addComment({ now: ctx.now }, { itemId: 'rock', commentId: c1, userId: author, userName: 'Store Tester', body: 'first' });
    await store.catalog.addComment({ now: ctx.now + 1000 }, { itemId: 'rock', commentId: c2, userId: other, userName: 'Store Tester', body: 'second' });
    const listed = await store.catalog.listComments(ctx, { itemId: 'rock' });
    expect(listed.map((c) => c.id)).toEqual([c2, c1]);
    expect(await store.catalog.myCommentIds(ctx, { itemId: 'rock', userId: author })).toEqual([c1]);
    expect(await store.catalog.deleteComment(ctx, { itemId: 'rock', commentId: c1, userId: other })).toBe(false);
    expect(await store.catalog.deleteComment(ctx, { itemId: 'rock', commentId: 'not-a-uuid', userId: author })).toBe(false);
    expect(await store.catalog.deleteComment(ctx, { itemId: 'rock', commentId: c1, userId: author })).toBe(true);
  });

  it('submission lifecycle: create, review approve, offers, priceAt, lists, creatorForItem', async () => {
    const store = createPgStore(db);
    const creator = await seedUser();
    const id = randomUUID();
    expect(await create(store, id, randomUUID(), ctx.now)).toBe('no-user');
    expect(await create(store, id, creator, ctx.now)).toBe('created');
    expect(await store.catalog.submissionLink(ctx, { id })).toEqual({ product_id: null, item_id: null });
    expect((await store.catalog.adminSubmissions(ctx, { status: 'pending', offset: 0 })).some((r) => r.id === id)).toBe(true);
    const detail = await store.catalog.adminSubmission(ctx, { id });
    expect(detail).toMatchObject({ id, name: 'Wave Chair', asset_size: 3, has_preview: false, sales_count: 0 });

    const outcome = await store.catalog.applyReview({ now: ctx.now + 10_000 }, {
      id, actor: 'admin@test', adminNote: '',
      decision: {
        status: 'approved', item, priceCents: 500, forSale: true, frequency: 'shop',
        productId: 'item_wavechair', itemId: 'wavechair', replacement: null,
      },
    });
    expect(outcome).toBe('applied');
    expect(await store.catalog.offerForProduct(ctx, { productId: 'item_wavechair', itemId: 'wavechair' }))
      .toMatchObject({ id, submitter_user_id: creator, approved_price_cents: 500, for_sale: true, status: 'approved' });
    expect((await store.catalog.offers(ctx)).some((o) => o.id === id)).toBe(true);
    expect(await store.catalog.offerById(ctx, { submissionId: id })).toMatchObject({ product_id: 'item_wavechair' });
    expect(await store.catalog.priceAt(ctx, { submissionId: id, purchasedAt: ctx.now + 20_000 })).toBe(500);
    expect(await store.catalog.priceAt(ctx, { submissionId: id, purchasedAt: ctx.now })).toBe(0);
    expect(await store.catalog.creatorForItem(ctx, { itemId: 'wavechair' })).toEqual({ name: 'Store Tester', priceCents: 500 });
    const mine = await store.catalog.creatorSubmissions(ctx, { userId: creator });
    expect(mine[0]).toMatchObject({ id, status: 'approved', approved_name: 'Wave Chair', sales_count: 0 });

    // Second submission linking the same product loses the unique race.
    const id2 = randomUUID();
    expect(await create(store, id2, creator, ctx.now + 30_000)).toBe('created');
    expect(await store.catalog.applyReview({ now: ctx.now + 40_000 }, {
      id: id2, actor: 'admin@test', adminNote: '',
      decision: {
        status: 'approved', item, priceCents: 500, forSale: true, frequency: 'shop',
        productId: 'item_wavechair', itemId: 'wavechair', replacement: null,
      },
    })).toBe('product-taken');
  });

  it('createSubmission enforces the 10/day limit under the submitter lock', async () => {
    const store = createPgStore(db);
    const creator = await seedUser();
    for (let i = 0; i < 10; i++) {
      expect(await create(store, randomUUID(), creator, ctx.now + i)).toBe('created');
    }
    expect(await create(store, randomUUID(), creator, ctx.now + 100)).toBe('rate-limited');
    expect(await create(store, randomUUID(), creator, ctx.now + 86_400_001)).toBe('created');
  });
});

describe('BeechStore wave 5 payments/webhooks (Postgres)', () => {
  it('settleStorePurchase grants once; duplicate answers already with owner; refund tombstone wins', async () => {
    const store = createPgStore(db);
    const buyer = await seedUser();
    const other = await seedUser();
    const args = {
      userId: buyer, store: 'apple', transactionId: `tx-${randomUUID()}`,
      productId: 'bucks_10', environment: 'Production', purchasedAt: ctx.now, awardCreator: false,
    };
    expect((await store.money.settleStorePurchase(ctx, args)).status).toBe('granted');
    expect((await store.money.balance(ctx, { userId: buyer })).creditCents).toBe(100);
    const dup = await store.money.settleStorePurchase(ctx, { ...args, userId: other });
    expect(dup.status).toBe('already');
    expect(dup.ownerId).toBe(buyer);
    expect((await store.money.balance(ctx, { userId: buyer })).creditCents).toBe(100);

    // refund before purchase: tombstone recorded, settle grants nothing
    const txId = `tx-${randomUUID()}`;
    expect(await store.money.revokePurchase(ctx, { store: 'google', transactionId: txId })).toBe('unknown');
    const late = await store.money.settleStorePurchase(ctx, { ...args, store: 'google', transactionId: txId });
    expect(late.status).toBe('refunded');
    expect((await store.money.balance(ctx, { userId: buyer })).creditCents).toBe(100);
  });

  it('web order settle + promo, then refund claws pack and promo components once each', async () => {
    const store = createPgStore(db);
    const buyer = await seedUser();
    const code = `WAVE5${Math.floor(Math.random() * 1e6)}`;
    await db.query(
      "INSERT INTO promo_codes (code, kind, value, active, created_at) VALUES ($1, 'bucks', 5, true, $2)",
      [code, ctx.now],
    );
    const orderId = randomUUID();
    await store.money.createWebOrder(ctx, {
      id: orderId, userId: buyer, productId: 'bucks_10', amountCents: 99,
      sandbox: false, creatorSubmissionId: null, promoCode: code, provider: 'stripe',
    });
    await store.money.attachWebOrderProvider(ctx, { orderId, providerOrderId: 'cs_wave5' });
    expect((await store.money.findWebOrder(ctx, { provider: 'stripe', providerOrderId: 'cs_wave5' }))?.id).toBe(orderId);
    const settled = await store.money.settleWebOrder(ctx, {
      orderId, provider: 'stripe', providerOrderId: 'cs_wave5', testPayment: false,
    });
    expect(settled).toEqual({ status: 'granted', promo: 'bonus:50' });
    // 100 pack + 50 promo bonus
    expect((await store.money.balance(ctx, { userId: buyer })).creditCents).toBe(150);
    // duplicate webhook: already, nothing changes
    expect((await store.money.settleWebOrder(ctx, {
      orderId, provider: 'stripe', providerOrderId: 'cs_wave5', testPayment: false,
    })).status).toBe('already');
    expect((await store.money.balance(ctx, { userId: buyer })).creditCents).toBe(150);

    await store.money.cancelWebOrder(ctx, { orderId });
    expect((await store.money.webOrder(ctx, { orderId }))?.status).toBe('refunded');
    expect((await store.money.balance(ctx, { userId: buyer })).creditCents).toBe(0);
    // component-keyed obligations: pack and promo, same beneficiary
    const obligations = await db.query<{ component: string; cents: string }>(
      "SELECT component, cents FROM refund_obligations WHERE store = 'stripe' AND transaction_id = 'cs_wave5' ORDER BY component",
    );
    expect(obligations.map((o) => [o.component, Number(o.cents)])).toEqual([
      ['pack', 100],
      ['promo_bonus', 50],
    ]);
    // duplicate refund delivery: already, no double claw (no debt)
    expect(await store.money.revokePurchase(ctx, { store: 'stripe', transactionId: 'cs_wave5' })).toBe('already');
    expect(await store.money.balance(ctx, { userId: buyer })).toEqual({ creditCents: 0, debtCents: 0 });
  });

  it('gift card issue/state/redeem once; promo claim once with lifetime counter', async () => {
    const store = createPgStore(db);
    const buyer = await seedUser();
    const cardId = randomUUID();
    const hash = `hash-${randomUUID()}`;
    expect(await store.money.issueGiftCard(ctx, {
      id: cardId, codeHash: hash, amountCents: 155, expiresAt: null, note: '',
    })).toBe('issued');
    expect(await store.money.issueGiftCard(ctx, {
      id: randomUUID(), codeHash: hash, amountCents: 100, expiresAt: null, note: '',
    })).toBe('hash-collision');
    expect(await store.money.giftCardState(ctx, { codeHash: hash })).toEqual({ status: 'active', expiresAt: null });
    // 155c rounds up to 16 bucks = 160c
    expect(await store.money.redeemGiftCard(ctx, { userId: buyer, codeHash: hash }))
      .toEqual({ creditedCents: 160, creditCents: 160 });
    expect(await store.money.redeemGiftCard(ctx, { userId: buyer, codeHash: hash })).toBe('spent');
    expect(await store.money.redeemGiftCard(ctx, { userId: buyer, codeHash: 'nope' })).toBe('invalid');

    const code = `WAVE5P${Math.floor(Math.random() * 1e6)}`;
    await db.query(
      "INSERT INTO promo_codes (code, kind, value, active, created_at) VALUES ($1, 'bucks', 7, true, $2)",
      [code, ctx.now],
    );
    expect(await store.money.promoPreview(ctx, { userId: buyer, code, productId: 'bucks_10', packBucks: 10 }))
      .toEqual({ bonusCents: 70 });
    expect(await store.money.claimPromo(ctx, { userId: buyer, code, pack: null })).toEqual({ bonusCents: 70 });
    const again = await store.money.claimPromo(ctx, { userId: buyer, code, pack: null });
    expect('error' in again && again.error).toBe('you’ve already used that code');
    const uses = await db.query<{ uses: number }>('SELECT uses FROM promo_codes WHERE code = $1', [code]);
    expect(Number(uses[0].uses)).toBe(1);
  });

  it('steam order lifecycle: create, settle once, cancel, refund mark', async () => {
    const store = createPgStore(db);
    const buyer = await seedUser();
    const { orderId } = await store.money.createSteamOrder(ctx, {
      userId: buyer, steamId: '76561198000000000', productId: 'bucks_10',
      amountCents: 99, sandbox: false, creatorSubmissionId: null,
    });
    await store.money.attachSteamOrderTrans(ctx, { orderId, transId: 'steam-tx-1' });
    expect((await store.money.steamOrder(ctx, { orderId, userId: buyer }))?.status).toBe('created');
    expect((await store.money.settleSteamOrder(ctx, { orderId, userId: buyer, transId: 'steam-tx-1' })).status).toBe('granted');
    expect((await store.money.settleSteamOrder(ctx, { orderId, userId: buyer, transId: 'steam-tx-1' })).status).toBe('already');
    expect((await store.money.balance(ctx, { userId: buyer })).creditCents).toBe(100);
    expect(await store.money.markSteamOrderRefunded(ctx, { transId: 'steam-tx-1' })).toBe(1);
    expect(await store.money.markSteamOrderRefunded(ctx, { transId: 'steam-tx-1' })).toBe(0);

    const { orderId: order2 } = await store.money.createSteamOrder(ctx, {
      userId: buyer, steamId: '76561198000000000', productId: 'bucks_10',
      amountCents: 99, sandbox: false, creatorSubmissionId: null,
    });
    await store.money.cancelSteamOrder(ctx, { orderId: order2, userId: buyer });
    expect((await store.money.steamOrder(ctx, { orderId: order2, userId: buyer }))?.status).toBe('canceled');
  });
});

describe('BeechStore wave 5 save/editor + inventory reads (Postgres)', () => {
  const SECTION_IDS = ['section-sand', 'section-boardwalk'];
  async function seedBeach(owner: string, code: string, items: Record<string, number> = {}): Promise<string> {
    const id = randomUUID();
    await db.query(
      'INSERT INTO beach (id, owner_id, code, name, home, created_at, items) VALUES ($1, $2, $3, $4, false, $5, $6)',
      [id, owner, code, 'Save Tester', ctx.now, JSON.stringify(items)],
    );
    return id;
  }
  async function seedLot(user: string, item: string, quantity: number, opts: { expiresAt?: number | null; unitCents?: number | null; acquiredAt?: number } = {}) {
    await db.query(
      'INSERT INTO inventory (user_id, item_id, quantity, source, acquired_at, expires_at, unit_cents) VALUES ($1, $2, $3, $4, $5, $6, $7)',
      [user, item, quantity, 'shop', opts.acquiredAt ?? ctx.now, opts.expiresAt ?? null, opts.unitCents ?? null],
    );
  }
  const saveArgs = (beachId: string, userId: string, over: Record<string, unknown> = {}) => ({
    beachId, userId, editToken: 'tok-1', leaseHolder: null, leaseTtlMs: 60_000,
    location: 'cove', nx: 32, ny: 32, sand: new Uint8Array([1, 2, 3]),
    items: {}, epoch: null, ...over,
  });

  it('saveSand: fencing, epoch CAS, over-bag, loadSand round-trip', async () => {
    const store = createPgStore(db);
    const owner = await seedUser();
    const beach = await seedBeach(owner, 'SAVE01', { chair: 1 });
    await seedLot(owner, 'chair', 2);
    // No edit session yet: fenced, nothing written.
    expect(await store.beaches.saveSand(ctx, saveArgs(beach, owner))).toEqual({ status: 'fenced' });
    await store.accounts.claimEditSession(ctx, { userId: owner, token: 'tok-1' });
    // Placing 3 chairs with 2 owned (1 already here) is over-bag.
    expect(await store.beaches.saveSand(ctx, saveArgs(beach, owner, { items: { chair: 3 } })))
      .toEqual({ status: 'over-bag', short: [{ item: 'chair', need: 3, have: 2 }] });
    expect(await store.economy.placedShort(ctx, { userId: owner, beachId: beach, placed: { chair: 3 } }))
      .toEqual([{ item: 'chair', need: 3, have: 2 }]);
    // Keeping what's here is always allowed, even unowned.
    const saved = await store.beaches.saveSand(ctx, saveArgs(beach, owner, { items: { chair: 2 }, epoch: 0 }));
    expect(saved).toEqual({ status: 'saved', version: 1, epoch: 0 });
    const loaded = await store.beaches.loadSand(ctx, { beachId: beach });
    expect(loaded).toMatchObject({ location: 'cove', nx: 32, ny: 32, version: 1, epoch: 0, simulatedUntil: ctx.now, items: { chair: 2 } });
    // Light probe: metadata without the blob.
    const probe = await store.beaches.loadSand(ctx, { beachId: beach, includeSand: false });
    expect(probe).toMatchObject({ epoch: 0, nx: 32, sand: null });
    expect([...loaded!.sand!]).toEqual([1, 2, 3]);
    // A takeover fences the old token; the new editor saves.
    await store.accounts.claimEditSession(ctx, { userId: owner, token: 'tok-2' });
    expect(await store.beaches.saveSand(ctx, saveArgs(beach, owner))).toEqual({ status: 'fenced' });
    // Epoch CAS: a save from before a restore is refused.
    await db.query('UPDATE beach SET epoch = 1 WHERE id = $1', [beach]);
    expect(await store.beaches.saveSand(ctx, saveArgs(beach, owner, { editToken: 'tok-2', epoch: 0 })))
      .toEqual({ status: 'restored' });
    expect((await store.beaches.saveSand(ctx, saveArgs(beach, owner, { editToken: 'tok-2', epoch: 1 }))).status)
      .toBe('saved');
    expect(await store.beaches.saveSand(ctx, saveArgs(randomUUID(), owner, { editToken: 'tok-2' })))
      .toEqual({ status: 'not-found' });
    expect(await store.beaches.loadSand(ctx, { beachId: randomUUID() })).toBeNull();
    const unsaved = await seedBeach(owner, 'SAVE02');
    expect((await store.beaches.loadSand(ctx, { beachId: unsaved }))?.sand).toBeNull();
  });

  it('saveSand lease path: claim, leased refusal, renewal commits on over-bag', async () => {
    const store = createPgStore(db);
    const owner = await seedUser();
    const beach = await seedBeach(owner, 'SAVE03');
    const leaseArgs = (holder: string, over: Record<string, unknown> = {}) =>
      saveArgs(beach, owner, { editToken: null, leaseHolder: holder, ...over });
    expect((await store.beaches.saveSand(ctx, leaseArgs('dev-a'))).status).toBe('saved');
    expect(await store.beaches.leaseState(ctx, { beachId: beach }))
      .toEqual({ holder: 'dev-a', expiresAt: ctx.now + 60_000 });
    expect(await store.beaches.saveSand(ctx, leaseArgs('dev-b'))).toEqual({ status: 'leased' });
    // Over-bag still renews the holder's lease (claim precedes checks).
    const later = { now: ctx.now + 30_000 };
    expect((await store.beaches.saveSand(later, leaseArgs('dev-a', { items: { chair: 1 } }))).status)
      .toBe('over-bag');
    expect((await store.beaches.leaseState(ctx, { beachId: beach }))?.expiresAt).toBe(ctx.now + 90_000);
    // takeLease/giveUpLease: force steals, only the holder gives up.
    expect(await store.beaches.takeLease(ctx, { beachId: beach, holder: 'dev-b', force: false, ttlMs: 60_000 }))
      .toEqual({ ok: false });
    expect((await store.beaches.takeLease(ctx, { beachId: beach, holder: 'dev-b', force: true, ttlMs: 60_000 })).ok)
      .toBe(true);
    await store.beaches.giveUpLease(ctx, { beachId: beach, holder: 'dev-a' });
    expect((await store.beaches.leaseState(ctx, { beachId: beach }))?.holder).toBe('dev-b');
    await store.beaches.giveUpLease(ctx, { beachId: beach, holder: 'dev-b' });
    expect(await store.beaches.leaseState(ctx, { beachId: beach })).toBeNull();
  });

  it('saveSections: rev CAS, fencing, over-bag, counts', async () => {
    const store = createPgStore(db);
    const owner = await seedUser();
    const beach = await seedBeach(owner, 'SAVE04');
    const other = await seedBeach(owner, 'SAVE05');
    await seedLot(owner, 'section-sand', 2);
    await seedLot(owner, 'section-boardwalk', 1, { expiresAt: ctx.now - 1 }); // expired: not owned
    await store.accounts.claimEditSession(ctx, { userId: owner, token: 'tok-1' });
    const args = (over: Record<string, unknown> = {}) => ({
      beachId: beach, userId: owner, editToken: 'tok-1',
      rows: ['section-sand'], rev: 0, sectionIds: SECTION_IDS, ...over,
    });
    expect(await store.beaches.saveSections(ctx, args({ editToken: 'stale' }))).toEqual({ status: 'fenced' });
    expect(await store.beaches.saveSections(ctx, args({ rev: 7 }))).toEqual({ status: 'stale-rev' });
    expect(await store.beaches.saveSections(ctx, args({ rows: ['section-boardwalk'] })))
      .toEqual({ status: 'over-bag' });
    expect(await store.beaches.saveSections(ctx, args())).toEqual({ status: 'saved', rev: 1 });
    // The layout at rev 0 is gone: replaying it is a stale rev, not a lost update.
    expect(await store.beaches.saveSections(ctx, args())).toEqual({ status: 'stale-rev' });
    expect(await store.beaches.saveSections(ctx, args({ rev: 1, rows: ['section-sand', 'section-sand'] })))
      .toEqual({ status: 'saved', rev: 2 });
    // Both owned sand sections are placed here; the other beach gets none.
    expect(await store.beaches.saveSections(ctx, args({ beachId: other, rev: 0 })))
      .toEqual({ status: 'over-bag' });
    expect(await store.beaches.sectionCounts(ctx, { userId: owner, sectionIds: SECTION_IDS }))
      .toEqual({ owned: { 'section-sand': 2 }, placed: { 'section-sand': 2 } });
    expect(await store.beaches.saveSections(ctx, args({ beachId: randomUUID(), rev: 0 })))
      .toEqual({ status: 'not-found' });
  });

  it('inventory/bag/validation reads: lots, uniques, elsewhere, pier counts', async () => {
    const store = createPgStore(db);
    const owner = await seedUser();
    const beach = await seedBeach(owner, 'SAVE06', { chair: 1 });
    const other = await seedBeach(owner, 'SAVE07', { chair: 2, table: 1 });
    await seedLot(owner, 'chair', 3, { unitCents: 150, acquiredAt: ctx.now - 1000 });
    await seedLot(owner, 'chair', 1, { acquiredAt: ctx.now });
    await seedLot(owner, 'nautilus', 1, { acquiredAt: ctx.now - 500 });
    await seedLot(owner, 'pier', 2);
    await seedLot(owner, 'gone', 5, { expiresAt: ctx.now - 1 });
    await db.query(
      'INSERT INTO unique_items (item_id, owner_id, found_by, found_at) VALUES ($1, $2, $3, $4)',
      ['nautilus', owner, 'Store Tester', ctx.now - 500],
    );
    await db.query('INSERT INTO beach_piers (beach_id, owner_id, placed_at) VALUES ($1, $2, $3)', [other, owner, ctx.now]);
    await db.query(
      'INSERT INTO beach_sections (beach_id, row, owner_id, item_id, placed_at) VALUES ($1, 0, $2, $3, $4)',
      [other, owner, 'section-sand', ctx.now],
    );

    const bag = await store.economy.inventory(ctx, { userId: owner });
    expect(bag.map((r) => [r.item, r.quantity])).toEqual([
      ['chair', 3], ['nautilus', 1], ['chair', 1], ['pier', 2],
    ]);
    expect(bag[1]).toMatchObject({ foundBy: 'Store Tester', foundAt: ctx.now - 500 });
    const trade = await store.economy.tradeBag(ctx, { userId: owner });
    expect(trade.uniqueItems).toEqual(['nautilus']);
    expect(trade.lots[0]).toEqual({ item: 'pier', quantity: 2, unitCents: null }); // newest first
    expect(await store.economy.ownedCounts(ctx, { userId: owner }))
      .toEqual({ chair: 4, nautilus: 1, pier: 2 });
    // Elsewhere from `beach`: other's items + pier/section rows anywhere.
    expect(await store.economy.itemsElsewhere(ctx, { userId: owner, exceptBeachId: beach }))
      .toEqual({ chair: 2, table: 1, pier: 1, 'section-sand': 1 });
    expect(await store.beaches.pierCounts(ctx, { userId: owner })).toEqual({ owned: 2, placed: 1 });
  });
});

describe('BeechStore wave 5 merch + admin (Postgres)', () => {
  const line = {
    product: 'tee', label: 'M', choice: { size: 'M' }, parts: null,
    quantity: 1, unitCents: 2000, beachId: null, printKey: null,
  };

  it('merch queue: checkout, paid once, claim lease, mark, confirm, ship, tick sweep', async () => {
    const store = createPgStore(db);
    const id = randomUUID();
    expect(await store.merch.createOrder(ctx, {
      id, userId: null, stripeSession: `cs_${id}`, lines: [line],
      subtotalCents: 2000, shippingCents: 500, email: 'buyer@test',
    })).toBe('created');
    const got = await store.merch.order(ctx, { orderId: id });
    expect(got?.order).toMatchObject({ id, status: 'open', subtotal_cents: 2000 });
    expect(got?.lines).toHaveLength(1);
    expect(await store.merch.order(ctx, { orderId: randomUUID() })).toBeNull();

    // Paid only from open/expired with the matching session, once.
    const paidArgs = {
      orderId: id, stripeSession: `cs_${id}`, paymentIntent: `pi_${id}`,
      totalCents: 2500, taxCents: 0, email: null, recipient: { name: 'Buyer' },
    };
    expect(await store.merch.markPaid(ctx, { ...paidArgs, stripeSession: 'cs_wrong' })).toBe(false);
    expect(await store.merch.markPaid(ctx, paidArgs)).toBe(true);
    expect(await store.merch.markPaid(ctx, paidArgs)).toBe(false);
    expect(await store.merch.orderIdForPaymentIntent(ctx, { paymentIntent: `pi_${id}` })).toBe(id);
    expect(await store.merch.paidQueue(ctx)).toContain(id);

    // Claim lease: one claimant, mark must present the claim.
    const claimToken = randomUUID();
    const claimed = await store.merch.claimForSend(ctx, { orderId: id, claimToken });
    expect(claimed).toMatchObject({ id, status: 'sending', claim: claimToken });
    expect(await store.merch.claimForSend(ctx, { orderId: id, claimToken: randomUUID() })).toBeNull();
    expect(await store.merch.orderLines(ctx, { orderId: id })).toHaveLength(1);
    expect(await store.merch.markSent(ctx, { orderId: id, claimToken: randomUUID(), printfulId: 42 })).toBe(false);

    // Stale claim recovers to paid; a fresh claim then completes.
    expect(await store.merch.recoverStaleClaims(ctx, { staleBefore: ctx.now + 1 })).toContain(id);
    expect((await store.merch.order(ctx, { orderId: id }))?.order).toMatchObject({ status: 'paid', claim: null });
    const claim2 = randomUUID();
    await store.merch.claimForSend(ctx, { orderId: id, claimToken: claim2 });
    expect(await store.merch.markSent(ctx, { orderId: id, claimToken: claim2, printfulId: 42 })).toBe(true);
    expect(await store.merch.unconfirmedSends(ctx, { staleBefore: ctx.now + 1 })).toContain(id);
    await store.merch.markConfirmed(ctx, { orderId: id });
    expect(await store.merch.unconfirmedSends(ctx, { staleBefore: ctx.now + 1 })).not.toContain(id);
    await store.merch.markShipped(ctx, { orderId: id, tracking: { carrier: 'UPS', number: '1Z', url: null } });
    expect((await store.merch.order(ctx, { orderId: id }))?.order.status).toBe('shipped');

    // Refund after sent -> refunded, and only once.
    expect(await store.merch.markRefunded(ctx, { orderId: id })).toBe('refunded');
    expect(await store.merch.markRefunded(ctx, { orderId: id })).toBeNull();
  });

  it('merch checkout with a beach not owned rolls the whole order back; expired/refund-before-sent', async () => {
    const store = createPgStore(db);
    const owner = await seedUser();
    const beachId = randomUUID();
    await db.query(
      "INSERT INTO beach (id, owner_id, code, name, home, sand, created_at) VALUES ($1, $2, 'MRCH01', 'Print', true, $3, $4)",
      [beachId, owner, Buffer.from([1, 2, 3]), ctx.now],
    );
    expect((await store.merch.ownBeaches(ctx, { userId: owner })).map((b) => b.id)).toContain(beachId);

    const id = randomUUID();
    const beachLine = { ...line, beachId, printKey: 'a'.repeat(32) };
    expect(await store.merch.createOrder(ctx, {
      id, userId: await seedUser(), stripeSession: `cs_${id}`, lines: [beachLine],
      subtotalCents: 2000, shippingCents: 0, email: null,
    })).toBe('beach-not-yours');
    expect(await store.merch.order(ctx, { orderId: id })).toBeNull();

    expect(await store.merch.createOrder(ctx, {
      id, userId: owner, stripeSession: `cs_${id}`, lines: [beachLine],
      subtotalCents: 2000, shippingCents: 0, email: null,
    })).toBe('created');
    expect(await store.merch.printDesign(ctx, { printKey: 'a'.repeat(32) })).toMatchObject({ product: 'tee' });
    await store.merch.markExpired(ctx, { orderId: id, stripeSession: `cs_${id}` });
    expect((await store.merch.order(ctx, { orderId: id }))?.order.status).toBe('expired');
    // Expired can still complete (late payment), then refund cancels.
    expect(await store.merch.markPaid(ctx, {
      orderId: id, stripeSession: `cs_${id}`, paymentIntent: null,
      totalCents: 2000, taxCents: null, email: null, recipient: null,
    })).toBe(true);
    expect(await store.merch.markRefunded(ctx, { orderId: id })).toBe('canceled');
  });

  it('merch.shoreUser resolves the session chain and honors expiry', async () => {
    const store = createPgStore(db);
    const user = await seedUser();
    await db.query('INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES ($1, $2, $3, $4)',
      ['merch-sess', user, ctx.now, ctx.now + 10_000]);
    await db.query('INSERT INTO item_submission_sessions (token_hash, session_hash, expires_at) VALUES ($1, $2, $3)',
      ['merch-shore', 'merch-sess', ctx.now + 10_000]);
    expect(await store.merch.shoreUser(ctx, { tokenHash: 'merch-shore' })).toEqual({ id: user, name: 'Store Tester' });
    expect(await store.merch.shoreUser({ now: ctx.now + 20_000 }, { tokenHash: 'merch-shore' })).toBeNull();
    expect(await store.merch.shoreUser(ctx, { tokenHash: 'nope' })).toBeNull();
  });

  it('admin search/detail/audit and note suspension toggle with audit', async () => {
    const store = createPgStore(db);
    const user = await seedUser();
    await store.money.credit(ctx, { userId: user, cents: 700, kind: 'pack', ref: 'admin-test' });
    const found = await store.admin.searchUsers(ctx, { query: user, limit: 10, offset: 0 });
    expect(found.map((u) => u.id)).toContain(user);
    const detail = await store.admin.userDetail(ctx, { userId: user });
    expect(detail?.user).toMatchObject({ id: user, credit_cents: 700 });
    expect(detail?.ledger[0]).toMatchObject({ kind: 'pack', amount_cents: 700 });
    expect(await store.admin.userDetail(ctx, { userId: randomUUID() })).toBeNull();

    const other = await seedUser();
    await db.query('INSERT INTO notes (from_id, to_id, body, created_at) VALUES ($1, $2, $3, $4)',
      [user, other, 'hello', ctx.now]);
    const until = ctx.now + 7 * 86_400_000;
    expect(await store.admin.suspendNotes(ctx, { userId: randomUUID(), until, hide: true, actor: 'admin@test', days: 7 }))
      .toBe('not-found');
    expect(await store.admin.suspendNotes(ctx, { userId: user, until, hide: true, actor: 'admin@test', days: 7 }))
      .toEqual({ hidden: 1 });
    const [row] = await db.query<{ notes_suspended_until: string }>(
      'SELECT notes_suspended_until FROM users WHERE id = $1', [user]);
    expect(Number(row.notes_suspended_until)).toBe(until);
    expect(await store.admin.liftNotes(ctx, { userId: user, actor: 'admin@test' })).toBe('lifted');
    expect(await store.admin.liftNotes(ctx, { userId: randomUUID(), actor: 'admin@test' })).toBe('not-found');
    const audits = await db.query<{ action: string }>(
      "SELECT action FROM admin_audit WHERE target_id = $1 ORDER BY id", [user]);
    expect(audits.map((a) => a.action)).toEqual(['notes.suspend', 'notes.lift']);
  });
});

describe('BeechStore wave 6 gameplay: pets + leaderboard (Postgres)', () => {
  async function seedBeach(owner: string, code: string, onShore?: boolean): Promise<string> {
    const id = randomUUID();
    await db.query(
      `INSERT INTO beach (id, owner_id, code, name, home, created_at, on_shore, sand)
       VALUES ($1, $2, $3, $4, false, $5, $6, $7)`,
      [id, owner, code, `Beach ${code}`, ctx.now, onShore ?? false, onShore === undefined ? null : Buffer.from([1])],
    );
    return id;
  }
  const grant = (userId: string, itemId: string, quantity: number, at = ctx.now) =>
    db.query(
      `INSERT INTO inventory (user_id, item_id, quantity, source, acquired_at) VALUES ($1, $2, $3, 'shop', $4)`,
      [userId, itemId, quantity, at],
    );

  it('toss/return snack: wild bond grows, pickup undoes it and refunds the treat', async () => {
    const store = createPgStore(db);
    const owner = await seedUser();
    const beach = await seedBeach(owner, 'PET001');
    await grant(owner, 'crab-treat', 2);
    expect(await store.pets.beachPet(ctx, { beachId: beach })).toBeNull();
    const fed = await store.pets.tossSnack(ctx, { beachId: beach, userId: owner, userName: 'Owner', species: 'crab' });
    expect(fed).toMatchObject({ remaining: 1, bond: { species: 'crab', feedCount: 1, ready: false } });
    const back = await store.pets.returnSnack({ now: ctx.now + 1000 }, { beachId: beach, userId: owner });
    expect(back).toMatchObject({ remaining: 2, pet: null, bond: { feedCount: 0 } });
    expect(await store.pets.returnSnack(ctx, { beachId: beach, userId: owner })).toBeNull();
    expect(await store.pets.countConsumable(ctx, { userId: owner, itemId: 'crab-treat' })).toBe(2);
  });

  it('adopt (shop), visitor free feed once a day, stow/place, rename/appearance/home', async () => {
    const store = createPgStore(db);
    const owner = await seedUser();
    const visitor = await seedUser();
    const beach = await seedBeach(owner, 'PET002');
    const beach2 = await seedBeach(owner, 'PET003');
    // no shop pet yet
    expect(await store.pets.adopt(ctx, { beachId: beach, userId: owner, species: 'crab', name: 'Pinch', mode: 'shop' }))
      .toMatchObject({ ok: false, status: 409 });
    await grant(owner, 'pet-crab', 1);
    const adopted = await store.pets.adopt(ctx, { beachId: beach, userId: owner, species: 'crab', name: 'Pinch', mode: 'shop' });
    expect(adopted).toMatchObject({ ok: true, pet: { name: 'Pinch', source: 'shop', fedCount: 1, mood: 'happy' } });
    expect(await store.pets.adopt(ctx, { beachId: beach, userId: owner, species: 'crab', name: 'Two', mode: 'shop' }))
      .toMatchObject({ ok: false, status: 409, error: 'this beach already has a pet' });

    const visit = await store.pets.visitorFeed({ now: ctx.now + 1000 }, { beachId: beach, visitorId: visitor, visitorName: 'Visitor' });
    expect(visit).toMatchObject({ ok: true, usedFood: false, freeUsedToday: true, pet: { fedCount: 2 } });
    expect(await store.pets.hasVisitorFedToday({ now: ctx.now + 2000 }, { beachId: beach, visitorId: visitor })).toBe(true);
    // second feed today needs a treat the visitor does not have
    expect(await store.pets.visitorFeed({ now: ctx.now + 3000 }, { beachId: beach, visitorId: visitor, visitorName: 'Visitor' }))
      .toMatchObject({ ok: false, status: 409, freeUsedToday: true });
    await grant(visitor, 'crab-treat', 1);
    expect(await store.pets.visitorFeed({ now: ctx.now + 4000 }, { beachId: beach, visitorId: visitor, visitorName: 'Visitor' }))
      .toMatchObject({ ok: true, usedFood: true, remaining: 0, pet: { fedCount: 3 } });
    // owner got one inbox row per visitor feed
    const inbox = await db.query<{ kind: string }>(
      "SELECT kind FROM inbox WHERE user_id = $1 AND kind = 'pet_fed' AND beach_id = $2", [owner, beach]);
    expect(inbox).toHaveLength(2);
    expect(await store.pets.recentFeeders(ctx, { beachId: beach, ownerId: owner }))
      .toEqual([{ name: 'Visitor', at: ctx.now + 4000 }, { name: 'Visitor', at: ctx.now + 1000 }]);

    expect(await store.pets.renameBeachPet(ctx, { beachId: beach, name: 'Snap' })).toMatchObject({ name: 'Snap' });
    expect(await store.pets.setHome(ctx, { beachId: beach, home: { x: 1.5, z: -2 } })).toMatchObject({ home: { x: 1.5, z: -2 } });

    const stowed = await store.pets.stow({ now: ctx.now + 5000 }, { beachId: beach, userId: owner });
    expect(stowed).toMatchObject({ name: 'Snap', fedCount: 3 });
    expect(await store.pets.beachPet(ctx, { beachId: beach })).toBeNull();
    expect(await store.pets.bag(ctx, { userId: owner })).toEqual([stowed]);
    expect(await store.pets.renameBagPet(ctx, { petId: stowed!.id, userId: owner, name: 'Baggy' }))
      .toMatchObject({ name: 'Baggy' });
    const placed = await store.pets.place({ now: ctx.now + 6000 }, { petId: stowed!.id, beachId: beach2, userId: owner });
    expect(placed).toMatchObject({ ok: true, pet: { beachId: beach2, name: 'Baggy', fedCount: 3 } });
    expect(await store.pets.bag(ctx, { userId: owner })).toEqual([]);
    expect(await store.pets.place(ctx, { petId: stowed!.id, beachId: beach, userId: owner }))
      .toMatchObject({ ok: false, status: 404 });
  });

  it('befriend adopt clears bond + snack; bonus treat grants consolidate', async () => {
    const store = createPgStore(db);
    const owner = await seedUser();
    const beach = await seedBeach(owner, 'PET004');
    const { befriendThreshold } = await import('../src/animals.js');
    for (let i = 0; i < befriendThreshold('crab'); i++) {
      await store.pets.recordWildFeed({ now: ctx.now + i }, { beachId: beach, species: 'crab' });
    }
    expect(await store.pets.bondProgress(ctx, { beachId: beach, species: 'crab' })).toMatchObject({ ready: true });
    const res = await store.pets.adopt(ctx, { beachId: beach, userId: owner, species: 'crab', name: 'Wild', mode: 'befriend' });
    expect(res).toMatchObject({ ok: true, pet: { source: 'befriended' } });
    expect(await store.pets.bondProgress(ctx, { beachId: beach, species: 'crab' })).toMatchObject({ feedCount: 0 });

    await store.pets.grantBonusTreat(ctx, { userId: owner });
    await store.pets.grantBonusTreat({ now: ctx.now + 1 }, { userId: owner });
    const lots = await db.query<{ quantity: number }>(
      "SELECT quantity FROM inventory WHERE user_id = $1 AND item_id = 'crab-treat' AND source = 'pull'", [owner]);
    expect(lots).toEqual([{ quantity: 2 }]);
    expect(await store.pets.consumeItem(ctx, { userId: owner, itemId: 'crab-treat' }))
      .toMatchObject({ ok: true, remaining: 1 });
  });

  it('leaderboard: all vs rising, velocity decay from star_first, owner/off-shore excluded', async () => {
    const store = createPgStore(db);
    const owner = await seedUser();
    const a = await seedUser();
    const b = await seedUser();
    const fresh = await seedBeach(owner, 'LEAD01', true);
    const stale = await seedBeach(owner, 'LEAD02', true);
    const hidden = await seedBeach(owner, 'LEAD03', false);
    const star = async (userId: string, beachId: string, firstAt: number) => {
      await db.query('INSERT INTO favorites (user_id, beach_id, created_at) VALUES ($1, $2, $3)', [userId, beachId, ctx.now]);
      await db.query('INSERT INTO star_first (user_id, beach_id, at) VALUES ($1, $2, $3)', [userId, beachId, firstAt]);
    };
    const DAY = 86400000;
    await star(a, fresh, ctx.now); // velocity 1
    await star(b, fresh, ctx.now - 2 * DAY); // velocity 0.5
    await star(a, stale, ctx.now - 30 * DAY); // standing, not recent
    await star(b, stale, ctx.now - 30 * DAY);
    await star(owner, fresh, ctx.now); // owner's own star never counts
    await star(a, hidden, ctx.now); // off-shore never lists

    const all = await store.readModels.leaderboard(ctx, { board: 'all', limit: 50, viewerId: a });
    const mine = all.filter((e) => [fresh, stale, hidden].includes(e.node.id));
    expect(mine.map((e) => e.node.id)).toEqual([fresh, stale]);
    expect(mine[0]).toMatchObject({ stars: 2, recent: 2, velocity: 1.5, starred: true });
    expect(mine[1]).toMatchObject({ stars: 2, recent: 0, velocity: 0, starred: true });

    const rising = await store.readModels.leaderboard(ctx, { board: 'rising', limit: 50, viewerId: b });
    const risingMine = rising.filter((e) => [fresh, stale, hidden].includes(e.node.id));
    expect(risingMine.map((e) => e.node.id)).toEqual([fresh]);
    expect(risingMine[0]).toMatchObject({ stars: 2, recent: 2, velocity: 1.5, starred: true });
  });
});

describe('BeechStore wave 7 push + live + shore (Postgres)', () => {
  const HOUR = 3_600_000;
  // Midday UTC: outside quiet hours for the UTC subscriptions below
  // (the shared ctx is 22:13 UTC, inside them).
  const pctx = { now: Date.UTC(2023, 10, 14, 17) };
  async function seedPushUser(): Promise<{ user: string; sessionHash: string }> {
    const user = await seedUser();
    const sessionHash = `sess-${user}`;
    await db.query('INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES ($1, $2, $3, $4)', [
      sessionHash, user, pctx.now, pctx.now + 86_400_000,
    ]);
    return { user, sessionHash };
  }
  async function seedVisit(user: string, actor: string, at: number): Promise<void> {
    await db.query(
      "INSERT INTO inbox (user_id, kind, actor_id, beach_id, payload, created_at) VALUES ($1, 'visit', $2, NULL, '{}'::jsonb, $3)",
      [user, actor, at],
    );
  }
  const sub = (user: string, sessionHash: string, endpoint: string) => ({
    userId: user, sessionHash, platform: 'web', endpoint,
    p256dh: 'pk', auth: 'au', tz: 'UTC', maxDevices: 8,
  });

  it('subscribe rebind bumps generation and moves the endpoint; prune past maxDevices; unsubscribe is owner-only', async () => {
    const store = createPgStore(db);
    const a = await seedPushUser();
    const b = await seedPushUser();
    await store.comms.subscribePush(pctx, sub(a.user, a.sessionHash, 'https://push.example/1'));
    // Rebind the same endpoint to b: generation 0 -> 1, owner moves.
    await store.comms.subscribePush(pctx, sub(b.user, b.sessionHash, 'https://push.example/1'));
    const rows = await db.query<{ user_id: string; generation: string | number }>(
      'SELECT user_id, generation FROM push_subscriptions WHERE endpoint = $1', ['https://push.example/1']);
    // Real PG returns bigint as string, PGlite as number.
    expect(rows.map((r) => ({ user_id: r.user_id, generation: Number(r.generation) })))
      .toEqual([{ user_id: b.user, generation: 1 }]);
    // a cannot unsubscribe b's endpoint; b can.
    await store.comms.unsubscribePush(pctx, { userId: a.user, endpoint: 'https://push.example/1' });
    expect((await db.query('SELECT 1 FROM push_subscriptions WHERE endpoint = $1', ['https://push.example/1'])).length).toBe(1);
    await store.comms.unsubscribePush(pctx, { userId: b.user, endpoint: 'https://push.example/1' });
    expect((await db.query('SELECT 1 FROM push_subscriptions WHERE endpoint = $1', ['https://push.example/1'])).length).toBe(0);
    // Prune: maxDevices 2 keeps the two newest.
    for (const n of [2, 3, 4]) {
      await store.comms.subscribePush({ now: pctx.now + n }, { ...sub(a.user, a.sessionHash, `https://push.example/${n}`), maxDevices: 2 });
    }
    const kept = await db.query<{ endpoint: string }>(
      'SELECT endpoint FROM push_subscriptions WHERE user_id = $1 ORDER BY endpoint', [a.user]);
    expect(kept.map((r) => r.endpoint)).toEqual(['https://push.example/3', 'https://push.example/4']);
  });

  it('notify prefs default all-true and patch-merge', async () => {
    const store = createPgStore(db);
    const { user } = await seedPushUser();
    expect(await store.comms.notifyPrefs(pctx, { userId: user })).toEqual({
      gifts: true, neighbors: true, invites: true, beach: true, news: true,
    });
    expect(await store.comms.setNotifyPrefs(pctx, { userId: user, patch: { beach: false } })).toEqual({
      gifts: true, neighbors: true, invites: true, beach: false, news: true,
    });
    expect((await store.comms.notifyPrefs(pctx, { userId: user })).beach).toBe(false);
  });

  it('claim -> recheck dispatch -> complete done; due rows marked once', async () => {
    const store = createPgStore(db);
    const { user, sessionHash } = await seedPushUser();
    const actor = await seedUser();
    await store.comms.subscribePush(pctx, sub(user, sessionHash, 'https://push.example/claim'));
    await seedVisit(user, actor, pctx.now - 1000);
    const claimId = randomUUID();
    const claimed = await store.comms.claimPush(pctx, { userId: user, claimId });
    expect(claimed.claim?.id).toBe(claimId);
    expect(claimed.claim!.ids.length).toBe(1);
    const recheck = await store.comms.recheckPush(pctx, {
      userId: user, claimId, claimAt: claimed.claim!.at, ids: claimed.claim!.ids,
    });
    expect(recheck.status).toBe('dispatch');
    if (recheck.status !== 'dispatch') throw new Error('unreachable');
    expect(recheck.targets).toHaveLength(1);
    expect(recheck.targets[0].generation).toBe(0);
    expect(recheck.rows).toEqual([{ kind: 'visit', name: 'Store Tester' }]);
    await store.comms.completePush(pctx, {
      userId: user, claimId,
      counts: { submitted: 1, gone: 0, failed: 0, unknown: 0 }, goneTargets: [],
    });
    const [claim] = await db.query<{ state: string; targets: unknown }>(
      'SELECT state, targets FROM push_claims WHERE id = $1', [claimId]);
    expect(claim.state).toBe('done');
    expect(claim.targets).toEqual([]);
    // Hourly gate: nothing new due, and no second claim.
    const again = await store.comms.claimPush({ now: pctx.now + 1000 }, { userId: user, claimId: randomUUID() });
    expect(again.claim).toBeNull();
  });

  it('D1: block, mute, or unsubscribe between claim and recheck abandons with no dispatch', async () => {
    const store = createPgStore(db);
    for (const mode of ['block', 'mute', 'unsubscribe'] as const) {
      const { user, sessionHash } = await seedPushUser();
      const actor = await seedUser();
      const endpoint = `https://push.example/d1-${mode}`;
      await store.comms.subscribePush(pctx, sub(user, sessionHash, endpoint));
      await seedVisit(user, actor, pctx.now - 1000);
      const claimId = randomUUID();
      const claimed = await store.comms.claimPush(pctx, { userId: user, claimId });
      expect(claimed.claim).not.toBeNull();
      if (mode === 'block') await store.comms.block(pctx, { userId: user, blockedId: actor });
      if (mode === 'mute') await store.comms.setNotifyPrefs(pctx, { userId: user, patch: { gifts: false } });
      if (mode === 'unsubscribe') await store.comms.unsubscribePush(pctx, { userId: user, endpoint });
      const recheck = await store.comms.recheckPush(pctx, {
        userId: user, claimId, claimAt: claimed.claim!.at, ids: claimed.claim!.ids,
      });
      expect(recheck).toEqual({ status: 'abandoned', transitioned: true });
      const [state] = await db.query<{ claim_id: string | null }>(
        'SELECT claim_id FROM push_state WHERE user_id = $1', [user]);
      expect(state.claim_id).toBeNull();
    }
  });

  it('stale claim recovered as lost exactly once; gone cleanup is generation-bound', async () => {
    const store = createPgStore(db);
    const { user, sessionHash } = await seedPushUser();
    const actor = await seedUser();
    const endpoint = 'https://push.example/stale';
    await store.comms.subscribePush(pctx, sub(user, sessionHash, endpoint));
    await seedVisit(user, actor, pctx.now - 1000);
    const staleId = randomUUID();
    const claimed = await store.comms.claimPush(pctx, { userId: user, claimId: staleId });
    expect(claimed.claim).not.toBeNull();
    // Two hours later a new visit is due; claiming recovers the stale
    // claim as lost (counted once) and claims the new row.
    await seedVisit(user, actor, pctx.now + 2 * HOUR - 1000);
    const next = await store.comms.claimPush(
      { now: pctx.now + 2 * HOUR }, { userId: user, claimId: randomUUID() });
    expect(next.recoveredClaimId).toBe(staleId);
    expect(next.lost).toBe(1);
    expect(next.claim).not.toBeNull();
    const recheck = await store.comms.recheckPush({ now: pctx.now + 2 * HOUR }, {
      userId: user, claimId: next.claim!.id, claimAt: next.claim!.at, ids: next.claim!.ids,
    });
    if (recheck.status !== 'dispatch') throw new Error('expected dispatch');
    // Endpoint rebound (generation bump) before complete: the gone
    // cleanup for the dispatched generation must not delete it.
    const other = await seedPushUser();
    await store.comms.subscribePush({ now: pctx.now + 2 * HOUR }, sub(other.user, other.sessionHash, endpoint));
    await store.comms.completePush({ now: pctx.now + 2 * HOUR }, {
      userId: user, claimId: next.claim!.id,
      counts: { submitted: 0, gone: 1, failed: 0, unknown: 0 },
      goneTargets: recheck.targets,
    });
    const rows = await db.query<{ user_id: string }>(
      'SELECT user_id FROM push_subscriptions WHERE endpoint = $1', [endpoint]);
    expect(rows).toEqual([{ user_id: other.user }]);
  });

  it('pushCandidates: stale-claim users first, then due + live-session + hourly-eligible', async () => {
    const store = createPgStore(db);
    const actor = await seedUser();
    const due = await seedPushUser();
    await store.comms.subscribePush(pctx, sub(due.user, due.sessionHash, 'https://push.example/cand-due'));
    await seedVisit(due.user, actor, pctx.now - 1000);
    const stale = await seedPushUser();
    await store.comms.subscribePush(pctx, sub(stale.user, stale.sessionHash, 'https://push.example/cand-stale'));
    await seedVisit(stale.user, actor, pctx.now - 1000);
    await store.comms.claimPush({ now: pctx.now - 2 * HOUR }, { userId: stale.user, claimId: randomUUID() });
    const candidates = await store.comms.pushCandidates(pctx, { limit: 50 });
    expect(candidates.indexOf(stale.user)).toBeGreaterThanOrEqual(0);
    expect(candidates.indexOf(due.user)).toBeGreaterThan(candidates.indexOf(stale.user));
  });

  async function seedShoreBeach(owner: string, code: string, opts: {
    onShore?: boolean; saved?: boolean; location?: string | null;
    updatedAt?: number | null; name?: string; copiedFrom?: string | null;
  } = {}): Promise<string> {
    const id = randomUUID();
    await db.query(
      `INSERT INTO beach (id, owner_id, code, name, home, created_at, on_shore, sand, nx, ny, location, updated_at, version, copied_from)
       VALUES ($1, $2, $3, $4, false, $5, $6, $7, 4, 4, $8, $9, 3, $10)`,
      [
        id, owner, code, opts.name ?? 'Wave Seven', ctx.now,
        opts.onShore ?? true,
        opts.saved === false ? null : Buffer.from([1, 2, 3, 4]),
        opts.location === undefined ? 'cove' : opts.location,
        opts.updatedAt === undefined ? ctx.now : opts.updatedAt,
        opts.copiedFrom ?? null,
      ],
    );
    return id;
  }
  const windows = { risingWindowMs: 7 * 86_400_000, risingHalfLifeMs: 2 * 86_400_000 };

  it('live commands: state/markSimulated CAS/applyCatchUp/here/viewed/status', async () => {
    const store = createPgStore(db);
    const owner = await seedUser();
    const beachId = await seedShoreBeach(owner, 'W7LIVE');
    const state = await store.beaches.liveState(ctx, { beachId });
    expect(state?.ownerId).toBe(owner);
    expect(state?.version).toBe(3);
    expect([...state!.sand]).toEqual([1, 2, 3, 4]);
    expect(await store.beaches.liveState(ctx, { beachId: randomUUID() })).toBeNull();
    // markSimulated CAS: wrong version writes nothing.
    await store.beaches.markSimulated(ctx, { beachId, version: 99, until: ctx.now });
    expect((await store.beaches.liveState(ctx, { beachId }))?.simulatedUntil).toBeNull();
    await store.beaches.markSimulated(ctx, { beachId, version: 3, until: ctx.now });
    expect((await store.beaches.liveState(ctx, { beachId }))?.simulatedUntil).toBe(ctx.now);
    // applyCatchUp raced version: nothing written.
    const cpId = randomUUID();
    const apply = (version: number) => store.beaches.applyCatchUp(ctx, {
      beachId, version, sand: Buffer.from([9, 9]), nx: 2, ny: 2, items: {},
      until: ctx.now + 1000,
      checkpoint: {
        id: cpId, ownerId: owner, name: 'Before the tide', beachName: 'Wave Seven',
        location: 'cove', nx: 4, ny: 4, sand: Buffer.from([1, 2, 3, 4]), items: {}, objects: 0,
      },
      keepBefore: true, ownerSeenAt: 0,
      event: { from: ctx.now, tides: 2, sandMoved: 5, lost: 1, brought: 0 },
      day: '2023-11-14', pruneEventsBefore: ctx.now - 1000,
    });
    expect(await apply(99)).toBeNull();
    expect(await apply(3)).toEqual({ version: 4 });
    const after = await store.beaches.liveState(ctx, { beachId });
    expect(after?.version).toBe(4);
    expect([...after!.sand]).toEqual([9, 9]);
    const events = await db.query('SELECT 1 FROM beach_events WHERE beach_id = $1', [beachId]);
    expect(events.length).toBe(1);
    const fold = await db.query<{ payload: { tides: number; checkpoint: string } }>(
      "SELECT payload FROM inbox WHERE user_id = $1 AND kind = 'tide'", [owner]);
    expect(fold[0].payload.tides).toBe(2);
    expect(fold[0].payload.checkpoint).toBe(cpId);
    // here/viewed/status + lease renew-or-take.
    const here = await store.beaches.here(ctx, { beachId, holder: 'holder-1', hereMs: 60_000, leaseTtlMs: 60_000 });
    expect(here?.leased).toBe(true);
    expect(here?.watched).toBe(false);
    await store.beaches.viewed(ctx, { beachId, viewMs: 60_000 });
    const here2 = await store.beaches.here(ctx, { beachId, holder: 'holder-2', hereMs: 60_000, leaseTtlMs: 60_000 });
    expect(here2?.leased).toBe(false);
    expect(here2?.watched).toBe(true);
    expect(await store.beaches.liveStatus(ctx, { beachId })).toEqual({
      version: 4, updatedAt: ctx.now, hereUntil: ctx.now + 60_000,
    });
    expect(await store.beaches.here(ctx, { beachId: randomUUID(), hereMs: 1, leaseTtlMs: 1 })).toBeNull();
  });

  it('shore reads: list sorts, search, one, counts, sand, codeExists, random, sitemap, copyInfo, shareMeta', async () => {
    const store = createPgStore(db);
    const owner = await seedUser();
    const fan = await seedUser();
    const popular = await seedShoreBeach(owner, 'W7POP1', { name: 'Popular Cove', updatedAt: ctx.now - 1000 });
    const fresh = await seedShoreBeach(owner, 'W7NEW1', { name: 'Fresh Cove', updatedAt: ctx.now });
    const hidden = await seedShoreBeach(owner, 'W7HID1', { onShore: false, name: 'Hidden' });
    const unsaved = await seedShoreBeach(owner, 'W7UNS1', { saved: false, name: 'Unsaved' });
    for (const [user, beach, at] of [
      [fan, popular, ctx.now - 1000],
      [owner, popular, ctx.now - 1000], // self-star excluded from score
    ] as const) {
      await db.query('INSERT INTO favorites (user_id, beach_id, created_at) VALUES ($1, $2, $3)', [user, beach, at]);
      await db.query('INSERT INTO star_first (user_id, beach_id, at) VALUES ($1, $2, $3)', [user, beach, at]);
    }
    const top = await store.readModels.shoreList(ctx, { sort: 'top', limit: 50, offset: 0, place: 'cove', ...windows });
    const topCodes = top.map((r) => r.code);
    expect(topCodes).toContain('W7POP1');
    expect(topCodes).not.toContain('W7HID1');
    expect(topCodes).not.toContain('W7UNS1');
    expect(top.find((r) => r.code === 'W7POP1')?.stars).toBe(1);
    const rising = await store.readModels.shoreList(ctx, { sort: 'rising', limit: 50, offset: 0, place: 'cove', ...windows });
    expect(rising.map((r) => r.code)).toContain('W7POP1');
    expect(rising.map((r) => r.code)).not.toContain('W7NEW1');
    const searched = await store.readModels.searchBeaches(ctx, { query: 'popular', limit: 10, ...windows });
    expect(searched.map((r) => r.code)).toContain('W7POP1');
    expect((await store.readModels.shoreBeach(ctx, { code: 'w7pop1', ...windows }))?.id).toBe(popular);
    expect(await store.readModels.shoreBeach(ctx, { code: 'W7HID1', ...windows })).toBeNull();
    const counts = await store.readModels.shoreCounts(ctx);
    expect(counts.places.cove).toBeGreaterThanOrEqual(2);
    const sand = await store.readModels.publicBeachSand(ctx, { code: 'W7POP1' });
    expect([...sand!.sand]).toEqual([1, 2, 3, 4]);
    expect(await store.readModels.publicBeachSand(ctx, { code: 'W7HID1' })).toBeNull();
    expect(await store.beaches.codeExists(ctx, { code: 'W7HID1' })).toBe(true);
    expect(await store.beaches.codeExists(ctx, { code: 'ZZZZZZ' })).toBe(false);
    expect(await store.readModels.randomPublicCode(ctx, { pick: 0.5 })).not.toBeNull();
    const sitemap = await store.readModels.sitemapBeaches(ctx, { limit: 5000 });
    expect(sitemap.map((r) => r.code)).toContain('W7NEW1');
    expect(sitemap.map((r) => r.code)).not.toContain('W7HID1');
    // copyInfo: public source named, private source hidden.
    const copier = await seedUser();
    const copy = await seedShoreBeach(copier, 'W7CPY1', { copiedFrom: popular });
    await db.query('INSERT INTO beach_copies (source_beach, copier, first_at) VALUES ($1, $2, $3)', [popular, copier, ctx.now]);
    expect(await store.beaches.copyInfo(ctx, { beachId: copy })).toEqual({
      copies: 0, fromCode: 'W7POP1', fromName: 'Popular Cove',
    });
    expect((await store.beaches.copyInfo(ctx, { beachId: popular })).copies).toBe(1);
    const privateCopy = await seedShoreBeach(copier, 'W7CPY2', { copiedFrom: hidden });
    expect(await store.beaches.copyInfo(ctx, { beachId: privateCopy })).toEqual({
      copies: 0, fromCode: null, fromName: null,
    });
    // shareMeta: saved only, on-shore flag carried.
    expect((await store.beaches.shareMeta(ctx, { code: 'W7POP1' }))?.beachName).toBe('Popular Cove');
    expect((await store.beaches.shareMeta(ctx, { code: 'W7HID1' }))?.onShore).toBe(false);
    expect(await store.beaches.shareMeta(ctx, { code: 'W7UNS1' })).toBeNull();
    void fresh; void unsaved;
  });

  it('uniqueFinders returns owned items only', async () => {
    const store = createPgStore(db);
    const owner = await seedUser();
    await db.query(
      "INSERT INTO unique_items (item_id, owner_id, found_by, found_at) VALUES ('w7-owned', $1, 'Finder', $2), ('w7-unowned', NULL, 'Nobody', $2)",
      [owner, ctx.now],
    );
    const finders = await store.readModels.uniqueFinders(ctx);
    expect(finders['w7-owned']).toBe('Finder');
    expect(finders['w7-unowned']).toBeUndefined();
  });
});

describe('BeechStore wave 8 admin remainder + ledger (Postgres)', () => {
  it('admin sessions: start prunes expired, lookup, end', async () => {
    const store = createPgStore(db);
    await store.admin.startSession(ctx, { tokenHash: 'w8-old', email: 'a@test', createdAt: ctx.now - 1000, expiresAt: ctx.now - 1 });
    await store.admin.startSession(ctx, { tokenHash: 'w8-live', email: 'a@test', createdAt: ctx.now, expiresAt: ctx.now + 1000 });
    expect(await store.admin.sessionByTokenHash(ctx, { tokenHash: 'w8-old' })).toBeNull();
    expect(await store.admin.sessionByTokenHash(ctx, { tokenHash: 'w8-live' }))
      .toMatchObject({ email: 'a@test' });
    await store.admin.endSession(ctx, { tokenHash: 'w8-live' });
    expect(await store.admin.sessionByTokenHash(ctx, { tokenHash: 'w8-live' })).toBeNull();
  });

  it('stats, promo/gift-card admin, redemptions/referrals/bucks reads', async () => {
    const store = createPgStore(db);
    await seedUser();
    const stats = await store.admin.stats(ctx);
    expect(stats.users).toBeGreaterThan(0);
    expect(stats.links).toBeGreaterThanOrEqual(0);

    await store.admin.createPromo(ctx, { code: 'W8PROMO', kind: 'bucks', value: 5, appliesTo: null, maxUses: null, expiresAt: null });
    await expect(store.admin.createPromo(ctx, { code: 'W8PROMO', kind: 'bucks', value: 5, appliesTo: null, maxUses: null, expiresAt: null }))
      .rejects.toMatchObject({ code: '23505' });
    expect((await store.admin.listPromos(ctx)).some((p) => p.code === 'W8PROMO' && p.active)).toBe(true);
    expect(await store.admin.disablePromo(ctx, { code: 'W8PROMO' })).toBe(true);
    expect(await store.admin.disablePromo(ctx, { code: 'W8PROMO' })).toBe(false);

    const cardId = randomUUID();
    await db.query(
      "INSERT INTO gift_cards (id, code_hash, amount_cents, status, issued_at, note) VALUES ($1, 'w8-hash', 500, 'active', $2, 'w8')",
      [cardId, ctx.now],
    );
    expect((await store.admin.listGiftCards(ctx)).some((c) => c.id === cardId)).toBe(true);
    expect(await store.admin.disableGiftCard(ctx, { id: cardId })).toBe(true);
    expect(await store.admin.disableGiftCard(ctx, { id: cardId })).toBe(false);

    const red = await store.admin.redemptions(ctx);
    expect(Array.isArray(red.cards) && Array.isArray(red.promos) && Array.isArray(red.ledger)).toBe(true);
    const refs = await store.admin.referrals(ctx, { query: 'no-such-w8', offset: 0, dayAgo: ctx.now - 86400000 });
    expect(refs.rows).toEqual([]);
    expect(Number(refs.totals.n)).toBeGreaterThanOrEqual(0);
    const bucks = await store.admin.bucks(ctx, { query: 'no-such-w8', offset: 0, now: ctx.now });
    expect(bucks.trades).toEqual([]);
    expect(Number(bucks.totals.debtors)).toBeGreaterThanOrEqual(0);
  });

  it('beach admin: read/search/detail/update/new-code/unlink/sand/clear', async () => {
    const store = createPgStore(db);
    const owner = await seedUser();
    const beachId = randomUUID();
    await db.query(
      "INSERT INTO beach (id, owner_id, code, name, home, on_shore, sand, items, nx, ny, created_at, updated_at) VALUES ($1, $2, 'W8BCH1', 'Wave Eight', true, true, $3, '{}', 32, 32, $4, $4)",
      [beachId, owner, Buffer.from([1, 2, 3]), ctx.now],
    );
    const row = await store.admin.beach(ctx, { beachId });
    expect(row).toMatchObject({ code: 'W8BCH1', name: 'Wave Eight', bytes: 3, owner_id: owner });
    expect(await store.admin.beach(ctx, { beachId: randomUUID() })).toBeNull();
    expect((await store.admin.searchBeaches(ctx, { query: 'W8BCH1', limit: 10, offset: 0, filter: '' })).map((b) => b.id)).toContain(beachId);
    const detail = await store.admin.beachDetail(ctx, { beachId, ownerId: owner });
    expect(detail.favoritedBy).toBe(0);

    await store.admin.updateBeach(ctx, { beachId, name: 'Renamed', onShore: false });
    expect(await store.admin.beach(ctx, { beachId })).toMatchObject({ name: 'Renamed', on_shore: false });
    await store.admin.setBeachCode(ctx, { beachId, code: 'W8BCH2', home: true, ownerId: owner });
    expect((await store.admin.beach(ctx, { beachId }))?.code).toBe('W8BCH2');
    expect(await store.admin.unlinkBeach(ctx, { beachId, side: 'left' })).toBe(false);
    // Code collision throws 23505 (the handler's retry depends on it)
    // and leaves the current code in place.
    const neighborId = randomUUID();
    await db.query(
      "INSERT INTO beach (id, owner_id, code, name, home, on_shore, created_at) VALUES ($1, $2, 'W8NBR1', 'Neighbor', false, true, $3)",
      [neighborId, owner, ctx.now],
    );
    await expect(store.admin.setBeachCode(ctx, { beachId, code: 'W8NBR1', home: false, ownerId: owner }))
      .rejects.toMatchObject({ code: '23505' });
    expect((await store.admin.beach(ctx, { beachId }))?.code).toBe('W8BCH2');
    // Unlink true path: both link ends go, a second unlink is false.
    await db.query(
      "INSERT INTO neighbors (beach_id, side, neighbor_beach_id, created_at) VALUES ($1, 'left', $2, $3), ($2, 'right', $1, $3)",
      [beachId, neighborId, ctx.now],
    );
    expect(await store.admin.unlinkBeach(ctx, { beachId, side: 'left' })).toBe(true);
    const links = await db.query<{ n: string }>(
      'SELECT COUNT(*) AS n FROM neighbors WHERE beach_id IN ($1, $2) OR neighbor_beach_id IN ($1, $2)',
      [beachId, neighborId],
    );
    expect(Number(links[0].n)).toBe(0);
    expect(await store.admin.unlinkBeach(ctx, { beachId, side: 'left' })).toBe(false);
    expect((await store.admin.beachSand(ctx, { beachId }))?.sand).toBeTruthy();
    const undo = await store.admin.clearBeach(ctx, { beachId, checkpointId: randomUUID(), itemsJson: '{}', objects: 0 });
    expect(undo).toBeTruthy();
    expect((await store.admin.beach(ctx, { beachId }))?.bytes).toBeNull();
  });

  it('submissionFile returns each upload kind; unknown id is null', async () => {
    const store = createPgStore(db);
    const submitter = await seedUser();
    const subId = randomUUID();
    await db.query(
      `INSERT INTO item_submissions (id, submitter_user_id, submitter_beach_code, name, slug, behavior,
         size_min, size_max, proposed_price_cents, proposed_frequency, asset_format, asset_filename,
         asset_mime, asset_bytes, asset_size, preview_mime, preview_bytes,
         replacement_filename, replacement_bytes,
         terms_accepted, terms_version, terms_accepted_at, created_at, updated_at)
       VALUES ($1, $2, 'W8SUB1', 'Wave Eight Pot', 'wave8-pot', 'fixed', 1, 1, 100, 'shop',
         'beech-json', 'pot.json', 'application/json', $3, 8, 'image/png', $4,
         'pot-v2.json', $5, true, '1', $6, $6, $6)`,
      [subId, submitter, Buffer.from('original'), Buffer.from('preview!'), Buffer.from('replaced'), ctx.now],
    );
    const original = await store.admin.submissionFile(ctx, { id: subId, file: 'original' });
    expect(original?.filename).toBe('pot.json');
    expect(Buffer.from(original!.bytes as Uint8Array).toString()).toBe('original');
    const preview = await store.admin.submissionFile(ctx, { id: subId, file: 'preview' });
    expect(preview?.filename).toBe('preview.png');
    expect(Buffer.from(preview!.bytes as Uint8Array).toString()).toBe('preview!');
    const replacement = await store.admin.submissionFile(ctx, { id: subId, file: 'replacement' });
    expect(replacement?.filename).toBe('pot-v2.json');
    expect(Buffer.from(replacement!.bytes as Uint8Array).toString()).toBe('replaced');
    expect(await store.admin.submissionFile(ctx, { id: randomUUID(), file: 'original' })).toBeNull();
  });

  it('adjustLedger/forgiveDebt/ledger with audit; not-found writes nothing', async () => {
    const store = createPgStore(db);
    const user = await seedUser(200); // 20bb debt
    expect(await store.admin.adjustLedger(ctx, { userId: randomUUID(), bucks: 5, kind: 'admin_adjustment', reason: 'w8', actor: 'a@test' }))
      .toBe('not-found');
    // +30bb: 20 pays debt, 10 credited.
    expect(await store.admin.adjustLedger(ctx, { userId: user, bucks: 30, kind: 'admin_adjustment', reason: 'w8 fix', actor: 'a@test' }))
      .toEqual({ before: { bucks: 0, debt: 20 }, after: { bucks: 10, debt: 0 } });
    // -15bb: 10 taken, 5 new debt.
    expect(await store.admin.adjustLedger(ctx, { userId: user, bucks: -15, kind: 'admin_adjustment', reason: 'w8 undo', actor: 'a@test' }))
      .toEqual({ before: { bucks: 10, debt: 0 }, after: { bucks: 0, debt: 5 } });
    expect(await store.admin.forgiveDebt(ctx, { userId: user, requestedBucks: 2, reason: 'w8', actor: 'a@test' }))
      .toMatchObject({ forgiven: 2, after: { bucks: 0, debt: 3 } });
    expect(await store.admin.forgiveDebt(ctx, { userId: randomUUID(), requestedBucks: null, reason: 'w8', actor: 'a@test' })).toBe('not-found');
    const ledger = await store.money.ledger(ctx, { userId: user, limit: 10 });
    expect(ledger.map((r) => Number(r.amount_cents))).toEqual([-100, 100]);
    const audit = await store.admin.listAudit(ctx);
    expect(audit.some((a) => a.action === 'user.forgive_debt' && a.target_id === user)).toBe(true);
    const noDebt = await seedUser();
    expect(await store.admin.forgiveDebt(ctx, { userId: noDebt, requestedBucks: null, reason: 'w8', actor: 'a@test' })).toBe('no-debt');
  });

  it('refundPurchase outcomes; reports resolve; system-message list', async () => {
    const store = createPgStore(db);
    const user = await seedUser();
    const [purchase] = await db.query<{ id: string }>(
      `INSERT INTO purchases (user_id, store, transaction_id, product_id, environment, purchased_at, granted_at)
       VALUES ($1, 'apple', 'w8-txn', 'bucks_small', 'Production', $2, $2) RETURNING id`,
      [user, ctx.now],
    );
    expect(await store.admin.refundPurchase(ctx, { purchaseId: '999999999', reason: '', actor: 'a@test' })).toBe('not-found');
    const refunded = await store.admin.refundPurchase(ctx, { purchaseId: String(purchase.id), reason: 'w8', actor: 'a@test' });
    expect(refunded).toMatchObject({ purchaseId: String(purchase.id), refundedAt: ctx.now });
    expect(await store.admin.refundPurchase(ctx, { purchaseId: String(purchase.id), reason: '', actor: 'a@test' })).toBe('already-refunded');

    const sender = await seedUser();
    const [note] = await db.query<{ id: string }>(
      'INSERT INTO notes (from_id, to_id, body, created_at) VALUES ($1, $2, $3, $4) RETURNING id',
      [sender, user, 'w8 reported', ctx.now],
    );
    const [report] = await db.query<{ id: string }>(
      "INSERT INTO reports (reporter_id, note_id, reason, created_at) VALUES ($1, $2, 'spam', $3) RETURNING id",
      [user, note.id, ctx.now],
    );
    const open = await store.admin.listReports(ctx, { open: true });
    expect(open.some((r) => String(r.id) === String(report.id))).toBe(true);
    expect(await store.admin.resolveReport(ctx, { reportId: 999999999, action: 'hide', actor: 'a@test', now: ctx.now, auditNow: ctx.now })).toBeNull();
    expect(await store.admin.resolveReport(ctx, { reportId: Number(report.id), action: 'hide', actor: 'a@test', now: ctx.now, auditNow: ctx.now }))
      .toEqual({ noteId: String(note.id) });
    const after = await store.admin.listReports(ctx, { open: true });
    expect(after.some((r) => String(r.id) === String(report.id))).toBe(false);

    await db.query(
      "INSERT INTO system_messages (day, request_id, text, created_by, created_at) VALUES ('2023-11-14', $1, 'w8 hello', 'a@test', $2)",
      [randomUUID(), ctx.now],
    );
    expect((await store.admin.listSystemMessages(ctx)).some((m) => m.text === 'w8 hello')).toBe(true);
  });
});

describe('BeechStore wave 9a gameplay (Postgres)', () => {
  const sandBlob = (): Uint8Array => {
    // minimal BCH2 blob, as test/checkpoints.test.ts builds them
    const q = new Int16Array(16 * 16);
    const sand = deflateSync(Buffer.from(q.buffer));
    const objs = deflateSync(Buffer.from('[]'));
    const out = new Uint8Array(12 + sand.length + objs.length);
    out.set(Buffer.from('BCH2', 'latin1'), 0);
    const dv = new DataView(out.buffer);
    dv.setUint16(4, 16, true);
    dv.setUint16(6, 16, true);
    dv.setUint32(8, sand.length, true);
    out.set(sand, 12);
    out.set(objs, 12 + sand.length);
    return out;
  };

  it('checkpoints: beach/auto/import/copy, use, rename, delete, lastAuto', async () => {
    const store = createPgStore(db);
    const user = await seedUser();
    const beachId = randomUUID();
    await db.query(
      "INSERT INTO beach (id, owner_id, code, name, home, location, nx, ny, sand, created_at) VALUES ($1, $2, 'W9CP01', 'Mine', true, 'cove', 16, 16, $3, $4)",
      [beachId, user, sandBlob(), ctx.now],
    );
    const named = await store.beaches.putCheckpoint(ctx, {
      source: 'beach', id: randomUUID(), userId: user, beachId,
      name: 'First', auto: false, allowanceNow: ctx.now,
    });
    expect(named.status).toBe('stored');
    const auto = await store.beaches.putCheckpoint(
      { now: ctx.now + 1000 },
      { source: 'auto-snapshot', id: randomUUID(), userId: user, beachId, name: 'Auto' },
    );
    expect(auto.status).toBe('stored');
    expect(await store.beaches.lastAutoCheckpointAt(ctx, { beachId })).toBe(ctx.now + 1000);
    const imp = await store.beaches.putCheckpoint(ctx, {
      source: 'import', id: randomUUID(), userId: user, name: 'Imported',
      location: '', nx: 16, ny: 16, sand: sandBlob(), items: {}, objects: 0,
      allowanceNow: ctx.now,
    });
    expect(imp.status).toBe('stored');
    const copy = await store.beaches.putCheckpoint(ctx, {
      source: 'copy', id: randomUUID(), userId: user, name: 'Copied',
      fromName: 'Someone · ABC123', location: null, nx: 16, ny: 16,
      sand: sandBlob(), items: {}, objects: 0, allowanceNow: ctx.now,
    });
    expect(copy.status).toBe('stored');
    const list = await store.beaches.checkpoints(ctx, { userId: user });
    expect(list.map((c) => c.name).sort()).toEqual(['Auto', 'Copied', 'First', 'Imported']);
    expect(list.find((c) => c.name === 'First')?.fromBeach).toEqual({ id: beachId, name: 'Mine' });
    expect(list.find((c) => c.name === 'Copied')?.source).toBe('copy');
    expect(list.find((c) => c.name === 'Copied')?.fromName).toBe('Someone · ABC123');
    expect(list.find((c) => c.name === 'Imported')?.source).toBe('import');
    const use = await store.beaches.checkpointUse(ctx, { userId: user });
    expect(use.named).toBe(3);
    expect(use.bytes).toBeGreaterThan(0);
    const one = await store.beaches.checkpoint(ctx, { userId: user, id: (named as { id: string }).id });
    expect(one?.sand.byteLength).toBe(sandBlob().byteLength);
    expect(await store.beaches.checkpoint(ctx, { userId: randomUUID(), id: (named as { id: string }).id })).toBeNull();
    await store.beaches.renameCheckpoint(ctx, { userId: user, id: (named as { id: string }).id, name: 'Renamed' });
    expect((await store.beaches.checkpoint(ctx, { userId: user, id: (named as { id: string }).id }))?.name).toBe('Renamed');
    await store.beaches.deleteCheckpoint(ctx, { userId: user, id: (named as { id: string }).id });
    expect(await store.beaches.checkpoint(ctx, { userId: user, id: (named as { id: string }).id })).toBeNull();
    // no sand yet: auto-snapshot writes nothing, beach source says so
    const bare = randomUUID();
    await db.query(
      "INSERT INTO beach (id, owner_id, code, name, home, created_at) VALUES ($1, $2, 'W9CP02', 'Bare', false, $3)",
      [bare, user, ctx.now],
    );
    expect((await store.beaches.putCheckpoint(ctx, {
      source: 'auto-snapshot', id: randomUUID(), userId: user, beachId: bare, name: 'Auto',
    })).status).toBe('no-sand');
    expect((await store.beaches.putCheckpoint(ctx, {
      source: 'beach', id: randomUUID(), userId: user, beachId: bare,
      name: 'X', auto: false, allowanceNow: ctx.now,
    })).status).toBe('no-sand');
    expect(await store.beaches.stars(ctx, { beachId })).toBe(0);
    expect(await store.beaches.stars(ctx, { beachId: randomUUID() })).toBe(0);
  });

  it('castle designs: put/overwrite/list/get/delete/limit', async () => {
    const store = createPgStore(db);
    const user = await seedUser();
    const a = await store.beaches.putCastleDesign(ctx, {
      id: randomUUID(), userId: user, name: 'Keep', design: '{"v":1}', max: 2,
    });
    expect(a).toMatchObject({ status: 'stored', created: true });
    const b = await store.beaches.putCastleDesign(
      { now: ctx.now + 5 },
      { id: randomUUID(), userId: user, name: 'Keep', design: '{"v":2}', max: 2 },
    );
    expect(b).toMatchObject({ status: 'stored', created: false });
    if (a.status === 'stored' && b.status === 'stored') {
      expect(b.design.id).toBe(a.design.id);
      expect(b.design.design).toEqual({ v: 2 });
      expect(b.design.createdAt).toBe(ctx.now);
      expect(b.design.updatedAt).toBe(ctx.now + 5);
    }
    await store.beaches.putCastleDesign(ctx, {
      id: randomUUID(), userId: user, name: 'Other', design: '{"v":1}', max: 2,
    });
    expect((await store.beaches.putCastleDesign(ctx, {
      id: randomUUID(), userId: user, name: 'Third', design: '{"v":1}', max: 2,
    })).status).toBe('limit');
    const list = await store.beaches.castleDesigns(ctx, { userId: user });
    expect(list).toHaveLength(2);
    const one = await store.beaches.castleDesign(ctx, { userId: user, id: list[0].id });
    expect(one?.name).toBe(list[0].name);
    await store.beaches.deleteCastleDesign(ctx, { userId: user, id: list[0].id });
    expect(await store.beaches.castleDesigns(ctx, { userId: user })).toHaveLength(1);
  });

  it('pulls: history, claim win/miss/cooling, paid, unique claim/release', async () => {
    const store = createPgStore(db);
    const user = await seedUser();
    const hist = await store.economy.pullHistory(ctx, { userId: user, pool: 'daily', starterItem: 'beach' });
    expect(hist).toEqual({ count: 0, firstAt: null, gotBeachStarter: false });
    expect(await store.economy.pullState(ctx, { userId: user })).toEqual({
      daily: { at: 0, count: 0 },
    });
    const won = await store.economy.claimPull(ctx, {
      userId: user, pool: 'daily', missed: false, item: 'shell',
      rarity: 'common', waitMs: 1000, count: 0,
    });
    expect(won).toBe(true);
    // cooling: the same count can't claim again
    expect(await store.economy.claimPull(ctx, {
      userId: user, pool: 'daily', missed: true, item: 'shell',
      rarity: 'common', waitMs: 1000, count: 0,
    })).toBe(false);
    const hist2 = await store.economy.pullHistory(ctx, { userId: user, pool: 'daily', starterItem: 'shell' });
    expect(hist2.count).toBe(1);
    expect(hist2.gotBeachStarter).toBe(true);
    // paid: insufficient, then funded miss and win
    expect(await store.economy.claimPaidPull(ctx, {
      userId: user, pool: 'daily', priceCents: 500, item: null, rarity: null,
    })).toBeNull();
    await db.query('UPDATE users SET credit_cents = 1000 WHERE id = $1', [user]);
    const miss = await store.economy.claimPaidPull(ctx, {
      userId: user, pool: 'daily', priceCents: 500, item: null, rarity: null,
    });
    expect(miss?.bucks).toBe(50);
    // unique claim/release
    await db.query(
      "INSERT INTO unique_items (item_id, owner_id, found_by, found_at) VALUES ('w9-unique', NULL, '', 0)",
    );
    expect(await store.economy.claimUnique(ctx, { userId: user, item: 'w9-unique' })).toBe(true);
    expect(await store.economy.claimUnique(ctx, { userId: user, item: 'w9-unique' })).toBe(false);
    await store.economy.releaseUnique(ctx, { userId: user, item: 'w9-unique' });
    expect(await store.economy.claimUnique(ctx, { userId: user, item: 'w9-unique' })).toBe(true);
  });

  it('dig: bank formula/day rollover, claim threshold, finds/state', async () => {
    const store = createPgStore(db);
    const user = await seedUser();
    const day = '2023-11-14';
    expect(await store.economy.digState(ctx, { userId: user })).toBeNull();
    const meter = await store.economy.bankDig(ctx, {
      userId: user, day, dugM: 3, rateMPerS: 0.5,
    });
    expect(meter).toBe(3);
    // claim under threshold fails, at threshold succeeds once
    expect(await store.economy.claimDigFind(ctx, {
      userId: user, day, thresholdM: 10, item: 'shell', rarity: 'common',
    })).toBe(false);
    await store.economy.bankDig({ now: ctx.now + 60_000 }, {
      userId: user, day, dugM: 100, rateMPerS: 100,
    });
    expect(await store.economy.claimDigFind({ now: ctx.now + 60_000 }, {
      userId: user, day, thresholdM: 10, item: 'shell', rarity: 'common',
    })).toBe(true);
    const finds = await store.economy.digFinds(ctx, { userId: user });
    expect(finds.counts).toEqual([{ item: 'shell', count: 1 }]);
    expect(finds.finds[0].item).toBe('shell');
    const st = await store.economy.digState(ctx, { userId: user });
    expect(st?.finds).toBe(1);
    // next day resets finds; banked metres carry over
    const meter2 = await store.economy.bankDig({ now: ctx.now + 86_400_000 }, {
      userId: user, day: '2023-11-15', dugM: 1, rateMPerS: 100,
    });
    expect(meter2).toBeGreaterThan(1);
    expect((await store.economy.digState(ctx, { userId: user }))?.finds).toBe(0);
  });

  it('guide + referrals: probes, step gift/bonus once, claim outcomes, list', async () => {
    const store = createPgStore(db);
    const inviter = await seedUser();
    const invitee = await seedUser();
    const home = randomUUID();
    await db.query(
      "INSERT INTO beach (id, owner_id, code, name, home, created_at) VALUES ($1, $2, 'W9INV1', 'Inviter', true, $3)",
      [home, inviter, ctx.now],
    );
    expect(await store.economy.guideProbe(ctx, { userId: invitee, probe: 'claw' })).toBe(false);
    const claimed = await store.economy.claimReferral(ctx, {
      inviteeId: invitee, inviterId: inviter, code: 'W9INV1',
      bonusBucks: 50, bonusCents: 500, cap: 10, claimWindowMs: 86_400_000,
    });
    expect(claimed).toEqual({ status: 'claimed', rank: 1 });
    expect((await store.economy.claimReferral(ctx, {
      inviteeId: invitee, inviterId: inviter, code: 'W9INV1',
      bonusBucks: 50, bonusCents: 500, cap: 10, claimWindowMs: 86_400_000,
    })).status).toBe('already');
    const old = await seedUser();
    expect((await store.economy.claimReferral(
      { now: ctx.now + 90_000_000 },
      {
        inviteeId: old, inviterId: inviter, code: 'W9INV1',
        bonusBucks: 50, bonusCents: 500, cap: 10, claimWindowMs: 86_400_000,
      },
    )).status).toBe('too-old');
    expect(await store.economy.guideProbe(ctx, { userId: inviter, probe: 'invite' })).toBe(true);
    const list = await store.economy.referrals(ctx, { userId: inviter, homeBeachId: home });
    expect(list.code).toBe('W9INV1');
    expect(list.friends).toHaveLength(1);
    expect(list.friends[0].bucks).toBe(50);
    // guide step: gift once, bonus at threshold once
    const s1 = await store.economy.guideStep(ctx, {
      userId: invitee, step: 'claw', gift: 'shell',
      bonusGift: 'lighthouse', bonusSteps: 1,
    });
    expect(s1).toEqual({ isNew: true, gift: 'shell', bonus: 'lighthouse' });
    const s2 = await store.economy.guideStep(ctx, {
      userId: invitee, step: 'claw', gift: 'shell',
      bonusGift: 'lighthouse', bonusSteps: 1,
    });
    expect(s2).toEqual({ isNew: false, gift: null, bonus: null });
    const done = await store.economy.guideDone(ctx, { userId: invitee });
    expect(done.map((d) => d.step).sort()).toEqual(['bonus', 'claw']);
    // settle is a no-op for a bonus-era referral
    await store.economy.settleReferral(ctx, { inviteeId: invitee, settleSteps: 1 });
  });

  it('submission sessions: issue binds to live session, user read, expiry', async () => {
    const store = createPgStore(db);
    const user = await seedUser();
    await db.query(
      'INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES ($1, $2, $3, $4)',
      [`w9-sess-${user}`, user, ctx.now, ctx.now + 3_600_000],
    );
    expect(await store.catalog.issueSubmissionSession(ctx, {
      tokenHash: `w9-tok-${user}`, sessionHash: `w9-sess-${user}`, ttlMs: 3_600_000,
    })).toBe(true);
    expect(await store.catalog.submissionSessionUser(ctx, {
      tokenHash: `w9-tok-${user}`,
    })).toEqual({ id: user, name: 'Store Tester' });
    expect(await store.catalog.issueSubmissionSession(ctx, {
      tokenHash: `w9-tok2-${user}`, sessionHash: 'no-such-session', ttlMs: 3_600_000,
    })).toBe(false);
    expect(await store.catalog.submissionSessionUser(
      { now: ctx.now + 7_200_000 },
      { tokenHash: `w9-tok-${user}` },
    )).toBeNull();  });
});

describe('BeechStore wave 9b final remainder (Postgres)', () => {
  const blob = (objects: { item: string }[] = []): Uint8Array => {
    const q = new Int16Array(16 * 16);
    const sand = deflateSync(Buffer.from(q.buffer));
    const objs = deflateSync(Buffer.from(JSON.stringify(
      objects.map((o, i) => ({ id: i + 1, kind: 'rock', x: 5, y: 20, angle: 0, size: 0.3, variant: 1, ...o })),
    )));
    const out = new Uint8Array(12 + sand.length + objs.length);
    out.set(Buffer.from('BCH2', 'latin1'), 0);
    const dv = new DataView(out.buffer);
    dv.setUint16(4, 16, true);
    dv.setUint16(6, 16, true);
    dv.setUint32(8, sand.length, true);
    out.set(sand, 12);
    out.set(objs, 12 + sand.length);
    return out;
  };
  async function seedBeach9(owner: string, code: string, extra = ''): Promise<string> {
    const id = randomUUID();
    await db.query(
      `INSERT INTO beach (id, owner_id, code, name, home, created_at ${extra ? ', ' + extra.split('=')[0] : ''})
       VALUES ($1, $2, $3, $4, false, $5 ${extra ? ', ' + extra.split('=')[1] : ''})`,
      [id, owner, code, `Beach ${code}`, ctx.now],
    );
    return id;
  }

  it('lockForWrite composes in transact; missing user is a no-op', async () => {
    const store = createPgStore(db);
    const user = await seedUser();
    const out = await store.transact(async (uow) => {
      await uow.accounts.lockForWrite(ctx, { userId: user });
      await uow.accounts.lockForWrite(ctx, { userId: randomUUID() });
      return uow.money.balance(ctx, { userId: user });
    });
    expect(out.creditCents).toBe(0);
  });

  it('dev age + grant (unique claim, quantity, ownedTotals expiry filter)', async () => {
    const store = createPgStore(db);
    const user = await seedUser();
    const beachId = await seedBeach9(user, 'Z9DV01');
    await db.query('UPDATE beach SET here_until = $2 WHERE id = $1', [beachId, ctx.now]);
    await store.beaches.ageBeachForDev(ctx, { beachId, simulatedUntil: ctx.now - 3_600_000 });
    const row = (await db.query<{ simulated_until: string; here_until: string | null }>(
      'SELECT simulated_until, here_until FROM beach WHERE id = $1', [beachId]))[0];
    expect(Number(row.simulated_until)).toBe(ctx.now - 3_600_000);
    expect(row.here_until).toBeNull();
    expect(await store.economy.devGrantItem(ctx, {
      userId: user, item: 'shell', quantity: 3, unique: false,
    })).toBe('granted');
    const uniqueItem = `w9uniq${user.slice(0, 8)}`;
    expect(await store.economy.devGrantItem(ctx, {
      userId: user, item: uniqueItem, quantity: 5, unique: true,
    })).toBe('granted');
    const other = await seedUser();
    expect(await store.economy.devGrantItem(ctx, {
      userId: other, item: uniqueItem, quantity: 1, unique: true,
    })).toBe('unique-owned');
    // expired lot drops out of ownedTotals
    await db.query(
      "INSERT INTO inventory (user_id, item_id, quantity, source, acquired_at, expires_at) VALUES ($1, 'shell', 7, 'gift', $2, $3)",
      [user, ctx.now, ctx.now - 1],
    );
    const totals = await store.economy.ownedTotals(ctx, { userId: user });
    expect(totals).toContainEqual({ item: 'shell', owned: 3 });
    expect(totals).toContainEqual({ item: uniqueItem, owned: 1 });
  });

  it('away summary aggregates past owner_seen_at; markAwaySeen clears it', async () => {
    const store = createPgStore(db);
    const user = await seedUser();
    const beachId = await seedBeach9(user, 'Z9AW01');
    expect(await store.beaches.awaySummary(ctx, { beachId })).toBeNull();
    const cp = randomUUID();
    await db.query(
      "INSERT INTO checkpoints (id, owner_id, name, kind, source, from_beach, nx, ny, sand, bytes, items, objects, created_at) VALUES ($1, $2, 'Before the tide', 'tide', 'beach', $3, 16, 16, $4, 100, '{}', 0, $5)",
      [cp, user, beachId, blob(), ctx.now],
    );
    await db.query(
      'INSERT INTO beach_events (beach_id, from_at, to_at, tides, sand_moved, lost, brought, checkpoint, created_at) VALUES ($1, $2, $3, 2, 1.5, 1, 3, $4, $5), ($1, $6, $7, 1, 0.5, 2, 0, NULL, $8)',
      [beachId, ctx.now - 10_000, ctx.now - 5_000, cp, ctx.now - 4_000,
        ctx.now - 5_000, ctx.now - 1_000, ctx.now - 500],
    );
    expect(await store.beaches.awaySummary(ctx, { beachId })).toEqual({
      from: ctx.now - 10_000, to: ctx.now - 1_000, highTides: 3,
      lost: 3, broughtIn: 3, checkpoint: cp,
    });
    await store.beaches.markAwaySeen({ now: ctx.now + 1000 }, { beachId });
    expect(await store.beaches.awaySummary(ctx, { beachId })).toBeNull();
  });

  it('neighbor requests: ask/list/has/side/decline, unlink clears link + request', async () => {
    const store = createPgStore(db);
    const me = await seedUser();
    const them = await seedUser();
    const myBeach = await seedBeach9(me, 'Z9NB01');
    const theirBeach = await seedBeach9(them, 'Z9NB02');
    await store.beaches.askNeighbor(ctx, {
      fromBeach: myBeach, toBeach: theirBeach, side: 'right',
      fromOwnerId: me, toOwnerId: them, code: 'Z9NB01',
    });
    expect(await store.beaches.hasNeighborRequest(ctx, {
      fromBeach: myBeach, toBeach: theirBeach, side: 'right',
    })).toBe(true);
    expect(await store.beaches.neighborRequestSide(ctx, {
      fromBeach: myBeach, toBeach: theirBeach,
    })).toBe('right');
    const mine = await store.beaches.neighborRequests(ctx, { beachId: myBeach });
    expect(mine.outgoing.map((r) => [r.id, r.side])).toEqual([[theirBeach, 'right']]);
    const theirs = await store.beaches.neighborRequests(ctx, { beachId: theirBeach });
    expect(theirs.incoming.map((r) => [r.id, r.side])).toEqual([[myBeach, 'right']]);
    // inbox row landed for the recipient
    const inbox = await db.query('SELECT 1 FROM inbox WHERE user_id = $1 AND kind = $2', [them, 'neighbor_request']);
    expect(inbox).toHaveLength(1);
    await store.beaches.declineNeighborRequest(ctx, { fromBeach: myBeach, toBeach: theirBeach });
    expect(await store.beaches.hasNeighborRequest(ctx, {
      fromBeach: myBeach, toBeach: theirBeach, side: 'right',
    })).toBe(false);
    // link, ask again on the other side, unlink removes both rows + request
    expect(await store.beaches.linkNeighbors(ctx, { a: myBeach, side: 'right', b: theirBeach })).toBe('linked');
    await store.beaches.askNeighbor(ctx, {
      fromBeach: myBeach, toBeach: theirBeach, side: 'left',
      fromOwnerId: me, toOwnerId: them, code: 'Z9NB01',
    });
    await store.beaches.unlinkNeighbor(ctx, { beachId: myBeach, side: 'right' });
    expect(await store.beaches.linkedNeighbor(ctx, { beachId: myBeach, side: 'right' })).toBeNull();
    expect(await store.beaches.linkedNeighbor(ctx, { beachId: theirBeach, side: 'left' })).toBeNull();
    // the left request is a different side: still there
    expect(await store.beaches.hasNeighborRequest(ctx, {
      fromBeach: myBeach, toBeach: theirBeach, side: 'left',
    })).toBe(true);
    await store.beaches.unlinkNeighbor(ctx, { beachId: myBeach, side: 'left' });
    expect(await store.beaches.hasNeighborRequest(ctx, {
      fromBeach: myBeach, toBeach: theirBeach, side: 'left',
    })).toBe(false);
  });

  it('rotateCode swaps code, follows neighbor_code only for the home beach, collision throws', async () => {
    const store = createPgStore(db);
    const user = await seedUser();
    // home beach whose id is the user id (the follow condition)
    await db.query(
      "INSERT INTO beach (id, owner_id, code, name, home, created_at) VALUES ($1, $1, 'Z9RC01', 'Home', true, $2)",
      [user, ctx.now],
    );
    await store.beaches.rotateCode(ctx, { beachId: user, userId: user, code: 'Z9RC02' });
    const u = (await db.query<{ neighbor_code: string }>(
      'SELECT neighbor_code FROM users WHERE id = $1', [user]))[0];
    expect(u.neighbor_code).toBe('Z9RC02');
    const other = await seedBeach9(user, 'Z9RC03');
    await store.beaches.rotateCode(ctx, { beachId: other, userId: user, code: 'Z9RC04' });
    const u2 = (await db.query<{ neighbor_code: string }>(
      'SELECT neighbor_code FROM users WHERE id = $1', [user]))[0];
    expect(u2.neighbor_code).toBe('Z9RC02'); // non-home rotation does not follow
    await expect(store.beaches.rotateCode(ctx, { beachId: other, userId: user, code: 'Z9RC02' }))
      .rejects.toThrow();
  });

  it('pier land refusals, land, already, lift', async () => {
    const store = createPgStore(db);
    const user = await seedUser();
    const mid = await seedBeach9(user, 'Z9PR01');
    expect(await store.beaches.landPier(ctx, { beachId: mid, userId: user })).toBe('no-own-neighbors');
    const left = await seedBeach9(user, 'Z9PR02');
    const right = await seedBeach9(user, 'Z9PR03');
    await store.beaches.linkNeighbors(ctx, { a: mid, side: 'left', b: left });
    await store.beaches.linkNeighbors(ctx, { a: mid, side: 'right', b: right });
    expect(await store.beaches.landPier(ctx, { beachId: mid, userId: user })).toBe('no-pier-in-bag');
    await store.economy.devGrantItem(ctx, { userId: user, item: 'pier', quantity: 1, unique: false });
    expect(await store.beaches.landPier(ctx, { beachId: mid, userId: user })).toBe('landed');
    expect(await store.beaches.landPier(ctx, { beachId: mid, userId: user })).toBe('already');
    expect(await store.beaches.liftPier(ctx, { beachId: mid, userId: user })).toBe(true);
    expect(await store.beaches.liftPier(ctx, { beachId: mid, userId: user })).toBe(false);
  });

  it('copySource visibility, writeOnto undo/epoch, copyBeach outcomes', async () => {
    const store = createPgStore(db);
    const owner = await seedUser();
    const copier = await seedUser();
    const src = await seedBeach9(owner, 'Z9CP01');
    await db.query('UPDATE beach SET sand = $2, nx = 16, ny = 16, version = 3, on_shore = true WHERE id = $1',
      [src, blob()]);
    const seen = await store.beaches.copySource(ctx, { code: 'z9cp01', userId: copier });
    expect(seen?.id).toBe(src);
    expect(seen?.version).toBe(3);
    expect(seen?.sand.byteLength).toBe(blob().byteLength);
    await db.query('UPDATE beach SET on_shore = false WHERE id = $1', [src]);
    expect(await store.beaches.copySource(ctx, { code: 'Z9CP01', userId: copier })).toBeNull();
    expect((await store.beaches.copySource(ctx, { code: 'Z9CP01', userId: owner }))?.id).toBe(src);
    await db.query('UPDATE beach SET on_shore = true WHERE id = $1', [src]);
    expect(await store.beaches.copySource(ctx, { code: 'ZZZZZZ', userId: copier })).toBeNull();

    const copy = (over: Record<string, unknown>) => store.transact((uow) =>
      uow.beaches.copyBeach(ctx, {
        userId: copier, fromCode: 'Z9CP01', version: 3, targetId: null,
        mode: 'strict', newBeachId: randomUUID(), newBeachCode: 'Z9CP02',
        checkpointId: randomUUID(), allowanceNow: ctx.now, ...over,
      } as never));
    expect((await copy({ fromCode: 'ZZZZZZ' })).status).toBe('no-source');
    const changed = await copy({ version: 2 });
    expect(changed).toEqual({ status: 'changed', version: 3 });
    const copied = await copy({});
    expect(copied.status).toBe('copied');
    if (copied.status === 'copied') {
      expect(copied.code).toBe('Z9CP02');
      expect(copied.dropped).toBe(0);
      expect(copied.own).toBe(false);
    }
    // first-copy provenance + owner inbox, once
    const copies = await db.query('SELECT 1 FROM beach_copies WHERE source_beach = $1 AND copier = $2', [src, copier]);
    expect(copies).toHaveLength(1);
    const inbox = await db.query("SELECT 1 FROM inbox WHERE user_id = $1 AND kind = 'copied'", [owner]);
    expect(inbox).toHaveLength(1);
    // same beach
    const ownCopy = await store.transact((uow) => uow.beaches.copyBeach(ctx, {
      userId: owner, fromCode: 'Z9CP01', version: 3, targetId: src,
      mode: 'strict', newBeachId: randomUUID(), newBeachCode: 'Z9CP03',
      checkpointId: randomUUID(), allowanceNow: ctx.now,
    }));
    expect(ownCopy.status).toBe('same');

    // short: strict rolls the new beach back; drop-missing copies without it
    await db.query('UPDATE beach SET sand = $2, version = 4 WHERE id = $1',
      [src, blob([{ item: 'lighthouse' }])]);
    const before = await store.beaches.count(ctx, { userId: copier });
    // allowance full (the copied beach): a new-beach copy says room
    expect((await copy({ version: 4, newBeachCode: 'Z9CP04' })).status).toBe('room');
    const copiedId = copied.status === 'copied' ? copied.beach : '';
    const short = await copy({ version: 4, targetId: copiedId });
    expect(short.status).toBe('short');
    // handler throws inside the composition to roll back; simulate it
    await expect(store.transact(async (uow) => {
      const out = await uow.beaches.copyBeach(ctx, {
        userId: copier, fromCode: 'Z9CP01', version: 4, targetId: copiedId,
        mode: 'strict', newBeachId: randomUUID(), newBeachCode: 'Z9CP05',
        checkpointId: randomUUID(), allowanceNow: ctx.now,
      });
      if (out.status === 'short') throw new Error('short');
      return out;
    })).rejects.toThrow('short');
    expect(await store.beaches.count(ctx, { userId: copier })).toBe(before);
    // New-beach strict short: with allowance headroom and no target,
    // copyBeach creates the beach first, then reports short — the
    // handler-style throw must roll the just-created beach back.
    const shortCopier = await seedUser();
    const shortBefore = await store.beaches.count(ctx, { userId: shortCopier });
    let shortOut: { status: string } | undefined;
    await expect(store.transact(async (uow) => {
      const out = await uow.beaches.copyBeach(ctx, {
        userId: shortCopier, fromCode: 'Z9CP01', version: 4, targetId: null,
        mode: 'strict', newBeachId: randomUUID(), newBeachCode: 'Z9CP06',
        checkpointId: randomUUID(), allowanceNow: ctx.now,
      });
      shortOut = out;
      if (out.status === 'short') throw new Error('short');
      return out;
    })).rejects.toThrow('short');
    expect(shortOut?.status).toBe('short');
    expect(await store.beaches.count(ctx, { userId: shortCopier })).toBe(shortBefore);
    const droppedCopy = await copy({ version: 4, mode: 'drop-missing', targetId: copiedId });
    expect(droppedCopy.status).toBe('copied');
    if (droppedCopy.status === 'copied') expect(droppedCopy.dropped).toBe(1);

    // writeOnto direct: undo checkpoint + epoch/version bump
    const target = await seedBeach9(copier, 'Z9CP07');
    await db.query('UPDATE beach SET sand = $2, nx = 16, ny = 16 WHERE id = $1', [target, blob()]);
    const done = await store.transact((uow) => uow.beaches.writeOnto(ctx, {
      targetId: target, checkpointId: randomUUID(), bytes: blob(),
      nx: 16, ny: 16, placed: {}, beforeName: 'Before test',
    }));
    expect(done.undo).not.toBeNull();
    expect(done.version).toBe(1);
    expect(done.epoch).toBe(1);
  });
});
