// Dry-run manifest (plan §8.1): read a source snapshot, plan every doc,
// write nothing. The manifest is redacted by construction — counts and
// hashes only, no row values (plan §2.7).
//
// Resume semantics (plan §8.1): a lost REPEATABLE READ connection loses its
// snapshot and a saved PK cursor cannot restore it, so a copy resumes only
// from a pinned immutable source image (restored backup/clone) or restarts
// the whole copy into a clean target. There is no mid-table resume.
//
// Run fencing: every run carries a runId + fencing token issued by the
// caller (lease holder). A sweep (deleting target docs absent from source)
// may only delete doc IDs owned by that run's manifest, and only while the
// presented token still matches the run that owns the target — a stale
// worker or partial table run must never sweep another run's documents.
// assertSweepAllowed is the guard; the write path that calls it does not
// exist yet in this skeleton.
import type { Db } from '../db.js';
import { assertExpectedCatalog, readCatalog, type Catalog } from './catalog.js';
import { MAPPER_BY_TABLE, docHash, sha256, type Row } from './registry.js';

export interface TablePlan {
  table: string;
  target: string;
  rows: number;
  plannedDocs: number;
  plannedSentinels: number;
  /** rollup over sorted per-doc hashes; empty table hashes the empty list */
  hashRollup: string;
}

export interface DryRunManifest {
  kind: 'beech-firestore-migration-dry-run';
  version: 1;
  runId: string;
  fencingToken: string;
  /** caller-supplied identity of the pinned source image, if any */
  sourceSnapshot: string | null;
  catalog: Catalog['totals'] & { flaggedTables: string[] };
  tables: TablePlan[];
  /** planned doc count per top-level collection (sentinels included) */
  collections: Record<string, number>;
  totals: { rows: number; plannedDocs: number; plannedSentinels: number };
  /**
   * Hash of the manifest content excluding runId/fencingToken/sourceSnapshot:
   * re-running a dry-run over the same source yields the identical hash
   * (idempotency gate, plan §8.1).
   */
  manifestHash: string;
}

export interface DryRunOptions {
  runId: string;
  fencingToken: string;
  sourceSnapshot?: string;
  schema?: string;
  /** restrict to these tables (partial runs may never sweep; see fencing) */
  tables?: string[];
}

function topCollection(path: string): string {
  return path.split('/')[0];
}

export async function dryRun(db: Db, opts: DryRunOptions): Promise<DryRunManifest> {
  const catalog = await readCatalog(db, opts.schema);
  assertExpectedCatalog(catalog);

  const live = catalog.tables.filter((t) => !t.flagged);
  const unmapped = live.filter((t) => !MAPPER_BY_TABLE.has(t.name)).map((t) => t.name);
  if (unmapped.length > 0) {
    throw new Error(`live tables with no mapper (Appendix A incomplete): ${unmapped.join(', ')}`);
  }
  const selected = opts.tables ? live.filter((t) => opts.tables!.includes(t.name)) : live;

  const tables: TablePlan[] = [];
  const collections: Record<string, number> = {};
  for (const table of selected) {
    const mapper = MAPPER_BY_TABLE.get(table.name)!;
    // Skeleton reads whole tables ordered by PK. At ~110 MB total that is
    // fine for rehearsal; the write path will stream in PK order from the
    // pinned snapshot. Table/column names come from the catalog, never
    // input; unqualified so the connection search_path selects the schema.
    const orderBy = table.primaryKey.map((c) => `"${c}"`).join(', ');
    const rows = await db.query<Row>(
      `SELECT * FROM "${table.name}" ORDER BY ${orderBy}`,
      [],
      'migrate.dryRun',
    );
    const hashes: string[] = [];
    let sentinels = 0;
    for (const row of rows) {
      const path = mapper.docPath(row);
      collections[topCollection(path)] = (collections[topCollection(path)] ?? 0) + 1;
      hashes.push(`${path}:${docHash(mapper, row)}`);
      for (const s of mapper.sentinels?.(row) ?? []) {
        sentinels++;
        collections[topCollection(s.path)] = (collections[topCollection(s.path)] ?? 0) + 1;
        hashes.push(`${s.path}:sentinel:${s.owner}`);
      }
    }
    hashes.sort();
    tables.push({
      table: table.name,
      target: mapper.target,
      rows: rows.length,
      plannedDocs: rows.length,
      plannedSentinels: sentinels,
      hashRollup: sha256(hashes.join('\n')),
    });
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
    kind: 'beech-firestore-migration-dry-run',
    version: 1,
    runId: opts.runId,
    fencingToken: opts.fencingToken,
    sourceSnapshot: opts.sourceSnapshot ?? null,
    ...content,
    manifestHash: sha256(JSON.stringify(content)),
  };
}

/**
 * Sweep guard (plan §8.1 run fencing): deleting target docs absent from the
 * source is allowed only for a full run presenting the fencing token of the
 * run that owns the target. Partial (--tables) runs and stale workers are
 * refused. The future write path must call this before any delete.
 */
export function assertSweepAllowed(args: {
  manifest: Pick<DryRunManifest, 'fencingToken' | 'tables'>;
  presentedToken: string;
  /** number of live tables in the catalog the manifest was planned against */
  liveTableCount: number;
}): void {
  if (args.presentedToken !== args.manifest.fencingToken) {
    throw new Error('sweep refused: fencing token does not match the run that owns the target');
  }
  if (args.manifest.tables.length !== args.liveTableCount) {
    throw new Error('sweep refused: partial table run may never sweep');
  }
}
