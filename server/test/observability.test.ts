import { describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { createDbStats, createRateLimiter, httpLogger, parseClientEvent, sanitizeTxLabel, txThresholdsFromEnv, type TxSample } from '../src/observability.js';

/** Capture the JSON lines the logger writes via console.log / console.error. */
function captureLogs() {
  const lines: Record<string, unknown>[] = [];
  const take = (args: unknown[]) => {
    for (const a of args) {
      if (typeof a === 'string' && a.startsWith('{')) {
        try {
          lines.push(JSON.parse(a) as Record<string, unknown>);
        } catch {
          /* not a JSON log line */
        }
      }
    }
  };
  vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => take(args));
  vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => take(args));
  return lines;
}

describe('httpLogger', () => {
  it('logs method, route template, status and latency — never the raw path', async () => {
    const lines = captureLogs();
    const app = new Hono();
    app.use('*', httpLogger);
    app.get('/beaches/:code', (c) => c.json({ ok: true }));
    app.get('/health', (c) => c.json({ ok: true }));
    const r = await app.request('/beaches/K7F2QX');
    expect(r.status).toBe(200);
    const line = lines.find((l) => l.event === 'http_request');
    expect(line).toBeDefined();
    expect(line!.method).toBe('GET');
    expect(line!.route).toBe('/beaches/:code');
    expect(line!.status).toBe(200);
    expect(typeof line!.duration_ms).toBe('number');
    expect(JSON.stringify(line)).not.toContain('K7F2QX');
    vi.restoreAllMocks();
  });

  it('marks only the first request of a process as a cold start', async () => {
    // The flag is module-level (one process = one module instance), so a
    // fresh import stands in for a fresh container.
    vi.resetModules();
    const fresh = await import('../src/observability.js');
    const lines = captureLogs();
    const app = new Hono();
    app.use('*', fresh.httpLogger);
    app.get('/health', (c) => c.json({ ok: true }));
    await app.request('/health');
    await app.request('/health');
    const reqs = lines.filter((l) => l.event === 'http_request');
    expect(reqs).toHaveLength(2);
    expect(reqs[0].cold_start).toBe(true);
    expect(reqs[1].cold_start).toBeUndefined();
    vi.restoreAllMocks();
  });

  it('buckets an unmatched path instead of logging it', async () => {
    const lines = captureLogs();
    const app = new Hono();
    app.use('*', httpLogger);
    app.get('/health', (c) => c.json({ ok: true }));
    // like the real server: unmatched GETs fall through to the SPA page
    app.get('*', (c) => c.text('spa'));
    // a GET outside /api lands on the SPA fallback; a POST to nowhere matches nothing
    expect((await app.request('/nonsense/K7F2QX')).status).toBe(200);
    const spa = lines.find((l) => l.event === 'http_request');
    expect(spa!.route).toBe('spa');
    expect(JSON.stringify(spa)).not.toContain('K7F2QX');
    const r = await app.request('/api/nonsense/K7F2QX', { method: 'POST' });
    expect(r.status).toBe(404);
    const un = lines.filter((l) => l.event === 'http_request').pop();
    expect(un!.route).toBe('unmatched');
    expect(JSON.stringify(un)).not.toContain('K7F2QX');
    vi.restoreAllMocks();
  });

  it('logs a throwing handler as a 500 ERROR line', async () => {
    const lines = captureLogs();
    const app = new Hono();
    app.use('*', httpLogger);
    app.onError((_err, c) => c.json({ error: 'boom' }, 500));
    app.get('/boom', () => {
      throw new Error('kaboom');
    });
    const r = await app.request('/boom');
    expect(r.status).toBe(500);
    const line = lines.find((l) => l.event === 'http_request');
    expect(line!.status).toBe(500);
    expect(line!.severity).toBe('ERROR');
    vi.restoreAllMocks();
  });
});

describe('parseClientEvent', () => {
  it('accepts enriched client errors, perf samples and telemetry events', () => {
    const err = parseClientEvent({
      kind: 'error',
      category: 'auth',
      message: 'kaboom',
      source: 'main.ts:12:3',
      stack: 'Error: kaboom\n  at login',
      path: '/',
      platform: 'android',
      version: '1.0.0',
      build: 'abc123',
      meta: { method: 'native_google', status: 401, retry: true },
    });
    expect(err.ok).toBe(true);
    if (err.ok && err.event.kind === 'error') {
      expect(err.event.category).toBe('auth');
      expect(err.event.platform).toBe('android');
      expect(err.event.meta).toEqual({ method: 'native_google', status: 401, retry: true });
    }
    expect(parseClientEvent({ kind: 'perf', load_ms: 1234, dcl_ms: 800, platform: 'web', tier: 'medium', bench_ms: 6.4 }).ok).toBe(true);
    expect(parseClientEvent({ kind: 'event', name: 'app_boot', platform: 'ios', version: '1.0.0', meta: { tier: 'low', touch: true } }).ok).toBe(true);
  });

  it('accepts the enriched sim-worker error report (ua, beach, ready)', () => {
    // The worker error report carries a (truncated) user agent, the beach
    // id, and whether the worker had started; the server must not drop it.
    const parsed = parseClientEvent({
      kind: 'error',
      category: 'worker',
      message: 'sim worker error',
      source: 'sim.worker',
      path: '/',
      platform: 'ios',
      version: '1.0.0',
      meta: { ua: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X)', beach: 'manhattan', ready: false },
    });
    expect(parsed.ok).toBe(true);
    if (parsed.ok && parsed.event.kind === 'error') {
      expect(parsed.event.meta).toEqual({
        ua: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X)',
        beach: 'manhattan',
        ready: false,
      });
    }
  });

  it('rejects bad kinds, invalid platforms/meta, missing fields and impossible timings', () => {
    expect(parseClientEvent({ kind: 'nope' }).ok).toBe(false);
    expect(parseClientEvent({ kind: 'error' }).ok).toBe(false);
    expect(parseClientEvent({ kind: 'error', message: '' }).ok).toBe(false);
    expect(parseClientEvent({ kind: 'error', message: 'x', platform: 'atari' }).ok).toBe(false);
    expect(parseClientEvent({ kind: 'error', message: 'x', category: 'bad cat!' }).ok).toBe(false);
    expect(parseClientEvent({ kind: 'error', message: 'x', meta: { 'bad key': 1 } }).ok).toBe(false);
    expect(parseClientEvent({ kind: 'error', message: 'x', meta: { nested: {} } }).ok).toBe(false);
    // an over-long message is accepted but cut to 500 chars, not dropped
    const long = parseClientEvent({ kind: 'error', message: 'x'.repeat(501) });
    expect(long.ok).toBe(true);
    if (long.ok && long.event.kind === 'error') expect(long.event.message).toHaveLength(500);
    expect(parseClientEvent({ kind: 'error', message: 'x', path: 'no-slash' }).ok).toBe(false);
    expect(parseClientEvent({ kind: 'perf', load_ms: -1, dcl_ms: 5 }).ok).toBe(false);
    expect(parseClientEvent({ kind: 'perf', load_ms: Number.NaN, dcl_ms: 5 }).ok).toBe(false);
    expect(parseClientEvent({ kind: 'perf', load_ms: 10, dcl_ms: 5, tier: 'ultra' }).ok).toBe(false);
    expect(parseClientEvent({ kind: 'event' }).ok).toBe(false);
    expect(parseClientEvent({ kind: 'event', name: 'bad name!' }).ok).toBe(false);
    expect(parseClientEvent('junk').ok).toBe(false);
    expect(parseClientEvent(null).ok).toBe(false);
  });
});

describe('createRateLimiter', () => {
  it('allows up to the limit, then blocks, then allows again after the window', () => {
    vi.useFakeTimers();
    const allow = createRateLimiter(2, 1000);
    expect(allow('1.2.3.4')).toBe(true);
    expect(allow('1.2.3.4')).toBe(true);
    expect(allow('1.2.3.4')).toBe(false);
    expect(allow('5.6.7.8')).toBe(true); // another key is unaffected
    vi.advanceTimersByTime(1001);
    expect(allow('1.2.3.4')).toBe(true);
    vi.useRealTimers();
  });
});

describe('createDbStats', () => {
  it('counts queries, errors and slow ones, and reports p50/p95', () => {
    const stats = createDbStats(() => ({ total: 3, idle: 2, waiting: 1 }));
    for (const ms of [10, 20, 30, 40, 50, 600]) stats.record(ms, true);
    stats.record(5, false);
    const s = stats.snapshot();
    expect(s.queries).toBe(7);
    expect(s.errors).toBe(1);
    expect(s.slow).toBe(1);
    expect(s.p50_ms).toBe(30);
    expect(s.p95_ms).toBe(600);
    expect(s.pool_total).toBe(3);
    expect(s.pool_idle).toBe(2);
    expect(s.pool_waiting).toBe(1);
  });

  it('attributes slow queries with the operation label and pool state', () => {
    const lines = captureLogs();
    const stats = createDbStats(() => ({ total: 5, idle: 5, waiting: 0 }));
    stats.record(600, true, 'shore.walk');
    stats.record(600, true); // no label: defaults to db.query
    stats.record(10, true, 'shore.walk'); // fast: no line
    const slow = lines.filter((l) => l.event === 'db_slow_query');
    expect(slow).toHaveLength(2);
    expect(slow[0]).toMatchObject({ operation: 'shore.walk', duration_ms: 600, pool_total: 5, pool_idle: 5, pool_waiting: 0 });
    expect(slow[1]).toMatchObject({ operation: 'db.query', duration_ms: 600 });
    expect(JSON.stringify(slow)).not.toContain('SELECT');
    vi.restoreAllMocks();
  });
});

describe('transaction-size metrics', () => {
  const sample = (over: Partial<TxSample> = {}): TxSample => ({
    label: 'tradein.buy',
    durationMs: 10,
    statements: 5,
    writeStatements: 2,
    rowsAffected: 3,
    rowsReturned: 4,
    committed: true,
    ...over,
  });

  it('defaults thresholds to 50 statements / 250ms / 500 writes, env overrides win', () => {
    expect(txThresholdsFromEnv({})).toEqual({ statements: 50, durationMs: 250, writes: 500 });
    expect(txThresholdsFromEnv({ DB_TX_LOG_STATEMENTS: '10', DB_TX_LOG_MS: '100', DB_TX_LOG_WRITES: '20' }))
      .toEqual({ statements: 10, durationMs: 100, writes: 20 });
    // Garbage / non-positive values fall back instead of disabling the log.
    expect(txThresholdsFromEnv({ DB_TX_LOG_STATEMENTS: 'nope', DB_TX_LOG_MS: '0', DB_TX_LOG_WRITES: '-1' }))
      .toEqual({ statements: 50, durationMs: 250, writes: 500 });
    // Fractional values are config typos: fall back, don't accept.
    expect(txThresholdsFromEnv({ DB_TX_LOG_STATEMENTS: '10.5', DB_TX_LOG_MS: '99.9', DB_TX_LOG_WRITES: '0.5' }))
      .toEqual({ statements: 50, durationMs: 250, writes: 500 });
  });

  it('sanitizes labels to low-cardinality or unlabeled', () => {
    expect(sanitizeTxLabel('tradein.buy')).toBe('tradein.buy');
    expect(sanitizeTxLabel(undefined)).toBe('unlabeled');
    expect(sanitizeTxLabel('user 12345')).toBe('unlabeled');
    expect(sanitizeTxLabel('x'.repeat(65))).toBe('unlabeled');
    // Reserved for the overflow bucket: a literal '__other__' label must
    // not collide with it.
    expect(sanitizeTxLabel('__other__')).toBe('unlabeled');
  });

  it('logs db_large_transaction only over a threshold', () => {
    const lines = captureLogs();
    const stats = createDbStats(() => ({ total: 5, idle: 5, waiting: 0 }));
    stats.recordTx(sample()); // under every threshold: counters only
    stats.recordTx(sample({ statements: 50, durationMs: 250, rowsAffected: 500 })); // at, not over
    stats.recordTx(sample({ statements: 51 }));
    stats.recordTx(sample({ durationMs: 251, committed: false }));
    stats.recordTx(sample({ label: 'refund.apply', rowsAffected: 1000, writeStatements: 1 }));
    const large = lines.filter((l) => l.event === 'db_large_transaction');
    expect(large).toHaveLength(3);
    expect(large[0]).toMatchObject({ label: 'tradein.buy', statements: 51, committed: true, pool_total: 5 });
    expect(large[1]).toMatchObject({ duration_ms: 251, committed: false });
    expect(large[2]).toMatchObject({ label: 'refund.apply', rows_affected: 1000, write_statements: 1 });
    const snap = stats.snapshot();
    expect(snap.tx_count).toBe(5);
    expect(snap.tx_committed).toBe(4);
    expect(snap.tx_rolled_back).toBe(1);
    expect(snap.tx_large).toBe(3);
    vi.restoreAllMocks();
  });

  it('aggregates percentiles, maxima and per-label stats for db_summary', () => {
    const stats = createDbStats(undefined, { statements: 1000, durationMs: 100000, writes: 100000 });
    for (let i = 1; i <= 100; i++) {
      stats.recordTx(sample({ label: i % 2 ? 'a.one' : 'b.two', statements: i, rowsAffected: i * 2, durationMs: i }));
    }
    const snap = stats.snapshot();
    expect(snap.tx_statements_p50).toBe(51);
    expect(snap.tx_statements_p95).toBe(96);
    expect(snap.tx_statements_p99).toBe(100);
    expect(snap.tx_writes_p99).toBe(200);
    expect(snap.tx_duration_p95_ms).toBe(96);
    expect(snap.tx_max_statements).toBe(100);
    expect(snap.tx_max_writes).toBe(200);
    expect(snap.tx_by_label['a.one']).toEqual({ count: 50, large: 0, max_statements: 99, max_writes: 198 });
    expect(snap.tx_by_label['b.two'].count).toBe(50);
  });

  it('caps distinct labels, bucketing overflow as __other__', () => {
    const stats = createDbStats(undefined, { statements: 1000, durationMs: 100000, writes: 100000 });
    for (let i = 0; i < 70; i++) stats.recordTx(sample({ label: `label.${i}` }));
    const labels = stats.snapshot().tx_by_label;
    expect(Object.keys(labels)).toHaveLength(65); // 64 + __other__
    expect(labels['__other__'].count).toBe(6);
  });

  it("a literal '__other__' label lands in 'unlabeled', not the overflow bucket", () => {
    const stats = createDbStats(undefined, { statements: 1000, durationMs: 100000, writes: 100000 });
    stats.recordTx(sample({ label: '__other__' }));
    const labels = stats.snapshot().tx_by_label;
    expect(labels['__other__']).toBeUndefined();
    expect(labels['unlabeled'].count).toBe(1);
  });

  it('snapshot copies per-label stats instead of sharing live objects', () => {
    const stats = createDbStats(undefined, { statements: 1000, durationMs: 100000, writes: 100000 });
    stats.recordTx(sample());
    const snap = stats.snapshot();
    snap.tx_by_label['tradein.buy'].count = 999; // consumer mutation
    stats.recordTx(sample()); // aggregator keeps counting from its own state
    const snap2 = stats.snapshot();
    expect(snap2.tx_by_label['tradein.buy'].count).toBe(2);
    expect(snap.tx_by_label['tradein.buy'].count).toBe(999); // first snapshot unchanged by later records
  });
});

describe('request logging in the real app', () => {
  it('logs an /api request exactly once, with the route template', async () => {
    const { createApp } = await import('../src/app.js');
    const { openTestDb } = await import('./testDb.js');
    const db = await openTestDb();
    const lines = captureLogs();
    // wired like server.ts: the logger on the root app, the API under /api
    const root = new Hono();
    root.use('*', httpLogger);
    root.route('/api', createApp(db, { googleClientIds: [], appleClientIds: [], allowedOrigins: [], devAuth: false }));
    expect((await root.request('/api/health')).status).toBe(200);
    const reqs = lines.filter((l) => l.event === 'http_request');
    expect(reqs).toHaveLength(1);
    expect(reqs[0].route).toBe('/api/health');
    vi.restoreAllMocks();
    await db.close();
  });

  it('accepts cross-origin native client errors and telemetry events at /api/client-events', async () => {
    const { createApp } = await import('../src/app.js');
    const { openTestDb } = await import('./testDb.js');
    const db = await openTestDb();
    const lines = captureLogs();
    const root = new Hono();
    root.route(
      '/api',
      createApp(db, {
        googleClientIds: [],
        appleClientIds: [],
        allowedOrigins: ['https://localhost', 'capacitor://localhost'],
        devAuth: false,
      }),
    );

    const errRes = await root.request('/api/client-events', {
      method: 'POST',
      headers: { Origin: 'https://localhost', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        kind: 'error',
        category: 'auth',
        message: 'Google Sign-In failed: [16] Account reauth failed.',
        source: 'accountPanel:native_google',
        platform: 'android',
        version: '1.0.0',
        build: 'abc123',
        meta: { method: 'native_google' },
      }),
    });
    expect(errRes.status).toBe(204);
    expect(errRes.headers.get('Access-Control-Allow-Origin')).toBe('https://localhost');

    const evRes = await root.request('/api/client-events', {
      method: 'POST',
      headers: { Origin: 'capacitor://localhost', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        kind: 'event',
        name: 'app_boot',
        platform: 'ios',
        version: '1.0.0',
        meta: { tier: 'medium', touch: true },
      }),
    });
    expect(evRes.status).toBe(204);

    const errLine = lines.find((l) => l.event === 'client_error');
    expect(errLine).toMatchObject({
      severity: 'WARNING',
      category: 'auth',
      platform: 'android',
      version: '1.0.0',
      build: 'abc123',
      source: 'accountPanel:native_google',
      message: 'Google Sign-In failed: [16] Account reauth failed.',
      meta: { method: 'native_google' },
    });
    const evLine = lines.find((l) => l.event === 'client_event');
    expect(evLine).toMatchObject({
      severity: 'INFO',
      name: 'app_boot',
      platform: 'ios',
      version: '1.0.0',
      meta: { tier: 'medium', touch: true },
    });
    vi.restoreAllMocks();
    await db.close();
  });
});
