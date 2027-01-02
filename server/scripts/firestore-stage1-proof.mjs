#!/usr/bin/env node
// Stage 1 Firestore feasibility proof (plan docs/FIRESTORE_MIGRATION.md
// §12 Stage 1, §3.4; issue #330). Runs against a REAL named Firestore
// database with synthetic fixtures only — never production data, never
// beech-prod. Not in CI: it needs GCP credentials (ADC) and a disposable
// database.
//
//   npm run build
//   FIRESTORE_PROJECT_ID=beech-staging \
//   FIRESTORE_DATABASE_ID=fs-stage1-20270101 \
//     node --use-system-ca scripts/firestore-stage1-proof.mjs [--only=parity,latency,worst,contention,index]
// (--use-system-ca: this VM's egress proxy intercepts TLS with a local CA
// that gRPC's bundled roots reject; harmless elsewhere.)
//
// Emits one JSON report to stdout. Sections:
// - parity: exemplar semantics vs the Postgres contract (incl. missing
//   user, receipt replay, payload-mismatch conflict).
// - latency: sequential p50/p95 for byCode/balance/credit on Firestore
//   (from this host, so WAN RTT to us-central1 is included) vs the same
//   exemplars on in-process PGlite (no network — a local lower bound;
//   the plan's prod Cloud SQL baseline is ~4 ms p50 same-region).
// - worst: largest legal shapes as single transactions, per-unit vs
//   compact/aggregated: trade-in 20 lines x 50 units (1,000 lot docs +
//   1,000 records) and credit-shop 400 royalties. Counts documents,
//   approximate serialized bytes, and single-field index entries;
//   reports commit success/failure and duration against the 10 MiB
//   transaction limit and the 500-write engineering budget.
// - contention: 50 concurrent credits to one user + 50 concurrent
//   increments of one hot counter, counting transaction callback
//   attempts (attempts - successes = aborts/retries). Run once per
//   database concurrency mode (flip with
//   `gcloud firestore databases update --concurrency-mode=...`).
// - index: ONE composite-index query (before index creation expect
//   FAILED_PRECONDITION — the emulator would not catch this). The
//   script does not poll or create anything: the operator creates the
//   index via gcloud/Terraform (timed externally) and re-runs
//   `--only=index` until the query succeeds.

import { randomUUID } from 'node:crypto';
import { Firestore } from '@google-cloud/firestore';
import { createFirestoreStore } from '../build/store/firestore.js';

const projectId = process.env.FIRESTORE_PROJECT_ID;
const databaseId = process.env.FIRESTORE_DATABASE_ID;
if (!projectId || !databaseId) {
  console.error('FIRESTORE_PROJECT_ID and FIRESTORE_DATABASE_ID are required');
  process.exit(2);
}
// Allowlist, not denylist: synthetic proof data only ever lands in
// beech-staging, whatever other projects exist later.
if (projectId !== 'beech-staging') {
  console.error(`refusing to run the Stage 1 proof against ${projectId}; only beech-staging is allowed`);
  process.exit(2);
}
const only = (process.argv.find((a) => a.startsWith('--only='))?.slice(7) ?? 'parity,latency,worst,contention,index').split(',');
const runId = `s1-${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`;
const db = new Firestore({ projectId, databaseId });
const store = createFirestoreStore(db);
const now = Date.now();
const report = { runId, projectId, databaseId, startedAt: new Date(now).toISOString(), sections: {} };
const log = (...a) => console.error('[stage1]', ...a);

const pct = (xs, p) => {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))];
};
const stats = (xs) => ({
  n: xs.length,
  p50Ms: +pct(xs, 50).toFixed(2),
  p95Ms: +pct(xs, 95).toFixed(2),
  maxMs: +Math.max(...xs).toFixed(2),
});
const bytesOf = (docs) =>
  docs.reduce((sum, d) => sum + Buffer.byteLength(JSON.stringify(d.data)) + d.path.length + 32, 0);
const indexEntriesOf = (docs) =>
  docs.reduce((sum, d) => sum + Object.keys(d.data).length, 0);

async function seedUser(id, debtCents = 0, creditCents = 0) {
  await db.collection('users').doc(id).set({ creditCents, debtCents, stage1Run: runId });
}

async function parity() {
  const out = {};
  const user = `${runId}-user`;
  const beach = `${runId}-beach`;
  const code = 'S1TEST';
  await seedUser(user, 300);
  await db.collection('beaches').doc(beach).set({
    name: 'Stage One', beach_name: 'Proof', owner_id: user, code,
    created_at: String(now), location: null, updated_at: null, version: 1,
    on_shore: true, saved: true, pier: false, sections: null,
    rating_count: 0, rating_avg: null, stage1Run: runId,
  });
  await db.collection('beachCodes').doc(code).set({ beachId: beach, stage1Run: runId });

  const row = await store.beaches.byCode({ now }, { code: 's1 test' });
  out.byCode = { found: row?.id === beach, code: row?.code ?? null };
  out.byCodeShort = await store.beaches.byCode({ now }, { code: 'short' });
  out.byCodeMissing = await store.beaches.byCode({ now }, { code: 'ZZZZZZ' });

  out.balanceBefore = await store.money.balance({ now }, { userId: user });
  const c = { now, requestId: `${runId}-req-1` };
  out.creditDelta = await store.money.credit(c, { userId: user, cents: 500, kind: 'pack', ref: 'stage1' });
  out.balanceAfter = await store.money.balance({ now }, { userId: user });
  out.replayDelta = await store.money.credit(c, { userId: user, cents: 500, kind: 'pack', ref: 'stage1' });
  out.balanceAfterReplay = await store.money.balance({ now }, { userId: user });
  const ledger = await db.collection('users').doc(user).collection('creditLedger').get();
  out.ledgerEntries = ledger.size;
  try {
    await store.money.credit(c, { userId: user, cents: 600, kind: 'pack', ref: 'stage1' });
    out.payloadMismatch = 'NOT REJECTED (bug)';
  } catch (e) {
    out.payloadMismatch = `rejected: ${e.kind ?? e.message}`;
  }
  const ghost = `${runId}-ghost`;
  out.missingBalance = await store.money.balance({ now }, { userId: ghost });
  out.missingCredit = await store.money.credit(
    { now, requestId: `${runId}-ghost-req` },
    { userId: ghost, cents: 500, kind: 'pack', ref: 'ghost' },
  );
  const ghostDoc = await db.collection('users').doc(ghost).get();
  out.missingUserDocCreated = ghostDoc.exists;
  out.nonPositive = await store.money.credit({ now }, { userId: user, cents: 0, kind: 'pack', ref: 'zero' });
  return out;
}

async function latency() {
  const user = `${runId}-lat-user`;
  await seedUser(user, 0, 1_000_000);
  // Seed this section's own S1TEST beach + sentinel: --only=latency on a
  // fresh database must measure the byCode HIT path, not silently
  // depend on parity having run first and measure the miss.
  const beach = `${runId}-lat-beach`;
  await db.collection('beaches').doc(beach).set({
    name: 'Stage One', beach_name: 'Latency', owner_id: user, code: 'S1TEST',
    created_at: String(now), location: null, updated_at: null, version: 1,
    on_shore: true, saved: true, pier: false, sections: null,
    rating_count: 0, rating_avg: null, stage1Run: runId,
  });
  await db.collection('beachCodes').doc('S1TEST').set({ beachId: beach, stage1Run: runId });
  const probe = await store.beaches.byCode({ now }, { code: 'S1TEST' });
  if (probe?.id !== beach) {
    throw new Error(`latency: S1TEST byCode probe expected beach ${beach}, got ${probe?.id ?? 'null'} — refusing to time the miss path`);
  }
  const N = 200;
  const time = async (fn) => {
    const t0 = performance.now();
    await fn();
    return performance.now() - t0;
  };
  for (let i = 0; i < 20; i++) { // warm every path (first-call outliers are seconds)
    await store.money.balance({ now }, { userId: user });
    await store.beaches.byCode({ now }, { code: 'S1TEST' });
  }
  const byCode = [], balance = [], credit = [];
  for (let i = 0; i < N; i++) byCode.push(await time(() => store.beaches.byCode({ now }, { code: 'S1TEST' })));
  for (let i = 0; i < N; i++) balance.push(await time(() => store.money.balance({ now }, { userId: user })));
  for (let i = 0; i < N; i++) {
    credit.push(await time(() =>
      store.money.credit({ now: Date.now(), requestId: `${runId}-lat-${i}` },
        { userId: user, cents: 1, kind: 'pack', ref: 'latency' })));
  }
  const out = { firestore: { byCode: stats(byCode), balance: stats(balance), credit: stats(credit) } };

  // PGlite lower bound: same exemplars, in-process, no network.
  try {
    const { createPgliteDb } = await import('../build/db.js');
    const { migrate } = await import('../build/migrations.js');
    const { createPgStore } = await import('../build/store/pg.js');
    const pgdb = await createPgliteDb();
    await migrate(pgdb);
    const uid = randomUUID();
    await pgdb.query(
      'INSERT INTO users (id, provider, provider_sub, name, neighbor_code, created_at, credit_cents) VALUES ($1,$2,$3,$4,$5,$6,$7)',
      [uid, 'dev', uid, 'Stage One', 'S1PG01', now, 1_000_000],
    );
    await pgdb.query(
      "INSERT INTO beach (id, owner_id, code, name, home, created_at) VALUES ($1,$2,'S1TEST','Proof',true,$3)",
      [randomUUID(), uid, now],
    );
    const pg = createPgStore(pgdb);
    const pByCode = [], pBalance = [], pCredit = [];
    for (let i = 0; i < N; i++) pByCode.push(await time(() => pg.beaches.byCode({ now }, { code: 'S1TEST' })));
    for (let i = 0; i < N; i++) pBalance.push(await time(() => pg.money.balance({ now }, { userId: uid })));
    for (let i = 0; i < N; i++) {
      pCredit.push(await time(() => pg.money.credit({ now }, { userId: uid, cents: 1, kind: 'pack', ref: 'latency' })));
    }
    out.pgliteLocalLowerBound = { byCode: stats(pByCode), balance: stats(pBalance), credit: stats(pCredit) };
    await pgdb.close();
  } catch (e) {
    out.pgliteLocalLowerBound = `unavailable: ${e.message}`;
  }
  out.note = 'Firestore numbers include WAN RTT from this host to us-central1; PGlite is in-process. Plan prod baseline: Cloud SQL ~4 ms p50 same-region.';
  return out;
}

async function bulkSet(docs) {
  const writer = db.bulkWriter();
  for (const d of docs) writer.set(db.doc(d.path), d.data);
  await writer.close();
}

async function worst() {
  const out = {};
  const user = `${runId}-worst-user`;
  await seedUser(user, 0, 0);
  const userRef = db.collection('users').doc(user);

  const attempt = async (label, build) => {
    const { reads, writes } = build();
    const t0 = performance.now();
    let result;
    try {
      await db.runTransaction(async (tx) => {
        if (reads.length) await tx.getAll(...reads.map((p) => db.doc(p)));
        for (const w of writes) tx.set(db.doc(w.path), w.data);
      });
      result = { committed: true };
    } catch (e) {
      result = { committed: false, error: `${e.code ?? ''} ${e.message}`.slice(0, 300) };
    }
    return {
      ...result,
      durationMs: +(performance.now() - t0).toFixed(1),
      readDocs: reads.length,
      writeDocs: writes.length,
      approxWriteBytes: bytesOf(writes),
      approxIndexEntries: indexEntriesOf(writes),
      within500WriteBudget: writes.length <= 500,
      within10MiB: bytesOf(writes) <= 10 * 1024 * 1024,
    };
  };

  // Trade-in per-unit: 20 lines x 50 one-unit lots.
  const lots = [], lotPaths = [];
  for (let line = 0; line < 20; line++) {
    for (let unit = 0; unit < 50; unit++) {
      const path = `users/${user}/inventory/lot-${line}-${unit}`;
      lotPaths.push(path);
      lots.push({ path, data: { item: `item-${line}`, quantity: 1, unitCents: 30, purchaseId: `${runId}-p${line}`, royaltyRef: `sub-${line}`, source: 'shop', acquiredAt: now, stage1Run: runId } });
    }
  }
  await bulkSet(lots);
  out.tradeInPerUnit = await attempt('tradeInPerUnit', () => ({
    reads: [...lotPaths, userRef.path],
    writes: [
      ...lots.map((l) => ({ path: l.path, data: { ...l.data, quantity: 0 } })),
      ...lots.map((l, i) => ({
        path: `tradeIns/${runId}-ti-${i}`,
        data: { userId: user, item: l.data.item, quantity: 1, creditedCents: 30, purchaseId: l.data.purchaseId, createdAt: now, stage1Run: runId },
      })),
      { path: userRef.path, data: { creditCents: 30_000, debtCents: 0, stage1Run: runId } },
      { path: `users/${user}/creditLedger/${runId}-ti`, data: { kind: 'trade_in', amountCents: 30_000, ref: runId, createdAt: now } },
    ],
  }));

  // Trade-in compact lots: 20 lots of quantity 50, 20 records.
  const compactLots = Array.from({ length: 20 }, (_, line) => ({
    path: `users/${user}/inventory/compact-${line}`,
    data: { item: `item-${line}`, quantity: 50, unitCents: 30, purchaseId: `${runId}-p${line}`, royaltyRef: `sub-${line}`, source: 'shop', acquiredAt: now, stage1Run: runId },
  }));
  await bulkSet(compactLots);
  out.tradeInCompactLots = await attempt('tradeInCompactLots', () => ({
    reads: [...compactLots.map((l) => l.path), userRef.path],
    writes: [
      ...compactLots.map((l) => ({ path: l.path, data: { ...l.data, quantity: 0 } })),
      ...compactLots.map((l, i) => ({
        path: `tradeIns/${runId}-tic-${i}`,
        data: { userId: user, item: l.data.item, quantity: 50, creditedCents: 1500, purchaseId: l.data.purchaseId, createdAt: now, stage1Run: runId },
      })),
      { path: userRef.path, data: { creditCents: 60_000, debtCents: 0, stage1Run: runId } },
      { path: `users/${user}/creditLedger/${runId}-tic`, data: { kind: 'trade_in', amountCents: 30_000, ref: runId, createdAt: now } },
    ],
  }));

  // Credit-shop per-unit royalties: 400 units, 400 royalties, 400 lots.
  const royalty = (i, units) => ({
    path: `creatorRoyalties/${runId}-roy-${i}`,
    data: { creatorUserId: `${runId}-creator-${i % 20}`, submissionId: `sub-${i % 20}`, purchaseRef: `${runId}-order`, units, amountCents: 9 * units, createdAt: now, stage1Run: runId },
  });
  out.creditShopPerUnit = await attempt('creditShopPerUnit', () => ({
    reads: [userRef.path],
    writes: [
      ...Array.from({ length: 400 }, (_, i) => royalty(i, 1)),
      ...Array.from({ length: 400 }, (_, i) => ({
        path: `users/${user}/inventory/shop-${i}`,
        data: { item: `item-${i % 20}`, quantity: 1, unitCents: 30, purchaseId: `${runId}-order`, royaltyRef: `sub-${i % 20}`, source: 'credit', acquiredAt: now, stage1Run: runId },
      })),
      { path: userRef.path, data: { creditCents: 48_000, debtCents: 0, stage1Run: runId } },
      { path: `users/${user}/creditLedger/${runId}-shop`, data: { kind: 'credit_shop', amountCents: -12_000, ref: runId, createdAt: now } },
    ],
  }));

  // Credit-shop aggregated: 20 creators/submissions, 20 lots.
  out.creditShopAggregated = await attempt('creditShopAggregated', () => ({
    reads: [userRef.path],
    writes: [
      ...Array.from({ length: 20 }, (_, i) => ({
        path: `creatorRoyalties/${runId}-roya-${i}`,
        data: { creatorUserId: `${runId}-creator-${i}`, submissionId: `sub-${i}`, purchaseRef: `${runId}-order`, units: 20, amountCents: 180, createdAt: now, stage1Run: runId },
      })),
      ...Array.from({ length: 20 }, (_, i) => ({
        path: `users/${user}/inventory/shopa-${i}`,
        data: { item: `item-${i}`, quantity: 20, unitCents: 30, purchaseId: `${runId}-order`, royaltyRef: `sub-${i}`, source: 'credit', acquiredAt: now, stage1Run: runId },
      })),
      { path: userRef.path, data: { creditCents: 36_000, debtCents: 0, stage1Run: runId } },
      { path: `users/${user}/creditLedger/${runId}-shopa`, data: { kind: 'credit_shop', amountCents: -12_000, ref: runId, createdAt: now } },
    ],
  }));
  return out;
}

async function contention() {
  const out = {};
  const N = 50;
  // Same-user credits through the real exemplar; final balance is the
  // correctness check. Attempts counted on a raw replica of the shape
  // because the store API deliberately does not expose retry counts.
  const user = `${runId}-hot-user`;
  await seedUser(user, 0, 0);
  let t0 = performance.now();
  const settled = await Promise.allSettled(
    Array.from({ length: N }, (_, i) =>
      store.money.credit({ now: Date.now(), requestId: `${runId}-hot-${i}` },
        { userId: user, cents: 10, kind: 'pack', ref: 'contention' })),
  );
  const failedIdx = settled.flatMap((r, i) => (r.status === 'rejected' ? [i] : []));
  const concurrentMs = performance.now() - t0;
  // Retry the aborted ones with the same requestIds (receipt makes this
  // safe); final balance must be exactly N*10 either way.
  for (const i of failedIdx) {
    await store.money.credit({ now: Date.now(), requestId: `${runId}-hot-${i}` },
      { userId: user, cents: 10, kind: 'pack', ref: 'contention' });
  }
  out.sameUserCredits = {
    n: N,
    concurrentDurationMs: +concurrentMs.toFixed(1),
    abortedFirstPass: failedIdx.length,
    abortKinds: [...new Set(settled.flatMap((r) => (r.status === 'rejected' ? [r.reason.kind ?? r.reason.code ?? 'error'] : [])))],
    finalBalance: await store.money.balance({ now }, { userId: user }),
  };

  const counterRef = db.collection('stage1Counters').doc(`${runId}-hot`);
  await counterRef.set({ value: 0, stage1Run: runId });
  let attempts = 0;
  t0 = performance.now();
  const counterSettled = await Promise.allSettled(
    Array.from({ length: N }, () =>
      db.runTransaction(async (tx) => {
        attempts++;
        const doc = await tx.get(counterRef);
        tx.update(counterRef, { value: (doc.data()?.value ?? 0) + 1 });
      })),
  );
  const counterAborted = counterSettled.filter((r) => r.status === 'rejected').length;
  const final = await counterRef.get();
  out.hotCounter = {
    n: N,
    durationMs: +(performance.now() - t0).toFixed(1),
    callbackAttempts: attempts,
    abortedTransactions: counterAborted,
    retries: attempts - N,
    finalValue: final.data()?.value,
  };
  return out;
}

async function index() {
  // tradeIns(userId, createdAt desc) — plan Appendix C. Before the
  // composite index exists this must fail FAILED_PRECONDITION on real
  // Firestore (the emulator does not enforce composite indexes).
  const q = db.collection('tradeIns')
    .where('userId', '!=', '')
    .orderBy('userId')
    .orderBy('createdAt', 'desc')
    .limit(5);
  const t0 = performance.now();
  try {
    const snap = await q.get();
    return { queryOk: true, docs: snap.size, durationMs: +(performance.now() - t0).toFixed(1) };
  } catch (e) {
    return { queryOk: false, error: `${e.code ?? ''} ${e.message}`.slice(0, 400) };
  }
}

for (const [name, fn] of Object.entries({ parity, latency, worst, contention, index })) {
  if (!only.includes(name)) continue;
  log(`section ${name} ...`);
  try {
    report.sections[name] = await fn();
  } catch (e) {
    report.sections[name] = { fatal: `${e.code ?? ''} ${e.message}`.slice(0, 500) };
  }
  log(`section ${name} done`);
}
console.log(JSON.stringify(report, null, 2));
await db.terminate();
