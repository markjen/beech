// Firestore BeechStore exemplar tests (Stage 1, #330) against a minimal
// in-memory fake of the Firestore surface firestore.ts uses. The fake
// models the semantics the exemplars rely on — point reads, buffered
// transaction writes applied atomically at commit, discard on throw, and
// (opt-in) callback re-run — so CI needs no emulator or credentials.
// Real-Firestore behavior (contention, indexes, limits) is proven by
// scripts/firestore-stage1-proof.mjs against the disposable staging
// database, deliberately not in CI.
import { describe, expect, it } from 'vitest';
import type { FieldPath, Firestore } from '@google-cloud/firestore';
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
  async delete() {
    this.db.docs.delete(this.path);
  }
  async update(data: Data) {
    const cur = this.db.docs.get(this.path);
    if (!cur) throw new Error(`update on missing doc ${this.path}`);
    this.db.docs.set(this.path, { ...cur, ...data });
  }
}

class FakeQuery {
  constructor(
    protected db: FakeFirestore,
    protected path: string,
    private orders: { field: string; dir: 'asc' | 'desc' }[] = [],
    private max?: number,
    private cursorId?: string,
    private filters: { field: string; op: string; value: unknown }[] = [],
    private group = false,
  ) {}
  orderBy(field: string | FieldPath, dir: 'asc' | 'desc' = 'asc') {
    // FieldPath.documentId() is the only FieldPath the exemplars use.
    const name = typeof field === 'string' ? field : '__name__';
    return new FakeQuery(this.db, this.path, [...this.orders, { field: name, dir }], this.max, this.cursorId, this.filters, this.group);
  }
  where(field: string, op: string, value: unknown) {
    // Real Firestore rejects inequality filters on two fields in one
    // query (wave 7 candidates bug) — model it so it cannot regress.
    const inequality = ['!=', '<', '<=', '>', '>='].includes(op);
    if (inequality && this.filters.some(
      (f) => f.field !== field && ['!=', '<', '<=', '>', '>='].includes(f.op))) {
      throw new Error(`fake: inequality filters on two fields (${field}) — real Firestore rejects this query`);
    }
    return new FakeQuery(this.db, this.path, this.orders, this.max, this.cursorId, [
      ...this.filters,
      { field, op, value },
    ], this.group);
  }
  limit(n: number) {
    return new FakeQuery(this.db, this.path, this.orders, n, this.cursorId, this.filters, this.group);
  }
  startAfter(doc: { id: string }) {
    return new FakeQuery(this.db, this.path, this.orders, this.max, doc.id, this.filters, this.group);
  }
  async get() {
    const prefix = `${this.path}/`;
    let docs = [...this.db.docs.entries()]
      // Collection group: docs whose parent collection segment is the
      // group name, at any depth (users/{id}/inbox/{doc} etc.).
      .filter(([p]) => this.group
        ? p.split('/').length % 2 === 0 && p.split('/').at(-2) === this.path
        : p.startsWith(prefix) && !p.slice(prefix.length).includes('/'))
      .map(([p]) => this.db.snapshot(p))
      .filter((d) =>
        this.filters.every(({ field, op, value }) => {
          // Fake-only divergence: a missing field reads as null here,
          // while real Firestore where() excludes docs missing the
          // field (even for == null / !=). Seed explicit nulls; don't
          // write a test that relies on missing-field matching.
          const v = d.data()?.[field] ?? null;
          if (op === '==') return v === value;
          if (op === '!=') return v !== value;
          if (op === 'in') return Array.isArray(value) && value.includes(v);
          if (typeof v === 'string' || typeof value === 'string') {
            if (op === '<') return String(v) < String(value);
            if (op === '<=') return String(v) <= String(value);
            if (op === '>') return String(v) > String(value);
            if (op === '>=') return String(v) >= String(value);
          }
          if (op === '<') return Number(v) < Number(value);
          if (op === '<=') return Number(v) <= Number(value);
          if (op === '>') return Number(v) > Number(value);
          if (op === '>=') return Number(v) >= Number(value);
          throw new Error(`fake where op ${op} not modeled`);
        }),
      );
    if (this.orders.length) {
      // Fake-only divergence: a doc missing an orderBy field sorts as
      // null here, while real Firestore orderBy excludes such docs
      // entirely. Don't write a test that relies on missing-field docs
      // appearing. Null sorts smallest, as in Firestore.
      const cmp = (x: unknown, y: unknown): number => {
        if (x === null || x === undefined) return y === null || y === undefined ? 0 : -1;
        if (y === null || y === undefined) return 1;
        if (typeof x === 'string' || typeof y === 'string') return String(x) < String(y) ? -1 : String(x) > String(y) ? 1 : 0;
        return Number(x) - Number(y);
      };
      docs.sort((x, y) => {
        for (const { field, dir } of this.orders) {
          const d = cmp(
            field === '__name__' ? x.id : (x.data()?.[field] ?? null),
            field === '__name__' ? y.id : (y.data()?.[field] ?? null),
          );
          if (d !== 0) return dir === 'desc' ? -d : d;
        }
        // Real Firestore appends an implicit __name__ tiebreak in the
        // last orderBy's direction when none is explicit — model it,
        // so a missing explicit documentId orderBy is caught here
        // (publicAnchor's PG b.id ASC tiebreak).
        if (!this.orders.some((o) => o.field === '__name__')) {
          const d = cmp(x.id, y.id);
          return this.orders[this.orders.length - 1].dir === 'desc' ? -d : d;
        }
        return 0;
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
  // Real Firestore transaction rules the exemplars must obey: every
  // read precedes the first write, and a tx caps at 500 writes.
  private wrote = false;
  private writeCount = 0;
  constructor(private db: FakeFirestore) {}
  private readGuard() {
    if (this.wrote) {
      throw new Error('Firestore transactions require all reads to be executed before all writes');
    }
  }
  private writeGuard() {
    this.wrote = true;
    this.writeCount += 1;
    if (this.writeCount > 500) throw new Error('Firestore transaction write limit exceeded (500)');
  }
  async get(ref: FakeDocRef | FakeQuery) {
    this.readGuard();
    return ref instanceof FakeQuery ? ref.get() : this.db.snapshot(ref.path);
  }
  delete(ref: FakeDocRef) {
    this.writeGuard();
    this.writes.delete(ref.path);
    this.deletes.add(ref.path);
  }
  async getAll(...refs: FakeDocRef[]) {
    this.readGuard();
    return refs.map((r) => this.db.snapshot(r.path));
  }
  set(ref: FakeDocRef, data: Data) {
    this.writeGuard();
    this.writes.set(ref.path, { ...data });
  }
  update(ref: FakeDocRef, data: Data) {
    this.writeGuard();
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
  /** Runs between the discarded rerunOnce attempt and the real one —
      simulate a racing writer flipping state under contention. */
  onRerun: (() => void) | null = null;
  /** When true, the next runTransaction throws Firestore ABORTED (code 10). */
  abortNext = false;
  txCount = 0;
  collection(name: string): FakeCollectionRef {
    return new FakeCollectionRef(this, name);
  }
  collectionGroup(name: string): FakeQuery {
    return new FakeQuery(this, name, [], undefined, undefined, [], true);
  }
  async getAll(...refs: FakeDocRef[]) {
    return refs.map((r) => this.snapshot(r.path));
  }
  snapshot(path: string) {
    const data = this.docs.get(path);
    return {
      id: path.split('/').pop()!,
      ref: new FakeDocRef(this, path),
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
      this.onRerun?.();
      this.onRerun = null;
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

  it('money.clawBack takes what is there, remainder is debt, receipt replay is a no-op', async () => {
    const { fake, store } = seeded();
    await store.money.credit(ctx, { userId: 'u1', cents: 500, kind: 'pack', ref: 'r1' });
    const c = { ...ctx, requestId: 'req-claw' };
    await store.money.clawBack(c, { userId: 'u1', cents: 350, kind: 'pack_refund', ref: 'r1' });
    expect(await store.money.balance(ctx, { userId: 'u1' })).toEqual({ creditCents: 0, debtCents: 150 });
    await store.money.clawBack(c, { userId: 'u1', cents: 350, kind: 'pack_refund', ref: 'r1' });
    expect(await store.money.balance(ctx, { userId: 'u1' })).toEqual({ creditCents: 0, debtCents: 150 });
    await expect(store.money.clawBack(c, { userId: 'u1', cents: 10, kind: 'pack_refund', ref: 'r1' }))
      .rejects.toBeInstanceOf(StoreError);
    const ledger = [...fake.docs.entries()].filter(([path, d]) => path.includes('/creditLedger/') && d.kind === 'pack_refund').map(([, d]) => d);
    expect(ledger).toHaveLength(1);
    expect(ledger[0]).toMatchObject({ amountCents: -200 });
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

  it('fake enforces real Firestore reads-before-writes in a transaction', async () => {
    const { store } = seeded();
    await expect(
      store.transact(async (uow) => {
        await uow.money.credit(ctx, { userId: 'u1', cents: 100, kind: 'pack', ref: 'order' });
        return uow.money.balance(ctx, { userId: 'u1' });
      }),
    ).rejects.toThrow(/all reads to be executed before all writes/);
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
    expect(fake.docs.get('users/u1/starFirst/b1')).toEqual({ at: ctx.now - 1000, active: false, velocityCounted: false });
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

  it('comms: old-client ack does not cover a fold that lands after its page', async () => {
    const { fake, store } = seeded();
    fake.docs.set('users/owner', { name: 'Owner', inboxSeq: 0, unreadInboxCount: 0 });
    fake.docs.set('users/actor', { name: 'Actor' });
    fake.docs.set('beaches/b9', { name: 'Owner', beach_name: 'B9', owner_id: 'owner', code: 'B9B9B9' });
    const fold = (now: number) =>
      store.comms.foldDay({ now }, { userId: 'owner', kind: 'rating', actorId: 'actor', beachId: 'b9', day: '2027-01-01' });

    await fold(ctx.now);
    // Deterministic fold identity: one doc, seq assigned from the counter.
    expect(fake.docs.has('users/owner/inbox/fold_rating_b9_2027-01-01')).toBe(true);
    const page = await store.comms.inbox(ctx, { userId: 'owner' });
    expect(page.unread).toBe(1);
    expect(page.entries).toHaveLength(1);
    expect(page.entries[0]).toMatchObject({ id: 1, kind: 'rating', count: 1, read: false });
    expect(page.entries[0].from).toEqual({ name: 'Actor', code: null });
    expect(page.entries[0].beach).toEqual({ code: 'B9B9B9', name: 'B9' });

    await fold(ctx.now + 1000);
    const afterAck = await store.comms.markRead({ now: ctx.now + 2000 }, { userId: 'owner', upToSeq: page.entries[0].id });
    expect(afterAck.unread).toBe(1);
    const refreshed = await store.comms.inbox(ctx, { userId: 'owner' });
    expect(refreshed.entries).toHaveLength(1);
    expect(refreshed.entries[0]).toMatchObject({ id: 2, count: 2, read: false });
    expect(fake.docs.get('users/owner')).toMatchObject({ inboxSeq: 2, unreadInboxCount: 1 });

    expect((await store.comms.markRead(ctx, { userId: 'owner', upToSeq: 2 })).unread).toBe(0);
    expect(fake.docs.get('users/owner')).toMatchObject({ unreadInboxCount: 0 });
    expect((await store.comms.inbox(ctx, { userId: 'owner', beforeSeq: 2 })).entries).toEqual([]);
  });

  it('comms: block drops unread + hides before paginate; unblock restores', async () => {
    const { fake, store } = seeded();
    fake.docs.set('users/owner', { name: 'Owner', inboxSeq: 0, unreadInboxCount: 0 });
    fake.docs.set('users/actor', { name: 'Actor' });
    fake.docs.set('users/other', { name: 'Other' });
    fake.docs.set('neighborRequests/frombeach_left', {
      fromBeach: 'frombeach', toBeach: 'tobeach', side: 'left', fromOwnerId: 'actor', toOwnerId: 'owner',
    });
    await store.comms.appendInbox(ctx, { userId: 'owner', kind: 'visit', actorId: 'actor', beachId: null });
    await store.comms.appendInbox(ctx, { userId: 'owner', kind: 'visit', actorId: 'other', beachId: null });
    expect((await store.comms.inboxSummary(ctx, { userId: 'owner' })).unread).toBe(2);

    await store.comms.block(ctx, { userId: 'owner', blockedId: 'actor' });
    expect(await store.comms.isBlocked(ctx, { userId: 'owner', actorId: 'actor' })).toBe(true);
    expect(fake.docs.has('neighborRequests/frombeach_left')).toBe(false);
    expect(fake.docs.get('users/owner')).toMatchObject({ unreadInboxCount: 1 });
    // Repeat block does not double-subtract.
    await store.comms.block(ctx, { userId: 'owner', blockedId: 'actor' });
    expect(fake.docs.get('users/owner')).toMatchObject({ unreadInboxCount: 1 });

    // Newer blocked entry must not eat the single page slot.
    await store.comms.appendInbox({ now: ctx.now + 1000 }, { userId: 'owner', kind: 'visit', actorId: 'actor', beachId: null });
    const one = await store.comms.inbox(ctx, { userId: 'owner', limit: 1 });
    expect(one.entries).toHaveLength(1);
    expect(one.entries[0].from?.name).toBe('Other');
    expect(one.unread).toBe(1);
    expect(one.latest?.id).toBe(one.entries[0].id);
    expect(await store.comms.listBlocks(ctx, { userId: 'owner' })).toEqual([{ name: 'Actor', code: null }]);

    await store.comms.unblock(ctx, { userId: 'owner', blockedId: 'actor' });
    expect((await store.comms.inboxSummary(ctx, { userId: 'owner' })).unread).toBe(3);
    expect(await store.comms.listBlocks(ctx, { userId: 'owner' })).toEqual([]);
  });

  it('comms: fold actor change to a blocked actor moves the unread counter', async () => {
    const { fake, store } = seeded();
    fake.docs.set('users/owner', { name: 'Owner', inboxSeq: 0, unreadInboxCount: 0 });
    await store.comms.block(ctx, { userId: 'owner', blockedId: 'blocked-actor' });
    await store.comms.foldDay(ctx, { userId: 'owner', kind: 'rating', actorId: 'fine-actor', beachId: 'b9', day: '2027-01-01' });
    expect(fake.docs.get('users/owner')).toMatchObject({ unreadInboxCount: 1 });
    // Same fold, latest actor is blocked: entry hides, counter drops.
    await store.comms.foldDay(ctx, { userId: 'owner', kind: 'rating', actorId: 'blocked-actor', beachId: 'b9', day: '2027-01-01' });
    expect(fake.docs.get('users/owner')).toMatchObject({ unreadInboxCount: 0 });
    expect((await store.comms.inbox(ctx, { userId: 'owner' })).entries).toEqual([]);
    // respectBlock suppresses entirely: no seq spent.
    const seqBefore = fake.docs.get('users/owner')?.inboxSeq;
    await store.comms.foldDay(ctx, {
      userId: 'owner', kind: 'star', actorId: 'blocked-actor', beachId: 'b9', day: '2027-01-01', respectBlock: true,
    });
    expect(fake.docs.get('users/owner')?.inboxSeq).toBe(seqBefore);
    expect(fake.docs.has('users/owner/inbox/fold_star_b9_2027-01-01')).toBe(false);
  });

  it('star folds owner inbox once; blocked starrer never notifies; counter exact', async () => {
    const { fake, store } = seeded();
    fake.docs.set('users/owner', { name: 'Owner', inboxSeq: 0, unreadInboxCount: 0 });
    fake.docs.set('beaches/b9', { name: 'Owner', beach_name: 'B9', owner_id: 'owner', code: 'B9B9B9', stars: 0 });
    const star = (now: number) =>
      store.beaches.star({ now }, { userId: 'starrer', beachId: 'b9', ownerId: 'owner', day: '2027-01-01' });
    await star(ctx.now);
    await star(ctx.now + 1000);
    expect(fake.docs.get('beaches/b9')).toMatchObject({ stars: 1 });
    expect(fake.docs.get('users/owner')).toMatchObject({ inboxSeq: 1, unreadInboxCount: 1 });
    expect(fake.docs.get('users/owner/inbox/fold_star_b9_2027-01-01')).toMatchObject({ count: 1, seq: 1 });
    await store.beaches.unstar(ctx, { userId: 'starrer', beachId: 'b9' });
    await star(ctx.now + 2000);
    expect(fake.docs.get('beaches/b9')).toMatchObject({ stars: 1 });
    expect(fake.docs.get('users/owner')).toMatchObject({ inboxSeq: 1, unreadInboxCount: 1 });

    await store.comms.block(ctx, { userId: 'owner', blockedId: 'bad-actor' });
    await store.beaches.star(ctx, { userId: 'bad-actor', beachId: 'b9', ownerId: 'owner', day: '2027-01-01' });
    expect(fake.docs.get('users/owner')).toMatchObject({ inboxSeq: 1 });
    expect(fake.docs.has('users/bad-actor/favorites/b9')).toBe(true);
  });

  it('comms: markRead loops past 500 unread, capped at inboxSeq at start', async () => {
    const { fake, store } = seeded();
    // 620 unread before any prune: 610 visible + 10 from a blocked actor.
    fake.docs.set('users/owner', { name: 'Owner', inboxSeq: 620, unreadInboxCount: 610 });
    fake.docs.set('users/owner/blocks/blocked-actor', { createdAt: ctx.now });
    for (let seq = 1; seq <= 620; seq++) {
      fake.docs.set(`users/owner/inbox/seq_${String(seq).padStart(12, '0')}`, {
        seq, kind: 'visit', actorId: seq > 610 ? 'blocked-actor' : 'actor', beachId: null,
        day: null, itemId: null, shells: null, noteId: null, count: 1, payload: {},
        createdAt: ctx.now + seq, readAt: null, pushedAt: null,
      });
    }
    const txBefore = fake.txCount;
    // Future-dated ack: capped at the inboxSeq observed at start.
    const after = await store.comms.markRead(ctx, { userId: 'owner', upToSeq: 999999 });
    expect(after.unread).toBe(0);
    expect(fake.txCount - txBefore).toBe(2); // 499 + 121, not one capped batch
    expect(fake.docs.get('users/owner')).toMatchObject({ unreadInboxCount: 0 });
    for (let seq = 1; seq <= 620; seq++) {
      expect(fake.docs.get(`users/owner/inbox/seq_${String(seq).padStart(12, '0')}`)?.readAt).toBe(ctx.now);
    }
    // An arrival after the ack takes a seq above the cap and stays unread.
    await store.comms.appendInbox(ctx, { userId: 'owner', kind: 'visit', actorId: 'actor', beachId: null });
    expect((await store.comms.inboxSummary(ctx, { userId: 'owner' })).unread).toBe(1);
  });

  it('comms: inbox and summary page past >60 newest blocked entries', async () => {
    const { fake, store } = seeded();
    fake.docs.set('users/owner', { name: 'Owner', inboxSeq: 70, unreadInboxCount: 1 });
    fake.docs.set('users/actor', { name: 'Actor' });
    fake.docs.set('users/blocked-actor', { name: 'Blocked' });
    fake.docs.set('users/owner/blocks/blocked-actor', { createdAt: ctx.now });
    for (let seq = 1; seq <= 70; seq++) {
      fake.docs.set(`users/owner/inbox/seq_${String(seq).padStart(12, '0')}`, {
        seq, kind: 'visit', actorId: seq === 1 ? 'actor' : 'blocked-actor', beachId: null,
        day: null, itemId: null, shells: null, noteId: null, count: 1, payload: {},
        createdAt: ctx.now + seq, readAt: null, pushedAt: null,
      });
    }
    // 69 newest blocked: the 60/page inbox loop and the 30/page
    // latestVisible loop must both startAfter past them to seq 1.
    const page = await store.comms.inbox(ctx, { userId: 'owner' });
    expect(page.entries.map((e) => e.id)).toEqual([1]);
    expect(page.unread).toBe(1);
    expect(page.latest).toEqual({ id: 1, kind: 'visit', name: 'Actor' });
    const summary = await store.comms.inboxSummary(ctx, { userId: 'owner' });
    expect(summary).toEqual({ unread: 1, latest: { id: 1, kind: 'visit', name: 'Actor' } });
  });

  it('comms: deleted note reads null, deleted blocked user drops, undefined payload stripped', async () => {
    const { fake, store } = seeded();
    fake.docs.set('users/owner', { name: 'Owner', inboxSeq: 0, unreadInboxCount: 0 });
    fake.docs.set('users/actor', { name: 'Actor' });
    // Entry referencing a note doc that no longer exists (PG: SET NULL).
    fake.docs.set('users/owner/inbox/seq_000000000001', {
      seq: 1, kind: 'note', actorId: 'actor', beachId: null, day: null, itemId: null,
      shells: null, noteId: 'gone-note', count: 1, payload: {}, createdAt: ctx.now,
      readAt: null, pushedAt: null,
    });
    fake.docs.set('users/owner', { name: 'Owner', inboxSeq: 1, unreadInboxCount: 1 });
    const page = await store.comms.inbox(ctx, { userId: 'owner' });
    expect(page.entries[0].note).toBeNull();

    // Block doc for a deleted user: PG's JOIN drops the row.
    fake.docs.set('users/owner/blocks/ghost', { createdAt: ctx.now + 1000 });
    fake.docs.set('users/owner/blocks/actor', { createdAt: ctx.now });
    expect(await store.comms.listBlocks(ctx, { userId: 'owner' })).toEqual([{ name: 'Actor', code: null }]);

    // Undefined payload fields are dropped, not rejected (PG JSON parity).
    await store.comms.appendInbox(ctx, {
      userId: 'owner', kind: 'neighbor_linked', actorId: 'actor', beachId: null,
      payload: { code: undefined, keep: 1, nested: { gone: undefined, stays: 2 } },
    });
    const appended = [...fake.docs.entries()].find(([k]) => k.startsWith('users/owner/inbox/seq_') && k !== 'users/owner/inbox/seq_000000000001');
    expect(appended?.[1].payload).toEqual({ keep: 1, nested: { stays: 2 } });
  });

  it('comms: block createdAt sampled after the serializing read-set', async () => {
    const { fake, store } = seeded();
    fake.docs.set('users/owner', { name: 'Owner', inboxSeq: 0, unreadInboxCount: 0 });
    await store.comms.block(
      { now: ctx.now, nowAfterLock: () => ctx.now + 5000 },
      { userId: 'owner', blockedId: 'actor' },
    );
    expect(fake.docs.get('users/owner/blocks/actor')).toEqual({ createdAt: ctx.now + 5000 });
  });

  it('comms: reportNote is recipient-only and idempotent', async () => {
    const { fake, store } = seeded();
    fake.docs.set('notes/note1', { fromId: 'sender', toId: 'owner', body: 'hi', legacyId: 42, hiddenAt: null });
    expect(await store.comms.reportNote(ctx, { userId: 'sender', noteId: 42, reason: 'mine' })).toBe('not-found');
    expect(await store.comms.reportNote(ctx, { userId: 'owner', noteId: 42, reason: 'spam' })).toBe('reported');
    expect(await store.comms.reportNote(ctx, { userId: 'owner', noteId: 42, reason: 'again' })).toBe('reported');
    expect([...fake.docs.keys()].filter((k) => k.startsWith('reports/'))).toHaveLength(1);
    expect(await store.comms.reportNote(ctx, { userId: 'owner', noteId: 43, reason: 'ghost' })).toBe('not-found');
  });

  it('accounts: create/find/home/profile, identity and code collisions write nothing', async () => {
    const { fake, store } = seeded();
    const created = await store.accounts.createAccount(ctx, {
      id: 'u-wave4', provider: 'google', sub: 'sub-1', name: 'Wave', neighborCode: 'WAVE42', email: 'w@example.com',
    });
    expect(created).toEqual({ status: 'created', profile: { id: 'u-wave4', name: 'Wave', nameChosen: false } });
    expect(await store.accounts.findByIdentity(ctx, { provider: 'google', sub: 'sub-1' }))
      .toEqual({ id: 'u-wave4', name: 'Wave', nameChosen: false });
    expect(await store.accounts.findByIdentity(ctx, { provider: 'google', sub: 'nobody' })).toBeNull();
    expect(await store.accounts.createAccount(ctx, {
      id: 'u-other', provider: 'google', sub: 'sub-1', name: 'Other', neighborCode: 'OTHER1', email: null,
    })).toEqual({ status: 'identity-taken' });
    expect(fake.docs.has('users/u-other')).toBe(false);
    expect(await store.accounts.createAccount(ctx, {
      id: 'u-other', provider: 'apple', sub: 'sub-2', name: 'Other', neighborCode: 'WAVE42', email: null,
    })).toEqual({ status: 'code-taken' });
    expect(fake.docs.has('users/u-other')).toBe(false);
    await store.accounts.ensureHomeBeach(ctx, { userId: 'u-wave4' });
    await store.accounts.ensureHomeBeach(ctx, { userId: 'u-wave4' });
    expect(fake.docs.get('beachCodes/WAVE42')).toEqual({ beachId: 'u-wave4' });
    expect((await store.beaches.byCode(ctx, { code: 'WAVE42' }))?.id).toBe('u-wave4');
    expect(await store.accounts.refreshProviderName(ctx, { userId: 'u-wave4', name: 'Waverly' })).toBe('Waverly');
    expect(await store.accounts.updateProfile(ctx, { userId: 'u-wave4', name: 'Chosen' }))
      .toEqual({ id: 'u-wave4', name: 'Chosen' });
    expect(await store.accounts.refreshProviderName(ctx, { userId: 'u-wave4', name: 'Provider' })).toBe('Chosen');
    await store.accounts.refreshVerifiedEmail(ctx, { userId: 'u-wave4', email: 'new@example.com' });
    expect(fake.docs.get('users/u-wave4')).toMatchObject({ email: 'new@example.com', sessionGeneration: 0 });
  });

  it('accounts: sessions carry generation; bump invalidates, prune/list/end exact', async () => {
    const { fake, store } = seeded();
    await store.accounts.createAccount(ctx, {
      id: 'u-sess', provider: 'dev', sub: 'sess', name: 'Sess', neighborCode: 'SESS01', email: null,
    });
    await store.accounts.startSession(ctx, { userId: 'u-sess', tokenHash: 'hash-old', ttlMs: -1000 });
    await store.accounts.startSession({ now: ctx.now + 1000 }, { userId: 'u-sess', tokenHash: 'hash-new', ttlMs: 86_400_000 });
    expect((await store.accounts.listSessions(ctx, { userId: 'u-sess' })).map((s) => s.tokenHash))
      .toEqual(['hash-new', 'hash-old']);
    await store.accounts.pruneExpiredSessions(ctx, { userId: 'u-sess' });
    expect(await store.accounts.sessionUser(ctx, { tokenHash: 'hash-new' }))
      .toEqual({ id: 'u-sess', name: 'Sess', expiresAt: ctx.now + 1000 + 86_400_000 });
    // Merge-freeze generation bump invalidates without deleting the doc.
    fake.docs.set('users/u-sess', { ...fake.docs.get('users/u-sess'), sessionGeneration: 1 });
    expect(await store.accounts.sessionUser(ctx, { tokenHash: 'hash-new' })).toBeNull();
    expect(fake.docs.has('sessions/hash-new')).toBe(true);
    await store.accounts.endSession(ctx, { tokenHash: 'hash-new' });
    expect(fake.docs.has('sessions/hash-new')).toBe(false);
    await expect(store.accounts.startSession(ctx, { userId: 'ghost', tokenHash: 'h', ttlMs: 1000 }))
      .rejects.toBeInstanceOf(StoreError);
  });

  it('accounts: attach/list identities, Apple token, link code consume-once, edit fencing', async () => {
    const { fake, store } = seeded();
    await store.accounts.createAccount(ctx, {
      id: 'u-link', provider: 'dev', sub: 'link', name: 'Link', neighborCode: 'LINK01', email: null,
    });
    expect(await store.accounts.attachIdentity(ctx, { userId: 'u-link', provider: 'apple', sub: 'apple-1' })).toBe('attached');
    expect(await store.accounts.attachIdentity(ctx, { userId: 'u-link', provider: 'apple', sub: 'apple-1' })).toBe('already-mine');
    expect(await store.accounts.attachIdentity(ctx, { userId: 'u1', provider: 'apple', sub: 'apple-1' })).toBe('owned-by-other');
    expect(await store.accounts.listIdentities(ctx, { userId: 'u-link' })).toEqual(['apple', 'dev']);
    await store.accounts.storeAppleRefreshToken(ctx, { sub: 'apple-1', clientId: 'com.example', refreshToken: 'secret' });
    expect(await store.accounts.appleRevocationTokens(ctx, { userId: 'u-link' }))
      .toEqual([{ refreshToken: 'secret', clientId: 'com.example' }]);
    const { expiresAt } = await store.accounts.issueLinkCode(ctx, { userId: 'u-link', codeHash: 'code-1', ttlMs: 600_000 });
    expect(expiresAt).toBe(ctx.now + 600_000);
    await store.accounts.issueLinkCode(ctx, { userId: 'u-link', codeHash: 'code-2', ttlMs: 600_000 });
    expect(await store.accounts.lookupLinkCode(ctx, { codeHash: 'code-1' })).toBeNull();
    expect(await store.accounts.consumeLinkCode(ctx, { codeHash: 'code-2' })).toBe('u-link');
    expect(await store.accounts.consumeLinkCode(ctx, { codeHash: 'code-2' })).toBeNull();
    expect(await store.accounts.claimEditSession(ctx, { userId: 'u-link', token: 'edit-1' })).toEqual({ wasEditing: false });
    expect(await store.accounts.claimEditSession(ctx, { userId: 'u-link', token: 'edit-2' })).toEqual({ wasEditing: true });
    expect(await store.accounts.checkEditSession(ctx, { userId: 'u-link', token: 'edit-1', touch: true })).toBe(false);
    expect(await store.accounts.checkEditSession({ now: ctx.now + 5000 }, { userId: 'u-link', token: 'edit-2', touch: true })).toBe(true);
    expect(fake.docs.get('users/u-link/private/editSession')).toMatchObject({ token: 'edit-2', lastSeenAt: ctx.now + 5000 });
  });

  it('accounts: review-nit invariants (sentinel repair/conflict, session PK, identity FK, batched link codes, post-lock stamps)', async () => {
    const { fake, store } = seeded();
    await store.accounts.createAccount(ctx, {
      id: 'u-nits', provider: 'dev', sub: 'nits', name: 'Nits', neighborCode: 'NITS01', email: null,
    });
    // Beach exists, sentinel missing: ensure repairs the byCode gap.
    fake.docs.set('beaches/u-nits', { name: 'Nits', beach_name: '', owner_id: 'u-nits', code: 'NITS01' });
    await store.accounts.ensureHomeBeach(ctx, { userId: 'u-nits' });
    expect(fake.docs.get('beachCodes/NITS01')).toEqual({ beachId: 'u-nits' });
    // Sentinel naming another beach: silent success, no beach created
    // (PG ON CONFLICT DO NOTHING), sign-in never fails on it.
    await store.accounts.createAccount(ctx, {
      id: 'u-nits2', provider: 'dev', sub: 'nits2', name: 'Two', neighborCode: 'NITS02', email: null,
    });
    fake.docs.set('beachCodes/NITS02', { beachId: 'someone-else' });
    await store.accounts.ensureHomeBeach(ctx, { userId: 'u-nits2' });
    expect(fake.docs.has('beaches/u-nits2')).toBe(false);
    expect(fake.docs.get('beachCodes/NITS02')).toEqual({ beachId: 'someone-else' });
    // Duplicate session hash throws and leaves the original owner.
    await store.accounts.startSession(ctx, { userId: 'u-nits', tokenHash: 'dup-hash', ttlMs: 1000 });
    await expect(store.accounts.startSession(ctx, { userId: 'u-nits2', tokenHash: 'dup-hash', ttlMs: 1000 }))
      .rejects.toBeInstanceOf(StoreError);
    expect(fake.docs.get('sessions/dup-hash')).toMatchObject({ userId: 'u-nits' });
    // Attach for a missing user throws, leaving no dangling identity.
    await expect(store.accounts.attachIdentity(ctx, { userId: 'ghost', provider: 'apple', sub: 'ghost-1' }))
      .rejects.toBeInstanceOf(StoreError);
    expect(await store.accounts.listIdentities(ctx, { userId: 'ghost' })).toEqual([]);
    // Issue for a missing user throws (PG FK), leaving no dangling code.
    await expect(store.accounts.issueLinkCode(ctx, { userId: 'ghost', codeHash: 'ghost-code', ttlMs: 600_000 }))
      .rejects.toBeInstanceOf(StoreError);
    expect(fake.docs.has('accountLinkCodes/ghost-code')).toBe(false);
    expect(await store.accounts.lookupLinkCode(ctx, { codeHash: 'ghost-code' })).toBeNull();
    // >499 prior link codes drain in batches; only the new code remains.
    for (let i = 0; i < 501; i++) {
      fake.docs.set(`accountLinkCodes/prior-${i}`, { userId: 'u-nits', createdAt: ctx.now, expiresAt: ctx.now + 600_000 });
    }
    await store.accounts.issueLinkCode(ctx, { userId: 'u-nits', codeHash: 'fresh-code', ttlMs: 600_000 });
    expect([...fake.docs.keys()].filter((k) => k.startsWith('accountLinkCodes/'))).toEqual(['accountLinkCodes/fresh-code']);
    // Edit-session stamps come from nowAfterLock, not handler-time now.
    const locked = { now: ctx.now, nowAfterLock: () => ctx.now + 7000 };
    await store.accounts.claimEditSession(locked, { userId: 'u-nits', token: 'edit-nits' });
    expect(fake.docs.get('users/u-nits/private/editSession'))
      .toMatchObject({ createdAt: ctx.now + 7000, lastSeenAt: ctx.now + 7000 });
    await store.accounts.checkEditSession(
      { now: ctx.now + 8000, nowAfterLock: () => ctx.now + 9000 },
      { userId: 'u-nits', token: 'edit-nits', touch: true },
    );
    expect(fake.docs.get('users/u-nits/private/editSession')).toMatchObject({ lastSeenAt: ctx.now + 9000 });
  });

  it('catalog comments: add/list newest-first, deleted author drops, author-only delete', async () => {
    const { fake, store } = seeded();
    fake.docs.set('users/u2', { name: 'Second' });
    await store.catalog.addComment({ now: ctx.now }, { itemId: 'rock', commentId: 'c1', userId: 'u1', userName: 'Store Tester', body: 'first' });
    await store.catalog.addComment({ now: ctx.now + 1000 }, { itemId: 'rock', commentId: 'c2', userId: 'u2', userName: 'Second', body: 'second' });
    await store.catalog.addComment({ now: ctx.now + 2000 }, { itemId: 'rock', commentId: 'c3', userId: 'gone', userName: 'Gone', body: 'ghost' });
    const listed = await store.catalog.listComments(ctx, { itemId: 'rock' });
    expect(listed.map((c) => c.id)).toEqual(['c2', 'c1']);
    expect(listed[0]).toMatchObject({ name: 'Second', body: 'second' });
    expect(await store.catalog.myCommentIds(ctx, { itemId: 'rock', userId: 'u1' })).toEqual(['c1']);
    expect(await store.catalog.deleteComment(ctx, { itemId: 'rock', commentId: 'c1', userId: 'u2' })).toBe(false);
    expect(await store.catalog.deleteComment(ctx, { itemId: 'rock', commentId: 'c1', userId: 'u1' })).toBe(true);
    expect((await store.catalog.listComments(ctx, { itemId: 'rock' })).map((c) => c.id)).toEqual(['c2']);
  });

  it('catalog submissions/offers/priceAt read the committed doc shapes', async () => {
    const { fake, store } = seeded();
    fake.docs.set('users/creator', { name: 'Maker' });
    const sub = {
      id: 'sub1', submitterUserId: 'creator', submitterBeachCode: 'ABC123',
      name: 'Wave Chair', slug: 'wave-chair', description: '', behavior: 'fixed',
      sizeMin: 1, sizeMax: 1, fixedSize: true, proposedPriceCents: 500,
      proposedFrequency: 'shop', frequencyNote: '', assetFormat: 'glb',
      assetFilename: 'chair.glb', assetSize: 3, assetSummary: { parts: 1 },
      hasPreview: false, termsVersion: '2026-11-24', termsAcceptedAt: ctx.now,
      status: 'approved', approvedItem: { name: 'Wave Chair' },
      approvedPriceCents: 500, forSale: true, approvedFrequency: 'shop',
      productId: 'item_wavechair', itemId: 'wavechair', replacementFilename: null,
      adminNote: '', salesCount: 7, totalCreditEarnedCents: 1050,
      reviewedBy: 'admin@test', reviewedAt: ctx.now + 10_000, createdAt: ctx.now,
    };
    fake.docs.set('itemSubmissions/sub1', sub);
    fake.docs.set('itemSubmissions/sub2', { ...sub, id: 'sub2', status: 'pending', productId: null, itemId: null, createdAt: ctx.now + 5000, salesCount: 0 });
    fake.docs.set('submissionProductIds/item_wavechair', { owner: 'sub1' });
    fake.docs.set('submissionProductIds/item_stale', { owner: 'gone' });
    fake.docs.set('itemSubmissions/sub1/priceHistory/0001700000010000_1', { changedAt: ctx.now + 10_000, legacyId: 1, priceCents: 500 });
    fake.docs.set('itemSubmissions/sub1/priceHistory/0001700000020000_2', { changedAt: ctx.now + 20_000, legacyId: 2, priceCents: null });

    expect(await store.catalog.offerForProduct(ctx, { productId: 'item_wavechair', itemId: 'wavechair' }))
      .toMatchObject({ id: 'sub1', submitter_user_id: 'creator', approved_price_cents: 500, status: 'approved' });
    expect(await store.catalog.offerForProduct(ctx, { productId: 'item_wavechair', itemId: 'other' })).toBeNull();
    expect((await store.catalog.offers(ctx)).map((o) => o.id)).toEqual(['sub1']);
    expect(await store.catalog.offerById(ctx, { submissionId: 'sub1' })).toMatchObject({ product_id: 'item_wavechair' });
    expect(await store.catalog.priceAt(ctx, { submissionId: 'sub1', purchasedAt: ctx.now + 15_000 })).toBe(500);
    expect(await store.catalog.priceAt(ctx, { submissionId: 'sub1', purchasedAt: ctx.now + 25_000 })).toBe(0);
    expect(await store.catalog.creatorForItem(ctx, { itemId: 'wavechair' })).toEqual({ name: 'Maker', priceCents: 500 });
    const mine = await store.catalog.creatorSubmissions(ctx, { userId: 'creator' });
    expect(mine.map((r) => r.id)).toEqual(['sub2', 'sub1']);
    expect(mine[1]).toMatchObject({ approved_name: 'Wave Chair', sales_count: 7, total_credit_earned_cents: 1050 });
    expect((await store.catalog.adminSubmissions(ctx, { status: 'pending', offset: 0 })).map((r) => r.id)).toEqual(['sub2']);
    expect(await store.catalog.adminSubmission(ctx, { id: 'sub1' })).toMatchObject({ id: 'sub1', has_preview: false, sales_count: 7 });
    expect(await store.catalog.submissionLink(ctx, { id: 'sub1' })).toEqual({ product_id: 'item_wavechair', item_id: 'wavechair' });
  });

  it('beaches CRUD: create gates on beachCount, sentinel conflict, home flip, listMine', async () => {
    const { fake, store } = seeded();
    fake.docs.set('users/u1', { name: 'Store Tester', creditCents: 0, debtCents: 300, beachCount: 1, created_at: ctx.now });
    fake.docs.set('beaches/b1', {
      ...fake.docs.get('beaches/b1'), home: true, items: {}, sections_rev: 0,
      pier_attached: false, pier_site: false, neighbors: { left: null, right: null },
      stretchEndEligible: true, stretchKey: `${String(ctx.now).padStart(15, '0')}_b1`, publicEligible: true, stars: 0,
    });
    // At allowance: no room.
    expect(await store.beaches.create(ctx, { id: 'b2', ownerId: 'u1', code: 'NEW001', name: 'Second', location: '', allowance: 1 })).toBe('no-room');
    expect(fake.docs.has('beaches/b2')).toBe(false);
    // Under allowance: beach + sentinel + counter in one tx.
    expect(await store.beaches.create(ctx, { id: 'b2', ownerId: 'u1', code: 'NEW001', name: 'Second', location: 'bondi', allowance: 2 })).toBe('created');
    expect(fake.docs.get('beachCodes/NEW001')).toEqual({ beachId: 'b2' });
    expect(await store.beaches.count(ctx, { userId: 'u1' })).toBe(2);
    expect((await store.beaches.byCode(ctx, { code: 'NEW001' }))?.beach_name).toBe('Second');
    // Code collision conflicts for the caller's retry loop.
    await expect(
      store.beaches.create(ctx, { id: 'b3', ownerId: 'u1', code: 'NEW001', name: 'Dupe', location: '', allowance: 9 }),
    ).rejects.toBeInstanceOf(StoreError);
    // Merged over-allowance: 9 owned, allowance 8, still no room.
    fake.docs.set('users/u1', { ...fake.docs.get('users/u1'), beachCount: 9 });
    expect(await store.beaches.create(ctx, { id: 'b3', ownerId: 'u1', code: 'NEW002', name: 'Tenth', location: '', allowance: 8 })).toBe('no-room');
    fake.docs.set('users/u1', { ...fake.docs.get('users/u1'), beachCount: 2 });

    await store.beaches.updateMine(ctx, { userId: 'u1', beachId: 'b2', name: 'Renamed', home: true });
    const mine = await store.beaches.listMine(ctx, { userId: 'u1' });
    expect(mine.map((b) => b.id)).toEqual(['b2', 'b1']);
    expect(mine[0]).toMatchObject({ name: 'Renamed', home: true, location: 'bondi' });
    expect(mine[1].home).toBe(false);
    expect(await store.beaches.resolveMine(ctx, { userId: 'u1' })).toBe('b2');
    expect(await store.beaches.resolveMine(ctx, { userId: 'u1', beachId: 'b1' })).toBe('b1');
    expect(await store.beaches.resolveMine(ctx, { userId: 'someone-else', beachId: 'b1' })).toBeNull();
    expect(await store.accounts.isNewAccount({ now: ctx.now + 1000 }, { userId: 'u1', freeTextAfterMs: 86_400_000 })).toBe(true);
    expect(await store.accounts.isNewAccount({ now: ctx.now + 90_000_000 }, { userId: 'u1', freeTextAfterMs: 86_400_000 })).toBe(false);
    // Missing/invalid account reads as NOT new (PG created_at ?? 0 parity).
    expect(await store.accounts.isNewAccount({ now: ctx.now + 1000 }, { userId: 'ghost', freeTextAfterMs: 86_400_000 })).toBe(false);
    expect(await store.accounts.isNewAccount({ now: ctx.now + 1000 }, { userId: 'a/b', freeTextAfterMs: 86_400_000 })).toBe(false);
  });

  it('shoreWalk follows neighbor denorms, skips non-public, crosses stretches', async () => {
    const { fake, store } = seeded();
    const beach = (id: string, created: number, extra: Record<string, unknown>) => ({
      name: 'Owner', beach_name: id, owner_id: 'u1', code: id.toUpperCase().padEnd(6, '0'),
      created_at: created, location: null, updated_at: created, version: 1,
      on_shore: true, saved: true, pier: false, sections: null,
      rating_count: 0, rating_avg: null, stars: 0, publicEligible: true,
      stretchKey: `${String(created).padStart(15, '0')}_${id}`, ...extra,
    });
    // Stretch 1: a-b-c (b unsaved/private). Stretch 2: d-e, later key.
    fake.docs.set('beaches/a', beach('a', ctx.now, { neighbors: { left: null, right: 'b' }, stretchEndEligible: false }));
    fake.docs.set('beaches/b', beach('b', ctx.now + 1, { saved: false, publicEligible: false, neighbors: { left: 'a', right: 'c' }, stretchEndEligible: false }));
    fake.docs.set('beaches/c', beach('c', ctx.now + 2, { neighbors: { left: 'b', right: null }, stretchEndEligible: true }));
    fake.docs.set('beaches/d', beach('d', ctx.now + 3, { neighbors: { left: null, right: 'e' }, stretchEndEligible: false }));
    fake.docs.set('beaches/e', beach('e', ctx.now + 4, { neighbors: { left: 'd', right: null }, stretchEndEligible: true }));
    const aRow = (await store.beaches.byId(ctx, { beachId: 'a' }))!;
    const walk = await store.readModels.shoreWalk(ctx, { from: aRow, dirs: ['right'], count: 4 });
    expect(walk.right.map((s) => s.id)).toEqual(['b', 'c', 'd', 'e']);
    expect(walk.right.map((s) => s.linked)).toEqual([true, true, false, true]);
    const pub = await store.readModels.shoreWalk(ctx, { from: aRow, dirs: ['right'], count: 3, publicOnly: true });
    expect(pub.right.map((s) => s.id)).toEqual(['c', 'd', 'e']);
    expect(pub.right.map((s) => s.linked)).toEqual([false, false, true]);
    expect((await store.beaches.linkedNeighbor(ctx, { beachId: 'c', side: 'left' }))?.id).toBe('b');
    expect(await store.beaches.linkedNeighbor(ctx, { beachId: 'c', side: 'right' })).toBeNull();
    // Left crossing + wrap: from e, left enters stretch 1 at its
    // right-hand end (c) after d; from a, left crosses to stretch 2's
    // right-hand end (e) and stops once round; from e, right wraps
    // round to stretch 1's left-hand end (a).
    const eRow = (await store.beaches.byId(ctx, { beachId: 'e' }))!;
    const left = await store.readModels.shoreWalk(ctx, { from: eRow, dirs: ['left'], count: 4 });
    expect(left.left.map((s) => s.id)).toEqual(['d', 'c', 'b', 'a']);
    expect(left.left.map((s) => s.linked)).toEqual([true, false, true, true]);
    const leftFromA = await store.readModels.shoreWalk(ctx, { from: aRow, dirs: ['left'], count: 4 });
    expect(leftFromA.left.map((s) => s.id)).toEqual(['e', 'd', 'c', 'b']);
    expect(leftFromA.left.map((s) => s.linked)).toEqual([false, true, false, true]);
    const rightWrap = await store.readModels.shoreWalk(ctx, { from: eRow, dirs: ['right'], count: 4 });
    expect(rightWrap.right.map((s) => s.id)).toEqual(['a', 'b', 'c', 'd']);
    expect(rightWrap.right.map((s) => s.linked)).toEqual([false, true, true, false]);
  });

  it('publicAnchor picks most-starred public; beachRating reads counters + mine', async () => {
    const { fake, store } = seeded();
    const beach = (id: string, extra: Record<string, unknown>) => ({
      name: 'Owner', beach_name: id, owner_id: 'u1', code: id.toUpperCase().padEnd(6, '0'),
      created_at: ctx.now, location: null, updated_at: ctx.now, version: 1,
      on_shore: true, saved: true, pier: false, sections: null,
      rating_count: 0, rating_avg: null, ...extra,
    });
    fake.docs.set('beaches/popular', beach('popular', { publicEligible: true, stars: 10, updated_at: ctx.now }));
    fake.docs.set('beaches/newer', beach('newer', { publicEligible: true, stars: 10, updated_at: ctx.now + 1000 }));
    fake.docs.set('beaches/hidden', beach('hidden', { publicEligible: false, stars: 99, updated_at: ctx.now + 2000 }));
    expect((await store.readModels.publicAnchor(ctx))?.id).toBe('newer');
    // Full stars+updated_at tie: PG's final b.id ASC picks the
    // smallest id; Firestore's implicit __name__ (desc, following
    // updated_at) would pick 'zzz-tie' without the explicit orderBy.
    fake.docs.set('beaches/zzz-tie', beach('zzz-tie', { publicEligible: true, stars: 10, updated_at: ctx.now + 1000 }));
    fake.docs.set('beaches/aaa-tie', beach('aaa-tie', { publicEligible: true, stars: 10, updated_at: ctx.now + 1000 }));
    expect((await store.readModels.publicAnchor(ctx))?.id).toBe('aaa-tie');
    fake.docs.set('beaches/rated', beach('rated', { publicEligible: true, stars: 0, rating_count: 4, rating_avg: 4.25 }));
    fake.docs.set('beaches/rated/ratings/u9', { shells: 5, updatedAt: ctx.now });
    expect(await store.readModels.beachRating(ctx, { beachId: 'rated', raterId: 'u9' }))
      .toEqual({ count: 4, average: 4.3, mine: 5 });
    expect(await store.readModels.beachRating(ctx, { beachId: 'gone' }))
      .toEqual({ count: 0, average: null, mine: null });
  });

  it('catalog: creatorForItem falls through a deleted top creator (PG JOIN parity)', async () => {
    const { fake, store } = seeded();
    fake.docs.set('users/runnerup', { name: 'Runner Up' });
    const sub = (id: string, submitterUserId: string, reviewedAt: number, approvedPriceCents: number) => ({
      id, submitterUserId, status: 'approved', itemId: 'wavechair',
      productId: `item_${id}`, approvedPriceCents, forSale: true,
      reviewedAt, createdAt: reviewedAt,
    });
    // Latest approval's creator is deleted; the live runner-up wins,
    // with the runner-up's price.
    fake.docs.set('itemSubmissions/subTop', sub('subTop', 'gone', ctx.now + 20_000, 900));
    fake.docs.set('itemSubmissions/subNext', sub('subNext', 'runnerup', ctx.now + 10_000, 500));
    expect(await store.catalog.creatorForItem(ctx, { itemId: 'wavechair' }))
      .toEqual({ name: 'Runner Up', priceCents: 500 });
    // All creators deleted: null, as PG's JOIN yields no row.
    fake.docs.delete('users/runnerup');
    expect(await store.catalog.creatorForItem(ctx, { itemId: 'wavechair' })).toBeNull();
  });

  it('catalog: listComments pages past deleted authors to fill 100 visible', async () => {
    const { fake, store } = seeded();
    // 100 newest comments are by a deleted author; 3 older visible ones
    // sit past the first page and must still surface (PG drops the
    // deleted author's rows before LIMIT 100).
    for (let i = 0; i < 100; i++) {
      await store.catalog.addComment({ now: ctx.now + 10_000 + i }, { itemId: 'rock', commentId: `ghost${i}`, userId: 'gone', userName: 'Gone', body: 'ghost' });
    }
    for (let i = 0; i < 3; i++) {
      await store.catalog.addComment({ now: ctx.now + i }, { itemId: 'rock', commentId: `live${i}`, userId: 'u1', userName: 'Store Tester', body: `live ${i}` });
    }
    expect((await store.catalog.listComments(ctx, { itemId: 'rock' })).map((c) => c.id))
      .toEqual(['live2', 'live1', 'live0']);
    await expect(store.catalog.addComment(ctx, { itemId: 'a/b', commentId: 'x', userId: 'u1', userName: 'T', body: 'b' }))
      .rejects.toBeInstanceOf(StoreError);
  });

  it('catalog: adminSubmissions caps offset, offerById null for unlinked', async () => {
    const { fake, store } = seeded();
    fake.docs.set('itemSubmissions/subPending', {
      id: 'subPending', submitterUserId: 'u1', submitterBeachCode: 'ABC123',
      name: 'Pending Chair', status: 'pending', productId: null, itemId: null,
      proposedPriceCents: 500, proposedFrequency: 'shop', createdAt: ctx.now,
    });
    expect((await store.catalog.adminSubmissions(ctx, { status: 'pending', offset: 0 })).map((r) => r.id))
      .toEqual(['subPending']);
    // Past the read-amplification cap the queue reads as ended.
    expect(await store.catalog.adminSubmissions(ctx, { status: 'pending', offset: 1001 })).toEqual([]);
    // Unlinked submission is not an offer (PG returns the null-linked
    // row; matches() rejects it either way).
    expect(await store.catalog.offerById(ctx, { submissionId: 'subPending' })).toBeNull();
  });


  it('payments: web/steam orders, promo claim, gift card (wave 5 shapes)', async () => {
    const { fake, store } = seeded();
    fake.docs.set('users/u1', { creditCents: 0, debtCents: 0 });
    await store.money.createWebOrder(ctx, {
      id: 'order1', userId: 'u1', productId: 'bucks_10', amountCents: 99,
      sandbox: false, creatorSubmissionId: null, promoCode: null, provider: 'stripe',
    });
    await store.money.attachWebOrderProvider(ctx, { orderId: 'order1', providerOrderId: 'cs_1' });
    expect((await store.money.findWebOrder(ctx, { provider: 'stripe', providerOrderId: 'cs_1' }))?.id).toBe('order1');
    expect((await store.money.webOrder(ctx, { orderId: 'order1', userId: 'u2' }))).toBeNull();
    await store.money.dropWebOrder(ctx, { orderId: 'order1' });
    expect(await store.money.findWebOrder(ctx, { provider: 'stripe', providerOrderId: 'cs_1' })).toBeNull();

    const { orderId } = await store.money.createSteamOrder(ctx, {
      userId: 'u1', steamId: '7656', productId: 'bucks_10', amountCents: 99,
      sandbox: false, creatorSubmissionId: null,
    });
    await store.money.attachSteamOrderTrans(ctx, { orderId, transId: 'tx1' });
    expect(await store.money.markSteamOrderRefunded(ctx, { transId: 'tx1' })).toBe(1);
    expect((await store.money.steamOrder(ctx, { orderId, userId: 'u1' }))?.status).toBe('refunded');
    expect(await store.money.markSteamOrderRefunded(ctx, { transId: 'tx1' })).toBe(0);

    fake.docs.set('promoCodes/WAVE5', {
      kind: 'bucks', value: 7, appliesTo: null, maxUses: null, uses: 0,
      active: true, expiresAt: null,
    });
    expect(await store.money.promoPreview(ctx, { userId: 'u1', code: 'WAVE5', productId: 'bucks_10', packBucks: 10 }))
      .toEqual({ bonusCents: 70 });
    expect(await store.money.claimPromo(ctx, { userId: 'u1', code: 'WAVE5', pack: null })).toEqual({ bonusCents: 70 });
    const again = await store.money.claimPromo(ctx, { userId: 'u1', code: 'WAVE5', pack: null });
    expect('error' in again && again.error).toBe('you’ve already used that code');
    expect(fake.docs.get('promoCodes/WAVE5')?.uses).toBe(1);
    expect(fake.docs.has('promoUseClaims/WAVE5_u1')).toBe(true);

    expect(await store.money.issueGiftCard(ctx, {
      id: 'card1', codeHash: 'hash1', amountCents: 155, expiresAt: null, note: '',
    })).toBe('issued');
    expect(await store.money.issueGiftCard(ctx, {
      id: 'card2', codeHash: 'hash1', amountCents: 100, expiresAt: null, note: '',
    })).toBe('hash-collision');
    expect(await store.money.giftCardState(ctx, { codeHash: 'hash1' })).toEqual({ status: 'active', expiresAt: null });
    expect(await store.money.redeemGiftCard(ctx, { userId: 'u1', codeHash: 'hash1' }))
      .toEqual({ creditedCents: 160, creditCents: 230 });
    expect(await store.money.redeemGiftCard(ctx, { userId: 'u1', codeHash: 'hash1' })).toBe('spent');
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

describe('Firestore wave 5 save/editor + inventory reads', () => {
  const SECTION_IDS = ['section-sand', 'section-boardwalk'];
  function seededSave() {
    const fake = new FakeFirestore();
    fake.docs.set('users/u1', { creditCents: 0, debtCents: 0, beachCount: 2 });
    fake.docs.set('users/u1/private/editSession', { token: 'tok-1', createdAt: ctx.now, lastSeenAt: ctx.now });
    fake.docs.set('beaches/b1', {
      name: 'Store Tester', beach_name: 'One', owner_id: 'u1', code: 'SAVE01',
      created_at: ctx.now, location: null, nx: 32, ny: 32, version: 3,
      updated_at: ctx.now, epoch: 1, simulated_until: ctx.now,
      on_shore: true, saved: true, pier: false, sections: 'section-sand',
      sections_rev: 2, pier_attached: false, pier_site: false,
      items: { chair: 1 }, neighbors: { left: null, right: null },
      stretchEndEligible: true, publicEligible: true, stars: 0,
    });
    fake.docs.set('beaches/b1/sand/current', { sand: Buffer.from([9, 8, 7]) });
    fake.docs.set('beaches/b2', {
      name: 'Store Tester', beach_name: 'Two', owner_id: 'u1', code: 'SAVE02',
      created_at: ctx.now, location: null, version: 0, updated_at: null,
      epoch: 0, on_shore: true, saved: false, sections: null, sections_rev: 0,
      pier_attached: true, items: { chair: 2 }, neighbors: { left: null, right: null },
    });
    fake.docs.set('users/u1/inventory/10', {
      itemId: 'chair', quantity: 2, source: 'shop', acquiredAt: ctx.now - 1000, expiresAt: null, unitCents: 150,
    });
    fake.docs.set('users/u1/inventory/11', {
      itemId: 'section-sand', quantity: 2, source: 'shop', acquiredAt: ctx.now, expiresAt: null,
    });
    fake.docs.set('users/u1/inventory/12', {
      itemId: 'pier', quantity: 2, source: 'shop', acquiredAt: ctx.now, expiresAt: null,
    });
    fake.docs.set('users/u1/inventory/13', {
      itemId: 'nautilus', quantity: 1, source: 'pull', acquiredAt: ctx.now - 500, expiresAt: null,
    });
    fake.docs.set('uniqueItems/nautilus', { ownerId: 'u1', foundBy: 'Store Tester', foundAt: ctx.now - 500 });
    return { fake, store: createFirestoreStore(fake as unknown as Firestore) };
  }
  const saveArgs = (over: Record<string, unknown> = {}) => ({
    beachId: 'b1', userId: 'u1', editToken: 'tok-1', leaseHolder: null, leaseTtlMs: 60_000,
    location: 'cove', nx: 32, ny: 32, sand: new Uint8Array([1, 2, 3]),
    items: { chair: 1 }, epoch: 1, ...over,
  });

  it('loadSand pairs metadata with sand/current; missing/unsaved read honestly', async () => {
    const { store } = seededSave();
    const loaded = await store.beaches.loadSand(ctx, { beachId: 'b1' });
    expect(loaded).toMatchObject({ version: 3, epoch: 1, items: { chair: 1 }, nx: 32 });
    expect([...loaded!.sand!]).toEqual([9, 8, 7]);
    // Light probe: metadata without fetching sand/current.
    expect(await store.beaches.loadSand(ctx, { beachId: 'b1', includeSand: false }))
      .toMatchObject({ version: 3, epoch: 1, sand: null });
    expect((await store.beaches.loadSand(ctx, { beachId: 'b2' }))?.sand).toBeNull();
    expect(await store.beaches.loadSand(ctx, { beachId: 'nope' })).toBeNull();
  });

  it('saveSand: fencing read in tx, epoch CAS, over-bag, version bump', async () => {
    const { fake, store } = seededSave();
    expect(await store.beaches.saveSand(ctx, saveArgs({ editToken: 'stale' }))).toEqual({ status: 'fenced' });
    // 2 chairs owned, 2 placed on b2: placing a 2nd here is over-bag
    // (keeping the 1 already here is fine).
    expect(await store.beaches.saveSand(ctx, saveArgs({ items: { chair: 2 } })))
      .toEqual({ status: 'over-bag', short: [{ item: 'chair', need: 2, have: 1 }] });
    expect(await store.beaches.saveSand(ctx, saveArgs({ epoch: 0 }))).toEqual({ status: 'restored' });
    expect(await store.beaches.saveSand(ctx, saveArgs())).toEqual({ status: 'saved', version: 4, epoch: 1 });
    expect(fake.docs.get('beaches/b1')).toMatchObject({ version: 4, location: 'cove', saved: true, simulated_until: ctx.now });
    expect([...(fake.docs.get('beaches/b1/sand/current')!.sand as Buffer)]).toEqual([1, 2, 3]);
    // A claim after the save fences the old token on the next save.
    await store.accounts.claimEditSession(ctx, { userId: 'u1', token: 'tok-2' });
    expect(await store.beaches.saveSand(ctx, saveArgs())).toEqual({ status: 'fenced' });
    expect(await store.beaches.saveSand(ctx, saveArgs({ beachId: 'nope', editToken: 'tok-2', items: {} })))
      .toEqual({ status: 'not-found' });
  });

  it('saveSand lease path + takeLease/giveUpLease/leaseState', async () => {
    const { fake, store } = seededSave();
    const leaseArgs = (holder: string, over: Record<string, unknown> = {}) =>
      saveArgs({ editToken: null, leaseHolder: holder, ...over });
    expect((await store.beaches.saveSand(ctx, leaseArgs('dev-a'))).status).toBe('saved');
    expect(await store.beaches.leaseState(ctx, { beachId: 'b1' }))
      .toEqual({ holder: 'dev-a', expiresAt: ctx.now + 60_000 });
    expect(await store.beaches.saveSand(ctx, leaseArgs('dev-b'))).toEqual({ status: 'leased' });
    // Over-bag renews the holder's lease, as on Postgres.
    expect((await store.beaches.saveSand({ now: ctx.now + 30_000 }, leaseArgs('dev-a', { items: { chair: 9 } }))).status)
      .toBe('over-bag');
    expect((await store.beaches.leaseState(ctx, { beachId: 'b1' }))?.expiresAt).toBe(ctx.now + 90_000);
    expect(await store.beaches.takeLease(ctx, { beachId: 'b1', holder: 'dev-b', force: false, ttlMs: 60_000 }))
      .toEqual({ ok: false });
    expect((await store.beaches.takeLease(ctx, { beachId: 'b1', holder: 'dev-b', force: true, ttlMs: 60_000 })).ok)
      .toBe(true);
    await store.beaches.giveUpLease(ctx, { beachId: 'b1', holder: 'dev-a' });
    expect((await store.beaches.leaseState(ctx, { beachId: 'b1' }))?.holder).toBe('dev-b');
    await store.beaches.giveUpLease(ctx, { beachId: 'b1', holder: 'dev-b' });
    expect(await store.beaches.leaseState(ctx, { beachId: 'b1' })).toBeNull();
    await expect(store.beaches.takeLease(ctx, { beachId: 'nope', holder: 'dev-a', force: false, ttlMs: 1 }))
      .rejects.toBeInstanceOf(StoreError);
    // A lease-path save to a missing beach reads not-found and leaves
    // no dangling lease/sim subdoc behind.
    expect(await store.beaches.saveSand(ctx, leaseArgs('dev-a', { beachId: 'nope' })))
      .toEqual({ status: 'not-found' });
    expect(fake.docs.has('beaches/nope/lease/sim')).toBe(false);
  });

  it('saveSections: rev CAS, fencing, over-bag, denorm + row docs', async () => {
    const { fake, store } = seededSave();
    const args = (over: Record<string, unknown> = {}) => ({
      beachId: 'b1', userId: 'u1', editToken: 'tok-1',
      rows: ['section-sand', 'section-sand'], rev: 2, sectionIds: SECTION_IDS, ...over,
    });
    expect(await store.beaches.saveSections(ctx, args({ editToken: 'stale' }))).toEqual({ status: 'fenced' });
    expect(await store.beaches.saveSections(ctx, args({ rev: 1 }))).toEqual({ status: 'stale-rev' });
    expect(await store.beaches.saveSections(ctx, args({ rows: ['section-boardwalk'] })))
      .toEqual({ status: 'over-bag' });
    // Drifted row docs past the denorm's length (denorm says 1 row)
    // must not survive a save — Postgres DELETEs every row.
    fake.docs.set('beaches/b1/sections/2', { itemId: 'section-sand', ownerId: 'u1', placedAt: ctx.now });
    fake.docs.set('beaches/b1/sections/3', { itemId: 'section-sand', ownerId: 'u1', placedAt: ctx.now });
    expect(await store.beaches.saveSections(ctx, args())).toEqual({ status: 'saved', rev: 3 });
    expect(fake.docs.get('beaches/b1')).toMatchObject({ sections: 'section-sand,section-sand', sections_rev: 3 });
    expect(fake.docs.get('beaches/b1/sections/0')).toMatchObject({ itemId: 'section-sand', ownerId: 'u1' });
    expect(fake.docs.get('beaches/b1/sections/1')).toMatchObject({ itemId: 'section-sand' });
    expect(fake.docs.has('beaches/b1/sections/2')).toBe(false);
    expect(fake.docs.has('beaches/b1/sections/3')).toBe(false);
    // Shrinking deletes stale row docs and clears the denorm.
    expect(await store.beaches.saveSections(ctx, args({ rev: 3, rows: [] }))).toEqual({ status: 'saved', rev: 4 });
    expect(fake.docs.get('beaches/b1')).toMatchObject({ sections: null, sections_rev: 4 });
    expect(fake.docs.has('beaches/b1/sections/0')).toBe(false);
    expect(await store.beaches.sectionCounts(ctx, { userId: 'u1', sectionIds: SECTION_IDS }))
      .toEqual({ owned: { 'section-sand': 2 }, placed: {} });
  });

  it('inventory/bag/validation reads over lots + beach denorms', async () => {
    const { store } = seededSave();
    const bag = await store.economy.inventory(ctx, { userId: 'u1' });
    expect(bag.map((r) => r.item)).toEqual(['chair', 'nautilus', 'section-sand', 'pier']);
    expect(bag[1]).toMatchObject({ foundBy: 'Store Tester' });
    const trade = await store.economy.tradeBag(ctx, { userId: 'u1' });
    expect(trade.uniqueItems).toEqual(['nautilus']);
    expect(trade.lots[0].item).toBe('pier'); // newest first
    expect(await store.economy.ownedCounts(ctx, { userId: 'u1' }))
      .toEqual({ chair: 2, 'section-sand': 2, pier: 2, nautilus: 1 });
    expect(await store.economy.itemsElsewhere(ctx, { userId: 'u1', exceptBeachId: 'b1' }))
      .toEqual({ chair: 2, pier: 1, 'section-sand': 1 });
    expect(await store.economy.placedShort(ctx, { userId: 'u1', beachId: 'b1', placed: { chair: 2 } }))
      .toEqual([{ item: 'chair', need: 2, have: 1 }]);
    expect(await store.beaches.pierCounts(ctx, { userId: 'u1' })).toEqual({ owned: 2, placed: 1 });
    expect(await store.beaches.sectionCounts(ctx, { userId: 'u1', sectionIds: SECTION_IDS }))
      .toEqual({ owned: { 'section-sand': 2 }, placed: { 'section-sand': 1 } });
  });
});

describe('Firestore wave 5 merch queue + admin (fake)', () => {
  function merchSeeded() {
    const fake = new FakeFirestore();
    fake.docs.set('merchOrders/o1', {
      status: 'open', userId: 'u1', stripeSession: 'cs_1', paymentIntent: null,
      subtotalCents: 2000, shippingCents: 500, totalCents: null, taxCents: null,
      email: 'buyer@test', recipient: null, claim: null, claimedAt: null,
      printfulId: null, tracking: null, createdAt: ctx.now, paidAt: null,
      sentAt: null, confirmedAt: null, shippedAt: null, refundedAt: null,
    });
    fake.docs.set('merchOrders/o1/lines/1', {
      legacyId: 1, product: 'tee', label: 'M', choice: { size: 'M' }, parts: null,
      quantity: 1, unitCents: 2000, beachName: null, printKey: null,
    });
    fake.docs.set('users/u1', { name: 'Tester', sessionGeneration: 0 });
    return { fake, store: createFirestoreStore(fake as unknown as Firestore) };
  }

  it('merch queue: paid once + intent sentinel, claim lease, mark, tick sweep, refund', async () => {
    const { fake, store } = merchSeeded();
    const paidArgs = {
      orderId: 'o1', stripeSession: 'cs_1', paymentIntent: 'pi_1',
      totalCents: 2500, taxCents: 0, email: null, recipient: { name: 'Buyer' },
    };
    expect(await store.merch.markPaid(ctx, { ...paidArgs, stripeSession: 'cs_wrong' })).toBe(false);
    expect(await store.merch.markPaid(ctx, paidArgs)).toBe(true);
    expect(await store.merch.markPaid(ctx, paidArgs)).toBe(false);
    expect(await store.merch.orderIdForPaymentIntent(ctx, { paymentIntent: 'pi_1' })).toBe('o1');
    expect(await store.merch.paidQueue(ctx)).toEqual(['o1']);
    expect((await store.merch.order(ctx, { orderId: 'o1' }))?.lines).toHaveLength(1);

    const claimed = await store.merch.claimForSend(ctx, { orderId: 'o1', claimToken: 'claim-a' });
    expect(claimed).toMatchObject({ id: 'o1', status: 'sending', claim: 'claim-a' });
    expect(await store.merch.claimForSend(ctx, { orderId: 'o1', claimToken: 'claim-b' })).toBeNull();
    expect(await store.merch.markSent(ctx, { orderId: 'o1', claimToken: 'claim-b', printfulId: 42 })).toBe(false);

    // Stale lease recovers; fresh claim completes through ship.
    expect(await store.merch.recoverStaleClaims(ctx, { staleBefore: ctx.now + 1 })).toEqual(['o1']);
    expect(fake.docs.get('merchOrders/o1')).toMatchObject({ status: 'paid', claim: null });
    await store.merch.claimForSend(ctx, { orderId: 'o1', claimToken: 'claim-c' });
    expect(await store.merch.markSent(ctx, { orderId: 'o1', claimToken: 'claim-c', printfulId: 42 })).toBe(true);
    expect(await store.merch.unconfirmedSends(ctx, { staleBefore: ctx.now + 1 })).toEqual(['o1']);
    await store.merch.markConfirmed(ctx, { orderId: 'o1' });
    expect(await store.merch.unconfirmedSends(ctx, { staleBefore: ctx.now + 1 })).toEqual([]);
    await store.merch.markShipped(ctx, { orderId: 'o1', tracking: { carrier: 'UPS', number: '1Z', url: null } });
    expect(await store.merch.markRefunded(ctx, { orderId: 'o1' })).toBe('refunded');
    expect(await store.merch.markRefunded(ctx, { orderId: 'o1' })).toBeNull();
  });

  it('merch expired then late paid; refund before sent cancels; shoreUser chain', async () => {
    const { fake, store } = merchSeeded();
    await store.merch.markExpired(ctx, { orderId: 'o1', stripeSession: 'cs_1' });
    expect(fake.docs.get('merchOrders/o1')?.status).toBe('expired');
    expect(await store.merch.markPaid(ctx, {
      orderId: 'o1', stripeSession: 'cs_1', paymentIntent: null,
      totalCents: 2000, taxCents: null, email: null, recipient: null,
    })).toBe(true);
    expect(await store.merch.markRefunded(ctx, { orderId: 'o1' })).toBe('canceled');

    fake.docs.set('sessions/sess1', { userId: 'u1', expiresAt: ctx.now + 10_000, sessionGeneration: 0 });
    fake.docs.set('itemSubmissionSessions/shore1', { sessionHash: 'sess1', expiresAt: ctx.now + 10_000 });
    expect(await store.merch.shoreUser(ctx, { tokenHash: 'shore1' })).toEqual({ id: 'u1', name: 'Tester' });
    expect(await store.merch.shoreUser({ now: ctx.now + 20_000 }, { tokenHash: 'shore1' })).toBeNull();
  });

  it('merch claim/refund return null when a tx re-run no-ops (stale outer-let)', async () => {
    const { fake, store } = merchSeeded();
    const flip = (status: string | null) => () => {
      if (status === null) fake.docs.delete('merchOrders/o1');
      else fake.docs.set('merchOrders/o1', { ...fake.docs.get('merchOrders/o1'), status });
    };
    // Attempt 1 reads paid and claims; the race winner cancels before
    // attempt 2, which no-ops — the stale claim must not be returned.
    fake.docs.set('merchOrders/o1', { ...fake.docs.get('merchOrders/o1'), status: 'paid' });
    fake.rerunOnce = true;
    fake.onRerun = flip('canceled');
    expect(await store.merch.claimForSend(ctx, { orderId: 'o1', claimToken: 'claim-a' })).toBeNull();
    expect(fake.docs.get('merchOrders/o1')).toMatchObject({ status: 'canceled', claim: null });

    // Same shape for markRefunded, including the doc-deleted path
    // (decide never runs on attempt 2).
    fake.docs.set('merchOrders/o1', { ...fake.docs.get('merchOrders/o1'), status: 'paid' });
    fake.rerunOnce = true;
    fake.onRerun = flip('refunded');
    expect(await store.merch.markRefunded(ctx, { orderId: 'o1' })).toBeNull();
    fake.docs.set('merchOrders/o1', { ...fake.docs.get('merchOrders/o1'), status: 'paid' });
    fake.rerunOnce = true;
    fake.onRerun = flip(null);
    expect(await store.merch.markRefunded(ctx, { orderId: 'o1' })).toBeNull();
    expect(fake.docs.has('merchOrders/o1')).toBe(false);
  });

  it('admin audit append and note suspension toggle with hide + audit', async () => {
    const { fake, store } = merchSeeded();
    fake.docs.set('notes/n1', { fromId: 'u1', toId: 'u2', body: 'hi', hiddenAt: null, legacyId: 1 });
    fake.docs.set('notes/n2', { fromId: 'u1', toId: 'u2', body: 'again', hiddenAt: ctx.now - 1, legacyId: 2 });
    const until = ctx.now + 7 * 86_400_000;
    expect(await store.admin.suspendNotes(ctx, { userId: 'ghost', until, hide: true, actor: 'admin@test', days: 7 }))
      .toBe('not-found');
    expect(await store.admin.suspendNotes(ctx, { userId: 'u1', until, hide: true, actor: 'admin@test', days: 7 }))
      .toEqual({ hidden: 1 });
    expect(fake.docs.get('users/u1')?.notesSuspendedUntil).toBe(until);
    expect(fake.docs.get('notes/n1')?.hiddenAt).toBe(ctx.now);
    expect(await store.admin.liftNotes(ctx, { userId: 'u1', actor: 'admin@test' })).toBe('lifted');
    expect(fake.docs.get('users/u1')?.notesSuspendedUntil).toBeNull();
    const actions = [...fake.docs.entries()]
      .filter(([p]) => p.startsWith('adminAudit/'))
      .map(([, d]) => d.action)
      .sort();
    expect(actions).toEqual(['notes.lift', 'notes.suspend']);
  });
});

describe('Firestore BeechStore wave 6 gameplay: pets', () => {
  function petSeeded() {
    const { fake, store } = seeded();
    fake.docs.set('users/u2', { creditCents: 0, debtCents: 0 });
    fake.docs.set('users/u1/inventory/11', {
      itemId: 'crab-treat', quantity: 2, source: 'shop', acquiredAt: ctx.now - 1000,
      expiresAt: null, purchaseId: null, unitCents: null, royaltyRef: null,
    });
    fake.docs.set('users/u1/inventory/12', {
      itemId: 'pet-crab', quantity: 1, source: 'shop', acquiredAt: ctx.now - 1000,
      expiresAt: null, purchaseId: null, unitCents: null, royaltyRef: null,
    });
    return { fake, store };
  }

  it('toss/return snack on a pet-less beach grows then undoes the wild bond', async () => {
    const { fake, store } = petSeeded();
    expect(await store.pets.beachPet(ctx, { beachId: 'b1' })).toBeNull();
    const fed = await store.pets.tossSnack(ctx, { beachId: 'b1', userId: 'u1', userName: 'Owner', species: 'crab' });
    expect(fed).toMatchObject({ remaining: 1, bond: { feedCount: 1, ready: false } });
    expect(fake.docs.get('beaches/b1/snack/current')).toMatchObject({ userId: 'u1', wildSpecies: 'crab' });
    const back = await store.pets.returnSnack({ now: ctx.now + 1000 }, { beachId: 'b1', userId: 'u1' });
    expect(back).toMatchObject({ remaining: 2, pet: null, bond: { feedCount: 0 } });
    expect(fake.docs.has('beaches/b1/snack/current')).toBe(false);
    expect(fake.docs.get('users/u1/inventory/11')?.quantity).toBe(2);
  });

  it('adopt shop, visitor free feed + owner inbox, stow/place with counter ids', async () => {
    const { fake, store } = petSeeded();
    const adopted = await store.pets.adopt(ctx, { beachId: 'b1', userId: 'u1', species: 'crab', name: 'Pinch', mode: 'shop' });
    expect(adopted).toMatchObject({ ok: true, pet: { name: 'Pinch', source: 'shop', fedCount: 1 } });
    expect(fake.docs.get('users/u1/inventory/12')?.quantity).toBe(0);
    expect(await store.pets.adopt(ctx, { beachId: 'b1', userId: 'u1', species: 'crab', name: 'Two', mode: 'shop' }))
      .toMatchObject({ ok: false, status: 409 });

    const visit = await store.pets.visitorFeed({ now: ctx.now + 1000 }, { beachId: 'b1', visitorId: 'u2', visitorName: 'Visitor' });
    expect(visit).toMatchObject({ ok: true, usedFood: false, pet: { fedCount: 2 } });
    expect(await store.pets.hasVisitorFedToday({ now: ctx.now + 2000 }, { beachId: 'b1', visitorId: 'u2' })).toBe(true);
    const inbox = [...fake.docs.entries()].filter(([p]) => p.startsWith('users/u1/inbox/'));
    expect(inbox).toHaveLength(1);
    expect(inbox[0][1]).toMatchObject({ kind: 'pet_fed', actorId: 'u2' });
    expect(fake.docs.get('users/u1')?.unreadInboxCount).toBe(1);
    // second feed today: no treats -> 409, nothing written
    expect(await store.pets.visitorFeed({ now: ctx.now + 3000 }, { beachId: 'b1', visitorId: 'u2', visitorName: 'Visitor' }))
      .toMatchObject({ ok: false, status: 409, freeUsedToday: true });
    expect(await store.pets.recentFeeders(ctx, { beachId: 'b1', ownerId: 'u1' }))
      .toEqual([{ name: 'Visitor', at: ctx.now + 1000 }]);

    const stowed = await store.pets.stow({ now: ctx.now + 5000 }, { beachId: 'b1', userId: 'u1' });
    expect(stowed).toMatchObject({ id: 1, name: 'Pinch', fedCount: 2 });
    expect(fake.docs.get('users/u1')?.petBagNextId).toBe(2);
    expect(await store.pets.bag(ctx, { userId: 'u1' })).toEqual([stowed]);
    const placed = await store.pets.place({ now: ctx.now + 6000 }, { petId: 1, beachId: 'b1', userId: 'u1' });
    expect(placed).toMatchObject({ ok: true, pet: { name: 'Pinch', fedCount: 2 } });
    expect(await store.pets.bag(ctx, { userId: 'u1' })).toEqual([]);
  });

  it('bonus treat grants consolidate into one deterministic lot; consume decrements oldest', async () => {
    const { fake, store } = petSeeded();
    await store.pets.grantBonusTreat(ctx, { userId: 'u1' });
    await store.pets.grantBonusTreat({ now: ctx.now + 1 }, { userId: 'u1' });
    const pullLots = [...fake.docs.entries()]
      .filter(([p, d]) => p.startsWith('users/u1/inventory/') && d.source === 'pull');
    expect(pullLots).toHaveLength(1);
    expect(pullLots[0][1].quantity).toBe(2);
    expect(await store.pets.countConsumable(ctx, { userId: 'u1', itemId: 'crab-treat' })).toBe(4);
    expect(await store.pets.consumeItem(ctx, { userId: 'u1', itemId: 'crab-treat' }))
      .toMatchObject({ ok: true, remaining: 3, rowId: 11 });
  });

  it('bagTotals: present map moves by delta, absent map stays absent', async () => {
    const present = petSeeded();
    present.fake.docs.set('users/u1', {
      creditCents: 0, debtCents: 300, bagTotals: { 'crab-treat': 2, 'pet-crab': 1 },
    });
    await present.store.pets.tossSnack(ctx, { beachId: 'b1', userId: 'u1', userName: 'Owner', species: 'crab' });
    expect(present.fake.docs.get('users/u1')?.bagTotals).toEqual({ 'crab-treat': 1, 'pet-crab': 1 });
    await present.store.pets.returnSnack({ now: ctx.now + 1000 }, { beachId: 'b1', userId: 'u1' });
    expect(present.fake.docs.get('users/u1')?.bagTotals).toEqual({ 'crab-treat': 2, 'pet-crab': 1 });
    await present.store.pets.grantBonusTreat({ now: ctx.now + 2000 }, { userId: 'u1' });
    expect(present.fake.docs.get('users/u1')?.bagTotals).toEqual({ 'crab-treat': 3, 'pet-crab': 1 });
    await present.store.pets.adopt({ now: ctx.now + 3000 }, { beachId: 'b1', userId: 'u1', species: 'crab', name: 'Pinch', mode: 'shop' });
    expect(present.fake.docs.get('users/u1')?.bagTotals).toEqual({ 'crab-treat': 3, 'pet-crab': 0 });

    const absent = petSeeded();
    await absent.store.pets.tossSnack(ctx, { beachId: 'b1', userId: 'u1', userName: 'Owner', species: 'crab' });
    await absent.store.pets.returnSnack({ now: ctx.now + 1000 }, { beachId: 'b1', userId: 'u1' });
    await absent.store.pets.grantBonusTreat({ now: ctx.now + 2000 }, { userId: 'u1' });
    await absent.store.pets.adopt({ now: ctx.now + 3000 }, { beachId: 'b1', userId: 'u1', species: 'crab', name: 'Pinch', mode: 'shop' });
    expect(absent.fake.docs.get('users/u1')).not.toHaveProperty('bagTotals');
  });

  it('befriend adopt clears bond + snack; toss to resident pet and return undoes the feed', async () => {
    const { fake, store } = petSeeded();
    // crab threshold is 5: one short, befriend is refused
    fake.docs.set('beaches/b1/wildFeed/crab', { feedCount: 4, updatedAt: ctx.now - 1000 });
    expect(await store.pets.adopt(ctx, { beachId: 'b1', userId: 'u1', species: 'crab', name: 'Wild', mode: 'befriend' }))
      .toMatchObject({ ok: false, status: 409 });
    const tossed = await store.pets.tossSnack(ctx, { beachId: 'b1', userId: 'u1', userName: 'Owner', species: 'crab' });
    expect(tossed).toMatchObject({ remaining: 1, bond: { feedCount: 5, ready: true } });
    const adopted = await store.pets.adopt({ now: ctx.now + 1000 }, { beachId: 'b1', userId: 'u1', species: 'crab', name: 'Wild', mode: 'befriend' });
    expect(adopted).toMatchObject({ ok: true, pet: { name: 'Wild', source: 'befriended', fedCount: 1, lastFedAt: ctx.now + 1000 } });
    expect(fake.docs.has('beaches/b1/wildFeed/crab')).toBe(false);
    expect(fake.docs.has('beaches/b1/snack/current')).toBe(false);
    expect(await store.pets.bondProgress(ctx, { beachId: 'b1', species: 'crab' })).toMatchObject({ feedCount: 0 });

    // toss to the resident pet feeds it; return undoes that feed
    const fed = await store.pets.tossSnack({ now: ctx.now + 2000 }, { beachId: 'b1', userId: 'u1', userName: 'Owner', species: 'crab' });
    expect(fed).toMatchObject({ remaining: 0, pet: { fedCount: 2, lastFedAt: ctx.now + 2000 } });
    expect(fake.docs.get('beaches/b1/snack/current')).toMatchObject({ wildSpecies: null, petPrevFedAt: ctx.now + 1000 });
    const back = await store.pets.returnSnack({ now: ctx.now + 3000 }, { beachId: 'b1', userId: 'u1' });
    expect(back).toMatchObject({ remaining: 1, pet: { fedCount: 1, lastFedAt: ctx.now + 1000 } });
    expect(fake.docs.has('beaches/b1/snack/current')).toBe(false);
    expect(fake.docs.get('users/u1/inventory/11')?.quantity).toBe(1);
    const logs = [...fake.docs.keys()].filter((p) => p.startsWith('beaches/b1/petFeedLog/'));
    expect(logs).toHaveLength(0);
  });

  it('visitor paid feed, rename/appearance/home on beach and bag pets', async () => {
    const { fake, store } = petSeeded();
    await store.pets.adopt(ctx, { beachId: 'b1', userId: 'u1', species: 'crab', name: 'Pinch', mode: 'shop' });
    const free = await store.pets.visitorFeed({ now: ctx.now + 1000 }, { beachId: 'b1', visitorId: 'u2', visitorName: 'Visitor' });
    expect(free).toMatchObject({ ok: true, usedFood: false, pet: { fedCount: 2 } });
    fake.docs.set('users/u2/inventory/21', {
      itemId: 'crab-treat', quantity: 1, source: 'shop', acquiredAt: ctx.now - 1000,
      expiresAt: null, purchaseId: null, unitCents: null, royaltyRef: null,
    });
    const paid = await store.pets.visitorFeed({ now: ctx.now + 2000 }, { beachId: 'b1', visitorId: 'u2', visitorName: 'Visitor' });
    expect(paid).toMatchObject({ ok: true, usedFood: true, remaining: 0, freeUsedToday: true, pet: { fedCount: 3 } });
    expect(fake.docs.get('users/u2/inventory/21')?.quantity).toBe(0);
    const inbox = [...fake.docs.entries()].filter(([p]) => p.startsWith('users/u1/inbox/'));
    expect(inbox).toHaveLength(2);
    expect(fake.docs.get('users/u1')?.unreadInboxCount).toBe(2);

    const look = { v: 1, body: 'chubby-round', face: 'short-stalks', detail: 'round-pincers', palette: 'peach' };
    expect(await store.pets.renameBeachPet(ctx, { beachId: 'b1', name: 'Snap' })).toMatchObject({ name: 'Snap' });
    expect(await store.pets.updateBeachAppearance(ctx, { beachId: 'b1', appearance: look }))
      .toMatchObject({ appearance: look });
    expect(await store.pets.setHome(ctx, { beachId: 'b1', home: { x: 1.5, z: -2 } }))
      .toMatchObject({ home: { x: 1.5, z: -2 } });
    expect(await store.pets.setHome(ctx, { beachId: 'b1', home: null })).toMatchObject({ home: null });

    const stowed = await store.pets.stow({ now: ctx.now + 5000 }, { beachId: 'b1', userId: 'u1' });
    expect(stowed).toMatchObject({ name: 'Snap', appearance: look, fedCount: 3 });
    expect(await store.pets.renameBagPet(ctx, { petId: stowed!.id, userId: 'u1', name: 'Baggy' }))
      .toMatchObject({ name: 'Baggy' });
    const bagLook = { ...look, palette: 'dune' };
    expect(await store.pets.updateBagAppearance(ctx, { petId: stowed!.id, userId: 'u1', appearance: bagLook }))
      .toMatchObject({ appearance: bagLook });
    expect(await store.pets.renameBagPet(ctx, { petId: 999, userId: 'u1', name: 'Nope' })).toBeNull();
  });

  it('return-snack shop fallback gets its own fresh lot, never consolidates', async () => {
    const { fake, store } = petSeeded();
    // snack's original lot is gone; an identical shop/null lot exists
    fake.docs.set('beaches/b1/snack/current', {
      userId: 'u1', inventoryLotId: 999, tossedAt: ctx.now, wildSpecies: 'crab', petPrevFedAt: null,
    });
    const back = await store.pets.returnSnack({ now: ctx.now + 1000 }, { beachId: 'b1', userId: 'u1' });
    expect(back).toMatchObject({ remaining: 3 });
    // existing lot untouched: quantity and acquiredAt preserved
    expect(fake.docs.get('users/u1/inventory/11')).toMatchObject({ quantity: 2, acquiredAt: ctx.now - 1000 });
    const fresh = [...fake.docs.entries()]
      .filter(([p, d]) => p.startsWith('users/u1/inventory/lot_') && d.source === 'shop');
    expect(fresh).toHaveLength(1);
    expect(fresh[0][1]).toMatchObject({ itemId: 'crab-treat', quantity: 1, acquiredAt: ctx.now + 1000, unitCents: null });
    // a second fallback return mints another lot, not a merge into the first
    fake.docs.set('beaches/b1/snack/current', {
      userId: 'u1', inventoryLotId: 998, tossedAt: ctx.now + 2000, wildSpecies: 'crab', petPrevFedAt: null,
    });
    await store.pets.returnSnack({ now: ctx.now + 3000 }, { beachId: 'b1', userId: 'u1' });
    const fresh2 = [...fake.docs.entries()]
      .filter(([p, d]) => p.startsWith('users/u1/inventory/lot_') && d.source === 'shop');
    expect(fresh2).toHaveLength(2);
    expect(fresh2.every(([, d]) => d.quantity === 1)).toBe(true);
  });

  it('consume tie-break: migrated numeric lot before lot_… at same acquiredAt', async () => {
    const { fake, store } = petSeeded();
    fake.docs.set('users/u1/inventory/lot_abc', {
      itemId: 'crab-treat', quantity: 1, source: 'pull', acquiredAt: ctx.now - 1000,
      expiresAt: null, purchaseId: null, unitCents: null, royaltyRef: null,
    });
    // lot 11 (numeric, qty 2) and lot_abc share acquiredAt: numeric first
    expect(await store.pets.consumeItem(ctx, { userId: 'u1', itemId: 'crab-treat' }))
      .toMatchObject({ ok: true, rowId: 11 });
    expect(fake.docs.get('users/u1/inventory/lot_abc')?.quantity).toBe(1);
  });

  it('stow without a seeded counter mints past existing bag pets', async () => {
    const { fake, store } = petSeeded();
    fake.docs.set('users/u1/petBag/7', {
      legacyId: 7, species: 'crab', name: 'Old', variant: 0, appearance: null,
      source: 'befriended', fedCount: 3, hungerMs: 0, createdAt: ctx.now - 1000,
    });
    await store.pets.adopt(ctx, { beachId: 'b1', userId: 'u1', species: 'crab', name: 'Pinch', mode: 'shop' });
    const stowed = await store.pets.stow({ now: ctx.now + 1000 }, { beachId: 'b1', userId: 'u1' });
    expect(stowed).toMatchObject({ id: 8, name: 'Pinch' });
    expect(fake.docs.get('users/u1/petBag/7')?.name).toBe('Old');
    expect(fake.docs.get('users/u1')?.petBagNextId).toBe(9);

    // user doc missing entirely: the PG pet_bag FK guard throws
    // not-found instead of minting under a nonexistent user
    const ghost = petSeeded();
    ghost.fake.docs.delete('users/u1');
    ghost.fake.docs.set('users/u1/petBag/3', {
      legacyId: 3, species: 'crab', name: 'Old', variant: 0, appearance: null,
      source: 'befriended', fedCount: 3, hungerMs: 0, createdAt: ctx.now - 1000,
    });
    const petDoc = {
      species: 'crab', name: 'Pinch', variant: 0, appearance: null, source: 'shop',
      lastFedAt: ctx.now, lastFedBy: 'u1', fedCount: 1, createdAt: ctx.now, homeX: null, homeZ: null,
    };
    ghost.fake.docs.set('beaches/b1/pet/current', petDoc);
    const err = await ghost.store.pets.stow({ now: ctx.now + 1000 }, { beachId: 'b1', userId: 'u1' })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(StoreError);
    expect((err as StoreError).kind).toBe('not-found');
    expect(ghost.fake.docs.get('beaches/b1/pet/current')?.name).toBe('Pinch');
    expect(ghost.fake.docs.get('users/u1/petBag/3')?.name).toBe('Old');
    expect(ghost.fake.docs.has('users/u1')).toBe(false);
  });

  it('stow for a missing user throws not-found and writes nothing (PG pet_bag FK)', async () => {
    const { fake, store } = petSeeded();
    fake.docs.set('beaches/b1/pet/current', {
      species: 'crab', name: 'Pinch', variant: 0, appearance: null, source: 'shop',
      lastFedAt: ctx.now, lastFedBy: 'u1', fedCount: 1, createdAt: ctx.now, homeX: null, homeZ: null,
    });
    const err = await store.pets.stow(ctx, { beachId: 'b1', userId: 'ghost' }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(StoreError);
    expect((err as StoreError).kind).toBe('not-found');
    // Pet still resident; no bag pet minted under the nonexistent user.
    expect(fake.docs.has('beaches/b1/pet/current')).toBe(true);
    expect([...fake.docs.keys()].filter((p) => p.startsWith('users/ghost'))).toHaveLength(0);
  });

  it('leaderboard gap closed in gaps wave (contract below)', async () => {
    expect(FIRESTORE_NOT_IMPLEMENTED_COMMANDS).not.toContain('readModels.leaderboard');
  });
});

describe('Firestore wave 7 push + live + shore', () => {
  // Midday UTC: outside quiet hours (shared ctx is 22:13 UTC).
  const pctx = { now: Date.UTC(2023, 10, 14, 17) };
  const HOUR = 3_600_000;

  function pushSeeded() {
    const fake = new FakeFirestore();
    fake.docs.set('users/u1', { name: 'Uma', inboxSeq: 1, unreadInboxCount: 1 });
    fake.docs.set('users/u2', { name: 'Vic', inboxSeq: 0, unreadInboxCount: 0 });
    fake.docs.set('sessions/hash1', { userId: 'u1', expiresAt: pctx.now + 86_400_000 });
    fake.docs.set('sessions/hash2', { userId: 'u2', expiresAt: pctx.now + 86_400_000 });
    // Explicit null pushedAt: real Firestore where('pushedAt','==',null)
    // excludes docs missing the field (field-presence obligation).
    fake.docs.set('users/u1/inbox/e1', {
      kind: 'visit', actorId: 'u2', beachId: null, day: null, payload: {},
      seq: 1, count: 1, createdAt: pctx.now - 1000, readAt: null, pushedAt: null,
    });
    return { fake, store: createFirestoreStore(fake as unknown as Firestore) };
  }
  const sub = (userId: string, sessionHash: string, endpoint: string) => ({
    userId, sessionHash, platform: 'web', endpoint,
    p256dh: 'pk', auth: 'au', tz: 'UTC', maxDevices: 8,
  });

  it('subscribe generation 0 then rebind bump; prefs; claim/recheck/complete', async () => {
    const { fake, store } = pushSeeded();
    await store.comms.subscribePush(pctx, sub('u1', 'hash1', 'https://push.example/1'));
    const [path] = [...fake.docs.keys()].filter((p) => p.startsWith('pushSubscriptions/'));
    expect(fake.docs.get(path)?.generation).toBe(0);
    await store.comms.subscribePush(pctx, sub('u2', 'hash2', 'https://push.example/1'));
    expect(fake.docs.get(path)?.generation).toBe(1);
    expect(fake.docs.get(path)?.userId).toBe('u2');
    await store.comms.subscribePush(pctx, sub('u1', 'hash1', 'https://push.example/2'));
    expect(await store.comms.notifyPrefs(pctx, { userId: 'u1' })).toEqual({
      gifts: true, neighbors: true, invites: true, beach: true, news: true,
    });
    await store.comms.setNotifyPrefs(pctx, { userId: 'u1', patch: { beach: false } });
    expect((await store.comms.notifyPrefs(pctx, { userId: 'u1' })).beach).toBe(false);
    expect(fake.docs.has('users/u1/private/pushState')).toBe(true);
    const claimed = await store.comms.claimPush(pctx, { userId: 'u1', claimId: 'claim-1' });
    expect(claimed.claim?.ids).toEqual(['1']);
    expect(fake.docs.get('users/u1/inbox/e1')?.pushedAt).toBe(pctx.now);
    const recheck = await store.comms.recheckPush(pctx, {
      userId: 'u1', claimId: 'claim-1', claimAt: claimed.claim!.at, ids: claimed.claim!.ids,
    });
    expect(recheck.status).toBe('dispatch');
    if (recheck.status !== 'dispatch') throw new Error('unreachable');
    expect(recheck.targets).toHaveLength(1);
    expect(recheck.rows).toEqual([{ kind: 'visit', name: 'Vic' }]);
    await store.comms.completePush(pctx, {
      userId: 'u1', claimId: 'claim-1',
      counts: { submitted: 1, gone: 0, failed: 0, unknown: 0 }, goneTargets: [],
    });
    expect(fake.docs.get('users/u1/pushClaims/claim-1')?.state).toBe('done');
    expect(fake.docs.get('users/u1/pushClaims/claim-1')?.targets).toEqual([]);
    expect(fake.docs.get('users/u1/private/pushState')?.claimId).toBeNull();
  });

  it('D1: block, mute, or unsubscribe between claim and recheck abandons', async () => {
    for (const mode of ['block', 'mute', 'unsubscribe'] as const) {
      const { fake, store } = pushSeeded();
      await store.comms.subscribePush(pctx, sub('u1', 'hash1', 'https://push.example/d1'));
      const claimed = await store.comms.claimPush(pctx, { userId: 'u1', claimId: 'claim-d1' });
      expect(claimed.claim).not.toBeNull();
      if (mode === 'block') await store.comms.block(pctx, { userId: 'u1', blockedId: 'u2' });
      if (mode === 'mute') await store.comms.setNotifyPrefs(pctx, { userId: 'u1', patch: { gifts: false } });
      if (mode === 'unsubscribe') {
        await store.comms.unsubscribePush(pctx, { userId: 'u1', endpoint: 'https://push.example/d1' });
      }
      const recheck = await store.comms.recheckPush(pctx, {
        userId: 'u1', claimId: 'claim-d1', claimAt: claimed.claim!.at, ids: claimed.claim!.ids,
      });
      expect(recheck).toEqual({ status: 'abandoned', transitioned: true });
      expect(fake.docs.get('users/u1/private/pushState')?.claimId).toBeNull();
      expect(fake.docs.get('users/u1/pushClaims/claim-d1')?.state).toBe('abandoned');
    }
  });

  it('stale recovery once, generation-bound gone cleanup, candidates stale-first', async () => {
    const { fake, store } = pushSeeded();
    await store.comms.subscribePush(pctx, sub('u1', 'hash1', 'https://push.example/stale'));
    const first = await store.comms.claimPush(pctx, { userId: 'u1', claimId: 'claim-old' });
    expect(first.claim).not.toBeNull();
    fake.docs.set('users/u1/inbox/e2', {
      kind: 'visit', actorId: 'u2', beachId: null, day: null, payload: {},
      seq: 2, count: 1, createdAt: pctx.now + 2 * HOUR - 1000, readAt: null, pushedAt: null,
    });
    fake.docs.set('users/u1', { ...fake.docs.get('users/u1'), inboxSeq: 2 });
    const candidates = await store.comms.pushCandidates({ now: pctx.now + 2 * HOUR }, { limit: 10 });
    expect(candidates[0]).toBe('u1');
    const next = await store.comms.claimPush(
      { now: pctx.now + 2 * HOUR }, { userId: 'u1', claimId: 'claim-new' });
    expect(next.recoveredClaimId).toBe('claim-old');
    expect(next.lost).toBe(1);
    expect(fake.docs.get('users/u1/pushClaims/claim-old')?.state).toBe('lost');
    const recheck = await store.comms.recheckPush({ now: pctx.now + 2 * HOUR }, {
      userId: 'u1', claimId: 'claim-new', claimAt: next.claim!.at, ids: next.claim!.ids,
    });
    if (recheck.status !== 'dispatch') throw new Error('expected dispatch');
    // Rebind before complete: gone cleanup at the old generation spares it.
    await store.comms.subscribePush({ now: pctx.now + 2 * HOUR }, sub('u2', 'hash2', 'https://push.example/stale'));
    await store.comms.completePush({ now: pctx.now + 2 * HOUR }, {
      userId: 'u1', claimId: 'claim-new',
      counts: { submitted: 0, gone: 1, failed: 0, unknown: 0 }, goneTargets: recheck.targets,
    });
    const subs = [...fake.docs.values()].filter((d) => d.endpoint === 'https://push.example/stale');
    expect(subs).toHaveLength(1);
    expect(subs[0].userId).toBe('u2');
    // Delete + recreate resets generation to 0 under the same doc
    // id; the stale gone target's createdAt incarnation spares it.
    await store.comms.unsubscribePush(
      { now: pctx.now + 2 * HOUR }, { userId: 'u2', endpoint: 'https://push.example/stale' });
    await store.comms.subscribePush(
      { now: pctx.now + 3 * HOUR }, sub('u1', 'hash1', 'https://push.example/stale'));
    await store.comms.completePush({ now: pctx.now + 3 * HOUR }, {
      userId: 'u1', claimId: 'claim-new',
      counts: { submitted: 0, gone: 1, failed: 0, unknown: 0 }, goneTargets: recheck.targets,
    });
    const recreated = [...fake.docs.values()].filter((d) => d.endpoint === 'https://push.example/stale');
    expect(recreated).toHaveLength(1);
    expect(recreated[0].generation).toBe(0);
    expect(recreated[0].userId).toBe('u1');
  });

  it('claim drain bound accounts for a prior claim; ambient claim past the bound fails retryable', async () => {
    const seedDue = (fake: FakeFirestore, n: number) => {
      for (let seq = 2; seq <= n; seq++) {
        fake.docs.set(`users/u1/inbox/e${seq}`, {
          kind: 'visit', actorId: 'u2', beachId: null, day: null, payload: {},
          seq, count: 1, createdAt: pctx.now - 1000, readAt: null, pushedAt: null,
        });
      }
      fake.docs.set('users/u1', { ...fake.docs.get('users/u1'), inboxSeq: n });
    };
    // 499 due + a stale prior claim: drain to 497 so marks + claim
    // doc + pushState + stale transition stay within 500 writes
    // (the fake enforces the cap).
    const { fake, store } = pushSeeded();
    await store.comms.subscribePush(pctx, sub('u1', 'hash1', 'https://push.example/drain'));
    const first = await store.comms.claimPush(pctx, { userId: 'u1', claimId: 'claim-drain-old' });
    expect(first.claim).not.toBeNull();
    seedDue(fake, 500); // seq 2..500 due (499 rows), e1 already marked
    const next = await store.comms.claimPush(
      { now: pctx.now + 2 * HOUR }, { userId: 'u1', claimId: 'claim-drain-new' });
    expect(next.lost).toBe(1);
    expect(next.claim).not.toBeNull();
    const unmarked = [...fake.docs.entries()]
      .filter(([p, d]) => p.startsWith('users/u1/inbox/') && d.pushedAt === null);
    expect(unmarked).toHaveLength(0);
    // Ambient composition cannot drain: 499 due fails explicitly.
    const amb = pushSeeded();
    await amb.store.comms.subscribePush(pctx, sub('u1', 'hash1', 'https://push.example/amb'));
    seedDue(amb.fake, 499);
    await expect(
      amb.store.transact(async (uow) =>
        uow.comms.claimPush(pctx, { userId: 'u1', claimId: 'claim-amb' })),
    ).rejects.toThrow(/ambient composition cannot mark 499 due rows/);
  });

  function shoreSeeded() {
    const fake = new FakeFirestore();
    const beach = (id: string, over: Data) => fake.docs.set(`beaches/${id}`, {
      name: 'Uma', beach_name: 'Wave Seven', owner_id: 'u1', code: id.toUpperCase(),
      created_at: pctx.now, location: 'cove', updated_at: pctx.now, version: 3,
      on_shore: true, saved: true, publicEligible: true,
      pier_attached: false, pier_site: false, sections: null,
      rating_count: 0, rating_avg: null, stars: 0, epoch: 0,
      simulated_until: null, here_until: null, viewed_until: null,
      owner_seen_at: null, copied_from: null, nx: 4, ny: 4, items: {},
      ...over,
    });
    beach('w7pop1', { beach_name: 'Popular Cove', updated_at: pctx.now - 1000 });
    beach('w7new1', { beach_name: 'Fresh Cove' });
    beach('w7hid1', { beach_name: 'Hidden', on_shore: false, publicEligible: false });
    for (const [id, code] of [['w7pop1', 'W7POP1'], ['w7new1', 'W7NEW1'], ['w7hid1', 'W7HID1']] as const) {
      fake.docs.set(`beachCodes/${code}`, { beachId: id });
      fake.docs.set(`beaches/${id}/sand/current`, { sand: Buffer.from([1, 2, 3, 4]) });
    }
    fake.docs.set('users/u1', { name: 'Uma', inboxSeq: 0, unreadInboxCount: 0 });
    // Fan star + owner self-star (excluded from score), both active.
    fake.docs.set('users/u2/starFirst/w7pop1', { at: pctx.now - 1000, active: true });
    fake.docs.set('users/u1/starFirst/w7pop1', { at: pctx.now - 1000, active: true });
    fake.docs.set('users/u3/starFirst/w7new1', { at: pctx.now - 1000, active: false });
    return { fake, store: createFirestoreStore(fake as unknown as Firestore) };
  }
  const windows = { risingWindowMs: 7 * 86_400_000, risingHalfLifeMs: 2 * 86_400_000 };

  it('shore reads: list/search/one/counts/sand/codeExists/random/sitemap/copyInfo/shareMeta/uniqueFinders', async () => {
    const { fake, store } = shoreSeeded();
    const top = await store.readModels.shoreList(pctx, { sort: 'top', limit: 10, offset: 0, place: 'cove', ...windows });
    expect(top.map((r) => r.code)).toEqual(['W7POP1', 'W7NEW1']);
    expect(top[0].stars).toBe(1);
    expect(top[0].recent).toBe(1);
    const rising = await store.readModels.shoreList(pctx, { sort: 'rising', limit: 10, offset: 0, ...windows });
    expect(rising.map((r) => r.code)).toEqual(['W7POP1']);
    const searched = await store.readModels.searchBeaches(pctx, { query: 'popular', limit: 10, ...windows });
    expect(searched.map((r) => r.code)).toEqual(['W7POP1']);
    expect((await store.readModels.shoreBeach(pctx, { code: 'w7pop1', ...windows }))?.id).toBe('w7pop1');
    expect(await store.readModels.shoreBeach(pctx, { code: 'W7HID1', ...windows })).toBeNull();
    expect(await store.readModels.shoreCounts(pctx)).toEqual({ beaches: 2, places: { cove: 2 } });
    expect([...(await store.readModels.publicBeachSand(pctx, { code: 'W7POP1' }))!.sand]).toEqual([1, 2, 3, 4]);
    expect(await store.readModels.publicBeachSand(pctx, { code: 'W7HID1' })).toBeNull();
    expect(await store.beaches.codeExists(pctx, { code: 'W7HID1' })).toBe(true);
    expect(await store.beaches.codeExists(pctx, { code: 'ZZZZZZ' })).toBe(false);
    expect(await store.readModels.randomPublicCode(pctx, { pick: 0 })).toBe('W7NEW1');
    expect((await store.readModels.sitemapBeaches(pctx, { limit: 10 })).map((r) => r.code))
      .toEqual(['W7NEW1', 'W7POP1']);
    fake.docs.set('beaches/w7cpy1', {
      ...fake.docs.get('beaches/w7new1'), code: 'W7CPY1', copied_from: 'w7pop1',
    });
    fake.docs.set('beaches/w7pop1/copies/u9', { firstAt: pctx.now });
    expect(await store.beaches.copyInfo(pctx, { beachId: 'w7cpy1' })).toEqual({
      copies: 0, fromCode: 'W7POP1', fromName: 'Popular Cove',
    });
    expect((await store.beaches.copyInfo(pctx, { beachId: 'w7pop1' })).copies).toBe(1);
    expect((await store.beaches.shareMeta(pctx, { code: 'W7POP1' }))?.beachName).toBe('Popular Cove');
    expect((await store.beaches.shareMeta(pctx, { code: 'W7HID1' }))?.onShore).toBe(false);
    fake.docs.set('uniqueItems/w7-owned', { ownerId: 'u1', foundBy: 'Finder', foundAt: pctx.now });
    fake.docs.set('uniqueItems/w7-unowned', { ownerId: null, foundBy: 'Nobody', foundAt: pctx.now });
    expect(await store.readModels.uniqueFinders(pctx)).toEqual({ 'w7-owned': 'Finder' });
  });

  it('live commands: state/CAS apply with checkpoint+event+fold, here/viewed/status', async () => {
    const { fake, store } = shoreSeeded();
    const state = await store.beaches.liveState(pctx, { beachId: 'w7pop1' });
    expect(state?.ownerId).toBe('u1');
    expect([...state!.sand]).toEqual([1, 2, 3, 4]);
    await store.beaches.markSimulated(pctx, { beachId: 'w7pop1', version: 99, until: pctx.now });
    expect(fake.docs.get('beaches/w7pop1')?.simulated_until).toBeNull();
    const apply = (version: number, id = 'cp-1', until = pctx.now + 1000, ownerSeenAt = 0) =>
      store.beaches.applyCatchUp(pctx, {
      beachId: 'w7pop1', version, sand: Buffer.from([9, 9]), nx: 2, ny: 2, items: {},
      until,
      checkpoint: {
        id, ownerId: 'u1', name: 'Before the tide', beachName: 'Popular Cove',
        location: 'cove', nx: 4, ny: 4, sand: Buffer.from([1, 2, 3, 4]), items: {}, objects: 0,
      },
      keepBefore: true, ownerSeenAt,
      event: { from: pctx.now, tides: 2, sandMoved: 5, lost: 1, brought: 0 },
      day: '2023-11-14', pruneEventsBefore: pctx.now - 1000,
    });
    fake.docs.set('beaches/w7pop1/events/old1', { createdAt: pctx.now - 5000 });
    fake.docs.set('beaches/w7pop1/events/old2', { createdAt: pctx.now - 4000 });
    fake.docs.set('beaches/w7pop1/events/recent', { createdAt: pctx.now });
    expect(await apply(99)).toBeNull();
    expect(fake.docs.has('beaches/w7pop1/events/old1')).toBe(true);
    expect(await apply(3)).toEqual({ version: 4 });
    // Expired events pruned in the apply tx; recent + new survive.
    expect(fake.docs.has('beaches/w7pop1/events/old1')).toBe(false);
    expect(fake.docs.has('beaches/w7pop1/events/old2')).toBe(false);
    expect(fake.docs.has('beaches/w7pop1/events/recent')).toBe(true);
    expect(fake.docs.get('beaches/w7pop1')?.version).toBe(4);
    expect(fake.docs.get('checkpointSlots/w7pop1_tide')?.owner).toBe('cp-1');
    expect(fake.docs.has('users/u1/checkpoints/cp-1')).toBe(true);
    const events = [...fake.docs.keys()].filter((p) => p.startsWith('beaches/w7pop1/events/'));
    expect(events).toHaveLength(2); // recent seed + the catch-up event
    const fold = fake.docs.get('users/u1/inbox/fold_tide_w7pop1_2023-11-14');
    expect((fold?.payload as Data).tides).toBe(2);
    expect((fold?.payload as Data).checkpoint).toBe('cp-1');
    expect(fold?.pushedAt).toBeNull();
    // Second kept catch-up replaces the tide checkpoint: the
    // superseded doc + sand are deleted in the same tx, not orphaned.
    expect(await apply(4, 'cp-2', pctx.now + 3000, pctx.now + 2000)).toEqual({ version: 5 });
    expect(fake.docs.get('checkpointSlots/w7pop1_tide')?.owner).toBe('cp-2');
    expect(fake.docs.has('users/u1/checkpoints/cp-1')).toBe(false);
    expect(fake.docs.has('users/u1/checkpoints/cp-1/sand/current')).toBe(false);
    expect([...fake.docs.keys()].filter((p) => /^users\/u1\/checkpoints\/[^/]+$/.test(p)))
      .toEqual(['users/u1/checkpoints/cp-2']);
    // Guard-kept checkpoint (created after ownerSeenAt) is NOT
    // deleted and no new checkpoint doc is written.
    expect(await apply(5, 'cp-3', pctx.now + 4000, 0)).toEqual({ version: 6 });
    expect(fake.docs.get('checkpointSlots/w7pop1_tide')?.owner).toBe('cp-2');
    expect(fake.docs.has('users/u1/checkpoints/cp-2')).toBe(true);
    expect(fake.docs.has('users/u1/checkpoints/cp-3')).toBe(false);
    const here = await store.beaches.here(pctx, { beachId: 'w7pop1', holder: 'h1', hereMs: 60_000, leaseTtlMs: 60_000 });
    expect(here?.leased).toBe(true);
    await store.beaches.viewed(pctx, { beachId: 'w7pop1', viewMs: 60_000 });
    const here2 = await store.beaches.here(pctx, { beachId: 'w7pop1', holder: 'h2', hereMs: 60_000, leaseTtlMs: 60_000 });
    expect(here2?.leased).toBe(false);
    expect(here2?.watched).toBe(true);
    expect(await store.beaches.liveStatus(pctx, { beachId: 'w7pop1' })).toEqual({
      version: 6, updatedAt: pctx.now - 1000, hereUntil: pctx.now + 60_000,
    });
  });

  it('subscribe guards: maxDevices 0 keeps none, nonexistent user writes no orphans', async () => {
    const { fake, store } = pushSeeded();
    await store.comms.subscribePush(pctx, { ...sub('u1', 'hash1', 'https://push.example/zero'), maxDevices: 0 });
    expect([...fake.docs.keys()].filter((p) => p.startsWith('pushSubscriptions/'))).toEqual([]);
    await store.comms.subscribePush(pctx, sub('ghost', 'hash1', 'https://push.example/ghost'));
    expect([...fake.docs.keys()].filter((p) => p.startsWith('pushSubscriptions/'))).toEqual([]);
    await store.comms.setNotifyPrefs(pctx, { userId: 'ghost', patch: { news: false } });
    expect(fake.docs.has('users/ghost/private/pushState')).toBe(false);
    expect(fake.docs.has('users/ghost/private/notifyPrefs')).toBe(false);
  });

  it('candidates: a fresh (non-stale) claim is not a stale candidate', async () => {
    const { fake, store } = pushSeeded();
    fake.docs.set('users/u2/private/pushState', {
      lastPushAt: pctx.now, claimId: 'claim-fresh', claimedAt: pctx.now,
    });
    expect(await store.comms.pushCandidates(pctx, { limit: 10 })).not.toContain('u2');
  });

  it('shore null updated_at: first in list (PG DESC), last in sitemap (NULLS LAST)', async () => {
    const { fake, store } = shoreSeeded();
    fake.docs.set('beaches/w7nul1', {
      ...fake.docs.get('beaches/w7new1'), code: 'W7NUL1',
      beach_name: 'Null Cove', updated_at: null,
    });
    const fresh = await store.readModels.shoreList(pctx, { sort: 'new', limit: 10, offset: 0, ...windows });
    expect(fresh[0].code).toBe('W7NUL1');
    const sitemap = await store.readModels.sitemapBeaches(pctx, { limit: 10 });
    expect(sitemap.at(-1)?.code).toBe('W7NUL1');
  });
});

describe('Firestore wave 8 admin remainder (fake)', () => {
  function seededAdmin() {
    const fake = new FakeFirestore();
    fake.docs.set('users/u1', {
      name: 'Store Tester', email: 'u1@test', provider: 'dev',
      creditCents: 100, debtCents: 50, neighborCode: 'W8BCH1',
    });
    fake.docs.set('beaches/b1', {
      name: 'Store Tester', beach_name: 'Wave Eight', owner_id: 'u1',
      code: 'W8BCH1', home: true, on_shore: true, saved: true,
      location: null, nx: 32, ny: 32, version: 2, epoch: 1,
      created_at: ctx.now, updated_at: ctx.now, items: { chair: 1 },
      neighbors: { left: null, right: null },
      publicEligible: true, stretchEndEligible: true, stars: 0,
    });
    fake.docs.set('beachCodes/W8BCH1', { beachId: 'b1' });
    fake.docs.set('neighborCodes/W8BCH1', { userId: 'u1' });
    fake.docs.set('beaches/b1/sand/current', { sand: Buffer.from([1, 2, 3]) });
    const store = createFirestoreStore(fake as unknown as Firestore);
    return { fake, store };
  }

  it('admin sessions: start prunes expired, lookup, end', async () => {
    const { store } = seededAdmin();
    await store.admin.startSession(ctx, { tokenHash: 'old', email: 'a@test', createdAt: ctx.now - 1000, expiresAt: ctx.now - 1 });
    await store.admin.startSession(ctx, { tokenHash: 'live', email: 'a@test', createdAt: ctx.now, expiresAt: ctx.now + 1000 });
    expect(await store.admin.sessionByTokenHash(ctx, { tokenHash: 'old' })).toBeNull();
    expect(await store.admin.sessionByTokenHash(ctx, { tokenHash: 'live' }))
      .toEqual({ email: 'a@test', expires_at: String(ctx.now + 1000) });
    // Duplicate tokenHash throws (PG PK parity), never overwrites.
    await expect(store.admin.startSession(ctx, { tokenHash: 'live', email: 'other@test', createdAt: ctx.now, expiresAt: ctx.now + 2000 }))
      .rejects.toBeInstanceOf(StoreError);
    expect((await store.admin.sessionByTokenHash(ctx, { tokenHash: 'live' }))?.email).toBe('a@test');
    await store.admin.endSession(ctx, { tokenHash: 'live' });
    expect(await store.admin.sessionByTokenHash(ctx, { tokenHash: 'live' })).toBeNull();
  });

  it('admin startSession composes in an ambient transact (prune reads before the set)', async () => {
    const { fake, store } = seededAdmin();
    fake.docs.set('adminSessions/stale', {
      email: 'a@test', createdAt: ctx.now - 2000, expiresAt: ctx.now - 1,
    });
    // The fake enforces reads-before-writes: set-then-prune-query in
    // the ambient tx would throw here, as real Firestore does.
    await store.transact(async (uow) => {
      await uow.admin.startSession(ctx, { tokenHash: 'ambient', email: 'a@test', createdAt: ctx.now, expiresAt: ctx.now + 1000 });
    });
    expect(fake.docs.has('adminSessions/stale')).toBe(false);
    expect(await store.admin.sessionByTokenHash(ctx, { tokenHash: 'ambient' }))
      .toEqual({ email: 'a@test', expires_at: String(ctx.now + 1000) });
  });

  it('promo/gift-card admin with 23505 duplicate parity', async () => {
    const { fake, store } = seededAdmin();
    await store.admin.createPromo(ctx, { code: 'W8PROMO', kind: 'bucks', value: 5, appliesTo: null, maxUses: null, expiresAt: null });
    await expect(store.admin.createPromo(ctx, { code: 'W8PROMO', kind: 'bucks', value: 5, appliesTo: null, maxUses: null, expiresAt: null }))
      .rejects.toMatchObject({ code: '23505' });
    expect((await store.admin.listPromos(ctx)).map((p) => p.code)).toEqual(['W8PROMO']);
    expect(await store.admin.disablePromo(ctx, { code: 'W8PROMO' })).toBe(true);
    expect(await store.admin.disablePromo(ctx, { code: 'W8PROMO' })).toBe(false);

    fake.docs.set('giftCards/card1', {
      amountCents: 500, status: 'active', issuedAt: ctx.now,
      expiresAt: null, redeemedAt: null, redeemedBy: null, note: 'w8',
    });
    expect((await store.admin.listGiftCards(ctx)).map((c) => c.id)).toEqual(['card1']);
    expect(await store.admin.disableGiftCard(ctx, { id: 'card1' })).toBe(true);
    expect(await store.admin.disableGiftCard(ctx, { id: 'card1' })).toBe(false);
  });

  it('beach read/update/new-code maintains eligibility + sentinels', async () => {
    const { fake, store } = seededAdmin();
    expect(await store.admin.beach(ctx, { beachId: 'b1' }))
      .toMatchObject({ code: 'W8BCH1', name: 'Wave Eight', bytes: 3, owner_name: 'Store Tester' });
    expect(await store.admin.beach(ctx, { beachId: 'ghost' })).toBeNull();
    await store.admin.updateBeach(ctx, { beachId: 'b1', name: 'Renamed', onShore: false });
    expect(fake.docs.get('beaches/b1')).toMatchObject({
      beach_name: 'Renamed', on_shore: false, publicEligible: false, stretchEndEligible: false,
    });
    // Home beach whose id is the owner id (legacy shape): the owner's
    // neighbor_code follows the rotation.
    fake.docs.set('beaches/u1', { ...fake.docs.get('beaches/b1'), code: 'W8BCH1' });
    fake.docs.set('beachCodes/W8BCH1', { beachId: 'u1' });
    await store.admin.setBeachCode(ctx, { beachId: 'u1', code: 'W8BCH2', home: true, ownerId: 'u1' });
    expect(fake.docs.get('beaches/u1')?.code).toBe('W8BCH2');
    expect(fake.docs.has('beachCodes/W8BCH1')).toBe(false);
    expect(fake.docs.get('beachCodes/W8BCH2')).toEqual({ beachId: 'u1' });
    expect(fake.docs.get('users/u1')?.neighborCode).toBe('W8BCH2');
    expect(fake.docs.has('neighborCodes/W8BCH1')).toBe(false);
    // Collision with another beach's code throws 23505 (the
    // handler's retry depends on it) and changes nothing.
    await expect(store.admin.setBeachCode(ctx, { beachId: 'b1', code: 'W8BCH2', home: false, ownerId: 'u1' }))
      .rejects.toMatchObject({ code: '23505' });
    expect(fake.docs.get('beaches/b1')?.code).toBe('W8BCH1');
    expect(fake.docs.get('beachCodes/W8BCH2')).toEqual({ beachId: 'u1' });
    expect((await store.admin.beachSand(ctx, { beachId: 'b1' }))?.sand).toBeTruthy();
  });

  it('setBeachCode leaves old sentinels that no longer point at this beach/owner', async () => {
    const { fake, store } = seededAdmin();
    fake.docs.set('beaches/u1', { ...fake.docs.get('beaches/b1'), code: 'W8BCH1' });
    // Drifted/reclaimed: the old code's sentinels now resolve elsewhere.
    fake.docs.set('beachCodes/W8BCH1', { beachId: 'someone-else' });
    fake.docs.set('neighborCodes/W8BCH1', { userId: 'someone-else' });
    await store.admin.setBeachCode(ctx, { beachId: 'u1', code: 'W8BCH2', home: true, ownerId: 'u1' });
    expect(fake.docs.get('beaches/u1')?.code).toBe('W8BCH2');
    expect(fake.docs.get('beachCodes/W8BCH1')).toEqual({ beachId: 'someone-else' });
    expect(fake.docs.get('neighborCodes/W8BCH1')).toEqual({ userId: 'someone-else' });
    expect(fake.docs.get('beachCodes/W8BCH2')).toEqual({ beachId: 'u1' });
    expect(fake.docs.get('neighborCodes/W8BCH2')).toEqual({ userId: 'u1' });
  });

  it('adjustLedger/forgiveDebt exact balances + audit; lists', async () => {
    const { fake, store } = seededAdmin();
    expect(await store.admin.adjustLedger(ctx, { userId: 'ghost', bucks: 5, kind: 'admin_adjustment', reason: 'w8', actor: 'a@test' }))
      .toBe('not-found');
    // Start 10bb balance / 5bb debt; +10bb pays debt, credits 5.
    expect(await store.admin.adjustLedger(ctx, { userId: 'u1', bucks: 10, kind: 'admin_adjustment', reason: 'w8 fix', actor: 'a@test' }))
      .toEqual({ before: { bucks: 10, debt: 5 }, after: { bucks: 15, debt: 0 } });
    // -20bb: 15 taken, 5 new debt.
    expect(await store.admin.adjustLedger(ctx, { userId: 'u1', bucks: -20, kind: 'admin_adjustment', reason: 'w8 undo', actor: 'a@test' }))
      .toEqual({ before: { bucks: 15, debt: 0 }, after: { bucks: 0, debt: 5 } });
    expect(await store.admin.forgiveDebt(ctx, { userId: 'u1', requestedBucks: 2, reason: 'w8', actor: 'a@test' }))
      .toMatchObject({ forgiven: 2, after: { bucks: 0, debt: 3 } });
    expect(fake.docs.get('users/u1')).toMatchObject({ creditCents: 0, debtCents: 30 });
    const audit = await store.admin.listAudit(ctx);
    expect(audit.some((a) => a.action === 'user.forgive_debt' && a.target_id === 'u1')).toBe(true);

    fake.docs.set('systemMessages/2023-11-14', {
      day: '2023-11-14', text: 'w8 hello', createdBy: 'a@test', createdAt: ctx.now, legacyId: 7,
    });
    expect((await store.admin.listSystemMessages(ctx))[0]).toMatchObject({ id: '7', text: 'w8 hello' });
  });

  it('listAudit limit cuts after the id-desc tiebreak (>100 same createdAt)', async () => {
    const { fake, store } = seededAdmin();
    for (let i = 0; i < 105; i += 1) {
      const id = `a${String(i).padStart(3, '0')}`;
      fake.docs.set(`adminAudit/${id}`, {
        actor: 'a@test', action: 'w8.tie', targetType: 'user', targetId: id,
        detail: {}, createdAt: ctx.now,
      });
    }
    const audit = await store.admin.listAudit(ctx);
    expect(audit).toHaveLength(100);
    expect(audit[0].target_id).toBe('a104');
    expect(audit.at(-1)?.target_id).toBe('a005');
  });

  it('adjustLedger zero-delta: credit fully absorbed by debt writes no ledger row', async () => {
    const { fake, store } = seededAdmin();
    // Start 10bb balance / 5bb debt; +5bb pays the debt exactly, so
    // the ledger delta is 0 and no creditLedger row is appended —
    // but the balance/debt update and the audit line still land.
    expect(await store.admin.adjustLedger(ctx, { userId: 'u1', bucks: 5, kind: 'admin_adjustment', reason: 'w8 zero', actor: 'a@test' }))
      .toEqual({ before: { bucks: 10, debt: 5 }, after: { bucks: 10, debt: 0 } });
    expect(fake.docs.get('users/u1')).toMatchObject({ creditCents: 100, debtCents: 0 });
    expect([...fake.docs.keys()].filter((p) => p.includes('creditLedger'))).toEqual([]);
    const audit = await store.admin.listAudit(ctx);
    expect(audit.some((a) => a.action === 'user.ledger_adjustment' && a.target_id === 'u1')).toBe(true);
  });
});

describe('Firestore wave 9a gameplay', () => {
  const gctx = { now: Date.UTC(2023, 10, 14, 17) };
  const U = '11111111-1111-4111-8111-111111111111';
  const B = '22222222-2222-4222-8222-222222222222';

  function seededGameplay() {
    const fake = new FakeFirestore();
    fake.docs.set(`users/${U}`, { name: 'Uma' });
    fake.docs.set(`beaches/${B}`, { beach_name: 'Mine Now', stars: 3 });
    fake.docs.set(`users/${U}/checkpoints/cp1`, {
      id: 'cp1', name: 'First', kind: 'named', source: 'beach',
      fromBeachId: B, originBeachId: B, fromName: 'Mine Then',
      location: 'cove', nx: 16, ny: 16, bytes: 100, items: {}, objects: 0,
      createdAt: gctx.now - 1000,
    });
    fake.docs.set(`users/${U}/checkpoints/cp2`, {
      id: 'cp2', name: 'Auto', kind: 'auto', source: 'beach',
      fromBeachId: B, originBeachId: B, fromName: 'Mine Then',
      location: 'cove', nx: 16, ny: 16, bytes: 50, items: {}, objects: 0,
      createdAt: gctx.now,
    });
    fake.docs.set(`checkpointSlots/${B}_auto`, { owner: 'cp2', ownerId: U, createdAt: gctx.now });
    return { fake, store: createFirestoreStore(fake as unknown as Firestore) };
  }

  it('checkpoints metadata/use/rename/delete slot sentinel/lastAuto/stars', async () => {
    const { fake, store } = seededGameplay();
    const list = await store.beaches.checkpoints(gctx, { userId: U });
    expect(list.map((c) => c.name)).toEqual(['Auto', 'First']);
    expect(list[1].fromBeach).toEqual({ id: B, name: 'Mine Now' });
    expect(await store.beaches.checkpointUse(gctx, { userId: U })).toEqual({ named: 1, bytes: 150 });
    expect(await store.beaches.lastAutoCheckpointAt(gctx, { beachId: B })).toBe(gctx.now);
    expect(await store.beaches.stars(gctx, { beachId: B })).toBe(3);
    await store.beaches.renameCheckpoint(gctx, { userId: U, id: 'cp1', name: 'Renamed' });
    expect(fake.docs.get(`users/${U}/checkpoints/cp1`)?.name).toBe('Renamed');
    await store.beaches.deleteCheckpoint(gctx, { userId: U, id: 'cp2' });
    expect(fake.docs.has(`users/${U}/checkpoints/cp2`)).toBe(false);
    expect(fake.docs.has(`checkpointSlots/${B}_auto`)).toBe(false);
    expect(await store.beaches.lastAutoCheckpointAt(gctx, { beachId: B })).toBeNull();
  });

  it('castle designs put/list/get/delete/limit', async () => {
    const { store } = seededGameplay();
    const a = await store.beaches.putCastleDesign(gctx, {
      id: 'design-1', userId: U, name: 'Keep', design: '{"v":1}', max: 1,
    });
    expect(a).toMatchObject({ status: 'stored', created: true });
    const b = await store.beaches.putCastleDesign(
      { now: gctx.now + 5 },
      { id: 'design-2', userId: U, name: 'Keep', design: '{"v":2}', max: 1 },
    );
    expect(b).toMatchObject({ status: 'stored', created: false });
    if (b.status === 'stored') {
      expect(b.design.id).toBe('design-1');
      expect(b.design.design).toEqual({ v: 2 });
    }
    expect((await store.beaches.putCastleDesign(gctx, {
      id: 'design-3', userId: U, name: 'Other', design: '{"v":1}', max: 1,
    })).status).toBe('limit');
    const list = await store.beaches.castleDesigns(gctx, { userId: U });
    expect(list).toHaveLength(1);
    expect((await store.beaches.castleDesign(gctx, { userId: U, id: 'design-1' }))?.name).toBe('Keep');
    await store.beaches.deleteCastleDesign(gctx, { userId: U, id: 'design-1' });
    expect(await store.beaches.castleDesigns(gctx, { userId: U })).toEqual([]);
  });

  it('pull state/history, unique claim/release, dig, guide reads, referrals', async () => {
    const { fake, store } = seededGameplay();
    const hist = await store.economy.pullHistory(gctx, { userId: U, pool: 'daily', starterItem: 'beach' });
    expect(hist).toEqual({ count: 0, firstAt: null, gotBeachStarter: false });
    expect(await store.economy.pullState(gctx, { userId: U })).toEqual({ daily: { at: 0, count: 0 } });
    fake.docs.set('uniqueItems/w9-unique', { ownerId: null, foundBy: null, foundAt: null });
    expect(await store.economy.claimUnique(gctx, { userId: U, item: 'w9-unique' })).toBe(true);
    expect(await store.economy.claimUnique(gctx, { userId: U, item: 'w9-unique' })).toBe(false);
    await store.economy.releaseUnique(gctx, { userId: U, item: 'w9-unique' });
    expect(fake.docs.get('uniqueItems/w9-unique')?.ownerId).toBeNull();
    // dig bank + finds
    expect(await store.economy.digState(gctx, { userId: U })).toBeNull();
    const meter = await store.economy.bankDig(gctx, {
      userId: U, day: '2023-11-14', dugM: 3, rateMPerS: 0.5,
    });
    expect(meter).toBe(3);
    fake.docs.set(`users/${U}/pulls/dig1`, {
      pool: 'dig', day: '2023-11-14', itemId: 'shell', rarity: 'common', createdAt: gctx.now,
    });
    const finds = await store.economy.digFinds(gctx, { userId: U });
    expect(finds.counts).toEqual([{ item: 'shell', count: 1 }]);
    // guide reads/probes
    fake.docs.set(`users/${U}/guideSteps/claw`, { doneAt: gctx.now });
    expect(await store.economy.guideDone(gctx, { userId: U })).toEqual([{ step: 'claw', at: gctx.now }]);
    expect(await store.economy.guideProbe(gctx, { userId: U, probe: 'checkpoint' })).toBe(true);
    expect(await store.economy.guideProbe(gctx, { userId: U, probe: 'invite' })).toBe(false);
    // referrals list
    const friend = '33333333-3333-4333-8333-333333333333';
    fake.docs.set(`users/${friend}`, { name: 'Friend' });
    fake.docs.set(`referrals/${friend}`, {
      inviterId: U, code: 'ABC123', createdAt: gctx.now,
      qualifiedAt: null, rewardRank: 1, rewardItem: null, bonusBucks: 50,
    });
    fake.docs.set(`beaches/${B}`, { beach_name: 'Mine', code: 'ABC123', stars: 3 });
    const refs = await store.economy.referrals(gctx, { userId: U, homeBeachId: B });
    expect(refs.code).toBe('ABC123');
    expect(refs.friends).toHaveLength(1);
    expect(refs.friends[0].bucks).toBe(50);
  });

  it('submission sessions issue/user/expiry', async () => {
    const { fake, store } = seededGameplay();
    fake.docs.set('sessions/sess1', { userId: U, expiresAt: gctx.now + 3_600_000 });
    expect(await store.catalog.issueSubmissionSession(gctx, {
      tokenHash: 'tok1', sessionHash: 'sess1', ttlMs: 3_600_000,
    })).toBe(true);
    expect(await store.catalog.submissionSessionUser(gctx, { tokenHash: 'tok1' }))
      .toEqual({ id: U, name: 'Uma' });
    expect(await store.catalog.issueSubmissionSession(gctx, {
      tokenHash: 'tok2', sessionHash: 'nope', ttlMs: 3_600_000,
    })).toBe(false);
    expect(await store.catalog.submissionSessionUser(
      { now: gctx.now + 7_200_000 },
      { tokenHash: 'tok1' },
    )).toBeNull();
    expect(fake.docs.has('itemSubmissionSessions/tok1')).toBe(true);
  });

  it('ghost-user writes reject like PG FKs and write nothing', async () => {
    const { fake, store } = seededGameplay();
    const G = '99999999-9999-4999-8999-999999999999';
    fake.docs.set('uniqueItems/ghost-unique', { ownerId: null, foundBy: null, foundAt: null });
    await expect(store.economy.pullHistory(gctx, { userId: G, pool: 'daily', starterItem: null }))
      .rejects.toThrow(/user does not exist/);
    await expect(store.economy.bankDig(gctx, { userId: G, day: '2023-11-14', dugM: 1, rateMPerS: 1 }))
      .rejects.toThrow(/user does not exist/);
    await expect(store.beaches.putCastleDesign(gctx, {
      id: 'ghost-design', userId: G, name: 'Keep', design: '{"v":1}', max: 1,
    })).rejects.toThrow(/user does not exist/);
    await expect(store.economy.claimUnique(gctx, { userId: G, item: 'ghost-unique' }))
      .rejects.toThrow(/user does not exist/);
    expect([...fake.docs.keys()].filter((k) => k.startsWith(`users/${G}/`))).toEqual([]);
    expect(fake.docs.get('uniqueItems/ghost-unique')?.ownerId).toBeNull();
  });

  it('issueSubmissionSession ambient: sweep deferred, read-phase composition commits', async () => {
    const { fake, store } = seededGameplay();
    fake.docs.set('sessions/sess1', { userId: U, expiresAt: gctx.now + 3_600_000 });
    fake.docs.set('itemSubmissionSessions/expired1', {
      sessionHash: 'old', expiresAt: gctx.now - 1,
    });
    const issued = await store.transact(async (uow) => {
      const ok = await uow.catalog.issueSubmissionSession(gctx, {
        tokenHash: 'tok-ambient', sessionHash: 'sess1', ttlMs: 3_600_000,
      });
      await uow.accounts.endSession(gctx, { tokenHash: 'sess-other' });
      return ok;
    });
    expect(issued).toBe(true);
    expect(fake.docs.has('itemSubmissionSessions/tok-ambient')).toBe(true);
    // Sweep deferred under ambient (TTL/expiry-on-read cover it);
    // the next non-ambient issue collects it.
    expect(fake.docs.has('itemSubmissionSessions/expired1')).toBe(true);
    expect(await store.catalog.issueSubmissionSession(gctx, {
      tokenHash: 'tok-after', sessionHash: 'sess1', ttlMs: 3_600_000,
    })).toBe(true);
    expect(fake.docs.has('itemSubmissionSessions/expired1')).toBe(false);
  });
});

describe('Firestore wave 9b final remainder', () => {
  const fctx = { now: Date.UTC(2023, 10, 14, 17) };
  const U = '11111111-1111-4111-8111-111111111111';
  const V = '33333333-3333-4333-8333-333333333333';
  const B1 = '22222222-2222-4222-8222-222222222222';
  const B2 = '44444444-4444-4444-8444-444444444444';
  const B3 = '55555555-5555-4555-8555-555555555555';
  const B4 = '66666666-6666-4666-8666-666666666666';

  function seededFinal() {
    const fake = new FakeFirestore();
    fake.docs.set(`users/${U}`, { name: 'Uma', neighborCode: 'AAAA11', inboxSeq: 0, unread: 0 });
    fake.docs.set(`users/${V}`, { name: 'Vic', neighborCode: 'BBBB22', inboxSeq: 0, unread: 0 });
    fake.docs.set(`beaches/${B1}`, {
      owner_id: U, code: 'AAAA11', beach_name: 'Uma Beach', name: 'Uma',
      created_at: fctx.now, on_shore: true, saved: true, version: 3,
      neighbors: { left: B3, right: B4 }, pier_attached: false,
      owner_seen_at: fctx.now - 20_000,
    });
    fake.docs.set(`beaches/${B2}`, {
      owner_id: V, code: 'BBBB22', beach_name: 'Vic Beach', name: 'Vic',
      created_at: fctx.now, on_shore: true, saved: true, version: 1,
      neighbors: { left: null, right: null }, pier_attached: false,
    });
    fake.docs.set(`beaches/${B3}`, { owner_id: U, code: 'CCCC33', beach_name: 'Left', pier_attached: false });
    fake.docs.set(`beaches/${B4}`, { owner_id: U, code: 'DDDD44', beach_name: 'Right', pier_attached: false });
    fake.docs.set('beachCodes/AAAA11', { beachId: B1 });
    fake.docs.set('beachCodes/BBBB22', { beachId: B2 });
    fake.docs.set(`beaches/${B1}/sand/current`, { sand: new Uint8Array([1, 2, 3]) });
    return { fake, store: createFirestoreStore(fake as unknown as Firestore) };
  }

  it('lockForWrite + dev age/grant + ownedTotals', async () => {
    const { fake, store } = seededFinal();
    await store.transact(async (uow) => {
      await uow.accounts.lockForWrite(fctx, { userId: U });
      await uow.accounts.lockForWrite(fctx, { userId: '77777777-7777-4777-8777-777777777777' });
    });
    await store.beaches.ageBeachForDev(fctx, { beachId: B1, simulatedUntil: fctx.now - 1000 });
    expect(fake.docs.get(`beaches/${B1}`)?.simulated_until).toBe(fctx.now - 1000);
    expect(await store.economy.devGrantItem(fctx, {
      userId: U, item: 'shell', quantity: 3, unique: false,
    })).toBe('granted');
    expect(await store.economy.devGrantItem(fctx, {
      userId: U, item: 'nautilus', quantity: 1, unique: true,
    })).toBe('granted');
    expect(await store.economy.devGrantItem(fctx, {
      userId: V, item: 'nautilus', quantity: 1, unique: true,
    })).toBe('unique-owned');
    await expect(store.economy.devGrantItem(fctx, {
      userId: '77777777-7777-4777-8777-777777777777', item: 'shell', quantity: 1, unique: false,
    })).rejects.toThrow(/user does not exist/);
    const totals = await store.economy.ownedTotals(fctx, { userId: U });
    expect(totals).toContainEqual({ item: 'shell', owned: 3 });
    expect(totals).toContainEqual({ item: 'nautilus', owned: 1 });
  });

  it('away summary over events subcollection; markAwaySeen clears', async () => {
    const { fake, store } = seededFinal();
    expect(await store.beaches.awaySummary(fctx, { beachId: B1 })).toBeNull();
    fake.docs.set(`users/${U}/checkpoints/cp-tide`, { name: 'Before the tide' });
    fake.docs.set(`beaches/${B1}/events/ev1`, {
      fromAt: fctx.now - 10_000, toAt: fctx.now - 5_000, tides: 2,
      lost: 1, brought: 3, checkpoint: 'cp-tide', createdAt: fctx.now - 4_000,
    });
    fake.docs.set(`beaches/${B1}/events/ev2`, {
      fromAt: fctx.now - 5_000, toAt: fctx.now - 1_000, tides: 1,
      lost: 2, brought: 0, checkpoint: null, createdAt: fctx.now - 500,
    });
    expect(await store.beaches.awaySummary(fctx, { beachId: B1 })).toEqual({
      from: fctx.now - 10_000, to: fctx.now - 1_000, highTides: 3,
      lost: 3, broughtIn: 3, checkpoint: 'cp-tide',
    });
    await store.beaches.markAwaySeen(fctx, { beachId: B1 });
    expect(await store.beaches.awaySummary(fctx, { beachId: B1 })).toBeNull();
  });

  it('neighbor requests ask/list/has/side/decline on request docs + inbox', async () => {
    const { fake, store } = seededFinal();
    await store.beaches.askNeighbor(fctx, {
      fromBeach: B1, toBeach: B2, side: 'right',
      fromOwnerId: U, toOwnerId: V, code: 'AAAA11',
    });
    expect(fake.docs.get(`neighborRequests/${B1}_right`)).toMatchObject({
      fromBeach: B1, toBeach: B2, side: 'right', fromOwnerId: U, toOwnerId: V,
    });
    expect(await store.beaches.hasNeighborRequest(fctx, {
      fromBeach: B1, toBeach: B2, side: 'right',
    })).toBe(true);
    expect(await store.beaches.neighborRequestSide(fctx, { fromBeach: B1, toBeach: B2 })).toBe('right');
    const mine = await store.beaches.neighborRequests(fctx, { beachId: B1 });
    expect(mine.outgoing.map((r) => [r.id, r.side])).toEqual([[B2, 'right']]);
    const theirs = await store.beaches.neighborRequests(fctx, { beachId: B2 });
    expect(theirs.incoming.map((r) => [r.id, r.side])).toEqual([[B1, 'right']]);
    const inbox = [...fake.docs.entries()].filter(([k]) => k.startsWith(`users/${V}/inbox/`));
    expect(inbox).toHaveLength(1);
    expect(inbox[0][1]).toMatchObject({ kind: 'neighbor_request', actorId: U });
    await store.beaches.declineNeighborRequest(fctx, { fromBeach: B1, toBeach: B2 });
    expect(fake.docs.has(`neighborRequests/${B1}_right`)).toBe(false);
    // code undefined (asker's beach gone): omitted from the inbox
    // payload, as PG's JSON.stringify dropped it — real Firestore
    // rejects undefined values.
    await store.beaches.askNeighbor(fctx, {
      fromBeach: B1, toBeach: B2, side: 'left',
      fromOwnerId: U, toOwnerId: V, code: undefined,
    });
    const asks = [...fake.docs.entries()]
      .filter(([k]) => k.startsWith(`users/${V}/inbox/`))
      .map(([, v]) => v.payload as Record<string, unknown>);
    expect(asks).toHaveLength(2);
    expect(asks.some((p) => !('code' in p))).toBe(true);
    // Incoming caps at 50 valid rows (PG JOIN-then-LIMIT): the
    // newest request is dangling, so paging past it still yields
    // all 50 valid requests behind it.
    fake.docs.delete(`neighborRequests/${B1}_left`);
    fake.docs.set('neighborRequests/gone_right', {
      fromBeach: 'gone', toBeach: B2, side: 'right', createdAt: fctx.now + 1000,
    });
    for (let i = 0; i < 50; i++) {
      fake.docs.set(`beaches/req${i}`, { owner_id: U, code: `REQ${i}` });
      fake.docs.set(`neighborRequests/req${i}_right`, {
        fromBeach: `req${i}`, toBeach: B2, side: 'right', createdAt: fctx.now - i,
      });
    }
    const paged = await store.beaches.neighborRequests(fctx, { beachId: B2 });
    expect(paged.incoming.map((r) => r.id))
      .toEqual(Array.from({ length: 50 }, (_, i) => `req${i}`));
  });

  it('rotateCode sentinel swap + neighbor follow; pier land/lift; copySource', async () => {
    const { fake, store } = seededFinal();
    // B1 is not U's id, so neighbor_code does not follow (route condition)
    await store.beaches.rotateCode(fctx, { beachId: B1, userId: U, code: 'EEEE55' });
    expect(fake.docs.get(`beaches/${B1}`)?.code).toBe('EEEE55');
    expect(fake.docs.has('beachCodes/AAAA11')).toBe(false);
    expect(fake.docs.get('beachCodes/EEEE55')).toEqual({ beachId: B1 });
    expect(fake.docs.get(`users/${U}`)?.neighborCode).toBe('AAAA11');
    await expect(store.beaches.rotateCode(fctx, { beachId: B1, userId: U, code: 'BBBB22' }))
      .rejects.toThrow(/already exists/);
    // home beach id == user id follows
    fake.docs.set(`beaches/${U}`, { owner_id: U, code: 'AAAA11', beach_name: 'Home' });
    fake.docs.set('beachCodes/AAAA11', { beachId: U });
    fake.docs.set('neighborCodes/AAAA11', { userId: U });
    await store.beaches.rotateCode(fctx, { beachId: U, userId: U, code: 'FFFF66' });
    expect(fake.docs.get(`users/${U}`)?.neighborCode).toBe('FFFF66');
    expect(fake.docs.has('neighborCodes/AAAA11')).toBe(false);
    expect(fake.docs.get('neighborCodes/FFFF66')).toEqual({ userId: U });
    // Diverged state: V holds neighborCodes/GGGG77 with no matching
    // beach code. The beach rotation lands (PG swallows the
    // neighbor_code unique failure) but V's sentinel is not
    // overwritten and U's neighborCode/old sentinel stay put.
    fake.docs.set('neighborCodes/GGGG77', { userId: V });
    await store.beaches.rotateCode(fctx, { beachId: U, userId: U, code: 'GGGG77' });
    expect(fake.docs.get(`beaches/${U}`)?.code).toBe('GGGG77');
    expect(fake.docs.get('beachCodes/GGGG77')).toEqual({ beachId: U });
    expect(fake.docs.get('neighborCodes/GGGG77')).toEqual({ userId: V });
    expect(fake.docs.get(`users/${U}`)?.neighborCode).toBe('FFFF66');
    expect(fake.docs.get('neighborCodes/FFFF66')).toEqual({ userId: U });

    // pier: own neighbors both sides, grant then land/lift
    expect(await store.beaches.landPier(fctx, { beachId: B2, userId: V })).toBe('no-own-neighbors');
    expect(await store.beaches.landPier(fctx, { beachId: B1, userId: U })).toBe('no-pier-in-bag');
    await store.economy.devGrantItem(fctx, { userId: U, item: 'pier', quantity: 1, unique: false });
    expect(await store.beaches.landPier(fctx, { beachId: B1, userId: U })).toBe('landed');
    expect(fake.docs.get(`beaches/${B1}`)?.pier_attached).toBe(true);
    expect(await store.beaches.landPier(fctx, { beachId: B1, userId: U })).toBe('already');
    expect(await store.beaches.liftPier(fctx, { beachId: B1, userId: U })).toBe(true);
    expect(fake.docs.get(`beaches/${B1}`)?.pier_attached).toBe(false);
    expect(await store.beaches.liftPier(fctx, { beachId: B1, userId: U })).toBe(false);

    const src = await store.beaches.copySource(fctx, { code: 'eeee55', userId: V });
    expect(src?.id).toBe(B1);
    expect(src?.ownerName).toBe('Uma');
    expect(src?.sand).toEqual(new Uint8Array([1, 2, 3]));
    expect(await store.beaches.copySource(fctx, { code: 'ZZZZZZ', userId: V })).toBeNull();
  });

  it('writeOnto/copyBeach are tracked Firestore gaps; unlink closed', async () => {
    const { store } = seededFinal();
    for (const cmd of ['beaches.writeOnto', 'beaches.copyBeach']) {
      expect(FIRESTORE_NOT_IMPLEMENTED_COMMANDS).toContain(cmd);
    }
    expect(FIRESTORE_NOT_IMPLEMENTED_COMMANDS).not.toContain('beaches.unlinkNeighbor');
    await expect(store.beaches.copyBeach(fctx, {
      userId: U, fromCode: 'EEEE55', version: 3, targetId: null, mode: 'strict',
      newBeachId: B2, newBeachCode: 'GGGG77', checkpointId: 'cp-x', allowanceNow: fctx.now,
    })).rejects.toBeInstanceOf(NotImplementedError);
  });
});

describe('Firestore gaps wave: leaderboard/votes/link/allowance', () => {
  const gctx = { now: Date.UTC(2023, 10, 14, 17) };
  const DAY = 86_400_000;
  function seededGaps() {
    const fake = new FakeFirestore();
    fake.docs.set('users/owner', { name: 'Owner', inboxSeq: 0, unreadInboxCount: 0 });
    fake.docs.set('users/fan', { name: 'Fan', inboxSeq: 0, unreadInboxCount: 0 });
    fake.docs.set('users/fan2', { name: 'Fan2', inboxSeq: 0, unreadInboxCount: 0 });
    const beach = (id: string, owner: string, created: number) => fake.docs.set(`beaches/${id}`, {
      name: owner, beach_name: id, owner_id: owner, code: id.toUpperCase().slice(0, 6),
      created_at: created, updated_at: created, on_shore: true, saved: true,
      publicEligible: true, stars: 0, leaderStars: 0, recentStars: 0,
      velocity: 0, velocityAt: gctx.now, neighbors: { left: null, right: null },
      stretchEndEligible: true,
    });
    beach('b1', 'owner', gctx.now - 30 * DAY);
    beach('b2', 'fan', gctx.now - 20 * DAY);
    return { fake, store: createFirestoreStore(fake as unknown as Firestore) };
  }

  it('star/unstar maintain leader/recent/velocity; owner star excluded; expiry drains', async () => {
    const { fake, store } = seededGaps();
    const star = (userId: string, beachId: string, ownerId: string, now: number) =>
      store.beaches.star({ now }, { userId, beachId, ownerId, day: '2023-11-14' });
    await star('fan2', 'b1', 'owner', gctx.now - 2 * DAY); // first-star 2d ago
    await star('owner', 'b1', 'owner', gctx.now); // self-star: stars only
    await star('fan', 'b1', 'owner', gctx.now);
    expect(fake.docs.get('beaches/b1')).toMatchObject({
      stars: 3, leaderStars: 2, recentStars: 2,
    });
    expect(fake.docs.get('users/fan/starFirst/b1')?.velocityCounted).toBe(true);
    expect(fake.docs.get('users/owner/starFirst/b1')?.velocityCounted).toBe(false);
    let board = await store.readModels.leaderboard(gctx, { board: 'rising', limit: 50, viewerId: 'fan' });
    expect(board).toHaveLength(1);
    expect(board[0]).toMatchObject({ stars: 2, recent: 2, starred: true });
    // Owner self-star does not set starred (PG non-owner BOOL_OR).
    const ownerBoard = await store.readModels.leaderboard(
      gctx, { board: 'rising', limit: 50, viewerId: 'owner' });
    expect(ownerBoard[0].starred).toBe(false);
    expect(board[0].velocity).toBeCloseTo(1.5, 2); // 1 + 0.5 (2d half-life)
    // Decay at display: 2 days later velocity halves, recent unchanged.
    board = await store.readModels.leaderboard(
      { now: gctx.now + 2 * DAY }, { board: 'rising', limit: 50, viewerId: 'fan2' });
    expect(board[0].velocity).toBeCloseTo(0.75, 2);
    // Unstar removes exactly its contribution.
    await store.beaches.unstar({ now: gctx.now + 2 * DAY }, { userId: 'fan2', beachId: 'b1' });
    expect(fake.docs.get('beaches/b1')).toMatchObject({ stars: 2, leaderStars: 1, recentStars: 1 });
    expect(fake.docs.get('users/fan2/starFirst/b1')).toMatchObject({ active: false, velocityCounted: false });
    // Expiry: fan's star crosses the 7-day window.
    expect(await store.readModels.expireRisingStars(
      { now: gctx.now + 8 * DAY }, { limit: 100 })).toBe(1);
    expect(fake.docs.get('beaches/b1')).toMatchObject({ recentStars: 0, leaderStars: 1 });
    expect(fake.docs.get('users/fan/starFirst/b1')?.velocityCounted).toBe(false);
    expect(await store.readModels.expireRisingStars(
      { now: gctx.now + 8 * DAY }, { limit: 100 })).toBe(0);
    board = await store.readModels.leaderboard(
      { now: gctx.now + 8 * DAY }, { board: 'rising', limit: 50, viewerId: 'fan' });
    expect(board).toHaveLength(0);
    board = await store.readModels.leaderboard(
      { now: gctx.now + 8 * DAY }, { board: 'all', limit: 50, viewerId: 'fan' });
    expect(board[0]).toMatchObject({ stars: 1, recent: 0, velocity: 0 });
  });

  it('toggleVote maintains voteCount; voteCount/voteCounts read it', async () => {
    const { fake, store } = seededGaps();
    expect(await store.readModels.toggleVote(gctx, { itemId: 'chair', userId: 'fan' })).toBe(true);
    expect(await store.readModels.toggleVote(gctx, { itemId: 'chair', userId: 'fan2' })).toBe(true);
    expect(await store.readModels.voteCount(gctx, { itemId: 'chair' })).toBe(2);
    expect(await store.readModels.myVote(gctx, { itemId: 'chair', userId: 'fan' })).toBe(true);
    expect(await store.readModels.toggleVote(gctx, { itemId: 'chair', userId: 'fan' })).toBe(false);
    expect(await store.readModels.voteCounts(gctx)).toEqual({ chair: 1 });
    expect(fake.docs.get('items/chair')?.voteCount).toBe(1);
    expect(await store.readModels.voteCount(gctx, { itemId: 'missing' })).toBe(0);
  });

  it('allowance counts live extra-beach lots, capped', async () => {
    const { fake, store } = seededGaps();
    expect(await store.beaches.allowance(gctx, { userId: 'fan' })).toBe(1);
    fake.docs.set('users/fan/inventory/l1', {
      itemId: 'beach', quantity: 2, expiresAt: null,
    });
    fake.docs.set('users/fan/inventory/l2', {
      itemId: 'beach', quantity: 5, expiresAt: gctx.now - 1, // expired
    });
    fake.docs.set('users/fan/inventory/l3', { itemId: 'chair', quantity: 9, expiresAt: null });
    expect(await store.beaches.allowance(gctx, { userId: 'fan' })).toBe(3);
  });

  it('linkNeighbors denorms + cleanup; already/taken; unlink both ends; admin unlink', async () => {
    const { fake, store } = seededGaps();
    fake.docs.set('neighborRequests/b1_right', {
      fromBeach: 'b1', toBeach: 'b2', side: 'right', createdAt: gctx.now,
    });
    fake.docs.set('neighborRequests/other_left', {
      fromBeach: 'other', toBeach: 'b1', side: 'left', createdAt: gctx.now,
    });
    fake.docs.set('neighborRequests/keep_left', {
      fromBeach: 'keep', toBeach: 'b2', side: 'left', createdAt: gctx.now,
    });
    expect(await store.beaches.linkNeighbors(gctx, { a: 'b1', side: 'right', b: 'b2' })).toBe('linked');
    expect((fake.docs.get('beaches/b1')?.neighbors as Data).right).toBe('b2');
    expect((fake.docs.get('beaches/b2')?.neighbors as Data).left).toBe('b1');
    expect(fake.docs.get('beaches/b1')?.stretchEndEligible).toBe(false);
    expect(fake.docs.has('neighborRequests/b1_right')).toBe(false);
    expect(fake.docs.has('neighborRequests/other_left')).toBe(false); // to b1 left = taken side
    expect(fake.docs.has('neighborRequests/keep_left')).toBe(true); // PG predicate verbatim
    expect(await store.beaches.linkNeighbors(gctx, { a: 'b1', side: 'right', b: 'b2' })).toBe('already');
    fake.docs.set('beaches/b3', {
      owner_id: 'fan', on_shore: true, saved: true, neighbors: { left: null, right: null },
    });
    expect(await store.beaches.linkNeighbors(gctx, { a: 'b3', side: 'right', b: 'b2' })).toBe('taken');
    // unlinkNeighbor clears both ends + takes back my request
    fake.docs.set('neighborRequests/b1_right', {
      fromBeach: 'b1', toBeach: 'b3', side: 'right', createdAt: gctx.now,
    });
    await store.beaches.unlinkNeighbor(gctx, { beachId: 'b1', side: 'right' });
    expect((fake.docs.get('beaches/b1')?.neighbors as Data).right).toBeNull();
    expect((fake.docs.get('beaches/b2')?.neighbors as Data).left).toBeNull();
    expect(fake.docs.get('beaches/b1')?.stretchEndEligible).toBe(true);
    expect(fake.docs.has('neighborRequests/b1_right')).toBe(false);
    // admin unlinkBeach: bool parity, no request delete
    expect(await store.beaches.linkNeighbors(gctx, { a: 'b1', side: 'right', b: 'b2' })).toBe('linked');
    expect(await store.admin.unlinkBeach(gctx, { beachId: 'b1', side: 'right' })).toBe(true);
    expect(await store.admin.unlinkBeach(gctx, { beachId: 'b1', side: 'right' })).toBe(false);
    expect((fake.docs.get('beaches/b2')?.neighbors as Data).left).toBeNull();
  });

  it('linkNeighbors cleanup over 498 drains after commit (fake cap enforced)', async () => {
    const { fake, store } = seededGaps();
    for (let i = 0; i < 510; i++) {
      fake.docs.set(`neighborRequests/x${i}_left`, {
        fromBeach: `x${i}`, toBeach: 'b1', side: 'left', createdAt: gctx.now,
      });
    }
    expect(await store.beaches.linkNeighbors(gctx, { a: 'b1', side: 'right', b: 'b2' })).toBe('linked');
    const left = [...fake.docs.keys()].filter((k) => k.startsWith('neighborRequests/'));
    expect(left).toHaveLength(0);
  });

  it('unstar after the rising window but before expiry removes recent/velocity', async () => {
    const { fake, store } = seededGaps();
    await store.beaches.star(
      { now: gctx.now }, { userId: 'fan', beachId: 'b1', ownerId: 'owner', day: '2023-11-14' });
    expect(fake.docs.get('beaches/b1')).toMatchObject({ recentStars: 1 });
    // Advance past the 7d window WITHOUT running expireRisingStars:
    // velocityCounted is still true, so unstar must decrement.
    const later = gctx.now + 8 * DAY;
    await store.beaches.unstar({ now: later }, { userId: 'fan', beachId: 'b1' });
    expect(fake.docs.get('beaches/b1')).toMatchObject({
      stars: 0, leaderStars: 0, recentStars: 0,
    });
    expect(fake.docs.get('beaches/b1')?.velocity).toBeCloseTo(0, 10);
    const board = await store.readModels.leaderboard(
      { now: later }, { board: 'rising', limit: 50, viewerId: 'fan' });
    expect(board).toHaveLength(0);
  });

  it('expireRisingStars clamps to 250 so flag+beach writes stay under the 500 cap', async () => {
    const { fake, store } = seededGaps();
    for (let i = 0; i < 300; i++) {
      fake.docs.set(`beaches/x${i}`, {
        owner_id: 'owner', on_shore: true, saved: true, publicEligible: true,
        stars: 1, leaderStars: 1, recentStars: 1,
        velocity: 0.01, velocityAt: gctx.now, neighbors: { left: null, right: null },
      });
      fake.docs.set(`users/fan/starFirst/x${i}`, {
        at: gctx.now - 8 * DAY, active: true, velocityCounted: true,
      });
    }
    // Fake tx enforces the 500-write cap: 300 due on distinct beaches
    // must drain 250 then 50, never throw/wedge.
    expect(await store.readModels.expireRisingStars(gctx, { limit: 1000 })).toBe(250);
    expect(await store.readModels.expireRisingStars(gctx, { limit: 1000 })).toBe(50);
    expect(await store.readModels.expireRisingStars(gctx, { limit: 1000 })).toBe(0);
    expect(fake.docs.get('beaches/x299')?.recentStars).toBe(0);
  });

  it('linkNeighbors already when paired on the opposite sides', async () => {
    const { fake, store } = seededGaps();
    // Already linked b1.left=b2 / b2.right=b1; asking b1.right->b2
    // must return 'already', not link a second time on the free sides.
    fake.docs.set('beaches/b1', {
      ...fake.docs.get('beaches/b1'), neighbors: { left: 'b2', right: null },
    });
    fake.docs.set('beaches/b2', {
      ...fake.docs.get('beaches/b2'), neighbors: { left: null, right: 'b1' },
    });
    expect(await store.beaches.linkNeighbors(gctx, { a: 'b1', side: 'right', b: 'b2' })).toBe('already');
    expect((fake.docs.get('beaches/b1')?.neighbors as Data).right).toBeNull();
    expect((fake.docs.get('beaches/b2')?.neighbors as Data).left).toBeNull();
  });
});

describe('Firestore inventory-lot wave: gift/trade/buy/settle/revoke/grants/visit', () => {
  const lctx = { now: 1_700_100_000_000 };
  function seededLots() {
    const fake = new FakeFirestore();
    const user = (id: string, extra: Data = {}) =>
      fake.docs.set(`users/${id}`, {
        creditCents: 0, debtCents: 0, name: id, createdAt: lctx.now - 1000,
        inboxSeq: 0, unreadInboxCount: 0, bagTotals: {}, ...extra,
      });
    user('giver'); user('getter'); user('creator'); user('buyer', { creditCents: 10000 });
    fake.docs.set('beaches/bg', {
      name: 'Getter', beach_name: 'Getter beach', owner_id: 'getter', code: 'GETTER',
      created_at: String(lctx.now), on_shore: true, saved: true, items: {},
      rating_count: 0, rating_avg: null, neighbors: { left: null, right: null },
    });
    const lot = (userId: string, id: string, extra: Data = {}) =>
      fake.docs.set(`users/${userId}/inventory/${id}`, {
        itemId: 'parasol', quantity: 1, source: 'pull', acquiredAt: lctx.now - 10000,
        expiresAt: null, purchaseId: null, unitCents: null, royaltyRef: null, ...extra,
      });
    return { fake, store: createFirestoreStore(fake as unknown as Firestore), user, lot };
  }
  const lotsOf = (fake: FakeFirestore, userId: string) =>
    [...fake.docs.entries()].filter(([p]) => p.startsWith(`users/${userId}/inventory/`))
      .map(([p, d]) => ({ id: p.split('/').pop()!, ...d }));

  it('gift moves oldest lot, synthesizes royalty ref, inbox + bagTotals, receipt replay', async () => {
    const { fake, store, lot } = seededLots();
    lot('giver', '10', { quantity: 2, acquiredAt: lctx.now - 20000 });
    lot('giver', '11', { quantity: 1, acquiredAt: lctx.now - 10000, royaltyRef: 'credit-agg:x', source: 'shop', unitCents: 100 });
    fake.docs.set('users/giver', { ...fake.docs.get('users/giver'), bagTotals: { parasol: 3 } });
    const c = { ...lctx, requestId: 'gift-1' };
    const sent = await store.economy.giftItem(c, { from: 'giver', to: 'getter', toBeach: 'bg', item: 'parasol', perHourLimit: 5 });
    expect(sent).toMatchObject({ status: 'sent', replayed: false });
    expect(fake.docs.get('users/giver/inventory/10')?.quantity).toBe(1);
    const got = lotsOf(fake, 'getter');
    expect(got).toHaveLength(1);
    expect(got[0]).toMatchObject({ source: 'gift', quantity: 1, royaltyRef: 'credit:10' });
    expect(fake.docs.get('users/giver')?.bagTotals).toEqual({ parasol: 2 });
    expect(fake.docs.get('users/getter')?.bagTotals).toEqual({ parasol: 1 });
    expect(fake.docs.get('users/getter')?.unreadInboxCount).toBe(1);
    const replay = await store.economy.giftItem(c, { from: 'giver', to: 'getter', toBeach: 'bg', item: 'parasol', perHourLimit: 5 });
    expect(replay).toMatchObject({ status: 'sent', replayed: true });
    expect(lotsOf(fake, 'getter')).toHaveLength(1);
    expect(await store.economy.giftItem(lctx, { from: 'giver', to: 'getter', toBeach: 'bg', item: 'nope', perHourLimit: 5 }))
      .toEqual({ status: 'not-owned' });
    fake.docs.set('users/getter/blocks/giver', { createdAt: lctx.now });
    expect(await store.economy.giftItem(lctx, { from: 'giver', to: 'getter', toBeach: 'bg', item: 'parasol', perHourLimit: 5 }))
      .toEqual({ status: 'blocked' });
  });

  it('trade-in newest-first, royalty component reversal, short/not-tradeable, replay', async () => {
    const { fake, store, lot } = seededLots();
    // Creator lot: 4 units @100c, aggregated royalty 120c (30/unit).
    lot('buyer', '20', { quantity: 4, source: 'shop', unitCents: 100, royaltyRef: 'credit-agg:buy1', acquiredAt: lctx.now - 5000 });
    lot('buyer', '21', { quantity: 2, source: 'pull', acquiredAt: lctx.now - 9000 });
    fake.docs.set('users/buyer', { ...fake.docs.get('users/buyer'), bagTotals: { parasol: 6 } });
    const { createHash } = await import('node:crypto');
    const royaltyId = createHash('sha256').update('credit-agg:buy1').digest('hex');
    fake.docs.set(`creatorRoyalties/${royaltyId}`, {
      id: 7, legacyId: 7, submissionId: 'sub1', creatorUserId: 'creator', buyerUserId: 'buyer',
      productId: 'creator_x', purchaseRef: 'credit-agg:buy1', storePurchaseId: null,
      salePriceCents: 400, creditCents: 120, units: 4, reversedUnits: 0, reversedCents: 0,
      refundedAt: null, createdAt: lctx.now - 5000,
    });
    fake.docs.set('itemSubmissions/sub1', { salesCount: 4, totalCreditEarnedCents: 120 });
    fake.docs.set('users/creator', { ...fake.docs.get('users/creator'), creditCents: 120 });
    const c = { ...lctx, requestId: 'trade-1' };
    const traded = await store.economy.tradeIn(c, { userId: 'buyer', lines: [{ item: 'parasol', quantity: 3, listCents: 50 }] });
    expect(traded).toMatchObject({ status: 'traded', lines: [{ item: 'parasol', quantity: 3, cents: 300 }], replayed: false });
    expect(fake.docs.get('users/buyer/inventory/20')?.quantity).toBe(1);
    expect(fake.docs.get(`creatorRoyalties/${royaltyId}`)).toMatchObject({ reversedUnits: 3, reversedCents: 90, refundedAt: null });
    expect(fake.docs.get('users/creator')).toMatchObject({ creditCents: 30, debtCents: 0 });
    expect(fake.docs.get('itemSubmissions/sub1')).toMatchObject({ salesCount: 1, totalCreditEarnedCents: 30 });
    expect([...fake.docs.keys()].filter((p) => p.startsWith('tradeIns/'))).toHaveLength(1);
    const replay = await store.economy.tradeIn(c, { userId: 'buyer', lines: [{ item: 'parasol', quantity: 3, listCents: 50 }] });
    expect(replay).toMatchObject({ status: 'traded', replayed: true });
    expect(await store.economy.tradeIn(lctx, { userId: 'buyer', lines: [{ item: 'parasol', quantity: 99, listCents: 50 }] }))
      .toMatchObject({ status: 'short', item: 'parasol' });
    fake.docs.set('uniqueItems/nautilus', { ownerId: 'buyer', foundBy: 'buyer', foundAt: lctx.now });
    expect(await store.economy.tradeIn(lctx, { userId: 'buyer', lines: [{ item: 'nautilus', quantity: 1, listCents: 50 }] }))
      .toEqual({ status: 'not-tradeable', item: 'nautilus' });
  });

  it('credit-shop buy: debit, mergeable consolidates, creator lot + royalty, receipt/insufficient', async () => {
    const { fake, store, lot } = seededLots();
    lot('buyer', '30', { itemId: 'towel', quantity: 1, source: 'shop', unitCents: 50, acquiredAt: lctx.now - 9000 });
    fake.docs.set('itemSubmissions/sub1', { salesCount: 0, totalCreditEarnedCents: 0 });
    const args = {
      userId: 'buyer', ref: 'basket', paidCents: 300, freeOnly: false,
      payload: { basket: ['towel', 'parasol'] },
      grant: [
        { item: 'towel', quantity: 2, unitCents: 50, mergeable: true, royaltyRef: null },
        { item: 'parasol', quantity: 2, unitCents: 100, mergeable: false, royaltyRef: 'credit-agg:buy2' },
      ],
      royalties: [{
        offerId: 'sub1', creatorId: 'creator', productId: 'creator_x', offerStatus: 'approved',
        ref: 'credit-agg:buy2', paidCents: 200, units: 2, creditCents: 60,
      }],
    };
    const c = { ...lctx, requestId: 'buy-1' };
    expect(await store.money.creditPurchaseReceipt(c, { userId: 'buyer', ref: 'basket', freeOnly: false, payload: args.payload })).toBeNull();
    const bought = await store.money.claimCreditPurchase(c, args);
    expect(bought).toMatchObject({ status: 'granted', paidCents: 300, creditCents: 9700 });
    expect(fake.docs.get('users/buyer/inventory/30')?.quantity).toBe(3);
    const parasols = lotsOf(fake, 'buyer').filter((l) => l.itemId === 'parasol');
    expect(parasols).toHaveLength(1);
    expect(parasols[0]).toMatchObject({ quantity: 2, royaltyRef: 'credit-agg:buy2', unitCents: 100 });
    expect(fake.docs.get('users/creator')?.creditCents).toBe(60);
    expect(fake.docs.get('itemSubmissions/sub1')).toMatchObject({ salesCount: 2, totalCreditEarnedCents: 60 });
    expect(await store.money.claimCreditPurchase(c, args)).toMatchObject({ status: 'already', paidCents: 300 });
    expect(await store.money.claimCreditPurchase({ ...lctx, requestId: 'buy-2' }, { ...args, paidCents: 999999 }))
      .toMatchObject({ status: 'insufficient' });
    // Insufficient claimed no receipt: top-up + same requestId succeeds.
    fake.docs.set('users/buyer', { ...fake.docs.get('users/buyer'), creditCents: 2000000 });
    expect(await store.money.claimCreditPurchase({ ...lctx, requestId: 'buy-2' }, { ...args, paidCents: 999999 }))
      .toMatchObject({ status: 'granted' });
  });

  it('settle store purchase grants lots, duplicate already, revoke expires + claws once, tombstone wins', async () => {
    const { fake, store } = seededLots();
    const settle = () => store.money.settleStorePurchase(lctx, {
      userId: 'buyer', store: 'apple', transactionId: 'txn1', productId: 'pack_founder',
      environment: 'Production', purchasedAt: lctx.now, awardCreator: false,
    });
    const granted = await settle();
    expect(granted.status).toBe('granted');
    expect(granted.purchaseId).toBeTruthy();
    expect(lotsOf(fake, 'buyer').filter((l) => Number(l.quantity) > 0)).toHaveLength(5);
    expect(await settle()).toMatchObject({ status: 'already', ownerId: 'buyer' });
    expect(await store.money.revokePurchase(lctx, { store: 'apple', transactionId: 'txn1' })).toBe('revoked');
    for (const l of lotsOf(fake, 'buyer')) expect(l.expiresAt).toBe(lctx.now);
    expect(await store.money.revokePurchase(lctx, { store: 'apple', transactionId: 'txn1' })).toBe('already');
    // Refund-before-purchase: tombstone, then settle answers refunded.
    expect(await store.money.revokePurchase(lctx, { store: 'apple', transactionId: 'txn2' })).toBe('unknown');
    expect(await store.money.settleStorePurchase(lctx, {
      userId: 'buyer', store: 'apple', transactionId: 'txn2', productId: 'pack_founder',
      environment: 'Production', purchasedAt: lctx.now, awardCreator: false,
    })).toMatchObject({ status: 'refunded' });
  });

  it('settle web order with promo, cancel refunds; steam settle + admin refund', async () => {
    const { fake, store } = seededLots();
    fake.docs.set('webOrders/wo1', {
      userId: 'buyer', productId: 'pack_founder', amountCents: 999, sandbox: false,
      createdAt: lctx.now, creatorSubmissionId: null, promoCode: 'BONUS',
      provider: 'stripe', providerOrderId: 'pi_1', status: 'created', paidAt: null,
    });
    fake.docs.set('promoCodes/BONUS', {
      kind: 'bucks', value: 5, appliesTo: null, maxUses: null, uses: 0, active: true, expiresAt: null,
    });
    const before = Number(fake.docs.get('users/buyer')?.creditCents);
    const settled = await store.money.settleWebOrder(lctx, {
      orderId: 'wo1', provider: 'stripe', providerOrderId: 'pi_1', testPayment: false,
    });
    expect(settled).toEqual({ status: 'granted', promo: 'bonus:50' });
    expect(Number(fake.docs.get('users/buyer')?.creditCents)).toBe(before + 50);
    expect(fake.docs.get('webOrders/wo1')?.status).toBe('paid');
    expect(await store.money.settleWebOrder(lctx, {
      orderId: 'wo1', provider: 'stripe', providerOrderId: 'pi_1', testPayment: false,
    })).toEqual({ status: 'already', promo: null });
    await store.money.cancelWebOrder(lctx, { orderId: 'wo1' });
    expect(fake.docs.get('webOrders/wo1')?.status).toBe('refunded');
    // Promo bonus clawed back exactly once (pack has no bucks component).
    expect(Number(fake.docs.get('users/buyer')?.creditCents)).toBe(before);
    await store.money.cancelWebOrder(lctx, { orderId: 'wo1' });
    expect(Number(fake.docs.get('users/buyer')?.creditCents)).toBe(before);

    fake.docs.set('steamOrders/42', {
      userId: 'buyer', steamId: 's1', productId: 'item_parasol', amountCents: 99,
      sandbox: false, createdAt: lctx.now, creatorSubmissionId: null,
      transId: null, status: 'created', paidAt: null,
    });
    expect(await store.money.settleSteamOrder(lctx, { orderId: '42', userId: 'buyer', transId: 'st1' }))
      .toEqual({ status: 'granted' });
    expect(fake.docs.get('steamOrders/42')).toMatchObject({ status: 'paid', transId: 'st1' });
    const purchase = [...fake.docs.entries()].find(([p, d]) => p.startsWith('purchases/') && d.store === 'steam');
    const refunded = await store.admin.refundPurchase(lctx, {
      purchaseId: String(purchase![1].legacyId), reason: 'test', actor: 'admin',
    });
    expect(refunded).toMatchObject({ refundedAt: lctx.now });
    expect(fake.docs.get('steamOrders/42')?.status).toBe('refunded');
    expect(await store.admin.refundPurchase(lctx, {
      purchaseId: String(purchase![1].legacyId), reason: 'test', actor: 'admin',
    })).toBe('already-refunded');
    expect(await store.admin.refundPurchase(lctx, { purchaseId: '999999', reason: '', actor: 'admin' }))
      .toBe('not-found');
  });

  it('pull/dig/guide/referral grants consolidate reward lots', async () => {
    const { fake, store } = seededLots();
    fake.docs.set('users/giver/pullState/daily', { count: 0, nextAt: 0 });
    expect(await store.economy.claimPull(lctx, {
      userId: 'giver', pool: 'daily', missed: false, item: 'towel', rarity: 'common', waitMs: 1000, count: 0,
    })).toBe(true);
    expect(await store.economy.claimPull(lctx, {
      userId: 'giver', pool: 'daily', missed: false, item: 'towel', rarity: 'common', waitMs: 1000, count: 0,
    })).toBe(false);
    expect(await store.economy.claimPaidPull(lctx, {
      userId: 'buyer', pool: 'vending', priceCents: 100, item: 'towel', rarity: 'rare',
    })).toMatchObject({ bucks: 990 });
    fake.docs.set('users/giver/private/digState', { day: '2023-11-14', finds: 0, meterM: 50, lastBankAt: lctx.now });
    expect(await store.economy.claimDigFind(lctx, {
      userId: 'giver', day: '2023-11-14', thresholdM: 20, item: 'towel', rarity: 'common',
    })).toBe(true);
    // Pull + dig towels consolidated into one pull-source lot.
    const towels = lotsOf(fake, 'giver').filter((l) => l.itemId === 'towel');
    expect(towels).toHaveLength(1);
    expect(towels[0].quantity).toBe(2);
    const step = await store.economy.guideStep(lctx, {
      userId: 'giver', step: 'first', gift: 'shell', bonusGift: 'gem', bonusSteps: 1,
    });
    expect(step).toEqual({ isNew: true, gift: 'shell', bonus: 'gem' });
    expect(await store.economy.guideStep(lctx, {
      userId: 'giver', step: 'first', gift: 'shell', bonusGift: 'gem', bonusSteps: 1,
    })).toEqual({ isNew: false, gift: null, bonus: null });
    const claimed = await store.economy.claimReferral(lctx, {
      inviteeId: 'getter', inviterId: 'giver', code: 'GIVER', bonusBucks: 10,
      bonusCents: 100, cap: 5, claimWindowMs: 86400000,
    });
    expect(claimed).toEqual({ status: 'claimed', rank: 1 });
    expect(fake.docs.get('users/getter')?.creditCents).toBe(100);
    expect(fake.docs.get('users/giver')?.creditCents).toBe(100);
    expect(await store.economy.claimReferral(lctx, {
      inviteeId: 'getter', inviterId: 'giver', code: 'GIVER', bonusBucks: 10,
      bonusCents: 100, cap: 5, claimWindowMs: 86400000,
    })).toEqual({ status: 'already' });
    // Legacy settle: unqualified referral + enough counted steps.
    fake.docs.set('referrals/buyer', {
      inviterId: 'giver', code: 'GIVER', createdAt: lctx.now - 1000,
      qualifiedAt: null, rewardRank: null, rewardItem: null, bonusBucks: null,
    });
    fake.docs.set('users/buyer/guideSteps/a', { doneAt: lctx.now });
    await store.economy.settleReferral(lctx, { inviteeId: 'buyer', settleSteps: 1 });
    expect(fake.docs.get('referrals/buyer')).toMatchObject({ rewardRank: 2 });
    expect(fake.docs.get('referrals/buyer')?.qualifiedAt).toBe(lctx.now);
  });

  it('visit: gift+note+rating together, rating counters, limits and suspension', async () => {
    const { fake, store, lot } = seededLots();
    lot('giver', '40', { quantity: 1 });
    const visited = await store.comms.visitBeach(lctx, {
      userId: 'giver', ownerId: 'getter', beachId: 'bg', shells: 5,
      note: 'nice beach', quick: false, item: 'parasol', day: '2023-11-14',
      notesPerHour: 5, notesPerBeachDay: 5, ratingEveryMs: 1000, giftPerHourLimit: 5,
    });
    expect(visited).toEqual({ status: 'visited' });
    expect(lotsOf(fake, 'getter')).toHaveLength(1);
    expect(fake.docs.get('beaches/bg')).toMatchObject({ rating_count: 1, rating_avg: 5 });
    const notes = [...fake.docs.entries()].filter(([p]) => p.startsWith('notes/'));
    expect(notes).toHaveLength(1);
    expect(notes[0][1]).toMatchObject({ body: 'nice beach', hiddenAt: null });
    const inbox = [...fake.docs.entries()].filter(([p]) => p.startsWith('users/getter/inbox/'));
    expect(inbox).toHaveLength(1);
    expect(inbox[0][1]).toMatchObject({ kind: 'visit', shells: 5, itemId: 'parasol' });
    // Rating change inside the window is rate-limited; same shells is a no-op visit.
    expect(await store.comms.visitBeach({ now: lctx.now + 100 }, {
      userId: 'giver', ownerId: 'getter', beachId: 'bg', shells: 3,
      note: null, quick: false, item: null, day: '2023-11-14',
      notesPerHour: 5, notesPerBeachDay: 5, ratingEveryMs: 1000, giftPerHourLimit: 5,
    })).toEqual({ status: 'rating-rate-limited' });
    fake.docs.set('users/giver', { ...fake.docs.get('users/giver'), notesSuspendedUntil: lctx.now + 99999 });
    expect(await store.comms.visitBeach(lctx, {
      userId: 'giver', ownerId: 'getter', beachId: 'bg', shells: null,
      note: 'again', quick: false, item: null, day: '2023-11-14',
      notesPerHour: 5, notesPerBeachDay: 5, ratingEveryMs: 1000, giftPerHourLimit: 5,
    })).toMatchObject({ status: 'notes-suspended' });
    // Rating alone folds into the day row and updates counters.
    expect(await store.comms.visitBeach({ now: lctx.now + 2000 }, {
      userId: 'buyer', ownerId: 'getter', beachId: 'bg', shells: 3,
      note: null, quick: false, item: null, day: '2023-11-14',
      notesPerHour: 5, notesPerBeachDay: 5, ratingEveryMs: 1000, giftPerHourLimit: 5,
    })).toEqual({ status: 'visited' });
    expect(fake.docs.get('beaches/bg')).toMatchObject({ rating_count: 2, rating_avg: 4 });
    expect([...fake.docs.keys()].some((p) => p.includes('fold_rating_bg_2023-11-14'))).toBe(true);
  });

  it('trade aggregates same-ref royalty components; guide doneAt and ghost buyer guarded', async () => {
    const { fake, store, lot } = seededLots();
    lot('buyer', '50', { quantity: 2, source: 'shop', unitCents: 100, royaltyRef: 'credit-agg:multi', acquiredAt: lctx.now - 5000 });
    lot('buyer', '51', { quantity: 2, source: 'shop', unitCents: 100, royaltyRef: 'credit-agg:multi', acquiredAt: lctx.now - 4000 });
    fake.docs.set('users/buyer', { ...fake.docs.get('users/buyer'), bagTotals: { parasol: 4 } });
    const { createHash } = await import('node:crypto');
    const royaltyId = createHash('sha256').update('credit-agg:multi').digest('hex');
    fake.docs.set(`creatorRoyalties/${royaltyId}`, {
      id: 9, legacyId: 9, submissionId: 'sub1', creatorUserId: 'creator', buyerUserId: 'buyer',
      productId: 'creator_x', purchaseRef: 'credit-agg:multi', storePurchaseId: null,
      salePriceCents: 400, creditCents: 120, units: 4, reversedUnits: 0, reversedCents: 0,
      refundedAt: null, createdAt: lctx.now - 5000,
    });
    fake.docs.set('itemSubmissions/sub1', { salesCount: 4, totalCreditEarnedCents: 120 });
    fake.docs.set('users/creator', { ...fake.docs.get('users/creator'), creditCents: 120 });
    const traded = await store.economy.tradeIn(lctx, { userId: 'buyer', lines: [{ item: 'parasol', quantity: 4, listCents: 50 }] });
    expect(traded).toMatchObject({ status: 'traded' });
    expect(fake.docs.get(`creatorRoyalties/${royaltyId}`)).toMatchObject({ reversedUnits: 4, reversedCents: 120, refundedAt: lctx.now });
    expect(fake.docs.get('itemSubmissions/sub1')).toMatchObject({ salesCount: 0, totalCreditEarnedCents: 0 });
    expect(fake.docs.get('users/creator')).toMatchObject({ creditCents: 0, debtCents: 0 });

    fake.docs.set('users/giver/guideSteps/invite', { doneAt: lctx.now - 9999 });
    expect(await store.economy.claimReferral(lctx, {
      inviteeId: 'getter', inviterId: 'giver', code: 'GIVER', bonusBucks: 10,
      bonusCents: 100, cap: 5, claimWindowMs: 86400000,
    })).toEqual({ status: 'claimed', rank: 1 });
    expect(fake.docs.get('users/giver/guideSteps/invite')?.doneAt).toBe(lctx.now - 9999);
    expect(fake.docs.get('referrals/getter')).toMatchObject({ inviteeId: 'getter', inviterId: 'giver' });

    await expect(store.money.claimCreditPurchase({ ...lctx, requestId: 'ghost-buy' }, {
      userId: 'ghost', ref: 'basket', paidCents: 0, freeOnly: true, payload: {},
      grant: [{ item: 'towel', quantity: 1, unitCents: 0, mergeable: true, royaltyRef: null }],
      royalties: [],
    })).rejects.toBeInstanceOf(StoreError);
    expect([...fake.docs.keys()].filter((path) => path.startsWith('users/ghost'))).toHaveLength(0);
  });

  it('spent-to-zero lot revives with fresh acquiredAt; absent bagTotals seeds from full lots', async () => {
    const { fake, store, lot } = seededLots();
    const giver = { ...fake.docs.get('users/giver') };
    delete giver.bagTotals;
    fake.docs.set('users/giver', giver);
    lot('giver', '60', { itemId: 'towel', quantity: 0, acquiredAt: lctx.now - 99999 });
    lot('giver', '61', { itemId: 'shell', quantity: 3, source: 'reward' });
    fake.docs.set('users/giver/pullState/daily', { count: 0, nextAt: 0 });
    expect(await store.economy.claimPull(lctx, {
      userId: 'giver', pool: 'daily', missed: false, item: 'towel', rarity: 'common', waitMs: 1000, count: 0,
    })).toBe(true);
    // Revived in place, not a fresh lot doc.
    expect(lotsOf(fake, 'giver').filter((l) => l.itemId === 'towel')).toHaveLength(1);
    expect(fake.docs.get('users/giver/inventory/60')).toMatchObject({ quantity: 1, acquiredAt: lctx.now });
    // Seeded from the full lot set (shell 3), then the grant delta.
    expect(fake.docs.get('users/giver')?.bagTotals).toEqual({ shell: 3, towel: 1 });
  });

  it('unique item owner transfers on gift; receipt request-conflict on payload change', async () => {
    const { fake, store, lot } = seededLots();
    lot('giver', '62', { itemId: 'nautilus', quantity: 1, source: 'reward' });
    fake.docs.set('uniqueItems/nautilus', { ownerId: 'giver', foundBy: 'giver', foundAt: lctx.now - 1000 });
    const c = { ...lctx, requestId: 'gift-unique' };
    expect(await store.economy.giftItem(c, { from: 'giver', to: 'getter', toBeach: 'bg', item: 'nautilus', perHourLimit: 5 }))
      .toMatchObject({ status: 'sent', replayed: false });
    expect(fake.docs.get('uniqueItems/nautilus')?.ownerId).toBe('getter');
    expect(lotsOf(fake, 'getter').filter((l) => l.itemId === 'nautilus')).toHaveLength(1);
    // Same requestId, different payload: conflict, nothing moves.
    expect(await store.economy.giftItem(c, { from: 'giver', to: 'getter', toBeach: 'bg', item: 'parasol', perHourLimit: 5 }))
      .toEqual({ status: 'request-conflict' });
  });

  it('revoke expires cross-owner lots and claws trade-in component; partial lots never seed bagTotals', async () => {
    const { fake, store, lot } = seededLots();
    const { createHash } = await import('node:crypto');
    const purchaseDocId = `apple_${createHash('sha256').update('txnX').digest('hex')}`;
    fake.docs.set(`purchases/${purchaseDocId}`, {
      id: 77, legacyId: 77, userId: 'buyer', store: 'apple', transactionId: 'txnX',
      productId: 'pack_founder', environment: 'Production',
      purchasedAt: lctx.now - 1000, grantedAt: lctx.now - 1000, refundedAt: null,
    });
    lot('buyer', '70', { itemId: 'towel', quantity: 1, source: 'shop', purchaseId: 77 });
    // Getter holds a gifted purchase lot, traded it in, and has no
    // bagTotals map: revoke registers only the purchase lot, so it
    // must not seed (and persist) a partial map when clawing back.
    const getter = { ...fake.docs.get('users/getter'), creditCents: 500 };
    delete getter.bagTotals;
    fake.docs.set('users/getter', getter);
    lot('getter', '71', {
      itemId: 'parasol', quantity: 1, source: 'gift', purchaseId: 77, royaltyRef: 'store:77',
    });
    lot('getter', '72', { itemId: 'shell', quantity: 3, source: 'reward' });
    fake.docs.set('tradeIns/trade-x', {
      userId: 'getter', inventoryId: '71', itemId: 'parasol', quantity: 1,
      valueCents: 100, purchaseId: 77, createdAt: lctx.now - 500,
    });
    expect(await store.money.revokePurchase(lctx, { store: 'apple', transactionId: 'txnX' })).toBe('revoked');
    expect(fake.docs.get('users/buyer/inventory/70')?.expiresAt).toBe(lctx.now);
    expect(fake.docs.get('users/getter/inventory/71')?.expiresAt).toBe(lctx.now);
    expect(fake.docs.get('users/getter/inventory/72')?.expiresAt).toBeNull();
    expect(fake.docs.get('users/getter')?.creditCents).toBe(400);
    expect(fake.docs.get('users/getter')?.bagTotals).toBeUndefined();
    expect([...fake.docs.keys()].filter((p) => p.startsWith('refundObligations/'))).toHaveLength(1);
    expect(await store.money.revokePurchase(lctx, { store: 'apple', transactionId: 'txnX' })).toBe('already');
    expect(fake.docs.get('users/getter')?.creditCents).toBe(400);
  });

  it('settle with awardCreator pays creator royalty once', async () => {
    const { fake, store } = seededLots();
    fake.docs.set('itemSubmissions/sub1', {
      id: 'sub1', submitterUserId: 'creator', productId: 'item_parasol', itemId: 'parasol',
      approvedPriceCents: 500, forSale: true, status: 'approved',
      salesCount: 0, totalCreditEarnedCents: 0,
    });
    fake.docs.set('submissionProductIds/item_parasol', { owner: 'sub1' });
    fake.docs.set('itemSubmissions/sub1/priceHistory/0001700100000000_1', {
      changedAt: lctx.now - 1000, legacyId: 1, priceCents: 500,
    });
    const granted = await store.money.settleStorePurchase(lctx, {
      userId: 'buyer', store: 'apple', transactionId: 'txnC', productId: 'item_parasol',
      environment: 'Production', purchasedAt: lctx.now, awardCreator: true,
    });
    expect(granted.status).toBe('granted');
    // 30% of the 500c price-at-purchase, rounded to whole bucks-cents.
    expect(fake.docs.get('users/creator')?.creditCents).toBe(150);
    expect(fake.docs.get('itemSubmissions/sub1')).toMatchObject({ salesCount: 1, totalCreditEarnedCents: 150 });
    const royalties = [...fake.docs.entries()].filter(([p]) => p.startsWith('creatorRoyalties/'));
    expect(royalties).toHaveLength(1);
    expect(royalties[0][1]).toMatchObject({
      purchaseRef: `store:${granted.purchaseId}`, creditCents: 150, units: 1,
    });
    expect(fake.docs.get(`royaltyStorePurchases/${granted.purchaseId}`)).toBeTruthy();
  });

  it('ghost buyer priced claim is insufficient; zero-cent debits log spend; same-ms repeats do not overwrite', async () => {
    const { fake, store, lot } = seededLots();
    expect(await store.money.claimCreditPurchase({ ...lctx, requestId: 'ghost-priced' }, {
      userId: 'ghost', ref: 'basket', paidCents: 100, freeOnly: false, payload: {},
      grant: [{ item: 'towel', quantity: 1, unitCents: 100, mergeable: true, royaltyRef: null }],
      royalties: [],
    })).toMatchObject({ status: 'insufficient', neededCents: 100, availableCents: 0 });
    const ledgerRows = () => [...fake.docs.entries()]
      .filter(([p]) => p.startsWith('users/buyer/creditLedger/')).map(([, d]) => d);
    // Two free claims, same ref + same ms: each logs its own 0 spend.
    for (const requestId of ['free-1', 'free-2']) {
      expect(await store.money.claimCreditPurchase({ ...lctx, requestId }, {
        userId: 'buyer', ref: 'freebasket', paidCents: 0, freeOnly: true, payload: { requestId },
        grant: [{ item: 'towel', quantity: 1, unitCents: 0, mergeable: true, royaltyRef: null }],
        royalties: [],
      })).toMatchObject({ status: 'granted', paidCents: 0 });
    }
    expect(ledgerRows().filter((r) => r.kind === 'spend' && r.ref === 'freebasket'))
      .toEqual([
        expect.objectContaining({ amountCents: 0 }),
        expect.objectContaining({ amountCents: 0 }),
      ]);
    // Two zero-price paid pulls, same pool/item/ms: distinct pull
    // logs and spend rows.
    for (let i = 0; i < 2; i++) {
      expect(await store.economy.claimPaidPull(lctx, {
        userId: 'buyer', pool: 'vending', priceCents: 0, item: 'towel', rarity: 'rare',
      })).toMatchObject({ bucks: 1000 });
    }
    expect([...fake.docs.keys()].filter((p) => p.startsWith('users/buyer/pulls/'))).toHaveLength(2);
    expect(ledgerRows().filter((r) => r.kind === 'spend' && r.ref === 'pull:vending')).toHaveLength(2);
    // Two same-ms trades of the same lot/take/unit: distinct tradeIns.
    lot('buyer', '80', { itemId: 'parasol', quantity: 4, source: 'pull' });
    for (let i = 0; i < 2; i++) {
      expect(await store.economy.tradeIn(lctx, {
        userId: 'buyer', lines: [{ item: 'parasol', quantity: 1, listCents: 50 }],
      })).toMatchObject({ status: 'traded' });
    }
    expect([...fake.docs.keys()].filter((p) => p.startsWith('tradeIns/'))).toHaveLength(2);
    expect(fake.docs.get('users/buyer/inventory/80')?.quantity).toBe(2);
  });

  it('lot wave commands are no longer tracked gaps', () => {
    for (const cmd of [
      'economy.giftItem', 'economy.tradeIn', 'money.claimCreditPurchase',
      'money.settleStorePurchase', 'money.revokePurchase', 'comms.visitBeach',
      'admin.refundPurchase', 'economy.claimReferral',
    ]) {
      expect(FIRESTORE_NOT_IMPLEMENTED_COMMANDS).not.toContain(cmd);
    }
    expect(FIRESTORE_NOT_IMPLEMENTED_COMMANDS).toHaveLength(28);
  });
});
