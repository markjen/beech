// Migration target (plan §8.1, #330): the write path talks to this narrow
// interface, never to Firestore directly, so rehearsals run against an
// in-memory fake in CI and the staging CLI runs the identical code against
// a real named database through BulkWriter (parallel, ramp-aware, per-doc
// retry — the plan's chosen primitive).
//
// Prod safety is structural, not a flag someone can forget: the only
// projects a write/verify target may name are on STAGING_PROJECT_ALLOWLIST,
// beech-prod is refused by name even if the allowlist is edited, and the
// database must be an explicitly named rehearsal database — never
// '(default)', so a copy can never land in a project's primary database
// by omission. Removing these guards is part of the Stage 5 / D15 cutover
// decision, not a migrator change.
import type { Firestore } from '@google-cloud/firestore';
import { targetSubcollections } from './registry.js';

export type DocData = Record<string, unknown>;

export interface PlannedDoc {
  path: string;
  data: DocData;
}

export interface MigrationTarget {
  /**
   * Atomically claim the run-fencing meta doc: succeeds iff force, or no
   * meta exists, or the existing meta is not `running` under a different
   * fencingTokenHash. One transaction / synchronous check-and-set — two
   * concurrent claims can never both win (the get-then-set race the
   * review flagged). Returns whether this caller now owns the target.
   */
  tryClaimMeta(data: DocData, opts: { force: boolean }): Promise<boolean>;
  /** upsert docs (set semantics; merge=true merges top-level fields) */
  set(docs: PlannedDoc[], opts?: { merge?: boolean }): Promise<void>;
  delete(paths: string[]): Promise<void>;
  get(path: string): Promise<DocData | null>;
  /** every doc path in the target (sweep + verifier scan) */
  listPaths(): Promise<string[]>;
  /**
   * every doc, path -> data. Whole-target in memory by design: the
   * verifier reconciles the full target (rehearsal scale, ~110 MB
   * source). The copy path itself streams; scan/listPaths are the
   * bounded-by-target-size exceptions (sweep, wipe, verify).
   */
  scan(): Promise<Map<string, DocData>>;
}

export const STAGING_PROJECT_ALLOWLIST = ['beech-staging'] as const;

/**
 * Refuse anything that is not an explicitly named database in an
 * allowlisted staging project. Called before any target is constructed
 * for writing, wiping, or verifying.
 */
export function assertStagingTarget(projectId: string, databaseId: string): void {
  if (!projectId) throw new Error('refusing: --project is required (no ambient project fallback)');
  if (projectId === 'beech-prod') {
    throw new Error(
      'refusing to target beech-prod: production has no Firestore database until the Stage 5 / D15 cutover decision',
    );
  }
  if (!(STAGING_PROJECT_ALLOWLIST as readonly string[]).includes(projectId)) {
    throw new Error(
      `refusing project '${projectId}': write/verify targets are allowlisted to ${STAGING_PROJECT_ALLOWLIST.join(', ')} (plan §8.1)`,
    );
  }
  if (!databaseId) throw new Error('refusing: --database is required (named rehearsal database)');
  if (databaseId === '(default)') {
    throw new Error(
      "refusing database '(default)': rehearsals use a fresh named database so deletes stay moot (plan §8.1)",
    );
  }
}

/**
 * In-memory fake target for CI rehearsals. Records every batch so tests
 * can assert streaming (many bounded batches, never one giant write) and
 * sweep behavior. Data is stored by reference-copy of the top level, like
 * the store fake; Buffers (sand bytes) are kept as Buffers.
 */
export class MemoryMigrationTarget implements MigrationTarget {
  docs = new Map<string, DocData>();
  setBatches: number[] = [];
  deleteBatches: number[] = [];

  async tryClaimMeta(data: DocData, opts: { force: boolean }): Promise<boolean> {
    // No await between check and set: atomic within the event loop.
    const meta = this.docs.get('_migration/meta');
    if (
      !opts.force &&
      meta &&
      meta.state === 'running' &&
      meta.fencingTokenHash !== data.fencingTokenHash
    ) {
      return false;
    }
    this.docs.set('_migration/meta', { ...data });
    return true;
  }

  async set(docs: PlannedDoc[], opts?: { merge?: boolean }): Promise<void> {
    this.setBatches.push(docs.length);
    for (const { path, data } of docs) {
      this.docs.set(path, opts?.merge ? { ...this.docs.get(path), ...data } : { ...data });
    }
  }

  async delete(paths: string[]): Promise<void> {
    this.deleteBatches.push(paths.length);
    for (const path of paths) this.docs.delete(path);
  }

  async get(path: string): Promise<DocData | null> {
    const data = this.docs.get(path);
    return data ? { ...data } : null;
  }

  async listPaths(): Promise<string[]> {
    return [...this.docs.keys()].sort();
  }

  async scan(): Promise<Map<string, DocData>> {
    return new Map([...this.docs].map(([p, d]) => [p, { ...d }]));
  }
}

/**
 * gRPC status codes BulkWriter retries by default. onWriteError's
 * return value is the retry decision: returning false DISABLES
 * BulkWriter's retry of retryable errors (it does not mean "already
 * retried"), so the handler below returns true exactly for these
 * codes and records the error only when it gives up. A fresh
 * BulkWriter per batch is deliberate: each batch is a fencing
 * checkpoint (assertStillOwner between batches), at the cost of
 * re-ramping BulkWriter's rate limiter per batch.
 */
export const BULK_WRITER_RETRYABLE_CODES: ReadonlySet<number> = new Set([
  1, // CANCELLED
  2, // UNKNOWN
  4, // DEADLINE_EXCEEDED
  8, // RESOURCE_EXHAUSTED
  10, // ABORTED
  13, // INTERNAL
  14, // UNAVAILABLE
]);

export function bulkWriterShouldRetry(code: number | undefined): boolean {
  return code !== undefined && BULK_WRITER_RETRYABLE_CODES.has(code);
}

/**
 * Real Firestore target. Construction is the guard: there is no way to
 * build one for a non-allowlisted project. Writes go through BulkWriter;
 * a per-doc failure surfaces as a rejected close() with the first error,
 * and the run's fencing meta is only marked done after close succeeds.
 */
export class FirestoreMigrationTarget implements MigrationTarget {
  private constructor(private db: Firestore) {}

  static async open(projectId: string, databaseId: string): Promise<FirestoreMigrationTarget> {
    assertStagingTarget(projectId, databaseId);
    const { Firestore } = await import('@google-cloud/firestore');
    return new FirestoreMigrationTarget(new Firestore({ projectId, databaseId }));
  }

  async tryClaimMeta(data: DocData, opts: { force: boolean }): Promise<boolean> {
    const ref = this.db.doc('_migration/meta');
    return this.db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      const meta = snap.exists ? (snap.data() as DocData) : null;
      if (
        !opts.force &&
        meta &&
        meta.state === 'running' &&
        meta.fencingTokenHash !== data.fencingTokenHash
      ) {
        return false;
      }
      tx.set(ref, data);
      return true;
    });
  }

  async set(docs: PlannedDoc[], opts?: { merge?: boolean }): Promise<void> {
    const writer = this.db.bulkWriter();
    const errors: Error[] = [];
    writer.onWriteError((err) => {
      if (bulkWriterShouldRetry(err.code)) return true; // BulkWriter retries retryable errors
      errors.push(err);
      return false;
    });
    for (const { path, data } of docs) {
      // BulkWriter.set returns a promise per doc; failures also arrive via
      // onWriteError. Swallow the per-doc rejection to avoid unhandled
      // rejections — the collected errors decide the batch outcome.
      const ref = this.db.doc(path);
      void (opts?.merge ? writer.set(ref, data, { merge: true }) : writer.set(ref, data)).catch(() => {});
    }
    await writer.close();
    if (errors.length > 0) {
      throw new Error(`firestore bulk write failed for ${errors.length} doc(s): ${errors[0].message}`);
    }
  }

  async delete(paths: string[]): Promise<void> {
    const writer = this.db.bulkWriter();
    const errors: Error[] = [];
    writer.onWriteError((err) => {
      if (bulkWriterShouldRetry(err.code)) return true;
      errors.push(err);
      return false;
    });
    for (const path of paths) {
      void writer.delete(this.db.doc(path)).catch(() => {});
    }
    await writer.close();
    if (errors.length > 0) {
      throw new Error(`firestore bulk delete failed for ${errors.length} doc(s): ${errors[0].message}`);
    }
  }

  async get(path: string): Promise<DocData | null> {
    const snap = await this.db.doc(path).get();
    return snap.exists ? (snap.data() as DocData) : null;
  }

  async listPaths(): Promise<string[]> {
    return [...(await this.scan()).keys()].sort();
  }

  async scan(): Promise<Map<string, DocData>> {
    // Recursive collection walk. Rehearsal scale (~110 MB source); the
    // verifier needs every doc anyway. Subcollections of docs that do not
    // exist as documents are still listed by listCollections on a doc ref.
    const out = new Map<string, DocData>();
    const walkCollection = async (col: FirebaseFirestore.CollectionReference): Promise<void> => {
      const snap = await col.get();
      for (const doc of snap.docs) {
        out.set(doc.ref.path, doc.data() as DocData);
        for (const sub of await doc.ref.listCollections()) await walkCollection(sub);
      }
    };
    for (const col of await this.db.listCollections()) await walkCollection(col);
    // Orphan subcollection docs under a deleted/nonexistent parent are
    // invisible to the recursive walk; sweep/wipe completeness needs
    // them, so also scan every known subcollection as a collection group.
    // Derived from the registry target templates, never hand-listed:
    // a new mapper subcollection is swept/scanned automatically.
    const subcollections = targetSubcollections();
    for (const name of subcollections) {
      const snap = await this.db.collectionGroup(name).get();
      for (const doc of snap.docs) {
        if (!out.has(doc.ref.path)) out.set(doc.ref.path, doc.data() as DocData);
      }
    }
    return out;
  }
}
