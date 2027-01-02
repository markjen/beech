// Firestore migrator CLI (plan §8.1/§8.3, #330).
//
// Modes (exactly one, explicit):
//   --dry-run [--tables=a,b]
//       Plan every doc, write nothing, print the redacted manifest.
//   --write --project=beech-staging --database=<named-db>
//       [--tables=a,b] [--wipe-first | --force-restart] [--page-size=N]
//       Streaming full copy to a named staging database, then the
//       independent verifier; prints the redacted manifest + report.
//   --verify --project=beech-staging --database=<named-db>
//       Reconcile an existing target against the source; redacted report.
//
// Write/verify targets are allowlisted to staging projects with named
// databases (src/migrate/target.ts): beech-prod and '(default)' are
// refused before any client is constructed. There is no production mode;
// removing that guard is the Stage 5 / D15 cutover decision.
//
// Source: DATABASE_URL (warns unless SOURCE_SNAPSHOT pins the image), or
// an empty synthetic PGlite source when DATABASE_URL is unset. The fencing
// token is generated per invocation and never printed (only its hash
// lands in the manifest/target meta).
//
// --write warnings (also printed at runtime): post-copy verification
// runs OUTSIDE the copy's REPEATABLE READ snapshot, so against a live
// source it can report drift that is really source movement — verify
// against the pinned snapshot. And a production snapshot copies live
// credentials (Apple refresh tokens, push endpoints/keys, edit-session
// tokens) into the staging database: within the plan's D13 boundary,
// but the staging target must be handled as credential-bearing.
//
// Usage:
//   npm run build
//   node scripts/migrate-to-firestore.mjs --dry-run
//   DATABASE_URL=postgres://... SOURCE_SNAPSHOT=clone-2027-01-02 \
//     node scripts/migrate-to-firestore.mjs --write \
//       --project=beech-staging --database=fs-rehearsal-20270102 --wipe-first
import { randomUUID } from 'node:crypto';
import { createPgDb, createPgliteDb } from '../build/db.js';
import { migrate } from '../build/migrations.js';
import { parseMigrateCliArgs } from '../build/migrate/cliArgs.js';
import { dryRun } from '../build/migrate/manifest.js';
import { FirestoreMigrationTarget } from '../build/migrate/target.js';
import { migrateCopy } from '../build/migrate/write.js';
import { GcsBlobStore } from '../build/store/blobStore.js';
import { redactedReport, verifyMigration } from '../build/migrate/verify.js';

let args;
try {
  args = parseMigrateCliArgs(process.argv.slice(2));
} catch (err) {
  console.error(err.message);
  process.exit(2);
}

let db;
if (process.env.DATABASE_URL) {
  if (!process.env.SOURCE_SNAPSHOT) {
    // Table-by-table reads with no pinned image: the copy reads one
    // REPEATABLE READ snapshot, but a live source still moves between
    // rehearsals, so runs are not comparable point-in-time copies.
    console.error(
      'warning: DATABASE_URL without SOURCE_SNAPSHOT — source is not a pinned image; ' +
        'prefer a restored backup/clone for rehearsals (plan §8.1)',
    );
  }
  db = createPgDb({ url: process.env.DATABASE_URL, allowExitOnIdle: true });
} else {
  // Synthetic empty source: proves the checklist/registry/copy against a
  // freshly migrated schema with no production data involved.
  db = await createPgliteDb();
  await migrate(db);
}

try {
  if (args.mode === 'dry-run') {
    const manifest = await dryRun(db, {
      runId: randomUUID(),
      fencingToken: randomUUID(),
      sourceSnapshot: process.env.SOURCE_SNAPSHOT ?? undefined,
      tables: args.tables,
    });
    console.log(JSON.stringify(manifest, null, 2));
  } else {
    const target = await FirestoreMigrationTarget.open(args.project, args.database);
    if (args.mode === 'write') {
      console.error(
        'warning: --write verification runs after the copy, outside its snapshot; ' +
          'against a live source, reported drift may be source movement — prefer a pinned SOURCE_SNAPSHOT',
      );
      if (process.env.DATABASE_URL) {
        console.error(
          'warning: copying from DATABASE_URL writes live credentials (Apple refresh tokens, ' +
            'push endpoints/keys, edit-session tokens) into the staging target; treat it as credential-bearing (plan D13)',
        );
      }
      const blobStore = args.blobBucket ? new GcsBlobStore(args.blobBucket) : undefined;
      if (!blobStore) {
        console.error(
          'warning: no --blob-bucket: blob refs land with generation null and objects are not uploaded',
        );
      }
      const result = await migrateCopy(db, target, {
        blobStore,
        runId: randomUUID(),
        fencingToken: randomUUID(),
        sourceSnapshot: process.env.SOURCE_SNAPSHOT ?? undefined,
        tables: args.tables,
        pageSize: args.pageSize,
        wipeFirst: args.wipeFirst,
        forceRestart: args.forceRestart,
      });
      console.log(JSON.stringify(result.manifest, null, 2));
      console.error(
        `wrote ${result.docsWritten} docs (${result.derivedDocs} derived merges), ` +
          `swept ${result.docsDeleted}, blobs ${result.blobs.count} (${result.blobs.bytes} bytes, ${result.blobs.uploaded} uploaded)`,
      );
      if (!args.tables) {
        const report = await verifyMigration(db, await target.scan(), { blobStore });
        console.log(JSON.stringify(redactedReport(report), null, 2));
        if (!report.ok) process.exitCode = 3;
      }
    } else {
      const blobStore = args.blobBucket ? new GcsBlobStore(args.blobBucket) : undefined;
      const report = await verifyMigration(db, await target.scan(), { blobStore });
      console.log(JSON.stringify(redactedReport(report), null, 2));
      if (!report.ok) process.exitCode = 3;
    }
  }
} catch (err) {
  console.error(err.message);
  process.exitCode = 2;
} finally {
  await db.close();
}
