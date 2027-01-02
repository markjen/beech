// Firestore migrator catalog checklist (plan docs/FIRESTORE_MIGRATION.md
// §8, #330).
//
// Offline tooling only: nothing in the server runtime imports this module
// (guarded by test/migrate.test.ts), which is why its source-reading SQL is
// excluded from the raw-SQL ratchet — the ratchet measures app code awaiting
// extraction behind BeechStore, and the migrator will never be extracted
// there. It reads a Postgres source (pinned snapshot / PGlite fixture).
//
// The migration checklist is generated from the Postgres catalog, never
// hand-maintained from grep counts (plan §1.1). Expected counts below were
// measured on a fully migrated database at e683811 and re-verified against
// PGlite in tests; a mismatch means the schema moved and the registry /
// Appendix A mapping must be revisited before any copy runs.
import type { Db } from '../db.js';

export const EXPECTED_CATALOG = {
  /** live application tables: all public tables except the two flagged below */
  liveTables: 66, // + push_claims (58), + command_receipts (59, §3.1), + refund_obligations (60, §5.2), + account_merges (61, §5.1), + shadow_stream/shadow_commands (62, §7.1), + deletion_jobs (63, §5.4)
  foreignKeys: 91, // + push_claims.user_id, + command_receipts.user_id
  /** 66th is creator_royalties_units_check (migration 57, royalty
   *  aggregation §3.4); 67th is push_claims.state (migration 58);
   *  68th is refund_obligations.component (migration 60, §5.2);
   *  69th/70th are account_merges.state + users.merge_state (61, §5.1);
   *  71st/72nd are shadow_stream.id + shadow_commands.version (62, §7.1);
   *  73rd-77th are deletion_jobs.kind/state + users/beach.deletion_state
   *  + system_messages.state (63, §5.4) */
  checkConstraints: 77,
  uniqueConstraints: 18,
  /** unique indexes not backing a constraint (incl. partial unique indexes;
   *  the 7th is inventory_lot, migration 56 — lot uniqueness, §3.4;
   *  the 8th is inbox_system_once, migration 63 — system fan-out
   *  idempotency, §5.4) */
  uniqueIndexes: 8,
} as const;

/** Tables that exist in the catalog but are not migrated as collections. */
export const FLAGGED_TABLES: Record<string, string> = {
  schema_migrations: 'becomes meta/schema + meta/migrationLock (Appendix A)',
  beaches_v1: 'dead table, renamed not dropped; verify/archive/drop, do not migrate (U1)',
};

export interface CatalogTable {
  name: string;
  /** primary-key columns in key order; every live table has one */
  primaryKey: string[];
  columns: string[];
  /** information_schema data_type per column; drives write-path coercion
      (pg returns int8 as string, PGlite as number — the doc must not
      depend on which driver read the source) */
  columnTypes: Record<string, string>;
  foreignKeys: number;
  checkConstraints: number;
  uniqueConstraints: number;
  uniqueIndexes: number;
  /** set when the table is flagged do-not-migrate (see FLAGGED_TABLES) */
  flagged?: string;
}

export interface Catalog {
  schema: string;
  tables: CatalogTable[];
  totals: {
    liveTables: number;
    foreignKeys: number;
    checkConstraints: number;
    uniqueConstraints: number;
    uniqueIndexes: number;
  };
}

/**
 * Read the checklist from pg_catalog / information_schema. Counts exclude
 * flagged tables, matching EXPECTED_CATALOG. Not-null constraints
 * (contype 'n' on newer Postgres) are not CHECKs and are not counted.
 */
export async function readCatalog(db: Db, schema?: string): Promise<Catalog> {
  // Default to the connection's current_schema (search_path): production is
  // public, parallel test workers use per-worker schemas.
  schema ??= (await db.query<{ s: string }>('SELECT current_schema() AS s', [], 'migrate.catalog'))[0].s;
  const tableRows = await db.query<{ tablename: string }>(
    'SELECT tablename FROM pg_tables WHERE schemaname = $1 ORDER BY tablename',
    [schema],
    'migrate.catalog',
  );
  const columnRows = await db.query<{ table_name: string; column_name: string; data_type: string }>(
    `SELECT table_name, column_name, data_type FROM information_schema.columns
      WHERE table_schema = $1 ORDER BY table_name, ordinal_position`,
    [schema],
    'migrate.catalog',
  );
  const pkRows = await db.query<{ tbl: string; cols: string }>(
    `SELECT t.relname AS tbl, string_agg(a.attname, ',' ORDER BY k.ord) AS cols
       FROM pg_constraint c
       JOIN pg_class t ON t.oid = c.conrelid
       JOIN pg_namespace ns ON ns.oid = t.relnamespace
       CROSS JOIN LATERAL unnest(c.conkey) WITH ORDINALITY AS k(attnum, ord)
       JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = k.attnum
      WHERE ns.nspname = $1 AND c.contype = 'p'
      GROUP BY t.relname`,
    [schema],
    'migrate.catalog',
  );
  const constraintRows = await db.query<{ tbl: string; contype: string; n: number }>(
    `SELECT t.relname AS tbl, c.contype, count(*)::int AS n
       FROM pg_constraint c
       JOIN pg_class t ON t.oid = c.conrelid
       JOIN pg_namespace ns ON ns.oid = t.relnamespace
      WHERE ns.nspname = $1 AND c.contype IN ('f', 'c', 'u')
      GROUP BY t.relname, c.contype`,
    [schema],
    'migrate.catalog',
  );
  const uniqueIndexRows = await db.query<{ tbl: string; n: number }>(
    `SELECT t.relname AS tbl, count(*)::int AS n
       FROM pg_index i
       JOIN pg_class t ON t.oid = i.indrelid
       JOIN pg_namespace ns ON ns.oid = t.relnamespace
      WHERE ns.nspname = $1 AND i.indisunique AND NOT i.indisprimary
        AND NOT EXISTS (SELECT 1 FROM pg_constraint c WHERE c.conindid = i.indexrelid)
      GROUP BY t.relname`,
    [schema],
    'migrate.catalog',
  );

  const columnsByTable = new Map<string, string[]>();
  const typesByTable = new Map<string, Record<string, string>>();
  for (const r of columnRows) {
    const list = columnsByTable.get(r.table_name) ?? [];
    list.push(r.column_name);
    columnsByTable.set(r.table_name, list);
    const types = typesByTable.get(r.table_name) ?? {};
    types[r.column_name] = r.data_type;
    typesByTable.set(r.table_name, types);
  }
  const pkByTable = new Map(pkRows.map((r) => [r.tbl, r.cols.split(',')]));
  const count = (rows: { tbl: string; n: number }[], tbl: string) =>
    rows.find((r) => r.tbl === tbl)?.n ?? 0;

  const tables: CatalogTable[] = tableRows.map(({ tablename }) => ({
    name: tablename,
    primaryKey: pkByTable.get(tablename) ?? [],
    columns: columnsByTable.get(tablename) ?? [],
    columnTypes: typesByTable.get(tablename) ?? {},
    foreignKeys: count(constraintRows.filter((r) => r.contype === 'f'), tablename),
    checkConstraints: count(constraintRows.filter((r) => r.contype === 'c'), tablename),
    uniqueConstraints: count(constraintRows.filter((r) => r.contype === 'u'), tablename),
    uniqueIndexes: count(uniqueIndexRows, tablename),
    flagged: FLAGGED_TABLES[tablename],
  }));

  const live = tables.filter((t) => !t.flagged);
  const sum = (pick: (t: CatalogTable) => number) => live.reduce((a, t) => a + pick(t), 0);
  return {
    schema,
    tables,
    totals: {
      liveTables: live.length,
      foreignKeys: sum((t) => t.foreignKeys),
      checkConstraints: sum((t) => t.checkConstraints),
      uniqueConstraints: sum((t) => t.uniqueConstraints),
      uniqueIndexes: sum((t) => t.uniqueIndexes),
    },
  };
}

/** Throws with every drift listed when the catalog no longer matches plan §1.1. */
export function assertExpectedCatalog(catalog: Catalog): void {
  const drift: string[] = [];
  for (const key of Object.keys(EXPECTED_CATALOG) as (keyof typeof EXPECTED_CATALOG)[]) {
    if (catalog.totals[key] !== EXPECTED_CATALOG[key]) {
      drift.push(`${key}: expected ${EXPECTED_CATALOG[key]}, catalog has ${catalog.totals[key]}`);
    }
  }
  for (const t of catalog.tables) {
    if (!t.flagged && t.primaryKey.length === 0) drift.push(`${t.name}: no primary key`);
  }
  if (drift.length > 0) {
    throw new Error(`catalog drift vs plan §1.1 — update registry/Appendix A first:\n  ${drift.join('\n  ')}`);
  }
}
