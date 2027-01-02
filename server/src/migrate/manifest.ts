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
// assertSweepAllowed is the guard the write path (write.ts) calls before
// any delete. The manifest itself carries only a HASH of
// the fencing token, so the printed/shared manifest JSON (the §8.3 report
// artifact) never leaks the token and defeats fencing.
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
  /** sha256 of the run's fencing token — the raw token is never emitted */
  fencingTokenHash: string;
  /** caller-supplied identity of the pinned source image, if any */
  sourceSnapshot: string | null;
  catalog: Catalog['totals'] & { flaggedTables: string[] };
  tables: TablePlan[];
  /** planned doc count per top-level collection (sentinels included) */
  collections: Record<string, number>;
  totals: { rows: number; plannedDocs: number; plannedSentinels: number };
  /**
   * Hash of the manifest content excluding runId/fencingTokenHash/sourceSnapshot:
   * re-running a dry-run over the same source yields the identical hash
   * (idempotency gate, plan §8.1).
   */
  manifestHash: string;
}

export interface DryRunOptions {
  runId: string;
  fencingToken: string;
  sourceSnapshot?: string;
  /**
   * Must equal the connection's current_schema when given: table reads are
   * unqualified (search_path selects the schema), so a different value here
   * would plan against one schema's catalog and read another's rows.
   * Mismatch throws instead of silently mixing schemas.
   */
  schema?: string;
  /** restrict to these live tables (partial runs may never sweep; see fencing) */
  tables?: string[];
}

function topCollection(path: string): string {
  return path.split('/')[0];
}

export async function dryRun(db: Db, opts: DryRunOptions): Promise<DryRunManifest> {
  if (opts.schema !== undefined) {
    const current = (
      await db.query<{ s: string }>('SELECT current_schema() AS s', [], 'migrate.dryRun')
    )[0].s;
    if (opts.schema !== current) {
      throw new Error(
        `schema mismatch: opts.schema '${opts.schema}' != connection current_schema '${current}'; ` +
          'table reads are unqualified, so set search_path to the intended schema instead',
      );
    }
  }
  const catalog = await readCatalog(db, opts.schema);
  assertExpectedCatalog(catalog);

  const live = catalog.tables.filter((t) => !t.flagged);
  const unmapped = live.filter((t) => !MAPPER_BY_TABLE.has(t.name)).map((t) => t.name);
  if (unmapped.length > 0) {
    throw new Error(`live tables with no mapper (Appendix A incomplete): ${unmapped.join(', ')}`);
  }
  if (opts.tables !== undefined) {
    // A typo'd --tables must fail, not silently plan a smaller (or empty)
    // run that looks successful.
    if (opts.tables.length === 0) throw new Error('tables filter is empty; omit it for a full run');
    const liveNames = new Set(live.map((t) => t.name));
    const unknown = [...new Set(opts.tables.filter((t) => !liveNames.has(t)))];
    if (unknown.length > 0) {
      throw new Error(
        `unknown table(s) in tables filter: ${unknown.join(', ')} ` +
          `(not live tables in the catalog; flagged tables are never migrated)`,
      );
    }
  }
  const selected = opts.tables ? live.filter((t) => opts.tables!.includes(t.name)) : live;

  // Collision detection across the whole plan: two rows planning the same
  // doc path would silently overwrite each other in the target, and two
  // owners claiming one sentinel path breaks the uniqueness the sentinel
  // exists to enforce. Either is a mapper/source bug — fail the dry-run
  // listing every collision instead of emitting an inaccurate manifest.
  const plannedPaths = new Map<string, string>(); // path -> first origin
  const sentinelOwners = new Map<string, string>(); // path -> owner
  const collisions: string[] = [];
  const claimPath = (path: string, origin: string) => {
    const first = plannedPaths.get(path);
    if (first !== undefined) collisions.push(`${path}: planned by both ${first} and ${origin}`);
    else plannedPaths.set(path, origin);
  };

  const tables: TablePlan[] = [];
  const collections: Record<string, number> = {};
  for (const table of selected) {
    const mapper = MAPPER_BY_TABLE.get(table.name)!;
    // Dry-run reads whole tables ordered by PK (the write path streams
    // keyset pages instead). Table/column names come from the catalog, never
    // input; unqualified so the connection search_path selects the schema.
    const orderBy = table.primaryKey.map((c) => `"${c}"`).join(', ');
    const rows = await db.query<Row>(
      `SELECT * FROM "${table.name}" ORDER BY ${orderBy}`,
      [],
      'migrate.dryRun',
    );
    const hashes: string[] = [];
    const docPaths = new Set<string>();
    const sentinelPaths = new Set<string>();
    for (const row of rows) {
      const path = mapper.docPath(row);
      hashes.push(`${path}:${docHash(mapper, row)}`);
      // copy:false tables (shadow counter/journal) are catalogued and
      // hashed but plan no docs — the applier owns their target paths.
      if (mapper.copy === false) continue;
      claimPath(path, table.name);
      docPaths.add(path);
      collections[topCollection(path)] = (collections[topCollection(path)] ?? 0) + 1;
      for (const s of mapper.sentinels?.(row) ?? []) {
        claimPath(s.path, `${table.name} sentinel`);
        const owner = sentinelOwners.get(s.path);
        if (owner !== undefined && owner !== s.owner) {
          collisions.push(`${s.path}: conflicting sentinel owners ${owner} and ${s.owner}`);
        } else {
          sentinelOwners.set(s.path, s.owner);
        }
        sentinelPaths.add(s.path);
        collections[topCollection(s.path)] = (collections[topCollection(s.path)] ?? 0) + 1;
        hashes.push(`${s.path}:sentinel:${s.owner}`);
      }
    }
    hashes.sort();
    tables.push({
      table: table.name,
      target: mapper.target,
      rows: rows.length,
      // Unique planned paths, not row count: with collisions rejected
      // below these are equal, and the manifest never overstates the plan.
      plannedDocs: docPaths.size,
      plannedSentinels: sentinelPaths.size,
      hashRollup: sha256(hashes.join('\n')),
    });
  }
  if (selected.some((t) => t.name === 'steam_orders')) {
    // Derived-pass doc the write path seeds (meta/steamOrderSeq);
    // planned here so the dry-run manifest matches the write plan.
    claimPath('meta/steamOrderSeq', 'steam_orders derived');
    collections['meta'] = (collections['meta'] ?? 0) + 1;
  }
  if (selected.some((t) => t.name === 'system_messages')) {
    claimPath('meta/systemMessageSeq', 'system_messages derived');
    collections['meta'] = (collections['meta'] ?? 0) + 1;
  }
  if (collisions.length > 0) {
    throw new Error(
      `planned doc path collisions (${collisions.length}); refusing to emit manifest:\n  ` +
        collisions.join('\n  '),
    );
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
    fencingTokenHash: sha256(opts.fencingToken),
    sourceSnapshot: opts.sourceSnapshot ?? null,
    ...content,
    manifestHash: sha256(JSON.stringify(content)),
  };
}

/**
 * Sweep guard (plan §8.1 run fencing): deleting target docs absent from the
 * source is allowed only for a full run presenting the fencing token of the
 * run that owns the target. Partial (--tables) runs and stale workers are
 * refused. The write path calls this before any sweep delete.
 */
export function assertSweepAllowed(args: {
  manifest: Pick<DryRunManifest, 'fencingTokenHash' | 'tables'>;
  presentedToken: string;
  /** number of live tables in the catalog the manifest was planned against */
  liveTableCount: number;
}): void {
  if (sha256(args.presentedToken) !== args.manifest.fencingTokenHash) {
    throw new Error('sweep refused: fencing token does not match the run that owns the target');
  }
  if (args.manifest.tables.length !== args.liveTableCount) {
    throw new Error('sweep refused: partial table run may never sweep');
  }
}
