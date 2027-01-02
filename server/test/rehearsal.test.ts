// Staging rehearsal prep (plan §8.3/§9, #330): index/TTL manifest
// sanity and the cloud-mutation guard. No cloud is touched here.
import { describe, expect, it } from 'vitest';
import {
  COMPOSITE_INDEXES,
  TTL_POLICIES,
  assertRehearsalCloudGuard,
  rehearsalCloudPlan,
  SINGLE_FIELD_INDEX_NOTES,
} from '../src/migrate/index.js';

describe('rehearsal index/TTL manifest', () => {
  it('has no duplicate composite indexes and every index has >=2 fields', () => {
    const keys = COMPOSITE_INDEXES.map(
      (i) => `${i.scope}:${i.collectionGroup}(${i.fields.map((f) => `${f.path} ${f.order}`).join(',')})`,
    );
    expect(new Set(keys).size).toBe(keys.length);
    for (const index of COMPOSITE_INDEXES) {
      expect(index.fields.length, index.collectionGroup).toBeGreaterThanOrEqual(2);
      expect(index.purpose.length).toBeGreaterThan(0);
    }
    // Stage 1 proof indexes stay in the manifest.
    expect(keys.some((k) => k.includes('tradeIns(userId asc,createdAt desc)'))).toBe(true);
    expect(keys.some((k) => k.includes('creatorRoyalties(creatorUserId asc,createdAt desc)'))).toBe(true);
    // Collection-group queries are scoped as such (push/velocity
    // scans plus the saga sweeps in firestoreSagas.ts).
    expect(
      COMPOSITE_INDEXES.filter((i) => i.scope === 'collection-group').map((i) => i.collectionGroup).sort(),
    ).toEqual([
      'blocks', 'checkpoints', 'checkpoints', 'comments', 'copies',
      'favorites', 'inbox', 'inbox', 'inbox', 'inbox', 'lines',
      'neighbors', 'pet', 'petFeedLog', 'pier', 'ratings', 'sections',
      'snack', 'starFirst', 'starFirst', 'votes',
    ]);
  });

  it('TTL covers exactly the expireAt-stamped collections, never fencing/gift cards', () => {
    expect(TTL_POLICIES.map((t) => t.collectionGroup).sort()).toEqual([
      'accountLinkCodes', 'adminSessions', 'itemSubmissionSessions', 'sessions',
    ]);
    for (const ttl of TTL_POLICIES) expect(ttl.field).toBe('expireAt');
  });
});

describe('rehearsal cloud guard', () => {
  const ok = {
    project: 'beech-staging',
    database: 'fs-rehearsal-20270102',
    executeCloud: true,
    guardEnv: 'fs-rehearsal-20270102',
  };
  it('accepts the exact guarded staging invocation', () => {
    expect(() => assertRehearsalCloudGuard(ok)).not.toThrow();
    expect(() =>
      assertRehearsalCloudGuard({ ...ok, database: 'fs-rehearsal-20270102-2', guardEnv: 'fs-rehearsal-20270102-2' }),
    ).not.toThrow();
  });
  it('refuses production, default/shared databases, and unguarded execution', () => {
    expect(() => assertRehearsalCloudGuard({ ...ok, project: 'beech-prod' })).toThrow(/staging-only/);
    expect(() => assertRehearsalCloudGuard({ ...ok, database: '(default)', guardEnv: '(default)' })).toThrow(/fs-rehearsal/);
    expect(() => assertRehearsalCloudGuard({ ...ok, database: 'fs-stage1-20270101', guardEnv: 'fs-stage1-20270101' })).toThrow(/fs-rehearsal/);
    expect(() => assertRehearsalCloudGuard({ ...ok, executeCloud: false })).toThrow(/plan-only/);
    expect(() => assertRehearsalCloudGuard({ ...ok, guardEnv: undefined })).toThrow(/REHEARSAL_ALLOW_STAGING_MUTATION/);
    expect(() => assertRehearsalCloudGuard({ ...ok, guardEnv: 'fs-rehearsal-20270103' })).toThrow(/exactly that database/);
  });
});

describe('rehearsal cloud plan', () => {
  it('creates the named staging DB, every index/TTL, then write+verify — never prod', () => {
    const plan = rehearsalCloudPlan('fs-rehearsal-20270102');
    const flat = plan.map((c) => c.join(' '));
    expect(flat[1]).toContain('databases create');
    expect(flat[1]).toContain('--database=fs-rehearsal-20270102');
    expect(flat.filter((c) => c.includes('indexes composite create'))).toHaveLength(COMPOSITE_INDEXES.length);
    expect(flat.filter((c) => c.includes('fields ttls update'))).toHaveLength(TTL_POLICIES.length);
    expect(flat.at(-2)).toContain('migrate-to-firestore.mjs --write');
    expect(flat.at(-1)).toContain('migrate-to-firestore.mjs --verify');
    for (const cmd of flat) {
      expect(cmd).not.toContain('beech-prod');
      expect(cmd).not.toContain('(default)');
    }
    const cg = flat.filter((c) => c.includes('--query-scope=collection-group'));
    expect(cg).toHaveLength(COMPOSITE_INDEXES.filter((i) => i.scope === 'collection-group').length);
    // Driver-resolved migrator path is used verbatim (cwd-independent).
    const abs = rehearsalCloudPlan('fs-rehearsal-20270102', '/abs/server/scripts/migrate-to-firestore.mjs');
    expect(abs.at(-2)?.[1]).toBe('/abs/server/scripts/migrate-to-firestore.mjs');
    expect(abs.at(-1)?.[1]).toBe('/abs/server/scripts/migrate-to-firestore.mjs');
    // Load-bearing single-field notes cover comments + admin lists.
    for (const note of ['comments(userId)', 'giftCards(issuedAt desc)',
      'promoCodes(createdAt desc)', 'systemMessages(createdAt desc)',
      'adminAudit(createdAt desc)']) {
      expect(SINGLE_FIELD_INDEX_NOTES).toContain(note);
    }
  });
});
