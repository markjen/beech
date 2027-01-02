import pg from 'pg';

import { createDbStats, logEvent, sanitizeTxLabel, type DbStats, type DbStatsSnapshot, type TxSample } from './observability.js';

/**
 * The little database surface the app needs. Production uses Postgres (Cloud
 * SQL) through `pg`; local development and tests use PGlite, a real Postgres
 * compiled to WebAssembly, so no database server is needed to work on this.
 */
export interface Db {
  /**
   * operation is an optional low-cardinality label for the query
   * (e.g. 'shore.walk', 'beach.save') used only in the db_error /
   * db_slow_query log lines; it defaults to 'db.query'. Never SQL text
   * or a param — those can hold user data.
   */
  query<T = Record<string, unknown>>(sql: string, params?: unknown[], operation?: string): Promise<T[]>;
  /** run several statements (migrations) */
  exec(sql: string): Promise<void>;
  /** run fn holding a session-level advisory lock (one migrator at a time) */
  withLock<T>(key: number, fn: () => Promise<T>): Promise<T>;
  /** run fn inside one transaction (COMMIT on success, ROLLBACK on error).
      fn receives a Db bound to that transaction; a nested call joins the
      same transaction instead of opening another.
      label is an optional low-cardinality caller name (e.g. 'tradein.buy')
      for the transaction-size metrics (db_summary tx_* fields and the
      db_large_transaction log line); it defaults to 'unlabeled'. A nested
      call's label is used only when the outer call had none. Never an id
      or user data. */
  withTransaction<T>(fn: (tx: Db) => Promise<T>, label?: string): Promise<T>;
  close(): Promise<void>;
  /** query counters + latency percentiles (null pool fields for PGlite) */
  stats?: () => DbStatsSnapshot;
}

export interface PgConfig {
  /** postgres://user:pass@host:5432/db */
  url?: string;
  /** Cloud SQL unix socket directory, e.g. /cloudsql/project:region:instance */
  socket?: string;
  user?: string;
  password?: string;
  database?: string;
  /** optional schema for search_path (used by parallel test workers) */
  schema?: string;
  /** disable WAL fsync wait on commit (used by ephemeral test DBs) */
  synchronousCommitOff?: boolean;
  /** let Node exit when all pool connections are idle (used by tests) */
  allowExitOnIdle?: boolean;
}

/** The pg error fields safe to log: code + severity enum, never the message
    (it can carry the socket path / connection details). A dropped connection
    ("Connection terminated unexpectedly") has no SQLSTATE, so code is
    'unknown' for exactly the prod case; severity (e.g. FATAL) still helps. */
function pgErrorFields(e: unknown): { code: string; pg_severity: string | null } {
  const err = e as { code?: unknown; severity?: unknown } | null;
  return {
    code: String(err?.code ?? 'unknown'),
    pg_severity: typeof err?.severity === 'string' ? err.severity : null,
  };
}

const WRITE_COMMANDS = new Set(['INSERT', 'UPDATE', 'DELETE', 'MERGE']);

/**
 * Per-transaction counters for the §3.4 size measurement. Hot path is a
 * few integer increments per statement — no string building, no SQL
 * inspection: the driver already reports the command tag and row count
 * (pg: command/rowCount; PGlite: command/affectedRows). BEGIN/COMMIT/
 * ROLLBACK are not counted as statements. Exported for unit tests.
 *
 * Known undercount: the command tag is the top-level statement's, so
 * writes inside a data-modifying CTE are invisible — e.g. the
 * neighbor-link CTE (app.ts, WITH l1 AS (INSERT ...) SELECT ...) and the
 * favorites star CTE report SELECT and contribute 0 to rowsAffected /
 * writeStatements. Bounded (a few rows per such statement) and accepted
 * for the Stage 0 measurement; rows_affected is a floor, not exact.
 */
export interface TxCounters {
  label(): string;
  /** adopt a nested call's label when the outer call had none */
  adoptLabel(label: string | undefined): void;
  recordResult(result: { rows: unknown[]; command?: string; rowCount?: number | null; affectedRows?: number }): void;
  /** exec() may carry several statements; counted as one, rows unknown */
  recordExec(): void;
  /** advisory lock/unlock inside the transaction */
  recordStatement(): void;
  sample(durationMs: number, committed: boolean): TxSample;
}

export function createTxCounters(label: string | undefined): TxCounters {
  let currentLabel = sanitizeTxLabel(label);
  let statements = 0;
  let writeStatements = 0;
  let rowsAffected = 0;
  let rowsReturned = 0;
  return {
    label: () => currentLabel,
    adoptLabel(next) {
      if (currentLabel === 'unlabeled') currentLabel = sanitizeTxLabel(next);
    },
    recordResult(result) {
      statements++;
      rowsReturned += result.rows.length;
      if (result.command !== undefined && WRITE_COMMANDS.has(result.command)) {
        writeStatements++;
        rowsAffected += result.affectedRows ?? result.rowCount ?? 0;
      }
    },
    recordExec() {
      statements++;
    },
    recordStatement() {
      statements++;
    },
    sample(durationMs, committed) {
      return {
        label: currentLabel,
        durationMs,
        statements,
        writeStatements,
        rowsAffected,
        rowsReturned,
        committed,
      };
    },
  };
}

let txMetricsErrorLogged = false;

/**
 * Record one transaction's metrics sample, then release the pooled
 * client. Metrics must never change the transaction's outcome or leak
 * the client: a throw from recording (sample building, aggregation, the
 * large-transaction log line) is swallowed — logged once so a persistent
 * failure is visible without spamming — and release always runs.
 * Exported for unit tests.
 */
export function finishTransactionMetrics(record: () => void, release?: () => void): void {
  try {
    record();
  } catch {
    if (!txMetricsErrorLogged) {
      txMetricsErrorLogged = true;
      logEvent('db_tx_metrics_error', {}, 'WARNING');
    }
  } finally {
    release?.();
  }
}

export interface PoolErrorSource {
  on(event: 'error', listener: (err: Error) => void): unknown;
  totalCount: number;
  idleCount: number;
  waitingCount: number;
}

/**
 * An idle pooled client whose connection drops (Cloud SQL restart, idle
 * timeout, network blip) makes pg emit 'error' on the pool. With no
 * listener Node treats that as an unhandled 'error' event and exits the
 * process — that crashed the prod container on 2026-12-09 (12:16 PST,
 * "Connection terminated unexpectedly", exit(1)). Absorb it instead:
 * pg-pool has already evicted the dead client, and the next query opens a
 * fresh connection. WARNING, not ERROR: nothing failed for a player, and
 * a real outage still surfaces as db_error on the queries themselves.
 * Exported (rather than inlined in createPgDb) so the regression test can
 * drive it with a fake emitter — mocking the pg module does not survive
 * the server suite's isolate:false module registry.
 */
export function absorbPoolIdleErrors(pool: PoolErrorSource): void {
  pool.on('error', (e) => {
    logEvent(
      'db_pool_idle_error',
      {
        ...pgErrorFields(e),
        pool_total: pool.totalCount,
        pool_idle: pool.idleCount,
        pool_waiting: pool.waitingCount,
      },
      'WARNING',
    );
  });
}

export interface CheckedOutClient {
  on(event: 'error', listener: (err: Error) => void): unknown;
  removeListener(event: 'error', listener: (err: Error) => void): unknown;
  release(err?: Error): void;
}

/**
 * The same crash, narrower window: pg-pool removes its idle 'error'
 * listener on checkout, so a checked-out client (withTransaction /
 * withLock) that loses its connection while no query is in flight emits
 * 'error' on the client, unlistened. Guard it for the checkout's lifetime.
 * release() removes the guard (synchronously, immediately before release()
 * reattaches pg-pool's idle listener, so no error can slip between) and
 * releases with the error when one occurred, so pg-pool destroys the dead
 * client instead of pooling it; it is idempotent (pg-pool throws on
 * double-release). failure() reports whether the connection died during
 * the checkout — withLock needs it, because a dead lock client means the
 * advisory lock is gone even though fn's own queries (other pool clients)
 * still work.
 */
export function guardCheckedOutClient(client: CheckedOutClient): {
  release: () => void;
  failure: () => Error | undefined;
} {
  let failure: Error | undefined;
  let released = false;
  const onError = (e: Error) => {
    failure ??= e;
    logEvent('db_client_error', pgErrorFields(e), 'WARNING');
  };
  client.on('error', onError);
  return {
    release: () => {
      if (released) return;
      released = true;
      client.removeListener('error', onError);
      client.release(failure);
    },
    failure: () => failure,
  };
}

export function createPgDb(cfg: PgConfig): Db {
  if (cfg.schema && !/^[a-z_][a-z0-9_]*$/i.test(cfg.schema)) {
    throw new Error(`invalid Postgres schema name: ${cfg.schema}`);
  }
  const pgOpts: string[] = [];
  if (cfg.schema) pgOpts.push(`-c search_path=${cfg.schema}`);
  if (cfg.synchronousCommitOff) pgOpts.push('-c synchronous_commit=off');
  const extra = {
    ...(pgOpts.length ? { options: pgOpts.join(' ') } : {}),
    ...(cfg.allowExitOnIdle ? { allowExitOnIdle: true } : {}),
  };
  const pool = new pg.Pool(
    cfg.url
      ? { connectionString: cfg.url, max: 5, ...extra }
      : { host: cfg.socket, user: cfg.user, password: cfg.password, database: cfg.database, max: 5, ...extra },
  );
  const stats = createDbStats(() => ({ total: pool.totalCount, idle: pool.idleCount, waiting: pool.waitingCount }));
  /** Pool state for a db_error log line. */
  const poolFields = () => {
    const p = stats.pool();
    return { pool_total: p?.total ?? null, pool_idle: p?.idle ?? null, pool_waiting: p?.waiting ?? null };
  };
  absorbPoolIdleErrors(pool);
  return {
    async query(sql, params = [], operation = 'db.query') {
      // Timed for the db_summary log and the slow-query / error lines.
      // The SQL text and params are never logged: they can hold user data.
      const start = performance.now();
      try {
        const rows = (await pool.query(sql, params)).rows;
        stats.record(performance.now() - start, true, operation);
        return rows;
      } catch (e) {
        const ms = performance.now() - start;
        stats.record(ms, false, operation);
        logEvent('db_error', { operation, duration_ms: Math.round(ms), code: String((e as { code?: unknown })?.code ?? 'unknown'), ...poolFields() }, 'ERROR');
        throw e;
      }
    },
    async exec(sql) {
      await pool.query(sql);
    },
    async withLock(key, fn) {
      const client = await pool.connect();
      const guard = guardCheckedOutClient(client);
      let result: Awaited<ReturnType<typeof fn>>;
      try {
        await client.query('SELECT pg_advisory_lock($1)', [key]);
        // A lock client that died before fn starts holds no lock: fail
        // closed instead of running fn (migrations) unlocked.
        if (guard.failure()) throw guard.failure();
        result = await fn();
      } finally {
        await client.query('SELECT pg_advisory_unlock($1)', [key]).catch(() => {});
        guard.release();
      }
      // Died mid-fn: the lock was lost partway through, so fn may have run
      // unlocked against a concurrent holder. Surface it rather than
      // reporting success; the caller decides whether to retry.
      if (guard.failure()) throw guard.failure();
      return result;
    },
    async withTransaction(fn, label) {
      const client = await pool.connect();
      const guard = guardCheckedOutClient(client);
      const counters = createTxCounters(label);
      const txStart = performance.now();
      let began = false;
      let committed = false;
      try {
        await client.query('BEGIN');
        began = true;
        const tx: Db = {
          query: async (sql, params = [], operation = 'db.query') => {
            // Same timed wrapper as the pool query above, bound to this
            // transaction's client instead of the pool.
            const start = performance.now();
            try {
              const result = await client.query(sql, params);
              counters.recordResult(result);
              stats.record(performance.now() - start, true, operation);
              return result.rows;
            } catch (e) {
              counters.recordStatement(); // failed statements still count
              const ms = performance.now() - start;
              stats.record(ms, false, operation);
              logEvent('db_error', { operation, duration_ms: Math.round(ms), code: String((e as { code?: unknown })?.code ?? 'unknown'), ...poolFields() }, 'ERROR');
              throw e;
            }
          },
          exec: async (sql) => {
            counters.recordExec();
            await client.query(sql);
          },
          withLock: async (key, f) => {
            counters.recordStatement();
            await client.query('SELECT pg_advisory_lock($1)', [key]);
            try {
              return await f();
            } finally {
              counters.recordStatement();
              await client.query('SELECT pg_advisory_unlock($1)', [key]).catch(() => {});
            }
          },
          withTransaction: (f, nestedLabel) => {
            counters.adoptLabel(nestedLabel);
            return f(tx);
          },
          close: () => Promise.resolve(),
          stats: () => stats.snapshot(),
        };
        const result = await fn(tx);
        await client.query('COMMIT');
        committed = true;
        return result;
      } catch (e) {
        await client.query('ROLLBACK').catch(() => {});
        throw e;
      } finally {
        // One aggregate sample per transaction; recordTx logs a line only
        // over threshold, so the common case is counters only. Guarded:
        // a metrics throw must not mask the outcome or leak the client.
        finishTransactionMetrics(
          () => {
            if (began) stats.recordTx(counters.sample(performance.now() - txStart, committed));
          },
          () => guard.release(),
        );
      }
    },
    close: () => pool.end(),
    stats: () => stats.snapshot(),
  };
}

/** PGlite (in-memory, or persisted to `dataDir`). Only for development and tests. */
export async function createPgliteDb(dataDir?: string): Promise<Db> {
  const { PGlite } = await import('@electric-sql/pglite');
  const db = new PGlite(dataDir);
  await db.waitReady;
  const stats: DbStats = createDbStats();
  const timedQuery = (conn: Pick<typeof db, 'query'>, counters?: TxCounters): Db['query'] => async <T>(sql: string, params: unknown[] = [], operation = 'db.query') => {
    const start = performance.now();
    try {
      const result = await conn.query<T>(sql, params);
      counters?.recordResult(result);
      stats.record(performance.now() - start, true, operation);
      return result.rows;
    } catch (e) {
      counters?.recordStatement();
      const ms = performance.now() - start;
      stats.record(ms, false, operation);
      const p = stats.pool();
      logEvent('db_error', { operation, duration_ms: Math.round(ms), code: String((e as { code?: unknown })?.code ?? 'unknown'), pool_total: p?.total ?? null, pool_idle: p?.idle ?? null, pool_waiting: p?.waiting ?? null }, 'ERROR');
      throw e;
    }
  };
  const pgliteDb: Db = {
    query: timedQuery(db),
    async exec(sql) {
      await db.exec(sql);
    },
    withLock: (_key, fn) => fn(), // single connection: nothing to race with
    async withTransaction(fn, label) {
      const counters = createTxCounters(label);
      const txStart = performance.now();
      let committed = false;
      try {
        // PGlite's transaction owns the connection until commit or rollback.
        const result = await db.transaction((connection) => {
          const tx: Db = {
            query: timedQuery(connection, counters),
            exec: async (sql) => { counters.recordExec(); await connection.exec(sql); },
            withLock: (_key, f) => f(),
            withTransaction: (f, nestedLabel) => {
              counters.adoptLabel(nestedLabel);
              return f(tx);
            },
            close: () => Promise.resolve(),
            stats: pgliteDb.stats,
          };
          return fn(tx);
        });
        committed = true;
        return result;
      } finally {
        finishTransactionMetrics(() =>
          stats.recordTx(counters.sample(performance.now() - txStart, committed)),
        );
      }
    },
    close: () => db.close(),
    stats: () => stats.snapshot(),
  };
  return pgliteDb;
}

/** bytea comes back as a Buffer (pg) or Uint8Array (PGlite) */
export function toBytes(v: unknown): Uint8Array {
  if (v instanceof Uint8Array) return new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
  throw new Error('expected binary data');
}
