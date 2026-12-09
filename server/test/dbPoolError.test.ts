import type { EventEmitter } from 'node:events';

import { describe, expect, it, vi } from 'vitest';

// Regression test for the 2026-12-09 prod crash: Cloud SQL dropped an idle
// pooled connection, pg emitted 'error' on the pool, and with no listener
// Node treated it as an unhandled 'error' event and exited the container
// (exit(1) at 12:16:18 PST, revision beech-00308-s9r). The pool must absorb
// idle-client errors: log them and let pg-pool evict the dead client.
const pools = vi.hoisted(() => [] as EventEmitter[]);

vi.mock('pg', async () => {
  const { EventEmitter: EE } = await import('node:events');
  class FakePool extends EE {
    totalCount = 1;
    idleCount = 1;
    waitingCount = 0;
    constructor() {
      super();
      pools.push(this);
    }
    async query() {
      return { rows: [] };
    }
    async end() {}
  }
  return { default: { Pool: FakePool } };
});

import { createPgDb } from '../src/db.js';

describe('createPgDb pool idle-client errors', () => {
  it('absorbs an idle-client error instead of crashing the process', async () => {
    const logged: string[] = [];
    const spy = vi.spyOn(console, 'log').mockImplementation((line: unknown) => {
      logged.push(String(line));
    });
    try {
      const db = createPgDb({ url: 'postgres://unused' });
      const pool = pools[pools.length - 1];
      const err = Object.assign(new Error('Connection terminated unexpectedly'), { code: '57P01' });
      // An EventEmitter with no 'error' listener throws here — that throw is
      // what killed the prod container.
      expect(() => pool.emit('error', err)).not.toThrow();
      const line = logged.map((l) => JSON.parse(l)).find((l) => l.event === 'db_pool_idle_error');
      expect(line).toMatchObject({ severity: 'WARNING', code: '57P01', pool_total: 1, pool_idle: 1 });
      await db.close();
    } finally {
      spy.mockRestore();
    }
  });
});
