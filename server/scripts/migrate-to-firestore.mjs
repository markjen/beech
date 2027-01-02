// Firestore migrator CLI (plan §8.1, #330). Skeleton: --dry-run only.
// The write path does not exist yet; anything else is refused so this can
// never be pointed at production by accident.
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
import { dryRun } from '../build/migrate/manifest.js';

const args = process.argv.slice(2);
if (!args.includes('--dry-run')) {
  console.error('refusing: only --dry-run exists in the migrator skeleton (plan §8, #330)');
  process.exit(2);
}
const tablesArg = args.find((a) => a.startsWith('--tables='));
const tables = tablesArg ? tablesArg.slice('--tables='.length).split(',').filter(Boolean) : undefined;

let db;
if (process.env.DATABASE_URL) {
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
} finally {
  await db.close();
}
