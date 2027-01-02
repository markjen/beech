// Firestore migrator CLI (plan §8.1, #330). Skeleton: --dry-run only.
// The write path does not exist yet; anything else is refused so this can
// never be pointed at production by accident. Unknown flags and unknown
// --tables names are refused too (parseMigrateCliArgs + dryRun catalog
// validation), never silently ignored.
//
// Usage:
//   npm run build
//   DATABASE_URL=postgres://... node scripts/migrate-to-firestore.mjs --dry-run [--tables=a,b]
//   node scripts/migrate-to-firestore.mjs --dry-run   # empty synthetic PGlite source
//
// Prints the redacted manifest JSON (counts + hashes, no row values).
import { randomUUID } from 'node:crypto';
import { createPgDb, createPgliteDb } from '../build/db.js';
import { migrate } from '../build/migrations.js';
import { parseMigrateCliArgs } from '../build/migrate/cliArgs.js';
import { dryRun } from '../build/migrate/manifest.js';

let tables;
try {
  ({ tables } = parseMigrateCliArgs(process.argv.slice(2)));
} catch (err) {
  console.error(err.message);
  process.exit(2);
}

let db;
if (process.env.DATABASE_URL) {
  if (!process.env.SOURCE_SNAPSHOT) {
    // Table-by-table reads with no snapshot: a live source can tear
    // mid-run and produce a manifest matching no single point in time.
    console.error(
      'warning: DATABASE_URL without SOURCE_SNAPSHOT — source is not pinned; ' +
        'the manifest may be torn if the source changes during the run (plan §8.1)',
    );
  }
  db = createPgDb({ url: process.env.DATABASE_URL, allowExitOnIdle: true });
} else {
  // Synthetic empty source: proves the checklist/registry against a freshly
  // migrated schema with no production data involved.
  db = await createPgliteDb();
  await migrate(db);
}

try {
  const manifest = await dryRun(db, {
    runId: randomUUID(),
    fencingToken: randomUUID(),
    sourceSnapshot: process.env.SOURCE_SNAPSHOT ?? undefined,
    tables,
  });
  console.log(JSON.stringify(manifest, null, 2));
} catch (err) {
  console.error(err.message);
  process.exitCode = 2;
} finally {
  await db.close();
}
