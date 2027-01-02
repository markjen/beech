// CLI argument parsing for scripts/migrate-to-firestore.mjs, kept in src/
// so it is unit-tested (the .mjs entry only wires it to a database).
// Strict by design: an unknown flag or a malformed --tables is refused
// rather than ignored, so a typo can never turn into a silently smaller
// or different run. Table names themselves are validated against the
// catalog inside dryRun.

export interface MigrateCliArgs {
  /** restrict the dry-run to these tables; undefined = full run */
  tables?: string[];
}

export const MIGRATE_CLI_USAGE =
  'usage: migrate-to-firestore.mjs --dry-run [--tables=table_a,table_b]';

export function parseMigrateCliArgs(args: string[]): MigrateCliArgs {
  let dryRunSeen = false;
  let tables: string[] | undefined;
  for (const arg of args) {
    if (arg === '--dry-run') {
      if (dryRunSeen) throw new Error(`duplicate --dry-run\n${MIGRATE_CLI_USAGE}`);
      dryRunSeen = true;
    } else if (arg.startsWith('--tables=')) {
      if (tables !== undefined) throw new Error(`duplicate --tables\n${MIGRATE_CLI_USAGE}`);
      const names = arg.slice('--tables='.length).split(',');
      if (names.some((n) => n.trim() === '')) {
        throw new Error(`--tables must be a comma-separated list of table names\n${MIGRATE_CLI_USAGE}`);
      }
      tables = names;
    } else {
      throw new Error(`unknown argument: ${arg}\n${MIGRATE_CLI_USAGE}`);
    }
  }
  if (!dryRunSeen) {
    throw new Error(
      `refusing: only --dry-run exists in the migrator skeleton (plan §8, #330)\n${MIGRATE_CLI_USAGE}`,
    );
  }
  return { tables };
}
