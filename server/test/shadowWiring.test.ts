// Shadow writer participation (plan §7.1, #330): coverage inventory
// completeness over all 263 commands, dispatch table routing, the
// bounded first set journaling through the real serving routes when
// SHADOW_STREAM is on, dark-by-default, snapshot-pause 503, and a
// synthetic counter-contention measurement.
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import type { Db } from '../src/db.js';
import { createPgStore } from '../src/store/pg.js';
import {
  establishSnapshotBoundary, readShadowCommands, resumeShadowWriters,
  shadowDigest, withShadowCommand,
} from '../src/store/shadow.js';
import {
  SHADOW_GAP_REASONS, SHADOW_PARTICIPATING_COMMANDS, SHADOW_READ_ONLY_COMMANDS,
  shadowCoverage, shadowEffectsOf, shadowResultOf,
} from '../src/store/shadowCoverage.js';
import {
  SHADOW_DISPATCH, SHADOW_DISPATCH_FIRESTORE_GAPS, ShadowDispatchGapError,
  dispatchShadowCommand,
} from '../src/store/shadowDispatch.js';
import type { BeechStore } from '../src/store/store.js';
import { openTestDb } from './testDb.js';

let db: Db;
beforeAll(async () => { db = await openTestDb(); });
afterAll(async () => { await db.close(); });

describe('shadow coverage inventory', () => {
  it('classifies every declared command exactly once: 5 participating / 122 read-only / 135 gap', () => {
    const src = readFileSync(new URL('../src/store/store.ts', import.meta.url), 'utf8');
    const blockOf = (iface: string) =>
      src.match(new RegExp(`export interface ${iface}(?: extends \\w+)? \\{([\\s\\S]*?)\\n\\}`))?.[1] ?? '';
    // Areas are derived from the UnitOfWork/BeechStore fields, so a
    // command added under a brand-new area enters `declared` (and
    // fails until classified) instead of slipping past a hardcoded map.
    const areaOf = new Map<string, string>(); // interface -> area
    for (const iface of ['UnitOfWork', 'BeechStore']) {
      for (const m of blockOf(iface).matchAll(/^ {2}(\w+): (\w+);/gm)) areaOf.set(m[2], m[1]);
    }
    expect(areaOf.size).toBe(10);
    const declared: string[] = [];
    for (const [iface, area] of areaOf) {
      const block = blockOf(iface);
      expect(block, iface).not.toBe('');
      // Every member line must parse as a command method; a formatting
      // variant (generics, optional, spacing) fails here rather than
      // silently dropping the command from the inventory.
      for (const line of block.split('\n')) {
        if (/^ {2}[A-Za-z]/.test(line)) expect(line, `${iface}: ${line}`).toMatch(/^ {2}\w+\(/);
      }
      for (const m of block.matchAll(/^ {2}(\w+)\(/gm)) declared.push(`${area}.${m[1]}`);
    }
    expect(declared.length).toBe(263);
    const counts = { participating: 0, 'read-only': 0, gap: 0 };
    for (const cmd of declared) {
      const cov = shadowCoverage(cmd);
      counts[cov.status]++;
      if (cov.status === 'gap') expect(cov.reason.length, cmd).toBeGreaterThan(0);
    }
    expect(counts).toEqual({ participating: 5, 'read-only': 122, gap: 136 });
    // No stale entries: every classified name is a declared command,
    // and participating/read-only never overlap.
    for (const cmd of [...SHADOW_PARTICIPATING_COMMANDS, ...SHADOW_READ_ONLY_COMMANDS,
      ...Object.keys(SHADOW_GAP_REASONS)]) {
      expect(declared, cmd).toContain(cmd);
    }
    expect(SHADOW_PARTICIPATING_COMMANDS.filter((c) => SHADOW_READ_ONLY_COMMANDS.includes(c)))
      .toEqual([]);
    // Gap-reason entries are writers, never participating/read-only.
    for (const cmd of Object.keys(SHADOW_GAP_REASONS)) {
      expect(shadowCoverage(cmd).status, cmd).toBe('gap');
    }
  });

  it('dispatch table covers exactly the participating set; Firestore gaps named', async () => {
    expect(Object.keys(SHADOW_DISPATCH).sort()).toEqual([...SHADOW_PARTICIPATING_COMMANDS].sort());
    // star's Firestore form landed; the other four wait on inventory lots.
    expect([...SHADOW_DISPATCH_FIRESTORE_GAPS].sort()).toEqual([
      'comms.visitBeach', 'economy.giftItem', 'economy.tradeIn', 'money.claimCreditPurchase',
    ]);
    const calls: unknown[] = [];
    const stub = {
      economy: {
        giftItem: async (ctx: unknown, args: unknown) => {
          calls.push(['giftItem', ctx, args]);
          return { status: 'sent', inboxId: '42', replayed: false };
        },
      },
    } as unknown as BeechStore;
    const row = {
      seq: 1, command: 'economy.giftItem', version: 1,
      ctx: { now: 123, requestId: 'r1', actorId: 'a' },
      args: { from: 'a', to: 'b', toBeach: 'beach', item: 'starfish', perHourLimit: 20 },
      resultDigest: '', effectDigest: '', postStateDigest: null, createdAt: 123,
    };
    const out = await dispatchShadowCommand(stub, row);
    expect(calls).toEqual([['giftItem', { now: 123, requestId: 'r1', actorId: 'a' }, row.args]]);
    // inboxId dropped: target-assigned ids are not comparable.
    expect(out.result).toEqual({ status: 'sent', replayed: false });
    expect(out.effects).toEqual([{ type: 'gift', from: 'a', to: 'b', item: 'starfish' }]);
    await expect(dispatchShadowCommand(stub, { ...row, command: 'money.credit' }))
      .rejects.toBeInstanceOf(ShadowDispatchGapError);
    // Replayed gift/trade attempts mutated nothing: no effect, so
    // §7.4 outcome counts never double-count the original.
    expect(shadowEffectsOf('economy.giftItem', row.args,
      { status: 'sent', replayed: true })).toEqual([]);
    expect(shadowEffectsOf('economy.tradeIn', { userId: 'a' },
      { status: 'traded', replayed: true, lines: [] })).toEqual([]);
    expect(shadowEffectsOf('economy.tradeIn', { userId: 'a' },
      { status: 'traded', replayed: false, lines: [{ item: 'starfish' }] }))
      .toEqual([{ type: 'trade-in', userId: 'a', lines: [{ item: 'starfish' }] }]);
  });
});

function makeApp(shadowStream: boolean) {
  return createApp(db, {
    googleClientIds: ['web'], appleClientIds: [],
    allowedOrigins: ['capacitor://localhost'], devAuth: true, shadowStream,
  });
}
const json = (method: string, data: unknown): RequestInit => ({
  method, body: JSON.stringify(data), headers: { 'Content-Type': 'application/json' },
});

describe('shadow journaling through serving routes', () => {
  it('gift/star/trade/buy/visit journal in commit order with comparable digests; dark journals nothing', async () => {
    const app = makeApp(true);
    const req = (path: string, init: RequestInit = {}, token?: string) =>
      app.request(path, { ...init, headers: { ...(init.headers as Record<string, string>), ...(token ? { Authorization: `Bearer ${token}` } : {}) } });
    const signIn = async (name: string) => {
      const r = await req('/auth/dev', json('POST', { name }));
      expect(r.status).toBe(200);
      return (await r.json()) as { token: string; user: { id: string } };
    };
    const a = await signIn('shadow-a');
    const b = await signIn('shadow-b');
    const codeOf = async (token: string) =>
      ((await (await req('/neighbors', {}, token)).json()) as { code: string }).code;
    const bCode = await codeOf(b.token);
    await db.query(
      `INSERT INTO inventory (user_id, item_id, quantity, source, acquired_at)
       VALUES ($1, 'starfish', 3, 'pull', $2)`,
      [a.user.id, Date.now()],
    );
    await db.query('UPDATE users SET credit_cents = 100000 WHERE id = $1', [a.user.id]);
    const before = await readShadowCommands(db, 0, 1000);
    const base = before.length ? before[before.length - 1].seq : 0;

    expect((await req('/gifts', json('POST', { code: bCode, item: 'starfish' }), a.token)).status).toBe(200);
    expect((await req(`/favorites/${bCode}`, { method: 'PUT' }, a.token)).status).toBe(200);
    expect((await req('/bag/trade-in', json('POST', { item: 'starfish', quantity: 1 }), a.token)).status).toBe(200);
    const buyRequestId = randomUUID();
    const buy = await req('/store/buy',
      json('POST', { productId: 'item_hammock', requestId: buyRequestId }), a.token);
    expect(buy.status).toBe(200);
    expect((await req(`/beaches/${bCode}/visit`,
      json('POST', { shells: 4 }), a.token)).status).toBe(200);

    const rows = await readShadowCommands(db, base, 100);
    expect(rows.map((r) => r.command)).toEqual([
      'economy.giftItem', 'beaches.star', 'economy.tradeIn',
      'money.claimCreditPurchase', 'comms.visitBeach',
    ]);
    expect(rows.map((r) => r.seq)).toEqual([1, 2, 3, 4, 5].map((n) => base + n));
    for (const row of rows) expect(row.ctx.actorId).toBe(a.user.id);
    // Effect digests recompute from args + normalized result where the
    // result is known exactly; trade/buy effects are non-empty.
    const knownResults: Record<string, unknown> = {
      'economy.giftItem': { status: 'sent', replayed: false },
      'beaches.star': null,
      'comms.visitBeach': { status: 'visited' },
    };
    for (const row of rows) {
      if (row.command in knownResults) {
        expect(row.effectDigest, row.command).toBe(shadowDigest(
          shadowEffectsOf(row.command, row.args,
            shadowResultOf(row.command, knownResults[row.command]))));
        expect(row.resultDigest, row.command).toBe(
          shadowDigest(shadowResultOf(row.command, knownResults[row.command])));
      } else {
        expect(row.effectDigest, row.command).not.toBe(shadowDigest([]));
      }
    }
    // Buy journals the priced claim args (grant + royalties), not the basket.
    const buyRow = rows[3];
    const buyArgs = buyRow.args as { grant: unknown[]; royalties: unknown[]; paidCents: number };
    expect(buyArgs.grant.length).toBeGreaterThan(0);
    expect(buyArgs.paidCents).toBeGreaterThan(0);
    expect(buyRow.ctx.requestId).toBeTruthy();

    // Buy prior-receipt replay answers the first receipt and journals
    // nothing; a definite no (insufficient, 402) rolls back unjournaled.
    expect((await req('/store/buy',
      json('POST', { productId: 'item_hammock', requestId: buyRequestId }), a.token)).status).toBe(200);
    expect((await req('/store/buy',
      json('POST', { productId: 'item_hammock', requestId: randomUUID() }), b.token)).status).toBe(402);
    expect(await readShadowCommands(db, base + 5, 10)).toEqual([]);

    // Snapshot pause: participating routes answer 503 and write nothing
    // (gift and star exercised; buy replay still answers, no write).
    const boundary = await establishSnapshotBoundary(db);
    expect(boundary).toBe(base + 5);
    expect((await req('/gifts', json('POST', { code: bCode, item: 'starfish' }), a.token)).status).toBe(503);
    expect((await req(`/favorites/${bCode}`, { method: 'PUT' }, a.token)).status).toBe(503);
    expect((await req('/store/buy',
      json('POST', { productId: 'item_hammock', requestId: buyRequestId }), a.token)).status).toBe(200);
    expect(await readShadowCommands(db, boundary, 10)).toEqual([]);
    await resumeShadowWriters(db);
    expect((await req('/gifts', json('POST', { code: bCode, item: 'starfish' }), a.token)).status).toBe(200);
    expect((await readShadowCommands(db, boundary, 10)).map((r) => r.seq)).toEqual([boundary + 1]);

    // Dark: same route, no journal row.
    const dark = makeApp(false);
    const darkReq = (path: string, init: RequestInit = {}, token?: string) =>
      dark.request(path, { ...init, headers: { ...(init.headers as Record<string, string>), ...(token ? { Authorization: `Bearer ${token}` } : {}) } });
    const c = await (async () => {
      const r = await darkReq('/auth/dev', json('POST', { name: 'shadow-dark' }));
      return (await r.json()) as { token: string; user: { id: string } };
    })();
    await db.query(
      `INSERT INTO inventory (user_id, item_id, quantity, source, acquired_at)
       VALUES ($1, 'starfish', 1, 'pull', $2)`,
      [c.user.id, Date.now()],
    );
    const darkBase = (await readShadowCommands(db, 0, 1000)).at(-1)?.seq ?? 0;
    expect((await darkReq('/gifts', json('POST', { code: bCode, item: 'starfish' }), c.token)).status).toBe(200);
    expect(await readShadowCommands(db, darkBase, 10)).toEqual([]);
  });

  it('synthetic counter contention: 20 concurrent participating commands serialize with contiguous seqs', async () => {
    const users: string[] = [];
    for (let i = 0; i < 20; i++) {
      const id = randomUUID();
      const code = id.replace(/[^a-z0-9]/gi, '').slice(0, 6).toUpperCase();
      await db.query(
        'INSERT INTO users (id, provider, provider_sub, name, neighbor_code, created_at) VALUES ($1, $2, $3, $4, $5, $6)',
        [id, 'dev', id, `Contention ${i}`, code, Date.now()],
      );
      users.push(id);
    }
    const base = (await readShadowCommands(db, 0, 1000)).at(-1)?.seq ?? 0;
    const started = performance.now();
    const seqs = await Promise.all(users.map(async (userId) => {
      const { seq } = await withShadowCommand(
        db, true,
        { command: 'money.credit', ctx: { now: Date.now(), actorId: userId }, args: { userId, cents: 100 } },
        (tx) => createPgStore(tx).money.credit({ now: Date.now() }, { userId, cents: 100, kind: 'pack', ref: 'shadow-contention' }),
      );
      return seq!;
    }));
    const elapsedMs = performance.now() - started;
    // Measurement, not a bound: PGlite serializes on one connection, so
    // local numbers are a floor; CI (TEST_DATABASE_URL) runs real
    // Postgres where the counter row lock is the serializer. Volume
    // context: ~300-600 tuple writes/day (Stage 0), so even 20-way
    // bursts are far above production concurrency.
    console.log(`shadow contention: 20 concurrent participating commands in ${elapsedMs.toFixed(1)}ms ` +
      `(${(elapsedMs / 20).toFixed(2)}ms/command serialized)`);
    expect([...seqs].sort((x, y) => x - y)).toEqual(
      Array.from({ length: 20 }, (_, i) => base + i + 1));
  });
});
