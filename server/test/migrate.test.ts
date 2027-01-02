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
  SENTINEL_COLLECTIONS,
  assertExpectedCatalog,
  assertSweepAllowed,
  dryRun,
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
    expect(MAPPERS).toHaveLength(59);
    expect(SENTINEL_COLLECTIONS).toContain('royaltyStorePurchases');
    expect(SENTINEL_COLLECTIONS).toHaveLength(15);
  });

  it('doc paths are deterministic for the same row', () => {
    const users = MAPPERS.find((m) => m.table === 'users')!;
    const row = { id: 'u-1', neighbor_code: 'ABC123' };
    expect(users.docPath(row)).toBe('users/u-1');
    expect(users.docPath(row)).toBe(users.docPath({ ...row }));
    expect(users.sentinels!(row)).toEqual([{ path: 'neighborCodes/ABC123', owner: 'u-1' }]);
  });
});

describe('dry-run manifest', () => {
  it('is idempotent: re-run over same source yields identical manifest hash', async () => {
    const user = await seedUser('Dry Run');
    await db.query(
      "INSERT INTO credit_ledger (user_id, kind, amount_cents, ref, created_at) VALUES ($1, 'pack', 300, 'r1', $2)",
      [user.id, NOW],
    );
    const a = await dryRun(db, { runId: 'run-a', fencingToken: 'tok-a' });
    const b = await dryRun(db, { runId: 'run-b', fencingToken: 'tok-b' });
    expect(b.manifestHash).toBe(a.manifestHash);
    expect(a.tables).toHaveLength(59);
    expect(a.totals.rows).toBeGreaterThanOrEqual(2);
    expect(a.collections.users).toBeGreaterThanOrEqual(1);
    expect(a.collections.neighborCodes).toBe(a.tables.find((t) => t.table === 'users')!.rows);
    const ledger = a.tables.find((t) => t.table === 'credit_ledger')!;
    expect(ledger.plannedDocs).toBe(ledger.rows);
    expect(ledger.hashRollup).toMatch(/^[0-9a-f]{64}$/);
  });

  it('redacts secrets: raw Apple refresh token never appears in the manifest', async () => {
    const user = await seedUser('Secret Holder');
    const token = `apple-refresh-${randomUUID()}`;
    await db.query(
      'INSERT INTO user_identities (provider, provider_sub, user_id, created_at, apple_refresh_token) VALUES ($1, $2, $3, $4, $5)',
      ['apple', `sub-${user.id}`, user.id, NOW, token],
    );
    const manifest = await dryRun(db, { runId: 'run-secret', fencingToken: 'tok' });
    expect(JSON.stringify(manifest)).not.toContain(token);
    expect(JSON.stringify(manifest)).not.toContain('Secret Holder');
  });

  it('run fencing: stale token and partial runs may never sweep', async () => {
    const full = await dryRun(db, { runId: 'run-full', fencingToken: 'tok-full' });
    expect(() =>
      assertSweepAllowed({ manifest: full, presentedToken: 'tok-full', liveTableCount: 59 }),
    ).not.toThrow();
    expect(() =>
      assertSweepAllowed({ manifest: full, presentedToken: 'tok-stale', liveTableCount: 59 }),
    ).toThrow(/fencing token/);
    const partial = await dryRun(db, {
      runId: 'run-partial',
      fencingToken: 'tok-partial',
      tables: ['users'],
    });
    expect(partial.tables).toHaveLength(1);
    expect(() =>
      assertSweepAllowed({ manifest: partial, presentedToken: 'tok-partial', liveTableCount: 59 }),
    ).toThrow(/partial/);
  });
});

describe('independent verifier (plan §8.3)', () => {
  it('merge double-count is valid: 300 balance with 600 ledger sum passes', async () => {
    // Survivor absorbed an account: original 300 entry moved over AND a
    // merge entry added, balance 300. Ledger-sum equality would false-alarm.
    const user = await seedUser('Merged', 300, 0);
    const e1 = await db.query<{ id: string }>(
      "INSERT INTO credit_ledger (user_id, kind, amount_cents, ref, created_at) VALUES ($1, 'pack', 300, 'orig', $2) RETURNING id",
      [user.id, NOW],
    );
    const e2 = await db.query<{ id: string }>(
      "INSERT INTO credit_ledger (user_id, kind, amount_cents, ref, created_at) VALUES ($1, 'merge', 300, 'merge-1', $2) RETURNING id",
      [user.id, NOW + 1],
    );
    const target: TargetDocs = new Map([
      [`users/${user.id}`, { credit_cents: 300, creator_credit_debt_cents: 0 }],
      [
        `users/${user.id}/creditLedger/${NOW}_${e1[0].id}`,
        { legacy_id: String(e1[0].id), kind: 'pack', amount_cents: 300, ref: 'orig', created_at: NOW },
      ],
      [
        `users/${user.id}/creditLedger/${NOW + 1}_${e2[0].id}`,
        { legacy_id: String(e2[0].id), kind: 'merge', amount_cents: 300, ref: 'merge-1', created_at: NOW + 1 },
      ],
      [`neighborCodes/${user.code}`, { owner: user.id }],
    ]);
    const report = await verifyMoneyAndSentinels(db, target);
    const mine = report.mismatches.filter((m) => m.subject.includes(user.id) || m.subject.includes(user.code));
    expect(mine).toEqual([]);
  });

  it('credit/debt/ledger mismatches are reported per component', async () => {
    const user = await seedUser('Mismatch', 100, 50);
    const target: TargetDocs = new Map([
      [`users/${user.id}`, { credit_cents: 90, creator_credit_debt_cents: 0 }],
      [`neighborCodes/${user.code}`, { owner: user.id }],
    ]);
    const report = await verifyMoneyAndSentinels(db, target);
    const kinds = report.mismatches.filter((m) => m.subject.includes(user.id)).map((m) => m.kind);
    expect(kinds).toContain('credit');
    expect(kinds).toContain('debt');
  });

  it('promo exhaustion survives user deletion; counter is not rebuilt from uses', async () => {
    const user = await seedUser('Promo User');
    const code = `P${randomUUID().slice(0, 8).toUpperCase()}`;
    await db.query(
      'INSERT INTO promo_codes (code, kind, value, max_uses, uses, active, created_at) VALUES ($1, $2, 100, 1, 1, true, $3)',
      [code, 'bucks', NOW],
    );
    await db.query(
      'INSERT INTO promo_uses (code, user_id, created_at) VALUES ($1, $2, $3)',
      [code, user.id, NOW],
    );
    // Deleting the user cascades the use row away; the counter stays 1.
    await db.query('DELETE FROM users WHERE id = $1', [user.id]);
    const surviving = await db.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM promo_uses WHERE code = $1',
      [code],
    );
    expect(surviving[0].n).toBe(0);

    // Correct target: lifetime counter 1, zero surviving uses -> ok.
    const good: TargetDocs = new Map([[`promoCodes/${code}`, { uses: 1 }]]);
    const goodReport = await verifyMoneyAndSentinels(db, good);
    expect(goodReport.mismatches.filter((m) => m.subject.includes(code))).toEqual([]);

    // Rebuilt-from-uses target: counter 0 would reopen the exhausted promo.
    const bad: TargetDocs = new Map([[`promoCodes/${code}`, { uses: 0 }]]);
    const badReport = await verifyMoneyAndSentinels(db, bad);
    const badKinds = badReport.mismatches.filter((m) => m.subject.includes(code)).map((m) => m.kind);
    expect(badKinds).toEqual(['promo-lifetime-counter']);
  });

  it('sentinel owner swap is detected even though counts match', async () => {
    const a = await seedUser('Owner A');
    const b = await seedUser('Owner B');
    const target: TargetDocs = new Map([
      [`users/${a.id}`, { credit_cents: 0, creator_credit_debt_cents: 0 }],
      [`users/${b.id}`, { credit_cents: 0, creator_credit_debt_cents: 0 }],
      // swapped owners: two sentinels present, both wrong
      [`neighborCodes/${a.code}`, { owner: b.id }],
      [`neighborCodes/${b.code}`, { owner: a.id }],
    ]);
    const report = await verifyMoneyAndSentinels(db, target);
    const swaps = report.mismatches.filter(
      (m) => m.kind === 'sentinel-owner' && (m.subject.includes(a.code) || m.subject.includes(b.code)),
    );
    expect(swaps).toHaveLength(2);
  });
});

describe('runtime isolation (ratchet exclusion guard)', () => {
  it('no server runtime file imports migrate/', () => {
    const srcDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'src');
    const walk = (dir: string): string[] =>
      readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
        e.isDirectory() ? walk(join(dir, e.name)) : e.name.endsWith('.ts') ? [join(dir, e.name)] : [],
      );
    const offenders = walk(srcDir)
      .filter((f) => !f.includes(`${join('src', 'migrate')}`))
      .filter((f) => /from\s+['"][^'"]*migrate\//.test(readFileSync(f, 'utf8')));
    expect(offenders).toEqual([]);
  });
});
