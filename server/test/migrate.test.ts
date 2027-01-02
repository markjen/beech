// Firestore migrator skeleton (plan §8, #330): catalog checklist against a
// migrated PGlite DB, registry completeness, dry-run manifest idempotency
// and redaction, run fencing, and the independent verifier's money rules
// (merge ledger double-count is valid, promo lifetime counter survives
// user deletion, sentinel owner swap is detected).
import { randomUUID } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Db } from '../src/db.js';
import {
  EXPECTED_CATALOG,
  MAPPERS,
  MAPPER_BY_TABLE,
  SENTINEL_COLLECTIONS,
  assertExpectedCatalog,
  assertSweepAllowed,
  canonicalDoc,
  docHash,
  dryRun,
  parseMigrateCliArgs,
  readCatalog,
  verifyMoneyAndSentinels,
  type TargetDocs,
} from '../src/migrate/index.js';
import { openTestDb } from './testDb.js';

let db: Db;
beforeAll(async () => {
  db = await openTestDb();
});
afterAll(async () => {
  await db.close();
});

const NOW = 1_700_000_000_000;

async function seedUser(name: string, credit = 0, debt = 0): Promise<{ id: string; code: string }> {
  const id = randomUUID();
  const code = id.replace(/[^a-z0-9]/gi, '').slice(0, 6).toUpperCase();
  await db.query(
    'INSERT INTO users (id, provider, provider_sub, name, neighbor_code, created_at, credit_cents, creator_credit_debt_cents) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)',
    [id, 'dev', id, name, code, NOW, credit, debt],
  );
  return { id, code };
}

describe('catalog checklist (plan §1.1, §8.1)', () => {
  it('matches expected counts on a migrated DB, flagged tables excluded', async () => {
    const catalog = await readCatalog(db);
    expect(catalog.totals).toEqual(EXPECTED_CATALOG);
    expect(() => assertExpectedCatalog(catalog)).not.toThrow();
    const flagged = catalog.tables.filter((t) => t.flagged).map((t) => t.name);
    expect(flagged.sort()).toEqual(['beaches_v1', 'schema_migrations']);
    for (const t of catalog.tables.filter((t) => !t.flagged)) {
      expect(t.primaryKey.length, t.name).toBeGreaterThan(0);
    }
  });

  it('registry covers exactly the live tables, sentinels match Appendix B', async () => {
    const catalog = await readCatalog(db);
    const live = catalog.tables.filter((t) => !t.flagged).map((t) => t.name).sort();
    expect(MAPPERS.map((m) => m.table).sort()).toEqual(live);
    expect(MAPPERS).toHaveLength(66);
