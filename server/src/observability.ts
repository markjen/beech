// Observability for the beech server: structured JSON logs that Cloud Run
// ships to Cloud Logging, plus the small pieces that turn those logs into
// metrics (see infra/monitoring.tf for the log-based metrics, dashboard
// and alerts built on top of them).
//
// Why logs, not OpenTelemetry: Cloud Run already sends stdout to Cloud
// Logging, so one JSON line per request costs no new dependency, no
// exporter and no extra service to operate. The volume is tiny at this
// scale (50 GiB/month of log ingestion is free) and the log-based metrics
// built on top are effectively free. If distributed tracing is ever
// needed, that is the moment to add OTel.
//
// Privacy: metric labels are route templates only — never user ids, beach
// ids, neighbor codes, IPs or raw paths. httpLogger's routeLabel() buckets
// anything that isn't a matched route template as "static", "spa" or
// "unmatched", so a code in the URL can never become a label.

import type { Context, MiddlewareHandler } from 'hono';

export const SLOW_QUERY_MS = 500;

/** One JSON log line. Cloud Logging parses the JSON; `severity` drives the log level. */
export function logEvent(
  event: string,
  fields: Record<string, unknown> = {},
  severity: 'INFO' | 'WARNING' | 'ERROR' = 'INFO',
): void {
  const line = JSON.stringify({
    severity,
    time: new Date().toISOString(),
    service: 'beech',
    revision: process.env.K_REVISION ?? 'local',
    event,
    ...fields,
  });
  if (severity === 'ERROR') console.error(line);
  else console.log(line);
}

/**
 * The route label for a request: the matched route's template ("/beaches/:code"),
 * or "static" (a file from dist), "spa" (the single-page fallback, which
 * serves any unmatched GET outside /api) or "unmatched" (no route at all).
 * Raw paths — which can hold a neighbor code — are never used as labels.
 * (Middleware patterns like "*" and "/*" don't count as handlers; the
 * logger's own pattern is one of them, so it is skipped here.)
 */
export function routeLabel(c: Context): string {
  const routes = (c.req as unknown as { matchedRoutes?: { path: string }[] }).matchedRoutes ?? [];
  const handler = [...routes].reverse().find((r) => r.path !== '*' && r.path !== '/*');
  if (handler) {
    const p = handler.path;
    return p.length > 100 ? p.slice(0, 100) : p;
  }
  const path = c.req.path;
  if (path.startsWith('/assets/') || /\.[a-z0-9]+$/i.test(path)) return 'static';
  if (c.req.method === 'GET' && !path.startsWith('/api/')) return 'spa';
  return 'unmatched';
}

/**
 * One JSON line per request: method, route template, status and latency.
 * 5xx lines are severity ERROR, 4xx WARNING, so they are easy to find in
 * Logs Explorer and so the log-based metrics can count them.
 *
 * The first request a process serves carries cold_start: true — with
 * min-instances 0 the service cold-starts often, and a slow first request
 * is the container starting, not the route being slow.
 */
let coldStart = true;
export const httpLogger: MiddlewareHandler = async (c, next) => {
  const start = performance.now();
  try {
    await next();
  } finally {
    const status = c.res?.status ?? 500;
    const isColdStart = coldStart;
    coldStart = false;
    logEvent(
      'http_request',
      {
        method: c.req.method,
        route: routeLabel(c),
        status,
        duration_ms: Math.round((performance.now() - start) * 10) / 10,
        ...(isColdStart ? { cold_start: true } : {}),
      },
      status >= 500 ? 'ERROR' : status >= 400 ? 'WARNING' : 'INFO',
    );
  }
};

// ------------------------------------------------------------------ DB stats

export interface TxLabelStats {
  count: number;
  large: number; // over a db_large_transaction threshold
  max_statements: number;
  max_writes: number; // max rows affected by INSERT/UPDATE/DELETE/MERGE
}

export interface DbStatsSnapshot {
  queries: number;
  errors: number;
  slow: number; // queries over SLOW_QUERY_MS
  p50_ms: number | null;
  p95_ms: number | null;
  pool_total: number | null;
  pool_idle: number | null;
  pool_waiting: number | null;
  // Transaction-size distribution (Firestore plan §3.4 Stage 0 measurement):
  // cumulative counts, rolling last-1000 percentiles, all-time maxima.
  tx_count: number;
  tx_committed: number;
  tx_rolled_back: number;
  tx_large: number; // transactions over a log threshold (see TxThresholds)
  tx_statements_p50: number | null;
  tx_statements_p95: number | null;
  tx_statements_p99: number | null;
  tx_writes_p50: number | null;
  tx_writes_p95: number | null;
  tx_writes_p99: number | null;
  tx_duration_p95_ms: number | null;
  tx_max_statements: number;
  tx_max_writes: number;
  tx_max_duration_ms: number;
  tx_by_label: Record<string, TxLabelStats>;
}

/** One finished transaction, as counted by the db layer (db.ts). */
export interface TxSample {
  /** low-cardinality caller label, e.g. 'tradein.buy'; 'unlabeled' if none */
  label: string;
  durationMs: number; // BEGIN..COMMIT/ROLLBACK, pool checkout excluded
  statements: number; // query/exec calls inside, BEGIN/COMMIT excluded
  writeStatements: number; // statements whose command writes rows
  rowsAffected: number; // sum of driver row counts over write statements
  rowsReturned: number; // sum of rows.length over all statements
  committed: boolean;
}

export interface TxThresholds {
  statements: number;
  durationMs: number;
  writes: number;
}

/**
 * A db_large_transaction line fires when a transaction exceeds any of
 * these. Defaults follow the §3.4 budgets (p99 ≤50 writes/tx, ceiling
 * 500): >50 statements, >250 ms, or >500 rows written. Env-tunable so
 * Stage 0 can lower them for a measurement window without a deploy of
 * new code (still a revision restart — env is read at stats creation).
 */
export function txThresholdsFromEnv(env: Record<string, string | undefined> = process.env): TxThresholds {
  const num = (v: string | undefined, dflt: number): number => {
    const n = Number(v);
    // Positive integers only: a fractional threshold is a config typo,
    // not a tuning choice — fall back rather than silently accept it.
    return v !== undefined && Number.isInteger(n) && n > 0 ? n : dflt;
  };
  return {
    statements: num(env.DB_TX_LOG_STATEMENTS, 50),
    durationMs: num(env.DB_TX_LOG_MS, 250),
    writes: num(env.DB_TX_LOG_WRITES, 500),
  };
}

const TX_LABEL_RE = /^[a-z0-9_.-]{1,64}$/i;
/** Overflow bucket for labels past the distinct-label cap; reserved. */
export const TX_OTHER_LABEL = '__other__';
/** Labels are metric dimensions: low-cardinality or 'unlabeled', never user data.
    '__other__' is reserved for the overflow bucket, so a literal label
    with that name is rejected to 'unlabeled' instead of colliding. */
export function sanitizeTxLabel(label: string | undefined): string {
  return label !== undefined && label !== TX_OTHER_LABEL && TX_LABEL_RE.test(label) ? label : 'unlabeled';
}

export interface DbStats {
  /**
   * operation is a low-cardinality label for the query (e.g. 'shore.walk',
   * 'beach.save'); it defaults to 'db.query'. It is never SQL text or a
   * param — those can hold user data.
   */
  record(durationMs: number, ok: boolean, operation?: string): void;
  /** Aggregate one finished transaction; logs db_large_transaction over threshold. */
  recordTx(sample: TxSample): void;
  snapshot(): DbStatsSnapshot;
  /** current pool state, or null when there is no pool (PGlite) */
  pool(): { total: number; idle: number; waiting: number } | null;
}

/** Rolling query counters + latency percentiles, summarised every minute by server.ts. */
export function createDbStats(
  getPool?: () => { total: number; idle: number; waiting: number } | null,
  txThresholds: TxThresholds = txThresholdsFromEnv(),
): DbStats {
  let queries = 0;
  let errors = 0;
  let slow = 0;
  const durations: number[] = []; // last 1000, for p50/p95
  let txCount = 0;
  let txCommitted = 0;
  let txLarge = 0;
  let txMaxStatements = 0;
  let txMaxWrites = 0;
  let txMaxDurationMs = 0;
  const txStatements: number[] = []; // last 1000 transactions
  const txWrites: number[] = [];
  const txDurations: number[] = [];
  const txByLabel = new Map<string, TxLabelStats>();
  const pushRolling = (arr: number[], v: number) => {
    arr.push(v);
    if (arr.length > 1000) arr.shift();
  };
  return {
    record(durationMs, ok, operation = 'db.query') {
      queries++;
      if (!ok) errors++;
      if (durationMs > SLOW_QUERY_MS) {
        slow++;
        // The operation label + pool state are what make a slow query
        // attributable: which code path issued it, and whether the pool
        // was saturated when it ran. No SQL text, no params, no ids.
        const pool = getPool?.() ?? null;
        logEvent(
          'db_slow_query',
          {
            operation,
            duration_ms: Math.round(durationMs),
            pool_total: pool?.total ?? null,
            pool_idle: pool?.idle ?? null,
            pool_waiting: pool?.waiting ?? null,
          },
          'WARNING',
        );
      }
      durations.push(durationMs);
      if (durations.length > 1000) durations.shift();
    },
    recordTx(sample) {
      const label = sanitizeTxLabel(sample.label);
      txCount++;
      if (sample.committed) txCommitted++;
      txMaxStatements = Math.max(txMaxStatements, sample.statements);
      txMaxWrites = Math.max(txMaxWrites, sample.rowsAffected);
      txMaxDurationMs = Math.max(txMaxDurationMs, sample.durationMs);
      pushRolling(txStatements, sample.statements);
      pushRolling(txWrites, sample.rowsAffected);
      pushRolling(txDurations, sample.durationMs);
      const large =
        sample.statements > txThresholds.statements ||
        sample.durationMs > txThresholds.durationMs ||
        sample.rowsAffected > txThresholds.writes;
      // Cap distinct labels so a stray dynamic label can't grow the map
      // (or the db_summary line) without bound.
      const key = txByLabel.has(label) || txByLabel.size < 64 ? label : TX_OTHER_LABEL;
      const per = txByLabel.get(key) ?? { count: 0, large: 0, max_statements: 0, max_writes: 0 };
      per.count++;
      if (large) per.large++;
      per.max_statements = Math.max(per.max_statements, sample.statements);
      per.max_writes = Math.max(per.max_writes, sample.rowsAffected);
      txByLabel.set(key, per);
      if (large) {
        txLarge++;
        const pool = getPool?.() ?? null;
        logEvent(
          'db_large_transaction',
          {
            label,
            duration_ms: Math.round(sample.durationMs),
            statements: sample.statements,
            write_statements: sample.writeStatements,
            rows_affected: sample.rowsAffected,
            rows_returned: sample.rowsReturned,
            committed: sample.committed,
            pool_total: pool?.total ?? null,
            pool_idle: pool?.idle ?? null,
            pool_waiting: pool?.waiting ?? null,
          },
          'WARNING',
        );
      }
    },
    pool() {
      return getPool?.() ?? null;
    },
    snapshot() {
      const pctOf = (values: number[], p: number): number | null => {
        if (!values.length) return null;
        const sorted = [...values].sort((a, b) => a - b);
        return Math.round(sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))] * 10) / 10;
      };
      const pool = getPool?.() ?? null;
      return {
        queries,
        errors,
        slow,
        p50_ms: pctOf(durations, 50),
        p95_ms: pctOf(durations, 95),
        pool_total: pool?.total ?? null,
        pool_idle: pool?.idle ?? null,
        pool_waiting: pool?.waiting ?? null,
        tx_count: txCount,
        tx_committed: txCommitted,
        tx_rolled_back: txCount - txCommitted,
        tx_large: txLarge,
        tx_statements_p50: pctOf(txStatements, 50),
        tx_statements_p95: pctOf(txStatements, 95),
        tx_statements_p99: pctOf(txStatements, 99),
        tx_writes_p50: pctOf(txWrites, 50),
        tx_writes_p95: pctOf(txWrites, 95),
        tx_writes_p99: pctOf(txWrites, 99),
        tx_duration_p95_ms: pctOf(txDurations, 95),
        tx_max_statements: txMaxStatements,
        tx_max_writes: txMaxWrites,
        tx_max_duration_ms: Math.round(txMaxDurationMs),
        // Copy per-label stats: sharing the live objects would let a
        // snapshot consumer mutate (or observe later updates to) the
        // aggregator's own counters.
        tx_by_label: Object.fromEntries([...txByLabel].map(([k, v]) => [k, { ...v }])),
      };
    },
  };
}

// ------------------------------------------------------------- client events

export type ClientPlatform = 'web' | 'android' | 'ios';
export type ClientMeta = Record<string, string | number | boolean>;

export type ClientEvent =
  | {
      kind: 'error';
      message: string;
      category?: string;
      source?: string;
      stack?: string;
      path?: string;
      platform?: ClientPlatform;
      version?: string;
      build?: string;
      meta?: ClientMeta;
    }
  | {
      kind: 'perf';
      load_ms: number;
      dcl_ms: number;
      platform?: ClientPlatform;
      version?: string;
      build?: string;
      tier?: 'low' | 'medium' | 'high';
      bench_ms?: number;
    }
  | {
      kind: 'event';
      name: string;
      platform?: ClientPlatform;
      version?: string;
      build?: string;
      meta?: ClientMeta;
    };

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isFiniteNumber = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const clampStr = (v: unknown, max: number): string | undefined =>
  typeof v === 'string' && v.length > 0 ? v.slice(0, max) : undefined;

const TAG_RE = /^[a-z0-9_.-]+$/i;
const META_KEY_RE = /^[a-z0-9_]+$/i;
const PLATFORMS = new Set<ClientPlatform>(['web', 'android', 'ios']);
const TIERS = new Set<'low' | 'medium' | 'high'>(['low', 'medium', 'high']);

function parsePlatform(v: unknown): ClientPlatform | undefined {
  return typeof v === 'string' && PLATFORMS.has(v as ClientPlatform) ? (v as ClientPlatform) : undefined;
}

function parseMeta(v: unknown): { ok: true; meta?: ClientMeta } | { ok: false; reason: string } {
  if (v === undefined) return { ok: true };
  if (!isRecord(v)) return { ok: false, reason: 'meta must be an object' };
  const entries = Object.entries(v);
  if (entries.length > 8) return { ok: false, reason: 'meta may have at most 8 keys' };
  const out: ClientMeta = {};
  for (const [k, raw] of entries) {
    if (!k || k.length > 32 || !META_KEY_RE.test(k)) return { ok: false, reason: 'invalid meta key' };
    if (typeof raw === 'string') out[k] = raw.slice(0, 120);
    else if (typeof raw === 'number' && Number.isFinite(raw)) out[k] = raw;
    else if (typeof raw === 'boolean') out[k] = raw;
    else if (raw !== undefined && raw !== null) return { ok: false, reason: 'meta values must be string, number or boolean' };
  }
  return { ok: true, meta: Object.keys(out).length ? out : undefined };
}

/**
 * Validate an untrusted client-event body. Returns ok: false when the event
 * isn't one we accept — wrong shape, oversized fields, impossible timings.
 * The endpoint only ever writes a log line, never the database.
 */
export function parseClientEvent(body: unknown): { ok: true; event: ClientEvent } | { ok: false; reason: string } {
  if (!isRecord(body)) return { ok: false, reason: 'event must be an object' };
  const platform = parsePlatform(body.platform);
  if (body.platform !== undefined && !platform) return { ok: false, reason: 'invalid platform' };
  const version = clampStr(body.version, 32);
  const build = clampStr(body.build, 64);
  const ctx = { ...(platform ? { platform } : {}), ...(version ? { version } : {}), ...(build ? { build } : {}) };

  if (body.kind === 'error') {
    const message = clampStr(body.message, 500);
    if (!message) return { ok: false, reason: 'error needs a message' };
    const category = clampStr(body.category, 40);
    if (category !== undefined && !TAG_RE.test(category)) return { ok: false, reason: 'invalid category' };
    const source = clampStr(body.source, 200);
    const stack = clampStr(body.stack, 1000);
    const path = clampStr(body.path, 200);
    if (path !== undefined && !path.startsWith('/')) return { ok: false, reason: 'path must start with /' };
    const m = parseMeta(body.meta);
    if (!m.ok) return m;
    return {
      ok: true,
      event: {
        kind: 'error',
        message,
        ...(category ? { category } : {}),
        ...(source ? { source } : {}),
        ...(stack ? { stack } : {}),
        ...(path ? { path } : {}),
        ...ctx,
        ...(m.meta ? { meta: m.meta } : {}),
      },
    };
  }
  if (body.kind === 'perf') {
    const load_ms = body.load_ms;
    const dcl_ms = body.dcl_ms;
    if (!isFiniteNumber(load_ms) || !isFiniteNumber(dcl_ms) || load_ms < 0 || dcl_ms < 0 || load_ms > 3600000 || dcl_ms > 3600000) {
      return { ok: false, reason: 'perf needs load_ms and dcl_ms in milliseconds' };
    }
    const tier = typeof body.tier === 'string' && TIERS.has(body.tier as 'low' | 'medium' | 'high') ? (body.tier as 'low' | 'medium' | 'high') : undefined;
    if (body.tier !== undefined && !tier) return { ok: false, reason: 'invalid tier' };
    let bench_ms: number | undefined;
    if (body.bench_ms !== undefined) {
      if (!isFiniteNumber(body.bench_ms) || body.bench_ms < 0 || body.bench_ms > 60000) return { ok: false, reason: 'invalid bench_ms' };
      bench_ms = Math.round(body.bench_ms * 10) / 10;
    }
    return {
      ok: true,
      event: {
        kind: 'perf',
        load_ms: Math.round(load_ms),
        dcl_ms: Math.round(dcl_ms),
        ...ctx,
        ...(tier ? { tier } : {}),
        ...(bench_ms !== undefined ? { bench_ms } : {}),
      },
    };
  }
  if (body.kind === 'event') {
    const name = clampStr(body.name, 60);
    if (!name || !TAG_RE.test(name)) return { ok: false, reason: 'event needs a valid name' };
    const m = parseMeta(body.meta);
    if (!m.ok) return m;
    return {
      ok: true,
      event: {
        kind: 'event',
        name,
        ...ctx,
        ...(m.meta ? { meta: m.meta } : {}),
      },
    };
  }
  return { ok: false, reason: 'kind must be error, perf or event' };
}

/** In-memory per-key token bucket (best effort, per process). */
export function createRateLimiter(maxPerMinute: number, windowMs = 60000): (key: string) => boolean {
  const hits = new Map<string, { count: number; resetAt: number }>();
  return (key) => {
    if (hits.size > 10000) hits.clear();
    const now = Date.now();
    const e = hits.get(key);
    if (!e || now >= e.resetAt) {
      hits.set(key, { count: 1, resetAt: now + windowMs });
      return true;
    }
    if (e.count >= maxPerMinute) return false;
    e.count++;
    return true;
  };
}
