// Shadow command stream acceptance tests (plan §7.1, ShadowReplay TLA,
// #330): 41/42 interleaving, two-user gift, worker death after target
// commit, source deletion during restart, omitted-update detection,
// version-matched compare accounting. Dark by default — no serving
// path records; these tests opt in explicitly.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Db } from '../src/db.js';
import { createPgDb } from '../src/db.js';
import { createPgStore } from '../src/store/pg.js';
import {
  applyShadowCommands, canonicalize, compareShadowRead, createFirestoreShadowTarget,
  establishSnapshotBoundary, newShadowCounters, parseShadowStream, readShadowCommands,
  resumeShadowWriters, seedShadowProgress, shadowDigest, shadowStreamState, withShadowCommand,
  ShadowPausedError, type ShadowJournalRow, type ShadowTarget,
} from '../src/store/shadow.js';
import { openTestDb } from './testDb.js';

let db: Db;
beforeAll(async () => { db = await openTestDb(); });
afterAll(async () => { await db.close(); });

const ctx = { now: 1_700_000_000_000 };

async function seedUser(): Promise<string> {
  const id = randomUUID();
  const code = id.replace(/[^a-z0-9]/gi, '').slice(0, 6).toUpperCase();
  await db.query(
    'INSERT INTO users (id, provider, provider_sub, name, neighbor_code, created_at) VALUES ($1, $2, $3, $4, $5, $6)',
    [id, 'dev', id, 'Shadow Tester', code, ctx.now],
  );
  return id;
}

function row(seq: number, command: string, args: unknown, result: unknown, postState?: unknown): ShadowJournalRow {
  return {
    seq, command, version: 1, ctx: { now: ctx.now }, args,
    resultDigest: shadowDigest(result), effectDigest: shadowDigest([]),
    postStateDigest: postState === undefined ? null : shadowDigest(postState),
    createdAt: ctx.now,
  };
}

/** In-memory target with atomic tx (snapshot/rollback) semantics. */
class FakeTarget implements ShadowTarget {
  docs = new Map<string, Record<string, unknown>>();
  progressSeq = 0;
  receipts = new Set<number>();
  constructor(private dispatchFn: (docs: Map<string, Record<string, unknown>>, r: ShadowJournalRow) =>
    Promise<{ result: unknown; effects?: unknown; postState?: unknown }>) {}
  async progress() { return this.progressSeq; }
  async seedProgress(seq: number) { this.progressSeq = seq; }
  async transact<T>(fn: (tx: never) => Promise<T>): Promise<T> {
    const docs = new Map([...this.docs].map(([k, v]) => [k, { ...v }]));
    const receipts = new Set(this.receipts);
    let progress = this.progressSeq;
    const tx = {
      progress: async () => progress,
      hasReceipt: async (seq: number) => receipts.has(seq),
      dispatch: (r: ShadowJournalRow) => this.dispatchFn(docs, r),
      commitReceipt: async (seq: number) => { receipts.add(seq); progress = seq; },
    };
    const out = await fn(tx as never); // throw = rollback, nothing commits
    this.docs = docs; this.receipts = receipts; this.progressSeq = progress;
    return out;
  }
}

describe('shadow stream flag + canonicalization', () => {
  it('SHADOW_STREAM defaults dark, parses explicit values, rejects junk', () => {
    expect(parseShadowStream({})).toBe(false);
    expect(parseShadowStream({ SHADOW_STREAM: '0' })).toBe(false);
    expect(parseShadowStream({ SHADOW_STREAM: 'off' })).toBe(false);
    expect(parseShadowStream({ SHADOW_STREAM: '1' })).toBe(true);
    expect(() => parseShadowStream({ SHADOW_STREAM: 'yes' })).toThrow(/SHADOW_STREAM/);
  });

  it('canonicalize sorts keys, redacts secrets, digests blobs', () => {
    expect(canonicalize({ b: 1, a: { refreshToken: 'x', n: 2n } }))
      .toEqual({ a: { n: 2, refreshToken: '[redacted]' }, b: 1 });
    const blob = canonicalize(Buffer.from('sand')) as { len: number; sha256: string };
    expect(blob.len).toBe(4);
    expect(blob.sha256).toHaveLength(64);
    expect(shadowDigest({ a: 1, b: 2 })).toBe(shadowDigest({ b: 2, a: 1 }));
  });

  it('redaction covers bearer-like fields; hashes and bare code survive', () => {
    const out = canonicalize({
      deviceToken: 'a', sessionToken: 'b', token: 'c', apiKey: 'd',
      authorization: 'e', cookie: 'f', linkCode: 'g', verificationCode: 'h',
      giftCardCode: 'i', otp: 'j', endpoint: 'https://push.example/x',
      p256dh: 'k', auth: 'l', password: 'm',
      // Replay needs these and they are not secret: hashes minted at the
      // command boundary, public beach/promo code, author-ish names.
      tokenHash: 'th', codeHash: 'ch', sessionHash: 'sh', code: 'ABC123',
      authorId: 'u1', footprint: 'sand',
    }) as Record<string, unknown>;
    for (const k of ['deviceToken', 'sessionToken', 'token', 'apiKey', 'authorization',
      'cookie', 'linkCode', 'verificationCode', 'giftCardCode', 'otp', 'endpoint',
      'p256dh', 'auth', 'password']) {
      expect(out[k], k).toBe('[redacted]');
    }
    expect(out).toMatchObject({
      tokenHash: 'th', codeHash: 'ch', sessionHash: 'sh', code: 'ABC123',
      authorId: 'u1', footprint: 'sand',
    });
  });

  it('canonicalize tags Date/Map/Set/non-finite instead of collapsing', () => {
    const d = new Date('2027-01-01T00:00:00.000Z');
    expect(canonicalize({ at: d })).toEqual({ at: { $date: '2027-01-01T00:00:00.000Z' } });
    // Distinct values must not share a digest ({} / null collapse).
    expect(shadowDigest({ at: d })).not.toBe(shadowDigest({ at: {} }));
    expect(shadowDigest({ at: d })).not.toBe(shadowDigest({ at: d.toISOString() }));
    expect(shadowDigest(new Map([['a', 1]]))).not.toBe(shadowDigest({}));
    expect(shadowDigest(new Map([['a', 1], ['b', 2]])))
      .toBe(shadowDigest(new Map([['b', 2], ['a', 1]]))); // order-insensitive
    expect(shadowDigest(new Set([1, 2]))).toBe(shadowDigest(new Set([2, 1])));
    expect(shadowDigest(new Set([1]))).not.toBe(shadowDigest([1]));
    expect(shadowDigest({ n: NaN })).not.toBe(shadowDigest({ n: null }));
    expect(shadowDigest({ n: Infinity })).not.toBe(shadowDigest({ n: -Infinity }));
    expect(() => canonicalize(new Date('junk'))).toThrow(TypeError);
    expect(() => canonicalize({ f: () => 1 })).toThrow(TypeError);
  });
});

describe('shadow journal (Postgres)', () => {
  it('dark mode records nothing; enabled mode journals in the primary tx', async () => {
    const user = await seedUser();
    const dark = await withShadowCommand(db, false,
      { command: 'money.credit', ctx, args: { userId: user, cents: 5 } },
      async (tx) => createPgStore(tx).money.credit(ctx, { userId: user, cents: 5, kind: 'pack', ref: 'dark' }));
    expect(dark.seq).toBeNull();
    expect(await readShadowCommands(db, 0)).toEqual([]);

    const lit = await withShadowCommand(db, true,
      { command: 'money.credit', ctx, args: { userId: user, cents: 7 } },
      async (tx) => createPgStore(tx).money.credit(ctx, { userId: user, cents: 7, kind: 'pack', ref: 'lit' }));
    expect(lit.seq).toBe(1);
    const rows = await readShadowCommands(db, 0);
    expect(rows).toHaveLength(1);
    expect(rows[0].command).toBe('money.credit');
    expect(rows[0].resultDigest).toBe(shadowDigest(lit.value));
  });

  it('aborted command consumes no sequence and leaves no journal row', async () => {
    const before = (await shadowStreamState(db)).lastSeq;
    await expect(withShadowCommand(db, true,
      { command: 'money.credit', ctx, args: {} },
      async () => { throw new Error('boom'); })).rejects.toThrow('boom');
    expect((await shadowStreamState(db)).lastSeq).toBe(before);
    const next = await withShadowCommand(db, true,
      { command: 'money.credit', ctx, args: {} }, async () => 'ok');
    expect(next.seq).toBe(before + 1); // no gap for the applier to stall on
  });

  it('counter self-heal seeds last_seq from the journal, not 0', async () => {
    const before = (await shadowStreamState(db)).lastSeq;
    expect(before).toBeGreaterThan(0); // journal rows exist to seed from
    await db.query('DELETE FROM shadow_stream WHERE id = 1', []);
    const next = await withShadowCommand(db, true,
      { command: 'money.credit', ctx, args: {} }, async () => 'ok');
    // Reusing seq 1 would wedge on the journal PK; heal continues at max+1.
    expect(next.seq).toBe(before + 1);
  });

  it('snapshot boundary pauses writers; resume reopens past the boundary', async () => {
    const boundary = await establishSnapshotBoundary(db);
    expect((await shadowStreamState(db)).paused).toBe(true);
    await expect(withShadowCommand(db, true,
      { command: 'money.credit', ctx, args: {} }, async () => 'x'))
      .rejects.toBeInstanceOf(ShadowPausedError);
    await resumeShadowWriters(db);
    const after = await withShadowCommand(db, true,
      { command: 'money.credit', ctx, args: {} }, async () => 'x');
    expect(after.seq).toBe(boundary + 1);
    // Replay set is exactly seq > boundary.
    const replay = await readShadowCommands(db, boundary);
    expect(replay.map((r) => r.seq)).toEqual([boundary + 1]);
  });

  it('two-user gift journals as one command and replays atomically once', async () => {
    const from = await seedUser();
    const to = await seedUser();
    const beach = randomUUID();
    await db.query(
      "INSERT INTO beach (id, owner_id, code, name, home, created_at) VALUES ($1, $2, 'SHDW01', 'Gift', false, $3)",
      [beach, to, ctx.now]);
    await db.query(
      "INSERT INTO inventory (user_id, item_id, quantity, source, acquired_at, unit_cents) VALUES ($1, 'shell', 2, 'shop', $2, 30)",
      [from, ctx.now]);
    const c = { ...ctx, requestId: randomUUID(), actorId: from };
    const args = { from, to, toBeach: beach, item: 'shell', perHourLimit: 20 };
    const { value, seq } = await withShadowCommand(db, true,
      { command: 'economy.giftItem', ctx: c, args },
      async (tx) => createPgStore(tx).economy.giftItem(c, args),
      { postStateOf: () => ({ fromShells: 1, toShells: 1 }) });
    expect(value.status).toBe('sent');

    // Target: both users' lots move in the dispatch tx, receipt with it.
    const target = new FakeTarget(async (docs, r) => {
      const a = r.args as typeof args;
      const f = docs.get(`users/${a.from}`) ?? { shells: 2 };
      const t = docs.get(`users/${a.to}`) ?? { shells: 0 };
      docs.set(`users/${a.from}`, { shells: Number(f.shells) - 1 });
      docs.set(`users/${a.to}`, { shells: Number(t.shells) + 1 });
      return { result: value, postState: { fromShells: 1, toShells: 1 } };
    });
    await target.seedProgress(seq! - 1);
    const rows = await readShadowCommands(db, seq! - 1);
    const counters = newShadowCounters();
    expect((await applyShadowCommands(target, rows, counters))[0].status).toBe('applied');
    expect(target.docs.get(`users/${from}`)).toEqual({ shells: 1 });
    expect(target.docs.get(`users/${to}`)).toEqual({ shells: 1 });
    // Re-feed (worker restart): receipt makes it a no-op, no second unit.
    expect((await applyShadowCommands(target, rows, counters))[0].status).toBe('already-applied');
    expect(target.docs.get(`users/${to}`)).toEqual({ shells: 1 });
    expect(counters).toMatchObject({ applied: 1, alreadyApplied: 1, divergences: 0 });
  });

  // Real Postgres only: A holds the counter (stalled at 41), B's command
  // must wait and take 42 — commit order, never a skipped predecessor.
  it.skipIf(!process.env.TEST_DATABASE_URL)(
    '41/42 interleaving: stalled tx A commits 41 before B takes 42', async () => {
      const url = process.env.TEST_DATABASE_URL!;
      const schema = `test_w${(process.env.VITEST_POOL_ID ?? '1').replace(/[^a-z0-9_]/gi, '_')}`;
      const dbA = createPgDb({ url, schema, synchronousCommitOff: true, allowExitOnIdle: true });
      const dbB = createPgDb({ url, schema, synchronousCommitOff: true, allowExitOnIdle: true });
      try {
        let release!: () => void;
        const gate = new Promise<void>((r) => { release = r; });
        let aInside!: () => void;
        const inside = new Promise<void>((r) => { aInside = r; });
        const pA = withShadowCommand(dbA, true,
          { command: 'test.a', ctx, args: {} },
          async () => { aInside(); await gate; return 'A'; });
        await inside; // A holds the counter lock, uncommitted
        let bDone = false;
        const pB = withShadowCommand(dbB, true,
          { command: 'test.b', ctx, args: {} }, async () => 'B')
          .then((r) => { bDone = true; return r; });
        await new Promise((r) => setTimeout(r, 250));
        expect(bDone).toBe(false); // B cannot commit 42 ahead of A
        release();
        const [a, b] = await Promise.all([pA, pB]);
        expect(b.seq).toBe(a.seq! + 1);
        const rows = await readShadowCommands(db, a.seq! - 1);
        expect(rows.map((r) => r.command)).toEqual(['test.a', 'test.b']);
      } finally {
        await dbA.close(); await dbB.close();
      }
    });
});

describe('shadow applier (target)', () => {
  it('41/42: row 42 alone stops at missing predecessor; 41 unblocks both', async () => {
    const target = new FakeTarget(async (docs, r) => {
      docs.set(`applied/${r.seq}`, { yes: true });
      return { result: r.seq };
    });
    await target.seedProgress(40);
    const counters = newShadowCounters();
    const out = await applyShadowCommands(target, [row(42, 'test.b', {}, 42)], counters);
    expect(out).toEqual([{ status: 'missing-predecessor', seq: 42, expected: 41 }]);
    expect(target.docs.has('applied/42')).toBe(false); // never skips ahead
    const out2 = await applyShadowCommands(
      target, [row(42, 'test.b', {}, 42), row(41, 'test.a', {}, 41)], counters);
    expect(out2.map((o) => o.status)).toEqual(['applied', 'applied']);
    expect(await target.progress()).toBe(42);
    expect(counters.missingPredecessor).toBe(1);
  });

  it('worker death after target commit: restart re-feed applies effect once', async () => {
    let effects = 0;
    const target = new FakeTarget(async (docs) => {
      effects++;
      docs.set('counter', { n: Number(docs.get('counter')?.n ?? 0) + 1 });
      return { result: 'done' };
    });
    const counters = newShadowCounters();
    const rows = [row(1, 'test.effect', {}, 'done')];
    await applyShadowCommands(target, rows, counters);
    // Death before any source ack; new worker re-reads from seq 0.
    const again = await applyShadowCommands(target, rows, counters);
    expect(again[0].status).toBe('already-applied');
    expect(effects).toBe(1);
    expect(target.docs.get('counter')).toEqual({ n: 1 });
  });

  it('receipt ahead of progress: no re-dispatch, progress advances past it', async () => {
    let effects = 0;
    const target = new FakeTarget(async (docs, r) => {
      effects++;
      docs.set(`applied/${r.seq}`, { yes: true });
      return { result: r.seq };
    });
    // Receipt for seq 1 exists but progress is still 0 (manual edit /
    // seed regression): the mutation already landed once.
    target.receipts.add(1);
    const counters = newShadowCounters();
    const out = await applyShadowCommands(
      target, [row(1, 'test.a', {}, 1), row(2, 'test.b', {}, 2)], counters);
    expect(out.map((o) => o.status)).toEqual(['already-applied', 'applied']);
    expect(effects).toBe(1); // only seq 2 dispatched; seq 1 not double-applied
    expect(target.docs.has('applied/1')).toBe(false);
    expect(await target.progress()).toBe(2);
    expect(counters).toMatchObject({ applied: 1, alreadyApplied: 1, divergences: 0 });
  });

  it('source deletion during restart: deleted entity is not resurrected', async () => {
    const target = new FakeTarget(async (docs, r) => {
      if (r.command === 'test.create') docs.set('users/u1', { name: 'A' });
      if (r.command === 'test.delete') docs.delete('users/u1');
      return { result: r.command };
    });
    const counters = newShadowCounters();
    const rows = [row(1, 'test.create', {}, 'test.create'), row(2, 'test.delete', {}, 'test.delete')];
    await applyShadowCommands(target, rows, counters);
    expect(target.docs.has('users/u1')).toBe(false);
    // Restart re-feeds the whole journal (source rows since pruned from
    // the head): receipts stop the create from resurrecting the user.
    const again = await applyShadowCommands(target, rows, counters);
    expect(again.map((o) => o.status)).toEqual(['already-applied', 'already-applied']);
    expect(target.docs.has('users/u1')).toBe(false);
  });

  it('omitted update is detected by post-state digest and rolls back', async () => {
    // Dispatch "succeeds" with the right result but omits the write.
    const target = new FakeTarget(async () => ({ result: 'ok', postState: { balance: 0 } }));
    const counters = newShadowCounters();
    const out = await applyShadowCommands(
      target, [row(1, 'money.credit', {}, 'ok', { balance: 100 })], counters);
    expect(out).toEqual([{ status: 'divergence', seq: 1, fields: ['postState'] }]);
    expect(await target.progress()).toBe(0); // stops; receipt rolled back
    expect(counters.divergences).toBe(1);
    // Result mismatch likewise.
    const out2 = await applyShadowCommands(
      target, [row(1, 'money.credit', {}, 'different')], counters);
    expect(out2[0].status).toBe('divergence');
  });

  it('failed predecessor stops replay; later rows never apply', async () => {
    const target = new FakeTarget(async (docs, r) => {
      if (r.seq === 1) throw new Error('target down');
      docs.set(`applied/${r.seq}`, { yes: true });
      return { result: r.seq };
    });
    const counters = newShadowCounters();
    const out = await applyShadowCommands(
      target, [row(1, 'test.a', {}, 1), row(2, 'test.b', {}, 2)], counters);
    expect(out).toHaveLength(1);
    expect(out[0].status).toBe('failed');
    expect(target.docs.has('applied/2')).toBe(false);
    expect(counters.failed).toBe(1);
  });

  it('counters count settled outcomes once, not tx-callback runs', async () => {
    // Firestore may retry the transaction callback; a commit failure
    // after the callback returns must not count as applied either.
    let progress = 0;
    const receipts = new Set<number>();
    const mkTx = () => ({
      progress: async () => progress,
      hasReceipt: async (seq: number) => receipts.has(seq),
      dispatch: async () => ({ result: 'ok' }),
      commitReceipt: async (seq: number) => { receipts.add(seq); progress = seq; },
    });
    const retrying: ShadowTarget = {
      progress: async () => progress,
      transact: async (fn) => {
        await fn(mkTx() as never); // first attempt: rolled back by retry
        progress = 0; receipts.clear();
        return fn(mkTx() as never);
      },
    };
    const counters = newShadowCounters();
    const out = await applyShadowCommands(retrying, [row(1, 'test.a', {}, 'ok')], counters);
    expect(out[0].status).toBe('applied');
    expect(counters.applied).toBe(1); // not 2 for two callback runs

    progress = 0; receipts.clear();
    const commitFails: ShadowTarget = {
      progress: async () => progress,
      transact: async (fn) => {
        await fn(mkTx() as never);
        throw new Error('commit failed'); // nothing landed
      },
    };
    const out2 = await applyShadowCommands(commitFails, [row(1, 'test.a', {}, 'ok')], counters);
    expect(out2[0].status).toBe('failed');
    expect(counters).toMatchObject({ applied: 1, failed: 1 });
  });

  it('seedProgress is monotonic: regression refused, same seq idempotent', async () => {
    const target = new FakeTarget(async () => ({ result: 'ok' }));
    await seedShadowProgress(target, 40);
    await seedShadowProgress(target, 40); // restart re-seed: no-op
    await expect(seedShadowProgress(target, 39)).rejects.toThrow(/regresses/);
    expect(await target.progress()).toBe(40);
    await seedShadowProgress(target, 41);
    expect(await target.progress()).toBe(41);
  });

  it('Firestore adapter: receipt + progress + mutation commit atomically', async () => {
    // Minimal fake of the Firestore surface the adapter uses, with
    // reads-before-writes enforcement and rollback on throw.
    const docs = new Map<string, Record<string, unknown>>();
    const ref = (path: string) => ({
      path,
      get: async () => ({ exists: docs.has(path), data: () => docs.get(path) }),
      set: async (d: Record<string, unknown>) => { docs.set(path, d); },
    });
    const fake = {
      collection: (name: string) => ({ doc: (id: string) => ref(`${name}/${id}`) }),
      runTransaction: async <T>(fn: (tx: never) => Promise<T>): Promise<T> => {
        const writes = new Map<string, Record<string, unknown>>();
        let wrote = false;
        const tx = {
          get: async (r: { path: string }) => {
            if (wrote) throw new Error('reads after writes');
            return { exists: docs.has(r.path), data: () => docs.get(r.path) };
          },
          set: (r: { path: string }, d: Record<string, unknown>) => { wrote = true; writes.set(r.path, d); },
        };
        const out = await fn(tx as never);
        for (const [p, d] of writes) docs.set(p, d);
        return out;
      },
    };
    const target = createFirestoreShadowTarget(fake as never, async (tx, r) => {
      (tx as unknown as { set(ref: unknown, d: Record<string, unknown>): void })
        .set(ref(`users/${(r.args as { userId: string }).userId}`), { balance: 100 });
      return { result: 'ok' };
    });
    const counters = newShadowCounters();
    const rows = [row(1, 'money.credit', { userId: 'u1' }, 'ok')];
    expect((await applyShadowCommands(target, rows, counters))[0].status).toBe('applied');
    expect(docs.get('users/u1')).toEqual({ balance: 100 });
    expect(docs.get('shadowMeta/stream')).toEqual({ appliedSeq: 1 });
    expect(docs.has('shadowReceipts/000000000001')).toBe(true);
    expect((await applyShadowCommands(target, rows, counters))[0].status).toBe('already-applied');
    // Adapter seed guard holds inside its transaction too: progress is
    // 1, seeding 0 must refuse rather than regress the live target.
    await expect(target.seedProgress(0)).rejects.toThrow(/regresses/);
    expect(docs.get('shadowMeta/stream')).toEqual({ appliedSeq: 1 });
    await target.seedProgress(1); // same seq: idempotent
  });
});

describe('version-matched read compare', () => {
  it('counts matched/divergence/stale/skipped/incomparable separately', () => {
    const c = newShadowCounters();
    expect(compareShadowRead(c, { sourceSeq: 5, targetSeq: 5, source: { a: 1 }, target: { a: 1 } })).toBe('matched');
    expect(compareShadowRead(c, { sourceSeq: 5, targetSeq: 5, source: { a: 1 }, target: { a: 2 } })).toBe('divergence');
    expect(compareShadowRead(c, { sourceSeq: 5, targetSeq: 4, source: 1, target: 1 })).toBe('stale');
    expect(compareShadowRead(c, { sourceSeq: 5, targetSeq: 5, source: 1, target: 1, sampled: false })).toBe('skipped');
    expect(compareShadowRead(c, { sourceSeq: null, targetSeq: 5, source: 1, target: 1 })).toBe('incomparable');
    expect(compareShadowRead(c, { sourceSeq: 5, targetSeq: 6, source: 1, target: 1 })).toBe('incomparable');
    expect(c).toMatchObject({
      compared: 2, matched: 1, divergences: 1, stale: 1, skipped: 1, incomparable: 2,
    });
  });
});
