// Firestore BeechStore exemplar tests (Stage 1, #330) against a minimal
// in-memory fake of the Firestore surface firestore.ts uses. The fake
// models the semantics the exemplars rely on — point reads, buffered
// transaction writes applied atomically at commit, discard on throw, and
// (opt-in) callback re-run — so CI needs no emulator or credentials.
// Real-Firestore behavior (contention, indexes, limits) is proven by
// scripts/firestore-stage1-proof.mjs against the disposable staging
// database, deliberately not in CI.
import { describe, expect, it } from 'vitest';
import type { Firestore } from '@google-cloud/firestore';
import { createFirestoreStore, openFirestoreFromEnv } from '../src/store/firestore.js';
import { FIRESTORE_NOT_IMPLEMENTED_COMMANDS, NOT_IMPLEMENTED_COMMANDS } from '../src/store/stubs.js';
import { NotImplementedError, StoreError } from '../src/store/types.js';

type Data = Record<string, unknown>;

class FakeDocRef {
  constructor(
    private db: FakeFirestore,
    readonly path: string,
  ) {}
  get id(): string {
    return this.path.split('/').pop()!;
  }
  collection(name: string): FakeCollectionRef {
    return new FakeCollectionRef(this.db, `${this.path}/${name}`);
  }
  async get() {
    return this.db.snapshot(this.path);
  }
  async set(data: Data) {
    this.db.docs.set(this.path, { ...data });
  }
}

class FakeQuery {
  constructor(
    protected db: FakeFirestore,
    protected path: string,
    private field?: string,
    private dir: 'asc' | 'desc' = 'asc',
    private max?: number,
    private cursorId?: string,
  ) {}
  orderBy(field: string, dir: 'asc' | 'desc' = 'asc') {
    return new FakeQuery(this.db, this.path, field, dir, this.max, this.cursorId);
  }
  limit(n: number) {
    return new FakeQuery(this.db, this.path, this.field, this.dir, n, this.cursorId);
  }
  startAfter(doc: { id: string }) {
    return new FakeQuery(this.db, this.path, this.field, this.dir, this.max, doc.id);
  }
  async get() {
    const prefix = `${this.path}/`;
    let docs = [...this.db.docs.entries()]
      .filter(([p]) => p.startsWith(prefix) && !p.slice(prefix.length).includes('/'))
      .map(([p]) => this.db.snapshot(p));
    if (this.field) {
      const f = this.field;
      // Fake-only divergence: a doc missing the orderBy field sorts as 0
      // here, while real Firestore orderBy excludes such docs entirely.
      // Don't write a test that relies on missing-field docs appearing.
      docs.sort((x, y) => {
        const d = Number(x.data()?.[f] ?? 0) - Number(y.data()?.[f] ?? 0);
        return this.dir === 'desc' ? -d : d;
      });
    }
    if (this.cursorId !== undefined) {
      const at = docs.findIndex((d) => d.id === this.cursorId);
      docs = at >= 0 ? docs.slice(at + 1) : [];
    }
    if (this.max !== undefined) docs = docs.slice(0, this.max);
    return { docs };
  }
}

class FakeCollectionRef extends FakeQuery {
  doc(id: string): FakeDocRef {
    return new FakeDocRef(this.db, `${this.path}/${id}`);
  }
}

class FakeTx {
  writes = new Map<string, Data>();
  deletes = new Set<string>();
  constructor(private db: FakeFirestore) {}
  async get(ref: FakeDocRef | FakeQuery) {
    return ref instanceof FakeQuery ? ref.get() : this.db.snapshot(ref.path);
  }
  delete(ref: FakeDocRef) {
    this.writes.delete(ref.path);
    this.deletes.add(ref.path);
  }
  async getAll(...refs: FakeDocRef[]) {
    return refs.map((r) => this.db.snapshot(r.path));
  }
  set(ref: FakeDocRef, data: Data) {
    this.writes.set(ref.path, { ...data });
  }
  update(ref: FakeDocRef, data: Data) {
    const cur = this.writes.get(ref.path) ?? this.db.docs.get(ref.path);
    if (!cur) throw new Error(`update on missing doc ${ref.path}`);
    this.writes.set(ref.path, { ...cur, ...data });
  }
}

class FakeFirestore {
  docs = new Map<string, Data>();
  /** When true, runTransaction runs the callback twice, discarding the
      first attempt's writes — Firestore contention retry simulation. */
  rerunOnce = false;
  /** When true, the next runTransaction throws Firestore ABORTED (code 10). */
  abortNext = false;
  txCount = 0;
  collection(name: string): FakeCollectionRef {
    return new FakeCollectionRef(this, name);
  }
  async getAll(...refs: FakeDocRef[]) {
    return refs.map((r) => this.snapshot(r.path));
  }
  snapshot(path: string) {
    const data = this.docs.get(path);
    return {
      id: path.split('/').pop()!,
      exists: data !== undefined,
      data: () => (data ? { ...data } : undefined),
    };
  }
  async runTransaction<T>(fn: (tx: FakeTx) => Promise<T>, _opts?: { readOnly?: boolean }): Promise<T> {
    this.txCount++;
    if (this.abortNext) {
      this.abortNext = false;
      throw Object.assign(new Error('ABORTED: cross-transaction contention'), { code: 10 });
    }
    if (this.rerunOnce) {
      this.rerunOnce = false;
      await fn(new FakeTx(this)); // discarded attempt
    }
    const tx = new FakeTx(this);
    const result = await fn(tx);
    for (const path of tx.deletes) this.docs.delete(path);
    for (const [path, data] of tx.writes) this.docs.set(path, data);
    return result;
  }
  async terminate() {}
}

const ctx = { now: 1_700_000_000_000 };

function seeded() {
  const fake = new FakeFirestore();
  fake.docs.set('users/u1', { creditCents: 0, debtCents: 300 });
  fake.docs.set('beachCodes/K7F2QX', { beachId: 'b1' });
  fake.docs.set('beaches/b1', {
    name: 'Store Tester',
    beach_name: 'Exemplar',
    owner_id: 'u1',
    code: 'K7F2QX',
    created_at: String(ctx.now),
    location: null,
    updated_at: null,
    version: 3,
    on_shore: true,
    saved: true,
    pier: false,
    sections: null,
    rating_count: 2,
    rating_avg: 4.5,
  });
  return { fake, store: createFirestoreStore(fake as unknown as Firestore) };
}

describe('Firestore BeechStore exemplars', () => {
  it('beaches.byCode resolves the sentinel, normalizes, misses cleanly', async () => {
    const { fake, store } = seeded();
    const row = await store.beaches.byCode(ctx, { code: 'k7f 2qx' });
    expect(row).toMatchObject({ id: 'b1', code: 'K7F2QX', owner_id: 'u1', beach_name: 'Exemplar', version: 3 });
    expect(await store.beaches.byCode(ctx, { code: 'short' })).toBeNull();
    expect(await store.beaches.byCode(ctx, { code: 'ZZZZZZ' })).toBeNull();
    fake.docs.set('beachCodes/DANGLE', { beachId: 'gone' });
    expect(await store.beaches.byCode(ctx, { code: 'DANGLE' })).toBeNull();
  });

  it('money.credit pays debt first, logs delta, receipt makes replay idempotent', async () => {
    const { fake, store } = seeded();
    const c = { ...ctx, requestId: 'req-1' };
    expect(await store.money.balance(ctx, { userId: 'u1' })).toEqual({ creditCents: 0, debtCents: 300 });
    expect(await store.money.credit(c, { userId: 'u1', cents: 500, kind: 'pack', ref: 'r1' })).toBe(200);
    expect(await store.money.balance(ctx, { userId: 'u1' })).toEqual({ creditCents: 200, debtCents: 0 });
    // Replay: same requestId + payload returns stored delta, no re-apply.
    expect(await store.money.credit(c, { userId: 'u1', cents: 500, kind: 'pack', ref: 'r1' })).toBe(200);
    expect(await store.money.balance(ctx, { userId: 'u1' })).toEqual({ creditCents: 200, debtCents: 0 });
    const ledger = [...fake.docs.keys()].filter((p) => p.startsWith('users/u1/creditLedger/'));
    expect(ledger).toHaveLength(1);
    expect(fake.docs.get(ledger[0])).toMatchObject({ kind: 'pack', amountCents: 200, ref: 'r1' });
    // Same requestId, different payload: conflict, never silent re-apply.
    await expect(store.money.credit(c, { userId: 'u1', cents: 600, kind: 'pack', ref: 'r1' })).rejects.toBeInstanceOf(
      StoreError,
    );
    // Non-positive is a no-op, same as Postgres.
    expect(await store.money.credit(ctx, { userId: 'u1', cents: 0, kind: 'pack', ref: 'r2' })).toBe(0);
  });

  it('missing user: balance 0/0, credit 0, no receipt suppresses a later credit', async () => {
    const { fake, store } = seeded();
    const c = { ...ctx, requestId: 'req-ghost' };
    expect(await store.money.balance(ctx, { userId: 'ghost' })).toEqual({ creditCents: 0, debtCents: 0 });
    expect(await store.money.credit(c, { userId: 'ghost', cents: 500, kind: 'pack', ref: 'g' })).toBe(0);
    expect([...fake.docs.keys()].filter((p) => p.startsWith('users/ghost'))).toHaveLength(0);
    fake.docs.set('users/ghost', { creditCents: 0, debtCents: 0 });
    expect(await store.money.credit(c, { userId: 'ghost', cents: 500, kind: 'pack', ref: 'g' })).toBe(500);
  });

  it('transact composes exemplars, rolls back on throw, survives callback re-run', async () => {
    const { fake, store } = seeded();
    fake.rerunOnce = true; // contention retry: first attempt discarded
    const credited = await store.transact(async (uow) => {
      const n = await uow.money.credit(
        { ...ctx, requestId: 'req-tx' },
        { userId: 'u1', cents: 400, kind: 'pack', ref: 'tx' },
      );
      return n;
    });
    expect(credited).toBe(100);
    expect(await store.money.balance(ctx, { userId: 'u1' })).toEqual({ creditCents: 100, debtCents: 0 });
    expect([...fake.docs.keys()].filter((p) => p.includes('creditLedger'))).toHaveLength(1);

    await expect(
      store.transact(async (uow) => {
        await uow.money.credit(ctx, { userId: 'u1', cents: 100, kind: 'pack', ref: 'tx2' });
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    expect((await store.money.balance(ctx, { userId: 'u1' })).creditCents).toBe(100);
  });

  it('contention exhaustion maps to StoreError retryable, not a domain conflict', async () => {
    const { fake, store } = seeded();
    fake.abortNext = true;
    const err = await store
      .money.credit({ ...ctx, requestId: 'req-abort' }, { userId: 'u1', cents: 100, kind: 'pack', ref: 'a' })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(StoreError);
    expect((err as StoreError).kind).toBe('retryable');
    // transact() maps ABORTED the same way, not just money.credit.
    fake.abortNext = true;
    const txErr = await store
      .transact(async (uow) => uow.money.credit(ctx, { userId: 'u1', cents: 100, kind: 'pack', ref: 'a' }))
      .catch((e: unknown) => e);
    expect(txErr).toBeInstanceOf(StoreError);
    expect((txErr as StoreError).kind).toBe('retryable');
  });

  it('receipt binding includes actor: same requestId, different actor is a conflict', async () => {
    const { store } = seeded();
    const c = { ...ctx, requestId: 'req-actor', actorId: 'admin-1' };
    expect(await store.money.credit(c, { userId: 'u1', cents: 500, kind: 'pack', ref: 'r1' })).toBe(200);
    // Same actor + payload replays fine.
    expect(await store.money.credit(c, { userId: 'u1', cents: 500, kind: 'pack', ref: 'r1' })).toBe(200);
    // Different actor (or none) with the same requestId + payload conflicts.
    await expect(
      store.money.credit({ ...c, actorId: 'admin-2' }, { userId: 'u1', cents: 500, kind: 'pack', ref: 'r1' }),
    ).rejects.toBeInstanceOf(StoreError);
    await expect(
      store.money.credit({ ...ctx, requestId: 'req-actor' }, { userId: 'u1', cents: 500, kind: 'pack', ref: 'r1' }),
    ).rejects.toBeInstanceOf(StoreError);
  });

  it('byCode reads sentinel + beach in one transaction (rename-race snapshot)', async () => {
    const { fake, store } = seeded();
    const before = fake.txCount;
    expect((await store.beaches.byCode(ctx, { code: 'K7F2QX' }))?.id).toBe('b1');
    expect(fake.txCount).toBe(before + 1);
  });

  it('byId point-reads the same projection as byCode', async () => {
    const { store } = seeded();
    const viaCode = await store.beaches.byCode(ctx, { code: 'K7F2QX' });
    expect(await store.beaches.byId(ctx, { beachId: 'b1' })).toEqual(viaCode);
    expect(await store.beaches.byId(ctx, { beachId: 'missing' })).toBeNull();
    // Empty/slash ids: null like PG's no-row result, never a doc() throw
    // or a path traversal into a subcollection.
    expect(await store.beaches.byId(ctx, { beachId: '' })).toBeNull();
    expect(await store.beaches.byId(ctx, { beachId: 'b1/extra' })).toBeNull();
  });

  it('non-integer cents is a conflict and writes nothing', async () => {
    const { fake, store } = seeded();
    const err = await store.money
      .credit({ ...ctx, requestId: 'req-frac' }, { userId: 'u1', cents: 10.5, kind: 'pack', ref: 'f' })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(StoreError);
    expect((err as StoreError).kind).toBe('conflict');
    expect(await store.money.balance(ctx, { userId: 'u1' })).toEqual({ creditCents: 0, debtCents: 300 });
    expect([...fake.docs.keys()].filter((p) => p.startsWith('users/u1/'))).toHaveLength(0);
  });

  it('all-debt credit (delta 0) still writes a receipt; replay does not re-apply', async () => {
    const { fake, store } = seeded(); // u1: credit 0, debt 300
    const c = { ...ctx, requestId: 'req-all-debt' };
    expect(await store.money.credit(c, { userId: 'u1', cents: 300, kind: 'pack', ref: 'd' })).toBe(0);
    expect(await store.money.balance(ctx, { userId: 'u1' })).toEqual({ creditCents: 0, debtCents: 0 });
    // No ledger entry for a zero delta, but the receipt exists.
    expect([...fake.docs.keys()].filter((p) => p.includes('creditLedger'))).toHaveLength(0);
    expect([...fake.docs.keys()].filter((p) => p.includes('/receipts/'))).toHaveLength(1);
    // Replay returns the stored 0 without re-applying — even if debt
    // has since reappeared, the receipt suppresses a second recovery.
    fake.docs.set('users/u1', { creditCents: 0, debtCents: 300 });
    expect(await store.money.credit(c, { userId: 'u1', cents: 300, kind: 'pack', ref: 'd' })).toBe(0);
    expect(await store.money.balance(ctx, { userId: 'u1' })).toEqual({ creditCents: 0, debtCents: 300 });
  });

  it('openFirestoreFromEnv refuses beech-prod until the Stage 5 decision', async () => {
    await expect(
      openFirestoreFromEnv({ FIRESTORE_PROJECT_ID: 'beech-prod', FIRESTORE_DATABASE_ID: 'x' }),
    ).rejects.toThrow(/beech-prod/);
    await expect(openFirestoreFromEnv({})).rejects.toThrow(/FIRESTORE_PROJECT_ID/);
  });

  it('unstar deletes favorite, flips starFirst.active, decrements stars once', async () => {
    const { fake, store } = seeded();
    fake.docs.set('beaches/b1', { ...fake.docs.get('beaches/b1'), stars: 3 });
    fake.docs.set('users/u1/favorites/b1', { createdAt: ctx.now });
    fake.docs.set('users/u1/starFirst/b1', { at: ctx.now - 1000, active: true });
    await store.beaches.unstar(ctx, { userId: 'u1', beachId: 'b1' });
    expect(fake.docs.has('users/u1/favorites/b1')).toBe(false);
    // at preserved: re-star is not a new star (plan §4.6).
    expect(fake.docs.get('users/u1/starFirst/b1')).toEqual({ at: ctx.now - 1000, active: false });
    expect(fake.docs.get('beaches/b1')?.stars).toBe(2);
    // Repeat unstar is a no-op; counter does not drift down.
    await store.beaches.unstar(ctx, { userId: 'u1', beachId: 'b1' });
    expect(fake.docs.get('beaches/b1')?.stars).toBe(2);
    // Slash ids are a no-op, never a path traversal.
    await store.beaches.unstar(ctx, { userId: 'u1', beachId: 'b1/extra' });
    expect(fake.docs.get('beaches/b1')?.stars).toBe(2);
    // Counter drift is not clamped: favorite exists but stars is 0, so
    // unstar leaves -1 for reconciliation to see.
    fake.docs.set('beaches/b1', { ...fake.docs.get('beaches/b1'), stars: 0 });
    fake.docs.set('users/u1/favorites/b1', { createdAt: ctx.now });
    await store.beaches.unstar(ctx, { userId: 'u1', beachId: 'b1' });
    expect(fake.docs.get('beaches/b1')?.stars).toBe(-1);
  });

  it('listFavorites is newest-star first and skips gone beaches', async () => {
    const { fake, store } = seeded();
    fake.docs.set('beaches/b2', { ...fake.docs.get('beaches/b1'), code: 'B2CODE', beach_name: 'Second' });
    fake.docs.set('users/u1/favorites/b1', { createdAt: ctx.now });
    fake.docs.set('users/u1/favorites/b2', { createdAt: ctx.now + 1000 });
    fake.docs.set('users/u1/favorites/gone', { createdAt: ctx.now + 2000 });
    const rows = await store.beaches.listFavorites(ctx, { userId: 'u1' });
    expect(rows.map((r) => r.id)).toEqual(['b2', 'b1']);
    expect(await store.beaches.listFavorites(ctx, { userId: 'nobody' })).toEqual([]);
  });

  it('listFavorites pages past gone beaches to fill the 200 cap, like PG LIMIT after JOIN', async () => {
    const { fake, store } = seeded();
    // 201 favorites: the newest beach is gone, 200 existing behind it.
    // Capping the favorites read at 200 before skipping gone beaches
    // would return 199; PG returns all 200 existing.
    for (let i = 0; i < 200; i++) {
      fake.docs.set(`beaches/fav${i}`, { code: `FAV${i}` });
      fake.docs.set(`users/u1/favorites/fav${i}`, { createdAt: ctx.now + i });
    }
    fake.docs.set('users/u1/favorites/gone', { createdAt: ctx.now + 1000 });
    const rows = await store.beaches.listFavorites(ctx, { userId: 'u1' });
    expect(rows).toHaveLength(200);
    expect(rows[0].id).toBe('fav199');
    expect(rows[rows.length - 1].id).toBe('fav0');
  });

  it('myVote point-reads the deterministic vote doc', async () => {
    const { fake, store } = seeded();
    expect(await store.readModels.myVote(ctx, { itemId: 'shell', userId: 'u1' })).toBe(false);
    fake.docs.set('items/shell/votes/u1', { createdAt: ctx.now });
    expect(await store.readModels.myVote(ctx, { itemId: 'shell', userId: 'u1' })).toBe(true);
    expect(await store.readModels.myVote(ctx, { itemId: 'shell/extra', userId: 'u1' })).toBe(false);
  });

  it('every tracked command throws NotImplementedError on Firestore too', async () => {
    const { store } = seeded();
    const s = store as unknown as Record<string, Record<string, () => Promise<unknown>>>;
    // Includes commands implemented on Postgres whose Firestore shape has
    // not landed yet (stubs.ts reasons).
    for (const cmd of [...NOT_IMPLEMENTED_COMMANDS, ...FIRESTORE_NOT_IMPLEMENTED_COMMANDS]) {
      const [area, name] = cmd.split('.');
      await expect(s[area][name](), cmd).rejects.toBeInstanceOf(NotImplementedError);
    }
  });
});
