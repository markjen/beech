import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createTxCounters, finishTransactionMetrics, type Db } from '../src/db.js';
import { openTestDb } from './testDb.js';

describe('Db.withTransaction', () => {
  let db: Db;

  beforeAll(async () => {
    db = await openTestDb();
    await db.exec('DROP TABLE IF EXISTS tx_test; CREATE TABLE tx_test (id INTEGER PRIMARY KEY, v TEXT NOT NULL)');
  });

  afterAll(async () => {
    await db?.exec('DROP TABLE IF EXISTS tx_test');
    await db?.close();
  });

  it('commits writes on success', async () => {
    await db.withTransaction(async (tx) => {
      await tx.query('INSERT INTO tx_test (id, v) VALUES ($1, $2)', [1, 'kept']);
    });
    const rows = await db.query<{ v: string }>('SELECT v FROM tx_test WHERE id = $1', [1]);
    expect(rows.map((r) => r.v)).toEqual(['kept']);
  });

  it('accepts an operation label on query, in and out of a transaction', async () => {
    await db.query('INSERT INTO tx_test (id, v) VALUES ($1, $2)', [10, 'labelled'], 'test.op');
    await db.withTransaction(async (tx) => {
      await tx.query('INSERT INTO tx_test (id, v) VALUES ($1, $2)', [11, 'tx-labelled'], 'test.txOp');
    });
    const rows = await db.query<{ v: string }>('SELECT v FROM tx_test WHERE id IN ($1, $2) ORDER BY id', [10, 11], 'test.op');
    expect(rows.map((r) => r.v)).toEqual(['labelled', 'tx-labelled']);
  });

  it('counts statements, writes and rows per transaction in stats', async () => {
    const before = db.stats!();
    await db.withTransaction(async (tx) => {
      await tx.query('INSERT INTO tx_test (id, v) VALUES ($1, $2), ($3, $4)', [20, 'a', 21, 'b']);
      await tx.query('UPDATE tx_test SET v = $1 WHERE id IN ($2, $3)', ['c', 20, 21]);
      const rows = await tx.query('SELECT v FROM tx_test WHERE id IN ($1, $2)', [20, 21]);
      expect(rows).toHaveLength(2);
    }, 'test.counted');
    const after = db.stats!();
    expect(after.tx_count - before.tx_count).toBe(1);
    expect(after.tx_committed - before.tx_committed).toBe(1);
    expect(after.tx_by_label['test.counted']).toMatchObject({ count: 1, max_statements: 3, max_writes: 4 });
    expect(after.tx_max_statements).toBeGreaterThanOrEqual(3);
  });

  it('nested withTransaction joins and its label is adopted when outer has none', async () => {
    const before = db.stats!();
    await db.withTransaction(async (tx) => {
      await tx.withTransaction(async (inner) => {
        await inner.query('INSERT INTO tx_test (id, v) VALUES ($1, $2)', [22, 'nested']);
      }, 'test.nested');
    });
    const after = db.stats!();
    expect(after.tx_count - before.tx_count).toBe(1); // one transaction, not two
    expect(after.tx_by_label['test.nested']?.count).toBe(1);
  });

  it('records rolled-back transactions', async () => {
    const before = db.stats!();
    await expect(
      db.withTransaction(async (tx) => {
        await tx.query('INSERT INTO tx_test (id, v) VALUES ($1, $2)', [23, 'lost']);
        throw new Error('boom');
      }, 'test.rollback'),
    ).rejects.toThrow('boom');
    const after = db.stats!();
    expect(after.tx_rolled_back - before.tx_rolled_back).toBe(1);
    expect(after.tx_by_label['test.rollback']?.count).toBe(1);
  });

  it('rolls back writes when fn throws, and the db stays usable', async () => {
    await expect(
      db.withTransaction(async (tx) => {
        await tx.query('INSERT INTO tx_test (id, v) VALUES ($1, $2)', [2, 'lost']);
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    const rows = await db.query<{ v: string }>('SELECT v FROM tx_test WHERE id = $1', [2]);
    expect(rows).toEqual([]);
    // The connection/pool is healthy after the rollback.
    await db.query('INSERT INTO tx_test (id, v) VALUES ($1, $2)', [3, 'after']);
    const after = await db.query<{ v: string }>('SELECT v FROM tx_test WHERE id = $1', [3]);
    expect(after.map((r) => r.v)).toEqual(['after']);
  });
});

describe('createTxCounters', () => {
  it('classifies write commands and sums driver row counts', () => {
    const c = createTxCounters('tradein.buy');
    c.recordResult({ rows: [{}, {}], command: 'SELECT', rowCount: 2 }); // pg shape
    c.recordResult({ rows: [], command: 'INSERT', rowCount: 3 });
    c.recordResult({ rows: [{}], command: 'UPDATE', affectedRows: 1, rowCount: 1 }); // PGlite shape
    c.recordResult({ rows: [], command: 'DELETE', rowCount: null }); // unknown count: 0, no crash
    c.recordExec();
    c.recordStatement();
    expect(c.sample(12, true)).toEqual({
      label: 'tradein.buy',
      durationMs: 12,
      statements: 6,
      writeStatements: 3,
      rowsAffected: 4,
      rowsReturned: 3,
      committed: true,
    });
  });

  it('defaults and sanitizes the label; nested label adopted only when unlabeled', () => {
    const c = createTxCounters(undefined);
    expect(c.label()).toBe('unlabeled');
    c.adoptLabel('bad label!');
    expect(c.label()).toBe('unlabeled');
    c.adoptLabel('merge.apply');
    expect(c.label()).toBe('merge.apply');
    c.adoptLabel('other.label');
    expect(c.label()).toBe('merge.apply'); // outer/first label wins
    expect(createTxCounters('ok.label').label()).toBe('ok.label');
  });
});

describe('finishTransactionMetrics', () => {
  it('a throwing recordTx neither changes the outcome nor skips release', async () => {
    let releases = 0;
    const record = () => { throw new Error('metrics boom'); };
    const release = () => { releases++; };
    // Success path: result survives a metrics throw in the finally.
    const run = async (fail: boolean) => {
      try {
        if (fail) throw new Error('tx boom');
        return 'committed';
      } finally {
        finishTransactionMetrics(record, release);
      }
    };
    await expect(run(false)).resolves.toBe('committed');
    // Failure path: the transaction's own error is not masked.
    await expect(run(true)).rejects.toThrow('tx boom');
    expect(releases).toBe(2); // client released both times, no leak
  });

  it('records normally and releases when recording succeeds', () => {
    let recorded = 0;
    let releases = 0;
    finishTransactionMetrics(() => { recorded++; }, () => { releases++; });
    expect(recorded).toBe(1);
    expect(releases).toBe(1);
  });
});
