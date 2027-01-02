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
//   target — never a whole table in memory, never one giant write.
// - The manifest/report is redacted by construction (counts + hashes);
//   secret column values land only in their target docs.
import type { Db } from '../db.js';
import { assertExpectedCatalog, readCatalog, type Catalog } from './catalog.js';
import {
  assertSweepAllowed,
  type DryRunManifest,
  type TablePlan,
} from './manifest.js';
import { MAPPER_BY_TABLE, docHash, sha256, type Row } from './registry.js';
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
}

export interface MigrateCopyResult {
  manifest: Omit<DryRunManifest, 'kind'> & { kind: 'beech-firestore-migration-write' };
  docsWritten: number;
  docsDeleted: number;
  derivedDocs: number;
  blobs: { count: number; bytes: number };
}

const META_PATH = '_migration/meta';
const isMetaPath = (p: string) => p.startsWith('_migration/') || p.startsWith('_migration_runs/');

async function claimRun(
  target: MigrationTarget,
  opts: MigrateCopyOptions,
): Promise<void> {
  const tokenHash = sha256(opts.fencingToken);
  if (opts.wipeFirst || opts.forceRestart) {
    const paths = await target.listPaths();
    for (let i = 0; i < paths.length; i += 400) {
      await target.delete(paths.slice(i, i + 400));
    }
  } else {
    const meta = await target.get(META_PATH);
    if (meta && meta.state === 'running' && meta.fencingTokenHash !== tokenHash) {
      throw new Error(
        'refusing: another migration run owns this target (state=running, different fencing token); ' +
          'wait for it, or restart clean with --wipe-first on a staging target',
      );
    }
  }
  await target.set([
    {
      path: META_PATH,
      data: {
        runId: opts.runId,
        fencingTokenHash: tokenHash,
        state: 'running',
        sourceSnapshot: opts.sourceSnapshot ?? null,
      },
    },
  ]);
}

async function assertStillOwner(target: MigrationTarget, tokenHash: string): Promise<void> {
  const meta = await target.get(META_PATH);
  if (!meta || meta.fencingTokenHash !== tokenHash) {
    throw new Error('fencing: this run no longer owns the target (stale worker); refusing to write');
  }
}

export async function migrateCopy(
  db: Db,
  target: MigrationTarget,
  opts: MigrateCopyOptions,
): Promise<MigrateCopyResult> {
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
  const blobs = { count: 0, bytes: 0 };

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
        rows++;
        const mainPath = mapper.docPath(row);
        claimPath(mainPath, table.name);
        docCount++;
        hashes.push(`${mainPath}:${docHash(mapper, row)}`);
        for (const col of mapper.blobColumns ?? []) {
          const v = row[col];
          if (v !== null && v !== undefined) {
            blobs.count++;
            // byte count via the canonical blob ref the transform emits;
            // recomputed here from the raw value form.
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
        await enqueue(docs);
      }
      const last = page[page.length - 1];
      lastPk = table.primaryKey.map((c) => last[c]);
      if (page.length < pageSize) break;
    }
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
  await flush();
  if (collisions.length > 0) {
    throw new Error(
      `planned doc path collisions (${collisions.length}); copy aborted before sweep:\n  ${collisions.join('\n  ')}`,
    );
  }

  const derivedDocs = await derivedPass(db, target, selectedNames, tokenHash, plannedPaths);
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
    const extra = existing.filter((p) => !plannedPaths.has(p) && !isMetaPath(p));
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
): Promise<number> {
  const merges: PlannedDoc[] = [];
  const add = (path: string, data: Record<string, unknown>) => {
    merges.push({ path, data });
    if (!plannedPaths.has(path)) plannedPaths.set(path, 'derived');
  };

  if (selected.has('users')) {
    const users = await db.query<{
      id: string;
      beach_count: number;
      inbox_seq: number;
      unread: number;
      pet_bag_next: number;
    }>(
      `SELECT u.id,
              (SELECT count(*)::int FROM beach b WHERE b.owner_id = u.id) AS beach_count,
              (SELECT coalesce(max(i.id), 0)::bigint FROM inbox i WHERE i.user_id = u.id) AS inbox_seq,
              (SELECT count(*)::int FROM inbox i WHERE i.user_id = u.id AND i.read_at IS NULL
                 AND (i.actor_id IS NULL OR NOT EXISTS (
                   SELECT 1 FROM blocks bl WHERE bl.blocker_id = u.id AND bl.blocked_id = i.actor_id))) AS unread,
              (SELECT coalesce(max(p.id), 0)::bigint + 1 FROM pet_bag p WHERE p.user_id = u.id) AS pet_bag_next
         FROM users u ORDER BY u.id`,
      [],
      'migrate.derived',
    );
    const bagRows = await db.query<{ user_id: string; item_id: string; qty: number }>(
      `SELECT user_id, item_id, sum(quantity)::int AS qty FROM inventory
        WHERE quantity > 0 GROUP BY user_id, item_id ORDER BY user_id, item_id`,
      [],
      'migrate.derived',
    );
    const bagTotals = new Map<string, Record<string, number>>();
    for (const r of bagRows) {
      const totals = bagTotals.get(r.user_id) ?? {};
      totals[r.item_id] = Number(r.qty);
      bagTotals.set(r.user_id, totals);
    }
    for (const u of users) {
      add(`users/${u.id}`, {
        beachCount: Number(u.beach_count),
        inboxSeq: Number(u.inbox_seq),
        unreadInboxCount: Number(u.unread),
        petBagNextId: Number(u.pet_bag_next),
        bagTotals: bagTotals.get(u.id) ?? {},
      });
    }
  }

  if (selected.has('beach')) {
    const beaches = await db.query<{
      id: string;
      owner_name: string;
      on_shore: boolean;
      saved: boolean;
      created_at: number;
      stars: number;
      left_id: string | null;
      right_id: string | null;
      pier_attached: boolean;
      pier_site: boolean;
      sections: string | null;
      rating_count: number;
      rating_avg: number | null;
    }>(
      `SELECT b.id, u.name AS owner_name, b.on_shore, (b.sand IS NOT NULL) AS saved, b.created_at,
              (SELECT count(*)::int FROM favorites f WHERE f.beach_id = b.id) AS stars,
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
         FROM beach b JOIN users u ON u.id = b.owner_id ORDER BY b.id`,
      [],
      'migrate.derived',
    );
    for (const b of beaches) {
      const neighbors = { left: b.left_id, right: b.right_id };
      add(`beaches/${b.id}`, {
        name: b.owner_name,
        stars: Number(b.stars),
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
  }

  if (selected.has('star_first')) {
    const stars = await db.query<{ user_id: string; beach_id: string; active: boolean }>(
      `SELECT s.user_id, s.beach_id,
              EXISTS (SELECT 1 FROM favorites f WHERE f.user_id = s.user_id AND f.beach_id = s.beach_id) AS active
         FROM star_first s ORDER BY s.user_id, s.beach_id`,
      [],
      'migrate.derived',
    );
    for (const s of stars) {
      add(`users/${s.user_id}/starFirst/${s.beach_id}`, { active: Boolean(s.active) });
    }
  }

  if (selected.has('neighbor_requests')) {
    const reqs = await db.query<{
      from_beach: string;
      side: string;
      from_owner: string;
      to_owner: string;
    }>(
      `SELECT r.from_beach, r.side, fb.owner_id AS from_owner, tb.owner_id AS to_owner
         FROM neighbor_requests r
         JOIN beach fb ON fb.id = r.from_beach
         JOIN beach tb ON tb.id = r.to_beach
        ORDER BY r.from_beach, r.side`,
      [],
      'migrate.derived',
    );
    for (const r of reqs) {
      add(`neighborRequests/${r.from_beach}_${r.side}`, {
        fromOwnerId: r.from_owner,
        toOwnerId: r.to_owner,
      });
    }
  }

  if (selected.has('trade_ins')) {
    const trades = await db.query<{ id: number; created_at: number; purchase_id: number | null }>(
      `SELECT t.id, t.created_at, i.purchase_id
         FROM trade_ins t LEFT JOIN inventory i ON i.id = t.inventory_id
        ORDER BY t.id`,
      [],
      'migrate.derived',
    );
    for (const t of trades) {
      const docId = `${String(Number(t.created_at)).padStart(15, '0')}_${t.id}`;
      add(`tradeIns/${docId}`, {
        purchaseId: t.purchase_id === null ? null : Number(t.purchase_id),
      });
    }
  }

  for (let i = 0; i < merges.length; i += 400) {
    await assertStillOwner(target, tokenHash);
    await target.set(merges.slice(i, i + 400), { merge: true });
  }
  return merges.length;
}
