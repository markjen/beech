// CLI argument parsing for scripts/migrate-to-firestore.mjs, kept in src/
// so it is unit-tested (the .mjs entry only wires it to a database/target).
// Strict by design: exactly one explicit mode, unknown flags refused, and
// write/verify require an explicit --project/--database pair that passes
// the staging allowlist guard (target.ts). A typo can never turn into a
// silently smaller, different, or production run. Table names themselves
// are validated against the catalog inside the copy/dry-run.
import { assertStagingTarget } from './target.js';

export type MigrateMode = 'dry-run' | 'write' | 'verify';

export interface MigrateCliArgs {
  mode: MigrateMode;
  /** restrict the copy/dry-run to these tables; undefined = full run */
  tables?: string[];
  /** write/verify target project (allowlisted staging only) */
  project?: string;
  /** write/verify target database (named rehearsal DB, never '(default)') */
  database?: string;
  /** clean-target restart: delete every target doc before copying */
  wipeFirst: boolean;
  /** take over a target owned by a crashed run (implies wipe) */
  forceRestart: boolean;
  /** rows per source page */
  pageSize?: number;
  /** explicit GCS bucket for blob upload (write) / object checks
      (verify); staging buckets only, never ambient */
  blobBucket?: string;
}

export const MIGRATE_CLI_USAGE = [
  'usage:',
  '  migrate-to-firestore.mjs --dry-run [--tables=table_a,table_b]',
  '  migrate-to-firestore.mjs --write --project=beech-staging --database=<named-db>',
  '      [--tables=table_a,table_b] [--wipe-first | --force-restart] [--page-size=N]',
  '      [--blob-bucket=beech-staging-<name>]',
  '  migrate-to-firestore.mjs --verify --project=beech-staging --database=<named-db>',
  '      [--blob-bucket=beech-staging-<name>]',
].join('\n');

export function parseMigrateCliArgs(args: string[]): MigrateCliArgs {
  let mode: MigrateMode | undefined;
  let tables: string[] | undefined;
  let project: string | undefined;
  let database: string | undefined;
  let wipeFirst = false;
  let forceRestart = false;
  let pageSize: number | undefined;
  let blobBucket: string | undefined;

  const setMode = (m: MigrateMode, flag: string) => {
    if (mode !== undefined) throw new Error(`duplicate mode flag ${flag} (already --${mode})\n${MIGRATE_CLI_USAGE}`);
    mode = m;
  };
  const value = (arg: string, flag: string): string => {
    const v = arg.slice(flag.length + 1);
    if (!v) throw new Error(`${flag} requires a value\n${MIGRATE_CLI_USAGE}`);
    return v;
  };

  for (const arg of args) {
    if (arg === '--dry-run') setMode('dry-run', arg);
    else if (arg === '--write') setMode('write', arg);
    else if (arg === '--verify') setMode('verify', arg);
    else if (arg === '--wipe-first') {
      if (wipeFirst) throw new Error(`duplicate --wipe-first\n${MIGRATE_CLI_USAGE}`);
      wipeFirst = true;
    } else if (arg === '--force-restart') {
      if (forceRestart) throw new Error(`duplicate --force-restart\n${MIGRATE_CLI_USAGE}`);
      forceRestart = true;
    } else if (arg.startsWith('--tables=')) {
      if (tables !== undefined) throw new Error(`duplicate --tables\n${MIGRATE_CLI_USAGE}`);
      const names = value(arg, '--tables').split(',');
      if (names.some((n) => n.trim() === '')) {
        throw new Error(`--tables must be a comma-separated list of table names\n${MIGRATE_CLI_USAGE}`);
      }
      tables = names;
    } else if (arg.startsWith('--project=')) {
      if (project !== undefined) throw new Error(`duplicate --project\n${MIGRATE_CLI_USAGE}`);
      project = value(arg, '--project');
    } else if (arg.startsWith('--database=')) {
      if (database !== undefined) throw new Error(`duplicate --database\n${MIGRATE_CLI_USAGE}`);
      database = value(arg, '--database');
    } else if (arg.startsWith('--page-size=')) {
      if (pageSize !== undefined) throw new Error(`duplicate --page-size\n${MIGRATE_CLI_USAGE}`);
      const n = Number(value(arg, '--page-size'));
      if (!Number.isInteger(n) || n < 1 || n > 5000) {
        throw new Error(`--page-size must be an integer in 1..5000\n${MIGRATE_CLI_USAGE}`);
      }
      pageSize = n;
    } else if (arg.startsWith('--blob-bucket=')) {
      if (blobBucket !== undefined) throw new Error(`duplicate --blob-bucket\n${MIGRATE_CLI_USAGE}`);
      blobBucket = value(arg, '--blob-bucket');
      if (!blobBucket.startsWith('beech-staging')) {
        throw new Error(
          `refusing blob bucket '${blobBucket}': rehearsals upload only to beech-staging buckets until the Stage 5 / D15 cutover decision\n${MIGRATE_CLI_USAGE}`,
        );
      }
    } else {
      throw new Error(`unknown argument: ${arg}\n${MIGRATE_CLI_USAGE}`);
    }
  }

  if (mode === undefined) {
    throw new Error(`refusing: an explicit mode is required (--dry-run, --write, or --verify)\n${MIGRATE_CLI_USAGE}`);
  }
  if (mode === 'dry-run') {
    if (project !== undefined || database !== undefined || wipeFirst || forceRestart || blobBucket !== undefined) {
      throw new Error(`--dry-run takes no target flags (it writes nothing)\n${MIGRATE_CLI_USAGE}`);
    }
  } else {
    // Write/verify: explicit staging target, checked here so the refusal
    // happens before any database or Firestore client is constructed.
    assertStagingTarget(project ?? '', database ?? '');
    if (mode === 'verify' && (tables !== undefined || wipeFirst || forceRestart || pageSize !== undefined)) {
      throw new Error(`--verify reconciles the whole target; copy flags do not apply\n${MIGRATE_CLI_USAGE}`);
    }
  }
  if (wipeFirst && forceRestart) {
    throw new Error(`--wipe-first and --force-restart are alternatives; pick one\n${MIGRATE_CLI_USAGE}`);
  }
  return { mode, tables, project, database, wipeFirst, forceRestart, pageSize, blobBucket };
}
