import { EventEmitter } from 'node:events';

import { describe, expect, it, vi } from 'vitest';

import { absorbPoolIdleErrors, guardCheckedOutClient } from '../src/db.js';

// Regression tests for the 2026-12-09 prod crash: Cloud SQL dropped an idle
// pooled connection, pg emitted 'error' on the pool, and with no listener
// Node treated it as an unhandled 'error' event and exited the container
// (exit(1) at 12:16:18 PST, revision beech-00308-s9r). The handlers are
// driven with fake emitters, not a mocked pg module: the server suite runs
// isolate:false, so a module mock does not reliably rebind src/db.ts.

function captureLogs(fn: () => void): Record<string, unknown>[] {
  const logged: string[] = [];
  const spy = vi.spyOn(console, 'log').mockImplementation((line: unknown) => {
    logged.push(String(line));
  });
  try {
    fn();
  } finally {
    spy.mockRestore();
  }
  return logged.map((l) => JSON.parse(l) as Record<string, unknown>);
}

describe('absorbPoolIdleErrors', () => {
  it('absorbs an idle-client error instead of crashing the process', () => {
    const pool = Object.assign(new EventEmitter(), { totalCount: 2, idleCount: 1, waitingCount: 0 });
    absorbPoolIdleErrors(pool);
    // The prod error has no SQLSTATE and its message carries the socket path.
    const err = new Error('Connection terminated unexpectedly at /cloudsql/beech-prod:us-central1:beech-db');
    let lines: Record<string, unknown>[] = [];
    // An EventEmitter with no 'error' listener throws here — that throw is
    // what killed the prod container.
    expect(() => {
      lines = captureLogs(() => pool.emit('error', err));
    }).not.toThrow();
    const line = lines.find((l) => l.event === 'db_pool_idle_error');
    expect(line).toMatchObject({
      severity: 'WARNING',
      code: 'unknown',
      pg_severity: null,
      pool_total: 2,
      pool_idle: 1,
      pool_waiting: 0,
    });
    // Privacy: the message (socket path) never reaches the log.
    expect(JSON.stringify(line)).not.toContain('cloudsql');
    expect(JSON.stringify(line)).not.toContain('Connection terminated');
  });

  it('logs the pg code and severity when present', () => {
    const pool = Object.assign(new EventEmitter(), { totalCount: 1, idleCount: 1, waitingCount: 3 });
    absorbPoolIdleErrors(pool);
    const err = Object.assign(new Error('terminating connection due to administrator command'), {
      code: '57P01',
      severity: 'FATAL',
    });
    const lines = captureLogs(() => pool.emit('error', err));
    expect(lines.find((l) => l.event === 'db_pool_idle_error')).toMatchObject({
      code: '57P01',
      pg_severity: 'FATAL',
      pool_waiting: 3,
    });
  });
});

describe('guardCheckedOutClient', () => {
  it('absorbs a checked-out client error and releases with it, so the dead client is destroyed', () => {
    const released: (Error | undefined)[] = [];
    const client = Object.assign(new EventEmitter(), {
      release: (err?: Error) => released.push(err),
    });
    const guard = guardCheckedOutClient(client);
    const err = new Error('Connection terminated unexpectedly');
    let lines: Record<string, unknown>[] = [];
    expect(() => {
      lines = captureLogs(() => client.emit('error', err));
    }).not.toThrow();
    expect(lines.find((l) => l.event === 'db_client_error')).toMatchObject({ severity: 'WARNING', code: 'unknown' });
    expect(guard.failure()).toBe(err);
    guard.release();
    guard.release(); // idempotent: pg-pool throws on double-release
    expect(released).toEqual([err]);
    // Guard removed on release: pg-pool's idle listener owns the client now.
    expect(client.listenerCount('error')).toBe(0);
  });

  it('releases cleanly when no error occurred', () => {
    const released: (Error | undefined)[] = [];
    const client = Object.assign(new EventEmitter(), {
      release: (err?: Error) => released.push(err),
    });
    const guard = guardCheckedOutClient(client);
    expect(guard.failure()).toBeUndefined();
    guard.release();
    guard.release();
    expect(released).toEqual([undefined]);
    expect(client.listenerCount('error')).toBe(0);
  });
});
