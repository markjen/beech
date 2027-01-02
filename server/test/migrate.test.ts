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
  MemoryMigrationTarget,
  SENTINEL_COLLECTIONS,
  assertExpectedCatalog,
  assertStagingTarget,
  assertSweepAllowed,
  bulkWriterShouldRetry,
  canonicalDoc,
  docHash,
  dryRun,
  isApplierPath,
  migrateCopy,
  parseMigrateCliArgs,
  readCatalog,
  redactedReport,
  rowToDocs,
  targetSubcollections,
  verifyMigration,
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
    expect(a.tables).toHaveLength(66);
    expect(a.totals.rows).toBeGreaterThanOrEqual(2);
    expect(a.collections.users).toBeGreaterThanOrEqual(1);
    expect(a.collections.neighborCodes).toBe(a.tables.find((t) => t.table === 'users')!.rows);
    const ledger = a.tables.find((t) => t.table === 'credit_ledger')!;
    expect(ledger.plannedDocs).toBe(ledger.rows);
    // plannedDocs is unique planned paths; no collisions -> equals rows,
    // except copy:false shadow tables (counted/hashed, never copied).
    for (const t of a.tables) {
      const mapper = MAPPER_BY_TABLE.get(t.table)!;
      expect(t.plannedDocs, t.table).toBe(mapper.copy === false ? 0 : t.rows);
    }
    expect(a.collections.shadowMeta).toBeUndefined();
    expect(a.collections.shadowReceipts).toBeUndefined();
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
      assertSweepAllowed({ manifest: full, presentedToken: 'tok-full', liveTableCount: 66 }),
    ).not.toThrow();
    expect(() =>
      assertSweepAllowed({ manifest: full, presentedToken: 'tok-stale', liveTableCount: 66 }),
    ).toThrow(/fencing token/);
    const partial = await dryRun(db, {
      runId: 'run-partial',
      fencingToken: 'tok-partial',
      tables: ['users'],
    });
    expect(partial.tables).toHaveLength(1);
    expect(() =>
      assertSweepAllowed({ manifest: partial, presentedToken: 'tok-partial', liveTableCount: 66 }),
    ).toThrow(/partial/);
  });

  it('NULL reporter/feeder rows (ON DELETE SET NULL) get unique fallback paths', async () => {
    const owner = await seedUser('Null Path Owner');
    const doomed = await seedUser('Null Path Doomed');
    const beachId = randomUUID();
    const beachCode = beachId.replace(/[^a-z0-9]/gi, '').slice(0, 6).toUpperCase();
    await db.query(
      'INSERT INTO beach (id, owner_id, code, name, home, created_at) VALUES ($1, $2, $3, $4, false, $5)',
      [beachId, owner.id, beachCode, 'null-path', NOW],
    );
    const note = await db.query<{ id: string }>(
      'INSERT INTO notes (from_id, to_id, beach_id, body, created_at) VALUES ($1, $2, $3, $4, $5) RETURNING id',
      [owner.id, owner.id, beachId, 'report me', NOW],
    );
    try {
      // Two reports on one note: one by the doomed user, one already NULL.
      // The unique index permits multiple NULL-reporter rows per note, so
      // after deletion both are NULL and must not collide.
      await db.query(
        'INSERT INTO reports (reporter_id, note_id, reason, created_at) VALUES ($1, $2, $3, $4)',
        [doomed.id, note[0].id, 'spam', NOW],
      );
      await db.query(
        'INSERT INTO reports (reporter_id, note_id, reason, created_at) VALUES (NULL, $1, $2, $3)',
        [note[0].id, 'spam', NOW],
      );
      await db.query(
        'INSERT INTO pet_feed_log (beach_id, feeder_id, feeder_name, fed_at) VALUES ($1, $2, $3, $4), ($1, $2, $3, $5)',
        [beachId, doomed.id, 'doomed', NOW, NOW + 1],
      );
      await db.query('DELETE FROM users WHERE id = $1', [doomed.id]);

      const manifest = await dryRun(db, {
        runId: 'run-null-paths',
        fencingToken: 'tok',
        tables: ['reports', 'pet_feed_log'],
      });
      for (const t of manifest.tables) expect(t.plannedDocs).toBe(t.rows);
      expect(manifest.tables.find((t) => t.table === 'reports')!.rows).toBeGreaterThanOrEqual(2);

      // Mapper-level: distinct legacy ids -> distinct paths, deterministic.
      const reports = MAPPERS.find((m) => m.table === 'reports')!;
      const a = reports.docPath({ id: 1, reporter_id: null, note_id: 7 });
      expect(a).not.toBe(reports.docPath({ id: 2, reporter_id: null, note_id: 7 }));
      expect(a).toBe(reports.docPath({ id: 1, reporter_id: null, note_id: 7 }));
      const feed = MAPPERS.find((m) => m.table === 'pet_feed_log')!;
      expect(feed.docPath({ id: 9, beach_id: 'b1', feeder_id: null, fed_at: NOW })).toContain(
        'deleted_9',
      );
    } finally {
      await db.query('DELETE FROM reports WHERE note_id = $1', [note[0].id]);
      await db.query('DELETE FROM pet_feed_log WHERE beach_id = $1', [beachId]);
      await db.query('DELETE FROM notes WHERE id = $1', [note[0].id]);
      await db.query('DELETE FROM beach WHERE id = $1', [beachId]);
      await db.query('DELETE FROM users WHERE id = $1', [owner.id]);
    }
  });

  it('manifest carries only the fencing token hash, never the raw token', async () => {
    const manifest = await dryRun(db, {
      runId: 'run-fencing-hash',
      fencingToken: 'super-secret-fencing-token',
      tables: ['users'],
    });
    expect(JSON.stringify(manifest)).not.toContain('super-secret-fencing-token');
    expect(manifest.fencingTokenHash).toMatch(/^[0-9a-f]{64}$/);
  });

  it('secret policy covers edit-session tokens and push endpoints', () => {
    expect(MAPPERS.find((m) => m.table === 'edit_sessions')!.secretColumns).toContain('token');
    expect(MAPPERS.find((m) => m.table === 'push_subscriptions')!.secretColumns).toContain(
      'endpoint',
    );
  });
});

describe('dry-run guards: collisions, schema, table filter', () => {
  it('duplicate planned doc paths throw, listing the collision', async () => {
    const user = await seedUser('Collision');
    const beachId = randomUUID();
    const code = beachId.replace(/[^a-z0-9]/gi, '').slice(0, 6).toUpperCase();
    await db.query(
      'INSERT INTO beach (id, owner_id, code, name, home, created_at) VALUES ($1, $2, $3, $4, false, $5)',
      [beachId, user.id, code, '', NOW],
    );
    try {
      // pet_feed_log doc id is beach+fed_at+feeder: two rows, one path.
      for (let i = 0; i < 2; i++) {
        await db.query(
          'INSERT INTO pet_feed_log (beach_id, feeder_id, feeder_name, fed_at) VALUES ($1, $2, $3, $4)',
          [beachId, user.id, 'Collision', NOW],
        );
      }
      await expect(
        dryRun(db, { runId: 'run-collide', fencingToken: 'tok', tables: ['pet_feed_log'] }),
      ).rejects.toThrow(/collisions[\s\S]*petFeedLog/);
    } finally {
      await db.query('DELETE FROM pet_feed_log WHERE beach_id = $1', [beachId]);
      await db.query('DELETE FROM beach WHERE id = $1', [beachId]);
      await db.query('DELETE FROM users WHERE id = $1', [user.id]);
    }
  });

  it('conflicting sentinel owners throw, listing the sentinel', async () => {
    const user = await seedUser('Sentinel Collision');
    const beachId = randomUUID();
    const code = beachId.replace(/[^a-z0-9]/gi, '').slice(0, 6).toUpperCase();
    await db.query(
      'INSERT INTO beach (id, owner_id, code, name, home, created_at) VALUES ($1, $2, $3, $4, false, $5)',
      [beachId, user.id, code, '', NOW],
    );
    try {
      // Two auto checkpoints claiming the same origin slot, different owners.
      for (let i = 0; i < 2; i++) {
        await db.query(
          `INSERT INTO checkpoints (id, owner_id, name, kind, source, origin_beach_id, nx, ny, sand, bytes, objects, created_at)
           VALUES ($1, $2, 'auto', 'auto', 'beach', $3, 1, 1, $4, 1, 0, $5)`,
          [randomUUID(), user.id, beachId, new Uint8Array([1]), NOW],
        );
      }
      await expect(
        dryRun(db, { runId: 'run-sentinel', fencingToken: 'tok', tables: ['checkpoints'] }),
      ).rejects.toThrow(/conflicting sentinel owners[\s\S]*checkpointSlots|checkpointSlots[\s\S]*conflicting sentinel owners/);
    } finally {
      await db.query('DELETE FROM checkpoints WHERE owner_id = $1', [user.id]);
      await db.query('DELETE FROM beach WHERE id = $1', [beachId]);
      await db.query('DELETE FROM users WHERE id = $1', [user.id]);
    }
  });

  it('opts.schema mismatching current_schema fails loudly', async () => {
    const current = (await db.query<{ s: string }>('SELECT current_schema() AS s'))[0].s;
    await expect(
      dryRun(db, { runId: 'run-schema', fencingToken: 'tok', schema: `${current}_nope` }),
    ).rejects.toThrow(/schema mismatch/);
    const ok = await dryRun(db, {
      runId: 'run-schema-ok',
      fencingToken: 'tok',
      schema: current,
      tables: ['users'],
    });
    expect(ok.tables).toHaveLength(1);
  });

  it('unknown or empty tables filter fails instead of planning less', async () => {
    await expect(
      dryRun(db, { runId: 'r', fencingToken: 't', tables: ['userz'] }),
    ).rejects.toThrow(/unknown table.*userz/);
    await expect(
      dryRun(db, { runId: 'r', fencingToken: 't', tables: ['users', 'schema_migrations'] }),
    ).rejects.toThrow(/unknown table.*schema_migrations/);
    await expect(dryRun(db, { runId: 'r', fencingToken: 't', tables: [] })).rejects.toThrow(
      /empty/,
    );
  });
});

describe('CLI args', () => {
  it('accepts --dry-run with optional --tables', () => {
    expect(parseMigrateCliArgs(['--dry-run'])).toMatchObject({ mode: 'dry-run', tables: undefined });
    expect(parseMigrateCliArgs(['--dry-run', '--tables=users,beach'])).toMatchObject({
      mode: 'dry-run',
      tables: ['users', 'beach'],
    });
  });
  it('accepts explicit staging write/verify targets', () => {
    expect(
      parseMigrateCliArgs(['--write', '--project=beech-staging', '--database=fs-rehearsal-1', '--wipe-first']),
    ).toMatchObject({ mode: 'write', project: 'beech-staging', database: 'fs-rehearsal-1', wipeFirst: true });
    expect(parseMigrateCliArgs(['--verify', '--project=beech-staging', '--database=fs-rehearsal-1'])).toMatchObject({
      mode: 'verify',
    });
  });
  it('refuses prod, non-allowlisted projects, and the default database', () => {
    expect(() => parseMigrateCliArgs(['--write', '--project=beech-prod', '--database=fs-x'])).toThrow(/beech-prod/);
    expect(() => parseMigrateCliArgs(['--write', '--project=someone-else', '--database=fs-x'])).toThrow(/allowlisted/);
    expect(() => parseMigrateCliArgs(['--write', '--project=beech-staging', '--database=(default)'])).toThrow(
      /\(default\)/,
    );
    expect(() => parseMigrateCliArgs(['--write', '--database=fs-x'])).toThrow(/--project is required/);
    expect(() => parseMigrateCliArgs(['--verify', '--project=beech-staging'])).toThrow(/--database is required/);
    expect(() => assertStagingTarget('beech-prod', 'fs-x')).toThrow(/Stage 5/);
  });
  it('rejects unknown flags, positionals, and malformed combinations', () => {
    expect(() => parseMigrateCliArgs(['--dry-run', '--wipe'])).toThrow(/unknown argument: --wipe/);
    expect(() => parseMigrateCliArgs(['--dry-run', 'users'])).toThrow(/unknown argument/);
    expect(() => parseMigrateCliArgs(['--tables=users'])).toThrow(/explicit mode/);
    expect(() => parseMigrateCliArgs([])).toThrow(/explicit mode/);
    expect(() => parseMigrateCliArgs(['--dry-run', '--tables='])).toThrow(/--tables/);
    expect(() => parseMigrateCliArgs(['--dry-run', '--tables=users,'])).toThrow(/--tables/);
    expect(() => parseMigrateCliArgs(['--dry-run', '--tables=users', '--tables=beach'])).toThrow(
      /duplicate --tables/,
    );
    expect(() => parseMigrateCliArgs(['--dry-run', '--dry-run'])).toThrow(/duplicate mode/);
    expect(() => parseMigrateCliArgs(['--dry-run', '--write'])).toThrow(/duplicate mode/);
    expect(() => parseMigrateCliArgs(['--dry-run', '--project=beech-staging'])).toThrow(/no target flags/);
    expect(() =>
      parseMigrateCliArgs(['--verify', '--project=beech-staging', '--database=fs-x', '--wipe-first']),
    ).toThrow(/copy flags do not apply/);
    expect(() =>
      parseMigrateCliArgs([
        '--write', '--project=beech-staging', '--database=fs-x', '--wipe-first', '--force-restart',
      ]),
    ).toThrow(/alternatives/);
  });
});

describe('canonicalDoc', () => {
  const beach = MAPPER_BY_TABLE.get('beach')!;
  it('nested JSONB key order does not change the hash; array order does', () => {
    const a = { id: 'b1', items: { shell: 2, meta: { z: 1, a: [{ y: 2, x: 1 }] } } };
    const b = { items: { meta: { a: [{ x: 1, y: 2 }], z: 1 }, shell: 2 }, id: 'b1' };
    expect(docHash(beach, a)).toBe(docHash(beach, b));
    expect(canonicalDoc(beach, a)).toEqual(canonicalDoc(beach, b));
    const reordered = { id: 'b1', items: { shell: 2, meta: { z: 1, a: [{ y: 2, x: 1 }, 3] } } };
    expect(docHash(beach, reordered)).not.toBe(docHash(beach, a));
  });
  it('string-form blob hashes content bytes, not the text representation', () => {
    const bytes = Buffer.from([0x00, 0xff, 0x10]);
    const fromBuffer = canonicalDoc(beach, { id: 'b1', sand: bytes });
    const fromHexText = canonicalDoc(beach, { id: 'b1', sand: '\\x00ff10' });
    const fromJsonBuffer = canonicalDoc(beach, {
      id: 'b1',
      sand: { type: 'Buffer', data: [0, 255, 16] },
    });
    expect(fromHexText).toEqual(fromBuffer);
    expect(fromJsonBuffer).toEqual(fromBuffer);
    expect((fromBuffer.sand as { bytes: number }).bytes).toBe(3);
    expect(() => canonicalDoc(beach, { id: 'b1', sand: 'not-hex-text' })).toThrow(/non-hex/);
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
      [`users/${user.id}`, { creditCents: 300, debtCents: 0 }],
      [
        `users/${user.id}/creditLedger/${NOW}_${e1[0].id}`,
        { legacyId: Number(e1[0].id), kind: 'pack', amountCents: 300, ref: 'orig', createdAt: NOW },
      ],
      [
        `users/${user.id}/creditLedger/${NOW + 1}_${e2[0].id}`,
        { legacyId: Number(e2[0].id), kind: 'merge', amountCents: 300, ref: 'merge-1', createdAt: NOW + 1 },
      ],
      [`neighborCodes/${user.code}`, { owner: user.id, userId: user.id }],
    ]);
    const report = await verifyMoneyAndSentinels(db, target);
    const mine = report.mismatches.filter((m) => m.subject.includes(user.id) || m.subject.includes(user.code));
    expect(mine).toEqual([]);
  });

  it('credit/debt/ledger mismatches are reported per component', async () => {
    const user = await seedUser('Mismatch', 100, 50);
    const target: TargetDocs = new Map([
      [`users/${user.id}`, { creditCents: 90, debtCents: 0 }],
      [`neighborCodes/${user.code}`, { owner: user.id, userId: user.id }],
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
      [`users/${a.id}`, { creditCents: 0, debtCents: 0 }],
      [`users/${b.id}`, { creditCents: 0, debtCents: 0 }],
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

describe('write path rehearsal (plan §8.1/§8.3)', () => {
  it('streaming copy to the fake verifies (partial §8.3), re-runs idempotently, and redacts', async () => {
    const owner = await seedUser('Rehearsal Owner', 300, 50);
    const guest = await seedUser('Rehearsal Guest', 0, 0);
    const beachId = randomUUID();
    const beachCode = beachId.replace(/[^a-z0-9]/gi, '').slice(0, 6).toUpperCase();
    const sand = Buffer.from([1, 2, 3, 4, 5]);
    await db.query(
      'INSERT INTO beach (id, owner_id, code, name, home, on_shore, sand, created_at) VALUES ($1, $2, $3, $4, true, true, $5, $6)',
      [beachId, owner.id, beachCode, 'rehearsal', sand, NOW],
    );
    await db.query('INSERT INTO favorites (user_id, beach_id, created_at) VALUES ($1, $2, $3)', [
      guest.id, beachId, NOW,
    ]);
    await db.query('INSERT INTO star_first (user_id, beach_id, at) VALUES ($1, $2, $3)', [
      guest.id, beachId, NOW,
    ]);
    await db.query('INSERT INTO blocks (blocker_id, blocked_id, created_at) VALUES ($1, $2, $3)', [
      owner.id, guest.id, NOW,
    ]);
    // Fold inbox row (unread, blocked actor -> excluded from unread count)
    // plus a plain unread row from nobody (counts).
    await db.query(
      "INSERT INTO inbox (user_id, kind, actor_id, beach_id, count, day, created_at) VALUES ($1, 'star', $2, $3, 2, '2023-11-14', $4)",
      [owner.id, guest.id, beachId, NOW],
    );
    await db.query(
      "INSERT INTO inbox (user_id, kind, count, created_at) VALUES ($1, 'system', 1, $2)",
      [owner.id, NOW + 1],
    );
    await db.query(
      "INSERT INTO inventory (user_id, item_id, quantity, source, acquired_at, unit_cents) VALUES ($1, 'shell', 7, 'pull', $2, 10)",
      [owner.id, NOW],
    );
    await db.query(
      "INSERT INTO credit_ledger (user_id, kind, amount_cents, ref, created_at) VALUES ($1, 'pack', 300, 'r1', $2)",
      [owner.id, NOW],
    );
    const secret = `apple-refresh-${randomUUID()}`;
    await db.query(
      'INSERT INTO user_identities (provider, provider_sub, user_id, created_at, apple_refresh_token) VALUES ($1, $2, $3, $4, $5)',
      ['apple', `sub-${owner.id}`, owner.id, NOW, secret],
    );
    await db.query(
      'INSERT INTO checkpoints (id, owner_id, name, kind, source, origin_beach_id, nx, ny, sand, bytes, objects, created_at) VALUES ($1, $2, $3, $4, $5, $6, 1, 1, $7, 3, 0, $8)',
      [randomUUID(), owner.id, 'auto', 'auto', 'beach', beachId, Buffer.from([9, 9, 9]), NOW],
    );
    // Command receipt with result JSONB: Firestore replay reads delta.
    await db.query(
      `INSERT INTO command_receipts (user_id, request_id, op, payload_digest, result, created_at)
       VALUES ($1, $2, 'money.credit', 'digest-1', '{"delta": 42}'::jsonb, $3)`,
      [owner.id, randomUUID(), NOW],
    );
    // Deletion job + system-message fan-out fields (migration 63).
    await db.query(
      `INSERT INTO deletion_jobs (id, kind, target_id, state, step, batches, detail, created_at, updated_at, completed_at)
       VALUES ($1, 'user', $2, 'done', 'cascade', 1, '{}'::jsonb, $3, $3, $3)
       ON CONFLICT (id) DO NOTHING`,
      [`user:${guest.id}`, guest.id, NOW],
    );
    await db.query(
      `INSERT INTO system_messages (day, request_id, text, created_by, created_at, state, cursor_user_id, recipients)
       VALUES ('2023-11-14', $1, 'hello shore', 'admin', $2, 'done', $3, 2)
       ON CONFLICT (day) DO NOTHING`,
      [randomUUID(), NOW, owner.id],
    );
    // Shadow journal row: must NOT be copied over applier receipts.
    await db.query(
      `INSERT INTO shadow_commands (seq, command, version, ctx, args, result_digest, effect_digest, created_at)
       VALUES (900001, 'money.credit', 1, '{}'::jsonb, '{}'::jsonb, 'r', 'e', $1)
       ON CONFLICT (seq) DO NOTHING`,
      [NOW],
    );

    // Runtime-shape fixtures (PR #374 re-review): comment, submissions
    // with/without preview, steam orders, purchase + royalty parties.
    const commentId = randomUUID();
    await db.query(
      'INSERT INTO item_comments (id, item_id, user_id, body, created_at) VALUES ($1, $2, $3, $4, $5)',
      [commentId, 'rehearsal-item', guest.id, 'nice beach', NOW],
    );
    const submissionWithPreview = randomUUID();
    const submissionNoPreview = randomUUID();
    const insertSubmission = async (id: string, slug: string, preview: Buffer | null) => {
      await db.query(
        `INSERT INTO item_submissions
           (id, submitter_user_id, submitter_beach_code, name, slug, behavior, size_min, size_max,
            proposed_price_cents, proposed_frequency,
            asset_format, asset_filename, asset_mime, asset_bytes, asset_size,
            preview_mime, preview_bytes, terms_accepted, terms_version, terms_accepted_at,
            created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, 'fixed', 1, 2, 100, 'common',
                 'beech-json', 'a.json', 'application/json',
                 $6, 3, $7, $8, true, 'v1', $9, $9, $9)`,
        [id, owner.id, owner.code, slug, slug, Buffer.from([1, 2, 3]),
         preview ? 'image/png' : null, preview, NOW],
      );
    };
    await insertSubmission(submissionWithPreview, 'rehearsal-preview', Buffer.from([7, 7]));
    await insertSubmission(submissionNoPreview, 'rehearsal-no-preview', null);
    await db.query(
      `INSERT INTO steam_orders (order_id, user_id, steam_id, product_id, amount_cents, trans_id, created_at)
       VALUES (41001, $1, 'steam-1', 'pack', 500, 'trans-rehearsal-1', $2),
              (41002, $1, 'steam-1', 'pack', 500, NULL, $2)
       ON CONFLICT (order_id) DO NOTHING`,
      [owner.id, NOW],
    );
    const purchaseRows = await db.query<{ id: number }>(
      `INSERT INTO purchases (user_id, store, transaction_id, product_id, environment, purchased_at, granted_at)
       VALUES ($1, 'apple', $2, 'pack', 'prod', $3, $3) RETURNING id`,
      [guest.id, `txn-rehearsal-${randomUUID()}`, NOW],
    );
    await db.query(
      `INSERT INTO creator_royalties
         (submission_id, creator_user_id, buyer_user_id, product_id, purchase_ref, store_purchase_id,
          sale_price_cents, credit_cents, created_at)
       VALUES ($1, $2, $3, 'pack', $4, $5, 500, 150, $6)`,
      [submissionWithPreview, owner.id, guest.id, `ref-rehearsal-${randomUUID()}`,
       purchaseRows[0].id, NOW],
    );

    const target = new MemoryMigrationTarget();
    // pageSize 2 forces keyset streaming across many pages/batches.
    const first = await migrateCopy(db, target, {
      runId: 'rehearsal-1',
      fencingToken: 'tok-rehearsal',
      sourceSnapshot: 'synthetic-fixture',
      pageSize: 2,
      batchDocs: 5,
    });
    expect(first.docsWritten).toBeGreaterThan(10);
    expect(target.setBatches.length).toBeGreaterThan(3);
    expect(Math.max(...target.setBatches)).toBeLessThanOrEqual(10);
    expect(first.blobs.count).toBeGreaterThanOrEqual(2);

    // Runtime shapes, not snake_case rows.
    const userDoc = target.docs.get(`users/${owner.id}`)!;
    expect(userDoc.creditCents).toBe(300);
    expect(userDoc.debtCents).toBe(50);
    expect(userDoc.beachCount).toBe(1);
    expect(userDoc.unreadInboxCount).toBe(1); // blocked actor's fold excluded
    expect(userDoc.bagTotals).toEqual({ shell: 7 });
    expect(target.docs.get(`beachCodes/${beachCode}`)).toMatchObject({ beachId });
    expect(target.docs.get(`neighborCodes/${owner.code}`)).toMatchObject({ userId: owner.id });
    expect(target.docs.get(`beaches/${beachId}`)).toMatchObject({
      beach_name: 'rehearsal',
      name: 'Rehearsal Owner',
      stars: 1,
      publicEligible: true,
      saved: true,
    });
    expect(target.docs.get(`beaches/${beachId}/sand/current`)!.sand).toEqual(sand);
    const foldPaths = [...target.docs.keys()].filter((p) => p.includes('/inbox/fold_star_'));
    expect(foldPaths).toHaveLength(1);
    expect(target.docs.get(`users/${guest.id}/starFirst/${beachId}`)).toMatchObject({ active: true });
    // Identity runtime shape: sub, not providerSub.
    const identityDocs = [...target.docs.entries()].filter(
      ([p, d]) => p.startsWith('identities/apple_') && d.userId === owner.id,
    );
    expect(identityDocs).toHaveLength(1);
    expect(identityDocs[0][1].sub).toBe(`sub-${owner.id}`);
    expect(identityDocs[0][1].providerSub).toBeUndefined();
    // Receipt delta lifted for Firestore replay.
    const receiptDocs = [...target.docs.entries()].filter(([p]) => p.includes('/receipts/'));
    expect(receiptDocs.some(([, d]) => d.delta === 42)).toBe(true);
    // Shadow counter/journal never copied.
    expect([...target.docs.keys()].some((p) => p.startsWith('shadowMeta/'))).toBe(false);
    expect([...target.docs.keys()].some((p) => p.startsWith('shadowReceipts/'))).toBe(false);
    expect(target.docs.get(`deletionJobs/user_${guest.id}`)).toMatchObject({
      kind: 'user', state: 'done', step: 'cascade',
    });
    expect(target.docs.get('systemMessages/2023-11-14')).toMatchObject({
      state: 'done', cursorUserId: owner.id, recipients: 2,
    });
    // Comment runtime shape: commentId, not just id.
    const commentPath = `items/rehearsal-item/comments/${String(NOW).padStart(15, '0')}_${commentId}`;
    expect(target.docs.get(commentPath)).toMatchObject({
      commentId, userId: guest.id, body: 'nice beach', createdAt: NOW,
    });
    // Submission hasPreview mirrors preview_bytes presence.
    expect(target.docs.get(`itemSubmissions/${submissionWithPreview}`)!.hasPreview).toBe(true);
    expect(target.docs.get(`itemSubmissions/${submissionNoPreview}`)!.hasPreview).toBe(false);
    // Steam sequence seeded past the largest migrated order_id.
    expect(target.docs.get('meta/steamOrderSeq')).toEqual({ next: 41003 });

    // Independent verifier (partial §8.3 — see verify.ts header) passes.
    const report = await verifyMigration(db, await target.scan());
    expect(report.mismatches).toEqual([]);
    expect(report.ok).toBe(true);
    expect(report.sentinelsChecked).toBeGreaterThan(0);
    expect(report.collectionsChecked).toBeGreaterThan(30);
    expect(report.countersChecked).toBeGreaterThan(0);
    expect(report.blobsChecked).toBeGreaterThanOrEqual(2);

    // Redaction: manifest + redacted report carry no secret or names.
    const manifestJson = JSON.stringify(first.manifest);
    expect(manifestJson).not.toContain(secret);
    expect(manifestJson).not.toContain('Rehearsal Owner');
    expect(manifestJson).not.toContain('tok-rehearsal');
    const redacted = JSON.stringify(redactedReport(report));
    expect(redacted).not.toContain(secret);
    expect(redacted).not.toContain(owner.id);

    // Idempotent re-run: same manifest hash, sweep deletes nothing.
    const second = await migrateCopy(db, target, {
      runId: 'rehearsal-2',
      fencingToken: 'tok-rehearsal-2',
      sourceSnapshot: 'synthetic-fixture',
      pageSize: 2,
      batchDocs: 5,
    });
    expect(second.manifest.manifestHash).toBe(first.manifest.manifestHash);
    expect(second.docsDeleted).toBe(0);
    expect((await verifyMigration(db, await target.scan())).ok).toBe(true);

    // Drift is detected: counter, sentinel owner, extra doc, orphan.
    const drifted = await target.scan();
    drifted.get(`users/${owner.id}`)!.beachCount = 99;
    drifted.get(`beachCodes/${beachCode}`)!.owner = guest.id;
    drifted.get(`beachCodes/${beachCode}`)!.beachId = guest.id;
    drifted.set('users/ghost/inventory/1', { itemId: 'shell', quantity: 1 });
    drifted.get(`users/${guest.id}/starFirst/${beachId}`)!.active = false;
    delete drifted.get(commentPath)!.commentId;
    drifted.get(`itemSubmissions/${submissionWithPreview}`)!.hasPreview = false;
    drifted.get('meta/steamOrderSeq')!.next = 1;
    const driftReport = await verifyMigration(db, drifted);
    expect(driftReport.ok).toBe(false);
    const kinds = new Set(driftReport.mismatches.map((m) => m.kind));
    expect(kinds.has('counter')).toBe(true);
    expect(kinds.has('sentinel-owner')).toBe(true);
    expect(kinds.has('collection-count')).toBe(true);
    expect(kinds.has('orphan-reference')).toBe(true);
    expect(kinds.has('runtime-shape')).toBe(true);
    const shapeSubjects = driftReport.mismatches
      .filter((m) => m.kind === 'runtime-shape')
      .map((m) => m.subject);
    expect(shapeSubjects).toContain(commentPath);
    expect(shapeSubjects).toContain(`itemSubmissions/${submissionWithPreview}`);
    expect(shapeSubjects).toContain('meta/steamOrderSeq');
  });

  it('run fencing: a running run refuses another token; wipe-first restarts clean', async () => {
    const target = new MemoryMigrationTarget();
    await target.set([
      {
        path: '_migration/meta',
        data: { runId: 'crashed', fencingTokenHash: 'f'.repeat(64), state: 'running' },
      },
      { path: 'users/stale-doc', data: { creditCents: 1 } },
    ]);
    await expect(
      migrateCopy(db, target, { runId: 'r2', fencingToken: 'tok-2', tables: ['users'] }),
    ).rejects.toThrow(/another migration run owns/);
    expect(target.docs.has('users/stale-doc')).toBe(true);

    // Clean-target restart: wipe removes the stale doc and the crashed meta.
    const result = await migrateCopy(db, target, {
      runId: 'r3',
      fencingToken: 'tok-3',
      tables: ['users'],
      wipeFirst: true,
    });
    expect(result.manifest.tables).toHaveLength(1);
    expect(target.docs.has('users/stale-doc')).toBe(false);
    expect(target.docs.get('_migration/meta')).toMatchObject({ state: 'done', runId: 'r3' });
    // Partial run never sweeps: an extra doc survives a partial re-run.
    await target.set([{ path: 'beaches/extra', data: {} }]);
    await migrateCopy(db, target, { runId: 'r4', fencingToken: 'tok-4', tables: ['users'] });
    expect(target.docs.has('beaches/extra')).toBe(true);
  });
});

describe('review nits: preflight, fencing claim, validation, shapes', () => {
  it('collision preflight aborts before any doc write', async () => {
    const user = await seedUser('Preflight Collision');
    const beachId = randomUUID();
    const code = beachId.replace(/[^a-z0-9]/gi, '').slice(0, 6).toUpperCase();
    await db.query(
      'INSERT INTO beach (id, owner_id, code, name, home, created_at) VALUES ($1, $2, $3, $4, false, $5)',
      [beachId, user.id, code, '', NOW],
    );
    try {
      for (let i = 0; i < 2; i++) {
        await db.query(
          'INSERT INTO pet_feed_log (beach_id, feeder_id, feeder_name, fed_at) VALUES ($1, $2, $3, $4)',
          [beachId, user.id, 'Preflight', NOW],
        );
      }
      const target = new MemoryMigrationTarget();
      await expect(
        migrateCopy(db, target, { runId: 'r-collide', fencingToken: 'tok', tables: ['pet_feed_log'] }),
      ).rejects.toThrow(/before any doc write/);
      // Only the fencing meta exists; no petFeedLog doc landed.
      expect([...target.docs.keys()]).toEqual(['_migration/meta']);
      expect(target.docs.get('_migration/meta')).toMatchObject({ state: 'failed' });
    } finally {
      await db.query('DELETE FROM pet_feed_log WHERE beach_id = $1', [beachId]);
      await db.query('DELETE FROM beach WHERE id = $1', [beachId]);
      await db.query('DELETE FROM users WHERE id = $1', [user.id]);
    }
  });

  it('atomic claim: concurrent claims, exactly one wins; force takes over', async () => {
    const target = new MemoryMigrationTarget();
    const claim = (hash: string, force = false) =>
      target.tryClaimMeta({ runId: hash, fencingTokenHash: hash, state: 'running' }, { force });
    const results = await Promise.all([claim('a'.repeat(64)), claim('b'.repeat(64))]);
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(await claim('c'.repeat(64))).toBe(false);
    expect(await claim('c'.repeat(64), true)).toBe(true);
    expect(target.docs.get('_migration/meta')!.fencingTokenHash).toBe('c'.repeat(64));
  });

  it('invalid pageSize/batchDocs refuse before claiming', async () => {
    const target = new MemoryMigrationTarget();
    await expect(
      migrateCopy(db, target, { runId: 'r', fencingToken: 't', pageSize: 0 }),
    ).rejects.toThrow(/pageSize/);
    await expect(
      migrateCopy(db, target, { runId: 'r', fencingToken: 't', batchDocs: 501 }),
    ).rejects.toThrow(/batchDocs/);
    await expect(
      migrateCopy(db, target, { runId: 'r', fencingToken: 't', pageSize: Number.NaN }),
    ).rejects.toThrow(/pageSize/);
    expect(target.docs.size).toBe(0);
  });

  it('transform shapes: identity sub, receipt delta, beach owner-name placeholder', () => {
    const identity = rowToDocs(
      MAPPER_BY_TABLE.get('user_identities')!,
      { provider: 'apple', provider_sub: 'sub-1', user_id: 'u1', created_at: NOW },
      {},
    );
    expect(identity[0].data).toMatchObject({ provider: 'apple', sub: 'sub-1', userId: 'u1' });
    expect(identity[0].data.providerSub).toBeUndefined();
    const receipt = rowToDocs(
      MAPPER_BY_TABLE.get('command_receipts')!,
      { user_id: 'u1', request_id: 'r1', op: 'money.credit', result: '{"delta": 7}' },
      {},
    );
    expect(receipt[0].data.delta).toBe(7);
    const beach = rowToDocs(
      MAPPER_BY_TABLE.get('beach')!,
      { id: 'b1', owner_id: 'u1', code: 'ABC123', name: 'Beach Name', sand: null },
      {},
    );
    expect(beach[0].data.beach_name).toBe('Beach Name');
    expect(beach[0].data.name).toBeNull();
  });

  it('subcollection list is derived from registry targets', () => {
    const subs = targetSubcollections();
    for (const name of ['inbox', 'private', 'sand', 'lines', 'starFirst', 'priceHistory']) {
      expect(subs).toContain(name);
    }
    expect(new Set(subs).size).toBe(subs.length);
    expect(subs).toEqual([...subs].sort());
  });
});

describe('PR #374 re-review blockers', () => {
  it('catalog/table validation runs before claim/wipe: typo + --wipe-first leaves target untouched', async () => {
    const target = new MemoryMigrationTarget();
    await target.set([
      { path: '_migration/meta', data: { runId: 'prev', fencingTokenHash: 'a'.repeat(64), state: 'done' } },
      { path: 'users/keep-me', data: { creditCents: 7 } },
    ]);
    await expect(
      migrateCopy(db, target, {
        runId: 'r-typo', fencingToken: 'tok', tables: ['usres'], wipeFirst: true,
      }),
    ).rejects.toThrow(/unknown table/);
    expect(target.docs.get('users/keep-me')).toEqual({ creditCents: 7 });
    expect(target.docs.get('_migration/meta')).toMatchObject({ runId: 'prev', state: 'done' });
    // Schema validation is in the same pre-claim pass.
    await expect(
      migrateCopy(db, target, {
        runId: 'r-schema', fencingToken: 'tok', schema: 'no_such_schema', wipeFirst: true,
      }),
    ).rejects.toThrow(/schema mismatch/);
    expect(target.docs.get('users/keep-me')).toEqual({ creditCents: 7 });
    expect(target.docs.get('_migration/meta')).toMatchObject({ runId: 'prev', state: 'done' });
  });

  it('applier docs survive full-run sweep and wipe; standalone verify does not flag them', async () => {
    const target = new MemoryMigrationTarget();
    await target.set([
      { path: 'shadowMeta/stream', data: { appliedSeq: 900001, state: 'running' } },
      { path: 'shadowReceipts/000000900001', data: { seq: 900001, digest: 'e' } },
      { path: 'beaches/stale-sweep-me', data: { name: 'stale' } },
    ]);
    await migrateCopy(db, target, { runId: 'r-applier', fencingToken: 'tok-applier' });
    // Sweep removed the stale copy doc, never the applier's.
    expect(target.docs.has('beaches/stale-sweep-me')).toBe(false);
    expect(target.docs.get('shadowMeta/stream')).toEqual({ appliedSeq: 900001, state: 'running' });
    expect(target.docs.get('shadowReceipts/000000900001')).toEqual({ seq: 900001, digest: 'e' });
    expect(target.docs.get('meta/steamOrderSeq')).toEqual({ next: 41003 });
    // Standalone verify: applier collections are not count mismatches.
    const report = await verifyMigration(db, await target.scan());
    expect(report.mismatches).toEqual([]);
    expect(report.ok).toBe(true);
    // Wipe-first restarts the copy, not the applier.
    await target.set([{ path: 'beaches/stale-wipe-me', data: {} }]);
    await migrateCopy(db, target, {
      runId: 'r-applier-wipe', fencingToken: 'tok-applier-2', tables: ['users'], wipeFirst: true,
    });
    expect(target.docs.has('beaches/stale-wipe-me')).toBe(false);
    expect(target.docs.get('shadowMeta/stream')).toEqual({ appliedSeq: 900001, state: 'running' });
    expect(target.docs.get('shadowReceipts/000000900001')).toEqual({ seq: 900001, digest: 'e' });
    expect(target.docs.get('meta/steamOrderSeq')).toEqual({ next: 41003 });
  });

  it('orphan scan covers purchases/royalties/submissions; referencesChecked counts each ref once', async () => {
    const base: TargetDocs = new Map([
      ['users/creator-1', { creditCents: 0 }],
      ['itemSubmissions/sub-1', { submitterUserId: 'ghost-submitter' }],
      ['purchases/apple_txn', { userId: 'ghost-buyer' }],
      ['creatorRoyalties/roy-1', {
        creatorUserId: 'ghost-creator', buyerUserId: null, submissionId: 'ghost-submission',
      }],
      ['meta/steamOrderSeq', { next: 99999999 }],
    ]);
    const report = await verifyMigration(db, base);
    const orphanSubjects = report.mismatches
      .filter((m) => m.kind === 'orphan-reference')
      .map((m) => m.subject);
    expect(orphanSubjects).toContain('itemSubmissions/sub-1');
    expect(orphanSubjects).toContain('purchases/apple_txn');
    // Royalty: creator + submission refs both flagged (buyer null skipped).
    expect(orphanSubjects.filter((x) => x === 'creatorRoyalties/roy-1')).toHaveLength(2);
    // One added orphan reference increments referencesChecked by exactly
    // one (orphan() used to double-increment).
    const withOrphan: TargetDocs = new Map(base);
    withOrphan.set('users/ghost/inventory/1', { itemId: 'shell', quantity: 1 });
    const report2 = await verifyMigration(db, withOrphan);
    expect(report2.referencesChecked - report.referencesChecked).toBe(1);
  });

  it('transform shapes: comment commentId, submission hasPreview', () => {
    const comment = rowToDocs(
      MAPPER_BY_TABLE.get('item_comments')!,
      { id: 'c-1', item_id: 'item-1', user_id: 'u1', body: 'hi', created_at: NOW },
      {},
    );
    expect(comment[0].data).toMatchObject({ commentId: 'c-1', userId: 'u1', body: 'hi', createdAt: NOW });
    const withPreview = rowToDocs(
      MAPPER_BY_TABLE.get('item_submissions')!,
      { id: 's-1', preview_bytes: Buffer.from([1]) },
      {},
    );
    expect(withPreview[0].data.hasPreview).toBe(true);
    const without = rowToDocs(
      MAPPER_BY_TABLE.get('item_submissions')!,
      { id: 's-2', preview_bytes: null },
      {},
    );
    expect(without[0].data.hasPreview).toBe(false);
  });

  it('canonicalDoc hashes object-valued secrets by content, not "[object Object]"', () => {
    const mapper = MAPPER_BY_TABLE.get('push_claims')!;
    const a = { id: 'c1', user_id: 'u1', targets: { a: 'endpoint-secret-1', b: 'x' } };
    const reordered = { id: 'c1', user_id: 'u1', targets: { b: 'x', a: 'endpoint-secret-1' } };
    const changed = { id: 'c1', user_id: 'u1', targets: { a: 'endpoint-secret-2', b: 'x' } };
    expect(docHash(mapper, a)).toBe(docHash(mapper, reordered));
    expect(docHash(mapper, a)).not.toBe(docHash(mapper, changed));
    expect(JSON.stringify(canonicalDoc(mapper, a))).not.toContain('endpoint-secret-1');
  });

  it('BulkWriter retry decision and applier-path exemption', () => {
    expect(bulkWriterShouldRetry(14)).toBe(true); // UNAVAILABLE
    expect(bulkWriterShouldRetry(10)).toBe(true); // ABORTED
    expect(bulkWriterShouldRetry(7)).toBe(false); // PERMISSION_DENIED
    expect(bulkWriterShouldRetry(undefined)).toBe(false);
    expect(isApplierPath('shadowMeta/stream')).toBe(true);
    expect(isApplierPath('shadowReceipts/000000000001')).toBe(true);
    expect(isApplierPath('meta/steamOrderSeq')).toBe(true);
    expect(isApplierPath('users/abc')).toBe(false);
    expect(isApplierPath('shadowMeta/other')).toBe(false);
  });
});

describe('runtime isolation (ratchet exclusion guard)', () => {
  // The migrate/ raw-SQL ratchet exclusion is only sound while no runtime
  // file imports it, in any form: static from, side-effect import,
  // dynamic import(), require(), and specifiers without a trailing slash
  // ('./migrate', './migrate.js') that resolve to migrate/index.
  const importsMigrate = (src: string): boolean => {
    const specifier =
      /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+|\brequire\s*\(\s*)(['"`])([^'"`]+)\1/g;
    for (const m of src.matchAll(specifier)) {
      const segments = m[2].split('/');
      if (segments.some((seg) => seg === 'migrate' || /^migrate\.(?:js|ts|mts|mjs)$/.test(seg))) {
        return true;
      }
    }
    return false;
  };

  it('detector catches every import form', () => {
    for (const src of [
      "import { dryRun } from './migrate/manifest.js';",
      "import { dryRun } from './migrate';",
      "import { dryRun } from '../migrate.js';",
      "import './migrate/index.js';",
      "import './migrate';",
      "const m = await import('./migrate/manifest.js');",
      'const m = await import(`./migrate`);',
      "export { dryRun } from './migrate/index.js';",
      "const m = require('./migrate');",
    ]) {
      expect(importsMigrate(src), src).toBe(true);
    }
    for (const src of [
      "import { x } from './migration.js';",
      "import { x } from './migrated/index.js';",
      "import { x } from './store/migrateHelper.js';",
      "import { x } from './db.js';",
    ]) {
      expect(importsMigrate(src), src).toBe(false);
    }
  });

  it('no server runtime file imports migrate/', () => {
    const srcDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'src');
    const walk = (dir: string): string[] =>
      readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
        e.isDirectory()
          ? walk(join(dir, e.name))
          : /\.(?:ts|mts|js|mjs)$/.test(e.name)
            ? [join(dir, e.name)]
            : [],
      );
    const offenders = walk(srcDir)
      .filter((f) => !f.startsWith(join(srcDir, 'migrate') + '/'))
      .filter((f) => importsMigrate(readFileSync(f, 'utf8')));
    expect(offenders).toEqual([]);
  });
});

describe('blob wave migrator/verifier parity', () => {
  it('uploads blobs, stamps generations/counters/rate/seqs; verifier catches attachment drift', async () => {
    const { MemoryBlobStore } = await import('../src/store/blobStore.js');
    const owner = await seedUser('Blob Owner');
    const beachId = randomUUID();
    const beachCode = `B${beachId.replace(/[^a-z0-9]/gi, '').slice(0, 5).toUpperCase()}`;
    await db.query(
      'INSERT INTO beach (id, owner_id, code, name, home, on_shore, location, nx, ny, version, updated_at, sand, created_at) VALUES ($1,$2,$3,$4,true,true,$5,16,16,1,$6,$7,$6)',
      [beachId, owner.id, beachCode, 'blob beach', 'bondi', NOW, Buffer.from([1, 2, 3, 4])],
    );
    const cpId = randomUUID();
    await db.query(
      `INSERT INTO checkpoints (id, owner_id, name, kind, source, from_beach, from_name, location, nx, ny, sand, bytes, items, objects, created_at, origin_beach_id)
       VALUES ($1,$2,'named','named','beach',$3,'blob beach','bondi',16,16,$4,4,'{}',0,$5,$3)`,
      [cpId, owner.id, beachId, Buffer.from([5, 6, 7, 8]), NOW],
    );
    const tideId = randomUUID();
    await db.query(
      `INSERT INTO checkpoints (id, owner_id, name, kind, source, from_beach, from_name, location, nx, ny, sand, bytes, items, objects, created_at, origin_beach_id)
       VALUES ($1,$2,'tide','tide','beach',$3,'blob beach','bondi',16,16,$4,3,'{}',0,$5,$3)`,
      [tideId, owner.id, beachId, Buffer.from([9, 9, 9]), NOW],
    );
    const subId = randomUUID();
    const recent = Date.now();
    await db.query(
      `INSERT INTO item_submissions
         (id, submitter_user_id, submitter_beach_code, name, slug, behavior, size_min, size_max,
          proposed_price_cents, proposed_frequency, asset_format, asset_filename, asset_mime,
          asset_bytes, asset_size, preview_mime, preview_bytes, terms_accepted, terms_version,
          terms_accepted_at, created_at, updated_at)
       VALUES ($1,$2,$3,'Blob Kite',$4,'float',1,2,500,'common','glb','k.glb','model/gltf-binary',
               $5,3,'image/png',$6,true,'v1',$7,$7,$7)`,
      [subId, owner.id, beachCode, `blob-kite-${subId.slice(0, 8)}`,
       Buffer.from([10, 11, 12]), Buffer.from([13, 14]), recent],
    );
    await db.query(
      'INSERT INTO creator_price_history (submission_id, price_cents, changed_at) VALUES ($1, 500, $2)',
      [subId, recent],
    );
    const orderId = randomUUID();
    await db.query(
      `INSERT INTO merch_orders (id, user_id, status, stripe_session, subtotal_cents, shipping_cents, created_at)
       VALUES ($1,$2,'open',$3,2000,500,$4)`,
      [orderId, owner.id, `cs-blob-${orderId.slice(0, 8)}`, NOW],
    );
    const lineRows = await db.query<{ id: number }>(
      `INSERT INTO merch_lines (order_id, product, label, choice, quantity, unit_cents, beach_id, beach_name, design, print_key)
       VALUES ($1,'tee','Tee','{}',1,2000,$2,'blob beach',$3,$4) RETURNING id`,
      [orderId, beachId, Buffer.from([20, 21, 22]), `pk-blob-${orderId.slice(0, 8)}`],
    );

    const blobStore = new MemoryBlobStore();
    const target = new MemoryMigrationTarget();
    const result = await migrateCopy(db, target, {
      runId: 'blob-1', fencingToken: 'tok-blob-1', blobStore,
    });
    expect(result.blobs.uploaded).toBeGreaterThanOrEqual(3);
    const sub = target.docs.get(`itemSubmissions/${subId}`)!;
    expect(sub.assetBytes).toMatchObject({ bytes: 3 });
    expect((sub.assetBytes as { blobRef: string }).blobRef).toContain('submission-assets/sha256/');
    expect((sub.assetBytes as { generation: string }).generation).toBeTruthy();
    expect((sub.previewBytes as { generation: string }).generation).toBeTruthy();
    const line = target.docs.get(`merchOrders/${orderId}/lines/${lineRows[0].id}`)!;
    expect((line.design as { blobRef: string }).blobRef).toContain('merch-designs/sha256/');
    expect((line.design as { generation: string }).generation).toBeTruthy();
    const printSentinels = [...target.docs.entries()].filter(([p]) => p.startsWith('printKeys/'));
    expect(printSentinels.some(([, d]) => d.orderId === orderId && d.lineId === String(lineRows[0].id))).toBe(true);
    const userDoc = target.docs.get(`users/${owner.id}`)!;
    expect(userDoc).toMatchObject({
      checkpointNamedCount: 1, checkpointBytesUsed: 4, checkpointTideBytes: 3,
    });
    expect(target.docs.get(`users/${owner.id}/private/submissionRate`)?.timestamps).toEqual([recent]);
    expect(target.docs.get(`users/${owner.id}/checkpoints/${cpId}`)).toMatchObject({
      fromBeachId: beachId,
    });
    expect(target.docs.get(`users/${owner.id}/checkpoints/${cpId}`)?.fromBeach).toBeUndefined();
    expect(Number(target.docs.get('meta/merchLineSeq')?.next)).toBeGreaterThan(Number(lineRows[0].id));
    expect(Number(target.docs.get('meta/creatorPriceHistorySeq')?.next)).toBeGreaterThan(1);

    const report = await verifyMigration(db, await target.scan(), { blobStore });
    expect(report.mismatches).toEqual([]);
    expect(report.ok).toBe(true);

    // Drift: swapped asset/preview refs (multiset would pass), wrong
    // generation, missing object, counter drift.
    const drifted = await target.scan();
    const dsub = drifted.get(`itemSubmissions/${subId}`)!;
    const asset = dsub.assetBytes;
    dsub.assetBytes = dsub.previewBytes;
    dsub.previewBytes = asset;
    drifted.get(`users/${owner.id}`)!.checkpointBytesUsed = 99;
    const driftReport = await verifyMigration(db, drifted, { blobStore });
    expect(driftReport.ok).toBe(false);
    expect(driftReport.mismatches.some((m) => m.kind === 'blob-missing')).toBe(true);
    expect(driftReport.mismatches.some((m) => m.kind === 'counter')).toBe(true);

    const genDrift = await target.scan();
    (genDrift.get(`itemSubmissions/${subId}`)!.assetBytes as { generation: string }).generation = '999';
    const genReport = await verifyMigration(db, genDrift, { blobStore });
    expect(genReport.ok).toBe(false);
    expect(genReport.mismatches.some((m) => m.kind === 'blob-missing')).toBe(true);

    blobStore.objects.clear();
    const missingReport = await verifyMigration(db, await target.scan(), { blobStore });
    expect(missingReport.ok).toBe(false);
    expect(missingReport.mismatches.some((m) => m.detail.includes('absent from store'))).toBe(true);
  });

  it('cli args: --blob-bucket staging-only', () => {
    expect(parseMigrateCliArgs([
      '--write', '--project=beech-staging', '--database=fs-x',
      '--blob-bucket=beech-staging-blobs',
    ])).toMatchObject({ blobBucket: 'beech-staging-blobs' });
    expect(() => parseMigrateCliArgs([
      '--write', '--project=beech-staging', '--database=fs-x', '--blob-bucket=beech-prod-blobs',
    ])).toThrow(/beech-staging buckets/);
    expect(() => parseMigrateCliArgs(['--dry-run', '--blob-bucket=beech-staging-blobs']))
      .toThrow(/no target flags/);
  });
});
