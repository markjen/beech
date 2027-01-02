// Firestore migrator (plan §8, #330): catalog checklist, mapper registry,
// dry-run manifest, streaming write path with run fencing, independent
// verifier. Offline tooling only — no runtime file imports this (guarded
// by test/migrate.test.ts). See README.md in this directory.
export {
  EXPECTED_CATALOG,
  FLAGGED_TABLES,
  assertExpectedCatalog,
  readCatalog,
  type Catalog,
  type CatalogTable,
} from './catalog.js';
export {
  parseMigrateCliArgs,
  MIGRATE_CLI_USAGE,
  type MigrateCliArgs,
  type MigrateMode,
} from './cliArgs.js';
export {
  MAPPERS,
  MAPPER_BY_TABLE,
  SENTINEL_COLLECTIONS,
  blobBytes,
  canonicalDoc,
  canonicalValue,
  docHash,
  targetSubcollections,
  type PlannedSentinel,
  type Row,
  type TableMapper,
} from './registry.js';
export {
  assertSweepAllowed,
  dryRun,
  type DryRunManifest,
  type DryRunOptions,
  type TablePlan,
} from './manifest.js';
export {
  FirestoreMigrationTarget,
  MemoryMigrationTarget,
  bulkWriterShouldRetry,
  STAGING_PROJECT_ALLOWLIST,
  assertStagingTarget,
  type DocData,
  type MigrationTarget,
  type PlannedDoc,
} from './target.js';
export { rowToDocs } from './transform.js';
export {
  isApplierPath,
  migrateCopy,
  type MigrateCopyOptions,
  type MigrateCopyResult,
} from './write.js';
export {
  COMPOSITE_INDEXES,
  REHEARSAL_DATABASE_PATTERN,
  REHEARSAL_PROJECT,
  SINGLE_FIELD_INDEX_NOTES,
  TTL_POLICIES,
  assertRehearsalCloudGuard,
  rehearsalCloudPlan,
  type CompositeIndex,
  type RehearsalTiming,
} from './rehearsal.js';
export {
  redactedReport,
  verifyMigration,
  verifyMoneyAndSentinels,
  type Mismatch,
  type TargetDocs,
  type VerifyReport,
} from './verify.js';
