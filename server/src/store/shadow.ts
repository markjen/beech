// Shadow command stream (Firestore migration plan §7.1, ShadowReplay
// TLA model, tracking issue #330). DARK by default: SHADOW_STREAM
// defaults off and the serving path records nothing until it is
// explicitly enabled. The bounded first participating set (gift /
// trade-in / credit-shop buy / star / visit) is wired through
// withShadowCommand at its app.ts call sites; every other writer is
// a tracked gap (shadowCoverage.ts) and is NOT fenced by the snapshot
// boundary, so enablement remains gated. No production enablement.
//
// Why a transactional counter, not a sequence: sequence values are
// allocated before commit, so tx A can reserve 41 and stall while B
// commits 42; a snapshot watermark of 42 then permanently skips A.
// Instead every participating command locks the singleton counter row
// FIRST (first lock in the global order, plan §3.1) and holds it to
// commit, so sequence assignment order == commit order and an aborted
// command consumes no sequence (the increment rolls back with it).
// The cost is serializing participating mutations; volume is tiny
// (~300-600 tuple writes/day measured Stage 0) and the contention is
// to be measured before any enablement (plan §7.1).
//
// Snapshot boundary: establishSnapshotBoundary takes the counter lock,
// which drains every in-flight participating command (they hold it to
// commit), then records boundary_seq = last_seq and pauses writers.
// While paused, participating commands fail retryably instead of
// writing past the boundary. Backfill seeds the shadow from the frozen
// snapshot; replay applies only seq > boundary, in order. Writers that
// do not participate are NOT fenced — enablement requires every writer
// on the stream first, which is why this ships dark.
//
// Journal rows record command name + version, canonical (redacted)
// inputs, and digests of result / effects / post-state, all inside the
// primary transaction: a committed mutation always has its journal row
// and vice versa. Secrets are redacted before journaling (Apple refresh
// tokens et al., plan §7.1) — the redacted shadow is validation only
// and can never be promoted to authoritative (plan §9).
//
// Applier: target mutation + receipt + progress commit in ONE target
// transaction. Replay stops at a missing or failed predecessor — never
// skips ahead. A worker that dies after the target commit re-feeds the
// same seq on restart and finds its receipt: already-applied, effect
// exactly once. Result/post-state digest mismatch is divergence: the
// transaction rolls back and replay stops (failed predecessor).
//
// Compare: read-shadow results compare only at matching stream
// versions; stale / skipped / incomparable are counted separately,
// never silently dropped or counted as matches (plan §7.1).

import { createHash } from 'node:crypto';
import type { Db } from '../db.js';
import type { CommandContext } from './types.js';

/** SHADOW_STREAM kill switch: unset/0/off = dark (default). */
export function parseShadowStream(env: NodeJS.ProcessEnv): boolean {
  const raw = env.SHADOW_STREAM?.trim().toLowerCase();
  if (!raw || raw === '0' || raw === 'off' || raw === 'false') return false;
  if (raw === '1' || raw === 'on' || raw === 'true') return true;
  throw new Error(`SHADOW_STREAM must be 0/1 (or off/on), got ${JSON.stringify(env.SHADOW_STREAM)}`);
}

export class ShadowPausedError extends Error {
  readonly retryable = true;
  constructor() {
    super('shadow stream writer pause in effect (snapshot boundary); retry after resume');
    this.name = 'ShadowPausedError';
  }
}

// --- Canonicalization + digests (plan §7.3) ---------------------------

// Secret-named fields are redacted before journaling — the journal is
// replayed to the shadow target, so anything bearer-like must not land
// in it. Deliberate exceptions, needed for replay and not secret:
// *Hash fields (tokenHash/codeHash/sessionHash — already hashed at the
// command boundary) and a bare `code` (beach/neighbor/promo identifier;
// secret codes reach commands as codeHash, and raw qualified forms —
// linkCode, verificationCode, giftCardCode, otp — are redacted).
const SECRET_KEY = new RegExp([
  'token(?!_?hash)', // deviceToken/sessionToken/refreshToken/bare token
  'password', 'secret', 'private_?key', 'api_?key', 'authorization',
  'cookie', 'credential', 'bearer',
  '(link|verification|auth|gift_?card|redeem|one_?time)_?code',
  '(^|[^a-z])otp([^a-z]|$)', 'otp_?code',
  'endpoint', 'p256dh', '(^|_)auth(_|$)', 'auth$', // web-push subscription secrets
].join('|'), 'i');

/** Canonical form for journaling/digests: sorted keys, bigint -> number
    when safe else string, Buffer/Uint8Array -> {len, sha256}, Date/Map/
    Set/non-finite numbers -> tagged forms (never collapsed to {}/null,
    which would collide distinct values), undefined object fields
    dropped, secret-named fields redacted. Functions/symbols and invalid
    Dates throw: they have no faithful canonical form, and silently
    digesting them as absent would mask divergence. */
export function canonicalize(value: unknown): unknown {
  if (value === null || value === undefined) return null;
  if (typeof value === 'bigint') {
    return value <= BigInt(Number.MAX_SAFE_INTEGER) && value >= BigInt(Number.MIN_SAFE_INTEGER)
      ? Number(value)
      : value.toString();
  }
  if (typeof value === 'number' && !Number.isFinite(value)) {
    return { $number: String(value) }; // NaN / Infinity / -Infinity
  }
  if (typeof value === 'function' || typeof value === 'symbol') {
    throw new TypeError(`shadow canonicalize: ${typeof value} has no canonical form`);
  }
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) {
      throw new TypeError('shadow canonicalize: invalid Date has no canonical form');
    }
    return { $date: value.toISOString() };
  }
  if (value instanceof Uint8Array) {
    return { len: value.length, sha256: createHash('sha256').update(value).digest('hex') };
  }
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value instanceof Map) {
    const entries = [...value.entries()].map(
      ([k, v]) => [canonicalize(k), canonicalize(v)] as const,
    );
    entries.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
    return { $map: entries };
  }
  if (value instanceof Set) {
    const items = [...value.values()].map(canonicalize);
    items.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
    return { $set: items };
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const v = (value as Record<string, unknown>)[key];
      if (v === undefined) continue;
      out[key] = SECRET_KEY.test(key) ? '[redacted]' : canonicalize(v);
    }
    return out;
  }
  return value;
}

export function shadowDigest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(canonicalize(value))).digest('hex');
}

// --- Journal (Postgres source side) -----------------------------------

export interface ShadowCommandMeta {
  /** e.g. 'economy.giftItem' */
  command: string;
  /** command schema version; bump when args/result shape changes */
  version?: number;
  ctx: CommandContext;
  args: unknown;
}

export interface ShadowJournalRow {
  seq: number;
  command: string;
  version: number;
  ctx: { now: number; requestId?: string; actorId?: string };
  args: unknown;
  resultDigest: string;
  effectDigest: string;
  postStateDigest: string | null;
  createdAt: number;
}

export interface ShadowStreamState {
  lastSeq: number;
  boundarySeq: number | null;
  paused: boolean;
}

interface CounterRow {
  last_seq: string;
  boundary_seq: string | null;
  paused: boolean;
}

async function lockCounter(tx: Db): Promise<CounterRow> {
  // Self-heal the singleton (migration 62 seeds it; test truncation and
  // a restored-without-seed database must not wedge the stream). Seed
  // last_seq from the journal, not 0: if journal rows survive the
  // counter, restarting at 0 would reuse seq 1 and wedge every command
  // on the journal primary key.
  await tx.query(
    `INSERT INTO shadow_stream (id, last_seq)
     SELECT 1, COALESCE(MAX(seq), 0) FROM shadow_commands
     ON CONFLICT DO NOTHING`,
    [],
    'shadow.ensureCounter',
  );
  const rows = await tx.query<CounterRow>(
    'SELECT last_seq, boundary_seq, paused FROM shadow_stream WHERE id = 1 FOR UPDATE',
    [],
    'shadow.lockCounter',
  );
  if (!rows[0]) throw new Error('shadow_stream counter row missing (migration 62 not applied?)');
  return rows[0];
}

export async function shadowStreamState(db: Db): Promise<ShadowStreamState> {
  const rows = await db.query<CounterRow>(
    'SELECT last_seq, boundary_seq, paused FROM shadow_stream WHERE id = 1',
    [],
    'shadow.state',
  );
  const r = rows[0];
  return {
    lastSeq: Number(r?.last_seq ?? 0),
    boundarySeq: r?.boundary_seq == null ? null : Number(r.boundary_seq),
    paused: Boolean(r?.paused),
  };
}

/**
 * Run one participating command on the stream. Dark (enabled=false):
 * plain transaction, no counter lock, no journal — atomicity-identical
 * to today (the command's own transaction joins it; call sites that
 * previously ran unwrapped pay one extra BEGIN/COMMIT round trip).
 * Enabled: counter locked first (drain/pause fence), command
 * runs, seq assigned + journal row inserted in the same transaction.
 * `fn` receives the tx-bound Db; build the PG store over it as usual.
 * Result/effects/postState extractors default to identity/[]/none.
 *
 * PRECONDITION (enabled): call at the OUTERMOST transaction level, on
 * a Db that is not already transaction-bound and holds no locks yet.
 * Nested withTransaction joins the ambient transaction, so calling
 * this inside one would take the counter lock after whatever locks the
 * outer transaction already holds — breaking the counter-first global
 * lock order (a participating command holding the counter and waiting
 * on a user row vs. this caller holding the user row and waiting on
 * the counter is a deadlock cycle) and letting the outer transaction
 * commit work the journal seq does not cover. Inside `fn`, nested
 * withTransaction joining this transaction is fine: the counter lock
 * is already first. establishSnapshotBoundary/resumeShadowWriters
 * carry the same outermost precondition.
 */
export async function withShadowCommand<T>(
  db: Db,
  enabled: boolean,
  meta: ShadowCommandMeta,
  fn: (tx: Db) => Promise<T>,
  extract: {
    /** Journaled args when they are only fully determined inside the
        transaction (credit-shop buy: priced grant + royalty refs are
        minted under the offer locks); defaults to meta.args. The
        extractor receives the command value, so return the replayable
        args alongside the result. */
    argsOf?: (t: T) => unknown;
    resultOf?: (t: T) => unknown;
    effectsOf?: (t: T) => unknown;
    postStateOf?: (t: T) => unknown;
  } = {},
): Promise<{ value: T; seq: number | null }> {
  if (!enabled) return { value: await db.withTransaction(fn), seq: null };
  return db.withTransaction(async (tx) => {
    const counter = await lockCounter(tx);
    if (counter.paused) throw new ShadowPausedError();
    const value = await fn(tx);
    const seq = Number(counter.last_seq) + 1;
    await tx.query('UPDATE shadow_stream SET last_seq = $1 WHERE id = 1', [seq], 'shadow.assignSeq');
    await tx.query(
      `INSERT INTO shadow_commands
         (seq, command, version, ctx, args, result_digest, effect_digest, post_state_digest, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [
        seq,
        meta.command,
        meta.version ?? 1,
        JSON.stringify(canonicalize({
          now: meta.ctx.now,
          requestId: meta.ctx.requestId,
          actorId: meta.ctx.actorId,
        })),
        JSON.stringify(canonicalize(extract.argsOf ? extract.argsOf(value) : meta.args)),
        shadowDigest(extract.resultOf ? extract.resultOf(value) : value),
        shadowDigest(extract.effectsOf ? extract.effectsOf(value) : []),
        extract.postStateOf ? shadowDigest(extract.postStateOf(value)) : null,
        meta.ctx.now,
      ],
      'shadow.journal',
    );
    return { value, seq };
  });
}

/**
 * Snapshot boundary (plan §7.1): acquiring the counter lock drains all
 * in-flight participating commands; then pause writers and record the
 * boundary. Take the backfill snapshot while writers are paused,
 * before resume — a snapshot taken after resume can already contain
 * seq > boundary effects, and replaying them would double-apply.
 * Seed the target progress at boundarySeq, resume, replay
 * seq > boundary.
 */
export async function establishSnapshotBoundary(db: Db): Promise<number> {
  return db.withTransaction(async (tx) => {
    const counter = await lockCounter(tx);
    const boundary = Number(counter.last_seq);
    await tx.query(
      'UPDATE shadow_stream SET boundary_seq = $1, paused = true WHERE id = 1',
      [boundary],
      'shadow.boundary',
    );
    return boundary;
  });
}

export async function resumeShadowWriters(db: Db): Promise<void> {
  await db.withTransaction(async (tx) => {
    await lockCounter(tx);
    await tx.query('UPDATE shadow_stream SET paused = false WHERE id = 1', [], 'shadow.resume');
  });
}

export async function readShadowCommands(
  db: Db,
  afterSeq: number,
  limit = 100,
): Promise<ShadowJournalRow[]> {
  const rows = await db.query<{
    seq: string; command: string; version: number;
    ctx: ShadowJournalRow['ctx']; args: unknown;
    result_digest: string; effect_digest: string;
    post_state_digest: string | null; created_at: string;
  }>(
    `SELECT seq, command, version, ctx, args, result_digest, effect_digest,
            post_state_digest, created_at
       FROM shadow_commands WHERE seq > $1 ORDER BY seq ASC LIMIT $2`,
    [afterSeq, limit],
    'shadow.read',
  );
  return rows.map((r) => ({
    seq: Number(r.seq),
    command: r.command,
    version: r.version,
    ctx: r.ctx,
    args: r.args,
    resultDigest: r.result_digest,
    effectDigest: r.effect_digest,
    postStateDigest: r.post_state_digest,
    createdAt: Number(r.created_at),
  }));
}

// --- Applier (Firestore target side) ----------------------------------

/** One target transaction: receipt/progress access plus command
    dispatch, all atomic. The Firestore adapter below binds dispatch to
    a store over the ambient transaction; tests bind fakes. */
export interface ShadowApplyTx {
  /** applied-through seq recorded in the target (progress doc) */
  progress(): Promise<number>;
  hasReceipt(seq: number): Promise<boolean>;
  /** dispatch the journaled command; return result (+ post-state probe) */
  dispatch(row: ShadowJournalRow): Promise<{ result: unknown; effects?: unknown; postState?: unknown }>;
  /** write receipt + advance progress, same transaction as dispatch */
  commitReceipt(seq: number, receipt: Record<string, unknown>): Promise<void>;
}

export interface ShadowTarget {
  transact<T>(fn: (tx: ShadowApplyTx) => Promise<T>): Promise<T>;
  progress(): Promise<number>;
}

export interface ShadowCounters {
  applied: number;
  alreadyApplied: number;
  divergences: number;
  missingPredecessor: number;
  failed: number;
  /** read-compare accounting (plan §7.1) */
  compared: number;
  matched: number;
  stale: number;
  skipped: number;
  incomparable: number;
}

export function newShadowCounters(): ShadowCounters {
  return {
    applied: 0, alreadyApplied: 0, divergences: 0, missingPredecessor: 0,
    failed: 0, compared: 0, matched: 0, stale: 0, skipped: 0, incomparable: 0,
  };
}

export class ShadowDivergenceError extends Error {
  constructor(readonly seq: number, readonly fields: string[]) {
    super(`shadow divergence at seq ${seq}: ${fields.join(', ')}`);
    this.name = 'ShadowDivergenceError';
  }
}

export type ShadowApplyOutcome =
  | { status: 'applied'; seq: number }
  | { status: 'already-applied'; seq: number }
  | { status: 'missing-predecessor'; seq: number; expected: number }
  | { status: 'divergence'; seq: number; fields: string[] }
  | { status: 'failed'; seq: number; error: string };

/**
 * Apply journal rows in stream order. Stops at the first missing or
 * failed predecessor — never skips ahead. Rows at/below target progress
 * with a receipt are already-applied (worker-death-after-commit
 * restart); a row at/below progress WITHOUT a receipt is divergence
 * (progress advanced past a command that never applied).
 */
export async function applyShadowCommands(
  target: ShadowTarget,
  rows: readonly ShadowJournalRow[],
  counters: ShadowCounters,
): Promise<ShadowApplyOutcome[]> {
  const outcomes: ShadowApplyOutcome[] = [];
  for (const row of [...rows].sort((a, b) => a.seq - b.seq)) {
    let outcome: ShadowApplyOutcome;
    try {
      // Counters increment from the settled outcome below, never inside
      // the transaction callback: Firestore may retry the callback, and
      // a commit failure after the callback returns must not count an
      // application that never landed.
      outcome = await target.transact(async (tx) => {
        const progress = await tx.progress();
        if (row.seq <= progress) {
          if (await tx.hasReceipt(row.seq)) {
            return { status: 'already-applied', seq: row.seq } as const;
          }
          throw new ShadowDivergenceError(row.seq, ['receipt-missing-below-progress']);
        }
        if (row.seq !== progress + 1) {
          return { status: 'missing-predecessor', seq: row.seq, expected: progress + 1 } as const;
        }
        if (await tx.hasReceipt(row.seq)) {
          // Receipt present but progress behind (manual edit, seed
          // regression): the mutation already landed, so dispatching
          // again would double-apply. Advance progress past it.
          await tx.commitReceipt(row.seq, {
            command: row.command,
            version: row.version,
            resultDigest: row.resultDigest,
            appliedAt: row.ctx.now,
            recovered: true,
          });
          return { status: 'already-applied', seq: row.seq } as const;
        }
        const { result, effects, postState } = await tx.dispatch(row);
        const fields: string[] = [];
        if (shadowDigest(result) !== row.resultDigest) fields.push('result');
        if (shadowDigest(effects ?? []) !== row.effectDigest) fields.push('effects');
        if (row.postStateDigest !== null && shadowDigest(postState) !== row.postStateDigest) {
          fields.push('postState');
        }
        if (fields.length) {
          // Throw: mutation + receipt roll back together, replay stops.
          throw new ShadowDivergenceError(row.seq, fields);
        }
        await tx.commitReceipt(row.seq, {
          command: row.command,
          version: row.version,
          resultDigest: row.resultDigest,
          appliedAt: row.ctx.now,
        });
        return { status: 'applied', seq: row.seq } as const;
      });
    } catch (e) {
      if (e instanceof ShadowDivergenceError) {
        counters.divergences++;
        outcomes.push({ status: 'divergence', seq: row.seq, fields: e.fields });
      } else {
        counters.failed++;
        outcomes.push({
          status: 'failed',
          seq: row.seq,
          error: e instanceof Error ? e.message : String(e),
        });
      }
      break; // failed predecessor: never skip ahead
    }
    if (outcome.status === 'applied') counters.applied++;
    else if (outcome.status === 'already-applied') counters.alreadyApplied++;
    else if (outcome.status === 'missing-predecessor') counters.missingPredecessor++;
    outcomes.push(outcome);
    if (outcome.status === 'missing-predecessor') break;
  }
  return outcomes;
}

/**
 * Seed target progress at a snapshot boundary (backfill complete).
 * Monotonic: seeding below the target's current progress is refused —
 * it would regress a live target and re-apply (or, past receipts, skip)
 * commands. Seeding the same seq is an idempotent no-op (restart
 * after seeding). The Firestore adapter re-checks inside its seed
 * transaction, so the guard holds against a concurrent applier too.
 */
export async function seedShadowProgress(
  target: ShadowTarget & { seedProgress(seq: number): Promise<void> },
  boundarySeq: number,
): Promise<void> {
  const current = await target.progress();
  if (boundarySeq < current) {
    throw new Error(
      `shadow seedProgress ${boundarySeq} regresses target progress ${current}; refusing`,
    );
  }
  await target.seedProgress(boundarySeq);
}

// --- Version-matched read compare (plan §7.1/§7.2) -------------------

export type ShadowCompareOutcome = 'matched' | 'divergence' | 'stale' | 'skipped' | 'incomparable';

/**
 * Compare a read-shadow result only when source and target are at the
 * same stream version. Target behind = stale; versions unknown =
 * incomparable; sampled out = skipped. Each counted separately.
 */
export function compareShadowRead(
  counters: ShadowCounters,
  a: {
    sourceSeq: number | null;
    targetSeq: number | null;
    source: unknown;
    target: unknown;
    sampled?: boolean;
  },
): ShadowCompareOutcome {
  if (a.sampled === false) {
    counters.skipped++;
    return 'skipped';
  }
  if (a.sourceSeq === null || a.targetSeq === null) {
    counters.incomparable++;
    return 'incomparable';
  }
  if (a.targetSeq < a.sourceSeq) {
    counters.stale++;
    return 'stale';
  }
  if (a.targetSeq > a.sourceSeq) {
    counters.incomparable++;
    return 'incomparable';
  }
  counters.compared++;
  if (shadowDigest(a.source) === shadowDigest(a.target)) {
    counters.matched++;
    return 'matched';
  }
  counters.divergences++;
  return 'divergence';
}

// --- Firestore target adapter -----------------------------------------

type FirestoreLike = {
  collection(name: string): { doc(id: string): unknown };
  runTransaction<T>(fn: (tx: never) => Promise<T>): Promise<T>;
};

/**
 * Bind the applier to a Firestore database (real or fake): receipt at
 * shadowReceipts/{paddedSeq}, progress at shadowMeta/stream, dispatch
 * receives the ambient transaction so the command's own store joins it
 * (createFirestoreStore(db, tx)) — mutation + receipt + progress are
 * one commit. Reads (progress, receipt) happen before dispatch writes,
 * satisfying reads-before-writes.
 */
export function createFirestoreShadowTarget(
  firestore: FirestoreLike,
  dispatch: (
    tx: never,
    row: ShadowJournalRow,
  ) => Promise<{ result: unknown; effects?: unknown; postState?: unknown }>,
): ShadowTarget & { seedProgress(seq: number): Promise<void> } {
  const progressRef = () => firestore.collection('shadowMeta').doc('stream') as {
    get(): Promise<{ exists: boolean; data(): Record<string, unknown> | undefined }>;
    set(data: Record<string, unknown>): Promise<unknown>;
  };
  const receiptRef = (seq: number) =>
    firestore.collection('shadowReceipts').doc(String(seq).padStart(12, '0')) as {
      get(): Promise<{ exists: boolean }>;
    };
  return {
    async progress() {
      const snap = await progressRef().get();
      return Number(snap.data()?.appliedSeq ?? 0);
    },
    async seedProgress(seq: number) {
      // Monotonic guard inside the transaction (read before write), so
      // a seed racing a live applier cannot regress or skip progress.
      await firestore.runTransaction(async (ftx: never) => {
        const tx = ftx as unknown as {
          get(ref: unknown): Promise<{ exists: boolean; data(): Record<string, unknown> | undefined }>;
          set(ref: unknown, data: Record<string, unknown>): void;
        };
        const current = Number((await tx.get(progressRef())).data()?.appliedSeq ?? 0);
        if (seq < current) {
          throw new Error(
            `shadow seedProgress ${seq} regresses target progress ${current}; refusing`,
          );
        }
        tx.set(progressRef(), { appliedSeq: seq });
      });
    },
    transact<T>(fn: (tx: ShadowApplyTx) => Promise<T>): Promise<T> {
      return firestore.runTransaction(async (ftx: never) => {
        const tx = ftx as unknown as {
          get(ref: unknown): Promise<{ exists: boolean; data(): Record<string, unknown> | undefined }>;
          set(ref: unknown, data: Record<string, unknown>): void;
        };
        // Read phase first: progress + (lazily) receipt, before any
        // dispatch write. Receipt seq is known only inside fn, so cache
        // the progress read and read the receipt on demand — still
        // before dispatch, which is the only writer before commitReceipt.
        const progressSnap = await tx.get(progressRef());
        const progress = Number(progressSnap.data()?.appliedSeq ?? 0);
        return fn({
          progress: async () => progress,
          hasReceipt: async (seq) => (await tx.get(receiptRef(seq))).exists,
          dispatch: (row) => dispatch(ftx, row),
          commitReceipt: async (seq, receipt) => {
            tx.set(receiptRef(seq), receipt);
            tx.set(progressRef(), { appliedSeq: seq });
          },
        });
      });
    },
  };
}
