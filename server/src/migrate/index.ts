// Firestore migrator skeleton (plan §8, #330): catalog checklist, mapper
// registry, dry-run manifest, independent verifier. No write path yet —
// see README.md in this directory for resume/fencing semantics.
export {
  EXPECTED_CATALOG,
  FLAGGED_TABLES,
  assertExpectedCatalog,
  readCatalog,
  type Catalog,
  type CatalogTable,
} from './catalog.js';
export {
  MAPPERS,
  MAPPER_BY_TABLE,
  SENTINEL_COLLECTIONS,
  canonicalDoc,
  docHash,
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
  verifyMoneyAndSentinels,
  type Mismatch,
  type TargetDocs,
  type VerifyReport,
} from './verify.js';
