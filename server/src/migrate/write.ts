// Migrator write path (plan §8.1, #330): streaming full copy from a
// pinned source snapshot to a MigrationTarget, with run fencing,
// clean-target restart, and a derived counter/denorm pass.
//
// Semantics, from the plan:
// - Deterministic doc IDs (registry): re-runs overwrite in place; a
//   finished run re-run converges to the same target and sweeps only
//   docs absent from its own manifest (full runs only, fencing token
//   must match — assertSweepAllowed).
// - No mid-table resume: a lost snapshot connection loses the snapshot.
//   Resume = re-run from the pinned immutable image, or restart the
//   whole copy into a clean target (--wipe-first / forceRestart, staging
//   allowlist enforced at target construction).
// - Run fencing: `_migration/meta` in the target names the owning run by
//   fencing-token HASH (raw token never stored or emitted). A second run
//   presenting a different token while one is running is refused; a
//   stale worker whose token no longer owns the target is refused before
//   its next batch write, so it can never interleave or sweep.
// - Streaming: keyset pagination by primary key, bounded batches to the
//   target — source rows are never held whole-table. In-memory state is
//   the plan itself (planned paths, per-table hash lists, bagTotals
//   aggregate map), bounded by doc count, not row width; target
//   scan/listPaths (sweep/wipe/verify) load target paths/docs at
//   rehearsal scale (target.ts).
// - The manifest/report is redacted by construction (counts + hashes);
//   secret column values land only in their target docs.
import type { Db } from '../db.js';
import { assertExpectedCatalog, readCatalog, type Catalog } from './catalog.js';
import {
  assertSweepAllowed,
  type DryRunManifest,
  type TablePlan,
} from './manifest.js';
import { blobBytes, MAPPER_BY_TABLE, docHash, sha256, type Row } from './registry.js';
import type { BlobRef, BlobStore } from '../store/blobStore.js';
import { rowToDocs } from './transform.js';
import type { MigrationTarget, PlannedDoc } from './target.js';

export interface MigrateCopyOptions {
  runId: string;
  fencingToken: string;
  sourceSnapshot?: string;
  schema?: string;
  /** restrict to these live tables (partial runs never sweep) */
  tables?: string[];
  /** rows per source page (default 250) */
  pageSize?: number;
  /** docs per target batch (default 400) */
  batchDocs?: number;
  /** delete every target doc first (clean-target restart; staging only —
      enforced when the target was constructed) */
  wipeFirst?: boolean;
  /** take over a target whose meta says another run is running, by
      wiping it first (clean-target restart after a crashed run) */
  forceRestart?: boolean;
  /** read the source in one REPEATABLE READ READ ONLY transaction
      (default true; the pinned-image rehearsal path) */
  snapshot?: boolean;
  /** upload non-sand BYTEA to this blob store during the write pass
      and stamp observed generations into doc refs (blob wave).
      Absent: refs land with generation null and objects are not
      uploaded — the verifier then checks attachment/shape only. */
  blobStore?: BlobStore;
}

export interface MigrateCopyResult {
  manifest: Omit<DryRunManifest, 'kind'> & { kind: 'beech-firestore-migration-write' };
  docsWritten: number;
  docsDeleted: number;
  derivedDocs: number;
  blobs: { count: number; bytes: number; uploaded: number };
}

const META_PATH = '_migration/meta';
const isMetaPath = (p: string) => p.startsWith('_migration/') || p.startsWith('_migration_runs/');

/**
 * Docs the migrator does not own and must never delete: the shadow
 * applier's progress/receipts (shadow tables are copy:false precisely
 * so a copy never lands on them — a sweep or wipe deleting them would
 * undo that) and the Steam order sequence counter (seeded by the
 * derived pass, then advanced by the runtime). Exempt from sweep and
 * from the wipe-first clean restart alike; the verifier likewise
 * excludes these collections from its count reconciliation.
 */
export const isApplierPath = (p: string): boolean =>
  p === 'shadowMeta/stream' || p.startsWith('shadowReceipts/') || p.startsWith('meta/');

async function claimRun(
  target: MigrationTarget,
  opts: MigrateCopyOptions,
): Promise<void> {
  const tokenHash = sha256(opts.fencingToken);
  const force = Boolean(opts.wipeFirst || opts.forceRestart);
  // Claim FIRST, atomically (tryClaimMeta is one transaction): the old
  // wipe-then-claim / get-then-set order let two concurrent runs
  // interleave and wipe each other. A force claim takes ownership, then
  // the wipe deletes everything except the meta doc, re-asserting
  // ownership between batches so a newer force claim stops this wipe.
  const claimed = await target.tryClaimMeta(
    {
      runId: opts.runId,
      fencingTokenHash: tokenHash,
      state: 'running',
      sourceSnapshot: opts.sourceSnapshot ?? null,
    },
    { force },
  );
  if (!claimed) {
    throw new Error(
      'refusing: another migration run owns this target (state=running, different fencing token); ' +
        'wait for it, or restart clean with --wipe-first on a staging target',
    );
  }
  if (force) {
    // Clean restart of the COPY, not of the applier: shadow progress/
    // receipts and the steam sequence survive a wipe (isApplierPath).
    const paths = (await target.listPaths()).filter((p) => p !== META_PATH && !isApplierPath(p));
    for (let i = 0; i < paths.length; i += 400) {
      await assertStillOwner(target, tokenHash);
      await target.delete(paths.slice(i, i + 400));
    }
    await assertStillOwner(target, tokenHash);
  }
}

async function assertStillOwner(target: MigrationTarget, tokenHash: string): Promise<void> {
  const meta = await target.get(META_PATH);
  if (!meta || meta.fencingTokenHash !== tokenHash) {
    throw new Error('fencing: this run no longer owns the target (stale worker); refusing to write');
  }
}

/**
 * Catalog + table-filter validation, run BEFORE claimRun (and therefore
 * before any wipe): a typo'd --tables name or catalog drift must error
 * with the target untouched, not after --wipe-first destroyed it.
 * copyFrom re-runs this inside the snapshot transaction, so the
 * pre-claim pass (outside the snapshot) is a guard, not the authority.
 */
async function validateCatalogAndTables(
  db: Db,
  opts: MigrateCopyOptions,
): Promise<{ catalog: Catalog; live: Catalog['tables'] }> {
  if (opts.schema !== undefined) {
    const current = (await db.query<{ s: string }>('SELECT current_schema() AS s', [], 'migrate.write'))[0].s;
    if (opts.schema !== current) {
      throw new Error(`schema mismatch: opts.schema '${opts.schema}' != connection current_schema '${current}'`);
    }
  }
  const catalog: Catalog = await readCatalog(db, opts.schema);
  assertExpectedCatalog(catalog);
  const live = catalog.tables.filter((t) => !t.flagged);
  const unmapped = live.filter((t) => !MAPPER_BY_TABLE.has(t.name)).map((t) => t.name);
  if (unmapped.length > 0) {
    throw new Error(`live tables with no mapper (Appendix A incomplete): ${unmapped.join(', ')}`);
  }
  if (opts.tables !== undefined) {
    if (opts.tables.length === 0) throw new Error('tables filter is empty; omit it for a full run');
    const liveNames = new Set(live.map((t) => t.name));
    const unknown = [...new Set(opts.tables.filter((t) => !liveNames.has(t)))];
    if (unknown.length > 0) throw new Error(`unknown table(s) in tables filter: ${unknown.join(', ')}`);
  }
  return { catalog, live };
}

export async function migrateCopy(
  db: Db,
  target: MigrationTarget,
  opts: MigrateCopyOptions,
): Promise<MigrateCopyResult> {
  // Library-level validation (the CLI validates too): a NaN/0/huge page
  // or batch size must refuse before claiming or writing anything.
  if (opts.pageSize !== undefined && (!Number.isInteger(opts.pageSize) || opts.pageSize < 1 || opts.pageSize > 5000)) {
    throw new Error(`pageSize must be an integer in 1..5000, got ${opts.pageSize}`);
  }
  if (opts.batchDocs !== undefined && (!Number.isInteger(opts.batchDocs) || opts.batchDocs < 1 || opts.batchDocs > 500)) {
    throw new Error(`batchDocs must be an integer in 1..500, got ${opts.batchDocs}`);
  }
  if (!opts.runId || !opts.fencingToken) throw new Error('runId and fencingToken are required');
  // Catalog/table validation before claiming: claimRun may wipe the
  // target (--wipe-first/--force-restart), and a validation error must
  // never be discovered only after that destruction.
  await validateCatalogAndTables(db, opts);
  const tokenHash = sha256(opts.fencingToken);
  await claimRun(target, opts);
  try {
    const run = (source: Db) => copyFrom(source, target, opts, tokenHash);
    const result =
      opts.snapshot === false
        ? await run(db)
        : await db.withTransaction(async (tx) => {
            // First statement of the transaction: pin the snapshot so
            // table-by-table streaming reads one point in time.
            await tx.query(
              'SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY',
              [],
              'migrate.write',
            );
            return run(tx);
          }, 'migrate.write');
    await assertStillOwner(target, tokenHash);
    await target.set([
      { path: META_PATH, data: { runId: opts.runId, fencingTokenHash: tokenHash, state: 'done', sourceSnapshot: opts.sourceSnapshot ?? null } },
      {
        path: `_migration_runs/${opts.runId}`,
        data: {
          manifestHash: result.manifest.manifestHash,
          sourceSnapshot: opts.sourceSnapshot ?? null,
          totals: result.manifest.totals,
          docsWritten: result.docsWritten,
          docsDeleted: result.docsDeleted,
          blobs: result.blobs,
        },
      },
    ]);
    return result;
  } catch (err) {
    // Best-effort failure mark, only while we still own the target.
    try {
      const meta = await target.get(META_PATH);
      if (meta && meta.fencingTokenHash === tokenHash) {
        await target.set([
          { path: META_PATH, data: { runId: opts.runId, fencingTokenHash: tokenHash, state: 'failed', sourceSnapshot: opts.sourceSnapshot ?? null } },
        ]);
      }
    } catch {
      /* target unreachable; the original error is the report */
    }
    throw err;
  }
}

async function copyFrom(
  db: Db,
  target: MigrationTarget,
  opts: MigrateCopyOptions,
  tokenHash: string,
): Promise<MigrateCopyResult> {
  // Re-validated inside the snapshot (the pre-claim pass in migrateCopy
  // ran outside it); this is the authoritative check for the copy.
  const { catalog, live } = await validateCatalogAndTables(db, opts);
  const selected = opts.tables ? live.filter((t) => opts.tables!.includes(t.name)) : live;
  const selectedNames = new Set(selected.map((t) => t.name));
  const pageSize = opts.pageSize ?? 250;
  const batchDocs = opts.batchDocs ?? 400;

  const plannedPaths = new Map<string, string>();
  const sentinelOwners = new Map<string, string>();
  const collisions: string[] = [];
  const claimPath = (path: string, origin: string) => {
    const first = plannedPaths.get(path);
    if (first !== undefined) collisions.push(`${path}: planned by both ${first} and ${origin}`);
    else plannedPaths.set(path, origin);
  };

  let docsWritten = 0;
  let pending: PlannedDoc[] = [];
  const flush = async () => {
    if (pending.length === 0) return;
    await assertStillOwner(target, tokenHash);
    await target.set(pending);
    docsWritten += pending.length;
    pending = [];
  };
  const enqueue = async (docs: PlannedDoc[]) => {
    pending.push(...docs);
    if (pending.length >= batchDocs) await flush();
  };

  const tables: TablePlan[] = [];
  const collections: Record<string, number> = {};
  const blobs = { count: 0, bytes: 0, uploaded: 0 };
  const uploadedRefs = new Map<string, Promise<BlobRef>>();

  // Two passes over the same snapshot: pass 1 plans every path/sentinel
  // and detects collisions BEFORE any doc is written (a collision used
  // to abort only after the colliding docs had already landed, sentinel
  // owner last-wins); pass 2 streams again and writes. The default
  // REPEATABLE READ snapshot makes the passes identical; with
  // snapshot:false a source change between passes is caught by the
  // planned-path check in pass 2 and aborts (docs already written then
  // need a wipe-first restart — documented in README).
  const streamTables = async (write: boolean): Promise<void> => {
    for (const table of selected) {
      const mapper = MAPPER_BY_TABLE.get(table.name)!;
      const orderBy = table.primaryKey.map((c) => `"${c}"`).join(', ');
      const hashes: string[] = [];
      let rows = 0;
      let docCount = 0;
      let sentinelCount = 0;
      let lastPk: unknown[] | null = null;
      for (;;) {
        const where: string = lastPk
          ? table.primaryKey.length === 1
            ? `WHERE "${table.primaryKey[0]}" > $1`
            : `WHERE (${orderBy}) > (${table.primaryKey.map((_, i) => `$${i + 1}`).join(', ')})`
          : '';
        const page: Row[] = await db.query<Row>(
          `SELECT * FROM "${table.name}" ${where} ORDER BY ${orderBy} LIMIT ${pageSize}`,
          lastPk ?? [],
          'migrate.write',
        );
        if (page.length === 0) break;
        for (const row of page) {
          if (write) {
            if (mapper.copy === false) continue;
            const docs = rowToDocs(mapper, row, table.columnTypes);
            if (opts.blobStore) {
              // Object first, then the doc referencing it: upload
              // non-sand BYTEA (deduped by content address) and stamp
              // the observed generation into the main doc's ref.
              for (const col of mapper.blobColumns ?? []) {
                if (col === 'sand') continue;
                const raw = row[col];
                if (raw === null || raw === undefined) continue;
                const bytes = blobBytes(raw);
                const field = col.replace(/_([a-z0-9])/g, (_, c: string) => c.toUpperCase());
                const ref = docs[0].data[field] as { blobRef: string; generation: string | null };
                let pendingRef = uploadedRefs.get(ref.blobRef);
                if (!pendingRef) {
                  const namespace = table.name === 'merch_lines' ? 'merch-designs' : 'submission-assets';
                  pendingRef = opts.blobStore.put(namespace, bytes);
                  uploadedRefs.set(ref.blobRef, pendingRef);
                  blobs.uploaded++;
                }
                ref.generation = (await pendingRef).generation;
              }
            }
            for (const doc of docs) {
              if (!plannedPaths.has(doc.path)) {
                throw new Error(
                  `source changed between plan and write passes: unplanned doc ${doc.path}; ` +
                    'restart with --wipe-first from a pinned snapshot',
                );
              }
            }
            await enqueue(docs);
            continue;
          }
          rows++;
          const mainPath = mapper.docPath(row);
          hashes.push(`${mainPath}:${docHash(mapper, row)}`);
          // copy:false (shadow counter/journal): counted + hashed, no docs.
          if (mapper.copy === false) continue;
          claimPath(mainPath, table.name);
          docCount++;
          for (const col of mapper.blobColumns ?? []) {
            const v = row[col];
            if (v !== null && v !== undefined) {
              blobs.count++;
              blobs.bytes += blobByteCount(v);
            }
          }
          const docs = rowToDocs(mapper, row, table.columnTypes);
          for (const doc of docs) {
            if (doc.path !== mainPath) claimPath(doc.path, `${table.name} derived/sentinel`);
            const top = doc.path.split('/')[0];
            collections[top] = (collections[top] ?? 0) + 1;
          }
          for (const s of mapper.sentinels?.(row) ?? []) {
            sentinelCount++;
            const owner = sentinelOwners.get(s.path);
            if (owner !== undefined && owner !== s.owner) {
              collisions.push(`${s.path}: conflicting sentinel owners ${owner} and ${s.owner}`);
            } else {
              sentinelOwners.set(s.path, s.owner);
            }
            hashes.push(`${s.path}:sentinel:${s.owner}`);
          }
        }
        const last = page[page.length - 1];
        lastPk = table.primaryKey.map((c) => last[c]);
        if (page.length < pageSize) break;
      }
      if (!write) {
        hashes.sort();
        tables.push({
          table: table.name,
          target: mapper.target,
          rows,
          plannedDocs: docCount,
          plannedSentinels: sentinelCount,
          hashRollup: sha256(hashes.join('\n')),
        });
      }
    }
  };

  await streamTables(false);
  for (const [table, path] of [
    ['steam_orders', 'meta/steamOrderSeq'],
    ['merch_lines', 'meta/merchLineSeq'],
    ['creator_price_history', 'meta/creatorPriceHistorySeq'],
  ] as const) {
    if (selectedNames.has(table)) {
      // Derived-pass doc (seeded below): planned here so collision
      // detection and the sweep see it as this run's own doc.
      claimPath(path, `${table} derived`);
      collections['meta'] = (collections['meta'] ?? 0) + 1;
    }
  }
  if (collisions.length > 0) {
    throw new Error(
      `planned doc path collisions (${collisions.length}); copy aborted before any doc write:\n  ${collisions.join('\n  ')}`,
    );
  }
  await streamTables(true);
  await flush();

  const derivedDocs = await derivedPass(db, target, selectedNames, tokenHash, plannedPaths, batchDocs);
  docsWritten += derivedDocs;

  // Sweep: full runs only, fencing-checked, only docs absent from this
  // run's manifest (meta/run records excluded). Partial runs never sweep.
  let docsDeleted = 0;
  if (!opts.tables) {
    const contentTables = tables;
    assertSweepAllowed({
      manifest: { fencingTokenHash: tokenHash, tables: contentTables },
      presentedToken: opts.fencingToken,
      liveTableCount: live.length,
    });
    const existing = await target.listPaths();
    // Applier-owned docs (shadow progress/receipts, steam sequence) are
    // never swept: they are absent from plannedPaths by design
    // (copy:false), not stale copy output.
    const extra = existing.filter(
      (p) => !plannedPaths.has(p) && !isMetaPath(p) && !isApplierPath(p),
    );
    for (let i = 0; i < extra.length; i += 400) {
      await assertStillOwner(target, tokenHash);
      await target.delete(extra.slice(i, i + 400));
      docsDeleted += Math.min(400, extra.length - i);
    }
  }

  const sortedCollections = Object.fromEntries(
    Object.entries(collections).sort(([a], [b]) => a.localeCompare(b)),
  );
  const content = {
    catalog: {
      ...catalog.totals,
      flaggedTables: catalog.tables.filter((t) => t.flagged).map((t) => t.name),
    },
    tables,
    collections: sortedCollections,
    totals: {
      rows: tables.reduce((a, t) => a + t.rows, 0),
      plannedDocs: tables.reduce((a, t) => a + t.plannedDocs, 0),
      plannedSentinels: tables.reduce((a, t) => a + t.plannedSentinels, 0),
    },
  };
  return {
    manifest: {
      kind: 'beech-firestore-migration-write',
      version: 1,
      runId: opts.runId,
      fencingTokenHash: tokenHash,
      sourceSnapshot: opts.sourceSnapshot ?? null,
      ...content,
      manifestHash: sha256(JSON.stringify(content)),
    },
    docsWritten,
    docsDeleted,
    derivedDocs,
    blobs,
  };
}

function blobByteCount(v: unknown): number {
  if (Buffer.isBuffer(v)) return v.length;
  if (v instanceof Uint8Array) return v.byteLength;
  if (typeof v === 'string' && /^\\x(?:[0-9a-fA-F]{2})*$/.test(v)) return (v.length - 2) / 2;
  if (v !== null && typeof v === 'object' && Array.isArray((v as { data?: unknown }).data)) {
    return ((v as { data: number[] }).data).length;
  }
  throw new Error('blob column has unsupported value form');
}

/**
 * Cross-table counters/denorms the runtime shapes commit to (registry
 * notes): computed from the same source snapshot with aggregate SQL and
 * merge-written onto docs the copy just wrote. Only for tables in the
 * run — a partial run never creates stub parent docs.
 */
async function derivedPass(
  db: Db,
  target: MigrationTarget,
  selected: Set<string>,
  tokenHash: string,
  plannedPaths: Map<string, string>,
  batchDocs: number,
): Promise<number> {
  // Derived rows stream in keyset pages and merge batches flush as they
  // fill — no whole-table result or merge list is held. The one retained
  // aggregate is bagTotals (users x items counters), noted in the header.
  const DERIVED_PAGE = 500;
  const derivedNow = Date.now();
  let merges: PlannedDoc[] = [];
  let derivedCount = 0;
  const flushMerges = async () => {
    if (merges.length === 0) return;
    await assertStillOwner(target, tokenHash);
    await target.set(merges, { merge: true });
    derivedCount += merges.length;
    merges = [];
  };
  const add = async (path: string, data: Record<string, unknown>) => {
    merges.push({ path, data });
    if (!plannedPaths.has(path)) plannedPaths.set(path, 'derived');
    if (merges.length >= batchDocs) await flushMerges();
  };

  if (selected.has('users')) {
    const bagTotals = new Map<string, Record<string, number>>();
    {
      let lastUser: string | null = null;
      let lastItem: string | null = null;
      for (;;) {
        const bagRows: { user_id: string; item_id: string; qty: number }[] = await db.query(
          `SELECT user_id, item_id, sum(quantity)::int AS qty FROM inventory
            WHERE quantity > 0 AND ($1::uuid IS NULL OR (user_id, item_id) > ($1::uuid, $2))
            GROUP BY user_id, item_id ORDER BY user_id, item_id LIMIT ${DERIVED_PAGE}`,
          [lastUser, lastItem],
          'migrate.derived',
        );
        for (const r of bagRows) {
          const totals = bagTotals.get(r.user_id) ?? {};
          totals[r.item_id] = Number(r.qty);
          bagTotals.set(r.user_id, totals);
        }
        if (bagRows.length < DERIVED_PAGE) break;
        lastUser = bagRows[bagRows.length - 1].user_id;
        lastItem = bagRows[bagRows.length - 1].item_id;
      }
    }
    let lastId: string | null = null;
    for (;;) {
    const users: {
      id: string;
      beach_count: number;
      inbox_seq: number;
      unread: number;
      pet_bag_next: number;
      cp_named: number;
      cp_bytes: number;
      cp_tide_bytes: number;
    }[] = await db.query(
      `SELECT u.id,
              (SELECT count(*)::int FROM checkpoints c WHERE c.owner_id = u.id AND c.kind = 'named') AS cp_named,
              (SELECT coalesce(sum(c.bytes), 0)::bigint FROM checkpoints c WHERE c.owner_id = u.id AND c.kind <> 'tide') AS cp_bytes,
              (SELECT coalesce(sum(c.bytes), 0)::bigint FROM checkpoints c WHERE c.owner_id = u.id AND c.kind = 'tide') AS cp_tide_bytes,
              (SELECT count(*)::int FROM beach b WHERE b.owner_id = u.id) AS beach_count,
              (SELECT coalesce(max(i.id), 0)::bigint FROM inbox i WHERE i.user_id = u.id) AS inbox_seq,
              (SELECT count(*)::int FROM inbox i WHERE i.user_id = u.id AND i.read_at IS NULL
                 AND (i.actor_id IS NULL OR NOT EXISTS (
                   SELECT 1 FROM blocks bl WHERE bl.blocker_id = u.id AND bl.blocked_id = i.actor_id))) AS unread,
              (SELECT coalesce(max(p.id), 0)::bigint + 1 FROM pet_bag p WHERE p.user_id = u.id) AS pet_bag_next
         FROM users u WHERE ($1::uuid IS NULL OR u.id > $1::uuid) ORDER BY u.id LIMIT ${DERIVED_PAGE}`,
      [lastId],
      'migrate.derived',
    );
    for (const u of users) {
      await add(`users/${u.id}`, {
        beachCount: Number(u.beach_count),
        inboxSeq: Number(u.inbox_seq),
        unreadInboxCount: Number(u.unread),
        petBagNextId: Number(u.pet_bag_next),
        bagTotals: bagTotals.get(u.id) ?? {},
        // Checkpoint counters only when checkpoints were copied too;
        // stamping them for uncopied docs would lie (partial runs).
        ...(selected.has('checkpoints')
          ? {
              checkpointNamedCount: Number(u.cp_named),
              checkpointBytesUsed: Number(u.cp_bytes),
              checkpointTideBytes: Number(u.cp_tide_bytes),
            }
          : {}),
      });
    }
    if (users.length < DERIVED_PAGE) break;
    lastId = users[users.length - 1].id;
    }
  }

  if (selected.has('beach')) {
    let lastId: string | null = null;
    for (;;) {
    const beaches: {
      id: string;
      owner_name: string;
      on_shore: boolean;
      saved: boolean;
      created_at: number;
      stars: number;
      leader_stars: number;
      recent_stars: number;
      velocity: number;
      left_id: string | null;
      right_id: string | null;
      pier_attached: boolean;
      pier_site: boolean;
      sections: string | null;
      rating_count: number;
      rating_avg: number | null;
    }[] = await db.query(
      `SELECT b.id, u.name AS owner_name, b.on_shore, (b.sand IS NOT NULL) AS saved, b.created_at,
              (SELECT count(*)::int FROM favorites f WHERE f.beach_id = b.id) AS stars,
              (SELECT count(*)::int FROM favorites f WHERE f.beach_id = b.id AND f.user_id <> b.owner_id) AS leader_stars,
              (SELECT count(*)::int FROM favorites f JOIN star_first sf ON sf.user_id = f.user_id AND sf.beach_id = f.beach_id
                WHERE f.beach_id = b.id AND f.user_id <> b.owner_id AND sf.at > $2::bigint - 604800000) AS recent_stars,
              (SELECT coalesce(sum(power(0.5, greatest(0, $2::bigint - sf.at)::float8 / 172800000)), 0)::float8
                 FROM favorites f JOIN star_first sf ON sf.user_id = f.user_id AND sf.beach_id = f.beach_id
                WHERE f.beach_id = b.id AND f.user_id <> b.owner_id AND sf.at > $2::bigint - 604800000) AS velocity,
              (SELECT n.neighbor_beach_id FROM neighbors n WHERE n.beach_id = b.id AND n.side = 'left') AS left_id,
              (SELECT n.neighbor_beach_id FROM neighbors n WHERE n.beach_id = b.id AND n.side = 'right') AS right_id,
              EXISTS (SELECT 1 FROM beach_piers p WHERE p.beach_id = b.id) AS pier_attached,
              (EXISTS (SELECT 1 FROM neighbors n JOIN beach nb ON nb.id = n.neighbor_beach_id
                        WHERE n.beach_id = b.id AND n.side = 'left' AND nb.owner_id = b.owner_id)
               AND EXISTS (SELECT 1 FROM neighbors n JOIN beach nb ON nb.id = n.neighbor_beach_id
                        WHERE n.beach_id = b.id AND n.side = 'right' AND nb.owner_id = b.owner_id)) AS pier_site,
              (SELECT string_agg(bs.item_id, ',' ORDER BY bs.row) FROM beach_sections bs WHERE bs.beach_id = b.id) AS sections,
              (SELECT count(*)::int FROM ratings r WHERE r.beach_id = b.id) AS rating_count,
              (SELECT avg(r.shells)::float8 FROM ratings r WHERE r.beach_id = b.id) AS rating_avg
         FROM beach b JOIN users u ON u.id = b.owner_id
        WHERE ($1::uuid IS NULL OR b.id > $1::uuid) ORDER BY b.id LIMIT ${DERIVED_PAGE}`,
      [lastId, derivedNow],
      'migrate.derived',
    );
    for (const b of beaches) {
      const neighbors = { left: b.left_id, right: b.right_id };
      await add(`beaches/${b.id}`, {
        name: b.owner_name,
        stars: Number(b.stars),
        leaderStars: Number(b.leader_stars),
        recentStars: Number(b.recent_stars),
        velocity: Number(b.velocity),
        velocityAt: derivedNow,
        neighbors,
        stretchKey: `${String(Number(b.created_at)).padStart(15, '0')}_${b.id}`,
        stretchEndEligible:
          Boolean(b.on_shore) && !b.right_id && (Boolean(b.saved) || Boolean(b.left_id)),
        publicEligible: Boolean(b.on_shore) && Boolean(b.saved),
        pier_attached: Boolean(b.pier_attached),
        pier_site: Boolean(b.pier_site),
        pier: Boolean(b.pier_attached) && Boolean(b.pier_site),
        sections: b.sections,
        rating_count: Number(b.rating_count),
        rating_avg: b.rating_avg === null ? null : Number(b.rating_avg),
      });
    }
    if (beaches.length < DERIVED_PAGE) break;
    lastId = beaches[beaches.length - 1].id;
    }
  }

  if (selected.has('star_first')) {
    let lastUser: string | null = null;
    let lastBeach: string | null = null;
    for (;;) {
      const stars: { user_id: string; beach_id: string; active: boolean; counted: boolean }[] = await db.query(
        `SELECT s.user_id, s.beach_id,
                EXISTS (SELECT 1 FROM favorites f WHERE f.user_id = s.user_id AND f.beach_id = s.beach_id) AS active,
                (EXISTS (SELECT 1 FROM favorites f WHERE f.user_id = s.user_id AND f.beach_id = s.beach_id)
                 AND EXISTS (SELECT 1 FROM beach b WHERE b.id = s.beach_id AND b.owner_id <> s.user_id)
                 AND s.at > $3::bigint - 604800000) AS counted
           FROM star_first s
          WHERE ($1::uuid IS NULL OR (s.user_id, s.beach_id) > ($1::uuid, $2::uuid))
          ORDER BY s.user_id, s.beach_id LIMIT ${DERIVED_PAGE}`,
        [lastUser, lastBeach, derivedNow],
        'migrate.derived',
      );
      for (const s of stars) {
        await add(`users/${s.user_id}/starFirst/${s.beach_id}`, { active: Boolean(s.active), velocityCounted: Boolean(s.counted) });
      }
      if (stars.length < DERIVED_PAGE) break;
      lastUser = stars[stars.length - 1].user_id;
      lastBeach = stars[stars.length - 1].beach_id;
    }
  }

  if (selected.has('neighbor_requests')) {
    let lastBeach: string | null = null;
    let lastSide: string | null = null;
    for (;;) {
    const reqs: {
      from_beach: string;
      side: string;
      from_owner: string;
      to_owner: string;
    }[] = await db.query(
      `SELECT r.from_beach, r.side, fb.owner_id AS from_owner, tb.owner_id AS to_owner
         FROM neighbor_requests r
         JOIN beach fb ON fb.id = r.from_beach
         JOIN beach tb ON tb.id = r.to_beach
        WHERE ($1::uuid IS NULL OR (r.from_beach, r.side) > ($1::uuid, $2))
        ORDER BY r.from_beach, r.side LIMIT ${DERIVED_PAGE}`,
      [lastBeach, lastSide],
      'migrate.derived',
    );
    for (const r of reqs) {
      await add(`neighborRequests/${r.from_beach}_${r.side}`, {
        fromOwnerId: r.from_owner,
        toOwnerId: r.to_owner,
      });
    }
    if (reqs.length < DERIVED_PAGE) break;
    lastBeach = reqs[reqs.length - 1].from_beach;
    lastSide = reqs[reqs.length - 1].side;
    }
  }

  if (selected.has('trade_ins')) {
    let lastId: number | null = null;
    for (;;) {
      const trades: { id: number; created_at: number; purchase_id: number | null }[] = await db.query(
        `SELECT t.id, t.created_at, i.purchase_id
           FROM trade_ins t LEFT JOIN inventory i ON i.id = t.inventory_id
          WHERE ($1::bigint IS NULL OR t.id > $1)
          ORDER BY t.id LIMIT ${DERIVED_PAGE}`,
        [lastId],
        'migrate.derived',
      );
      for (const t of trades) {
        const docId = `${String(Number(t.created_at)).padStart(15, '0')}_${t.id}`;
        await add(`tradeIns/${docId}`, {
          purchaseId: t.purchase_id === null ? null : Number(t.purchase_id),
        });
      }
      if (trades.length < DERIVED_PAGE) break;
      lastId = Number(trades[trades.length - 1].id);
    }
  }
  if (selected.has('item_votes')) {
    let lastItem: string | null = null;
    for (;;) {
      const votes: { item_id: string; n: number }[] = await db.query(
        `SELECT item_id, count(*)::int AS n FROM item_votes
          WHERE ($1::text IS NULL OR item_id > $1)
          GROUP BY item_id ORDER BY item_id LIMIT ${DERIVED_PAGE}`,
        [lastItem],
        'migrate.derived',
      );
      for (const v of votes) await add(`items/${v.item_id}`, { voteCount: Number(v.n) });
      if (votes.length < DERIVED_PAGE) break;
      lastItem = votes[votes.length - 1].item_id;
    }
  }

  if (selected.has('steam_orders')) {
    // firestorePayments.ts header: order ids mint from the
    // meta/steamOrderSeq counter in-tx (PG bigserial); the migrator
    // must seed next past the largest migrated order_id, else the
    // first post-migration createSteamOrder collides and throws.
    const rows: { max_id: number }[] = await db.query(
      'SELECT coalesce(max(order_id), 0)::bigint AS max_id FROM steam_orders',
      [],
      'migrate.derived',
    );
    await add('meta/steamOrderSeq', { next: Number(rows[0].max_id) + 1 });
  }

  if (selected.has('users') && selected.has('item_submissions')) {
    // Rolling 24h submission-rate window (firestoreBlobs.ts): latest
    // 10 timestamps per submitter inside the window at derivedNow.
    let lastUser: string | null = null;
    for (;;) {
      const rows: { submitter_user_id: string; stamps: number[] }[] = await db.query(
        `SELECT submitter_user_id,
                array_agg(created_at ORDER BY created_at) AS stamps
           FROM item_submissions
          WHERE created_at > $2::bigint - 86400000
            AND ($1::uuid IS NULL OR submitter_user_id > $1::uuid)
          GROUP BY submitter_user_id ORDER BY submitter_user_id LIMIT ${DERIVED_PAGE}`,
        [lastUser, derivedNow],
        'migrate.derived',
      );
      for (const r of rows) {
        const stamps = (r.stamps as unknown[]).map(Number).slice(-10);
        await add(`users/${r.submitter_user_id}/private/submissionRate`, { timestamps: stamps });
      }
      if (rows.length < DERIVED_PAGE) break;
      lastUser = rows[rows.length - 1].submitter_user_id;
    }
  }

  if (selected.has('merch_lines')) {
    const rows: { max_id: number }[] = await db.query(
      'SELECT coalesce(max(id), 0)::bigint AS max_id FROM merch_lines', [], 'migrate.derived',
    );
    await add('meta/merchLineSeq', { next: Number(rows[0].max_id) + 1 });
  }
  if (selected.has('creator_price_history')) {
    const rows: { max_id: number }[] = await db.query(
      'SELECT coalesce(max(id), 0)::bigint AS max_id FROM creator_price_history', [], 'migrate.derived',
    );
    await add('meta/creatorPriceHistorySeq', { next: Number(rows[0].max_id) + 1 });
  }

  await flushMerges();
  return derivedCount;
}
