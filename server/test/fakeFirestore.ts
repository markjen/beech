// Minimal in-memory fake of the Firestore surface the BeechStore
// forms use, shared by the Firestore contract tests. Models point
// reads, queries (incl. collection groups, documentId cursors,
// nested-field filters), buffered transaction writes applied
// atomically at commit, discard on throw, reads-before-writes, the
// 500-write transaction cap, and (opt-in) callback re-run / ABORTED
// injection — so CI needs no emulator or credentials. Real
// Firestore behavior (contention, indexes, limits) is proven
// against staging databases, deliberately not in CI.
//
// Fake-only divergences: a missing field reads as null in where()
// and sorts as null in orderBy(), while real Firestore excludes
// docs missing the field. Seed explicit nulls; don't write a test
// that relies on missing-field matching.
import type { FieldPath } from '@google-cloud/firestore';

export type Data = Record<string, unknown>;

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
  where(field: string | FieldPath, op: string, value: unknown) {
    // FieldPath.documentId() filters compare against the doc id;
    // dotted strings are nested-field paths (neighbors.left).
    const fieldName = typeof field === 'string' ? field : '__name__';
    // Real Firestore rejects inequality filters on two fields in one
    // query (wave 7 candidates bug) — model it so it cannot regress.
    const inequality = ['!=', '<', '<=', '>', '>='].includes(op);
    if (inequality && this.filters.some(
      (f) => f.field !== fieldName && ['!=', '<', '<=', '>', '>='].includes(f.op))) {
      throw new Error(`fake: inequality filters on two fields (${fieldName}) — real Firestore rejects this query`);
    }
    return new FakeQuery(this.db, this.path, this.orders, this.max, this.cursorId, [
      ...this.filters,
      { field: fieldName, op, value },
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
          const v = field === '__name__'
            ? (typeof value === 'string' && value.includes('/') ? d.ref.path : d.id)
            : field.split('.').reduce<unknown>(
                (acc, part) => (acc as Data | null)?.[part], d.data() ?? null,
              ) ?? null;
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

export class FakeFirestore {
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

