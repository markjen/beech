// Firestore saga forms (plan §5.1/§5.4, #330) against the in-memory
// fake: merge plan/execute step machine, deleteAccount,
// admin.deleteBeach, beaches.deleteMine, admin.sendSystemMessage.
// The fake enforces reads-before-writes and the 500-write tx cap, so
// batching violations fail here; index/contention proof is staging.
import { describe, expect, it } from 'vitest';
import type { Firestore } from '@google-cloud/firestore';
import { createFirestoreStore } from '../src/store/firestore.js';
import { StoreError } from '../src/store/types.js';
import { FakeFirestore } from './fakeFirestore.js';

const ctx = { now: 1_700_000_000_000 };
type Data = Record<string, unknown>;

function makeStore(fake: FakeFirestore) {
  return createFirestoreStore(fake as unknown as Firestore);
}
function seedUser(fake: FakeFirestore, id: string, over: Data = {}): void {
  fake.docs.set(`users/${id}`, {
    name: id, nameChosen: true, neighborCode: `CODE-${id}`, email: `${id}@example.com`,
    provider: 'test', providerSub: `sub-${id}`, createdAt: ctx.now - 1000,
    created_at: ctx.now - 1000, sessionGeneration: 0,
    creditCents: 0, debtCents: 0, beachCount: 1, inboxSeq: 0,
    unreadInboxCount: 0, petBagNextId: 1, bagTotals: {},
    mergeState: null, deletionState: null,
    ...over,
  });
  fake.docs.set(`neighborCodes/CODE-${id}`, { userId: id, owner: id });
}
function seedBeach(fake: FakeFirestore, id: string, owner: string, over: Data = {}): void {
  fake.docs.set(`beaches/${id}`, {
    name: owner, beach_name: id, owner_id: owner, code: `B-${id}`,
    home: id === owner, on_shore: true, saved: true, publicEligible: true,
    stretchEndEligible: true, neighbors: { left: null, right: null },
    stars: 0, leaderStars: 0, recentStars: 0, velocity: 0, velocityAt: ctx.now,
    rating_count: 0, rating_avg: 0, sections: null, sections_rev: 0,
    pier_attached: false, pier_site: false, items: {}, version: 1,
    created_at: ctx.now - 1000, updated_at: ctx.now - 1000, deletionState: null,
    ...over,
  });
  fake.docs.set(`beachCodes/B-${id}`, { beachId: id, owner: id });
}
function seedLinkCode(fake: FakeFirestore, hash: string, userId: string): void {
  fake.docs.set(`accountLinkCodes/${hash}`, {
    userId, createdAt: ctx.now, expiresAt: ctx.now + 60_000,
  });
}

describe('Firestore merge saga', () => {
  it('planMerge: empty, blocked, over-allowance, self, missing', async () => {
    const fake = new FakeFirestore();
    seedUser(fake, 's');
    seedUser(fake, 'a', { name: 'Absorbed' });
    seedBeach(fake, 's', 's');
    seedBeach(fake, 'a', 'a', { saved: false, publicEligible: false });
    const store = makeStore(fake);
    const empty = await store.accounts.planMerge(ctx, { survivorId: 's', absorbedId: 'a', beachCap: 8 });
    expect(empty.empty).toBe(true);
    expect(empty.blocks).toEqual([]);
    expect(empty.notes.at(-1)).toContain('empty-account link');

    fake.docs.set('purchases/apple_x', { userId: 'a', store: 'apple', transactionId: 'txn-1' });
    fake.docs.set('purchases/apple_y', { userId: 's', store: 'apple', transactionId: 'txn-1' });
    const blocked = await store.accounts.planMerge(ctx, { survivorId: 's', absorbedId: 'a', beachCap: 8 });
    expect(blocked.blocks[0]).toContain('store transaction txn-1');

    seedBeach(fake, 'a2', 'a');
    seedBeach(fake, 'a3', 'a');
    const over = await store.accounts.planMerge(ctx, { survivorId: 's', absorbedId: 'a', beachCap: 2 });
    expect(over.beaches.overAllowance).toBe(true);
    expect(over.notes.some((n) => n.includes("can't make a new beach"))).toBe(true);

    const self = await store.accounts.planMerge(ctx, { survivorId: 's', absorbedId: 's', beachCap: 8 });
    expect(self.blocks).toEqual(['cannot merge an account into itself']);
    await expect(store.accounts.planMerge(ctx, { survivorId: 's', absorbedId: 'ghost', beachCap: 8 }))
      .rejects.toThrow('account not found');
  });

  it('executeMerge: full fold, duplicate answers merged, code spent once', async () => {
    const fake = new FakeFirestore();
    seedUser(fake, 's', { name: 'Survivor', creditCents: 100, debtCents: 10, beachCount: 2, inboxSeq: 5, unreadInboxCount: 1 });
    seedUser(fake, 'a', { name: 'Absorbed', creditCents: 250, debtCents: 5, beachCount: 2, inboxSeq: 9, unreadInboxCount: 2 });
    seedBeach(fake, 's', 's');
    seedBeach(fake, 'b1', 's', { neighbors: { left: null, right: 'b2' } });
    seedBeach(fake, 'a', 'a', { code: 'ABSORB' });
    fake.docs.set('beachCodes/ABSORB', { beachId: 'a', owner: 'a' });
    seedBeach(fake, 'b2', 'a', { neighbors: { left: 'b1', right: 't1' } });
    seedUser(fake, 't');
    seedBeach(fake, 't1', 't', { neighbors: { left: 'b2', right: null }, stars: 2, leaderStars: 2 });
    fake.docs.set('beaches/b1/neighbors/right', { beachId: 'b1', neighborBeachId: 'b2', side: 'right' });
    fake.docs.set('beaches/b2/neighbors/left', { beachId: 'b2', neighborBeachId: 'b1', side: 'left' });
    fake.docs.set('neighborSlots/b2_right', { owner: 'b1' });
    fake.docs.set('neighborSlots/b1_left', { owner: 'b2' });
    // Inventory: one fold, one move.
    fake.docs.set('users/s/inventory/lot1', { itemId: 'shell', quantity: 3, source: 'gift', expiresAt: null, purchaseId: null, unitCents: null, royaltyRef: null, userId: 's' });
    fake.docs.set('users/a/inventory/lot2', { itemId: 'shell', quantity: 4, source: 'gift', expiresAt: null, purchaseId: null, unitCents: null, royaltyRef: null, userId: 'a' });
    fake.docs.set('users/a/inventory/lot3', { itemId: 'rock', quantity: 1, source: 'dig', expiresAt: null, purchaseId: null, unitCents: null, royaltyRef: null, userId: 'a' });
    fake.docs.set('tradeIns/ti1', { userId: 'a', inventoryId: 'lot2', purchaseId: null });
    // Favorites: dedupe on t1, move b2, discard survivor home.
    for (const [user, beach] of [['s', 't1'], ['a', 't1'], ['a', 'b2'], ['a', 's']] as const) {
      fake.docs.set(`users/${user}/favorites/${beach}`, { createdAt: ctx.now, userId: user, beachId: beach });
      fake.docs.set(`users/${user}/starFirst/${beach}`, { at: ctx.now, active: true, velocityCounted: true, userId: user, beachId: beach });
    }
    fake.docs.set('beaches/s', { ...fake.docs.get('beaches/s'), stars: 1, leaderStars: 1, recentStars: 1, velocity: 1 });
    // Ratings: survivor wins on t1, absorbed moves on b1.
    fake.docs.set('beaches/t1/ratings/s', { raterId: 's', beachId: 't1', shells: 5 });
    fake.docs.set('beaches/t1/ratings/a', { raterId: 'a', beachId: 't1', shells: 1 });
    fake.docs.set('beaches/b1/ratings/a', { raterId: 'a', beachId: 'b1', shells: 4 });
    // Referrals: absorbed inviter row re-ranks after survivor's.
    fake.docs.set('referrals/friend1', { inviteeId: 'friend1', inviterId: 's', rewardRank: 1 });
    fake.docs.set('referralRanks/s_1', { owner: 'friend1' });
    fake.docs.set('referrals/friend2', { inviteeId: 'friend2', inviterId: 'a', rewardRank: 1 });
    fake.docs.set('referralRanks/a_1', { owner: 'friend2' });
    // Inbox: fold + move.
    fake.docs.set('users/s/inbox/fold_star_t1_2023-11-14', { seq: 5, kind: 'star', actorId: 't', beachId: 't1', day: '2023-11-14', count: 2, payload: {}, createdAt: ctx.now, readAt: null, pushedAt: null });
    fake.docs.set('users/a/inbox/fold_star_t1_2023-11-14', { seq: 8, kind: 'star', actorId: 't', beachId: 't1', day: '2023-11-14', count: 3, payload: {}, createdAt: ctx.now, readAt: null, pushedAt: null });
    fake.docs.set('users/a/inbox/seq_000000000009', { seq: 9, kind: 'gift', actorId: 't', beachId: null, day: null, count: 1, payload: {}, createdAt: ctx.now, readAt: null, pushedAt: null });
    // Identity, session, promo, unique, pet bag.
    fake.docs.set('identities/test_hasha', { provider: 'test', sub: 'sub-a', userId: 'a', createdAt: ctx.now, appleRefreshToken: null, appleClientId: null });
    fake.docs.set('sessions/tok-a', { userId: 'a', createdAt: ctx.now, expiresAt: ctx.now + 1000, sessionGeneration: 0 });
    fake.docs.set('promoCodes/WELCOME', { code: 'WELCOME', uses: 7, createdBy: 't', createdAt: ctx.now });
    fake.docs.set('promoUses/use1', { code: 'WELCOME', userId: 'a', createdAt: ctx.now });
    fake.docs.set('promoUseClaims/WELCOME_a', { owner: 'use1' });
    fake.docs.set('uniqueItems/pearl', { ownerId: 'a', foundBy: 'a', foundAt: ctx.now });
    fake.docs.set('users/a/petBag/3', { legacyId: 3, species: 'crab', name: null, variant: null, appearance: null, source: 'wild', fedCount: 1, hungerMs: 0, createdAt: ctx.now });
    seedLinkCode(fake, 'codehash', 's');

    const store = makeStore(fake);
    const needs = await store.accounts.executeMerge(ctx, {
      survivorId: 's', absorbedId: 'a', beachCap: 8, linkCodeHash: 'codehash', confirmed: false,
    });
    expect(needs.status).toBe('needs-confirm');
    expect(fake.docs.has('accountLinkCodes/codehash')).toBe(true);
    expect(fake.docs.has('accountMerges/codehash')).toBe(false);

    const merged = await store.accounts.executeMerge(ctx, {
      survivorId: 's', absorbedId: 'a', beachCap: 8, linkCodeHash: 'codehash', confirmed: true,
    });
    expect(merged.status).toBe('merged');
    expect(fake.docs.has('users/a')).toBe(false);
    expect(fake.docs.has('accountLinkCodes/codehash')).toBe(false);
    const survivor = fake.docs.get('users/s')!;
    expect(survivor.creditCents).toBe(350);
    expect(survivor.debtCents).toBe(15);
    expect(survivor.mergeState).toBeNull();
    expect(survivor.beachCount).toBe(4);
    expect(survivor.inboxSeq).toBe(9);
    expect([...fake.docs.keys()].some((p) => p.includes('creditLedger/merge:codehash:credit'))).toBe(true);
    // Home beach re-identified, code sentinel follows.
    const sentinel = fake.docs.get('beachCodes/ABSORB')!;
    const newHomeId = String(sentinel.owner);
    expect(newHomeId).not.toBe('a');
    expect(fake.docs.get(`beaches/${newHomeId}`)?.owner_id).toBe('s');
    expect(fake.docs.get(`beaches/${newHomeId}`)?.home).toBe(false);
    expect(fake.docs.has('beaches/a')).toBe(false);
    expect((await store.beaches.byCode(ctx, { code: 'ABSORB' }))?.id).toBe(newHomeId);
    // Neighbor link between the accounts retired, third-party stays.
    expect((fake.docs.get('beaches/b1')?.neighbors as Data).right).toBeNull();
    expect((fake.docs.get('beaches/b2')?.neighbors as Data).left).toBeNull();
    expect((fake.docs.get('beaches/b2')?.neighbors as Data).right).toBe('t1');
    expect(fake.docs.get('beaches/b2')?.owner_id).toBe('s');
    // Inventory folded + moved, trade-in repointed.
    expect(fake.docs.get('users/s/inventory/lot1')?.quantity).toBe(7);
    expect(fake.docs.has('users/s/inventory/lot3')).toBe(true);
    expect(fake.docs.get('tradeIns/ti1')?.inventoryId).toBe('lot1');
    expect(fake.docs.get('tradeIns/ti1')?.userId).toBe('s');
    // Favorites deduped/moved/discarded, counters adjusted.
    expect(fake.docs.has('users/s/favorites/t1')).toBe(true);
    expect(fake.docs.has('users/s/favorites/b2')).toBe(true);
    expect(fake.docs.has('users/s/favorites/s')).toBe(false);
    expect(fake.docs.get('beaches/t1')?.stars).toBe(1);
    expect(fake.docs.get('beaches/s')?.stars).toBe(0);
    // Ratings, referrals, inbox.
    expect(fake.docs.get('beaches/t1/ratings/s')?.shells).toBe(5);
    expect(fake.docs.has('beaches/t1/ratings/a')).toBe(false);
    expect(fake.docs.get('beaches/b1/ratings/s')?.shells).toBe(4);
    expect(fake.docs.get('referrals/friend2')?.inviterId).toBe('s');
    expect(fake.docs.get('referrals/friend2')?.rewardRank).toBe(2);
    expect(fake.docs.get('referralRanks/s_2')?.owner).toBe('friend2');
    expect(fake.docs.get('users/s/inbox/fold_star_t1_2023-11-14')?.count).toBe(5);
    expect(fake.docs.has('users/s/inbox/seq_000000000009')).toBe(true);
    // Identity alias, session gone, promo/unique/pet moved.
    expect(fake.docs.get('identities/test_hasha')?.userId).toBe('s');
    expect(fake.docs.has('sessions/tok-a')).toBe(false);
    expect(fake.docs.get('promoUses/use1')?.userId).toBe('s');
    expect(fake.docs.get('promoCodes/WELCOME')?.uses).toBe(7);
    expect(fake.docs.get('uniqueItems/pearl')?.ownerId).toBe('s');
    expect(fake.docs.has('users/s/petBag/3')).toBe(true);
    expect(fake.docs.get('accountMerges/codehash')?.state).toBe('done');

    const duplicate = await store.accounts.executeMerge(ctx, {
      survivorId: 's', absorbedId: 'a', beachCap: 8, linkCodeHash: 'codehash', confirmed: true,
    });
    expect(duplicate.status).toBe('merged');
    expect(fake.docs.get('users/s')?.creditCents).toBe(350);
  });

  it('executeMerge: blocked/code-gone/frozen write nothing; ambient retryable', async () => {
    const fake = new FakeFirestore();
    seedUser(fake, 's');
    seedUser(fake, 'a');
    seedBeach(fake, 's', 's');
    seedBeach(fake, 'a', 'a', { saved: false });
    seedLinkCode(fake, 'hash1', 's');
    const store = makeStore(fake);
    const before = new Map(fake.docs);
    const gone = await store.accounts.executeMerge(ctx, {
      survivorId: 's', absorbedId: 'a', beachCap: 8, linkCodeHash: 'nope', confirmed: true,
    });
    expect(gone.status).toBe('code-gone');
    expect(fake.docs).toEqual(before);

    fake.docs.set('users/a', { ...fake.docs.get('users/a'), mergeState: 'frozen' });
    const frozen = await store.accounts.executeMerge(ctx, {
      survivorId: 's', absorbedId: 'a', beachCap: 8, linkCodeHash: 'hash1', confirmed: true,
    });
    expect(frozen.status).toBe('in-progress');
    expect(fake.docs.has('accountLinkCodes/hash1')).toBe(true);

    await expect(store.transact(async (tx) => tx.accounts.executeMerge(ctx, {
      survivorId: 's', absorbedId: 'a', beachCap: 8, linkCodeHash: 'hash1', confirmed: true,
    }))).rejects.toBeInstanceOf(StoreError);
  });

  it('executeMerge: resume from a committed freeze finishes the steps', async () => {
    const fake = new FakeFirestore();
    seedUser(fake, 's', { creditCents: 10 });
    seedUser(fake, 'a', { creditCents: 40 });
    seedBeach(fake, 's', 's');
    seedBeach(fake, 'a', 'a');
    seedLinkCode(fake, 'hash2', 's');
    const store = makeStore(fake);
    // First run to completion captures the stored internal detail;
    // replay it as a frozen job over a fresh copy of the seed.
    const done = await store.accounts.executeMerge(ctx, {
      survivorId: 's', absorbedId: 'a', beachCap: 8, linkCodeHash: 'hash2', confirmed: true,
    });
    expect(done.status).toBe('merged');
    const detail = fake.docs.get('accountMerges/hash2')?.detail;

    const fake2 = new FakeFirestore();
    seedUser(fake2, 's', { creditCents: 10, mergeState: 'frozen' });
    seedUser(fake2, 'a', { creditCents: 40, mergeState: 'frozen', sessionGeneration: 1 });
    seedBeach(fake2, 's', 's');
    seedBeach(fake2, 'a', 'a');
    fake2.docs.set('accountMerges/hash2', {
      id: 'hash2', survivorId: 's', absorbedId: 'a', state: 'frozen',
      step: 'frozen', detail, createdAt: ctx.now, updatedAt: ctx.now, completedAt: null,
    });
    const resumed = await makeStore(fake2).accounts.executeMerge(ctx, {
      survivorId: 's', absorbedId: 'a', beachCap: 8, linkCodeHash: 'hash2', confirmed: true,
    });
    expect(resumed.status).toBe('merged');
    expect(fake2.docs.get('users/s')?.creditCents).toBe(50);
    expect(fake2.docs.has('users/a')).toBe(false);
  });
});

describe('Firestore deletion sagas', () => {
  it('deleteAccount: tombstone cascade, counters, duplicate, ghost, frozen', async () => {
    const fake = new FakeFirestore();
    seedUser(fake, 'u', { beachCount: 2 });
    seedUser(fake, 't');
    seedBeach(fake, 'u', 'u');
    seedBeach(fake, 'b2', 'u', { neighbors: { left: null, right: 't1' } });
    seedBeach(fake, 't1', 't', { neighbors: { left: 'b2', right: null }, stars: 1, leaderStars: 1, recentStars: 1, velocity: 1, rating_count: 1, rating_avg: 4 });
    fake.docs.set('users/u/favorites/t1', { createdAt: ctx.now, userId: 'u', beachId: 't1' });
    fake.docs.set('users/u/starFirst/t1', { at: ctx.now, active: true, velocityCounted: true, userId: 'u', beachId: 't1' });
    fake.docs.set('beaches/t1/ratings/u', { raterId: 'u', beachId: 't1', shells: 4 });
    fake.docs.set('items/rock', { voteCount: 1 });
    fake.docs.set('items/rock/votes/u', { createdAt: ctx.now, userId: 'u', itemId: 'rock' });
    fake.docs.set('uniqueItems/pearl', { ownerId: 'u', foundBy: 'u', foundAt: ctx.now });
    fake.docs.set('promoCodes/WELCOME', { code: 'WELCOME', uses: 3, createdBy: 'u', createdAt: ctx.now });
    fake.docs.set('promoUses/use1', { code: 'WELCOME', userId: 'u', createdAt: ctx.now });
    fake.docs.set('promoUseClaims/WELCOME_u', { owner: 'use1' });
    fake.docs.set('identities/test_u', { provider: 'test', sub: 'sub-u', userId: 'u', createdAt: ctx.now });
    fake.docs.set('sessions/tok-u', { userId: 'u', createdAt: ctx.now, expiresAt: ctx.now + 1000, sessionGeneration: 0 });
    fake.docs.set('notes/n1', { fromId: 'u', toId: 't', beachId: 'b2', body: 'hi', hiddenAt: null, legacyId: 11, createdAt: ctx.now });
    fake.docs.set('users/t/inbox/seq_1', { seq: 1, kind: 'visit', actorId: 'u', beachId: null, day: null, count: 1, payload: {}, createdAt: ctx.now, readAt: null, pushedAt: null });
    const store = makeStore(fake);
    const outcome = await store.accounts.deleteAccount(ctx, { userId: 'u' });
    expect(outcome).toEqual({ result: { deleted: true }, effects: [] });
    expect(fake.docs.has('users/u')).toBe(false);
    expect(fake.docs.has('beaches/u')).toBe(false);
    expect(fake.docs.has('beaches/b2')).toBe(false);
    expect((fake.docs.get('beaches/t1')?.neighbors as Data).left).toBeNull();
    expect(fake.docs.get('beaches/t1')?.stars).toBe(0);
    expect(fake.docs.get('beaches/t1')?.rating_count).toBe(0);
    expect(fake.docs.get('items/rock')?.voteCount).toBe(0);
    expect(fake.docs.get('uniqueItems/pearl')?.ownerId).toBeNull();
    expect(fake.docs.get('promoCodes/WELCOME')?.uses).toBe(3);
    expect(fake.docs.get('promoCodes/WELCOME')?.createdBy).toBeNull();
    expect(fake.docs.has('promoUses/use1')).toBe(false);
    expect(fake.docs.has('identities/test_u')).toBe(false);
    expect(fake.docs.has('sessions/tok-u')).toBe(false);
    expect(fake.docs.get('notes/n1')?.fromId).toBeNull();
    expect(fake.docs.get('notes/n1')?.beachId).toBeNull();
    expect(fake.docs.get('users/t/inbox/seq_1')?.actorId).toBeNull();
    expect(fake.docs.get('deletionJobs/user_u')?.state).toBe('done');
    expect(await store.accounts.deleteAccount(ctx, { userId: 'u' }))
      .toEqual({ result: { deleted: true }, effects: [] });
    expect(await store.accounts.deleteAccount(ctx, { userId: 'ghost' }))
      .toEqual({ result: { deleted: false }, effects: [] });

    seedUser(fake, 'frozen', { mergeState: 'frozen' });
    expect(await store.accounts.deleteAccount(ctx, { userId: 'frozen' })).toBe('in-progress');
    expect(fake.docs.has('users/frozen')).toBe(true);
  });

  it('deleteAccount: >499-write cascade drains in bounded batches', async () => {
    const fake = new FakeFirestore();
    seedUser(fake, 'u');
    seedBeach(fake, 'u', 'u');
    for (let i = 0; i < 600; i++) {
      fake.docs.set(`notes/n${i}`, {
        fromId: 't', toId: 'u', beachId: null, body: 'x', hiddenAt: null,
        legacyId: i + 1, createdAt: ctx.now,
      });
    }
    const store = makeStore(fake);
    const outcome = await store.accounts.deleteAccount(ctx, { userId: 'u' });
    expect(outcome).toEqual({ result: { deleted: true }, effects: [] });
    expect([...fake.docs.keys()].filter((p) => p.startsWith('notes/'))).toEqual([]);
    expect(fake.txCount).toBeGreaterThan(2);
  });

  it('admin.deleteBeach: home/not-found/duplicate/home-flip restore', async () => {
    const fake = new FakeFirestore();
    seedUser(fake, 'u', { beachCount: 2 });
    seedBeach(fake, 'u', 'u');
    seedBeach(fake, 'b2', 'u');
    const store = makeStore(fake);
    expect(await store.admin.deleteBeach(ctx, { beachId: 'u' })).toBe('home');
    expect(fake.docs.has('deletionJobs/beach_u')).toBe(false);
    expect(await store.admin.deleteBeach(ctx, { beachId: 'ghost' })).toBe('not-found');
    expect(await store.admin.deleteBeach(ctx, { beachId: 'b2' })).toBe('deleted');
    expect(fake.docs.has('beaches/b2')).toBe(false);
    expect(fake.docs.get('users/u')?.beachCount).toBe(1);
    expect(await store.admin.deleteBeach(ctx, { beachId: 'b2' })).toBe('deleted');

    // Home flip after tombstone: restore, never 'deleted'.
    seedBeach(fake, 'b3', 'u', { home: true, on_shore: false, publicEligible: false, deletionState: 'tombstoned' });
    fake.docs.set('deletionJobs/beach_b3', {
      id: 'beach:b3', kind: 'beach', targetId: 'b3', state: 'tombstoned', step: 'tombstoned',
      detail: { wasOnShore: true, attempt: 'x', mode: 'admin', stowUserId: null, code: 'B-b3', ownerId: 'u' },
      batches: 0, createdAt: ctx.now, updatedAt: ctx.now, completedAt: null,
    });
    expect(await store.admin.deleteBeach(ctx, { beachId: 'b3' })).toBe('home');
    expect(fake.docs.get('beaches/b3')?.on_shore).toBe(true);
    expect(fake.docs.get('beaches/b3')?.deletionState).toBeNull();
    expect(fake.docs.get('deletionJobs/beach_b3')?.state).toBe('failed-retryable');
  });

  it('beaches.deleteMine: pet stowed once, home/missing answer home', async () => {
    const fake = new FakeFirestore();
    seedUser(fake, 'u', { beachCount: 2, petBagNextId: 5 });
    seedBeach(fake, 'u', 'u');
    seedBeach(fake, 'b2', 'u');
    fake.docs.set('beaches/b2/pet/current', {
      species: 'crab', name: 'Pinchy', variant: null, appearance: null,
      source: 'wild', lastFedAt: ctx.now - 5000, lastFedBy: 'u', fedCount: 2,
      createdAt: ctx.now, homeX: null, homeZ: null,
    });
    fake.docs.set('beaches/b2/snack/current', {
      userId: 'u', inventoryLotId: 'lot1', tossedAt: ctx.now,
      wildSpecies: null, petPrevFedAt: ctx.now - 9000,
    });
    const store = makeStore(fake);
    expect(await store.beaches.deleteMine(ctx, { userId: 'u', beachId: 'u' })).toBe('home');
    expect(await store.beaches.deleteMine(ctx, { userId: 'u', beachId: 'ghost' })).toBe('home');
    expect(await store.beaches.deleteMine(ctx, { userId: 'u', beachId: 'b2' })).toBe('deleted');
    expect(fake.docs.has('beaches/b2')).toBe(false);
    const bag = fake.docs.get('users/u/petBag/5');
    expect(bag?.species).toBe('crab');
    expect(bag?.hungerMs).toBe(5000);
    expect(fake.docs.get('users/u')?.petBagNextId).toBe(6);
    // Duplicate after success: PG parity 'home', no second stow.
    expect(await store.beaches.deleteMine(ctx, { userId: 'u', beachId: 'b2' })).toBe('home');
    expect([...fake.docs.keys()].filter((p) => p.startsWith('users/u/petBag/'))).toEqual(['users/u/petBag/5']);
  });
});

describe('Firestore system-message fan-out', () => {
  it('acceptance, batched drain, already/day-taken, late user excluded', async () => {
    const fake = new FakeFirestore();
    for (let i = 0; i < 501; i++) {
      seedUser(fake, `u${String(i).padStart(4, '0')}`);
    }
    seedUser(fake, 'late', { createdAt: ctx.now + 1000, created_at: ctx.now + 1000 });
    const store = makeStore(fake);
    const sent = await store.admin.sendSystemMessage(ctx, {
      day: '2023-11-14', requestId: 'req-1', text: 'hello shore', actor: 'admin',
    });
    expect(sent).toMatchObject({ status: 'sent', day: '2023-11-14', recipients: 501, text: 'hello shore' });
    if (typeof sent === 'object') expect(sent.id).toBe(1);
    expect(fake.docs.get('users/u0000/inbox/system_2023-11-14')).toMatchObject({
      kind: 'system', actorId: null, beachId: null, day: null, count: 1,
      payload: { text: 'hello shore', message: 1 }, readAt: null, pushedAt: null,
    });
    expect(fake.docs.get('users/u0500')?.unreadInboxCount).toBe(1);
    expect(fake.docs.has('users/late/inbox/system_2023-11-14')).toBe(false);
    expect(fake.docs.get('systemMessages/2023-11-14')?.state).toBe('done');
    expect(await store.admin.sendSystemMessage(ctx, {
      day: '2023-11-14', requestId: 'req-1', text: 'again', actor: 'admin',
    })).toBe('already');
    expect(await store.admin.sendSystemMessage(ctx, {
      day: '2023-11-14', requestId: 'req-2', text: 'other', actor: 'admin',
    })).toBe('day-taken');
    // The day-taken requestId stays usable the next day.
    const nextDay = await store.admin.sendSystemMessage(
      { now: ctx.now + 86_400_000 },
      { day: '2023-11-15', requestId: 'req-2', text: 'next', actor: 'admin' },
    );
    expect(nextDay).toMatchObject({ status: 'sent', recipients: 502 });
    if (typeof nextDay === 'object') expect(nextDay.id).toBe(2);
  });

  it('resume from draining state uses stored text and never double-counts', async () => {
    const fake = new FakeFirestore();
    seedUser(fake, 'a1', { inboxSeq: 3, unreadInboxCount: 1 });
    seedUser(fake, 'a2');
    seedUser(fake, 'a3');
    fake.docs.set('systemMessages/2023-11-14', {
      id: 9, legacyId: 9, day: '2023-11-14', requestId: 'req-9', text: 'stored',
      createdBy: 'admin', createdAt: ctx.now - 1000, state: 'draining',
      cursorUserId: 'a1', recipients: 1,
    });
    fake.docs.set('systemMessageRequests/req-9', { owner: '2023-11-14' });
    fake.docs.set('users/a1/inbox/system_2023-11-14', {
      seq: 3, kind: 'system', actorId: null, beachId: null, day: null, count: 1,
      payload: { text: 'stored', message: 9 }, createdAt: ctx.now - 1000,
      readAt: null, pushedAt: null,
    });
    const store = makeStore(fake);
    const sent = await store.admin.sendSystemMessage(ctx, {
      day: '2023-11-15', requestId: 'req-9', text: 'retry text', actor: 'admin',
    });
    expect(sent).toMatchObject({ status: 'sent', id: 9, day: '2023-11-14', recipients: 3, text: 'stored' });
    expect(fake.docs.get('users/a1')?.unreadInboxCount).toBe(1);
    expect(fake.docs.get('users/a2')?.unreadInboxCount).toBe(1);
    expect(fake.docs.get('systemMessages/2023-11-14')?.state).toBe('done');
  });
});
